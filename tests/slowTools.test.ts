import { describe, it, expect } from 'vitest';
import { LABEL_RANK_CAP, openDb, rebuildLabelsFts, searchLabelsFts } from '../src/indexer/db.js';
import { keptPerConnection } from '../src/indexer/dataSignature.js';
import { findLabelUsages } from '../src/indexer/messageSource.js';
import {
  createMethodSourceSchema, createSourceTrigramTable, extractMethodSourceRows, firstObjectsWithSource, markMethodSourceReady,
  methodSourceCapability, rebuildSourceTrigram,
} from '../src/indexer/methodSource.js';
import { analyzeSodConflicts } from '../src/security/model.js';
import { fieldAccessReport } from '../src/tools/codeQuality.js';
import { publishUsageSnapshot, stageUsageBatch, stageUsageSnapshot, usageSnapshotVersion, type UsageRef } from '../src/indexer/xrefUsage.js';
import { seedDb } from './helpers/toolHarness.js';
import { upsertLabels } from './helpers/seedRows.js';

// Tools that took seconds on a hosted index (timed 2026-12-28) because they read the same rows again on every call,
// or read every match before cutting to the few they return.

describe('keptPerConnection', () => {
  it('reads once per connection, and again after the index changes', () => {
    const db = seedDb([{ type: 'Table', name: 'A' }]);
    const other = seedDb([{ type: 'Table', name: 'A' }, { type: 'Table', name: 'B' }]);
    let reads = 0;
    const tables = keptPerConnection((conn) => {
      reads++;
      return (conn.prepare(`SELECT COUNT(*) AS n FROM ax_objects`).get() as { n: number }).n;
    });
    expect([tables(db), tables(db), tables(other), tables(db)]).toEqual([1, 1, 2, 1]);
    expect(reads).toBe(2);
    db.prepare(`INSERT INTO ax_objects (type, name, package, file_path) VALUES ('Table', 'C', 'P', 'C')`).run();
    expect(tables(db)).toBe(2);
    expect(reads).toBe(3);
    db.close();
    other.close();
  });
});

