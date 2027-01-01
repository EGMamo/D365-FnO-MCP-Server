import { Server, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { CallToolResult, Tool } from '@modelcontextprotocol/server';
import { ZodError } from 'zod';
import net from 'node:net';
import { startHttpServer, type RunningHttpServer, type SessionContext } from '../server/httpTransport.js';
import { CLIENT_ENTRY_NAME, buildClientEntry, printClientEntry as printSharedClientEntry } from '../utils/clientEntry.js';
import { logger } from '../utils/logger.js';
import { PrivateFileError } from '../utils/ownerOnly.js';
import {
  isSkillUri,
  loadShippedSkills,
  readSkillResource,
  serveSkillsOnLowLevelServer,
  SKILLS_CAPABILITY,
  type ServedSkills,
} from '../skills/servedSkills.js';
import { VERSION } from '../version.js';
import { GatewayConfigError, loadGatewayConfig } from './config.js';
import { openLayeredIndex, type LayeredIndex } from './layeredIndex.js';
import { openLocalIndex } from './localIndex.js';
import { captureLocalTools } from './localTools.js';
import { startCustomXrefImport } from './xrefImport.js';
import { removeGatewayState, writeGatewayState } from './stateFile.js';
import { allowSourceFileRoot } from '../indexer/sourceFiles.js';
import { readStandardIndexSource } from '../indexer/standardSdk.js';
import { openDbReadOnly, type Database } from '../indexer/db.js';
import { standardPort } from './standardPort.js';
import { privatePayloadReason, sanitizeReason } from './merge.js';
import {
  LOCAL_ONLY_TOOL_NAMES,
  SPLIT_TOOL_NAMES,
  MERGE_TOOL_NAMES,
  OWNER_ROUTED_TOOL_NAMES,
  computeSkewedTools,
  executeToolCall,
  layerableToolNames,
} from './router.js';
import { HOSTED_RETRY_MS, UpstreamSession, UpstreamUnavailableError, compareVersions } from './upstream.js';
import { computeSurfaceSkew, describeSurfaceSkew, type SurfaceSkew } from './surface.js';
import { describeForProfile, inToolProfile, type ToolProfile } from '../tools/profiles.js';
import { READ_ONLY_TOOL } from '../tools/annotations.js';
import { LOCAL_TOOL_FIRST_GUIDANCE, TOOL_FIRST_GUIDANCE } from '../server/toolGuidance.js';
import { addFileTargets } from '../workspace/fileTargets.js';
import type { GatewayConfig, LocalIndex, LocalToolDefinition, LocalTools, RouteContext, StandardNameCheck, UpstreamPort } from './types.js';

/**
 * The hybrid gateway's MCP endpoint. Each downstream agent session gets a low-level
 * `Server` (hosted tools arrive as JSON Schema, which `McpServer` cannot re-register)
 * and, on first use, its own connection to the hosted server, so the hosted server
 * sees the client's SDK version and keeps per-agent state. Everything else is shared:
 * the local index, the local tool handlers and the hosted tool list.
 */

const SERVER_NAME = 'd365-fno-mcp-gateway';

/** Name the gateway's loopback API key goes by in the transport's logs. */
const TOKEN_KEY_NAME = 'gateway';

/** A hosted tool list is reused this long before the next tools/list asks the hosted server again. */
const HOSTED_TOOLS_TTL_MS = 60_000;

/** How long a graceful shutdown may take before the process exits regardless. */
const SHUTDOWN_TIMEOUT_MS = 10_000;

/** How long a shutdown waits for the hosted server to end the sessions; it ends them itself when they idle out. */
const UPSTREAM_CLOSE_GRACE_MS = 2_000;

/** One agent making parallel tool calls stays far below this per minute. */
const RATE_LIMIT_MAX_REQUESTS = 1_000;
const RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * Each downstream session holds one hosted session, so the cap also protects the hosted server's own. Headless
 * clients never end their sessions, so at the cap an idle one gives its slot to a new client (sessionEvictAfterMs).
 */
const MAX_CONCURRENT_SESSIONS = 25;
const SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const SESSION_EVICT_AFTER_MS = 15_000;

/** A merge call can make several hosted calls in a row; the response timer must outlast a few of their timeouts. */
const MIN_REQUEST_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_FACTOR = 4;

/** Marks a tool the gateway can answer from local data only while the hosted server is down. */
const UNAVAILABLE_PREFIX = '[hosted unavailable] ';

/** The input id the printed client entry asks the token under; the VS Code form of a secret prompt. */
const TOKEN_INPUT_ID = 'd365-gateway-token';

const HYBRID_NOTE = [
  'This server is a local gateway in front of the hosted D365 Finance and Operations MCP server.',
  'Standard Microsoft and ISV metadata comes from the hosted index; the custom models on this machine are indexed locally and their code is never sent to the hosted server.',
  'Search, label, listing, schema and reference tools merge both sides and tag rows with source "local" or "hosted"; a trailing {"gateway":{"warnings":[...]}} item says when one side could not answer.',
  'local_index_status reports the local index and the hosted connection when something looks wrong; no lookup needs it first.',
].join(' ');

const LOCAL_MODE_NOTE = [
  'This server is a local gateway in local mode: it answers from the custom models on this machine only, indexed here; there is no hosted server.',
  'Standard Microsoft and ISV objects are not indexed, so a lookup of one finds nothing; the tools that need the hosted index are not offered.',
  'local_index_status reports the local index when something looks wrong; no lookup needs it first.',
].join(' ');

const LOCAL_MODE_INSTRUCTIONS = `${LOCAL_MODE_NOTE}\n\n${LOCAL_TOOL_FIRST_GUIDANCE}`;

const LOCAL_STANDARD_NOTE = [
  'This server is a local gateway in local mode with a standard index: standard Microsoft objects come from a standard index on this machine, and the custom models on this machine are indexed here; there is no hosted server.',
  'Search, label, listing, schema and reference tools merge both and tag rows with source "local" (custom) or "standard".',
  'local_index_status reports both indexes when something looks wrong; no lookup needs it first.',
].join(' ');

const LOCAL_STANDARD_INSTRUCTIONS = `${LOCAL_STANDARD_NOTE}\n\n${LOCAL_TOOL_FIRST_GUIDANCE}`;

/** Stands in for the hosted server in local mode: nothing is configured, so nothing is ever sent anywhere. */
const NO_UPSTREAM: UpstreamPort = {
  configured: false,
  isAvailable: () => false,
  listTools: () => Promise.resolve([]),
  callTool: () => Promise.reject(new Error('local mode: no hosted server is configured')),
  serverVersion: null,
};

const HOSTED_INSTRUCTIONS_MISSING = "The hosted server's own instructions were not available when this gateway started.";

/** Environment variable behind each UpstreamSession option, for problems found while building one. */
const CONNECTION_SETTINGS: Readonly<Record<string, string>> = {
  url: 'D365_HOSTED_MCP_URL',
  apiKey: 'D365_HOSTED_API_KEY',
  clientSdkVersion: 'D365_APP_VERSION',
};

/** A client SDK version the hosted server's header parser accepts: printable ASCII, 64 characters at most. */
function declarableVersion(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length <= 64 && /^[\x20-\x7e]+$/.test(trimmed) ? trimmed : null;
}

/** Builds a hosted connection, turning the options the connection rejects into config problems that name no values. */
function connectTo(config: GatewayConfig, clientSdkVersion: string | null): UpstreamSession {
  if (config.hostedUrl === null || config.hostedApiKey === null) {
    throw new Error('local mode: no hosted server is configured');
  }
  try {
    return new UpstreamSession({
      url: config.hostedUrl,
      apiKey: config.hostedApiKey,
      clientSdkVersion,
      timeoutMs: config.upstreamTimeoutMs,
      gatewayVersion: VERSION,
    });
  } catch (error) {
    if (!(error instanceof ZodError)) throw error;
    throw new GatewayConfigError(
      error.issues.map((issue) => {
        const key = String(issue.path[0] ?? '');
        return `${CONNECTION_SETTINGS[key] ?? key}: ${issue.message}`;
      })
    );
  }
}

/** A hosted connection that can also tell what the hosted server said about itself at initialize. */
type HostedConnection = UpstreamPort & { readonly instructions?: string };

/**
 * What the gateway knows about the hosted server: its tool list (served stale while a
 * refresh fails), its version and instructions, and which merge tools no longer match
 * the local implementation. One instance serves every downstream session.
 */
export class HostedCatalog {
  instructions: string | undefined;
  private list: readonly Tool[] = [];
  private byName: ReadonlyMap<string, Tool> = new Map();
  private skewed: ReadonlySet<string> = new Set();
  private surface: SurfaceSkew = { missing: [], unknown: [] };
  private loadedAt = 0;
  private failedAt = 0;
  private refreshing: Promise<void> | null = null;
  private hostedVersion: string | null = null;
  private skewNote: string | null = null;
  private lastFailure: string | null = null;
  private readonly listeners = new Set<() => void>();

  /** Tools whose hosted schema is compared with the local one: the merge tools, plus the forwarded ones the gateway runs itself over a standard index. */
  private readonly skewChecked: readonly string[];

  constructor(
    private readonly local: LocalTools,
    layered = false
  ) {
    this.skewChecked = layered ? [...MERGE_TOOL_NAMES, ...layerableToolNames(local)] : MERGE_TOOL_NAMES;
  }

  /** False until a hosted tool list was received once. */
  get loaded(): boolean {
    return this.loadedAt > 0;
  }

  get tools(): readonly Tool[] {
    return this.list;
  }

  get toolMap(): ReadonlyMap<string, Tool> {
    return this.byName;
  }

  get skewedTools(): ReadonlySet<string> {
    return this.skewed;
  }

  /** How the hosted tool names differ from the ones this gateway routes; both lists empty when they agree. */
  get surfaceSkew(): SurfaceSkew {
    return this.surface;
  }

  get version(): string | null {
    return this.hostedVersion;
  }

  /** Why the gateway and the hosted server may not agree, or null. */
  get versionNote(): string | null {
    return this.skewNote;
  }

  /** Safe text for the last failed refresh; null once one succeeded. */
  get failure(): string | null {
    return this.lastFailure;
  }

  /** True when the list is missing, old, or the last attempt failed: a reason to try again soon. */
  get needsRefresh(): boolean {
    return !this.loaded || this.lastFailure !== null || Date.now() - this.loadedAt >= HOSTED_TOOLS_TTL_MS;
  }

  /** Calls `listener` whenever the hosted tool list is received for the first time or changes; returns the way to stop. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Remembers the hosted version and, when it differs from the gateway's, says so once per version. */
  noteVersion(version: string | null): void {
    if (version === null) return;
    const shown = version.slice(0, 64);
    if (shown === this.hostedVersion) return;
    this.hostedVersion = shown;
    const { skew, message } = compareVersions(VERSION, shown);
    this.skewNote = skew ? (message ?? null) : null;
    if (skew) logger.warn(message ?? 'The gateway and the hosted server run different versions', { gateway: VERSION, hosted: shown });
  }

  /** Records a failed attempt to reach the hosted server. Only the first failure after a success is a warning. */
  noteFailure(error: unknown): void {
    this.failedAt = Date.now();
    const reason = error instanceof UpstreamUnavailableError ? error.message : sanitizeReason(error);
    const log = this.lastFailure === null ? logger.warn : logger.debug;
    log('Could not load the hosted tool list; hosted tools are unavailable until the hosted server answers', { reason });
    this.lastFailure = reason;
  }

  /**
   * Reloads the hosted tool list through `upstream` when it is older than the TTL. Single-flight, never
   * throws, and a failed attempt keeps the previous list.
   */
  refresh(upstream: HostedConnection): Promise<void> {
    if (this.refreshing) return this.refreshing;
    const now = Date.now();
    if (this.loaded && now - this.loadedAt < HOSTED_TOOLS_TTL_MS) return Promise.resolve();
    if (this.failedAt > 0 && now - this.failedAt < HOSTED_RETRY_MS) return Promise.resolve();
    this.refreshing = this.load(upstream).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async load(upstream: HostedConnection): Promise<void> {
    try {
      this.apply(await upstream.listTools());
      this.noteVersion(upstream.serverVersion);
      // Sessions that start after a late first contact still get the hosted instructions.
      this.instructions ??= upstream.instructions;
    } catch (error) {
      this.noteFailure(error);
    }
  }

  private apply(tools: Tool[]): void {
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const skewed = computeSkewedTools(byName, this.local, this.skewChecked);
    for (const name of skewed) {
      if (!this.skewed.has(name)) {
        logger.warn('Hosted tool arguments differ from the gateway implementation; forwarding it unchanged', { tool: name });
      }
    }
    // A renamed or removed merge tool would otherwise be forwarded under its new name without the custom models.
    const surface = computeSurfaceSkew(byName.keys(), SURFACE_ROUTED, this.local.definitions().map((definition) => definition.name));
    const note = describeSurfaceSkew(surface);
    if (note !== null && note !== describeSurfaceSkew(this.surface)) {
      logger.warn(note, { missing: surface.missing, unknown: surface.unknown });
    }
    this.surface = surface;
    const changed = !this.loaded || JSON.stringify(tools) !== JSON.stringify(this.list);
    this.list = tools;
    this.byName = byName;
    this.skewed = skewed;
    this.loadedAt = Date.now();
    this.failedAt = 0;
    this.lastFailure = null;
    if (changed) for (const listener of [...this.listeners]) listener();
  }
}

/** Hosted connections 2026-era requests share, one per declared SDK version; past this the least recently used closes. */
export const MAX_SHARED_UPSTREAMS = 8;
/** A shared hosted connection no 2026-era request used for this long is closed at the next request. */
export const SHARED_UPSTREAM_IDLE_MS = 15 * 60 * 1000;

/** The tools whose absence from the hosted list the surface check reports: the ones the gateway merges or routes by owner. */
const SURFACE_ROUTED: readonly string[] = [...MERGE_TOOL_NAMES, ...OWNER_ROUTED_TOOL_NAMES];

/** The state every downstream session shares. */
export interface GatewayRuntime {
  readonly config: GatewayConfig;
  readonly localIndex: LocalIndex;
  readonly local: LocalTools;
  /** Handlers over the standard index with the custom one laid on top; null without a standard index. */
  readonly layered: LocalTools | null;
  /** The standard index alone in the hosted server's place (local mode, hosted down); null without a standard index. */
  readonly standard?: UpstreamPort | null;
  /**
   * D365_GATEWAY_FORWARD_POLICY=allowlist: verifies reference chains against the standard index before
   * anything is forwarded; null when the policy is open.
   */
  readonly standardNames: StandardNameCheck | null;
  readonly catalog: HostedCatalog;
  /** The skills this gateway serves over MCP (its own copy of agents/skills, in hosted and local mode); null for none. */
  readonly skills?: ServedSkills | null;
  /** Opens the hosted connection of one downstream session; connects on first use. */
  openUpstream(clientSdkVersion?: string | null): UpstreamSession;
  /**
   * The hosted connection that 2026-era requests share: those clients keep no session, so one connection per
   * declared SDK version serves them all. Created on first use, closed by `closeUpstreams`.
   */
  sharedUpstream(clientSdkVersion?: string | null): UpstreamSession;
  /** Hands back a connection `sharedUpstream` lent; one evicted meanwhile closes once nothing borrows it. */
  returnSharedUpstream(upstream: UpstreamSession): void;
  /** Starts closing a session's hosted connection; shutdown waits for it. */
  releaseUpstream(upstream: UpstreamSession): void;
  /** Hosted availability as the gateway last saw it: no failed refresh and no session that lost the hosted server. */
  hosted(): { reachable: boolean; lastError: string | null };
  /** Closes every hosted connection that is still open and waits for the closes to finish. */
  closeUpstreams(): Promise<void>;
}

/** A hosted connection 2026-era requests share, and how many of them are using it right now. */
interface SharedUpstream {
  upstream: UpstreamSession;
  lastUsed: number;
  borrowers: number;
  /** Out of the cache: closes once `borrowers` reaches 0. */
  retired: boolean;
}

/** The standard index under the custom one and the tool handlers over both. */
export interface LayeredTools {
  index: LayeredIndex;
  tools: LocalTools;
  /** Handlers over the standard index alone, which stand in for the hosted server in merges and owner lookups. */
  standardOnly?: LocalTools;
}

/** Wires the shared state around an open local index and its tool handlers; `createGatewayServer` builds one server per session on it. */
export function createGatewayRuntime(
  config: GatewayConfig,
  localIndex: LocalIndex,
  local: LocalTools,
  layered: LayeredTools | null = null,
  skills: ServedSkills | null = null
): GatewayRuntime {
  const catalog = new HostedCatalog(local, layered !== null);
  const sessions = new Set<UpstreamSession>();
  /** The shared connections of 2026-era requests by declared SDK version, least recently used first. */
  const shared = new Map<string, SharedUpstream>();
  /** Every shared connection still open, evicted ones included, by connection. */
  const lent = new Map<UpstreamSession, SharedUpstream>();
  const closing = new Set<Promise<void>>();

  const hosted = (): { reachable: boolean; lastError: string | null } => {
    // Not isAvailable(): that turns true again after a pause so a call can probe, but nothing has been heard since the failure.
    const lost = [...sessions].find((upstream) => upstream.lastError !== null);
    if (lost) return { reachable: false, lastError: lost.lastError };
    return { reachable: catalog.failure === null, lastError: catalog.failure };
  };

  const localMode = config.hostedUrl === null;
  local.setStatusExtras(() => ({
    gateway: { version: VERSION },
    hosted: localMode ? { configured: false } : { configured: true, ...hosted(), version: catalog.version, versionNote: catalog.versionNote },
    standardIndex: layered?.index.status() ?? null,
    skewedTools: [...catalog.skewedTools].sort(),
    surfaceSkew: localMode ? null : { ...catalog.surfaceSkew, note: describeSurfaceSkew(catalog.surfaceSkew) },
    toolProfile: profileOf(config),
  }));

  const releaseUpstream = (upstream: UpstreamSession): void => {
    sessions.delete(upstream);
    lent.delete(upstream);
    for (const [version, entry] of shared) if (entry.upstream === upstream) shared.delete(version);
    const done = upstream.close().catch(() => undefined);
    closing.add(done);
    void done.then(() => closing.delete(done));
  };

  /** Takes a shared connection out of the cache; it closes now, or when the last request using it returns it. */
  const retire = (key: string, entry: SharedUpstream): void => {
    shared.delete(key);
    entry.retired = true;
    if (entry.borrowers === 0) releaseUpstream(entry.upstream);
  };

  return {
    config,
    localIndex,
    local,
    skills,
    layered: layered?.tools ?? null,
    standard: layered?.standardOnly ? standardPort(layered.standardOnly) : null,
    // Allowlist without a standard index verifies nothing: the empty check keeps every name home.
    standardNames:
      config.forwardPolicy === 'allowlist'
        ? layered
          ? Object.assign((chain: readonly string[]) => layered.index.isStandardReference(chain), { member: layered.index.isStandardMember })
          : () => false
        : null,
    catalog,
    openUpstream(clientSdkVersion) {
      const upstream = connectTo(config, declarableVersion(clientSdkVersion) ?? declarableVersion(config.appVersion));
      sessions.add(upstream);
      return upstream;
    },
    sharedUpstream(clientSdkVersion) {
      const version = declarableVersion(clientSdkVersion) ?? declarableVersion(config.appVersion);
      const key = version ?? '';
      const now = Date.now();
      // Bounded: a version nobody declared for a while, or the least recently used past the cap, is closed,
      // so clients that keep changing the declared version cannot pile up hosted sessions.
      for (const [other, entry] of [...shared]) {
        if (other !== key && entry.borrowers === 0 && now - entry.lastUsed > SHARED_UPSTREAM_IDLE_MS) retire(other, entry);
      }
      let entry = shared.get(key);
      if (entry) {
        shared.delete(key);
      } else {
        entry = { upstream: connectTo(config, version), lastUsed: now, borrowers: 0, retired: false };
        sessions.add(entry.upstream);
        lent.set(entry.upstream, entry);
      }
      entry.lastUsed = now;
      entry.borrowers++;
      shared.set(key, entry);
      // A connection a request is still using is never cut off: it closes when that request hands it back.
      for (const [other, oldest] of shared) {
        if (shared.size <= MAX_SHARED_UPSTREAMS) break;
        retire(other, oldest);
      }
      return entry.upstream;
    },
    returnSharedUpstream(upstream) {
      const entry = lent.get(upstream);
      if (!entry || entry.borrowers === 0) return;
      entry.borrowers--;
      entry.lastUsed = Date.now();
      if (entry.retired && entry.borrowers === 0) releaseUpstream(upstream);
    },
    releaseUpstream,
    hosted,
    async closeUpstreams() {
      for (const upstream of [...sessions]) releaseUpstream(upstream);
      await Promise.allSettled([...closing]);
    },
  };
}

/** The instructions of the hosted server (when it answered at startup) followed by the hybrid note. */
function instructionsFor(catalog: HostedCatalog): string {
  // A hosted server that predates the tool guidance does not send it, so the gateway adds it when it is missing.
  const hosted = catalog.instructions ?? HOSTED_INSTRUCTIONS_MISSING;
  const guidance = hosted.includes(TOOL_FIRST_GUIDANCE) ? [] : [TOOL_FIRST_GUIDANCE];
  return [hosted, HYBRID_NOTE, ...guidance].join('\n\n');
}

/** The tool profile in effect; full when the setting is absent. */
function profileOf(config: GatewayConfig): ToolProfile {
  return config.toolProfile ?? 'full';
}

/** True when the profile offers `name`; the gateway's own local-only tools are always offered. */
function offered(config: GatewayConfig, name: string): boolean {
  return LOCAL_ONLY_TOOL_NAMES.includes(name) || inToolProfile(profileOf(config), name);
}

/** The error for a call to a tool the profile leaves out; nothing is sent anywhere. */
function notInProfile(name: string): CallToolResult {
  return {
    content: [{ type: 'text', text: `${name} is not offered by this gateway: D365_TOOL_PROFILE is core. Set it to full to use this tool.` }],
    isError: true,
  };
}

/** A local definition as an MCP tool; `unavailable` flags the ones listed only because the hosted server cannot be reached. */
function asTool(definition: LocalToolDefinition, unavailable: boolean): Tool {
  return {
    name: definition.name,
    description: unavailable ? `${UNAVAILABLE_PREFIX}${definition.description}` : definition.description,
    inputSchema: definition.inputSchema,
    // Every local tool is a read-only lookup or a text draft; the writers are not registered in the gateway.
    annotations: READ_ONLY_TOOL,
  };
}

/**
 * The tools an agent sees: the hosted tools as received, plus the gateway-only ones the hosted list lacks. When
 * no hosted list was ever received, the tools the local index can answer on its own.
 */
function listedTools(runtime: GatewayRuntime): Tool[] {
  return offeredTools(runtime.config, allListedTools(runtime));
}

/** The tools the profile offers, each with its profile description (describeForProfile). */
function offeredTools(config: GatewayConfig, tools: Tool[]): Tool[] {
  const profile = profileOf(config);
  return tools
    .filter((tool) => offered(config, tool.name))
    .map((tool) => (tool.description === undefined ? tool : { ...tool, description: describeForProfile(profile, tool.name, tool.description) }));
}

function allListedTools({ catalog, local, layered }: GatewayRuntime): Tool[] {
  const definitions = new Map(local.definitions().map((definition) => [definition.name, definition]));
  if (!catalog.loaded) {
    const answerable = new Set([
      ...LOCAL_ONLY_TOOL_NAMES,
      ...SPLIT_TOOL_NAMES,
      ...MERGE_TOOL_NAMES,
      ...OWNER_ROUTED_TOOL_NAMES,
      ...(layered ? layerableToolNames(layered) : []),
    ]);
    return [...definitions.values()].filter((definition) => answerable.has(definition.name)).map((definition) => asTool(definition, true));
  }
  // Tools the gateway answers itself are listed even when the hosted server (an older one) does not have them.
  const gatewayOnly = [...LOCAL_ONLY_TOOL_NAMES, ...SPLIT_TOOL_NAMES].filter((name) => !catalog.toolMap.has(name)).flatMap((name) => definitions.get(name) ?? []);
  return [...catalog.tools, ...gatewayOnly.map((definition) => asTool(definition, false))];
}

/** What the router needs to answer one call, taken at call time so a refreshed hosted list applies at once. */
function routeContext(runtime: GatewayRuntime, upstream: UpstreamPort): RouteContext {
  return {
    local: runtime.local,
    localIndex: runtime.localIndex,
    upstream,
    hostedTools: runtime.catalog.toolMap,
    privatePrefixes: runtime.config.privatePrefixes,
    standardNames: runtime.standardNames,
    skewedTools: runtime.catalog.skewedTools,
    layered: runtime.layered,
    standard: runtime.standard,
  };
}

/** A failed hosted request as the MCP error the agent sees; a hosted protocol error keeps its code. */
function relayError(error: unknown): ProtocolError {
  // SDK v2 relays the hosted message verbatim (v1 prefixed it with "MCP error <code>: " on every hop).
  if (error instanceof ProtocolError) return new ProtocolError(error.code, error.message, error.data);
  return new ProtocolError(ProtocolErrorCode.InternalError, error instanceof UpstreamUnavailableError ? error.message : sanitizeReason(error));
}

/** A hosted list request; an unreachable hosted server yields an empty list rather than an error. */
async function relayList<T>(request: () => Promise<T>, empty: T): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (error instanceof UpstreamUnavailableError) return empty;
    throw relayError(error);
  }
}

