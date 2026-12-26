import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getMeta, META_KEYS, openDb, RELATIONS_VERSION, type Database } from '../src/indexer/db.js';
import { buildIndex } from '../src/indexer/buildIndex.js';
import { parseAxDataEntityJoins, parseAxDataEntityRelations, parseAxTable } from '../src/indexer/parser.js';
import {
  getEntityRelationships,
  relationsStatus,
  entitySemanticSections,
  resolveBusinessTerm,
  type EntityRelationshipsResult,
} from '../src/indexer/semantic.js';
import { registerSemanticTools } from '../src/tools/semantic.js';
import { registerMetadataTools } from '../src/tools/metadata.js';
import { registerEntityTools } from '../src/tools/entities.js';
import { searchSymbols } from '../src/indexer/db.js';
import { curatedGlossary, glossaryHealth, matchGlossary, searchGlossary, type GlossaryEntry } from '../src/indexer/glossary.js';
import { explainSearchHits } from '../src/tools/impact.js';
import { findQueryPatternsDir, loadQueryPatterns, parseQueryPattern } from '../src/knowledge/queryPatterns.js';
import { getQueryPatterns, type QueryPatternsResult } from '../src/indexer/queryPatterns.js';
import { findKnowledgeDir } from '../src/tools/knowledge.js';
import { odataImport, parseODataMetadata, publishODataMetadata } from '../src/indexer/odataMetadata.js';
import { indexODataMetadataCommand } from '../src/cli/index-odata-metadata-command.js';
import { fakeToolServer, type ToolResult } from './helpers/toolHarness.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const NS = 'xmlns:i="http://www.w3.org/2001/XMLSchema-instance"';

const field = (name: string, label = '') =>
  `<AxTableField i:type="AxTableFieldString"><Name>${name}</Name>${label ? `<Label>${label}</Label>` : ''}</AxTableField>`;

const tableRelation = (name: string, related: string, type: string, card: string, relCard: string, pairs: [string, string][]) => `
  <AxTableRelation>
    <Name>${name}</Name>
    <Cardinality>${card}</Cardinality>
    <RelatedTable>${related}</RelatedTable>
    <RelatedTableCardinality>${relCard}</RelatedTableCardinality>
    <RelationshipType>${type}</RelationshipType>
    <Constraints>
      ${pairs
        .map(
          ([f, r]) =>
            `<AxTableRelationConstraint xmlns="" i:type="AxTableRelationConstraintField"><Name>${f}</Name><Field>${f}</Field><RelatedField>${r}</RelatedField></AxTableRelationConstraint>`
        )
        .join('')}
    </Constraints>
  </AxTableRelation>`;

const table = (name: string, label: string, fields: string[], relations: string[] = [], extra = '') =>
  `<AxTable ${NS}><Name>${name}</Name><Label>${label}</Label>${extra}<Fields>${fields.join('')}</Fields><Relations>${relations.join('')}</Relations></AxTable>`;

const entityField = (name: string, ds: string, df: string) =>
  `<AxDataEntityViewField i:type="AxDataEntityViewMappedField"><Name>${name}</Name><DataField>${df}</DataField><DataSource>${ds}</DataSource></AxDataEntityViewField>`;

const entity = (opts: {
  name: string;
  label: string;
  publicName: string;
  collection: string;
  root: string;
  fields: string[];
  relations?: string;
  embedded?: string;
}) => `<AxDataEntityView ${NS}>
  <Name>${opts.name}</Name>
  <Label>${opts.label}</Label>
  <IsPublic>Yes</IsPublic>
  <PublicEntityName>${opts.publicName}</PublicEntityName>
  <PublicCollectionName>${opts.collection}</PublicCollectionName>
  <Fields>${opts.fields.join('')}</Fields>
  <Relations>${opts.relations ?? ''}</Relations>
  <ViewMetadata>
    <Name>Metadata</Name>
    <DataSources>
      <AxQuerySimpleRootDataSource>
        <Name>${opts.root}</Name>
        <Table>${opts.root}</Table>
        <DataSources>${opts.embedded ?? ''}</DataSources>
      </AxQuerySimpleRootDataSource>
    </DataSources>
  </ViewMetadata>
</AxDataEntityView>`;

let root: string;
let db: Database;

