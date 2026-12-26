import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildIndex } from '../src/indexer/buildIndex.js';
import { getMeta, META_KEYS, openDb, type Database } from '../src/indexer/db.js';
import { findEntitiesForTable, type EntitiesForTable, type EntitiesForTableOptions } from '../src/indexer/entityTables.js';
import { openLayeredIndex } from '../src/gateway/layeredIndex.js';
import { openLocalIndex } from '../src/gateway/localIndex.js';
import { captureLocalTools } from '../src/gateway/localTools.js';
import { warningsOf } from '../src/gateway/merge.js';
import { executeToolCall } from '../src/gateway/router.js';
import type { GatewayWorkspaceConfig, LocalIndex, RouteContext, UpstreamPort } from '../src/gateway/types.js';

const NS = 'xmlns:i="http://www.w3.org/2001/XMLSchema-instance"';
const tag = (name: string, value?: string) => (value === undefined ? '' : `<${name}>${value}</${name}>`);

const table = (name: string, fields: string[], extend?: string) =>
  `<AxTable ${NS}><Name>${name}</Name>${tag('Extends', extend)}<Fields>${fields.map((f) => `<AxTableField i:type="AxTableFieldString"><Name>${f}</Name></AxTableField>`).join('')}</Fields></AxTable>`;

/** Entity field name, data source, table field, and AllowEdit when set. */
type Mapped = [name: string, source: string, field: string, allowEdit?: string];
const fieldsXml = (fields: Mapped[]) =>
  fields
    .map(([n, ds, f, edit]) => `<AxDataEntityViewField xmlns="" i:type="AxDataEntityViewMappedField"><Name>${n}</Name>${tag('AllowEdit', edit)}<DataField>${f}</DataField><DataSource>${ds}</DataSource></AxDataEntityViewField>`)
    .join('');

interface Source {
  name: string;
  table: string;
  readOnly?: boolean;
  joined?: Source[];
}
const sourceXml = (ds: Source): string =>
  `<Name>${ds.name}</Name><Table>${ds.table}</Table>${ds.readOnly ? '<IsReadOnly>Yes</IsReadOnly>' : ''}<DataSources>${(ds.joined ?? [])
    .map((child) => `<AxQuerySimpleEmbeddedDataSource>${sourceXml(child)}</AxQuerySimpleEmbeddedDataSource>`)
    .join('')}</DataSources>`;

const entity = (name: string, root: Source, fields: Mapped[], flags: Record<string, string> = {}) =>
  `<AxDataEntityView ${NS}><Name>${name}</Name><Label>${name} label</Label>${Object.entries({ IsPublic: 'Yes', PublicEntityName: `${name}Public`, ...flags })
    .map(([key, value]) => tag(key, value))
    .join('')}<Fields>${fieldsXml(fields)}</Fields><ViewMetadata><Name>Metadata</Name><DataSources><AxQuerySimpleRootDataSource>${sourceXml(root)}</AxQuerySimpleRootDataSource></DataSources></ViewMetadata></AxDataEntityView>`;

/** The shape Visual Studio writes: each added data source in a wrapper that names its parent. */
const extension = (name: string, added: Source[], fields: Mapped[]) =>
  `<AxDataEntityViewExtension ${NS}><Name>${name}</Name><DataSources>${added
    .map((ds) => `<AxQueryExtensionEmbeddedDataSource><Parent>Root</Parent><DataSource>${sourceXml(ds)}</DataSource></AxQueryExtensionEmbeddedDataSource>`)
    .join('')}</DataSources><Fields>${fieldsXml(fields)}</Fields></AxDataEntityViewExtension>`;

let root: string;
let standardDir: string;
let customDir: string;
let standardDb: string;
let db: Database;

function stage(dir: string, model: string, type: string, name: string, xml: string): void {
  const folder = path.join(dir, model, model, type);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, `${name}.xml`), xml);
}

