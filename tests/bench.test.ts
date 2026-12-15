import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildIndex, countIndexRows } from '../src/indexer/buildIndex.js';
import { openDb } from '../src/indexer/db.js';
// @ts-expect-error plain ESM script without type declarations
import * as corpusModule from '../scripts/bench/corpus.mjs';
// @ts-expect-error plain ESM script without type declarations
import * as compareModule from '../scripts/bench/compare.mjs';

interface Corpus {
  units: number;
  objectFiles: number;
  labelFiles: number;
  labelRows: number;
  probe: Record<string, string | number>;
  changeTargets: { label: { file: string; fileIndex: number; count: number }; object: string };
}
interface Metric { value: number; unit: string; gate?: boolean }
interface BenchResult { corpus: { requested: { objects: number; labels: number } }; metrics: Record<string, Metric> }
interface Comparison { sameCorpus: boolean; regressions: { name: string }[]; rows: { name: string; regression: boolean }[] }

const corpus = corpusModule as {
  OBJECTS_PER_UNIT: number;
  generateCorpus(root: string, options: { objects: number; labels: number }): Corpus;
  changeLabelFile(target: Corpus['changeTargets']['label'], revision: number): void;
};
const compare = compareModule as {
  compareResults(baseline: BenchResult, current: BenchResult, threshold?: number): Comparison;
  checkCeilings(result: BenchResult): { applied: boolean; breaches: { name: string }[] };
  CEILINGS: { metrics: Record<string, number> };
};

function result(metrics: Record<string, Metric>, objects = 1000): BenchResult {
  return { corpus: { requested: { objects, labels: 5000 } }, metrics };
}

describe('bench compare', () => {
  it('flags a metric more than 25% worse and beyond its noise floor', () => {
    const base = result({ 'index.full': { value: 10_000, unit: 'index_ms' }, 'tool.a.p50': { value: 10, unit: 'ms' } });
    const cur = result({ 'index.full': { value: 13_000, unit: 'index_ms' }, 'tool.a.p50': { value: 12, unit: 'ms' } });
    const out = compare.compareResults(base, cur);
    expect(out.sameCorpus).toBe(true);
    expect(out.regressions.map((r) => r.name)).toEqual(['index.full']);
  });

  it('ignores a large relative change below the floor, an info metric, and a metric one side lacks', () => {
    const base = result({ 'tool.a.p50': { value: 0.1, unit: 'ms' }, 'tool.a.p95': { value: 5, unit: 'ms', gate: false } });
    const cur = result({
      'tool.a.p50': { value: 0.3, unit: 'ms' },
      'tool.a.p95': { value: 50, unit: 'ms', gate: false },
      'tool.b.p50': { value: 99, unit: 'ms' },
    });
    expect(compare.compareResults(base, cur).regressions).toEqual([]);
  });

  it('holds the full corpus to the hard ceilings: 700 MiB bundle, 1.6 GiB working index', () => {
    const MiB = 1024 * 1024;
    expect(compare.CEILINGS.metrics).toEqual({ 'bundle.bytes': 700 * MiB, 'bundle.working_index_bytes': 1.6 * 1024 * MiB });
    const full = (bundle: number, working: number): BenchResult => ({
      corpus: { requested: { objects: 50_000, labels: 2_000_000 } },
      metrics: { 'bundle.bytes': { value: bundle, unit: 'bytes' }, 'bundle.working_index_bytes': { value: working, unit: 'bytes' } },
    });
    expect(compare.checkCeilings(full(355 * MiB, 1100 * MiB))).toMatchObject({ applied: true, breaches: [] });
    expect(compare.checkCeilings(full(701 * MiB, 1100 * MiB)).breaches.map((b) => b.name)).toEqual(['bundle.bytes']);
    expect(compare.checkCeilings(full(355 * MiB, 1700 * MiB)).breaches.map((b) => b.name)).toEqual(['bundle.working_index_bytes']);
    // A full run without the working-index figure cannot prove it holds.
    expect(compare.checkCeilings({ ...full(1, 1), metrics: { 'bundle.bytes': { value: 1, unit: 'bytes' } } }).breaches).toHaveLength(1);
    // Smaller corpora (CI) are not held to them.
    expect(compare.checkCeilings(result({ 'bundle.bytes': { value: 900 * MiB, unit: 'bytes' } }))).toMatchObject({ applied: false, breaches: [] });
  });

  it('reports when the two runs used different corpus sizes', () => {
    expect(compare.compareResults(result({}, 1000), result({}, 2000)).sameCorpus).toBe(false);
  });
});

describe('bench corpus', () => {
  const dirs: string[] = [];
  const tmp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-bench-test-'));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is byte-identical for the same options', () => {
    const list = (root: string) =>
      (fs.readdirSync(root, { recursive: true, withFileTypes: true }) as fs.Dirent[])
        .filter((e) => e.isFile())
        .map((e) => {
          const file = path.join(e.parentPath, e.name);
          return `${path.relative(root, file)}:${fs.readFileSync(file, 'utf8')}`;
        })
        .sort();
    const a = tmp();
    const b = tmp();
    corpus.generateCorpus(a, { objects: 30, labels: 50 });
    corpus.generateCorpus(b, { objects: 30, labels: 50 });
    expect(list(a)).toEqual(list(b));
  });

  it('indexes cleanly into the requested number of objects and labels, and a label file change is picked up', async () => {
    const root = tmp();
    const generated = corpus.generateCorpus(root, { objects: 48, labels: 10_000 });
    expect(generated.units).toBe(48 / corpus.OBJECTS_PER_UNIT);
    const db = openDb(':memory:');
    try {
      const stats = await buildIndex(db, root, true);
      expect(stats.errors).toBe(0);
      expect(countIndexRows(db)).toEqual({ objects: generated.objectFiles, labels: generated.labelRows });
      expect(db.prepare(`SELECT COUNT(*) AS n FROM ax_objects WHERE name = ?`).get(generated.probe.table)).toEqual({ n: 1 });

      corpus.changeLabelFile(generated.changeTargets.label, 1);
      const again = await buildIndex(db, root, false);
      expect(again.updated).toBe(1);
      expect(countIndexRows(db).labels).toBe(generated.labelRows + 1);
    } finally {
      db.close();
    }
  });
});
