import type { CallToolResult, Tool } from '@modelcontextprotocol/server';
import type { Database } from '../indexer/db.js';
import type { ToolProfile } from '../tools/profiles.js';

/** Where a merged row came from. */
export type ResultSource = 'local' | 'hosted';

/**
 * D365_GATEWAY_FORWARD_POLICY: 'open' forwards names as before (the private-prefix checks still apply);
 * 'allowlist' forwards only reference chains the standard index knows.
 */
export type ForwardPolicy = 'open' | 'allowlist';

/**
 * Verifies one reference chain (the identifier tokens of a dotted/colon name, e.g. ['CustTable', 'insert'])
 * against the standard index: true when every part is standard metadata.
 */
export type StandardNameCheck = ((chain: readonly string[]) => boolean) & {
  /**
   * Verifies an explicit owner/member pair (className + methodName, table + field) against the standard index:
   * true only when a standard object named `owner` (of `type`, when given) declares `member` itself. Absent
   * (as without a standard index) means no pair can be verified.
   */
  member?: (owner: string, member: string, kind: 'method' | 'field', type?: string | null) => boolean;
};

/** Settings for the local get_visual_studio_workspace tool (same env names as the server). */
export interface GatewayWorkspaceConfig {
  workspaceDir: string;
  customMetadataDir: string;
  targetProject: string;
  targetPackage: string;
  targetModel: string;
  targetSolution: string;
  /** Package/Model pairs new generated files may go to (D365_WRITABLE_MODELS); others are reported read-only. */
  writableModels: string[];
}

/** Validated gateway settings (src/gateway/config.ts). */
export interface GatewayConfig {
  /** Hosted MCP endpoint, always ending in a path (normally /mcp); null in local mode (the custom models alone). */
  hostedUrl: string | null;
  /** Null exactly when `hostedUrl` is. */
  hostedApiKey: string | null;
  customMetadataDir: string;
  /** Absolute path of the custom-models SQLite index (never the main index). */
  localIndexDbPath: string;
  /**
   * Read-only index of the standard application the custom index is laid over, or null. With one, the tools
   * the hosted server would otherwise answer alone run on this machine and see custom objects.
   */
  standardIndexDbPath: string | null;
  /**
   * Connection string of the compiler's cross-reference database (DynamicsXrefDB, or a UDE's XRef_<config> on
   * LocalDB), or null. When set, the references that touch the custom models are imported into the custom index
   * after it is built, so find_usages answers call sites in custom code locally. Never logged.
   */
  xrefConnectionString?: string | null;
  port: number;
  host: '127.0.0.1';
  /** Bearer token agents must present to the loopback gateway. */
  token: string;
  /** File the token was read from or persisted to; null when it came from the environment. */
  tokenFile: string | null;
  /** Whether the token file is known to be readable by its owner alone (mode 0600, or an owner-only access list on Windows). */
  tokenFileOwnerOnly?: boolean;
  appVersion: string;
  /** Object-name prefixes that must never be sent upstream. */
  privatePrefixes: string[];
  /**
   * D365_GATEWAY_FORWARD_POLICY: 'open' (default) forwards as before; 'allowlist' forwards only names the
   * standard index knows, and nothing at all without one.
   */
  forwardPolicy: ForwardPolicy;
  /**
   * D365_TOOL_PROFILE: 'full' (default; also when absent) lists every tool; 'core' lists only the core read tools
   * (src/tools/profiles.ts) plus the gateway's own local_index_status, and refuses calls to the others.
   */
  toolProfile?: ToolProfile;
  upstreamTimeoutMs: number;
  reindexTtlMs: number;
  /** D365_GATEWAY_SESSION_IDLE_TIMEOUT_MS: an agent session unused this long is closed. Absent means 30 minutes. */
  sessionIdleTimeoutMs?: number;
  /**
   * D365_GATEWAY_SESSION_EVICT_AFTER_MS: when all agent sessions are taken, a new client gets the slot of the least
   * recently used session that has been idle this long and has no request or event stream open; 0 turns that off.
   * Absent means 15 seconds. Clients that never end their sessions (headless runs) would otherwise fill the cap.
   */
  sessionEvictAfterMs?: number;
  workspace: GatewayWorkspaceConfig;
}

