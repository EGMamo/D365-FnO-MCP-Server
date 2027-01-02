import { z } from 'zod';
import { safeSegment } from './workspace/safety.js';
import { parseApiKeys, type ApiKeyEntry } from './server/apiKeys.js';
import { parseRequiredCapabilities } from './indexer/capabilityCoverage.js';
import { VERSION } from './version.js';
import { TOOL_PROFILES } from './tools/profiles.js';
import { runtimeTuningSchema } from './runtimeTuning.js';
import { trustedProxyRangeError } from './server/clientAddress.js';

/**
 * Pure configuration loading: parses an environment object and either returns
 * the config or throws `ConfigError`. `config.ts` wraps this with dotenv and
 * process exit so the rest of the server can keep importing a ready object.
 */

const configSchema = z.object({
  MCP_PORT: z.coerce.number().default(3000),
  /** Interface to bind. Empty binds every interface (the container case). */
  MCP_HOST: z.string().default(''),
  /** Legacy single key; still accepted and reported under the name `default`. */
  MCP_API_KEY: z.string().default(''),
  /** `name=key` entries separated by commas or newlines. */
  MCP_API_KEYS: z.string().default(''),
  MCP_TRANSPORT: z.literal('http').default('http'),
  /** Where developer keys and the admin key live: empty (none, MCP_API_KEYS only), `file` or `azure-blob`. */
  MCP_KEY_REGISTRY: z.enum(['', 'file', 'azure-blob']).default(''),
  /** The registry file, with MCP_KEY_REGISTRY=file. */
  MCP_KEY_REGISTRY_PATH: z.string().default(''),
  /** The storage account, with MCP_KEY_REGISTRY=azure-blob (https://<account>.blob.core.windows.net). */
  MCP_KEY_REGISTRY_ACCOUNT_URL: z.string().default(''),
  /** The container of the registry blob (key-registry.json). */
  MCP_KEY_REGISTRY_CONTAINER: z.string().default('d365-keys'),
  /**
   * Four-part D365 application version, used when the served index records none.
   */
  D365_APP_VERSION: z.string().default(''),
  /** Where `serve` puts the active bundle's database before it opens it. Never opened as an index of its own. */
  D365_INDEX_DB_PATH: z.string().default('./d365_index.db'),
  /** Immutable artifact store, required: `serve` runs from a bundle store only. */
  D365_ARTIFACT_STORE_PATH: z.string().default(''),
  /**
   * Where `serve` reads the active bundle from. `local`: D365_ARTIFACT_STORE_PATH is the
   * artifact store. `azure-blob`: the store is the Blob container below and
   * D365_ARTIFACT_STORE_PATH is this replica's instance-local materialization directory.
   */
  D365_ARTIFACT_SOURCE: z.enum(['local', 'azure-blob']).default('local'),
  D365_ARTIFACT_ACCOUNT_URL: z.string().default(''),
  D365_ARTIFACT_CONTAINER: z.string().default(''),
  D365_ARTIFACT_MANAGED_IDENTITY_CLIENT_ID: z.string().default(''),
  /** Comma-separated capabilities the active bundle must declare complete. Empty: the indexer's complete ones. */
  D365_ARTIFACT_REQUIRED_CAPABILITIES: z.string().default(''),
  D365_ENABLE_WRITE_TOOLS: z.coerce.number().default(0),
  /** 1 (default) passes index tool results through the knowledge base filter; 0 returns raw results. */
  D365_KNOWLEDGE_FILTER: z.coerce.number().default(1),
  /** full (default): every tool; core: only the high-frequency read tools (src/tools/profiles.ts). */
  D365_TOOL_PROFILE: z.enum(TOOL_PROFILES).default('full'),
  D365_PROJECT_DIR: z.string().default(''),
  D365_VISUAL_STUDIO_WORKSPACE_DIR: z.string().default(''),
  D365_CUSTOM_METADATA_DIR: z.string().default(''),
  D365_TARGET_SOLUTION: z.string().default(''),
  D365_TARGET_PROJECT: z.string().default(''),
  D365_TARGET_PACKAGE: z.string().default(''),
  D365_TARGET_MODEL: z.string().default(''),
  D365_WRITABLE_MODELS: z.string().default('').transform((value) =>
    value ? value.split(',').map((entry) => entry.trim()) : []
  ),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().positive().default(500),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(15 * 60 * 1000),
  MCP_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
  /** Explicit IP addresses or CIDR ranges whose forwarding headers may be trusted. */
  TRUSTED_PROXY_CIDRS: z.string().default('').transform((value) =>
    value.split(',').map((entry) => entry.trim()).filter((entry) => entry.length > 0)
  ),
  /**
   * Comma-separated Host header values the server answers. Empty: every Host is accepted (the
   * default; a rebinding page can still reach loopback deployments). Set it to the public
   * hostname(s) behind which the server sits to refuse DNS-rebinding requests.
   */
  D365_ALLOWED_HOSTS: z.string().default('').transform((value) =>
    value
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter((entry) => entry.length > 0)
  ),
  MAX_CONCURRENT_SESSIONS: z.coerce.number().int().positive().default(100),
  MAX_SESSIONS_PER_API_KEY: z.preprocess(
    value => typeof value === 'string' && !value.trim() ? undefined : value,
    z.coerce.number().int().min(0).optional(),
  ),
  SESSION_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(30 * 60 * 1000),
  /** Requests of 2026-era clients (which have no session) open at once, event streams included; further ones get 503. */
  MAX_OPEN_REQUESTS: z.coerce.number().int().positive().default(200),
  /** The same per API key (429); 0 applies only MAX_OPEN_REQUESTS. */
  MAX_OPEN_REQUESTS_PER_API_KEY: z.coerce.number().int().min(0).default(32),
});

