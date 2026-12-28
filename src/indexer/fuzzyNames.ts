import type { Database } from './db.js';
import { dataSignature } from './dataSignature.js';

/**
 * Fuzzy object-name matching (plan Track C1.2): misspelled names and CamelCase abbreviations.
 *
 * - Typos: an in-memory trigram index over every name in `ax_objects` (one packed Int32Array of postings).
 *   A query collects the names sharing enough of its trigrams, then ranks them by optimal string alignment
 *   distance (Damerau-Levenshtein with adjacent swaps).
 * - Abbreviations: `InvTransOrig` finds `InventTransOrigin`. Each CamelCase word of the query must start a word of
 *   the name, in order, beginning with the first. Candidates come from a binary search over the names sorted
 *   case-insensitively, so only names starting with the query's first word are read.
 *
 * Measured on the real 10.0.2790.105 index (191,046 objects, `npm run bench:fuzzy`): one-typo and two-typo names
 * found first 99.7% of the time at 0.9 ms median; abbreviations 98.9% at 0.2 ms; build 0.5 s and 23 MB of postings.
 *
 * The index is built on the first call for a connection and dropped when the connection's data changes: a write on
 * this connection (`total_changes()`) or a commit by another one (`PRAGMA <schema>.data_version` of every attached
 * schema, so the gateway's layered connection notices a new custom index too). It is derived data only: no schema
 * change, nothing in the bundle. Results are advisory; callers never substitute them for the name they were given.
 */

export type FuzzyKind = 'typo' | 'abbreviation';

export interface FuzzyNameMatch {
  id: number;
  name: string;
  type: string;
  kind: FuzzyKind;
  /** Edit distance from the query, for typo matches. */
  distance?: number;
}

interface NameIndex {
  signature: string;
  ids: Float64Array;
  names: string[];
  types: Uint16Array;
  typeNames: string[];
  /** Trigram -> the object positions holding it, as views into one packed array. */
  postings: Map<string, Int32Array>;
  /** Object positions sorted by lower-cased name, for abbreviation prefix ranges. */
  order: Int32Array;
  /** Scratch counters, one per object, always left at zero between calls. */
  counts: Uint16Array;
}

const indexes = new WeakMap<Database, NameIndex>();

/** Padded trigrams, so short names and word edges get trigrams of their own. */
function trigrams(lower: string): Set<string> {
  const out = new Set<string>();
  const padded = `  ${lower} `;
  for (let i = 0; i + 3 <= padded.length; i++) out.add(padded.slice(i, i + 3));
  return out;
}

function buildIndex(db: Database, signature: string): NameIndex {
  const ids: number[] = [];
  const names: string[] = [];
  const typeOf: number[] = [];
  const typeNames: string[] = [];
  const typeIds = new Map<string, number>();
  const lists = new Map<string, number[]>();
  // iterate(): a full index is about 200,000 rows; a fresh statement, never a cached one (see prepareCached).
  for (const row of db.prepare(`SELECT id, name, type FROM ax_objects`).iterate() as Iterable<{ id: number | bigint; name: string; type: string }>) {
    if (typeof row.name !== 'string' || row.name.length === 0) continue;
    const at = names.length;
    let t = typeIds.get(row.type);
    if (t === undefined) {
      t = typeNames.length;
      typeIds.set(row.type, t);
      typeNames.push(row.type);
    }
    ids.push(Number(row.id));
    names.push(row.name);
    typeOf.push(t);
    for (const g of trigrams(row.name.toLowerCase())) {
      let list = lists.get(g);
      if (!list) lists.set(g, (list = []));
      list.push(at);
    }
  }
  let total = 0;
  for (const list of lists.values()) total += list.length;
  const packed = new Int32Array(total);
  const postings = new Map<string, Int32Array>();
  let offset = 0;
  for (const [g, list] of lists) {
    packed.set(list, offset);
    postings.set(g, packed.subarray(offset, offset + list.length));
    offset += list.length;
  }
  const lower = names.map((n) => n.toLowerCase());
  const order = Int32Array.from(names.keys()).sort((a, b) => (lower[a] < lower[b] ? -1 : lower[a] > lower[b] ? 1 : 0));
  return {
    signature,
    ids: Float64Array.from(ids),
    names,
    types: Uint16Array.from(typeOf),
    typeNames,
    postings,
    order,
    counts: new Uint16Array(names.length),
  };
}

function nameIndex(db: Database): NameIndex {
  const signature = dataSignature(db);
  const cached = indexes.get(db);
  if (cached && cached.signature === signature) return cached;
  const built = buildIndex(db, signature);
  indexes.set(db, built);
  return built;
}

/** Optimal string alignment distance, or max + 1 as soon as it must exceed max. */
export function osaDistance(a: string, b: string, max: number): number {
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;
  let before: number[] = [];
  let prev = Array.from({ length: lb + 1 }, (_, i) => i);
  for (let i = 1; i <= la; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= lb; j++) {
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, before[j - 2] + 1);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    before = prev;
    prev = cur;
  }
  return prev[lb];
}

/** Typo matching starts at this many characters: shorter names (`Tbl1`) are mostly a digit or a letter from another real name. */
export const MIN_TYPO_LENGTH = 5;

/** Edits allowed for a query: two, then one per four characters. */
export const maxTypoEdits = (query: string): number => Math.max(2, Math.floor(query.length / 4));

/** CamelCase words of a name: `TSTimesheetTable_RU` -> TS, Timesheet, Table, RU. */
export function nameWords(name: string): string[] {
  return name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) ?? [];
}

