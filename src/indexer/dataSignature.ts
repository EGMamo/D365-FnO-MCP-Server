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
