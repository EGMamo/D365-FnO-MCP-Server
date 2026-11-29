import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ARTIFACT_CONTRACT_NAME,
  ARTIFACT_CONTRACT_VERSION,
  ARTIFACT_DATABASE_FILE,
  ARTIFACT_MANIFEST_FILE,
  ARTIFACT_POINTERS_FILE,
  ARTIFACT_VALIDATION_FILE,
  type ArtifactCompatibilityPolicy,
  type ArtifactManifest,
  type ArtifactPointers,
  canonicalJson,
  parseArtifactManifest,
  parseArtifactPointers,
  RollbackHoldError,
  sha256File,
  sha256FileAsync,
} from './artifactContract.js';
import {
  artifactBundleDirectory,
  publishStagedArtifactDirectory,
  type ValidatedArtifactBundle,
  validateArtifactBundleAsync,
} from './artifactBundle.js';

const ACQUISITION_LOCK_BLOB = 'locks/acquisition';
const MAX_POINTER_BYTES = 64 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const LEASE_DURATION_SECONDS = 60;
const LEASE_RENEWAL_MILLISECONDS = 40_000;

interface BlobConditions {
  ifMatch?: string;
  ifNoneMatch?: string;
}

interface BlobProperties {
  contentLength?: number;
  etag?: string;
  metadata?: Record<string, string>;
}

interface UploadOptions {
  conditions?: BlobConditions;
  contentType: string;
  metadata?: Record<string, string>;
}

export interface ArtifactBlobObject {
  getProperties(conditions?: BlobConditions, signal?: AbortSignal): Promise<BlobProperties>;
  uploadFile(source: string, options: UploadOptions, signal?: AbortSignal): Promise<void>;
  uploadBuffer(content: Buffer, options: UploadOptions, signal?: AbortSignal): Promise<void>;
  downloadToFile(target: string, conditions?: BlobConditions, signal?: AbortSignal): Promise<void>;
  downloadToBuffer(maxBytes: number, conditions?: BlobConditions, signal?: AbortSignal): Promise<Buffer>;
  deleteIfExists(signal?: AbortSignal): Promise<void>;
  acquireLease(durationSeconds: number, signal?: AbortSignal): Promise<ArtifactBlobLease>;
}

export interface ArtifactBlobLease {
  renew(): Promise<void>;
  release(): Promise<void>;
}

export interface ArtifactBlobContainer {
  getProperties(signal?: AbortSignal): Promise<void>;
  getBlob(name: string): ArtifactBlobObject;
  listBlobNames(prefix: string): AsyncIterable<string>;
}

export interface ArtifactPointerSnapshot {
  pointers: ArtifactPointers;
  etag: string | null;
}

export interface MaterializeArtifactBundleOptions {
  localStoreRoot: string;
  policy: ArtifactCompatibilityPolicy;
  /** Runs after the manifest is read and before any bundle file is downloaded. */
  beforeDownload?: (manifest: ArtifactManifest) => void;
  /** Aborts every Blob call; a caller deadline turns a stalled download into a fast, closed failure. */
  signal?: AbortSignal;
}

function statusCode(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('statusCode' in error)) return undefined;
  const value = (error as { statusCode?: unknown }).statusCode;
  return typeof value === 'number' ? value : undefined;
}

function isConflict(error: unknown): boolean {
  return statusCode(error) === 409 || statusCode(error) === 412;
}

function isNotFound(error: unknown): boolean {
  return statusCode(error) === 404;
}

function requireEtag(etag: string | undefined, label: string): string {
  if (!etag) throw new Error(`${label} did not return an ETag.`);
  return etag;
}

function emptyPointers(now = new Date().toISOString()): ArtifactPointers {
  return {
    contract: ARTIFACT_CONTRACT_NAME,
    contractVersion: ARTIFACT_CONTRACT_VERSION,
    revision: 0,
    updatedAt: now,
    active: null,
    previous: null,
  };
}