/** F03: a resource URI or prompt arguments that carry custom content are refused, never relayed. */
function refusePrivatePayload(value: unknown): void {
  const reason = privatePayloadReason(value);
  if (reason !== null) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      reason === 'depth'
        ? 'Not sent to the hosted server: the request is nested deeper than 32 levels, the nesting depth up to which the gateway checks for custom content.'
        : 'Not sent to the hosted server: the request contains custom content (XML markup, X++ source or a value over 4096 characters), which never leaves this machine.'
    );
  }
}

/** A hosted read or get request, whose failure the agent should see as an error. */
async function relay<T>(request: () => Promise<T>): Promise<T> {
  try {
    return await request();
  } catch (error) {
    throw relayError(error);
  }
}

/** `capabilities.extensions` with the skills extension, when the gateway serves skills. */
function skillsCapability(runtime: GatewayRuntime): { extensions?: typeof SKILLS_CAPABILITY } {
  return runtime.skills ? { extensions: SKILLS_CAPABILITY } : {};
}

/**
 * Creates the MCP server of one downstream session. The transport calls it once per
 * `initialize`; closing the session closes its hosted connection.
 */
export function createGatewayServer(runtime: GatewayRuntime, context?: SessionContext): Server {
  if (runtime.config.hostedUrl === null) return createLocalModeServer(runtime);
  const server = new Server(
    { name: SERVER_NAME, version: VERSION },
    { capabilities: { tools: { listChanged: true }, resources: {}, prompts: {}, ...skillsCapability(runtime) }, instructions: instructionsFor(runtime.catalog) }
  );
  if (runtime.skills) serveSkillsOnLowLevelServer(server, runtime.skills);

  // A 2026-era request lives for one call: it borrows the connection those clients share, and the HTTP layer
  // tells them about list changes. A 2025-era session owns its connection and hears of changes itself.
  const perRequest = context?.scope === 'request';
  let opened: UpstreamSession | null = null;
  const upstream = (): UpstreamSession => {
    opened ??= perRequest ? runtime.sharedUpstream(context.clientSdkVersion) : runtime.openUpstream(context?.clientSdkVersion);
    return opened;
  };
  if (perRequest) {
    // The SDK closes a per-request server once its answer is sent: the borrowed connection goes back then.
    server.onclose = () => {
      if (opened) runtime.returnSharedUpstream(opened);
    };
  } else {
    // The list an agent was given may be the local fallback, so it is told to ask again once the hosted tools arrive.
    const stopListening = runtime.catalog.onChange(() => {
      if (server.getClientCapabilities() === undefined) return;
      void server.sendToolListChanged().catch(() => undefined);
    });
    server.onclose = () => {
      stopListening();
      if (opened) runtime.releaseUpstream(opened);
    };
  }

  server.setRequestHandler('tools/list', async () => {
    await runtime.catalog.refresh(upstream());
    return { tools: listedTools(runtime) };
  });

  server.setRequestHandler('tools/call', async (request) => {
    const session = upstream();
    // Keeps the hosted tool list, the skew check and the reported availability current for clients that rarely list tools.
    if (runtime.catalog.needsRefresh) void runtime.catalog.refresh(session);
    if (!offered(runtime.config, request.params.name)) return notInProfile(request.params.name);
    const result = await executeToolCall(request.params.name, request.params.arguments, routeContext(runtime, session));
    // Local and hosted generator results alike learn where their files go on this machine.
    return addFileTargets(result, runtime.config.workspace);
  });

  server.setRequestHandler('resources/list', async (request) => {
    const cursor = request.params?.cursor;
    return relayList(() => upstream().listResources(cursor ? { cursor } : undefined), { resources: [] });
  });
  // The hosted knowledge-base template is also listed as concrete resources, so none is offered here.
  server.setRequestHandler('resources/templates/list', async () => ({ resourceTemplates: [] }));
  server.setRequestHandler('resources/read', async (request) => {
    // The gateway serves its own skills: they describe the tools it offers, and it has them in local mode too.
    if (isSkillUri(request.params.uri)) return readSkillResource(runtime.skills ?? null, request.params.uri);
    refusePrivatePayload(request.params.uri);
    if (!/^d365kb:\/\/[a-zA-Z0-9_-]{1,128}(?:\/[a-zA-Z0-9_-]{1,128}){0,4}$/.test(request.params.uri)) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'This resource has no approved hosted route.');
    }
    return relay(() => upstream().readResource({ uri: request.params.uri }));
  });

  server.setRequestHandler('prompts/list', async (request) => {
    const cursor = request.params?.cursor;
    return relayList(() => upstream().listPrompts(cursor ? { cursor } : undefined), { prompts: [] });
  });
  server.setRequestHandler('prompts/get', async (request) => {
    refusePrivatePayload([request.params.name, request.params.arguments ?? {}]);
    const slug = /^[a-zA-Z0-9_-]{1,128}$/;
    if (!slug.test(request.params.name) || !Object.entries(request.params.arguments ?? {}).every(([key, value]) =>
      ['slug', 'topic', 'task', 'entity', 'table', 'className', 'objectName', 'name'].includes(key) && typeof value === 'string' && slug.test(value))) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'This prompt needs a reviewed name and identifier arguments.');
    }
    return relay(() => upstream().getPrompt({ name: request.params.name, arguments: request.params.arguments }));
  });

  return server;
}

