/**
 * Fuzzy name search on a real index (exploration for Track C1.2, "did you mean").
 *
 *   npm run bench:fuzzy -- --db path/to/index.db
 *   npm run bench:fuzzy -- --db path/to/index.db --queries 2000 --out fuzzy.json
 *   npm run bench:fuzzy -- --db path/to/index.db --examples        # also print sample queries and answers
 *
 * Opens the index read-only and changes nothing. It samples object names from ax_objects (weighted toward the types
 * people look up: Table, Class, DataEntity, Form, Enum, Edt), makes one or two typos in each, and asks each approach
 * for five suggestions of the same type. A hit is the original name among the five.
 *
 *   current     suggestObjectNames of the build in dist/ (on master before fuzzyNames.ts: LIKE on head, whole and tail,
 *               200 rows, edit distance; with it: the shipped fuzzy index first)
 *   shipped     fuzzyNameMatches from dist/ (src/indexer/fuzzyNames.ts), when the build has it, on typos and on
 *               abbreviations (shippedAbbrev)
 *   sqliteTri   ax_names_tri MATCH an OR of the query's trigrams, ORDER BY rank, top 200 reranked (when the table
 *               exists; slow, so it gets at most --sqlite-queries queries)
 *   memory      an in-memory trigram index (packed Int32Array postings), candidates by shared-trigram count,
 *               reranked by Damerau-Levenshtein (optimal string alignment)
 *   abbrev      abbreviated names (each CamelCase word cut to 3-5 letters: InventTransOrigin -> InvTraOri) against
 *               a word-prefix matcher over the same type's names
 *
 * The JSON holds counts, rates and timings, no object names (unless --examples), so it can be shared.
 */
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function parseArgs(argv) {
  const opts = { db: null, queries: 1000, sqliteQueries: 200, out: null, examples: false, seed: 7, dist: path.join(REPO, 'dist') };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, '');
    const take = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`--${key} needs a value.`);
      return value;
    };
    switch (key) {
      case 'db': opts.db = take(); break;
      case 'queries': opts.queries = Number(take()); break;
      case 'sqlite-queries': opts.sqliteQueries = Number(take()); break;
      case 'out': opts.out = take(); break;
      case 'seed': opts.seed = Number(take()); break;
      case 'dist': opts.dist = take(); break;
      case 'examples': opts.examples = true; break;
      default: throw new Error(`Unknown option --${key}`);
    }
  }
  if (!opts.db) throw new Error('--db <path to index.db> is required.');
  return opts;
}

const log = (...a) => console.error('[fuzzy]', ...a);

