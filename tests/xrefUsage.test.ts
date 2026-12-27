import { describe, expect, it } from 'vitest';
import { openDb } from '../src/indexer/db.js';
import {
  countUsageRows, findUsageRefs, normalizeUsageRow, parseUsagePath, publishUsageSnapshot, stageUsageBatch,
  stageUsageSnapshot, usageLayout, usageSnapshotVersion, usageSourceNames, type UsageRef,
} from '../src/indexer/xrefUsage.js';
import { convertToFlatUsageLayout } from './helpers/usageRefs.js';
import { collectMetadataTools } from './helpers/toolHarness.js';

describe('xref usage normalization', () => {
  it('resolves compiler IDs through Names paths and preserves location', () => {
    const ref = normalizeUsageRow(
      { SourceId: 1, TargetId: 2, Kind: 'Call', Line: 42, Column: 8 },
      'References',
      new Map([['1', '/Classes/OrderService/Methods/run'], ['2', '/Classes/SalesTable/Methods/confirm']])
    );
    expect(ref).toMatchObject({
      sourceType: 'Class', sourceName: 'OrderService', sourceMethod: 'run',
      targetType: 'Class', targetName: 'SalesTable', targetMethod: 'confirm',
      referenceKind: 'Call', sourceLine: 42, sourceColumn: 8,
    });
  });

  it('normalizes Windows-style compiler paths', () => {
    const ref = normalizeUsageRow(
      { SourceId: 1, TargetId: 2, Kind: 'Call' },
      'References',
      new Map([['1', '\\Classes\\Caller\\Methods\\run'], ['2', '\\Classes\\Target\\Methods\\go']])
    );
    expect(ref).toMatchObject({ sourceName: 'Caller', targetName: 'Target', targetMethod: 'go' });
  });

  it('classifies broader AOT paths and decodes compiler reference kinds', () => {
    const ref = normalizeUsageRow(
      { SourceId: 1, TargetId: 2, Kind: 2 },
      'References',
      new Map([['1', '/Maps/SalesMap/Methods/lookup'], ['2', '/Tables/SalesTable/Fields/AccountNum']])
    );
    expect(ref).toMatchObject({
      sourceType: 'Map',
      sourceName: 'SalesMap',
      sourceMethod: 'lookup',
      targetType: 'Table',
      targetName: 'SalesTable',
      referenceKind: 'TypeReference',
    });
  });

  it.each([
    ['/DataEntityViews/CustCustomerEntity/Methods/mapEntityToDataSource', 'DataEntity'],
    ['/TableExtensions/CustTable.Contoso/Fields/LoyaltyCode', 'TableExtension'],
    ['/SecurityPrivileges/CustTableMaintain', 'SecurityPrivilege'],
    ['/MenuItemDisplay/CustTable', 'MenuItemDisplay'],
  ])('classifies %s as %s', (sourcePath, sourceType) => {
    const ref = normalizeUsageRow(
      { SourcePath: sourcePath, TargetPath: '/Classes/Target', Kind: 10 },
      'References'
    );
    expect(ref).toMatchObject({ sourceType, referenceKind: 'MethodOverride' });
  });

  it.each([
    [0, 'Any'],
    [1, 'MethodCall'],
    [2, 'TypeReference'],
    [3, 'InterfaceImplementation'],
    [4, 'ClassExtended'],
    [5, 'TestCall'],
    [6, 'Property'],
    [7, 'Attribute'],
    [8, 'TestHelperCall'],
    [9, 'Tag'],
    [10, 'MethodOverride'],
  ])('decodes compiler reference kind %i as %s', (kind, expected) => {
    const ref = normalizeUsageRow(
      { SourcePath: '/Classes/Caller', TargetPath: '/Classes/Target', Kind: kind },
      'References'
    );
    expect(ref?.referenceKind).toBe(expected);
  });

  it('preserves unknown numeric reference kinds explicitly', () => {
    const ref = normalizeUsageRow(
      { SourcePath: '/Classes/Caller', TargetPath: '/Classes/Target', Kind: 999 },
      'References'
    );
    expect(ref?.referenceKind).toBe('Unknown(999)');
  });

  it('registers find_usages and returns an empty result before import', async () => {
    const db = openDb(':memory:');
    const tool = collectMetadataTools(db).get('find_usages');
    expect(tool).toBeDefined();
    const result = await tool!({ name: 'Missing', limit: 10 });
    expect(JSON.parse(result.content[0].text)).toEqual([]);
    db.close();
  });
});

