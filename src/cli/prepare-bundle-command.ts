import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { VERSION } from '../version.js';
import type { CreateArtifactBundleOptions } from '../indexer/artifactBundle.js';
import {
  ArtifactManifestSchema,
  ArtifactProvenanceSchema,
  CapabilityInventorySchema,
  type ArtifactCapabilityName,
  type ArtifactProvenance,
  type CapabilityInventory,
} from '../indexer/artifactContract.js';
import { detectAppVersionFromPackagesDir } from '../indexer/appVersion.js';
import { computeCapabilityInventory, DEFAULT_REQUIRED_CAPABILITIES } from '../indexer/capabilityCoverage.js';
import { getMeta, INDEX_SCHEMA_VERSION, META_KEYS, openDb } from '../indexer/db.js';
import { runIndexPass } from './index-command.js';
import { stripBuildOnlyData } from '../indexer/indexSnapshot.js';
import type { Database } from '../indexer/db.js';
import { importXrefSnapshotInto, safeError } from '../indexer/xrefSnapshotImport.js';
import { createMssqlClient, type XrefSqlClient } from '../indexer/xrefSql.js';
import { dropXrefRestore, restoreXrefBackup, type XrefRestoreResult } from '../indexer/xrefRestore.js';

export interface PrepareBundleOptions {
  sources?: string;
  dbPath?: string;
  bundleOptions?: string;
  releaseId?: string;
  /** Build the index in memory and write the database file once at the end (see `IndexPassOptions.inMemory`). */
  inMemory?: boolean;
  /** Restore the SDK's cross-reference backup into the SQL Server of D365_XREF_CONNECTION_STRING and import it. */
  importXref?: boolean;
  /** The backup as the SQL Server sees it; the default is where the acquire step downloads it. */
  xrefBackup?: string;
}

/** The SQL Server side of `--import-xref`; tests replace it. */
export interface PrepareBundleXrefDependencies {
  restore(connectionString: string, backupFile: string): Promise<XrefRestoreResult>;
  createClient(connectionString: string): Promise<XrefSqlClient>;
  /** Removes the restored database again; a failure here is only reported. */
  drop(connectionString: string): Promise<void>;
}

const DEFAULT_XREF_DEPENDENCIES: PrepareBundleXrefDependencies = {
  restore: (connectionString, backupFile) => restoreXrefBackup(connectionString, backupFile),
  // Nothing compiles into a restored copy, so a serializable read holds nobody up.
  createClient: (connectionString) => createMssqlClient(connectionString, { allowSourceLocks: true, requestTimeoutMs: 3_600_000 }),
  drop: (connectionString) => dropXrefRestore(connectionString),
};

/** Where `acquire-ude-sources.ps1` leaves the cross-reference backup: beside the extracted SDK. */
function acquiredXrefBackup(sources: AcquiredSources): string {
  return path.join(path.dirname(path.resolve(sources.packagesLocalDirectory)), 'download', 'crossreference', sources.sources.crossreference.fileName);
}

/**
 * Restores the backup and imports its references into `db`. A failure fails the build: a bundle that was asked
 * to carry usages must not be published without them.
 */
async function importStandardXref(
  db: Database,
  connectionString: string,
  backupFile: string,
  dependencies: PrepareBundleXrefDependencies
): Promise<number> {
  let client: XrefSqlClient | undefined;
  let restoredDatabase = false;
  try {
    const started = Date.now();
    const restored = await dependencies.restore(connectionString, backupFile);
    restoredDatabase = true;
    console.error(`Restored the cross-reference backup in ${Math.round((Date.now() - started) / 1000)} s.`);
    const importStarted = Date.now();
    client = await dependencies.createClient(restored.connectionString);
    const count = await importXrefSnapshotInto(db, client);
    console.error(`Imported ${count} compiler cross-references in ${Math.round((Date.now() - importStarted) / 1000)} s.`);
    return count;
  } catch (err) {
    throw new Error(`The cross-reference import failed: ${safeError(err, connectionString)}`, { cause: err });
  } finally {
    await client?.close().catch(() => undefined);
    // The restored copy is as large as the backup; the bundle step that follows needs the room.
    if (restoredDatabase) {
      await dependencies.drop(connectionString).catch((err: unknown) => {
        console.error(`Warning: the restored cross-reference database was not removed: ${safeError(err, connectionString)}`);
      });
    }
  }
}