/** The tools local mode offers: the ones the custom index (and a standard index file, if any) can answer alone. */
function localModeTools({ local, layered }: GatewayRuntime): Tool[] {
  const answerable = new Set([
    ...LOCAL_ONLY_TOOL_NAMES,
    ...SPLIT_TOOL_NAMES,
    ...MERGE_TOOL_NAMES,
    ...OWNER_ROUTED_TOOL_NAMES,
    ...(layered ? layerableToolNames(layered) : []),
  ]);
  return local.definitions().filter((definition) => answerable.has(definition.name)).map((definition) => asTool(definition, false));
}

/** The MCP server of one session in local mode: no hosted connection, no hosted resources or prompts. */
function createLocalModeServer(runtime: GatewayRuntime): Server {
  const server = new Server(
    { name: SERVER_NAME, version: VERSION },
    { capabilities: { tools: {}, resources: {}, prompts: {}, ...skillsCapability(runtime) }, instructions: runtime.standard ? LOCAL_STANDARD_INSTRUCTIONS : LOCAL_MODE_INSTRUCTIONS }
  );
  if (runtime.skills) serveSkillsOnLowLevelServer(server, runtime.skills);
  server.setRequestHandler('tools/list', async () => ({
    tools: offeredTools(runtime.config, localModeTools(runtime)),
  }));
  server.setRequestHandler('tools/call', async (request) => {
    const context: RouteContext = {
      local: runtime.local,
      localIndex: runtime.localIndex,
      upstream: NO_UPSTREAM,
      hostedTools: new Map(),
      privatePrefixes: runtime.config.privatePrefixes,
    standardNames: runtime.standardNames,
      skewedTools: new Set(),
      layered: runtime.layered,
      standard: runtime.standard,
    };
    if (!offered(runtime.config, request.params.name)) return notInProfile(request.params.name);
    const result = await executeToolCall(request.params.name, request.params.arguments, context);
    return addFileTargets(result, runtime.config.workspace);
  });
  server.setRequestHandler('resources/list', async () => ({ resources: [] }));
  server.setRequestHandler('resources/templates/list', async () => ({ resourceTemplates: [] }));
  server.setRequestHandler('resources/read', async (request) => {
    if (isSkillUri(request.params.uri)) return readSkillResource(runtime.skills ?? null, request.params.uri);
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'This gateway runs in local mode and has no resources other than its skills.');
  });
  server.setRequestHandler('prompts/list', async () => ({ prompts: [] }));
  server.setRequestHandler('prompts/get', async () => {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'This gateway runs in local mode and has no prompts.');
  });
  return server;
}