/** Whether each query word starts a name word, in order, the first query word starting the first name word. */
export function abbreviationMatches(query: readonly string[], name: readonly string[]): boolean {
  const from = (qi: number, ni: number): boolean => {
    if (qi === query.length) return true;
    for (let j = ni; j < name.length; j++) {
      if (name[j].startsWith(query[qi]) && from(qi + 1, j + 1)) return true;
      if (qi === 0) return false;
    }
    return false;
  };
  return query.length > 0 && from(0, 0);
}

function typoMatches(index: NameIndex, query: string, type: string | undefined, limit: number): FuzzyNameMatch[] {
  const q = query.toLowerCase();
  if (q.length < MIN_TYPO_LENGTH) return [];
  const max = maxTypoEdits(q);
  const grams = [...trigrams(q)];
  // One edit removes at most three of the query's trigrams.
  const need = Math.max(1, grams.length - 3 * max);
  const touched: number[] = [];
  const { counts } = index;
  for (const g of grams) {
    const list = index.postings.get(g);
    if (!list) continue;
    for (let i = 0; i < list.length; i++) {
      const at = list[i];
      if (counts[at]++ === 0) touched.push(at);
    }
  }
  const typeId = type === undefined ? -1 : index.typeNames.indexOf(type);
  const found: { at: number; distance: number }[] = [];
  for (const at of touched) {
    const shared = counts[at];
    counts[at] = 0;
    if (shared < need || (type !== undefined && index.types[at] !== typeId)) continue;
    const distance = osaDistance(q, index.names[at].toLowerCase(), max);
    if (distance <= max) found.push({ at, distance });
  }
  found.sort((a, b) => a.distance - b.distance || index.names[a.at].length - index.names[b.at].length || compare(index.names[a.at], index.names[b.at]));
  return found.slice(0, limit).map(({ at, distance }) => ({ ...entry(index, at, 'typo'), distance }));
}

function abbreviationMatchesIn(index: NameIndex, query: string, type: string | undefined, limit: number): FuzzyNameMatch[] {
  const qWords = nameWords(query).map((w) => w.toLowerCase());
  if (qWords.length < 2) return [];
  const first = qWords[0];
  const lowerAt = (k: number) => index.names[index.order[k]].toLowerCase();
  let lo = 0;
  let hi = index.order.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (lowerAt(mid) < first) lo = mid + 1;
    else hi = mid;
  }
  const typeId = type === undefined ? -1 : index.typeNames.indexOf(type);
  const found: { at: number; words: number }[] = [];
  for (let k = lo; k < index.order.length; k++) {
    const at = index.order[k];
    const name = index.names[at];
    if (!name.toLowerCase().startsWith(first)) break;
    if (type !== undefined && index.types[at] !== typeId) continue;
    const words = nameWords(name).map((w) => w.toLowerCase());
    if (abbreviationMatches(qWords, words)) found.push({ at, words: words.length });
  }
  found.sort((a, b) => a.words - b.words || index.names[a.at].length - index.names[b.at].length || compare(index.names[a.at], index.names[b.at]));
  return found.slice(0, limit).map(({ at }) => entry(index, at, 'abbreviation'));
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const entry = (index: NameIndex, at: number, kind: FuzzyKind): FuzzyNameMatch => ({
  id: index.ids[at],
  name: index.names[at],
  type: index.typeNames[index.types[at]],
  kind,
});

/**
 * The distinct names of one object type, lower case to name, from the in-memory index: what a "did you mean" scan
 * reads instead of asking SQLite for `name LIKE '%text%'`, which reads every object of the type from disk each time.
 */
export function namesOfType(db: Database, type: string): Map<string, string> {
  const index = nameIndex(db);
  let byType = typeNameLists.get(index);
  if (!byType) typeNameLists.set(index, (byType = new Map()));
  let names = byType.get(type);
  if (!names) {
    names = new Map();
    const typeId = index.typeNames.indexOf(type);
    if (typeId >= 0) {
      for (let at = 0; at < index.names.length; at++) {
        if (index.types[at] !== typeId) continue;
        const lower = index.names[at].toLowerCase();
        if (!names.has(lower)) names.set(lower, index.names[at]);
      }
    }
    byType.set(type, names);
  }
  return names;
}

/** Per name index, so the lists go when the index is rebuilt. */
const typeNameLists = new WeakMap<NameIndex, Map<string, Map<string, string>>>();

/**
 * Objects whose name is a near miss of `query`: names one edit away first, then abbreviations, then names further
 * away. Each object once. Typos need a query of MIN_TYPO_LENGTH characters, abbreviations two CamelCase words.
 */
export function fuzzyNameMatches(db: Database, query: string, options: { type?: string; limit?: number } = {}): FuzzyNameMatch[] {
  const q = query.trim();
  const limit = options.limit ?? 5;
  if (q.length < 3 || limit <= 0 || !/[A-Za-z]/.test(q)) return [];
  const index = nameIndex(db);
  if (index.names.length === 0) return [];
  const typos = typoMatches(index, q, options.type, limit);
  const abbreviations = abbreviationMatchesIn(index, q, options.type, limit);
  const ordered = [...typos.filter((m) => (m.distance ?? 0) <= 1), ...abbreviations, ...typos.filter((m) => (m.distance ?? 0) > 1)];
  const seen = new Set<number>();
  const out: FuzzyNameMatch[] = [];
  for (const m of ordered) {
    if (seen.has(m.id) || m.name.toLowerCase() === q.toLowerCase()) continue;
    seen.add(m.id);
    out.push(m);
    if (out.length >= limit) break;
  }
  return out;
}
