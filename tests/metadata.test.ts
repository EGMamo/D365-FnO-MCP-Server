import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Database } from '../src/indexer/db.js';
import fs from 'fs';
import path from 'path';
import os from 'node:os';
import { openDb, openDbReadOnly, setMeta, META_KEYS } from '../src/indexer/db.js';
import type { McpServer } from '@modelcontextprotocol/server';
import type { ArtifactDescription } from '../src/server/serverStatus.js';
import { registerMetadataTools, type MetadataToolOptions } from '../src/tools/metadata.js';
import { READ_ONLY_TOOL } from '../src/tools/annotations.js';
import { snapshotIndex } from '../src/indexer/indexSnapshot.js';
import { collectMetadataTools, seedDb, type ToolResult } from './helpers/toolHarness.js';
import { convertToFlatUsageLayout, seedLegacyUsageRefs } from './helpers/usageRefs.js';

let db: Database;
let tools: Map<string, (args: Record<string, unknown>) => Promise<ToolResult>>;
let tmpDir: string;
let livePath: string;

function call(name: string, args: Record<string, unknown> = {}) {
  const handler = tools.get(name);
  if (!handler) throw new Error(`Tool ${name} not registered`);
  return handler(args);
}

async function json(name: string, args: Record<string, unknown> = {}) {
  const res = await call(name, args);
  return JSON.parse(res.content[0].text);
}

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(process.cwd(), 'tests', '.tmp-metadata-'));
  livePath = path.join(tmpDir, 'Fresh.xml');
  fs.writeFileSync(livePath, '<Table><Name>Fresh</Name></Table>');
  const freshMtime = Math.floor(fs.statSync(livePath).mtimeMs);

  db = seedDb([
    { type: 'Table', name: 'CustTable', package: 'ApplicationSuite', model: 'Foundation' },
    { type: 'Class', name: 'SalesLineType', package: 'ApplicationSuite', model: 'Foundation' },
    { type: 'Table', name: 'MyTable', package: 'MyPackage', model: 'MyModel' },
    // Indexed mtime far in the past: the on-disk file is newer, so this is stale.
    { type: 'Table', name: 'Stale', package: 'MyPackage', model: 'MyModel', file_path: livePath, file_mtime: freshMtime - 10_000 },
    // Up to date: db mtime matches disk.
    { type: 'Table', name: 'Fresh', package: 'MyPackage', model: 'MyModel', file_path: livePath, file_mtime: freshMtime },
  ]);
  tools = collectMetadataTools(db);
});

