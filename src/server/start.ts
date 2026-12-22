import { McpServer } from '@modelcontextprotocol/server';
import fsSync from 'fs';
import path from 'path';
import { config, VERSION } from '../config.js';
import { openDb, openDbReadOnly, getMeta, INDEX_SCHEMA_VERSION, META_KEYS, type Database } from '../indexer/db.js';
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
import { printServeClientEntry } from '../utils/clientEntry.js';
import { logger } from '../utils/logger.js';
import { loadShippedSkills } from '../skills/servedSkills.js';
import { registerMetadataTools } from '../tools/metadata.js';
import { registerNavigationTools } from '../tools/navigation.js';
import { registerLabelsTools } from '../tools/labels.js';
import { registerSemanticTools } from '../tools/semantic.js';
import { registerQueryPatternTools } from '../tools/queryPatterns.js';
import { findQueryPatternsDir, loadQueryPatterns } from '../knowledge/queryPatterns.js';
import { registerSecurityTools } from '../tools/security.js';
import { registerEntityTools } from '../tools/entities.js';
import { registerTraceTools } from '../tools/traces.js';
import { registerReleasePlanTools } from '../tools/releasePlans.js';
import { registerDocsTools } from '../tools/docs.js';
import { registerTelemetryTools } from '../tools/telemetry.js';
import { registerCodeQualityTools } from '../tools/codeQuality.js';
import { registerGeneratorTools } from '../tools/generators.js';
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
import { registerWithFileTargets } from '../workspace/fileTargets.js';

/** How long a graceful shutdown may take before the process exits regardless. */
const SHUTDOWN_TIMEOUT_MS = 10_000;
const ARTIFACT_STARTUP_RETRY_MS = 10_000;

