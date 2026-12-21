import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { Tool } from '@modelcontextprotocol/client';
import { captureLocalTools } from '../src/gateway/localTools.js';
import { createGatewayServer, HostedCatalog, type GatewayRuntime } from '../src/gateway/server.js';
import { KNOWN_HOSTED_TOOL_NAMES } from '../src/gateway/surface.js';
import type { UpstreamSession } from '../src/gateway/upstream.js';
import type { GatewayConfig, LocalIndex } from '../src/gateway/types.js';
import { listSurface, measureSurface, surfaceEntry, type SurfaceSize } from './helpers/toolSurface.js';
import { seedDb } from './helpers/toolHarness.js';

/**
 * The tool surface clients depend on: the names of the hosted (full profile) and gateway tools and the input
 * keys of each tool. Removing or renaming a tool, or adding, removing or renaming an input key, breaks .mcp.json
 * entries, agent definitions and gateway routing, so it fails here until the snapshot is updated on purpose:
 *
 *   npm run test:surface:update
 *
 * Commit the rewritten tests/__surface__/tool-surface.json with the change and say why in the pull request.
 */
const SNAPSHOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '__surface__', 'tool-surface.json');
const UPDATE = process.env.UPDATE_TOOL_SURFACE === '1';

/** Description token budget for the full profile (estimated as characters / 4). */
const FULL_DESCRIPTION_TOKEN_BUDGET = 4_800;

interface Snapshot {
  server: Record<string, { input: string[] }>;
  core: string[];
  gateway: string[];
}

const workspace = {
  workspaceDir: '',
  customMetadataDir: '/dev/null/CustomModels',
  targetProject: '',
  targetPackage: '',
  targetModel: '',
  targetSolution: '',
  writableModels: [],
};

const gatewayConfig: GatewayConfig = {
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
  privatePrefixes: [],
  forwardPolicy: 'open',
  upstreamTimeoutMs: 5_000,
  reindexTtlMs: 60_000,
  workspace,
};

