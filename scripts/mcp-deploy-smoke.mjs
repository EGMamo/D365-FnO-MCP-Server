#!/usr/bin/env node
// Deploy smoke test of a hosted MCP server: one real MCP session that checks the server answers from the approved
// artifact bundle. Zero dependencies, so the deploy workflow runs it straight from the checkout.
//
//   MCP_SMOKE_API_KEY=... node scripts/mcp-deploy-smoke.mjs --url https://<host> [--timeout-ms 30000]
//       [--expect-bundle-id <id>] [--expect-pointer-revision <n>] [--expect-app-version <a.b.c.d>]
//       [--expect-usage-status <status>]
//   MCP_SMOKE_API_KEY=... node scripts/mcp-deploy-smoke.mjs --status-baseline --url https://<host>
//
// The smoke run: initialize, notifications/initialized, get_index_stats (artifact from Azure Blob, four-part version,
// bundle and revision, matching the expectations given), get_table_schema for CustTable, and always DELETE /mcp to end
// the session. --status-baseline instead prints the bundle a running server serves (GET /status) as one JSON line, so
// the workflow can pin the release it is about to replace, with the time that server process started. The key is read only from MCP_SMOKE_API_KEY and is never
// printed; output is the outcome of each check and the bundle metadata.

import { pathToFileURL } from 'node:url';

export const DEFAULT_TIMEOUT_MS = 30_000;
export const PROTOCOL_VERSION = '2025-06-18';
const APPLICATION_VERSION = /^\d+\.\d+\.\d+\.\d+$/;
/** An artifact bundle id (BundleIdSchema in src/indexer/artifactContract.ts). */
const BUNDLE_ID = /^sha256:[a-f0-9]{64}$/;
/** The most of a response body that is read: a tools/call answer for one table row is far smaller. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

export class SmokeError extends Error {}

const USAGE =
  'Usage: MCP_SMOKE_API_KEY=<key> node scripts/mcp-deploy-smoke.mjs --url <https://host> [--timeout-ms <ms>] ' +
  '[--expect-bundle-id <id>] [--expect-pointer-revision <n>] [--expect-app-version <a.b.c.d>] [--expect-usage-status <status>] ' +
  '| --status-baseline --url <https://host>';

const VALUE_FLAGS = new Map([
  ['--url', 'url'],
  ['--timeout-ms', 'timeoutMs'],
  ['--expect-bundle-id', 'bundleId'],
  ['--expect-pointer-revision', 'pointerRevision'],
  ['--expect-app-version', 'applicationVersion'],
  ['--expect-usage-status', 'usageStatus'],
]);

/** Reads the command line and environment. Empty expectation values count as not given, so workflow inputs can be blank. */
export function parseArguments(argv, env = process.env) {
  const raw = {};
  let statusBaseline = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--status-baseline') {
      statusBaseline = true;
      continue;
    }
    if (/^--(api-key|key)(=|$)/.test(arg)) throw new SmokeError('Pass the API key in MCP_SMOKE_API_KEY, never on the command line.');
    const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    const name = VALUE_FLAGS.get(flag);
    if (!name) throw new SmokeError(`Unknown argument ${flag}. ${USAGE}`);
    const value = inline ?? argv[++i];
    if (value === undefined) throw new SmokeError(`${flag} needs a value.`);
    raw[name] = value.trim();
  }

  const apiKey = env.MCP_SMOKE_API_KEY?.trim();
  if (!apiKey) throw new SmokeError('Set MCP_SMOKE_API_KEY to an API key of the server.');
  if (!raw.url) throw new SmokeError(`--url is required. ${USAGE}`);
  let base;
  try {
    base = new URL(raw.url);
  } catch {
    throw new SmokeError('--url is not a valid URL.');
  }
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))) {
    throw new SmokeError('--url must be https (http only for localhost).');
  }
  base.search = '';
  base.hash = '';
  const root = base.href.replace(/\/+$/, '').replace(/\/mcp$/, '');

  const timeoutMs = raw.timeoutMs ? Number(raw.timeoutMs) : DEFAULT_TIMEOUT_MS;
  if (!/^\d+$/.test(raw.timeoutMs ?? String(DEFAULT_TIMEOUT_MS)) || timeoutMs < 1_000 || timeoutMs > 600_000) {
    throw new SmokeError('--timeout-ms must be a whole number from 1000 to 600000.');
  }

  const expect = {};
  if (raw.bundleId) {
    if (!BUNDLE_ID.test(raw.bundleId)) throw new SmokeError('--expect-bundle-id must be sha256:<64 hex digits>.');
    expect.bundleId = raw.bundleId;
  }
  if (raw.pointerRevision) {
    if (!/^[1-9]\d*$/.test(raw.pointerRevision) || !Number.isSafeInteger(Number(raw.pointerRevision))) {
      throw new SmokeError('--expect-pointer-revision must be a positive whole number.');
    }
    expect.pointerRevision = Number(raw.pointerRevision);
  }
  if (raw.applicationVersion) {
    if (!APPLICATION_VERSION.test(raw.applicationVersion)) throw new SmokeError('--expect-app-version must be a four-part version.');
    expect.applicationVersion = raw.applicationVersion;
  }
  if (raw.usageStatus) {
    if (!/^[a-z][a-z-]{0,39}$/.test(raw.usageStatus)) throw new SmokeError('--expect-usage-status must be a status name such as not-imported.');
    expect.usageStatus = raw.usageStatus;
  }

  return { mode: statusBaseline ? 'status-baseline' : 'smoke', mcpUrl: `${root}/mcp`, statusUrl: `${root}/status`, apiKey, timeoutMs, expect };
}

