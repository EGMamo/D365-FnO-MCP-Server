import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/client';
import type { Tool } from '@modelcontextprotocol/client';
import { GatewayConfigError } from '../src/gateway/config.js';
import { captureLocalTools } from '../src/gateway/localTools.js';
import { MAX_SHARED_UPSTREAMS, SHARED_UPSTREAM_IDLE_MS, createGatewayRuntime, createGatewayServer, HostedCatalog, type GatewayRuntime } from '../src/gateway/server.js';
import { UpstreamUnavailableError, type UpstreamSession } from '../src/gateway/upstream.js';
import { CLIENT_SDK_VERSION_HEADER } from '../src/indexer/appVersion.js';
import type { GatewayConfig, LocalIndex, LocalTools, UpstreamPort } from '../src/gateway/types.js';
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

const HOSTED_KEY = 'hosted-secret-key-0123456789-abcdefghijklmnop';

const baseConfig: GatewayConfig = {
  hostedUrl: 'https://hosted.example/mcp',
  hostedApiKey: HOSTED_KEY,
  customMetadataDir: workspace.customMetadataDir,
  localIndexDbPath: ':memory:',
  standardIndexDbPath: null,
  port: 3101,
  host: '127.0.0.1',
  token: 'gateway-token-0123456789-abcdefghijklmnopqrstu',
  tokenFile: null,
  appVersion: '10.0.2095.13',
  privatePrefixes: [] as string[],
  forwardPolicy: 'open',
  upstreamTimeoutMs: 5_000,
  reindexTtlMs: 60_000,
  workspace,
};

function localSide(): { local: LocalTools; localIndex: LocalIndex } {
  const db = seedDb([]);
  const localIndex = { db, customDir: workspace.customMetadataDir, status: () => ({}) } as unknown as LocalIndex;
  return { local: captureLocalTools(db, localIndex, workspace), localIndex };
}

/** The hosted connection a session opens; every relay method is a spy the test programs. */
function fakeUpstream() {
  return {
    isAvailable: () => true,
    serverVersion: '1.0.0',
    lastError: null,
    listTools: vi.fn(async (): Promise<Tool[]> => []),
    callTool: vi.fn(),
    listResources: vi.fn(async (_params?: { cursor?: string }) => ({ resources: [{ uri: 'd365kb://hosted/a', name: 'a' }] })),
    readResource: vi.fn(async ({ uri }: { uri: string }) => ({ contents: [{ uri, text: 'hosted text' }] })),
    listPrompts: vi.fn(async (_params?: { cursor?: string }) => ({ prompts: [{ name: 'review' }] })),
    getPrompt: vi.fn(async ({ name }: { name: string }) => ({
      messages: [{ role: 'user' as const, content: { type: 'text' as const, text: `prompt ${name}` } }],
    })),
    close: vi.fn(async () => undefined),
  };
}

type FakeUpstream = ReturnType<typeof fakeUpstream>;

/** A runtime whose hosted connections are fakes, so each relay can be driven without a network. */
function fakeRuntime(upstream: FakeUpstream): GatewayRuntime & { opened: (string | null | undefined)[]; shared: (string | null | undefined)[]; returned: unknown[]; released: unknown[] } {
  const { local, localIndex } = localSide();
  const opened: (string | null | undefined)[] = [];
  const shared: (string | null | undefined)[] = [];
  const returned: unknown[] = [];
  const released: unknown[] = [];
  return {
    config: baseConfig,
    localIndex,
    local,
    standardNames: null,
    catalog: new HostedCatalog(local),
    layered: null,
    openUpstream(clientSdkVersion) {
      opened.push(clientSdkVersion);
      return upstream as unknown as UpstreamSession;
    },
    sharedUpstream(clientSdkVersion) {
      shared.push(clientSdkVersion);
      return upstream as unknown as UpstreamSession;
    },
    returnSharedUpstream(session) {
      returned.push(session);
    },
    releaseUpstream(session) {
      released.push(session);
    },
    hosted: () => ({ reachable: true, lastError: null }),
    closeUpstreams: async () => undefined,
    opened,
    shared,
    returned,
    released,
  };
}

const clients: Client[] = [];