function bundlePrefix(bundleId: string): string {
  if (!/^sha256:[a-f0-9]{64}$/.test(bundleId)) throw new Error(`Invalid artifact bundle ID: ${bundleId}`);
  return `bundles/${bundleId.slice('sha256:'.length)}`;
}

function assertExpectedRevision(snapshot: ArtifactPointerSnapshot, expectedRevision: number): void {
  if (snapshot.pointers.revision !== expectedRevision) {
    throw new Error(
      `Artifact pointer revision changed: expected ${expectedRevision}, ` +
        `current ${snapshot.pointers.revision}.`
    );
  }
}

function contentType(file: string): string {
  if (file.endsWith('.json')) return 'application/json';
  return 'application/vnd.sqlite3';
}

export const DEFAULT_RETAIN_RECENT_BUNDLES = 2;
export const DEFAULT_RETAIN_MIN_AGE_HOURS = 24;

export interface BundleRetentionResult {
  kept: string[];
  deleted: string[];
  skipped: string[];
}

export class AzureBlobArtifactStore {
  constructor(private readonly container: ArtifactBlobContainer) {}

  async uploadBundle(
    directory: string,
    policy: ArtifactCompatibilityPolicy,
    signal?: AbortSignal
  ): Promise<ValidatedArtifactBundle> {
    return new AzureBlobArtifactWriter(
      this,
      this.container,
      async () => undefined,
      signal
    ).uploadBundle(directory, policy, signal);
  }

  async verifyContainer(signal?: AbortSignal): Promise<void> {
    await this.container.getProperties(signal);
  }

  async readPointers(signal?: AbortSignal): Promise<ArtifactPointerSnapshot> {
    const blob = this.container.getBlob(ARTIFACT_POINTERS_FILE);
    let properties: BlobProperties;
    try {
      properties = await blob.getProperties(undefined, signal);
    } catch (error) {
      if (isNotFound(error)) return { pointers: emptyPointers(), etag: null };
      throw error;
    }
    const etag = requireEtag(properties.etag, 'Artifact pointer read');
    if (properties.contentLength === undefined) {
      throw new Error('Artifact pointer blob did not report a content length.');
    }
    if (properties.contentLength > MAX_POINTER_BYTES) {
      throw new Error(`Artifact pointer blob exceeds the ${MAX_POINTER_BYTES}-byte limit.`);
    }
    const content = await blob.downloadToBuffer(MAX_POINTER_BYTES, { ifMatch: etag }, signal);
    return {
      pointers: parseArtifactPointers(JSON.parse(content.toString('utf8')) as unknown),
      etag,
    };
  }

  /** Reads and parses a bundle's manifest without downloading its database. */
  async readManifest(
    bundleId: string,
    signal?: AbortSignal
  ): Promise<{ manifest: ArtifactManifest; bytes: Buffer }> {
    const manifestBlob = this.container.getBlob(`${bundlePrefix(bundleId)}/${ARTIFACT_MANIFEST_FILE}`);
    const manifestProperties = await manifestBlob.getProperties(undefined, signal);
    const manifestEtag = requireEtag(manifestProperties.etag, 'Artifact manifest read');
    const bytes = await manifestBlob.downloadToBuffer(
      MAX_MANIFEST_BYTES,
      {
        ifMatch: manifestEtag,
      },
      signal
    );
    const manifest = parseArtifactManifest(JSON.parse(bytes.toString('utf8')) as unknown);
    if (manifest.bundleId !== bundleId) {
      throw new Error(
        `Requested artifact bundle ${bundleId} but the manifest identifies ${manifest.bundleId}.`
      );
    }
    return { manifest, bytes };
  }

