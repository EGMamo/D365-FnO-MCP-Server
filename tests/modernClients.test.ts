import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { McpServer } from '@modelcontextprotocol/server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { z } from 'zod';
import { createHttpApp, startHttpServer, type SessionContext } from '../src/server/httpTransport.js';
import { CallerStateStore } from '../src/server/callerState.js';
import { digestKey, type RegistryKeys } from '../src/server/apiKeys.js';

const API_KEY = 'modern-api-key-1234567890-abcdefghijklmn';
const SECOND_KEY = 'modern-second-key-0987654321-zyxwvutsrqp';
const MODERN = { versionNegotiation: { mode: { pin: '2026-07-28' } } } as const;

const listeners: Server[] = [];
const clients: Client[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
  await Promise.all(listeners.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.close(() => resolve());
          s.closeAllConnections();
        })
    ));
});

/** A server whose one tool counts calls in the caller's state and reports what the transport told it. */
function factory(contexts: (SessionContext | undefined)[], states = new CallerStateStore(() => ({ calls: 0 }))) {
  return (context?: SessionContext) => {
    contexts.push(context);
    const state = context?.scope === 'request' && context.callerKey ? states.get(context.callerKey) : { calls: 0 };
    const server = new McpServer({ name: 'modern-test', version: '0.0.0' });
    server.registerTool(
      'count',
      { description: 'Counts calls for the caller.', inputSchema: z.object({ by: z.number().int() }) },
      async ({ by }) => {
        state.calls += by;
        return { content: [{ type: 'text', text: String(state.calls) }] };
      }
    );
    return server;
  };
}

function options() {
  return {
    port: 0,
    apiKeys: [
      { name: 'test', key: API_KEY },
      { name: 'second', key: SECOND_KEY },
    ],
    version: '0.1.0',
    rateLimitMaxRequests: 10_000,
    rateLimitWindowMs: 60_000,
    requestTimeoutMs: 5_000,
    trustProxyHops: 0,
    maxConcurrentSessions: 100,
    sessionIdleTimeoutMs: 60_000,
  };
}

async function listen(
  contexts: (SessionContext | undefined)[],
  registryKeys?: RegistryKeys,
  limits: { maxOpenRequests?: number; maxOpenRequestsPerApiKey?: number } = {}
) {
  const app = createHttpApp(factory(contexts), { ...options(), ...limits, ...(registryKeys ? { registryKeys } : {}) });
  const server = await new Promise<Server>((resolve) => {
    const created = app.listen(0, '127.0.0.1', () => resolve(created));
  });
  listeners.push(server);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, sessions: app.locals.sessions as Map<string, unknown> };
}

async function connect(url: string, key: string, modern: boolean, headers: Record<string, string> = {}): Promise<Client> {
  const client = new Client({ name: 'modern-client', version: '1.0.0' }, modern ? MODERN : {});
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { 'X-API-Key': key, ...headers } } }));
  clients.push(client);
  return client;
}

const text = (result: Awaited<ReturnType<Client['callTool']>>): string =>
  (result.content as { type: string; text: string }[])[0].text;