function stage(type: string, name: string, xml: string) {
  const dir = path.join(root, 'AppPkg', 'AppModel', type);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.xml`), xml);
}

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(testDir, '.tmp-semantic-'));

  const labelDir = path.join(root, 'AppPkg', 'AppModel', 'AxLabelFile', 'LabelResources', 'en-US');
  fs.mkdirSync(labelDir, { recursive: true });
  fs.writeFileSync(
    path.join(labelDir, 'Sem.en-US.label.txt'),
    [
      'Customers=Customers',
      'CustomersV3=Customers V3',
      'CustAccount=Customer account',
      'SalesOrders=Sales orders',
      'SalesLines=Sales order lines',
      'Parties=Global address book',
      'CustGroups=Customer groups',
      'CustomerType=Customer',
      'Organization=Organization',
      'OpenOrder=Open order',
    ].join('\n') + '\n'
  );

  stage('AxTable', 'DirPartyTable', table('DirPartyTable', '@Sem:Parties', [field('Name')]));
  stage(
    'AxTable',
    'CustTable',
    table('CustTable', '@Sem:Customers', [field('AccountNum', '@Sem:CustAccount'), field('Party'), field('CustGroup')], [
      tableRelation('DirPartyTable_FK', 'DirPartyTable', 'Association', 'ZeroMore', 'ExactlyOne', [['Party', 'RecId']]),
    ])
  );
  stage('AxTable', 'MyCustGroup', table('MyCustGroup', '@Sem:CustGroups', [field('GroupId')]));
  // A table extension adds a relation to the customer table.
  stage(
    'AxTableExtension',
    'CustTable.MyExt',
    `<AxTableExtension ${NS}><Name>CustTable.MyExt</Name><Fields /><Relations>${tableRelation('MyCustGroup', 'MyCustGroup', 'Association', 'ZeroMore', 'ZeroOne', [['CustGroup', 'GroupId']])}</Relations></AxTableExtension>`
  );
  stage(
    'AxTable',
    'SalesTable',
    table('SalesTable', '@Sem:SalesOrders', [field('SalesId'), field('CustAccount', '@Sem:CustAccount'), field('SalesStatus')], [
      tableRelation('CustTable', 'CustTable', 'Association', 'ZeroMore', 'ExactlyOne', [['CustAccount', 'AccountNum']]),
    ])
  );
  stage(
    'AxTable',
    'SalesLine',
    table('SalesLine', '@Sem:SalesLines', [field('SalesId'), field('ItemId')], [
      tableRelation('SalesTable', 'SalesTable', 'Composition', 'ZeroMore', 'ExactlyOne', [['SalesId', 'SalesId']]),
    ])
  );
  stage('AxEnum', 'SalesStatus', `<AxEnum ${NS}><Name>SalesStatus</Name><EnumValues><AxEnumValue><Name>Backorder</Name><Label>@Sem:OpenOrder</Label><Value>1</Value></AxEnumValue><AxEnumValue><Name>Delivered</Name><Value>2</Value></AxEnumValue></EnumValues></AxEnum>`);
  stage('AxEnum', 'CustVendorType', `<AxEnum ${NS}><Name>CustVendorType</Name><EnumValues><AxEnumValue><Name>Customer</Name><Label>@Sem:CustomerType</Label><Value>0</Value></AxEnumValue><AxEnumValue><Name>Vendor</Name><Value>1</Value></AxEnumValue></EnumValues></AxEnum>`);

  stage(
    'AxDataEntityView',
    'CustCustomerV3Entity',
    entity({
      name: 'CustCustomerV3Entity',
      label: '@Sem:CustomersV3',
      publicName: 'CustomerV3',
      collection: 'CustomersV3',
      root: 'CustTable',
      fields: [entityField('CustomerAccount', 'CustTable', 'AccountNum'), entityField('CustomerGroupId', 'CustTable', 'CustGroup'), entityField('PartyName', 'DirPartyTable', 'Name')],
      embedded: `<AxQuerySimpleEmbeddedDataSource>
        <Name>DirPartyTable</Name>
        <Table>DirPartyTable</Table>
        <JoinMode>OuterJoin</JoinMode>
        <Relations>
          <AxQuerySimpleDataSourceRelation>
            <Name>QueryDataSourceRelation1</Name>
            <JoinDataSource>CustTable</JoinDataSource>
            <JoinRelationName>DirPartyTable_FK</JoinRelationName>
          </AxQuerySimpleDataSourceRelation>
        </Relations>
      </AxQuerySimpleEmbeddedDataSource>`,
    })
  );
  stage(
    'AxDataEntityView',
    'SalesOrderHeaderV2Entity',
    entity({
      name: 'SalesOrderHeaderV2Entity',
      label: '@Sem:SalesOrders',
      publicName: 'SalesOrderHeaderV2',
      collection: 'SalesOrderHeadersV2',
      root: 'SalesTable',
      fields: [entityField('SalesOrderNumber', 'SalesTable', 'SalesId'), entityField('OrderingCustomerAccountNumber', 'SalesTable', 'CustAccount')],
    })
  );
  stage(
    'AxDataEntityView',
    'SalesOrderLineV2Entity',
    entity({
      name: 'SalesOrderLineV2Entity',
      label: '@Sem:SalesLines',
      publicName: 'SalesOrderLineV2',
      collection: 'SalesOrderLinesV2',
      root: 'SalesLine',
      fields: [entityField('SalesOrderNumber', 'SalesLine', 'SalesId'), entityField('ItemNumber', 'SalesLine', 'ItemId')],
      relations: `<AxDataEntityViewRelation>
        <Name>SalesOrderHeader</Name>
        <Cardinality>ZeroMore</Cardinality>
        <RelatedDataEntity>SalesOrderHeaderV2Entity</RelatedDataEntity>
        <RelatedDataEntityCardinality>ExactlyOne</RelatedDataEntityCardinality>
        <RelatedDataEntityRole>SalesOrderHeader</RelatedDataEntityRole>
        <RelationshipType>Composition</RelationshipType>
        <Role>SalesOrderLines</Role>
        <Constraints>
          <AxDataEntityViewRelationConstraint xmlns="" i:type="AxDataEntityViewRelationConstraintField">
            <Name>SalesOrderNumber</Name>
            <Field>SalesOrderNumber</Field>
            <RelatedField>SalesOrderNumber</RelatedField>
          </AxDataEntityViewRelationConstraint>
        </Constraints>
      </AxDataEntityViewRelation>`,
    })
  );
  stage(
    'AxDataEntityView',
    'MyCustGroupEntity',
    entity({
      name: 'MyCustGroupEntity',
      label: '@Sem:CustGroups',
      publicName: 'MyCustomerGroup',
      collection: 'MyCustomerGroups',
      root: 'MyCustGroup',
      fields: [entityField('GroupId', 'MyCustGroup', 'GroupId')],
    })
  );

  db = openDb(':memory:');
  await buildIndex(db, root, true);
});

afterAll(() => {
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const ok = (result: ReturnType<typeof getEntityRelationships>): EntityRelationshipsResult => {
  if ('error' in result) throw new Error(result.error);
  return result;
};

describe('relation parsing', () => {
  it('reads table relations with field and fixed constraints', () => {
    const xml = `<AxTable ${NS}><Name>T</Name><Relations><AxTableRelation><Name>R</Name><RelatedTable>U</RelatedTable><RelationshipType>Association</RelationshipType>
      <Constraints>
        <AxTableRelationConstraint xmlns="" i:type="AxTableRelationConstraintField"><Name>A</Name><Field>A</Field><RelatedField>B</RelatedField></AxTableRelationConstraint>
        <AxTableRelationConstraint xmlns="" i:type="AxTableRelationConstraintRelatedFixed"><Name>K</Name><RelatedField>Kind</RelatedField><Value>2</Value></AxTableRelationConstraint>
      </Constraints></AxTableRelation></Relations></AxTable>`;
    expect(parseAxTable(xml).relations).toEqual([
      {
        name: 'R',
        related: 'U',
        cardinality: '',
        relatedCardinality: '',
        relationshipType: 'Association',
        role: '',
        relatedRole: '',
        constraints: [
          { kind: 'field', field: 'A', relatedField: 'B', value: '' },
          { kind: 'relatedFixed', field: '', relatedField: 'Kind', value: '2' },
        ],
      },
    ]);
  });

  it('reads entity relations and the joins of nested data sources', () => {
    const xml = fs.readFileSync(path.join(root, 'AppPkg', 'AppModel', 'AxDataEntityView', 'CustCustomerV3Entity.xml'), 'utf8');
    expect(parseAxDataEntityRelations(xml)).toEqual([]);
    expect(parseAxDataEntityJoins(xml)).toEqual([
      {
        parentDataSource: 'CustTable',
        parentTable: 'CustTable',
        dataSource: 'DirPartyTable',
        table: 'DirPartyTable',
        joinMode: 'OuterJoin',
        relationName: 'DirPartyTable_FK',
        constraints: [],
      },
    ]);
  });
});

describe('relation extraction', () => {
  it('stores relations under the base object, extensions included, and records the version', () => {
    const rows = db
      .prepare(`SELECT kind, owner, name, related FROM ax_relations ORDER BY kind, owner, name`)
      .all() as { kind: string; owner: string; name: string; related: string }[];
    expect(rows).toEqual([
      { kind: 'datasource', owner: 'CustCustomerV3Entity', name: 'DirPartyTable', related: 'DirPartyTable' },
      { kind: 'entity', owner: 'SalesOrderLineV2Entity', name: 'SalesOrderHeader', related: 'SalesOrderHeaderV2Entity' },
      { kind: 'table', owner: 'CustTable', name: 'DirPartyTable_FK', related: 'DirPartyTable' },
      { kind: 'table', owner: 'CustTable', name: 'MyCustGroup', related: 'MyCustGroup' },
      { kind: 'table', owner: 'SalesLine', name: 'SalesTable', related: 'SalesTable' },
      { kind: 'table', owner: 'SalesTable', name: 'CustTable', related: 'CustTable' },
    ]);
    expect(getMeta(db, META_KEYS.relationsVersion)).toBe(String(RELATIONS_VERSION));
    expect(relationsStatus(db)).toEqual({ available: true, note: null });
  });

  it('re-reads unchanged tables once when the index predates relation extraction', async () => {
    db.exec(`DELETE FROM ax_relations`);
    db.prepare(`DELETE FROM ax_meta WHERE key = ?`).run(META_KEYS.relationsVersion);
    expect(relationsStatus(db).note).toMatch(/index command again/);

    const stats = await buildIndex(db, root, false);
    expect(stats.updated).toBeGreaterThanOrEqual(9);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM ax_relations`).get() as { n: number }).n).toBe(6);

    // Once recorded, the next incremental run skips them again.
    const again = await buildIndex(db, root, false);
    expect(again.updated).toBe(0);
  });
});

