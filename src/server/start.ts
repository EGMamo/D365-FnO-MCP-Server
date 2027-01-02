import { McpServer } from '@modelcontextprotocol/server';
import fsSync from 'fs';
import path from 'path';
import { config, VERSION } from '../config.js';
import { openDbReadOnly, getMeta, searchMembers, listModels, INDEX_SCHEMA_VERSION, META_KEYS, type Database } from '../indexer/db.js';
import { fuzzyNameMatches } from '../indexer/fuzzyNames.js';
import { warmNameChecks } from '../tools/verifyNames.js';
import { buildSessionInstructions } from '../indexer/appVersion.js';
import { TOOL_FIRST_GUIDANCE } from './toolGuidance.js';
import { readIndexApplicationVersion } from '../indexer/buildIndex.js';
import {
  materializeAzureArtifactIndex,
  NoActiveArtifactBundleError,
  prepareArtifactBackedIndex,
} from './artifactStartup.js';
import { setSourceFileReads } from '../indexer/sourceFiles.js';
import { startHttpServer, type SessionContext } from './httpTransport.js';
import { CallerStateStore } from './callerState.js';
import { createSharedRegistrations } from './sharedRegistrations.js';
import { createKeyAdminRouter } from './adminRoutes.js';
import { openKeyRegistry } from './keyRegistryOpen.js';
import { createStatusProvider, describeArtifact, type ArtifactDescription } from './serverStatus.js';
import { logger } from '../utils/logger.js';
import { loadShippedSkills } from '../skills/servedSkills.js';
import { registerIndexTools, type IndexToolSettings } from './indexTools.js';
import { HEAVY_TOOLS, HeavyToolLane, registerWithHeavyLane } from './heavyLane.js';
import { runtimeTuning } from '../runtimeTuning.js';
import { findQueryPatternsDir, loadQueryPatterns } from '../knowledge/queryPatterns.js';
import { newPendingChanges, registerWriterTools } from '../tools/writers.js';
import {
  findKnowledgeDir,
  registerKnowledgeResources,
  registerTaskGuidanceTool,
  TASK_GUIDANCE_HINT,
} from '../tools/knowledge.js';
import { KnowledgeSession, startKnowledgeFilter } from '../knowledge/filter.js';
import { registerWithKnowledgeFilter } from '../knowledge/toolWrapper.js';
import { registerWorkspaceTools } from '../tools/workspace.js';
import { registerWithToolProfile } from '../tools/profiles.js';
import { registerWithResultBudget } from '../tools/result.js';

/** How long a graceful shutdown may take before the process exits regardless. */
const SHUTDOWN_TIMEOUT_MS = 10_000;
const ARTIFACT_STARTUP_RETRY_MS = 10_000;
/** A name no object or member carries, so the warm-up reads everything a search with no hit reads. */
const WARM_UP_QUERY = 'ZzWarmUpNoSuchName';