describe('the two path grammars of dbo.Names', () => {
  it.each([
    ['/Classes/SalesFormLetter', { type: 'Class', name: 'SalesFormLetter' }],
    ['/Tables/CustTable/Methods/find', { type: 'Table', name: 'CustTable', memberKind: 'Method', member: 'find' }],
    ['/Tables/CustTable/Fields/AccountNum', { type: 'Table', name: 'CustTable', memberKind: 'Field', member: 'AccountNum' }],
    ['/Enums/NoYes/EnumValues/Yes', { type: 'Enum', name: 'NoYes', memberKind: 'EnumValue', member: 'Yes' }],
    ['/Tables/CustTable/TableIndexs/AccountIdx', { type: 'Table', name: 'CustTable', memberKind: 'TableIndex', member: 'AccountIdx' }],
    ['/Forms/SalesTable/DataSources/SalesLine/Methods/active', { type: 'Form', name: 'SalesTable', memberKind: 'Method', member: 'SalesLine.active' }],
    ['/Forms/SalesTable/DataSources/SalesLine/DataFields/ItemId/Methods/modified',
      { type: 'Form', name: 'SalesTable', memberKind: 'Method', member: 'SalesLine.ItemId.modified' }],
    ['/Classes/SysRecurrence/Methods/doUnitDay/weekDay', { type: 'Class', name: 'SysRecurrence', memberKind: 'Method', member: 'doUnitDay.weekDay' }],
    ['/ClrType/System.String/Methods/Format', { type: 'ClrType', name: 'System.String', memberKind: 'Method', member: 'Format' }],
    ['/ConfigurationKeys/LedgerBasic', { type: 'ConfigurationKey', name: 'LedgerBasic' }],
    ['/AggregateDataEntities/Sales', { type: 'AggregateDataEntity', name: 'Sales' }],
    ['/Labels/@SYS1234', { type: 'Label', name: '@SYS1234' }],
    ['Table/CustTable', { type: 'Table', name: 'CustTable' }],
    ['Table/CustTable/TableFieldString/AccountNum', { type: 'Table', name: 'CustTable', memberKind: 'Field', member: 'AccountNum' }],
    ['Table/CustTable/Method/find', { type: 'Table', name: 'CustTable', memberKind: 'Method', member: 'find' }],
    ['Table/CustTable/TableFieldGroup/Identification/TableFieldGroupField/AccountNum?DataField',
      { type: 'Table', name: 'CustTable', memberKind: 'TableFieldGroupField', member: 'Identification.AccountNum' }],
    ['Form/CustTable/FormDataSourceRoot/CustTable?Table', { type: 'Form', name: 'CustTable', memberKind: 'FormDataSourceRoot', member: 'CustTable' }],
    ['DataEntityView/CustCustomerV3Entity/DataEntityViewMappedField/AccountNum?DataField',
      { type: 'DataEntity', name: 'CustCustomerV3Entity', memberKind: 'Field', member: 'AccountNum' }],
    ['View/CustOpenInvoices/ViewFieldBound/AccountNum', { type: 'View', name: 'CustOpenInvoices', memberKind: 'Field', member: 'AccountNum' }],
    ['EdtString/CustAccount', { type: 'Edt', name: 'CustAccount' }],
    ['QuerySimple/CustTableListPage', { type: 'Query', name: 'CustTableListPage' }],
    ['WorkflowTemplate/PurchReqReview?CanceledEventHandler', { type: 'WorkflowType', name: 'PurchReqReview' }],
    ['MenuItemDisplay/CustTable?Object', { type: 'MenuItemDisplay', name: 'CustTable' }],
    ['Enum/NoYes/EnumValue/Yes', { type: 'Enum', name: 'NoYes', memberKind: 'EnumValue', member: 'Yes' }],
    ['JustOnePart', { type: '', name: 'JustOnePart' }],
  ])('reads %s', (path, expected) => {
    expect(parseUsagePath(path)).toEqual(expected);
  });

  it('reports a field or enum value target as a member, and keeps method for methods', () => {
    const field = normalizeUsageRow({
      SourceId: 7, TargetId: 9, Kind: 2, Line: 12, Column: 5,
      SourcePath: '/Classes/Caller/Methods/run', TargetPath: '/Tables/CustTable/Fields/AccountNum',
    }, 'References');
    expect(field).toMatchObject({
      sourceMethod: 'run', targetType: 'Table', targetName: 'CustTable', targetMember: 'AccountNum', targetMemberKind: 'Field',
      sourceNameId: 7, targetNameId: 9,
    });
    expect(field?.targetMethod).toBeUndefined();
  });

  it('reports a metadata node that points at something as its object, keyed by text', () => {
    const ref = normalizeUsageRow({
      SourceId: 7, TargetId: 9, Kind: 2, Line: 0, Column: 0,
      SourcePath: 'Form/CustTable/FormDesign/FormDesign/FormStringControl/Grid_AccountNum?DataField',
      TargetPath: 'Table/CustTable/TableFieldString/AccountNum',
    }, 'References');
    expect(ref).toMatchObject({
      sourceType: 'Form', sourceName: 'CustTable', targetType: 'Table', targetName: 'CustTable',
      targetMember: 'AccountNum', targetMemberKind: 'Field', targetNameId: 9,
    });
    expect(ref?.sourceMember).toBeUndefined();
    expect(ref?.sourceNameId).toBeUndefined();
  });

  it('keeps the method of a compiler path written without its leading slash', () => {
    const ref = normalizeUsageRow({ SourcePath: 'Classes/Caller/Methods/run', TargetPath: 'Classes/Target/Methods/go', Kind: 1 }, 'References');
    expect(ref).toMatchObject({ sourceType: 'Class', sourceName: 'Caller', sourceMethod: 'run', targetMethod: 'go' });
  });

  it('takes no name ids from a row whose paths came from a separate map', () => {
    const ref = normalizeUsageRow({ SourceId: 1, TargetId: 2, Kind: 1 }, 'References',
      new Map([['1', '/Classes/A/Methods/run'], ['2', '/Classes/B/Methods/go']]));
    expect(ref?.sourceNameId).toBeUndefined();
    expect(ref?.targetNameId).toBeUndefined();
  });
});