/** mulberry32: deterministic, so two runs sample the same queries. */
function rng(seed) {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Optimal string alignment distance, or max + 1 once it is certain to exceed max. */
function osa(a, b, max) {
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;
  let p2 = null;
  let p = Array.from({ length: lb + 1 }, (_, i) => i);
  for (let i = 1; i <= la; i++) {
    const c = [i];
    let rowMin = i;
    for (let j = 1; j <= lb; j++) {
      let v = Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, p2[j - 2] + 1);
      c[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    p2 = p;
    p = c;
  }
  return p[lb];
}

const maxEdits = (q) => Math.max(2, Math.floor(q.length / 4));

/** Padded trigrams of a lower-cased name, so short names and word edges get trigrams too. */
function trigrams(s) {
  const out = new Set();
  const p = `  ${s} `;
  for (let i = 0; i + 3 <= p.length; i++) out.add(p.slice(i, i + 3));
  return out;
}

class MemoryIndex {
  constructor(rows) {
    this.names = rows.map((r) => r.name);
    this.lower = this.names.map((n) => n.toLowerCase());
    this.types = rows.map((r) => r.type);
    const lists = new Map();
    this.lower.forEach((s, id) => {
      for (const g of trigrams(s)) {
        let a = lists.get(g);
        if (!a) lists.set(g, (a = []));
        a.push(id);
      }
    });
    // CSR: one offsets map and one packed postings array.
    let total = 0;
    for (const a of lists.values()) total += a.length;
    this.postings = new Int32Array(total);
    this.offsets = new Map();
    let at = 0;
    for (const [g, a] of lists) {
      this.offsets.set(g, [at, a.length]);
      this.postings.set(a, at);
      at += a.length;
    }
    this.counts = new Uint16Array(this.names.length);
    this.trigramCount = lists.size;
  }

  suggest(query, type, limit = 5) {
    const q = query.trim().toLowerCase();
    const grams = [...trigrams(q)];
    const max = maxEdits(q);
    // One edit removes at most three of the query's trigrams.
    const need = Math.max(1, grams.length - 3 * max);
    const touched = [];
    for (const g of grams) {
      const span = this.offsets.get(g);
      if (!span) continue;
      for (let i = span[0], end = span[0] + span[1]; i < end; i++) {
        const id = this.postings[i];
        if (this.counts[id]++ === 0) touched.push(id);
      }
    }
    const out = [];
    for (const id of touched) {
      const n = this.counts[id];
      this.counts[id] = 0;
      if (n < need || (type && this.types[id] !== type)) continue;
      const d = osa(q, this.lower[id], max);
      if (d <= max) out.push([d, this.names[id].length, this.names[id]]);
    }
    // Untyped, one name can be several objects (a table and its form); list it once.
    const seen = new Set();
    const unique = out.filter((x) => !seen.has(x[2]) && seen.add(x[2]));
    unique.sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : 1));
    return { names: unique.slice(0, limit).map((x) => x[2]), candidates: touched.length };
  }
}

function sqliteTri(db, prepareCached, query, type, limit = 5) {
  const q = query.trim().toLowerCase();
  const grams = [];
  for (let i = 0; i + 3 <= q.length; i++) grams.push(q.slice(i, i + 3));
  if (grams.length === 0) return [];
  const match = [...new Set(grams)].map((g) => `"${g.replace(/"/g, '""')}"`).join(' OR ');
  const rows = prepareCached(
    db,
    `SELECT o.name FROM ax_names_tri f JOIN ax_objects o ON o.id = f.rowid
       WHERE ax_names_tri MATCH ? AND o.type = ? ORDER BY rank LIMIT 200`
  ).all(match, type);
  const max = maxEdits(q);
  return rows
    .map((r) => [osa(q, r.name.toLowerCase(), max), r.name.length, r.name])
    .filter((x) => x[0] <= max)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1] || (a[2] < b[2] ? -1 : 1))
    .slice(0, limit)
    .map((x) => x[2]);
}

const words = (name) => name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) ?? [];

/** Each query word is a prefix of a name word, in order, starting with the first name word. */
function abbrevMatches(qWords, nWords) {
  let j = 0;
  for (const w of qWords) {
    while (j < nWords.length && !nWords[j].startsWith(w)) {
      if (j === 0) return false;
      j++;
    }
    if (j >= nWords.length) return false;
    j++;
  }
  return true;
}

function typo(name, r) {
  const s = [...name];
  const pick = (a) => a[Math.floor(r() * a.length)];
  const kind = pick(['swap', 'drop', 'insert', 'substitute', 'two']);
  const i = 1 + Math.floor(r() * Math.max(1, s.length - 3));
  const letters = [...'aeiourstlnc'];
  if (kind === 'swap') [s[i], s[i + 1]] = [s[i + 1], s[i]];
  else if (kind === 'drop') s.splice(i, 1);
  else if (kind === 'insert') s.splice(i, 0, pick(letters));
  else if (kind === 'substitute') s[i] = pick(letters);
  else {
    [s[i], s[i + 1]] = [s[i + 1], s[i]];
    s.splice(1 + Math.floor(r() * Math.max(1, s.length - 2)), 1);
  }
  return { query: s.join(''), kind };
}