describe('2026-07-28 clients over HTTP', () => {
  it('serves a modern client per request, with no session, and keeps its state across requests by API key', async () => {
    const contexts: (SessionContext | undefined)[] = [];
    const { url, sessions } = await listen(contexts);
    const client = await connect(url, API_KEY, true, { 'X-D365-Client-SDK-Version': '10.0.2177.20' });
    expect(client.getProtocolEra()).toBe('modern');

    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['count']);
    expect(text(await client.callTool({ name: 'count', arguments: { by: 2 } }))).toBe('2');
    expect(text(await client.callTool({ name: 'count', arguments: { by: 3 } }))).toBe('5');
    expect(sessions.size).toBe(0);

    const requestContexts = contexts.filter((context) => context?.scope === 'request');
    expect(requestContexts.length).toBeGreaterThanOrEqual(3);
    for (const context of requestContexts) {
      expect(context).toEqual({ scope: 'request', callerKey: digestKey(API_KEY), clientSdkVersion: '10.0.2177.20' });
    }

    // Another key is another caller, with its own state.
    const other = await connect(url, SECOND_KEY, true);
    expect(text(await other.callTool({ name: 'count', arguments: { by: 1 } }))).toBe('1');
  });

  it('refuses a modern client without a valid API key', async () => {
    const { url } = await listen([]);
    await expect(connect(url, 'wrong-key', true)).rejects.toThrow();
  });

  it('rejects invalid arguments from a modern client with the tool error, not a crash', async () => {
    const { url } = await listen([]);
    const client = await connect(url, API_KEY, true);
    const result = await client.callTool({ name: 'count', arguments: { by: 'two' } });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain('Invalid arguments for tool count');
  });

  it('still gives a 2025-era client its own session next to modern clients', async () => {
    const contexts: (SessionContext | undefined)[] = [];
    const { url, sessions } = await listen(contexts);
    const modern = await connect(url, API_KEY, true);
    const legacy = await connect(url, API_KEY, false);
    expect(legacy.getProtocolEra()).toBe('legacy');
    expect(sessions.size).toBe(1);

    expect(text(await legacy.callTool({ name: 'count', arguments: { by: 4 } }))).toBe('4');
    // The session keeps its own state; the modern caller's state is separate.
    expect(text(await modern.callTool({ name: 'count', arguments: { by: 1 } }))).toBe('1');
    expect(contexts.filter((context) => context?.scope !== 'request')).toHaveLength(1);
  });

  it('tells a listening modern client that the tool list changed', async () => {
    const running = startHttpServer(factory([]), { ...options(), host: '127.0.0.1' });
    listeners.push(running.server);
    await running.listening;
    const url = `http://127.0.0.1:${(running.server.address() as AddressInfo).port}/mcp`;
    const client = await connect(url, API_KEY, true);
    const changed = new Promise<void>((resolve) => client.setNotificationHandler('notifications/tools/list_changed', () => resolve()));
    const subscription = await client.listen({ toolsListChanged: true });
    expect(subscription.honoredFilter.toolsListChanged).toBe(true);

    running.notifyToolsChanged();
    await changed;
    await subscription.close();
    running.closeAllSessions();
  });

  it('counts the open requests of a key: an open event stream at the cap refuses that key, not another', async () => {
    const { url } = await listen([], undefined, { maxOpenRequestsPerApiKey: 1 });
    const client = await connect(url, API_KEY, true);
    const subscription = await client.listen({ toolsListChanged: true });

    const refused = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'X-API-Key': API_KEY, 'MCP-Protocol-Version': '2026-07-28' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } } }),
    });
    await expect(client.callTool({ name: 'count', arguments: { by: 1 } })).rejects.toThrow();
    const other = await connect(url, SECOND_KEY, true);
    expect(text(await other.callTool({ name: 'count', arguments: { by: 1 } }))).toBe('1');

    await subscription.close();
    // The slot is free once the stream has closed on the server.
    await expect.poll(async () => client.callTool({ name: 'count', arguments: { by: 1 } }).then(text, () => 'refused')).toBe('1');
    expect(refused.status).toBe(429);
    expect(refused.headers.get('retry-after')).toBe('2');
  });

  it('refuses every key with 503 once the total of open requests is reached', async () => {
    const { url } = await listen([], undefined, { maxOpenRequests: 1, maxOpenRequestsPerApiKey: 0 });
    const client = await connect(url, API_KEY, true);
    const subscription = await client.listen({ toolsListChanged: true });
    const other = new Client({ name: 'modern-client', version: '1.0.0' }, MODERN);
    clients.push(other);
    await expect(
      other.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { 'X-API-Key': SECOND_KEY } } })).then(() => other.listTools())
    ).rejects.toThrow();
    await subscription.close();
  });

  it('ends the open subscription stream of a registry key once the key is revoked', async () => {
    const registryKey = 'registry-modern-key-abcdef0123456789-abcdef';
    let keys = new Map([[digestKey(registryKey), 'dev']]);
    const listeners: (() => void)[] = [];
    const { url } = await listen([], {
      developerKeys: () => keys,
      onChange: (listener) => {
        listeners.push(listener);
        return () => undefined;
      },
    });
    const client = await connect(url, registryKey, true);
    const subscription = await client.listen({ toolsListChanged: true });

    keys = new Map();
    for (const listener of listeners) listener();
    expect(await subscription.closed).toBe('remote');
    await expect(client.listTools()).rejects.toThrow();
  });
});