  async materializeBundle(
    bundleId: string,
    options: MaterializeArtifactBundleOptions
  ): Promise<ValidatedArtifactBundle> {
    const signal = options.signal;
    const prefix = bundlePrefix(bundleId);
    const { manifest, bytes: manifestBytes } = await this.readManifest(bundleId, signal);
    options.beforeDownload?.(manifest);

    const root = path.resolve(options.localStoreRoot);
    const bundles = path.join(root, 'bundles');
    fs.mkdirSync(bundles, { recursive: true });
    const staging = fs.mkdtempSync(path.join(bundles, '.downloading-'));
    try {
      fs.writeFileSync(path.join(staging, ARTIFACT_MANIFEST_FILE), manifestBytes, {
        flag: 'wx',
        mode: 0o600,
      });
      await this.downloadExactFile(
        `${prefix}/${ARTIFACT_VALIDATION_FILE}`,
        path.join(staging, ARTIFACT_VALIDATION_FILE),
        manifest.validationReport.bytes,
        manifest.validationReport.sha256,
        signal
      );
      await this.downloadExactFile(
        `${prefix}/${ARTIFACT_DATABASE_FILE}`,
        path.join(staging, ARTIFACT_DATABASE_FILE),
        manifest.index.bytes,
        manifest.index.sha256,
        signal
      );

      const finalDirectory = artifactBundleDirectory(root, bundleId);
      publishStagedArtifactDirectory(staging, finalDirectory);
      return await validateArtifactBundleAsync(finalDirectory, options.policy, signal);
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  }

  async withAcquisitionLease<T>(
    action: (writer: AzureBlobArtifactWriter) => Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    const lockBlob = this.container.getBlob(ACQUISITION_LOCK_BLOB);
    try {
      await lockBlob.uploadBuffer(
        Buffer.alloc(0),
        {
          conditions: { ifNoneMatch: '*' },
          contentType: 'application/octet-stream',
          metadata: { purpose: 'acquisition-serialization' },
        },
        signal
      );
    } catch (error) {
      if (!isConflict(error)) throw error;
    }

    let lease: ArtifactBlobLease;
    try {
      lease = await lockBlob.acquireLease(LEASE_DURATION_SECONDS, signal);
    } catch (error) {
      if (isConflict(error)) throw new Error('An artifact acquisition run is already in progress.');
      throw error;
    }

    let renewalError: unknown;
    let renewalChain = Promise.resolve();
    const renewLease = (): Promise<void> => {
      const renewal = renewalChain.then(async () => {
        await lease.renew();
        renewalError = undefined;
      });
      renewalChain = renewal.catch((error: unknown) => {
        renewalError = error;
      });
      return renewal;
    };
    const renewal = setInterval(() => {
      void renewLease().catch(() => undefined);
    }, LEASE_RENEWAL_MILLISECONDS);
    renewal.unref();

    const ensureLeaseHealthy = async (): Promise<void> => {
      if (renewalError) {
        throw new Error('The Azure Blob acquisition lease could not be renewed.', {
          cause: renewalError,
        });
      }
      try {
        await renewLease();
      } catch (error) {
        throw new Error('The Azure Blob acquisition lease could not be renewed.', {
          cause: error,
        });
      }
    };

    try {
      return await action(new AzureBlobArtifactWriter(this, this.container, ensureLeaseHealthy, signal));
    } finally {
      clearInterval(renewal);
      await renewalChain;
      await lease.release();
    }
  }

  private async downloadExactFile(
    blobName: string,
    target: string,
    expectedBytes: number,
    expectedSha256: string,
    signal?: AbortSignal
  ): Promise<void> {
    const blob = this.container.getBlob(blobName);
    const properties = await blob.getProperties(undefined, signal);
    const etag = requireEtag(properties.etag, `Artifact blob ${blobName}`);
    if (properties.contentLength !== expectedBytes) {
      throw new Error(
        `Artifact blob ${blobName} is ${properties.contentLength ?? '<unknown>'} bytes; ` +
          `expected ${expectedBytes}.`
      );
    }
    await blob.downloadToFile(target, { ifMatch: etag }, signal);
    const actualBytes = fs.statSync(target).size;
    const actualSha256 = await sha256FileAsync(target, signal);
    if (actualBytes !== expectedBytes || actualSha256 !== expectedSha256) {
      throw new Error(`Artifact blob ${blobName} failed size or SHA-256 verification.`);
    }
  }
}

export class AzureBlobArtifactWriter {
  constructor(
    private readonly store: AzureBlobArtifactStore,
    private readonly container: ArtifactBlobContainer,
    private readonly ensureLeaseHealthy: () => Promise<void>,
    private readonly signal?: AbortSignal
  ) {}

