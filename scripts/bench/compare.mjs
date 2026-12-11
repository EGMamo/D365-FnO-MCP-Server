/**
 * Compares two A1 benchmark results (scripts/bench/run.mjs output) and lists regressions.
 *
 *   node scripts/bench/compare.mjs <baseline.json> <current.json> [--threshold 0.25] [--markdown out.md]
 *
 * Exits 1 when a metric is more than `threshold` worse than the baseline AND worse by more than the
 * metric's noise floor (FLOORS): a 0.05 ms lookup that becomes 0.07 ms is +40% but is timer noise on a
 * shared CI runner, not a regression. Metrics marked `gate: false` (tool p95) and metrics only one side
 * has are listed but never fail the run.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

/** Smallest absolute worsening, per unit, that can count as a regression. */
export const FLOORS = { ms: 0.5, index_ms: 250, bytes: 256 * 1024 };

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
  const md = toMarkdown(result);
  if (opt('markdown')) fs.writeFileSync(opt('markdown'), md);
  console.log(md);
  if (!result.sameCorpus) {
    console.error('Corpus sizes differ; not failing on the comparison.');
    return;
  }
  if (result.regressions.length) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