afterAll(() => {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('list_packages', () => {
  it('returns distinct packages with counts', async () => {
    const packages = await json('list_packages');
    const names = packages.map((p: { package: string }) => p.package);
    expect(names).toEqual(['ApplicationSuite', 'MyPackage']);
    expect(packages.find((p: { package: string }) => p.package === 'ApplicationSuite').objectCount).toBe(2);
  });
});

describe('list_models', () => {
  it('returns distinct models with counts', async () => {
    const models = await json('list_models');
    const names = models.map((m: { model: string }) => m.model);
    expect(names).toEqual(['Foundation', 'MyModel']);
  });
});

describe('get_index_staleness', () => {
  it('reports changed files and missing files, but not up-to-date ones', async () => {
    const stale = await json('get_index_staleness', { limit: 100 });
    const byName = new Map(stale.map((s: { name: string }) => [s.name, s]));

    expect(byName.has('Fresh')).toBe(false);

    const staleEntry = byName.get('Stale') as { fs_mtime: number; db_mtime: number; file_path: string };
    expect(staleEntry).toBeDefined();
    expect(staleEntry.fs_mtime).toBeGreaterThan(staleEntry.db_mtime);
    expect(staleEntry.file_path).toBe(livePath);

    // Seeded objects use /fake/... paths that do not exist on disk.
    const missing = byName.get('CustTable') as { fs_mtime: string };
    expect(missing.fs_mtime).toBe('missing');
  });

  it('honours the result limit', async () => {
    const stale = await json('get_index_staleness', { limit: 2 });
    expect(stale.length).toBe(2);
  });

  it('reports snapshot mode instead of scanning when source files are unavailable', async () => {
    const snapshot = collectMetadataTools(db, { sourceFilesAvailable: false });
    const handler = snapshot.get('get_index_staleness');
    if (!handler) throw new Error('get_index_staleness not registered');
    const report = JSON.parse((await handler({ limit: 100 })).content[0].text);
    expect(report).toMatchObject({ mode: 'snapshot', builtAt: null });
    expect(JSON.stringify(report)).not.toContain('missing');
  });
});

describe('get_index_stats', () => {
  it('reports counts and null provenance for a seeded database', async () => {
    const stats = await json('get_index_stats');
    expect(stats.totalObjects).toBe(5);
    expect(stats.builtAt).toBeNull();
    expect(stats.lastIndexed).toBeNull();
    expect(stats.usageSnapshot).toEqual({ status: 'not-imported', importedAt: null, rowCount: null });
  });

  describe('application version and live bundle', () => {
    const artifact: ArtifactDescription = {
      source: 'local',
      bundleId: `sha256:${'ab'.repeat(32)}`,
      pointerRevision: 12,
      createdAt: '2026-10-24T21:40:00.000Z',
      applicationVersion: '10.0.2428.63',
    };
    let stamped: Database;

    beforeAll(() => {
      stamped = seedDb([{ type: 'Table', name: 'CustTable', package: 'ApplicationSuite', model: 'Foundation' }]);
      setMeta(stamped, META_KEYS.appVersion, '10.0.2428.63');
      setMeta(stamped, META_KEYS.appVersionSource, 'packages-dir');
    });

    afterAll(() => {
      stamped.close();
    });

    async function statsOf(options: Parameters<typeof collectMetadataTools>[1], target: Database = stamped) {
      const handler = collectMetadataTools(target, options).get('get_index_stats');
      if (!handler) throw new Error('get_index_stats not registered');
      return JSON.parse((await handler({})).content[0].text) as Record<string, unknown>;
    }

    it('reports the application version and where it came from, and keeps every field it had', async () => {
      const stats = await statsOf({});

      expect(stats).toMatchObject({
        totalObjects: 1,
        builtAt: null,
        lastIndexed: null,
        serverVersion: null,
        storeRawXml: null,
        usageSnapshot: { status: 'not-imported', importedAt: null, rowCount: null },
        applicationVersion: '10.0.2428.63',
        applicationVersionSource: 'packages-dir',
      });
    });

    it('leaves the live bundle out when the server was not started from one', async () => {
      expect(await statsOf({})).not.toHaveProperty('artifact');
      expect(await statsOf({ artifact: null })).not.toHaveProperty('artifact');
    });

    it('adds the live bundle, with exactly the fields it was given', async () => {
      const stats = await statsOf({ artifact });

      expect(stats.artifact).toEqual(artifact);
      expect(Object.keys(stats.artifact as object).sort()).toEqual([
        'applicationVersion', 'bundleId', 'createdAt', 'pointerRevision', 'source',
      ]);
    });

    it('falls back to the version configured on the server, and says so', async () => {
      const unrecorded = seedDb([{ type: 'Table', name: 'CustTable', package: 'ApplicationSuite', model: 'Foundation' }]);
      try {
        const stats = await statsOf({ configuredApplicationVersion: '10.0.2500.1' }, unrecorded);

        expect(stats.applicationVersion).toBe('10.0.2500.1');
        expect(stats.applicationVersionSource).toBe('configured');
      } finally {
        unrecorded.close();
      }
    });

    it('does not change what the tool is called, says, accepts or promises', () => {
      // The shared harness keeps only handlers, so record the whole registration here.
      const registration = (options: MetadataToolOptions): unknown[] | undefined => {
        const calls: unknown[][] = [];
        const recorder = { registerTool: (...args: unknown[]) => void calls.push(args) } as unknown as McpServer;
        registerMetadataTools(recorder, stamped, options);
        return calls.find((args) => args[0] === 'get_index_stats');
      };
      const describe = (options: MetadataToolOptions) => {
        const [name, config] = registration(options) as [string, { description: string; inputSchema: { shape: object }; annotations: object }];
        return [name, config.description, config.inputSchema.shape, config.annotations];
      };
      const unchanged = describe({});
      expect(unchanged).toEqual(['get_index_stats', expect.stringMatching(/^Index health: /), {}, READ_ONLY_TOOL]);
      expect(describe({ artifact, configuredApplicationVersion: '10.0.2500.1' })).toEqual(unchanged);
    });
  });
});

describe.each(['local', 'snapshot', 'legacy-snapshot'])('case-insensitive metadata resolution (%s)', (mode) => {
  let index: Database;
  let metadata: ReturnType<typeof collectMetadataTools>;
  let snapshotDir: string | undefined;

  beforeAll(() => {
    index = seedDb([
      { type: 'Table', name: 'InvoiceTable' },
      { type: 'Class', name: 'InvoiceService', methods: [{ name: 'postInvoice', returnType: 'boolean' }] },
      { type: 'Class', name: 'CustomInvoiceService' },
    ]);
    index.exec(`INSERT INTO ax_xref (from_type, from_name, to_type, to_name, xref_kind) VALUES
      ('Class', 'InvoiceService', 'Table', 'INVOICETABLE', 'relation'),
      ('Class', 'CustomInvoiceService', 'Class', 'InvoiceService', 'extends'),
      ('Class', 'UnrelatedService', 'Class', 'InvoiceService', 'field')`);
    seedLegacyUsageRefs(index, [
      { sourceType: 'Class', sourceName: 'InvoiceCaller', targetType: 'Class', targetName: 'InvoiceService',
        targetMethod: 'postInvoice', referenceKind: 'Call', sourceTable: 'References', sourceLine: 42, raw: {} },
      { sourceType: 'Class', sourceName: 'OtherCaller', targetType: 'Class', targetName: 'InvoiceService',
        targetMethod: 'cancelInvoice', referenceKind: 'Call', sourceTable: 'References', raw: {} },
      { sourceType: 'Class', sourceName: 'TableCaller', targetType: 'Table', targetName: 'InvoiceService',
        targetMethod: 'postInvoice', referenceKind: 'Call', sourceTable: 'References', raw: {} },
    ]);
    if (mode !== 'local') {
      snapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-resolution-'));
      const source = path.join(snapshotDir, 'source.db');
      const snapshot = path.join(snapshotDir, 'snapshot.db');
      setMeta(index, META_KEYS.builtAt, '2026-10-10T00:00:00.000Z');
      index.exec(`VACUUM INTO '${source.replace(/'/g, "''")}'`);
      index.close();
      snapshotIndex(source, snapshot);
      if (mode === 'legacy-snapshot') {
        // Older immutable bundles have the same tables but lack these additive indexes.
        const legacy = openDb(snapshot);
        try {
          legacy.exec(`DROP INDEX idx_ax_objects_name_nocase;
            DROP INDEX idx_ax_xref_from_nocase;
            DROP INDEX idx_ax_xref_to_nocase;`);
          // And they hold usages in the flat table that preceded the compact storage.
          convertToFlatUsageLayout(legacy, false);
        } finally { legacy.close(); }
      }
      index = openDbReadOnly(snapshot);
    }
    metadata = collectMetadataTools(index);
  });

  afterAll(() => {
    index.close();
    if (snapshotDir) fs.rmSync(snapshotDir, { recursive: true, force: true });
  });

  it('returns table references even when the caller and reference use different casing', async () => {
    const result = await metadata.get('get_table_schema')!({ tableName: 'invoicetable', include: ['references'], xrefLimit: 100 });
    const body = JSON.parse(result.content[0].text);
    expect(body.name).toBe('InvoiceTable');
    // Every row points at the table asked for, so only its origin is shown.
    expect(body.xrefs).toEqual([expect.objectContaining({ from_name: 'InvoiceService' })]);
    expect(body.xrefs[0]).not.toHaveProperty('to_name');
  });

  it('returns only derived classes for a differently cased base class name', async () => {
    const result = await metadata.get('get_class_hierarchy')!({ className: 'invoiceservice', childLimit: 100 });
    const body = JSON.parse(result.content[0].text);
    expect(body.class).toBe('InvoiceService');
    expect(body.children).toMatchObject([{ from_name: 'CustomInvoiceService', xref_kind: 'extends' }]);
  });

  it('resolves method signatures with the indexed spelling', async () => {
    const result = await metadata.get('get_method_signature')!({ className: 'invoiceservice', methodName: 'POSTINVOICE' });
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ name: 'postInvoice', return_type: 'boolean' });
  });

  it('finds structural references without requiring the canonical input spelling', async () => {
    const result = await metadata.get('find_references')!({ name: 'invoiceservice', type: 'Class', limit: 1 });
    const refs = JSON.parse(result.content[0].text);
    expect(refs).toHaveLength(1);
    expect(refs[0].to_name).toBe('InvoiceService');
  });

  it('matches usage names and methods case-insensitively while retaining type and method filters', async () => {
    const result = await metadata.get('find_usages')!({ name: 'INVOICESERVICE', type: 'Class', method: 'POSTINVOICE', limit: 100 });
    expect(JSON.parse(result.content[0].text)).toMatchObject([{
      sourceName: 'InvoiceCaller', targetName: 'InvoiceService', targetMethod: 'postInvoice', sourceLine: 42,
    }]);
  });
});

