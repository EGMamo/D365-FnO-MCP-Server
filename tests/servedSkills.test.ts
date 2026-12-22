import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { McpServer } from '@modelcontextprotocol/server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { createHttpApp, type SessionContext } from '../src/server/httpTransport.js';
import { captureLocalTools } from '../src/gateway/localTools.js';
import { createGatewayServer, HostedCatalog, type GatewayRuntime } from '../src/gateway/server.js';
import type { UpstreamSession } from '../src/gateway/upstream.js';
import type { GatewayConfig, LocalIndex } from '../src/gateway/types.js';
import { findAssetsDir } from '../src/cli/guidance.js';
import { loadServedSkills, loadShippedSkills, type ServedSkills } from '../src/skills/servedSkills.js';
import { seedDb } from './helpers/toolHarness.js';

const API_KEY = 'skills-api-key-1234567890-abcdefghijklmnop';
const MODERN = { versionNegotiation: { mode: { pin: '2026-07-28' } } } as const;
const SKILLS_DIR = path.join(findAssetsDir(), 'agents', 'skills');
const SHIPPED = fs.readdirSync(SKILLS_DIR).filter((name) => fs.existsSync(path.join(SKILLS_DIR, name, 'SKILL.md'))).sort();

let skills: ServedSkills;
beforeAll(async () => {
  skills = await loadServedSkills(SKILLS_DIR);
});

const listeners: Server[] = [];
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close().catch(() => undefined)));
  await Promise.all(
    listeners.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.close(() => resolve());
          s.closeAllConnections();
        })
    )
  );
});

async function listen(factory: (context?: SessionContext) => McpServer | ReturnType<typeof createGatewayServer>): Promise<string> {
  const app = createHttpApp(factory, {
    port: 0,
    apiKeys: [{ name: 'test', key: API_KEY }],
    version: '0.1.0',
    rateLimitMaxRequests: 10_000,
    rateLimitWindowMs: 60_000,
    requestTimeoutMs: 5_000,
    trustProxyHops: 0,
    maxConcurrentSessions: 100,
    sessionIdleTimeoutMs: 60_000,
  });
  const server = await new Promise<Server>((resolve) => {
    const created = app.listen(0, '127.0.0.1', () => resolve(created));
  });
  listeners.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
}

async function connect(url: string, modern: boolean): Promise<Client> {
  const client = new Client({ name: 'skills-client', version: '1.0.0' }, modern ? MODERN : {});
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { 'X-API-Key': API_KEY } } }));
  clients.push(client);
  return client;
}

/** Lists, gets and reads every served skill the way a host does: each file checked against its digest. */
async function expectServedSkills(client: Client, modern: boolean): Promise<void> {
  const host = new SkillsClient(client);
  expect(host.supported).toBe(true);
  const listing = await host.list();
  expect(listing.skills.map((skill) => skill.frontmatter.name).sort()).toEqual(SHIPPED);
  if (modern) expect(listing).toMatchObject({ ttlMs: 0, cacheScope: 'private' });
  for (const skill of listing.skills) {
    const { skill: got } = await host.get(skill.uri);
    expect(got).toEqual(skill);
    const file = await host.read(skill);
    expect(file.verified).toBe(true);
    const name = String(skill.frontmatter.name);
    expect(file.text).toBe(fs.readFileSync(path.join(SKILLS_DIR, name, 'SKILL.md'), 'utf8'));
  }
  await expect(host.get('skill://no-such-skill/SKILL.md')).rejects.toThrow(/No skill is served/);
}

describe('loadServedSkills', () => {
  it('serves every skill in agents/skills with the digest of each file', () => {
    expect(skills.entries.map((entry) => entry.uri)).toEqual(SHIPPED.map((name) => `skill://${name}/SKILL.md`));
    for (const entry of skills.entries) {
      const name = String(entry.frontmatter.name);
      const files = (fs.readdirSync(path.join(SKILLS_DIR, name), { recursive: true }) as string[])
        .map((file) => file.replace(/\\/g, '/'))
        .filter((file) => fs.statSync(path.join(SKILLS_DIR, name, file)).isFile());
      const expected = files.map((file) => {
        const bytes = fs.readFileSync(path.join(SKILLS_DIR, name, file));
        return { uri: `skill://${name}/${file}`, digest: `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`, size: bytes.length };
      });
      const byUri = (a: unknown, b: unknown) => (a as { uri: string }).uri.localeCompare((b as { uri: string }).uri);
      expect([...(entry.resources as unknown[])].sort(byUri)).toEqual(expected.sort(byUri));
    }
  });

  it('serves the supporting files of a skill too', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'served-skills-'));
    try {
      fs.mkdirSync(path.join(dir, 'demo', 'references'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'demo', 'SKILL.md'), '---\nname: demo\ndescription: A demo skill.\n---\nSee references/GUIDE.md.\n');
      fs.writeFileSync(path.join(dir, 'demo', 'references', 'GUIDE.md'), '# Guide\n');
      fs.mkdirSync(path.join(dir, 'not-a-skill'));
      const served = await loadServedSkills(dir);
      expect(served.entries.map((entry) => (entry.resources as { uri: string }[]).map((file) => file.uri))).toEqual([
        ['skill://demo/SKILL.md', 'skill://demo/references/GUIDE.md'],
      ]);
      expect(served.files.get('skill://demo/references/GUIDE.md')).toBe('# Guide\n');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ships agents/ in the server image, so the hosted server serves the skills too', () => {
    const runtime = fs.readFileSync(path.join(findAssetsDir(), 'Dockerfile'), 'utf8').split(/^FROM /m).at(-1) ?? '';
    expect(runtime).toMatch(/^COPY agents \.\/agents$/m);
  });

  it('finds the shipped skills from the package', async () => {
    const shipped = await loadShippedSkills();
    expect(shipped?.entries.map((entry) => entry.frontmatter.name).sort()).toEqual(SHIPPED);
  });
});