type ParsedEnv = z.output<typeof configSchema>;

function isHttpsOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

const configSchemaWithGuards = configSchema.superRefine((env, ctx) => {
  const issue = (path: string, message: string) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });

  const apiKeys = parseApiKeys(env.MCP_API_KEYS, env.MCP_API_KEY);
  for (const error of apiKeys.errors) issue('MCP_API_KEYS', error);
  if (env.MCP_TRANSPORT === 'http' && apiKeys.keys.length === 0 && apiKeys.errors.length === 0 && env.MCP_KEY_REGISTRY === '') {
    issue(
      'MCP_API_KEYS',
      'The HTTP transport requires at least one API key: set MCP_API_KEYS (name=key,name=key; keys >= 32 characters) or MCP_API_KEY, or a key registry (MCP_KEY_REGISTRY)'
    );
  }
  if (env.MCP_KEY_REGISTRY === 'file' && env.MCP_KEY_REGISTRY_PATH.trim().length === 0) {
    issue('MCP_KEY_REGISTRY_PATH', 'is required with MCP_KEY_REGISTRY=file: the registry file');
  }
  if (env.MCP_KEY_REGISTRY === 'azure-blob') {
    if (!isHttpsOrigin(env.MCP_KEY_REGISTRY_ACCOUNT_URL.trim())) {
      issue('MCP_KEY_REGISTRY_ACCOUNT_URL', 'must be the https:// URL of the storage account with MCP_KEY_REGISTRY=azure-blob');
    }
    if (!/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(env.MCP_KEY_REGISTRY_CONTAINER.trim())) {
      issue('MCP_KEY_REGISTRY_CONTAINER', 'must be a storage container name (3-63 lowercase letters, digits and hyphens)');
    }
  }

  if (
    env.D365_ENABLE_WRITE_TOOLS === 1 &&
    env.D365_CUSTOM_METADATA_DIR.trim().length === 0 &&
    env.D365_PROJECT_DIR.trim().length === 0
  ) {
    issue(
      'D365_CUSTOM_METADATA_DIR',
      'D365_CUSTOM_METADATA_DIR (or legacy D365_PROJECT_DIR) is required when D365_ENABLE_WRITE_TOOLS=1'
    );
  }
  if (env.D365_ARTIFACT_SOURCE === 'azure-blob' && env.D365_ENABLE_WRITE_TOOLS === 1) {
    issue(
      'D365_ENABLE_WRITE_TOOLS',
      'D365_ENABLE_WRITE_TOOLS must be 0 when D365_ARTIFACT_SOURCE=azure-blob: a hosted server is read-only'
    );
  }
  if (env.D365_ARTIFACT_SOURCE === 'local' && env.D365_ARTIFACT_STORE_PATH.trim().length === 0) {
    issue(
      'D365_ARTIFACT_STORE_PATH',
      'is required: serve runs from a bundle store only. Set it to a mounted store folder (with deployment-pointers.json and bundles/), ' +
        'or set D365_ARTIFACT_SOURCE=azure-blob. For custom models on a developer machine, run gateway instead'
    );
  }
  if (env.D365_ARTIFACT_SOURCE === 'azure-blob') {
    if (env.D365_ARTIFACT_STORE_PATH.trim().length === 0) {
      issue(
        'D365_ARTIFACT_STORE_PATH',
        'D365_ARTIFACT_STORE_PATH must name an instance-local directory when D365_ARTIFACT_SOURCE=azure-blob'
      );
    }
    if (!isHttpsOrigin(env.D365_ARTIFACT_ACCOUNT_URL.trim())) {
      issue(
        'D365_ARTIFACT_ACCOUNT_URL',
        'D365_ARTIFACT_ACCOUNT_URL must be an HTTPS storage account URL without credentials or query parameters when D365_ARTIFACT_SOURCE=azure-blob'
      );
    }
    if (env.D365_ARTIFACT_CONTAINER.trim().length === 0) {
      issue('D365_ARTIFACT_CONTAINER', 'D365_ARTIFACT_CONTAINER is required when D365_ARTIFACT_SOURCE=azure-blob');
    }
  }
  try {
    parseRequiredCapabilities(env.D365_ARTIFACT_REQUIRED_CAPABILITIES);
  } catch (err) {
    issue('D365_ARTIFACT_REQUIRED_CAPABILITIES', err instanceof Error ? err.message : String(err));
  }
  for (const entry of env.TRUSTED_PROXY_CIDRS) {
    const error = trustedProxyRangeError(entry);
    if (error) issue('TRUSTED_PROXY_CIDRS', `'${entry}' ${error}`);
  }
  if (env.TRUST_PROXY_HOPS > 0 && env.TRUSTED_PROXY_CIDRS.length === 0) {
    issue('TRUSTED_PROXY_CIDRS', 'is required when TRUST_PROXY_HOPS is greater than 0');
  }
  if (
    (env.D365_TARGET_PROJECT.trim().length > 0 || env.D365_TARGET_SOLUTION.trim().length > 0) &&
    env.D365_VISUAL_STUDIO_WORKSPACE_DIR.trim().length === 0
  ) {
    issue(
      'D365_VISUAL_STUDIO_WORKSPACE_DIR',
      'D365_VISUAL_STUDIO_WORKSPACE_DIR is required when D365_TARGET_PROJECT or D365_TARGET_SOLUTION is configured'
    );
  }
  for (const entry of env.D365_WRITABLE_MODELS) {
    try {
      const parts = entry.split('/');
      if (parts.length !== 2) throw new Error('Expected Package/Model.');
      parts.forEach(safeSegment);
    } catch {
      issue(
        'D365_WRITABLE_MODELS',
        `Invalid writable target '${entry}'; use comma-separated literal Package/Model pairs (spaces allowed).`
      );
    }
  }
});

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Configuration validation failed:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