describe('get_table_schema answer', () => {
  const db = seedDb([
    {
      type: 'Table',
      name: 'InvoiceTable',
      fields: [{ name: 'InvoiceId', type: 'String', edt: 'InvoiceId' }, { name: 'Note', type: 'String' }],
      methods: [
        { name: 'find', returnType: 'InvoiceTable', isStatic: true, params: [{ name: '_id', type: 'InvoiceId' }, { name: '_forUpdate', type: 'boolean' }] },
        { name: 'check', accessModifier: 'private', returnType: 'boolean' },
        { name: 'post' },
      ],
    },
    { type: 'View', name: 'InvoiceView', fields: [{ name: 'InvoiceId', type: 'String' }] },
    { type: 'DataEntity', name: 'InvoiceEntity' },
  ]);
  db.exec(`UPDATE ax_fields SET mandatory = 1, allow_edit = 0 WHERE name = 'InvoiceId' AND object_id = (SELECT id FROM ax_objects WHERE name = 'InvoiceTable')`);
  const schema = async (tableName: string, include: string[] = []) =>
    (await collectMetadataTools(db).get('get_table_schema')!({ tableName, include, xrefLimit: 100 })).content[0].text;

  it('lists a field with only what is set, and a method as one signature line', async () => {
    const body = JSON.parse(await schema('InvoiceTable', ['methods']));
    expect(body.fields).toEqual([
      { name: 'InvoiceId', type: 'String', edt: 'InvoiceId', mandatory: 1, allow_edit: 0 },
      { name: 'Note', type: 'String' },
    ]);
    expect(body.methods).toEqual(['static InvoiceTable find(InvoiceId _id, boolean _forUpdate)', 'private boolean check()', 'void post()']);
    for (const key of ['enumValues', 'dataSources', 'controls', 'raw_xml']) expect(body).not.toHaveProperty(key);
  });

  it('leaves the methods and the references out unless they are asked for, and says how to get them', async () => {
    const plain = JSON.parse(await schema('InvoiceTable'));
    expect(plain).not.toHaveProperty('methods');
    expect(plain).not.toHaveProperty('xrefs');
    expect(plain.methodCount).toBe(3);
    expect(plain.notIncluded).toBe('methods and references: pass include ["methods","references"]; one method: get_method_signature.');
    const all = JSON.parse(await schema('InvoiceTable', ['methods', 'references']));
    expect(all.methods).toHaveLength(3);
    expect(all.xrefs).toEqual([]);
    expect(all).not.toHaveProperty('notIncluded');
  });

  it('answers for a view of that name, and points a data entity to its own tool', async () => {
    const view = JSON.parse(await schema('invoiceview'));
    expect(view).toMatchObject({ type: 'View', name: 'InvoiceView', fields: [{ name: 'InvoiceId', type: 'String' }] });
    expect(view).not.toHaveProperty('extensions');
    expect(await schema('InvoiceEntity')).toBe('InvoiceEntity is a data entity, not a table: use get_data_entity_details.');
    expect(await schema('InvoiceTabel')).toContain('Did you mean: InvoiceTable');
  });
});