/**
 * Connects to the hosted server once, before any agent does, to learn its instructions, version and
 * tools. The session is closed again afterwards; failing is only a warning, the agents' own sessions retry.
 */
async function warmCatalog(config: GatewayConfig, runtime: GatewayRuntime): Promise<void> {
  const session = connectTo(config, declarableVersion(config.appVersion));
  const { catalog } = runtime;
  try {
    await session.connect();
    catalog.noteVersion(session.serverVersion);
    await catalog.refresh(session);
  } catch (error) {
    catalog.noteFailure(error);
  } finally {
    await session.close();
  }
}

/**
 * A standard local index built without raw XML (index-standard) names the SDK folder it read in the file beside it;
 * the full XML of a standard object is read from there. A copied hosted bundle has no such file.
 */
function allowStandardSdkReads(standardIndexDbPath: string): void {
  const source = readStandardIndexSource(standardIndexDbPath);
  if (!source || source.storeRawXml) return;
  if (!allowSourceFileRoot(source.packagesDir)) {
    logger.warn('The SDK folder the standard local index was built from is gone, so get_element_xml cannot read standard objects', {
      hint: 'Rerun index-standard after moving the SDK',
    });
  }
}

export interface RunningGateway {
  readonly config: GatewayConfig;
  readonly localIndex: LocalIndex;
  /** The standard index under the custom one, when D365_GATEWAY_STANDARD_INDEX_DB_PATH is set. */
  readonly standardIndex: LayeredIndex | null;
  /** Endpoint agents connect to. */
  readonly url: string;
  /** The address the listener is bound to, as the socket reports it. */
  readonly boundAddress: string;
  /** Ends every session, stops listening, closes the local index and asks the hosted server to end its sessions (waiting a moment for it). Safe to call twice. */
  stop(): Promise<void>;
}