describe('get_entity_relationships', () => {
  it('finds the header of a lines entity from its declared relation', () => {
    const result = ok(getEntityRelationships(db, 'SalesOrderLineV2Entity'));
    const header = result.relationships.find((r) => r.toEntity === 'SalesOrderHeaderV2Entity');
    expect(header).toMatchObject({
      kind: 'lines-header',
      source: 'entity-relation',
      direction: 'outgoing',
      relation: 'SalesOrderHeader',
      toPublicEntityName: 'SalesOrderHeaderV2',
      joinFields: [{ field: 'SalesOrderNumber', relatedField: 'SalesOrderNumber' }],
    });
    // The table relation SalesLine -> SalesTable links the same pair, so it is not listed again.
    expect(result.relationships.filter((r) => r.toEntity === 'SalesOrderHeaderV2Entity')).toHaveLength(1);
  });

  it('finds the lines of a header entity and its customer lookup, mapping table fields to entity fields', () => {
    const result = ok(getEntityRelationships(db, 'SalesOrderHeadersV2'));
    expect(result.entity.name).toBe('SalesOrderHeaderV2Entity');
    expect(result.relationships[0]).toMatchObject({
      kind: 'header-lines',
      toEntity: 'SalesOrderLineV2Entity',
      direction: 'incoming',
      joinFields: [{ field: 'SalesOrderNumber', relatedField: 'SalesOrderNumber' }],
    });
    expect(result.relationships.find((r) => r.toEntity === 'CustCustomerV3Entity')).toMatchObject({
      kind: 'lookup',
      source: 'table-relation',
      relation: 'SalesTable.CustTable',
      toTable: 'CustTable',
      joinFields: [
        { field: 'OrderingCustomerAccountNumber', relatedField: 'CustomerAccount', tableField: 'CustAccount', relatedTableField: 'AccountNum' },
      ],
    });
  });

  it('includes relations added by table extensions and reports tables without an entity', () => {
    const result = ok(getEntityRelationships(db, 'CustCustomerV3Entity'));
    expect(result.relationships.find((r) => r.toTable === 'MyCustGroup')).toMatchObject({
      kind: 'lookup',
      toEntity: 'MyCustGroupEntity',
      joinFields: [{ field: 'CustomerGroupId', relatedField: 'GroupId' }],
    });
    expect(result.relationships.find((r) => r.toTable === 'DirPartyTable')).toMatchObject({ toEntity: null });
    // Incoming lookups (sales orders referencing customers) only on request.
    expect(result.relationships.some((r) => r.toEntity === 'SalesOrderHeaderV2Entity')).toBe(false);
    const withIncoming = ok(getEntityRelationships(db, 'CustCustomerV3Entity', { includeIncoming: true }));
    expect(withIncoming.relationships.find((r) => r.toEntity === 'SalesOrderHeaderV2Entity')).toMatchObject({
      kind: 'referenced-by',
      direction: 'incoming',
      joinFields: [{ field: 'CustomerAccount', relatedField: 'OrderingCustomerAccountNumber' }],
    });
  });

  it('resolves data source joins through the table relation they name', () => {
    const result = ok(getEntityRelationships(db, 'CustCustomerV3Entity'));
    expect(result.dataSources).toEqual([
      {
        dataSource: 'DirPartyTable',
        table: 'DirPartyTable',
        parentDataSource: 'CustTable',
        parentTable: 'CustTable',
        joinMode: 'OuterJoin',
        relationName: 'DirPartyTable_FK',
        joinFields: [{ parentField: 'Party', field: 'RecId' }],
      },
    ]);
  });

  it('follows more hops with depth', () => {
    const result = ok(getEntityRelationships(db, 'SalesOrderLineV2Entity', { depth: 2 }));
    expect(result.relationships.some((r) => r.depth === 2 && r.from === 'SalesOrderHeaderV2Entity' && r.toEntity === 'CustCustomerV3Entity')).toBe(true);
    const limited = ok(getEntityRelationships(db, 'SalesOrderLineV2Entity', { depth: 3, limit: 1 }));
    expect(limited.relationships).toHaveLength(1);
    expect(limited.truncated).toBe(true);
  });

  it('reports an unknown entity with suggestions instead of guessing', () => {
    const result = getEntityRelationships(db, 'SalesOrderLineEntity');
    expect(result).toHaveProperty('error');
    expect((result as { error: string }).error).toContain('SalesOrderLineV2Entity');
  });
});