describe('did-you-mean suggestions', () => {
  it('suggests close indexed names when a table is not found', async () => {
    const res = await call('get_table_schema', { tableName: 'CustTabl' });
    expect(res.content[0].text).toContain('Did you mean: CustTable');
  });

  it('suggests by substring and does not suggest unrelated names', async () => {
    const res = await call('get_class_hierarchy', { className: 'SalesLine' });
    expect(res.content[0].text).toContain('SalesLineType');
    const none = await call('get_table_schema', { tableName: 'Zzzzzzzz' });
    expect(none.content[0].text).toBe('Table Zzzzzzzz not found.');
  });
});

describe('connection tuning', () => {
  it('applies read tuning pragmas on read-write and read-only connections', () => {
    const p = path.join(tmpDir, 'tuned.db');
    const rw = openDb(p);
    const pragma = (d: Database, n: string) => Object.values(d.prepare(`PRAGMA ${n}`).get() as Record<string, number>)[0];
    expect(pragma(rw, 'busy_timeout')).toBe(5000);
    expect(pragma(rw, 'cache_size')).toBe(-65536);
    rw.close();
    const ro = openDbReadOnly(p);
    expect(pragma(ro, 'busy_timeout')).toBe(5000);
    expect(pragma(ro, 'temp_store')).toBe(2);
    ro.close();
  });
});

