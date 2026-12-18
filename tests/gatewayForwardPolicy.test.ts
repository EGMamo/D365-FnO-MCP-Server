import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { buildIndex } from '../src/indexer/buildIndex.js';
import { openDb } from '../src/indexer/db.js';
import { openLayeredIndex, type LayeredIndex } from '../src/gateway/layeredIndex.js';
import { openLocalIndex } from '../src/gateway/localIndex.js';
import { captureLocalTools } from '../src/gateway/localTools.js';
import { createGatewayRuntime, createGatewayServer, type GatewayRuntime } from '../src/gateway/server.js';
import type { UpstreamSession } from '../src/gateway/upstream.js';
import type { GatewayConfig, GatewayWorkspaceConfig, LocalIndex } from '../src/gateway/types.js';

// D365_GATEWAY_FORWARD_POLICY=allowlist together with the F03 custom-content check, end to end through
// createGatewayRuntime and one MCP session. The standard and custom models are synthetic, and the hosted
// server is a recording fake: every byte that would leave the machine is in its mock calls.

const fixturesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const fixture = (name: string) => fs.readFileSync(path.join(fixturesDir, name), 'utf-8').replace(/\r\n/g, '\n');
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

/** A custom name with no private prefix: only the allowlist can keep it home. */
const CUSTOM = 'LoyaltyQaCanary';
const AOT_XML = `<AxClass xmlns:i="x"><Name>${CUSTOM}</Name></AxClass>`;
/** A standard class that declares only `other`, so `run` belongs to SampleClass, not to it. */
const CLASS_WITHOUT_RUN = `<?xml version="1.0" encoding="utf-8"?><AxClass xmlns:i="http://www.w3.org/2001/XMLSchema-instance"><Name>SampleOtherClass</Name><SourceCode><Declaration><![CDATA[
class SampleOtherClass
{
}
]]></Declaration><Methods><Method><Name>other</Name><Source><![CDATA[
    public void other()
    {
    }
]]></Source></Method></Methods></SourceCode></AxClass>`;
/** An object nested 40 levels deep around `leaf`. */
const nested = (leaf: unknown, levels = 40): unknown => (levels === 0 ? leaf : { next: nested(leaf, levels - 1) });

function hosted() {
  return {
    isAvailable: () => true,
    serverVersion: '1.0.0',
    lastError: null,
    listTools: vi.fn(async (): Promise<Tool[]> => []),
    callTool: vi.fn(async (): Promise<CallToolResult> => ({ content: [{ type: 'text', text: '[]' }] })),
    listResources: vi.fn(async () => ({ resources: [] })),
    readResource: vi.fn(async ({ uri }: { uri: string }) => ({ contents: [{ uri, text: 'hosted' }] })),
    listPrompts: vi.fn(async () => ({ prompts: [] })),
    getPrompt: vi.fn(async () => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text: 'hosted prompt' } }] })),
    close: vi.fn(async () => undefined),
  };
}
type Hosted = ReturnType<typeof hosted>;

let root: string;
let customDir: string;
let standardDb: string;
let localIndex: LocalIndex & { close(): void };
let standard: LayeredIndex;

const workspace = (): GatewayWorkspaceConfig => ({
  workspaceDir: '',
  customMetadataDir: customDir,
  targetProject: '',
  targetPackage: '',
  targetModel: '',
  targetSolution: '',
  writableModels: [],
});