const manifest = ArtifactManifestSchema.shape;

/**
 * Capabilities every PackagesLocalDirectory provides. A bundle where one of them
 * is absent comes from a truncated or wrong source tree, so it is refused even
 * though no capability is required to be complete.
 */
const EXPECTED_CAPABILITIES: readonly ArtifactCapabilityName[] = [
  'codeMetadata',
  'dataModelMetadata',
  'labelsResources',
  'securityGraphs',
];

/** One file the acquire step downloaded. */
const AcquiredFileSchema = z
  .object({
    fileName: z.string().min(1),
    // Get-FileHash prints upper-case hex; the contract stores lower case.
    sha256: z
      .string()
      .regex(/^[A-Fa-f0-9]{64}$/)
      .transform((value) => value.toLowerCase()),
    bytes: z.number().int().positive(),
    // .NET round-trip timestamps carry seven fractional digits; the contract stores milliseconds.
    acquiredAt: z.iso.datetime({ offset: true }).transform((value) => new Date(value).toISOString()),
  })
  .strict();

type AcquiredFile = z.infer<typeof AcquiredFileSchema>;

/**
 * `sources.json` (schema version 1) as the acquire step writes it. Every level
 * is strict except `sources`, which may list further downloads (the acquire
 * script can also fetch `finopsvsix`, for example). Those must be well-formed
 * but are ignored: only the three named sources become bundle provenance.
 */
const SourcesFileSchema = z
  .object({
    schemaVersion: z.literal(1),
    applicationVersion: manifest.d365.shape.applicationVersion,
    dataverseEnvironmentUri: z.url({ protocol: /^https$/ }),
    packagesLocalDirectory: z
      .string()
      .min(1)
      .refine((value) => path.isAbsolute(value), 'must be an absolute path'),
    sources: z
      .object({
        systemmetadata: AcquiredFileSchema,
        finopsvsix22: AcquiredFileSchema,
        crossreference: AcquiredFileSchema,
      })
      .catchall(AcquiredFileSchema),
  })
  .strict();

export type AcquiredSources = z.infer<typeof SourcesFileSchema>;

function describeIssues(error: z.ZodError, prefix?: string): string {
  return error.issues
    .map((issue) => {
      const where = [...(prefix ? [prefix] : []), ...issue.path.map(String)].join('.');
      return `${where || '(root)'}: ${issue.message}`;
    })
    .join('; ');
}

