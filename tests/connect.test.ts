import { directoryTarget, readPrivateFile, restrictToOwner, stagePrivateFile, windowsAclChecks } from '../src/utils/ownerOnly.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createServer as createHttpServer } from 'node:http';
import { connect as netConnect, createServer as createNetServer, type AddressInfo } from 'node:net';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { CallToolResult } from '@modelcontextprotocol/client';
import { ConnectSetupError, GATEWAY_UNREACHABLE, resolveGatewayConnection, startBridge, type Bridge } from '../src/cli/connect.js';
import { loadGatewayConfig } from '../src/gateway/config.js';
import { launchGateway, type RunningGateway } from '../src/gateway/server.js';
import { gatewayStateFilePath, readGatewayState, removeGatewayState, writeGatewayState } from '../src/gateway/stateFile.js';

// `connect` is the stdio entry the Copilot agent plugin starts. It must find the gateway on its own and forward
// everything unchanged, including across a gateway restart.

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TIMEOUT_MS = 30_000;
const TOKEN = 'connect-test-token-0123456789-abcdefghijklmnopq';

const tmpDirs: string[] = [];
function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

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

function axClass(name: string, methods: Record<string, string>): string {
  const items = Object.entries(methods)
    .map(([method, source]) => `<Method><Name>${method}</Name><Source><![CDATA[\n${source}\n]]></Source></Method>`)
    .join('');
  return `<?xml version="1.0" encoding="utf-8"?>
<AxClass xmlns:i="http://www.w3.org/2001/XMLSchema-instance"><Name>${name}</Name>
<SourceCode><Declaration><![CDATA[\nclass ${name}\n{\n}\n]]></Declaration><Methods>${items}</Methods></SourceCode></AxClass>`;
}

