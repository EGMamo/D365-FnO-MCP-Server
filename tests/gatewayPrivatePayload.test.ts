import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { CallToolResult, Tool } from '@modelcontextprotocol/client';
import { captureLocalTools } from '../src/gateway/localTools.js';
import * as merge from '../src/gateway/merge.js';
import { looksLikeOneLineXpp, looksLikeSource, privatePayloadReason } from '../src/gateway/merge.js';
import { createGatewayServer, HostedCatalog, type GatewayRuntime } from '../src/gateway/server.js';
import type { UpstreamSession } from '../src/gateway/upstream.js';
import type { GatewayConfig, LocalIndex } from '../src/gateway/types.js';
import { seedDb } from './helpers/toolHarness.js';

// F03: caller-supplied custom content (pasted XML, X++ source, large payloads) never goes to the hosted server.
// Everything here is synthetic; CANARY marks the private payload, so any leak shows in the recorded hosted traffic.

const CANARY = 'QaCanaryF03x7';

// Wraps the scan the router runs, to count how often it scans one call's arguments.
vi.mock('../src/gateway/merge.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/gateway/merge.js')>();
  return { ...actual, privatePayloadReason: vi.fn(actual.privatePayloadReason) };
});

const workspace = {
  workspaceDir: '',
  customMetadataDir: '/dev/null/CustomModels',
  targetProject: '',
  targetPackage: '',
  targetModel: '',
  targetSolution: '',
  writableModels: [],
};

const config: GatewayConfig = {
  hostedUrl: 'https://hosted.example/mcp',
  hostedApiKey: 'hosted-secret-key-0123456789-abcdefghijklmnop',
  customMetadataDir: workspace.customMetadataDir,
  localIndexDbPath: ':memory:',
  standardIndexDbPath: null,
  port: 3101,
  host: '127.0.0.1',
  token: 'gateway-token-0123456789-abcdefghijklmnopqrstu',
  tokenFile: null,
  appVersion: '',
  privatePrefixes: [] as string[],
  forwardPolicy: 'open',
  upstreamTimeoutMs: 5_000,
  reindexTtlMs: 60_000,
  workspace,
};

const SECURITY_EXPORT = `<?xml version="1.0" encoding="utf-8"?>
<SecurityConfiguration>
  <AxSecurityRole><Name>${CANARY}Role</Name><Label>Synthetic role</Label><Duties><AxSecurityDutyReference><Name>${CANARY}Duty</Name></AxSecurityDutyReference></Duties></AxSecurityRole>
  <AxSecurityDuty><Name>${CANARY}Duty</Name><Privileges><AxSecurityPrivilegeReference><Name>CustTableView</Name></AxSecurityPrivilegeReference></Privileges></AxSecurityDuty>
</SecurityConfiguration>`;

const XPP_SOURCE = `public void ${CANARY}Run()\n{\n    CustTable custTable;\n    select firstOnly custTable;\n}`;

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

function runtimeFor(upstream: Hosted, overrides: Partial<GatewayConfig> = {}): GatewayRuntime {
  const db = seedDb([{ type: 'Class', name: 'ContosoLocalHelper' }]);
  const localIndex = { db, customDir: workspace.customMetadataDir, status: () => ({}), ensureFresh: async () => {} } as unknown as LocalIndex;
  const local = captureLocalTools(db, localIndex, workspace);
  return {
    config: { ...config, ...overrides },
    localIndex,
    local,
    standardNames: null,
    catalog: new HostedCatalog(local),
    layered: null,
    openUpstream: () => upstream as unknown as UpstreamSession,
    sharedUpstream: () => upstream as unknown as UpstreamSession,
    returnSharedUpstream: () => undefined,
    releaseUpstream: () => undefined,
    hosted: () => ({ reachable: true, lastError: null }),
    closeUpstreams: async () => undefined,
  };
}

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