  async uploadBundle(
    directory: string,
    policy: ArtifactCompatibilityPolicy,
    signal?: AbortSignal
  ): Promise<ValidatedArtifactBundle> {
    await this.ensureLeaseHealthy();
    const validated = await validateArtifactBundleAsync(directory, policy, signal);
    const prefix = bundlePrefix(validated.manifest.bundleId);
    const files = [
      {
        name: ARTIFACT_DATABASE_FILE,
        bytes: validated.manifest.index.bytes,
        sha256: validated.manifest.index.sha256,
      },
      {
        name: ARTIFACT_VALIDATION_FILE,
        bytes: validated.manifest.validationReport.bytes,
        sha256: validated.manifest.validationReport.sha256,
      },
      {
        name: ARTIFACT_MANIFEST_FILE,
        bytes: fs.statSync(path.join(directory, ARTIFACT_MANIFEST_FILE)).size,
        sha256: sha256File(path.join(directory, ARTIFACT_MANIFEST_FILE)),
      },
    ];

    for (const file of files) {
      await this.ensureLeaseHealthy();
      const source = path.join(validated.directory, file.name);
      const blobName = `${prefix}/${file.name}`;
      const blob = this.container.getBlob(blobName);
      try {
        await blob.uploadFile(
          source,
          {
            conditions: { ifNoneMatch: '*' },
            contentType: contentType(file.name),
            metadata: {
              bundleid: validated.manifest.bundleId.slice('sha256:'.length),
              sha256: file.sha256,
              bytes: String(file.bytes),
              contractversion: String(validated.manifest.contractVersion),
            },
          },
          signal
        );
      } catch (error) {
        if (!isConflict(error)) throw error;
      }
      await this.verifyRemoteFile(blobName, file.bytes, file.sha256, signal);
    }
    return validated;
  }

  async promote(
    bundleId: string,
    expectedRevision: number,
    policy: ArtifactCompatibilityPolicy,
    promotedAt = new Date().toISOString(),
    options: { intentional?: boolean } = {}
  ): Promise<ArtifactPointerSnapshot> {
    await this.ensureLeaseHealthy();
    const held = (await this.store.readPointers(this.signal)).pointers.rollbackHold;
    if (held && !options.intentional) throw new RollbackHoldError(held);
    const candidate = await this.validateRemoteBundle(bundleId, policy, this.signal);
    const current = await this.store.readPointers(this.signal);
    assertExpectedRevision(current, expectedRevision);
    if (current.pointers.active?.bundleId === bundleId) return current;
    // Only the active bundle's timestamps matter here. Its database was validated when it was
    // promoted, and it may predate the current policy (for example after a server upgrade).
    const active = current.pointers.active
      ? (await this.store.readManifest(current.pointers.active.bundleId, this.signal)).manifest
      : null;
    if (active) {
      const candidateTime = Math.max(
        Date.parse(candidate.manifest.createdAt),
        Date.parse(candidate.manifest.builtAt),
        Date.parse(candidate.manifest.publishedAt)
      );
      const activeTime = Math.max(
        Date.parse(active.createdAt),
        Date.parse(active.builtAt),
        Date.parse(active.publishedAt)
      );
      if (candidateTime <= activeTime) {
        throw new Error(
          `Refusing to promote artifact ${candidate.manifest.bundleId}: it is not newer than ` +
            `the active bundle ${active.bundleId}.`
        );
      }
    }
    const next: ArtifactPointers = {
      contract: ARTIFACT_CONTRACT_NAME,
      contractVersion: ARTIFACT_CONTRACT_VERSION,
      revision: current.pointers.revision + 1,
      updatedAt: promotedAt,
      active: { bundleId, promotedAt },
      previous: current.pointers.active,
    };
    return this.writePointers(next, current.etag);
  }

