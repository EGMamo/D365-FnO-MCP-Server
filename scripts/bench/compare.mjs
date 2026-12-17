/**
 * Compares two A1 benchmark results (scripts/bench/run.mjs output) and lists regressions.
 *
 *   node scripts/bench/compare.mjs <baseline.json> <current.json> [--threshold 0.25] [--markdown out.md]
 *   node scripts/bench/compare.mjs --calibrate <sdk-cost.json> <bench.json>
 *
 * Exits 1 when a metric is more than `threshold` worse than the baseline AND worse by more than the
 * metric's noise floor (FLOORS): a 0.05 ms lookup that becomes 0.07 ms is +40% but is timer noise on a
 * shared CI runner, not a regression. Metrics marked `gate: false` (tool p95) and metrics only one side
 * has are listed but never fail the run. A run of the full 50k/2M corpus also exits 1 when it breaks a hard
 * ceiling (CEILINGS), with or without a regression.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Smallest absolute worsening, per unit, that can count as a regression. */
export const FLOORS = { ms: 0.5, index_ms: 250, bytes: 256 * 1024 };

/**
 * Hard ceilings for the full-size corpus (50,000 objects / 2,000,000 labels). A run of that corpus fails on any of them
 * whatever its baseline says: a slow creep of +20% a release would pass the regression gate forever. Other corpus sizes
 * are not checked against them.
 *
 * Re-set on 2026-12-17 when the corpus became real-shaped (files the size of real metadata instead of 0.6 KB
 * fixtures): that run measured a 741 MiB bundle and a 1,312 MiB working index, and the ceilings sit about 15% above.
 * They guard against growth; they no longer claim that a full standard application fits a given hosted plan. A real
 * SDK of about 280,000 files makes a bundle of about 3 GB (npm run bench:sdk), so hosted sizing is a separate question.
 */
export const CEILINGS = {
  corpus: { objects: 50_000, labels: 2_000_000 },
  metrics: {
    'bundle.bytes': 850 * 1024 * 1024,
    'bundle.working_index_bytes': 1.5 * 1024 * 1024 * 1024,
  },
};

/** The ceilings `result` breaks, and whether they apply to its corpus at all. */
export function checkCeilings(result) {
  const requested = result.corpus?.requested ?? {};
  const applied = requested.objects === CEILINGS.corpus.objects && requested.labels === CEILINGS.corpus.labels;
  const rows = Object.entries(CEILINGS.metrics).map(([name, ceiling]) => {
    const value = result.metrics?.[name]?.value ?? null;
    return { name, value, ceiling, breached: applied && (value === null || value > ceiling) };
  });
  return { applied, rows, breaches: rows.filter((r) => r.breached) };
}

/** Markdown lines for checkCeilings. */
export function ceilingsMarkdown(check) {
  if (!check.applied) return 'Hard ceilings: not checked (they apply to the 50,000-object / 2,000,000-label corpus).\n';
  const lines = check.rows.map((r) => `| ${r.breached ? `**${r.name}**` : r.name} | ${fmt(r.value, 'bytes')} | ${fmt(r.ceiling, 'bytes')} | ${r.breached ? '**over**' : 'ok'} |`);
  const head = check.breaches.length ? `**${check.breaches.length} hard ceiling(s) exceeded.**` : 'Every hard ceiling holds.';
  return `${head}\n\n| Metric | Current | Ceiling | |\n|---|---:|---:|---|\n${lines.join('\n')}\n`;
}

export function compareResults(baseline, current, threshold = 0.25) {
  const rows = [];
  const names = new Set([...Object.keys(baseline.metrics ?? {}), ...Object.keys(current.metrics ?? {})]);
  for (const name of [...names].sort()) {
    const base = baseline.metrics?.[name];
    const cur = current.metrics?.[name];
    if (!base || !cur) {
      rows.push({ name, unit: (base ?? cur).unit, base: base?.value ?? null, current: cur?.value ?? null, change: null, regression: false });
      continue;
    }
    const delta = cur.value - base.value;
    const change = base.value > 0 ? delta / base.value : 0;
    const floor = FLOORS[cur.unit] ?? 0;
    const gated = cur.gate !== false;
    rows.push({ name, unit: cur.unit, base: base.value, current: cur.value, change, gated, regression: gated && change > threshold && delta > floor });
  }
  const sameCorpus = JSON.stringify(baseline.corpus?.requested) === JSON.stringify(current.corpus?.requested);
  return { threshold, sameCorpus, rows, regressions: rows.filter((r) => r.regression) };
}