async function connect(runtime: GatewayRuntime, clientSdkVersion?: string | null, scope: 'session' | 'request' = 'session'): Promise<Client> {
  const server = createGatewayServer(runtime, { clientSdkVersion, scope });
  const client = new Client({ name: 'relay-test', version: '0.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  clients.push(client);
  return client;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

describe('gateway resource and prompt relay', () => {
  it('relays resources and prompts to the hosted server, passing the cursor only when one is given', async () => {
    const upstream = fakeUpstream();
    const client = await connect(fakeRuntime(upstream));

    expect((await client.listResources()).resources).toEqual([{ uri: 'd365kb://hosted/a', name: 'a' }]);
    await client.listResources({ cursor: 'page-2' });
    expect(upstream.listResources.mock.calls).toEqual([[undefined], [{ cursor: 'page-2' }]]);

    const read = await client.readResource({ uri: 'd365kb://hosted/a' });
    expect(read.contents).toEqual([{ uri: 'd365kb://hosted/a', text: 'hosted text' }]);

    expect((await client.listPrompts()).prompts).toEqual([{ name: 'review' }]);
    await client.listPrompts({ cursor: 'p2' });
    expect(upstream.listPrompts.mock.calls).toEqual([[undefined], [{ cursor: 'p2' }]]);

    const prompt = await client.getPrompt({ name: 'review', arguments: { table: 'CustTable' } });
    expect(prompt.messages[0].content).toEqual({ type: 'text', text: 'prompt review' });
    expect(upstream.getPrompt).toHaveBeenCalledWith({ name: 'review', arguments: { table: 'CustTable' } });
  });

  it('offers no resource templates of its own', async () => {
    const client = await connect(fakeRuntime(fakeUpstream()));
    expect((await client.listResourceTemplates()).resourceTemplates).toEqual([]);
  });

  it('lists nothing, instead of failing, while the hosted server is unreachable', async () => {
    const upstream = fakeUpstream();
    const down = new UpstreamUnavailableError('The hosted MCP server at hosted.example is unreachable (ECONNREFUSED).');
    upstream.listResources.mockRejectedValue(down);
    upstream.listPrompts.mockRejectedValue(down);
    const client = await connect(fakeRuntime(upstream));

    expect((await client.listResources()).resources).toEqual([]);
    expect((await client.listPrompts()).prompts).toEqual([]);
  });

  it('surfaces an unreachable hosted server on a read or get as an internal error with the safe message', async () => {
    const upstream = fakeUpstream();
    const down = new UpstreamUnavailableError('The hosted MCP server at hosted.example did not respond within 5000 ms.');
    upstream.readResource.mockRejectedValue(down);
    upstream.getPrompt.mockRejectedValue(down);
    const client = await connect(fakeRuntime(upstream));

    await expect(client.readResource({ uri: 'd365kb://hosted/a' })).rejects.toMatchObject({
      code: ProtocolErrorCode.InternalError,
      message: down.message,
    });
    await expect(client.getPrompt({ name: 'review' })).rejects.toMatchObject({ code: ProtocolErrorCode.InternalError });
  });

  it('keeps the code and the message of a hosted protocol error', async () => {
    const upstream = fakeUpstream();
    upstream.readResource.mockRejectedValue(new ProtocolError(ProtocolErrorCode.InvalidParams, 'Resource d365kb://nope not found'));
    upstream.listResources.mockRejectedValue(new ProtocolError(ProtocolErrorCode.MethodNotFound, 'Method not found'));
    const client = await connect(fakeRuntime(upstream));

    const error = await client.readResource({ uri: 'd365kb://nope' }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProtocolError);
    expect((error as ProtocolError).code).toBe(ProtocolErrorCode.InvalidParams);
    // SDK v2 relays the message verbatim on every hop; v1 added an "MCP error <code>: " prefix on each.
    expect((error as ProtocolError).message).toBe('Resource d365kb://nope not found');

    // A list relays a protocol error too: only an unreachable hosted server becomes an empty list.
    await expect(client.listResources()).rejects.toMatchObject({ code: ProtocolErrorCode.MethodNotFound });
  });

  it('strips secrets and paths from an unexpected hosted failure before the agent sees it', async () => {
    const upstream = fakeUpstream();
    upstream.getPrompt.mockRejectedValue(new Error(`boom at https://hosted.example/mcp with api_key=${HOSTED_KEY} in /srv/app/index.js`));
    const client = await connect(fakeRuntime(upstream));

    const error = (await client.getPrompt({ name: 'review' }).catch((caught: unknown) => caught)) as ProtocolError;
    expect(error.code).toBe(ProtocolErrorCode.InternalError);
    expect(error.message).not.toContain(HOSTED_KEY);
    expect(error.message).not.toContain('hosted.example');
    expect(error.message).not.toContain('/srv/app');
    expect(error.message).toContain('boom at <url>');
  });
});

describe('gateway session lifecycle', () => {
  it('opens one hosted connection per session, on first use, with the client SDK version, and releases it on close', async () => {
    const upstream = fakeUpstream();
    const runtime = fakeRuntime(upstream);
    const client = await connect(runtime, '10.0.2177.20');
    expect(runtime.opened).toEqual([]);

    await client.listPrompts();
    await client.listResources();
    expect(runtime.opened).toEqual(['10.0.2177.20']);

    await client.close();
    await vi.waitFor(() => expect(runtime.released).toEqual([upstream]));
  });

  it('releases nothing when a session closes without ever using the hosted server', async () => {
    const runtime = fakeRuntime(fakeUpstream());
    const client = await connect(runtime);
    await client.close();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(runtime.opened).toEqual([]);
    expect(runtime.released).toEqual([]);
  });

  it('tells a connected agent to list tools again once the hosted list arrives', async () => {
    const upstream = fakeUpstream();
    const runtime = fakeRuntime(upstream);
    const client = await connect(runtime);
    const changed = vi.fn();
    client.setNotificationHandler('notifications/tools/list_changed', changed);

    await runtime.catalog.refresh(upstream as unknown as UpstreamPort);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  });
});

describe('gateway 2026-era requests', () => {
  it('borrow the shared hosted connection for their SDK version, hand it back when done and never release it', async () => {
    const upstream = fakeUpstream();
    const runtime = fakeRuntime(upstream);
    const client = await connect(runtime, '10.0.2177.20', 'request');
    await client.listPrompts();
    await client.listResources();
    expect(runtime.shared).toEqual(['10.0.2177.20']);
    expect(runtime.opened).toEqual([]);

    await client.close();
    await vi.waitFor(() => expect(runtime.returned).toEqual([upstream]));
    expect(runtime.released).toEqual([]);
  });

  it('leave list changes to the HTTP layer instead of each per-request server', async () => {
    const upstream = fakeUpstream();
    const runtime = fakeRuntime(upstream);
    const client = await connect(runtime, null, 'request');
    const changed = vi.fn();
    client.setNotificationHandler('notifications/tools/list_changed', changed);

    await runtime.catalog.refresh(upstream as unknown as UpstreamPort);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(changed).not.toHaveBeenCalled();
  });
});

describe('gateway runtime connections', () => {
  it('turns a hosted setting the connection rejects into a config problem that names the variable, not the value', () => {
    const { local, localIndex } = localSide();
    const runtime = createGatewayRuntime({ ...baseConfig, hostedApiKey: 'has a space' }, localIndex, local);

    const error = (() => {
      try {
        runtime.openUpstream(null);
      } catch (caught) {
        return caught;
      }
      return null;
    })();
    expect(error).toBeInstanceOf(GatewayConfigError);
    expect((error as GatewayConfigError).problems).toEqual([
      'D365_HOSTED_API_KEY: must be non-empty printable ASCII without whitespace',
    ]);
    expect((error as GatewayConfigError).message).not.toContain('has a space');
  });

  it('sends the client SDK version upstream, falling back to D365_APP_VERSION for one the hosted server cannot accept', async () => {
    const { local, localIndex } = localSide();
    const runtime = createGatewayRuntime(baseConfig, localIndex, local);
    const sentVersion = (upstream: UpstreamSession): string | undefined =>
      (upstream as unknown as { headers: Record<string, string> }).headers[CLIENT_SDK_VERSION_HEADER];

    expect(sentVersion(runtime.openUpstream(' 10.0.2177.20 '))).toBe('10.0.2177.20');
    // Not printable ASCII, or over the header limit: passing either through would fail the connection's own validation.
    expect(sentVersion(runtime.openUpstream('10.0.\u00e9'))).toBe(baseConfig.appVersion);
    expect(sentVersion(runtime.openUpstream('9'.repeat(65)))).toBe(baseConfig.appVersion);
    expect(sentVersion(runtime.openUpstream(null))).toBe(baseConfig.appVersion);
    // Neither side declares one: no header at all rather than an empty one.
    const silent = createGatewayRuntime({ ...baseConfig, appVersion: '' }, localIndex, local);
    expect(sentVersion(silent.openUpstream(undefined))).toBeUndefined();
    await runtime.closeUpstreams();
    await silent.closeUpstreams();
  });

  it('keeps one shared connection per declared SDK version for 2026-era requests and closes it on shutdown', async () => {
    const { local, localIndex } = localSide();
    const runtime = createGatewayRuntime(baseConfig, localIndex, local);
    const first = runtime.sharedUpstream('10.0.2177.20');
    expect(runtime.sharedUpstream(' 10.0.2177.20 ')).toBe(first);
    const fallback = runtime.sharedUpstream(null);
    expect(fallback).not.toBe(first);
    // A version the hosted server cannot accept falls back to D365_APP_VERSION, so it shares that connection.
    expect(runtime.sharedUpstream('10.0.\u00e9')).toBe(fallback);
    const close = vi.spyOn(first, 'close');

    await runtime.closeUpstreams();
    expect(close).toHaveBeenCalledTimes(1);
    // After shutdown a new request gets a fresh connection rather than the closed one.
    expect(runtime.sharedUpstream('10.0.2177.20')).not.toBe(first);
    await runtime.closeUpstreams();
  });

  it('closes shared connections that went unused or fell past the cap, so changing versions cannot pile them up', async () => {
    vi.useFakeTimers();
    try {
      const { local, localIndex } = localSide();
      const runtime = createGatewayRuntime(baseConfig, localIndex, local);
      const borrow = (version: string): UpstreamSession => {
        const upstream = runtime.sharedUpstream(version);
        runtime.returnSharedUpstream(upstream);
        return upstream;
      };
      const idle = borrow('10.0.1.1');
      const closeIdle = vi.spyOn(idle, 'close');
      vi.advanceTimersByTime(SHARED_UPSTREAM_IDLE_MS + 1);
      const fresh = borrow('10.0.2.1');
      expect(closeIdle).toHaveBeenCalledTimes(1);
      expect(borrow('10.0.1.1')).not.toBe(idle);

      const closes = [];
      for (let build = 0; build < MAX_SHARED_UPSTREAMS; build++) {
        vi.advanceTimersByTime(1);
        closes.push(vi.spyOn(borrow(`10.0.3.${build}`), 'close'));
      }
      // fresh and the reopened 10.0.1.1 were the least recently used: both make way for the newer versions.
      expect(closes.every((close) => close.mock.calls.length === 0)).toBe(true);
      expect(borrow('10.0.2.1')).not.toBe(fresh);
      await runtime.closeUpstreams();
    } finally {
      vi.useRealTimers();
    }
  });

  it('never cuts off a shared connection a request is still using: it closes once handed back', async () => {
    const { local, localIndex } = localSide();
    const runtime = createGatewayRuntime(baseConfig, localIndex, local);
    const busy = runtime.sharedUpstream('10.0.9.9');
    const closeBusy = vi.spyOn(busy, 'close');
    for (let build = 0; build < MAX_SHARED_UPSTREAMS; build++) runtime.returnSharedUpstream(runtime.sharedUpstream(`10.0.4.${build}`));
    // Out of the cache, so the next request for that version gets a new connection, but still open for its call.
    expect(closeBusy).not.toHaveBeenCalled();
    const next = runtime.sharedUpstream('10.0.9.9');
    expect(next).not.toBe(busy);
    runtime.returnSharedUpstream(next);

    runtime.returnSharedUpstream(busy);
    expect(closeBusy).toHaveBeenCalledTimes(1);
    // Handing it back twice changes nothing.
    runtime.returnSharedUpstream(busy);
    expect(closeBusy).toHaveBeenCalledTimes(1);
    await runtime.closeUpstreams();
  });

  it('reports a lost session as the hosted state and closes every open connection on shutdown', async () => {
    const { local, localIndex } = localSide();
    const runtime = createGatewayRuntime(baseConfig, localIndex, local);
    expect(runtime.hosted()).toEqual({ reachable: true, lastError: null });

    const upstream = runtime.openUpstream(null);
    const close = vi.spyOn(upstream, 'close');
    vi.spyOn(upstream, 'lastError', 'get').mockReturnValue('The hosted MCP server at hosted.example closed the connection.');
    expect(runtime.hosted()).toEqual({
      reachable: false,
      lastError: 'The hosted MCP server at hosted.example closed the connection.',
    });

    await runtime.closeUpstreams();
    expect(close).toHaveBeenCalledTimes(1);
    expect(runtime.hosted()).toEqual({ reachable: true, lastError: null });
  });
});

describe('gateway tool annotations', () => {
  // Spelled out here, not imported, so a change to the shared constant has to change this test too.
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

  it('lists every local tool as read-only while the hosted server cannot be reached', async () => {
    const upstream = fakeUpstream();
    upstream.listTools.mockRejectedValue(new UpstreamUnavailableError('The hosted MCP server at hosted.example is unreachable (ECONNREFUSED).'));
    const client = await connect(fakeRuntime(upstream));

    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name)).toContain('local_index_status');
    for (const tool of tools) expect(tool.annotations, tool.name).toEqual(readOnly);
  });

  it('marks the gateway-only tool read-only and passes hosted tools through exactly as received', async () => {
    const upstream = fakeUpstream();
    const hostedAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
    upstream.listTools.mockResolvedValue([
      { name: 'hosted_writer', description: 'h', inputSchema: { type: 'object' as const }, annotations: hostedAnnotations },
      { name: 'hosted_plain', description: 'p', inputSchema: { type: 'object' as const } },
    ]);
    const client = await connect(fakeRuntime(upstream));

    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    expect(byName.get('local_index_status')?.annotations).toEqual(readOnly);
    expect(byName.get('hosted_writer')?.annotations).toEqual(hostedAnnotations);
    expect(byName.get('hosted_plain')?.annotations).toBeUndefined();
  });
});
