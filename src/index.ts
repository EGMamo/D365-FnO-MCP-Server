#!/usr/bin/env node
import { parseArgs, flagString, HELP_TEXT } from './cli/args.js';
import { VERSION } from './version.js';

/** Reads a boolean flag given as `--flag` or `--flag=true`. */
function flagBool(flags: Record<string, string | boolean>, name: string): boolean {
  return flags[name] === true || flags[name] === 'true';
}

/** Why `index` no longer runs: the standard application is indexed only by the hosted worker, in Azure. */
const FULL_LOCAL_INDEX_REMOVED =
  'Full local indexes are no longer supported. Local mode indexes only your custom models (setup --mode local); ' +
  'the standard application comes from a hosted server, whose worker builds the index in Azure, or from the ' +
  'standard local index that index-standard builds from the SDK on this machine.';

/** Commands that were removed, and where their job went. */
const REMOVED_COMMANDS: Record<string, string> = {
  'index-status':
    'index-status was removed: serve runs from a bundle store only, so there is no index to compare with a packages folder. ' +
    'artifact status shows the active bundle; index-standard updates a standard local index and does nothing when it is current.',
};

export interface CliResult {
  code: number;
  /** True when the command owns the process lifecycle (the server keeps running). */
  keepAlive?: boolean;
}

