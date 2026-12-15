import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { getIndexStats } from './buildIndex.js';
import { getMeta, META_KEYS, openDb, recordIndexCounts, setMeta } from './db.js';
import { METHOD_SOURCE_VERSION, SOURCE_TYPES } from './methodSource.js';
import { runtimeTuning } from '../runtimeTuning.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

export interface IndexSnapshot {
  file: string;
  builtAt: string;
  serverVersion: string | null;
  applicationVersion: string | null;
  schemaVersion: number | null;
  stats: { objects: number; labels: number; usageRows: number };
  xrefImportedAt: string | null;
}

export interface SnapshotOptions {
  allowNoRawXml?: boolean;
  /**
   * Leave the element XML of the types with code out of the snapshot when the index has method source rows
   * (default D365_SNAPSHOT_DROP_RAW_XML). Ignored, with the XML kept, when the rows are missing.
   */
  dropRawXml?: boolean;
  integrityCheck?: boolean;
  relativePathsRoot?: string;
  /** Callers that run and record their own integrity check can skip the built-in one. */
  verify?: boolean;
}

function escapeSqlString(value: string): string {
  return value.replace(/'/g, "''");
}

function rewritePathsRelative(db: InstanceType<typeof DatabaseSync>, root: string): void {
  const resolved = path.resolve(root).replace(/[\\/]+$/, '');
  const prefixes = new Set([resolved, resolved.replace(/\\/g, '/'), resolved.replace(/\//g, '\\')]);
  const columns: [string, string][] = [
    ['ax_objects', 'file_path'],
    ['ax_label_sources', 'source_file'],
  ];
  for (const prefix of prefixes) {
    const length = prefix.length;
    for (const [table, column] of columns) {
      db.prepare(
        `UPDATE ${table} SET ${column} = substr(${column}, ?)
         WHERE lower(substr(${column}, 1, ?)) = lower(?) AND substr(${column}, ?, 1) IN ('/', '\\')`
      ).run(length + 2, length, prefix, length + 1);
    }
  }
}

/**
 * Strips build-only data from a scratch copy and compacts it into `destination`.
 *
 * The scratch file is thrown away whatever happens, so it runs without a journal, and VACUUM
 * INTO writes the compact copy directly instead of rebuilding the scratch file in place.
 */
function normalizeSnapshot(scratchFile: string, destination: string, relativePathsRoot?: string, dropRawXml = false): void {
  const db = new DatabaseSync(scratchFile);
  try {
    db.exec('PRAGMA journal_mode = OFF');
    db.exec('BEGIN');
    const traces = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ax_trace_imports'`).get();
    if (traces) {
      db.exec('DELETE FROM ax_trace_sql; DELETE FROM ax_trace_methods; DELETE FROM ax_trace_sessions; DELETE FROM ax_trace_imports');
    }
    // Label rows carry their file path only so an index run can replace one file's labels. A
    // snapshot is served read-only, and on a full SDK the repeated paths and their index would
    // take gigabytes of the bundle.
    db.exec(`DROP INDEX IF EXISTS idx_ax_labels_source_file; UPDATE ax_labels SET source_file = '' WHERE source_file <> ''`);
    if (relativePathsRoot) rewritePathsRelative(db, relativePathsRoot);
    // The method source rows hold the code of these types, so their XML can stay out of a hosted bundle on request.
    if (dropRawXml && getMeta(db, META_KEYS.methodSourceVersion) === String(METHOD_SOURCE_VERSION)) {
      db.prepare(`UPDATE ax_objects SET raw_xml = NULL WHERE type IN (${SOURCE_TYPES.map(() => '?').join(', ')}) AND raw_xml IS NOT NULL`).run(...SOURCE_TYPES);
      setMeta(db, META_KEYS.rawXmlDropped, JSON.stringify(SOURCE_TYPES), getMeta(db, META_KEYS.builtAt) ?? '');
    }
    // Counted again on the copy that is served: whatever the source recorded may predate a later write.
    recordIndexCounts(db);
    db.exec('COMMIT');
    db.exec(`VACUUM INTO '${escapeSqlString(destination)}'`);
  } finally {
    db.close();
  }
  // A read-only server cannot open a WAL database without its shared-memory file.
  const output = new DatabaseSync(destination);
  try {
    output.exec('PRAGMA journal_mode = DELETE');
  } finally {
    output.close();
  }
}

function verifySnapshot(dbFile: string, expectedObjects: number, integrityCheck: boolean): void {
  const pragma = integrityCheck ? 'integrity_check' : 'quick_check';
  const db = new DatabaseSync(dbFile, { readOnly: true });
  try {
    const verdict = Object.values(db.prepare(`PRAGMA ${pragma}`).get() as Record<string, string>)[0];
    if (verdict !== 'ok') throw new Error(`SQLite ${pragma} reported: ${verdict}`);
    // A capability marker must match the data: a bundle that claims trigram indexes has both tables.
    const marker = db.prepare(`SELECT value FROM ax_meta WHERE key = 'trigram_version'`).get() as { value: string } | undefined;
    if (marker) {
      const tables = db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('ax_labels_tri', 'ax_names_tri')`).get() as { n: number };
      if (Number(tables.n) !== 2) throw new Error('The copied index records trigram_version but lacks its trigram tables.');
    }
    const count = Number((db.prepare('SELECT COUNT(*) AS n FROM ax_objects').get() as { n: number | bigint }).n);
    if (count !== expectedObjects) {
      throw new Error(`The copied index has ${count} objects but the source reported ${expectedObjects}.`);
    }
  } finally {
    db.close();
  }
}

/**
 * Writes and verifies a compact single-file index candidate. The source remains
 * openable throughout, so a worker can build the candidate before activation.
 */
export function snapshotIndex(dbPath: string, destination: string, options: SnapshotOptions = {}): IndexSnapshot {
  let builtAt: string;
  let serverVersion: string | null;
  let applicationVersion: string | null;
  let schemaVersion: number | null;
  let objects: number;
  let labels: number;
  let usageRows: number;
  let xrefImportedAt: string | null;
  fs.rmSync(destination, { force: true });
  const scratch = `${destination}.normalizing`;
  fs.rmSync(scratch, { force: true });
  const source = openDb(dbPath);
  try {
    const recorded = getMeta(source, META_KEYS.builtAt);
    if (!recorded) throw new Error('The index has no build metadata; run `index` before creating a snapshot.');
    builtAt = recorded;
    serverVersion = getMeta(source, META_KEYS.serverVersion);
    applicationVersion = getMeta(source, META_KEYS.appVersion);
    const recordedSchema = Number(getMeta(source, META_KEYS.schemaVersion));
    schemaVersion = Number.isSafeInteger(recordedSchema) && recordedSchema > 0 ? recordedSchema : null;
    if (getMeta(source, META_KEYS.storeRawXml) === '0' && !options.allowNoRawXml) {
      throw new Error(
        'The index was built with D365_INDEX_STORE_RAW_XML=0. A server without source files cannot serve get_element_xml; rebuild with raw XML stored or explicitly allow a snapshot without it.'
      );
    }
    const stats = getIndexStats(source, { live: true });
    objects = stats.totalObjects;
    labels = stats.totalLabels;
    usageRows = Number((source.prepare('SELECT COUNT(*) AS n FROM ax_usage_refs').get() as { n: number | bigint }).n);
    xrefImportedAt = stats.usageSnapshot.status === 'imported' ? stats.usageSnapshot.importedAt : null;
    source.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    source.exec(`VACUUM INTO '${escapeSqlString(scratch)}'`);
  } finally {
    source.close();
  }

  try {
    normalizeSnapshot(scratch, destination, options.relativePathsRoot, options.dropRawXml ?? runtimeTuning().D365_SNAPSHOT_DROP_RAW_XML);
  } catch (error) {
    fs.rmSync(destination, { force: true });
    throw error;
  } finally {
    fs.rmSync(scratch, { force: true });
  }
  try {
    if (options.verify !== false) verifySnapshot(destination, objects, options.integrityCheck === true);
  } catch (error) {
    // A candidate that fails verification must not stay on disk: a later run or a human reader
    // would otherwise open a corrupt/partial file and fail confusingly.
    fs.rmSync(destination, { force: true });
    throw error;
  }
  return {
    file: destination,
    builtAt,
    serverVersion,
    applicationVersion,
    schemaVersion,
    stats: { objects, labels, usageRows },
    xrefImportedAt,
  };
}
