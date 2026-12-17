/**
 * A1 benchmark harness (docs/plan-performance-features-intelligence.md).
 *
 *   npm run bench                                   # 50,000 objects / 2,000,000 labels
 *   npm run bench -- --objects 10000 --labels 200000 --out bench.json
 *   npm run bench -- --baseline master.json         # also compare, exit 1 on a >25% regression
 *   npm run bench -- --scale sdk                    # about the size of the standard application (300,000 objects)
 *   npm run bench -- --profile sdk-cost.json        # match a real SDK's type mix, file sizes and label volume
 *   npm run bench -- --concurrency 8,32             # parallel clients for the concurrency probe (0 turns it off)
 *
 * Generates a deterministic PackagesLocalDirectory (scripts/bench/corpus.mjs) from the parser fixtures and real
 * Microsoft metadata (tests/fixtures/real/fasttrack), then measures
 * with the built server (dist/, or --dist for another build):
 *   - indexing: full build, incremental no-op run, one label file changed, one object file changed;
 *   - bundle: the compact snapshot a hosted server is given (indexSnapshot.ts), its size and build time;
 *   - tools: p50/p95/p99 of the 12 most-called tools, called through an in-process MCP client over
 *     the snapshot, with response sizes;
 *   - concurrency (report-only): cheap tools called by 8 and 32 parallel clients, first alone, then with one client
 *     running a heavy tool in a loop, so the p95 shows how much one heavy call stalls everybody else.
 * At the default (full) size it also exits 1 when the bundle or working index breaks a hard ceiling
 * (CEILINGS in scripts/bench/compare.mjs).
 * Prints a summary on stderr and the JSON result on stdout (or to --out). The corpus is real-shaped, not real: its
 * files have the size and structure of real metadata, but not the standard application's names, type mix or
 * cross-references unless --profile gives the mix. The figures show cost and regressions, not the latency of a real
 * Finance and Operations install.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { changeLabelFile, changeObjectFile, generateCorpus } from './corpus.mjs';
import { connectToolServer, connectToolServers, isEmptyAnswer, toolCalls } from './tools.mjs';
import { ceilingsMarkdown, checkCeilings, compareResults, toMarkdown } from './compare.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** --scale presets. `sdk` is about the size of the standard application: 280,000 object files in 10.0.4x. */
export const SCALES = { full: { objects: 50_000, labels: 2_000_000 }, sdk: { objects: 300_000, labels: 2_000_000 } };

/**
 * Reads an `npm run bench:sdk` result (sdk-cost.json) as a corpus profile: object files and bytes by type, summed over
 * its folders, and the label file bytes.
 */
export function readProfile(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (raw.harness !== 'sdk-cost' || !Array.isArray(raw.inventory)) throw new Error(`${file} is not an npm run bench:sdk result.`);
  const byType = {};
  // With a build, only the built folder (build.folderIndex) is the reference calibrate() compares with; use it alone.
  const folders = raw.build ? [raw.inventory[raw.build.folderIndex ?? 0]].filter(Boolean) : raw.inventory;
  for (const folder of folders) {
    for (const [type, v] of Object.entries(folder.byType ?? {})) {
      const t = (byType[type] ??= { files: 0, bytes: 0 });
      t.files += v.files;
      t.bytes += v.bytes;
    }
  }
  const labels = byType.Label ?? { files: 0, bytes: 0 };
  // Label rows are counted by bench:sdk since this harness version; older results have bytes only.
  let labelRows = 0;
  for (const folder of folders) labelRows += folder.byType?.Label?.rows ?? 0;
  delete byType.Label;
  const objectFiles = Object.values(byType).reduce((sum, v) => sum + v.files, 0);
  const objectBytes = Object.values(byType).reduce((sum, v) => sum + v.bytes, 0);
  // What identifies the profile for comparisons: its counts and sizes, not the file's name.
  const canonical = JSON.stringify([Object.keys(byType).sort().map((t) => [t, byType[t].files, byType[t].bytes]), labels.bytes, ...(labelRows ? [labelRows] : [])]);
  const signature = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  return { byType, objectFiles, objectBytes, labelBytes: labels.bytes, labelRows: labelRows || null, signature, applicationVersion: raw.source?.applicationVersion ?? null };
}