/** One HTTP request with its own deadline; the body is read within the same deadline. */
async function request(fetchImpl, url, init, timeoutMs, what) {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetchImpl(url, { ...init, signal, redirect: 'error' });
    const text = await readBody(response);
    return { response, text };
  } catch (error) {
    if (signal.aborted) throw new SmokeError(`${what} timed out after ${timeoutMs} ms.`);
    throw new SmokeError(`${what} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function readBody(response) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new Error(`response is larger than ${MAX_BODY_BYTES} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The JSON-RPC message with `id` from a JSON or an SSE (text/event-stream) response. */
export function parseRpcResponse(contentType, text, id) {
  const messages = [];
  if (/text\/event-stream/i.test(contentType ?? '')) {
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, ''));
      if (data.length > 0) messages.push(data.join('\n'));
    }
  } else {
    messages.push(text);
  }
  for (const message of messages) {
    let parsed;
    try {
      parsed = JSON.parse(message);
    } catch {
      continue;
    }
    for (const candidate of Array.isArray(parsed) ? parsed : [parsed]) {
      if (candidate && typeof candidate === 'object' && candidate.id === id) return candidate;
    }
  }
  throw new SmokeError(`No JSON-RPC response with id ${id} in the ${contentType || 'untyped'} answer.`);
}

function rpcError(message) {
  const error = message.error;
  const text = typeof error?.message === 'string' ? error.message.slice(0, 200) : 'unknown error';
  return `${text}${typeof error?.code === 'number' ? ` (code ${error.code})` : ''}`;
}

/** The parsed JSON of a tools/call result's first text item; a tool error or other text fails. */
export function toolJson(name, message) {
  if (message.error) throw new SmokeError(`${name} returned a JSON-RPC error: ${rpcError(message)}`);
  const result = message.result;
  if (!result || typeof result !== 'object') throw new SmokeError(`${name} returned no result.`);
  const text = Array.isArray(result.content) ? result.content.find((item) => item?.type === 'text')?.text : undefined;
  if (result.isError) throw new SmokeError(`${name} returned a tool error: ${String(text ?? '').slice(0, 200)}`);
  if (typeof text !== 'string') throw new SmokeError(`${name} returned no text content.`);
  try {
    return JSON.parse(text);
  } catch {
    throw new SmokeError(`${name} did not return JSON: ${text.slice(0, 200)}`);
  }
}