const configFor = (overrides: Partial<GatewayConfig>): GatewayConfig => ({
  hostedUrl: 'https://hosted.example/mcp',
  hostedApiKey: 'hosted-secret-key-0123456789-abcdefghijklmnop',
  customMetadataDir: customDir,
  localIndexDbPath: ':memory:',
  standardIndexDbPath: standardDb,
  port: 3101,
  host: '127.0.0.1',
  token: 'gateway-token-0123456789-abcdefghijklmnopqrstu',
  tokenFile: null,
  appVersion: '',
  privatePrefixes: [],
  forwardPolicy: 'allowlist',
  upstreamTimeoutMs: 5_000,
  reindexTtlMs: 60_000,
  workspace: workspace(),
  ...overrides,
});

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-forward-policy-'));
  const standardDir = path.join(root, 'standard');
  stage(standardDir, 'ApplicationSuite', [
    ['AxTable', 'SampleStandardTable', table('SampleStandardTable', ['AccountNum', 'Name'])],
    ['AxEnum', 'SampleEnum', fixture('AxEnumSample.xml')],
    // SampleClass declares construct, buildMessage and run; SampleTable declares find and the field AccountNum.
    ['AxClass', 'SampleClass', fixture('AxClassSample.xml')],
    ['AxTable', 'SampleTable', fixture('AxTableSample.xml')],
    ['AxClass', 'SampleOtherClass', CLASS_WITHOUT_RUN],
    // A standard view declaring describe and a standard map declaring initFrom.
    ['AxView', 'SampleView', `<AxView><Name>SampleView</Name><SourceCode><Methods><Method><Name>describe</Name><Source><![CDATA[\npublic str describe()\n{\n    return '';\n}\n]]></Source></Method></Methods></SourceCode></AxView>`],
    ['AxMap', 'SampleMap', `<AxMap><Name>SampleMap</Name><SourceCode><Methods><Method><Name>initFrom</Name><Source><![CDATA[\npublic void initFrom()\n{\n}\n]]></Source></Method></Methods></SourceCode></AxMap>`],
    // A standard class that shares its name with the standard table SampleTable: an untyped owner is ambiguous.
    ['AxClass', 'SampleTable', CLASS_WITHOUT_RUN.replace(/SampleOtherClass/g, 'SampleTable')],
    // ...and with a standard form, as in D365 (CustTable is a table and a form): the form declares only the data
    // source FormOnlyDs, the table only find, AccountNum, LineNum and Amount, the class only other.
    ['AxForm', 'SampleTable', fixture('AxFormSample.xml').replace('<Name>SampleForm</Name>', '<Name>SampleTable</Name>').replace('<Name>SampleTable</Name>\n      <Table>', '<Name>FormOnlyDs</Name>\n      <Table>')],
  ]);
  standardDb = path.join(root, 'standard.db');
  const db = openDb(standardDb);
  await buildIndex(db, standardDir, true);
  db.close();

  customDir = path.join(root, 'custom');
  stage(customDir, 'LoyaltyPkg', [['AxTable', `${CUSTOM}Table`, table(`${CUSTOM}Table`, ['Points'])]]);
  localIndex = (await openLocalIndex({ customDir, dbPath: path.join(root, 'custom.db'), ttlMs: 0, debounceMs: 0 })) as LocalIndex & {
    close(): void;
  };
  standard = openLayeredIndex(standardDb, localIndex.attachUri);
});

