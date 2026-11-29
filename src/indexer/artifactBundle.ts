import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { activateIndexFile, activateIndexFileAsync } from './indexActivation.js';
import { snapshotIndex } from './indexSnapshot.js';
import {
  ARTIFACT_CONTRACT_NAME,
  ARTIFACT_CONTRACT_VERSION,
  ARTIFACT_DATABASE_FILE,
  ARTIFACT_MANIFEST_FILE,
  ARTIFACT_VALIDATION_FILE,
  type ArtifactCompatibilityPolicy,
  type ArtifactManifest,
  type ArtifactProvenance,
  type ArtifactValidationReport,
  type CapabilityInventory,
  ArtifactProvenanceSchema,
  CapabilityInventorySchema,
  assertArtifactCompatible,
  canonicalJson,
  computeBundleId,
  parseArtifactManifest,
  parseValidationReport,
  sha256File,
  sha256FileAsync,
} from './artifactContract.js';
import { getMeta, META_KEYS } from './db.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');

export interface CreateArtifactBundleOptions {
  applicationVersion: string;
  sdkVersion: string;
  releaseId: string;
  generatorVersion: string;
  minimumServerVersion: string;
  maximumServerVersion: string;
  requiredCapabilities: ArtifactManifest['compatibility']['requiredCapabilities'];
  capabilities: CapabilityInventory;
  provenance: ArtifactProvenance;
  createdAt?: string;
  relativePathsRoot?: string;
  integrityCheck?: boolean;
}

export interface ValidatedArtifactBundle {
  directory: string;
  manifest: ArtifactManifest;
  validationReport: ArtifactValidationReport;
}

function readJson(file: string): unknown {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
}

function writeCanonicalJson(file: string, value: unknown): void {
  fs.writeFileSync(file, canonicalJson(value), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
}

function isExistingDirectoryCollision(error: unknown, destination: string): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(code ?? '')) return false;
  try {
    return fs.lstatSync(destination).isDirectory();
  } catch {
    return false;
  }
}