describe('compact usage storage', () => {
  const ref = (over: Partial<UsageRef>): UsageRef => ({
    sourceType: 'Class', sourceName: 'Caller', sourceMethod: 'run', targetType: 'Table', targetName: 'CustTable',
    referenceKind: 'TypeReference', sourceLine: 10, sourceColumn: 4, sourceTable: 'References', raw: {}, ...over,
  });

  function publish(db: ReturnType<typeof openDb>, refs: UsageRef[]) {
    const version = usageSnapshotVersion(db);
    stageUsageSnapshot(db);
    stageUsageBatch(db, refs);
    publishUsageSnapshot(db, version, `run-${Math.random()}`, refs.length, {});
  }

  it('stores a name once and narrows to a method, a field or an enum value', () => {
    const db = openDb(':memory:');
    try {
      publish(db, [
        ref({ targetMethod: 'find', referenceKind: 'MethodCall' }),
        ref({ targetMember: 'AccountNum', targetMemberKind: 'Field', sourceLine: 11 }),
        ref({ targetMember: 'AccountNum', targetMemberKind: 'Field', sourceName: 'Other', sourceMethod: undefined, sourceLine: 3 }),
        ref({ targetMember: 'AccountIdx', targetMemberKind: 'TableIndex', sourceLine: 12 }),
        ref({ targetType: 'Enum', targetName: 'NoYes', targetMember: 'Yes', targetMemberKind: 'EnumValue', sourceLine: 13 }),
        ref({ sourceLine: 14 }),
      ]);
      expect(usageLayout(db)).toBe('compact');
      expect(countUsageRows(db)).toBe(6);
      // Caller.run, Other, and five targets: seven names for twelve ends.
      expect((db.prepare('SELECT COUNT(*) AS n FROM ax_usage_names').get() as { n: number }).n).toBe(7);
      expect(findUsageRefs(db, 'custtable')).toHaveLength(5);
      // Only names something points at are indexed and found: Caller is a source here, never a target.
      expect(findUsageRefs(db, 'Caller')).toEqual([]);
      expect((db.prepare('SELECT COUNT(*) AS n FROM ax_usage_names WHERE is_target = 1').get() as { n: number }).n).toBe(5);
      expect(findUsageRefs(db, 'CustTable', 'Table', 'FIND')).toMatchObject([{ targetMethod: 'find', referenceKind: 'MethodCall', sourceLine: 10, sourceColumn: 4 }]);
      expect(findUsageRefs(db, 'CustTable', undefined, undefined, 100, { kind: 'Field', name: 'accountnum' }).map((r) => r.sourceName))
        .toEqual(['Caller', 'Other']);
      expect(findUsageRefs(db, 'CustTable', undefined, undefined, 100, { kind: 'Field', name: 'AccountIdx' })).toEqual([]);
      expect(findUsageRefs(db, 'NoYes', 'Enum', undefined, 100, { kind: 'EnumValue', name: 'Yes' }))
        .toMatchObject([{ targetMember: 'Yes', targetMemberKind: 'EnumValue', sourceMethod: 'run' }]);
      expect(findUsageRefs(db, 'CustTable', 'Class')).toEqual([]);
      expect(usageSourceNames(db, 'CUSTTABLE').sort()).toEqual(['Caller', 'Other']);
      // The one-row-per-reference view earlier versions had as a table still reads.
      expect(db.prepare(`SELECT source_name, target_method, source_line FROM ax_usage_refs WHERE target_method = 'find'`).all())
        .toEqual([{ source_name: 'Caller', target_method: 'find', source_line: 10 }]);
    } finally { db.close(); }
  });

  it('keys names on the source name ids when the rows carry them', () => {
    const db = openDb(':memory:');
    try {
      publish(db, [
        ref({ sourceNameId: 5, targetNameId: 6 }),
        ref({ sourceNameId: 5, targetNameId: 6, sourceLine: 20 }),
        ref({ sourceNameId: 8, targetNameId: 6, sourceName: 'Third', sourceLine: 30 }),
      ]);
      expect((db.prepare('SELECT COUNT(*) AS n FROM ax_usage_names').get() as { n: number }).n).toBe(3);
      expect(findUsageRefs(db, 'CustTable').map((r) => `${r.sourceName}:${r.sourceLine}`)).toEqual(['Caller:10', 'Caller:20', 'Third:30']);
    } finally { db.close(); }
  });

  it('folds identical references into one row that counts them', () => {
    const db = openDb(':memory:');
    try {
      publish(db, [ref({}), ref({}), ref({}), ref({ sourceLine: 99, occurrenceCount: 4 })]);
      expect(findUsageRefs(db, 'CustTable').map((r) => [r.sourceLine, r.occurrenceCount])).toEqual([[10, 3], [99, 4]]);
    } finally { db.close(); }
  });

  it('reads the flat table of an earlier version and replaces it on the next import', () => {
    const db = openDb(':memory:');
    try {
      publish(db, [ref({ targetMethod: 'find' }), ref({ sourceName: 'Old' })]);
      convertToFlatUsageLayout(db);
      expect(usageLayout(db)).toBe('flat');
      expect(findUsageRefs(db, 'custtable').map((r) => r.sourceName)).toEqual(['Caller', 'Old']);
      expect(findUsageRefs(db, 'CustTable', 'Table', 'Find')).toMatchObject([{ sourceName: 'Caller', targetMethod: 'find' }]);
      expect(findUsageRefs(db, 'CustTable', undefined, undefined, 100, { kind: 'Field', name: 'AccountNum' })).toEqual([]);
      expect(countUsageRows(db)).toBe(2);
      expect(usageSourceNames(db, 'CustTable').sort()).toEqual(['Caller', 'Old']);

      publish(db, [ref({ sourceName: 'New' })]);
      expect(usageLayout(db)).toBe('compact');
      expect(findUsageRefs(db, 'CustTable').map((r) => r.sourceName)).toEqual(['New']);
    } finally { db.close(); }
  });

  it('has nothing to read in a database from before usages existed', () => {
    const db = openDb(':memory:');
    try {
      db.exec('DROP VIEW ax_usage_refs; DROP TABLE ax_usage_edges; DROP TABLE ax_usage_names; DROP TABLE ax_usage_kinds;');
      expect(usageLayout(db)).toBe('none');
      expect(findUsageRefs(db, 'CustTable')).toEqual([]);
      expect(countUsageRows(db)).toBe(0);
      expect(usageSourceNames(db, 'CustTable')).toEqual([]);
    } finally { db.close(); }
  });
});
