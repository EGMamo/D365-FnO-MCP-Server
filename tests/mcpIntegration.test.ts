import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { openDb, rebuildFts, setMeta, META_KEYS } from '../src/indexer/db.js';
import { upsertObject, upsertMethods } from './helpers/seedRows.js';
import { descriptorXml, projectXml, treeSnapshot } from './workspaceFixtures.js';
import { TOOL_FIRST_GUIDANCE } from '../src/server/toolGuidance.js';
import { CORE_TOOL_NAMES } from '../src/tools/profiles.js';
import { publishBundle } from './helpers/bundleStore.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = path.join(repoRoot, 'dist', 'src', 'index.js');
const apiKey = 'integration-test-only-key-000000000000000000';
let root: string;
/** The index the store's bundle is made from; `publish` puts its current content into the store. */
let sourceDb: string;
let environment: Record<string, string>;
const clients: Client[] = [];
const children: ChildProcess[] = [];

/** Publishes the source index as the active bundle of `storePath`. */
function publish(storePath: string, version = '10.0.2500.1'): void {
  publishBundle({ dbPath: sourceDb, storePath, sourceRoot: root, version });
}

beforeEach(() => {
  if (!fs.existsSync(entry)) throw new Error('Run npm run build before the compiled MCP integration tests.');
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-mcp-smoke-'));
  sourceDb = path.join(root, 'source.db');
  const db = openDb(sourceDb);
  const classId = upsertObject(db, {
    type: 'Class', name: 'AlreadyIndexed', package: 'Package', model: 'Model',
    file_path: path.join(root, 'AlreadyIndexed.xml'), raw_xml: null, file_mtime: 1,
  });
  upsertMethods(db, classId, [{ name: 'postInvoice', returnType: 'boolean' }]);
  rebuildFts(db);
  setMeta(db, META_KEYS.builtAt, '2026-09-25T20:00:00.000Z');
  setMeta(db, META_KEYS.serverVersion, '0.1.0');
  setMeta(db, META_KEYS.storeRawXml, '1');
  db.close();
  environment = {
    ...Object.fromEntries(Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string' && !/^(D365_|MCP_|DOTENV_)/.test(entry[0])
    )),
    D365_ARTIFACT_STORE_PATH: path.join(root, 'store'),
    D365_ENABLE_WRITE_TOOLS: '0',
    MCP_API_KEY: apiKey,
    MCP_PORT: '0',
  };
  publish(environment.D365_ARTIFACT_STORE_PATH!);
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
  }
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

async function connect(
  transport: 'http',
  baseEnv: Record<string, string> = environment,
  extraHeaders: Record<string, string> = {},
  clientOptions: ConstructorParameters<typeof Client>[1] = {}
): Promise<Client> {
  const client = new Client({ name: 'd365-integration-test', version: '1.0.0' }, clientOptions);
  clients.push(client);
  // Two servers cannot share one active index: Windows refuses to replace the file while the other has it open.
  const active = path.join(root, `active-${children.length}`, 'd365_index.db');
  const env = { D365_INDEX_DB_PATH: active, ...baseEnv, MCP_TRANSPORT: transport };
  {
    const child = spawn(process.execPath, [entry, 'serve'], { env, cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
    children.push(child);
    const port = await new Promise<number>((resolve, reject) => {
      const lines = createInterface({ input: child.stderr! });
      let stderr = '';
      let listening = 0;
      const timeout = setTimeout(() => reject(new Error(`MCP startup timed out: ${stderr}`)), 15_000);
      const cleanup = () => { clearTimeout(timeout); lines.close(); };
      child.once('error', (err) => { cleanup(); reject(err); });
      child.once('exit', (code) => { cleanup(); reject(new Error(`MCP exited (${code}): ${stderr}`)); });
      lines.on('line', (line) => {
        stderr += `${line}\n`;
        if (!line.startsWith('{')) return;
        const message = JSON.parse(line) as { message: string; port?: number };
        if (message.message === 'MCP HTTP transport listening' && message.port) listening = message.port;
        if (message.message === 'MCP server ready' && listening) {
          cleanup();
          resolve(listening);
        }
      });
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { 'X-API-Key': apiKey, ...extraHeaders } },
    }));
  }
  return client;
}

function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  if (!Array.isArray(result.content) || !result.content[0] || result.content[0].type !== 'text') {
    throw new Error('Tool did not return text content.');
  }
  return result.content[0].text as string;
}

async function search(client: Client, query: string): Promise<unknown[]> {
  const result = await client.callTool({ name: 'search_symbols', arguments: { query } });
  expect(result.isError).not.toBe(true);
  return JSON.parse(textOf(result)) as unknown[];
}

