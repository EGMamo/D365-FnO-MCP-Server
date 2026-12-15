import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { captureLocalTools } from '../src/gateway/localTools.js';
import { warningsOf } from '../src/gateway/merge.js';
import { MERGE_TOOL_NAMES, OWNER_ROUTED_TOOL_NAMES } from '../src/gateway/router.js';
import { createGatewayRuntime, createGatewayServer, type GatewayRuntime } from '../src/gateway/server.js';
import { computeSurfaceSkew, describeSurfaceSkew, KNOWN_HOSTED_TOOL_NAMES } from '../src/gateway/surface.js';
import type { UpstreamSession } from '../src/gateway/upstream.js';
import type { GatewayConfig, LocalIndex } from '../src/gateway/types.js';
import { CORE_TOOL_NAMES } from '../src/tools/profiles.js';
import { logger } from '../src/utils/logger.js';
import { listSurface } from './helpers/toolSurface.js';
import { seedDb } from './helpers/toolHarness.js';

const workspace = {
  workspaceDir: '',
  customMetadataDir: '/dev/null/CustomModels',
  targetProject: '',
  targetPackage: '',
  targetModel: '',
  targetSolution: '',
  writableModels: [],
};

const baseConfig: GatewayConfig = {
  hostedUrl: 'https://hosted.example/mcp',
  hostedApiKey: 'hosted-secret-key-0123456789-abcdefghijklmnop',
  customMetadataDir: workspace.customMetadataDir,
  localIndexDbPath: ':memory:',
  standardIndexDbPath: null,
  port: 3101,
  host: '127.0.0.1',
  token: 'gateway-token-0123456789-abcdefghijklmnopqrstu',
  tokenFile: null,
  appVersion: '10.0.2095.13',
  privatePrefixes: ['Contoso'],
  forwardPolicy: 'open',
  upstreamTimeoutMs: 5_000,
  reindexTtlMs: 60_000,
  workspace,
};

const ROUTED = [...MERGE_TOOL_NAMES, ...OWNER_ROUTED_TOOL_NAMES];
const hostedAnswer: CallToolResult = { content: [{ type: 'text', text: JSON.stringify([{ name: 'CustTable', type: 'Table' }]) }] };

let fullSurface: Tool[];
beforeAll(async () => {
  fullSurface = await listSurface({ profile: 'full' });
});

/** The full hosted surface with search_symbols published under another name, as a hosted server of a newer version might. */
const renamedSurface = (): Tool[] =>
  fullSurface.map((tool) => (tool.name === 'search_symbols' ? { ...tool, name: 'search_symbols_v2' } : tool));

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  vi.restoreAllMocks();
});