describe('get_element_xml response budget', () => {
  it('truncates oversized XML with an explicit notice and honours a larger cap', async () => {
    const bigDb = seedDb([{ type: 'Table', name: 'BigOne', package: 'P', model: 'M', raw_xml: `<Table><Name>BigOne</Name>${'<F/>'.repeat(5000)}</Table>` }]);
    const t = collectMetadataTools(bigDb).get('get_element_xml')!;
    const capped = (await t({ name: 'BigOne', type: 'Table', maxChars: 1000 })).content[0].text;
    expect(capped).toContain('TRUNCATED: returned 1000 of');
    const full = (await t({ name: 'BigOne', type: 'Table', maxChars: 100000 })).content[0].text;
    expect(full).not.toContain('TRUNCATED');
    bigDb.close();
  });
});

describe('detail tool response budgets', () => {
  const fields = Array.from({ length: 30 }, (_, i) => ({ name: `F${i}`, type: 'String', edt: '', labelId: '', mandatory: false, allowEdit: true }));
  const wide = seedDb([{ type: 'Table', name: 'Wide', fields }]);
  const wideTools = collectMetadataTools(wide);

  it('keeps the shape when nothing is clipped and reports clipped lists', async () => {
    const full = JSON.parse((await wideTools.get('get_table_schema')!({ tableName: 'Wide' })).content[0].text);
    expect(full.fields).toHaveLength(30);
    expect(full).not.toHaveProperty('truncated');
    const clipped = JSON.parse((await wideTools.get('get_table_schema')!({ tableName: 'Wide', maxItems: 10 })).content[0].text);
    expect(clipped.fields).toHaveLength(10);
    expect(clipped.truncated).toEqual({ fields: { returned: 10, total: 30 } });
  });
});