describe('find_field_access candidates', () => {
  const xml = (name: string, body: string) =>
    `<AxClass><Name>${name}</Name><SourceCode><Declaration><![CDATA[class ${name}\n{\n}]]></Declaration><Methods><Method><Name>run</Name><Source><![CDATA[public void run()\n{\n    CustTable custTable;\n    ${body}\n}]]></Source></Method><Method><Name>other</Name><Source><![CDATA[public void other()\n{\n    info("nothing here");\n}]]></Source></Method></Methods></SourceCode></AxClass>`;
  const seeded = () => {
    // Indexed in this order, so the text index gives Zeta first.
    const db = seedDb([
      { type: 'Table', name: 'CustTable', fields: [{ name: 'CreditMax' }] },
      { type: 'Class', name: 'Zeta', raw_xml: xml('Zeta', 'custTable.CreditMax = 1;') },
      { type: 'Class', name: 'Middle', raw_xml: xml('Middle', 'info(strFmt("%1", custTable.CreditMax));') },
      { type: 'Class', name: 'Alpha', raw_xml: xml('Alpha', 'custTable.creditmax = 2;') },
      { type: 'Class', name: 'Unrelated', raw_xml: xml('Unrelated', 'custTable.AccountNum = "x";') },
    ]);
    createMethodSourceSchema(db);
    const insert = db.prepare(`INSERT INTO ax_method_source (object_id, kind, ord, method_name, source) VALUES (?, ?, ?, ?, ?)`);
    for (const object of db.prepare(`SELECT id, type, raw_xml FROM ax_objects ORDER BY id`).all() as { id: number; type: string; raw_xml: string }[]) {
      for (const row of extractMethodSourceRows(object.type, object.raw_xml)) insert.run(object.id, row.kind, row.ord, row.method, row.source);
    }
    createSourceTrigramTable(db);
    rebuildSourceTrigram(db);
    markMethodSourceReady(db);
    return db;
  };
  const names = (rows: { name: string }[]) => rows.map((row) => row.name);

  it('lists the objects whose source has the text, in any casing, and stops at the limit', () => {
    const db = seeded();
    expect(methodSourceCapability(db).trigram).toBe(true);
    expect(names(firstObjectsWithSource(db, 'CreditMax', ['Class'], { limit: 10 })).sort()).toEqual(['Alpha', 'Middle', 'Zeta']);
    expect(names(firstObjectsWithSource(db, 'CreditMax', ['Class'], { limit: 2 }))).toEqual(['Zeta', 'Middle']);
    expect(firstObjectsWithSource(db, 'CreditMax', ['Table'], { limit: 10 })).toEqual([]);
    db.close();
  });

  it('counts only the named objects, whatever the casing of the names', () => {
    const db = seeded();
    expect(names(firstObjectsWithSource(db, 'CreditMax', ['Class'], { limit: 10, names: ['alpha', 'UNRELATED', 'Missing'] }))).toEqual(['Alpha']);
    expect(firstObjectsWithSource(db, 'CreditMax', ['Class'], { limit: 10, names: [] })).toEqual([]);
    // In the order of the text index, each object once, up to the limit, and only of the asked types.
    const all = ['zeta', 'middle', 'alpha', 'unrelated', 'custtable'];
    expect(names(firstObjectsWithSource(db, 'CreditMax', ['Class'], { limit: 10, names: all }))).toEqual(['Zeta', 'Middle', 'Alpha']);
    expect(names(firstObjectsWithSource(db, 'CreditMax', ['Class'], { limit: 2, names: all }))).toEqual(['Zeta', 'Middle']);
    expect(firstObjectsWithSource(db, 'CreditMax', ['Table'], { limit: 10, names: all })).toEqual([]);
    // A text the trigrams offer but no source contains as written is not a match.
    expect(firstObjectsWithSource(db, 'CreditMaxCredit', ['Class'], { limit: 10, names: all })).toEqual([]);
    db.close();
  });

  it('gives the same answer without the text index (a text under three characters, or an older index)', () => {
    const db = seeded();
    db.exec(`DROP TABLE ax_source_tri`);
    expect(methodSourceCapability(db).trigram).toBe(false);
    expect(names(firstObjectsWithSource(db, 'CreditMax', ['Class'], { limit: 10 })).sort()).toEqual(['Alpha', 'Middle', 'Zeta']);
    expect(names(firstObjectsWithSource(db, 'CreditMax', ['Class'], { limit: 10, names: ['zeta'] }))).toEqual(['Zeta']);
    db.close();
  });

  const report = async (db: ReturnType<typeof seeded>, maxObjects?: number) => {
    const result = await fieldAccessReport(db, { table: 'CustTable', field: 'CreditMax', ...(maxObjects ? { maxObjects } : {}) });
    return JSON.parse((result.content[0] as { text: string }).text) as {
      scannedObjects: number;
      summary: { reads: number; writes: number };
      accesses: { object: string; method: string; access: string }[];
      notes: string[];
    };
  };

  it('reports every access when the objects fit under the cap, in name order', async () => {
    const db = seeded();
    const full = await report(db);
    expect(full.scannedObjects).toBe(3);
    expect(full.summary).toMatchObject({ reads: 1, writes: 2 });
    expect(full.accesses.map((a) => `${a.object}.${a.method} ${a.access}`)).toEqual(['Alpha.run Write', 'Middle.run Read', 'Zeta.run Write']);
    expect(full.notes.some((note) => note.includes('objects mention'))).toBe(false);
    db.close();
  });

  it('gives the same accesses when the usage snapshot narrows the objects, reading only the methods with the field', async () => {
    const db = seeded();
    const plain = await report(db);
    // The snapshot names three of the classes as users of the table; Zeta is not one of them.
    const refs: UsageRef[] = ['Alpha', 'Middle', 'Unrelated'].map((sourceName) => ({
      sourceType: 'Class', sourceName, sourceMethod: 'run', targetType: 'Table', targetName: 'CustTable',
      referenceKind: 'TypeReference', sourceLine: 3, sourceColumn: 4, sourceTable: 'References', raw: {},
    }));
    const version = usageSnapshotVersion(db);
    stageUsageSnapshot(db);
    stageUsageBatch(db, refs);
    publishUsageSnapshot(db, version, 'run-1', refs.length, {});
    // Enough rows with the field for the row-by-row scan to be chosen, all of an object the snapshot does not name.
    const zeta = (db.prepare(`SELECT id FROM ax_objects WHERE name = 'Zeta'`).get() as { id: number }).id;
    const insert = db.prepare(`INSERT INTO ax_method_source (object_id, kind, ord, method_name, source) VALUES (?, 1, ?, ?, ?)`);
    db.exec('BEGIN');
    for (let i = 0; i < 5_001; i++) insert.run(zeta, 10 + i, `filler${i}`, `public void filler${i}()\n{\n    custTable.CreditMax = ${i};\n}`);
    db.exec('COMMIT');
    rebuildSourceTrigram(db);
    const found = firstObjectsWithSource(db, 'CreditMax', ['Class'], { limit: 10, names: ['alpha', 'middle', 'unrelated', 'custtable'] });
    expect(found.map((o) => [o.name, o.methodIds?.length])).toEqual([['Middle', 1], ['Alpha', 1]]);
    const narrowed = await report(db);
    expect(narrowed.scannedObjects).toBe(2);
    expect(narrowed.accesses).toEqual(plain.accesses.filter((a) => a.object !== 'Zeta'));
    const capped = await report(db, 1);
    expect(capped.accesses.map((a) => a.object)).toEqual(['Middle']);
    expect(capped.notes.some((note) => note.startsWith('More than 1 objects mention'))).toBe(true);
    db.close();
  });

  it('stops at the cap and says there are more', async () => {
    const db = seeded();
    const capped = await report(db, 2);
    expect(capped.scannedObjects).toBe(2);
    expect(capped.accesses.map((a) => a.object)).toEqual(['Middle', 'Zeta']);
    expect(capped.notes.find((note) => note.includes('objects mention'))).toMatch(/^More than 2 objects mention "CreditMax"; scanned the first 2 found\./);
    db.close();
  });
});