/** Checks get_index_stats against the bundle rules and the expectations; returns the approved bundle metadata. */
export function checkIndexStats(stats, expect = {}) {
  const artifact = stats?.artifact;
  if (!artifact || typeof artifact !== 'object') throw new SmokeError('get_index_stats reports no artifact: the server was not started from a bundle.');
  if (artifact.source !== 'azure-blob') throw new SmokeError(`get_index_stats artifact.source is ${JSON.stringify(artifact.source)}, not "azure-blob".`);
  if (typeof stats.applicationVersion !== 'string' || !APPLICATION_VERSION.test(stats.applicationVersion)) {
    throw new SmokeError(`get_index_stats applicationVersion ${JSON.stringify(stats.applicationVersion)} is not a four-part version.`);
  }
  if (typeof artifact.bundleId !== 'string' || !BUNDLE_ID.test(artifact.bundleId)) {
    throw new SmokeError('get_index_stats artifact.bundleId is empty or not sha256:<64 hex digits>.');
  }
  if (!Number.isSafeInteger(artifact.pointerRevision) || artifact.pointerRevision < 1) {
    throw new SmokeError(`get_index_stats artifact.pointerRevision ${JSON.stringify(artifact.pointerRevision)} is not a positive whole number.`);
  }
  const mismatches = [];
  if (expect.bundleId !== undefined && artifact.bundleId !== expect.bundleId) mismatches.push(`bundleId ${artifact.bundleId}, expected ${expect.bundleId}`);
  if (expect.pointerRevision !== undefined && artifact.pointerRevision !== expect.pointerRevision) {
    mismatches.push(`pointerRevision ${artifact.pointerRevision}, expected ${expect.pointerRevision}`);
  }
  if (expect.applicationVersion !== undefined && stats.applicationVersion !== expect.applicationVersion) {
    mismatches.push(`applicationVersion ${stats.applicationVersion}, expected ${expect.applicationVersion}`);
  }
  if (expect.usageStatus !== undefined && stats.usageSnapshot?.status !== expect.usageStatus) {
    mismatches.push(`usageSnapshot.status ${String(stats.usageSnapshot?.status)}, expected ${expect.usageStatus}`);
  }
  if (mismatches.length > 0) throw new SmokeError(`get_index_stats does not match the approved bundle: ${mismatches.join('; ')}.`);
  return {
    bundleId: artifact.bundleId,
    pointerRevision: artifact.pointerRevision,
    applicationVersion: stats.applicationVersion,
    usageStatus: stats.usageSnapshot?.status ?? null,
  };
}

/** Checks the get_table_schema answer for CustTable (see tableSchemaView in src/tools/metadata.ts). */
export function checkTableSchema(schema) {
  if (schema?.name !== 'CustTable') throw new SmokeError(`get_table_schema returned table ${JSON.stringify(schema?.name)}, not CustTable.`);
  if (schema.type !== 'Table') throw new SmokeError(`get_table_schema returned type ${JSON.stringify(schema.type)}, not Table.`);
  const fields = Array.isArray(schema.fields) ? schema.fields : [];
  if (!fields.some((field) => typeof field?.name === 'string' && field.name.trim() !== '')) {
    throw new SmokeError('get_table_schema returned CustTable without a named field.');
  }
  return { fields: fields.length };
}

/** Reads GET /status and returns the bundle it serves, for pinning the release about to be replaced. */
export async function statusBaseline(options, fetchImpl = fetch) {
  const { response, text } = await request(fetchImpl, options.statusUrl, {
    method: 'GET', headers: { 'X-API-Key': options.apiKey, Accept: 'application/json' },
  }, options.timeoutMs, 'GET /status');
  if (!response.ok) throw new SmokeError(`GET /status answered HTTP ${response.status}.`);
  let status;
  try {
    status = JSON.parse(text);
  } catch {
    throw new SmokeError('GET /status did not return JSON.');
  }
  const artifact = status?.artifact;
  if (!artifact || artifact.source !== 'azure-blob' || typeof artifact.bundleId !== 'string' || !BUNDLE_ID.test(artifact.bundleId) ||
    !Number.isSafeInteger(artifact.pointerRevision) || artifact.pointerRevision < 1 ||
    typeof artifact.applicationVersion !== 'string' || !APPLICATION_VERSION.test(artifact.applicationVersion)) {
    throw new SmokeError('GET /status reports no complete azure-blob artifact to use as the baseline.');
  }
  // When this server process started: a deployment without a staging slot tells the new container from the old by it.
  const startedAt = typeof status.server?.startedAt === 'string' && !Number.isNaN(Date.parse(status.server.startedAt))
    ? status.server.startedAt : undefined;
  return { bundleId: artifact.bundleId, pointerRevision: artifact.pointerRevision, applicationVersion: artifact.applicationVersion, startedAt };
}

