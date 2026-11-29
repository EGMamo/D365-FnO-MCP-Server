import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  RollbackHoldError,
  ARTIFACT_DATABASE_FILE,
  ARTIFACT_VALIDATION_FILE,
  ArtifactProvenanceSchema,
  canonicalJson,
  type ArtifactCompatibilityPolicy,
  type ArtifactProvenance,
  type CapabilityInventory,
} from '../src/indexer/artifactContract.js';
import {
  artifactBundleDirectory,
  createArtifactBundle,
  stageAndActivateArtifactBundle,
  stageAndActivateArtifactBundleAsync,
  validateArtifactBundle,
  validateArtifactBundleAsync,
} from '../src/indexer/artifactBundle.js';
import {
  promoteArtifactBundle,
  readArtifactPointers,
  rollbackArtifactBundle,
  clearArtifactRollbackHold,
} from '../src/indexer/artifactPointers.js';
import {
  INDEX_SCHEMA_VERSION,
  META_KEYS,
  openDb,
  openDbReadOnly,
  setMeta,
  upsertObject,
} from '../src/indexer/db.js';
import { prepareArtifactBackedIndex } from '../src/server/artifactStartup.js';
import { DEFAULT_REQUIRED_CAPABILITIES } from '../src/indexer/capabilityCoverage.js';

const FIRST_TIME = '2026-10-03T10:00:00.000Z';
const SECOND_TIME = '2026-10-03T11:00:00.000Z';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_C = 'c'.repeat(64);
const HASH_D = 'd'.repeat(64);

let root: string;
let sourceDatabase: string;

const provenance: ArtifactProvenance = {
  packagesLocalDirectory: {
    sourceId: 'packages-local-directory',
    version: '10.0.2500.1',
    acquiredAt: FIRST_TIME,
    sha256: HASH_A,
    bytes: 1000,
  },
  vsixAssets: [
    {
      sourceId: 'unified-developer-experience-tools-vsix',
      version: '10.0.2500.1',
      acquiredAt: FIRST_TIME,
      sha256: HASH_B,
      bytes: 2000,
    },
  ],
  dbrefx: {
    sourceId: 'dbrefx-xref',
    version: '10.0.2500.1',
    acquiredAt: FIRST_TIME,
    sha256: HASH_D,
    bytes: 4000,
  },
  optionalInputs: [],
};

const capabilities: CapabilityInventory = {
  codeMetadata: { completeness: 'complete', itemCount: 1 },
  dataModelMetadata: { completeness: 'complete', itemCount: 1 },
  uiFormPatterns: { completeness: 'complete', itemCount: 0 },
  workflowServiceMetadata: { completeness: 'complete', itemCount: 0 },
  reportingAnalytics: { completeness: 'partial', itemCount: 0 },
  labelsResources: { completeness: 'complete', itemCount: 0 },
  extensions: { completeness: 'complete', itemCount: 0 },
  reports: { completeness: 'partial', itemCount: 0 },
  securityGraphs: { completeness: 'complete', itemCount: 0 },
};