/**
 * The Host header values the gateway answers to: its two host names with the port. A client leaves the port
 * out when it is 80, the HTTP default, so for that port the bare names are answered too.
 */
export function gatewayHostHeaders(port: number): string[] {
  return ['127.0.0.1', 'localhost'].flatMap((name) => (port === 80 ? [name, `${name}:${port}`] : [`${name}:${port}`]));
}

/** Resolves when `work` settles or after `ms`, whichever comes first. */
async function settleWithin(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      work,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Starts the gateway for an already validated config: opens the local index (building it first),
 * listens on the loopback interface and learns what it can about the hosted server. Requests are
 * refused with 503 until that last step is done, so no session starts without the hosted
 * instructions when the hosted server is up. Installs no process-level handlers; `startGateway` does
 * that. `config.port` must be the port to bind, not 0, because the Host header allowlist needs it.
 */
function portInUseError(config: { host: string; port: number }): Error {
  return new Error(`Port ${config.port} on ${config.host} is already in use. Stop the other process or set D365_GATEWAY_PORT.`);
}

/**
 * Holds `host:port` while the gateway indexes, so a second start fails at once instead of indexing the same files;
 * returns the function that lets go of it, just before the real listener binds. Throws the port-in-use error when
 * another process holds the port. A port that cannot be held for another reason is left to the real listener.
 */
async function reservePort(host: string, port: number): Promise<() => Promise<void>> {
  const holder = net.createServer((socket) => socket.destroy());
  try {
    await new Promise<void>((resolve, reject) => {
      holder.once('error', reject);
      holder.listen({ host, port, exclusive: true }, resolve);
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') throw portInUseError({ host, port });
    return async () => undefined;
  }
  let released: Promise<void> | null = null;
  return () => (released ??= new Promise<void>((resolve) => holder.close(() => resolve())));
}

export async function launchGateway(config: GatewayConfig): Promise<RunningGateway> {
  const localMode = config.hostedUrl === null;
  logger.info('Starting D365 FnO MCP gateway', {
    version: VERSION,
    hostedHost: config.hostedUrl === null ? null : new URL(config.hostedUrl).host,
    mode: localMode ? 'local' : 'hosted',
    port: config.port,
    forwardPolicy: config.forwardPolicy,
  });
  // Built first so that settings the connection rejects fail before anything is opened.
  if (!localMode) connectTo(config, declarableVersion(config.appVersion));
  if (!localMode && config.appVersion && declarableVersion(config.appVersion) === null) {
    logger.warn('D365_APP_VERSION cannot be sent as a client version; the hosted server will not be told your SDK version');
  }
  if (!localMode && config.privatePrefixes.length === 0) {
    // With no private prefixes, every privacy check is a no-op: the names of custom objects are
    // forwarded to the hosted server (never the code itself), including ones saved but not yet
    // indexed. Loud, so the "custom code never leaves the machine" promise stays honest.
    logger.warn('No D365_GATEWAY_PRIVATE_PREFIXES configured: names of custom objects may be sent to the hosted server', {
      hint: 'Set D365_GATEWAY_PRIVATE_PREFIXES to a comma-separated list of your object-name prefixes',
    });
  }
  if (!localMode && config.forwardPolicy === 'allowlist' && !config.standardIndexDbPath) {
    // Nothing can be shown to be standard, so every name stays home: an honest fallback instead of forwarding blindly.
    logger.warn(
      'D365_GATEWAY_FORWARD_POLICY=allowlist without D365_GATEWAY_STANDARD_INDEX_DB_PATH: no name can be verified as standard, so nothing will be forwarded to the hosted server',
      { hint: 'Set D365_GATEWAY_STANDARD_INDEX_DB_PATH to a standard index, or D365_GATEWAY_FORWARD_POLICY=open' }
    );
  }

  // A gateway already serving this port (another window's, or Visual Studio's) owns the index too: stop before
  // indexing. The port stays held while this one indexes, so two starts at once cannot both write the index.
  const releasePort = await reservePort(config.host, config.port);

  logger.info('Indexing the custom models', { customDir: config.customMetadataDir });
  let localIndex: LocalIndex;
  try {
    localIndex = await openLocalIndex({
      customDir: config.customMetadataDir,
      dbPath: config.localIndexDbPath,
      ttlMs: config.reindexTtlMs,
    });
  } catch (error) {
    await releasePort();
    throw error;
  }
  const status = localIndex.status();
  logger.info('Custom model index ready', { objects: status.objects, labels: status.labels });

  let runtime: GatewayRuntime;
  let http: RunningHttpServer;
  let standardIndex: LayeredIndex | null = null;
  let standardDb: Database | null = null;
  let ready = false;
  try {
    let layered: LayeredTools | null = null;
    if (config.standardIndexDbPath) {
      standardIndex = openLayeredIndex(config.standardIndexDbPath, localIndex.attachUri);
      allowStandardSdkReads(config.standardIndexDbPath);
      standardDb = openDbReadOnly(config.standardIndexDbPath);
      layered = {
        index: standardIndex,
        tools: captureLocalTools(standardIndex.db, localIndex, config.workspace),
        standardOnly: captureLocalTools(standardDb, localIndex, config.workspace),
      };
      logger.info('Standard index laid under the custom models; forwarded tools run locally', { objects: standardIndex.status().objects });
    }
    localIndex.startWatcher();
    runtime = createGatewayRuntime(config, localIndex, captureLocalTools(localIndex.db, localIndex, config.workspace), layered, await loadShippedSkills());
    await releasePort();
    http = startHttpServer((context) => createGatewayServer(runtime, context), {
      port: config.port,
      host: config.host,
      apiKeys: [{ name: TOKEN_KEY_NAME, key: config.token }],
      version: VERSION,
      gatewayQuota: true,
      rateLimitMaxRequests: RATE_LIMIT_MAX_REQUESTS,
      rateLimitWindowMs: RATE_LIMIT_WINDOW_MS,
      requestTimeoutMs: Math.max(MIN_REQUEST_TIMEOUT_MS, config.upstreamTimeoutMs * REQUEST_TIMEOUT_FACTOR),
      maxConcurrentSessions: MAX_CONCURRENT_SESSIONS,
      sessionIdleTimeoutMs: config.sessionIdleTimeoutMs ?? SESSION_IDLE_TIMEOUT_MS,
      // The only key is the gateway token, so a client only ever takes over an idle session of the same local user.
      evictIdleSessionsAtCapAfterMs: config.sessionEvictAfterMs ?? SESSION_EVICT_AFTER_MS,
      readiness: { isReady: () => ready },
      // A page in the developer's browser can reach a loopback listener; only the gateway's own host names get through.
      allowedHosts: gatewayHostHeaders(config.port),
    });
  } catch (error) {
    await releasePort();
    standardIndex?.close();
    standardDb?.close();
    localIndex.close();
    throw error;
  }
  // 2026-era clients keep no session to notify; they hear of hosted list changes on their subscriptions/listen stream.
  const stopNotifying = localMode ? () => undefined : runtime.catalog.onChange(() => http.notifyToolsChanged());

  let stopping: Promise<void> | null = null;
  const xrefImport = new AbortController();
  let xrefImported: Promise<void> = Promise.resolve();
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      xrefImport.abort();
      stopNotifying();
      http.closeAllSessions();
      const closed = new Promise<void>((resolve) => http.server.close(() => resolve()));
      http.server.closeAllConnections();
      await closed;
      // The import writes to the custom index; let its cancellation land before the index closes.
      await settleWithin(xrefImported, UPSTREAM_CLOSE_GRACE_MS);
      // The local indexes first: closing them is quick and must not wait for a hosted server that does not answer.
      standardIndex?.close();
      standardDb?.close();
      localIndex.close();
      await settleWithin(runtime.closeUpstreams(), UPSTREAM_CLOSE_GRACE_MS);
    })();
    return stopping;
  };

  try {
    await http.listening;
    if (!localMode) await warmCatalog(config, runtime);
    ready = true;
    if (config.xrefConnectionString) {
      xrefImported = startCustomXrefImport(localIndex.db, config.xrefConnectionString, xrefImport.signal);
    }
  } catch (error) {
    await stop();
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      throw portInUseError(config);
    }
    throw error;
  }
  const address = http.server.address();
  const boundAddress = typeof address === 'object' && address !== null ? address.address : String(address);
  return { config, localIndex, standardIndex, url: `http://${config.host}:${config.port}/mcp`, boundAddress, stop };
}

