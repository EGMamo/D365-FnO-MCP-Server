import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { META_KEYS, openDb, type Database } from '../indexer/db.js';
import type { StandardIndexStatus } from './types.js';
import { SqliteDatabase } from '../indexer/sqlite.js';


/**
 * Added to every id read from the custom index, so custom rows never collide with standard ones and a
 * child row still joins its own object. 2^40 leaves room for any standard index and stays an exact integer.
 */
export const CUSTOM_ID_OFFSET = 2 ** 40;

const STANDARD = 'std';
const CUSTOM = 'cus';

/**
 * A custom object hides the standard object of the same type and name (an overlayered object), with its
 * child rows. Names and label ids are compared case-insensitively: AOT identities are case-insensitive
 * everywhere else (COLLATE NOCASE), so a custom copy whose file differs in casing must still shadow the
 * standard row instead of leaking it through the union view.
 */
const shadowedObject = (alias: string) =>
  `EXISTS (SELECT 1 FROM ${STANDARD}.ax_objects so JOIN ${CUSTOM}.ax_objects co ON co.type = so.type AND co.name = so.name COLLATE NOCASE WHERE so.id = ${alias}.object_id)`;

interface LayerSpec {
  /** Columns that hold an id of the same index and get the custom offset. */
  ids: readonly string[];
  /** Condition on the standard row `s` that the custom index replaces; null keeps every standard row. */
  hidden: string | null;
  /** Added after standard indexes were already deployed: a standard index without it contributes no rows. */
  optional?: boolean;
}

/** Child tables of ax_objects: their own id and the object id are both offset. */
const CHILD: LayerSpec = { ids: ['id', 'object_id'], hidden: shadowedObject('s') };

/**
 * The tables the read-only tools join, and how the two layers combine in each. The full-text and trigram tables
 * (ax_fts, ax_labels_fts, ax_labels_tri, ax_names_tri) are not layered: the tools that search them (search_symbols,
 * search_labels, search_labels_fts) are merge tools and read each layer apart. Over this connection the trigram
 * tables are never used (they are not in its main schema; src/indexer/trigram.ts), so a search falls back to LIKE
 * over the layered views and cannot miss custom rows.
 */
const LAYERS: Readonly<Record<string, LayerSpec>> = {
  ax_objects: {
    ids: ['id'],
    hidden: `EXISTS (SELECT 1 FROM ${CUSTOM}.ax_objects c WHERE c.type = s.type AND c.name = s.name COLLATE NOCASE)`,
  },
  ax_fields: CHILD,
  ax_methods: CHILD,
  ax_enum_values: CHILD,
  ax_datasources: CHILD,
  ax_form_controls: CHILD,
  ax_menu_elements: { ...CHILD, optional: true },
  ax_form_layout: { ...CHILD, optional: true },
  ax_caption_sources: { ...CHILD, optional: true },
  ax_properties: CHILD,
  ax_security_grants: CHILD,
  ax_relations: { ...CHILD, optional: true },
  ax_extension_points: { ...CHILD, optional: true },
  ax_label_refs: { ...CHILD, optional: true },
  ax_method_source: { ...CHILD, optional: true },
  ax_object_rank: { ...CHILD, optional: true },
  ax_labels: {
    ids: ['id'],
    hidden: `EXISTS (SELECT 1 FROM ${CUSTOM}.ax_labels c WHERE c.label_id = s.label_id COLLATE NOCASE AND c.language = s.language COLLATE NOCASE)`,
  },
  ax_label_sources: { ids: [], hidden: null },
  ax_xref: {
    ids: ['id'],
    hidden: `EXISTS (SELECT 1 FROM ${CUSTOM}.ax_objects c WHERE c.type = s.from_type AND c.name = s.from_name COLLATE NOCASE)`,
  },
};

/** Names of the layered views; everything else the tools read comes from the standard index alone. @internal For tests. */
export const LAYERED_TABLES: readonly string[] = Object.keys(LAYERS);

export interface LayeredIndex {
  /** Read-only connection whose ax_* names see the standard and custom indexes as one. */
  readonly db: Database;
  status(): StandardIndexStatus;
  /**
   * Whether a reference chain names standard metadata only: its head a standard object, and every later
   * part a member of that object (method, field, enum value, datasource) or another standard object name.
   * When several standard objects share the head's name, one of them must prove the whole chain.
   * Reads the standard index alone (never the layered view), so custom names can never pass.
   */
  isStandardReference(chain: readonly string[]): boolean;
  /**
   * Whether `owner` names exactly one standard object (of type `type`, when one is given) and that object
   * declares `member` (a method or a field) itself. Inherited and kernel members are not declared, and an owner
   * name several standard objects share is ambiguous without a type, so both fail.
   */
  isStandardMember(owner: string, member: string, kind: 'method' | 'field', type?: string | null): boolean;
  close(): void;
}