describe('compiled MCP server over http', () => {
  it('initializes, exposes resources/prompts, calls actual tools, and disables writes/indexing', async () => {
    const client = await connect('http');
    const listedTools = (await client.listTools()).tools;
    const tools = listedTools.map((tool) => tool.name);
    expect(tools).toContain('get_visual_studio_workspace');
    expect(tools).toContain('get_task_guidance');
    expect(tools).not.toContain('write_table_extension');
    expect(tools).not.toContain('digest_knowledge');
    const symbolSearch = listedTools.find((tool) => tool.name === 'search_symbols');
    expect(symbolSearch).toMatchObject({
      description: expect.stringContaining('substring name matching'),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      inputSchema: {
        properties: {
          query: { description: expect.stringContaining('non-empty') },
          type: { description: expect.stringContaining('object type filter') },
          limit: { description: expect.stringContaining('Maximum matching objects') },
        },
      },
    });
    expect((await client.listResources()).resources.length).toBeGreaterThan(0);
    expect((await client.listPrompts()).prompts.length).toBeGreaterThan(0);
    expect(await search(client, 'AlreadyIndexed')).toHaveLength(1);
    const signature = await client.callTool({
      name: 'get_method_signature', arguments: { className: 'alreadyindexed', methodName: 'POSTINVOICE' },
    });
    expect(signature.isError).not.toBe(true);
    expect(JSON.parse(textOf(signature))).toMatchObject({ name: 'postInvoice', return_type: 'boolean' });
    // `name` is read as the tool's object-name parameter (src/tools/nameAlias.ts).
    const aliased = await client.callTool({ name: 'get_method_signature', arguments: { name: 'AlreadyIndexed', methodName: 'postInvoice' } });
    expect(aliased.isError).not.toBe(true);
    expect(JSON.parse(textOf(aliased))).toMatchObject({ name: 'postInvoice', return_type: 'boolean' });
    const otherSpelling = await client.callTool({ name: 'get_method_signature', arguments: { objectName: 'AlreadyIndexed', methodName: 'postInvoice' } });
    expect(otherSpelling.isError).not.toBe(true);
    expect(JSON.parse(textOf(otherSpelling))).toMatchObject({ name: 'postInvoice', return_type: 'boolean' });
    await expect(client.callTool({
      name: 'search_symbols', arguments: { query: '   ' },
    })).resolves.toMatchObject({ isError: true });
    // A tool the server does not register is a protocol error (-32602) under SDK v2.
    await expect(client.callTool({
      name: 'write_table_extension', arguments: {},
    })).rejects.toMatchObject({ code: -32602 });
    expect(await client.callTool({
      name: 'get_visual_studio_workspace', arguments: {},
    })).toMatchObject({ isError: true });
  }, 30_000);

  it('lists and answers only the core read tools with D365_TOOL_PROFILE=core', async () => {
    const client = await connect('http', { ...environment, D365_TOOL_PROFILE: 'core' });
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    expect(tools.sort()).toEqual([...CORE_TOOL_NAMES].sort());
    expect(await search(client, 'AlreadyIndexed')).toHaveLength(1);
    await expect(client.callTool({ name: 'generate_kql_query', arguments: { scenario: 'batch-failures' } })).rejects.toMatchObject({ code: -32602 });
  }, 30_000);

  it('passes index tool results through the knowledge filter', async () => {
    const client = await connect('http');
    const result = await client.callTool({ name: 'check_xpp_best_practices', arguments: { source: 'void m()\n{\n    ttsbegin;\n}' } });
    if (!Array.isArray(result.content)) throw new Error('Expected content.');
    const knowledge = JSON.parse((result.content.at(-1) as { text: string }).text) as {
      knowledge: { notes: Array<{ topic: string }> };
    };
    expect(knowledge.knowledge.notes.map((note) => note.topic)).toEqual(
      expect.arrayContaining(['d365kb://11-best-practice-warnings'])
    );

    const raw = await connect('http', { ...environment, D365_KNOWLEDGE_FILTER: '0' });
    const unfiltered = await raw.callTool({ name: 'check_xpp_best_practices', arguments: { source: 'void m()\n{\n    ttsbegin;\n}' } });
    expect(unfiltered.content).toHaveLength(1);
  }, 30_000);

  it('answers a heavy tool from its worker thread exactly as on the main thread, and stays up without the worker', async () => {
    const withWorker = await connect('http');
    const withoutWorker = await connect('http', { ...environment, D365_HEAVY_TOOL_WORKER: '0' });
    for (const call of [
      { name: 'search_code', arguments: { query: 'postInvoice' } },
      { name: 'search_labels', arguments: { query: 'no such label text' } },
      { name: 'find_in_client', arguments: { query: 'AlreadyIndexed' } },
      // Invalid input is refused before the worker is asked.
      { name: 'search_code', arguments: { query: '' } },
    ]) {
      const [fromWorker, fromMain] = [await withWorker.callTool(call), await withoutWorker.callTool(call)];
      expect(fromWorker, call.name).toEqual(fromMain);
    }
    // A cheap tool still answers on the main thread next to it.
    expect(await search(withWorker, 'AlreadyIndexed')).toHaveLength(1);
  });

  it('serves a 2026-07-28 client statelessly next to 2025-era sessions', async () => {
    const client = await connect('http', environment, {}, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
    expect(client.getProtocolEra()).toBe('modern');
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain('search_symbols');
    expect(await search(client, 'AlreadyIndexed')).toHaveLength(1);
    const unknown = client.callTool({ name: 'no_such_tool', arguments: {} });
    await expect(unknown).rejects.toMatchObject({ code: -32602 });
  }, 30_000);

  // A 2026-07-28 client has no session; the preview must still be there when its next request applies it.
  it.each([
    ['a 2025-era session', {}],
    ['2026-07-28 requests', { versionNegotiation: { mode: { pin: '2026-07-28' } } }],
  ] as const)('previews and applies a synthetic supported offline project through the real protocol (%s)', async (_era, clientOptions) => {
    const workspace = path.join(root, 'workspace');
    const metadata = path.join(root, 'metadata');
    const modelDir = path.join(metadata, 'MyPackage', 'My Model');
    const descriptorDir = path.join(metadata, 'MyPackage', 'Descriptor');
    fs.mkdirSync(workspace);
    fs.mkdirSync(modelDir, { recursive: true });
    fs.mkdirSync(descriptorDir, { recursive: true });
    fs.writeFileSync(path.join(workspace, 'MyProject.rnrproj'), projectXml());
    fs.writeFileSync(path.join(workspace, 'Workspace.slnx'), '<Solution><Project Path="MyProject.rnrproj" /></Solution>');
    fs.writeFileSync(path.join(descriptorDir, 'My Model.xml'), descriptorXml());
    Object.assign(environment, {
      D365_ENABLE_WRITE_TOOLS: '1',
      D365_CUSTOM_METADATA_DIR: metadata,
      D365_VISUAL_STUDIO_WORKSPACE_DIR: workspace,
      D365_TARGET_SOLUTION: 'Workspace.slnx',
      D365_WRITABLE_MODELS: 'MyPackage/My Model',
    });
    const db = openDb(sourceDb);
    upsertObject(db, {
      type: 'Table', name: 'ExampleTable', package: 'Package', model: 'Model',
      file_path: path.join(root, 'ExampleTable.xml'), raw_xml: null, file_mtime: 1,
    });
    db.close();
    publish(environment.D365_ARTIFACT_STORE_PATH!);
    const client = await connect('http', environment, {}, clientOptions);
    const beforeMetadata = treeSnapshot(metadata);
    const beforeProject = fs.readFileSync(path.join(workspace, 'MyProject.rnrproj'));
    const preview = await client.callTool({
      name: 'write_table_extension',
      arguments: { tableName: 'ExampleTable', extensionName: 'SmokeExtension', fields: [] },
    });
    expect(preview.isError).not.toBe(true);
    if (!Array.isArray(preview.content) || preview.content[0]?.type !== 'text') throw new Error('Expected a preview.');
    const { changeId, state } = JSON.parse(preview.content[0].text) as { changeId: string; state: string };
    expect(state).toBe('preview');
    expect(treeSnapshot(metadata)).toEqual(beforeMetadata);
    expect(fs.readFileSync(path.join(workspace, 'MyProject.rnrproj'))).toEqual(beforeProject);

    const refused = await client.callTool({
      name: 'apply_table_extension_change', arguments: { changeId, acknowledgeOfflineProject: false },
    });
    expect(refused.isError).toBe(true);
    const applied = await client.callTool({
      name: 'apply_table_extension_change', arguments: { changeId, acknowledgeOfflineProject: true },
    });
    expect(applied.isError).not.toBe(true);
    expect(fs.readFileSync(path.join(modelDir, 'AxTableExtension', 'ExampleTable.SmokeExtension.xml'), 'utf8'))
      .toContain('<Name>ExampleTable.SmokeExtension</Name>');
    expect(fs.readFileSync(path.join(workspace, 'MyProject.rnrproj'), 'utf8'))
      .toContain('AxTableExtension\\ExampleTable.SmokeExtension');
    expect((await client.callTool({
      name: 'apply_table_extension_change', arguments: { changeId, acknowledgeOfflineProject: true },
    })).isError).toBe(true);
  }, 30_000);
});

describe('compiled MCP server deployment behavior', () => {
  it.each([false, true])('exits unsuccessfully when the HTTP port is occupied (empty store=%s)', async (emptyStore) => {
    const occupied = createServer();
    occupied.listen(0, '127.0.0.1');
    await once(occupied, 'listening');
    try {
      const address = occupied.address();
      if (!address || typeof address === 'string') throw new Error('Expected a TCP listener.');
      const child = spawn(process.execPath, [entry, 'serve'], {
        cwd: root,
        env: {
          ...environment,
          MCP_HOST: '127.0.0.1',
          MCP_PORT: String(address.port),
          ...(emptyStore ? { D365_ARTIFACT_STORE_PATH: path.join(root, 'empty-artifact-store') } : {}),
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      children.push(child);
      let stderr = '';
      child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
      const [code, signal] = await once(child, 'close');
      expect(signal).toBeNull();
      expect(stderr).toContain('EADDRINUSE');
      expect(code).toBe(1);
      expect(stderr).not.toContain('MCP HTTP transport listening');
      expect(stderr).not.toContain('MCP server ready');
    } finally {
      await new Promise<void>((resolve, reject) => occupied.close((error) => error ? reject(error) : resolve()));
    }
  }, 30_000);

  it('serves the active bundle over http under a named API key, without source files', async () => {
    const env: Record<string, string> = { ...environment, MCP_API_KEYS: `alice=${apiKey}` };
    delete env.MCP_API_KEY;
    const client = await connect('http', env);
    expect(await search(client, 'AlreadyIndexed')).toHaveLength(1);
    const staleness = JSON.parse(textOf(await client.callTool({ name: 'get_index_staleness', arguments: {} }))) as {
      mode: string; builtAt: string;
    };
    expect(staleness).toMatchObject({ mode: 'snapshot', builtAt: '2026-09-25T20:00:00.000Z' });
  }, 30_000);

  it('stays live but unready until a validated bundle appears, then activates it', async () => {
    const storePath = path.join(root, 'empty-artifacts');
    const env = {
      ...environment,
      MCP_HOST: '127.0.0.1',
      D365_ARTIFACT_STORE_PATH: storePath,
      D365_INDEX_DB_PATH: path.join(root, 'hosted', 'd365_index.db'),
    };
    const child = spawn(process.execPath, [entry, 'serve'], { env, cwd: root, stdio: ['ignore', 'ignore', 'pipe'] });
    children.push(child);
    const lines = createInterface({ input: child.stderr! });
    const port = await new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out waiting for the hosted listener.')), 15_000);
      lines.on('line', (line) => {
        if (!line.startsWith('{')) return;
        const message = JSON.parse(line) as { message?: string; port?: number };
        if (message.message !== 'MCP HTTP transport listening' || typeof message.port !== 'number') return;
        clearTimeout(timeout);
        resolve(message.port);
      });
      child.once('exit', (code) => {
        clearTimeout(timeout);
        reject(new Error(`Hosted server exited before listening (${code}).`));
      });
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    expect((await fetch(`${baseUrl}/live`)).status).toBe(200);
    const health = await fetch(`${baseUrl}/health`);
    expect(health.status).toBe(503);
    expect(await health.json()).toEqual({ status: 'starting', version: '0.1.0' });
    const refused = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'X-API-Key': apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'integration', version: '1' } },
      }),
    });
    expect(refused.status).toBe(503);
    expect(await refused.json()).toMatchObject({
      error: { code: -32000, message: 'Server is starting: the index is not ready' },
    });
    expect(fs.existsSync(env.D365_INDEX_DB_PATH)).toBe(false);

    publish(storePath);

    const deadline = Date.now() + 25_000;
    let ready = false;
    while (Date.now() < deadline) {
      if ((await fetch(`${baseUrl}/health`)).status === 200) {
        ready = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(ready).toBe(true);
    const initialized = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'X-API-Key': apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'integration', version: '1' } },
      }),
    });
    expect(initialized.status).toBe(200);
  }, 45_000);
});

describe('compiled MCP server SDK version warning', () => {
  const INDEX_VERSION = '10.0.2645.136';

  it('warns an http client that declares an older build in the request header', async () => {
    publish(environment.D365_ARTIFACT_STORE_PATH!, INDEX_VERSION);
    const client = await connect('http', environment, { 'X-D365-Client-Sdk-Version': '10.0.2541.21' });

    const instructions = client.getInstructions() ?? '';
    expect(instructions).toContain('WARNING');
    expect(instructions).toContain('10.0.2541.21');
  }, 30_000);

  it('tells an http client that declares nothing how to declare its version', async () => {
    publish(environment.D365_ARTIFACT_STORE_PATH!, INDEX_VERSION);
    const client = await connect('http');

    const instructions = client.getInstructions() ?? '';
    expect(instructions).toContain(INDEX_VERSION);
    expect(instructions).toContain('x-d365-client-sdk-version');
    expect(instructions).not.toContain('WARNING');
    // Tool-first guidance, for clients that defer tools until a tool search loads them.
    expect(instructions).toContain(TOOL_FIRST_GUIDANCE);
  }, 30_000);
});