afterAll(() => {
  standard.close();
  localIndex.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

/** One MCP session over a runtime built by createGatewayRuntime, the way launchGateway wires it. */
async function session(overrides: Partial<GatewayConfig> = {}, withStandard = true): Promise<{ client: Client; upstream: Hosted; runtime: GatewayRuntime }> {
  const config = configFor(withStandard ? overrides : { standardIndexDbPath: null, ...overrides });
  const upstream = hosted();
  const layered = withStandard ? { index: standard, tools: captureLocalTools(standard.db, localIndex, config.workspace) } : null;
  const runtime = createGatewayRuntime(config, localIndex, captureLocalTools(localIndex.db, localIndex, config.workspace), layered);
  const patched: GatewayRuntime = { ...runtime, openUpstream: () => upstream as unknown as UpstreamSession, releaseUpstream: () => undefined };
  const server = createGatewayServer(patched);
  const client = new Client({ name: 'forward-policy-test', version: '0.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  clients.push(client);
  return { client, upstream, runtime: patched };
}

const call = async (client: Client, name: string, args: Record<string, unknown>) =>
  (await client.callTool({ name, arguments: args })) as CallToolResult;
const texts = (result: CallToolResult): string[] => result.content.map((item) => (item.type === 'text' ? item.text : `<${item.type}>`));
function warningsOf(result: CallToolResult): string[] {
  try {
    return (JSON.parse(texts(result).at(-1) ?? '') as { gateway?: { warnings?: string[] } }).gateway?.warnings ?? [];
  } catch {
    return [];
  }
}
/** Everything the hosted fake received, as one string. */
const egress = (upstream: Hosted): string =>
  JSON.stringify([upstream.callTool.mock.calls, upstream.getPrompt.mock.calls, upstream.readResource.mock.calls]);
const sentTools = (upstream: Hosted): string[] => upstream.callTool.mock.calls.map((entry) => (entry as unknown[])[0] as string);

const UNLISTED_TEXT =
  'hosted lookup skipped: the arguments contain a name the standard index does not know (D365_GATEWAY_FORWARD_POLICY is allowlist), so nothing was sent to the hosted server; these are local results only';
const DEPTH_TEXT =
  'hosted lookup skipped: the call has arguments nested deeper than 32 levels, the nesting depth up to which the gateway checks for custom content, so nothing was sent to the hosted server; these are local results only';
const UNLISTED = expect.stringMatching(/^hosted lookup skipped: the arguments contain a name the standard index does not know/);
const PAYLOAD = expect.stringMatching(/^hosted lookup skipped: the arguments contain custom content/);
const DEPTH = expect.stringMatching(/^hosted lookup skipped: the call has arguments nested deeper than 32 levels/);

describe('allowlist with a standard index', () => {
  it('still sends standard lookups upstream: a merge tool and an owner-routed miss', async () => {
    const { client, upstream } = await session();
    const schema = await call(client, 'get_table_schema', { tableName: 'SampleStandardTable' });
    expect(warningsOf(schema)).toEqual([]);
    const enumValues = await call(client, 'get_enum_values', { enumName: 'SampleEnum' });
    expect(warningsOf(enumValues)).toEqual([]);
    expect(sentTools(upstream)).toEqual(expect.arrayContaining(['get_table_schema', 'get_enum_values']));
  });

  it('answers a custom object locally from the custom index, with nothing sent', async () => {
    const { client, upstream } = await session();
    const result = await call(client, 'get_table_schema', { tableName: `${CUSTOM}Table` });
    expect(result.isError).toBeFalsy();
    expect(texts(result)[0]).toContain('Points');
    expect(egress(upstream)).not.toContain(CUSTOM);
  });

  it('keeps an unknown, unprefixed custom name home on the owner, merge and forward routes', async () => {
    const { client, upstream } = await session();
    const owner = await call(client, 'get_enum_values', { enumName: `${CUSTOM}Enum` });
    expect(warningsOf(owner)).toEqual([UNLISTED]);
    const merged = await call(client, 'search_symbols', { query: CUSTOM });
    expect(warningsOf(merged)).toEqual([UNLISTED]);
    const forwarded = await call(client, 'get_index_stats', { scope: CUSTOM });
    expect(forwarded.isError).toBe(true);
    expect(texts(forwarded)[0]).toMatch(/name the standard index does not know/);
    expect(upstream.callTool).not.toHaveBeenCalled();
    expect(egress(upstream)).not.toContain(CUSTOM);
  });

  it('reports custom content, not the allowlist, when a call carries both', async () => {
    const { client, upstream } = await session();
    const owner = await call(client, 'get_enum_values', { enumName: `${CUSTOM}Enum`, note: AOT_XML });
    expect(warningsOf(owner)).toEqual([PAYLOAD]);
    const merged = await call(client, 'find_message_source', { text: AOT_XML });
    expect(warningsOf(merged)).toEqual([PAYLOAD]);
    const forwarded = await call(client, 'get_index_stats', { scope: AOT_XML });
    expect(texts(forwarded)[0]).toMatch(/custom content \(XML markup, X\+\+ source/);
    expect(upstream.callTool).not.toHaveBeenCalled();
    expect(egress(upstream)).not.toContain(CUSTOM);
  });

  it('reports nesting depth, not the allowlist, on the owner, merge and forward routes', async () => {
    const { client, upstream } = await session();
    const deep = nested(CUSTOM);
    const owner = await call(client, 'get_enum_values', { enumName: `${CUSTOM}Enum`, extra: deep });
    expect(warningsOf(owner)).toEqual([DEPTH]);
    const merged = await call(client, 'find_message_source', { text: 'Customer', extra: deep });
    expect(warningsOf(merged)).toEqual([DEPTH]);
    const forwarded = await call(client, 'get_index_stats', { extra: deep });
    expect(forwarded.isError).toBe(true);
    expect(texts(forwarded)[0]).toMatch(/nested deeper than 32 levels/);
    expect(texts(forwarded)[0]).not.toMatch(/standard index|XML|X\+\+/);
    expect(upstream.callTool).not.toHaveBeenCalled();
  });

  // Known limits of the strict allowlist, pinned so a change is deliberate: identifiers that are not AOT
  // object names (label ids, language codes, package names) are withheld too; calls without names pass.
  it('withholds label ids, language codes and package names, which are not object names', async () => {
    const { client, upstream } = await session();
    expect(warningsOf(await call(client, 'resolve_label', { labelId: '@SYS12345' }))).toEqual([UNLISTED]);
    expect(warningsOf(await call(client, 'resolve_label_by_language', { labelId: '@SYS12345', language: 'de' }))).toEqual([UNLISTED]);
    expect(warningsOf(await call(client, 'list_objects', { package: 'ApplicationSuite' }))).toEqual([UNLISTED]);
    expect(upstream.callTool).not.toHaveBeenCalled();
  });

  it('withholds Enum::Value and methods the standard table does not declare itself (kernel or inherited)', async () => {
    const { client, upstream } = await session();
    // A single '.' joins a chain; '::' splits it, so 'Open' is checked as an object name on its own.
    expect(warningsOf(await call(client, 'search_symbols', { query: 'SampleEnum::Open' }))).toEqual([UNLISTED]);
    expect(warningsOf(await call(client, 'search_symbols', { query: 'SampleStandardTable.insert' }))).toEqual([UNLISTED]);
    expect(upstream.callTool).not.toHaveBeenCalled();
    expect(warningsOf(await call(client, 'search_symbols', { query: 'SampleEnum.Open' }))).toEqual([]);
    expect(warningsOf(await call(client, 'search_symbols', { query: 'SampleStandardTable.AccountNum' }))).toEqual([]);
  });

  it('names the setting in full in the warning and the error; the secret filter does not hide it', async () => {
    const { client } = await session();
    const warning = warningsOf(await call(client, 'search_symbols', { query: CUSTOM }))[0];
    const error = texts(await call(client, 'get_index_stats', { scope: CUSTOM }))[0];
    for (const text of [warning, error]) {
      expect(text).toContain('(D365_GATEWAY_FORWARD_POLICY is allowlist)');
      expect(text).not.toContain('redacted');
    }
  });

  it('still forwards a call with no names at all', async () => {
    const { client, upstream } = await session();
    expect(warningsOf(await call(client, 'list_packages', {}))).toEqual([]);
    expect(sentTools(upstream)).toContain('list_packages');
  });
});

describe('allowlist: a type word vouches for nothing after it', () => {
  it.each([
    ['search_symbols', { query: `Table.${CUSTOM}B1` }],
    ['find_usages', { name: `Class:${CUSTOM}B2` }],
    ['get_enum_values', { enumName: `Enum.${CUSTOM}B4` }],
    ['search_symbols', { query: 'Table.SampleStandardTable.AccountNum' }],
    ['search_symbols', { query: 'Class.SampleStandardTable' }],
  ])('withholds %s %j', async (name, args) => {
    const { client, upstream } = await session();
    expect(warningsOf(await call(client, name, args))).toEqual([UNLISTED_TEXT]);
    expect(upstream.callTool).not.toHaveBeenCalled();
    expect(egress(upstream)).not.toContain(CUSTOM);
  });

  it.each([
    ['search_symbols', { query: 'Table' }],
    ['search_symbols', { query: 'Table.SampleStandardTable' }],
    ['search_symbols', { query: 'Enum:SampleEnum' }],
    ['list_objects', { type: 'Table' }],
  ])('still forwards %s %j: a plain type, or a type with a standard object of that type', async (name, args) => {
    const { client, upstream } = await session();
    expect(warningsOf(await call(client, name, args))).toEqual([]);
    expect(sentTools(upstream)).toContain(name);
  });
});

describe('allowlist: a dotted name whose owner name several standard objects share', () => {
  it.each(['SampleTable.find', 'SampleTable.AccountNum', 'SampleTable.FormOnlyDs', 'SampleTable.other', 'SampleTable'])(
    'forwards %s: one standard object of that name declares every part',
    async (query) => {
      const { client, upstream } = await session();
      expect(warningsOf(await call(client, 'search_symbols', { query }))).toEqual([]);
      expect(upstream.callTool).toHaveBeenCalledWith('search_symbols', { query });
    }
  );

  it.each([
    // Each part is declared by a different SampleTable (table, form, class); none of them proves the chain.
    'SampleTable.find.FormOnlyDs',
    'SampleTable.FormOnlyDs.other',
    `SampleTable.${CUSTOM}`,
    `SampleTable.find.${CUSTOM}`,
    'SampleTable.insert',
  ])('withholds %s', async (query) => {
    const { client, upstream } = await session();
    expect(warningsOf(await call(client, 'search_symbols', { query }))).toEqual([UNLISTED_TEXT]);
    expect(upstream.callTool).not.toHaveBeenCalled();
    expect(egress(upstream)).not.toContain(CUSTOM);
  });

  it('keeps the explicit-pair rule: a typed pair passes, an untyped or wrongly typed one does not', async () => {
    const { client, upstream } = await session();
    expect(warningsOf(await call(client, 'find_usages', { name: 'SampleTable', type: 'Table', method: 'find' }))).toEqual([]);
    expect(warningsOf(await call(client, 'find_usages', { name: 'SampleTable', method: 'find' }))).toEqual([UNLISTED_TEXT]);
    expect(warningsOf(await call(client, 'find_usages', { name: 'SampleTable', type: 'Form', method: 'find' }))).toEqual([UNLISTED_TEXT]);
    expect(warningsOf(await call(client, 'get_method_source', { objectName: 'SampleTable', methodName: 'find', objectType: 'Form' }))).toEqual([
      UNLISTED_TEXT,
    ]);
    expect(upstream.callTool.mock.calls.map((entry) => (entry as unknown[])[1])).toEqual([{ name: 'SampleTable', type: 'Table', method: 'find' }]);
  });

  it('changes nothing in default open mode', async () => {
    const { client, upstream } = await session({ forwardPolicy: 'open' });
    for (const query of ['SampleTable.find.FormOnlyDs', `SampleTable.${CUSTOM}`]) {
      expect(warningsOf(await call(client, 'search_symbols', { query }))).toEqual([]);
    }
    expect(upstream.callTool).toHaveBeenCalledTimes(2);
  });
});

describe('allowlist: explicit owner/member pairs proven by the standard index', () => {
  it.each([
    ['get_method_signature', { className: 'SampleClass', methodName: 'run' }],
    // get_method_signature reads a class, then a table: a standard method of either one passes.
    ['get_method_signature', { className: 'SampleTable', methodName: 'find' }],
    ['get_method_signature', { className: 'SampleView', methodName: 'describe' }],
    ['get_method_signature', { className: 'SampleMap', methodName: 'initFrom' }],
    ['get_method_source', { objectName: 'SampleClass', methodName: 'buildMessage' }],
    ['get_method_source', { objectName: 'SampleTable', methodName: 'find', objectType: 'Table' }],
    ['find_usages', { name: 'SampleClass', method: 'run' }],
    ['find_usages', { name: 'SampleClass', type: 'Class', method: 'construct' }],
    ['find_usages', { name: 'SampleTable', type: 'Table', method: 'find' }],
    ['get_method_source', { objectName: 'SampleTable', methodName: 'other', objectType: 'Class' }],
    ['find_field_access', { table: 'SampleTable', field: 'AccountNum' }],
  ])('forwards %s %j unchanged', async (name, args) => {
    const { client, upstream } = await session();
    const result = await call(client, name, args);
    expect(warningsOf(result)).toEqual([]);
    expect(upstream.callTool).toHaveBeenCalledWith(name, args);
  });

  it.each([
    ['a private member of a standard class', 'get_method_signature', { className: 'SampleClass', methodName: `${CUSTOM}Method` }],
    ['a standard member of another standard class', 'get_method_signature', { className: 'SampleOtherClass', methodName: 'run' }],
    ['a private member of a standard view', 'get_method_signature', { className: 'SampleView', methodName: `${CUSTOM}Method` }],
    ['a view method asked on a standard map', 'get_method_signature', { className: 'SampleMap', methodName: 'describe' }],
    ['a standard member of another owner', 'find_usages', { name: 'SampleOtherClass', method: 'buildMessage' }],
    ['a field of another table', 'find_field_access', { table: 'SampleStandardTable', field: 'Amount' }],
    ['a method named as a field', 'find_field_access', { table: 'SampleTable', field: 'find' }],
    ['a field named as a method', 'find_usages', { name: 'SampleTable', method: 'AccountNum' }],
    ['the wrong owner type', 'find_usages', { name: 'SampleClass', type: 'Table', method: 'run' }],
    ['the wrong owner type on get_method_source', 'get_method_source', { objectName: 'SampleTable', methodName: 'find', objectType: 'Class' }],
    ['a form owner (richer ownership)', 'get_method_source', { objectName: 'SampleClass', methodName: 'run', owner: 'form' }],
    ['a dotted member', 'get_method_source', { objectName: 'SampleClass', methodName: 'Grid.run' }],
    ['a member with spaces', 'get_method_signature', { className: 'SampleClass', methodName: ' run' }],
    ['a member with a call', 'get_method_signature', { className: 'SampleClass', methodName: 'run()' }],
    ['a second member key in another case', 'get_method_signature', { className: 'SampleClass', methodName: 'run', MethodName: `${CUSTOM}M` }],
    ['an unknown owner', 'get_method_signature', { className: `${CUSTOM}Class`, methodName: 'run' }],
    ['a member alone, without its owner', 'find_usages', { name: `${CUSTOM}Owner`, method: 'run' }],
    // A member spelled like some other standard name still needs proof on its own owner.
    ['a field named after an unrelated standard object', 'find_field_access', { table: 'SampleTable', field: 'SampleEnum' }],
    ['a method named after another standard class', 'get_method_signature', { className: 'SampleClass', methodName: 'SampleOtherClass' }],
    ['a member named after a type word', 'find_field_access', { table: 'SampleTable', field: 'Table' }],
    ['a member that is a standard owner.member chain', 'get_method_source', { objectName: 'SampleClass', methodName: 'SampleTable.find' }],
    ['a declared member with a form owner argument', 'get_method_source', { objectName: 'SampleClass', methodName: 'run', owner: 'SampleClass' }],
    ['a form owner with a standard-looking member', 'get_method_source', { objectName: 'SampleClass', methodName: 'SampleClass', owner: 'SampleClass' }],
    // SampleTable is both a standard table and a standard class: without a type the owner is ambiguous.
    ['an ambiguous untyped owner on find_usages', 'find_usages', { name: 'SampleTable', method: 'find' }],
    ['an ambiguous untyped owner on get_method_source', 'get_method_source', { objectName: 'SampleTable', methodName: 'find' }],
    // Known limit: option values such as access: 'Write' are words, not object names, so they are withheld too.
    ['a verified pair with an option value', 'find_field_access', { table: 'SampleTable', field: 'AccountNum', access: 'Write' }],
  ])('withholds %s', async (_label, name, args) => {
    const { client, upstream } = await session();
    const result = await call(client, name, args);
    expect(warningsOf(result)).toEqual([UNLISTED_TEXT]);
    expect(upstream.callTool).not.toHaveBeenCalled();
    expect(egress(upstream)).not.toContain(CUSTOM);
  });

  it('verifies nothing for a skewed tool: its hosted arguments may mean something else', async () => {
    const { client, upstream, runtime } = await session();
    upstream.listTools.mockResolvedValue([
      { name: 'find_usages', inputSchema: { type: 'object', properties: { symbol: { type: 'string' }, method: { type: 'string' } } } },
    ]);
    await runtime.catalog.refresh(upstream as never);
    expect(runtime.catalog.skewedTools.has('find_usages')).toBe(true);
    const result = await call(client, 'find_usages', { name: 'SampleClass', method: 'run' });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toMatch(/name the standard index does not know/);
    expect(upstream.callTool).not.toHaveBeenCalled();
  });

  it('verifies no pair without a standard index', async () => {
    const { client, upstream } = await session({}, false);
    expect(warningsOf(await call(client, 'get_method_signature', { className: 'SampleClass', methodName: 'run' }))).toEqual([UNLISTED_TEXT]);
    expect(upstream.callTool).not.toHaveBeenCalled();
  });
});

describe('full warning text on merge routes', () => {
  it.each(['get_table_schema', 'find_message_source'])('keeps the whole nesting-depth warning on %s', async (name) => {
    const { client, upstream } = await session();
    const args = name === 'get_table_schema' ? { tableName: 'SampleStandardTable', extra: nested('x') } : { text: 'Customer', extra: nested('x') };
    expect(DEPTH_TEXT.length).toBeGreaterThan(200);
    expect(warningsOf(await call(client, name, args))).toEqual([DEPTH_TEXT]);
    expect(upstream.callTool).not.toHaveBeenCalled();
  });

  it.each(['get_table_schema', 'find_message_source'])('keeps the whole allowlist warning on %s', async (name) => {
    const { client } = await session();
    const args = name === 'get_table_schema' ? { tableName: `${CUSTOM}Missing` } : { text: CUSTOM };
    expect(warningsOf(await call(client, name, args))).toEqual([UNLISTED_TEXT]);
  });

  it('keeps the whole nesting-depth warning in default open mode too', async () => {
    const { client } = await session({ forwardPolicy: 'open' });
    expect(warningsOf(await call(client, 'get_table_schema', { tableName: 'CustTable', extra: nested('x') }))).toEqual([DEPTH_TEXT]);
  });
});

describe('allowlist without a standard index', () => {
  it('wires an empty check: even a standard name stays home, and the open policy wires none', async () => {
    const strict = await session({}, false);
    expect(strict.runtime.standardNames).not.toBeNull();
    expect(strict.runtime.layered).toBeNull();
    const schema = await call(strict.client, 'get_table_schema', { tableName: 'CustTable' });
    expect(warningsOf(schema)).toEqual([UNLISTED]);
    const owner = await call(strict.client, 'get_enum_values', { enumName: 'NoYes' });
    expect(warningsOf(owner)).toEqual([UNLISTED]);
    const forwarded = await call(strict.client, 'get_index_stats', { scope: 'CustTable' });
    expect(forwarded.isError).toBe(true);
    expect(strict.upstream.callTool).not.toHaveBeenCalled();

    const open = await session({ forwardPolicy: 'open' }, false);
    expect(open.runtime.standardNames).toBeNull();
    await call(open.client, 'get_table_schema', { tableName: 'CustTable' });
    expect(sentTools(open.upstream)).toContain('get_table_schema');
  });

  it('still forwards a call without string arguments', async () => {
    const { client, upstream } = await session({}, false);
    await call(client, 'list_packages', {});
    expect(sentTools(upstream)).toContain('list_packages');
  });

  it('does not filter prompt arguments or resource URIs by name; only custom content is refused there', async () => {
    const { client, upstream } = await session({}, false);
    await client.getPrompt({ name: 'd365_pattern_assistant', arguments: { topic: '02-chain-of-command' } });
    await client.readResource({ uri: 'd365kb://02-chain-of-command' });
    expect(upstream.getPrompt).toHaveBeenCalledTimes(1);
    expect(upstream.readResource).toHaveBeenCalledTimes(1);
    await expect(client.getPrompt({ name: 'd365_pattern_assistant', arguments: { topic: AOT_XML } })).rejects.toThrow(/custom content/);
    expect(upstream.getPrompt).toHaveBeenCalledTimes(1);
  });
});