/** Reads and validates `sources.json`; Windows PowerShell 5.1 writes it with a UTF-8 BOM. */
function readSourcesFile(file: string): AcquiredSources {
  let value: unknown;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (err) {
    throw new Error(`Cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const parsed = SourcesFileSchema.safeParse(value);
  if (!parsed.success) throw new Error(`${file} is invalid: ${describeIssues(parsed.error)}`);
  return parsed.data;
}

function versionMismatch(subject: string, found: string | null, declared: string): string {
  return (
    `${subject} application version ${found ?? '<none>'}, but sources.json declares ${declared}. ` +
    'The acquire step must extract the SDK to <cache root>\\<applicationVersion>\\PackagesLocalDirectory.'
  );
}

function provenanceEntry(
  sourceId: string,
  file: AcquiredFile,
  version: string
): ArtifactProvenance['packagesLocalDirectory'] {
  return { sourceId, version, acquiredAt: file.acquiredAt, sha256: file.sha256, bytes: file.bytes };
}

/** The bundle options for an index built from `sources`, declaring what the indexer covers. */
function createBundleOptions(
  sources: AcquiredSources,
  capabilities: CapabilityInventory,
  releaseId = `ude-${sources.applicationVersion}`
): CreateArtifactBundleOptions {
  const version = sources.applicationVersion;
  return {
    applicationVersion: version,
    sdkVersion: version,
    releaseId,
    generatorVersion: VERSION,
    minimumServerVersion: VERSION,
    maximumServerVersion: VERSION,
    requiredCapabilities: [...DEFAULT_REQUIRED_CAPABILITIES],
    capabilities,
    provenance: {
      packagesLocalDirectory: provenanceEntry('systemmetadata', sources.sources.systemmetadata, version),
      vsixAssets: [provenanceEntry('finopsvsix22', sources.sources.finopsvsix22, version)],
      dbrefx: provenanceEntry('crossreference', sources.sources.crossreference, version),
      optionalInputs: [],
    },
    relativePathsRoot: path.resolve(sources.packagesLocalDirectory),
    integrityCheck: true,
  };
}

/** Checks the options against the contract schemas the bundle manifest is validated with. */
function checkBundleOptions(options: CreateArtifactBundleOptions): void {
  const checks: [string, z.ZodSafeParseResult<unknown>][] = [
    ['d365', manifest.d365.safeParse({
      applicationVersion: options.applicationVersion,
      sdkVersion: options.sdkVersion,
      releaseId: options.releaseId,
    })],
    ['generator', manifest.generator.safeParse({ name: 'd365-fno-mcp-server', version: options.generatorVersion })],
    ['compatibility', manifest.compatibility.safeParse({
      minimumServerVersion: options.minimumServerVersion,
      maximumServerVersion: options.maximumServerVersion,
      indexSchemaVersion: INDEX_SCHEMA_VERSION,
      requiredCapabilities: options.requiredCapabilities,
    })],
    ['provenance', ArtifactProvenanceSchema.safeParse(options.provenance)],
    ['capabilities', CapabilityInventorySchema.safeParse(options.capabilities)],
  ];
  for (const [prefix, result] of checks) {
    if (!result.success) throw new Error(`The bundle options are invalid: ${describeIssues(result.error, prefix)}`);
  }
  const incomplete = options.requiredCapabilities.filter(
    (capability) => options.capabilities[capability].completeness !== 'complete'
  );
  if (incomplete.length > 0) {
    throw new Error(`The index does not completely provide required capabilities: ${incomplete.join(', ')}.`);
  }
  const missing = EXPECTED_CAPABILITIES.filter(
    (capability) => options.capabilities[capability].completeness === 'absent'
  );
  if (missing.length > 0) {
    throw new Error(
      `The index has nothing for ${missing.join(', ')}; the PackagesLocalDirectory looks incomplete.`
    );
  }
}

function requiredFlag(value: string | undefined, flag: string): string {
  if (!value?.trim()) throw new Error(`${flag} is required.`);
  return value.trim();
}

/**
 * Worker build step: indexes the PackagesLocalDirectory that `sources.json`
 * describes and writes the `CreateArtifactBundleOptions` the acquisition
 * worker bundles it with. Stdout carries only the one-line JSON summary.
 */
export async function prepareBundleCommand(
  options: PrepareBundleOptions,
  env: NodeJS.ProcessEnv = process.env,
  xrefDependencies: PrepareBundleXrefDependencies = DEFAULT_XREF_DEPENDENCIES
): Promise<number> {
  try {
    const sourcesFile = path.resolve(requiredFlag(options.sources, '--sources'));
    const dbPath = path.resolve(requiredFlag(options.dbPath, '--db-path'));
    const outputFile = path.resolve(requiredFlag(options.bundleOptions, '--bundle-options'));
    const sources = readSourcesFile(sourcesFile);
    const declared = sources.applicationVersion;
    if (fs.existsSync(outputFile)) {
      throw new Error(`Refusing to overwrite the existing bundle options file ${outputFile}.`);
    }
    // Indexing into an existing database keeps rows from another source tree, because pruning is
    // skipped when the trees do not overlap, so every bundle starts from a new file.
    if (['', '-wal', '-shm', '-journal'].some((suffix) => fs.existsSync(`${dbPath}${suffix}`))) {
      throw new Error(`Refusing to reuse the existing index ${dbPath}; pass a new --db-path.`);
    }
    const packagesDir = path.resolve(sources.packagesLocalDirectory);
    if (!fs.statSync(packagesDir, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`packagesLocalDirectory "${packagesDir}" is not a directory.`);
    }
    // The index records the version an ancestor folder names; fail before a long indexing pass.
    const detected = detectAppVersionFromPackagesDir(packagesDir);
    if (detected !== declared) {
      throw new Error(versionMismatch(`packagesLocalDirectory "${packagesDir}" names`, detected, declared));
    }

    const xrefConnectionString = env.D365_XREF_CONNECTION_STRING?.trim();
    let xrefBackup: string | undefined;
    if (options.importXref) {
      if (!xrefConnectionString) throw new Error('--import-xref needs D365_XREF_CONNECTION_STRING.');
      xrefBackup = options.xrefBackup?.trim() || acquiredXrefBackup(sources);
      // The SQL Server may see the file under another path; when it is visible here too, fail early on a wrong one.
      if (!options.xrefBackup?.trim() && !fs.statSync(xrefBackup, { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`The cross-reference backup "${xrefBackup}" does not exist; pass --xref-backup.`);
      }
    } else if (options.xrefBackup) {
      throw new Error('--xref-backup needs --import-xref.');
    }

    const inMemory = options.inMemory === true;
    console.error(`Indexing ${packagesDir} -> ${dbPath} (force${inMemory ? ', in memory' : ''})`);
    const indexStarted = Date.now();
    let usageRows = 0;
    const { stats, summary } = await runIndexPass(packagesDir, dbPath, true, undefined, {
      inMemory,
      afterIndex: xrefBackup && xrefConnectionString
        ? async (db) => { usageRows = await importStandardXref(db, xrefConnectionString, xrefBackup, xrefDependencies); }
        : undefined,
      // The bundle step strips this from its copy of the file; done here, it costs no disk writes there.
      beforeWrite: (db) => stripBuildOnlyData(db, packagesDir),
    });
    console.error(`Indexed ${summary.totalObjects} objects in ${Math.round((Date.now() - indexStarted) / 1000)} s.`);
    if (stats.errors > 0) {
      console.error(
        `Warning: ${stats.errors} files could not be indexed (${JSON.stringify(stats.errorsByType)}); ` +
          'the capabilities they belong to are declared partial.'
      );
    }
    const db = openDb(dbPath);
    let recorded: string | null;
    let capabilities: CapabilityInventory;
    try {
      recorded = getMeta(db, META_KEYS.appVersion);
      capabilities = computeCapabilityInventory(db, stats.errorsByType);
    } finally {
      db.close();
    }
    if (recorded !== declared) {
      throw new Error(versionMismatch(`The index at "${dbPath}" records`, recorded, declared));
    }

    const bundleOptions = createBundleOptions(sources, capabilities, options.releaseId?.trim() || undefined);
    checkBundleOptions(bundleOptions);
    fs.mkdirSync(path.dirname(outputFile), { recursive: true });
    fs.writeFileSync(outputFile, `${JSON.stringify(bundleOptions, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    console.log(
      JSON.stringify({
        applicationVersion: declared,
        objects: summary.totalObjects,
        ...(options.importXref ? { usageRows } : {}),
        releaseId: bundleOptions.releaseId,
        bundleOptionsFile: outputFile,
      })
    );
    return 0;
  } catch (err) {
    console.error(`prepare-bundle failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