/** Runs the smoke session. Resolves with the approved bundle metadata, rejects with a SmokeError naming the failed check. */
export async function runSmoke(options, { fetchImpl = fetch, log = console.log } = {}) {
  const headers = {
    'X-API-Key': options.apiKey,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  let sessionId;
  let protocolVersion = PROTOCOL_VERSION;
  let nextId = 1;

  const post = async (body, what) => {
    const sessionHeaders = sessionId ? { 'mcp-session-id': sessionId, 'mcp-protocol-version': protocolVersion } : {};
    return request(fetchImpl, options.mcpUrl, { method: 'POST', headers: { ...headers, ...sessionHeaders }, body: JSON.stringify(body) }, options.timeoutMs, what);
  };
  const call = async (method, params, what) => {
    const id = nextId++;
    const { response, text } = await post({ jsonrpc: '2.0', id, method, params }, what);
    if (!response.ok) throw new SmokeError(`${what} answered HTTP ${response.status}.`);
    return { response, message: parseRpcResponse(response.headers.get('content-type'), text, id) };
  };

  try {
    const init = await call('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'deploy-smoke', version: '1' },
    }, 'initialize');
    if (init.message.error) throw new SmokeError(`initialize returned a JSON-RPC error: ${rpcError(init.message)}`);
    sessionId = init.response.headers.get('mcp-session-id') ?? undefined;
    if (!sessionId) throw new SmokeError('initialize returned no mcp-session-id header.');
    if (typeof init.message.result?.protocolVersion === 'string') protocolVersion = init.message.result.protocolVersion;
    if (!init.message.result?.serverInfo) throw new SmokeError('initialize returned no serverInfo.');
    log(`ok initialize (protocol ${protocolVersion})`);

    const initialized = await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, 'notifications/initialized');
    if (!initialized.response.ok) throw new SmokeError(`notifications/initialized answered HTTP ${initialized.response.status}.`);
    log('ok notifications/initialized');

    const stats = await call('tools/call', { name: 'get_index_stats', arguments: {} }, 'get_index_stats');
    const bundle = checkIndexStats(toolJson('get_index_stats', stats.message), options.expect);
    log(`ok get_index_stats (bundle ${bundle.bundleId}, pointer revision ${bundle.pointerRevision}, application ${bundle.applicationVersion}, usage ${bundle.usageStatus})`);

    const table = await call('tools/call', {
      name: 'get_table_schema', arguments: { tableName: 'CustTable', maxItems: 1, xrefLimit: 1 },
    }, 'get_table_schema');
    const schema = checkTableSchema(toolJson('get_table_schema', table.message));
    log(`ok get_table_schema (CustTable, ${schema.fields} field${schema.fields === 1 ? '' : 's'} returned)`);
    return bundle;
  } finally {
    if (sessionId) {
      try {
        const { response } = await request(fetchImpl, options.mcpUrl, {
          method: 'DELETE', headers: { 'X-API-Key': options.apiKey, 'mcp-session-id': sessionId, 'mcp-protocol-version': protocolVersion },
        }, options.timeoutMs, 'DELETE /mcp');
        log(response.ok ? 'ok session closed' : `warning: DELETE /mcp answered HTTP ${response.status}; the session ends at its idle timeout`);
      } catch (error) {
        log(`warning: ${error instanceof Error ? error.message : String(error)} The session ends at its idle timeout.`);
      }
    }
  }
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  try {
    const options = parseArguments(argv, env);
    if (options.mode === 'status-baseline') {
      console.log(JSON.stringify(await statusBaseline(options)));
      return 0;
    }
    console.log(`Smoke test of ${options.mcpUrl}`);
    await runSmoke(options);
    console.log('Smoke test passed.');
    return 0;
  } catch (error) {
    // SmokeError messages never hold the key; anything else is reduced to its message too.
    console.error(`Smoke test failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