describe('resolve_business_term', () => {
  it("resolves 'customer' to the customer entities, public ones over the customer table first", () => {
    const result = resolveBusinessTerm(db, 'customer');
    expect(result.entities[0]).toMatchObject({ name: 'CustCustomerV3Entity', confidence: 'high' });
    expect(result.entities[0].matchedBy.map((m) => m.source)).toEqual(expect.arrayContaining(['backing-table']));
    expect(result.tables[0]).toMatchObject({ name: 'CustTable', label: 'Customers', entities: ['CustCustomerV3Entity'] });
    expect(result.fields).toEqual(
      expect.arrayContaining([expect.objectContaining({ object: 'CustTable', field: 'AccountNum', label: 'Customer account' })])
    );
    expect(result.enums).toEqual(expect.arrayContaining([expect.objectContaining({ enum: 'CustVendorType', value: 'Customer' })]));
  });

  it("resolves 'sales order' to the header before the lines", () => {
    const result = resolveBusinessTerm(db, 'sales orders');
    expect(result.entities.map((e) => e.name).slice(0, 2)).toEqual(['SalesOrderHeaderV2Entity', 'SalesOrderLineV2Entity']);
    expect(result.entities[0].confidence).toBe('high');
  });

  it('matches public names when no label does', () => {
    const result = resolveBusinessTerm(db, 'MyCustomerGroup');
    expect(result.entities[0]).toMatchObject({ name: 'MyCustGroupEntity' });
    expect(result.entities[0].matchedBy[0].source).toBe('public-name');
  });

  it('says so when nothing matches', () => {
    const result = resolveBusinessTerm(db, 'spaceship');
    expect(result.entities).toEqual([]);
    expect(result.notes.join(' ')).toMatch(/Nothing in the index matches/);
  });
});

