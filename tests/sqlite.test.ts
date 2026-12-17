import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import type * as NodeSqlite from 'node:sqlite';
import { pickDatabaseConstructor, SqliteDatabase, WORKER_SQLITE_DATABASE_SOURCE } from '../src/indexer/sqlite.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

type Ctor = typeof NodeSqlite.DatabaseSync;
const fakeNew = class {} as unknown as Ctor;
const fakeOld = class {} as unknown as Ctor;

/**
 * Source files under `dir`. Dot folders are skipped: other test files create and remove `.tmp-*` fixture folders
 * under `tests/` while this runs. A folder that disappears between listing and reading is skipped, not an error.
 */
function sourceFiles(dir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return entries.flatMap((entry) => {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|mjs|js)$/.test(entry.name) ? [full] : [];
  });
}

describe('node:sqlite database shim', () => {
  it('prefers Database (Node 26.11+) and falls back to DatabaseSync (Node 24)', () => {
    expect(pickDatabaseConstructor({ Database: fakeNew, DatabaseSync: fakeOld })).toBe(fakeNew);
    expect(pickDatabaseConstructor({ DatabaseSync: fakeOld })).toBe(fakeOld);
  });

  it('opens a working database on the running Node', () => {
    const db = new SqliteDatabase(':memory:');
    try {
      expect(db.prepare('SELECT 41 + 1 AS answer').get()).toEqual({ answer: 42 });
    } finally {
      db.close();
    }
  });

  it('gives eval workers the same constructor', async () => {
    const source = `${WORKER_SQLITE_DATABASE_SOURCE}
const { parentPort } = require('node:worker_threads');
const db = new SqliteDatabase(':memory:');
parentPort.postMessage(db.prepare('SELECT 7 AS n').get().n);
db.close();`;
    const worker = new Worker(source, { eval: true, execArgv: ['--no-warnings=ExperimentalWarning'] });
    const answer = await new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
    });
    await worker.terminate();
    expect(answer).toBe(7);
  });

  it('is the only module that loads the database class from node:sqlite', () => {
    const shim = path.join(root, 'src', 'indexer', 'sqlite.ts');
    const offenders = [...sourceFiles(path.join(root, 'src')), ...sourceFiles(path.join(root, 'scripts')), ...sourceFiles(path.join(root, 'tests'))]
      .filter((file) => file !== shim && file !== fileURLToPath(import.meta.url))
      .filter((file) => {
        const text = fs.readFileSync(file, 'utf8');
        // Type-only imports are fine; a runtime require or value import of node:sqlite is not.
        return /require\(\s*['"]node:sqlite['"]\s*\)/.test(text) || /^import\s+(?!type\b)[^;]*from\s+['"]node:sqlite['"]/m.test(text);
      })
      .map((file) => path.relative(root, file));
    expect(offenders).toEqual([]);
  });

  it('stays out of what doctor loads at startup, so doctor can report a Node that is too old', () => {
    // Follows value imports only. A dynamic import() inside a check is fine: it runs after the Node check.
    const shim = path.join(root, 'src', 'indexer', 'sqlite.ts');
    const seen = new Set<string>();
    const pending = [path.join(root, 'src', 'cli', 'doctor.ts')];
    while (pending.length > 0) {
      const file = pending.pop() as string;
      if (seen.has(file)) continue;
      seen.add(file);
      const text = fs.readFileSync(file, 'utf8');
      for (const match of text.matchAll(/^(?:import|export)\s(?!type\s)[^;]*?from\s+['"](\.[^'"]+)['"]/gms)) {
        const target = path.resolve(path.dirname(file), match[1].replace(/\.js$/, '.ts'));
        if (fs.existsSync(target)) pending.push(target);
      }
    }
    expect(seen.size).toBeGreaterThan(1);
    expect([...seen].filter((file) => file === shim || /layeredIndex\.ts$/.test(file)).map((file) => path.relative(root, file))).toEqual([]);
  });
});