function buildConfig(env: ParsedEnv) {
  const apiKeys: ApiKeyEntry[] = parseApiKeys(env.MCP_API_KEYS, env.MCP_API_KEY).keys;
  return {
    port: env.MCP_PORT,
    host: env.MCP_HOST.trim(),
    apiKeys,
    keyRegistry:
      env.MCP_KEY_REGISTRY === ''
        ? null
        : env.MCP_KEY_REGISTRY === 'file'
          ? { kind: 'file' as const, path: env.MCP_KEY_REGISTRY_PATH.trim() }
          : { kind: 'azure-blob' as const, accountUrl: env.MCP_KEY_REGISTRY_ACCOUNT_URL.trim(), container: env.MCP_KEY_REGISTRY_CONTAINER.trim() },
    transport: env.MCP_TRANSPORT,
    appVersion: env.D365_APP_VERSION.trim(),
    indexDbPath: env.D365_INDEX_DB_PATH,
    artifactStorePath: env.D365_ARTIFACT_STORE_PATH.trim(),
    artifactSource: env.D365_ARTIFACT_SOURCE,
    artifactAccountUrl: env.D365_ARTIFACT_ACCOUNT_URL.trim(),
    artifactContainer: env.D365_ARTIFACT_CONTAINER.trim(),
    artifactManagedIdentityClientId: env.D365_ARTIFACT_MANAGED_IDENTITY_CLIENT_ID.trim(),
    artifactRequiredCapabilities: parseRequiredCapabilities(env.D365_ARTIFACT_REQUIRED_CAPABILITIES),
    enableWriteTools: env.D365_ENABLE_WRITE_TOOLS === 1,
    knowledgeFilter: env.D365_KNOWLEDGE_FILTER !== 0,
    toolProfile: env.D365_TOOL_PROFILE,
    projectDir: env.D365_PROJECT_DIR,
    visualStudioWorkspaceDir: env.D365_VISUAL_STUDIO_WORKSPACE_DIR,
    customMetadataDir: env.D365_CUSTOM_METADATA_DIR || env.D365_PROJECT_DIR,
    customMetadataSource: env.D365_CUSTOM_METADATA_DIR ? 'D365_CUSTOM_METADATA_DIR'
      : env.D365_PROJECT_DIR ? 'D365_PROJECT_DIR (legacy alias)' : 'unconfigured',
    targetSolution: env.D365_TARGET_SOLUTION,
    targetProject: env.D365_TARGET_PROJECT,
    targetPackage: env.D365_TARGET_PACKAGE,
    targetModel: env.D365_TARGET_MODEL,
    writableModels: env.D365_WRITABLE_MODELS,
    rateLimitMaxRequests: env.RATE_LIMIT_MAX_REQUESTS,
    rateLimitWindowMs: env.RATE_LIMIT_WINDOW_MS,
    requestTimeoutMs: env.MCP_REQUEST_TIMEOUT_MS,
    trustProxyHops: env.TRUST_PROXY_HOPS,
    trustedProxyCidrs: env.TRUSTED_PROXY_CIDRS,
    allowedHosts: env.D365_ALLOWED_HOSTS,
    maxConcurrentSessions: env.MAX_CONCURRENT_SESSIONS,
    maxSessionsPerApiKey: env.MAX_SESSIONS_PER_API_KEY ?? Math.max(1, Math.min(10, Math.floor(env.MAX_CONCURRENT_SESSIONS / 2))),
    sessionIdleTimeoutMs: env.SESSION_IDLE_TIMEOUT_MS,
    maxOpenRequests: env.MAX_OPEN_REQUESTS,
    maxOpenRequestsPerApiKey: env.MAX_OPEN_REQUESTS_PER_API_KEY,
    version: VERSION,
  };
}

export type AppConfig = ReturnType<typeof buildConfig>;

/** Parses `source` (defaults to `process.env`) or throws `ConfigError`. */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = configSchemaWithGuards.safeParse(source);
  // The performance settings (src/runtimeTuning.ts) are read where they are used; a bad one fails here too.
  const tuning = runtimeTuningSchema.safeParse(source);
  const issues = [...(parsed.success ? [] : parsed.error.issues), ...(tuning.success ? [] : tuning.error.issues)];
  if (!parsed.success || issues.length > 0) {
    throw new ConfigError(issues.map((err) => `${err.path.join('.')}: ${err.message}`));
  }
  return buildConfig(parsed.data);
}
