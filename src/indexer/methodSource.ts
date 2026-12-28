import { getMeta, likeContains, META_KEYS, prepareCached, setMeta, type Database } from './db.js';
import { extractFormMethodSources, extractMethodSources, type XppMethodOwnerKind, type XppMethodSource, type XppOwnedMethodSource } from '../xpp/scanner.js';
import { trigramUsable } from './trigram.js';

/**
 * Method source index (Spike S4 / B2).
 *
 * `ax_method_source` keeps the X++ of every method (and class declaration) of the element types with code, as the
 * tools read it from element XML: `extractMethodSources` (the plain list: find_field_access,
 * check_xpp_best_practices) and, for forms, `extractFormMethodSources` (each method with its owner: get_method_source).
 * A form whose two lists agree stores one set of rows used for both; otherwise each list has its own rows (`kind`).
 * The tools then read rows instead of parsing XML, and a hosted bundle can leave raw XML out.
 *
 * `ax_source_tri` is a trigram index over the stored source (external content, detail none) for substring search.
 *
 * Compatibility, as for the label trigram tables: no schema version bump and no artifact-contract change. Readers
 * use the rows when the `method_source_version` marker is set, and fall back per object to the element XML when an
 * object has no rows but still has XML (an older bundle, or a custom index not yet re-read). The trigram table is
 * used only when it is in the connection's own `main` schema; the gateway's layered connection scans the layered
 * view of the rows instead.
 */

export const METHOD_SOURCE_VERSION = 1;

/** The element types with X++ source (the same list and order as CODE_TYPES in src/tools/codeQuality.ts). */
export const SOURCE_TYPES: readonly string[] = ['Class', 'Table', 'Form', 'DataEntity', 'View', 'Map', 'Query'];
const SOURCE_TYPE_SET = new Set(SOURCE_TYPES);

export const isSourceType = (type: string): boolean => SOURCE_TYPE_SET.has(type);

/** Bit flags of `kind`: in the plain list, in the owned (form) list. */
export const PLAIN = 1;
export const OWNED = 2;

/** One stored method. */
export interface MethodSourceRow {
  kind: number;
  ord: number;
  method: string;
  ownerKind: XppMethodOwnerKind | '';
  ownerName: string;
  ownerType: string;
  source: string;
  /** 1-based line of the XML file where the source starts; 0 when it could not be placed. */
  line: number;
}

export function createMethodSourceSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ax_method_source (
      id INTEGER PRIMARY KEY,
      object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
      kind INTEGER NOT NULL DEFAULT 1,
      ord INTEGER NOT NULL DEFAULT 0,
      method_name TEXT NOT NULL,
      owner_kind TEXT NOT NULL DEFAULT '',
      owner_name TEXT NOT NULL DEFAULT '',
      owner_type TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL,
      line_offset INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_ax_method_source_object_id ON ax_method_source(object_id, ord);
  `);
}

/** Places each source in the XML, in order, as a 1-based line; 0 when the text is not found verbatim. */
function lineFinder(xml: string): (source: string) => number {
  let cursor = 0;
  let line = 1;
  return (source) => {
    if (!source) return 0;
    const at = xml.indexOf(source, cursor);
    if (at < 0) return 0;
    for (let i = cursor; i < at; i++) if (xml.charCodeAt(i) === 10) line++;
    cursor = at;
    return line;
  };
}

const sameList = (plain: XppMethodSource[], owned: XppOwnedMethodSource[]) =>
  plain.length === owned.length && plain.every((m, i) => m.name === owned[i].name && m.source === owned[i].source);

/** The rows an element's XML gives (pure; runs on the index worker threads). */
export function extractMethodSourceRows(type: string, xml: string): MethodSourceRow[] {
  const plain = extractMethodSources(xml);
  const lineOf = lineFinder(xml);
  const plainRow = (m: XppMethodSource, ord: number, kind: number): MethodSourceRow => ({
    kind, ord, method: m.name, ownerKind: '', ownerName: '', ownerType: '', source: m.source, line: lineOf(m.source),
  });
  if (type !== 'Form') return plain.map((m, i) => plainRow(m, i, PLAIN));

  const owned = extractFormMethodSources(xml);
  const ownedRow = (m: XppOwnedMethodSource, ord: number, kind: number): MethodSourceRow => ({
    kind, ord, method: m.name, ownerKind: m.owner.kind, ownerName: m.owner.name ?? '', ownerType: m.owner.controlType ?? '',
    source: m.source, line: lineOf(m.source),
  });
  if (sameList(plain, owned)) return owned.map((m, i) => ownedRow(m, i, PLAIN | OWNED));
  const ownedRows = owned.map((m, i) => ownedRow(m, i, OWNED));
  const again = lineFinder(xml);
  return [...ownedRows, ...plain.map((m, i) => ({ ...plainRow(m, i, PLAIN), line: again(m.source) }))];
}

// ---- Build side -------------------------------------------------------------------------------------------------

const TRI = 'ax_source_tri';

export function createSourceTrigramTable(db: Database): void {
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${TRI}
    USING fts5(source, content='ax_method_source', content_rowid='id', tokenize='trigram', detail='none')`);
}

