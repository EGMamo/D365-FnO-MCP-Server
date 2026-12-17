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
// @ts-expect-error plain ESM script without type declarations
import * as runModule from '../scripts/bench/run.mjs';
// @ts-expect-error plain ESM script without type declarations
import * as toolsModule from '../scripts/bench/tools.mjs';

interface Corpus {
  units: number;
  objectsPerUnit: number;
  objectFiles: number;
  objectBytes: number;
  byType: Record<string, { files: number; bytes: number }>;
  profileUnsupported: string[];
  labelFiles: number;
  labelRows: number;
  labelBytes: number;
  probe: Record<string, string | number>;
  changeTargets: { label: { file: string; fileIndex: number; count: number }; object: string };
}
interface Metric { value: number; unit: string; gate?: boolean }
interface BenchResult { corpus: { requested: { objects: number; labels: number } }; metrics: Record<string, Metric> }
interface Comparison { sameCorpus: boolean; regressions: { name: string }[]; rows: { name: string; regression: boolean }[] }

interface Profile { byType: Record<string, { files: number; bytes: number }> }
interface Probe { label: string; tool: string; expect: 'hit' | 'miss'; args(i: number): Record<string, unknown> }
const tools = toolsModule as {
  toolCalls(probe: Record<string, unknown>, units: number, packages?: number): Probe[];
  isEmptyAnswer(text: string): boolean;
};
const run = runModule as {
  parseArgs(argv: string[]): {
    objects: number; labels: number; scale?: string; profile?: string; labelsGiven: boolean;
    concurrency: number[]; concurrencyCalls: number;
  };
  CONCURRENCY_CHEAP: string[];
  CONCURRENCY_HEAVY: string;
  readProfile(file: string): Profile & { objectFiles: number; objectBytes: number; labelBytes: number; labelRows: number | null };
};
const corpus = corpusModule as {
  PROBE_OBJECTS_PER_UNIT: number;
  generateCorpus(root: string, options: { objects: number; labels?: number | null; profile?: Profile | null }): Corpus;
  changeLabelFile(target: Corpus['changeTargets']['label'], revision: number): void;
  realProbes(plan: { slots: { template: { type: string; name: string; xml: string }; copy: number }[] }): Record<string, string>;
};
const compare = compareModule as {
  compareResults(baseline: BenchResult, current: BenchResult, threshold?: number): Comparison;
  checkCeilings(result: BenchResult): { applied: boolean; breaches: { name: string }[] };
  calibrate(sdkCost: unknown, bench: unknown, tolerance?: number): { within: boolean; rows: { name: string; change: number | null; within: boolean }[]; excluded: { files: number; share: number; types: string[] } };
  calibrationMarkdown(result: unknown): string;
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

  it('holds the full corpus to the hard ceilings: 850 MiB bundle, 1.5 GiB working index', () => {
    const MiB = 1024 * 1024;
    expect(compare.CEILINGS.metrics).toEqual({ 'bundle.bytes': 850 * MiB, 'bundle.working_index_bytes': 1.5 * 1024 * MiB });
    const full = (bundle: number, working: number): BenchResult => ({
      corpus: { requested: { objects: 50_000, labels: 2_000_000 } },
      metrics: { 'bundle.bytes': { value: bundle, unit: 'bytes' }, 'bundle.working_index_bytes': { value: working, unit: 'bytes' } },
    });
    expect(compare.checkCeilings(full(741 * MiB, 1312 * MiB))).toMatchObject({ applied: true, breaches: [] });
    expect(compare.checkCeilings(full(851 * MiB, 1312 * MiB)).breaches.map((b) => b.name)).toEqual(['bundle.bytes']);
    expect(compare.checkCeilings(full(741 * MiB, 1600 * MiB)).breaches.map((b) => b.name)).toEqual(['bundle.working_index_bytes']);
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
    corpus.generateCorpus(a, { objects: 200, labels: 50 });
    corpus.generateCorpus(b, { objects: 200, labels: 50 });
    expect(list(a)).toEqual(list(b));
  });

  it('indexes cleanly into the requested number of objects and labels, and a label file change is picked up', async () => {
    const root = tmp();
    const generated = corpus.generateCorpus(root, { objects: 160, labels: 10_000 });
    // 12 probe objects and the 70 real-shaped files of tests/fixtures/real/fasttrack per unit.
    expect(generated.objectsPerUnit).toBe(corpus.PROBE_OBJECTS_PER_UNIT + 70);
    expect(generated.units).toBe(2);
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

describe('bench corpus realism', () => {
  const dirs: string[] = [];
  const tmp = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-bench-real-'));
    dirs.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('has the file size of real metadata, not of the small fixtures', () => {
    const root = tmp();
    const generated = corpus.generateCorpus(root, { objects: 500, labels: 10 });
    const average = generated.objectBytes / generated.objectFiles;
    // Renamed copies still call each other: static calls follow the rename, label ids and members do not.
    const handlers = fs.readFileSync(path.join(root, 'BenchPkg0', 'BenchPkg0', 'AxClass', 'CET_MonitoringHandlers_B0.xml'), 'utf8');
    expect(handlers).toContain('CET_MonitoringBase_B0::saveEventData(');
    expect(handlers).not.toMatch(/CET_MonitoringBase::/);
    expect(handlers).toContain('@CETM:MonitoringCallStack');
    // Real FastTrack files average about 4.4 KB; the fixtures alone averaged 0.6 KB.
    expect(average).toBeGreaterThan(3500);
    expect(average).toBeLessThan(5500);
    expect(generated.byType.Class.files).toBeGreaterThan(generated.byType.Table.files);
  });

  it('follows a profile: type mix and average file size within a few percent, padded with real methods', async () => {
    const profile: Profile = {
      byType: {
        Class: { files: 600, bytes: 600 * 12_000 },
        Table: { files: 300, bytes: 300 * 15_000 },
        Edt: { files: 100, bytes: 100 * 300 },
        Query: { files: 20, bytes: 20 * 500 },
        AggregateDimension: { files: 5, bytes: 5 * 900 },
        Label: { files: 9, bytes: 9_000 },
      },
    };
    const root = tmp();
    const generated = corpus.generateCorpus(root, { objects: 600, labels: 10, profile });
    expect(generated.profileUnsupported).toEqual(['AggregateDimension']);
    // Every reference to a numbered copy names a copy that was generated (a profile plans more copies of some types).
    const files = (fs.readdirSync(root, { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter((e) => e.isFile() && e.name.endsWith('.xml'));
    const names = new Set(files.map((e) => e.name.slice(0, -4)));
    const dangling = new Set<string>();
    for (const e of files) {
      for (const m of fs.readFileSync(path.join(e.parentPath, e.name), 'utf8').matchAll(/[A-Za-z_][\w.]*_B\d+x\d+\b/g)) {
        if (!names.has(m[0])) dangling.add(m[0]);
      }
    }
    expect([...dangling]).toEqual([]);
    // A type with no real file (Query) falls back to the fixture, named apart but pointing at the unit's probe table.
    const query = fs.readFileSync(path.join(root, 'BenchPkg0', 'BenchPkg0', 'AxQuery', 'Fill0x0Query.xml'), 'utf8');
    expect(query).toContain('<Name>Fill0x0Query</Name>');
    expect(query).toContain('<Table>Bench0Table</Table>');
    const avg = (type: string) => generated.byType[type].bytes / generated.byType[type].files;
    expect(avg('Class')).toBeGreaterThan(12_000 * 0.95);
    expect(avg('Class')).toBeLessThan(12_000 * 1.1);
    expect(avg('Table')).toBeGreaterThan(15_000 * 0.95);
    // The profile's mix shows through the probe objects: about twice as many classes as tables.
    const ratio = generated.byType.Class.files / generated.byType.Table.files;
    expect(ratio).toBeGreaterThan(1.6);
    expect(ratio).toBeLessThan(2.2);

    const db = openDb(':memory:');
    try {
      const stats = await buildIndex(db, root, true);
      expect(stats.errors).toBe(0);
      expect(stats.collisions).toBe(0);
      expect(countIndexRows(db).objects).toBe(generated.objectFiles);
      // Padding adds methods the parser keeps, so the extra bytes are indexed like real code.
      const padded = db.prepare(`SELECT COUNT(*) AS n FROM ax_methods WHERE name LIKE 'benchPad%'`).get() as { n: number };
      expect(padded.n).toBeGreaterThan(0);
    } finally {
      db.close();
    }
    // Generating and indexing three padded units takes several seconds on a Windows runner.
  }, 60_000);

  it('calibrates a run against a real SDK per byte of source, over the types the corpus generates', () => {
    const sdkCost = {
      inventory: [{ byType: {
        Class: { files: 1000, bytes: 5_000_000 },
        // Reports are big and indexed by name only; the corpus has no template, so they stay out of the ratios.
        Report: { files: 10, bytes: 5_000_000 },
        Label: { files: 10, bytes: 10_000_000, rows: 100_000 },
      } }],
      build: { workingIndexBytes: 45_000_000, bundleBytes: 30_000_000 },
    };
    // A corpus at a tenth of the size with the same shape: 5,000 B files, 2 label bytes per object byte, 100 B rows,
    // 3 index bytes and 2 bundle bytes per source byte.
    const bench = (avg: number, labelBytes: number, rowBytes: number, working: number, bundle: number) => ({
      corpus: { objectFiles: 100, objectBytes: avg * 100, labelBytes, labelRows: labelBytes / rowBytes, byType: { Class: { files: 100, bytes: avg * 100 } } },
      bundle: { workingIndexBytes: working, bytes: bundle },
    });
    const same = compare.calibrate(sdkCost, bench(5000, 1_000_000, 100, 4_500_000, 3_000_000));
    expect(same.within).toBe(true);
    expect(same.excluded).toMatchObject({ files: 10, types: ['Report'] });
    expect(same.excluded.share).toBeCloseTo(0.5);
    expect(compare.calibrationMarkdown(same)).toMatch(/Left out on the SDK side.*Report/s);
    // Short label rows: the row figure is off even when the bytes match.
    const shortRows = compare.calibrate(sdkCost, bench(5000, 1_000_000, 50, 4_500_000, 3_000_000));
    expect(shortRows.rows.find((r) => r.name === 'average label row bytes')?.within).toBe(false);
    const off = compare.calibrate(sdkCost, bench(600, 1_000_000, 100, 9_000_000, 3_000_000));
    expect(off.within).toBe(false);
    expect(off.rows.find((r) => r.name === 'average object file bytes')?.within).toBe(false);
    // --build indexes one folder; a second inventoried folder must not dilute the reference ratios.
    const twoFolders = { ...sdkCost, inventory: [...sdkCost.inventory, sdkCost.inventory[0]], build: { ...sdkCost.build, folderIndex: 0 } };
    expect(compare.calibrate(twoFolders, bench(5000, 1_000_000, 100, 4_500_000, 3_000_000)).within).toBe(true);
    // An inventory without a build cannot confirm the index or bundle figures.
    expect(compare.calibrate({ inventory: sdkCost.inventory }, bench(5000, 1_000_000, 100, 1, 1)).within).toBe(false);
    // Without row counts (an older bench:sdk result) the row figure is reported, not checked.
    const noRows = { ...sdkCost, inventory: [{ byType: { ...sdkCost.inventory[0].byType, Label: { files: 10, bytes: 10_000_000 } } }] };
    expect(compare.calibrate(noRows, bench(5000, 1_000_000, 100, 4_500_000, 3_000_000)).within).toBe(true);
  });

  it('sizes labels from a profile over the generated types, in rows of the profile\'s size', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-labels-'));
    try {
      const file = path.join(root, 'sdk-cost.json');
      fs.writeFileSync(file, JSON.stringify({ harness: 'sdk-cost', inventory: [{ byType: {
        Class: { files: 700, bytes: 700 * 8000 }, Table: { files: 300, bytes: 300 * 14_000 },
        Report: { files: 10, bytes: 5_000_000 }, Label: { files: 76, bytes: 20_000_000, rows: 200_000 },
      } }] }));
      const real = run.readProfile(file);
      expect(real.labelRows).toBe(200_000);
      const generated = corpus.generateCorpus(path.join(root, 'PackagesLocalDirectory'), { objects: 200, profile: real });
      // Label bytes per object byte of the generated types (Report left out): 20,000,000 / 9,800,000.
      expect(generated.labelBytes / generated.objectBytes).toBeGreaterThan(2.04 * 0.9);
      expect(generated.labelBytes / generated.objectBytes).toBeLessThan(2.04 * 1.1);
      // 100 B rows, as in the profile.
      expect(generated.labelBytes / generated.labelRows).toBeGreaterThan(95);
      expect(generated.labelBytes / generated.labelRows).toBeLessThan(105);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe('bench options', () => {
  it('--scale sdk runs about the size of the standard application unless --objects says otherwise', () => {
    expect(run.parseArgs(['--scale', 'sdk'])).toMatchObject({ objects: 300_000, labels: 2_000_000 });
    expect(run.parseArgs(['--scale', 'sdk', '--objects', '1000'])).toMatchObject({ objects: 1000 });
    expect(() => run.parseArgs(['--scale', 'huge'])).toThrow(/--scale/);
  });

  it('reads an npm run bench:sdk result as a profile, labels kept apart from objects', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-bench-profile-'));
    try {
      const file = path.join(dir, 'sdk-cost.json');
      fs.writeFileSync(file, JSON.stringify({
        harness: 'sdk-cost',
        inventory: [
          { byType: { Class: { files: 10, bytes: 1000 }, Label: { files: 2, bytes: 500 } } },
          { byType: { Class: { files: 5, bytes: 500 }, Table: { files: 1, bytes: 300 } } },
        ],
      }));
      expect(run.readProfile(file)).toMatchObject({
        byType: { Class: { files: 15, bytes: 1500 }, Table: { files: 1, bytes: 300 } },
        objectFiles: 16, objectBytes: 1800, labelBytes: 500,
      });
      const first = run.readProfile(file) as unknown as { signature: string };
      // The same counts under another file name are the same profile; a build narrows it to the built folder.
      const other = path.join(dir, 'renamed.json');
      fs.copyFileSync(file, other);
      expect((run.readProfile(other) as unknown as { signature: string }).signature).toBe(first.signature);
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ ...raw, build: { folderIndex: 1, workingIndexBytes: 1, bundleBytes: 1 } }));
      expect(run.readProfile(file)).toMatchObject({ byType: { Class: { files: 5, bytes: 500 }, Table: { files: 1, bytes: 300 } }, objectFiles: 6, labelBytes: 0 });
      expect((run.readProfile(file) as unknown as { signature: string }).signature).not.toBe(first.signature);
      fs.writeFileSync(file, JSON.stringify({ harness: 'a1' }));
      expect(() => run.readProfile(file)).toThrow(/bench:sdk/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('bench probes', () => {
  it('times hits on real-shaped objects as well as the miss path, and says which is which', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-bench-probes-'));
    try {
      const generated = corpus.generateCorpus(dir, { objects: 200, labels: 10 });
      const probes = tools.toolCalls({ ...generated.probe, labelWords: ['customer'] }, generated.units, 1);
      const labels = probes.map((p) => p.label);
      expect(labels).toEqual(expect.arrayContaining([
        'search_symbols hit', 'search_labels hit', 'get_table_schema real', 'find_security_path real', 'get_class_hierarchy real',
      ]));
      expect(probes.find((p) => p.label === 'search_labels')?.expect).toBe('miss');
      expect(probes.find((p) => p.label === 'get_table_schema real')?.args(0)).toEqual({ tableName: expect.stringMatching(/_B\d+$/) });
      // A corpus without real-shaped objects (an older harness's probe) leaves the real probes out instead of sending null.
      const { real: _real, ...older } = generated.probe;
      void _real;
      expect(tools.toolCalls(older, generated.units, 1).some((p) => p.label.endsWith(' real'))).toBe(false);
      // The probes pick objects that have something to find: a form secured in the same unit, a class with a subclass.
      expect(generated.probe.real).toMatchObject({ Form: 'CET_MonitoringConfiguration', Class: 'CET_MonitoringBase' });
      // Without a role that reaches the privilege, find_security_path has no path, so no form probe is picked.
      const slots = (types: string[]) => ({
        slots: [
          { type: 'Form', name: 'F', xml: '<Name>F</Name>' },
          { type: 'MenuItemDisplay', name: 'M', xml: '<Name>M</Name><Object>F</Object>' },
          { type: 'SecurityPrivilege', name: 'P', xml: '<Name>P</Name><Name>M</Name>' },
          { type: 'SecurityDuty', name: 'D', xml: '<Name>D</Name><Name>P</Name>' },
          { type: 'SecurityRole', name: 'R', xml: '<Name>R</Name><Name>D</Name>' },
        ].filter((t) => types.includes(t.type)).map((template) => ({ template, copy: 0 })),
      });
      const all = ['Form', 'MenuItemDisplay', 'SecurityPrivilege', 'SecurityDuty', 'SecurityRole'];
      expect(corpus.realProbes(slots(all)).Form).toBe('F');
      expect(corpus.realProbes(slots(all.filter((t) => t !== 'SecurityRole'))).Form).toBeUndefined();
      expect(corpus.realProbes(slots(all.filter((t) => t !== 'SecurityDuty'))).Form).toBeUndefined();
      // Without label words (no labels read yet) the label hit probe is left out rather than sent a null query.
      expect(tools.toolCalls(generated.probe, generated.units, 1).some((p) => p.label === 'search_labels hit')).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recognises an empty answer', () => {
    const releasePlansNone = `0 release plan feature(s). ${'Imported from the release planner; this source is being retired. '.repeat(6)}`;
    for (const text of ['', '[]', '{}', '{"query":"x","matches":[]}', '{"paths":{"total":0,"items":[]}}', 'Method x not found in Y.', 'No labels found',
      '{"class":"A","children":[]}', '{"table":"T","accesses":[]}', releasePlansNone]) {
      expect(tools.isEmptyAnswer(text), text).toBe(true);
    }
    for (const text of ['[{"name":"A"}]', '{"matches":[{"object":"A"}]}', '{"name":"CustTable","fields":[]}', '{"paths":{"total":1,"items":[{}]}}']) {
      expect(tools.isEmptyAnswer(text), text).toBe(false);
    }
  });
});

describe('bench concurrency probe', () => {
  it('runs 8 and 32 clients by default, takes other levels, and turns off with 0', () => {
    expect(run.parseArgs([])).toMatchObject({ concurrency: [8, 32], concurrencyCalls: 50 });
    expect(run.parseArgs(['--concurrency', '4,16', '--concurrency-calls', '10'])).toMatchObject({ concurrency: [4, 16], concurrencyCalls: 10 });
    expect(run.parseArgs(['--concurrency', '0']).concurrency).toEqual([]);
    expect(() => run.parseArgs(['--concurrency', 'many'])).toThrow(/--concurrency/);
    expect(() => run.parseArgs(['--concurrency', '1'])).toThrow(/2 or more/);
  });

  it('mixes probes that exist, with one heavy tool', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-bench-conc-'));
    try {
      const generated = corpus.generateCorpus(dir, { objects: 200, labels: 10 });
      const labels = tools.toolCalls(generated.probe, generated.units, 1).map((p) => p.label);
      for (const name of [...run.CONCURRENCY_CHEAP, run.CONCURRENCY_HEAVY]) expect(labels).toContain(name);
      expect(run.CONCURRENCY_CHEAP).not.toContain(run.CONCURRENCY_HEAVY);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