/**
 * How close a benchmark corpus is to a real SDK (review step 2: within 25% on file size, index size and bundle size).
 * `sdkCost` is an `npm run bench:sdk -- --build` result, `bench` a run.mjs result, ideally made with
 * `--profile <that sdk-cost.json>`. The SDK and the corpus differ in size, so index and bundle are compared per byte of
 * source (object XML plus label files), which carries over between sizes; file and label row sizes are compared directly.
 *
 * Only the object types the corpus generates (`bench.corpus.byType`) count on the SDK side. The others are listed in
 * the report but left out of the ratios: in 10.0.2790 they are 30% of the object XML, and most of that is SSRS reports,
 * which the indexer stores by name only, so counting their bytes would make the real index look smaller than it is.
 */
export function calibrate(sdkCost, bench, tolerance = 0.25) {
  // `--build` indexes one folder only (build.folderIndex); the ratios must use that folder's bytes, not every folder's.
  const inventory = sdkCost.inventory ?? [];
  const built = sdkCost.build ? [inventory[sdkCost.build.folderIndex ?? 0]].filter(Boolean) : inventory;
  const corpus = bench.corpus ?? {};
  const generated = new Set(Object.keys(corpus.byType ?? {}));
  const objects = { files: 0, bytes: 0 };
  const other = { files: 0, bytes: 0, types: new Set() };
  const labels = { files: 0, bytes: 0, rows: 0 };
  for (const folder of built) {
    for (const [type, v] of Object.entries(folder.byType ?? {})) {
      if (type === 'Label') {
        labels.files += v.files;
        labels.bytes += v.bytes;
        labels.rows += v.rows ?? 0;
        continue;
      }
      // A corpus without byType (an older run) is compared against every object type.
      const into = generated.size === 0 || generated.has(type) ? objects : other;
      into.files += v.files;
      into.bytes += v.bytes;
      if (into === other) other.types.add(type);
    }
  }
  const build = sdkCost.build ?? null;
  const row = (name, sdk, current, gate = true) => {
    if (!sdk || !current) return { name, sdk: sdk ?? null, bench: current ?? null, change: null, within: !gate, ...(gate ? {} : { info: true }) };
    const change = (current - sdk) / sdk;
    return { name, sdk, bench: current, change, within: !gate || Math.abs(change) <= tolerance, ...(gate ? {} : { info: true }) };
  };
  const sdkSource = objects.bytes + labels.bytes;
  const corpusSource = corpus.objectBytes ? corpus.objectBytes + (corpus.labelBytes ?? 0) : null;
  const rows = [
    row('average object file bytes', objects.files ? objects.bytes / objects.files : null,
      corpus.objectFiles ? corpus.objectBytes / corpus.objectFiles : null),
    row('label file bytes per object byte', objects.bytes ? labels.bytes / objects.bytes : null,
      corpus.objectBytes && corpus.labelBytes ? corpus.labelBytes / corpus.objectBytes : null),
    row('average label row bytes', labels.rows ? labels.bytes / labels.rows : null,
      corpus.labelRows && corpus.labelBytes ? corpus.labelBytes / corpus.labelRows : null, labels.rows > 0),
    row('working index bytes per source byte', build && sdkSource ? build.workingIndexBytes / sdkSource : null,
      corpusSource && corpus.labelBytes ? bench.bundle?.workingIndexBytes / corpusSource : null),
    row('bundle bytes per source byte', build && sdkSource ? build.bundleBytes / sdkSource : null,
      corpusSource && corpus.labelBytes ? bench.bundle?.bytes / corpusSource : null),
  ];
  return {
    tolerance, rows, within: rows.every((r) => r.within),
    excluded: { files: other.files, bytes: other.bytes, share: objects.bytes + other.bytes ? other.bytes / (objects.bytes + other.bytes) : 0, types: [...other.types].sort() },
  };
}

