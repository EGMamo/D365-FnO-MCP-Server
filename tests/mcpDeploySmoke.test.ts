import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without type declarations
import * as smokeModule from '../scripts/mcp-deploy-smoke.mjs';

interface Expectations { bundleId?: string; pointerRevision?: number; applicationVersion?: string; usageStatus?: string }
interface SmokeOptions { mode: string; mcpUrl: string; statusUrl: string; apiKey: string; timeoutMs: number; expect: Expectations }
const smoke = smokeModule as {
  parseArguments(argv: string[], env: Record<string, string | undefined>): SmokeOptions;
  runSmoke(options: SmokeOptions, io?: { log?: (line: string) => void }): Promise<Record<string, unknown>>;
  statusBaseline(options: SmokeOptions): Promise<Record<string, unknown>>;
  main(argv: string[], env: Record<string, string | undefined>): Promise<number>;
};

const KEY = 'smoke-key-0123456789-abcdefghij';
const BUNDLE = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OLDER = 'sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

/** A stand-in for the hosted server: enough MCP over HTTP for the smoke run, configurable per test. */
const fake = {
  mode: 'json' as 'json' | 'sse',
  stats: {} as Record<string, unknown>,
  table: {} as Record<string, unknown>,
  toolError: undefined as string | undefined,
  /** The method (or `status`) whose answer never comes. */
  hang: undefined as string | undefined,
  status: {} as Record<string, unknown>,
  requests: [] as { method: string; rpc?: string; tool?: string; session?: string; protocol?: string; key?: string }[],
};

let server: http.Server;
let url: string;

function rpcAnswer(res: http.ServerResponse, message: object, sessionId?: string) {
  const headers: Record<string, string> = sessionId ? { 'mcp-session-id': sessionId } : {};
  if (fake.mode === 'sse') {
    res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream' });
    res.end(`event: message\nid: 1\ndata: ${JSON.stringify(message)}\n\n`);
  } else {
    res.writeHead(200, { ...headers, 'Content-Type': 'application/json' });
    res.end(JSON.stringify(message));
  }
}