export interface LocalIndexStatus {
  /** Basename of the custom metadata dir only; never a full path. */
  customDirName: string;
  objects: number;
  labels: number;
  lastRefreshAt: string | null;
  dirty: boolean;
  watcher: 'active' | 'inactive' | 'error';
  watcherError: string | null;
  lastError: string | null;
}

/** The standard index under the custom one, as local_index_status reports it; never a full path. */
export interface StandardIndexStatus {
  fileName: string;
  objects: number;
  builtAt: string | null;
  appVersion: string | null;
  schemaVersion: string | null;
}

/** Incrementally maintained SQLite index of the developer's custom models. */
export interface LocalIndex {
  readonly db: Database;
  readonly customDir: string;
  /** SQLite URI another connection attaches to read this index (read-only for a file). */
  readonly attachUri: string;
  /** Re-indexes when dirty or older than the TTL. Single-flight; never throws. */
  ensureFresh(): Promise<void>;
  markDirty(): void;
  status(): LocalIndexStatus;
  startWatcher(): void;
  close(): void;
}

export interface LocalToolDefinition {
  name: string;
  description: string;
  inputSchema: Tool['inputSchema'];
}

/** The tool handlers registered against the LOCAL database. */
export interface LocalTools {
  has(name: string): boolean;
  /** Parses args with the tool's zod shape (defaults applied), runs the handler; failures become isError results. */
  call(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
  /** Parses args with the tool's zod shape; throws ZodError when invalid. */
  parseArgs(name: string, args: Record<string, unknown>): Record<string, unknown>;
  /** Top-level keys of the tool's zod shape, or null when the tool is unknown. */
  shapeKeys(name: string): string[] | null;
  definitions(): LocalToolDefinition[];
  /** Lets the server add hosted/skew facts to the local_index_status result. */
  setStatusExtras(fn: () => Record<string, unknown>): void;
}

/** The hosted server as the router sees it. */
export interface UpstreamPort {
  /** False in local mode, where no hosted server exists; absent means a hosted server is configured. */
  readonly configured?: boolean;
  /** False for a short pause after a failed call, so a dead hosted server is not asked on every call; true otherwise. */
  isAvailable(): boolean;
  listTools(): Promise<Tool[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult>;
  readonly serverVersion: string | null;
}

export interface RouteContext {
  local: LocalTools;
  localIndex: LocalIndex;
  upstream: UpstreamPort;
  /** Hosted tool definitions by name (cached tools/list); empty when the hosted server was never reachable. */
  hostedTools: ReadonlyMap<string, Tool>;
  /** Object-name prefixes that must never be sent upstream. */
  privatePrefixes: readonly string[];
  /**
   * D365_GATEWAY_FORWARD_POLICY=allowlist: checks each reference chain against the standard index before
   * anything is forwarded; null (or absent) when the policy is open.
   */
  standardNames?: StandardNameCheck | null;
  /** Merge tools whose hosted schema differs from the local one; they are forwarded instead of merged. */
  skewedTools: ReadonlySet<string>;
  /**
   * Tool handlers over the standard index with the custom index laid on top, or null without a standard index.
   * Tools that are otherwise forwarded run here instead, so nothing goes to the hosted server.
   */
  layered?: LocalTools | null;
  /**
   * The standard index on this machine alone, in the place of the hosted server: merge and owner-routed tools use it
   * in local mode and whenever the hosted server cannot answer. Null (or absent) without a standard index.
   */
  standard?: UpstreamPort | null;
}

/**
 * Strategy for one merge tool. args are parsed with the local zod shape
 * (defaults applied); raw are the caller's original args, which are the ones
 * forwarded upstream.
 */
export type MergeFn = (
  args: Record<string, unknown>,
  ctx: RouteContext,
  raw: Record<string, unknown>
) => Promise<CallToolResult>;