describe('curated glossary', () => {
  it('is valid, and no term or synonym belongs to two entries', () => {
    const glossary = curatedGlossary();
    expect(glossary.length).toBeGreaterThan(30);
    const owners = new Map<string, string>();
    for (const entry of glossary) {
      for (const name of [entry.term, ...(entry.synonyms ?? [])]) {
        const key = name.toLowerCase();
        expect(owners.get(key), `'${name}' is in '${owners.get(key)}' and '${entry.term}'`).toBeUndefined();
        owners.set(key, entry.term);
      }
    }
  });

  it('matches terms and synonyms in either number, and short synonyms only exactly', () => {
    expect(matchGlossary('suppliers')[0]).toMatchObject({ score: 1, matched: 'supplier', entry: { term: 'vendor' } });
    expect(matchGlossary('open PO')[0]).toMatchObject({ score: 1, entry: { term: 'open purchase order' } });
    expect(matchGlossary('customer').map((m) => m.entry.term)).not.toContain('transfer order');
    const partial = matchGlossary('customer group report').find((m) => m.entry.term === 'customer group');
    expect(partial?.score).toBeLessThanOrEqual(0.5);
  });
});

describe('resolve_business_term with the glossary', () => {
  it("resolves 'open sales order', which no label covers, through the glossary", () => {
    const result = resolveBusinessTerm(db, 'open sales order');
    expect(result.glossary[0]).toMatchObject({ term: 'open sales order', score: 1 });
    expect(result.glossary[0].note).toMatch(/Backorder/);
    expect(result.tables[0]).toMatchObject({ name: 'SalesTable', confidence: 'high' });
    expect(result.tables[0].matchedBy.map((m) => m.source)).toContain('glossary');
    expect(result.entities[0].name).toBe('SalesOrderHeaderV2Entity');
    expect(result.enums[0]).toMatchObject({ enum: 'SalesStatus', value: 'Backorder', label: 'Open order' });
    expect(result.fields).toEqual(expect.arrayContaining([expect.objectContaining({ object: 'SalesTable', field: 'SalesStatus' })]));
  });

  it("resolves a synonym ('debtor') to the customer objects", () => {
    const result = resolveBusinessTerm(db, 'debtor');
    expect(result.entities[0]).toMatchObject({ name: 'CustCustomerV3Entity', confidence: 'high' });
    expect(result.tables[0].name).toBe('CustTable');
    expect(result.notes.join(' ')).toMatch(/glossary/);
  });

  it('drops names the index does not hold, and entries with none left', () => {
    const glossary: GlossaryEntry[] = [
      { term: 'patron', description: 'test', tables: ['NoSuchTable', 'CustTable'] },
      { term: 'patron group', description: 'test', tables: ['NoSuchGroupTable'] },
    ];
    const result = resolveBusinessTerm(db, 'patron', { glossary });
    expect(result.glossary.map((g) => g.term)).toEqual(['patron']);
    expect(result.tables.map((t) => t.name)).toEqual(['CustTable']);
    expect(JSON.stringify(result)).not.toMatch(/NoSuch/);
    expect(glossaryHealth(db, glossary)).toEqual({
      entries: 2,
      grounded: 1,
      missing: ['patron: Table NoSuchTable', 'patron group: Table NoSuchGroupTable'],
    });
  });

  it('lists the curated references this index lacks', () => {
    const health = glossaryHealth(db);
    expect(health.missing).toContain('vendor: Table VendTable');
    expect(health.missing.some((m) => m.startsWith('customer:'))).toBe(false);
  });
});