export function publishStagedArtifactDirectory(staging: string, destination: string): void {
  try {
    fs.renameSync(staging, destination);
  } catch (error) {
    if (!isExistingDirectoryCollision(error, destination)) throw error;
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function assertIsoDate(value: string, label: string): void {
  if (!Number.isFinite(Date.parse(value))) throw new Error(`${label} must be an ISO timestamp.`);
}

/** What bundle validation reads from the bundled SQLite database. */
interface BundledDatabaseFacts {
  quickCheck: string;
  objectCount: number;
  schemaVersion: number;
  applicationVersion: string | null;
}

function readBundledDatabaseFacts(file: string): BundledDatabaseFacts {
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    const quickCheck = Object.values(
      database.prepare('PRAGMA quick_check').get() as Record<string, string>
    )[0];
    const objectCount = Number(
      (database.prepare('SELECT COUNT(*) AS count FROM ax_objects').get() as { count: number | bigint })
        .count
    );
    return {
      quickCheck,
      objectCount,
      schemaVersion: Number(getMeta(database, META_KEYS.schemaVersion)),
      applicationVersion: getMeta(database, META_KEYS.appVersion),
    };
  } finally {
    database.close();
  }
}

/**
 * The same reads as `readBundledDatabaseFacts`, in a worker thread. `PRAGMA quick_check` reads every
 * page of a multi-GB database and node:sqlite only runs synchronously, so on the main thread it would
 * stop the HTTP server from answering `/live` and `/health` while a replica starts. The worker is
 * evaluated from a string so it starts the same way from TypeScript source and from `dist`.
 */
const DATABASE_FACTS_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const database = new DatabaseSync(workerData.file, { readOnly: true });
const meta = (key) => {
  const row = database.prepare('SELECT value FROM ax_meta WHERE key = ?').get(key);
  return row ? row.value : null;
};
try {
  parentPort.postMessage({
    quickCheck: Object.values(database.prepare('PRAGMA quick_check').get())[0],
    objectCount: Number(database.prepare('SELECT COUNT(*) AS count FROM ax_objects').get().count),
    schemaVersion: Number(meta(workerData.schemaVersionKey)),
    applicationVersion: meta(workerData.appVersionKey),
  });
} finally {
  database.close();
}
`;

function readBundledDatabaseFactsInWorker(file: string): Promise<BundledDatabaseFacts> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(DATABASE_FACTS_WORKER, {
      eval: true,
      workerData: { file, schemaVersionKey: META_KEYS.schemaVersion, appVersionKey: META_KEYS.appVersion },
      // node:sqlite is experimental on some supported Node versions; its warning belongs to the parent once.
      execArgv: [...process.execArgv, '--no-warnings=ExperimentalWarning'],
    });
    let facts: BundledDatabaseFacts | null = null;
    worker.once('message', (message: BundledDatabaseFacts) => {
      facts = message;
    });
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (facts) resolve(facts);
      else reject(new Error(`Bundled database inspection worker exited with code ${code} before reporting.`));
    });
  });
}

function assertBundledDatabaseFacts(facts: BundledDatabaseFacts, manifest: ArtifactManifest): void {
  if (facts.quickCheck !== 'ok') throw new Error(`Bundled SQLite quick_check reported: ${facts.quickCheck}`);
  if (facts.objectCount !== manifest.index.stats.objects) {
    throw new Error(
      `Bundled index object count ${facts.objectCount} does not match manifest count ${manifest.index.stats.objects}.`
    );
  }
  if (facts.schemaVersion !== manifest.index.schemaVersion) {
    throw new Error(
      `Bundled index schema ${facts.schemaVersion} does not match manifest schema ${manifest.index.schemaVersion}.`
    );
  }
  if (facts.applicationVersion !== manifest.d365.applicationVersion) {
    throw new Error(
      `Bundled index application version ${facts.applicationVersion ?? '<missing>'} does not match ` +
        `manifest version ${manifest.d365.applicationVersion}.`
    );
  }
}

interface BundleValidationCheck {
  id: string;
  run: () => string;
}

function failureDetail(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.length > 1000 ? `${message.slice(0, 997)}...` : message || 'failed';
}

/** Runs every check, records its outcome, and never reports a check it did not run. */
function runBundleValidationChecks(
  generatedAt: string,
  checks: readonly BundleValidationCheck[]
): ArtifactValidationReport {
  const results = checks.map((check): ArtifactValidationReport['checks'][number] => {
    try {
      return { id: check.id, status: 'passed', detail: failureDetail(check.run()) };
    } catch (error) {
      return { id: check.id, status: 'failed', detail: failureDetail(error) };
    }
  });
  return parseValidationReport({
    contract: ARTIFACT_CONTRACT_NAME,
    contractVersion: ARTIFACT_CONTRACT_VERSION,
    generatedAt,
    status: results.every((result) => result.status === 'passed') ? 'passed' : 'rejected',
    checks: results,
  });
}

function inspectSqliteIntegrity(
  file: string,
  pragma: 'integrity_check' | 'quick_check',
  expectedObjects: number
): string {
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    const verdict = Object.values(database.prepare(`PRAGMA ${pragma}`).get() as Record<string, string>)[0];
    if (verdict !== 'ok') throw new Error(`SQLite ${pragma} reported: ${verdict}`);
    const objects = Number(
      (database.prepare('SELECT COUNT(*) AS count FROM ax_objects').get() as { count: number | bigint }).count
    );
    if (objects !== expectedObjects) {
      throw new Error(`Bundled index has ${objects} objects but the source reported ${expectedObjects}.`);
    }
    return verdict;
  } finally {
    database.close();
  }
}

export function artifactBundleDirectory(storeRoot: string, bundleId: string): string {
  if (!/^sha256:[a-f0-9]{64}$/.test(bundleId)) throw new Error(`Invalid artifact bundle ID: ${bundleId}`);
  return path.join(path.resolve(storeRoot), 'bundles', bundleId.slice('sha256:'.length));
}

export function createArtifactBundle(
  sourceDatabase: string,
  storeRoot: string,
  options: CreateArtifactBundleOptions
): ValidatedArtifactBundle {
  const now = options.createdAt ?? new Date().toISOString();
  assertIsoDate(now, 'createdAt');
  const bundlesRoot = path.join(path.resolve(storeRoot), 'bundles');
  fs.mkdirSync(bundlesRoot, { recursive: true });
  const staging = fs.mkdtempSync(path.join(bundlesRoot, '.building-'));
  try {
    const databaseFile = path.join(staging, ARTIFACT_DATABASE_FILE);
    const snapshot = snapshotIndex(sourceDatabase, databaseFile, {
      relativePathsRoot: options.relativePathsRoot,
      integrityCheck: options.integrityCheck,
      verify: false,
    });
    const integrityPragma = options.integrityCheck ? 'integrity_check' : 'quick_check';
    const report = runBundleValidationChecks(now, [
      {
        id: 'sqlite-integrity',
        run: () => {
          const verdict = inspectSqliteIntegrity(databaseFile, integrityPragma, snapshot.stats.objects);
          return `PRAGMA ${integrityPragma}=${verdict}; ${snapshot.stats.objects} objects match the source index.`;
        },
      },
      {
        id: 'index-metadata',
        run: () => {
          if (!snapshot.applicationVersion) {
            throw new Error('The source index does not record an authoritative D365 application version.');
          }
          if (snapshot.applicationVersion !== options.applicationVersion) {
            throw new Error(
              `Requested application version ${options.applicationVersion} does not match index metadata ` +
                `${snapshot.applicationVersion}.`
            );
          }
          if (snapshot.schemaVersion === null) {
            throw new Error('The source index does not record a valid index schema version.');
          }
          assertIsoDate(snapshot.builtAt, 'Index builtAt');
          return `Application ${snapshot.applicationVersion}, schema ${snapshot.schemaVersion}, built ${snapshot.builtAt}.`;
        },
      },
      {
        id: 'source-provenance',
        run: () => {
          const provenance = ArtifactProvenanceSchema.parse(options.provenance);
          const sources = [
            provenance.packagesLocalDirectory,
            ...provenance.vsixAssets,
            provenance.dbrefx,
            ...provenance.optionalInputs,
          ];
          const future = sources.find((source) => Date.parse(source.acquiredAt) > Date.parse(now));
          if (future) throw new Error(`Source ${future.sourceId} was acquired after the bundle creation time.`);
          return `${sources.length} sources with SHA-256 and size recorded.`;
        },
      },
      {
        id: 'capability-inventory',
        run: () => {
          const inventory = CapabilityInventorySchema.parse(options.capabilities);
          const incomplete = options.requiredCapabilities.filter(
            (capability) => inventory[capability].completeness !== 'complete'
          );
          if (incomplete.length > 0) {
            throw new Error(`Required capabilities are not complete: ${incomplete.join(', ')}.`);
          }
          return `${options.requiredCapabilities.length} required capabilities complete.`;
        },
      },
    ]);
    if (report.status !== 'passed') {
      const failures = report.checks
        .filter((check) => check.status === 'failed')
        .map((check) => `${check.id}: ${check.detail ?? 'failed'}`);
      throw new Error(`Artifact validation failed. ${failures.join(' ')}`);
    }
    // The schema version was checked above; narrow it for the manifest.
    const schemaVersion = snapshot.schemaVersion as number;
    const reportFile = path.join(staging, ARTIFACT_VALIDATION_FILE);
    writeCanonicalJson(reportFile, report);

    const manifestWithoutId: Omit<ArtifactManifest, 'bundleId'> = {
      contract: ARTIFACT_CONTRACT_NAME,
      contractVersion: ARTIFACT_CONTRACT_VERSION,
      lifecycleState: 'validated',
      createdAt: now,
      builtAt: snapshot.builtAt,
      publishedAt: now,
      d365: {
        applicationVersion: options.applicationVersion,
        sdkVersion: options.sdkVersion,
        releaseId: options.releaseId,
      },
      generator: { name: 'd365-fno-mcp-server', version: options.generatorVersion },
      index: {
        schemaVersion: schemaVersion,
        file: ARTIFACT_DATABASE_FILE,
        bytes: fs.statSync(databaseFile).size,
        sha256: sha256File(databaseFile),
        stats: snapshot.stats,
        xrefImportedAt: snapshot.xrefImportedAt,
      },
      validationReport: {
        file: ARTIFACT_VALIDATION_FILE,
        bytes: fs.statSync(reportFile).size,
        sha256: sha256File(reportFile),
      },
      provenance: options.provenance,
      capabilities: options.capabilities,
      compatibility: {
        minimumServerVersion: options.minimumServerVersion,
        maximumServerVersion: options.maximumServerVersion,
        indexSchemaVersion: schemaVersion,
        requiredCapabilities: options.requiredCapabilities,
      },
    };
    const manifest: ArtifactManifest = {
      ...manifestWithoutId,
      bundleId: computeBundleId(manifestWithoutId),
    };
    const checkedManifest = parseArtifactManifest(manifest);
    parseValidationReport(report);
    assertArtifactCompatible(checkedManifest, {
      serverVersion: options.generatorVersion,
      minimumIndexSchemaVersion: schemaVersion,
      maximumIndexSchemaVersion: schemaVersion,
      requiredCapabilities: options.requiredCapabilities,
    });
    const manifestFile = path.join(staging, ARTIFACT_MANIFEST_FILE);
    writeCanonicalJson(manifestFile, checkedManifest);

    const finalDirectory = artifactBundleDirectory(storeRoot, checkedManifest.bundleId);
    publishStagedArtifactDirectory(staging, finalDirectory);
    return validateArtifactBundle(finalDirectory, {
      serverVersion: options.generatorVersion,
      minimumIndexSchemaVersion: schemaVersion,
      maximumIndexSchemaVersion: schemaVersion,
      requiredCapabilities: options.requiredCapabilities,
    });
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

interface BundleFiles {
  directory: string;
  manifest: ArtifactManifest;
  validationReport: ArtifactValidationReport;
  databaseFile: string;
  reportFile: string;
}

/** The cheap checks: files present, manifest identity and compatibility, passing report. */
function readBundleFiles(directory: string, policy: ArtifactCompatibilityPolicy): BundleFiles {
  const resolved = path.resolve(directory);
  const manifestFile = path.join(resolved, ARTIFACT_MANIFEST_FILE);
  const reportFile = path.join(resolved, ARTIFACT_VALIDATION_FILE);
  const databaseFile = path.join(resolved, ARTIFACT_DATABASE_FILE);
  for (const required of [manifestFile, reportFile, databaseFile]) {
    if (!fs.statSync(required).isFile()) throw new Error(`Required artifact file is not a file: ${required}`);
  }

  const manifest = parseArtifactManifest(readJson(manifestFile));
  const expectedDirectory = manifest.bundleId.slice('sha256:'.length);
  if (path.basename(resolved) !== expectedDirectory) {
    throw new Error(`Artifact directory must be named ${expectedDirectory}.`);
  }
  assertArtifactCompatible(manifest, policy);
  const validationReport = parseValidationReport(readJson(reportFile));
  if (validationReport.status !== 'passed') throw new Error('Artifact validation report is not passing.');
  return { directory: resolved, manifest, validationReport, databaseFile, reportFile };
}

function assertFileMatches(
  label: string,
  bytes: number,
  sha256: string,
  expected: { bytes: number; sha256: string }
): void {
  if (bytes !== expected.bytes || sha256 !== expected.sha256) {
    throw new Error(`Artifact ${label} size or SHA-256 does not match the manifest.`);
  }
}

export function validateArtifactBundle(
  directory: string,
  policy: ArtifactCompatibilityPolicy
): ValidatedArtifactBundle {
  const files = readBundleFiles(directory, policy);
  const { manifest } = files;
  assertFileMatches('database', fs.statSync(files.databaseFile).size, sha256File(files.databaseFile), manifest.index);
  assertFileMatches(
    'validation report',
    fs.statSync(files.reportFile).size,
    sha256File(files.reportFile),
    manifest.validationReport
  );
  assertBundledDatabaseFacts(readBundledDatabaseFacts(files.databaseFile), manifest);
  return { directory: files.directory, manifest, validationReport: files.validationReport };
}

/**
 * The same checks as `validateArtifactBundle`, without blocking the event loop: files are hashed as
 * streams and the SQLite inspection runs in a worker thread. A serving process validates through this,
 * so its liveness and readiness probes keep answering while a multi-GB bundle is checked.
 */
export async function validateArtifactBundleAsync(
  directory: string,
  policy: ArtifactCompatibilityPolicy,
  signal?: AbortSignal
): Promise<ValidatedArtifactBundle> {
  const files = readBundleFiles(directory, policy);
  const { manifest } = files;
  const databaseBytes = (await fs.promises.stat(files.databaseFile)).size;
  // A size mismatch is cheaper to report than a multi-GB hash.
  if (databaseBytes !== manifest.index.bytes) assertFileMatches('database', databaseBytes, '', manifest.index);
  assertFileMatches('database', databaseBytes, await sha256FileAsync(files.databaseFile, signal), manifest.index);
  assertFileMatches(
    'validation report',
    (await fs.promises.stat(files.reportFile)).size,
    await sha256FileAsync(files.reportFile, signal),
    manifest.validationReport
  );
  signal?.throwIfAborted();
  assertBundledDatabaseFacts(await readBundledDatabaseFactsInWorker(files.databaseFile), manifest);
  return { directory: files.directory, manifest, validationReport: files.validationReport };
}

export function stageAndActivateArtifactBundle(
  directory: string,
  targetDatabase: string,
  policy: ArtifactCompatibilityPolicy
): ValidatedArtifactBundle {
  return activateValidatedArtifactBundle(validateArtifactBundle(directory, policy), targetDatabase);
}

export interface ActivateArtifactBundleOptions {
  /**
   * Hard-link the bundle's database into place instead of copying it, so the
   * bundle and the active index share one file on disk. Only for bundles that
   * nothing ever writes to: SQLite names its journal after the path it opened,
   * so a writer through one link would hide its journal from readers of the
   * other. Falls back to a verified copy when the filesystem cannot link.
   */
  link?: boolean;
  /** Runs before the database is copied (never before a link), e.g. to check free space. */
  beforeCopy?: () => void;
}

/** Link errors that mean this filesystem or file cannot be hard-linked, so a copy is needed. */
const LINK_UNSUPPORTED_CODES = new Set(['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EMLINK', 'ENOSYS']);

function tryHardLink(source: string, destination: string): boolean {
  try {
    fs.linkSync(source, destination);
    return true;
  } catch (error) {
    if (LINK_UNSUPPORTED_CODES.has((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

/** How old an activation lock must be before a dead pid can declare it stale. */
const ACTIVATION_LOCK_STALE_AFTER_MS = 60_000;

/**
 * Serializes index activation between processes sharing a host disk (App Service slots): the
 * rename-and-cleanup sequence is not safe when two replicas activate into the same path. A lock
 * whose recorded process is gone is taken over, so a crashed replica cannot block every restart.
 */
function acquireActivationLock(target: string): () => void {
  const lock = `${target}.lock`;
  let descriptor: number;
  try {
    descriptor = fs.openSync(lock, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    let stale = false;
    try {
      const recorded = JSON.parse(fs.readFileSync(lock, 'utf8')) as { pid?: unknown; createdAt?: unknown };
      const pid = typeof recorded.pid === 'number' ? recorded.pid : 0;
      const createdAt = typeof recorded.createdAt === 'number' ? recorded.createdAt : 0;
      if (Date.now() - createdAt >= ACTIVATION_LOCK_STALE_AFTER_MS) {
        try {
          process.kill(pid, 0);
        } catch (check) {
          stale = (check as NodeJS.ErrnoException).code === 'ESRCH';
        }
      }
    } catch {
      // Unreadable lock: never steal what cannot be proven stale.
    }
    if (!stale) throw new Error(`The artifact index ${target} is being activated by another process.`);
    fs.rmSync(lock, { force: true });
    descriptor = fs.openSync(lock, 'wx', 0o600);
  }
  fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), { encoding: 'utf8' });
  return () => {
    try {
      fs.closeSync(descriptor);
    } catch {
      // Already closed.
    }
    fs.rmSync(lock, { force: true });
  };
}

function withActivationLock<T>(target: string, action: () => T): T {
  const release = acquireActivationLock(target);
  try {
    return action();
  } finally {
    release();
  }
}

async function withActivationLockAsync<T>(target: string, action: () => Promise<T>): Promise<T> {
  const release = acquireActivationLock(target);
  try {
    return await action();
  } finally {
    release();
  }
}

function activationCandidate(target: string): string {
  return path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${Date.now()}.candidate`);
}