describe('get_table_schema output', () => {
  it('leaves out the stored XML, the file timestamp and the index row ids', async () => {
    const d = seedDb([{ type: 'Table', name: 'Xmly', package: 'P', model: 'M', raw_xml: `<AxTable><Name>Xmly</Name>${'<F/>'.repeat(5000)}</AxTable>`, fields: [{ name: 'A', type: 'String' }] }]);
    try {
      const text = (await collectMetadataTools(d).get('get_table_schema')!({ tableName: 'Xmly', xrefLimit: 100, maxItems: 1000 })).content[0].text;
      const table = JSON.parse(text);
      expect(table).not.toHaveProperty('raw_xml');
      expect(table).not.toHaveProperty('file_mtime');
      expect(table).not.toHaveProperty('id');
      expect(table.fields[0]).not.toHaveProperty('object_id');
      expect(table.fields[0].name).toBe('A');
      expect(text).not.toContain('<F/>');
      expect(text.length).toBeLessThan(2000);
    } finally {
      d.close();
    }
  });

  it('honours a maxItems below 10 on every list', async () => {
    const fields = Array.from({ length: 8 }, (_, i) => ({ name: `F${i}`, type: 'String', edt: '', labelId: '', mandatory: false, allowEdit: true }));
    const d = seedDb([{ type: 'Table', name: 'Small', fields }]);
    try {
      const clipped = JSON.parse((await collectMetadataTools(d).get('get_table_schema')!({ tableName: 'Small', xrefLimit: 100, maxItems: 3 })).content[0].text);
      expect(clipped.fields).toHaveLength(3);
      expect(clipped.truncated.fields).toEqual({ returned: 3, total: 8 });
    } finally {
      d.close();
    }
  });

  it('lists the fields table extensions add, by extension, and nothing for a table without one', async () => {
    const field = (name: string) => ({ name, type: 'String', edt: 'Name', labelId: '', mandatory: false, allowEdit: true });
    const d = seedDb([
      { type: 'Table', name: 'LoyaltyCard', package: 'LoyaltyBase', model: 'LoyaltyBase', fields: [field('CardId')] },
      { type: 'TableExtension', name: 'LoyaltyCard.AddOn', package: 'LoyaltyAddOn', model: 'LoyaltyAddOn', fields: [field('Tier'), field('Points')] },
      { type: 'TableExtension', name: 'LoyaltyCard.Reports', package: 'LoyaltyReports', model: 'LoyaltyReports', fields: [field('LastPrinted')] },
      // Another table whose name starts the same way, and its extension.
      { type: 'Table', name: 'LoyaltyCardGroup', fields: [field('GroupId')] },
      { type: 'TableExtension', name: 'LoyaltyCardGroup.AddOn', fields: [field('NotMine')] },
      { type: 'Table', name: 'Plain', fields: [field('A')] },
    ]);
    try {
      const schema = async (args: Record<string, unknown>) =>
        JSON.parse((await collectMetadataTools(d).get('get_table_schema')!({ xrefLimit: 100, maxItems: 1000, ...args })).content[0].text);
      // Any casing of the table name finds them.
      const table = await schema({ tableName: 'loyaltycard' });
      expect(table.fields.map((f: { name: string }) => f.name)).toEqual(['CardId']);
      expect(table.extensions.map((e: { name: string; package: string; model: string }) => [e.name, e.package, e.model])).toEqual([
        ['LoyaltyCard.AddOn', 'LoyaltyAddOn', 'LoyaltyAddOn'],
        ['LoyaltyCard.Reports', 'LoyaltyReports', 'LoyaltyReports'],
      ]);
      expect(table.extensions[0].fields.map((f: { name: string }) => f.name)).toEqual(['Tier', 'Points']);
      expect(table.extensions[0].fields[0]).toMatchObject({ type: 'String', edt: 'Name' });
      expect(table.extensions[0].fields[0]).not.toHaveProperty('id');
      expect(table.extensions[0].fields[0]).not.toHaveProperty('object_id');
      expect(table.truncated).toBeUndefined();

      const clipped = await schema({ tableName: 'LoyaltyCard', maxItems: 1 });
      expect(clipped.extensions).toHaveLength(1);
      expect(clipped.extensions[0].fields).toHaveLength(1);
      expect(clipped.extensions[0].truncated).toEqual({ fields: { returned: 1, total: 2 } });
      expect(clipped.truncated.extensions).toEqual({ returned: 1, total: 2 });

      expect(await schema({ tableName: 'Plain' })).not.toHaveProperty('extensions');
    } finally {
      d.close();
    }
  });
});

describe('enum and query response budgets', () => {
  it('clips enum values and reports it', async () => {
    const d = seedDb([{ type: 'Enum', name: 'Big' }]);
    try {
      d.exec(`INSERT INTO ax_enum_values (object_id, name, value) SELECT o.id, 'V' || n.i, n.i FROM ax_objects o, (WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 25) SELECT i FROM c) n WHERE o.name = 'Big'`);
      const t = collectMetadataTools(d).get('get_enum_values')!;
      expect(JSON.parse((await t({ enumName: 'Big' })).content[0].text).values).toHaveLength(25);
      const clipped = JSON.parse((await t({ enumName: 'Big', maxItems: 10 })).content[0].text);
      expect(clipped.values).toHaveLength(10);
      expect(clipped.truncated).toEqual({ values: { returned: 10, total: 25 } });
    } finally {
      d.close();
    }
  });
});

