/**
 * Spike S4: the method source index (src/indexer/methodSource.ts) must give the tools the same answers as reading
 * element XML. A fixture holds a method in every one of the 7 types with code (Class, Table, Form, DataEntity, View,
 * Map, Query) that reads or writes one table field; find_field_access, get_method_source and check_xpp_best_practices
 * are compared across: the index with rows and XML, a snapshot with the XML dropped, and the old XML-only path.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { buildIndex } from '../src/indexer/buildIndex.js';
import { getMeta, META_KEYS, openDb, openDbReadOnly, type Database } from '../src/indexer/db.js';
import { snapshotIndex } from '../src/indexer/indexSnapshot.js';
import { methodSourceCapability, SOURCE_TYPES } from '../src/indexer/methodSource.js';
import { checkBestPractices, CODE_TYPES, fieldAccessReport, getMethodSource } from '../src/tools/codeQuality.js';
import { CUSTOM_ID_OFFSET, LAYERED_TABLES, openLayeredIndex } from '../src/gateway/layeredIndex.js';
import { openLocalIndex } from '../src/gateway/localIndex.js';

const method = (name: string, body: string) =>
  `<Method><Name>${name}</Name><Source><![CDATA[\n    public void ${name}()\n    {\n${body}\n    }\n]]></Source></Method>`;
const write = '        ParityTable t;\n        ttsbegin;\n        select forupdate t;\n        t.ParityField = 1;\n        t.update();\n        ttscommit;';
const read = '        ParityTable t;\n        select t;\n        info(t.ParityField);';
const methods = (...items: string[]) => `<Methods>${items.join('')}</Methods>`;

/** [AOT folder, name, XML]: one element of each type with code, each touching ParityTable.ParityField. */
const FILES: [string, string, string][] = [
  ['AxTable', 'ParityTable', `<?xml version="1.0" encoding="utf-8"?><AxTable xmlns:i="http://www.w3.org/2001/XMLSchema-instance"><Name>ParityTable</Name><SourceCode><Declaration><![CDATA[\npublic class ParityTable extends common\n{\n}\n]]></Declaration>${methods(method('touchSelf', '        this.ParityField = 2;'), method('readOther', read))}</SourceCode><Fields><AxTableField i:type="AxTableFieldString"><Name>ParityField</Name></AxTableField></Fields></AxTable>`],
  ['AxClass', 'ParityClass', `<?xml version="1.0" encoding="utf-8"?><AxClass><Name>ParityClass</Name><SourceCode><Declaration><![CDATA[\nclass ParityClass\n{\n}\n]]></Declaration>${methods(method('writeIt', write), method('readIt', read))}</SourceCode></AxClass>`],
  ['AxForm', 'ParityForm', `<?xml version="1.0" encoding="utf-8"?><AxForm><Name>ParityForm</Name><SourceCode><Methods>${method('classDeclaration', '')}${method('init', read)}</Methods><DataSources><DataSource><Name>ParityTable</Name><Methods>${method('init', write)}</Methods><Fields><DataField><DataField>ParityField</DataField><Methods>${method('modified', read)}</Methods></DataField></Fields></DataSource></DataSources><DataControls><Control><Name>OkButton</Name><Type>Button</Type><Methods>${method('clicked', read)}</Methods></Control></DataControls></SourceCode><DataSources><AxFormDataSource><Name>ParityTable</Name><Table>ParityTable</Table></AxFormDataSource></DataSources></AxForm>`],
  ['AxDataEntityView', 'ParityEntity', `<?xml version="1.0" encoding="utf-8"?><AxDataEntityView><Name>ParityEntity</Name><SourceCode><Declaration><![CDATA[\npublic class ParityEntity extends common\n{\n}\n]]></Declaration>${methods(method('postLoad', read))}</SourceCode></AxDataEntityView>`],
  ['AxView', 'ParityView', `<?xml version="1.0" encoding="utf-8"?><AxView><Name>ParityView</Name><SourceCode><Declaration><![CDATA[\npublic class ParityView extends common\n{\n}\n]]></Declaration>${methods(method('describe', read))}</SourceCode></AxView>`],
  ['AxMap', 'ParityMap', `<?xml version="1.0" encoding="utf-8"?><AxMap><Name>ParityMap</Name><SourceCode><Declaration><![CDATA[\npublic class ParityMap extends common\n{\n}\n]]></Declaration>${methods(method('copyIt', write))}</SourceCode></AxMap>`],
  ['AxQuery', 'ParityQuery', `<?xml version="1.0" encoding="utf-8"?><AxQuery><Name>ParityQuery</Name><SourceCode><Declaration><![CDATA[\npublic class ParityQuery extends QueryRun\n{\n}\n]]></Declaration>${methods(method('fetchIt', read))}</SourceCode></AxQuery>`],
];