let lastRuntime: GatewayRuntime | undefined;
async function connect(upstream: Hosted, overrides: Partial<GatewayConfig> = {}): Promise<Client> {
  lastRuntime = runtimeFor(upstream, overrides);
  const server = createGatewayServer(lastRuntime);
  const client = new Client({ name: 'f03-test', version: '0.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  clients.push(client);
  return client;
}

const texts = (result: CallToolResult): string[] => result.content.map((item) => (item.type === 'text' ? item.text : `<${item.type}>`));
function warningsOf(result: CallToolResult): string[] {
  try {
    return (JSON.parse(texts(result).at(-1) ?? '') as { gateway?: { warnings?: string[] } }).gateway?.warnings ?? [];
  } catch {
    return [];
  }
}
/** Everything the hosted fake received, as one string, to look for the canary. */
const egress = (upstream: Hosted): string =>
  JSON.stringify([upstream.callTool.mock.calls, upstream.getPrompt.mock.calls, upstream.readResource.mock.calls]);

const PAYLOAD_WARNING = expect.stringMatching(/^hosted lookup skipped: the arguments contain custom content/);

const base64 = (text: string, encoding: BufferEncoding = 'utf8') => Buffer.from(text, encoding).toString('base64');
const AOT_XML = `<AxClass xmlns:i="x"><Name>${CANARY}</Name></AxClass>`;
const ONE_LINE_SELECT = `select firstonly custTable where custTable.AccountNum == '${CANARY}';`;
/** An object nested 40 levels deep around `leaf`. */
const nested = (leaf: unknown, levels = 40): unknown => (levels === 0 ? leaf : { next: nested(leaf, levels - 1) });

const containsPrivatePayload = (value: unknown): boolean => privatePayloadReason(value) !== null;

describe('privatePayloadReason', () => {
  it.each([
    ['an XML declaration', '<?xml version="1.0"?><a/>'],
    ['an AOT element', '<AxClass xmlns:i="x">'],
    ['a closing tag', 'value</Name>'],
    ['CDATA', '<![CDATA[ x ]]>'],
    ['an XML comment', '<!-- note -->'],
    ['a tag with attributes', '<Field Name="x">'],
    ['a self-closing tag', '<Methods />'],
    ['multi-line X++ source', XPP_SOURCE],
    ['a value over 4096 characters', 'A'.repeat(4097)],
    ['a nested value', { fields: [{ name: 'x', label: SECURITY_EXPORT }] }],
    ['a record key', { renames: { [SECURITY_EXPORT]: 'x' } }],
    ['entity-escaped AOT XML', '&lt;AxClass xmlns:i=&quot;x&quot;&gt;&lt;Name&gt;ContosoX&lt;/Name&gt;'],
    ['an entity-escaped declaration', '&lt;?xml version=&quot;1.0&quot;?&gt;'],
    ['a numeric-entity closing tag', 'ContosoX&#60;/Name&#62;'],
    ['a hex-entity AOT element', '&#x3C;AxTable&#x3E;'],
    ['percent-encoded AOT XML', '%3CAxTable%3E%3CName%3EContosoX%3C%2FName%3E'],
    ['source split by a Unicode line separator', 'void run()\u2028{ x = 1; }'],
    ['source split by a paragraph separator', 'x = 1;\u2029y = 2;'],
    ['source split by NEL', 'x = 1;\u0085y = 2;'],
    ['double entity-escaped AOT XML', '&amp;lt;AxClass&amp;gt;&amp;lt;Name&amp;gt;ContosoX&amp;lt;/Name&amp;gt;'],
    ['double percent-encoded AOT XML', '%253CAxClass%253E%253CName%253EContosoX%253C%252FName%253E'],
    ['triple percent-encoded AOT XML', '%25253CAxClass%25253E'],
    ['percent-encoded entities', '%26lt%3BAxClass%26gt%3B'],
    ['a numeric entity escaped again', 'ContosoX&amp;#60;/Name&amp;#62;'],
    ['one-line select', ONE_LINE_SELECT],
    ['one-line select with member access', 'select custTable where custTable.CreditMax > 0;'],
    ['one-line while select', 'while select custTable where custTable.Blocked == CustVendorBlocked::No { info(custTable.AccountNum); }'],
    ['one-line select after another statement', 'CustTable custTable; select forupdate custTable;'],
    ['a one-line transaction', 'ttsbegin; custTable.update(); ttscommit;'],
    ['ttsabort', 'TTSABORT;'],
    ['base64 AOT XML', base64(AOT_XML)],
    ['base64 XML declaration in a data URL', `data:application/xml;base64,${base64('<?xml version="1.0"?><AxTable/>')}`],
    ['base64 AOT XML after a prefix character', `x${base64(AOT_XML)}`],
    ['base64url AOT XML', Buffer.from(AOT_XML).toString('base64url')],
    ['base64 UTF-16 AOT XML', base64(AOT_XML, 'utf16le')],
  ])('flags %s', (_label, value) => {
    expect(containsPrivatePayload(typeof value === 'string' ? { arg: value } : value)).toBe(true);
  });

  it.each([
    ['a plain name', 'CustTable'],
    ['a dotted extension name', 'CustTable.ContosoExt'],
    ['a label id', '@SYS12345'],
    ['a wildcard query', 'GoldCust*.p*'],
    ['a .NET generic type name', 'System.Collections.Generic.List<String>'],
    ['a comparison', 'qty < 5 and price > 3'],
    ['a one-line message with a semicolon', 'Customer is blocked; posting stopped.'],
    ['a 4096-character value', 'A'.repeat(4096)],
    ['an escaped comparison', 'qty &lt; 5 and price &gt; 3'],
    ['an escaped .NET generic type name', 'List&lt;String&gt;'],
    ['a percent-encoded query', 'Cust%20Table'],
    ['one line with a Unicode separator and no punctuation', 'a\u2028b'],
    ['a twice percent-encoded space', 'Cust%2520Table'],
    ['an encoded percent sign', '50%25 off'],
    ['an escaped ampersand', 'R&amp;D'],
    ['a double-escaped comparison', 'qty &amp;lt; 5 and price &amp;gt; 3'],
    ['a double-escaped .NET generic type name', 'List&amp;lt;String&amp;gt;'],
    ['a sentence that starts with select', 'Please select the customer; then post.'],
    ['a sentence that is a select', 'Select a vendor; the list updates.'],
    ['a select sentence with a file name', 'Select the file report.pdf; then upload.'],
    ['a sentence about select firstonly', 'Use select firstonly to read one record; it is faster.'],
    ['a sentence with ttsbegin and no statement', 'Wrap the update in ttsbegin and ttscommit.'],
    ['a sha256 digest', `sha256:${'ab12'.repeat(16)}`],
    ['a long identifier', 'CustTableListPageInteractionHelper'],
    ['base64 of a plain sentence', base64('This is just an ordinary sentence of text, no markup.')],
    ['a GUID', '3f2504e0-4f89-11d3-9a0c-0305e82c3301'],
  ])('lets %s through', (_label, value) => {
    expect(containsPrivatePayload({ arg: value, list: [value], nested: { value } })).toBe(false);
  });
});

describe('documented false positives stay flagged', () => {
  it.each([
    ['HTML line break', 'Line one<br/>Line two'],
    ['multi-line prose with a semicolon', 'Customer is blocked;\nposting stopped.'],
  ])('%s', (_label, value) => {
    expect(containsPrivatePayload({ arg: value })).toBe(true);
  });
});

describe('privatePayloadReason', () => {
  it('says depth only for a value nested too deep to scan, and the content kind otherwise', () => {
    expect(privatePayloadReason({ arg: nested('CustTable') })).toBe('depth');
    expect(privatePayloadReason({ arg: AOT_XML })).toBe('xml');
    expect(privatePayloadReason({ arg: ONE_LINE_SELECT })).toBe('source');
    expect(privatePayloadReason({ arg: 'A'.repeat(4097) })).toBe('size');
    expect(privatePayloadReason({ arg: 'CustTable', list: [1, 2, { x: 'y' }] })).toBeNull();
  });
});

describe('looksLikeOneLineXpp', () => {
  it('stays fast on the longest values it sees (4096 characters)', () => {
    const shapes = [
      `select ${'a.b == '.repeat(700)}`.slice(0, 4096),
      `select firstonly ${'x '.repeat(2100)}`.slice(0, 4096),
      ';select where x.y '.repeat(300).slice(0, 4096),
      `${'{select '.repeat(600)}`.slice(0, 4096),
    ];
    const started = performance.now();
    for (const shape of shapes) {
      looksLikeOneLineXpp(shape);
      containsPrivatePayload({ arg: shape });
    }
    containsPrivatePayload({ arg: 'A1b2'.repeat(1024) });
    expect(performance.now() - started).toBeLessThan(200);
  });
});

describe('looksLikeSource', () => {
  it('is linear: an ~800 KB multi-line body with no statement punctuation, and one with it, are checked quickly', () => {
    const lines = 'x\n'.repeat(400_000);
    const started = performance.now();
    expect(looksLikeSource(lines)).toBe(false);
    expect(looksLikeSource(`${lines};`)).toBe(true);
    expect(looksLikeSource(`{${lines}`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it.each([
    ['line break then semicolon', 'a\nb;', true],
    ['brace then carriage return', '{\rb', true],
    ['one line with a semicolon', 'a; b', false],
    ['two lines without punctuation', 'a\nb', false],
  ])('%s', (_label, text, expected) => {
    expect(looksLikeSource(text)).toBe(expected);
  });
});

describe('gateway routing of private payloads (hybrid mode)', () => {
  it('converts a pasted security export locally and sends nothing upstream', async () => {
    const upstream = hosted();
    const client = await connect(upstream, { privatePrefixes: ['Contoso'] });
    const result = (await client.callTool({ name: 'convert_security_customizations', arguments: { xml: SECURITY_EXPORT, prefix: 'Contoso' } })) as CallToolResult;
    expect(result.isError).not.toBe(true);
    const payload = JSON.parse(texts(result)[0]!) as { summary: { roles: number; duties: number } };
    expect(payload.summary).toEqual({ roles: 1, duties: 1, privileges: 0 });
    expect(warningsOf(result)).toEqual([PAYLOAD_WARNING]);
    expect(upstream.callTool).not.toHaveBeenCalled();
    expect(egress(upstream)).not.toContain(CANARY);
  });

  it.each([['XML'], ['Xml'], ['xMl']])(
    'keeps convert_security_customizations local when the payload key is spelled %s, even with plain text',
    async (key) => {
      const upstream = hosted();
      const client = await connect(upstream);
      const result = (await client.callTool({ name: 'convert_security_customizations', arguments: { [key]: `plain ${CANARY}` } })) as CallToolResult;
      expect(result.isError).toBe(true);
      expect(upstream.callTool).not.toHaveBeenCalled();
      expect(egress(upstream)).not.toContain(CANARY);
    }
  );

  it('keeps check_xpp_best_practices local when the source key is spelled SOURCE', async () => {
    const upstream = hosted();
    const client = await connect(upstream);
    await client.callTool({ name: 'check_xpp_best_practices', arguments: { SOURCE: `plain ${CANARY}`, objectName: 'CustTable' } });
    expect(upstream.callTool).not.toHaveBeenCalled();
    expect(egress(upstream)).not.toContain(CANARY);
  });

  it('refuses a hosted-only tool given custom content, with the documented error', async () => {
    const upstream = hosted();
    const client = await connect(upstream);
    const result = (await client.callTool({ name: 'hosted_only_tool', arguments: { body: SECURITY_EXPORT } })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect(texts(result)).toEqual([
      'Not sent to the hosted server: the arguments contain custom content (XML markup, X++ source or a value over 4096 characters), which never leaves this machine, and this tool is answered by the hosted server only.',
    ]);
    expect(upstream.callTool).not.toHaveBeenCalled();
  });

  it('answers an owner-routed tool locally, with a warning, when its draft carries custom XML', async () => {
    const upstream = hosted();
    const client = await connect(upstream);
    const result = (await client.callTool({
      name: 'create_table_extension',
      arguments: { targetTable: 'CustTable', extensionName: 'CustTable.ContosoExt', fields: [{ name: 'ContosoTier', edt: 'Name', label: `<Label>${CANARY}</Label>` }] },
    })) as CallToolResult;
    expect(warningsOf(result)).toEqual([PAYLOAD_WARNING]);
    expect(upstream.callTool).not.toHaveBeenCalled();
    expect(egress(upstream)).not.toContain(CANARY);
  });

  it('answers a merge tool from the local index alone when the query is pasted source', async () => {
    const upstream = hosted();
    const client = await connect(upstream);
    const result = (await client.callTool({ name: 'find_message_source', arguments: { text: XPP_SOURCE } })) as CallToolResult;
    expect(result.isError).not.toBe(true);
    expect(warningsOf(result)).toEqual([PAYLOAD_WARNING]);
    expect(upstream.callTool).not.toHaveBeenCalled();
    expect(egress(upstream)).not.toContain(CANARY);
  });

  it('refuses a hosted-only tool given entity-escaped custom XML', async () => {
    const upstream = hosted();
    const client = await connect(upstream);
    const escaped = SECURITY_EXPORT.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const result = (await client.callTool({ name: 'hosted_only_tool', arguments: { body: escaped } })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect(upstream.callTool).not.toHaveBeenCalled();
    expect(egress(upstream)).not.toContain(CANARY);
  });

  it('answers a merge tool locally when the query is percent-encoded AOT XML', async () => {
    const upstream = hosted();
    const client = await connect(upstream);
    const result = (await client.callTool({ name: 'find_message_source', arguments: { text: `%3CAxClass%3E%3CName%3E${CANARY}%3C%2FName%3E` } })) as CallToolResult;
    expect(warningsOf(result)).toEqual([PAYLOAD_WARNING]);
    expect(upstream.callTool).not.toHaveBeenCalled();
    expect(egress(upstream)).not.toContain(CANARY);
  });

  it('keeps pasted source of check_xpp_best_practices local, without a warning (unchanged)', async () => {
    const upstream = hosted();
    const client = await connect(upstream);
    const result = (await client.callTool({ name: 'check_xpp_best_practices', arguments: { source: XPP_SOURCE } })) as CallToolResult;
    expect(result.isError).not.toBe(true);
    expect(upstream.callTool).not.toHaveBeenCalled();
  });

  it('refuses a prompt whose arguments carry custom content, and relays ordinary ones', async () => {
    const upstream = hosted();
    const client = await connect(upstream);
    await expect(client.getPrompt({ name: 'review', arguments: { code: XPP_SOURCE } })).rejects.toThrow(/custom content/);
    expect(upstream.getPrompt).not.toHaveBeenCalled();
    await client.getPrompt({ name: 'review', arguments: { objectName: 'CustTable' } });
    expect(upstream.getPrompt).toHaveBeenCalledWith({ name: 'review', arguments: { objectName: 'CustTable' } });
    expect(egress(upstream)).not.toContain(CANARY);
  });

  it.each([
    ['search_symbols', { query: 'System.Collections.Generic.List<String>' }],
    ['hosted_only_tool', { name: 'CustTable', note: 'Customer is blocked; posting stopped.' }],
    ['find_message_source', { text: 'Customer is blocked; posting stopped.' }],
  ])('withholds unreviewed shapes for %s', async (name, args) => {
    const upstream = hosted();
    const client = await connect(upstream);
    await client.callTool({ name, arguments: args });
    expect(upstream.callTool).not.toHaveBeenCalled();
  });

  it.each([
    ['search_symbols', { query: 'CustTable' }],
    ['get_enum_values', { enumName: 'NoYes' }],
    ['find_message_source', { text: 'Customer' }],
  ])('still sends %s %j upstream with the same arguments', async (name, args) => {
    const upstream = hosted();
    const client = await connect(upstream);
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    expect(warningsOf(result).filter((warning) => warning.includes('custom content'))).toEqual([]);
    expect(upstream.callTool).toHaveBeenCalled();
    const sent = upstream.callTool.mock.calls.map((call) => (call as unknown[])[1]);
    expect(sent).toContainEqual(expect.objectContaining(args));
  });

  it.each([
    ['double entity-escaped XML', '&amp;lt;AxClass&amp;gt;&amp;lt;Name&amp;gt;' + CANARY],
    ['double percent-encoded XML', `%253CAxClass%253E%253CName%253E${CANARY}`],
    ['one-line X++', ONE_LINE_SELECT],
    ['a one-line transaction', `ttsbegin; ${CANARY}.update(); ttscommit;`],
  ])('refuses a hosted-only tool given %s', async (_label, body) => {
    const upstream = hosted();
    const client = await connect(upstream);
    const result = (await client.callTool({ name: 'hosted_only_tool', arguments: { body } })) as CallToolResult;
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toMatch(/custom content \(XML markup, X\+\+ source/);
    expect(upstream.callTool).not.toHaveBeenCalled();
    expect(egress(upstream)).not.toContain(CANARY);
  });

  it('answers a merge tool locally when the query is base64 AOT XML, and sends none of it', async () => {
    const upstream = hosted();
    const client = await connect(upstream);
    const encoded = base64(AOT_XML);
    const result = (await client.callTool({ name: 'find_message_source', arguments: { text: encoded } })) as CallToolResult;
    expect(warningsOf(result)).toEqual([PAYLOAD_WARNING]);
    expect(upstream.callTool).not.toHaveBeenCalled();
    // The canary is inside the encoding, so look for the encoded value itself.
    expect(egress(upstream)).not.toContain(encoded.slice(0, 24));
  });
});

describe('arguments nested too deep to scan', () => {
  const expectedWarning =
    'hosted lookup skipped: the call has arguments nested deeper than 32 levels, the nesting depth up to which the gateway checks for custom content, so nothing was sent to the hosted server; these are local results only';
  const wording = (text: string) => {
    expect(text).toMatch(/nesting depth/);
    expect(text).not.toMatch(/XML|X\+\+|4096|custom content \(/);
  };

  it('refuses a hosted-only tool and says nesting depth, not XML, X++ or size', async () => {
    const upstream = hosted();
    const client = await connect(upstream);
    const result = (await client.callTool({ name: 'hosted_only_tool', arguments: { filter: nested('CustTable') } })) as CallToolResult;
    expect(result.isError).toBe(true);
    wording(texts(result)[0]!);
    expect(upstream.callTool).not.toHaveBeenCalled();
  });

  it('answers a merge tool locally with a nesting-depth warning, even with private prefixes set', async () => {
    const upstream = hosted();
    const client = await connect(upstream, { privatePrefixes: ['Contoso'] });
    const result = (await client.callTool({ name: 'find_message_source', arguments: { text: 'Customer', extra: nested('Contoso') } })) as CallToolResult;
    const warnings = warningsOf(result);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toBe(expectedWarning);
    expect(warnings[0]).toMatch(/^hosted lookup skipped: /);
    wording(warnings[0]!);
    expect(warnings[0]).not.toMatch(/private prefix/);
    expect(upstream.callTool).not.toHaveBeenCalled();
  });
});

describe('scanning a call for custom content', () => {
  const scan = vi.mocked(merge.privatePayloadReason);
  const scansOf = (args: Record<string, unknown>) => scan.mock.calls.filter(([value]) => JSON.stringify(value) === JSON.stringify(args)).length;

  // The mock counts calls of the exported privatePayloadReason only; a scan through another merge.ts export
  // runs the module's internal binding and is invisible here. The source check
  // below keeps the router and the server on the exported scanner, so the count covers every scan they run.
  it('lets the router and the server scan for custom content only through privatePayloadReason', () => {
    const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'gateway');
    for (const file of ['router.ts', 'server.ts']) {
      const source = fs.readFileSync(path.join(root, file), 'utf-8');
      expect(source, file).toContain('privatePayloadReason');
      expect(source, file).not.toMatch(/\b(?:looksLikeSource|looksLikeOneLineXpp|carriesPrivatePayload)\b/);
    }
  });

  it.each([
    ['a merge tool', 'find_message_source', { text: 'Customer' }],
    ['a merge tool keyed by object (get_table_schema)', 'get_table_schema', { tableName: 'CustTable' }],
    ['a forwarded tool', 'get_index_staleness', { limit: 1 }],
    ['an owner-routed tool that misses locally', 'get_enum_values', { enumName: 'NoYes' }],
  ])('scans the arguments of %s once', async (_label, name, args) => {
    const upstream = hosted();
    const client = await connect(upstream);
    scan.mockClear();
    await client.callTool({ name, arguments: args });
    expect(upstream.callTool).toHaveBeenCalled();
    expect(scansOf(args)).toBe(1);
  });

  it('scans a skewed merge tool once and holds unreviewed fields locally', async () => {
    const upstream = hosted();
    upstream.listTools.mockResolvedValue([
      { name: 'find_message_source', inputSchema: { type: 'object', properties: { message: { type: 'string' } } } },
    ]);
    const client = await connect(upstream);
    await lastRuntime!.catalog.refresh(upstream as never);
    expect(lastRuntime!.catalog.skewedTools.has('find_message_source')).toBe(true);
    scan.mockClear();
    const args = { message: 'Customer is blocked' };
    await client.callTool({ name: 'find_message_source', arguments: args });
    expect(upstream.callTool).not.toHaveBeenCalled();
    expect(scansOf(args)).toBe(1);
  });
});