/** Boots the MCP server over authenticated HTTP. */
export async function startServer(): Promise<void> {
  logger.info('Starting D365 FnO MCP Server', {
    version: VERSION,
    transport: 'http',
  });

  if (config.indexDbPath !== ':memory:') {
    fsSync.mkdirSync(path.dirname(path.resolve(config.indexDbPath)), { recursive: true });
  }
  const hosted = config.artifactStorePath.length > 0;
  let sourceFilesAvailable = false;
  try {
    sourceFilesAvailable =
      !hosted &&
      config.packagesDir.trim().length > 0 &&
      fsSync.statSync(config.packagesDir).isDirectory();
  } catch {
    sourceFilesAvailable = false;
  }
  setSourceFileReads(sourceFilesAvailable, config.packagesDir);

  /** The served index. Hosted mode opens it only after the artifact bundle is activated. */
  let db: Database | null = null;
  const openIndex = () => {
    let opened: Database;
    let readOnly = false;
    if (hosted) {
      opened = openDbReadOnly(config.indexDbPath);
      readOnly = true;
      // A representative read proves the activated snapshot is queryable before readiness.
      opened.prepare('SELECT name FROM ax_objects LIMIT 1').get();
    } else if (config.indexDbPath === ':memory:' || config.enableWriteTools) {
      // An in-memory index needs creating; a legacy local setup with write tools may still build here.
      opened = openDb(config.indexDbPath);
    } else if (!fsSync.existsSync(config.indexDbPath)) {
      // Local serve has always been able to start before an index exists (the entry is printed and
      // the client connects to an empty index). Keep that, but say so — an empty index serves no
      // objects, and the warning names the build path.
      opened = openDb(config.indexDbPath);
      logger.warn('The index database did not exist and was created empty; no objects are served until one is built', {
        path: config.indexDbPath,
        hint: 'The gateway indexes custom models; the hosted worker builds the standard index',
      });
    } else {
      // The serving process never writes an existing index (the indexer and the gateway do), so it is
      // opened read-only; a deployment that mounts the file read-only keeps working.
      opened = openDbReadOnly(config.indexDbPath);
      readOnly = true;
    }
    db = opened;
    logger.info('Opened SQLite DB', { path: config.indexDbPath, readOnly });
  };
  const requireDb = (): Database => {
    if (!db) throw new Error('The index is not open yet.');
    return db;
  };
  if (!hosted) openIndex();

  /** The bundle a hosted server was activated from at startup; set before the index opens, so before readiness. */
  let servedArtifact: ArtifactDescription | null = null;

  /**
   * Application version the served index describes. A locally built index on a
   * path that does not name the version (classic AOS layouts) falls back to the
   * configured version, which describes this host's own SDK. The same function
   * feeds `/status` and `get_index_stats`, so the three cannot disagree.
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
        registerNavigationTools(server, db);
        registerMetadataTools(server, db, {
          sourceFilesAvailable,
          configuredApplicationVersion: config.appVersion,
          artifact: servedArtifact,
        });
        registerLabelsTools(server, db);
        registerSemanticTools(server, db);
        registerQueryPatternTools(server, db, queryPatterns);
        registerTraceTools(server, db);
        registerTelemetryTools(server, db);
        registerCodeQualityTools(server, db);
        registerReleasePlanTools(server, db);
        registerDocsTools(server, db);
        // Generated files learn where they belong when a custom metadata folder is configured;
        // a hosted server (artifact mode) never adds paths of its own machine.
        registerWithFileTargets(server, {
          customMetadataDir: config.artifactStorePath ? '' : config.customMetadataDir || config.projectDir,
          targetModel: config.targetModel,
          targetPackage: config.targetPackage,
          writableModels: config.writableModels,
          workspaceDir: config.visualStudioWorkspaceDir,
          targetSolution: config.targetSolution,
          targetProject: config.targetProject,
        }, () => {
          registerSecurityTools(server, db);
          registerEntityTools(server, db);
          registerGeneratorTools(server, db);
        });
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
          admin: { router: createKeyAdminRouter({ registry: keyRegistry, staticKeys: config.apiKeys, trustProxyHops: config.trustProxyHops }) },
        }
      : {}),
    version: VERSION,
    rateLimitMaxRequests: config.rateLimitMaxRequests,
    rateLimitWindowMs: config.rateLimitWindowMs,
    requestTimeoutMs: config.requestTimeoutMs,
    trustProxyHops: config.trustProxyHops,
    allowedHosts: config.allowedHosts.length > 0 ? config.allowedHosts : undefined,
    maxConcurrentSessions: config.maxConcurrentSessions,
    maxSessionsPerApiKey: config.maxSessionsPerApiKey,
    sessionIdleTimeoutMs: config.sessionIdleTimeoutMs,
    readiness: { isReady: () => db !== null },
    status: createStatusProvider({
      version: VERSION,
      database: () => db,
      configuredApplicationVersion: config.appVersion,
      artifact: () => servedArtifact,
      keyRegistry: () => (keyRegistry ? { kind: keyRegistry.kind, loadedAt: keyRegistry.loadedAt() } : null),
    }),
  });

  try {
    await http.listening;
  } catch (error) {
    if (!hosted) requireDb().close();
    throw error;
  }

  if (!hosted) {
    // Stdout, not the logger: the structured log lines on stderr are one JSON object each, and the entry is for a person.
    // Printed only now, so a port that was taken never gets an entry; hosted mode listens unready and prints none.
    const address = http.server.address();
    const bound = address !== null && typeof address === 'object' ? address : null;
    printServeClientEntry({
      host: config.host,
      port: bound?.port ?? config.port,
      boundAddress: bound?.address,
      apiKeyNames: config.apiKeys.map((entry) => entry.name),
    });
  }

  if (hosted) {
    // Listen first so the platform sees a live but unready replica while the
    // bundle is materialized and validated. An empty store may be populated later.
    const activateWhenAvailable = async () => {
      for (;;) {
        try {
          await activateArtifactIndex();
          openIndex();
          logger.info('MCP server ready', { indexDbPath: config.indexDbPath });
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
  }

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