describe('resolveGatewayConnection', () => {
  it('uses D365_GATEWAY_URL and D365_GATEWAY_TOKEN when both are set', () => {
    const connection = resolveGatewayConnection({ D365_GATEWAY_URL: 'http://localhost:4000/mcp', D365_GATEWAY_TOKEN: TOKEN }, tmp('connect-'));
    expect(connection).toEqual({ url: 'http://localhost:4000/mcp', token: TOKEN, source: 'D365_GATEWAY_URL' });
  });

  it('refuses plain http to a host that is not loopback', () => {
    expect(() => resolveGatewayConnection({ D365_GATEWAY_URL: 'http://example.com/mcp', D365_GATEWAY_TOKEN: TOKEN })).toThrow(ConnectSetupError);
    expect(resolveGatewayConnection({ D365_GATEWAY_URL: 'https://example.com/mcp', D365_GATEWAY_TOKEN: TOKEN }).url).toBe('https://example.com/mcp');
  });

  it.each(['https://example.com/mcp', 'http://user:pass@localhost:3101/mcp', 'http://127.0.0.1:3101/other'])(
    'rejects an untrusted discovery URL before trying to read its token: %s', { timeout: TIMEOUT_MS }, (url) => {
      const dir = tmp('connect-discovery-');
      const env = { D365_GATEWAY_STATE_FILE: path.join(dir, 'gateway.json') };
      writeGatewayState({ url, tokenFile: path.join(dir, 'missing'), pid: process.pid, startedAt: 'now' }, env);
      expect(readGatewayState(env)?.url).toBe(url);
      expect(() => resolveGatewayConnection(env, dir)).toThrow(/explicitly select/);
      expect(resolveGatewayConnection({ ...env, D365_GATEWAY_URL: 'https://example.com/mcp', D365_GATEWAY_TOKEN: TOKEN }, dir).source)
        .toBe('D365_GATEWAY_URL');
    }
  );

  it('distinguishes a missing token from a failed privacy check without printing credentials', { timeout: TIMEOUT_MS }, () => {
    const dir = tmp('connect-advice-');
    const env = { D365_GATEWAY_URL: 'http://127.0.0.1:3101/mcp', D365_LOCAL_INDEX_DB_PATH: path.join(dir, 'index.db') };
    const file = path.join(dir, 'gateway-token');
    const connect = () => resolveGatewayConnection(env, dir);
    expect(connect).toThrow(/ENOENT.*Start the gateway/);
    stagePrivateFile(file, TOKEN);
    fs.linkSync(file, path.join(dir, 'alias'));
    expect(connect).toThrow(/regular private file.*no links/);
    expect(connect).not.toThrow(new RegExp(TOKEN));
  });

  it('gives access guidance instead of first-run advice when directory inspection fails', () => {
    const dir = tmp('connect-denied-');
    const env = { D365_GATEWAY_URL: 'http://127.0.0.1:3101/mcp' };
    const inspect = vi.spyOn(fs, 'lstatSync').mockImplementationOnce(() => {
      throw Object.assign(new Error(TOKEN), { code: 'EACCES' });
    });
    let failure: unknown;
    try { resolveGatewayConnection(env, dir); }
    catch (error) { failure = error; }
    finally { inspect.mockRestore(); }
    expect(failure).toBeInstanceOf(ConnectSetupError);
    const message = (failure as Error).message;
    expect(message).toMatch(/EACCES.*parent directories/);
    expect(message).not.toContain('Start the gateway');
    expect(message).not.toContain(TOKEN);
  });

  it('rejects hard links and non-regular gateway files', { timeout: TIMEOUT_MS }, () => {
    const dir = tmp('connect-private-');
    const file = path.join(dir, 'token');
    stagePrivateFile(file, TOKEN);
    expect(readPrivateFile(file)).toBe(TOKEN);
    fs.linkSync(file, path.join(dir, 'alias'));
    expect(() => readPrivateFile(file)).toThrow(/regular private file/);
    expect(() => readPrivateFile(dir)).toThrow(/regular private file/);
  });

  it('visits every nested link in mixed Windows paths without folding parent segments', () => {
    expect(directoryTarget('C:/users\\one/nested/link/../vault', path.win32)).toEqual({
      root: 'C:\\', parts: ['users', 'one', 'nested', 'link', '..', 'vault'],
    });
    expect(directoryTarget('relative/path\\alias/subdir', path.win32).parts).toEqual(['relative', 'path', 'alias', 'subdir']);
    expect(directoryTarget('/home/one\\two/private', path.posix).parts).toEqual(['home', 'one\\two', 'private']);
  });

  it('allows a trusted directory alias and rejects unsafe permissions on its target', { timeout: TIMEOUT_MS }, () => {
    const root = tmp('connect-alias-');
    const dir = path.join(root, 'private');
    const alias = path.join(root, 'alias');
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.symlinkSync(dir, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const file = path.join(alias, 'token');
    stagePrivateFile(file, TOKEN);
    expect(readPrivateFile(file)).toBe(TOKEN);
    expect(readPrivateFile(path.join(dir, 'token'))).toBe(TOKEN);
    if (process.platform === 'win32') execFileSync('icacls', [dir, '/grant', '*S-1-1-0:W']);
    else fs.chmodSync(dir, 0o777);
    expect(() => readPrivateFile(file)).toThrow();
    expect(() => stagePrivateFile(path.join(alias, 'unsafe'), TOKEN)).toThrow();
    expect(fs.existsSync(path.join(dir, 'unsafe'))).toBe(false);
  });

  it.runIf(process.platform === 'win32')('rejects null access lists and generic directory grants in memory', { timeout: TIMEOUT_MS }, () => {
    const script = `
      $ErrorActionPreference = 'Stop'
      ${windowsAclChecks}
      $sid = [Security.Principal.SecurityIdentifier]
      $trusted = @()
      $empty = [Security.AccessControl.RawSecurityDescriptor]::new('O:SYG:SY')
      $empty.SetFlags([Security.AccessControl.ControlFlags]::DiscretionaryAclPresent)
      $descriptor = New-Object PSObject
      $descriptor | Add-Member ScriptMethod GetSecurityDescriptorBinaryForm {
        $bytes = [byte[]]::new($empty.BinaryLength)
        $empty.GetBinaryForm($bytes, 0)
        return ,$bytes
      }
      try { Assert-Dacl $descriptor; throw 'Null DACL accepted' }
      catch { if ($_.Exception.Message -ne 'No verifiable access list') { throw } }
      foreach ($rights in @('GW', 'GA', 'GR')) {
        $acl = [Security.AccessControl.DirectorySecurity]::new()
        $acl.SetSecurityDescriptorSddlForm('D:(A;;' + $rights + ';;;WD)')
        Assert-Dacl $acl
        try { Assert-DirectoryRules $acl $false; if ($rights -ne 'GR') { throw 'Unsafe access accepted' } }
        catch { if ($rights -eq 'GR' -or $_.Exception.Message -ne 'Untrusted directory access') { throw } }
      }
    `;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
  });

  it.runIf(process.platform === 'win32')('excludes inherited readers before writing the staged token', { timeout: TIMEOUT_MS }, () => {
    const dir = tmp('connect-inherited-');
    execFileSync('icacls', [dir, '/grant', '*S-1-1-0:(OI)(IO)R']);
    const ordinary = path.join(dir, 'ordinary');
    fs.writeFileSync(ordinary, '');
    expect(() => readPrivateFile(ordinary)).toThrow(/ownership and access rules/);
    const file = path.join(dir, 'token');
    const beforeWrite = vi.fn((staged: string) => readPrivateFile(staged) === '');
    stagePrivateFile(file, TOKEN, beforeWrite);
    expect(beforeWrite).toHaveBeenCalledOnce();
    expect(readPrivateFile(file)).toBe(TOKEN);
  });

  it.runIf(process.platform === 'win32')('rejects extra read grants on a private file and write grants on its parent', { timeout: TIMEOUT_MS }, () => {
    const dir = tmp('connect-acl-');
    const file = path.join(dir, 'token');
    stagePrivateFile(file, TOKEN);
    expect(readPrivateFile(file)).toBe(TOKEN);
    execFileSync('icacls', [file, '/grant', '*S-1-1-0:R']);
    expect(() => readPrivateFile(file)).toThrow(/ownership and access rules/);
    execFileSync('icacls', [dir, '/grant', '*S-1-1-0:W']);
    const other = path.join(dir, 'another');
    expect(() => stagePrivateFile(other, TOKEN)).toThrow();
    expect(fs.existsSync(other)).toBe(false);
  });

  it.runIf(process.platform === 'darwin')('refuses extended allow rules even with private mode bits', () => {
    const dir = tmp('connect-acl-');
    const file = path.join(dir, 'token');
    stagePrivateFile(file, TOKEN);
    execFileSync('/bin/chmod', ['+a', 'everyone allow read', file]);
    expect(() => readPrivateFile(file)).toThrow(/ACL/);
    execFileSync('/bin/chmod', ['+a', 'everyone allow add_file', dir]);
    expect(() => stagePrivateFile(path.join(dir, 'another'), TOKEN)).toThrow(/ACL/);
  });

  it('follows the state file of a running gateway to its token file', { timeout: TIMEOUT_MS }, () => {
    const dir = tmp('connect-state-');
    const tokenFile = path.join(dir, 'gateway-token');
    fs.writeFileSync(tokenFile, `${TOKEN}\n`);
    expect(restrictToOwner(tokenFile)).toBe(true);
    const env = { D365_GATEWAY_STATE_FILE: path.join(dir, 'gateway.json') };
    writeGatewayState({ url: 'http://127.0.0.1:4555/mcp', tokenFile, pid: process.pid, startedAt: 'now' }, env);
    expect(resolveGatewayConnection(env, dir)).toEqual({ url: 'http://127.0.0.1:4555/mcp', token: TOKEN, source: 'the running gateway' });
    // D365_GATEWAY_TOKEN wins over the file.
    expect(resolveGatewayConnection({ ...env, D365_GATEWAY_TOKEN: 'x'.repeat(40) }, dir).token).toBe('x'.repeat(40));
  });

  it('ignores the state file of a gateway that is gone and falls back to the default address', () => {
    const dir = tmp('connect-stale-');
    fs.mkdirSync(path.join(dir, '.d365'));
    fs.writeFileSync(path.join(dir, '.d365', 'gateway-token'), TOKEN);
    expect(restrictToOwner(path.join(dir, '.d365', 'gateway-token'))).toBe(true);
    const env = { D365_GATEWAY_STATE_FILE: path.join(dir, 'gateway.json') };
    // A pid far above any real one.
    writeGatewayState({ url: 'http://127.0.0.1:4555/mcp', tokenFile: '/nowhere', pid: 2 ** 30, startedAt: 'then' }, env);
    expect(resolveGatewayConnection(env, dir)).toEqual({ url: 'http://127.0.0.1:3101/mcp', token: TOKEN, source: 'the default gateway address' });
    expect(resolveGatewayConnection({ ...env, D365_GATEWAY_PORT: '4999' }, dir).url).toBe('http://127.0.0.1:4999/mcp');
  });

  it('says how to get a token when there is none, with the command of the package that runs', () => {
    const dir = tmp('connect-none-');
    const env = { D365_GATEWAY_STATE_FILE: path.join(dir, 'gateway.json') };
    expect(() => resolveGatewayConnection(env, dir)).toThrow(/\(d365-fno-mcp gateway\)/);
    expect(() => resolveGatewayConnection(env, dir, 'd365-fno-mcp-server')).toThrow(/\(d365-fno-mcp-server gateway\)/);
  });
});

describe('gateway state file', () => {
  it('is owner-only, and is removed only by the gateway it describes', { timeout: TIMEOUT_MS }, () => {
    const dir = tmp('connect-file-');
    const env = { D365_GATEWAY_STATE_FILE: path.join(dir, 'sub', 'gateway.json') };
    const { file, ownerOnly } = writeGatewayState(
      { url: 'http://127.0.0.1:1/mcp', tokenFile: '/t', pid: 1234, startedAt: 'now', version: '1.0.0' },
      env
    );
    expect(ownerOnly).toBe(true);
    expect(file).toBe(gatewayStateFilePath(env));
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(readGatewayState(env)).toMatchObject({ pid: 1234, tokenFile: '/t' });
    removeGatewayState(999, env);
    expect(fs.existsSync(file)).toBe(true);
    removeGatewayState(1234, env);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('is limited to its owner before the address is in it, and is never published when that fails', () => {
    const dir = tmp('connect-limit-');
    const env = { D365_GATEWAY_STATE_FILE: path.join(dir, 'gateway.json') };
    const state = { url: 'http://127.0.0.1:1/mcp', tokenFile: '/t', pid: 1234, startedAt: 'now' };
    // A temporary file left behind is replaced, not reused.
    fs.writeFileSync(`${env.D365_GATEWAY_STATE_FILE}.${process.pid}.tmp`, 'left behind');
    const seen: { sameFolder: boolean; content: string }[] = [];
    const restrict = (file: string) => {
      // The OS can expand an 8.3 name in the runner's temp path. Compare
      // directory identities, including the volume, instead of their spellings.
      const expected = fs.statSync(dir, { bigint: true });
      const actual = fs.statSync(path.dirname(file), { bigint: true });
      seen.push({ sameFolder: actual.dev === expected.dev && actual.ino === expected.ino, content: fs.readFileSync(file, 'utf8') });
      return false;
    };
    expect(() => writeGatewayState(state, env, restrict)).toThrow(/protect gateway state/);
    expect(seen).toEqual([{ sameFolder: true, content: '' }]);
    expect(readGatewayState(env)).toBeNull();
    expect(fs.existsSync(env.D365_GATEWAY_STATE_FILE)).toBe(false);
  });

  it.runIf(process.platform === 'win32')('refuses a Windows folder everyone can change', () => {
    const dir = tmp('connect-acl-');
    execFileSync('icacls', [dir, '/grant', '*S-1-5-32-545:(OI)(CI)M']);
    const env = { D365_GATEWAY_STATE_FILE: path.join(dir, 'gateway.json') };
    const entries = (file: string) => execFileSync('icacls', [file], { encoding: 'utf8' }).match(/:\([^\r\n]*/g) ?? [];
    const plain = path.join(dir, 'plain.txt');
    fs.writeFileSync(plain, 'x');
    expect(entries(plain).length).toBeGreaterThan(1);
    expect(() => writeGatewayState({ url: 'http://127.0.0.1:1/mcp', tokenFile: '/t', pid: 1, startedAt: 'now' }, env)).toThrow(/Windows directory permissions/);
    expect(readGatewayState(env)).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('rejects a replaceable ancestor of an otherwise private directory', () => {
    const dir = tmp('connect-chain-');
    const env = { D365_GATEWAY_STATE_FILE: path.join(dir, 'private', 'gateway.json') };
    const state = { url: 'http://127.0.0.1:1/mcp', tokenFile: '/t', pid: 1234, startedAt: 'now' };
    writeGatewayState(state, env);
    fs.chmodSync(dir, 0o777);
    expect(readGatewayState(env)).toBeNull();
    expect(() => writeGatewayState(state, env)).toThrow(/directory/);
  });

  it('reads a malformed file as no state', () => {
    const dir = tmp('connect-bad-');
    const env = { D365_GATEWAY_STATE_FILE: path.join(dir, 'gateway.json') };
    fs.writeFileSync(env.D365_GATEWAY_STATE_FILE, '{"url": 1}');
    expect(readGatewayState(env)).toBeNull();
  });
});

describe('second gateway on a taken port', () => {
  it(
    'stops before it indexes, so it never writes the index a running gateway serves',
    async () => {
      const dir = tmp('connect-taken-');
      const classFile = path.join(dir, 'custom', 'ContosoPkg', 'ContosoModel', 'AxClass', 'ContosoTaken.xml');
      fs.mkdirSync(path.dirname(classFile), { recursive: true });
      fs.writeFileSync(classFile, axClass('ContosoTaken', { probe: 'public void probe()\n{\n}' }));
      const holder = createNetServer();
      await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve));
      const { port } = holder.address() as AddressInfo;
      const indexPath = path.join(dir, 'state', 'custom_index.db');
      try {
        await expect(
          launchGateway(
            loadGatewayConfig({
              D365_CUSTOM_METADATA_DIR: path.join(dir, 'custom'),
              D365_LOCAL_INDEX_DB_PATH: indexPath,
              D365_INDEX_DB_PATH: path.join(dir, 'unused_main_index.db'),
              D365_GATEWAY_PORT: String(port),
            })
          )
        ).rejects.toThrow(`Port ${port} on 127.0.0.1 is already in use`);
        expect(fs.existsSync(indexPath)).toBe(false);
      } finally {
        await new Promise<void>((r) => holder.close(() => r()));
      }
    },
    TIMEOUT_MS
  );

  it(
    'holds the port while it indexes, so a second start at the same time stops instead of indexing too',
    async () => {
      const dir = tmp('connect-race-');
      const classFile = path.join(dir, 'custom', 'ContosoPkg', 'ContosoModel', 'AxClass', 'ContosoRace.xml');
      fs.mkdirSync(path.dirname(classFile), { recursive: true });
      fs.writeFileSync(classFile, axClass('ContosoRace', { probe: 'public void probe()\n{\n}' }));
      // Enough files that the first start is still indexing when the second one begins.
      for (let i = 0; i < 400; i++) {
        fs.writeFileSync(path.join(path.dirname(classFile), `ContosoRace${i}.xml`), axClass(`ContosoRace${i}`, { probe: 'public void probe()\n{\n}' }));
      }
      const port = await freePort();
      const config = () =>
        loadGatewayConfig({
          D365_CUSTOM_METADATA_DIR: path.join(dir, 'custom'),
          D365_LOCAL_INDEX_DB_PATH: path.join(dir, 'state', 'custom_index.db'),
          D365_INDEX_DB_PATH: path.join(dir, 'unused_main_index.db'),
          D365_GATEWAY_PORT: String(port),
        });
      let firstDone = false;
      const first = launchGateway(config()).finally(() => (firstDone = true));
      // Wait until the first start holds the port (it does so before it indexes).
      const until = Date.now() + 10_000;
      for (;;) {
        // Connect, not bind: a bind of our own could take the port from the first start.
        const taken = await new Promise<boolean>((resolve) => {
          const socket = netConnect({ host: '127.0.0.1', port });
          socket.once('connect', () => (socket.destroy(), resolve(true)));
          socket.once('error', () => (socket.destroy(), resolve(false)));
        });
        if (taken || Date.now() > until) break;
        await new Promise((r) => setTimeout(r, 5));
      }
      await expect(launchGateway(config())).rejects.toThrow('already in use');
      // It stopped while the first start was still indexing, not after that one began to listen.
      expect(firstDone).toBe(false);
      const running = await first;
      await running.stop();
    },
    TIMEOUT_MS
  );
});

describe('bridge to a running gateway', () => {
  let dir: string;
  let port: number;
  let gateway: RunningGateway | undefined;
  const bridges: Bridge[] = [];
  const logs: string[] = [];

  const gatewayEnv = (): NodeJS.ProcessEnv => ({
    D365_CUSTOM_METADATA_DIR: path.join(dir, 'custom'),
    D365_LOCAL_INDEX_DB_PATH: path.join(dir, 'state', 'custom_index.db'),
    D365_INDEX_DB_PATH: path.join(dir, 'unused_main_index.db'),
    D365_GATEWAY_PORT: String(port),
  });

  beforeAll(async () => {
    dir = tmp('connect-gw-');
    const classFile = path.join(dir, 'custom', 'ContosoPkg', 'ContosoModel', 'AxClass', 'ContosoBridgeProbe.xml');
    fs.mkdirSync(path.dirname(classFile), { recursive: true });
    fs.writeFileSync(classFile, axClass('ContosoBridgeProbe', { probe: 'public void probe()\n{\n}' }));
    port = await freePort();
    // No D365_GATEWAY_TOKEN: the gateway generates one into a file, as on a developer machine.
    gateway = await launchGateway(loadGatewayConfig(gatewayEnv()));
  }, TIMEOUT_MS);

  afterEach(async () => {
    await Promise.allSettled(bridges.splice(0).map((bridge) => bridge.close()));
  });

  afterAll(async () => {
    await gateway?.stop();
  }, TIMEOUT_MS);

  async function connectedClient(resolve: () => { url: string; token: string; source: string }): Promise<Client> {
    const [clientSide, bridgeSide] = InMemoryTransport.createLinkedPair();
    bridges.push(startBridge({ client: bridgeSide, resolve, log: (line) => logs.push(line) }));
    const client = new Client({ name: 'connect-test', version: '1.0.0' });
    await client.connect(clientSide);
    return client;
  }

  const fromTokenFile = () => resolveGatewayConnection({ D365_GATEWAY_STATE_FILE: path.join(dir, 'none.json'), ...gatewayEnv() }, dir);

  it(
    'lists and calls the gateway tools with the token from the file the gateway wrote',
    async () => {
      const client = await connectedClient(fromTokenFile);
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toContain('search_symbols');
      const result = (await client.callTool({ name: 'search_symbols', arguments: { query: 'ContosoBridgeProbe' } })) as CallToolResult;
      expect(JSON.stringify(result.content)).toContain('ContosoBridgeProbe');
      expect(client.getInstructions()).toBeTruthy();
      await client.close();
    },
    TIMEOUT_MS
  );

  it(
    'forwards a 2026-07-28 client too (no session, per-request envelope)',
    async () => {
      const [clientSide, bridgeSide] = InMemoryTransport.createLinkedPair();
      bridges.push(startBridge({ client: bridgeSide, resolve: fromTokenFile, log: (line) => logs.push(line) }));
      const client = new Client({ name: 'connect-test-2026', version: '1.0.0' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
      await client.connect(clientSide);
      const result = (await client.callTool({ name: 'search_symbols', arguments: { query: 'ContosoBridgeProbe' } })) as CallToolResult;
      expect(JSON.stringify(result.content)).toContain('ContosoBridgeProbe');
      await client.close();
    },
    TIMEOUT_MS
  );

  it(
    'reconnects and repeats the handshake when the gateway restarts',
    async () => {
      const client = await connectedClient(fromTokenFile);
      await client.listTools();
      await gateway!.stop();
      gateway = await launchGateway(loadGatewayConfig(gatewayEnv()));
      const result = (await client.callTool({ name: 'search_symbols', arguments: { query: 'ContosoBridgeProbe' } })) as CallToolResult;
      expect(JSON.stringify(result.content)).toContain('ContosoBridgeProbe');
      expect(logs.some((line) => line.includes('reconnected'))).toBe(true);
      await client.close();
    },
    TIMEOUT_MS
  );

  it(
    'shares one reconnect between parallel requests after a restart',
    async () => {
      const mark = logs.length;
      const client = await connectedClient(fromTokenFile);
      await client.listTools();
      await gateway!.stop();
      gateway = await launchGateway(loadGatewayConfig(gatewayEnv()));
      const results = (await Promise.all(
        Array.from({ length: 6 }, () => client.callTool({ name: 'search_symbols', arguments: { query: 'ContosoBridgeProbe' } }))
      )) as CallToolResult[];
      for (const result of results) expect(JSON.stringify(result.content)).toContain('ContosoBridgeProbe');
      expect(logs.slice(mark).filter((line) => line.includes('reconnected'))).toHaveLength(1);
      await client.close();
    },
    TIMEOUT_MS
  );

  it(
    'follows a gateway restarted on another port with a new token',
    async () => {
      let current = fromTokenFile();
      const client = await connectedClient(() => current);
      await client.listTools();
      // A second gateway on its own port and state folder, so its token differs; then the first one stops.
      const otherDir = tmp('connect-gw2-');
      const otherPort = await freePort();
      const other = await launchGateway(
        loadGatewayConfig({ ...gatewayEnv(), D365_GATEWAY_PORT: String(otherPort), D365_LOCAL_INDEX_DB_PATH: path.join(otherDir, 'custom_index.db') })
      );
      try {
        current = { url: other.url, token: fs.readFileSync(path.join(otherDir, 'gateway-token'), 'utf8').trim(), source: 'test' };
        await gateway!.stop();
        const result = (await client.callTool({ name: 'search_symbols', arguments: { query: 'ContosoBridgeProbe' } })) as CallToolResult;
        expect(JSON.stringify(result.content)).toContain('ContosoBridgeProbe');
        await client.close();
      } finally {
        await other.stop();
        gateway = await launchGateway(loadGatewayConfig(gatewayEnv()));
      }
    },
    TIMEOUT_MS
  );

  it(
    'repeats a dropped tool call only when the tool is read-only',
    async () => {
      const calls: string[] = [];
      const server = createHttpServer((req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(req.method === 'GET' ? 405 : 200).end();
          return;
        }
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          const message = JSON.parse(body) as { id?: number; method: string; params?: { protocolVersion?: string; name?: string } };
          if (message.id === undefined) {
            res.writeHead(202).end();
            return;
          }
          if (message.method === 'tools/call') {
            calls.push(message.params!.name!);
            req.socket.destroy(); // the connection drops while the call runs
            return;
          }
          const result =
            message.method === 'tools/list'
              ? {
                  tools: [
                    { name: 'read_it', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
                    { name: 'write_it', inputSchema: { type: 'object' } },
                  ],
                }
              : { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'stub', version: '1' } };
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'drop-session' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
        });
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const { port: stubPort } = server.address() as AddressInfo;
      try {
        const client = await connectedClient(() => ({ url: `http://127.0.0.1:${stubPort}/mcp`, token: TOKEN, source: 'stub' }));
        await client.listTools();
        await expect(client.callTool({ name: 'write_it', arguments: {} })).rejects.toThrow(/D365 gateway/);
        expect(calls).toEqual(['write_it']);
        await expect(client.callTool({ name: 'read_it', arguments: {} })).rejects.toThrow(/D365 gateway/);
        expect(calls).toEqual(['write_it', 'read_it', 'read_it']);
        await client.close();
      } finally {
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
      }
    },
    TIMEOUT_MS
  );

  it(
    'drops a late answer from a replaced session when the client has reused its id',
    async () => {
      let sessions = 0;
      const server = createHttpServer((req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(req.method === 'DELETE' ? 200 : 405).end();
          return;
        }
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          const message = JSON.parse(body) as { id?: number; method: string; params?: { protocolVersion?: string } };
          if (message.id === undefined) {
            res.writeHead(202).end();
            return;
          }
          const session = message.method === 'initialize' ? `s${++sessions}` : String(req.headers['mcp-session-id']);
          const result =
            message.method === 'initialize'
              ? { protocolVersion: message.params?.protocolVersion, capabilities: {}, serverInfo: { name: 'stub', version: '1' } }
              : { session };
          const answer = () => {
            res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': session });
            res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
          };
          if (message.method === 'slow') setTimeout(answer, 400);
          else answer();
        });
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const { port: stubPort } = server.address() as AddressInfo;
      const [clientSide, bridgeSide] = InMemoryTransport.createLinkedPair();
      const bridge = startBridge({
        client: bridgeSide,
        resolve: () => ({ url: `http://127.0.0.1:${stubPort}/mcp`, token: TOKEN, source: 'stub' }),
        log: () => {},
      });
      const received: { id?: unknown; result?: { session?: string } }[] = [];
      clientSide.onmessage = (message) => void received.push(message as (typeof received)[number]);
      await clientSide.start();
      const waitFor = async (check: () => boolean) => {
        const until = Date.now() + 5_000;
        while (!check() && Date.now() < until) await new Promise((r) => setTimeout(r, 10));
      };
      const init = (id: number) => ({
        jsonrpc: '2.0' as const,
        id,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
      });
      try {
        await clientSide.send(init(1));
        await waitFor(() => received.some((m) => m.id === 1));
        await clientSide.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        await clientSide.send({ jsonrpc: '2.0', id: 5, method: 'slow' });
        await new Promise((r) => setTimeout(r, 50));
        // A new handshake replaces the session; the client then reuses id 5 for a new request.
        await clientSide.send(init(2));
        await waitFor(() => received.some((m) => m.id === 2));
        await clientSide.send({ jsonrpc: '2.0', id: 5, method: 'fast' });
        await new Promise((r) => setTimeout(r, 800));
        const fives = received.filter((m) => m.id === 5);
        expect(fives).toEqual([expect.objectContaining({ result: { session: 's2' } })]);
      } finally {
        await bridge.close();
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
      }
    },
    TIMEOUT_MS
  );

  it(
    'does not wait for a gateway that never answers the session DELETE',
    async () => {
      const server = createHttpServer((req, res) => {
        if (req.method === 'DELETE') return; // never answered
        if (req.method === 'GET') {
          res.writeHead(405).end();
          return;
        }
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          const message = JSON.parse(body) as { id?: number; method: string; params?: { protocolVersion?: string } };
          if (message.id === undefined) {
            res.writeHead(202).end();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'stuck-session' });
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: { protocolVersion: message.params?.protocolVersion, capabilities: {}, serverInfo: { name: 'stub', version: '1' } },
            })
          );
        });
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const { port: stubPort } = server.address() as AddressInfo;
      try {
        const [clientSide, bridgeSide] = InMemoryTransport.createLinkedPair();
        const bridge = startBridge({
          client: bridgeSide,
          resolve: () => ({ url: `http://127.0.0.1:${stubPort}/mcp`, token: TOKEN, source: 'stub' }),
          log: () => {},
        });
        const client = new Client({ name: 'connect-test', version: '1.0.0' });
        await client.connect(clientSide);
        const started = Date.now();
        await bridge.close();
        expect(Date.now() - started).toBeLessThan(5_000);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((r) => server.close(() => r()));
      }
    },
    TIMEOUT_MS
  );

  it(
    'answers with an error that says how to start the gateway when nothing listens',
    async () => {
      const closedPort = await freePort();
      const [clientSide, bridgeSide] = InMemoryTransport.createLinkedPair();
      bridges.push(
        startBridge({
          client: bridgeSide,
          resolve: () => ({ url: `http://127.0.0.1:${closedPort}/mcp`, token: TOKEN, source: 'test' }),
          log: () => {},
        })
      );
      const client = new Client({ name: 'connect-test', version: '1.0.0' });
      const error = await client.connect(clientSide).then(
        () => null,
        (e: unknown) => e as { code?: number; message: string }
      );
      expect(error?.message).toContain('d365-fno-mcp gateway');
      expect(error?.code).toBe(GATEWAY_UNREACHABLE);
    },
    TIMEOUT_MS
  );

  it(
    'says the token was refused instead of hanging',
    async () => {
      const client = new Client({ name: 'connect-test', version: '1.0.0' });
      const [clientSide, bridgeSide] = InMemoryTransport.createLinkedPair();
      bridges.push(startBridge({ client: bridgeSide, resolve: () => ({ ...fromTokenFile(), token: 'wrong-'.repeat(8) }), log: () => {} }));
      await expect(client.connect(clientSide)).rejects.toThrow(/401/);
    },
    TIMEOUT_MS
  );

  it(
    'runs as the connect command over real stdio',
    async () => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        // tsx by file URL: the child runs in the gateway's folder, where a bare 'tsx' does not resolve.
        args: ['--import', pathToFileURL(path.join(root, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href, path.join(root, 'src', 'clientIndex.ts'), 'connect'],
        cwd: dir,
        env: { ...(process.env as Record<string, string>), ...(gatewayEnv() as Record<string, string>), D365_GATEWAY_STATE_FILE: path.join(dir, 'none.json') },
        stderr: 'pipe',
      });
      const client = new Client({ name: 'connect-stdio-test', version: '1.0.0' });
      await client.connect(transport);
      const result = (await client.callTool({ name: 'search_symbols', arguments: { query: 'ContosoBridgeProbe' } })) as CallToolResult;
      expect(JSON.stringify(result.content)).toContain('ContosoBridgeProbe');
      await client.close();
    },
    TIMEOUT_MS
  );
});
