/**
 * Spike S2: the prepared-statement cache (prepareCached in src/indexer/db.ts) is per connection and bounded, and
 * the hybrid gateway's layered index answers the same with it as a connection that never cached a statement.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildIndex } from '../src/indexer/buildIndex.js';
import {
  cachedStatementCount,
  getObjectByName,
  getXrefsTo,
  openDb,
  prepareCached,
  resolveLabel,
  searchLabelsFts,
  searchSymbols,
  STATEMENT_CACHE_SIZE,
  type Database,
} from '../src/indexer/db.js';
import { expandRole, findSecurityPaths, resolveEntryPoints } from '../src/security/model.js';
import { openLayeredIndex } from '../src/gateway/layeredIndex.js';
import { openLocalIndex } from '../src/gateway/localIndex.js';
import type { LocalIndex } from '../src/gateway/types.js';

const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const fixture = (name: string) => fs.readFileSync(path.join(fixturesDir, name), 'utf-8');
const role = (name: string, duties: string[]) =>
  `<?xml version="1.0" encoding="utf-8"?><AxSecurityRole><Name>${name}</Name><Duties>${duties
    .map((d) => `<AxSecurityDutyReference><Name>${d}</Name></AxSecurityDutyReference>`)
    .join('')}</Duties></AxSecurityRole>`;
const table = (name: string, fields: string[]) =>
  `<?xml version="1.0" encoding="utf-8"?><AxTable xmlns:i="http://www.w3.org/2001/XMLSchema-instance"><Name>${name}</Name><Fields>${fields
    .map((field) => `<AxTableField i:type="AxTableFieldString"><Name>${field}</Name></AxTableField>`)
    .join('')}</Fields></AxTable>`;

function stage(root: string, pkg: string, files: [string, string, string][]) {
  for (const [typeDir, name, xml] of files) {
    const dir = path.join(root, pkg, pkg, typeDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.xml`), xml);
  }
}

/** The read paths the gateway runs over the layered connection, each answer as JSON. */
function answers(db: Database): string[] {
  return [
    searchSymbols(db, 'Sample'),
    searchSymbols(db, 'Overlay', 'Table'),
    getObjectByName(db, 'SampleOverlayTable', 'Table')?.fields.map((f) => f.name),
    getObjectByName(db, 'ContosoLoyaltyTable', 'Table')?.fields.map((f) => f.name),
    getXrefsTo(db, 'SampleMaintainDuty', 'SecurityDuty').map((x) => [x.from_type, x.from_name, x.xref_kind]),
    [...expandRole(db, 'ContosoClerkRole').privileges],
    findSecurityPaths(db, resolveEntryPoints(db, 'MenuItemDisplay', 'SampleForm')[0]),
    resolveLabel(db, '@SYS1'),
    searchLabelsFts(db, 'missing'),
  ].map((value) => JSON.stringify(value ?? null));
}

describe('prepareCached', () => {
  let a: Database;
  let b: Database;
  beforeAll(() => {
    a = openDb(':memory:');
    b = openDb(':memory:');
  });
  afterAll(() => {
    a.close();
    b.close();
  });

  it('reuses a statement on its own connection and never shares one across connections', () => {
    const sql = 'SELECT COUNT(*) AS n FROM ax_objects';
    expect(prepareCached(a, sql)).toBe(prepareCached(a, sql));
    expect(prepareCached(b, sql)).not.toBe(prepareCached(a, sql));
    expect(prepareCached(b, sql).get()).toEqual({ n: 0 });
  });

  it('keeps at most STATEMENT_CACHE_SIZE statements, dropping the least recently used', () => {
    const keep = 'SELECT 1 AS kept';
    const first = prepareCached(a, keep);
    for (let i = 0; i < STATEMENT_CACHE_SIZE + 50; i++) {
      prepareCached(a, `SELECT ${i} AS n`);
      if (i % 100 === 0) prepareCached(a, keep);
    }
    expect(cachedStatementCount(a)).toBe(STATEMENT_CACHE_SIZE);
    const dropped = prepareCached(a, 'SELECT 0 AS n');
    expect(dropped.get()).toEqual({ n: 0 });
    // Touched every 100 statements, so still cached; an untouched early entry was evicted.
    expect(prepareCached(a, keep)).toBe(first);
  });
});

describe('Spike S2: layered index with cached statements', () => {
  let root: string;
  let standardDb: string;
  let localIndex: LocalIndex;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'stmt-cache-'));
    const standardDir = path.join(root, 'standard');
    stage(standardDir, 'ApplicationSuite', [
      ['AxSecurityRole', 'SampleAuditorRole', role('SampleAuditorRole', ['SampleMaintainDuty'])],
      ['AxSecurityDuty', 'SampleMaintainDuty', fixture('AxSecurityDutySample.xml')],
      ['AxSecurityPrivilege', 'SampleFormMaintain', fixture('AxSecurityPrivilegeSample.xml')],
      ['AxMenuItemDisplay', 'SampleForm', fixture('AxMenuItemDisplaySample.xml')],
      ['AxTable', 'SampleOverlayTable', table('SampleOverlayTable', ['StandardField'])],
    ]);
    standardDb = path.join(root, 'standard.db');
    const db = openDb(standardDb);
    await buildIndex(db, standardDir, true);
    db.close();
    const customDir = path.join(root, 'custom');
    stage(customDir, 'ContosoExt', [
      ['AxSecurityRole', 'ContosoClerkRole', role('ContosoClerkRole', ['SampleMaintainDuty'])],
      ['AxTable', 'SampleOverlayTable', table('SampleOverlayTable', ['CustomField'])],
      ['AxTable', 'ContosoLoyaltyTable', table('ContosoLoyaltyTable', ['Points'])],
    ]);
    localIndex = await openLocalIndex({ customDir, dbPath: ':memory:', ttlMs: 0, debounceMs: 0 });
  });

  afterAll(() => {
    localIndex.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('answers the same on a warm layered connection as on fresh ones, with its own cache', () => {
    const warm = openLayeredIndex(standardDb, localIndex.attachUri);
    try {
      const first = answers(warm.db);
      expect(cachedStatementCount(warm.db)).toBeGreaterThan(5);
      // The custom index connection keeps its own statements; the layered one never reuses them.
      answers(localIndex.db);
      expect(answers(warm.db)).toEqual(first);

      const fresh = openLayeredIndex(standardDb, localIndex.attachUri);
      try {
        expect(cachedStatementCount(fresh.db)).toBe(0);
        expect(answers(fresh.db)).toEqual(first);
      } finally {
        fresh.close();
      }
      // The layered view really merges both sides: the overlayered table shows the custom field only.
      expect(first[2]).toBe(JSON.stringify(['CustomField']));
      expect(first[5]).toContain('SampleFormMaintain');
    } finally {
      warm.close();
    }
  });
});