/**
 * Places an already validated bundle's database next to `targetDatabase`,
 * by hard link when `options.link` allows it or else by a re-verified copy,
 * and atomically activates it.
 */
export function activateValidatedArtifactBundle(
  validated: ValidatedArtifactBundle,
  targetDatabase: string,
  options: ActivateArtifactBundleOptions = {}
): ValidatedArtifactBundle {
  const target = path.resolve(targetDatabase);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const source = path.join(validated.directory, ARTIFACT_DATABASE_FILE);
  const candidate = activationCandidate(target);
  withActivationLock(target, () => {
    try {
      if (options.link && tryHardLink(source, candidate)) {
        // A link shares the bytes validation just hashed, so the multi-GB re-hash is skipped;
        // the size check is a cheap guard against the bundle file being rewritten since.
        if (fs.statSync(candidate).size !== validated.manifest.index.bytes) {
          throw new Error('Artifact database size changed after validation.');
        }
      } else {
        options.beforeCopy?.();
        fs.copyFileSync(source, candidate, fs.constants.COPYFILE_EXCL);
        if (sha256File(candidate) !== validated.manifest.index.sha256) {
          throw new Error('Staged artifact database SHA-256 changed during local copy.');
        }
      }
      activateIndexFile(candidate, target);
    } finally {
      // Also covers rename() leaving the candidate in place when it is already a link to the target.
      fs.rmSync(candidate, { force: true });
    }
  });
  return validated;
}

