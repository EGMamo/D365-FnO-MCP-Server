import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type Mock } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { buildIndex } from '../src/indexer/buildIndex.js';
import { openDb } from '../src/indexer/db.js';
import { CUSTOM_ID_OFFSET, LAYERED_TABLES, openLayeredIndex, type LayeredIndex } from '../src/gateway/layeredIndex.js';
import { openLocalIndex } from '../src/gateway/localIndex.js';
import { captureLocalTools } from '../src/gateway/localTools.js';
import { executeToolCall, layerableToolNames } from '../src/gateway/router.js';
import { verifyXppNames } from '../src/tools/verifyNames.js';
import type { GatewayWorkspaceConfig, LocalIndex, RouteContext, UpstreamPort } from '../src/gateway/types.js';

const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const fixture = (name: string) => fs.readFileSync(path.join(fixturesDir, name), 'utf-8');

const refs = (container: string, refType: string, names: string[]) =>
  `<${container}>${names.map((n) => `<${refType}><Name>${n}</Name></${refType}>`).join('')}</${container}>`;
const role = (name: string, duties: string[]) =>
  `<?xml version="1.0" encoding="utf-8"?><AxSecurityRole><Name>${name}</Name>${refs('Duties', 'AxSecurityDutyReference', duties)}</AxSecurityRole>`;
const table = (name: string, fields: string[]) =>
  `<?xml version="1.0" encoding="utf-8"?><AxTable xmlns:i="http://www.w3.org/2001/XMLSchema-instance"><Name>${name}</Name><Fields>${fields
    .map((field) => `<AxTableField i:type="AxTableFieldString"><Name>${field}</Name></AxTableField>`)
    .join('')}</Fields></AxTable>`;