/** Prints the problems of an invalid configuration in the style of the server's own config errors. */
function printConfigProblems(error: GatewayConfigError): void {
  console.error('[D365-MCP] ERROR Gateway configuration validation failed:');
  error.problems.forEach((problem) => console.error(`  - ${problem}`));
}

/** Says where the token lives; the token itself is never printed. */
function describeToken(config: GatewayConfig, env: NodeJS.ProcessEnv): string {
  if (env.D365_GATEWAY_TOKEN?.trim()) return 'The token is the value of D365_GATEWAY_TOKEN.';
  if (config.tokenFile) {
    const access = config.tokenFileOwnerOnly
      ? ' (owner-only)'
      : ' (it could not be limited to your user: check who can read that folder)';
    return `The token is stored in ${config.tokenFile}${access}; paste its contents when the client asks for it.`;
  }
  return 'The token was generated for this run only because the local index is in memory; set D365_GATEWAY_TOKEN to use a fixed one.';
}

/** Prints a client entry that points at the gateway, ready to paste. */
function printClientEntry(gateway: RunningGateway, env: NodeJS.ProcessEnv): void {
  printSharedClientEntry({
    heading:
      gateway.config.hostedUrl === null
        ? `D365 gateway listening on ${gateway.url} (local mode: custom models only, no hosted server)`
        : `D365 gateway listening on ${gateway.url} (hosted server: ${new URL(gateway.config.hostedUrl).host})`,
    instruction: `Register it in place of the hosted ${CLIENT_ENTRY_NAME} entry: .vscode/mcp.json for VS Code, .mcp.json for Visual Studio.`,
    entry: buildClientEntry({
      url: gateway.url,
      inputId: TOKEN_INPUT_ID,
      inputDescription: 'D365 gateway token',
    }),
    notes: [describeToken(gateway.config, env), 'Other clients send the same URL with an "Authorization: Bearer <token>" header.'],
  });
}

