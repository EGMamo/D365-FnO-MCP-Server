import type { SQLInputValue, StatementSync } from 'node:sqlite';
import fs from 'fs';
import type { AxCaptionSource, AxLayoutElement, AxMenuElement, AxParam, AxRelationConstraint } from './parser.js';
import type { ExtensionPoint } from '../xpp/extensionPoints.js';
import type { LabelRef } from '../xpp/labelRefs.js';
import { createUsageSchema } from './xrefUsage.js';
import { searchGlossary } from './glossary.js';
import { closestMemberNames } from './memberHints.js';
import { fuzzyNameMatches, namesOfType } from './fuzzyNames.js';
import { dataSignature } from './dataSignature.js';
import { runtimeTuning } from '../runtimeTuning.js';
import { searchLabelsSubstring, searchNamesSubstring } from './trigram.js';
import { createMethodSourceSchema, type MethodSourceRow } from './methodSource.js';
import { createObjectRankSchema } from './objectRank.js';
import { SqliteDatabase } from './sqlite.js';
import { logger } from '../utils/logger.js';
import { kernelTypeNote } from '../xpp/kernelTypes.js';

export type Database = SqliteDatabase;


/** Prepared statements kept per connection (prepareCached); the least recently used one is dropped beyond this. */
export const STATEMENT_CACHE_SIZE = 256;

/**
 * Per-connection statement caches. A `node:sqlite` statement belongs to the connection that prepared it, and the
 * hybrid gateway holds several connections at once (the custom index and the layered `:memory:` one), so the
 * cache is keyed by connection and dies with it; never a module-wide map of SQL to statement.
 */
const statementCaches = new WeakMap<Database, Map<string, StatementSync>>();

/**
 * `prepareCached(db, sql)`, reusing the statement this connection prepared for the same SQL text. The cache is a bounded
 * LRU (STATEMENT_CACHE_SIZE), so SQL built per call (an `IN (?, ?, ...)` list of varying length) cannot grow it.
 *
 * A cached statement is shared by every caller with the same SQL text. `.all()`, `.get()` and `.run()` finish before
 * they return, so that is safe; `.iterate()` is not: a nested caller running the same SQL would reset the open
 * iterator. Do not `.iterate()` a cached statement; use `db.prepare` for that.
 */
export function prepareCached(db: Database, sql: string): StatementSync {
  let cache = statementCaches.get(db);
  if (cache === undefined) {
    cache = new Map();
    statementCaches.set(db, cache);
  }
  const hit = cache.get(sql);
  if (hit !== undefined) {
    // Move to the most recently used end.
    cache.delete(sql);
    cache.set(sql, hit);
    return hit;
  }
  const statement = db.prepare(sql);
  cache.set(sql, statement);
  if (cache.size > STATEMENT_CACHE_SIZE) cache.delete(cache.keys().next().value as string);
  return statement;
}

/** Statements cached for `db`. @internal For tests. */
export function cachedStatementCount(db: Database): number {
  return statementCaches.get(db)?.size ?? 0;
}

/**
 * Connection-level read tuning: a page cache (D365_SQLITE_CACHE_MB, default 64), memory-mapped reads
 * (D365_SQLITE_MMAP_MB, default 256), in-memory temp tables and a wait instead of an immediate SQLITE_BUSY.
 * None of these change the file or its contents.
 */
function applyReadTuning(db: Database): void {
  const { D365_SQLITE_CACHE_MB: cacheMb, D365_SQLITE_MMAP_MB: mmapMb } = runtimeTuning();
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA temp_store = MEMORY');
  db.exec(`PRAGMA cache_size = ${-cacheMb * 1024}`);
  db.exec(`PRAGMA mmap_size = ${mmapMb * 1024 * 1024}`);
}

/** Opens a finalized deployment index without creating or migrating any schema. */

