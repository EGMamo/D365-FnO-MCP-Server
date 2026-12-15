/**
 * A1 benchmark harness (docs/plan-performance-features-intelligence.md).
 *
 *   npm run bench                                   # 50,000 objects / 2,000,000 labels
 *   npm run bench -- --objects 10000 --labels 200000 --out bench.json
 *   npm run bench -- --baseline master.json         # also compare, exit 1 on a >25% regression
 *
 * Generates a deterministic synthetic PackagesLocalDirectory (scripts/bench/corpus.mjs), then measures
 * with the built server (dist/, or --dist for another build):
 *   - indexing: full build, incremental no-op run, one label file changed, one object file changed;
 *   - bundle: the compact snapshot a hosted server is given (indexSnapshot.ts), its size and build time;
 *   - tools: p50/p95/p99 of the 12 most-called tools, called through an in-process MCP client over
 *     the snapshot, with response sizes.
 * At the default (full) size it also exits 1 when the bundle or working index breaks a hard ceiling
 * (CEILINGS in scripts/bench/compare.mjs: 700 MiB and 1.6 GiB).
 * Prints a summary on stderr and the JSON result on stdout (or to --out). The corpus is synthetic: the
 * figures show relative cost and regressions, not the latency of a real Finance and Operations install.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { changeLabelFile, changeObjectFile, generateCorpus } from './corpus.mjs';
import { connectToolServer, toolCalls } from './tools.mjs';
import { ceilingsMarkdown, checkCeilings, compareResults, toMarkdown } from './compare.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function parseArgs(argv) {
  const opts = { objects: 50_000, labels: 2_000_000, calls: 200, warmup: 10, repeat: 3, threshold: 0.25, dist: path.join(REPO, 'dist') };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, '');
    const take = () => argv[++i];
    switch (key) {
      case 'objects': case 'labels': case 'calls': case 'warmup': case 'repeat': case 'threshold':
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
      default:
        throw new Error(`Unknown option ${argv[i]}. See the header of scripts/bench/run.mjs.`);
    }
  }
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

async function measureTools(dist, dbFile, corpus, opts) {
  const server = await connectToolServer(dist, dbFile, REPO);
  const out = [];
  try {
    // An older build (a pull request's base) may lack a tool the harness now measures; it is skipped, not failed.
    const listed = new Set((await server.client.listTools()).tools.map((t) => t.name));
    for (const { label, tool, args } of toolCalls(corpus.probe, corpus.units)) {
      if (!listed.has(tool)) {
        log(`${label.padEnd(30)} skipped: this build has no ${tool}`);
        continue;
      }
      const call = (i) => server.client.callTool({ name: tool, arguments: args(i) });
      for (let i = 0; i < opts.warmup; i++) await call(i);
      const times = [];
      const sizes = [];
      let errors = 0;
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
        }
      }
      times.sort((a, b) => a - b);
      sizes.sort((a, b) => a - b);
      const row = {
        label, tool, calls: opts.calls,
        p50_ms: round(pct(times, 50)), p95_ms: round(pct(times, 95)), p99_ms: round(pct(times, 99)), max_ms: round(times.at(-1)),
        response_bytes_p50: pct(sizes, 50), errors,
        ...(firstError ? { first_error: firstError } : {}),
      };
      out.push(row);
      log(`${label.padEnd(30)} p50 ${row.p50_ms.toFixed(3).padStart(9)} ms  p95 ${row.p95_ms.toFixed(3).padStart(9)} ms  ${String(row.response_bytes_p50).padStart(7)} B${errors ? `  ${errors} errors` : ''}`);
    }
  } finally {
    await server.close();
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
    log(`corpus: ${opts.objects} objects, ${opts.labels} labels in ${work}`);
    let t = performance.now();
    const corpus = generateCorpus(root, { objects: opts.objects, labels: opts.labels });
    const generateMs = performance.now() - t;
    log(`corpus: ${corpus.objectFiles} object files, ${corpus.labelFiles} label files, ${corpus.labelRows} labels (${Math.round(generateMs)} ms)`);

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

    const tools = await measureTools(opts.dist, bundleFile, corpus, opts);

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
    };
    for (const row of tools) {
      metrics[`tool.${row.label.replace(/ /g, '_')}.p50`] = { value: row.p50_ms, unit: 'ms' };
      // p95 of a few hundred calls swings by a third between runs on a shared CI runner; it is
      // reported and compared, but only p50 can fail the run.
      metrics[`tool.${row.label.replace(/ /g, '_')}.p95`] = { value: row.p95_ms, unit: 'ms', gate: false };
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
        requested: { objects: opts.objects, labels: opts.labels },
        units: corpus.units, objectFiles: corpus.objectFiles, packages: corpus.packages,
        labelFiles: corpus.labelFiles, labelRows: corpus.labelRows, generateMs: Math.round(generateMs), ...seeded,
      },
      indexing,
      bundle: { bytes: bundleBytes, bytesCodeXmlDropped: droppedBytes, workingIndexBytes: dbBytes, snapshotMs: Math.round(bundleMs), stats: snap.stats },
      tools,
      metrics,
    };

    const json = `${JSON.stringify(result, null, 2)}\n`;
    if (opts.out) fs.writeFileSync(opts.out, json);
    else process.stdout.write(json);

    const toolErrors = tools.filter((r) => r.errors > 0);
    if (toolErrors.length) {
      log(`tool errors: ${toolErrors.map((r) => `${r.label} (${r.first_error})`).join('; ')}`);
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

main().catch((error) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exit(1);
});
