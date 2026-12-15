import type { SQLInputValue } from 'node:sqlite';
import { getMeta, likeContains, META_KEYS, prepareCached, setMeta, type Database, type LabelHit } from './db.js';

/**
 * Trigram substring indexes (Spike S3 / A3).
 *
 * - `ax_labels_tri`: label text, for the label languages in D365_INDEX_SEARCH_LANGUAGES (default en-US; `*` for
 *   all). Scoped because a trigram index of every language of a full SDK would grow the hosted bundle by hundreds of
 *   MiB.
 * - `ax_names_tri`: object names.
 *
 * Both are external-content FTS5 tables (`tokenize='trigram'`, `detail='none'`: the smallest form that still answers
 * `LIKE '%...%'` from the index). They only narrow the rows: every hit is checked again with the exact LIKE of the
 * plain scan, so an answer is the same rows in the same order as the scan it replaces, just found faster.
 *
 * Compatibility: no schema version bump and no artifact-contract change. Readers use a trigram table only when the
 * `trigram_version` marker in ax_meta is set and the table is in the connection's own `main` schema; anything else
 * (an older schema-3 bundle, a run that is rebuilding them, the gateway's layered connection, whose `main` holds
 * only views) falls back to the LIKE scan.
 */

export const TRIGRAM_VERSION = 1;

const LABEL_TABLE = 'ax_labels_tri';
const NAME_TABLE = 'ax_names_tri';

/** Creates the two trigram tables if missing. They stay empty until a run fills them. */
export function createTrigramTables(db: Database): void {
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS ${LABEL_TABLE}
      USING fts5(value, content='ax_labels', content_rowid='id', tokenize='trigram', detail='none');
    CREATE VIRTUAL TABLE IF NOT EXISTS ${NAME_TABLE}
      USING fts5(name, content='ax_objects', content_rowid='id', tokenize='trigram', detail='none');
  `);
}

const sqlString = (value: string): string => `'${value.replace(/'/g, "''")}'`;

/** `WHEN <row>.language IN (...)` for the scoped languages; nothing for `*`. */
function languageCondition(row: 'new' | 'old', languages: readonly string[]): string {
  if (languages.includes('*')) return '1';
  return `${row}.language COLLATE NOCASE IN (${languages.map(sqlString).join(', ')})`;
}

export function dropLabelTrigramTriggers(db: Database): void {
  db.exec(`
    DROP TRIGGER IF EXISTS ax_labels_tri_ai;
    DROP TRIGGER IF EXISTS ax_labels_tri_ad;
    DROP TRIGGER IF EXISTS ax_labels_tri_au;
  `);
}

export function dropNameTrigramTriggers(db: Database): void {
  db.exec(`
    DROP TRIGGER IF EXISTS ax_objects_tri_ai;
    DROP TRIGGER IF EXISTS ax_objects_tri_ad;
    DROP TRIGGER IF EXISTS ax_objects_tri_au;
  `);
}

/** Keeps ax_labels_tri current row by row for `languages` (label file changes between full rebuilds). */
export function createLabelTrigramTriggers(db: Database, languages: readonly string[]): void {
  dropLabelTrigramTriggers(db);
  db.exec(`
    CREATE TRIGGER ax_labels_tri_ai AFTER INSERT ON ax_labels WHEN ${languageCondition('new', languages)} BEGIN
      INSERT INTO ${LABEL_TABLE}(rowid, value) VALUES (new.id, new.value);
    END;
    CREATE TRIGGER ax_labels_tri_ad AFTER DELETE ON ax_labels WHEN ${languageCondition('old', languages)} BEGIN
      INSERT INTO ${LABEL_TABLE}(${LABEL_TABLE}, rowid, value) VALUES ('delete', old.id, old.value);
    END;
    CREATE TRIGGER ax_labels_tri_au AFTER UPDATE OF value, language ON ax_labels
    WHEN old.value IS NOT new.value OR old.language IS NOT new.language BEGIN
      INSERT INTO ${LABEL_TABLE}(${LABEL_TABLE}, rowid, value)
        SELECT 'delete', old.id, old.value WHERE ${languageCondition('old', languages)};
      INSERT INTO ${LABEL_TABLE}(rowid, value) SELECT new.id, new.value WHERE ${languageCondition('new', languages)};
    END;
  `);
}