export function openDbReadOnly(dbPath: string): Database {
  const db = new SqliteDatabase(dbPath, { readOnly: true });
  try {
    applyReadTuning(db);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

function transaction<Args extends unknown[], Result>(
  db: Database,
  fn: (...args: Args) => Result
): (...args: Args) => Result {
  return (...args: Args): Result => {
    // Inside an open transaction (an index run's batch), a savepoint keeps
    // this unit all-or-nothing without committing the batch around it.
    if (db.isTransaction) {
      db.exec('SAVEPOINT unit');
      try {
        const result = fn(...args);
        db.exec('RELEASE unit');
        return result;
      } catch (err) {
        db.exec('ROLLBACK TO unit; RELEASE unit');
        throw err;
      }
    }
    db.exec('BEGIN');
    try {
      const result = fn(...args);
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  };
}

export interface Xref {
  id?: number | bigint;
  from_type: string;
  from_name: string;
  to_type: string;
  to_name: string;
  xref_kind?: string;
}

/**
 * Moves an index written by an older version to numbered label files, once.
 *
 * Label rows used to carry the full path of their file, in the row and again in an index on it: about 0.3 GB of
 * an index of the standard application in five languages (0.6 GB measured). They now carry the file's id in
 * ax_label_sources. Returns whether label rows were rewritten, which leaves their old pages free inside the file.
 */
function compactLabelSources(db: Database, sourcesHaveIds: boolean): boolean {
  const labelCols = new Set(
    (prepareCached(db, `PRAGMA table_info(ax_labels)`).all() as { name: string }[]).map((c) => c.name)
  );
  const labelsHavePaths = labelCols.has('source_file');
  if (sourcesHaveIds && !labelsHavePaths && labelCols.has('source_id')) return false;
  const rewritesRows = labelsHavePaths && prepareCached(db, `SELECT 1 FROM ax_labels WHERE source_file <> '' LIMIT 1`).get() !== undefined;
  if (rewritesRows) logger.info('Moving label rows to numbered label files, once; a large index takes about a minute');
  transaction(db, () => {
    if (!sourcesHaveIds) {
      // A TEXT primary key has no id that survives a VACUUM, so the table is written again with one.
      db.exec(`
        CREATE TABLE ax_label_sources_numbered (
          id INTEGER PRIMARY KEY,
          source_file TEXT NOT NULL UNIQUE,
          file_mtime INTEGER NOT NULL DEFAULT 0,
          label_count INTEGER NOT NULL DEFAULT 0,
          file_size INTEGER
        );
        INSERT INTO ax_label_sources_numbered (source_file, file_mtime, label_count, file_size)
          SELECT source_file, file_mtime, label_count, file_size FROM ax_label_sources ORDER BY source_file;
        DROP TABLE ax_label_sources;
        ALTER TABLE ax_label_sources_numbered RENAME TO ax_label_sources;
      `);
    }
    if (!labelCols.has('source_id')) db.exec(`ALTER TABLE ax_labels ADD COLUMN source_id INTEGER NOT NULL DEFAULT 0`);
    if (labelsHavePaths) {
      // A path no source row names gets one that the next index run reads again (mtime 0).
      db.exec(`
        INSERT OR IGNORE INTO ax_label_sources (source_file)
          SELECT DISTINCT source_file FROM ax_labels WHERE source_file <> '';
        UPDATE ax_labels SET source_id = (SELECT s.id FROM ax_label_sources s WHERE s.source_file = ax_labels.source_file)
          WHERE source_file <> '';
        DROP INDEX IF EXISTS idx_ax_labels_source_file;
        ALTER TABLE ax_labels DROP COLUMN source_file;
      `);
    }
  })();
  return rewritesRows;
}

export function openDb(dbPath: string): Database {
  const db = new SqliteDatabase(dbPath);
  try {
  db.exec('PRAGMA journal_mode = WAL');
  // An index run commits once per batch of files. With WAL, NORMAL skips the disk flush on each
  // of those commits; a power loss can drop the last commits but cannot corrupt the database.
  db.exec('PRAGMA synchronous = NORMAL');
  // Required for ON DELETE CASCADE on child tables (SQLite defaults to off).
  db.exec('PRAGMA foreign_keys = ON');
  applyReadTuning(db);

  db.exec(`
    CREATE TABLE IF NOT EXISTS ax_objects (
      id INTEGER PRIMARY KEY,
      type TEXT NOT NULL,
      name TEXT NOT NULL,
      package TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      file_path TEXT NOT NULL,
      raw_xml TEXT,
      file_mtime INTEGER NOT NULL DEFAULT 0,
      UNIQUE(type, name)
    );

    CREATE TABLE IF NOT EXISTS ax_fields (
      id INTEGER PRIMARY KEY,
      object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      type TEXT,
      edt TEXT,
      label_id TEXT,
      mandatory INTEGER DEFAULT 0,
      allow_edit INTEGER DEFAULT 1,
      data_source TEXT DEFAULT '',
      data_field TEXT DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS ax_methods (
      id INTEGER PRIMARY KEY,
      object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      access_modifier TEXT DEFAULT 'public',
      return_type TEXT,
      params TEXT,
      is_static INTEGER DEFAULT 0,
      is_abstract INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS ax_labels (
      id INTEGER PRIMARY KEY,
      label_id TEXT NOT NULL,
      language TEXT NOT NULL DEFAULT 'en-US',
      value TEXT NOT NULL,
      -- The id of the label file in ax_label_sources that owns the row; 0 when no file is recorded.
      source_id INTEGER NOT NULL DEFAULT 0,
      UNIQUE(label_id, language)
    );

    CREATE TABLE IF NOT EXISTS ax_label_sources (
      id INTEGER PRIMARY KEY,
      source_file TEXT NOT NULL UNIQUE,
      file_mtime INTEGER NOT NULL DEFAULT 0,
      label_count INTEGER NOT NULL DEFAULT 0,
      file_size INTEGER
    );

    CREATE TABLE IF NOT EXISTS ax_xref (
      id INTEGER PRIMARY KEY,
      from_type TEXT NOT NULL,
      from_name TEXT NOT NULL,
      to_type TEXT NOT NULL,
      to_name TEXT NOT NULL,
      xref_kind TEXT
    );

    CREATE TABLE IF NOT EXISTS ax_enum_values (
      id INTEGER PRIMARY KEY,
      object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      value TEXT,
      label_id TEXT
    );

    CREATE TABLE IF NOT EXISTS ax_datasources (
      id INTEGER PRIMARY KEY,
      object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      table_name TEXT
    );

    CREATE TABLE IF NOT EXISTS ax_form_controls (
      id INTEGER PRIMARY KEY,
      object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      type TEXT,
      parent_name TEXT
    );

    -- Entries of menus and menu extensions (src/indexer/navigation.ts). parent_name is the submenu an entry sits in,
    -- empty for the top level. An index without MENUS_VERSION recorded has none.
    CREATE TABLE IF NOT EXISTS ax_menu_elements (
      id INTEGER PRIMARY KEY,
      object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      parent_name TEXT NOT NULL DEFAULT '',
      label_id TEXT NOT NULL DEFAULT '',
      target_type TEXT NOT NULL DEFAULT '',
      target_name TEXT NOT NULL DEFAULT '',
      configuration_key TEXT NOT NULL DEFAULT '',
      feature_class TEXT NOT NULL DEFAULT '',
      country_region_codes TEXT NOT NULL DEFAULT '',
      hidden INTEGER
    );

    -- Form designs at their full depth (AxLayoutElement in parser.ts); ax_form_controls keeps the first three levels, as
    -- names only. An index without LAYOUT_VERSION recorded has none.
    CREATE TABLE IF NOT EXISTS ax_form_layout (
      id INTEGER PRIMARY KEY,
      object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT '',
      parent_name TEXT NOT NULL DEFAULT '',
      caption_id TEXT,
      data_table TEXT NOT NULL DEFAULT '',
      data_source TEXT NOT NULL DEFAULT '',
      data_field TEXT NOT NULL DEFAULT '',
      array_index INTEGER NOT NULL DEFAULT 0,
      data_group TEXT NOT NULL DEFAULT '',
      menu_item_type TEXT NOT NULL DEFAULT '',
      menu_item_name TEXT NOT NULL DEFAULT '',
      configuration_key TEXT NOT NULL DEFAULT '',
      country_region_codes TEXT NOT NULL DEFAULT '',
      hidden INTEGER
    );

    -- Where captions come from that ax_fields does not hold (AxCaptionSource in parser.ts).
    CREATE TABLE IF NOT EXISTS ax_caption_sources (
      id INTEGER PRIMARY KEY,
      object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ax_properties (
      id INTEGER PRIMARY KEY,
      object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      value TEXT,
      UNIQUE(object_id, key)
    );

    CREATE TABLE IF NOT EXISTS ax_security_grants (
      id INTEGER PRIMARY KEY,
      object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_name TEXT NOT NULL,
      child_name TEXT NOT NULL DEFAULT '',
      grants TEXT NOT NULL DEFAULT ''
    );

    -- Declared table and entity relations, and the joins between an entity's data sources.
    -- kind: 'table' (AxTableRelation), 'entity' (AxDataEntityViewRelation) or 'datasource'.
    -- owner is the table or entity the row belongs to; an extension's rows name its base object.
    CREATE TABLE IF NOT EXISTS ax_relations (
      id INTEGER PRIMARY KEY,
      object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      owner TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      related TEXT NOT NULL,
      cardinality TEXT NOT NULL DEFAULT '',
      related_cardinality TEXT NOT NULL DEFAULT '',
      relationship_type TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT '',
      related_role TEXT NOT NULL DEFAULT '',
      constraints TEXT NOT NULL DEFAULT '[]',
      extra TEXT NOT NULL DEFAULT '{}'
    );

    -- Extension points declared in class source: Chain of Command classes and wrappers, pre/post handlers,
    -- delegate subscribers and data/form event handlers (src/xpp/extensionPoints.ts). object_id is the
    -- extension class; target_* name the extended object. Filled while EXTENSIONS_VERSION is recorded.
    CREATE TABLE IF NOT EXISTS ax_extension_points (
      id INTEGER PRIMARY KEY,
      object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      class_name TEXT NOT NULL,
      method TEXT NOT NULL DEFAULT '',
      target_type TEXT NOT NULL,
      target_name TEXT NOT NULL,
      target_element TEXT NOT NULL DEFAULT '',
      target_member TEXT NOT NULL DEFAULT '',
      event TEXT NOT NULL DEFAULT '',
      line INTEGER NOT NULL DEFAULT 0
    );

    -- Label references in method source (src/xpp/labelRefs.ts): one row per object, method and label, at the
    -- first line it appears on. label_id is stored as ax_labels stores it (File:Id or SYS123). Filled while
    -- LABEL_REFS_VERSION is recorded.
    CREATE TABLE IF NOT EXISTS ax_label_refs (
      id INTEGER PRIMARY KEY,
      object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
      label_id TEXT NOT NULL,
      method TEXT NOT NULL DEFAULT '',
      line INTEGER NOT NULL DEFAULT 0
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS ax_fts
      USING fts5(name, type, package, content=ax_objects, content_rowid=id);

    CREATE VIRTUAL TABLE IF NOT EXISTS ax_labels_fts
      USING fts5(value, content=ax_labels, content_rowid=id);
  `);

  // Lightweight migrations for databases created by earlier versions.
  const fieldCols = new Set(
    (prepareCached(db, `PRAGMA table_info(ax_fields)`).all() as { name: string }[]).map((c) => c.name)
  );
  if (!fieldCols.has('data_source')) db.exec(`ALTER TABLE ax_fields ADD COLUMN data_source TEXT DEFAULT ''`);
  if (!fieldCols.has('data_field')) db.exec(`ALTER TABLE ax_fields ADD COLUMN data_field TEXT DEFAULT ''`);

  const labelSourceCols = new Set(
    (prepareCached(db, `PRAGMA table_info(ax_label_sources)`).all() as { name: string }[]).map((c) => c.name)
  );
  if (!labelSourceCols.has('label_count')) {
    db.exec(`ALTER TABLE ax_label_sources ADD COLUMN label_count INTEGER NOT NULL DEFAULT 0`);
  }
  // File sizes, tracked with the mtime so a change that keeps the mtime is still noticed. NULL on rows written
  // before sizes were tracked: such a row is compared by mtime alone until it is written again.
  if (!labelSourceCols.has('file_size')) db.exec(`ALTER TABLE ax_label_sources ADD COLUMN file_size INTEGER`);
  if (compactLabelSources(db, labelSourceCols.has('id')) && dbPath !== ':memory:') {
    // The rewritten rows left about a quarter of the file free; only a VACUUM gives that back to the disk. It
    // needs room for a second copy and no other connection in its way; without either the space is reused later.
    try {
      db.exec('VACUUM');
    } catch (err) {
      logger.warn('Could not shrink the index file after moving its label rows; the free space is reused by later index runs', {
        error: String(err),
      });
    }
  }
  const objectCols = new Set((prepareCached(db, `PRAGMA table_info(ax_objects)`).all() as { name: string }[]).map((c) => c.name));
  if (!objectCols.has('file_size')) db.exec(`ALTER TABLE ax_objects ADD COLUMN file_size INTEGER`);
  // The object an extension extends (B1); NULL for other objects. Filled once from the names of existing rows.
  if (!objectCols.has('extends_object')) {
    db.exec(`ALTER TABLE ax_objects ADD COLUMN extends_object TEXT`);
    db.exec(`UPDATE ax_objects SET extends_object = substr(name, 1, instr(name, '.') - 1)
      WHERE type LIKE '%Extension' AND instr(name, '.') > 1`);
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_ax_objects_name_nocase ON ax_objects(name COLLATE NOCASE, type, name);
    CREATE INDEX IF NOT EXISTS idx_ax_objects_package ON ax_objects(package, type, name, id);
    -- Covers the indexer's change check, its path snapshot and the staleness report. file_mtime and
    -- file_size sit after raw_xml in the row, so reading them from the table walks the XML's overflow pages.
    DROP INDEX IF EXISTS idx_ax_objects_change_check;
    CREATE INDEX IF NOT EXISTS idx_ax_objects_change_check_size ON ax_objects(name, type, file_mtime, file_path, file_size);
    CREATE INDEX IF NOT EXISTS idx_ax_fields_object_id ON ax_fields(object_id);
    CREATE INDEX IF NOT EXISTS idx_ax_methods_object_id ON ax_methods(object_id);
    -- Cover search_symbols' member search (a name contains the query), which otherwise reads every field and method
    -- row: on the standard application 1.2 million rows, against about 38 MB for these two.
    CREATE INDEX IF NOT EXISTS idx_ax_fields_name ON ax_fields(name, object_id);
    CREATE INDEX IF NOT EXISTS idx_ax_methods_name ON ax_methods(name, object_id);
    CREATE INDEX IF NOT EXISTS idx_ax_enum_values_object_id ON ax_enum_values(object_id);
    CREATE INDEX IF NOT EXISTS idx_ax_datasources_object_id ON ax_datasources(object_id);
    CREATE INDEX IF NOT EXISTS idx_ax_form_controls_object_id ON ax_form_controls(object_id);
    CREATE INDEX IF NOT EXISTS idx_ax_menu_elements_object_id ON ax_menu_elements(object_id);
    CREATE INDEX IF NOT EXISTS idx_ax_form_layout_object_id ON ax_form_layout(object_id);
    CREATE INDEX IF NOT EXISTS idx_ax_form_layout_field ON ax_form_layout(data_field COLLATE NOCASE) WHERE data_field <> '';
    CREATE INDEX IF NOT EXISTS idx_ax_form_layout_menu_item ON ax_form_layout(menu_item_name COLLATE NOCASE) WHERE menu_item_name <> '';
    CREATE INDEX IF NOT EXISTS idx_ax_form_layout_group ON ax_form_layout(data_group COLLATE NOCASE) WHERE data_group <> '';
    CREATE INDEX IF NOT EXISTS idx_ax_form_layout_caption ON ax_form_layout(caption_id COLLATE NOCASE) WHERE caption_id <> '';
    CREATE INDEX IF NOT EXISTS idx_ax_caption_sources_object_id ON ax_caption_sources(object_id);
    CREATE INDEX IF NOT EXISTS idx_ax_caption_sources_value ON ax_caption_sources(value COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_ax_xref_from ON ax_xref(from_type, from_name);
    CREATE INDEX IF NOT EXISTS idx_ax_xref_to ON ax_xref(to_type, to_name);
    CREATE INDEX IF NOT EXISTS idx_ax_xref_from_nocase ON ax_xref(from_type, from_name COLLATE NOCASE, xref_kind);
    CREATE INDEX IF NOT EXISTS idx_ax_xref_to_nocase ON ax_xref(to_type, to_name COLLATE NOCASE, xref_kind);
    CREATE INDEX IF NOT EXISTS idx_ax_labels_source_id ON ax_labels(source_id);
    CREATE INDEX IF NOT EXISTS idx_ax_security_grants_object_id ON ax_security_grants(object_id);
    CREATE INDEX IF NOT EXISTS idx_ax_security_grants_target ON ax_security_grants(target_type, target_name);
    -- Label lookups by reference for resolve_business_term; partial, so they skip unlabelled rows.
    CREATE INDEX IF NOT EXISTS idx_ax_fields_label_id ON ax_fields(label_id) WHERE label_id <> '';
    CREATE INDEX IF NOT EXISTS idx_ax_properties_label ON ax_properties(value) WHERE key = 'label';
    -- The few labels that are plain text instead of a reference, found in any casing (find_in_client).
    CREATE INDEX IF NOT EXISTS idx_ax_fields_label_text ON ax_fields(label_id COLLATE NOCASE) WHERE substr(label_id, 1, 1) <> '@';
    CREATE INDEX IF NOT EXISTS idx_ax_properties_label_text ON ax_properties(value COLLATE NOCASE) WHERE key = 'label' AND substr(value, 1, 1) <> '@';
    -- Where a label is used, by its reference in any casing (find_message_source). Without them each label of an
    -- answer read every field, enum value and property twice: 3 to 5 s a call on the hosted plan, 31 s for 50 labels.
    CREATE INDEX IF NOT EXISTS idx_ax_fields_label_ref ON ax_fields(label_id COLLATE NOCASE) WHERE substr(label_id, 1, 1) = '@';
    CREATE INDEX IF NOT EXISTS idx_ax_enum_values_label_ref ON ax_enum_values(label_id COLLATE NOCASE) WHERE substr(label_id, 1, 1) = '@';
    CREATE INDEX IF NOT EXISTS idx_ax_properties_label_ref ON ax_properties(value COLLATE NOCASE)
      WHERE key IN ('label', 'caption', 'title') AND substr(value, 1, 1) = '@';
    CREATE INDEX IF NOT EXISTS idx_ax_relations_object_id ON ax_relations(object_id);
    CREATE INDEX IF NOT EXISTS idx_ax_relations_owner ON ax_relations(kind, owner COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_ax_relations_related ON ax_relations(kind, related COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_ax_extension_points_object_id ON ax_extension_points(object_id);
    CREATE INDEX IF NOT EXISTS idx_ax_label_refs_object_id ON ax_label_refs(object_id);
    CREATE INDEX IF NOT EXISTS idx_ax_label_refs_label ON ax_label_refs(label_id COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS idx_ax_extension_points_target ON ax_extension_points(target_name COLLATE NOCASE, target_type);

    CREATE TABLE IF NOT EXISTS ax_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  createObjectFtsTriggers(db);
  createLabelFtsTriggers(db);
  createUsageSchema(db);
  createMethodSourceSchema(db);
  createObjectRankSchema(db);

  return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/**
 * Version of what `index` writes, recorded as `schema_version` in `ax_meta`.
 *   2  security objects and `ax_security_grants`.
 *   3  labels read from `AxLabelFile/LabelResources/<language>/`, with ids
 *      stored as code references them (`MyLabels:Id`, legacy `SYS1`).
 * Tables and columns are only ever added, so any version opens; the number
 * says which data an index built by an older version is missing.
 */
export const INDEX_SCHEMA_VERSION = 3;

/** Indexes built before this version store labels under different ids and are re-read in full. */
export const LABEL_IDS_SCHEMA_VERSION = 3;

/**
 * Version of the relation extraction (`ax_relations`), recorded as `relations_version` in `ax_meta`.
 * Kept apart from INDEX_SCHEMA_VERSION so hosted artifact bundles of schema 3 stay accepted. An index
 * run re-reads every table, entity and their extensions while the recorded value is lower.
 *   1  table relations, entity relations and entity data source joins.
 */
export const RELATIONS_VERSION = 1;

/**
 * Version of the extension-point extraction (`ax_extension_points` and the `extension_of` / `event_handler`
 * rows of `ax_xref`), recorded as `extensions_version` in `ax_meta`. Kept apart from INDEX_SCHEMA_VERSION like
 * RELATIONS_VERSION. An index run re-reads every class while the recorded value is lower.
 *   1  [ExtensionOf] classes and their `next` wrappers, pre/post handlers, delegate subscribers, data and
 *      form event handlers.
 */
export const EXTENSIONS_VERSION = 1;

/**
 * Version of the label-reference extraction (`ax_label_refs`), recorded as `label_refs_version` in `ax_meta`.
 * Kept apart from INDEX_SCHEMA_VERSION like RELATIONS_VERSION. An index run re-reads every object with methods
 * while the recorded value is lower.
 *   1  `@File:Id` and legacy `@SYS123` references in method source of classes, tables, table extensions, forms,
 *      data entities, views, maps and queries.
 */
export const LABEL_REFS_VERSION = 1;

/**
 * Version of the method signature extraction (`ax_methods`), recorded as `methods_version` in `ax_meta`. Kept apart
 * from INDEX_SCHEMA_VERSION like RELATIONS_VERSION. An index run re-reads every class, table, map and view while the
 * recorded value is lower.
 *   1  parameters whose default value calls a method (`conNull()`), and map and view methods.
 *   2  delegates, modifiers in any case, array and sized return types (`System.String[]`, `str 30`), and a body on
 *      the signature's line; these were recorded as public instance methods without parameters.
 *   3  signatures after an attribute with `//` or brackets in a string, such as a web address (recorded as `void`,
 *      without parameters), whether a class is abstract or final, which only its declaration says, and
 *      every interface of an `implements` list that runs over several lines (only the first was read).
 */
export const METHODS_VERSION = 3;

/**
 * Version of the menu extraction (`ax_menu_elements`), recorded as `menus_version` in `ax_meta`. Kept apart from
 * INDEX_SCHEMA_VERSION like RELATIONS_VERSION. An index run re-reads every menu and menu extension while the recorded
 * value is lower.
 *   1  menu items, submenus and menu references of AxMenu and AxMenuExtension.
 */
export const MENUS_VERSION = 1;

/**
 * Version of the form layout extraction (`ax_form_layout` and `ax_caption_sources`), recorded as `layout_version` in
 * `ax_meta`. Kept apart from INDEX_SCHEMA_VERSION like RELATIONS_VERSION. An index run re-reads every form, table,
 * view, EDT and extension of a form or table while the recorded value is lower.
 *   1  controls and parts of AxForm and AxFormExtension; field groups, enum types, view bindings and changed field labels.
 */
export const LAYOUT_VERSION = 1;

/**
 * Version of the enum extraction, recorded as `enums_version` in `ax_meta`. Kept apart from INDEX_SCHEMA_VERSION like
 * RELATIONS_VERSION. An index run re-reads every enum while the recorded value is lower.
 *   1  `isExtensible` also read from `true`, as Microsoft's files write it; before, every such enum was "not extensible".
 */
export const ENUMS_VERSION = 1;

/**
 * Version of the data entity extraction, recorded as `entities_version` in `ax_meta`. Kept apart from
 * INDEX_SCHEMA_VERSION like RELATIONS_VERSION. An index run re-reads every entity and entity extension while the
 * recorded value is lower.
 *   1  read-only data sources, the obsolete and data management flags, and the data sources that extensions add.
 */
export const ENTITIES_VERSION = 1;

/**
 * Version of the map extraction, recorded as `maps_version` in `ax_meta`. Kept apart from INDEX_SCHEMA_VERSION like
 * RELATIONS_VERSION. An index run re-reads every map while the recorded value is lower.
 *   1  map fields read from `AxMapBaseField`, as Microsoft's files write them; before, no shipped map had a field.
 */
export const MAPS_VERSION = 1;

/** Keys the indexer records in `ax_meta` so consumers can tell what an index holds. */
export const META_KEYS = {
  builtAt: 'built_at',
  serverVersion: 'server_version',
  /** Basename and a short hash of the packages directory; never the full path. */
  packagesDirBasename: 'packages_dir_basename',
  packagesDirHash: 'packages_dir_sha256',
  storeRawXml: 'store_raw_xml',
  /** `standard` for a standard local index (index-standard); absent on every other index. */
  indexKind: 'index_kind',
  /** JSON provenance of a standard local index: its input packages and models, never a local path. */
  standardProvenance: 'standard_provenance',
  /**
   * Four-part D365 application version the index was built from, when it could
   * be determined. Sessions are warned when their own SDK differs from it.
   */
  appVersion: 'd365_app_version',
  /** How `appVersion` was obtained, e.g. `packages-dir` or `configured`. */
  appVersionSource: 'd365_app_version_source',
  indexDurationMs: 'index_duration_ms',
  schemaVersion: 'schema_version',
  /** Set while a run may have changed objects or labels without rebuilding the FTS tables yet. */
  ftsPending: 'fts_pending',
  /** RELATIONS_VERSION of the run that last filled `ax_relations`; absent on older indexes. */
  relationsVersion: 'relations_version',
  /** EXTENSIONS_VERSION of the run that last filled `ax_extension_points`; absent on older indexes. */
  extensionsVersion: 'extensions_version',
  /** LABEL_REFS_VERSION of the run that last filled `ax_label_refs`; absent on older indexes. */
  labelRefsVersion: 'label_refs_version',
  /** METHODS_VERSION of the run that last filled `ax_methods`; absent on older indexes. */
  methodsVersion: 'methods_version',
  /** MENUS_VERSION of the run that last filled `ax_menu_elements`; absent on older indexes. */
  menusVersion: 'menus_version',
  /** LAYOUT_VERSION of the run that last filled `ax_form_layout` and `ax_caption_sources`; absent on older indexes. */
  layoutVersion: 'layout_version',
  /** ENUMS_VERSION of the run that last read the enums; absent on older indexes. */
  enumsVersion: 'enums_version',
  /** ENTITIES_VERSION of the run that last read the data entities; absent on older indexes. */
  entitiesVersion: 'entities_version',
  /** MAPS_VERSION of the run that last read the maps; absent on older indexes. */
  mapsVersion: 'maps_version',
  /**
   * Object and label counts for get_index_stats (IndexCounts as JSON). Written at the end of an index run and when a
   * snapshot is normalized; removed by every write to objects or labels, so a missing key means "count live".
   */
  indexCounts: 'index_counts',
  /** TRIGRAM_VERSION once ax_labels_tri and ax_names_tri are filled and kept current (src/indexer/trigram.ts). */
  trigramVersion: 'trigram_version',
  /** The label languages ax_labels_tri holds, as JSON (D365_INDEX_SEARCH_LANGUAGES of the run that filled it). */
  trigramLanguages: 'trigram_languages',
  /** METHOD_SOURCE_VERSION once every element with code has its ax_method_source rows (src/indexer/methodSource.ts). */
  methodSourceVersion: 'method_source_version',
  /** JSON list of the types whose element XML a snapshot left out (D365_SNAPSHOT_DROP_RAW_XML); absent when none. */
  rawXmlDropped: 'raw_xml_dropped_types',
  /** OBJECT_RANK_VERSION once ax_object_rank is filled (src/indexer/objectRank.ts). */
  objectRankVersion: 'object_rank_version',
} as const;

/** What get_index_stats counts. */
export interface IndexCounts {
  objects: number;
  labels: number;
  byType: Record<string, number>;
}

/** Counts objects (by type) and labels now: scans of covering indexes, a few milliseconds on a full SDK. */
export function computeIndexCounts(db: Database): IndexCounts {
  const rows = prepareCached(db, `SELECT type, COUNT(*) AS count FROM ax_objects GROUP BY type`).all() as { type: string; count: number }[];
  const byType: Record<string, number> = {};
  let objects = 0;
  for (const row of rows) {
    byType[row.type] = Number(row.count);
    objects += Number(row.count);
  }
  const labels = Number((prepareCached(db, `SELECT COUNT(*) AS count FROM ax_labels`).get() as { count: number }).count);
  return { objects, labels, byType };
}

/**
 * Counts now and stores them under META_KEYS.indexCounts, stamped with the index build time so that snapshotting
 * the same index twice gives byte-identical (content-addressed) bundles.
 */
export function recordIndexCounts(db: Database): IndexCounts {
  const counts = computeIndexCounts(db);
  setMeta(db, META_KEYS.indexCounts, JSON.stringify(counts), getMeta(db, META_KEYS.builtAt) ?? '');
  return counts;
}

/** Drops the stored counts; every write to ax_objects or ax_labels calls this before it writes. */
export function invalidateIndexCounts(db: Database): void {
  prepareCached(db, `DELETE FROM ax_meta WHERE key = ?`).run(META_KEYS.indexCounts);
}

const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** The stored counts, or null when they are missing or malformed (an older index or bundle): then count live. */
export function readIndexCounts(db: Database): IndexCounts | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(getMeta(db, META_KEYS.indexCounts) ?? 'null');
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { objects, labels, byType } = parsed as Partial<IndexCounts>;
  if (!count(objects) || !count(labels) || typeof byType !== 'object' || byType === null) return null;
  const types = Object.values(byType);
  if (!types.every(count) || types.reduce((a, b) => a + b, 0) !== objects) return null;
  return { objects, labels, byType: { ...byType } };
}

export function setMeta(db: Database, key: string, value: string, updatedAt: string = new Date().toISOString()): void {
  prepareCached(db, `
    INSERT INTO ax_meta (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, value, updatedAt);
}

export function getMeta(db: Database, key: string): string | null {
  const row = prepareCached(db, `SELECT value FROM ax_meta WHERE key = ?`).get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export interface ObjectInput {
  type: string;
  name: string;
  package: string;
  model?: string;
  file_path: string;
  raw_xml: string | null;
  file_mtime: number;
}

export interface MethodInput {
  name: string;
  accessModifier?: string;
  returnType?: string;
  params?: AxParam[];
  isStatic?: boolean;
  isAbstract?: boolean;
}

export interface LabelInput {
  labelId: string;
  value: string;
  language?: string;
  sourceFile?: string;
}

export interface XrefInput {
  fromType: string;
  fromName: string;
  toType: string;
  toName: string;
  xrefKind: string;
}

/**
 * The object an extension extends: extension files are named `<Base>.<Suffix>` (CustTable.Contoso). Null for an
 * object that is not an extension, or an extension named without a dot.
 */
export function extendsObjectOf(type: string, name: string): string | null {
  if (!type.endsWith('Extension')) return null;
  const dot = name.indexOf('.');
  return dot > 0 ? name.slice(0, dot) : null;
}

export interface ExistingObjectRow {
  id: number | bigint;
  file_mtime: number;
  file_path: string;
  /** Null when the row predates size tracking. */
  file_size?: number | null;
}

export interface ExistingLabelSourceRow {
  source_file: string;
  file_mtime: number;
  label_count: number;
  /** Null when the row predates size tracking. */
  file_size?: number | null;
}

export interface FieldInput {
  name: string;
  type?: string;
  edt?: string;
  labelId?: string;
  mandatory?: boolean;
  allowEdit?: boolean;
  dataSource?: string;
  dataField?: string;
}

/** One extension point of a class, as src/xpp/extensionPoints.ts extracts it. */
export type ExtensionPointInput = ExtensionPoint;

/** One label reference in method source, as src/xpp/labelRefs.ts extracts it. */
export type LabelRefInput = LabelRef;

export type RelationKind = 'table' | 'entity' | 'datasource';

export interface RelationInput {
  kind: RelationKind;
  owner: string;
  name?: string;
  related: string;
  cardinality?: string;
  relatedCardinality?: string;
  relationshipType?: string;
  role?: string;
  relatedRole?: string;
  constraints?: AxRelationConstraint[];
  /** Data source joins: parentDataSource, parentTable, dataSource, joinMode, relationName. */
  extra?: Record<string, string>;
}

export interface EnumValueInput {
  name: string;
  value?: number | string;
  labelId?: string;
}

export interface DataSourceInput {
  name: string;
  table?: string;
}

export interface ControlInput {
  name: string;
  type?: string;
  /** The control it sits under when that is not its list's parent (a form extension adds controls under base controls). */
  parent?: string;
  children?: ControlInput[];
}

/**
 * How many of the given already-indexed object file paths were seen by a scan.
 * `existingPaths` must be a snapshot taken *before* the run inserts new rows,
 * otherwise objects created by this run inflate the overlap.
 */
export function countObjectsWithPaths(existingPaths: Iterable<string>, scannedPaths: Set<string>): number {
  let count = 0;
  for (const p of existingPaths) {
    if (scannedPaths.has(p)) count++;
  }
  return count;
}

/** File paths of every currently indexed object, snapshotted before a scan. */
export function listObjectPaths(db: Database): string[] {
  return (prepareCached(db, `SELECT file_path FROM ax_objects`).all() as { file_path: string }[]).map(
    (row) => row.file_path
  );
}

export interface PruneStats {
  objects: number;
  labels: number;
  xrefs: number;
}

/** Loads `paths` into a new temporary table, so a statement can compare indexed rows with them. */
function createTempPathTable(db: Database, table: string, paths: Iterable<string>): void {
  db.exec(`DROP TABLE IF EXISTS temp.${table}; CREATE TEMP TABLE ${table} (path TEXT PRIMARY KEY) WITHOUT ROWID`);
  const insert = prepareCached(db, `INSERT OR IGNORE INTO temp.${table} (path) VALUES (?)`);
  transaction(db, () => {
    for (const p of paths) insert.run(p);
  })();
}

/**
 * Remove objects/labels whose backing files were not seen during an index run,
 * plus any xrefs left dangling by those deletions.
 *
 * SQLite finds the stale rows itself. A full PackagesLocalDirectory has tens of
 * millions of labels across its languages, more rows than fit in the JavaScript
 * heap.
 */
export function prune(db: Database, seenObjectFiles: Set<string>, seenLabelFiles: Set<string>): PruneStats {
  invalidateIndexCounts(db);
  createTempPathTable(db, 'prune_seen_objects', seenObjectFiles);
  createTempPathTable(db, 'prune_seen_labels', seenLabelFiles);
  try {
    const objects = transaction(db, () => {
      prepareCached(db, 
        `DELETE FROM ax_xref WHERE EXISTS (
           SELECT 1 FROM ax_objects o
           WHERE o.type = ax_xref.from_type AND o.name = ax_xref.from_name
             AND o.file_path NOT IN (SELECT path FROM temp.prune_seen_objects)
         )`
      ).run();
      return Number(
        prepareCached(db, `DELETE FROM ax_objects WHERE file_path NOT IN (SELECT path FROM temp.prune_seen_objects)`).run()
          .changes
      );
    })();

    // Labels with no source (id 0) predate source tracking; leave them alone.
    const labels = transaction(db, () => {
      const deleted = prepareCached(db, 
          `DELETE FROM ax_labels
           WHERE source_id <> 0 AND source_id NOT IN (
             SELECT id FROM ax_label_sources WHERE source_file IN (SELECT path FROM temp.prune_seen_labels)
           )`
        )
        .run();
      prepareCached(db, 
        `DELETE FROM ax_label_sources WHERE source_file NOT IN (SELECT path FROM temp.prune_seen_labels)`
      ).run();
      return Number(deleted.changes);
    })();

    // Xrefs pointing at objects that no longer exist stay valid as "unresolved"
    // references, but xrefs *from* deleted objects are meaningless.
    const orphaned = prepareCached(db, 
        `DELETE FROM ax_xref WHERE NOT EXISTS (
           SELECT 1 FROM ax_objects o WHERE o.type = ax_xref.from_type AND o.name = ax_xref.from_name
         )`
      )
      .run();

    return { objects, labels, xrefs: Number(orphaned.changes) };
  } finally {
    db.exec('DROP TABLE IF EXISTS temp.prune_seen_objects; DROP TABLE IF EXISTS temp.prune_seen_labels');
  }
}

/**
 * Reuses prepared statements across a full indexing pass.
 *
 * Reusing statements keeps large D365 package scans fast and avoids unnecessary
 * native resource churn.
 */
export function createIndexWriter(db: Database) {
  // A writer is about to change objects or labels: stored counts are stale from here until the run records them.
  invalidateIndexCounts(db);
  // Without ANALYZE statistics SQLite picks the UNIQUE(type, name) index and reads the row.
  const selectExistingObject = prepareCached(db, 
    `SELECT id, file_mtime, file_path, file_size FROM ax_objects INDEXED BY idx_ax_objects_change_check_size WHERE name = ? AND type = ?`
  );
  const selectLabelSource = prepareCached(db, 
    `SELECT source_file, file_mtime, label_count, file_size FROM ax_label_sources WHERE source_file = ?`
  );
  const upsertObjectStmt = prepareCached(db, `
    INSERT INTO ax_objects (type, name, package, model, file_path, raw_xml, file_mtime, extends_object)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(type, name) DO UPDATE SET
      package = excluded.package,
      model = excluded.model,
      file_path = excluded.file_path,
      raw_xml = excluded.raw_xml,
      file_mtime = excluded.file_mtime,
      extends_object = excluded.extends_object
    RETURNING id
  `);
  const updateObjectMtime = prepareCached(db, `UPDATE ax_objects SET file_mtime = ?, file_size = ? WHERE id = ?`);

  const deleteFields = prepareCached(db, `DELETE FROM ax_fields WHERE object_id = ?`);
  const insertField = prepareCached(db, `
    INSERT INTO ax_fields (object_id, name, type, edt, label_id, mandatory, allow_edit, data_source, data_field)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertFields = (objectId: number | bigint, fields: FieldInput[]) => {
    deleteFields.run(objectId);
    for (const item of fields) {
      insertField.run(
        objectId,
        item.name,
        item.type || '',
        item.edt || '',
        item.labelId || '',
        item.mandatory ? 1 : 0,
        item.allowEdit === false ? 0 : 1,
        item.dataSource || '',
        item.dataField || ''
      );
    }
  };

  const deleteEnumValues = prepareCached(db, `DELETE FROM ax_enum_values WHERE object_id = ?`);
  const insertEnumValue = prepareCached(db, 
    `INSERT INTO ax_enum_values (object_id, name, value, label_id) VALUES (?, ?, ?, ?)`
  );
  const insertEnumValues = (objectId: number | bigint, values: EnumValueInput[]) => {
    deleteEnumValues.run(objectId);
    for (const item of values) {
      insertEnumValue.run(
        objectId,
        item.name,
        item.value === undefined ? '' : String(item.value),
        item.labelId || ''
      );
    }
  };

  const deleteDataSources = prepareCached(db, `DELETE FROM ax_datasources WHERE object_id = ?`);
  const insertDataSource = prepareCached(db, 
    `INSERT INTO ax_datasources (object_id, name, table_name) VALUES (?, ?, ?)`
  );
  const insertDataSources = (objectId: number | bigint, dataSources: DataSourceInput[]) => {
    deleteDataSources.run(objectId);
    for (const item of dataSources) {
      insertDataSource.run(objectId, item.name, item.table || '');
    }
  };

  const deleteMenuElements = prepareCached(db, `DELETE FROM ax_menu_elements WHERE object_id = ?`);
  const insertMenuElement = prepareCached(db,
    `INSERT INTO ax_menu_elements (object_id, name, kind, parent_name, label_id, target_type, target_name,
       configuration_key, feature_class, country_region_codes, hidden) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const insertMenuElements = (objectId: number | bigint, elements: AxMenuElement[]) => {
    deleteMenuElements.run(objectId);
    for (const e of elements) {
      insertMenuElement.run(
        objectId, e.name, e.kind, e.parent, e.labelId, e.targetType, e.targetName,
        e.configurationKey, e.featureClass, e.countryRegionCodes, e.hidden === null ? null : e.hidden ? 1 : 0
      );
    }
  };

  const deleteLayout = prepareCached(db, `DELETE FROM ax_form_layout WHERE object_id = ?`);
  const insertLayoutElement = prepareCached(db,
    `INSERT INTO ax_form_layout (object_id, kind, name, type, parent_name, caption_id, data_table, data_source, data_field,
       array_index, data_group, menu_item_type, menu_item_name, configuration_key, country_region_codes, hidden)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const insertLayout = (objectId: number | bigint, layout: AxLayoutElement[]) => {
    deleteLayout.run(objectId);
    for (const e of layout) {
      insertLayoutElement.run(
        objectId, e.kind, e.name, e.type, e.parent, e.captionId, e.dataTable, e.dataSource, e.dataField, e.arrayIndex, e.dataGroup,
        e.menuItemType, e.menuItemName, e.configurationKey, e.countryRegionCodes, e.hidden === null ? null : e.hidden ? 1 : 0
      );
    }
  };

  const deleteCaptionSources = prepareCached(db, `DELETE FROM ax_caption_sources WHERE object_id = ?`);
  const insertCaptionSource = prepareCached(db, `INSERT INTO ax_caption_sources (object_id, kind, name, value) VALUES (?, ?, ?, ?)`);
  const insertCaptionSources = (objectId: number | bigint, sources: AxCaptionSource[]) => {
    deleteCaptionSources.run(objectId);
    for (const s of sources) insertCaptionSource.run(objectId, s.kind, s.name, s.value);
  };

  const deleteFormControls = prepareCached(db, `DELETE FROM ax_form_controls WHERE object_id = ?`);
  const insertFormControl = prepareCached(db, 
    `INSERT INTO ax_form_controls (object_id, name, type, parent_name) VALUES (?, ?, ?, ?)`
  );
  const insertFormControls = (objectId: number | bigint, controls: ControlInput[]) => {
    deleteFormControls.run(objectId);
    const walk = (list: ControlInput[], parent: string) => {
      for (const c of list) {
        insertFormControl.run(objectId, c.name, c.type || '', c.parent ?? parent);
        if (c.children && c.children.length > 0) walk(c.children, c.name);
      }
    };
    walk(controls, '');
  };

  const deleteProperties = prepareCached(db, `DELETE FROM ax_properties WHERE object_id = ?`);
  const insertProperty = prepareCached(db, `
    INSERT INTO ax_properties (object_id, key, value) VALUES (?, ?, ?)
    ON CONFLICT(object_id, key) DO UPDATE SET value = excluded.value
  `);
  const insertProperties = (objectId: number | bigint, props: Record<string, unknown>) => {
    deleteProperties.run(objectId);
    for (const [key, value] of Object.entries(props)) {
      if (value !== undefined && value !== null && value !== '') {
        insertProperty.run(objectId, key, String(value));
      }
    }
  };

  const deleteSecurityGrants = prepareCached(db, `DELETE FROM ax_security_grants WHERE object_id = ?`);
  const insertSecurityGrant = prepareCached(db, `
    INSERT INTO ax_security_grants (object_id, kind, target_type, target_name, child_name, grants)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const insertSecurityGrants = (objectId: number | bigint, grants: SecurityGrantInput[]) => {
    deleteSecurityGrants.run(objectId);
    for (const g of grants) {
      insertSecurityGrant.run(objectId, g.kind, g.objectType, g.objectName, g.childName || '', g.grants.join(','));
    }
  };

  const deleteRelations = prepareCached(db, `DELETE FROM ax_relations WHERE object_id = ?`);
  const insertRelation = prepareCached(db, `
    INSERT INTO ax_relations (object_id, kind, owner, name, related, cardinality, related_cardinality,
      relationship_type, role, related_role, constraints, extra)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertRelations = (objectId: number | bigint, relations: RelationInput[]) => {
    deleteRelations.run(objectId);
    for (const r of relations) {
      insertRelation.run(
        objectId,
        r.kind,
        r.owner,
        r.name || '',
        r.related,
        r.cardinality || '',
        r.relatedCardinality || '',
        r.relationshipType || '',
        r.role || '',
        r.relatedRole || '',
        JSON.stringify(r.constraints ?? []),
        JSON.stringify(r.extra ?? {})
      );
    }
  };

  const deleteExtensionPoints = prepareCached(db, `DELETE FROM ax_extension_points WHERE object_id = ?`);
  const insertExtensionPoint = prepareCached(db, `
    INSERT INTO ax_extension_points (object_id, kind, class_name, method, target_type, target_name,
      target_element, target_member, event, line)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertExtensionPoints = (objectId: number | bigint, className: string, points: ExtensionPointInput[]) => {
    deleteExtensionPoints.run(objectId);
    for (const p of points) {
      insertExtensionPoint.run(
        objectId,
        p.kind,
        className,
        p.method,
        p.targetType,
        p.targetName,
        p.targetElement,
        p.targetMember,
        p.event,
        p.line
      );
    }
  };

  const deleteMethodSources = prepareCached(db, `DELETE FROM ax_method_source WHERE object_id = ?`);
  const insertMethodSource = prepareCached(db, `INSERT INTO ax_method_source
    (object_id, kind, ord, method_name, owner_kind, owner_name, owner_type, source, line_offset) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const readMethodSources = prepareCached(db, `SELECT kind, ord, method_name, owner_kind, owner_name, owner_type, source, line_offset
    FROM ax_method_source WHERE object_id = ? ORDER BY id`);
  const deleteLabelRefs = prepareCached(db, `DELETE FROM ax_label_refs WHERE object_id = ?`);
  const insertLabelRef = prepareCached(db, `INSERT INTO ax_label_refs (object_id, label_id, method, line) VALUES (?, ?, ?, ?)`);
  const insertLabelRefs = (objectId: number | bigint, refs: LabelRefInput[]) => {
    deleteLabelRefs.run(objectId);
    for (const r of refs) insertLabelRef.run(objectId, r.labelId, r.method, r.line);
  };

  const deleteMethods = prepareCached(db, `DELETE FROM ax_methods WHERE object_id = ?`);
  const insertMethod = prepareCached(db, `
    INSERT INTO ax_methods (object_id, name, access_modifier, return_type, params, is_static, is_abstract)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const insertMethods = (objectId: number | bigint, methods: MethodInput[]) => {
    deleteMethods.run(objectId);
    for (const item of methods) {
      insertMethod.run(
        objectId,
        item.name,
        item.accessModifier || 'public',
        item.returnType || '',
        JSON.stringify(item.params || []),
        item.isStatic ? 1 : 0,
        item.isAbstract ? 1 : 0
      );
    }
  };

  // Label rows name their file by its id in ax_label_sources. A file gets its row (and so its id) with its
  // first labels; until the run records the file's mtime, the row's mtime of 0 makes the next run read it again.
  const selectLabelSourceId = prepareCached(db, `SELECT id FROM ax_label_sources WHERE source_file = ?`);
  const insertLabelSource = prepareCached(db, `INSERT INTO ax_label_sources (source_file) VALUES (?) RETURNING id`);
  const knownLabelSourceId = (sourceFile: string): number | bigint => {
    if (!sourceFile) return 0;
    return (selectLabelSourceId.get(sourceFile) as { id: number | bigint } | undefined)?.id ?? 0;
  };
  const labelSourceId = (sourceFile: string): number | bigint => {
    if (!sourceFile) return 0;
    return knownLabelSourceId(sourceFile) || (insertLabelSource.get(sourceFile) as { id: number | bigint }).id;
  };
  const deleteLabelsBySourceId = prepareCached(db, `DELETE FROM ax_labels WHERE source_id = ?`);
  const deleteLabelsBySource = (sourceFile: string) => {
    const id = knownLabelSourceId(sourceFile);
    if (id) deleteLabelsBySourceId.run(id);
  };
  const insertLabel = prepareCached(db, `
    INSERT INTO ax_labels (label_id, language, value, source_id)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(label_id, language) DO UPDATE SET
      value = excluded.value,
      source_id = excluded.source_id
  `);
  const insertLabels = (labels: LabelInput[], sourceFile: string) => {
    deleteLabelsBySource(sourceFile);
    const sourceId = labelSourceId(sourceFile);
    for (const item of labels) {
      const own = item.sourceFile && item.sourceFile !== sourceFile ? labelSourceId(item.sourceFile) : sourceId;
      insertLabel.run(item.labelId, item.language || 'en-US', item.value, own);
    }
  };
  const insertMissingLabel = prepareCached(db, `
    INSERT INTO ax_labels (label_id, language, value, source_id)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(label_id, language) DO NOTHING
  `);
  const upsertLabelSourceMtime = prepareCached(db, `
    INSERT INTO ax_label_sources (source_file, file_mtime, label_count, file_size)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(source_file) DO UPDATE SET
      file_mtime = excluded.file_mtime,
      label_count = excluded.label_count,
      file_size = excluded.file_size
  `);
  const countLabelsBySource = prepareCached(db, `SELECT COUNT(*) as count FROM ax_labels WHERE source_id = ?`);

  const deleteXrefsByFrom = prepareCached(db, `DELETE FROM ax_xref WHERE from_type = ? AND from_name = ?`);
  const insertXref = prepareCached(db, `
    INSERT INTO ax_xref (from_type, from_name, to_type, to_name, xref_kind)
    VALUES (?, ?, ?, ?, ?)
  `);
  const insertXrefs = (xrefs: XrefInput[]) => {
    for (const item of xrefs) {
      insertXref.run(item.fromType, item.fromName, item.toType, item.toName, item.xrefKind);
    }
  };

  return {
    runInTransaction<Result>(fn: () => Result): Result {
      return transaction(db, fn)();
    },
    getExistingObject(name: string, type: string): ExistingObjectRow | undefined {
      return selectExistingObject.get(name, type) as ExistingObjectRow | undefined;
    },
    getLabelSource(sourceFile: string): ExistingLabelSourceRow | undefined {
      return selectLabelSource.get(sourceFile) as ExistingLabelSourceRow | undefined;
    },
    upsertObject(obj: ObjectInput): number | bigint {
      const result = upsertObjectStmt.get(
        obj.type,
        obj.name,
        obj.package,
        obj.model || '',
        obj.file_path,
        obj.raw_xml,
        obj.file_mtime,
        extendsObjectOf(obj.type, obj.name)
      ) as { id: number | bigint };
      return result.id;
    },
    updateObjectMtime(fileMtime: number, objectId: number | bigint, fileSize: number | null = null): void {
      updateObjectMtime.run(fileMtime, fileSize, objectId);
    },
    upsertFields(objectId: number | bigint, fields: FieldInput[]): void {
      insertFields(objectId, fields || []);
    },
    upsertEnumValues(objectId: number | bigint, values: EnumValueInput[]): void {
      insertEnumValues(objectId, values || []);
    },
    upsertDataSources(objectId: number | bigint, dataSources: DataSourceInput[]): void {
      insertDataSources(objectId, dataSources || []);
    },
    upsertFormControls(objectId: number | bigint, controls: ControlInput[]): void {
      insertFormControls(objectId, controls || []);
    },
    upsertProperties(objectId: number | bigint, props: Record<string, unknown>): void {
      insertProperties(objectId, props);
    },
    upsertMethods(objectId: number | bigint, methods: MethodInput[]): void {
      insertMethods(objectId, methods || []);
    },
    upsertSecurityGrants(objectId: number | bigint, grants: SecurityGrantInput[]): void {
      insertSecurityGrants(objectId, grants || []);
    },
    upsertRelations(objectId: number | bigint, relations: RelationInput[]): void {
      insertRelations(objectId, relations || []);
    },
    upsertExtensionPoints(objectId: number | bigint, className: string, points: ExtensionPointInput[]): void {
      insertExtensionPoints(objectId, className, points || []);
    },
    upsertMenuElements(objectId: number | bigint, elements: AxMenuElement[]): void {
      insertMenuElements(objectId, elements);
    },
    upsertLayout(objectId: number | bigint, layout: AxLayoutElement[]): void {
      insertLayout(objectId, layout);
    },
    upsertCaptionSources(objectId: number | bigint, sources: AxCaptionSource[]): void {
      insertCaptionSources(objectId, sources);
    },
    upsertLabelRefs(objectId: number | bigint, refs: LabelRefInput[]): void {
      insertLabelRefs(objectId, refs || []);
    },
    /**
     * Replaces the object's ax_method_source rows, unless they are the same: each row rewritten leaves its old terms
     * behind in the trigram index, and a run that reads every form or table again for one new column would add 3% to it.
     */
    upsertMethodSources(objectId: number | bigint, rows: MethodSourceRow[]): void {
      const wanted = rows.map((r) => [r.kind, r.ord, r.method, r.ownerKind, r.ownerName, r.ownerType, r.source, r.line]);
      const held = (readMethodSources.all(objectId) as Record<string, unknown>[]).map((row) => Object.values(row));
      if (held.length === wanted.length && held.every((row, i) => row.every((value, column) => value === wanted[i][column]))) return;
      deleteMethodSources.run(objectId);
      for (const r of wanted) insertMethodSource.run(objectId, ...r);
    },
    upsertLabels(labels: LabelInput[], sourceFile: string): void {
      if (!labels || labels.length === 0) {
        deleteLabelsBySource(sourceFile);
        return;
      }
      insertLabels(labels, sourceFile);
    },
    /** Inserts only labels no source currently provides; returns how many were added. */
    fillMissingLabels(labels: LabelInput[], sourceFile: string): number {
      let added = 0;
      const sourceId = labelSourceId(sourceFile);
      for (const item of labels) {
        added += Number(insertMissingLabel.run(item.labelId, item.language || 'en-US', item.value, sourceId).changes);
      }
      return added;
    },
    countLabelsFromSource(sourceFile: string): number {
      const id = knownLabelSourceId(sourceFile);
      return id ? (countLabelsBySource.get(id) as { count: number }).count : 0;
    },
    updateLabelSourceMtime(sourceFile: string, fileMtime: number, labelCount: number = 0, fileSize: number | null = null): void {
      upsertLabelSourceMtime.run(sourceFile, fileMtime, labelCount, fileSize);
    },
    deleteXrefsFrom(fromType: string, fromName: string): void {
      deleteXrefsByFrom.run(fromType, fromName);
    },
    upsertXrefs(xrefs: XrefInput[]): void {
      if (xrefs && xrefs.length > 0) insertXrefs(xrefs);
    },
  };
}

/*
 * Triggers keep ax_fts and ax_labels_fts in step with their content tables, so
 * an index run that changes a few files updates only those rows. A run that
 * rewrites most rows (a first build, --force, or recovery from an interrupted
 * run) drops them, then rebuilds the FTS table once and recreates them.
 */
export function createObjectFtsTriggers(db: Database): void {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS ax_objects_fts_ai AFTER INSERT ON ax_objects BEGIN
      INSERT INTO ax_fts(rowid, name, type, package) VALUES (new.id, new.name, new.type, new.package);
    END;
    CREATE TRIGGER IF NOT EXISTS ax_objects_fts_ad AFTER DELETE ON ax_objects BEGIN
      INSERT INTO ax_fts(ax_fts, rowid, name, type, package) VALUES ('delete', old.id, old.name, old.type, old.package);
    END;
    CREATE TRIGGER IF NOT EXISTS ax_objects_fts_au AFTER UPDATE OF name, type, package ON ax_objects
    WHEN old.name IS NOT new.name OR old.type IS NOT new.type OR old.package IS NOT new.package BEGIN
      INSERT INTO ax_fts(ax_fts, rowid, name, type, package) VALUES ('delete', old.id, old.name, old.type, old.package);
      INSERT INTO ax_fts(rowid, name, type, package) VALUES (new.id, new.name, new.type, new.package);
    END;
  `);
}

export function dropObjectFtsTriggers(db: Database): void {
  db.exec(`
    DROP TRIGGER IF EXISTS ax_objects_fts_ai;
    DROP TRIGGER IF EXISTS ax_objects_fts_ad;
    DROP TRIGGER IF EXISTS ax_objects_fts_au;
  `);
}

export function createLabelFtsTriggers(db: Database): void {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS ax_labels_fts_ai AFTER INSERT ON ax_labels BEGIN
      INSERT INTO ax_labels_fts(rowid, value) VALUES (new.id, new.value);
    END;
    CREATE TRIGGER IF NOT EXISTS ax_labels_fts_ad AFTER DELETE ON ax_labels BEGIN
      INSERT INTO ax_labels_fts(ax_labels_fts, rowid, value) VALUES ('delete', old.id, old.value);
    END;
    CREATE TRIGGER IF NOT EXISTS ax_labels_fts_au AFTER UPDATE OF value ON ax_labels
    WHEN old.value IS NOT new.value BEGIN
      INSERT INTO ax_labels_fts(ax_labels_fts, rowid, value) VALUES ('delete', old.id, old.value);
      INSERT INTO ax_labels_fts(rowid, value) VALUES (new.id, new.value);
    END;
  `);
}

export function dropLabelFtsTriggers(db: Database): void {
  db.exec(`
    DROP TRIGGER IF EXISTS ax_labels_fts_ai;
    DROP TRIGGER IF EXISTS ax_labels_fts_ad;
    DROP TRIGGER IF EXISTS ax_labels_fts_au;
  `);
}

export function rebuildFts(db: Database) {
  db.exec(`
    INSERT INTO ax_fts(ax_fts) VALUES('rebuild');
  `);
}

export function rebuildLabelsFts(db: Database) {
  db.exec(`
    INSERT INTO ax_labels_fts(ax_labels_fts) VALUES('rebuild');
  `);
}

/** Distinct package names currently present in the index. */
export function listPackages(db: Database): { package: string; objectCount: number }[] {
  return prepareCached(db, 
      `SELECT package AS "package", COUNT(*) AS objectCount
       FROM ax_objects
       WHERE package <> ''
       GROUP BY package
       ORDER BY package`
    )
    .all() as { package: string; objectCount: number }[];
}

const modelCounts = new WeakMap<Database, { signature: string; rows: { model: string; objectCount: number }[] }>();

/**
 * Distinct model names currently present in the index. No index covers the model column, so the count reads every
 * object row (10 seconds on a small hosted core, with every other caller waiting). The answer only changes when the
 * index does, so it is kept per connection and counted again after a write.
 */
export function listModels(db: Database): { model: string; objectCount: number }[] {
  const signature = dataSignature(db);
  const cached = modelCounts.get(db);
  if (cached?.signature === signature) return cached.rows.map((row) => ({ ...row }));
  const rows = prepareCached(db, 
      `SELECT model AS "model", COUNT(*) AS objectCount
       FROM ax_objects
       WHERE model <> ''
       GROUP BY model
       ORDER BY model`
    )
    .all() as { model: string; objectCount: number }[];
  modelCounts.set(db, { signature, rows });
  return rows.map((row) => ({ ...row }));
}

/**
 * The stored ids a label reference can have: `@MyLabels:Greeting` is stored as
 * `MyLabels:Greeting`; a legacy `@SYS1` as `SYS1`, or as `SYS:SYS1` when its
 * label file writes the id without the `@`.
 */
function labelIdCandidates(labelId: string): string[] {
  const cleanId = labelId.startsWith('@') ? labelId.substring(1) : labelId;
  const legacy = /^([A-Za-z]+)\d+$/.exec(cleanId);
  return legacy ? [cleanId, `${legacy[1]}:${cleanId}`] : [cleanId];
}

/**
 * Resolves a label reference, in `language` when given, otherwise preferring
 * `en-US` (Microsoft names over half of its English files `en-us`). Returns null when absent.
 */
export function resolveLabel(
  db: Database,
  labelId: string,
  language?: string
): { label_id: string; language: string; value: string } | null {
  const [first, second = first] = labelIdCandidates(labelId);
  const sql = language
    ? `SELECT label_id, language, value FROM ax_labels WHERE label_id IN (?, ?) AND language = ? COLLATE NOCASE
       ORDER BY label_id = ? DESC LIMIT 1`
    : `SELECT label_id, language, value FROM ax_labels WHERE label_id IN (?, ?)
       ORDER BY label_id = ? DESC, language = 'en-US' COLLATE NOCASE DESC LIMIT 1`;
  const params: SQLInputValue[] = language ? [first, second, language, first] : [first, second, first];
  const row = prepareCached(db, sql).get(...params) as { label_id: string; language: string; value: string } | undefined;
  return row ?? null;
}

/** Resolves a label ID for a specific language. Returns null when absent. */
export function resolveLabelByLanguage(
  db: Database,
  labelId: string,
  language: string
): { label_id: string; language: string; value: string } | null {
  return resolveLabel(db, labelId, language);
}

/** Label ids as `ax_labels` stores them -> every spelling an AOT `Label` property can use for them. */
export function labelReferences(labelId: string): string[] {
  const refs = [`@${labelId}`, labelId];
  // Legacy labels are stored as `SYS:SYS1234` and referenced as `@SYS1234`.
  const legacy = /^([A-Za-z]+):(\1\d+)$/.exec(labelId);
  if (legacy) refs.push(`@${legacy[2]}`, legacy[2]);
  return refs;
}

/**
 * Ids of the labels whose whole text is `text`, in any casing, in one language. Each index behind the connection is
 * searched on its own (the gateway's layered connection attaches two), because full-text tables are not layered; a
 * caller that needs the text a user sees resolves the label again.
 */
export function labelIdsWithText(db: Database, text: string, language: string): string[] {
  if (!/[\p{L}\p{N}]/u.test(text)) return [];
  const wanted = text.toLowerCase();
  const ids = new Set<string>();
  for (const { name } of db.prepare(`PRAGMA database_list`).all() as { name: string }[]) {
    const schema = `"${name.replace(/"/g, '""')}"`;
    if (!db.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE name = 'ax_labels_fts'`).get()) continue;
    const rows = prepareCached(db,
      `SELECT l.label_id, l.value FROM ${schema}.ax_labels_fts f JOIN ${schema}.ax_labels l ON l.id = f.rowid
       WHERE f.ax_labels_fts MATCH ? AND length(l.value) = length(?) AND l.language = ? COLLATE NOCASE`
    ).all(`^"${text.replace(/"/g, '""')}"`, text, language) as { label_id: string; value: string }[];
    for (const row of rows) if (row.value.toLowerCase() === wanted) ids.add(row.label_id);
  }
  return [...ids];
}

export interface LabelHit {
  label_id: string;
  language: string;
  value: string;
}

/**
 * Full-text label search backed by `ax_labels_fts`, falling back to a LIKE scan
 * when the FTS table is unavailable or the query has no usable tokens.
 */
/** Most full-text matches search_labels_fts ranks; a query with more is answered from the first ones found. */
export const LABEL_RANK_CAP = 20_000;

export function searchLabelsFts(
  db: Database,
  query: string,
  language?: string,
  limit: number = 20
): LabelHit[] {
  const likeSearch = (): LabelHit[] => searchLabelsSubstring(db, query, language, limit);

  // Any letter or digit, not only ASCII: LIKE ignores case for ASCII alone, so a Cyrillic or
  // Greek query has to reach FTS5 (whose tokenizer folds case in every script) to match.
  if (!/[\p{L}\p{N}]/u.test(query)) return likeSearch();

  try {
    const ftsQuery = `"${query.replace(/"/g, '""')}"`;
    // The best of the first LABEL_RANK_CAP matches: a word such as "the" is in 260,000 labels of the standard
    // application, and ranking them all took over a second on the hosted plan while every other call waited.
    // The language is tested inside the cap, so a word that is common in other languages too still fills it with
    // labels of the asked one. CROSS JOIN keeps the text index as the outer loop.
    const params: SQLInputValue[] = [ftsQuery];
    if (language) params.push(language);
    params.push(limit);
    const matches = language
      ? `SELECT f.rowid AS id, f.rank AS score FROM ax_labels_fts f CROSS JOIN ax_labels m ON m.id = f.rowid
          WHERE f.ax_labels_fts MATCH ? AND m.language = ? COLLATE NOCASE LIMIT ${LABEL_RANK_CAP}`
      : `SELECT rowid AS id, rank AS score FROM ax_labels_fts WHERE ax_labels_fts MATCH ? LIMIT ${LABEL_RANK_CAP}`;
    // Only the rows that are returned read their label.
    const sql = `
      SELECT l.label_id, l.language, l.value
      FROM (SELECT id, score FROM (${matches}) ORDER BY score, id LIMIT ?) h
      JOIN ax_labels l ON l.id = h.id
      ORDER BY h.score, h.id`;
    const rows = prepareCached(db, sql).all(...params) as unknown as LabelHit[];
    return rows.length > 0 ? rows : likeSearch();
  } catch {
    return likeSearch();
  }
}

export interface StaleEntry {
  name: string;
  type: string;
  file_path: string;
  db_mtime: number;
  fs_mtime: number | 'missing';
}

/**
 * Compares indexed `file_mtime` values against the files on disk, reporting
 * objects whose source changed since indexing or whose file is gone.
 *
 * `limit` caps the number of stale entries returned. `maxScan` caps how many
 * rows are examined so a healthy large index does not block the event loop.
 */
export async function getIndexStaleness(
  db: Database,
  limit: number = 100,
  maxScan: number = 1000
): Promise<StaleEntry[]> {
  const rows = prepareCached(db, `SELECT name, type, file_path, file_mtime FROM ax_objects ORDER BY name LIMIT ?`)
    .all(maxScan) as { name: string; type: string; file_path: string; file_mtime: number }[];

  const stale: StaleEntry[] = [];
  for (const row of rows) {
    if (stale.length >= limit) break;
    let fsMtime: number | 'missing';
    try {
      const stat = await fs.promises.stat(row.file_path);
      fsMtime = Math.floor(stat.mtimeMs);
    } catch {
      fsMtime = 'missing';
    }
    if (fsMtime === 'missing' || fsMtime > row.file_mtime) {
      stale.push({
        name: row.name,
        type: row.type,
        file_path: row.file_path,
        db_mtime: row.file_mtime,
        fs_mtime: fsMtime,
      });
    }
  }
  return stale;
}

/** `%value%` for a LIKE pattern with `\\` as the escape character. */
export function likeContains(value: string): string {
  return `%${value.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * Objects whose name, type or package starts with `query` (a prefix phrase, so
 * `Cust` finds `CustTable`), exact names first. When that finds nothing, falls
 * back to a substring match on the name (`Table` finds `CustTable`), then member names, the glossary and last
 * near misses of the name (`CustTabel`, `InvTransOrig`; rows carry `fuzzy`).
 */
export function searchSymbols(db: Database, query: string, type?: string, limit: number = 20) {
  const dotted = parseDottedQuery(query);
  if (dotted) {
    // An object named like the query (a table extension such as CustTable.Contoso) still comes first.
    const named = searchObjectsNamed(db, query, type, limit);
    const members = searchDotted(db, dotted, type, limit - named.length);
    if (named.length + members.length > 0) return [...named, ...members];
    // The object exists but has no such member (often a name a model made up): its closest members instead.
    const similar = searchSimilarMembers(db, dotted, type, limit);
    if (similar.length > 0) return similar;
  }
  let rows: unknown[] = [];
  if (/[\p{L}\p{N}]/u.test(query)) {
    try {
      rows = searchSymbolsFts(db, query, type, limit);
    } catch {
      // FTS5 syntax the phrase quoting does not cover; the LIKE search below still runs.
    }
  }
  if (rows.length > 0) return rows;

  const named = searchNamesSubstring(db, query, type, limit);
  if (named.length > 0) return named;
  const members = searchMembers(db, query, type, limit);
  if (members.length > 0) return members;
  // A business term no name contains ('open PO', 'supplier'): the curated glossary's objects, each row naming the term.
  const glossary = searchGlossary(db, query, type, limit);
  if (glossary.length > 0) return glossary;
  return searchFuzzy(db, query, type, limit);
}

/**
 * The full-text step of searchSymbols: names that start with `query`, best first, then objects whose type or package
 * starts with it. The two are read apart because a short word (`a`, `App`) starts a package or type name that most of
 * the index carries: ranking every one of those rows took 4 to 19 seconds on a small hosted core, on the thread that
 * answers every caller. Rows that match by type or package alone are all equally good, so they are taken in index
 * order and the read stops at `limit`.
 */
function searchSymbolsFts(db: Database, query: string, type: string | undefined, limit: number): unknown[] {
  // A quoted phrase with internal quotes doubled, as a prefix.
  const phrase = `"${query.replace(/"/g, '""')}"*`;
  const typeFilter = type ? ` AND o.type = ?` : '';
  const named = prepareCached(
    db,
    `SELECT o.name, o.type, o.package, o.id
       FROM ax_fts f
       JOIN ax_objects o ON o.id = f.rowid
      WHERE f.ax_fts MATCH ?${typeFilter}
      ORDER BY o.name = ? COLLATE NOCASE DESC, rank LIMIT ?`
  ).all(`{name} : ${phrase}`, ...(type ? [type] : []), query, limit) as { id: number | bigint }[];
  if (named.length >= limit) return named;
  const seen = new Set(named.map((row) => Number(row.id)));
  // Unordered, so SQLite stops at the limit; the names found above may come back and are skipped.
  const others = prepareCached(
    db,
    `SELECT o.name, o.type, o.package, o.id
       FROM ax_fts f
       JOIN ax_objects o ON o.id = f.rowid
      WHERE f.ax_fts MATCH ?${typeFilter}
      LIMIT ?`
  ).all(`{type package} : ${phrase}`, ...(type ? [type] : []), limit + named.length) as { id: number | bigint }[];
  return [...named, ...others.filter((row) => !seen.has(Number(row.id)))].slice(0, limit);
}

/**
 * Last resort for a name nothing else matched: near misses (`CustTabel`, `InvTransOrig`), each row saying how it
 * matched (`fuzzy`: typo or abbreviation) and, for a typo, how many edits away (`distance`).
 */
function searchFuzzy(db: Database, query: string, type: string | undefined, limit: number) {
  const matches = fuzzyNameMatches(db, query, { type, limit });
  if (matches.length === 0) return [];
  const rows = prepareCached(db, `SELECT name, type, package, id FROM ax_objects WHERE id = ?`);
  return matches.flatMap((m) => {
    const row = rows.get(m.id) as { name: string; type: string; package: string; id: number } | undefined;
    if (!row) return [];
    return [m.distance === undefined ? { ...row, fuzzy: m.kind } : { ...row, fuzzy: m.kind, distance: m.distance }];
  });
}

/**
 * For a dotted query whose object exists but has no member of that name: the object's closest fields and methods,
 * each row marked `memberMatch: 'similar'`. Prefix queries (`Cust*.x`) get none.
 */
function searchSimilarMembers(db: Database, query: DottedQuery, type: string | undefined, limit: number) {
  if (query.objectPrefix || query.memberPrefix || limit <= 0) return [];
  const objects = prepareCached(
    db,
    `SELECT name, type, package, id FROM ax_objects WHERE name = ? COLLATE NOCASE${type ? ' AND type = ?' : ''} ORDER BY id LIMIT 5`
  ).all(...(type ? [query.object, type] : [query.object])) as { name: string; type: string; package: string; id: number }[];
  const rows: Array<{ name: string; type: string; package: string; id: number; member: string; memberType: string; memberMatch: string }> = [];
  for (const object of objects) {
    const members = prepareCached(
      db,
      `SELECT name, 'Field' AS kind FROM ax_fields WHERE object_id = ? UNION ALL SELECT name, 'Method' AS kind FROM ax_methods WHERE object_id = ?`
    ).all(object.id, object.id) as { name: string; kind: string }[];
    const kinds = new Map(members.map((m) => [m.name, m.kind]));
    for (const member of closestMemberNames([...kinds.keys()], query.member, Math.min(5, limit))) {
      rows.push({ ...object, member, memberType: kinds.get(member) ?? 'Method', memberMatch: 'similar' });
    }
  }
  return rows.slice(0, limit);
}

/** `Object.member` with an optional trailing `*` on either part (`Cust*.ins*`, `CustTable.*`). */
export interface DottedQuery {
  object: string;
  objectPrefix: boolean;
  member: string;
  memberPrefix: boolean;
}

/** A query of the form `Object.member`, or null for any other query (one dot, X++ identifiers, optional `*`). */
export function parseDottedQuery(query: string): DottedQuery | null {
  const m = /^\s*([A-Za-z_]\w*)(\*?)\.(\w*)(\*?)\s*$/.exec(query);
  if (!m || (m[3] === '' && m[4] === '')) return null;
  return { object: m[1], objectPrefix: m[2] === '*', member: m[3], memberPrefix: m[4] === '*' || m[3] === '' };
}

function hasExtensionPoints(db: Database): boolean {
  return prepareCached(db, `SELECT 1 FROM sqlite_master WHERE name = 'ax_extension_points'`).get() !== undefined;
}

function searchObjectsNamed(db: Database, name: string, type: string | undefined, limit: number) {
  if (limit <= 0) return [];
  const sql = `SELECT name, type, package, id FROM ax_objects WHERE name = ? COLLATE NOCASE${type ? ' AND type = ?' : ''} ORDER BY name LIMIT ?`;
  return prepareCached(db, sql).all(...(type ? [name.trim(), type, limit] : [name.trim(), limit]));
}

/**
 * Members of the objects a dotted query names: fields and methods of `Object` (and of its extensions,
 * `Object.Suffix`, so a field a table extension adds is found under the table's name). Without `*` the object
 * name must match exactly and the member name is matched exactly or as a prefix; with `*` either part is a
 * prefix. Chain of Command wrappers of a matching method are listed under their extension class. Exact member
 * names rank first, then base objects before extensions, then shorter names. Each row says how its member
 * matched (`memberMatch`).
 */
export function searchDotted(db: Database, query: DottedQuery, type?: string, limit: number = 20) {
  if (limit <= 0) return [];
  const esc = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);
  const objectWhere = query.objectPrefix
    ? `(o.name LIKE ? ESCAPE '\\')`
    : `(o.name = ? COLLATE NOCASE OR (o.type LIKE '%Extension' AND o.name LIKE ? ESCAPE '\\'))`;
  const objectParams: SQLInputValue[] = query.objectPrefix
    ? [`${esc(query.object)}%`]
    : [query.object, `${esc(query.object)}.%`];
  const typeFilter = type ? ` AND o.type = ?` : '';
  const typeParams: SQLInputValue[] = type ? [type] : [];
  const memberPattern = `${esc(query.member)}%`;
  const branch = (table: string, kind: string) => `
    SELECT o.name, o.type, o.package, o.id, x.name AS member, '${kind}' AS memberType,
           CASE WHEN x.name = ? COLLATE NOCASE THEN 'exact' ELSE 'prefix' END AS memberMatch
    FROM ${table} x JOIN ax_objects o ON o.id = x.object_id
    WHERE ${objectWhere}${typeFilter} AND x.name LIKE ? ESCAPE '\\'`;
  // Chain of Command wrappers of the member, in classes that extend the object (ax_extension_points), after the object's own.
  const cocTarget = query.objectPrefix ? `e.target_name LIKE ? ESCAPE '\\'` : `e.target_name = ? COLLATE NOCASE`;
  const withCoc = (!type || type === 'Class') && hasExtensionPoints(db);
  const coc = withCoc
    ? ` UNION SELECT o.name, o.type, o.package, o.id, e.method AS member, 'Method' AS memberType,
           CASE WHEN e.method = ? COLLATE NOCASE THEN 'exact' ELSE 'prefix' END AS memberMatch
        FROM ax_extension_points e JOIN ax_objects o ON o.id = e.object_id
        WHERE e.kind = 'coc' AND e.method <> '' AND ${cocTarget} AND e.method LIKE ? ESCAPE '\\'`
    : '';
  const sql = `SELECT * FROM (${branch('ax_fields', 'Field')} UNION ALL ${branch('ax_methods', 'Method')}${coc})
    ORDER BY memberMatch = 'exact' DESC, type LIKE '%Extension' OR name LIKE '%\\_Extension' ESCAPE '\\', length(member), member, length(name), name LIMIT ?`;
  const branchParams = [query.member, ...objectParams, ...typeParams, memberPattern];
  const cocParams = withCoc ? [query.member, objectParams[0], memberPattern] : [];
  return prepareCached(db, sql).all(...branchParams, ...branchParams, ...cocParams, limit);
}

/**
 * Objects with a field or method whose name contains `query`, for a search no object name matches: a field
 * such as InventTable.ConSellable lives on a table or table extension, so a search for it finds that object.
 * Each row names the member (`member`, `memberType`); exact member names first, then shorter ones.
 */
export function searchMembers(db: Database, query: string, type?: string, limit: number = 20) {
  const typeFilter = type ? ` AND o.type = ?` : '';
  const sql = `
    SELECT * FROM (
    SELECT o.name, o.type, o.package, o.id, f.name AS member, 'Field' AS memberType
    FROM ax_fields f JOIN ax_objects o ON o.id = f.object_id
    WHERE f.name LIKE ? ESCAPE '\\'${typeFilter}
    UNION ALL
    SELECT o.name, o.type, o.package, o.id, m.name AS member, 'Method' AS memberType
    FROM ax_methods m JOIN ax_objects o ON o.id = m.object_id
    WHERE m.name LIKE ? ESCAPE '\\'${typeFilter}
    )
    ORDER BY member = ? COLLATE NOCASE DESC, length(member), member, name LIMIT ?`;
  const pattern = likeContains(query);
  const params: SQLInputValue[] = type ? [pattern, type, pattern, type, query, limit] : [pattern, pattern, query, limit];
  return prepareCached(db, sql).all(...params);
}

export interface ObjectRow {
  id: number;
  type: string;
  name: string;
  package: string;
  model: string;
  file_path: string;
  raw_xml: string | null;
  file_mtime: number;
}

export interface FieldRow {
  id: number;
  object_id: number;
  name: string;
  type: string | null;
  edt: string | null;
  label_id: string | null;
  mandatory: number;
  allow_edit: number;
  data_source: string;
  data_field: string;
}

export interface MethodRow {
  id: number;
  object_id: number;
  name: string;
  access_modifier: string;
  return_type: string | null;
  params: AxParam[];
  is_static: number;
  is_abstract: number;
}

export interface ObjectDetails extends ObjectRow {
  fields: FieldRow[];
  methods: MethodRow[];
  enumValues: { name: string; value: string | null; label_id: string | null }[];
  dataSources: { name: string; table_name: string | null }[];
  controls: { name: string; type: string | null; parent_name: string | null }[];
  properties: Record<string, string>;
}

/** Names of fields that indexed table extensions (`Table.Suffix`) add to `tableName`. */
export function getTableExtensionFieldNames(db: Database, tableName: string): string[] {
  const escaped = tableName.replace(/[\\%_]/g, (c) => `\\${c}`);
  const rows = prepareCached(db, 
      `SELECT DISTINCT f.name FROM ax_fields f JOIN ax_objects o ON o.id = f.object_id
       WHERE o.type = 'TableExtension' AND lower(o.name) LIKE ? ESCAPE '\\'`
    )
    .all(`${escaped.toLowerCase()}.%`) as { name: string }[];
  return rows.map((r) => r.name);
}

/** An indexed table extension (`Table.Suffix`) with the fields it adds. */
export interface TableExtensionDetails {
  name: string;
  package: string;
  model: string;
  fields: FieldRow[];
}

/** Indexed table extensions (`Table.Suffix`) of `tableName`, ordered by name, each with the fields it adds. */
export function getTableExtensions(db: Database, tableName: string): TableExtensionDetails[] {
  const escaped = tableName.replace(/[\\%_]/g, (c) => `\\${c}`);
  const extensions = prepareCached(db, 
      `SELECT id, name, package, model FROM ax_objects
       WHERE type = 'TableExtension' AND lower(name) LIKE ? ESCAPE '\\' ORDER BY name`
    )
    .all(`${escaped.toLowerCase()}.%`) as unknown as Pick<ObjectRow, 'id' | 'name' | 'package' | 'model'>[];
  const fieldsOf = prepareCached(db, `SELECT * FROM ax_fields WHERE object_id = ? ORDER BY id`);
  return extensions.map(({ id, name, package: pkg, model }) => ({
    name,
    package: pkg,
    model,
    fields: fieldsOf.all(id) as unknown as FieldRow[],
  }));
}

/** Resolves the indexed object row without loading its fields, methods or other children. */
export function getObjectHeader(db: Database, name: string, type: string): ObjectRow | null {
  // X++ names are case-insensitive: an exact match wins, otherwise any casing.
  const obj = (prepareCached(db, `SELECT * FROM ax_objects WHERE name = ? AND type = ?`).get(name, type) ??
    prepareCached(db, `SELECT * FROM ax_objects WHERE name = ? COLLATE NOCASE AND type = ? ORDER BY name LIMIT 1`).get(name, type)) as
    ObjectRow | undefined;
  return obj ?? null;
}

/** Levenshtein distance, early-exiting once it exceeds `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/**
 * "Did you mean" candidates for a name that did not resolve, all of the same type: near misses first (a typo or a
 * CamelCase abbreviation, from the in-memory name index in fuzzyNames.ts), then names that contain the input or
 * share its head or tail. Advisory only: no caller substitutes a suggestion for the name it was given.
 */
export function suggestObjectNames(db: Database, name: string, type: string, limit = 5): string[] {
  const near = fuzzyNameMatches(db, name, { type, limit }).map((m) => m.name);
  if (near.length >= limit) return near;
  const rest = containedObjectNames(db, name, type, limit).filter((n) => !near.includes(n));
  return [...near, ...rest].slice(0, limit);
}

/**
 * Names of `type` that contain the input or share its head or tail, scored by edit distance (at most 200 read, in
 * index order). Read from the in-memory name list: the same test as `name LIKE` in SQL took 0.1 s a name on the
 * hosted plan, on the thread every other call waits for.
 */
function containedObjectNames(db: Database, name: string, type: string, limit: number): string[] {
  const q = name.trim().toLowerCase();
  if (q.length < 2) return [];
  const head = q.slice(0, Math.min(3, q.length));
  const tail = q.slice(-Math.min(4, q.length));
  const rows: { name: string }[] = [];
  for (const [lower, original] of namesOfType(db, type)) {
    if (!lower.startsWith(head) && !lower.includes(q) && !lower.endsWith(tail)) continue;
    rows.push({ name: original });
    if (rows.length === 200) break;
  }
  const max = Math.max(2, Math.floor(q.length / 3));
  return rows
    .map((r) => {
      const n = r.name.toLowerCase();
      const dist = editDistance(q, n, max + 4);
      const contains = n.includes(q) || q.includes(n);
      return { name: r.name, score: contains ? Math.min(dist, max) - 0.5 : dist, ok: contains || dist <= max };
    })
    .filter((c) => c.ok)
    .sort((a, b) => a.score - b.score || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map((c) => c.name);
}

/**
 * Not-found message with "Did you mean" suggestions drawn from the index. A kernel type (NoYes, RecId, Object) has
 * no row in any index, yet it exists: the answer says so and suggests nothing, because a similar name is a wrong one.
 */
export function notFoundMessage(db: Database, label: string, name: string, type: string): string {
  const kernel = kernelTypeNote(name, type);
  if (kernel) return kernel;
  const base = `${label} ${name} not found.`;
  const hints = suggestObjectNames(db, name, type);
  return hints.length ? `${base} Did you mean: ${hints.join(', ')}? (use search_symbols to browse)` : base;
}

export function getObjectByName(db: Database, name: string, type: string): ObjectDetails | null {
  const obj = getObjectHeader(db, name, type);
  if (!obj) return null;

  const fields = prepareCached(db, `SELECT * FROM ax_fields WHERE object_id = ?`).all(obj.id) as unknown as FieldRow[];
  const methods = prepareCached(db, `SELECT * FROM ax_methods WHERE object_id = ?`).all(obj.id) as unknown as (Omit<
    MethodRow,
    'params'
  > & { params: string | null })[];
  const enumValues = prepareCached(db, `SELECT name, value, label_id FROM ax_enum_values WHERE object_id = ?`)
    .all(obj.id) as unknown as ObjectDetails['enumValues'];
  const dataSources = prepareCached(db, `SELECT name, table_name FROM ax_datasources WHERE object_id = ?`)
    .all(obj.id) as unknown as ObjectDetails['dataSources'];
  const controls = prepareCached(db, `SELECT name, type, parent_name FROM ax_form_controls WHERE object_id = ?`)
    .all(obj.id) as unknown as ObjectDetails['controls'];
  const propRows = prepareCached(db, `SELECT key, value FROM ax_properties WHERE object_id = ?`).all(obj.id) as {
    key: string;
    value: string;
  }[];
  const properties: Record<string, string> = {};
  for (const row of propRows) properties[row.key] = row.value;

  return {
    ...obj,
    fields,
    methods: methods.map((m) => ({ ...m, params: JSON.parse(m.params || '[]') as AxParam[] })),
    enumValues,
    dataSources,
    controls,
    properties,
  };
}

export interface SecurityGrantInput {
  kind: string;
  objectType: string;
  objectName: string;
  childName?: string;
  grants: string[];
}

export interface SecurityGrantRow {
  kind: string;
  target_type: string;
  target_name: string;
  child_name: string;
  grants: string;
}

/** Entry-point and data-entity grants of a privilege, in file order. */
export function getSecurityGrants(db: Database, privilegeName: string): SecurityGrantRow[] {
  const privilege = getObjectHeader(db, privilegeName, 'SecurityPrivilege');
  if (!privilege) return [];
  return prepareCached(db, 
      `SELECT kind, target_type, target_name, child_name, grants
         FROM ax_security_grants WHERE object_id = ? ORDER BY id`
    )
    .all(privilege.id) as unknown as SecurityGrantRow[];
}

/** Outgoing cross-references of one object, optionally filtered by kind. */
export function getXrefsFrom(db: Database, name: string, type: string, xrefKind?: string): Xref[] {
  let sql = `SELECT * FROM ax_xref WHERE from_name = ? COLLATE NOCASE AND from_type = ?`;
  const params: SQLInputValue[] = [name, type];
  if (xrefKind !== undefined) {
    sql += ` AND xref_kind = ?`;
    params.push(xrefKind);
  }
  return prepareCached(db, sql).all(...params) as unknown as Xref[];
}

export function getXrefsTo(
  db: Database,
  name: string,
  type: string,
  limit?: number,
  xrefKind?: string
): Xref[] {
  let sql = `SELECT * FROM ax_xref WHERE to_name = ? COLLATE NOCASE AND to_type = ?`;
  const params: SQLInputValue[] = [name, type];
  if (xrefKind !== undefined) {
    sql += ` AND xref_kind = ?`;
    params.push(xrefKind);
  }
  if (limit !== undefined) {
    sql += ` LIMIT ?`;
    params.push(limit);
  }
  return prepareCached(db, sql).all(...params) as unknown as Xref[];
}

export function getAllObjects(db: Database, type?: string, pkg?: string, offset: number = 0, limit: number = 50) {
  let sql = `SELECT id, type, name, package, model, file_path, file_mtime FROM ax_objects WHERE 1=1`;
  const params: SQLInputValue[] = [];

  if (type) {
    sql += ` AND type = ?`;
    params.push(type);
  }
  if (pkg) {
    sql += ` AND package = ?`;
    params.push(pkg);
  }

  sql += ` ORDER BY type, name, id LIMIT ? OFFSET ?`;
  params.push(limit, offset);

  return prepareCached(db, sql).all(...params);
}
