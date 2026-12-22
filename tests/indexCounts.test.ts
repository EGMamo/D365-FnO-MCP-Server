/**
 * get_index_stats reads object and label counts recorded in ax_meta (index_counts). Every write path drops them,
 * an index run and snapshot normalization record them again, and an index or bundle without them counts live.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIndex, getIndexStats } from '../src/indexer/buildIndex.js';
import {
  computeIndexCounts,
  createIndexWriter,
  getMeta,
  META_KEYS,
  openDb,
  openDbReadOnly,
  prune,
  readIndexCounts,
  setMeta,
  type Database,
} from '../src/indexer/db.js';
import { upsertLabels, upsertObject } from './helpers/seedRows.js';
import { snapshotIndex } from '../src/indexer/indexSnapshot.js';

const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

let root: string;
let dbFile: string;
let db: Database;

function stagePackages(dir: string): void {
  for (const [folder, file] of [
    ['AxTable', 'AxTableSample.xml'],
    ['AxClass', 'AxClassSample.xml'],
    ['AxEnum', 'AxEnumSample.xml'],
  ]) {
    const target = path.join(dir, 'Pkg', 'Pkg', folder);
    fs.mkdirSync(target, { recursive: true });
    fs.copyFileSync(path.join(fixturesDir, file), path.join(target, file));
  }
  const labels = path.join(dir, 'Pkg', 'Pkg', 'AxLabelFile', 'LabelResources', 'en-US');
  fs.mkdirSync(labels, { recursive: true });
  fs.writeFileSync(path.join(labels, 'Lbl.en-US.label.txt'), 'One=First label\nTwo=Second label\n');
}

const stored = () => getMeta(db, META_KEYS.indexCounts);

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'index-counts-'));
  stagePackages(path.join(root, 'packages'));
  dbFile = path.join(root, 'index.db');
  db = openDb(dbFile);
  await buildIndex(db, path.join(root, 'packages'), true);
});

afterAll(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('index counts in ax_meta', () => {
  it('records the counts at the end of an index run, and get_index_stats reads them', () => {
    const counts = readIndexCounts(db);
    expect(counts).toEqual(computeIndexCounts(db));
    expect(counts).toMatchObject({ objects: 3, labels: 2 });
    // Proof the stored value is what get_index_stats reports: a recorded value nobody could count.
    setMeta(db, META_KEYS.indexCounts, JSON.stringify({ objects: 7, labels: 9, byType: { Table: 7 } }));
    expect(getIndexStats(db)).toMatchObject({ totalObjects: 7, totalLabels: 9, byType: { Table: 7 } });
    expect(getIndexStats(db, { live: true })).toMatchObject({ totalObjects: 3, totalLabels: 2 });
  });

  it('counts live when the stored counts are missing or malformed (older indexes and bundles)', () => {
    for (const bad of ['not json', '{"objects":1,"labels":0,"byType":{"Table":2}}', '{"objects":-1,"labels":0,"byType":{}}']) {
      setMeta(db, META_KEYS.indexCounts, bad);
      expect(readIndexCounts(db), bad).toBeNull();
      expect(getIndexStats(db)).toMatchObject({ totalObjects: 3, totalLabels: 2 });
    }
    db.prepare(`DELETE FROM ax_meta WHERE key = ?`).run(META_KEYS.indexCounts);
    expect(getIndexStats(db)).toMatchObject({ totalObjects: 3, totalLabels: 2, byType: { Class: 1, Enum: 1, Table: 1 } });
  });

  it('drops the counts on every write path: writer, object upsert, label replacement and prune', () => {
    const writes: [string, () => void][] = [
      ['createIndexWriter', () => createIndexWriter(db)],
      ['upsertObject', () => upsertObject(db, { type: 'Class', name: 'Extra', package: 'Pkg', file_path: '/x/Extra.xml', raw_xml: null, file_mtime: 1 })],
      ['upsertLabels', () => upsertLabels(db, [{ labelId: 'Lbl:Three', value: 'Third' }], '/x/Lbl.en-US.label.txt')],
      ['prune', () => prune(db, new Set(), new Set(['/x/Lbl.en-US.label.txt']))],
    ];
    for (const [name, write] of writes) {
      setMeta(db, META_KEYS.indexCounts, JSON.stringify(computeIndexCounts(db)));
      write();
      expect(stored(), name).toBeNull();
    }
  });

  it('records them again in a snapshot, counted on the copy that is served', async () => {
    await buildIndex(db, path.join(root, 'packages'), true);
    // A write after the run left the source's counts stale in the meantime.
    setMeta(db, META_KEYS.indexCounts, JSON.stringify({ objects: 1, labels: 1, byType: { Table: 1 } }));
    const bundle = path.join(root, 'bundle.db');
    snapshotIndex(dbFile, bundle, { relativePathsRoot: path.join(root, 'packages') });
    const served = openDbReadOnly(bundle);
    try {
      expect(readIndexCounts(served)).toEqual(computeIndexCounts(served));
      expect(getIndexStats(served)).toMatchObject({ totalObjects: 3, totalLabels: 2 });
    } finally {
      served.close();
    }
  });
});
