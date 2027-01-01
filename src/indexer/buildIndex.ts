import type { Database } from './db.js';
import { compareCollisionCandidates, scanPackagesDir, type ScanOptions, type ScannedFile } from './scanner.js';
import * as dbUtils from './db.js';
import * as trigram from './trigram.js';
import * as methodSource from './methodSource.js';
import * as objectRank from './objectRank.js';
import { ENTITY_TYPES, LABEL_REF_TYPES, LAYOUT_TYPES, MENU_TYPES, SIGNATURE_TYPES, type ParsedObject } from './parseFile.js';
import { createParsePool, type ParseJob, type ParseOutcome } from './parsePool.js';
import { runtimeTuning } from '../runtimeTuning.js';
import { getUsageSnapshotStatus } from './xrefUsage.js';
import path from 'path';
import { createHash } from 'crypto';
import { logger } from '../utils/logger.js';
import { detectAppVersionFromPackagesDir, parseAppVersion } from './appVersion.js';
import { VERSION } from '../version.js';

/** Above this share of failed parses the scan is treated as untrustworthy and pruning is skipped. */
const MAX_PRUNE_ERROR_RATIO = 0.5;

/** Minimum share of the already-indexed objects a scan must overlap before pruning is allowed. */
const MIN_SCANNED_OBJECT_RATIO = 0.5;

/** Object types whose files declare relations; re-read once by an index that predates `ax_relations`. */
const RELATION_SOURCE_TYPES = new Set(['Table', 'TableExtension', 'DataEntity', 'DataEntityExtension']);

/** Files written per transaction. */
const INDEX_BATCH_FILES = 500;

/** Files read (and parsed) ahead of the one being written; more with worker threads. */
const READ_AHEAD = 32;

interface PendingFile {
  file: ScannedFile;
  existing: dbUtils.ExistingObjectRow | undefined;
  outcome: Promise<ParseOutcome>;
}

/** A size recorded before sizes were tracked (null) matches any size; the mtime decides alone, as it did. */
const sameSize = (recorded: number | null | undefined, size: number | undefined): boolean =>
  recorded === null || recorded === undefined || size === undefined || recorded === size;

function parseJob(file: ScannedFile): ParseJob {
  return { filePath: file.filePath, type: file.type, name: file.name, package: file.package };
}

export interface IndexStats {
  /** Files the scan found: AOT objects and label files. */
  total: number;
  /** The AOT object files among them (not the label files), including the ones that lost a name collision. */
  objectFiles: number;
  added: number;
  updated: number;
  skipped: number;
  errors: number;
  /** Files that could not be indexed, by object type ('Label' for label files). */
  errorsByType: Record<string, number>;
  deleted: number;
  collisions: number;
  durationMs: number;
}

/** What `BuildIndexOptions.onProgress` is told while a scan runs. */
export interface IndexProgress {
  /**
   * Files the scan has found so far, counted as `IndexStats.total` counts them. It runs ahead
   * of the rows written, and the total is not known until the scan ends.
   */
  files: number;
  /** True on the last report only: the scan is over and the last batch is committed. */
  done: boolean;
}

export interface BuildIndexOptions extends ScanOptions {
  /**
   * Called once before the first file, after each scanned file, and once when the scan is
   * done, so even a small tree gets a start and a finish. It runs inside the scan loop:
   * keep it synchronous and cheap. If it throws, or returns a promise that rejects, the
   * failure is logged once and no further reports are made; the index still completes.
   * While it is set the periodic `Indexing progress` log line is not written.
   */
  onProgress?: (progress: IndexProgress) => void;
  /**
   * Worker threads that parse AOT XML (default: D365_INDEX_WORKERS, else CPUs - 1, at most 8; 0 parses on the main
   * thread). Workers start only once a run has many files to parse, so a small or incremental run stays in-thread.
   */
  indexWorkers?: number;
  /** Files parsed in-thread before the workers start (default WORKER_START_THRESHOLD; tests use 0). */
  indexWorkerStartAfter?: number;
  /** Whether element XML is stored in `raw_xml` (default: D365_INDEX_STORE_RAW_XML, else true). */
  storeRawXml?: boolean;
}

function shouldStoreRawXml(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.D365_INDEX_STORE_RAW_XML;
  if (value === undefined) return true;
  return !['0', 'false', 'no', 'off'].includes(value.trim().toLowerCase());
}

/**
 * Two label files may declare the same (label_id, language), and only one of
 * them owns the row. When the owner is deleted or stops declaring a label, the
 * row goes although another file still declares it. This re-reads every source
 * that contributes fewer labels than it parsed and adds the labels that no
 * source provides now, leaving rows another source owns alone. Returns the
 * number of sources that added labels.
 */
