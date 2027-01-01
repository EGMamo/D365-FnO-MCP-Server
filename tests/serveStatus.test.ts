import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { INDEX_SCHEMA_VERSION, META_KEYS, openDb, setMeta } from '../src/indexer/db.js';
import { upsertObject } from './helpers/seedRows.js';
import { VERSION } from '../src/version.js';
import { publishBundle } from './helpers/bundleStore.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(repoRoot, 'src', 'index.ts');
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
/** 40 characters each, so a leak is easy to spot and both pass the length check. */
const aliceKey = 'serve-status-test-alice-key-'.padEnd(40, '0');
const defaultKey = 'serve-status-test-default-key-'.padEnd(40, '1');
const TIMEOUT_MS = 120_000;
const WAIT_MS = 90_000;
const BUILT_AT = '2026-10-24T22:10:00.000Z';
const CREATED_AT = '2026-10-24T21:40:00.000Z';

interface Serve {
  child: ChildProcess;
  stderr(): string;
}

let root: string;
const children: ChildProcess[] = [];
const clients: Client[] = [];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-serve-status-'));
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
  }
  // On Windows a process that just exited can hold its files for a moment, and the delete is refused (EPERM).
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** A store whose active bundle holds one object, and the settings that make `serve` run from it. */
function publishedStore(version = '10.0.2428.63', source = 'packages-dir'): { env: Record<string, string>; bundleId: string } {
  const dbPath = path.join(root, 'source.db');
  const db = openDb(dbPath);
  upsertObject(db, {
    type: 'Class',
    name: 'StatusFixture',
    package: 'ApplicationSuite',
    model: 'ApplicationSuite',
    file_path: path.join(root, 'Fixture.xml'),
    raw_xml: '<AxClass><Name>StatusFixture</Name></AxClass>',
    file_mtime: 1,
  });
  setMeta(db, META_KEYS.builtAt, BUILT_AT);
  setMeta(db, META_KEYS.serverVersion, VERSION);
  setMeta(db, META_KEYS.storeRawXml, '1');
  setMeta(db, META_KEYS.appVersionSource, source);
  db.close();
  const storePath = path.join(root, 'store');
  const bundleId = publishBundle({ dbPath, storePath, sourceRoot: root, version, createdAt: CREATED_AT });
  return { env: { D365_ARTIFACT_STORE_PATH: storePath, D365_INDEX_DB_PATH: path.join(root, 'runtime', 'active.db') }, bundleId };
}

/** Runs `serve` from source in a temp directory, so no repo `.env` is loaded and nothing needs a build. */
function startServe(extraEnv: Record<string, string>): Serve {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(
      (pair): pair is [string, string] => typeof pair[1] === 'string' && !/^(D365_|MCP_|DOTENV_)/.test(pair[0])
    )
  );
  const child = spawn(process.execPath, ['--import', tsx, entry, 'serve'], {
    cwd: root,
    env: {
      ...inherited,
      MCP_API_KEYS: `alice=${aliceKey}`,
      MCP_API_KEY: defaultKey,
      MCP_PORT: '0',
      // Loopback only: these keys are written in this file, so nothing else on the network may reach the server.
      MCP_HOST: '127.0.0.1',
      D365_KNOWLEDGE_FILTER: '0',
      ...extraEnv,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  children.push(child);
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  return { child, stderr: () => stderr };
}

/** The complete structured log lines so far. */
function logLines(stderr: string): Array<{ message?: string; port?: number }> {
  return stderr
    .split('\n')
    .slice(0, -1)
    .filter((line) => line.startsWith('{'))
    .map((line) => JSON.parse(line) as { message?: string; port?: number });
}

async function waitFor<T>(serve: Serve, probe: () => T | null, what: string): Promise<T> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const value = probe();
    if (value !== null) return value;
    const { exitCode, signalCode } = serve.child;
    if (exitCode !== null || signalCode !== null) {
      throw new Error(`serve exited (${exitCode ?? signalCode}) before ${what}. Log:\n${serve.stderr()}`);
    }
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}. Log:\n${serve.stderr()}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The port, once the server both listens and reports ready. */
async function readyPort(serve: Serve): Promise<number> {
  const port = await waitFor(
    serve,
    () => logLines(serve.stderr()).find((line) => line.message === 'MCP HTTP transport listening' && typeof line.port === 'number')?.port ?? null,
    'the listening log line'
  );
  await waitFor(serve, () => (logLines(serve.stderr()).some((line) => line.message === 'MCP server ready') ? true : null), 'the ready log line');
  return port;
}

interface StatusDocument {
  status: string;
  you: unknown;
  server: { version: string; startedAt: string; uptimeSeconds: number };
  index: unknown;
  artifact: unknown;
  sessions: unknown;
}

const statusOf = (port: number, key: string) => fetch(`http://127.0.0.1:${port}/status`, { headers: { 'X-API-Key': key } });

async function connect(port: number, key: string): Promise<Client> {
  const client = new Client({ name: 'serve-status-test', version: '1.0.0' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: { 'X-API-Key': key } } }));
  return client;
}

