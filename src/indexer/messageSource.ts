/**
 * find_message_source: from the text of a runtime message (an infolog line, an error dialog) to the labels
 * that produce it and the code that uses those labels. `%1`..`%9` in a label match any text, so a message
 * with filled-in values still finds its label.
 */
import type { SQLInputValue } from 'node:sqlite';
import type { Database } from './db.js';
import { getMeta, LABEL_REFS_VERSION, META_KEYS, prepareCached } from './db.js';

export type MessageMatchKind = 'exact' | 'contained' | 'partial';

export interface LabelUsage {
  /** Where the label is used: `code` (method source) or `element` (a field, object or enum value label). */
  via: 'code' | 'element';
  objectType: string;
  objectName: string;
  /** Method (code), or field / enum value / property (element). */
  member: string;
  /** 1-based line in the method source; 0 for element labels. */
  line: number;
  package: string;
  model: string;
}

export interface MessageMatch {
  labelId: string;
  /** How code references it: `@File:Id` or `@SYS123`. */
  reference: string;
  language: string;
  value: string;
  match: MessageMatchKind;
  /** 0..1: 1 for an exact match, lower for a label found inside the text or sharing words with it. */
  score: number;
  /** Text each placeholder stood for in the message, for exact and contained matches. */
  placeholders: Record<string, string>;
  usages: LabelUsage[];
  /** Usages in the index, before `usageLimit`. */
  usageCount: number;
}

export interface MessageSourceResult {
  text: string;
  language: string | null;
  matches: MessageMatch[];
  notes: string[];
}

export interface MessageSourceQuery {
  text: string;
  language?: string;
  limit: number;
  usageLimit: number;
}

/** Candidates read from full-text search before scoring. */
const CANDIDATES = 200;
/** Words sent to full-text search; the longest ones carry the most signal. */
const MAX_WORDS = 12;
/** Partial matches below this score are noise. */
const MIN_PARTIAL_SCORE = 0.15;

const collapse = (value: string) => value.replace(/\s+/g, ' ').trim();