const ask = (tableName: string, options?: EntitiesForTableOptions, on: Database = db): EntitiesForTable => {
  const result = findEntitiesForTable(on, tableName, options);
  if ('error' in result) throw new Error(result.error);
  return result;
};
const names = (result: EntitiesForTable) => result.entities.map((row) => row.entity);
const row = (result: EntitiesForTable, name: string) => result.entities.find((r) => r.entity === name)!;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-entity-tables-'));
  standardDir = path.join(root, 'standard');
  customDir = path.join(root, 'custom');
  const std = (type: string, name: string, xml: string) => stage(standardDir, 'App', type, name, xml);
  std('AxTable', 'CustTable', table('CustTable', ['AccountNum', 'CreditMax', 'Memo']));
  std('AxTable', 'PartyTable', table('PartyTable', ['Name']));
  std('AxTable', 'PersonTable', table('PersonTable', ['Birthday'], 'PartyTable'));
  std('AxTable', 'LonelyTable', table('LonelyTable', ['Id']));

  std(
    'AxDataEntityView',
    'CustomerV2Entity',
    entity(
      'CustomerV2Entity',
      { name: 'CustTable', table: 'CustTable', joined: [{ name: 'Party', table: 'PartyTable', joined: [{ name: 'Deep', table: 'PartyTable', readOnly: true }] }] },
      [['Account', 'CustTable', 'AccountNum'], ['Credit', 'CustTable', 'CreditMax'], ['PartyName', 'Party', 'Name']],
      { DataManagementEnabled: 'Yes', DataManagementStagingTable: 'CustomerV2Staging' }
    )
  );
  std(
    'AxDataEntityView',
    'CustomerEntity',
    entity('CustomerEntity', { name: 'CustTable', table: 'CustTable' }, [['Account', 'CustTable', 'AccountNum'], ['Credit', 'CustTable', 'CreditMax'], ['Memo', 'CustTable', 'Memo']], { IsObsolete: 'Yes' })
  );
  std('AxDataEntityView', 'CustomerLookupEntity', entity('CustomerLookupEntity', { name: 'CustTable', table: 'CustTable' }, [['Account', 'CustTable', 'AccountNum']], { IsReadOnly: 'Yes' }));
  // Joins the table without writing it, under another data source name.
  std(
    'AxDataEntityView',
    'OrderEntity',
    entity('OrderEntity', { name: 'OrderTable', table: 'OrderTable', joined: [{ name: 'InvoiceAccount', table: 'custtable', readOnly: true }] }, [['InvoiceCredit', 'InvoiceAccount', 'CreditMax']])
  );
  std('AxDataEntityView', 'SmallCustomerEntity', entity('SmallCustomerEntity', { name: 'CustTable', table: 'CustTable' }, [['Account', 'CustTable', 'AccountNum'], ['Limit', 'CustTable', 'CreditMax', 'No']]));
  // A standard extension brings the table to an entity that does not use it.
  std('AxDataEntityView', 'NoteEntity', entity('NoteEntity', { name: 'NoteTable', table: 'NoteTable' }, []));
  std('AxDataEntityViewExtension', 'NoteEntity.App', extension('NoteEntity.App', [{ name: 'Customer', table: 'CustTable', joined: [{ name: 'CustomerParty', table: 'PartyTable', readOnly: true }] }], [['NoteCredit', 'Customer', 'CreditMax']]));

  // One extension adds the data source, another maps a field through it.
  std('AxTable', 'SplitTable', table('SplitTable', ['Amount']));
  std('AxDataEntityViewExtension', 'NoteEntity.SplitSource', extension('NoteEntity.SplitSource', [{ name: 'SplitDs', table: 'SplitTable' }], []));
  std('AxDataEntityViewExtension', 'NoteEntity.SplitFields', extension('NoteEntity.SplitFields', [], [['SplitAmount', 'SplitDs', 'Amount']]));

  const custom = (type: string, name: string, xml: string) => stage(customDir, 'Contoso', type, name, xml);
  custom('AxDataEntityView', 'ContosoCustomerEntity', entity('ContosoCustomerEntity', { name: 'CustTable', table: 'CustTable' }, [['Account', 'CustTable', 'AccountNum']]));
  custom('AxDataEntityViewExtension', 'CustomerV2Entity.Contoso', extension('CustomerV2Entity.Contoso', [], [['ContosoRating', 'CustTable', 'ContosoRating']]));
  custom('AxDataEntityViewExtension', 'OrderEntity.Contoso', extension('OrderEntity.Contoso', [{ name: 'ContosoCustomer', table: 'CustTable' }], [['ContosoCredit', 'ContosoCustomer', 'CreditMax']]));

  custom('AxTable', 'ContosoTable', table('ContosoTable', ['Id']));
  custom('AxDataEntityViewExtension', 'SmallCustomerEntity.Contoso', extension('SmallCustomerEntity.Contoso', [], [['ContosoLimit', 'CustTable', 'CreditMax']]));

  standardDb = path.join(root, 'standard.db');
  db = openDb(standardDb);
  await buildIndex(db, standardDir, false);
}, 60_000);