/** Writes <root>/<Package>/<Model>/<AxType>/<Name>.xml */
function stage(root: string, pkg: string, files: [string, string, string][]) {
  for (const [typeDir, name, xml] of files) {
    const dir = path.join(root, pkg, pkg, typeDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.xml`), xml);
  }
}

const workspace = (customDir: string): GatewayWorkspaceConfig => ({
  workspaceDir: '',
  customMetadataDir: customDir,
  targetProject: '',
  targetPackage: '',
  targetModel: '',
  targetSolution: '',
  writableModels: [],
});

const textOf = (result: CallToolResult): string => {
  const first = result.content[0];
  if (first?.type !== 'text') throw new Error('Expected a text item.');
  return first.text;
};

const sha256 = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

let root: string;
let standardDb: string;
let standardHash: string;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-layered-'));
  const standardDir = path.join(root, 'standard');
  // A standard role, duty, privilege and menu item, plus a table the custom models overlayer.
  stage(standardDir, 'ApplicationSuite', [
    ['AxSecurityRole', 'SampleAuditorRole', role('SampleAuditorRole', ['SampleMaintainDuty'])],
    ['AxSecurityDuty', 'SampleMaintainDuty', fixture('AxSecurityDutySample.xml')],
    ['AxSecurityPrivilege', 'SampleFormMaintain', fixture('AxSecurityPrivilegeSample.xml')],
    ['AxMenuItemDisplay', 'SampleForm', fixture('AxMenuItemDisplaySample.xml')],
    ['AxTable', 'SampleOverlayTable', table('SampleOverlayTable', ['StandardField'])],
    ['AxTable', 'SampleStandardTable', table('SampleStandardTable', ['AccountNum', 'Name'])],
  ]);
  standardDb = path.join(root, 'standard.db');
  const db = openDb(standardDb);
  await buildIndex(db, standardDir, true);
  db.close();
  standardHash = sha256(standardDb);
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe.each([
  ['an in-memory custom index', ':memory:'],
  ['a custom index file', 'custom_index.db'],
])('layered index over %s', (_label, dbName) => {
  let customDir: string;
  let localIndex: LocalIndex;
  let layered: LayeredIndex;

  beforeAll(async () => {
    customDir = fs.mkdtempSync(path.join(root, 'custom-'));
    stage(customDir, 'ContosoExt', [
      // A custom role holding a standard duty: only the layered index joins the two.
      ['AxSecurityRole', 'ContosoClerkRole', role('ContosoClerkRole', ['SampleMaintainDuty'])],
      ['AxTable', 'SampleOverlayTable', table('SampleOverlayTable', ['CustomField'])],
      ['AxTable', 'ContosoLoyaltyTable', table('ContosoLoyaltyTable', ['Points'])],
    ]);
    localIndex = await openLocalIndex({
      customDir,
      dbPath: dbName === ':memory:' ? dbName : path.join(root, `${path.basename(customDir)}.db`),
      ttlMs: 0,
      debounceMs: 0,
    });
    layered = openLayeredIndex(standardDb, localIndex.attachUri);
  });

  afterAll(() => {
    layered.close();
    localIndex.close();
  });

  const fieldsOf = (name: string) =>
    (
      layered.db
        .prepare(`SELECT f.name FROM ax_fields f JOIN ax_objects o ON o.id = f.object_id WHERE o.name = ? ORDER BY f.name`)
        .all(name) as { name: string }[]
    ).map((row) => row.name);

  it('shows standard and custom objects as one index, custom ids offset', () => {
    const rows = layered.db
      .prepare(`SELECT name, package, id FROM ax_objects WHERE type = 'Table' ORDER BY name`)
      .all() as { name: string; package: string; id: number }[];
    expect(rows.map((row) => [row.name, row.package])).toEqual([
      ['ContosoLoyaltyTable', 'ContosoExt'],
      ['SampleOverlayTable', 'ContosoExt'],
      ['SampleStandardTable', 'ApplicationSuite'],
    ]);
    expect(rows.find((row) => row.package === 'ContosoExt')!.id).toBeGreaterThan(CUSTOM_ID_OFFSET);
    expect(rows.find((row) => row.package === 'ApplicationSuite')!.id).toBeLessThan(CUSTOM_ID_OFFSET);
  });

  it('joins child rows to their own layer, and an overlayered object hides the standard rows', () => {
    expect(fieldsOf('SampleStandardTable')).toEqual(['AccountNum', 'Name']);
    expect(fieldsOf('ContosoLoyaltyTable')).toEqual(['Points']);
    expect(fieldsOf('SampleOverlayTable')).toEqual(['CustomField']);
  });

  it('checks reference chains against the standard index only', () => {
    expect(layered.isStandardReference(['SampleStandardTable'])).toBe(true);
    expect(layered.isStandardReference(['samplestandardtable'])).toBe(true);
    expect(layered.isStandardReference(['SampleStandardTable', 'AccountNum'])).toBe(true);
    expect(layered.isStandardReference(['SampleStandardTable', 'NoSuchField'])).toBe(false);
    // AOT type names are a closed standard vocabulary used as argument values.
    expect(layered.isStandardReference(['Table'])).toBe(true);
    expect(layered.isStandardReference(['NotAType'])).toBe(false);
    // The custom layer is visible in the layered view but is not standard metadata.
    expect(layered.isStandardReference(['ContosoLoyaltyTable'])).toBe(false);
    expect(layered.isStandardReference(['ContosoLoyaltyTable', 'Points'])).toBe(false);
    expect(layered.isStandardReference([])).toBe(false);
  });

  it('accepts a type word alone, or with one standard object of that type, and nothing more', () => {
    expect(layered.isStandardReference(['Table', 'SampleStandardTable'])).toBe(true);
    expect(layered.isStandardReference(['table', 'samplestandardtable'])).toBe(true);
    expect(layered.isStandardReference(['Table', 'NoSuchStandardName'])).toBe(false);
    expect(layered.isStandardReference(['Table', 'ContosoLoyaltyTable'])).toBe(false);
    // The type is honoured: SampleStandardTable is a table, not a role.
    expect(layered.isStandardReference(['SecurityRole', 'SampleStandardTable'])).toBe(false);
    expect(layered.isStandardReference(['Table', 'SampleStandardTable', 'AccountNum'])).toBe(false);
    expect(layered.isStandardReference(['Table', 'Table'])).toBe(false);
  });

  it('verifies an owner/member pair against what the standard object declares itself', () => {
    expect(layered.isStandardMember('SampleStandardTable', 'AccountNum', 'field')).toBe(true);
    expect(layered.isStandardMember('samplestandardtable', 'accountnum', 'field', 'Table')).toBe(true);
    expect(layered.isStandardMember('SampleStandardTable', 'AccountNum', 'field', 'Class')).toBe(false);
    expect(layered.isStandardMember('SampleStandardTable', 'AccountNum', 'method')).toBe(false);
    expect(layered.isStandardMember('SampleOverlayTable', 'CustomField', 'field')).toBe(false);
    expect(layered.isStandardMember('ContosoLoyaltyTable', 'Points', 'field')).toBe(false);
    expect(layered.isStandardMember('SampleStandardTable', 'Points', 'field')).toBe(false);
  });

  it('answers a forwarded security tool across both layers', async () => {
    const tools = captureLocalTools(layered.db, localIndex, workspace(customDir));
    const result = await tools.call('find_security_path', { objectType: 'Form', objectName: 'SampleForm' });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(textOf(result)).roles).toEqual(['ContosoClerkRole', 'SampleAuditorRole']);
  });

  it('sees custom changes after the custom index refreshes', async () => {
    stage(customDir, 'ContosoExt', [['AxTable', 'ContosoLateTable', table('ContosoLateTable', ['Late'])]]);
    localIndex.markDirty();
    await localIndex.ensureFresh();
    expect(fieldsOf('ContosoLateTable')).toEqual(['Late']);
  });

  it('never writes to the standard index', () => {
    expect(() => layered.db.exec(`INSERT INTO std.ax_meta (key, value, updated_at) VALUES ('x', 'y', 'z')`)).toThrow(/readonly/);
    expect(() => layered.db.exec(`DELETE FROM ax_objects`)).toThrow();
    expect(sha256(standardDb)).toBe(standardHash);
  });

  it('reports the standard index by file name only', () => {
    expect(layered.status()).toMatchObject({ fileName: 'standard.db', objects: 6, schemaVersion: expect.any(String) });
    expect(JSON.stringify(layered.status())).not.toContain(root);
  });
});

describe('layered index case-insensitive shadowing', () => {
  it('a custom object whose name differs only in casing hides the standard row', async () => {
    const customDir = fs.mkdtempSync(path.join(root, 'case-'));
    // The same table the standard index knows, written with a different casing on disk.
    stage(customDir, 'ContosoExt', [['AxTable', 'samplestandardtable', table('samplestandardtable', ['CasedField'])]]);
    const localIndex = await openLocalIndex({
      customDir,
      dbPath: path.join(root, 'case.db'),
      ttlMs: 0,
      debounceMs: 0,
    });
    const layered = openLayeredIndex(standardDb, localIndex.attachUri);
    try {
      const rows = layered.db
        .prepare(`SELECT name, package, id FROM ax_objects WHERE type = 'Table' ORDER BY name`)
        .all() as { name: string; package: string; id: number }[];
      const names = rows.map((row) => row.name.toLowerCase());
      // Exactly one SampleStandardTable row: the standard one is hidden by the differently-cased custom one.
      expect(names.filter((name) => name === 'samplestandardtable')).toHaveLength(1);
      expect(rows.find((row) => row.name.toLowerCase() === 'samplestandardtable')!.package).toBe('ContosoExt');
      // Its child rows are the custom ones: the standard AccountNum/Name must not leak through.
      const fields = layered.db
        .prepare(`SELECT f.name FROM ax_fields f JOIN ax_objects o ON o.id = f.object_id WHERE o.name LIKE 'SampleStandardTable' COLLATE NOCASE`)
        .all() as { name: string }[];
      expect(fields.map((field) => field.name)).toEqual(['CasedField']);
    } finally {
      layered.close();
      localIndex.close();
    }
  });
});

describe('layered relations', () => {
  const extensionWithRelation = `<?xml version="1.0" encoding="utf-8"?><AxTableExtension xmlns:i="http://www.w3.org/2001/XMLSchema-instance"><Name>SampleStandardTable.Contoso</Name><Fields /><Relations><AxTableRelation><Name>ContosoGroup</Name><RelatedTable>ContosoGroupTable</RelatedTable><RelationshipType>Association</RelationshipType><Constraints><AxTableRelationConstraint xmlns="" i:type="AxTableRelationConstraintField"><Name>AccountNum</Name><Field>AccountNum</Field><RelatedField>GroupId</RelatedField></AxTableRelationConstraint></Constraints></AxTableRelation></Relations></AxTableExtension>`;

  async function customIndex(name: string) {
    const customDir = fs.mkdtempSync(path.join(root, `${name}-`));
    stage(customDir, 'ContosoExt', [
      ['AxTableExtension', 'SampleStandardTable.Contoso', extensionWithRelation],
      ['AxTable', 'ContosoGroupTable', table('ContosoGroupTable', ['GroupId'])],
    ]);
    return openLocalIndex({ customDir, dbPath: path.join(root, `${name}.db`), ttlMs: 0, debounceMs: 0 });
  }

  it('adds relations from a custom table extension to a standard table', async () => {
    const localIndex = await customIndex('rel');
    const layered = openLayeredIndex(standardDb, localIndex.attachUri);
    try {
      const rows = layered.db.prepare(`SELECT owner, related FROM ax_relations WHERE kind = 'table'`).all();
      expect(rows).toEqual([{ owner: 'SampleStandardTable', related: 'ContosoGroupTable' }]);
    } finally {
      layered.close();
      localIndex.close();
    }
  });

  it('opens a standard index built before ax_relations existed', async () => {
    const older = path.join(root, 'older.db');
    fs.copyFileSync(standardDb, older);
    const db = openDb(older);
    db.exec('DROP TABLE ax_relations');
    db.close();
    const localIndex = await customIndex('rel-old');
    const layered = openLayeredIndex(older, localIndex.attachUri);
    try {
      expect(layered.db.prepare(`SELECT owner FROM ax_relations`).all()).toEqual([{ owner: 'SampleStandardTable' }]);
    } finally {
      layered.close();
      localIndex.close();
    }
  });
});

describe('verify_xpp_names over the layered index', () => {
  const cls = (name: string, attribute: string, method: string) =>
    `<?xml version="1.0" encoding="utf-8"?><AxClass><Name>${name}</Name><SourceCode><Declaration><![CDATA[${attribute}
final class ${name} { }]]></Declaration><Methods><Method><Name>${method}</Name><Source><![CDATA[public void ${method}() { }]]></Source></Method></Methods></SourceCode></AxClass>`;
  const enumXml = (root: 'AxEnum' | 'AxEnumExtension', name: string, value: string) =>
    `<?xml version="1.0" encoding="utf-8"?><${root}><Name>${name}</Name><EnumValues><AxEnumValue><Name>${value}</Name></AxEnumValue></EnumValues></${root}>`;
  const tableExtension = (name: string, field: string) =>
    table(name, [field]).replaceAll('AxTable>', 'AxTableExtension>').replace('<AxTable ', '<AxTableExtension ');

  it('finds members that extensions in either layer add, and joins no layered views in SQL', async () => {
    const standardDir = path.join(root, 'verify-standard');
    stage(standardDir, 'ApplicationSuite', [
      ['AxTable', 'VerifyTable', table('VerifyTable', ['AccountNum'])],
      ['AxTableExtension', 'verifytable.Standard', tableExtension('verifytable.Standard', 'StandardAdded')],
      // Shares the prefix but extends another table.
      ['AxTableExtension', 'VerifyTableLine.Standard', tableExtension('VerifyTableLine.Standard', 'OtherField')],
      ['AxClass', 'VerifyEngine', cls('VerifyEngine', '', 'run')],
      ['AxEnum', 'VerifyStatus', enumXml('AxEnum', 'VerifyStatus', 'Open')],
    ]);
    const customDir = path.join(root, 'verify-custom');
    stage(customDir, 'ContosoExt', [
      ['AxTableExtension', 'VerifyTable.Contoso', tableExtension('VerifyTable.Contoso', 'CustomAdded')],
      ['AxClass', 'VerifyEngine_Contoso_Extension', cls('VerifyEngine_Contoso_Extension', '[ExtensionOf(classStr(VerifyEngine))]', 'contosoRun')],
      ['AxClass', 'HostedOnly_Contoso_Extension', cls('HostedOnly_Contoso_Extension', '[ExtensionOf(classStr(HostedOnlyEngine))]', 'contosoOnly')],
      ['AxEnumExtension', 'VerifyStatus.Contoso', enumXml('AxEnumExtension', 'VerifyStatus.Contoso', 'OnHold')],
    ]);
    const file = path.join(root, 'verify-standard.db');
    const standard = openDb(file);
    await buildIndex(standard, standardDir, true);
    standard.close();
    const localIndex = await openLocalIndex({ customDir, dbPath: ':memory:', ttlMs: 60_000, debounceMs: 0 });
    const layered = openLayeredIndex(file, localIndex.attachUri);
    const prepare = layered.db.prepare.bind(layered.db);
    const statements = new Set<string>();
    layered.db.prepare = (sql: string) => {
      statements.add(sql);
      return prepare(sql);
    };
    try {
      const result = verifyXppNames(layered.db, `void f(VerifyTable _t, VerifyEngine _e)
{
    _t.AccountNum = _t.StandardAdded + _t.CustomAdded;
    _t.OtherField = 1;
    _e.run();
    _e.contosoRun();
    _e.invented();
    HostedOnlyEngine h;
    h.contosoOnly();
    if (s == VerifyStatus::Open || s == VerifyStatus::OnHold || s == VerifyStatus::Gone) { }
}`);
      expect(result.missing.map((issue) => issue.text)).toEqual(['_t.OtherField', '_e.invented', 'HostedOnlyEngine', 'VerifyStatus::Gone']);
      expect(result.notChecked).toEqual([]);
      // A join of two UNION ALL views reads both whole (4 s on the real index), so none may appear.
      const joined = [...statements].filter((sql) => /^\s*SELECT/i.test(sql)).filter((sql) => {
        const parameters = Array.from({ length: sql.split('?').length - 1 }, () => 'x');
        const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...parameters) as { detail: string }[];
        return plan.some((step) => /^MATERIALIZE ax_|AUTOMATIC/.test(step.detail));
      });
      expect(joined).toEqual([]);
    } finally {
      layered.close();
      localIndex.close();
    }
  });
});

describe('openLayeredIndex', () => {
  it('lays every table it names', () => {
    expect(LAYERED_TABLES).toEqual(
      expect.arrayContaining(['ax_objects', 'ax_fields', 'ax_methods', 'ax_labels', 'ax_xref', 'ax_security_grants', 'ax_relations'])
    );
  });

  it('refuses a file that is not an index', () => {
    const notAnIndex = path.join(root, 'empty.db');
    fs.writeFileSync(notAnIndex, '');
    expect(() => openLayeredIndex(notAnIndex, 'file:nothing?mode=memory&cache=shared')).toThrow(/no ax_objects table/);
  });
});

describe('router with a standard index', () => {
  let customDir: string;
  let localIndex: LocalIndex;
  let layered: LayeredIndex;
  let ctx: RouteContext;
  let upstream: UpstreamPort & { callTool: Mock<UpstreamPort['callTool']> };

  beforeAll(async () => {
    customDir = fs.mkdtempSync(path.join(root, 'router-'));
    stage(customDir, 'ContosoExt', [['AxSecurityRole', 'ContosoClerkRole', role('ContosoClerkRole', ['SampleMaintainDuty'])]]);
    localIndex = await openLocalIndex({ customDir, dbPath: ':memory:', ttlMs: 60_000, debounceMs: 0 });
    layered = openLayeredIndex(standardDb, localIndex.attachUri);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    layered.close();
    localIndex.close();
  });

  const setup = (skewed: string[] = []) => {
    upstream = {
      isAvailable: () => true,
      listTools: async () => [],
      callTool: vi.fn<UpstreamPort['callTool']>(async () => ({ content: [{ type: 'text', text: '{"hosted":true}' }] })),
      serverVersion: '1.0.0',
    };
    ctx = {
      local: captureLocalTools(localIndex.db, localIndex, workspace(customDir)),
      localIndex,
      upstream,
      hostedTools: new Map(),
      privatePrefixes: [],
      skewedTools: new Set(skewed),
      layered: captureLocalTools(layered.db, localIndex, workspace(customDir)),
    };
  };

  it('runs a forwarded tool locally and sends nothing upstream', async () => {
    setup();
    const result = await executeToolCall('diff_roles', { roleA: 'ContosoClerkRole', roleB: 'SampleAuditorRole' }, ctx);
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(textOf(result)).duties.shared.items).toEqual(['SampleMaintainDuty']);
    expect(upstream.callTool).not.toHaveBeenCalled();
  });

  it('rejects invalid arguments with the local schema', async () => {
    setup();
    const result = await executeToolCall('diff_roles', { roleA: 'ContosoClerkRole' }, ctx);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^Input validation error: Invalid arguments for tool diff_roles/);
    expect(upstream.callTool).not.toHaveBeenCalled();
  });

  it('forwards a tool whose hosted schema differs, and the hosted index tools', async () => {
    setup(['diff_roles']);
    await executeToolCall('diff_roles', { roleA: 'A', roleB: 'B' }, ctx);
    await executeToolCall('get_index_stats', {}, ctx);
    expect(upstream.callTool.mock.calls.map(([name]) => name)).toEqual(['diff_roles', 'get_index_stats']);
  });

  it('lists the forwarded tools it can run, without the hosted index tools', () => {
    setup();
    const names = layerableToolNames(ctx.layered!);
    expect(names).toEqual(expect.arrayContaining(['find_security_path', 'analyze_sod_conflicts', 'diff_roles', 'check_entity_odata_readiness']));
    expect(names).not.toContain('get_index_stats');
    expect(names).not.toContain('search_symbols');
  });
});

describe('custom code checked against the standard objects it extends', () => {
  const klass = (name: string, declaration: string, methods: [string, string][]) =>
    `<?xml version="1.0" encoding="utf-8"?><AxClass xmlns:i="http://www.w3.org/2001/XMLSchema-instance"><Name>${name}</Name><SourceCode><Declaration><![CDATA[${declaration}]]></Declaration><Methods>${methods
      .map(([method, source]) => `<Method><Name>${method}</Name><Source><![CDATA[${source}]]></Source></Method>`)
      .join('')}</Methods></SourceCode></AxClass>`;
  const wrapper = (target: string, intrinsic: string, name: string) =>
    klass(name, `[ExtensionOf(${intrinsic}(${target}))]\nfinal class ${name}\n{\n}`, [
      ['post', 'public void post()\n{\n    info("posted");\n}'],
      ['validate', 'public boolean validate()\n{\n    return next validate();\n}'],
    ]);
  const NEXT_NOTE = 'Chain of Command next() calls were not checked';

  let standardDir: string;
  let standardFile: string;
  let customDir: string;
  let localIndex: LocalIndex;
  let layered: LayeredIndex;
  let upstream: UpstreamPort & { callTool: Mock<UpstreamPort['callTool']> };

  beforeAll(async () => {
    standardDir = fs.mkdtempSync(path.join(root, 'coc-standard-'));
    stage(standardDir, 'ApplicationSuite', [
      ['AxClass', 'SamplePosting', klass('SamplePosting', 'class SamplePosting\n{\n}', [
        ['post', 'public void post()\n{\n}'],
        ['validate', 'public boolean validate()\n{\n    return true;\n}'],
      ])],
      // A standard class with the name of a custom form.
      ['AxClass', 'ContosoWorkspace', klass('ContosoWorkspace', 'class ContosoWorkspace\n{\n}', [['run', 'public void run()\n{\n    while (true)\n    {\n    }\n}']])],
      // A standard class with the name of a custom table.
      ['AxClass', 'ContosoLedger', klass('ContosoLedger', 'class ContosoLedger\n{\n}', [['standardOnly', 'public void standardOnly()\n{\n}']])],
    ]);
    standardFile = path.join(root, 'coc-standard.db');
    const db = openDb(standardFile);
    await buildIndex(db, standardDir, true);
    db.close();

    customDir = fs.mkdtempSync(path.join(root, 'coc-custom-'));
    stage(customDir, 'ContosoExt', [
      ['AxClass', 'SamplePosting_Contoso_Extension', wrapper('SamplePosting', 'classStr', 'SamplePosting_Contoso_Extension')],
      ['AxClass', 'ContosoMissing_Contoso_Extension', wrapper('ContosoMissing', 'classStr', 'ContosoMissing_Contoso_Extension')],
      ['AxClass', 'ContosoPosting', klass('ContosoPosting', 'class ContosoPosting extends SamplePosting\n{\n}', [['run', 'public void run()\n{\n}']])],
      ['AxTable', 'ContosoLedger', `<?xml version="1.0" encoding="utf-8"?><AxTable xmlns:i="http://www.w3.org/2001/XMLSchema-instance"><Name>ContosoLedger</Name><SourceCode><Declaration><![CDATA[public class ContosoLedger extends common\n{\n}]]></Declaration><Methods><Method><Name>total</Name><Source><![CDATA[public real total()\n{\n    return 0;\n}]]></Source></Method></Methods></SourceCode><Fields /></AxTable>`],
      ['AxForm', 'ContosoWorkspace', `<?xml version="1.0" encoding="utf-8"?><AxForm xmlns:i="http://www.w3.org/2001/XMLSchema-instance"><Name>ContosoWorkspace</Name><SourceCode><Methods xmlns=""><Method><Name>init</Name><Source><![CDATA[public void init()\n{\n    super();\n}]]></Source></Method></Methods></SourceCode></AxForm>`],
    ]);
    localIndex = await openLocalIndex({ customDir, dbPath: path.join(root, 'coc-custom.db'), ttlMs: 0, debounceMs: 0 });
    await localIndex.ensureFresh();
    layered = openLayeredIndex(standardFile, localIndex.attachUri);
  });

  afterAll(() => {
    layered.close();
    localIndex.close();
  });

  const contextOf = (withStandard: boolean): RouteContext => {
    upstream = {
      isAvailable: () => true,
      listTools: async () => [],
      callTool: vi.fn<UpstreamPort['callTool']>(async () => ({ content: [{ type: 'text', text: '{"hosted":true}' }] })),
      serverVersion: '1.0.0',
    };
    return {
      local: captureLocalTools(localIndex.db, localIndex, workspace(customDir)),
      localIndex,
      upstream,
      hostedTools: new Map(),
      privatePrefixes: [],
      skewedTools: new Set(),
      layered: withStandard ? captureLocalTools(layered.db, localIndex, workspace(customDir)) : null,
    };
  };
  interface Report {
    target: { type?: string; name?: string; extensionOf?: { type: string; name: string } };
    findings: { rule: string; method: string }[];
    notes: string[];
  }
  const check = async (args: Record<string, unknown>, ctx: RouteContext) => {
    const result = await executeToolCall('check_xpp_best_practices', args, ctx);
    expect(result.isError).toBeFalsy();
    expect(upstream.callTool).not.toHaveBeenCalled();
    return JSON.parse(textOf(result)) as Report;
  };

  it('finds the wrapper that leaves out next when the wrapped class is a standard one', async () => {
    const report = await check({ objectName: 'SamplePosting_Contoso_Extension' }, contextOf(true));
    expect(report.target).toMatchObject({ type: 'Class', name: 'SamplePosting_Contoso_Extension', extensionOf: { type: 'Class', name: 'SamplePosting' } });
    expect(report.notes.join(' ')).not.toContain(NEXT_NOTE);
    expect(report.findings.filter((finding) => finding.rule === 'CallsNext').map((finding) => finding.method)).toEqual(['post']);
  });

  it('checks pasted source against the standard class too', async () => {
    const source = '[ExtensionOf(classStr(SamplePosting))]\nfinal class SamplePosting_Draft_Extension\n{\n    public void post()\n    {\n        info("x");\n    }\n}';
    const report = await check({ source }, contextOf(true));
    expect(report.target.extensionOf).toEqual({ type: 'Class', name: 'SamplePosting' });
    expect(report.notes.join(' ')).not.toContain(NEXT_NOTE);
    expect(report.findings.filter((finding) => finding.rule === 'CallsNext').map((finding) => finding.method)).toEqual(['post']);
  });

  it('still says so when no index holds the wrapped class', async () => {
    const report = await check({ objectName: 'ContosoMissing_Contoso_Extension' }, contextOf(true));
    expect(report.notes.join(' ')).toContain(`Class ContosoMissing is not indexed, so ${NEXT_NOTE}`);
  });

  it('keeps to the custom index without a standard index', async () => {
    const report = await check({ objectName: 'SamplePosting_Contoso_Extension' }, contextOf(false));
    expect(report.notes.join(' ')).toContain(`Class SamplePosting is not indexed, so ${NEXT_NOTE}`);
  });

  it('finds the signature of a method a custom class inherits from a standard class', async () => {
    const args = { className: 'ContosoPosting', methodName: 'validate' };
    const found = await executeToolCall('get_method_signature', args, contextOf(true));
    expect(JSON.parse(textOf(found))).toMatchObject({ name: 'validate', return_type: 'boolean', declaredIn: 'SamplePosting', via: 'base type' });
    expect(upstream.callTool).not.toHaveBeenCalled();
    // Without a standard index the custom index answers alone and names the class to ask about.
    const alone = await executeToolCall('get_method_signature', args, contextOf(false));
    expect(textOf(alone)).toContain('ContosoPosting inherits from SamplePosting, which is not in this index');
    expect(upstream.callTool).not.toHaveBeenCalled();
  });

  it('answers for a custom table from the custom index, not for a standard class of the same name', async () => {
    const found = await executeToolCall('get_method_signature', { className: 'ContosoLedger', methodName: 'total' }, contextOf(true));
    expect(JSON.parse(textOf(found))).toMatchObject({ name: 'total', return_type: 'real' });
    const missing = await executeToolCall('get_method_signature', { className: 'ContosoLedger', methodName: 'standardOnly' }, contextOf(true));
    expect(textOf(missing)).toMatch(/^Method standardOnly not found in Table ContosoLedger/);
  });

  it('never answers about a standard object that shares the name of the custom one', async () => {
    const ctx = contextOf(true);
    expect((await check({ objectName: 'ContosoWorkspace' }, ctx)).target).toMatchObject({ type: 'Form', name: 'ContosoWorkspace' });
    // Asked for as a class: the custom form answers with its note, as it does without a standard index.
    expect((await check({ objectName: 'ContosoWorkspace', objectType: 'Class' }, ctx)).target).toMatchObject({ type: 'Form', name: 'ContosoWorkspace' });
  });
});

describe('resolve_business_term over the layered index', () => {
  const NS = 'xmlns:i="http://www.w3.org/2001/XMLSchema-instance"';
  const labelled = (name: string, labelId: string, fields: string[]) =>
    `<?xml version="1.0" encoding="utf-8"?><AxTable ${NS}><Name>${name}</Name><Label>${labelId}</Label><Fields>${fields
      .map((field) => `<AxTableField i:type="AxTableFieldString"><Name>${field}</Name></AxTableField>`)
      .join('')}</Fields></AxTable>`;
  const entity = (name: string, publicName: string, rootTable: string) =>
    `<?xml version="1.0" encoding="utf-8"?><AxDataEntityView ${NS}><Name>${name}</Name><PublicEntityName>${publicName}</PublicEntityName><PublicCollectionName>${publicName}s</PublicCollectionName><IsPublic>Yes</IsPublic><Fields /><ViewMetadata><DataSources><AxQuerySimpleRootDataSource><Name>${rootTable}</Name><Table>${rootTable}</Table></AxQuerySimpleRootDataSource></DataSources></ViewMetadata></AxDataEntityView>`;
  const labels = (dir: string, pkg: string, file: string, rows: string[]) => {
    const folder = path.join(dir, pkg, pkg, 'AxLabelFile', 'LabelResources', 'en-US');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, `${file}.en-US.label.txt`), `${rows.join('\n')}\n`);
  };

  let customDir: string;
  let localIndex: LocalIndex;
  let layered: LayeredIndex;
  let statements: string[];

  beforeAll(async () => {
    const standardDir = fs.mkdtempSync(path.join(root, 'term-standard-'));
    stage(standardDir, 'ApplicationSuite', [
      ['AxTable', 'SampleVoucherTable', labelled('SampleVoucherTable', '@SampleLabels:Card', ['VoucherId'])],
      ['AxTable', 'SampleCouponTable', labelled('SampleCouponTable', '@SampleLabels:Coupon', ['CouponId'])],
      ['AxDataEntityView', 'SampleVoucherEntity', entity('SampleVoucherEntity', 'SampleVoucher', 'SampleVoucherTable')],
    ]);
    labels(standardDir, 'ApplicationSuite', 'SampleLabels', ['Card=Loyalty voucher', 'Voucher=Loyalty ticket', 'Coupon=Loyalty coupon', 'Other=Something else']);
    const standardFile = path.join(root, 'term-standard.db');
    const db = openDb(standardFile);
    await buildIndex(db, standardDir, true);
    db.close();

    customDir = fs.mkdtempSync(path.join(root, 'term-custom-'));
    stage(customDir, 'ContosoExt', [
      ['AxTable', 'ContosoSchemeTable', labelled('ContosoSchemeTable', '@ContosoLabels:Scheme', ['SchemeId'])],
      // A custom entity over the standard table: only both layers together show it under that table.
      ['AxDataEntityView', 'ContosoVoucherEntity', entity('ContosoVoucherEntity', 'ContosoVoucher', 'SampleVoucherTable')],
    ]);
    labels(customDir, 'ContosoExt', 'ContosoLabels', ['Scheme=Loyalty scheme']);
    // The custom models carry their own text for two standard labels; neither new text has the word.
    labels(customDir, 'ContosoExt', 'SampleLabels', ['Voucher=Reward token', 'Coupon=Reward slip']);
    localIndex = await openLocalIndex({ customDir, dbPath: path.join(root, 'term-custom.db'), ttlMs: 0, debounceMs: 0 });
    await localIndex.ensureFresh();
    layered = openLayeredIndex(standardFile, localIndex.attachUri);
    // Installed before the first call, so the statements the tool prepares (and then caches) are all seen.
    statements = [];
    const prepare = layered.db.prepare.bind(layered.db);
    vi.spyOn(layered.db, 'prepare').mockImplementation((sql: string) => {
      statements.push(sql);
      return prepare(sql);
    });
  });

  afterAll(() => {
    vi.restoreAllMocks();
    layered.close();
    localIndex.close();
  });

  interface Answer {
    tables: { name: string; label: string; entities: string[] }[];
    entities: { name: string; rootTable: string; matchedBy: { source: string }[] }[];
  }
  const resolve = async (term: string): Promise<Answer> => {
    const tools = captureLocalTools(layered.db, localIndex, workspace(customDir));
    const result = await tools.call('resolve_business_term', { term });
    expect(result.isError).toBeFalsy();
    return JSON.parse(textOf(result)) as Answer;
  };

  it('matches the labels of both indexes and joins custom entities to standard tables', async () => {
    const answer = await resolve('loyalty');
    // The custom label matches although the standard index has matches of its own.
    expect(answer.tables.map((table) => [table.name, table.label]).sort()).toEqual([
      ['ContosoSchemeTable', 'Loyalty scheme'],
      ['SampleVoucherTable', 'Loyalty voucher'],
    ]);
    const voucher = answer.tables.find((table) => table.name === 'SampleVoucherTable')!;
    expect([...voucher.entities].sort()).toEqual(['ContosoVoucherEntity', 'SampleVoucherEntity']);
    const custom = answer.entities.find((found) => found.name === 'ContosoVoucherEntity')!;
    expect(custom).toMatchObject({ rootTable: 'SampleVoucherTable', matchedBy: [{ source: 'backing-table' }] });
    // The public name of the custom entity is found too.
    expect((await resolve('ContosoVoucher')).entities.map((found) => found.name)).toContain('ContosoVoucherEntity');
  });

  it('leaves out a standard label whose text the custom models replaced, as the layered view does', async () => {
    // "Loyalty coupon" is "Reward slip" on this machine, so the term no longer names the coupon table.
    expect((await resolve('loyalty')).tables.map((table) => table.name)).not.toContain('SampleCouponTable');
    expect((await resolve('reward slip')).tables.map((table) => [table.name, table.label])).toEqual([['SampleCouponTable', 'Reward slip']]);
  });

  it('never joins two layered views: each statement reads one of them, or the tables of one index', () => {
    const joins = statements.filter((sql) => /\bJOIN\b/i.test(sql));
    expect(statements.length).toBeGreaterThan(5);
    // The only joins left name the index they read ("std".ax_labels_fts JOIN "std".ax_labels).
    for (const sql of joins) expect(sql).toMatch(/FROM "(\w+)"\.ax_labels_fts f JOIN "\1"\.ax_labels l/);
  });

  it('hides a standard label behind a custom one through an index of the custom labels', () => {
    const plan = layered.db.prepare(`EXPLAIN QUERY PLAN SELECT label_id FROM ax_labels WHERE language = 'en-US'`).all() as { detail: string }[];
    const details = plan.map((row) => row.detail).join('\n');
    expect(details).toContain('SEARCH c USING COVERING INDEX idx_ax_labels_id_nocase');
    expect(details).not.toMatch(/SCAN c USING COVERING INDEX sqlite_autoindex_ax_labels/);
  });
});