async function run(argv: string[]): Promise<CliResult> {
  const { command, flags, positionals } = parseArgs(argv);

  if (flags.help === true || flags.h === true || command === 'help') {
    console.log(HELP_TEXT);
    return { code: 0 };
  }
  if (flags.version === true || flags.v === true || command === 'version') {
    console.log(VERSION);
    return { code: 0 };
  }

  switch (command) {
    case 'serve': {
      // Imported lazily so `index`/`doctor`/`setup` never load the MCP server,
      // its transports, or the strict runtime config validation.
      const { startServer } = await import('./server/start.js');
      await startServer();
      return { code: 0, keepAlive: true };
    }
    case 'connect': {
      const { connectCommand } = await import('./cli/connect.js');
      return { code: await connectCommand(process.env, 'd365-fno-mcp-server') };
    }
    case 'gateway': {
      // Lazy like `serve`: the gateway pulls in the MCP server, its HTTP transport and the hosted client.
      // The code is 0 once the gateway listens (it then keeps the process alive) and 1 for an invalid configuration.
      const { startGateway } = await import('./gateway/server.js');
      return { code: await startGateway(process.env), keepAlive: true };
    }
    case 'index': {
      console.error(FULL_LOCAL_INDEX_REMOVED);
      return { code: 1 };
    }
    case 'index-standard': {
      const { indexStandardCommand } = await import('./cli/index-standard-command.js');
      const rawXml = flagString(flags, 'raw-xml');
      return {
        code: await indexStandardCommand({
          packagesDir: flagString(flags, 'packages'),
          xppConfig: flagString(flags, 'xppconfig'),
          dbPath: flagString(flags, 'db-path'),
          rawXml: rawXml as 'drop' | 'keep' | undefined,
          languages: flagString(flags, 'languages'),
          appVersion: flagString(flags, 'app-version'),
          allowPublishers: flagString(flags, 'allow-publisher'),
          force: flagBool(flags, 'force'),
        }),
      };
    }
    case 'acquire': {
      const { acquireCommand } = await import('./cli/acquire-command.js');
      return {
        code: await acquireCommand({
          config: flagString(flags, 'config'),
          runId: flagString(flags, 'run-id'),
        }),
      };
    }
    case 'prepare-bundle': {
      const { prepareBundleCommand } = await import('./cli/prepare-bundle-command.js');
      return {
        code: await prepareBundleCommand({
          sources: flagString(flags, 'sources'),
          dbPath: flagString(flags, 'db-path'),
          bundleOptions: flagString(flags, 'bundle-options'),
          releaseId: flagString(flags, 'release-id'),
        }),
      };
    }
    case 'index-trace': {
      const { indexTraceCommand } = await import('./cli/index-trace-command.js');
      const maxRows = flagString(flags, 'max-rows');
      return {
        code: await indexTraceCommand({
          connectionString: flagString(flags, 'connection-string'),
          fromJson: flagString(flags, 'from-json'),
          source: flagString(flags, 'source'),
          trace: flagString(flags, 'trace'),
          maxRows: maxRows === undefined ? undefined : Number(maxRows),
          dbPath: flagString(flags, 'db-path'),
        }),
      };
    }
    case 'index-release-plans': {
      const { indexReleasePlansCommand } = await import('./cli/index-release-plans-command.js');
      const products = flagString(flags, 'products');
      return {
        code: await indexReleasePlansCommand({
          fromJson: flagString(flags, 'from-json'),
          url: flagString(flags, 'url'),
          allProducts: flagBool(flags, 'all-products'),
          products: products?.split(',').map((p) => p.trim()).filter(Boolean),
          dbPath: flagString(flags, 'db-path'),
        }),
      };
    }
    case 'index-odata-metadata': {
      const { indexODataMetadataCommand } = await import('./cli/index-odata-metadata-command.js');
      return { code: await indexODataMetadataCommand({ file: flagString(flags, 'file'), dbPath: flagString(flags, 'db-path') }) };
    }
    case 'index-docs': {
      const { indexDocsCommand } = await import('./cli/index-docs-command.js');
      const maxPages = flagString(flags, 'max-pages');
      const delayMs = flagString(flags, 'delay-ms');
      const include = flagString(flags, 'include');
      return {
        code: await indexDocsCommand({
          url: flagString(flags, 'url'),
          scope: flagString(flags, 'scope'),
          sitemap: flagString(flags, 'sitemap'),
          fromDir: flagString(flags, 'from-dir'),
          baseUrl: flagString(flags, 'base-url'),
          include: include?.split(',').map((p) => p.trim()).filter(Boolean),
          source: flagString(flags, 'source'),
          maxPages: maxPages === undefined ? undefined : Number(maxPages),
          delayMs: delayMs === undefined ? undefined : Number(delayMs),
          dbPath: flagString(flags, 'db-path'),
        }),
      };
    }
    case 'index-xref': {
      const { indexXrefCommand } = await import('./cli/index-xref-command.js');
      return {
        code: await indexXrefCommand({
          connectionString: flagString(flags, 'connection-string'),
          dbPath: flagString(flags, 'db-path'),
          allowEmpty: flags['allow-empty'] === true || flags['allow-empty'] === 'true',
          allowSourceLocks: flags['allow-source-locks'] === true || flags['allow-source-locks'] === 'true',
          storeRaw: flags['store-raw'] === true || flags['store-raw'] === 'true',
          requestTimeoutMs: flags['request-timeout-ms'] === true ? '' : flagString(flags, 'request-timeout-ms'),
        }),
      };
    }
    case 'index-bp': {
      const { indexBpCommand } = await import('./cli/index-bp-command.js');
      return {
        code: await indexBpCommand({
          files: positionals,
          model: flagString(flags, 'model'),
          dbPath: flagString(flags, 'db-path'),
          allowEmpty: flagBool(flags, 'allow-empty'),
        }),
      };
    }
    case 'doctor': {
      const { doctorCommand } = await import('./cli/doctor.js');
      const { checkArtifactStore } = await import('./cli/storeCheck.js');
      return { code: await doctorCommand(process.env, { bin: 'd365-fno-mcp-server', edition: 'operator', checkStore: checkArtifactStore }) };
    }
    case 'digest': {
      const { digestCommand } = await import('./cli/digest.js');
      return {
        code: await digestCommand({
          file: flagString(flags, 'file'),
          slug: flagString(flags, 'slug'),
          dryRun: flags['dry-run'] === true || flags['dry-run'] === 'true',
          force: flags.force === true || flags.force === 'true',
          kbDir: flagString(flags, 'kb-dir'),
          dbPath: flagString(flags, 'db-path'),
        }),
      };
    }
    case 'fetch-model': {
      const { fetchModelCommand } = await import('./cli/fetch-model-command.js');
      return { code: await fetchModelCommand({ dir: flagString(flags, 'dir') }) };
    }
    case 'knowledge-check': {
      const { knowledgeCheckCommand } = await import('./cli/knowledge-check-command.js');
      return { code: await knowledgeCheckCommand({ kbDir: flagString(flags, 'kb-dir') }) };
    }
    case 'setup': {
      const { parseSetupFlags, setupCommand } = await import('./cli/setup.js');
      const parsed = parseSetupFlags(flags);
      if ('error' in parsed) {
        console.error(parsed.error);
        return { code: 1 };
      }
      const { createDeployRunner } = await import('./cli/deploy.js');
      return { code: await setupCommand({ ...parsed.options, edition: { bin: 'd365-fno-mcp-server', deploy: createDeployRunner() } }) };
    }
    case 'install-guidance': {
      const { guidanceCommand, parseGuidanceFlags } = await import('./cli/guidance.js');
      const parsed = parseGuidanceFlags(flags);
      if ('error' in parsed) {
        console.error(parsed.error);
        return { code: 1 };
      }
      return { code: await guidanceCommand(parsed) };
    }
    case 'keys': {
      const { keysCommand } = await import('./cli/keys.js');
      return { code: await keysCommand({ positionals, flags }) };
    }
    case 'artifact': {
      const { artifactCommand } = await import('./cli/artifact-command.js');
      return {
        code: await artifactCommand({
          action: positionals[0],
          bundleDir: flagString(flags, 'bundle-dir'),
          bundleId: flagString(flags, 'bundle-id'),
          expectedRevision: flagString(flags, 'expected-revision'),
          json: flagBool(flags, 'json'),
          verify: flagBool(flags, 'verify'),
          keepRecent: flagString(flags, 'keep-recent'),
          minAgeHours: flagString(flags, 'min-age-hours'),
          dryRun: flagBool(flags, 'dry-run'),
        }),
      };
    }
    default:
      if (Object.hasOwn(REMOVED_COMMANDS, command)) {
        console.error(REMOVED_COMMANDS[command]);
        return { code: 1 };
      }
      console.error(`Unknown command: ${command}\n`);
      console.error(HELP_TEXT);
      return { code: 1 };
  }
}

async function main() {
  const { config } = await import('dotenv');
  config({ quiet: true });

  const result = await run(process.argv.slice(2));
  // `serve` and `gateway` keep the event loop alive on their own; exiting here would kill them.
  if (!result.keepAlive || result.code !== 0) {
    process.exit(result.code);
  }
}

main().catch((err: unknown) => {
  console.error(`Fatal: ${String(err)}`);
  process.exit(1);
});