/**
 * Writes the state file `connect` reads (where this gateway listens, which file holds its token) and returns the
 * function that removes it again. Skipped when the token is not in a file: D365_GATEWAY_TOKEN, or an in-memory index.
 * A failure to write is logged, not fatal: clients configured by hand still work.
 */
function announceGateway(gateway: RunningGateway, env: NodeJS.ProcessEnv): () => void {
  const tokenFile = gateway.config.tokenFile;
  if (!tokenFile) return () => {};
  try {
    const { file } = writeGatewayState(
      { url: gateway.url, tokenFile, pid: process.pid, startedAt: new Date().toISOString(), version: VERSION },
      env
    );
    logger.info('Gateway state written for d365-fno-mcp connect', { file });
  } catch (error) {
    logger.warn(
      'Could not publish gateway discovery. Check that D365_GATEWAY_STATE_FILE points to a file in a private folder ' +
      'you own and can write to. For manual setup, configure connect with D365_GATEWAY_URL and the matching ' +
      'D365_LOCAL_INDEX_DB_PATH or D365_GATEWAY_TOKEN.',
      { reason: error instanceof PrivateFileError ? error.message : (error as NodeJS.ErrnoException)?.code ?? 'state write failed' }
    );
    return () => {};
  }
  return () => removeGatewayState(process.pid, env);
}

