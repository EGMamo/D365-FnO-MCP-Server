/**
 * Compares two A1 benchmark results (scripts/bench/run.mjs output) and lists regressions.
 *
 *   node scripts/bench/compare.mjs <baseline.json> <current.json> [--threshold 0.25] [--markdown out.md]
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
 * Hard ceilings for the full-size corpus (50,000 objects / 2,000,000 labels), sized for the 4 GB P0v3 hosted profile.
 * A run of that corpus fails on any of them whatever its baseline says: a slow creep of +20% a release would pass the
 * regression gate forever. Other corpus sizes are not checked against them.
 */
export const CEILINGS = {
  corpus: { objects: 50_000, labels: 2_000_000 },
  metrics: {
    'bundle.bytes': 700 * 1024 * 1024,
    'bundle.working_index_bytes': 1.6 * 1024 * 1024 * 1024,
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

function fmt(value, unit) {
  if (value === null) return '—';
  if (unit === 'bytes') return `${(value / 1024 / 1024).toFixed(2)} MiB`;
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
