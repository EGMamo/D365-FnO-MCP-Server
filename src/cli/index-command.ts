import fs from 'fs';
import path from 'path';
import type { IndexProgress, IndexStats, IndexStatsSummary } from '../indexer/buildIndex.js';
import type { Database } from '../indexer/db.js';

export interface IndexPassResult {
  stats: IndexStats;
  summary: IndexStatsSummary;
}

export interface IndexPassOptions {
  /**
   * Builds the index in memory and writes `dbPath` once, front to back, when the pass is done. An index run
   * rewrites pages all over its file, which a disk that is slow at small writes turns into most of the run
   * (the disk of a cloud container group, a network share). It needs memory for the whole index, and only
   * suits a new index: `dbPath` must not exist.
   */
  inMemory?: boolean;
  /** Runs on the finished index before `beforeWrite` and before an in-memory index is written; it manages its own transactions. */
  afterIndex?: (db: Database) => Promise<void>;
  /** With `inMemory`: runs on the finished index, in one transaction, before the file is written. */
  beforeWrite?: (db: Database) => void;
}

/**
 * Opens (or creates) the index at `dbPath` and runs one indexing pass over
 * `packagesDir`. Shared by `index` and `prepare-bundle`; a failure is thrown
 * with a message fit to print as is. It never writes to the terminal itself:
 * `prepare-bundle` keeps stdout for one JSON line, so a caller that wants a
 * progress display passes `onProgress`.
 */
export async function runIndexPass(
  packagesDir: string,
  dbPath: string,
  force: boolean,
  onProgress?: (progress: IndexProgress) => void,
  options: IndexPassOptions = {}
): Promise<IndexPassResult> {
  const inMemory = options.inMemory === true && dbPath !== ':memory:';
  const dbDir = path.resolve(path.dirname(dbPath));
  if (dbPath !== ':memory:' && !fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }
  if (inMemory && fs.existsSync(dbPath)) {
    throw new Error(`An index built in memory is written as a new file, and ${dbPath} already exists.`);
  }

  const { openDb } = await import('../indexer/db.js');
  const { buildIndex, getIndexStats } = await import('../indexer/buildIndex.js');

  let db: ReturnType<typeof openDb>;
  try {
    db = openDb(inMemory ? ':memory:' : dbPath);
  } catch (err) {
    throw new Error(`Cannot open the index: ${String(err)}. Back up or move the damaged database before rebuilding; --force never deletes it.`);
  }
  try {
    const stats = await buildIndex(db, packagesDir, force, onProgress ? { onProgress } : {});
    if (options.afterIndex) await options.afterIndex(db);
    const summary = getIndexStats(db);
    if (inMemory) {
      if (options.beforeWrite) {
        db.exec('BEGIN');
        try {
          options.beforeWrite(db);
          db.exec('COMMIT');
        } catch (err) {
          db.exec('ROLLBACK');
          throw err;
        }
      }
      try {
        db.exec(`VACUUM INTO '${dbPath.replaceAll("'", "''")}'`);
      } catch (err) {
        // A partial file would be refused as an existing index by the next attempt.
        fs.rmSync(dbPath, { force: true });
        throw err;
      }
    }
    return { stats, summary };
  } catch (err) {
    throw new Error(`Indexing failed: ${String(err)}`);
  } finally {
    db.close();
  }
}