describe('search_labels_fts for a word in very many labels', () => {
  it('ranks the labels of the asked language even when other languages fill the cap first', () => {
    const db = openDb(':memory:');
    upsertLabels(db, Array.from({ length: LABEL_RANK_CAP + 10 }, (_, i) => ({ labelId: `Common${i}`, value: `common word number ${i} in a longer text`, language: 'de' })));
    upsertLabels(db, [
      { labelId: 'Short', value: 'common', language: 'en-US' },
      { labelId: 'Long', value: 'a common word in a long sentence with many other words', language: 'en-US' },
    ]);
    rebuildLabelsFts(db);
    expect(searchLabelsFts(db, 'common', 'en-US', 5).map((row) => row.label_id)).toEqual(['Short', 'Long']);
    // Without a language the answer comes from the first LABEL_RANK_CAP matches, and is as long as asked.
    const any = searchLabelsFts(db, 'common', undefined, 5);
    expect(any).toHaveLength(5);
    expect(any.every((row) => row.language === 'de')).toBe(true);
    db.close();
  });

  it('puts the best match first when the matches fit under the cap', () => {
    const db = seedDb([], [
      { labelId: 'L1', value: 'Customer account number of the invoice customer' },
      { labelId: 'L2', value: 'Customer' },
      { labelId: 'L3', value: 'Vendor' },
    ]);
    expect(searchLabelsFts(db, 'customer', undefined, 5).map((row) => row.label_id)).toEqual(['L2', 'L1']);
    db.close();
  });
});