export function dropSourceTrigramTriggers(db: Database): void {
  db.exec(`
    DROP TRIGGER IF EXISTS ax_method_source_tri_ai;
    DROP TRIGGER IF EXISTS ax_method_source_tri_ad;
    DROP TRIGGER IF EXISTS ax_method_source_tri_au;
  `);
}

export function createSourceTrigramTriggers(db: Database): void {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS ax_method_source_tri_ai AFTER INSERT ON ax_method_source BEGIN
      INSERT INTO ${TRI}(rowid, source) VALUES (new.id, new.source);
    END;
    CREATE TRIGGER IF NOT EXISTS ax_method_source_tri_ad AFTER DELETE ON ax_method_source BEGIN
      INSERT INTO ${TRI}(${TRI}, rowid, source) VALUES ('delete', old.id, old.source);
    END;
    CREATE TRIGGER IF NOT EXISTS ax_method_source_tri_au AFTER UPDATE OF source ON ax_method_source
    WHEN old.source IS NOT new.source BEGIN
      INSERT INTO ${TRI}(${TRI}, rowid, source) VALUES ('delete', old.id, old.source);
      INSERT INTO ${TRI}(rowid, source) VALUES (new.id, new.source);
    END;
  `);
}

export function rebuildSourceTrigram(db: Database): void {
  db.exec(`INSERT INTO ${TRI}(${TRI}) VALUES ('rebuild')`);
}

export function clearMethodSourceReady(db: Database): void {
  prepareCached(db, `DELETE FROM ax_meta WHERE key = ?`).run(META_KEYS.methodSourceVersion);
}

export function markMethodSourceReady(db: Database): void {
  setMeta(db, META_KEYS.methodSourceVersion, String(METHOD_SOURCE_VERSION));
}

// ---- Read side --------------------------------------------------------------------------------------------------

export interface MethodSourceCapability {
  /** The marker is set: every element with code was indexed with its rows. */
  rows: boolean;
  /** ax_source_tri is in this connection's own main schema. */
  trigram: boolean;
}

function tableVisible(db: Database, name: string): boolean {
  try {
    prepareCached(db, `SELECT 1 FROM ${name} LIMIT 0`);
    return true;
  } catch {
    return false;
  }
}

export function methodSourceCapability(db: Database): MethodSourceCapability {
  let version: number;
  try {
    version = Number(getMeta(db, META_KEYS.methodSourceVersion));
  } catch {
    version = 0;
  }
  const rows = Number.isSafeInteger(version) && version >= 1 && tableVisible(db, 'ax_method_source');
  const trigram =
    rows && prepareCached(db, `SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ?`).get(TRI) !== undefined;
  return { rows, trigram };
}

interface StoredRow {
  kind: number;
  method_name: string;
  owner_kind: string;
  owner_name: string;
  owner_type: string;
  source: string;
  line_offset: number;
}

function storedRows(db: Database, objectId: number | bigint, flag: number): StoredRow[] {
  if (!tableVisible(db, 'ax_method_source')) return [];
  return prepareCached(
    db,
    `SELECT kind, method_name, owner_kind, owner_name, owner_type, source, line_offset
       FROM ax_method_source WHERE object_id = ? AND (kind & ?) <> 0 ORDER BY ord, id`
  ).all(objectId, flag) as unknown as StoredRow[];
}

/** Whether the object still carries XML (a NULL check reads no overflow pages). */
function hasRawXml(db: Database, objectId: number | bigint): boolean {
  const row = prepareCached(db, `SELECT raw_xml IS NOT NULL AS present FROM ax_objects WHERE id = ?`).get(objectId) as
    | { present: number }
    | undefined;
  return row?.present === 1;
}

/**
 * Stored rows for the object, or null when the caller must read the element XML instead: no rows, and either the
 * index has no method source marker or the object still has XML (rows not written for it yet).
 */
function rowsOrNull(db: Database, objectId: number | bigint, flag: number): StoredRow[] | null {
  const rows = storedRows(db, objectId, flag);
  if (rows.length > 0) return rows;
  if (!methodSourceCapability(db).rows || hasRawXml(db, objectId)) return null;
  return rows;
}

/** The plain method list (extractMethodSources) of an object from its rows, or null to read XML. */
export function storedPlainMethods(db: Database, objectId: number | bigint): XppMethodSource[] | null {
  const rows = rowsOrNull(db, objectId, PLAIN);
  return rows && rows.map((r) => ({ name: r.method_name, source: r.source }));
}

/** The owned (form) method list (extractFormMethodSources) of an object from its rows, or null to read XML. */
export function storedOwnedMethods(db: Database, objectId: number | bigint): XppOwnedMethodSource[] | null {
  const rows = rowsOrNull(db, objectId, OWNED);
  return (
    rows &&
    rows.map((r) => {
      const kind = (r.owner_kind || 'form') as XppMethodOwnerKind;
      const owner = {
        kind,
        ...(kind !== 'form' ? { name: r.owner_name } : {}),
        ...(r.owner_type ? { controlType: r.owner_type } : {}),
      };
      return { name: r.method_name, source: r.source, owner, qualifiedName: kind === 'form' ? r.method_name : `${r.owner_name}.${r.method_name}` };
    })
  );
}

export interface ObjectWithSource {
  id: number | bigint;
  type: string;
  name: string;
  /** When known: the rows of the object the text index offers for the text. Its other methods do not contain it. */
  methodIds?: (number | bigint)[];
}

/**
 * The declaration (when the object has one) and the methods of `methodIds`, in stored order: what a scan for one
 * word needs of an object, without reading the source of its other methods.
 */
export function storedPlainMethodsByIds(db: Database, objectId: number | bigint, methodIds: readonly (number | bigint)[]): XppMethodSource[] {
  const first = prepareCached(
    db,
    `SELECT m.id, m.ord, m.method_name, m.source FROM ax_method_source m WHERE m.object_id = ?1 AND (m.kind & ${PLAIN}) <> 0 ORDER BY m.ord LIMIT 1`
  ).get(objectId) as { id: number | bigint; ord: number; method_name: string; source: string } | undefined;
  // One row at a time by its id: a list in the statement cost more than the reads it saves on small objects.
  const byId = prepareCached(
    db,
    `SELECT m.id, m.ord, m.method_name, m.source FROM ax_method_source m WHERE m.id = ?1 AND m.object_id = ?2 AND (m.kind & ${PLAIN}) <> 0`
  );
  const rows: { id: number | bigint; ord: number; method_name: string; source: string }[] = [];
  for (const id of methodIds) {
    const row = byId.get(id, objectId) as (typeof rows)[number] | undefined;
    if (row) rows.push(row);
  }
  if (first?.method_name === 'classDeclaration' && !rows.some((row) => Number(row.id) === Number(first.id))) rows.push(first);
  return rows.sort((a, b) => a.ord - b.ord).map((row) => ({ name: row.method_name, source: row.source }));
}

/**
 * Up to `limit` objects of `types` whose stored plain source contains `text` (LIKE), in the order the text index gives
 * them, not by name: taking the first by name means reading every method that contains the text (100,000 for a
 * field such as RecId on the standard application), which took 10 s and more on the hosted plan. With `names`, only
 * objects of those names (any casing) count, and the source of the others is not read at all.
 */
export function firstObjectsWithSource(
  db: Database,
  text: string,
  types: readonly string[],
  options: { limit: number; names?: readonly string[] }
): ObjectWithSource[] {
  // Every parameter is numbered: a bare ? after ?4 would take the next number wherever it stands in the text.
  const typeList = types.map((_, i) => `?${i + 5}`).join(', ');
  const { trigram } = methodSourceCapability(db);
  const useTri = trigram && trigramUsable(text);
  if (useTri && options.names && /^\w{3,}$/.test(text)) {
    // Under this many rows the single query below reads them all sooner than the named objects' rows are listed.
    const match = trigramTerms(text);
    const many = prepareCached(db, `SELECT COUNT(*) AS n FROM (SELECT rowid FROM ${TRI} WHERE ${TRI} MATCH ?1 LIMIT ?2)`).get(match, NAMED_SCAN_MIN_ROWS + 1) as { n: number };
    if (many.n > NAMED_SCAN_MIN_ROWS) {
      const offered = prepareCached(db, `SELECT rowid AS id FROM ${TRI} WHERE ${TRI} MATCH ?1`).all(match) as unknown as { id: number | bigint }[];
      return firstNamedObjectsWithSource(db, text, types, options.names, options.limit, offered.map((row) => row.id));
    }
  }
  // CASE fixes the order of the tests: the cheap ones first, the read of the method's source only for a row that
  // passed them. As plain AND terms SQLite is free to run the LIKE first.
  const wanted = `CASE WHEN (m.kind & ${PLAIN}) <> 0 AND o.type IN (${typeList})
        AND (?3 IS NULL OR o.name COLLATE NOCASE IN (SELECT value FROM json_each(?3)))
      THEN m.source LIKE ?2 ESCAPE '\\' ELSE 0 END`;
  const sql = useTri
    ? `SELECT DISTINCT o.id, o.type, o.name FROM ${TRI} t JOIN ax_method_source m ON m.id = t.rowid JOIN ax_objects o ON o.id = m.object_id
        WHERE t.source LIKE ?1 AND ${wanted} LIMIT ?4`
    : `SELECT DISTINCT o.id, o.type, o.name FROM ax_method_source m JOIN ax_objects o ON o.id = m.object_id
        WHERE ?1 IS NOT NULL AND ${wanted} LIMIT ?4`;
  return prepareCached(db, sql).all(
    `%${text.replace(/[%_\\]/g, '_')}%`,
    likeContains(text),
    options.names ? JSON.stringify(options.names) : null,
    options.limit,
    ...types
  ) as unknown as { id: number | bigint; type: string; name: string }[];
}

/** Rows the text index offers before a scan for named objects goes row by row (firstNamedObjectsWithSource). */
const NAMED_SCAN_MIN_ROWS = 5_000;

/** Every trigram of `text` (a word of three characters or more) as its own term: the rows that hold them all. */
function trigramTerms(text: string): string {
  const lower = text.toLowerCase();
  const terms = new Set<string>();
  for (let i = 0; i + 3 <= lower.length; i++) terms.add(`"${lower.slice(i, i + 3)}"`);
  return [...terms].join(' AND ');
}

/**
 * firstObjectsWithSource for a list of names, through the text index. The single query above reads the stored row
 * of every method the index offers (100,000 for RecId) before it can tell whose method it is, and with a name list
 * most are thrown away: 27 s on the hosted plan for a field of a much used table. Here the methods of the named
 * objects are listed first, from the object index alone; the text index then gives row ids only, and a source is read
 * just for a row that is one of them and whose object was not found yet. Same objects, in the same order, each with
 * the rows the index offers for it, so the caller need not read its other methods.
 */
function firstNamedObjectsWithSource(
  db: Database,
  text: string,
  types: readonly string[],
  names: readonly string[],
  limit: number,
  offered: readonly (number | bigint)[]
): ObjectWithSource[] {
  const objects = prepareCached(
    db,
    `SELECT o.id, o.type, o.name FROM ax_objects o
      WHERE o.name COLLATE NOCASE IN (SELECT value FROM json_each(?1)) AND o.type IN (SELECT value FROM json_each(?2))`
  ).all(JSON.stringify(names), JSON.stringify(types)) as unknown as { id: number | bigint; type: string; name: string }[];
  if (objects.length === 0) return [];
  const byId = new Map(objects.map((o) => [Number(o.id), o]));
  // Index only: idx_ax_method_source_object_id holds the object and the row id.
  const ownerOf = new Map<number, number>();
  const methodIds = prepareCached(db, `SELECT m.id, m.object_id FROM ax_method_source m WHERE m.object_id IN (SELECT value FROM json_each(?1))`);
  // all(), not iterate(): a cached statement is shared, and a second caller would reset a running iterator.
  for (const row of methodIds.all(JSON.stringify([...byId.keys()])) as unknown as { id: number | bigint; object_id: number | bigint }[]) {
    ownerOf.set(Number(row.id), Number(row.object_id));
  }
  const contains = prepareCached(db, `SELECT 1 FROM ax_method_source m WHERE m.id = ?1 AND (m.kind & ${PLAIN}) <> 0 AND m.source LIKE ?2 ESCAPE '\\'`);
  const like = likeContains(text);
  const found = new Map<number, ObjectWithSource>();
  /** Rows offered for an object before one of them was read and held the text. */
  const pending = new Map<number, (number | bigint)[]>();
  for (const id of offered) {
    const row = { id };
    const owner = ownerOf.get(Number(row.id));
    if (owner === undefined) continue;
    const known = found.get(owner);
    if (known) {
      known.methodIds!.push(row.id);
      continue;
    }
    // Past the limit only the objects already found still collect their rows.
    if (found.size >= limit) continue;
    const earlier = pending.get(owner) ?? [];
    earlier.push(row.id);
    if (contains.get(row.id, like)) {
      found.set(owner, { ...byId.get(owner)!, methodIds: earlier });
      pending.delete(owner);
    } else {
      pending.set(owner, earlier);
    }
  }
  return [...found.values()];
}

export interface SourceHitRow {
  object_id: number;
  type: string;
  name: string;
  kind: number;
  method_name: string;
  owner_kind: string;
  owner_name: string;
  source: string;
  line_offset: number;
}

/**
 * Methods whose source contains `text` (LIKE), in object name and method order, at most `limit`; through
 * ax_source_tri when available. Forms are read from their owned list, other types from the plain list.
 *
 * When more than `limit` methods match, the ones returned are the first `limit` the text index gives (its own row
 * order), not the first by name: taking the first by name means reading and sorting every match, which took 5 to
 * 15 s on the standard application for a common text such as "select" (129,000 methods).
 */
export function methodsWithSource(
  db: Database,
  text: string,
  options: { types: readonly string[]; objectName?: string; limit: number }
): SourceHitRow[] {
  const typeList = options.types.map(() => '?').join(', ');
  const like = likeContains(text);
  const { trigram } = methodSourceCapability(db);
  // With one object named, its own methods are read through the object index: a handful of rows. The trigram index
  // would instead visit every method that contains the text (tens of thousands for a common name such as TransDate)
  // and only then drop the other objects, which took over 5 s on the standard application.
  const useTri = trigram && trigramUsable(text) && !options.objectName;
  const columns = 'm.object_id, o.type, o.name, m.kind, m.method_name, m.owner_kind, m.owner_name, m.source, m.line_offset';
  const kindOk = `(m.kind & (CASE WHEN o.type = 'Form' THEN ${OWNED} ELSE ${PLAIN} END)) <> 0`;
  const order = 'ORDER BY o.name, o.type, m.ord, m.id';
  const sql = useTri
    ? // The inner query stops at `limit` matches in the text index's order; only those are then put in name order.
      `SELECT ${columns}
      FROM (SELECT m.id AS id FROM ${TRI} t JOIN ax_method_source m ON m.id = t.rowid JOIN ax_objects o ON o.id = m.object_id
        WHERE t.source LIKE ? AND m.source LIKE ? ESCAPE '\\' AND o.type IN (${typeList}) AND ${kindOk}
        ORDER BY t.rowid LIMIT ?) h
      JOIN ax_method_source m ON m.id = h.id JOIN ax_objects o ON o.id = m.object_id ${order}`
    : `SELECT ${columns}
      FROM ax_method_source m JOIN ax_objects o ON o.id = m.object_id
      WHERE ? IS NOT NULL AND m.source LIKE ? ESCAPE '\\' AND o.type IN (${typeList}) AND ${kindOk}
        ${options.objectName ? 'AND o.name = ? COLLATE NOCASE' : ''}
      ${order} LIMIT ?`;
  const params = [`%${text.replace(/[%_\\]/g, '_')}%`, like, ...options.types, ...(options.objectName ? [options.objectName] : []), options.limit];
  return prepareCached(db, sql).all(...params) as unknown as SourceHitRow[];
}