  /** Removes a rollback hold so scheduled promotions resume. A no-op without one. */
  async clearRollbackHold(
    expectedRevision: number,
    clearedAt = new Date().toISOString()
  ): Promise<ArtifactPointerSnapshot> {
    await this.ensureLeaseHealthy();
    const current = await this.store.readPointers(this.signal);
    assertExpectedRevision(current, expectedRevision);
    if (!current.pointers.rollbackHold) return current;
    const next: ArtifactPointers = {
      ...current.pointers,
      revision: current.pointers.revision + 1,
      updatedAt: clearedAt,
    };
    delete next.rollbackHold;
    return this.writePointers(next, current.etag);
  }

  async rollback(
    expectedRevision: number,
    policy: ArtifactCompatibilityPolicy,
    promotedAt = new Date().toISOString()
  ): Promise<ArtifactPointerSnapshot> {
    await this.ensureLeaseHealthy();
    const current = await this.store.readPointers();
    assertExpectedRevision(current, expectedRevision);
    if (!current.pointers.previous) {
      throw new Error('No previous validated artifact bundle is available.');
    }
    await this.validateRemoteBundle(current.pointers.previous.bundleId, policy);
    const next: ArtifactPointers = {
      contract: ARTIFACT_CONTRACT_NAME,
      contractVersion: ARTIFACT_CONTRACT_VERSION,
      revision: current.pointers.revision + 1,
      updatedAt: promotedAt,
      active: {
        bundleId: current.pointers.previous.bundleId,
        promotedAt,
      },
      previous: current.pointers.active,
      ...(current.pointers.active
        ? { rollbackHold: { supersededBundleId: current.pointers.active.bundleId, heldAt: promotedAt } }
        : {}),
    };
    return this.writePointers(next, current.etag);
  }

  async deleteUnreferencedBundle(bundleId: string, signal?: AbortSignal): Promise<boolean> {
    await this.ensureLeaseHealthy();
    const prefix = `${bundlePrefix(bundleId)}/`;
    const before = await this.store.readPointers(signal);
    if (
      before.pointers.active?.bundleId === bundleId ||
      before.pointers.previous?.bundleId === bundleId
    ) {
      throw new Error(`Cannot delete active or previous artifact bundle ${bundleId}.`);
    }
    const blobNames: string[] = [];
    for await (const name of this.container.listBlobNames(prefix)) blobNames.push(name);
    const after = await this.store.readPointers(signal);
    if (after.etag !== before.etag) {
      throw new Error('Artifact pointers changed while evaluating bundle retention.');
    }
    await this.ensureLeaseHealthy();
    for (const name of blobNames) await this.container.getBlob(name).deleteIfExists(signal);
    return blobNames.length > 0;
  }