describe('the server serves its skills', () => {
  const factory = () => new McpServer({ name: 'skills-test', version: '0.0.0' }, { extensions: [skills.extension] });

  it.each([
    ['2026-07-28', true],
    ['2025-era', false],
  ])('to a %s client', async (_era, modern) => {
    const client = await connect(await listen(factory), modern);
    expect(client.getProtocolEra()).toBe(modern ? 'modern' : 'legacy');
    await expectServedSkills(client, modern);
  });
});

describe('the gateway serves its skills', () => {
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
    privatePrefixes: [],
    forwardPolicy: 'open',
    upstreamTimeoutMs: 5_000,
    reindexTtlMs: 60_000,
    workspace,
  };
  const hosted = {
    isAvailable: () => true,
    serverVersion: '1.0.0',
    lastError: null,
    listTools: vi.fn(async () => []),
    callTool: vi.fn(async () => ({ content: [] })),
    listResources: vi.fn(async () => ({ resources: [] })),
    readResource: vi.fn(async ({ uri }: { uri: string }) => ({ contents: [{ uri, text: 'hosted' }] })),
    listPrompts: vi.fn(async () => ({ prompts: [] })),
    getPrompt: vi.fn(async () => ({ messages: [] })),
    close: vi.fn(async () => undefined),
  };

  function runtime(hostedUrl: string | null): GatewayRuntime {
    const db = seedDb([{ type: 'Class', name: 'ContosoLocalHelper' }]);
    const localIndex = { db, customDir: workspace.customMetadataDir, status: () => ({}), ensureFresh: async () => {} } as unknown as LocalIndex;
    const local = captureLocalTools(db, localIndex, workspace);
    return {
      config: { ...config, hostedUrl },
      localIndex,
      local,
      skills,
      standardNames: null,
      catalog: new HostedCatalog(local),
      layered: null,
      openUpstream: () => hosted as unknown as UpstreamSession,
      sharedUpstream: () => hosted as unknown as UpstreamSession,
      returnSharedUpstream: () => undefined,
      releaseUpstream: () => undefined,
      hosted: () => ({ reachable: true, lastError: null }),
      closeUpstreams: async () => undefined,
    };
  }

  it.each([
    ['hosted mode, 2026-07-28 client', 'https://hosted.example/mcp', true],
    ['hosted mode, 2025-era client', 'https://hosted.example/mcp', false],
    ['local mode, 2026-07-28 client', null, true],
    ['local mode, 2025-era client', null, false],
  ])('in %s', async (_case, hostedUrl, modern) => {
    hosted.readResource.mockClear();
    const gateway = runtime(hostedUrl);
    const client = await connect(await listen((context) => createGatewayServer(gateway, context)), modern);
    await expectServedSkills(client, modern);
    // Skill files come from the gateway's own copy, never from the hosted server.
    expect(hosted.readResource).not.toHaveBeenCalled();
    await expect(client.readResource({ uri: 'skill://no-such-skill/SKILL.md' })).rejects.toThrow();
    // A scheme is case-insensitive: an upper-case skill URI is still answered here, not relayed.
    await expect(client.readResource({ uri: 'SKILL://d365-xpp-code/SKILL.md' })).rejects.toThrow();
    expect(hosted.readResource).not.toHaveBeenCalled();
  });

  it('still relays other resources to the hosted server', async () => {
    const gateway = runtime('https://hosted.example/mcp');
    const client = await connect(await listen((context) => createGatewayServer(gateway, context)), false);
    const result = await client.readResource({ uri: 'd365kb://some-topic' });
    expect(result.contents[0]).toMatchObject({ uri: 'd365kb://some-topic', text: 'hosted' });
  });

  it('declares no skills when it has none', async () => {
    const gateway = { ...runtime(null), skills: null };
    const client = await connect(await listen((context) => createGatewayServer(gateway, context)), true);
    expect(new SkillsClient(client).supported).toBe(false);
  });
});