/** What `doctor` reports about a standard index file. */
export interface StandardIndexFacts {
  objects: number;
  appVersion: string | null;
}

/**
 * Checks that a file can serve as the standard index by opening it exactly as the gateway does, over an empty
 * custom index in a scratch folder that is removed afterwards. The file is only read. Throws the gateway's own
 * error when it cannot be used (not SQLite, a missing table or column, a query that does not prepare).
 */
export function inspectStandardIndex(standardDbPath: string): StandardIndexFacts {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-standard-check-'));
  try {
    const customFile = path.join(scratch, 'custom_index.db');
    openDb(customFile).close();
    const layered = openLayeredIndex(standardDbPath, readOnlyFileUri(customFile));
    try {
      const { objects, appVersion } = layered.status();
      return { objects, appVersion };
    } finally {
      layered.close();
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** A SQLite URI for a database file, opened read-only. */
export function readOnlyFileUri(file: string): string {
  return `${pathToFileURL(path.resolve(file)).href}?mode=ro`;
}

const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;

function columnsOf(db: Database, schema: string, table: string): string[] {
  return (db.prepare(`PRAGMA ${schema}.table_info(${quote(table)})`).all() as { name: string }[]).map((c) => c.name);
}

/** The view of one table: standard rows the custom index does not replace, then the custom rows with offset ids. */
function layeredView(db: Database, table: string, spec: LayerSpec): string {
  const columns = columnsOf(db, STANDARD, table);
  const custom = new Set(columnsOf(db, CUSTOM, table));
  if (columns.length === 0) {
    if (!spec.optional || custom.size === 0) {
      throw new Error(`The standard index has no ${table} table; build it with this version's index command`);
    }
    const customOnly = [...custom].map((column) =>
      spec.ids.includes(column) ? `c.${quote(column)} + ${CUSTOM_ID_OFFSET} AS ${quote(column)}` : `c.${quote(column)}`
    );
    return `CREATE TEMP VIEW ${quote(table)} AS SELECT ${customOnly.join(', ')} FROM ${CUSTOM}.${quote(table)} c`;
  }
  // An index built by an older version can lack a column the other one has; the missing side reads NULL.
  const customColumns = columns.map((column) => {
    if (!custom.has(column)) return `NULL AS ${quote(column)}`;
    return spec.ids.includes(column) ? `c.${quote(column)} + ${CUSTOM_ID_OFFSET} AS ${quote(column)}` : `c.${quote(column)}`;
  });
  const standardRows = `SELECT ${columns.map((column) => `s.${quote(column)}`).join(', ')} FROM ${STANDARD}.${quote(table)} s`;
  const customRows = custom.size === 0 ? '' : ` UNION ALL SELECT ${customColumns.join(', ')} FROM ${CUSTOM}.${quote(table)} c`;
  return `CREATE TEMP VIEW ${quote(table)} AS ${standardRows}${spec.hidden ? ` WHERE NOT (${spec.hidden})` : ''}${customRows}`;
}

function readMeta(db: Database, key: string): string | null {
  try {
    const row = db.prepare(`SELECT value FROM ${STANDARD}.ax_meta WHERE key = ?`).get(key) as { value: string } | undefined;
    return row?.value ?? null;
  } catch {
    return null;
  }
}

/**
 * Opens the standard index read-only and lays the custom index over it. The connection has no file of its
 * own: the views live in its temp schema, which SQLite searches before the attached indexes, and the custom
 * index is read through `customUri` while the gateway's own connection keeps writing to it. Nothing is ever
 * written to either index through this connection.
 */
export function openLayeredIndex(standardDbPath: string, customUri: string): LayeredIndex {
  const file = path.resolve(standardDbPath);
  if (!fs.statSync(file).isFile()) throw new Error('The standard index path is not a file');

  const db = new SqliteDatabase(':memory:');
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA temp_store = MEMORY');
    // An in-memory custom index is shared through SQLite's shared cache; reading without table locks keeps a
    // tool call from failing with SQLITE_LOCKED while the custom index refreshes (calls wait for that anyway).
    db.exec('PRAGMA read_uncommitted = 1');
    db.prepare(`ATTACH DATABASE ? AS ${STANDARD}`).run(readOnlyFileUri(file));
    db.prepare(`ATTACH DATABASE ? AS ${CUSTOM}`).run(customUri);
    db.exec(`PRAGMA ${STANDARD}.cache_size = -65536`);
    db.exec(`PRAGMA ${STANDARD}.mmap_size = 268435456`);
    for (const [table, spec] of Object.entries(LAYERS)) db.exec(layeredView(db, table, spec));
  } catch (err) {
    db.close();
    throw err;
  }

  // A query below that does not prepare (an index from another version lacking a column) must not leave the
  // standard file attached: on Windows an open handle keeps it from being replaced or deleted.
  try {
    const objects = (db.prepare(`SELECT COUNT(*) AS count FROM ${STANDARD}.ax_objects`).get() as { count: number }).count;
    const meta = {
      builtAt: readMeta(db, META_KEYS.builtAt),
      appVersion: readMeta(db, META_KEYS.appVersion),
      schemaVersion: readMeta(db, META_KEYS.schemaVersion),
    };

    // Reference chains are checked against the standard schema alone; results are cached because the
    // arguments of one agent session repeat the same few names.
    const standardObject = db.prepare(`SELECT id FROM ${STANDARD}.ax_objects WHERE name = ? COLLATE NOCASE LIMIT 1`);
    // Every standard object of one name (a Table and a Form are both called CustTable in the standard application).
    const standardObjectsNamed = db.prepare(`SELECT id FROM ${STANDARD}.ax_objects WHERE name = ? COLLATE NOCASE`);
    const objectMember = db.prepare(
      `SELECT 1 FROM ${STANDARD}.ax_methods WHERE object_id = ? AND name = ? COLLATE NOCASE
       UNION ALL SELECT 1 FROM ${STANDARD}.ax_fields WHERE object_id = ? AND name = ? COLLATE NOCASE
       UNION ALL SELECT 1 FROM ${STANDARD}.ax_enum_values WHERE object_id = ? AND name = ? COLLATE NOCASE
       UNION ALL SELECT 1 FROM ${STANDARD}.ax_datasources WHERE object_id = ? AND name = ? COLLATE NOCASE
       LIMIT 1`
    );
    // Tool arguments also carry AOT type names ("Table", "Class", ...): a closed standard vocabulary, not a name.
    const standardTypes = new Set(
      (db.prepare(`SELECT DISTINCT type FROM ${STANDARD}.ax_objects`).all() as { type: string }[]).map((row) => row.type.toLowerCase())
    );
    const typedObject = db.prepare(`SELECT 1 FROM ${STANDARD}.ax_objects WHERE name = ? COLLATE NOCASE AND type = ? COLLATE NOCASE LIMIT 1`);
    const referenceCache = new Map<string, boolean>();
    const isStandardReference = (chain: readonly string[]): boolean => {
      if (chain.length === 0) return false;
      const key = chain.join('.').toLowerCase();
      const cached = referenceCache.get(key);
      if (cached !== undefined) return cached;
      // A type word is safe on its own and never vouches for what follows it: "Table" passes, and
      // "Table.CustTable" only when CustTable is a standard table; "Table.Anything.more" never does.
      const typeQualified =
        standardTypes.has(chain[0].toLowerCase()) &&
        (chain.length === 1 || (chain.length === 2 && typedObject.get(chain[1], chain[0]) !== undefined));
      // Several standard objects can share the head's name. One of them must prove the whole chain: every later
      // part a member it declares (or a standard object name), never members collected from different owners.
      const heads = typeQualified ? [] : (standardObjectsNamed.all(chain[0]) as { id: number }[]);
      const listed =
        typeQualified ||
        heads.some((head) =>
          chain
            .slice(1)
            .every((part) => objectMember.get(head.id, part, head.id, part, head.id, part, head.id, part) !== undefined || standardObject.get(part) !== undefined)
        );
      referenceCache.set(key, listed);
      return listed;
    };

    // An explicit owner/member pair (className + methodName, table + field): the owner must name exactly one standard
    // object (of that type, when one is given), and that object must declare the member itself, in the standard
    // index alone. An owner name several standard objects share is ambiguous without a type, so it is not proven.
    const ownerObjects = db.prepare(
      `SELECT id FROM ${STANDARD}.ax_objects WHERE name = ? COLLATE NOCASE AND (? IS NULL OR type = ? COLLATE NOCASE) LIMIT 2`
    );
    const declares = {
      method: db.prepare(`SELECT 1 FROM ${STANDARD}.ax_methods WHERE object_id = ? AND name = ? COLLATE NOCASE LIMIT 1`),
      field: db.prepare(`SELECT 1 FROM ${STANDARD}.ax_fields WHERE object_id = ? AND name = ? COLLATE NOCASE LIMIT 1`),
    };
    const isStandardMember = (owner: string, member: string, kind: 'method' | 'field', type?: string | null): boolean => {
      const owners = ownerObjects.all(owner, type ?? null, type ?? null) as { id: number }[];
      return owners.length === 1 && declares[kind].get(owners[0].id, member) !== undefined;
    };

    return {
      db,
      // The file name only: the folder can name the developer's machine layout.
      status: () => ({ fileName: path.basename(file), objects, ...meta }),
      isStandardReference,
      isStandardMember,
      close() {
        if (db.isOpen) db.close();
      },
    };
  } catch (err) {
    db.close();
    throw err;
  }
}