const json = (result: CallToolResult) => JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown>;

/** Every tool answer the comparison covers, for one connection. */
async function answers(db: Database) {
  const access = json(await fieldAccessReport(db, { table: 'ParityTable', field: 'ParityField' }));
  const sources: Record<string, unknown> = {};
  const bp: Record<string, unknown> = {};
  for (const [, name] of FILES) {
    sources[name] = json(await getMethodSource(db, { objectName: name }));
    bp[name] = json(await checkBestPractices(db, { objectName: name }));
  }
  sources['ParityForm.init'] = json(await getMethodSource(db, { objectName: 'ParityForm', methodName: 'init' }));
  sources['ParityForm.OkButton.clicked'] = json(await getMethodSource(db, { objectName: 'ParityForm', methodName: 'OkButton.clicked' }));
  sources['ParityClass.writeIt'] = json(await getMethodSource(db, { objectName: 'ParityClass', methodName: 'writeIt' }));
  return { access, sources, bp };
}

const hits = (access: Record<string, unknown>) => ({ summary: access.summary, byMethod: access.byMethod, accesses: access.accesses });

let root: string;
let indexFile: string;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'method-source-'));
  const packages = path.join(root, 'packages');
  for (const [folder, name, xml] of FILES) {
    const dir = path.join(packages, 'ParityPkg', 'ParityPkg', folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.xml`), xml);
  }
  indexFile = path.join(root, 'index.db');
  const db = openDb(indexFile);
  try {
    const stats = await buildIndex(db, packages, true);
    expect(stats.errors).toBe(0);
  } finally {
    db.close();
  }
});

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('Spike S4: method source parity across all 7 types with code', () => {
  it('covers exactly the 7 CODE_TYPES', () => {
    expect([...SOURCE_TYPES]).toEqual([...CODE_TYPES]);
    expect(FILES.map(([folder]) => folder).length).toBe(7);
  });

  it('finds the field in every type with code, from the rows', async () => {
    const db = openDbReadOnly(indexFile);
    try {
      expect(methodSourceCapability(db)).toEqual({ rows: true, trigram: true });
      const { access } = await answers(db);
      const types = new Set((access.accesses as { objectType: string }[]).map((a) => a.objectType));
      expect([...types].sort()).toEqual([...CODE_TYPES].sort());
      expect(access.summary).toMatchObject({ writes: 4, reads: 8 });
    } finally {
      db.close();
    }
  });

  it('answers identically with raw XML stored and with it dropped from the snapshot', async () => {
    const kept = path.join(root, 'kept.db');
    const dropped = path.join(root, 'dropped.db');
    snapshotIndex(indexFile, kept, { dropRawXml: false });
    snapshotIndex(indexFile, dropped, { dropRawXml: true });
    const a = openDbReadOnly(kept);
    const b = openDbReadOnly(dropped);
    try {
      expect((b.prepare(`SELECT COUNT(*) AS n FROM ax_objects WHERE raw_xml IS NOT NULL`).get() as { n: number }).n).toBe(0);
      expect(JSON.parse(getMeta(b, META_KEYS.rawXmlDropped)!)).toEqual([...SOURCE_TYPES]);
      expect(getMeta(a, META_KEYS.rawXmlDropped)).toBeNull();
      expect(await answers(b)).toEqual(await answers(a));
      expect(fs.statSync(dropped).size).toBeLessThan(fs.statSync(kept).size);
    } finally {
      a.close();
      b.close();
    }
  });

  it('gives the same hits, sources and findings as the XML-only path of an older bundle', async () => {
    const legacy = path.join(root, 'legacy.db');
    snapshotIndex(indexFile, legacy, { dropRawXml: false });
    const writable = openDb(legacy);
    try {
      writable.exec(`DELETE FROM ax_method_source; DROP TABLE ax_source_tri; DELETE FROM ax_meta WHERE key = 'method_source_version'`);
    } finally {
      writable.close();
    }
    const old = openDbReadOnly(legacy);
    const now = openDbReadOnly(indexFile);
    try {
      expect(methodSourceCapability(old)).toEqual({ rows: false, trigram: false });
      const [before, after] = [await answers(old), await answers(now)];
      expect(hits(after.access)).toEqual(hits(before.access));
      expect(after.sources).toEqual(before.sources);
      expect(after.bp).toEqual(before.bp);
    } finally {
      old.close();
      now.close();
    }
  });

  it('keeps the XML when asked to drop it but the index has no method source rows', () => {
    const unmarked = path.join(root, 'unmarked.db');
    const db = openDb(unmarked);
    try {
      db.exec(`INSERT INTO ax_objects (type, name, package, file_path, raw_xml) VALUES ('Class', 'Plain', 'P', 'x', '<AxClass/>')`);
      db.prepare(`INSERT INTO ax_meta (key, value, updated_at) VALUES ('built_at', '2026-12-15T00:00:00.000Z', '')`).run();
    } finally {
      db.close();
    }
    const out = path.join(root, 'unmarked-snapshot.db');
    snapshotIndex(unmarked, out, { dropRawXml: true });
    const served = openDbReadOnly(out);
    try {
      expect((served.prepare(`SELECT raw_xml FROM ax_objects`).get() as { raw_xml: string }).raw_xml).toBe('<AxClass/>');
    } finally {
      served.close();
    }
  });

  it('reads standard and custom methods through the gateway layered view, custom ids offset', async () => {
    expect(LAYERED_TABLES).toContain('ax_method_source');
    const customDir = path.join(root, 'custom');
    const dir = path.join(customDir, 'ContosoPkg', 'ContosoPkg', 'AxClass');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'ContosoParity.xml'), `<?xml version="1.0" encoding="utf-8"?><AxClass><Name>ContosoParity</Name><SourceCode>${methods(method('writeIt', write))}</SourceCode></AxClass>`);
    const local = await openLocalIndex({ customDir, dbPath: ':memory:', ttlMs: 0, debounceMs: 0 });
    const layered = openLayeredIndex(indexFile, local.attachUri);
    try {
      const custom = json(await getMethodSource(layered.db, { objectName: 'ContosoParity', methodName: 'writeIt' }));
      expect(JSON.stringify(custom)).toContain('t.ParityField = 1;');
      const standard = json(await getMethodSource(layered.db, { objectName: 'ParityClass', methodName: 'readIt' }));
      expect(JSON.stringify(standard)).toContain('info(t.ParityField)');
      const ids = layered.db.prepare(`SELECT m.object_id FROM ax_method_source m JOIN ax_objects o ON o.id = m.object_id WHERE o.name = 'ContosoParity'`).all() as { object_id: number }[];
      expect(ids.length).toBeGreaterThan(0);
      expect(ids.every((r) => r.object_id > CUSTOM_ID_OFFSET)).toBe(true);
      const access = json(await fieldAccessReport(layered.db, { table: 'ParityTable', field: 'ParityField' }));
      expect((access.accesses as { object: string }[]).some((a) => a.object === 'ContosoParity')).toBe(true);
    } finally {
      layered.close();
      local.close();
    }
  });
});
