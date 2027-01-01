/**
 * A5: AOT XML is parsed on worker threads while the main thread stays the only writer, in scan order. The index a
 * run writes must not depend on the number of workers, a file that fails to parse must fail alone, and a changed
 * file size is noticed even when the mtime is the same.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import fsp, { type FileHandle } from 'node:fs/promises';
import { Worker } from 'node:worker_threads';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIndex } from '../src/indexer/buildIndex.js';
import { getObjectByName, openDb, type Database } from '../src/indexer/db.js';
import { createParsePool, runParseJob } from '../src/indexer/parsePool.js';

// Same as the golden master: a sorted scan, so two runs see the files in the same order.
vi.mock('../src/indexer/scanner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/indexer/scanner.js')>();
  return {
    ...actual,
    async *scanPackagesDir(...args: Parameters<typeof actual.scanPackagesDir>) {
      const files = [];
      for await (const file of actual.scanPackagesDir(...args)) files.push(file);
      files.sort((a, b) => (a.filePath < b.filePath ? -1 : a.filePath > b.filePath ? 1 : 0));
      yield* files;
    },
  };
});

const testDir = path.dirname(fileURLToPath(import.meta.url));
const golden = path.join(testDir, 'fixtures', 'golden');

/** Every row of every index table, in id order: what a bundle is built from. */
function dump(db: Database): Record<string, unknown[]> {
  const tables = db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name LIKE 'ax\\_%' ESCAPE '\\' AND name NOT LIKE '%fts%' AND name NOT LIKE '%tri%' AND name <> 'ax_meta' ORDER BY name`).all() as { name: string; sql: string }[];
  // A table without a rowid (the usage references) is read in its primary key order.
  return Object.fromEntries(tables.map(({ name, sql }) => [name, db.prepare(`SELECT * FROM ${name}${/WITHOUT ROWID/i.test(sql) ? '' : ' ORDER BY rowid'}`).all()]));
}

let root: string;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'parse-pool-'));
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

async function indexWith(workers: number, dir = golden, name = `w${workers}`): Promise<{ db: Database; stats: Awaited<ReturnType<typeof buildIndex>> }> {
  const db = openDb(path.join(root, `${name}.db`));
  const stats = await buildIndex(db, dir, true, { indexWorkers: workers, indexWorkerStartAfter: 0 });
  return { db, stats };
}

describe('parse pool', () => {
  it('parses on worker threads and returns typed failures', async () => {
    const pool = createParsePool({ workers: 2, startAfter: 0, storeRawXml: true });
    try {
      const file = path.join(golden, 'GoldenApp', 'GoldenApp', 'AxTable', 'GoldCustTable.xml');
      const outcomes = await Promise.all([
        pool.parse({ filePath: file, type: 'Table', name: 'GoldCustTable', package: 'GoldenApp' }),
        pool.parse({ filePath: path.join(root, 'missing.xml'), type: 'Table', name: 'Missing', package: 'P' }),
      ]);
      expect(pool.startedWorkers).toBe(2);
      expect(outcomes[0]).toEqual(await runParseJob({ filePath: file, type: 'Table', name: 'GoldCustTable', package: 'GoldenApp' }, true));
      expect(outcomes[0]).toMatchObject({ ok: true, parsed: { fields: expect.any(Array) } });
      expect(outcomes[1]).toMatchObject({ ok: false, error: expect.stringContaining('missing.xml') });
    } finally {
      await pool.close();
    }
  });

  it('stays on the main thread for a small run', async () => {
    const pool = createParsePool({ workers: 4, storeRawXml: false });
    try {
      const file = path.join(golden, 'GoldenApp', 'GoldenApp', 'AxTable', 'GoldCustTable.xml');
      expect(await pool.parse({ filePath: file, type: 'Table', name: 'GoldCustTable', package: 'GoldenApp' })).toMatchObject({ ok: true });
      expect(pool.startedWorkers).toBe(0);
    } finally {
      await pool.close();
    }
  });
});

describe('indexing with worker threads', () => {
  it('writes exactly the same rows, ids included, with 0 and 3 workers', async () => {
    const inThread = await indexWith(0);
    const pooled = await indexWith(3);
    try {
      expect(inThread.stats.errors).toBe(0);
      expect({ ...pooled.stats, durationMs: 0 }).toEqual({ ...inThread.stats, durationMs: 0 });
      expect(dump(pooled.db)).toEqual(dump(inThread.db));
    } finally {
      inThread.db.close();
      pooled.db.close();
    }
  });

  it('fails one unparsable file alone and keeps the rest of its batch', async () => {
    const dir = path.join(root, 'broken');
    fs.cpSync(golden, dir, { recursive: true });
    const classDir = path.join(dir, 'GoldenApp', 'GoldenApp', 'AxClass');
    fs.writeFileSync(path.join(classDir, 'Broken.xml'), '<AxClass><Name>Broken</Name');
    const { db, stats } = await indexWith(3, dir, 'broken');
    try {
      expect(stats.errors).toBe(1);
      expect(stats.errorsByType).toEqual({ Class: 1 });
      expect(getObjectByName(db, 'Broken', 'Class')).toBeNull();
      expect(getObjectByName(db, 'GoldCustTable', 'Table')).not.toBeNull();
      expect(db.isTransaction).toBe(false);
    } finally {
      db.close();
    }
  });

  it('re-reads a file whose size changed even when its mtime did not', async () => {
    const dir = path.join(root, 'sized');
    fs.cpSync(golden, dir, { recursive: true });
    const file = path.join(dir, 'GoldenApp', 'GoldenApp', 'AxTable', 'GoldCustTable.xml');
    const { db } = await indexWith(0, dir, 'sized');
    try {
      const { mtime } = fs.statSync(file);
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('</Fields>', '<AxTableField><Name>SizedField</Name></AxTableField></Fields>'));
      fs.utimesSync(file, mtime, mtime);
      const stats = await buildIndex(db, dir, false);
      expect(stats.updated).toBe(1);
      expect(getObjectByName(db, 'GoldCustTable', 'Table')!.fields.map((f) => f.name)).toContain('SizedField');
      // Unchanged files stay skipped.
      expect((await buildIndex(db, dir, false)).updated).toBe(0);
    } finally {
      db.close();
    }
  });
});

it.each(['complete read', 'short reads', 'growth', 'truncation', 'changed after EOF', 'read failure'])(
  'closes the metadata handle after %s and only parses complete input', async (scenario) => {
    const job = { filePath: path.join(golden, 'GoldenApp', 'GoldenApp', 'AxTable', 'GoldCustTable.xml'),
      type: 'Table', name: 'GoldCustTable', package: 'GoldenApp' };
    const bytes = fs.readFileSync(job.filePath);
    const size = bytes.length;
    const actual = scenario === 'growth' ? Buffer.concat([bytes, Buffer.from('x')])
      : scenario === 'truncation' ? bytes.subarray(0, size - 1) : bytes;
    const close = vi.fn(async () => {});
    let checks = 0;
    const stat = async () => ({
      isFile: () => true, size: ++checks > 1 && (scenario === 'changed after EOF' || scenario === 'growth') ? size + 1 : size,
    });
    const read = vi.fn(async (buffer: Buffer, offset: number, length: number, position: number) => {
      if (scenario === 'read failure') throw new Error('interrupted read');
      const bytesRead = actual.copy(buffer, offset, position, position + (scenario === 'short reads' ? Math.min(length, 97) : length));
      return { bytesRead, buffer };
    });
    const open = vi.spyOn(fsp, 'open').mockResolvedValueOnce({ stat, read, close } as unknown as FileHandle);
    try {
      const result = await runParseJob(job, true);
      expect(close).toHaveBeenCalledOnce();
      if (scenario === 'short reads' || scenario === 'complete read') {
        expect(read).toHaveBeenCalledTimes(scenario === 'short reads' ? Math.ceil(size / 97) : 1);
        expect(checks).toBe(2);
        expect(result).toMatchObject({ ok: true, content: bytes.toString('utf8') });
      } else {
        expect(result).toMatchObject({ ok: false, error: expect.stringContaining(
          scenario === 'read failure' ? 'interrupted read' : 'changed during indexing'
        ) });
      }
    } finally {
      open.mockRestore();
    }
  }
);

it('reports oversized metadata as a file error with or without a worker', async () => {
  const filePath = path.join(root, 'too-large.xml');
  fs.writeFileSync(filePath, '');
  fs.truncateSync(filePath, 16 * 1024 * 1024 + 1);
  for (const workers of [0, 1]) {
    const pool = createParsePool({ workers, startAfter: 0, storeRawXml: false });
    try {
      const result = await pool.parse({ filePath, name: 'Oversize', type: 'Class', package: 'Test' });
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining('oversized metadata') });
    } finally {
      await pool.close();
    }
  }
});

it('reserves at most 128 MiB across labels and XML and releases capacity on success and failure', async () => {
  const sent: Array<{ worker: Worker; id: number }> = [];
  const post = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (this: Worker, message: { id: number }) {
    sent.push({ worker: this, id: message.id });
  });
  const pool = createParsePool({ workers: 2, startAfter: 0, storeRawXml: false });
  try {
    const jobs = ['Label', 'Label', 'Label', 'Table', 'Table', 'Label', 'Table', 'Table'].map((type, index) =>
      pool.parse({ type, filePath: String(index), name: 'Test', package: 'Test' }));
    const finish = (i: number, ok: boolean) =>
      sent[i].worker.emit('message', { id: sent[i].id, outcome: ok ? { ok } : { ok, error: 'file error' } });
    expect(sent).toHaveLength(5); // 3 * 32 + 2 * 16
    finish(3, true);
    expect(sent).toHaveLength(5); // next label requires two XML slots
    finish(4, false);
    expect(sent).toHaveLength(6);
    const failed = sent[0].worker;
    failed.emit('error', new Error('worker stopped'));
    expect(sent).toHaveLength(8);
    for (let i = 1; i < sent.length; i++) if (sent[i].worker !== failed && i !== 3 && i !== 4) finish(i, true);
    const results = await Promise.all(jobs);
    expect(results[0]).toMatchObject({ ok: false, error: expect.stringContaining('worker stopped') });
    expect(results[4]).toMatchObject({ ok: false, error: 'file error' });
    expect(results.slice(-2)).toEqual([{ ok: true }, { ok: true }]);
  } finally {
    post.mockRestore();
    await pool.close();
  }
});