/** What an agent connected to a gateway in front of a hosted server listing `hostedTools` is offered. */
async function listGatewaySurface(hostedTools: Tool[], config: GatewayConfig = gatewayConfig): Promise<Tool[]> {
  const db = seedDb([]);
  const localIndex = { db, customDir: workspace.customMetadataDir, status: () => ({}) } as unknown as LocalIndex;
  const local = captureLocalTools(db, localIndex, workspace);
  const upstream = {
    isAvailable: () => true,
    serverVersion: null,
    lastError: null,
    listTools: vi.fn(async () => hostedTools),
    callTool: vi.fn(),
    close: vi.fn(async () => undefined),
  };
  const runtime: GatewayRuntime = {
    config,
    localIndex,
    local,
    standardNames: null,
    catalog: new HostedCatalog(local),
    layered: null,
    openUpstream: () => upstream as unknown as UpstreamSession,
    sharedUpstream: () => upstream as unknown as UpstreamSession,
    returnSharedUpstream: () => undefined,
    releaseUpstream: () => undefined,
    hosted: () => ({ reachable: true, lastError: null }),
    closeUpstreams: async () => undefined,
  };
  const server = createGatewayServer(runtime);
  const client = new Client({ name: 'surface-test', version: '0.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
    db.close();
  }
}

/** Every difference between the recorded and the current surface, one line each. */
function diffSurface(recorded: Snapshot, current: Snapshot): string[] {
  const problems: string[] = [];
  for (const [name, entry] of Object.entries(recorded.server)) {
    const now = current.server[name];
    if (!now) {
      problems.push(`server: ${name} was removed or renamed`);
      continue;
    }
    const removed = entry.input.filter((key) => !now.input.includes(key));
    const added = now.input.filter((key) => !entry.input.includes(key));
    if (removed.length > 0 || added.length > 0) {
      problems.push(`server: ${name} input keys changed (removed: ${removed.join(', ') || '-'}; added: ${added.join(', ') || '-'}; * = required)`);
    }
  }
  for (const name of Object.keys(current.server)) {
    if (!recorded.server[name]) problems.push(`server: ${name} is new`);
  }
  for (const list of ['core', 'gateway'] as const) {
    for (const name of recorded[list]) if (!current[list].includes(name)) problems.push(`${list}: ${name} was removed or renamed`);
    for (const name of current[list]) if (!recorded[list].includes(name)) problems.push(`${list}: ${name} is new`);
  }
  return problems;
}

function approvedSnapshot(snapshotPath: string, current: Snapshot, update: boolean): Snapshot {
  if (update) {
    fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
    fs.writeFileSync(snapshotPath, `${JSON.stringify(current, null, 2)}\n`);
  }
  if (!fs.existsSync(snapshotPath)) throw new Error('approved tool surface snapshot is missing; run npm run test:surface:update if intended');
  return JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as Snapshot;
}

const sizes: Record<string, SurfaceSize> = {};
let full: Tool[];
let core: Tool[];
let gateway: Tool[];
let gatewayCore: Tool[];

beforeAll(async () => {
  full = await listSurface({ profile: 'full' });
  core = await listSurface({ profile: 'core' });
  gateway = await listGatewaySurface(full);
  gatewayCore = await listGatewaySurface(full, { ...gatewayConfig, toolProfile: 'core' });
  sizes.full = measureSurface(full);
  sizes.core = measureSurface(core);
  sizes.gateway = measureSurface(gateway);
  sizes.gatewayCore = measureSurface(gatewayCore);
});

const SIZE_REPORT = path.join(path.dirname(SNAPSHOT), 'tool-surface-size.json');

afterAll(() => {
  // The token report the pull request quotes (estimated as characters / 4); rewritten with the snapshot.
  if (UPDATE) fs.writeFileSync(SIZE_REPORT, `${JSON.stringify({ estimate: 'tokens = ceil(chars / 4)', ...sizes }, null, 2)}\n`);
});

describe('tool surface snapshot', () => {
  it('matches the approved surface (names and input keys of every tool)', () => {
    const current: Snapshot = {
      server: Object.fromEntries(full.map((tool) => [tool.name, surfaceEntry(tool)] as const).sort(([a], [b]) => a.localeCompare(b))),
      core: core.map((tool) => tool.name).sort(),
      gateway: gateway.map((tool) => tool.name).sort(),
    };
    const recorded = approvedSnapshot(SNAPSHOT, current, UPDATE);
    expect(diffSurface(recorded, current), 'unapproved tool surface change; run npm run test:surface:update if it is intended').toEqual([]);
  });

  it('requires explicit update mode to create a missing snapshot', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tool-surface-'));
    const snapshot = path.join(dir, 'snapshot.json');
    const current: Snapshot = { server: {}, core: [], gateway: [] };
    try {
      expect(() => approvedSnapshot(snapshot, current, false)).toThrow('approved tool surface snapshot is missing');
      expect(fs.existsSync(snapshot)).toBe(false);
      expect(approvedSnapshot(snapshot, current, true)).toEqual(current);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lists 68 tools on a full hosted server and 69 in the gateway (local_index_status added)', () => {
    expect(full).toHaveLength(68);
    expect(gateway).toHaveLength(69);
    expect(gateway.map((tool) => tool.name).filter((name) => !full.some((tool) => tool.name === name))).toEqual(['local_index_status']);
  });

  it('keeps the gateway list of known hosted tools in step with the server', () => {
    expect([...KNOWN_HOSTED_TOOL_NAMES].sort()).toEqual(full.map((tool) => tool.name).sort());
  });

  it('keeps every description within the token budget and leaves no tool with a one-line description', () => {
    expect(sizes.full.descriptionTokens).toBeLessThanOrEqual(FULL_DESCRIPTION_TOKEN_BUDGET);
    const terse = full.filter((tool) => (tool.description ?? '').split(/\s+/).filter(Boolean).length <= 12).map((tool) => tool.name);
    expect(terse).toEqual([]);
  });

  it('costs a client fewer tokens in the core profile', () => {
    expect(sizes.core.tools).toBeLessThan(sizes.full.tools);
    expect(sizes.core.totalTokens).toBeLessThan(sizes.full.totalTokens * 0.6);
    expect(sizes.gatewayCore.tools).toBe(sizes.core.tools + 1);
  });

  it('gives a core gateway in front of a full hosted server the core descriptions', () => {
    const coreDescriptions = new Map(core.map((tool) => [tool.name, tool.description]));
    for (const tool of gatewayCore.filter((t) => coreDescriptions.has(t.name))) {
      expect(tool.description, tool.name).toBe(coreDescriptions.get(tool.name));
    }
  });
});