export function parseArgs(argv) {
  const opts = {
    ...SCALES.full, calls: 200, warmup: 10, repeat: 3, threshold: 0.25, dist: path.join(REPO, 'dist'),
    concurrency: [8, 32], concurrencyCalls: 50,
  };
  const given = new Set();
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, '');
    const take = () => argv[++i];
    switch (key) {
      case 'objects': case 'labels': case 'calls': case 'warmup': case 'repeat': case 'threshold':
        given.add(key);
        opts[key] = Number(take());
        if (!Number.isFinite(opts[key]) || opts[key] < 0) throw new Error(`--${key} needs a number.`);
        break;
      case 'out': case 'baseline': case 'markdown': case 'workdir':
        opts[key] = path.resolve(take());
        break;
      case 'dist':
        opts.dist = path.resolve(take());
        break;
      case 'keep':
        opts.keep = true;
        break;
      case 'scale': {
        const name = take();
        if (!SCALES[name]) throw new Error(`--scale is one of ${Object.keys(SCALES).join(', ')}.`);
        opts.scale = name;
        break;
      }
      case 'profile':
        opts.profile = path.resolve(take());
        break;
      case 'concurrency': {
        const levels = String(take()).split(',').map(Number);
        // One client cannot be both the heavy caller and a cheap one; 0 turns the probe off.
        if (levels.some((n) => !Number.isInteger(n) || n < 0 || n === 1)) {
          throw new Error('--concurrency takes 0 (off) or whole numbers of 2 or more, for example 8,32.');
        }
        opts.concurrency = levels.filter((n) => n > 0);
        break;
      }
      case 'concurrency-calls':
        opts.concurrencyCalls = Number(take());
        if (!Number.isInteger(opts.concurrencyCalls) || opts.concurrencyCalls < 1) throw new Error('--concurrency-calls needs a whole number.');
        break;
      default:
        throw new Error(`Unknown option ${argv[i]}. See the header of scripts/bench/run.mjs.`);
    }
  }
  if (opts.scale) {
    for (const key of ['objects', 'labels']) if (!given.has(key)) opts[key] = SCALES[opts.scale][key];
  }
  opts.labelsGiven = given.has('labels');
  opts.objects = Math.max(12, Math.floor(opts.objects));
  opts.labels = Math.max(5, Math.floor(opts.labels));
  opts.calls = Math.max(1, Math.floor(opts.calls));
  opts.repeat = Math.max(1, Math.floor(opts.repeat));
  return opts;
}

const log = (msg) => process.stderr.write(`[bench] ${msg}\n`);