beforeEach(async () => {
  fake.mode = 'json';
  fake.toolError = undefined;
  fake.hang = undefined;
  fake.requests = [];
  fake.stats = {
    totalObjects: 1000,
    applicationVersion: '10.0.2790.105',
    usageSnapshot: { status: 'not-imported', importedAt: null, rowCount: null },
    artifact: { source: 'azure-blob', bundleId: BUNDLE, pointerRevision: 7, createdAt: '2026-12-01T00:00:00Z', applicationVersion: '10.0.2790.105' },
  };
  fake.table = { name: 'CustTable', type: 'Table', model: 'ApplicationSuite', fields: [{ name: 'AccountNum' }], methods: [], xrefs: [], truncated: { fields: { returned: 1, total: 300 } } };
  fake.status = { status: 'ok', artifact: fake.stats.artifact };
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const rpc = body ? (JSON.parse(body) as { id?: number; method: string; params?: { name?: string } }) : undefined;
      fake.requests.push({
        method: req.method!, rpc: rpc?.method, tool: rpc?.params?.name,
        session: req.headers['mcp-session-id'] as string | undefined,
        protocol: req.headers['mcp-protocol-version'] as string | undefined,
        key: req.headers['x-api-key'] as string | undefined,
      });
      if (req.headers['x-api-key'] !== KEY) { res.writeHead(401).end(); return; }
      if (req.url === '/status') {
        if (fake.hang === 'status') return;
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(fake.status));
        return;
      }
      if (req.method === 'DELETE') { res.writeHead(200).end(); return; }
      if (!rpc) { res.writeHead(400).end(); return; }
      if (fake.hang && (fake.hang === rpc.method || fake.hang === rpc.params?.name)) return;
      if (rpc.method === 'initialize') {
        rpcAnswer(res, { jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'd365', version: '1' } } }, 'session-abc');
        return;
      }
      if (rpc.method === 'notifications/initialized') { res.writeHead(202).end(); return; }
      if (rpc.method === 'tools/call') {
        const text = rpc.params?.name === 'get_index_stats' ? JSON.stringify(fake.stats) : JSON.stringify(fake.table);
        const result = fake.toolError === rpc.params?.name
          ? { content: [{ type: 'text', text: 'boom' }], isError: true }
          : { content: [{ type: 'text', text }] };
        rpcAnswer(res, { jsonrpc: '2.0', id: rpc.id, result });
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function options(extra: string[] = [], env: Record<string, string> = { MCP_SMOKE_API_KEY: KEY }) {
  return smoke.parseArguments(['--url', url, ...extra], env);
}

async function run(extra: string[] = []) {
  const lines: string[] = [];
  const outcome = await smoke.runSmoke(options(extra), { log: (line) => lines.push(line) }).then(
    (bundle) => ({ bundle, error: undefined as Error | undefined }),
    (error: Error) => ({ bundle: undefined, error })
  );
  return { ...outcome, lines };
}

const deletes = () => fake.requests.filter((request) => request.method === 'DELETE');

describe('deploy smoke test', () => {
  it.each(['json', 'sse'] as const)('passes on a %s server and closes its session', async (mode) => {
    fake.mode = mode;
    const { bundle, error, lines } = await run([
      '--expect-bundle-id', BUNDLE, '--expect-pointer-revision', '7',
      '--expect-app-version', '10.0.2790.105', '--expect-usage-status', 'not-imported',
    ]);
    expect(error).toBeUndefined();
    expect(bundle).toEqual({ bundleId: BUNDLE, pointerRevision: 7, applicationVersion: '10.0.2790.105', usageStatus: 'not-imported' });
    expect(fake.requests.map((request) => request.rpc ?? request.method))
      .toEqual(['initialize', 'notifications/initialized', 'tools/call', 'tools/call', 'DELETE']);
    expect(fake.requests.filter((request) => request.rpc === 'tools/call').map((request) => request.tool)).toEqual(['get_index_stats', 'get_table_schema']);
    // Every request after initialize carries the session and the negotiated protocol.
    expect(fake.requests.slice(1).every((request) => request.session === 'session-abc' && request.protocol === '2025-03-26')).toBe(true);
    expect(lines.join('\n')).not.toContain(KEY);
    expect(lines.at(-1)).toBe('ok session closed');
  });

  it('fails on a tool error and still closes the session', async () => {
    fake.toolError = 'get_index_stats';
    const { error } = await run();
    expect(error?.message).toMatch(/get_index_stats returned a tool error/);
    expect(deletes()).toHaveLength(1);
  });

  it('fails when the bundle or the pointer revision differs from the approved one', async () => {
    const { error } = await run(['--expect-bundle-id', OLDER, '--expect-pointer-revision', '6']);
    expect(error?.message).toMatch(new RegExp(`bundleId ${BUNDLE}, expected ${OLDER}; pointerRevision 7, expected 6`));
    expect(deletes()).toHaveLength(1);
  });

  it('fails when the usage snapshot status differs', async () => {
    fake.stats = { ...fake.stats, usageSnapshot: { status: 'imported' } };
    expect((await run(['--expect-usage-status', 'not-imported'])).error?.message).toMatch(/usageSnapshot\.status imported, expected not-imported/);
  });

  it.each([
    [{ artifact: undefined }, /no artifact/],
    [{ artifact: { source: 'local', bundleId: 'b', pointerRevision: 1 } }, /not "azure-blob"/],
    [{ applicationVersion: '10.0.2790' }, /not a four-part version/],
    [{ artifact: { source: 'azure-blob', bundleId: ' ', pointerRevision: 1 } }, /bundleId is empty/],
    [{ artifact: { source: 'azure-blob', bundleId: 'bundle\nx', pointerRevision: 1 } }, /not sha256/],
    [{ artifact: { source: 'azure-blob', bundleId: BUNDLE, pointerRevision: 0 } }, /pointerRevision 0 is not a positive/],
  ])('fails on index stats %j', async (patch, message) => {
    fake.stats = { ...fake.stats, ...patch };
    expect((await run()).error?.message).toMatch(message);
  });

  it.each([
    [{ fields: [] }, /without a named field/],
    [{ fields: [{ label: 'x' }] }, /without a named field/],
    [{ name: 'VendTable' }, /not CustTable/],
    [{ type: 'View' }, /not Table/],
  ])('fails on a CustTable answer with %j', async (patch, message) => {
    fake.table = { ...fake.table, ...patch };
    const { error } = await run();
    expect(error?.message).toMatch(message);
    expect(deletes()).toHaveLength(1);
  });

  it('fails when the table is not found (a text answer, not JSON)', async () => {
    fake.table = 'Table CustTable not found.' as unknown as Record<string, unknown>;
    expect((await run()).error?.message).toMatch(/get_table_schema returned table/);
  });

  it('times out a request that never answers and still closes the session', async () => {
    fake.hang = 'get_table_schema';
    const started = Date.now();
    const { error } = await run(['--timeout-ms', '1000']);
    expect(error?.message).toBe('get_table_schema timed out after 1000 ms.');
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(deletes()).toHaveLength(1);
  });

  it('sends no DELETE when initialize itself fails', async () => {
    const { error } = await smoke.runSmoke(smoke.parseArguments(['--url', url], { MCP_SMOKE_API_KEY: 'wrong-key' }), { log: () => {} })
      .then(() => ({ error: undefined }), (e: Error) => ({ error: e }));
    expect(error?.message).toBe('initialize answered HTTP 401.');
    expect(deletes()).toHaveLength(0);
  });
});

describe('deploy smoke arguments', () => {
  it('reads the key only from MCP_SMOKE_API_KEY and normalises the URL', () => {
    const parsed = smoke.parseArguments(['--url', 'https://app.example.net/mcp/', '--expect-bundle-id', ''], { MCP_SMOKE_API_KEY: ` ${KEY} ` });
    expect(parsed).toMatchObject({ mcpUrl: 'https://app.example.net/mcp', statusUrl: 'https://app.example.net/status', apiKey: KEY, timeoutMs: 30_000, expect: {} });
    expect(() => smoke.parseArguments(['--url', 'https://h', '--api-key', KEY], { MCP_SMOKE_API_KEY: KEY })).toThrow(/never on the command line/);
    expect(() => smoke.parseArguments(['--url', 'https://h'], {})).toThrow(/MCP_SMOKE_API_KEY/);
    expect(() => smoke.parseArguments(['--url', 'http://app.example.net'], { MCP_SMOKE_API_KEY: KEY })).toThrow(/https/);
    expect(() => smoke.parseArguments(['--url', 'https://h', '--timeout-ms', '10'], { MCP_SMOKE_API_KEY: KEY })).toThrow(/1000 to 600000/);
    expect(() => smoke.parseArguments(['--url', 'https://h', '--expect-pointer-revision', '0'], { MCP_SMOKE_API_KEY: KEY })).toThrow(/positive/);
    expect(() => smoke.parseArguments(['--url', 'https://h', '--expect-bundle-id', 'other'], { MCP_SMOKE_API_KEY: KEY })).toThrow(/sha256/);
    expect(() => smoke.parseArguments(['--url', 'https://h', '--expect-usage-status', 'x;y'], { MCP_SMOKE_API_KEY: KEY })).toThrow(/status name/);
  });

  it('returns exit code 1 with a message, never the key', async () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (line: string) => errors.push(line);
    try {
      expect(await smoke.main(['--url', url, '--expect-bundle-id', OLDER], { MCP_SMOKE_API_KEY: KEY })).toBe(1);
    } finally {
      console.error = original;
    }
    expect(errors.join('\n')).toMatch(/Smoke test failed: get_index_stats does not match/);
    expect(errors.join('\n')).not.toContain(KEY);
  });
});

describe('status baseline', () => {
  it('reads the approved bundle from GET /status', async () => {
    expect(await smoke.statusBaseline(options(['--status-baseline'])))
      .toEqual({ bundleId: BUNDLE, pointerRevision: 7, applicationVersion: '10.0.2790.105' });
    expect(fake.requests).toEqual([expect.objectContaining({ method: 'GET', key: KEY })]);
  });

  it('also reports when the server process started, and leaves out a start time that is not a date', async () => {
    fake.status = { ...fake.status, server: { startedAt: '2026-12-26T16:45:00.000Z' } };
    expect(await smoke.statusBaseline(options(['--status-baseline']))).toMatchObject({ bundleId: BUNDLE, startedAt: '2026-12-26T16:45:00.000Z' });
    fake.status = { ...fake.status, server: { startedAt: 'soon' } };
    expect((await smoke.statusBaseline(options(['--status-baseline']))).startedAt).toBeUndefined();
  });

  it('refuses a status without a complete azure-blob artifact', async () => {
    fake.status = { status: 'ok', artifact: null };
    await expect(smoke.statusBaseline(options(['--status-baseline']))).rejects.toThrow(/no complete azure-blob artifact/);
  });
});