const policy: ArtifactCompatibilityPolicy = {
  serverVersion: '0.1.0',
  minimumIndexSchemaVersion: INDEX_SCHEMA_VERSION,
  maximumIndexSchemaVersion: INDEX_SCHEMA_VERSION,
  requiredCapabilities: ['codeMetadata', 'dataModelMetadata', 'securityGraphs'],
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-artifact-contract-'));
  sourceDatabase = path.join(root, 'source.db');
  const database = openDb(sourceDatabase);
  upsertObject(database, {
    type: 'Class',
    name: 'ArtifactContractFixture',
    package: 'ApplicationSuite',
    model: 'ApplicationSuite',
    file_path: path.join(root, 'PackagesLocalDirectory', 'ApplicationSuite', 'Artifact.xml'),
    raw_xml: '<AxClass><Name>ArtifactContractFixture</Name></AxClass>',
    file_mtime: 1,
  });
  setMeta(database, META_KEYS.builtAt, FIRST_TIME);
  setMeta(database, META_KEYS.serverVersion, '0.1.0');
  setMeta(database, META_KEYS.appVersion, '10.0.2500.1');
  setMeta(database, META_KEYS.appVersionSource, 'configured');
  setMeta(database, META_KEYS.schemaVersion, String(INDEX_SCHEMA_VERSION));
  setMeta(database, META_KEYS.storeRawXml, '1');
  database.close();
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function createBundle(createdAt = FIRST_TIME, inventory = capabilities) {
  return createArtifactBundle(sourceDatabase, root, {
    applicationVersion: '10.0.2500.1',
    sdkVersion: '10.0.2500.1',
    releaseId: 'service-update-2500',
    generatorVersion: '0.1.0',
    minimumServerVersion: '0.1.0',
    maximumServerVersion: '0.1.99',
    requiredCapabilities: ['codeMetadata', 'dataModelMetadata', 'securityGraphs'],
    capabilities: inventory,
    provenance,
    createdAt,
    relativePathsRoot: root,
    integrityCheck: true,
  });
}

describe('Azure artifact contract', () => {
  it('canonicalizes object keys by Unicode code point order', () => {
    expect(canonicalJson({ é: 1, e: 2, a: 3, _: 4, A: 5, 0: 6 })).toBe(
      '{"0":6,"A":5,"_":4,"a":3,"e":2,"é":1}\n'
    );
  });

  it('requires one or two version-applicable VSIX assets', () => {
    expect(ArtifactProvenanceSchema.safeParse(provenance).success).toBe(true);
    expect(ArtifactProvenanceSchema.safeParse({
      ...provenance,
      vsixAssets: [],
    }).success).toBe(false);
    expect(ArtifactProvenanceSchema.safeParse({
      ...provenance,
      vsixAssets: [
        ...provenance.vsixAssets,
        {
          sourceId: 'legacy-finops-tools-vsix',
          version: '10.0.2500.1',
          acquiredAt: FIRST_TIME,
          sha256: HASH_C,
          bytes: 3000,
        },
        {
          sourceId: 'unexpected-third-vsix',
          version: '1.0.0.0',
          acquiredAt: FIRST_TIME,
          sha256: HASH_D,
          bytes: 4000,
        },
      ],
    }).success).toBe(false);
  });

  it('creates, validates, stages, and atomically activates a complete immutable bundle', () => {
    const bundle = createBundle();
    const target = path.join(root, 'runtime', 'active.db');

    const activated = stageAndActivateArtifactBundle(bundle.directory, target, policy);

    expect(activated.manifest.bundleId).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(activated.manifest.index.stats.objects).toBe(1);
    expect(fs.existsSync(target)).toBe(true);
    expect(fs.readFileSync(target).equals(
      fs.readFileSync(path.join(bundle.directory, ARTIFACT_DATABASE_FILE))
    )).toBe(true);
    const readOnly = openDbReadOnly(target);
    try {
      expect(() => readOnly.exec('DELETE FROM ax_objects')).toThrow();
    } finally {
      readOnly.close();
    }
  });

  it('records the outcome of every validation check it ran', () => {
    const bundle = createBundle();

    expect(bundle.validationReport.status).toBe('passed');
    expect(bundle.validationReport.checks.map((check) => [check.id, check.status, check.detail])).toEqual([
      ['sqlite-integrity', 'passed', 'PRAGMA integrity_check=ok; 1 objects match the source index.'],
      ['index-metadata', 'passed', `Application 10.0.2500.1, schema ${INDEX_SCHEMA_VERSION}, built ${FIRST_TIME}.`],
      ['source-provenance', 'passed', '3 sources with SHA-256 and size recorded.'],
      ['capability-inventory', 'passed', '3 required capabilities complete.'],
    ]);
  });

  it('refuses to build a bundle when a validation check fails', () => {
    expect(() =>
      createBundle(FIRST_TIME, { ...capabilities, securityGraphs: { completeness: 'partial', itemCount: 0 } })
    ).toThrow(/capability-inventory: Required capabilities are not complete: securityGraphs/);
    expect(() => createBundle('2026-10-03T09:00:00.000Z')).toThrow(
      /source-provenance: Source packages-local-directory was acquired after the bundle creation time/
    );
    expect(fs.readdirSync(path.join(root, 'bundles'))).toEqual([]);
  });

  it('rejects a database whose bytes no longer match the immutable manifest', () => {
    const bundle = createBundle();
    fs.appendFileSync(path.join(bundle.directory, ARTIFACT_DATABASE_FILE), 'corrupt');

    expect(() => validateArtifactBundle(bundle.directory, policy)).toThrow(/size or SHA-256/);
  });

  /** Counts event-loop timer turns while `work` runs; 0 means it blocked the loop throughout. */
  async function timerTurnsDuring<T>(work: () => Promise<T>): Promise<{ value: T; turns: number }> {
    let turns = 0;
    const ticker = setInterval(() => {
      turns += 1;
    }, 1);
    try {
      const value = await work();
      return { value, turns };
    } finally {
      clearInterval(ticker);
    }
  }

  it('validates and activates a bundle without blocking the event loop, so probes keep answering', async () => {
    const bundle = createBundle();
    const databaseFile = path.join(bundle.directory, ARTIFACT_DATABASE_FILE);

    // The synchronous validator holds the loop for its whole run: no timer can fire.
    const blocking = await timerTurnsDuring(async () => validateArtifactBundle(bundle.directory, policy));
    expect(blocking.turns).toBe(0);

    const validated = await timerTurnsDuring(() => validateArtifactBundleAsync(bundle.directory, policy));
    expect(validated.turns).toBeGreaterThan(0);
    expect(validated.value.manifest).toEqual(bundle.manifest);

    // The worker's reads of the database reach the same verdict as the in-process ones.
    const target = path.join(root, 'runtime', 'active.db');
    const activated = await timerTurnsDuring(() => stageAndActivateArtifactBundleAsync(bundle.directory, target, policy));
    expect(activated.turns).toBeGreaterThan(0);
    expect(fs.readFileSync(target).equals(fs.readFileSync(databaseFile))).toBe(true);
    expect(fs.readdirSync(path.dirname(target)).sort()).toEqual(['active.db']);
  });

  it('rejects a tampered bundle asynchronously, as the synchronous validator does', async () => {
    const bundle = createBundle();
    const databaseFile = path.join(bundle.directory, ARTIFACT_DATABASE_FILE);
    // Same size, different bytes: only the streamed hash can tell.
    const bytes = fs.readFileSync(databaseFile);
    bytes[bytes.length - 1] ^= 0xff;
    fs.writeFileSync(databaseFile, bytes);
    await expect(validateArtifactBundleAsync(bundle.directory, policy)).rejects.toThrow(
      /database size or SHA-256 does not match/
    );

    fs.appendFileSync(databaseFile, 'corrupt');
    await expect(validateArtifactBundleAsync(bundle.directory, policy)).rejects.toThrow(/size or SHA-256/);
  });

  it('rejects a manifest whose content no longer matches its bundle identity', () => {
    const bundle = createBundle();
    const manifestFile = path.join(bundle.directory, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as {
      d365: { releaseId: string };
    };
    manifest.d365.releaseId = 'tampered-release';
    fs.writeFileSync(manifestFile, `${JSON.stringify(manifest)}\n`);

    expect(() => validateArtifactBundle(bundle.directory, policy)).toThrow(/identity mismatch/);
  });

  it('treats creating the same content-addressed bundle as idempotent', () => {
    const first = createBundle();
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('Windows directory collision'), { code: 'EPERM' });
    });
    const second = createBundle();

    expect(second.manifest.bundleId).toBe(first.manifest.bundleId);
    expect(second.directory).toBe(first.directory);
  });

  it('does not hide EPERM when the destination bundle does not exist', () => {
    vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      throw Object.assign(new Error('Access denied'), { code: 'EPERM' });
    });

    expect(() => createBundle()).toThrow(/Access denied/);
  });

  it('rejects incomplete and server-incompatible bundles', () => {
    const bundle = createBundle();
    const report = path.join(bundle.directory, ARTIFACT_VALIDATION_FILE);
    const saved = fs.readFileSync(report);
    fs.rmSync(report);
    expect(() => validateArtifactBundle(bundle.directory, policy)).toThrow();
    fs.writeFileSync(report, saved);

    expect(() =>
      validateArtifactBundle(bundle.directory, { ...policy, serverVersion: '0.2.0' })
    ).toThrow(/outside the bundle compatibility range/);
  });

  it('fails closed when the API requires a capability the bundle does not completely provide', () => {
    const bundle = createBundle();

    expect(() =>
      validateArtifactBundle(bundle.directory, {
        ...policy,
        requiredCapabilities: [...policy.requiredCapabilities, 'reports'],
      })
    ).toThrow(/reports is not complete/);
  });

  it('promotes only validated bundles, rejects stale revisions, and rolls back by pointer swap', () => {
    const first = createBundle(FIRST_TIME);
    const second = createBundle(SECOND_TIME);

    const revisionOne = promoteArtifactBundle(root, first.manifest.bundleId, 0, policy, FIRST_TIME);
    const revisionTwo = promoteArtifactBundle(root, second.manifest.bundleId, 1, policy, SECOND_TIME);

    expect(revisionOne.active?.bundleId).toBe(first.manifest.bundleId);
    expect(revisionTwo.active?.bundleId).toBe(second.manifest.bundleId);
    expect(revisionTwo.previous?.bundleId).toBe(first.manifest.bundleId);
    expect(() => promoteArtifactBundle(root, first.manifest.bundleId, 1, policy)).toThrow(
      /revision changed/
    );

    const rolledBack = rollbackArtifactBundle(root, 2, policy, '2026-10-03T12:00:00.000Z');
    expect(rolledBack.revision).toBe(3);
    expect(rolledBack.active?.bundleId).toBe(first.manifest.bundleId);
    expect(rolledBack.previous?.bundleId).toBe(second.manifest.bundleId);
    expect(readArtifactPointers(root)).toEqual(rolledBack);
  });

  it('keeps a rollback in place against unattended promotion until an intentional promote or a clear', () => {
    const first = createBundle(FIRST_TIME);
    const second = createBundle(SECOND_TIME);
    const third = createBundle('2026-10-03T12:00:00.000Z');
    const fourth = createBundle('2026-10-03T13:00:00.000Z');
    promoteArtifactBundle(root, first.manifest.bundleId, 0, policy, FIRST_TIME);
    promoteArtifactBundle(root, second.manifest.bundleId, 1, policy, SECOND_TIME);
    const rolledBack = rollbackArtifactBundle(root, 2, policy, '2026-10-03T12:30:00.000Z');
    expect(rolledBack.rollbackHold?.supersededBundleId).toBe(second.manifest.bundleId);

    // The nightly run: refused, pointers untouched.
    expect(() => promoteArtifactBundle(root, third.manifest.bundleId, 3, policy)).toThrow(RollbackHoldError);
    expect(readArtifactPointers(root)).toEqual(rolledBack);

    // An intentional promotion replaces the rolled-back bundle and ends the hold.
    const promoted = promoteArtifactBundle(root, third.manifest.bundleId, 3, policy, undefined, {
      intentional: true,
    });
    expect(promoted.active?.bundleId).toBe(third.manifest.bundleId);
    expect(promoted.rollbackHold).toBeUndefined();
    expect(promoteArtifactBundle(root, fourth.manifest.bundleId, 4, policy).active?.bundleId).toBe(
      fourth.manifest.bundleId
    );
  });

  it('clears a rollback hold explicitly, rejecting a stale revision', () => {
    const first = createBundle(FIRST_TIME);
    const second = createBundle(SECOND_TIME);
    const third = createBundle('2026-10-03T12:00:00.000Z');
    promoteArtifactBundle(root, first.manifest.bundleId, 0, policy, FIRST_TIME);
    promoteArtifactBundle(root, second.manifest.bundleId, 1, policy, SECOND_TIME);
    rollbackArtifactBundle(root, 2, policy);

    expect(() => clearArtifactRollbackHold(root, 2)).toThrow(/expected 2, current 3/);
    const cleared = clearArtifactRollbackHold(root, 3);
    expect(cleared.revision).toBe(4);
    expect(cleared.rollbackHold).toBeUndefined();
    expect(cleared.active?.bundleId).toBe(first.manifest.bundleId);
    expect(clearArtifactRollbackHold(root, 4).revision).toBe(4);
    expect(promoteArtifactBundle(root, third.manifest.bundleId, 4, policy).active?.bundleId).toBe(
      third.manifest.bundleId
    );
  });

  it('never points active at an unknown bundle', () => {
    expect(() => promoteArtifactBundle(root, `sha256:${'e'.repeat(64)}`, 0, policy)).toThrow();
    expect(readArtifactPointers(root).active).toBeNull();
  });

  it('refuses a promotion while a live pointer lock is held', () => {
    const bundle = createBundle(FIRST_TIME);
    const lock = path.join(root, '.deployment-pointers.json.lock');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    expect(() => promoteArtifactBundle(root, bundle.manifest.bundleId, 0, policy, FIRST_TIME)).toThrow(
      /already in progress/
    );
    expect(readArtifactPointers(root).active).toBeNull();
  });

  it('takes over a pointer lock left by a crashed process and promotes normally', () => {
    const bundle = createBundle(FIRST_TIME);
    const lock = path.join(root, '.deployment-pointers.json.lock');
    // A dead pid, recorded long ago: the crash of a previous promotion.
    fs.writeFileSync(lock, JSON.stringify({ pid: 2_147_483_647, createdAt: Date.now() - 20 * 60 * 1000 }));
    const promoted = promoteArtifactBundle(root, bundle.manifest.bundleId, 0, policy, FIRST_TIME);
    expect(promoted.revision).toBe(1);
    expect(promoted.active?.bundleId).toBe(bundle.manifest.bundleId);
    // The lock is released again after the promotion.
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('makes hosted startup require an active pointer and the configured complete capabilities', async () => {
    const target = path.join(root, 'runtime', 'active.db');
    const startup = {
      storePath: root,
      indexDbPath: target,
      serverVersion: '0.1.0',
      indexSchemaVersion: INDEX_SCHEMA_VERSION,
    };
    await expect(prepareArtifactBackedIndex(startup)).rejects.toThrow(/no active validated bundle/);

    const unlabelled: CapabilityInventory = {
      ...capabilities,
      labelsResources: { completeness: 'partial', itemCount: 0 },
    };
    const partialBundle = createBundle(FIRST_TIME, unlabelled);
    promoteArtifactBundle(root, partialBundle.manifest.bundleId, 0, policy, FIRST_TIME);
    await expect(prepareArtifactBackedIndex({ ...startup, requiredCapabilities: ['labelsResources'] })).rejects.toThrow(
      /labelsResources is not complete/
    );
    expect(fs.existsSync(target)).toBe(false);

    const bundle = createBundle(SECOND_TIME);
    promoteArtifactBundle(root, bundle.manifest.bundleId, 1, policy, SECOND_TIME);
    await expect(
      prepareArtifactBackedIndex({ ...startup, requiredCapabilities: [...DEFAULT_REQUIRED_CAPABILITIES, 'reports'] })
    ).rejects.toThrow(/reports is not complete/);
    expect(fs.existsSync(target)).toBe(false);

    // By default only what the indexer covers completely is required, which is nothing yet.
    const prepared = await prepareArtifactBackedIndex(startup);
    expect(prepared.bundle.manifest.bundleId).toBe(bundle.manifest.bundleId);
    expect(prepared.pointerRevision).toBe(2);
    expect(fs.existsSync(target)).toBe(true);
  });

  it('uses the bundle ID as the immutable directory name', () => {
    const bundle = createBundle();
    expect(bundle.directory).toBe(artifactBundleDirectory(root, bundle.manifest.bundleId));
    expect(path.basename(bundle.directory)).toBe(bundle.manifest.bundleId.slice('sha256:'.length));
  });
});
