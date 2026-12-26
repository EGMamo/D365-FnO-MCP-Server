import type { Database } from '../../src/indexer/db.js';
import {
  publishUsageSnapshot, stageUsageBatch, stageUsageSnapshot, usageSnapshotVersion, type UsageRef,
} from '../../src/indexer/xrefUsage.js';

/**
 * Writes usage rows directly, without a snapshot record, the way indexes built
 * before atomic xref imports stored them.
 */
export function seedLegacyUsageRefs(db: Database, refs: UsageRef[]): void {
  stageUsageSnapshot(db);
  stageUsageBatch(db, refs);
  // Published under whatever version is current, then the provenance record is removed again.
  publishUsageSnapshot(db, usageSnapshotVersion(db), 'legacy-seed', refs.length, {});
  db.exec('DELETE FROM ax_usage_snapshot');
}

/**
 * Rewrites the usages of `db` into the one-row-per-reference table that versions before the compact storage wrote,
 * as an index or bundle built by such a version still holds them. `withNocaseIndex: false` also leaves out the
 * index even older versions lacked.
 */
export function convertToFlatUsageLayout(db: Database, withNocaseIndex = true): void {
  db.exec(`
    CREATE TABLE ax_usage_flat (
      id INTEGER PRIMARY KEY, source_type TEXT NOT NULL, source_name TEXT NOT NULL, source_method TEXT,
      target_type TEXT, target_name TEXT NOT NULL, target_method TEXT, reference_kind TEXT NOT NULL,
      source_line INTEGER, source_column INTEGER, occurrence_count INTEGER, source_table TEXT NOT NULL, raw_json TEXT NOT NULL
    );
    INSERT INTO ax_usage_flat (source_type, source_name, source_method, target_type, target_name, target_method,
      reference_kind, source_line, source_column, occurrence_count, source_table, raw_json)
      SELECT * FROM ax_usage_refs;
    DROP VIEW ax_usage_refs;
    DROP TABLE ax_usage_edges; DROP TABLE ax_usage_names; DROP TABLE ax_usage_kinds;
    ALTER TABLE ax_usage_flat RENAME TO ax_usage_refs;
    CREATE INDEX idx_ax_usage_source ON ax_usage_refs(source_type, source_name, source_method);
    CREATE INDEX idx_ax_usage_target ON ax_usage_refs(target_name, target_type, target_method);
    ${withNocaseIndex ? 'CREATE INDEX idx_ax_usage_target_nocase ON ax_usage_refs(target_name COLLATE NOCASE, target_type, target_method COLLATE NOCASE);' : ''}
  `);
}
