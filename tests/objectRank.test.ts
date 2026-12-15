/**
 * C2: advisory object ranks (src/indexer/objectRank.ts). search_symbols with explain=true reports a score and a why
 * per object without changing the order; ranks are refreshed by index runs and usage imports, layered for the
 * gateway, and absent (no score fields) on an index without the marker.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { buildIndex } from '../src/indexer/buildIndex.js';
import { META_KEYS, openDb, type Database } from '../src/indexer/db.js';
import { objectRankReady, objectRanks, rankExplanation } from '../src/indexer/objectRank.js';
import { publishUsageSnapshot, stageUsageBatch, stageUsageSnapshot, usageSnapshotVersion } from '../src/indexer/xrefUsage.js';
import { LAYERED_TABLES } from '../src/gateway/layeredIndex.js';
import { registerMetadataTools } from '../src/tools/metadata.js';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

let root: string;
let db: Database;

function searchSymbols(handle: Database) {
  let callback: ((args: Record<string, unknown>) => Promise<CallToolResult>) | undefined;
  const server = { tool: (...args: unknown[]) => { if (args[0] === 'search_symbols') callback = args.at(-1) as typeof callback; } } as unknown as McpServer;
  registerMetadataTools(server, handle, { sourceFilesAvailable: false });
  return async (args: Record<string, unknown>) => {
    const result = await callback!({ limit: 20, explain: false, ...args });
    return JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>[];
  };
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'object-rank-'));
  // The same table in a core package and in a custom one; the class extends nothing but references the table.
  for (const [pkg, folder, file] of [
    ['ApplicationSuite', 'AxTable', 'AxTableSample.xml'],
    ['ApplicationSuite', 'AxClass', 'AxClassSample.xml'],
    ['ApplicationSuite', 'AxForm', 'AxFormSample.xml'],
    ['ApplicationSuite', 'AxEdt', 'AxEdtSample.xml'],
  ]) {
    const dir = path.join(root, pkg, pkg, folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(fixtures, file), path.join(dir, file));
  }
  db = openDb(':memory:');
  await buildIndex(db, root, true);
});

afterAll(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('object ranks', () => {
  it('scores by declared references, compiled usages and core package', () => {
    expect(rankExplanation(3, 0, 2, 'Contoso')).toEqual({ score: 2, why: '3 declared references, 0 compiled usages' });
    expect(rankExplanation(0, 1, 1, 'ApplicationSuite')).toEqual({ score: 2, why: '0 declared references, 1 compiled usage, core package ApplicationSuite' });
  });

  it('is filled by an index run, with the core package tier', () => {
    expect(objectRankReady(db)).toBe(true);
    const table = db.prepare(`SELECT id FROM ax_objects WHERE type = 'Table'`).get() as { id: number };
    const rank = objectRanks(db, [table.id]).get(String(table.id))!;
    expect(rank.why).toMatch(/declared reference/);
    expect(rank.why).toContain('core package ApplicationSuite');
    expect(LAYERED_TABLES).toContain('ax_object_rank');
  });

  it('recounts compiled usages when a usage snapshot is published', () => {
    const table = db.prepare(`SELECT id, name FROM ax_objects WHERE type = 'Table'`).get() as { id: number; name: string };
    const version = usageSnapshotVersion(db);
    stageUsageSnapshot(db);
    stageUsageBatch(db, [1, 2].map((i) => ({
      sourceType: 'Class', sourceName: `Caller${i}`, sourceMethod: 'run', targetType: 'Table', targetName: table.name.toUpperCase(),
      targetMethod: null, referenceKind: 'Read', sourceLine: i, sourceColumn: 1, occurrenceCount: 1, sourceTable: 'test', raw: {},
    })));
    publishUsageSnapshot(db, version, 'test', 2, { kind: 'test' });
    expect(objectRanks(db, [table.id]).get(String(table.id))!.why).toContain('2 compiled usages');
  });

  it('adds score and why to search_symbols explain without changing the order, and nothing without explain', async () => {
    const search = searchSymbols(db);
    const plain = await search({ query: 'Sample' });
    const explained = await search({ query: 'Sample', explain: true });
    expect(explained.map((row) => [row.type, row.name])).toEqual(plain.map((row) => [row.type, row.name]));
    expect(explained.every((row) => typeof row.score === 'number' && typeof row.why === 'string')).toBe(true);
    expect(plain.some((row) => 'score' in row)).toBe(false);
  });

  it('leaves the score out on an index without the marker', async () => {
    db.prepare(`DELETE FROM ax_meta WHERE key = ?`).run(META_KEYS.objectRankVersion);
    try {
      expect(objectRankReady(db)).toBe(false);
      const explained = await searchSymbols(db)({ query: 'Sample', explain: true });
      expect(explained.length).toBeGreaterThan(0);
      expect(explained.some((row) => 'score' in row)).toBe(false);
    } finally {
      await buildIndex(db, root, false);
    }
    expect(objectRankReady(db)).toBe(true);
  });
});