function abbreviate(name, r) {
  const ws = words(name);
  if (ws.length < 2) return null;
  return ws.map((w) => (w.length <= 3 ? w : w.slice(0, 3 + Math.floor(r() * Math.min(3, w.length - 2))))).join('');
}

function summarize(times, hits1, hits5, n) {
  const t = [...times].sort((a, b) => a - b);
  const q = (p) => (t.length ? Number(t[Math.min(t.length - 1, Math.floor(t.length * p))].toFixed(2)) : null);
  return { queries: n, recallAt1: n ? Number((hits1 / n).toFixed(3)) : null, recallAt5: n ? Number((hits5 / n).toFixed(3)) : null, p50Ms: q(0.5), p95Ms: q(0.95), maxMs: q(1) };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const load = (rel) => import(pathToFileURL(path.join(opts.dist, rel)).href);
  const { SqliteDatabase } = await load('src/indexer/sqlite.js');
  const { suggestObjectNames, prepareCached } = await load('src/indexer/db.js');
  const { trigramCapability } = await load('src/indexer/trigram.js');
  const fuzzyNames = await load('src/indexer/fuzzyNames.js').catch(() => null);
  const db = new SqliteDatabase(path.resolve(opts.db), { readOnly: true });

  const rows = db.prepare(`SELECT name, type FROM ax_objects`).all();
  const byType = {};
  for (const r of rows) byType[r.type] = (byType[r.type] ?? 0) + 1;
  // Only a finished trigram build counts: a run that was interrupted can leave the table empty or stale.
  const hasTri = trigramCapability(db).names;
  log(`${rows.length} objects, ${Object.keys(byType).length} types, ax_names_tri ${hasTri ? 'ready' : 'absent or not ready'}`);

  globalThis.gc?.();
  const mem0 = process.memoryUsage();
  let t = performance.now();
  const mem = new MemoryIndex(rows);
  const buildMs = performance.now() - t;
  globalThis.gc?.();
  const mem1 = process.memoryUsage();
  log(`memory index: ${buildMs.toFixed(0)} ms, ${mem.trigramCount} trigrams, ${mem.postings.length} postings`);

  // Sample: 70% from the commonly looked-up types, the rest from anything.
  const r = rng(opts.seed);
  const common = new Set(['Table', 'Class', 'DataEntity', 'Form', 'Enum', 'Edt']);
  const commonRows = rows.filter((x) => common.has(x.type) && x.name.length >= 5);
  const otherRows = rows.filter((x) => x.name.length >= 5);
  const sample = Array.from({ length: opts.queries }, () => {
    const from = r() < 0.7 && commonRows.length ? commonRows : otherRows;
    return from[Math.floor(r() * from.length)];
  });
  const exists = new Set(rows.map((x) => `${x.type}\u0000${x.name.toLowerCase()}`));
  const cases = sample
    .map((row) => ({ row, ...typo(row.name, r) }))
    .filter((c) => !exists.has(`${c.row.type}\u0000${c.query.toLowerCase()}`)); // a typo that is itself another name says nothing

  const run = (label, fn, list) => {
    const times = [];
    let h1 = 0, h5 = 0;
    const examples = [];
    for (const c of list) {
      const t0 = performance.now();
      const got = fn(c);
      times.push(performance.now() - t0);
      if (got[0] === c.row.name) h1++;
      if (got.includes(c.row.name)) h5++;
      if (opts.examples && examples.length < 10) examples.push({ query: c.query, want: c.row.name, got });
    }
    const s = summarize(times, h1, h5, list.length);
    log(`${label.padEnd(10)} recall@1 ${s.recallAt1}  recall@5 ${s.recallAt5}  p50 ${s.p50Ms} ms  p95 ${s.p95Ms} ms`);
    return opts.examples ? { ...s, examples } : s;
  };

  const results = {};
  let shippedBuildMs = null;
  if (fuzzyNames) {
    const t0 = performance.now();
    fuzzyNames.fuzzyNameMatches(db, 'warmup query', {}); // builds the shipped index once, outside the timings
    shippedBuildMs = Math.round(performance.now() - t0);
    log(`shipped index built in ${shippedBuildMs} ms`);
  }
  results.current = run('current', (c) => suggestObjectNames(db, c.query, c.row.type), cases);
  if (fuzzyNames) {
    results.shipped = run('shipped', (c) => fuzzyNames.fuzzyNameMatches(db, c.query, { type: c.row.type }).map((m) => m.name), cases);
  }
  results.memory = run('memory', (c) => mem.suggest(c.query, c.row.type).names, cases);
  results.memoryUntyped = run('memory*', (c) => mem.suggest(c.query, undefined).names, cases);
  if (hasTri) results.sqliteTri = run('sqliteTri', (c) => sqliteTri(db, prepareCached, c.query, c.row.type), cases.slice(0, opts.sqliteQueries));

  // By typo kind, for the memory index.
  const byKind = {};
  for (const kind of ['swap', 'drop', 'insert', 'substitute', 'two']) {
    const list = cases.filter((c) => c.kind === kind);
    let h5 = 0;
    for (const c of list) if (mem.suggest(c.query, c.row.type).names.includes(c.row.name)) h5++;
    byKind[kind] = { queries: list.length, memoryRecallAt5: list.length ? Number((h5 / list.length).toFixed(3)) : null };
  }

  // Abbreviations: word-prefix matching over the same type's names (brute force; words cached per type).
  const wordCache = new Map();
  const wordsOfType = (type) => {
    let w = wordCache.get(type);
    if (!w) {
      w = rows.filter((x) => x.type === type).map((x) => ({ name: x.name, words: words(x.name).map((s) => s.toLowerCase()) }));
      wordCache.set(type, w);
    }
    return w;
  };
  const abbrevCases = sample
    .map((row) => ({ row, query: abbreviate(row.name, r) }))
    .filter((c) => c.query && c.query.toLowerCase() !== c.row.name.toLowerCase());
  for (const c of abbrevCases.slice(0, 50)) wordsOfType(c.row.type); // warm the cache outside the timings
  results.abbrev = run('abbrev', (c) => {
    const q = words(c.query).map((s) => s.toLowerCase());
    return wordsOfType(c.row.type)
      .filter((x) => abbrevMatches(q, x.words))
      .sort((a, b) => a.words.length - b.words.length || a.name.length - b.name.length)
      .slice(0, 5)
      .map((x) => x.name);
  }, abbrevCases);
  if (fuzzyNames) results.shippedAbbrev = run('shipped~ab', (c) => fuzzyNames.fuzzyNameMatches(db, c.query, { type: c.row.type }).map((m) => m.name), abbrevCases);
  results.abbrevViaTypoIndex = run('abbrev~mem', (c) => mem.suggest(c.query, c.row.type).names, abbrevCases);

  const out = {
    schema: 1,
    harness: 'fuzzy',
    createdAt: new Date().toISOString(),
    environment: { node: process.version, platform: `${process.platform}-${process.arch}` },
    index: { objects: rows.length, types: Object.keys(byType).length, namesTrigramTable: hasTri },
    memoryIndex: {
      buildMs: Math.round(buildMs),
      trigrams: mem.trigramCount,
      postings: mem.postings.length,
      postingsMB: Number((mem.postings.byteLength / 1e6).toFixed(1)),
      heapDeltaMB: Number(((mem1.heapUsed - mem0.heapUsed) / 1e6).toFixed(1)),
      rssDeltaMB: Number(((mem1.rss - mem0.rss) / 1e6).toFixed(1)),
      gcExposed: typeof globalThis.gc === 'function',
    },
    shippedIndexBuildMs: shippedBuildMs,
    typoQueries: cases.length,
    results,
    memoryRecallByTypo: byKind,
  };
  const json = JSON.stringify(out, null, 2);
  if (opts.out) fs.writeFileSync(opts.out, json + '\n');
  else process.stdout.write(json + '\n');
  db.close();
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