export function createNameTrigramTriggers(db: Database): void {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS ax_objects_tri_ai AFTER INSERT ON ax_objects BEGIN
      INSERT INTO ${NAME_TABLE}(rowid, name) VALUES (new.id, new.name);
    END;
    CREATE TRIGGER IF NOT EXISTS ax_objects_tri_ad AFTER DELETE ON ax_objects BEGIN
      INSERT INTO ${NAME_TABLE}(${NAME_TABLE}, rowid, name) VALUES ('delete', old.id, old.name);
    END;
    CREATE TRIGGER IF NOT EXISTS ax_objects_tri_au AFTER UPDATE OF name ON ax_objects
    WHEN old.name IS NOT new.name BEGIN
      INSERT INTO ${NAME_TABLE}(${NAME_TABLE}, rowid, name) VALUES ('delete', old.id, old.name);
      INSERT INTO ${NAME_TABLE}(rowid, name) VALUES (new.id, new.name);
    END;
  `);
}

/** Refills ax_labels_tri with the labels of `languages` only. */
export function rebuildLabelTrigram(db: Database, languages: readonly string[]): void {
  db.exec(`INSERT INTO ${LABEL_TABLE}(${LABEL_TABLE}) VALUES ('delete-all')`);
  if (languages.includes('*')) {
    db.exec(`INSERT INTO ${LABEL_TABLE}(${LABEL_TABLE}) VALUES ('rebuild')`);
    return;
  }
  db.prepare(
    `INSERT INTO ${LABEL_TABLE}(rowid, value)
       SELECT id, value FROM ax_labels WHERE language COLLATE NOCASE IN (${languages.map(() => '?').join(', ')})`
  ).run(...languages);
}

export function rebuildNameTrigram(db: Database): void {
  db.exec(`INSERT INTO ${NAME_TABLE}(${NAME_TABLE}) VALUES ('rebuild')`);
}

/** Readers stop using the trigram tables until markTrigramReady (a run is about to rebuild them). */
export function clearTrigramReady(db: Database): void {
  prepareCached(db, `DELETE FROM ax_meta WHERE key = ?`).run(META_KEYS.trigramVersion);
}

export function markTrigramReady(db: Database, languages: readonly string[]): void {
  setMeta(db, META_KEYS.trigramLanguages, JSON.stringify(languages));
  setMeta(db, META_KEYS.trigramVersion, String(TRIGRAM_VERSION));
}

/** The languages the last run indexed, or null when it recorded none. */
export function recordedTrigramLanguages(db: Database): string[] | null {
  try {
    const parsed = JSON.parse(getMeta(db, META_KEYS.trigramLanguages) ?? 'null') as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    if (!parsed.every((l) => typeof l === 'string' && (l === '*' || /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/.test(l)))) return null;
    return parsed as string[];
  } catch {
    return null;
  }
}

export interface TrigramCapability {
  /** Languages ax_labels_tri covers (`*` for all), or null when labels must be scanned. */
  labelLanguages: string[] | null;
  names: boolean;
}

/** What this connection may read from the trigram tables (see the module comment). */
export function trigramCapability(db: Database): TrigramCapability {
  const none = { labelLanguages: null, names: false };
  let version: number;
  try {
    version = Number(getMeta(db, META_KEYS.trigramVersion));
  } catch {
    return none;
  }
  if (!Number.isSafeInteger(version) || version < 1) return none;
  const tables = new Set(
    (
      prepareCached(db, `SELECT name FROM main.sqlite_master WHERE type = 'table' AND name IN (?, ?)`).all(LABEL_TABLE, NAME_TABLE) as {
        name: string;
      }[]
    ).map((row) => row.name)
  );
  return {
    labelLanguages: tables.has(LABEL_TABLE) ? recordedTrigramLanguages(db) : null,
    names: tables.has(NAME_TABLE),
  };
}

/** A trigram index can only narrow a pattern with three characters in a row that are not LIKE wildcards. */
export function trigramUsable(query: string): boolean {
  let run = 0;
  for (const ch of query) {
    run = ch === '%' || ch === '_' || ch === '\\' ? 0 : run + 1;
    if (run >= 3) return true;
  }
  return false;
}

/**
 * The pattern handed to the trigram table: FTS5 takes no ESCAPE clause, so a literal `%`, `_` or `\` becomes `_`
 * (any one character). That matches every row the exact pattern does, and the exact LIKE removes the rest.
 */
const trigramPattern = (query: string): string => `%${query.replace(/[%_\\]/g, '_')}%`;

/**
 * A word-index (ax_labels_fts) query every label containing `query` matches, or null when there is none: the part
 * between the query's first and last ASCII separator holds whole words of the label, and the part after the last one
 * starts a word. The text before the first separator can end inside a word, so it is left out.
 */
export function wordPrefilter(query: string): string | null {
  const separator = /[\s!-/:-@[-`{-~]/;
  let first = -1;
  let last = -1;
  for (let i = 0; i < query.length; i++) {
    if (separator.test(query[i])) {
      if (first < 0) first = i;
      last = i;
    }
  }
  if (first < 0) return null;
  const tail = query.slice(last + 1);
  const phrase = `${query.slice(first + 1, last)} ${tail}`.trim();
  if (!/[\p{L}\p{N}]/u.test(phrase)) return null;
  return `"${phrase.replace(/"/g, '""')}"${tail ? '*' : ''}`;
}