async function recoverUnderContributingLabelSources(
  writer: ReturnType<typeof dbUtils.createIndexWriter>,
  seenLabelFiles: Set<string>,
  failedLabels: Set<string>,
  pool: ReturnType<typeof createParsePool>,
  stats: IndexStats
): Promise<number> {
  let recovered = 0;
  for (const filePath of seenLabelFiles) {
    if (failedLabels.has(filePath)) continue;
    const source = writer.getLabelSource(filePath);
    if (!source || source.label_count === 0) continue;
    if (writer.countLabelsFromSource(filePath) >= source.label_count) continue;

    try {
      const outcome = await pool.parse({ type: 'Label', filePath, name: path.basename(filePath), package: '' });
      if (!outcome.ok) throw new Error(outcome.error);
      const labels = outcome.labels ?? [];
      const added = writer.runInTransaction(() => {
        const count = writer.fillMissingLabels(labels, filePath);
        writer.updateLabelSourceMtime(filePath, source.file_mtime, labels.length);
        return count;
      });
      if (added > 0) recovered++;
    } catch (err) {
      // Clear the tracked mtime so the next run cannot skip this file. Without
      // this, a transient read/parse failure here would leave the source
      // permanently under-contributing: the mtime skip in the main loop would
      // keep passing it over.
      try {
        writer.updateLabelSourceMtime(filePath, 0, source.label_count);
      } catch {
        // Best effort only; the warning below is still the actionable signal.
      }
      stats.errors++;
      stats.errorsByType.Label = (stats.errorsByType.Label ?? 0) + 1;
      logger.warn('Failed to re-apply label source after prune; will retry next run', {
        filePath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return recovered;
}

export async function buildIndex(
  db: Database,
  packagesDir: string,
  force: boolean = false,
  options: BuildIndexOptions = {}
): Promise<IndexStats> {
  const { onProgress } = options;
  const startTime = Date.now();
  const stats: IndexStats = {
    total: 0,
    objectFiles: 0,
    added: 0,
    updated: 0,
    skipped: 0,
    errors: 0,
    errorsByType: {},
    deleted: 0,
    collisions: 0,
    durationMs: 0,
  };

  logger.info('Starting indexing', { packagesDir });

  const writer = dbUtils.createIndexWriter(db);
  const seenObjectFiles = new Set<string>();
  const seenLabelFiles = new Set<string>();
  // (type|name) -> the file holding the key so far in this run (compareCollisionCandidates decides), and whether it
  // was queued for writing, in which case a file that beats it later must be written over it.
  const seenKeys = new Map<string, { file: ScannedFile; queued: boolean }>();
  const storeRawXml = options.storeRawXml ?? shouldStoreRawXml();
  let labelsChanged = false;
  // Objects written by this run; the object ranks are recounted when any changed (src/indexer/objectRank.ts).
  let objectsWritten = 0;

  // Captured before the scan so the prune magnitude guard compares against the
  // objects indexed by *previous* runs only. Counting after the loop would
  // include rows added by this run, inflating the denominator.
  const preScanObjectPaths = dbUtils.listObjectPaths(db);
  const preScanObjectCount = preScanObjectPaths.length;

  // Triggers keep the FTS tables current row by row. A run that rewrites most
  // rows drops them and rebuilds the FTS table once at the end instead; a run
  // that stopped before that rebuild left rows the search tables do not know about.
  const builtSchema = Number(dbUtils.getMeta(db, dbUtils.META_KEYS.schemaVersion) ?? 0);
  // An index filled before relations were extracted re-reads the files that declare them, once.
  const builtRelations = Number(dbUtils.getMeta(db, dbUtils.META_KEYS.relationsVersion) ?? 0);
  const rereadRelations = builtRelations < dbUtils.RELATIONS_VERSION;
  // Likewise, an index filled before extension points were extracted re-reads every class, once.
  const builtExtensions = Number(dbUtils.getMeta(db, dbUtils.META_KEYS.extensionsVersion) ?? 0);
  const rereadExtensions = builtExtensions < dbUtils.EXTENSIONS_VERSION;
  // And one that predates label references re-reads every object with methods, once.
  const builtLabelRefs = Number(dbUtils.getMeta(db, dbUtils.META_KEYS.labelRefsVersion) ?? 0);
  const rereadLabelRefs = builtLabelRefs < dbUtils.LABEL_REFS_VERSION;
  // And one from before the current method signature extraction re-reads every type with signatures, once.
  const builtMethods = Number(dbUtils.getMeta(db, dbUtils.META_KEYS.methodsVersion) ?? 0);
  const rereadMethods = builtMethods < dbUtils.METHODS_VERSION;
  // And one that predates menu entries re-reads every menu and menu extension, once.
  const builtMenus = Number(dbUtils.getMeta(db, dbUtils.META_KEYS.menusVersion) ?? 0);
  const rereadMenus = builtMenus < dbUtils.MENUS_VERSION;
  // And one that predates form layouts re-reads every form, and what gives its fields their captions, once.
  const builtLayout = Number(dbUtils.getMeta(db, dbUtils.META_KEYS.layoutVersion) ?? 0);
  const rereadLayout = builtLayout < dbUtils.LAYOUT_VERSION;
  // And one from before the extensible flag was read right re-reads every enum, once.
  const builtEnums = Number(dbUtils.getMeta(db, dbUtils.META_KEYS.enumsVersion) ?? 0);
  const rereadEnums = builtEnums < dbUtils.ENUMS_VERSION;
  // And one that predates read-only data sources re-reads every data entity and entity extension, once.
  const builtEntities = Number(dbUtils.getMeta(db, dbUtils.META_KEYS.entitiesVersion) ?? 0);
  const rereadEntities = builtEntities < dbUtils.ENTITIES_VERSION;
  // And one from before map fields were read from Microsoft's files re-reads every map, once.
  const builtMaps = Number(dbUtils.getMeta(db, dbUtils.META_KEYS.mapsVersion) ?? 0);
  const rereadMaps = builtMaps < dbUtils.MAPS_VERSION;
  // And one without method source rows re-reads every element with code, once (src/indexer/methodSource.ts).
  const methodSourceReady =
    dbUtils.getMeta(db, dbUtils.META_KEYS.methodSourceVersion) === String(methodSource.METHOD_SOURCE_VERSION);
  const rereadMethodSource = !methodSourceReady;
  const relabel = builtSchema < dbUtils.LABEL_IDS_SCHEMA_VERSION;
  const ftsPending = dbUtils.getMeta(db, dbUtils.META_KEYS.ftsPending) === '1';
  const hasLabels = db.prepare(`SELECT 1 FROM ax_labels LIMIT 1`).get() !== undefined;
  const rebuildObjectFts = force || ftsPending || preScanObjectCount === 0;
  const rebuildLabelFts = force || ftsPending || relabel || !hasLabels;
  if (rebuildObjectFts || rebuildLabelFts) dbUtils.setMeta(db, dbUtils.META_KEYS.ftsPending, '1');
  if (rebuildObjectFts) dbUtils.dropObjectFtsTriggers(db);
  if (rebuildLabelFts) dbUtils.dropLabelFtsTriggers(db);

  // Trigram substring indexes (src/indexer/trigram.ts) follow the FTS tables: rebuilt in full after a run that
  // rewrites most rows (or changes D365_INDEX_SEARCH_LANGUAGES), kept current by triggers otherwise. Readers ignore
  // them while the marker is cleared.
  const searchLanguages = runtimeTuning().D365_INDEX_SEARCH_LANGUAGES;
  trigram.createTrigramTables(db);
  const trigramReady = dbUtils.getMeta(db, dbUtils.META_KEYS.trigramVersion) === String(trigram.TRIGRAM_VERSION);
  const languagesChanged = JSON.stringify(trigram.recordedTrigramLanguages(db)) !== JSON.stringify(searchLanguages);
  const rebuildLabelTrigram = rebuildLabelFts || !trigramReady || languagesChanged;
  const rebuildNameTrigram = rebuildObjectFts || !trigramReady;
  if (rebuildLabelTrigram || rebuildNameTrigram) trigram.clearTrigramReady(db);
  if (rebuildLabelTrigram) trigram.dropLabelTrigramTriggers(db);
  else trigram.createLabelTrigramTriggers(db, searchLanguages);
  if (rebuildNameTrigram) trigram.dropNameTrigramTriggers(db);
  else trigram.createNameTrigramTriggers(db);
  // The method source trigram index follows the same rule; readers ignore the rows until the marker is back.
  methodSource.createSourceTrigramTable(db);
  const rebuildSourceTrigram = rebuildObjectFts || rereadMethodSource;
  if (rebuildSourceTrigram) {
    methodSource.clearMethodSourceReady(db);
    methodSource.dropSourceTrigramTriggers(db);
  } else {
    methodSource.createSourceTrigramTriggers(db);
  }

  // Older indexes keyed labels differently; drop them so every label file is read again.
  if (relabel) {
    db.exec('DELETE FROM ax_labels; DELETE FROM ax_label_sources;');
    if (hasLabels) {
      logger.info('Re-reading all label files: the index was built by an older version', { schemaVersion: builtSchema });
    }
  }

  const failedLabels = new Set<string>();
  const recordFailure = (file: ScannedFile, err: unknown, existing?: dbUtils.ExistingObjectRow) => {
    if (file.type === 'Label') {
      failedLabels.add(file.filePath);
      // A failed forced read must be retried even if the file is unchanged.
      const tracked = writer.getLabelSource(file.filePath);
      if (tracked) writer.updateLabelSourceMtime(file.filePath, -1, tracked.label_count, tracked.file_size ?? undefined);
    }
    stats.errors++;
    stats.errorsByType[file.type] = (stats.errorsByType[file.type] ?? 0) + 1;
    logger.error('Failed to index file', { filePath: file.filePath, message: String(err) });
    // A re-read for a new version that failed keeps the old rows; clear the row's mtime so the next run reads it again,
    // although the version is recorded at the end of this one.
    const reread =
      (rereadMethods && SIGNATURE_TYPES.has(file.type)) || (rereadMenus && MENU_TYPES.has(file.type)) || (rereadLayout && LAYOUT_TYPES.has(file.type)) || (rereadEnums && file.type === 'Enum') || (rereadEntities && ENTITY_TYPES.has(file.type)) || (rereadMaps && file.type === 'Map');
    if (reread && existing) {
      db.prepare(`UPDATE ax_objects SET file_mtime = -1 WHERE id = ?`).run(existing.id);
    }
  };

  const writeObject = (file: ScannedFile, existing: dbUtils.ExistingObjectRow | undefined, content: string | undefined, parsed: ParsedObject) => {
    // Keep the previous mtime until the object is written, so a failed write does not
    // permanently poison the incremental index by marking the object as up to date.
    writer.runInTransaction(() => {
      const objectId = writer.upsertObject({
        type: file.type,
        name: file.name,
        package: file.package,
        model: file.model,
        file_path: file.filePath,
        raw_xml: storeRawXml ? (content ?? null) : null,
        file_mtime: existing?.file_mtime ?? 0
      });
      if (parsed.fields) writer.upsertFields(objectId, parsed.fields);
      if (parsed.methods) writer.upsertMethods(objectId, parsed.methods);
      if (parsed.enumValues) writer.upsertEnumValues(objectId, parsed.enumValues);
      if (parsed.dataSources) writer.upsertDataSources(objectId, parsed.dataSources);
      if (parsed.formControls) writer.upsertFormControls(objectId, parsed.formControls);
      if (parsed.properties) writer.upsertProperties(objectId, parsed.properties);
      if (parsed.relations) writer.upsertRelations(objectId, parsed.relations);
      if (parsed.menuElements) writer.upsertMenuElements(objectId, parsed.menuElements);
      if (parsed.layout) writer.upsertLayout(objectId, parsed.layout);
      if (parsed.captionSources) writer.upsertCaptionSources(objectId, parsed.captionSources);
      if (parsed.securityGrants) writer.upsertSecurityGrants(objectId, parsed.securityGrants);
      if (parsed.extensionPoints) writer.upsertExtensionPoints(objectId, file.name, parsed.extensionPoints);
      if (parsed.labelRefs) writer.upsertLabelRefs(objectId, parsed.labelRefs);
      if (parsed.methodSources) writer.upsertMethodSources(objectId, parsed.methodSources);

      writer.deleteXrefsFrom(file.type, file.name);
      writer.upsertXrefs(parsed.xrefs);

      writer.updateObjectMtime(file.mtime, objectId, file.size);
    });
  };

  // Files are written in batches of INDEX_BATCH_FILES per transaction; each
  // file is a savepoint inside it, so a failed parse still rolls back alone.
  let batchFiles = 0;
  const commitBatch = () => {
    batchFiles = 0;
    if (db.isTransaction) db.exec('COMMIT');
  };

  // Up to readAhead files are read and parsed (on the worker threads when there are any) while earlier ones are
  // written. Results are written strictly in scan order, whatever order the workers finish in, so the rows and
  // their ids do not depend on thread timing; each file is its own savepoint, so a failed one never poisons a batch.
  const pool = createParsePool({ workers: options.indexWorkers, startAfter: options.indexWorkerStartAfter, storeRawXml });
  const readAhead = Math.max(READ_AHEAD, pool.maxWorkers * 16);
  const queue: PendingFile[] = [];
  const finish = async ({ file, existing, outcome }: PendingFile) => {
    try {
      const result = await outcome;
      if (!result.ok) throw new Error(result.error);
      if (!db.isTransaction) db.exec('BEGIN');
      if (file.type === 'Label') {
        const labels = result.labels ?? [];
        writer.runInTransaction(() => {
          writer.upsertLabels(labels, file.filePath);
          writer.updateLabelSourceMtime(file.filePath, file.mtime, labels.length, file.size);
        });
        stats.updated++;
        labelsChanged = true;
      } else {
        writeObject(file, existing, result.content, result.parsed!);
        objectsWritten++;
        if (!existing) stats.added++;
        else stats.updated++;
      }
    } catch (err) {
      recordFailure(file, err, existing);
    }
    if (++batchFiles >= INDEX_BATCH_FILES) commitBatch();
  };

  // A progress display must never cost the index: an exception escaping the scan loop
  // would leave the FTS triggers dropped and the rebuild undone, so a failing callback
  // is switched off instead.
  let progressFailed = false;
  const reportProgressFailure = (err: unknown) => {
    if (progressFailed) return;
    progressFailed = true;
    logger.warn('Progress callback failed; progress reporting is off for this run', {
      error: err instanceof Error ? err.message : String(err),
    });
  };
  const notify = (done: boolean) => {
    if (!onProgress || progressFailed) return;
    try {
      const returned: unknown = onProgress({ files: stats.total, done });
      // The callback is typed synchronous; an async one would reject outside this try/catch.
      if (returned instanceof Promise) returned.catch(reportProgressFailure);
    } catch (err) {
      reportProgressFailure(err);
    }
  };

  notify(false);
  try {
    for await (const file of scanPackagesDir(packagesDir, { ...options, labelLanguages: options.labelLanguages ?? runtimeTuning().D365_INDEX_LABEL_LANGUAGES })) {
      stats.total++;
      // Set for an object file that holds its type+name: whether it must overwrite a queued collision loser.
      let overwrites = false;
      let claim: { file: ScannedFile; queued: boolean } | null = null;
      notify(false);

      if (!onProgress && stats.total % 500 === 0) {
        logger.info('Indexing progress', { files: stats.total });
      }

      if (file.type === 'Label') {
        seenLabelFiles.add(file.filePath);
      } else {
        seenObjectFiles.add(file.filePath);

        // The kept file does not depend on the scan order: the lowest package, then model, then path wins. A file
        // that beats the one seen first replaces it (and is written over it when that one was already queued).
        const key = `${file.type}|${file.name}`;
        const held = seenKeys.get(key);
        if (held !== undefined) {
          stats.collisions++;
          const wins = compareCollisionCandidates(file, held.file) < 0;
          const kept = wins ? file : held.file;
          const ignored = wins ? held.file : file;
          logger.warn(`Collision: ${file.type} ${file.name} defined in both ${kept.filePath} and ${ignored.filePath}`, {
            type: file.type,
            name: file.name,
            keptPath: kept.filePath,
            ignoredPath: ignored.filePath,
            rule: 'lowest package, then model, then path',
          });
          if (!wins) continue;
        }
        overwrites = held?.queued ?? false;
        claim = { file, queued: false };
        seenKeys.set(key, claim);
      }

      try {
        let existing: dbUtils.ExistingObjectRow | undefined;
        if (file.type === 'Label') {
          // Mirrors the object mtime skip. Cases where another source currently
          // owns some of this file's labels are repaired by the recovery pass
          // after the scan instead of by re-reading the file on every run.
          const existingLabelSource = writer.getLabelSource(file.filePath);
          if (!force && existingLabelSource && existingLabelSource.file_mtime === file.mtime && sameSize(existingLabelSource.file_size, file.size)) {
            stats.skipped++;
            continue;
          }
        } else {
          existing = writer.getExistingObject(file.name, file.type);
          // A path change (rename/move) must always be re-indexed, even when the
          // mtime suggests the content is unchanged. Any mtime change counts, not
          // only a newer one: restoring an older copy keeps that copy's time.
          const samePath = existing?.file_path === file.filePath;
          const reread =
            (rereadRelations && RELATION_SOURCE_TYPES.has(file.type)) ||
            (rereadExtensions && file.type === 'Class') ||
            (rereadLabelRefs && LABEL_REF_TYPES.has(file.type)) ||
            (rereadMethods && SIGNATURE_TYPES.has(file.type)) ||
            (rereadMenus && MENU_TYPES.has(file.type)) ||
            (rereadLayout && LAYOUT_TYPES.has(file.type)) ||
            (rereadEnums && file.type === 'Enum') ||
            (rereadEntities && ENTITY_TYPES.has(file.type)) ||
            (rereadMaps && file.type === 'Map') ||
            (rereadMethodSource && methodSource.isSourceType(file.type));
          if (!force && !reread && !overwrites && existing && samePath && existing.file_mtime === file.mtime && sameSize(existing.file_size, file.size)) {
            stats.skipped++;
            continue;
          }
        }
        if (claim) claim.queued = true;
        queue.push({ file, existing, outcome: pool.parse(parseJob(file)) });
      } catch (err) {
        recordFailure(file, err);
        continue;
      }

      if (queue.length >= readAhead) await finish(queue.shift()!);
    }
    while (queue.length > 0) await finish(queue.shift()!);
  } finally {
    commitBatch();
    // Settle what is still queued (an aborted scan) before the workers go.
    await Promise.allSettled(queue.map((pending) => pending.outcome));
    await pool.close();
  }
  notify(true);
  stats.objectFiles = seenObjectFiles.size;

  // Pruning deletes every indexed row whose file was not seen during this scan.
  // That is only safe when the scan itself was trustworthy: an empty, mostly
  // failing, or partially available packages directory usually means a bad or
  // half-mounted source tree, not real deletions.
  const errorRatio = stats.total > 0 ? stats.errors / stats.total : 0;
  // Overlap, not raw scan size: a disjoint tree of similar size must not be
  // treated as covering the existing index.
  const overlapCount = dbUtils.countObjectsWithPaths(preScanObjectPaths, seenObjectFiles);
  // Whether every object left in the index was seen by this scan (prune ran), so a version re-read reached them all.
  let scanCoversIndex = false;
  const bypassMagnitudeGuard = process.env.D365_BYPASS_PRUNE_GUARD === '1';
  if (stats.total === 0) {
    logger.warn('Skipping prune: no files were scanned', { packagesDir });
  } else if (errorRatio > MAX_PRUNE_ERROR_RATIO) {
    logger.warn('Skipping prune: too many files failed to parse', {
      packagesDir,
      total: stats.total,
      errors: stats.errors,
      errorRatio,
    });
  } else if (
    !bypassMagnitudeGuard &&
    preScanObjectCount > 0 &&
    overlapCount < preScanObjectCount * MIN_SCANNED_OBJECT_RATIO
  ) {
    logger.warn(
      `Pruning skipped: only ${overlapCount} of ${preScanObjectCount} existing objects overlap with scanned paths (below ${MIN_SCANNED_OBJECT_RATIO * 100}% threshold)`,
      { packagesDir, overlapCount, preScanObjectCount, minRatio: MIN_SCANNED_OBJECT_RATIO }
    );
  } else {
    const pruned = dbUtils.prune(db, seenObjectFiles, seenLabelFiles);
    scanCoversIndex = true;
    stats.deleted = pruned.objects;
    if (pruned.objects > 0 || pruned.labels > 0 || pruned.xrefs > 0) {
      logger.info('Pruned stale index entries', { ...pruned });
    }
    if (pruned.labels > 0) labelsChanged = true;
  }

  // Deleting or re-reading a label file can drop a row another file still declares.
  if (labelsChanged) {
    // The scan pool is already closed. Apply the same input budget and worker policy to recovery.
    const recovery = createParsePool({ workers: options.indexWorkers, startAfter: 0, storeRawXml: false });
    const recovered = await recoverUnderContributingLabelSources(writer, seenLabelFiles, failedLabels, recovery, stats)
      .finally(() => recovery.close());
    if (recovered > 0) {
      stats.updated += recovered;
      logger.info('Re-applied duplicate labels from other label files', { sources: recovered });
    }
  }

  if (rebuildObjectFts || rebuildLabelFts) {
    logger.info('Rebuilding FTS index', { objects: rebuildObjectFts, labels: rebuildLabelFts });
    if (rebuildObjectFts) {
      dbUtils.createObjectFtsTriggers(db);
      dbUtils.rebuildFts(db);
    }
    if (rebuildLabelFts) {
      dbUtils.createLabelFtsTriggers(db);
      dbUtils.rebuildLabelsFts(db);
    }
    dbUtils.setMeta(db, dbUtils.META_KEYS.ftsPending, '0');
  } else {
    logger.info('Skipping FTS rebuild; changed rows were updated in place');
  }
  if (rebuildLabelTrigram || rebuildNameTrigram) {
    logger.info('Rebuilding trigram indexes', { labels: rebuildLabelTrigram, names: rebuildNameTrigram, languages: searchLanguages });
    if (rebuildLabelTrigram) {
      trigram.rebuildLabelTrigram(db, searchLanguages);
      trigram.createLabelTrigramTriggers(db, searchLanguages);
    }
    if (rebuildNameTrigram) {
      trigram.rebuildNameTrigram(db);
      trigram.createNameTrigramTriggers(db);
    }
    trigram.markTrigramReady(db, searchLanguages);
  }
  if (rebuildSourceTrigram) {
    logger.info('Rebuilding the method source index');
    methodSource.rebuildSourceTrigram(db);
    methodSource.createSourceTrigramTriggers(db);
    methodSource.markMethodSourceReady(db);
  }

  if (objectsWritten > 0 || stats.deleted > 0 || !objectRank.objectRankReady(db)) {
    objectRank.refreshObjectRank(db);
  }

  stats.durationMs = Date.now() - startTime;
  // A partial scan left objects this run did not re-read: keep the signature, menu, layout, enum, entity and map re-reads pending for the next run.
  recordBuildMeta(db, packagesDir, storeRawXml, stats.durationMs, {
    methods: !rereadMethods || scanCoversIndex,
    menus: !rereadMenus || scanCoversIndex,
    layout: !rereadLayout || scanCoversIndex,
    enums: !rereadEnums || scanCoversIndex,
    entities: !rereadEntities || scanCoversIndex,
    maps: !rereadMaps || scanCoversIndex,
  });
  dbUtils.recordIndexCounts(db);
  logger.info('Indexing complete', { ...stats });

  const summary = getIndexStats(db);
  const byType = Object.entries(summary.byType)
    .map(([t, c]) => `${t}=${c}`)
    .join(', ');
  logger.info('Index summary', {
    totalObjects: summary.totalObjects,
    byType: byType || 'none',
    totalLabels: summary.totalLabels,
  });

  return stats;
}

/**
 * Records what this run produced so a deployed copy of the index can report
 * its own provenance. The packages
 * directory is stored as a basename plus a short hash: the full path names the
 * build user's profile folder and every reader of the index can see meta.
 */
/** The short hash of a packages folder that `packages_dir_sha256` records: the full path is never stored. */
export function packagesDirHash(packagesDir: string): string {
  const resolved = path.resolve(packagesDir);
  const normalized = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

function recordBuildMeta(db: Database, packagesDir: string, storeRawXml: boolean, durationMs: number, done: { methods: boolean; menus: boolean; layout: boolean; enums: boolean; entities: boolean; maps: boolean }): void {
  const resolved = path.resolve(packagesDir);
  const hash = packagesDirHash(resolved);
  db.exec('BEGIN');
  try {
    dbUtils.setMeta(db, dbUtils.META_KEYS.builtAt, new Date().toISOString());
    dbUtils.setMeta(db, dbUtils.META_KEYS.serverVersion, VERSION);
    dbUtils.setMeta(db, dbUtils.META_KEYS.packagesDirBasename, path.basename(resolved));
    dbUtils.setMeta(db, dbUtils.META_KEYS.packagesDirHash, hash);
    dbUtils.setMeta(db, dbUtils.META_KEYS.storeRawXml, storeRawXml ? '1' : '0');
    // UDE extracts the SDK under a version-named folder, so the path names the
    // application version. Classic AOS layouts do not, and record nothing.
    const appVersion = detectAppVersionFromPackagesDir(resolved);
    if (appVersion) {
      dbUtils.setMeta(db, dbUtils.META_KEYS.appVersion, appVersion);
      dbUtils.setMeta(db, dbUtils.META_KEYS.appVersionSource, 'packages-dir');
    }
    dbUtils.setMeta(db, dbUtils.META_KEYS.indexDurationMs, String(durationMs));
    dbUtils.setMeta(db, dbUtils.META_KEYS.schemaVersion, String(dbUtils.INDEX_SCHEMA_VERSION));
    dbUtils.setMeta(db, dbUtils.META_KEYS.relationsVersion, String(dbUtils.RELATIONS_VERSION));
    dbUtils.setMeta(db, dbUtils.META_KEYS.extensionsVersion, String(dbUtils.EXTENSIONS_VERSION));
    dbUtils.setMeta(db, dbUtils.META_KEYS.labelRefsVersion, String(dbUtils.LABEL_REFS_VERSION));
    if (done.menus) dbUtils.setMeta(db, dbUtils.META_KEYS.menusVersion, String(dbUtils.MENUS_VERSION));
    if (done.layout) dbUtils.setMeta(db, dbUtils.META_KEYS.layoutVersion, String(dbUtils.LAYOUT_VERSION));
    if (done.enums) dbUtils.setMeta(db, dbUtils.META_KEYS.enumsVersion, String(dbUtils.ENUMS_VERSION));
    if (done.entities) dbUtils.setMeta(db, dbUtils.META_KEYS.entitiesVersion, String(dbUtils.ENTITIES_VERSION));
    if (done.maps) dbUtils.setMeta(db, dbUtils.META_KEYS.mapsVersion, String(dbUtils.MAPS_VERSION));
    if (done.methods) dbUtils.setMeta(db, dbUtils.META_KEYS.methodsVersion, String(dbUtils.METHODS_VERSION));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export interface IndexStatsSummary {
  totalObjects: number;
  byType: Record<string, number>;
  totalLabels: number;
  /** When `buildIndex` last completed on this database, or null if never recorded. */
  builtAt: string | null;
  /** Alias of `builtAt`, kept for callers that read the previous field name. */
  lastIndexed: string | null;
  serverVersion: string | null;
  storeRawXml: boolean | null;
  usageSnapshot: { status: string; importedAt: string | null; rowCount: number | null };
  /** The four-part D365 application version the index describes, or null when it is unknown. */
  applicationVersion: string | null;
  /** Where `applicationVersion` came from (`packages-dir`, …), `configured` for the server's own setting, or null. */
  applicationVersionSource: string | null;
}

/** Object and label counts of an index: two scans of covering indexes, cheap even for a full installation. */
export function countIndexRows(db: Database): { objects: number; labels: number } {
  const objects = (db.prepare(`SELECT COUNT(*) as count FROM ax_objects`).get() as { count: number }).count;
  const labels = (db.prepare(`SELECT COUNT(*) as count FROM ax_labels`).get() as { count: number }).count;
  return { objects, labels };
}

export interface IndexApplicationVersion {
  version: string | null;
  source: string | null;
}

/**
 * The application version an index describes, exactly as the session instructions state it: the version recorded
 * in the index, else `configuredVersion` (the server's own setting), read as a four-part version and shown in
 * its normalised form. Anything that is not a four-part version is unknown, with no source: nothing is guessed,
 * and the result can safely go into a header. A version recorded without its source has a null source.
 */
export function readIndexApplicationVersion(db: Database, configuredVersion?: string | null): IndexApplicationVersion {
  const recorded = dbUtils.getMeta(db, dbUtils.META_KEYS.appVersion);
  const version = parseAppVersion(recorded || configuredVersion || null)?.text ?? null;
  if (version === null) return { version: null, source: null };
  return { version, source: recorded ? dbUtils.getMeta(db, dbUtils.META_KEYS.appVersionSource) : 'configured' };
}

/** The schema version recorded in the index, or null when it is missing or not a positive integer. */
export function readIndexSchemaVersion(db: Database): number | null {
  const text = dbUtils.getMeta(db, dbUtils.META_KEYS.schemaVersion);
  // Digits only: Number() would also accept '0x10', '1e1' and ' 7 '.
  const recorded = text !== null && /^[0-9]+$/.test(text) ? Number(text) : NaN;
  return Number.isSafeInteger(recorded) && recorded > 0 ? recorded : null;
}

export interface IndexStatsOptions {
  /** The server's own application version setting, used when the index records none. */
  configuredApplicationVersion?: string | null;
  /** Count objects and labels now instead of reading the counts the last run recorded. */
  live?: boolean;
}

export function getIndexStats(db: Database, options: IndexStatsOptions = {}): IndexStatsSummary {
  // Counts recorded by the last index run or snapshot; counted live when a write has invalidated them since,
  // or the index predates them. `live` always counts (a snapshot verifies its copy against these numbers).
  const counts = (options.live ? null : dbUtils.readIndexCounts(db)) ?? dbUtils.computeIndexCounts(db);
  const { objects: totalObjects, labels: totalLabels } = counts;
  const byType: Record<string, number> = {};
  for (const type of Object.keys(counts.byType).sort()) byType[type] = counts.byType[type];

  const builtAt = dbUtils.getMeta(db, dbUtils.META_KEYS.builtAt);
  const storeRawXml = dbUtils.getMeta(db, dbUtils.META_KEYS.storeRawXml);
  const usage = getUsageSnapshotStatus(db) as { status: string; importedAt?: string; rowCount?: number };
  const applicationVersion = readIndexApplicationVersion(db, options.configuredApplicationVersion);

  return {
    totalObjects,
    byType,
    totalLabels,
    builtAt,
    lastIndexed: builtAt,
    serverVersion: dbUtils.getMeta(db, dbUtils.META_KEYS.serverVersion),
    storeRawXml: storeRawXml === null ? null : storeRawXml === '1',
    usageSnapshot: {
      status: usage.status,
      importedAt: usage.importedAt ?? null,
      rowCount: usage.rowCount ?? null,
    },
    applicationVersion: applicationVersion.version,
    applicationVersionSource: applicationVersion.source,
  };
}
