/**
 * What it costs to index the standard application on a developer machine (review R1, measurement first).
 *
 *   npm run bench:sdk                                    # inventory only: find the SDK, count what an index would read
 *   npm run bench:sdk -- --build                         # also build a throwaway index and time it
 *   npm run bench:sdk -- --path "D:\\FnO\\PackagesLocalDirectory" --build --out sdk-cost.json
 *   npm run bench:sdk -- --xppconfig MyEnv___10.0.2345.67 --build
 *
 * Where the SDK is: an explicit --path wins. Otherwise the script reads the Visual Studio metadata configurations in
 * %LOCALAPPDATA%\Microsoft\Dynamics365\XPPConfig\*.json (the "Configure Metadata" dialog writes them) and takes that
 * configuration's "Folders for reference metadata" (ReferencePackagesPaths, else FrameworkDirectory). So a moved SDK
 * is found again once Visual Studio points at its new folder, or by passing --path. With several configurations it
 * stops and lists them rather than guessing (the same rule as the Visual Studio extension).
 *
 * It only reads the SDK folder. The custom metadata folder (ModelStoreFolder) is never scanned, and the scan is
 * confined: a package folder that is a link to somewhere else (how custom models get mapped in) is skipped. With
 * --build it writes a throwaway index and bundle into a new folder under --workdir (default: the temporary folder),
 * deleted afterwards unless --keep. The JSON holds counts, sizes and timings, and no paths or object names, so it can be shared.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function parseArgs(argv) {
  const opts = { paths: [], xppconfig: null, build: false, keep: false, out: null, workdir: null, dist: path.join(REPO, 'dist') };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i].replace(/^--/, '');
    const take = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`--${key} needs a value.`);
      return value;
    };
    switch (key) {
      case 'path': opts.paths.push(take()); break;
      case 'xppconfig': opts.xppconfig = take(); break;
      case 'build': opts.build = true; break;
      case 'keep': opts.keep = true; break;
      case 'out': opts.out = take(); break;
      case 'workdir': opts.workdir = take(); break;
      case 'dist': opts.dist = take(); break;
      default: throw new Error(`Unknown option ${argv[i]}. See the header of scripts/bench/sdk-cost.mjs.`);
    }
  }
  return opts;
}

/** The folder Visual Studio keeps metadata configurations in, or null off Windows without LOCALAPPDATA. */
export function xppConfigDir(env = process.env) {
  return env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Microsoft', 'Dynamics365', 'XPPConfig') : null;
}

/**
 * The application version in a configuration file name: <name>__<version>, which Visual Studio can also write with
 * three underscores. Null when the part after the last separator is not a dotted version (the VS extension's rule).
 */
export function configVersion(fileName) {
  const m = /__+(\d+(?:\.\d+)+)$/.exec(fileName);
  return m ? m[1] : null;
}

/** Real path when it resolves, else the absolute path; lower-cased on Windows and macOS, whose file systems ignore case. */
export function canonicalPath(p, realpath = fs.realpathSync.native) {
  let out;
  try {
    out = realpath(p);
  } catch {
    out = path.resolve(p);
  }
  return process.platform === 'win32' || process.platform === 'darwin' ? out.toLowerCase() : out;
}

/** Reads one configuration file into the fields this script needs. Tolerates a UTF-8 byte order mark. */
export function readXppConfig(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const text = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const refs = Array.isArray(raw.ReferencePackagesPaths) ? raw.ReferencePackagesPaths.map(text).filter(Boolean) : [];
  const framework = text(raw.FrameworkDirectory);
  const name = path.basename(file, '.json');
  return {
    name,
    applicationVersion: configVersion(name),
    referencePaths: refs.length ? refs : framework ? [framework] : [],
    modelStore: text(raw.ModelStoreFolder) ?? text(raw.DebugSourceFolder),
  };
}

/**
 * Decides which folders to measure. Returns { roots, config, note } or throws with a message that says what to pass.
 * `configDir` and `exists` are parameters so the choice is testable off Windows.
 */