async function connect(hostedTools: Tool[], config: GatewayConfig = baseConfig, list = true) {
  const db = seedDb([]);
  const localIndex = { db, customDir: workspace.customMetadataDir, status: () => ({}), ensureFresh: async () => undefined } as unknown as LocalIndex;
  const local = captureLocalTools(db, localIndex, workspace);
  const upstream = {
    configured: true,
    isAvailable: () => true,
    serverVersion: null,
    lastError: null,
    listTools: vi.fn(async () => hostedTools),
    callTool: vi.fn(async () => hostedAnswer),
    close: vi.fn(async () => undefined),
  };
  // The real runtime (its status extras included), with the hosted connection replaced by the fake.
  const base = createGatewayRuntime(config, localIndex, local);
  const runtime: GatewayRuntime = { ...base, openUpstream: () => upstream as unknown as UpstreamSession };
  const catalog = base.catalog;
  const server = createGatewayServer(runtime);
  const client = new Client({ name: 'surface-skew-test', version: '0.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  clients.push(client);
  // Loads the hosted tool list, which runs the surface check.
  const listed = list ? (await client.listTools()).tools : [];
  return { client, upstream, catalog, listed };
}

/** The text of a result's first content item. */
const textOf = (result: CallToolResult): string => {
  const [first] = result.content;
  return first?.type === 'text' ? first.text : '';
};

const call = async (client: Client, name: string, args: Record<string, unknown>) =>
  (await client.callTool({ name, arguments: args })) as CallToolResult;

describe('computeSurfaceSkew', () => {
  it('finds nothing when the hosted server lists the surface this gateway was built for', () => {
    expect(computeSurfaceSkew(KNOWN_HOSTED_TOOL_NAMES, ROUTED, ['local_index_status'])).toEqual({ missing: [], unknown: [] });
    expect(describeSurfaceSkew({ missing: [], unknown: [] })).toBeNull();
  });

  it('reports a renamed merge tool as missing under its old name and unknown under the new one', () => {
    const hosted = KNOWN_HOSTED_TOOL_NAMES.map((name) => (name === 'find_references' ? 'find_declared_references' : name));
    const skew = computeSurfaceSkew(hosted, ROUTED, []);
    expect(skew).toEqual({ missing: ['find_references'], unknown: ['find_declared_references'] });
    expect(describeSurfaceSkew(skew)).toMatch(/does not list find_references.*find_declared_references.*renamed/);
  });

  it('does not report the tools a core-profile hosted server leaves out', () => {
    expect(computeSurfaceSkew(CORE_TOOL_NAMES, ROUTED, [])).toEqual({ missing: [], unknown: [] });
    const coreWithoutOne = CORE_TOOL_NAMES.filter((name) => name !== 'get_table_schema');
    expect(computeSurfaceSkew(coreWithoutOne, ROUTED, []).missing).toEqual(['get_table_schema']);
  });

  it('never counts the gateway own tools as unknown', () => {
    expect(computeSurfaceSkew([...KNOWN_HOSTED_TOOL_NAMES, 'local_index_status'], ROUTED, ['local_index_status']).unknown).toEqual([]);
  });
});

describe('gateway in front of a hosted server with a renamed merge tool', () => {
  it('warns once in the log and reports the skew in local_index_status', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const { client, catalog } = await connect(renamedSurface());

    expect(catalog.surfaceSkew).toEqual({ missing: ['search_symbols'], unknown: ['search_symbols_v2'] });
    const skewWarnings = warn.mock.calls.filter(([message]) => String(message).includes('hosted tool surface differs'));
    expect(skewWarnings).toHaveLength(1);
    expect(String(skewWarnings[0][0])).toContain('A tool may have been renamed');

    const status = JSON.parse(textOf(await call(client, 'local_index_status', {}))) as Record<string, unknown>;
    expect(status.surfaceSkew).toMatchObject({ missing: ['search_symbols'], unknown: ['search_symbols_v2'] });
    expect(String((status.surfaceSkew as { note: string }).note)).toContain('renamed');
  });

  it('forwards the unknown tool with a warning that the custom models are not included, instead of silently', async () => {
    const { client, upstream } = await connect(renamedSurface());
    const result = await call(client, 'search_symbols_v2', { query: 'CustTable' });

    expect(result.isError).toBeFalsy();
    expect(upstream.callTool).toHaveBeenCalledWith('search_symbols_v2', { query: 'CustTable' });
    const warnings = warningsOf(result);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^surface skew: search_symbols_v2 is not a tool this gateway knows/);
    expect(warnings[0]).toContain('custom models on this machine are not included');
  });

  it('warns for a cached unknown tool while the first catalog refresh is pending', async () => {
    const { client, upstream, catalog } = await connect(renamedSurface(), baseConfig, false);
    let finishRefresh!: (tools: Tool[]) => void;
    upstream.listTools.mockImplementationOnce(() => new Promise<Tool[]>((resolve) => { finishRefresh = resolve; }));

    const result = await call(client, 'search_symbols_v2', { query: 'CustTable' });
    expect(catalog.loaded).toBe(false);
    expect(upstream.callTool).toHaveBeenCalledWith('search_symbols_v2', { query: 'CustTable' });
    expect(warningsOf(result)).toEqual([expect.stringContaining('custom models on this machine are not included')]);

    finishRefresh(renamedSurface());
    await catalog.refresh(upstream as unknown as UpstreamSession);
  });

  it('still keeps private names home on the unknown tool', async () => {
    const { client, upstream } = await connect(renamedSurface());
    const result = await call(client, 'search_symbols_v2', { query: 'ContosoCustTable' });

    expect(upstream.callTool).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
  });

  it('adds no warning to a forwarded tool when the surfaces agree', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const { client, upstream, catalog } = await connect(fullSurface);
    expect(catalog.surfaceSkew).toEqual({ missing: [], unknown: [] });
    expect(warn.mock.calls.filter(([message]) => String(message).includes('hosted tool surface differs'))).toEqual([]);

    const result = await call(client, 'generate_kql_query', { scenario: 'batch-failures' });
    expect(upstream.callTool).toHaveBeenCalledTimes(1);
    expect(warningsOf(result)).toEqual([]);
  });
});

describe('gateway tool profile', () => {
  it('lists only the core tools and local_index_status, and refuses the others without sending them', async () => {
    const { client, upstream, listed } = await connect(fullSurface, { ...baseConfig, toolProfile: 'core' });
    expect(listed.map((tool) => tool.name).sort()).toEqual([...CORE_TOOL_NAMES, 'local_index_status'].sort());

    const refused = await call(client, 'generate_kql_query', { scenario: 'batch-failures' });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain('D365_TOOL_PROFILE is core');
    expect(upstream.callTool).not.toHaveBeenCalled();
  });

  it('lists every hosted tool plus local_index_status by default', async () => {
    const { listed } = await connect(fullSurface);
    expect(listed).toHaveLength(fullSurface.length + 1);
  });
});