export function calibrationMarkdown(result) {
  const num = (v) => (v === null ? '—' : v >= 100 ? Math.round(v).toLocaleString('en-US') : v.toFixed(2));
  const lines = result.rows.map((r) =>
    `| ${r.name} | ${num(r.sdk)} | ${num(r.bench)} | ${r.change === null ? '—' : `${r.change >= 0 ? '+' : ''}${(r.change * 100).toFixed(1)}%`} | ${r.info ? 'info' : r.within ? 'ok' : '**off**'} |`);
  const head = result.within
    ? `The corpus is within ${result.tolerance * 100}% of the SDK on every figure.`
    : `**The corpus is more than ${result.tolerance * 100}% off the SDK on at least one figure** (or the SDK run has no build).`;
  const ex = result.excluded;
  const note = ex?.files
    ? `\nLeft out on the SDK side (the corpus has no template for them): ${ex.files.toLocaleString('en-US')} files, ` +
      `${(ex.share * 100).toFixed(1)}% of the object XML (${ex.types.map((t) => t || '(no type)').join(', ')}).\n`
    : '';
  return `${head}\n\n| Figure | SDK | Corpus | Difference | |\n|---|---:|---:|---:|---|\n${lines.join('\n')}\n${note}`;
}

function fmt(value, unit) {
  if (value === null) return '—';
  if (unit === 'bytes') return `${(value / 1024 / 1024).toFixed(2)} MiB`;
  if (unit === 'ratio') return `${value.toFixed(2)}x`;
  return unit === 'index_ms' ? `${Math.round(value)} ms` : `${value.toFixed(3)} ms`;
}

export function toMarkdown(result) {
  const lines = [
    `| Metric | Baseline | Current | Change |`,
    `|---|---:|---:|---:|`,
    ...result.rows.map((r) => {
      const change = r.change === null ? 'new/removed' : `${r.change >= 0 ? '+' : ''}${(r.change * 100).toFixed(1)}%`;
      const name = `${r.name}${r.gated === false ? ' (info)' : ''}`;
      return `| ${r.regression ? '**' + name + '**' : name} | ${fmt(r.base, r.unit)} | ${fmt(r.current, r.unit)} | ${r.regression ? '**' + change + '**' : change} |`;
    }),
  ];
  const head = result.regressions.length
    ? `**${result.regressions.length} metric(s) regressed by more than ${result.threshold * 100}%** (beyond the noise floor).`
    : `No metric regressed by more than ${result.threshold * 100}% (beyond the noise floor).`;
  const corpus = result.sameCorpus ? '' : '\n\nThe two runs used different corpus sizes; the comparison is not meaningful.';
  return `${head}${corpus}\n\n${lines.join('\n')}\n`;
}

function main(argv) {
  if (argv[0] === '--calibrate') {
    if (argv.length !== 3) {
      console.error('Usage: node scripts/bench/compare.mjs --calibrate <sdk-cost.json> <bench.json>');
      process.exit(2);
    }
    const [sdkCost, bench] = argv.slice(1).map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
    const result = calibrate(sdkCost, bench);
    console.log(calibrationMarkdown(result));
    if (!result.within) process.exitCode = 1;
    return;
  }
  const files = argv.filter((a, i) => !a.startsWith('--') && !argv[i - 1]?.startsWith('--'));
  const opt = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  if (files.length !== 2) {
    console.error('Usage: node scripts/bench/compare.mjs <baseline.json> <current.json> [--threshold 0.25] [--markdown out.md]');
    process.exit(2);
  }
  const [baseline, current] = files.map((f) => JSON.parse(fs.readFileSync(f, 'utf8')));
  const result = compareResults(baseline, current, Number(opt('threshold') ?? 0.25));
  const ceilings = checkCeilings(current);
  const md = `${toMarkdown(result)}\n${ceilingsMarkdown(ceilings)}`;
  if (opt('markdown')) fs.writeFileSync(opt('markdown'), md);
  console.log(md);
  if (ceilings.breaches.length) process.exitCode = 1;
  if (!result.sameCorpus) {
    console.error('Corpus sizes differ; not failing on the comparison.');
    return;
  }
  if (result.regressions.length) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