async function statsOf(client: Client): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name: 'get_index_stats', arguments: {} });
  const content = result.content;
  if (!Array.isArray(content) || content[0]?.type !== 'text') throw new Error('get_index_stats did not return text.');
  return JSON.parse(content[0].text as string) as Record<string, unknown>;
}

describe('a server tells what it is serving', () => {
  it('answers /status for an authenticated caller, and sends the indexed version in a header', async () => {
    const { env } = publishedStore();
    const serve = startServe(env);
    const port = await readyPort(serve);

    const res = await statusOf(port, aliceKey);
    const text = await res.text();
    const document = JSON.parse(text) as StatusDocument;

    expect(res.status).toBe(200);
    expect(res.headers.get('x-d365-index-version')).toBe('10.0.2428.63');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(document.status).toBe('ok');
    expect(document.you).toEqual({ keyName: 'alice' });
    expect(document.server.version).toBe(VERSION);
    expect(document.server.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(new Date(document.server.startedAt as string).getTime()).toBeLessThanOrEqual(Date.now());
    expect(document.index).toEqual({
      applicationVersion: '10.0.2428.63',
      applicationVersionSource: 'packages-dir',
      builtAt: BUILT_AT,
      schemaVersion: INDEX_SCHEMA_VERSION,
      objects: 1,
      labels: 0,
    });
    expect(document.sessions).toEqual({ active: 0, max: 100, maxPerKey: 10 });
    expect(text).not.toContain(aliceKey);
    expect(text).not.toContain(defaultKey);
    expect(text).not.toContain(root);
  }, TIMEOUT_MS);

  it('names the key that asked, whichever of the configured keys it is', async () => {
    const { env } = publishedStore();
    const serve = startServe(env);
    const port = await readyPort(serve);

    expect(((await (await statusOf(port, defaultKey)).json()) as { you: unknown }).you).toEqual({ keyName: 'default' });
    expect(((await (await statusOf(port, aliceKey)).json()) as { you: unknown }).you).toEqual({ keyName: 'alice' });
  }, TIMEOUT_MS);

  it('refuses /status without a key or with a wrong one, and sends no version to them', async () => {
    const { env } = publishedStore();
    const serve = startServe(env);
    const port = await readyPort(serve);

    const anonymous = await fetch(`http://127.0.0.1:${port}/status`);
    const wrong = await statusOf(port, 'wrong-key-wrong-key-wrong-key-wrong-key');

    expect(anonymous.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(anonymous.headers.get('x-d365-index-version')).toBeNull();
    expect(wrong.headers.get('x-d365-index-version')).toBeNull();
  }, TIMEOUT_MS);

  it('leaves /health exactly as it was', async () => {
    const { env } = publishedStore();
    const serve = startServe(env);
    const port = await readyPort(serve);

    const health = await fetch(`http://127.0.0.1:${port}/health`);

    expect(health.status).toBe(200);
    expect(await health.text()).toBe(`{"status":"ok","version":"${VERSION}"}`);
    expect(health.headers.get('x-d365-index-version')).toBeNull();
  }, TIMEOUT_MS);
});

describe('a server tells which bundle it activated', () => {
  it('describes the bundle with exactly the facts of its manifest and pointer, and no path', async () => {
    const { env, bundleId } = publishedStore('10.0.2500.1', 'configured');
    const serve = startServe(env);
    const port = await readyPort(serve);

    const res = await statusOf(port, aliceKey);
    const text = await res.text();
    const document = JSON.parse(text) as { status: string; artifact: unknown; index: Record<string, unknown> };

    expect(res.status).toBe(200);
    expect(document.status).toBe('ok');
    expect(document.artifact).toEqual({
      source: 'local',
      bundleId,
      pointerRevision: 1,
      createdAt: CREATED_AT,
      applicationVersion: '10.0.2500.1',
    });
    expect(document.index).toMatchObject({ applicationVersion: '10.0.2500.1', applicationVersionSource: 'configured', objects: 1 });
    expect(res.headers.get('x-d365-index-version')).toBe('10.0.2500.1');
    expect(text).not.toContain(root);
    expect(text).not.toContain('store');
    expect(text).not.toContain(aliceKey);
  }, TIMEOUT_MS);

  it('reports the live bundle through get_index_stats', async () => {
    const { env, bundleId } = publishedStore('10.0.2500.1', 'configured');
    const serve = startServe(env);
    const client = await connect(await readyPort(serve), aliceKey);

    const stats = await statsOf(client);

    expect(stats.applicationVersion).toBe('10.0.2500.1');
    expect(stats.applicationVersionSource).toBe('configured');
    expect(stats.totalObjects).toBe(1);
    expect(stats.artifact).toEqual({
      source: 'local',
      bundleId,
      pointerRevision: 1,
      createdAt: CREATED_AT,
      applicationVersion: '10.0.2500.1',
    });
    expect(JSON.stringify(stats)).not.toContain(root);
  }, TIMEOUT_MS);

  it('counts an open session in /status', async () => {
    const { env } = publishedStore();
    const serve = startServe(env);
    const port = await readyPort(serve);
    await connect(port, aliceKey);

    const document = (await (await statusOf(port, aliceKey)).json()) as { sessions: { active: number } };

    expect(document.sessions.active).toBe(1);
  }, TIMEOUT_MS);
});

describe('a server with a key registry', () => {
  it('takes keys made with keys new at once, reports the registry in /status, and refuses a revoked key', async () => {
    const { env } = publishedStore();
    const registryFile = path.join(root, 'state', 'key-registry.json');
    const { keysCommand } = await import('../src/cli/keys.js');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await keysCommand({ positionals: ['reset-admin'], flags: { registry: 'file', path: registryFile }, env: {} })).toBe(0);
      const admin = /adm_[0-9a-f]{64}/.exec(log.mock.calls.map((call) => String(call[0])).join('\n'))?.[0] ?? '';
      const serve = startServe({ ...env, MCP_KEY_REGISTRY: 'file', MCP_KEY_REGISTRY_PATH: registryFile });
      const port = await readyPort(serve);
      const server = `http://127.0.0.1:${port}`;

      log.mockClear();
      expect(await keysCommand({ positionals: ['new', 'grace'], flags: { server }, env: { D365_MCP_ADMIN_KEY: admin } })).toBe(0);
      const key = /\b[0-9a-f]{64}\b/.exec(log.mock.calls.map((call) => String(call[0])).join('\n'))?.[0] ?? '';
      const client = await connect(port, key);
      expect(await statsOf(client)).toHaveProperty('totalObjects', 1);

      const status = (await (await statusOf(port, key)).json()) as { you: unknown; server: { keyRegistry: unknown } };
      expect(status.you).toEqual({ keyName: 'grace' });
      expect(status.server.keyRegistry).toEqual({ kind: 'file', loadedAt: expect.any(String) });

      expect(await keysCommand({ positionals: ['revoke', 'grace'], flags: { server }, env: { D365_MCP_ADMIN_KEY: admin } })).toBe(0);
      expect((await statusOf(port, key)).status).toBe(401);
      expect(serve.stderr()).not.toContain(key);
      expect(serve.stderr()).not.toContain(admin);
    } finally {
      log.mockRestore();
    }
  }, TIMEOUT_MS);
});