describe('get_method_signature on methods the element does not declare itself', () => {
  let index: Database;
  let metadata: ReturnType<typeof collectMetadataTools>;
  const signature = async (className: string, methodName: string) => (await metadata.get('get_method_signature')!({ className, methodName })).content[0].text;

  beforeAll(() => {
    index = seedDb([
      { type: 'Class', name: 'PostingBase', methods: [{ name: 'run', returnType: 'boolean', params: [{ name: '_force', type: 'boolean' }] }, { name: 'own', returnType: 'int' }, { name: 'baseOnly', accessModifier: 'private' }, { name: 'forSubclasses', accessModifier: 'protected' }] },
      { type: 'Class', name: 'PostingMid', properties: { extends: 'PostingBase' } },
      { type: 'Class', name: 'PostingLeaf', properties: { extends: 'PostingMid' }, methods: [{ name: 'own', returnType: 'str' }] },
      { type: 'Class', name: 'PostingMid_Extension', methods: [{ name: 'added', returnType: 'void' }, { name: 'secret', accessModifier: 'private' }] },
      { type: 'Class', name: 'BatchJob', properties: { extends: 'RunBaseBatch' } },
      { type: 'Table', name: 'PostingTable', methods: [{ name: 'find', isStatic: true }] },
    ]);
    index.exec(`INSERT INTO ax_xref (from_type, from_name, to_type, to_name, xref_kind) VALUES ('Class', 'PostingMid_Extension', 'Class', 'PostingMid', 'extension_of')`);
    metadata = collectMetadataTools(index);
  });
  afterAll(() => index.close());

  it('finds a method a base class declares and says where', async () => {
    expect(JSON.parse(await signature('PostingLeaf', 'RUN'))).toMatchObject({
      name: 'run',
      return_type: 'boolean',
      params: [{ name: '_force', type: 'boolean' }],
      declaredIn: 'PostingBase',
      via: 'base type',
    });
    // The element's own method wins over the one it overrides, and is returned as before.
    const own = JSON.parse(await signature('PostingLeaf', 'own'));
    expect(own).toMatchObject({ name: 'own', return_type: 'str' });
    expect(own).not.toHaveProperty('declaredIn');
  });

  it('leaves a private method of a base class out, since a subclass cannot call it', async () => {
    expect(await signature('PostingLeaf', 'baseOnly')).toMatch(/^Method baseOnly not found in Class PostingLeaf or its base types and extension classes\./);
    expect(JSON.parse(await signature('PostingLeaf', 'forSubclasses'))).toMatchObject({ name: 'forSubclasses', declaredIn: 'PostingBase' });
    // Asked on the class that declares it, it is still returned.
    expect(JSON.parse(await signature('PostingBase', 'baseOnly'))).toMatchObject({ name: 'baseOnly' });
  });

  it('finds a method a Chain of Command class adds to a base type, but not a private one', async () => {
    expect(JSON.parse(await signature('PostingLeaf', 'added'))).toMatchObject({ name: 'added', declaredIn: 'PostingMid_Extension', via: 'extension class' });
    expect(await signature('PostingLeaf', 'secret')).toMatch(/^Method secret not found in Class PostingLeaf or its base types and extension classes\./);
  });

  it('says when a base type is outside the index, and when the method is a kernel one', async () => {
    expect(await signature('BatchJob', 'pack')).toContain('BatchJob inherits from RunBaseBatch, which is not in this index, so an inherited method cannot be ruled out; ask for RunBaseBatch.pack.');
    expect(await signature('PostingTable', 'insert')).toContain('insert is a kernel method every table buffer has; it has no indexed signature.');
    expect(await signature('PostingLeaf', 'nothing')).not.toMatch(/not in this index|kernel method/);
  });
});

describe('get_data_entity_details flags', () => {
  it('reports the obsolete, read-only and data management flags when the index has them', async () => {
    const index = seedDb([
      { type: 'DataEntity', name: 'OldEntity', properties: { isPublic: 'true', isReadOnly: 'false', isObsolete: 'true', dataManagementEnabled: 'true' } },
      { type: 'DataEntity', name: 'UnflaggedEntity', properties: { isPublic: 'true' } },
    ]);
    const details = async (entityName: string) =>
      JSON.parse((await collectMetadataTools(index).get('get_data_entity_details')!({ entityName, maxItems: 1000 })).content[0].text);
    expect(await details('OldEntity')).toMatchObject({ isPublic: true, isReadOnly: false, isObsolete: true, dataManagementEnabled: true });
    // An index built before the flags were read says nothing rather than "not obsolete".
    expect(await details('UnflaggedEntity')).not.toHaveProperty('isObsolete');
    index.close();
  });
});
