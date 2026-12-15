import { getMeta, META_KEYS, prepareCached, setMeta, type Database } from './db.js';

/**
 * Explainable object ranking (C2), advisory only.
 *
 * `ax_object_rank` holds, per object, how many declared references (ax_xref) and compiled usages (ax_usage_refs)
 * point at it, and a package tier. search_symbols with explain=true reports a `score` and a `why` from it. The order
 * of results does not change in this release: the score explains, it does not sort (and in the hybrid gateway the
 * local and hosted scores come from different indexes, so the gateway's own order stays canonical).
 *
 * The table is refreshed at the end of every index run that changed objects and whenever a usage snapshot is
 * published (index-xref, and the gateway's custom cross-reference import). Readers need the `object_rank_version`
 * marker; an older index or bundle has no scores and search_symbols leaves them out.
 */

export const OBJECT_RANK_VERSION = 1;

/**
 * Packages every Finance and Operations install has at the base of the application. The tier is fixed by this list
 * (versioned with OBJECT_RANK_VERSION), not derived from the index, so adding a package never reorders anything.
 */
export const CORE_PACKAGES: readonly string[] = Object.freeze(['ApplicationPlatform', 'ApplicationFoundation', 'ApplicationSuite']);

export function createObjectRankSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ax_object_rank (
      id INTEGER PRIMARY KEY,
      object_id INTEGER REFERENCES ax_objects(id) ON DELETE CASCADE,
      inbound_xrefs INTEGER NOT NULL DEFAULT 0,
      inbound_usages INTEGER NOT NULL DEFAULT 0,
      package_tier INTEGER NOT NULL DEFAULT 2
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ax_object_rank_object_id ON ax_object_rank(object_id);
  `);
}

const usageTableExists = (db: Database): boolean =>
  prepareCached(db, `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ax_usage_refs'`).get() !== undefined;

/** Recounts every object's inbound references and usages and records the marker. One transaction. */
export function refreshObjectRank(db: Database): void {
  const usages = usageTableExists(db)
    ? `(SELECT COUNT(*) FROM ax_usage_refs u WHERE u.target_name = o.name COLLATE NOCASE AND u.target_type = o.type)`
    : '0';
  const own = !db.isTransaction;
  if (own) db.exec('BEGIN');
  try {
    db.exec('DELETE FROM ax_object_rank');
    db.prepare(
      `INSERT INTO ax_object_rank (object_id, inbound_xrefs, inbound_usages, package_tier)
       SELECT o.id,
              (SELECT COUNT(*) FROM ax_xref x WHERE x.to_type = o.type AND x.to_name = o.name COLLATE NOCASE),
              ${usages},
              CASE WHEN o.package IN (${CORE_PACKAGES.map(() => '?').join(', ')}) THEN 1 ELSE 2 END
         FROM ax_objects o`
    ).run(...CORE_PACKAGES);
    setMeta(db, META_KEYS.objectRankVersion, String(OBJECT_RANK_VERSION));
    if (own) db.exec('COMMIT');
  } catch (err) {
    if (own) db.exec('ROLLBACK');
    throw err;
  }
}

export function objectRankReady(db: Database): boolean {
  try {
    if (getMeta(db, META_KEYS.objectRankVersion) !== String(OBJECT_RANK_VERSION)) return false;
    prepareCached(db, 'SELECT 1 FROM ax_object_rank LIMIT 0');
    return true;
  } catch {
    return false;
  }
}

export interface RankExplanation {
  /** Higher means more referenced; comparable within one index only. */
  score: number;
  why: string;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * score = log2(1 + declared references) + log2(1 + compiled usages) + 1 for a core package, to 3 decimals.
 * Logarithms keep one heavily used object from dwarfing the rest; the core bonus breaks ties toward the base
 * application.
 */
export function rankExplanation(xrefs: number, usages: number, tier: number, pkg: string): RankExplanation {
  const score = Math.log2(1 + xrefs) + Math.log2(1 + usages) + (tier === 1 ? 1 : 0);
  const parts = [plural(xrefs, 'declared reference'), plural(usages, 'compiled usage')];
  if (tier === 1) parts.push(`core package ${pkg}`);
  return { score: Number(score.toFixed(3)), why: parts.join(', ') };
}

/** Score and reason per object id, for the ids that have a rank row; empty when the index has no ranks. */
export function objectRanks(db: Database, ids: readonly (number | bigint)[]): Map<string, RankExplanation> {
  const out = new Map<string, RankExplanation>();
  if (ids.length === 0 || !objectRankReady(db)) return out;
  const unique = [...new Set(ids.map(String))];
  for (let i = 0; i < unique.length; i += 500) {
    const chunk = unique.slice(i, i + 500);
    const rows = prepareCached(
      db,
      `SELECT r.object_id, r.inbound_xrefs, r.inbound_usages, r.package_tier, o.package
         FROM ax_object_rank r JOIN ax_objects o ON o.id = r.object_id
        WHERE r.object_id IN (${chunk.map(() => '?').join(', ')})`
    ).all(...chunk.map(Number)) as { object_id: number; inbound_xrefs: number; inbound_usages: number; package_tier: number; package: string }[];
    for (const r of rows) out.set(String(r.object_id), rankExplanation(r.inbound_xrefs, r.inbound_usages, r.package_tier, r.package));
  }
  return out;
}