afterAll(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('findEntitiesForTable', () => {
  it('lists the entities that write the table first, then the ones that only read it, obsolete ones last', () => {
    const result = ask('CUSTTABLE');
    expect(result.table).toBe('CustTable');
    expect(names(result)).toEqual(['CustomerV2Entity', 'SmallCustomerEntity', 'NoteEntity', 'CustomerLookupEntity', 'OrderEntity', 'CustomerEntity']);
    expect(row(result, 'CustomerV2Entity')).toMatchObject({
      publicEntityName: 'CustomerV2EntityPublic',
      label: 'CustomerV2Entity label',
      canWrite: true,
      isObsolete: false,
      dataManagementEnabled: true,
      stagingTable: 'CustomerV2Staging',
      dataSources: [{ name: 'CustTable', role: 'root', readOnly: false, mappedFields: 2 }],
    });
    expect(row(result, 'CustomerLookupEntity')).toMatchObject({ isReadOnly: true, canWrite: false });
    expect(row(result, 'CustomerEntity')).toMatchObject({ isObsolete: true, canWrite: true });
  });

  it('says that an entity only reads a table it joins read-only', () => {
    expect(row(ask('CustTable'), 'OrderEntity')).toMatchObject({ canWrite: false, dataSources: [{ name: 'InvoiceAccount', role: 'joined', readOnly: true, mappedFields: 1 }] });
  });

  it('counts one entity once when it reads the table through several data sources, at any depth', () => {
    const party = ask('PartyTable');
    expect(row(party, 'CustomerV2Entity')).toMatchObject({
      canWrite: true,
      dataSources: [{ name: 'Party', role: 'joined', readOnly: false, mappedFields: 1 }, { name: 'Deep', role: 'joined', readOnly: true, mappedFields: 0 }],
    });
    // A data source below one that an extension adds.
    expect(row(party, 'NoteEntity')).toMatchObject({ canWrite: false, dataSources: [], extensions: [{ extension: 'NoteEntity.App', dataSources: [{ name: 'CustomerParty', readOnly: true }] }] });
  });

  it('narrows to the entities that map a field, and to whether they can change it', () => {
    const result = ask('CustTable', { field: 'creditmax' });
    expect(names(result)).toEqual(['CustomerV2Entity', 'NoteEntity', 'SmallCustomerEntity', 'OrderEntity', 'CustomerEntity']);
    expect(row(result, 'CustomerV2Entity').fields).toEqual([{ name: 'Credit', dataSource: 'CustTable', allowEdit: true }]);
    // Writes the table, but not this field.
    expect(row(result, 'SmallCustomerEntity')).toMatchObject({ canWrite: false, fields: [{ name: 'Limit', allowEdit: false }] });
    expect(row(result, 'NoteEntity')).toMatchObject({ canWrite: true, fields: [], extensions: [{ fields: [{ name: 'NoteCredit', dataSource: 'Customer' }] }] });
  });

  it('counts all entities when the list is cut', () => {
    const result = ask('CustTable', { limit: 2 });
    expect(result.entities).toHaveLength(2);
    expect(result.entityCount).toBe(6);
  });

  it('tells a table without entities, a field that does not exist and an unknown table apart', () => {
    expect(ask('LonelyTable')).toMatchObject({ entityCount: 0, notes: [expect.stringContaining('No indexed entity has LonelyTable')] });
    expect(ask('CustTable', { field: 'Memos' }).notes).toEqual(['CustTable has no field Memos in this index.']);
    expect(ask('PersonTable').notes.join(' ')).toContain('PersonTable extends PartyTable');
    expect(ask('PersonTable', { field: 'Name' }).notes[0]).toContain('No indexed entity maps PersonTable.Name');
    expect(findEntitiesForTable(db, 'CustTabel')).toEqual({ error: expect.stringContaining('Did you mean: CustTable') });
  });

  it('finds a field that one extension maps through a data source of another', () => {
    const field = ask('SplitTable', { field: 'Amount' });
    expect(row(field, 'NoteEntity')).toMatchObject({
      canWrite: true,
      extensions: [
        { extension: 'NoteEntity.SplitFields', dataSources: [], fields: [{ name: 'SplitAmount', dataSource: 'SplitDs' }] },
        { extension: 'NoteEntity.SplitSource', dataSources: [{ name: 'SplitDs' }], fields: [] },
      ],
    });
    expect(row(ask('SplitTable'), 'NoteEntity').extensions).toHaveLength(2);
  });

  it('does not call an entity writable when its file could not be read again', () => {
    db.exec('BEGIN');
    try {
      db.exec(`DELETE FROM ax_properties WHERE key IN ('isObsolete', 'readOnlyDataSources') AND object_id IN (SELECT id FROM ax_objects WHERE name IN ('OrderEntity', 'NoteEntity.App'))`);
      const result = ask('CustTable');
      expect(row(result, 'OrderEntity').canWrite).toBeNull();
      expect(row(result, 'NoteEntity').canWrite).toBeNull();
      expect(row(result, 'CustomerV2Entity').canWrite).toBe(true);
      expect(result.notes).toEqual([expect.stringContaining('OrderEntity, NoteEntity.App: the file could not be read again')]);
    } finally {
      db.exec('ROLLBACK');
    }
  });

  it('re-reads the entities of an older index once, and says so until then', async () => {
    const file = path.join(root, 'old.db');
    const old = openDb(file);
    try {
      await buildIndex(old, standardDir, false);
      old.exec(`DELETE FROM ax_meta WHERE key = '${META_KEYS.entitiesVersion}'; DELETE FROM ax_properties WHERE key IN ('readOnlyDataSources', 'isObsolete')`);
      const before = ask('CustTable', {}, old);
      expect(before.notes.join(' ')).toContain('Run the index command again');
      expect(row(before, 'OrderEntity').canWrite).toBeNull();
      expect(row(before, 'CustomerLookupEntity').canWrite).toBe(false);
      await buildIndex(old, standardDir, false);
      expect(getMeta(old, META_KEYS.entitiesVersion)).toBe('1');
      expect(ask('CustTable', {}, old)).toEqual(ask('CustTable'));
    } finally {
      old.close();
    }
  });
});

describe('find_entities_for_table through the gateway', () => {
  const workspace: GatewayWorkspaceConfig = { workspaceDir: '', customMetadataDir: '', targetProject: '', targetPackage: '', targetModel: '', targetSolution: '', writableModels: [] };
  const payload = (result: { content: unknown[] }) => JSON.parse((result.content[0] as { text: string }).text) as EntitiesForTable;
  const upstreamOf = (callTool: UpstreamPort['callTool']): UpstreamPort => ({ configured: true, isAvailable: () => true, listTools: async () => [], serverVersion: '1.0.0', callTool });
  let index: LocalIndex;

  beforeAll(async () => {
    index = await openLocalIndex({ customDir, dbPath: path.join(root, 'custom.db'), ttlMs: 60_000, debounceMs: 50 });
    await index.ensureFresh();
  }, 60_000);
  afterAll(() => index.close());

  const contextOf = (extra: Partial<RouteContext>): RouteContext =>
    ({ localIndex: index, local: captureLocalTools(index.db, index, workspace), privatePrefixes: [], skewedTools: new Set(), ...extra }) as RouteContext;
  const hosted = upstreamOf(async (_name, args) => ({ content: [{ type: 'text', text: JSON.stringify(ask(String(args.table), args as EntitiesForTableOptions)) }] }));
  const call = async (args: Record<string, unknown>, ctx: RouteContext) => payload(await executeToolCall('find_entities_for_table', args, ctx));

  const expectCustom = (result: EntitiesForTable) => {
    expect(result.entityCount).toBe(7);
    expect(names(result)).toContain('ContosoCustomerEntity');
    expect(row(result, 'CustomerV2Entity').extensions).toMatchObject([{ extension: 'CustomerV2Entity.Contoso', mappedFields: 1 }]);
    // The custom extension joins the table a second time, and writes it.
    expect(row(result, 'OrderEntity')).toMatchObject({ canWrite: true, extensions: [{ extension: 'OrderEntity.Contoso', dataSources: [{ name: 'ContosoCustomer', readOnly: false }] }] });
  };

  it('reads both layers at once with a standard index, and sends nothing upstream', async () => {
    const layered = openLayeredIndex(standardDb, index.attachUri);
    try {
      const upstream = upstreamOf(async () => { throw new Error('must not be called'); });
      const ctx = contextOf({ upstream, layered: captureLocalTools(layered.db, index, workspace) });
      expectCustom(await call({ table: 'CustTable' }, ctx));
      const rating = await call({ table: 'CustTable', field: 'ContosoRating' }, ctx);
      expect(rating.entities).toMatchObject([{ entity: 'CustomerV2Entity', canWrite: true, extensions: [{ fields: [{ name: 'ContosoRating' }] }] }]);
    } finally {
      layered.close();
    }
  });

  it('adds the custom entities and extensions to the hosted answer', async () => {
    const result = await call({ table: 'CustTable' }, contextOf({ upstream: hosted }));
    expectCustom(result);
    expect(row(result, 'ContosoCustomerEntity')).toMatchObject({ source: 'local' });
    expect(row(result, 'CustomerV2Entity')).toMatchObject({ source: 'hosted', extensions: [{ source: 'local' }] });
    // A short list keeps the custom rows.
    expect(names(await call({ table: 'CustTable', limit: 1 }, contextOf({ upstream: hosted })))).toEqual(['ContosoCustomerEntity']);
    expect((await call({ table: 'PartyTable' }, contextOf({ upstream: hosted }))).entities.every((r) => (r as { source?: string }).source === 'hosted')).toBe(true);
  });

  it('joins an extension to its entity before the list is cut', async () => {
    // The hosted list cut at 3 leaves out entities that custom extensions belong to, which then counted twice.
    const one = await call({ table: 'CustTable', limit: 3 }, contextOf({ upstream: hosted }));
    expect(one.entityCount).toBe(7);
    expect(one.entities).toHaveLength(3);
    const all = await call({ table: 'CustTable' }, contextOf({ upstream: hosted }));
    expect(names(all).filter((name) => name === 'OrderEntity')).toHaveLength(1);
    expect(names(one)).toEqual(['CustomerV2Entity', 'SmallCustomerEntity', 'ContosoCustomerEntity']);
  });

  it('gives the same canWrite for a field with a hosted server as with a standard index', async () => {
    const layered = openLayeredIndex(standardDb, index.attachUri);
    try {
      const both = contextOf({ upstream: hosted, layered: captureLocalTools(layered.db, index, workspace) });
      for (const field of ['CreditMax', 'AccountNum', 'Memo']) {
        const writes = (result: EntitiesForTable) => Object.fromEntries(result.entities.map((r) => [r.entity, r.canWrite]));
        const merged = await call({ table: 'CustTable', field }, contextOf({ upstream: hosted }));
        expect(writes(merged)).toEqual(writes(await call({ table: 'CustTable', field }, both)));
      }
      // A second, editable mapping of a field the standard entity shows read-only; a data source that does not map it.
      const credit = await call({ table: 'CustTable', field: 'CreditMax' }, contextOf({ upstream: hosted }));
      expect(row(credit, 'SmallCustomerEntity').canWrite).toBe(true);
      expect(row(await call({ table: 'CustTable', field: 'Memo' }, contextOf({ upstream: hosted })), 'CustomerEntity').canWrite).toBe(true);
    } finally {
      layered.close();
    }
  });

  it('drops a hosted entity that a custom one of the same name replaces', async () => {
    const replaced = (over: string) => upstreamOf(async (_name, args) => {
      const answer = ask(String(args.table), args as EntitiesForTableOptions);
      return { content: [{ type: 'text', text: JSON.stringify({ ...answer, entityCount: answer.entityCount + 1, entities: [...answer.entities, { ...answer.entities[0], entity: over }] }) }] };
    });
    // The custom index has this entity, over CustTable only.
    const result = await call({ table: 'PartyTable' }, contextOf({ upstream: replaced('ContosoCustomerEntity') }));
    expect(names(result)).not.toContain('ContosoCustomerEntity');
    expect(result.entityCount).toBe(ask('PartyTable').entityCount);
    expect((await call({ table: 'PartyTable' }, contextOf({ upstream: replaced('OtherEntity') }))).entityCount).toBe(result.entityCount + 1);
  });

  it('says so when the hosted list was too long to join completely', async () => {
    const long = upstreamOf(async (_name, args) => ({ content: [{ type: 'text', text: JSON.stringify({ ...ask(String(args.table), args as EntitiesForTableOptions), entityCount: 201 }) }] }));
    expect((await call({ table: 'CustTable' }, contextOf({ upstream: long }))).notes.join(' ')).toContain('entityCount can count an entity twice');
    expect((await call({ table: 'CustTable' }, contextOf({ upstream: hosted }))).notes).toEqual([]);
  });

  it('says that a custom table has no entities when the hosted server does not know it', async () => {
    const upstream = upstreamOf(async () => ({ content: [{ type: 'text', text: 'Table ContosoTable not found.' }] }));
    const result = await call({ table: 'ContosoTable' }, contextOf({ upstream }));
    expect(result).toMatchObject({ table: 'ContosoTable', entityCount: 0, notes: [expect.stringContaining('No indexed entity')] });
    const neither = await executeToolCall('find_entities_for_table', { table: 'NoSuchTable' }, contextOf({ upstream }));
    expect(neither.content).toEqual([{ type: 'text', text: 'Table ContosoTable not found.' }]);
  });

  it('says so when the standard index is from before joined data sources were read', async () => {
    const old = path.join(root, 'no-relations.db');
    db.exec(`VACUUM INTO '${old.replace(/'/g, "''")}'`);
    const writable = openDb(old);
    writable.exec(`DROP TABLE ax_relations; DELETE FROM ax_meta WHERE key = '${META_KEYS.relationsVersion}'`);
    writable.close();
    const layered = openLayeredIndex(old, index.attachUri);
    try {
      expect(ask('CustTable', {}, layered.db).notes.join(' ')).toContain('Joined data sources can be missing');
    } finally {
      layered.close();
    }
  });

  it('keeps the custom answer when the hosted server fails or lacks the tool', async () => {
    for (const upstream of [
      upstreamOf(async () => { throw new Error('connection refused'); }),
      upstreamOf(async () => ({ content: [{ type: 'text', text: 'Tool find_entities_for_table not found' }], isError: true })),
    ]) {
      const result = await executeToolCall('find_entities_for_table', { table: 'CustTable' }, contextOf({ upstream }));
      expect(names(payload(result))).toEqual(['ContosoCustomerEntity', 'OrderEntity', 'CustomerV2Entity', 'SmallCustomerEntity']);
      expect(warningsOf(result)).toHaveLength(1);
    }
  });
});