/**
 * `activateValidatedArtifactBundle` for a serving process: the fallback copy, its re-hash and the
 * fsync before the rename all run off the event loop, so a replica stays live while it activates.
 */
export async function activateValidatedArtifactBundleAsync(
  validated: ValidatedArtifactBundle,
  targetDatabase: string,
  options: ActivateArtifactBundleOptions = {}
): Promise<ValidatedArtifactBundle> {
  const target = path.resolve(targetDatabase);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const source = path.join(validated.directory, ARTIFACT_DATABASE_FILE);
  const candidate = activationCandidate(target);
  await withActivationLockAsync(target, async () => {
    try {
      if (options.link && tryHardLink(source, candidate)) {
        // As in the synchronous path: a link shares the bytes validation just hashed.
        if ((await fs.promises.stat(candidate)).size !== validated.manifest.index.bytes) {
          throw new Error('Artifact database size changed after validation.');
        }
      } else {
        options.beforeCopy?.();
        await fs.promises.copyFile(source, candidate, fs.constants.COPYFILE_EXCL);
        if ((await sha256FileAsync(candidate)) !== validated.manifest.index.sha256) {
          throw new Error('Staged artifact database SHA-256 changed during local copy.');
        }
      }
      await activateIndexFileAsync(candidate, target);
    } finally {
      await fs.promises.rm(candidate, { force: true });
    }
  });
  return validated;
}

/** Validates and activates without blocking the event loop; see `validateArtifactBundleAsync`. */
export async function stageAndActivateArtifactBundleAsync(
  directory: string,
  targetDatabase: string,
  policy: ArtifactCompatibilityPolicy
): Promise<ValidatedArtifactBundle> {
  return activateValidatedArtifactBundleAsync(await validateArtifactBundleAsync(directory, policy), targetDatabase);
}