/** Words of a message without digits (those are usually filled-in values). */
function wordsOf(text: string): string[] {
  const words = (text.toLowerCase().match(/[\p{L}][\p{L}\p{N}_'-]*/gu) ?? []).filter(
    (word) => word.length >= 2 && !/\p{N}/u.test(word)
  );
  return [...new Set(words)];
}

const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The label as literal parts with a `%1`..`%9` placeholder between each two: `literals` has one entry more than
 * `placeholders`, and an entry is empty where the label starts or ends with a placeholder (or has two in a row).
 * Whitespace is collapsed to single spaces; `matchLabel` expects the same of the text.
 */
interface LabelPattern {
  literals: string[];
  placeholders: string[];
  literalLength: number;
}

export function labelPattern(value: string): LabelPattern {
  const parts = collapse(value).split(/(%[1-9])/);
  const literals: string[] = [];
  const placeholders: string[] = [];
  let literalLength = 0;
  for (const part of parts) {
    if (/^%[1-9]$/.test(part)) placeholders.push(part);
    else {
      literalLength += part.length;
      literals.push(part);
    }
  }
  return { literals, placeholders, literalLength };
}

const literalSource = (literal: string) => literal.split(' ').map(escapeRe).join('\\s+');

/**
 * Matches the label against the text (whitespace collapsed, as `collapse` does) and returns what each placeholder stands for, or null. `whole`: the label
 * must explain the whole text; otherwise it may sit anywhere inside it.
 *
 * Each literal part is looked up once, at its first place after the one before it, so the work grows with the
 * length of the text. One regex with a lazy group per placeholder gives the same answer (the first place of each
 * part is what the lazy groups settle on), but when the text does not match it tries every combination of places:
 * three placeholders already cost the cube of the text's length, on the thread that serves every caller.
 */
export function matchLabel(pattern: LabelPattern, text: string, whole: boolean): string[] | null {
  const { literals } = pattern;
  const last = literals.length - 1;
  const groups: string[] = [];
  let position = 0;
  for (let i = 0; i <= last; i++) {
    const literal = literals[i];
    const anchoredStart = whole && i === 0;
    const anchoredEnd = whole && i === last;
    let start = position;
    let end = position;
    if (literal === '') {
      // Nothing to find: a placeholder at the very start, at the very end, or right after another one.
      if (anchoredEnd) start = end = text.length;
    } else {
      const re = new RegExp(`${literalSource(literal)}${anchoredEnd ? '$' : ''}`, anchoredStart ? 'iuy' : 'iug');
      re.lastIndex = position;
      const found = re.exec(text);
      if (!found) return null;
      start = found.index;
      end = start + found[0].length;
    }
    if (i > 0) groups.push(text.slice(position, start));
    else if (anchoredStart && start !== 0) return null;
    position = end;
  }
  // A label that is one literal and explains the whole text must also end where the text ends.
  if (whole && position !== text.length) return null;
  return groups;
}

interface Scored {
  match: MessageMatchKind;
  score: number;
  placeholders: Record<string, string>;
}

function captured(groups: string[], names: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  names.forEach((name, i) => {
    if (out[name] === undefined) out[name] = (groups[i] ?? '').trim();
  });
  return out;
}

/** How well a label value explains the message text. */
function scoreLabel(value: string, text: string, messageWords: string[]): Scored | null {
  // A closing period or exclamation mark on either side does not decide a match.
  const pattern = labelPattern(value.replace(/[\s.!]+$/, ''));
  if (pattern.literalLength === 0) return null; // "%1" alone matches anything
  // One space for every run of whitespace, as in the label: a literal part then has one place to match, not several.
  const plain = collapse(text);
  const exact = matchLabel(pattern, plain.replace(/[\s.!]+$/, ''), true);
  if (exact) return { match: 'exact', score: 1, placeholders: captured(exact, pattern.placeholders) };
  const inside = matchLabel(pattern, plain, false);
  // One word ("Customer") inside a message proves nothing; a phrase does.
  if (inside && wordsOf(value.replace(/%[1-9]/g, ' ')).length >= 2) {
    // The label is part of a longer message (a prefix, a concatenation): the larger its share, the better.
    const share = Math.min(1, pattern.literalLength / text.length);
    return { match: 'contained', score: 0.5 + 0.4 * share, placeholders: captured(inside, pattern.placeholders) };
  }
  const labelWords = wordsOf(value.replace(/%[1-9]/g, ' '));
  if (labelWords.length === 0 || messageWords.length === 0) return null;
  const message = new Set(messageWords);
  const shared = labelWords.filter((word) => message.has(word)).length;
  if (shared === 0) return null;
  const precision = shared / labelWords.length;
  const recall = shared / messageWords.length;
  const score = (0.5 * (2 * precision * recall)) / (precision + recall);
  return score >= MIN_PARTIAL_SCORE ? { match: 'partial', score, placeholders: {} } : null;
}

interface LabelRow {
  label_id: string;
  language: string;
  value: string;
}

function candidates(db: Database, words: string[], language: string | undefined): LabelRow[] {
  if (words.length === 0) return [];
  const terms = [...words].sort((a, b) => b.length - a.length).slice(0, MAX_WORDS);
  const ftsQuery = terms.map((word) => `"${word.replace(/"/g, '""')}"`).join(' OR ');
  let sql = `SELECT l.label_id, l.language, l.value FROM ax_labels_fts f JOIN ax_labels l ON l.id = f.rowid
             WHERE f.ax_labels_fts MATCH ?`;
  const params: SQLInputValue[] = [ftsQuery];
  if (language) {
    sql += ` AND l.language = ? COLLATE NOCASE`;
    params.push(language);
  }
  sql += ` ORDER BY rank LIMIT ?`;
  params.push(CANDIDATES);
  try {
    return prepareCached(db, sql).all(...params) as unknown as LabelRow[];
  } catch {
    return [];
  }
}

const hasTable = (db: Database, table: string) =>
  prepareCached(db, `SELECT 1 FROM sqlite_master WHERE name = ?`).get(table) !== undefined;

/** Code and element usages of one label id (as ax_labels stores it), code first. */
export function findLabelUsages(db: Database, labelId: string, limit: number): { usages: LabelUsage[]; count: number } {
  const reference = `@${labelId}`;
  const parts: string[] = [];
  const params: SQLInputValue[] = [];
  if (hasTable(db, 'ax_label_refs')) {
    parts.push(`SELECT 'code' AS via, o.type AS objectType, o.name AS objectName, r.method AS member, r.line AS line,
                       o.package AS package, o.model AS model, 0 AS ord
                  FROM ax_label_refs r JOIN ax_objects o ON o.id = r.object_id
                 WHERE r.label_id = ? COLLATE NOCASE`);
    params.push(labelId);
  }
  // Each element lookup repeats the condition of its partial index (idx_ax_*_label_ref in db.ts) word for word:
  // without it SQLite reads every field, enum value and property, for each label, twice.
  parts.push(`SELECT 'element', o.type, o.name, f.name, 0, o.package, o.model, 1
                FROM ax_fields f JOIN ax_objects o ON o.id = f.object_id
               WHERE f.label_id = ? COLLATE NOCASE AND substr(f.label_id, 1, 1) = '@'`);
  params.push(reference);
  parts.push(`SELECT 'element', o.type, o.name, v.name, 0, o.package, o.model, 2
                FROM ax_enum_values v JOIN ax_objects o ON o.id = v.object_id
               WHERE v.label_id = ? COLLATE NOCASE AND substr(v.label_id, 1, 1) = '@'`);
  params.push(reference);
  parts.push(`SELECT 'element', o.type, o.name, p.key, 0, o.package, o.model, 3
                FROM ax_properties p JOIN ax_objects o ON o.id = p.object_id
               WHERE p.key IN ('label', 'caption', 'title') AND p.value = ? COLLATE NOCASE AND substr(p.value, 1, 1) = '@'`);
  params.push(reference);
  const union = parts.join(' UNION ALL ');
  const count = (prepareCached(db, `SELECT COUNT(*) AS n FROM (${union})`).get(...params) as { n: number }).n;
  const usages = prepareCached(db, 
      `SELECT via, objectType, objectName, member, line, package, model FROM (${union})
        ORDER BY ord, objectType, objectName COLLATE NOCASE, member COLLATE NOCASE LIMIT ?`
    )
    .all(...params, limit) as unknown as LabelUsage[];
  return { usages, count };
}

/** Whether label references were extracted by this index, and a note when they can be missing. */
export function labelRefsNote(db: Database): string | null {
  if (!hasTable(db, 'ax_label_refs')) {
    return 'This index was built by a version without label-reference extraction (no ax_label_refs table), so code usages are missing. Run the index command again with this version.';
  }
  let recorded = 0;
  try {
    recorded = Number(getMeta(db, META_KEYS.labelRefsVersion) ?? 0);
  } catch {
    return null;
  }
  return recorded < LABEL_REFS_VERSION
    ? 'The index was last built before label references were extracted, so code usages can be missing. Run the index command again; it re-reads objects with methods once.'
    : null;
}

/** Labels whose text produces `text`, best first, each with where it is used. */
export function findMessageSource(db: Database, query: MessageSourceQuery): MessageSourceResult {
  const text = collapse(query.text);
  const messageWords = wordsOf(text);
  const scored: (LabelRow & Scored)[] = [];
  for (const row of candidates(db, messageWords, query.language)) {
    const score = scoreLabel(row.value, text, messageWords);
    if (score) scored.push({ ...row, ...score });
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      a.value.length - b.value.length ||
      a.label_id.localeCompare(b.label_id) ||
      a.language.localeCompare(b.language)
  );
  const matches: MessageMatch[] = scored.slice(0, query.limit).map((row) => {
    const { usages, count } = findLabelUsages(db, row.label_id, query.usageLimit);
    return {
      labelId: row.label_id,
      reference: `@${row.label_id}`,
      language: row.language,
      value: row.value,
      match: row.match,
      score: Math.round(row.score * 1000) / 1000,
      placeholders: row.placeholders,
      usages,
      usageCount: count,
    };
  });

  const notes: string[] = [];
  const refsNote = labelRefsNote(db);
  if (refsNote) notes.push(refsNote);
  if (matches.length === 0) {
    notes.push(
      'No label text matches. The message may be a literal string in code, come from the kernel or a .NET assembly, ' +
        'or be built from several labels; try a distinctive part of it, or pass language when the message is not in en-US.'
    );
  } else if (!matches.some((m) => m.match !== 'partial')) {
    notes.push('Only partial matches (shared words): check the label text against the message before relying on it.');
  }
  notes.push(
    'Code usages are label references (@File:Id, @SYS123) in method source. A label passed through a variable, a macro or ' +
      'built at run time is not found; find_usages adds compiler call sites when an XRef snapshot is imported.'
  );
  return { text, language: query.language ?? null, matches, notes };
}