  /**
   * Deletes old bundles. Never touches the active bundle, the previous bundle or the bundle a
   * rollback moved away from, keeps the newest `keepRecent` of the rest, and leaves anything younger
   * than `minAgeHours` or without a readable manifest (an unfinished upload).
   */
  async pruneBundles(
    options: { keepRecent?: number; minAgeHours?: number; dryRun?: boolean; now?: Date } = {}
  ): Promise<BundleRetentionResult> {
    const keepRecent = options.keepRecent ?? DEFAULT_RETAIN_RECENT_BUNDLES;
    const minAgeHours = options.minAgeHours ?? DEFAULT_RETAIN_MIN_AGE_HOURS;
    if (!Number.isInteger(keepRecent) || keepRecent < 0) throw new Error('keepRecent must be a non-negative integer.');
    if (!Number.isFinite(minAgeHours) || minAgeHours < 0) throw new Error('minAgeHours must be a non-negative number.');
    const cutoff = (options.now ?? new Date()).getTime() - minAgeHours * 3_600_000;

    await this.ensureLeaseHealthy();
    const pointers = (await this.store.readPointers(this.signal)).pointers;
    const protectedIds = new Set(
      [pointers.active?.bundleId, pointers.previous?.bundleId, pointers.rollbackHold?.supersededBundleId].filter(
        (id): id is string => Boolean(id)
      )
    );
    const ids = new Set<string>();
    for await (const name of this.container.listBlobNames('bundles/')) {
      const match = /^bundles\/([a-f0-9]{64})\//.exec(name);
      if (match) ids.add(`sha256:${match[1]}`);
    }

    const result: BundleRetentionResult = { kept: [], deleted: [], skipped: [] };
    const candidates: Array<{ bundleId: string; time: number }> = [];
    for (const bundleId of [...ids].sort()) {
      if (protectedIds.has(bundleId)) {
        result.kept.push(bundleId);
        continue;
      }
      try {
        const { manifest } = await this.store.readManifest(bundleId, this.signal);
        candidates.push({
          bundleId,
          time: Math.max(Date.parse(manifest.createdAt), Date.parse(manifest.builtAt), Date.parse(manifest.publishedAt)),
        });
      } catch {
        result.skipped.push(bundleId); // No readable manifest: possibly still uploading.
      }
    }
    candidates.sort((a, b) => b.time - a.time || a.bundleId.localeCompare(b.bundleId));
    for (const [index, candidate] of candidates.entries()) {
      if (index < keepRecent || candidate.time > cutoff) {
        result.kept.push(candidate.bundleId);
      } else if (options.dryRun) {
        result.deleted.push(candidate.bundleId);
      } else {
        await this.deleteUnreferencedBundle(candidate.bundleId, this.signal);
        result.deleted.push(candidate.bundleId);
      }
    }
    return result;
  }

  private async validateRemoteBundle(
    bundleId: string,
    policy: ArtifactCompatibilityPolicy,
    signal?: AbortSignal
  ): Promise<ValidatedArtifactBundle> {
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-azure-artifact-'));
    try {
      return await this.store.materializeBundle(bundleId, { localStoreRoot: temporary, policy, signal });
    } finally {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  }

  private async verifyRemoteFile(
    blobName: string,
    expectedBytes: number,
    expectedSha256: string,
    signal?: AbortSignal
  ): Promise<void> {
    // A private directory (mkdtemp: 0700, atomically created) rather than a file name in the shared
    // temp dir: a fixed name there could be pre-planted as a symlink to redirect the download.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-blob-'));
    const temporary = path.join(directory, 'artifact.bin');
    const blob = this.container.getBlob(blobName);
    try {
      const properties = await blob.getProperties(undefined, signal);
      const etag = requireEtag(properties.etag, `Uploaded artifact blob ${blobName}`);
      if (properties.contentLength !== expectedBytes) {
        throw new Error(`Uploaded artifact blob ${blobName} has an unexpected size.`);
      }
      await blob.downloadToFile(temporary, { ifMatch: etag }, signal);
      if (fs.statSync(temporary).size !== expectedBytes || (await sha256FileAsync(temporary, signal)) !== expectedSha256) {
        throw new Error(`Uploaded artifact blob ${blobName} failed verification.`);
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }

  private async writePointers(
    pointers: ArtifactPointers,
    expectedEtag: string | null
  ): Promise<ArtifactPointerSnapshot> {
    const checkedPointers = parseArtifactPointers(pointers);
    const blob = this.container.getBlob(ARTIFACT_POINTERS_FILE);
    try {
      await this.ensureLeaseHealthy();
      await blob.uploadBuffer(Buffer.from(canonicalJson(checkedPointers)), {
        conditions: expectedEtag === null ? { ifNoneMatch: '*' } : { ifMatch: expectedEtag },
        contentType: 'application/json',
        metadata: {
          contractversion: String(checkedPointers.contractVersion),
          revision: String(checkedPointers.revision),
        },
      });
    } catch (error) {
      if (isConflict(error)) {
        throw new Error('Artifact pointer ETag changed during conditional promotion.', {
          cause: error,
        });
      }
      throw error;
    }
    const properties = await blob.getProperties();
    return {
      pointers: checkedPointers,
      etag: requireEtag(properties.etag, 'Artifact pointer write'),
    };
  }
}