export function resolveSdkRoots(opts, configDir = xppConfigDir(), exists = fs.existsSync) {
  if (opts.paths.length) {
    const missing = opts.paths.filter((p) => !exists(p));
    if (missing.length) throw new Error(`--path does not exist: ${missing.join(', ')}`);
    return { roots: opts.paths, config: null, note: 'from --path' };
  }
  if (!configDir || !exists(configDir)) {
    throw new Error('No Visual Studio metadata configuration found (XPPConfig). Pass the SDK folder with --path "<...>\\PackagesLocalDirectory".');
  }
  const files = fs.readdirSync(configDir).filter((f) => f.toLowerCase().endsWith('.json')).sort();
  if (!files.length) throw new Error(`No configuration in ${configDir}. Pass the SDK folder with --path.`);
  let chosen;
  if (opts.xppconfig) {
    const wanted = opts.xppconfig.toLowerCase().replace(/\.json$/, '');
    chosen = files.find((f) => f.toLowerCase().replace(/\.json$/, '') === wanted);
    if (!chosen) throw new Error(`No configuration named ${opts.xppconfig}. Found: ${files.map((f) => f.replace(/\.json$/i, '')).join(', ')}`);
  } else if (files.length === 1) {
    chosen = files[0];
  } else {
    throw new Error(`Several metadata configurations; pick one with --xppconfig <name>: ${files.map((f) => f.replace(/\.json$/i, '')).join(', ')}`);
  }
  const config = readXppConfig(path.join(configDir, chosen));
  // Compared by real path, so a reference folder that is a link or junction to the custom folder is excluded too. A
  // reference that is the custom folder or inside it is dropped; one that contains it would pull custom models into the
  // scan, so the run stops and asks for --path instead.
  const custom = config.modelStore ? canonicalPath(config.modelStore) : null;
  const inside = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
  const roots = config.referencePaths.filter((p) => !(custom && inside(canonicalPath(p), custom)));
  const containing = custom ? roots.filter((p) => inside(custom, canonicalPath(p))) : [];
  if (containing.length) {
    throw new Error(
      `Reference folder ${containing.join(', ')} contains the custom metadata folder, so a scan would read custom models. ` +
        'Pass the standard SDK folder with --path.',
    );
  }
  if (!roots.length) throw new Error(`Configuration ${config.name} lists no reference metadata folder. Pass --path.`);
  const missing = roots.filter((p) => !exists(p));
  if (missing.length) {
    throw new Error(
      `Configuration ${config.name} points at a folder that is not there (moved?): ${missing.join(', ')}. ` +
        'Update "Folders for reference metadata" in Visual Studio (Extensions > Dynamics 365 > Configure Metadata), or pass --path.',
    );
  }
  return { roots, config, note: `from XPPConfig ${config.name}` };
}

const log = (msg) => process.stderr.write(`[sdk-cost] ${msg}\n`);
const round = (v, d = 1) => +v.toFixed(d);
const mib = (bytes) => round(bytes / 2 ** 20);

/** Label rows in one label file, by the indexer's rule (parseLabels): a line with `=` whose key is not indented. */
export function countLabelRows(content) {
  let rows = 0;
  for (const line of content.replace(/^\uFEFF/, '').split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0 && line[0] !== ' ' && line[0] !== '\t') rows++;
  }
  return rows;
}

/**
 * Counts what an index run would read, by type and by label language. Reads directory entries and sizes, and the label
 * files to count their rows: in a real SDK most of the working index is label rows, and their count sets the cost.
 */
export async function inventory(scanPackagesDir, root) {
  const byType = {};
  const labelLanguages = {};
  const packages = new Set();
  let files = 0;
  let bytes = 0;
  for await (const f of scanPackagesDir(root, { confined: true })) {
    files++;
    bytes += f.size ?? 0;
    packages.add(f.package);
    const t = (byType[f.type] ??= { files: 0, bytes: 0 });
    t.files++;
    t.bytes += f.size ?? 0;
    if (f.type === 'Label') {
      const lang = path.basename(path.dirname(f.filePath));
      const l = (labelLanguages[lang] ??= { files: 0, bytes: 0, rows: 0 });
      l.files++;
      l.bytes += f.size ?? 0;
      const rows = countLabelRows(await fs.promises.readFile(f.filePath, 'utf8'));
      l.rows += rows;
      t.rows = (t.rows ?? 0) + rows;
    }
  }
  return { files, bytes, packages: packages.size, byType, labelLanguages };
}

function peakRssMiB() {
  // maxRSS is in kilobytes.
  return round(process.resourceUsage().maxRSS / 1024);
}

