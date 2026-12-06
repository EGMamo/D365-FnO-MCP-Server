import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildIndex } from '../src/indexer/buildIndex.js';
import { openDb, type Database } from '../src/indexer/db.js';
import type { ScannedFile } from '../src/indexer/scanner.js';
import { checkIndexStatus } from '../src/indexer/indexStatus.js';
import { logger } from '../src/utils/logger.js';

// Which file wins a type+name collision must not depend on the order the folder walk yields the files in.
// The scanner is wrapped so each build sees the same files in a chosen order.

const order = vi.hoisted(() => ({ permute: (files: unknown[]) => files }));
vi.mock('../src/indexer/scanner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/indexer/scanner.js')>();
  return {
    ...actual,
    async *scanPackagesDir(dir: string, options?: Parameters<typeof actual.scanPackagesDir>[1]) {
      const files: ScannedFile[] = [];
      for await (const file of actual.scanPackagesDir(dir, options)) files.push(file);
      yield* order.permute(files) as ScannedFile[];
    },
  };
});

const axClass = (name: string, method: string): string =>
  `<?xml version="1.0" encoding="utf-8"?>\n<AxClass xmlns:i="http://www.w3.org/2001/XMLSchema-instance"><Name>${name}</Name>` +
  `<SourceCode><Declaration><![CDATA[\nclass ${name}\n{\n}\n]]></Declaration><Methods>` +
  `<Method><Name>${method}</Name><Source><![CDATA[\npublic void ${method}()\n{\n}\n]]></Source></Method>` +
  `</Methods></SourceCode></AxClass>`;

/** Seeded shuffle, so a failure names the order that produced it. */
function shuffled<T>(items: T[], seed: number): T[] {
  const result = [...items];
  let state = seed;
  for (let i = result.length - 1; i > 0; i--) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    const j = state % (i + 1);
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}

/** The colliding copies, by package/model, plus some objects that do not collide. */
const COPIES: Array<[pkg: string, model: string, method: string]> = [
  ['ZetaPackage', 'ZetaModel', 'fromZeta'],
  ['AlphaPackage', 'AlphaModelB', 'fromAlphaB'],
  ['AlphaPackage', 'AlphaModelA', 'fromAlphaA'],
  ['MikePackage', 'MikeModel', 'fromMike'],
];

let root: string;
const dbs: Database[] = [];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'collision-order-'));
  for (const [pkg, model, method] of COPIES) {
    const dir = path.join(root, pkg, model, 'AxClass');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'ContosoDup.xml'), axClass('ContosoDup', method));
    fs.writeFileSync(path.join(dir, `ContosoOnly${model}.xml`), axClass(`ContosoOnly${model}`, 'run'));
  }
  vi.spyOn(logger, 'warn').mockImplementation(() => {});
  vi.spyOn(logger, 'info').mockImplementation(() => {});
});

afterEach(() => {
  order.permute = (files) => files;
  for (const db of dbs.splice(0)) db.close();
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function snapshot(db: Database) {
  const objects = db
    .prepare(`SELECT type, name, package, model, file_path FROM ax_objects ORDER BY type, name`)
    .all() as Array<Record<string, string>>;
  const methods = db
    .prepare(`SELECT o.name AS object, m.name AS method FROM ax_methods m JOIN ax_objects o ON o.id = m.object_id ORDER BY o.name, m.name`)
    .all();
  return { objects: objects.map((row): Record<string, string> => ({ ...row, file_path: path.relative(root, row.file_path!) })), methods };
}

async function buildWith(seed: number | null, db?: Database) {
  order.permute = seed === null ? (files) => files : (files) => shuffled(files, seed);
  const target = db ?? openDb(':memory:');
  if (!db) dbs.push(target);
  const stats = await buildIndex(target, root, false);
  return { db: target, stats };
}

describe('type+name collisions', () => {
  it('keep the same file whatever order the scan yields', async () => {
    const reference = snapshot((await buildWith(null)).db);
    for (const seed of [1, 2, 3, 7, 42, 99, 1234, 98765]) {
      const { db, stats } = await buildWith(seed);
      expect(stats.collisions, `seed ${seed}`).toBe(COPIES.length - 1);
      expect(snapshot(db), `seed ${seed}`).toEqual(reference);
    }
  });

  it('keep the file of the first package, then model, then path, in ordinal order', async () => {
    const { db } = await buildWith(5);
    const kept = snapshot(db);
    expect(kept.objects.find((row) => row.name === 'ContosoDup')).toEqual({
      type: 'Class',
      name: 'ContosoDup',
      package: 'AlphaPackage',
      model: 'AlphaModelA',
      file_path: path.join('AlphaPackage', 'AlphaModelA', 'AxClass', 'ContosoDup.xml'),
    });
    expect(kept.methods).toContainEqual({ object: 'ContosoDup', method: 'fromAlphaA' });
    expect(kept.methods.filter((row) => (row as { object: string }).object === 'ContosoDup')).toHaveLength(1);
  });

  it('give the same index when an existing index is rebuilt in another order', async () => {
    const fresh = snapshot((await buildWith(null)).db);
    const { db } = await buildWith(11);
    for (const seed of [12, 13, 14, 15]) {
      await buildWith(seed, db);
      expect(snapshot(db), `seed ${seed}`).toEqual(fresh);
    }
  });

  it('report a new file that wins a collision as added in index-status, and one that loses as nothing', async () => {
    const dbPath = path.join(root, '..', `${path.basename(root)}.db`);
    const db = openDb(dbPath);
    try {
      await buildIndex(db, root, false);
    } finally {
      db.close();
    }
    try {
      const loser = path.join(root, 'ZuluPackage', 'ZuluModel', 'AxClass');
      fs.mkdirSync(loser, { recursive: true });
      fs.writeFileSync(path.join(loser, 'ContosoDup.xml'), axClass('ContosoDup', 'fromZulu'));
      expect((await checkIndexStatus({ packagesDir: root, dbPath })).added).toBe(0);

      const winner = path.join(root, 'AaaPackage', 'AaaModel', 'AxClass');
      fs.mkdirSync(winner, { recursive: true });
      fs.writeFileSync(path.join(winner, 'ContosoDup.xml'), axClass('ContosoDup', 'fromAaa'));
      const status = await checkIndexStatus({ packagesDir: root, dbPath });
      expect(status.added).toBe(1);
      expect(status.files.map((file) => path.relative(root, file.path))).toEqual([path.join('AaaPackage', 'AaaModel', 'AxClass', 'ContosoDup.xml')]);
    } finally {
      fs.rmSync(dbPath, { force: true });
    }
  });
});