function pct(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const round = (v, d = 3) => +v.toFixed(d);

function commit() {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA;
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

async function timeIndexRun(mod, dbFile, root, force) {
  const db = mod.db.openDb(dbFile);
  try {
    const t = performance.now();
    const stats = await mod.buildIndex.buildIndex(db, root, force);
    return { ms: performance.now() - t, stats };
  } finally {
    db.close();
  }
}

function assertClean(name, stats) {
  if (stats.errors > 0) throw new Error(`${name}: the index run reported ${stats.errors} errors (${JSON.stringify(stats.errorsByType)}).`);
}

/** Usage rows (find_usages) and release plans (search_release_plans) come from imports, not the scan; seed both. */
function seedImports(mod, dbFile, corpus) {
  const db = mod.db.openDb(dbFile);
  try {
    const refs = [];
    for (let u = 0; u < corpus.units; u++) {
      const ref = (sourceType, sourceName, targetName, targetMethod) => ({
        sourceType, sourceName, sourceMethod: 'touchHotTable', targetType: 'Table', targetName, targetMethod,
        referenceKind: 'Read', sourceLine: 10 + u % 50, sourceColumn: 9, occurrenceCount: 1, sourceTable: 'bench', raw: {},
      });
      refs.push(ref('Class', `Bench${u}Class`, 'Bench0Table', 'AccountNum'));
      refs.push(ref('Class', `Bench${u}Class`, `Bench${u}Table`, 'find'));
      refs.push(ref('Form', `Bench${u}Form`, `Bench${u}Table`, null));
    }
    const version = mod.usage.usageSnapshotVersion(db);
    mod.usage.stageUsageSnapshot(db);
    for (let i = 0; i < refs.length; i += 10_000) mod.usage.stageUsageBatch(db, refs.slice(i, i + 10_000));
    mod.usage.publishUsageSnapshot(db, version, 'bench', refs.length, { kind: 'synthetic' });

    const products = ['Dynamics 365 Finance', 'Dynamics 365 Supply Chain Management', 'Dynamics 365 Commerce'];
    const areas = ['General ledger', 'Warehouse management', 'Procurement and sourcing', 'Accounts payable', 'Workflow'];
    const plans = Array.from({ length: 1500 }, (_, i) => ({
      plan_id: `bench-${i}`,
      product: products[i % products.length],
      feature_name: `${areas[i % areas.length]} improvement ${i}`,
      investment_area: areas[i % areas.length],
      business_value: `Reduces manual ledger and approval workflow effort for scenario ${i}.`,
      feature_details: `Synthetic release plan ${i} touching ${areas[(i * 7) % areas.length].toLowerCase()} and warehouse posting.`,
      enabled_for: 'Users by admins, makers, or analysts',
      early_access_date: null,
      public_preview_date: '2026-03-01',
      ga_date: i % 2 ? '2026-04-01' : null,
      preview_wave: '2026 release wave 1',
      ga_wave: '2026 release wave 1',
      last_updated: '2026-01-15',
    }));
    mod.releasePlans.publishReleasePlans(db, 'bench', plans);
    return { usageRows: refs.length, releasePlans: plans.length };
  } finally {
    db.close();
  }
}

/** Three words from en-US labels in the bundle, read after every change scenario, for the search_labels hit probe. */
function labelWords(mod, bundleFile) {
  const db = mod.db.openDbReadOnly(bundleFile);
  try {
    const rows = db.prepare(`SELECT value FROM ax_labels WHERE language = 'en-US' ORDER BY label_id LIMIT 50`).all();
    const words = new Set();
    for (const { value } of rows) {
      const word = String(value).split(/\s+/).find((w) => /^[A-Za-z]{4,}$/.test(w));
      if (word) words.add(word.toLowerCase());
      if (words.size === 3) break;
    }
    return [...words];
  } finally {
    db.close();
  }
}

async function measureTools(dist, dbFile, corpus, opts) {
  const server = await connectToolServer(dist, dbFile, REPO);
  const out = [];
  try {
    // An older build (a pull request's base) may lack a tool the harness now measures; it is skipped, not failed.
    const listed = new Set((await server.client.listTools()).tools.map((t) => t.name));
    for (const { label, tool, expect, args } of toolCalls(corpus.probe, corpus.units, corpus.packages)) {
      if (!listed.has(tool)) {
        log(`${label.padEnd(30)} skipped: this build has no ${tool}`);
        continue;
      }
      const call = (i) => server.client.callTool({ name: tool, arguments: args(i) });
      for (let i = 0; i < opts.warmup; i++) await call(i);
      const times = [];
      const sizes = [];
      let errors = 0;
      let empty = 0;
      let firstError = null;
      for (let i = 0; i < opts.calls; i++) {
        const t = performance.now();
        const result = await call(i);
        times.push(performance.now() - t);
        const text = (result.content ?? []).map((c) => c.text ?? '').join('');
        sizes.push(Buffer.byteLength(text));
        if (result.isError) {
          errors++;
          firstError ??= text.slice(0, 200);
        } else if (isEmptyAnswer(result.content?.[0]?.text ?? '')) {
          // The first block is the tool's answer; the knowledge filter may append a second one.
          empty++;
        }
      }
      times.sort((a, b) => a - b);
      sizes.sort((a, b) => a - b);
      const row = {
        label, tool, expect, calls: opts.calls,
        p50_ms: round(pct(times, 50)), p95_ms: round(pct(times, 95)), p99_ms: round(pct(times, 99)), max_ms: round(times.at(-1)),
        response_bytes_p50: pct(sizes, 50), response_bytes_p95: pct(sizes, 95), response_bytes_max: sizes.at(-1),
        empty_answers: empty, errors,
        ...(firstError ? { first_error: firstError } : {}),
      };
      out.push(row);
      const emptyNote = expect === 'hit' && empty ? `  ${empty} empty` : expect === 'miss' ? '  (miss path)' : '';
      log(`${label.padEnd(30)} p50 ${row.p50_ms.toFixed(3).padStart(9)} ms  p95 ${row.p95_ms.toFixed(3).padStart(9)} ms  ${String(row.response_bytes_p50).padStart(7)} B${emptyNote}${errors ? `  ${errors} errors` : ''}`);
    }
  } finally {
    await server.close();
  }
  return out;
}

/** The cheap probes the concurrency clients cycle through, and the heavy one a single client runs in a loop. */
export const CONCURRENCY_CHEAP = ['get_table_schema', 'search_symbols', 'find_security_path', 'list_objects', 'get_table_schema real'];
export const CONCURRENCY_HEAVY = 'find_field_access';

/** p50 and p95 of a list of times, rounded. */
function summary(times) {
  const sorted = [...times].sort((a, b) => a - b);
  return { calls: sorted.length, p50_ms: round(pct(sorted, 50)), p95_ms: round(pct(sorted, 95)), max_ms: round(sorted.at(-1) ?? 0) };
}

/**
 * Concurrency probe (review QW2, report-only). For each level, `level` clients, each with its own McpServer over one
 * shared read-only connection (how the hosted server runs sessions), call cheap tools `concurrencyCalls` times each.
 * Run twice: alone, then with client 0 calling the heavy tool in a loop until the others finish. Everything runs on
 * one thread, as in the server, so a heavy call holds up every cheap call queued behind it: the p95 ratio between the
 * two runs is the stall a shared server shows (the plan's R3 target: within 2x).
 */
async function measureConcurrency(dist, dbFile, corpus, opts) {
  const probes = toolCalls(corpus.probe, corpus.units, corpus.packages);
  const cheap = probes.filter((p) => CONCURRENCY_CHEAP.includes(p.label));
  const heavy = probes.find((p) => p.label === CONCURRENCY_HEAVY);
  const out = [];
  for (const level of opts.concurrency) {
    const { clients, close } = await connectToolServers(dist, dbFile, REPO, level);
    try {
      const listed = new Set((await clients[0].listTools()).tools.map((t) => t.name));
      const usable = cheap.filter((p) => listed.has(p.tool));
      if (usable.length === 0) break;
      // A failed call (isError) or an empty answer from a hit probe answers fast and would make a phase look healthy,
      // so both count as failures per phase.
      let failure = null;
      const callOn = async (client, probe, i) => {
        const result = await client.callTool({ name: probe.tool, arguments: probe.args(i) });
        const empty = !result.isError && probe.expect === 'hit' && isEmptyAnswer(result.content?.[0]?.text ?? '');
        if (result.isError || empty) {
          failure ??= `${probe.label}: ${empty ? 'empty answer from a hit probe' : (result.content ?? []).map((c) => c.text ?? '').join('').slice(0, 200)}`;
          return { ...result, isError: true };
        }
        return result;
      };
      for (const [n, client] of clients.entries()) await callOn(client, usable[n % usable.length], n);

      const runOnce = async (withHeavy) => {
        failure = null;
        let cheapErrors = 0;
        let heavyErrors = 0;
        const cheapTimes = [];
        const heavyTimes = [];
        let running = clients.length - (withHeavy ? 1 : 0);
        const start = performance.now();
        await Promise.all(clients.map(async (client, n) => {
          if (withHeavy && n === 0) {
            for (let i = 0; running > 0; i++) {
              const t = performance.now();
              if ((await callOn(client, heavy, i)).isError) heavyErrors++;
              heavyTimes.push(performance.now() - t);
            }
            return;
          }
          for (let k = 0; k < opts.concurrencyCalls; k++) {
            const t = performance.now();
            if ((await callOn(client, usable[(n + k) % usable.length], n * opts.concurrencyCalls + k)).isError) cheapErrors++;
            cheapTimes.push(performance.now() - t);
          }
          running--;
        }));
        const seconds = (performance.now() - start) / 1000;
        const errors = cheapErrors + heavyErrors;
        return {
          cheap: summary(cheapTimes), callsPerSecond: round(cheapTimes.length / seconds, 1),
          ...(withHeavy ? { heavy: summary(heavyTimes) } : {}),
          errors, ...(errors ? { first_error: failure } : {}),
        };
      };

      const idle = await runOnce(false);
      const loaded = heavy && listed.has(heavy.tool) ? await runOnce(true) : null;
      const row = {
        clients: level, callsPerClient: opts.concurrencyCalls, cheapTools: usable.map((p) => p.label),
        heavyTool: loaded ? heavy.label : null, idle, withHeavy: loaded,
        // A phase with failed calls timed errors, not work: no ratio from it (main() also fails the run).
        p95Ratio: loaded && !idle.errors && !loaded.errors && idle.cheap.p95_ms > 0 ? round(loaded.cheap.p95_ms / idle.cheap.p95_ms, 2) : null,
        errors: idle.errors + (loaded?.errors ?? 0),
      };
      out.push(row);
      if (row.errors) log(`concurrency ${level} clients: ${row.errors} failed calls (${idle.first_error ?? loaded?.first_error})`);
      log(`concurrency ${String(level).padStart(3)} clients: cheap p95 ${idle.cheap.p95_ms.toFixed(2)} ms alone, ` +
        (loaded ? `${loaded.cheap.p95_ms.toFixed(2)} ms with ${heavy.label} running (${row.p95Ratio === null ? 'no ratio: failed calls' : `${row.p95Ratio}x`}), heavy p50 ${loaded.heavy.p50_ms.toFixed(1)} ms` : 'no heavy tool in this build'));
    } finally {
      await close();
    }
  }
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  process.env.MCP_LOG_LEVEL ??= 'WARN';
  if (!fs.existsSync(path.join(opts.dist, 'src/indexer/db.js'))) {
    throw new Error(`No build at ${opts.dist}. Run npm run build first (npm run bench does).`);
  }
  const load = (rel) => import(pathToFileURL(path.join(opts.dist, rel)).href);
  const mod = {
    db: await load('src/indexer/db.js'),
    buildIndex: await load('src/indexer/buildIndex.js'),
    snapshot: await load('src/indexer/indexSnapshot.js'),
    usage: await load('src/indexer/xrefUsage.js'),
    releasePlans: await load('src/indexer/releasePlans.js'),
  };

  const work = opts.workdir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'd365-bench-'));
  const root = path.join(work, 'PackagesLocalDirectory');
  const dbFile = path.join(work, 'index.db');
  const bundleFile = path.join(work, 'bundle.db');
  try {
    const profile = opts.profile ? readProfile(opts.profile) : null;
    // With a profile and no --labels, generateCorpus sizes the labels from the profile.
    const fromProfile = profile && !opts.labelsGiven;
    log(`corpus: ${opts.objects} objects, ${fromProfile ? 'labels from the profile' : `${opts.labels} labels`}` +
      `${profile ? `, profile ${path.basename(opts.profile)}` : ''} in ${work}`);
    let t = performance.now();
    const corpus = generateCorpus(root, { objects: opts.objects, labels: fromProfile ? null : opts.labels, profile });
    if (fromProfile) opts.labels = corpus.labelRows;
    const generateMs = performance.now() - t;
    log(`corpus: ${corpus.objectFiles} object files (${(corpus.objectBytes / 2 ** 20).toFixed(1)} MiB, ${Math.round(corpus.objectBytes / corpus.objectFiles)} B average), ` +
      `${corpus.labelFiles} label files, ${corpus.labelRows} labels (${Math.round(generateMs)} ms)`);
    if (corpus.profileUnsupported.length) log(`corpus: no template for ${corpus.profileUnsupported.map((t) => t || '(no type)').join(', ')}; those types are left out`);

    const full = await timeIndexRun(mod, dbFile, root, true);
    assertClean('full build', full.stats);
    log(`index: full build ${Math.round(full.ms)} ms (${full.stats.added} added)`);

    const noop = [];
    for (let r = 0; r < opts.repeat; r++) noop.push(await timeIndexRun(mod, dbFile, root, false));
    noop.forEach((run) => assertClean('no-op run', run.stats));
    log(`index: no-op ${Math.round(median(noop.map((r) => r.ms)))} ms (median of ${opts.repeat})`);

    const labelChange = [];
    for (let r = 1; r <= opts.repeat; r++) {
      changeLabelFile(corpus.changeTargets.label, r);
      labelChange.push(await timeIndexRun(mod, dbFile, root, false));
    }
    labelChange.forEach((run) => assertClean('label change', run.stats));
    log(`index: one label file changed ${Math.round(median(labelChange.map((r) => r.ms)))} ms`);

    const objectChange = [];
    for (let r = 1; r <= opts.repeat; r++) {
      changeObjectFile(corpus.changeTargets.object, r);
      objectChange.push(await timeIndexRun(mod, dbFile, root, false));
    }
    objectChange.forEach((run) => assertClean('object change', run.stats));
    log(`index: one object file changed ${Math.round(median(objectChange.map((r) => r.ms)))} ms`);

    const seeded = seedImports(mod, dbFile, corpus);
    const dbBytes = ['', '-wal'].reduce((sum, suffix) => sum + (fs.existsSync(dbFile + suffix) ? fs.statSync(dbFile + suffix).size : 0), 0);

    t = performance.now();
    const snap = mod.snapshot.snapshotIndex(dbFile, bundleFile, { relativePathsRoot: root });
    const bundleMs = performance.now() - t;
    const bundleBytes = fs.statSync(bundleFile).size;
    log(`bundle: ${(bundleBytes / 1024 / 1024).toFixed(1)} MiB snapshot (working index ${(dbBytes / 1024 / 1024).toFixed(1)} MiB), ${Math.round(bundleMs)} ms`);

    // The same snapshot with the element XML of the types with code left out (D365_SNAPSHOT_DROP_RAW_XML), for its
    // size only. A build without the option (before Wave 3) writes the same bundle again; the figure then matches.
    const droppedFile = path.join(work, 'bundle-dropped-xml.db');
    mod.snapshot.snapshotIndex(dbFile, droppedFile, { relativePathsRoot: root, dropRawXml: true });
    const droppedBytes = fs.statSync(droppedFile).size;
    fs.rmSync(droppedFile, { force: true });
    log(`bundle: ${(droppedBytes / 1024 / 1024).toFixed(1)} MiB with code XML dropped (D365_SNAPSHOT_DROP_RAW_XML=1)`);

    corpus.probe.labelWords = labelWords(mod, bundleFile);
    const tools = await measureTools(opts.dist, bundleFile, corpus, opts);
    const concurrency = opts.concurrency.length ? await measureConcurrency(opts.dist, bundleFile, corpus, opts) : [];

    const stat = (runs) => ({ median_ms: Math.round(median(runs.map((r) => r.ms))), runs_ms: runs.map((r) => Math.round(r.ms)), stats: runs.at(-1).stats });
    const indexing = {
      full: { ms: Math.round(full.ms), stats: full.stats },
      noop: stat(noop),
      oneLabelFileChanged: stat(labelChange),
      oneObjectFileChanged: stat(objectChange),
    };
    const metrics = {
      'index.full': { value: indexing.full.ms, unit: 'index_ms' },
      'index.noop': { value: indexing.noop.median_ms, unit: 'index_ms' },
      'index.one_label_file': { value: indexing.oneLabelFileChanged.median_ms, unit: 'index_ms' },
      'index.one_object_file': { value: indexing.oneObjectFileChanged.median_ms, unit: 'index_ms' },
      'bundle.bytes': { value: bundleBytes, unit: 'bytes' },
      'bundle.working_index_bytes': { value: dbBytes, unit: 'bytes' },
      'bundle.bytes_code_xml_dropped': { value: droppedBytes, unit: 'bytes', gate: false },
      'bundle.snapshot': { value: Math.round(bundleMs), unit: 'index_ms' },
      // How many bytes of bundle and working index each byte of object XML costs: the figure that carries over from a
      // benchmark corpus to a real SDK of another size (scripts/bench/compare.mjs, calibrate).
      'bundle.bytes_per_source_byte': { value: round(bundleBytes / corpus.objectBytes), unit: 'ratio', gate: false },
      'bundle.working_index_bytes_per_source_byte': { value: round(dbBytes / corpus.objectBytes), unit: 'ratio', gate: false },
    };
    for (const row of tools) {
      metrics[`tool.${row.label.replace(/ /g, '_')}.p50`] = { value: row.p50_ms, unit: 'ms' };
      // p95 of a few hundred calls swings by a third between runs on a shared CI runner; it is
      // reported and compared, but only p50 can fail the run.
      metrics[`tool.${row.label.replace(/ /g, '_')}.p95`] = { value: row.p95_ms, unit: 'ms', gate: false };
      // Answer size is what a client pays in tokens; reported and compared, never gating.
      metrics[`tool.${row.label.replace(/ /g, '_')}.bytes_p50`] = { value: row.response_bytes_p50, unit: 'bytes', gate: false };
    }
    // Concurrency is report-only: shared runners make parallel timings too noisy to gate on.
    for (const row of concurrency) {
      const key = `concurrency.c${row.clients}`;
      // A phase with failed calls is left out: its timings are of error answers.
      if (!row.idle.errors) metrics[`${key}.cheap_p95`] = { value: row.idle.cheap.p95_ms, unit: 'ms', gate: false };
      if (row.withHeavy && !row.withHeavy.errors && row.p95Ratio !== null) {
        metrics[`${key}.cheap_p95_with_heavy`] = { value: row.withHeavy.cheap.p95_ms, unit: 'ms', gate: false };
        metrics[`${key}.p95_ratio`] = { value: row.p95Ratio, unit: 'ratio', gate: false };
      }
    }

    const result = {
      schema: 1,
      harness: 'a1',
      createdAt: new Date().toISOString(),
      commit: commit(),
      environment: {
        node: process.version, platform: `${process.platform}-${process.arch}`,
        cpu: os.cpus()[0]?.model ?? 'unknown', cpus: os.cpus().length, memoryGiB: round(os.totalmem() / 2 ** 30, 1),
      },
      corpus: {
        // `requested` decides whether two runs are comparable, so the profile enters it by content, not by file name.
        requested: { objects: opts.objects, labels: opts.labels, ...(profile ? { profile: profile.signature } : {}) },
        ...(opts.profile ? { profileFile: path.basename(opts.profile) } : {}),
        kind: 'real-shaped',
        units: corpus.units, objectsPerUnit: corpus.objectsPerUnit, objectFiles: corpus.objectFiles, objectBytes: corpus.objectBytes,
        byType: corpus.byType, packages: corpus.packages,
        ...(corpus.profileUnsupported.length ? { profileUnsupported: corpus.profileUnsupported } : {}),
        labelFiles: corpus.labelFiles, labelRows: corpus.labelRows, labelBytes: corpus.labelBytes, generateMs: Math.round(generateMs), ...seeded,
      },
      indexing,
      bundle: { bytes: bundleBytes, bytesCodeXmlDropped: droppedBytes, workingIndexBytes: dbBytes, snapshotMs: Math.round(bundleMs), stats: snap.stats },
      tools,
      concurrency,
      metrics,
    };

    const json = `${JSON.stringify(result, null, 2)}\n`;
    if (opts.out) fs.writeFileSync(opts.out, json);
    else process.stdout.write(json);

    // A hit probe that came back empty measured a miss; that is a harness or corpus fault, so the run fails.
    const emptyHits = tools.filter((r) => r.expect === 'hit' && r.empty_answers > 0);
    if (emptyHits.length) {
      log(`empty answers from hit probes: ${emptyHits.map((r) => `${r.label} (${r.empty_answers} of ${r.calls})`).join('; ')}`);
      process.exitCode = 1;
    }
    const toolErrors = tools.filter((r) => r.errors > 0);
    if (toolErrors.length) {
      log(`tool errors: ${toolErrors.map((r) => `${r.label} (${r.first_error})`).join('; ')}`);
      process.exitCode = 1;
    }
    const concurrencyErrors = concurrency.filter((r) => r.errors > 0);
    if (concurrencyErrors.length) {
      log(`concurrency errors: ${concurrencyErrors.map((r) => `${r.clients} clients (${r.errors})`).join('; ')}`);
      process.exitCode = 1;
    }
    const ceilings = checkCeilings(result);
    if (ceilings.breaches.length) process.exitCode = 1;
    if (opts.baseline) {
      const comparison = compareResults(JSON.parse(fs.readFileSync(opts.baseline, 'utf8')), result, opts.threshold);
      const md = `${toMarkdown(comparison)}\n${ceilingsMarkdown(ceilings)}`;
      if (opts.markdown) fs.writeFileSync(opts.markdown, md);
      process.stderr.write(`\n${md}`);
      if (comparison.sameCorpus && comparison.regressions.length) process.exitCode = 1;
    } else {
      process.stderr.write(`\n${ceilingsMarkdown(ceilings)}`);
    }
  } finally {
    // A --workdir the caller named is never deleted; only the temporary one is.
    if (opts.keep || opts.workdir) log(`kept ${work}`);
    else fs.rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack : error);
    process.exit(1);
  });
}