/**
 * Runs the `gateway` command: validates the environment, starts the gateway and keeps it running until
 * SIGINT or SIGTERM. Resolves with the process exit code: 0 once the gateway listens (the listener keeps the
 * process alive), 1 after printing every configuration problem. Other startup failures throw.
 */
export async function startGateway(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let gateway: RunningGateway;
  try {
    gateway = await launchGateway(loadGatewayConfig(env));
  } catch (error) {
    if (error instanceof GatewayConfigError) {
      printConfigProblems(error);
      return 1;
    }
    throw error;
  }
  printClientEntry(gateway, env);
  const forgetState = announceGateway(gateway, env);

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down...', { signal });
    const deadline = setTimeout(() => {
      logger.error('Shutdown timed out; exiting');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    deadline.unref();
    forgetState();
    gateway.stop().then(
      () => process.exit(0),
      (error: unknown) => {
        logger.error('Shutdown failed', { error: error instanceof Error ? error.message : String(error) });
        process.exit(1);
      }
    );
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // A stray error leaves the process in an unknown state: log it and exit instead of serving from it.
  const crash = (kind: string) => (error: unknown) => {
    logger.fatal(`Unhandled ${kind}; exiting`, {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    forgetState();
    try {
      gateway.localIndex.close();
    } catch {
      // Already exiting.
    }
    process.exit(1);
  };
  process.on('uncaughtException', crash('exception'));
  process.on('unhandledRejection', crash('rejection'));
  return 0;
}