interface LabelRow extends LabelHit {
  id: number;
}

const strip = (rows: LabelRow[], limit: number): LabelHit[] =>
  rows
    .sort((a, b) => a.id - b.id)
    .slice(0, limit)
    .map(({ label_id, language, value }) => ({ label_id, language, value }));

/**
 * Labels whose text contains `query` (LIKE, so ASCII case-insensitive), optionally in one language: the first `limit`
 * label rows in row order, exactly what a scan of ax_labels returns. Uses ax_labels_tri for the languages it covers
 * and, without a language, the word index as a prefilter for the others; scans what neither covers.
 */
export function searchLabelsSubstring(db: Database, query: string, language: string | undefined, limit: number): LabelHit[] {
  const like = likeContains(query);
  const scan = (extra: string, params: SQLInputValue[]): LabelRow[] =>
    prepareCached(
      db,
      `SELECT id, label_id, language, value FROM ax_labels WHERE value LIKE ? ESCAPE '\\' ${extra} ORDER BY id LIMIT ?`
    ).all(like, ...params, limit) as unknown as LabelRow[];

  const languages = trigramUsable(query) ? trigramCapability(db).labelLanguages : null;
  if (!languages) return strip(scan(language ? 'AND language = ? COLLATE NOCASE' : '', language ? [language] : []), limit);

  const all = languages.includes('*');
  const covered = (lang: string) => all || languages.some((l) => l.toLowerCase() === lang.toLowerCase());
  const viaTrigram = (extra: string, params: SQLInputValue[]): LabelRow[] =>
    prepareCached(
      db,
      `SELECT l.id, l.label_id, l.language, l.value FROM ${LABEL_TABLE} t JOIN ax_labels l ON l.id = t.rowid
        WHERE t.value LIKE ? AND l.value LIKE ? ESCAPE '\\' ${extra} ORDER BY t.rowid LIMIT ?`
    ).all(trigramPattern(query), like, ...params, limit) as unknown as LabelRow[];

  if (language) {
    return strip(covered(language) ? viaTrigram('AND l.language = ? COLLATE NOCASE', [language]) : scan('AND language = ? COLLATE NOCASE', [language]), limit);
  }
  const hits = viaTrigram('', []);
  if (all) return strip(hits, limit);

  // The languages the trigram table leaves out.
  const others = `language COLLATE NOCASE NOT IN (${languages.map(() => '?').join(', ')})`;
  const words = getMeta(db, META_KEYS.ftsPending) === '1' ? null : wordPrefilter(query);
  let rest: LabelRow[] | null = null;
  if (words) {
    try {
      rest = prepareCached(
        db,
        `SELECT l.id, l.label_id, l.language, l.value FROM ax_labels_fts f JOIN ax_labels l ON l.id = f.rowid
          WHERE ax_labels_fts MATCH ? AND l.value LIKE ? ESCAPE '\\' AND l.${others} ORDER BY f.rowid LIMIT ?`
      ).all(words, like, ...languages, limit) as unknown as LabelRow[];
    } catch {
      rest = null;
    }
  }
  rest ??= scan(`AND ${others}`, languages);
  return strip([...hits, ...rest], limit);
}

export interface NameRow {
  name: string;
  type: string;
  package: string;
  id: number | bigint;
}

/**
 * Objects whose name contains `query` (LIKE), shortest names first: through ax_names_tri when this connection has
 * it, otherwise a scan of ax_objects. Same rows, same order.
 */
export function searchNamesSubstring(db: Database, query: string, type: string | undefined, limit: number): NameRow[] {
  const like = likeContains(query);
  const params: SQLInputValue[] = type ? [like, type, limit] : [like, limit];
  if (trigramUsable(query) && trigramCapability(db).names) {
    return prepareCached(
      db,
      `SELECT o.name, o.type, o.package, o.id FROM ${NAME_TABLE} t JOIN ax_objects o ON o.id = t.rowid
        WHERE t.name LIKE ? AND o.name LIKE ? ESCAPE '\\' ${type ? 'AND o.type = ?' : ''}
        ORDER BY length(o.name), o.name, o.id LIMIT ?`
    ).all(trigramPattern(query), ...params) as unknown as NameRow[];
  }
  return prepareCached(
    db,
    `SELECT name, type, package, id FROM ax_objects WHERE name LIKE ? ESCAPE '\\' ${type ? 'AND type = ?' : ''}
      ORDER BY length(name), name, id LIMIT ?`
  ).all(...params) as unknown as NameRow[];
}
