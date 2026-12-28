import type { Database } from './db.js';

/**
 * A value that changes whenever this connection writes or another connection commits to any attached database.
 * What a tool keeps in memory about the index (the fuzzy name list, the model counts) is kept with the signature it
 * was read under and read again when the signature differs.
 */
export function dataSignature(db: Database): string {
  const schemas = db.prepare(`PRAGMA database_list`).all() as { name: string }[];
  const versions = schemas.map((s) => {
    const row = db.prepare(`PRAGMA "${s.name.replace(/"/g, '""')}".data_version`).get() as { data_version?: number } | undefined;
    return `${s.name}=${row?.data_version ?? 0}`;
  });
  const changes = db.prepare(`SELECT total_changes() AS n`).get() as { n: number };
  return `${changes.n};${versions.join(',')}`;
}

/**
 * Wraps `read` so its answer is kept per connection and read again only when the index changed (dataSignature).
 * For what is the same for every call and costs a pass over many rows. The signature itself costs a few pragmas, so
 * call the wrapper once per tool call, not inside a loop.
 */
export function keptPerConnection<T>(read: (db: Database) => T): (db: Database) => T {
  const kept = new WeakMap<Database, { signature: string; value: T }>();
  return (db) => {
    const signature = dataSignature(db);
    const hit = kept.get(db);
    if (hit && hit.signature === signature) return hit.value;
    const value = read(db);
    kept.set(db, { signature, value });
    return value;
  };
}