describe('search_symbols glossary fallback', () => {
  it('returns the glossary objects when no name or member matches, and honours the type filter', () => {
    const rows = searchSymbols(db, 'debtor') as { name: string; type: string; glossaryTerm?: string }[];
    expect(rows.map((r) => `${r.type} ${r.name}`)).toEqual(['Table CustTable', 'DataEntity CustCustomerV3Entity']);
    expect(rows.every((r) => r.glossaryTerm === 'customer')).toBe(true);
    expect((searchSymbols(db, 'debtor', 'DataEntity') as { name: string }[]).map((r) => r.name)).toEqual(['CustCustomerV3Entity']);
    const [explained] = explainSearchHits('debtor', rows as { name: string; type: string; package: string }[]);
    expect(explained.match).toBe('glossary');
  });

  it('only falls back on an exact term, and never when a name matches', () => {
    expect(searchGlossary(db, 'debt')).toEqual([]);
    const rows = searchSymbols(db, 'CustTable') as { glossaryTerm?: string }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.some((r) => r.glossaryTerm)).toBe(false);
  });
});

describe('entity tools: relationships and businessTerms sections', () => {
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<ToolResult>>();
  beforeAll(() => {
    const server = fakeToolServer(handlers);
    registerMetadataTools(server, db);
    registerEntityTools(server, db);
  });

  it('builds both sections from relations, labels and the glossary', () => {
    const sections = entitySemanticSections(db, 'SalesOrderHeaderV2', { relationships: true, businessTerms: true })!;
    expect(sections.relationships!.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'header-lines', toEntity: 'SalesOrderLineV2Entity' }),
        expect.objectContaining({ kind: 'lookup', toEntity: 'CustCustomerV3Entity' }),
      ])
    );
    expect(sections.relationships!.items[0]).not.toHaveProperty('depth');
    const terms = sections.businessTerms!;
    expect(terms[0]).toEqual({ term: 'Sales orders', source: 'entity-label' });
    expect(terms.filter((t) => t.source === 'glossary').map((t) => t.term)).toEqual(['sales order', 'open sales order', 'return order']);
    expect(entitySemanticSections(db, 'Nope', { relationships: true })).toBeNull();
  });

  it('leaves both sections out by default and adds them on request', async () => {
    const plain = JSON.parse((await handlers.get('get_data_entity_details')!({ entityName: 'CustCustomerV3Entity', maxItems: 1000 })).content[0].text);
    expect(plain).not.toHaveProperty('relationships');
    expect(plain).not.toHaveProperty('businessTerms');
    const rich = JSON.parse(
      (await handlers.get('get_data_entity_details')!({ entityName: 'CustCustomerV3Entity', maxItems: 1000, includeRelationships: true, includeBusinessTerms: true })).content[0].text
    );
    expect(rich.relationships.items.length).toBeGreaterThan(0);
    expect(rich.businessTerms.map((t: { term: string }) => t.term)).toContain('customer');

    const readiness = JSON.parse(
      (await handlers.get('check_entity_odata_readiness')!({ entityName: 'SalesOrderLineV2Entity', includeRelationships: true, includeBusinessTerms: false })).content[0].text
    );
    expect(readiness.relationships.items).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'lines-header', source: 'entity-relation', toEntity: 'SalesOrderHeaderV2Entity' })])
    );
    expect(readiness).not.toHaveProperty('businessTerms');
    const bare = JSON.parse((await handlers.get('check_entity_odata_readiness')!({ entityName: 'SalesOrderLineV2Entity' })).content[0].text);
    expect(bare).not.toHaveProperty('relationships');
  });
});

describe('get_query_patterns', () => {
  const patterns = loadQueryPatterns(findQueryPatternsDir(findKnowledgeDir()));
  const run = (options: Parameters<typeof getQueryPatterns>[2]): QueryPatternsResult => {
    const result = getQueryPatterns(db, patterns, options);
    if ('error' in result) throw new Error(result.error);
    return result;
  };

  it('ships valid recipes, with one general recipe', () => {
    expect(patterns.length).toBeGreaterThanOrEqual(5);
    expect(patterns.filter((p) => p.general).map((p) => p.slug)).toEqual(['00-odata-basics']);
    expect(() => parseQueryPattern('bad', '# no header')).toThrow(/YAML header/);
    expect(() => parseQueryPattern('bad', '---\nchannels: [sql]\n---\n# x')).toThrow(/channels/);
  });

  it('finds the recipe of an entity by public name, with its objects checked against the index', () => {
    const result = run({ entity: 'SalesOrderHeadersV2' });
    expect(result.patterns[0]).toMatchObject({ slug: '20-sales-orders', score: 1, matchedBy: ['entity'] });
    expect(result.patterns[0].body).toMatch(/SalesStatus::Backorder/);
    expect(result.patterns[0].objects).toEqual(
      expect.arrayContaining([
        { type: 'DataEntity', name: 'SalesOrderHeaderV2Entity', inIndex: true },
        { type: 'Table', name: 'SalesTable', inIndex: true },
      ])
    );
    expect(result.seeAlso.map((p) => p.slug)).toEqual(['00-odata-basics']);
    expect(result.seeAlso[0]).not.toHaveProperty('body');
  });

  it('finds recipes by term, through the glossary, and flags names this index lacks', () => {
    expect(run({ term: 'open sales orders' }).patterns[0]).toMatchObject({ slug: '20-sales-orders', matchedBy: expect.arrayContaining(['term']) });
    expect(run({ term: 'debtor' }).patterns[0]).toMatchObject({ slug: '10-customers', matchedBy: ['glossary'] });
    const po = run({ term: 'open PO' });
    expect(po.patterns[0].slug).toBe('30-purchase-orders');
    expect(po.notes.join(' ')).toMatch(/30-purchase-orders: not in this index.*Table PurchTable/);
  });

  it('lists every recipe without arguments, reads one by slug, and rejects unknown names', () => {
    const all = run({});
    expect(all.patterns).toEqual([]);
    expect(all.seeAlso.length).toBe(patterns.length);
    expect(run({ slug: '00-odata-basics' }).patterns[0].body).toMatch(/cross-company=true/);
    expect(getQueryPatterns(db, patterns, { slug: 'nope' })).toHaveProperty('error');
    expect(getQueryPatterns(db, patterns, { entity: 'NoSuchEntity' })).toHaveProperty('error');
    expect(run({ term: 'spaceship' }).notes.join(' ')).toMatch(/No curated recipe/);
  });
});