describe('find_message_source label usages', () => {
  const seeded = () => {
    const db = seedDb([
      { type: 'Table', name: 'Orders', fields: [{ name: 'Status', labelId: '@Mod:OnHold' }, { name: 'Plain', labelId: 'On hold' }] },
      { type: 'Enum', name: 'OrderStatus' },
      { type: 'Form', name: 'OrdersForm', properties: { caption: '@MOD:onhold', label: '@Mod:Other' } },
    ]);
    const enumId = (db.prepare(`SELECT id FROM ax_objects WHERE name = 'OrderStatus'`).get() as { id: number }).id;
    db.prepare(`INSERT INTO ax_enum_values (object_id, name, value, label_id) VALUES (?, 'Held', '1', '@mod:OnHold')`).run(enumId);
    return db;
  };

  it('finds a label on fields, enum values and properties in any casing', () => {
    const db = seeded();
    const { usages, count } = findLabelUsages(db, 'Mod:OnHold', 20);
    expect(count).toBe(3);
    expect(usages.map((u) => `${u.objectType} ${u.objectName}.${u.member}`)).toEqual(['Table Orders.Status', 'Enum OrderStatus.Held', 'Form OrdersForm.caption']);
    db.close();
  });

  it('reads them through the label indexes, not every row', () => {
    const db = seeded();
    const plan = (sql: string) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((row) => row.detail).join(' | ');
    expect(plan(`SELECT f.name FROM ax_fields f WHERE f.label_id = '@a' COLLATE NOCASE AND substr(f.label_id, 1, 1) = '@'`)).toMatch(/idx_ax_fields_label_ref/);
    expect(plan(`SELECT v.name FROM ax_enum_values v WHERE v.label_id = '@a' COLLATE NOCASE AND substr(v.label_id, 1, 1) = '@'`)).toMatch(/idx_ax_enum_values_label_ref/);
    expect(
      plan(`SELECT p.key FROM ax_properties p WHERE p.key IN ('label', 'caption', 'title') AND p.value = '@a' COLLATE NOCASE AND substr(p.value, 1, 1) = '@'`)
    ).toMatch(/idx_ax_properties_label_ref/);
    db.close();
  });
});

describe('analyze_sod_conflicts between calls', () => {
  it('keeps the duties of a role, and reads them again after the index changes', () => {
    const db = openDb(':memory:');
    const object = db.prepare(`INSERT INTO ax_objects (type, name, package, file_path) VALUES (?, ?, 'P', ?)`);
    const grant = db.prepare(`INSERT INTO ax_xref (from_type, from_name, to_type, to_name, xref_kind) VALUES ('SecurityRole', ?, 'SecurityDuty', ?, 'role_duty')`);
    for (const duty of ['DutyPay', 'DutyApprove']) object.run('SecurityDuty', duty, duty);
    object.run('SecurityRole', 'Clerk', 'Clerk');
    grant.run('Clerk', 'DutyPay');
    const rules = [{ name: 'pay-vs-approve', dutyA: 'dutypay', dutyB: 'DUTYAPPROVE' }];
    expect(analyzeSodConflicts(db, rules, ['Clerk'])).toEqual([]);
    expect(analyzeSodConflicts(db, rules, ['clerk'])).toEqual([]);
    grant.run('Clerk', 'DutyApprove');
    expect(analyzeSodConflicts(db, rules, ['Clerk', 'clerk'])).toEqual([
      { rule: 'pay-vs-approve', role: 'Clerk', dutyA: 'DutyPay', dutyB: 'DutyApprove' },
      { rule: 'pay-vs-approve', role: 'Clerk', dutyA: 'DutyPay', dutyB: 'DutyApprove' },
    ]);
    db.close();
  });
});
