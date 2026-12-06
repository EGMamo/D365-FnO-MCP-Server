import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { GatewayConfigError, loadGatewayConfig } from '../src/gateway/config.js';
import { launchGateway, type RunningGateway } from '../src/gateway/server.js';

// Headless clients (`claude -p` and the like) open a session per run and never send DELETE. The gateway must not
// lock up once its session cap is full of such abandoned sessions.

const TOKEN = 'gateway-token-0123456789-abcdefghijklmnopqrstu';
const CAP = 25;

const roots: string[] = [];
let gateway: RunningGateway | undefined;

afterEach(async () => {
  await gateway?.stop();
  gateway = undefined;
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function localEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-sessions-'));
  roots.push(root);
  const customDir = path.join(root, 'custom');
  fs.mkdirSync(path.join(customDir, 'ContosoPkg', 'ContosoModel', 'AxClass'), { recursive: true });
  fs.writeFileSync(
    path.join(customDir, 'ContosoPkg', 'ContosoModel', 'AxClass', 'ContosoSessionProbe.xml'),
    '<?xml version="1.0" encoding="utf-8"?>\n<AxClass><Name>ContosoSessionProbe</Name><SourceCode><Declaration><![CDATA[\nclass ContosoSessionProbe\n{\n}\n]]></Declaration><Methods></Methods></SourceCode></AxClass>'
  );
  return {
    D365_CUSTOM_METADATA_DIR: customDir,
    D365_LOCAL_INDEX_DB_PATH: path.join(root, 'state', 'custom_index.db'),
    D365_INDEX_DB_PATH: path.join(root, 'unused_main_index.db'),
    D365_GATEWAY_TOKEN: TOKEN,
    ...overrides,
  };
}

function problemsOf(env: NodeJS.ProcessEnv): string[] {
  try {
    loadGatewayConfig(env);
  } catch (error) {
    if (error instanceof GatewayConfigError) return error.problems;
    throw error;
  }
  throw new Error('Expected a GatewayConfigError.');
}

async function freePort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', resolve);
  });
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** One headless run: initialize, the initialized notification, one tool call, then gone without DELETE. */
async function headlessRun(url: string): Promise<number> {
  const headers = { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  const init = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'headless', version: '0.0.0' } },
    }),
  });
  await init.text();
  if (init.status !== 200) return init.status;
  const sid = init.headers.get('mcp-session-id')!;
  const session = { ...headers, 'mcp-session-id': sid, 'mcp-protocol-version': '2025-06-18' };
  await (await fetch(url, { method: 'POST', headers: session, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })).text();
  const call = await fetch(url, {
    method: 'POST',
    headers: session,
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_symbols', arguments: { query: 'ContosoSession' } } }),
  });
  await call.text();
  return call.status;
}

describe('gateway session settings', () => {
  it('default to a 30-minute idle timeout and eviction after 15 seconds idle at the cap', () => {
    const config = loadGatewayConfig(localEnv());
    expect(config.sessionIdleTimeoutMs).toBe(1_800_000);
    expect(config.sessionEvictAfterMs).toBe(15_000);
  });

  it('accept other values, and 0 to turn eviction off', () => {
    const config = loadGatewayConfig(
      localEnv({ D365_GATEWAY_SESSION_IDLE_TIMEOUT_MS: '120000', D365_GATEWAY_SESSION_EVICT_AFTER_MS: '0' })
    );
    expect(config.sessionIdleTimeoutMs).toBe(120_000);
    expect(config.sessionEvictAfterMs).toBe(0);
  });

  it('reject values out of range', () => {
    expect(
      problemsOf(localEnv({ D365_GATEWAY_SESSION_IDLE_TIMEOUT_MS: '5000', D365_GATEWAY_SESSION_EVICT_AFTER_MS: '-1' }))
    ).toEqual([
      'D365_GATEWAY_SESSION_IDLE_TIMEOUT_MS: must be an integer from 60000 to 86400000',
      'D365_GATEWAY_SESSION_EVICT_AFTER_MS: must be an integer from 0 to 3600000',
    ]);
  });
});

describe('gateway with its session cap full of abandoned sessions', () => {
  it(
    'serves a new headless client once the oldest abandoned session has been idle long enough',
    async () => {
      gateway = await launchGateway(
        loadGatewayConfig(localEnv({ D365_GATEWAY_PORT: String(await freePort()), D365_GATEWAY_SESSION_EVICT_AFTER_MS: '300' }))
      );
      const statuses: number[] = [];
      for (let run = 0; run < CAP; run++) statuses.push(await headlessRun(gateway.url));
      expect(statuses).toEqual(Array(CAP).fill(200));
      await new Promise((resolve) => setTimeout(resolve, 400));
      // Before the fix the 26th run got 503 for the whole 30-minute idle timeout.
      for (let run = 0; run < 10; run++) expect(await headlessRun(gateway.url)).toBe(200);
    },
    60_000
  );

  it(
    'keeps refusing with 503 when eviction is turned off',
    async () => {
      gateway = await launchGateway(
        loadGatewayConfig(localEnv({ D365_GATEWAY_PORT: String(await freePort()), D365_GATEWAY_SESSION_EVICT_AFTER_MS: '0' }))
      );
      for (let run = 0; run < CAP; run++) expect(await headlessRun(gateway.url)).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await headlessRun(gateway.url)).toBe(503);
    },
    60_000
  );
});