const METADATA = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="Microsoft.Dynamics.DataEntities" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="SalesOrderLineV2">
        <Key><PropertyRef Name="dataAreaId" /><PropertyRef Name="SalesOrderNumber" /></Key>
        <Property Name="dataAreaId" Type="Edm.String" />
        <Property Name="SalesOrderNumber" Type="Edm.String" />
        <NavigationProperty Name="SalesOrderHeader" Type="Microsoft.Dynamics.DataEntities.SalesOrderHeaderV2" Partner="SalesOrderLines">
          <ReferentialConstraint Property="SalesOrderNumber" ReferencedProperty="SalesOrderNumber" />
        </NavigationProperty>
        <NavigationProperty Name="Product" Type="Microsoft.Dynamics.DataEntities.ReleasedProductV2" />
      </EntityType>
      <EntityType Name="SalesOrderHeaderV2">
        <Key><PropertyRef Name="dataAreaId" /><PropertyRef Name="SalesOrderNumber" /></Key>
        <Property Name="SalesOrderNumber" Type="Edm.String" />
        <NavigationProperty Name="SalesOrderLines" Type="Collection(Microsoft.Dynamics.DataEntities.SalesOrderLineV2)" Partner="SalesOrderHeader" />
      </EntityType>
      <EntityContainer Name="Container">
        <EntitySet Name="SalesOrderLinesV2" EntityType="Microsoft.Dynamics.DataEntities.SalesOrderLineV2" />
        <EntitySet Name="SalesOrderHeadersV2" EntityType="Microsoft.Dynamics.DataEntities.SalesOrderHeaderV2" />
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`;

describe('OData $metadata import', () => {
  it('parses entity types, sets, keys and navigation properties', () => {
    const types = parseODataMetadata(METADATA);
    expect(types.map((t) => [t.name, t.entitySet, t.keyFields])).toEqual([
      ['SalesOrderLineV2', 'SalesOrderLinesV2', ['dataAreaId', 'SalesOrderNumber']],
      ['SalesOrderHeaderV2', 'SalesOrderHeadersV2', ['dataAreaId', 'SalesOrderNumber']],
    ]);
    expect(types[1].navigation[0]).toMatchObject({ name: 'SalesOrderLines', targetType: 'SalesOrderLineV2', isCollection: true });
    expect(types[0].navigation[0].constraints).toEqual([{ property: 'SalesOrderNumber', referencedProperty: 'SalesOrderNumber' }]);
    expect(() => parseODataMetadata('<html />')).toThrow(/edmx/);
  });

  it('leaves get_entity_relationships unchanged without an import, and cross-checks with one', () => {
    const scratch = openDb(':memory:');
    try {
      expect(odataImport(scratch)).toBeNull();
    } finally {
      scratch.close();
    }
    expect(ok(getEntityRelationships(db, 'SalesOrderLineV2Entity'))).not.toHaveProperty('odata');

    publishODataMetadata(db, 'file:metadata.xml', METADATA, parseODataMetadata(METADATA));
    try {
      const result = ok(getEntityRelationships(db, 'SalesOrderLineV2Entity'));
      expect(result.odata).toMatchObject({ origin: 'file:metadata.xml', entityType: 'SalesOrderLineV2', entitySet: 'SalesOrderLinesV2', notInMetadata: [] });
      expect(result.odata!.navigation).toEqual([
        expect.objectContaining({ name: 'SalesOrderHeader', targetEntity: 'SalesOrderHeaderV2Entity', derived: true }),
        expect.objectContaining({ name: 'Product', targetEntity: null, derived: false }),
      ]);
      const missing = ok(getEntityRelationships(db, 'CustCustomerV3Entity'));
      expect(missing.odata!.entityType).toBeNull();
      expect(missing.notes.join(' ')).toMatch(/no entity type 'CustomerV3'/);
    } finally {
      db.exec('DELETE FROM ax_odata_navigation; DELETE FROM ax_odata_entity_types; DELETE FROM ax_odata_imports;');
    }
  });

  it('imports a file with the CLI command and replaces the previous import', async () => {
    const dir = fs.mkdtempSync(path.join(testDir, '.tmp-odata-'));
    try {
      const file = path.join(dir, 'metadata.xml');
      fs.writeFileSync(file, METADATA);
      const dbPath = path.join(dir, 'index.db');
      expect(await indexODataMetadataCommand({ file, dbPath })).toBe(0);
      expect(await indexODataMetadataCommand({ file, dbPath })).toBe(0);
      const stored = openDb(dbPath);
      try {
        expect(odataImport(stored)).toMatchObject({ origin: 'file:metadata.xml', entityTypes: 2, navigation: 3 });
      } finally {
        stored.close();
      }
      expect(await indexODataMetadataCommand({ dbPath })).toBe(1);
      fs.writeFileSync(file, '<nope/>');
      expect(await indexODataMetadataCommand({ file, dbPath })).toBe(1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('semantic tools', () => {
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<ToolResult>>();
  beforeAll(() => registerSemanticTools(fakeToolServer(handlers), db));

  it('returns JSON from both tools and an error for an unknown entity', async () => {
    const rel = await handlers.get('get_entity_relationships')!({ entity: 'SalesOrderLineV2Entity', depth: 1, includeIncoming: false, limit: 50, language: 'en-US' });
    expect(JSON.parse(rel.content[0].text).entity.name).toBe('SalesOrderLineV2Entity');
    const missing = await handlers.get('get_entity_relationships')!({ entity: 'Nope', depth: 1, includeIncoming: false, limit: 50, language: 'en-US' });
    expect(missing.isError).toBe(true);
    const term = await handlers.get('resolve_business_term')!({ term: 'customer', language: 'en-US', limit: 5 });
    expect(JSON.parse(term.content[0].text).entities[0].name).toBe('CustCustomerV3Entity');
  });

  it('degrades on an index without ax_relations', () => {
    const bare = openDb(':memory:');
    bare.exec('DROP TABLE ax_relations');
    expect(relationsStatus(bare).available).toBe(false);
    bare.close();
  });
});

describe("Tariq's priority business terms (C3)", () => {
  // Consultant and tester wording, each to the curated entry it must reach (lifecycle and scope included).
  const CASES: [string, string][] = [
    ['supplier', 'vendor'],
    ['client', 'customer'],
    ['item', 'released product'],
    ['customer invoice', 'customer invoice'],
    ['supplier bill', 'vendor invoice'],
    ['pending supplier bill', 'pending vendor invoice'],
    ['invoice without sales order', 'free text invoice'],
    ['purchase receipt', 'product receipt'],
    ['delivery note', 'packing slip'],
    ['stock balance', 'on-hand'],
    ['stock movement', 'inventory transaction'],
    ['accounting entry', 'general ledger entry'],
    ['cost centre', 'financial dimension'],
    ['department', 'financial dimension'],
    ['permissions', 'security role'],
    ['import template', 'data management project'],
  ];

  it.each(CASES)('%s means %s', (input, term) => {
    expect(matchGlossary(input)[0]?.entry.term).toBe(term);
  });
});

describe('resolve_business_term with a label that many other objects carry', () => {
  it('still finds the table and the field behind thousands of rows of other types', () => {
    const db = openDb(':memory:');
    try {
      db.exec('BEGIN');
      db.prepare(`INSERT INTO ax_labels (label_id, language, value) VALUES ('@Bulk:Shared', 'en-US', 'Widget batch')`).run();
      const object = db.prepare(`INSERT INTO ax_objects (id, type, name, package, file_path) VALUES (?, ?, ?, 'Bulk', '')`);
      const label = db.prepare(`INSERT INTO ax_properties (object_id, key, value) VALUES (?, 'label', '@Bulk:Shared')`);
      const column = db.prepare(`INSERT INTO ax_fields (object_id, name, label_id, edt) VALUES (?, ?, '@Bulk:Shared', '')`);
      // More rows of other types than any fixed row cap of the lookup, stored before the ones that count.
      for (let id = 1; id <= 21000; id++) {
        object.run(id, 'Form', `BulkForm${id}`);
        label.run(id);
        column.run(id, `BulkControl${id}`);
      }
      object.run(30000, 'Table', 'BulkWidgetTable');
      label.run(30000);
      column.run(30000, 'WidgetBatchId');
      db.exec('COMMIT');

      const result = resolveBusinessTerm(db, 'widget batch');
      expect(result.tables.map((table) => table.name)).toContain('BulkWidgetTable');
      expect(result.fields.map((found) => `${found.object}.${found.field}`)).toContain('BulkWidgetTable.WidgetBatchId');
    } finally {
      db.close();
    }
  });
});