/** Boots the MCP server over authenticated HTTP. */
export async function startServer(): Promise<void> {
  logger.info('Starting D365 FnO MCP Server', {
    version: VERSION,
    transport: 'http',
  });

  fsSync.mkdirSync(path.dirname(path.resolve(config.indexDbPath)), { recursive: true });
  // Source files live where the bundle was built, never here.
  setSourceFileReads(false);

  /** The served index: the active bundle's database, opened read-only once the bundle is validated and activated. */
  let db: Database | null = null;
  /**
   * Pays before readiness what the first search_symbols call with no direct hit would pay inside a request, with
   * every other caller waiting behind it: building the in-memory name index of the fuzzy search (seconds on one
   * small core) and reading the member names from disk. The model counts of list_models and the extension method
   * list of verify_xpp_names are read here too, for the same reason. A failure only costs the warm-up.
   */
  const warmSearch = (opened: Database) => {
    const startedAt = Date.now();
    try {
      fuzzyNameMatches(opened, WARM_UP_QUERY, { limit: 1 });
      searchMembers(opened, WARM_UP_QUERY, undefined, 1);
      // list_models counts every object row once and keeps the answer; 10 seconds on a small core.
      listModels(opened);
      warmNameChecks(opened);
      logger.info('Search warmed up', { durationMs: Date.now() - startedAt });
    } catch (error) {
      logger.warn('Search warm-up failed; the first search pays for it instead', { error: String(error) });
    }
  };
  const openIndex = () => {
    const opened = openDbReadOnly(config.indexDbPath);
    // A representative read proves the activated snapshot is queryable before readiness.
    opened.prepare('SELECT name FROM ax_objects LIMIT 1').get();
    warmSearch(opened);
    db = opened;
    logger.info('Opened SQLite DB', { path: config.indexDbPath, readOnly: true });
  };
  const requireDb = (): Database => {
    if (!db) throw new Error('The index is not open yet.');
    return db;
  };

  /** The bundle this server was activated from at startup; set before the index opens, so before readiness. */
  let servedArtifact: ArtifactDescription | null = null;

  /**
   * Application version the served index describes. The same function feeds `/status` and `get_index_stats`,
   * so the three cannot disagree.
   */
  function resolveIndexAppVersion(): string | null {
    return readIndexApplicationVersion(requireDb(), config.appVersion).version;
  }

  // Index tool results pass through the knowledge base (filter, rank, annotate). Embeddings load
  // in the background; until then, and without the model, topic header rules still apply.
  const knowledgeDir = findKnowledgeDir();
  // The skills in agents/skills, served over MCP to clients that load skills from servers (one copy for every session).
  const servedSkills = await loadShippedSkills();
  const queryPatterns = loadQueryPatterns(findQueryPatternsDir(knowledgeDir));
  const knowledgeFilter = config.knowledgeFilter ? startKnowledgeFilter(knowledgeDir) : { current: () => null };

  /**
   * What a 2026-era caller keeps between requests: its task for the knowledge filter and its pending write previews.
   * A 2025-era session keeps both on the server built for it instead.
   */
  const callerStates = new CallerStateStore(() => ({ knowledge: new KnowledgeSession(), pendingChanges: newPendingChanges() }));

  /** What the index tools are registered with, here and in the heavy tool worker. */
  const indexToolSettings = (): IndexToolSettings => ({
    configuredApplicationVersion: config.appVersion,
    artifact: servedArtifact,
    fileTargets: {
      // A server that pulls its bundle from Azure never adds paths of its own machine.
      customMetadataDir: config.artifactSource === 'azure-blob' ? '' : config.customMetadataDir || config.projectDir,
      targetModel: config.targetModel,
      targetPackage: config.targetPackage,
      writableModels: config.writableModels,
      workspaceDir: config.visualStudioWorkspaceDir,
      targetSolution: config.targetSolution,
      targetProject: config.targetProject,
    },
  });

  /**
   * The worker thread for the tools that read for seconds (heavyLane.ts), created with the first server built: the
   * index is open and the served bundle known by then. The worker itself starts with the first heavy call.
   */
  let lane: HeavyToolLane | null = null;
  const heavyLane = (): HeavyToolLane | null => {
    const tuning = runtimeTuning();
    if (!tuning.D365_HEAVY_TOOL_WORKER) return null;
    lane ??= new HeavyToolLane({
      workerData: { indexDbPath: config.indexDbPath, knowledgeDir, settings: indexToolSettings(), tools: HEAVY_TOOLS },
      // Before the HTTP response timeout, so the caller gets the tool's own error instead of a bare 504.
      callTimeoutMs: Math.max(1_000, Math.round(config.requestTimeoutMs * 0.9)),
      idleStopMs: tuning.D365_HEAVY_TOOL_WORKER_IDLE_SECONDS * 1_000,
      maxHeapMb: tuning.D365_HEAVY_TOOL_WORKER_HEAP_MB,
    });
    return lane;
  };

  // Tools that depend on nothing but the index and the settings: their schemas are built once, not per server.
  const sharedIndexTools = createSharedRegistrations();
  const sharedWorkspaceTools = createSharedRegistrations();

  /**
   * Factory: create a new McpServer instance with all tools registered.
   * Called once per 2025-era session and once per 2026-era request. All of them share the same `db`
   * connection (Node's built-in SQLite driver is synchronous and safe for shared reads).
   */
  function createMcpServer(context?: SessionContext): McpServer {
    const db = requireDb();
    const instructions = buildSessionInstructions({
      indexVersion: resolveIndexAppVersion(),
      clientVersion: context?.clientSdkVersion ?? config.appVersion ?? null,
      builtAt: getMeta(db, META_KEYS.builtAt),
    });
    // Logged once per session, not on every request of a 2026-era client.
    if (instructions.drift.severity === 'warning' && context?.scope !== 'request') {
      logger.warn('Client SDK version is older than the indexed application version', {
        clientVersion: instructions.drift.clientVersion,
        indexVersion: instructions.drift.indexVersion,
      });
    }
    const server = new McpServer(
      { name: 'd365-fno-mcp-server', version: VERSION },
      {
        instructions: [TOOL_FIRST_GUIDANCE, instructions.text, ...(config.knowledgeFilter ? [TASK_GUIDANCE_HINT] : [])].join('\n\n'),
        extensions: servedSkills ? [servedSkills.extension] : [],
      }
    );
    const callerState = context?.scope === 'request' && context.callerKey ? callerStates.get(context.callerKey) : null;
    const knowledgeSession = callerState?.knowledge ?? new KnowledgeSession();

    // D365_TOOL_PROFILE=core registers only the core read tools; full (the default) registers every one.
    // Outermost first: the profile decides what is registered, then every result is capped
    // (D365_MAX_RESULT_BYTES) after the knowledge filter has added to it.
    registerWithToolProfile(server, config.toolProfile, () => registerWithResultBudget(server, () => {
      registerWithKnowledgeFilter(server, knowledgeFilter.current, () => sharedIndexTools(server, (server) => {
        // The tools that read for seconds are answered by the worker thread; the rest run here.
        registerWithHeavyLane(server, heavyLane(), HEAVY_TOOLS, () => registerIndexTools(server, db, indexToolSettings(), queryPatterns));
      }), knowledgeSession);
      if (config.knowledgeFilter) registerTaskGuidanceTool(server, knowledgeFilter.current, knowledgeSession);
      registerWriterTools(server, db, {
        pendingChanges: callerState?.pendingChanges,
        enableWriteTools: config.enableWriteTools,
        projectDir: config.projectDir,
        workspaceDir: config.visualStudioWorkspaceDir,
        customMetadataDir: config.customMetadataDir,
        defaultProject: config.targetProject,
        defaultPackage: config.targetPackage,
        defaultModel: config.targetModel,
        defaultSolution: config.targetSolution,
        writableModels: config.writableModels,
      });
      sharedWorkspaceTools(server, (server) => registerWorkspaceTools(server, {
        workspaceDir: config.visualStudioWorkspaceDir,
        customMetadataDir: config.customMetadataDir,
        targetProject: config.targetProject,
        targetPackage: config.targetPackage,
        targetModel: config.targetModel,
        targetSolution: config.targetSolution,
        writableModels: config.writableModels,
        projectDir: config.projectDir,
        customMetadataSource: config.customMetadataSource,
        enableWriteTools: config.enableWriteTools,
      }));
    }));
    registerKnowledgeResources(server, knowledgeDir);

    return server;
  }

  async function activateArtifactIndex(): Promise<void> {
    const options = {
      storePath: config.artifactStorePath,
      indexDbPath: config.indexDbPath,
      serverVersion: VERSION,
      indexSchemaVersion: INDEX_SCHEMA_VERSION,
      requiredCapabilities: config.artifactRequiredCapabilities,
    };
    if (config.artifactSource === 'azure-blob') {
      logger.info('Materializing the active artifact bundle from Azure Blob Storage', {
        accountUrl: config.artifactAccountUrl,
        container: config.artifactContainer,
        localStorePath: config.artifactStorePath,
      });
      const { createAzureBlobArtifactStore } = await import('../indexer/azureBlobArtifactStoreSdk.js');
      const store = createAzureBlobArtifactStore({
        accountUrl: config.artifactAccountUrl,
        containerName: config.artifactContainer,
        managedIdentityClientId: config.artifactManagedIdentityClientId || undefined,
      });
      const materialized = await materializeAzureArtifactIndex({ ...options, store });
      servedArtifact = describeArtifact('azure-blob', materialized.pointerRevision, materialized.bundle.manifest);
      logger.info('Activated validated artifact bundle', {
        source: 'azure-blob',
        bundleId: materialized.bundle.manifest.bundleId,
        pointerRevision: materialized.pointerRevision,
        pointerEtag: materialized.pointerEtag,
        reusedLocalBundle: materialized.reusedLocalBundle,
        applicationVersion: materialized.bundle.manifest.d365.applicationVersion,
      });
      return;
    }
    const prepared = await prepareArtifactBackedIndex(options);
    servedArtifact = describeArtifact('local', prepared.pointerRevision, prepared.bundle.manifest);
    logger.info('Activated validated artifact bundle', {
      source: 'local',
      bundleId: prepared.bundle.manifest.bundleId,
      pointerRevision: prepared.pointerRevision,
      applicationVersion: prepared.bundle.manifest.d365.applicationVersion,
    });
  }

  if (config.enableWriteTools) {
    logger.warn('Write tools are enabled over HTTP: every API key can write metadata and knowledge base articles', {
      keys: config.apiKeys.map((entry) => entry.name).join(', '),
    });
  }

  // The key registry is read before listening: a server that cannot read its keys must not start.
  const keyRegistry = config.keyRegistry ? await openKeyRegistry(config.keyRegistry, config.artifactManagedIdentityClientId) : null;
  const http = startHttpServer(createMcpServer, {
    port: config.port,
    host: config.host || undefined,
    apiKeys: config.apiKeys,
    ...(keyRegistry
      ? {
          registryKeys: keyRegistry,
          admin: { router: createKeyAdminRouter({ registry: keyRegistry, staticKeys: config.apiKeys, trustProxyHops: config.trustProxyHops, trustedProxyCidrs: config.trustedProxyCidrs }) },
        }
      : {}),
    version: VERSION,
    rateLimitMaxRequests: config.rateLimitMaxRequests,
    rateLimitWindowMs: config.rateLimitWindowMs,
    requestTimeoutMs: config.requestTimeoutMs,
    trustProxyHops: config.trustProxyHops,
    trustedProxyCidrs: config.trustedProxyCidrs,
    allowedHosts: config.allowedHosts.length > 0 ? config.allowedHosts : undefined,
    maxConcurrentSessions: config.maxConcurrentSessions,
    maxSessionsPerApiKey: config.maxSessionsPerApiKey,
    sessionIdleTimeoutMs: config.sessionIdleTimeoutMs,
    maxOpenRequests: config.maxOpenRequests,
    maxOpenRequestsPerApiKey: config.maxOpenRequestsPerApiKey,
    readiness: { isReady: () => db !== null && (keyRegistry?.isFresh() ?? true) },
    status: createStatusProvider({
      version: VERSION,
      database: () => db,
      configuredApplicationVersion: config.appVersion,
      artifact: () => servedArtifact,
      keyRegistry: () => (keyRegistry ? { kind: keyRegistry.kind, loadedAt: keyRegistry.loadedAt() } : null),
    }),
  });

  await http.listening;

  // Listen first so the platform sees a live but unready replica while the
  // bundle is materialized and validated. An empty store may be populated later.
  const activateWhenAvailable = async () => {
    for (;;) {
      try {
        await activateArtifactIndex();
        openIndex();
        logger.info('MCP server ready', { indexDbPath: config.indexDbPath });
        // Off the main thread, after readiness: the worker reads what its tools keep before their first caller asks.
        heavyLane()?.warm();
        return;
      } catch (error) {
        if (!(error instanceof NoActiveArtifactBundleError)) throw error;
        logger.warn('No active validated artifact bundle; retrying startup', {
          retryAfterMs: ARTIFACT_STARTUP_RETRY_MS,
        });
        await new Promise((resolve) => setTimeout(resolve, ARTIFACT_STARTUP_RETRY_MS));
      }
    }
  };
  void activateWhenAvailable()
    .catch((error: unknown) => {
      logger.fatal('Artifact startup failed; refusing to serve', {
        error: error instanceof Error ? error.message : String(error),
      });
      process.exit(1);
    });

  /** Best-effort close on an abnormal exit path; the process exits regardless. */
  const closeDbQuietly = () => {
    try {
      db?.close();
    } catch {
      // Already exiting.
    }
  };

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down...', { signal });
    const deadline = setTimeout(() => {
      logger.error('Shutdown timed out; exiting');
      closeDbQuietly();
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    deadline.unref();

    keyRegistry?.stop();
    void lane?.close();
    http.closeAllSessions();
    http.server.close(() => {
      db?.close();
      process.exit(0);
    });
    http.server.closeAllConnections();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  // A stray error leaves the process in an unknown state: log it and exit so
  // the platform restarts a clean replica instead of serving from a broken one.
  const crash = (kind: string) => (error: unknown) => {
    logger.fatal(`Unhandled ${kind}; exiting`, {
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    closeDbQuietly();
    process.exit(1);
  };
  process.on('uncaughtException', crash('exception'));
  process.on('unhandledRejection', crash('rejection'));
}