/** Benchmark snapshots measure size/time only, so they explicitly allow indexes without stored raw XML. */
export function snapshotForBenchmark(snapshotIndex, dbFile, bundleFile, root) {
  snapshotIndex(dbFile, bundleFile, { relativePathsRoot: root, allowNoRawXml: true });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  process.env.MCP_LOG_LEVEL ??= 'WARN';
  if (!fs.existsSync(path.join(opts.dist, 'src/indexer/db.js'))) {
    throw new Error(`No build at ${opts.dist}. Run npm run build first (npm run bench:sdk does).`);
  }
  const load = (rel) => import(pathToFileURL(path.join(opts.dist, rel)).href);
  const scanner = await load('src/indexer/scanner.js');

  const { roots, config, note } = resolveSdkRoots(opts);
  log(`${roots.length} folder(s) ${note}`);

  const inventories = [];
  for (const [i, root] of roots.entries()) {
    const t = performance.now();
    const inv = await inventory(scanner.scanPackagesDir, root);
    inv.scanMs = Math.round(performance.now() - t);
    inventories.push(inv);
    const labels = inv.byType.Label ?? { files: 0, bytes: 0 };
    log(`folder ${i + 1}: ${inv.packages} packages, ${inv.files - labels.files} object files (${mib(inv.bytes - labels.bytes)} MiB), ` +
      `${labels.files} label files in ${Object.keys(inv.labelLanguages).length} languages (${mib(labels.bytes)} MiB, ${(labels.rows ?? 0).toLocaleString('en-US')} rows), scan ${inv.scanMs} ms`);
  }

  let build = null;
  if (opts.build) {
    const mod = { db: await load('src/indexer/db.js'), buildIndex: await load('src/indexer/buildIndex.js'), snapshot: await load('src/indexer/indexSnapshot.js'), runtimeTuning: await load('src/runtimeTuning.js') };
    // buildIndex indexes one packages root per database (a second root would look like deletions), so the build
    // covers the first reference folder: the downloaded PackagesLocalDirectory. Others are only inventoried.
    const root = roots[0];
    if (roots.length > 1) log(`--build covers folder 1 of ${roots.length} only (build.folderIndex 0); the others are inventoried, not built`);
    // Always a new, empty folder (under --workdir when given), so a run never reuses or overwrites an earlier index.
    if (opts.workdir) fs.mkdirSync(opts.workdir, { recursive: true });
    const work = fs.mkdtempSync(path.join(opts.workdir ?? os.tmpdir(), 'd365-sdk-cost-'));
    const dbFile = path.join(work, 'index.db');
    const bundleFile = path.join(work, 'bundle.db');
    try {
      log(`building a throwaway index in ${work} (the SDK folder is only read)`);
      const cpu0 = process.cpuUsage();
      let t = performance.now();
      const db = mod.db.openDb(dbFile);
      let stats;
      try {
        stats = await mod.buildIndex.buildIndex(db, root, true, { confined: true });
      } finally {
        db.close();
      }
      const fullMs = performance.now() - t;
      const cpu = process.cpuUsage(cpu0);
      const dbBytes = ['', '-wal'].reduce((s, x) => s + (fs.existsSync(dbFile + x) ? fs.statSync(dbFile + x).size : 0), 0);
      // Read now: the process-wide peak would otherwise include the rerun and the snapshot.
      const buildPeakRssMiB = peakRssMiB();
      log(`full build ${round(fullMs / 1000)} s, CPU ${round((cpu.user + cpu.system) / 1e6)} s, peak RSS ${buildPeakRssMiB} MiB, index ${mib(dbBytes)} MiB, ${stats.errors} errors`);

      t = performance.now();
      const db2 = mod.db.openDb(dbFile);
      let noopStats;
      try {
        noopStats = await mod.buildIndex.buildIndex(db2, root, false, { confined: true });
      } finally {
        db2.close();
      }
      const noopMs = performance.now() - t;
      log(`no-op rerun ${round(noopMs / 1000)} s`);

      t = performance.now();
      snapshotForBenchmark(mod.snapshot.snapshotIndex, dbFile, bundleFile, root);
      const bundleMs = performance.now() - t;
      const bundleBytes = fs.statSync(bundleFile).size;
      log(`bundle ${mib(bundleBytes)} MiB in ${round(bundleMs / 1000)} s`);

      build = {
        fullMs: Math.round(fullMs),
        cpuMs: Math.round((cpu.user + cpu.system) / 1000),
        // Which inventory entry the build covers (0-based), and how many folders were found.
        folderIndex: 0,
        folders: roots.length,
        // D365_INDEX_LABEL_LANGUAGES of the run (['*'] reads every language); the inventory always counts them all.
        labelLanguages: mod.runtimeTuning.runtimeTuning().D365_INDEX_LABEL_LANGUAGES,
        peakRssMiB: buildPeakRssMiB,
        peakRssWithSnapshotMiB: peakRssMiB(),
        workingIndexBytes: dbBytes,
        noopMs: Math.round(noopMs),
        bundleBytes,
        bundleMs: Math.round(bundleMs),
        stats: { ...stats, errorsByType: stats.errorsByType },
        noopStats: { added: noopStats.added, updated: noopStats.updated, skipped: noopStats.skipped, deleted: noopStats.deleted },
      };
    } finally {
      if (!opts.keep) fs.rmSync(work, { recursive: true, force: true });
    }
  }

  const result = {
    schema: 1,
    harness: 'sdk-cost',
    createdAt: new Date().toISOString(),
    environment: {
      node: process.version, platform: `${process.platform}-${process.arch}`,
      cpu: os.cpus()[0]?.model ?? 'unknown', cpus: os.cpus().length, memoryGiB: round(os.totalmem() / 2 ** 30),
    },
    source: { kind: config ? 'xppconfig' : 'path', applicationVersion: config?.applicationVersion ?? null, folders: roots.length },
    inventory: inventories,
    build,
  };
  const json = `${JSON.stringify(result, null, 2)}\n`;
  if (opts.out) fs.writeFileSync(opts.out, json);
  else process.stdout.write(json);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    process.stderr.write(`[sdk-cost] ${err.message}\n`);
    process.exit(1);
  });
}
