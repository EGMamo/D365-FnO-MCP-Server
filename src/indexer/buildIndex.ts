import type { Database } from './db.js';
import { compareCollisionCandidates, parseLabelFileName, scanPackagesDir, type ScanOptions, type ScannedFile } from './scanner.js';
import * as dbUtils from './db.js';
import * as parser from './parser.js';
import * as trigram from './trigram.js';
import { runtimeTuning } from '../runtimeTuning.js';
import { getUsageSnapshotStatus } from './xrefUsage.js';
import { extensionBaseName } from '../security/model.js';
import fs from 'fs/promises';
import path from 'path';
import { createHash } from 'crypto';
import { logger } from '../utils/logger.js';
import { detectAppVersionFromPackagesDir, parseAppVersion } from './appVersion.js';
import { VERSION } from '../version.js';
import { extractExtensionPoints, type ExtensionPoint } from '../xpp/extensionPoints.js';
import { extractLabelRefs } from '../xpp/labelRefs.js';
import { extractFormMethodSources, extractMethodSources } from '../xpp/scanner.js';

/** Above this share of failed parses the scan is treated as untrustworthy and pruning is skipped. */
const MAX_PRUNE_ERROR_RATIO = 0.5;

/** Minimum share of the already-indexed objects a scan must overlap before pruning is allowed. */
const MIN_SCANNED_OBJECT_RATIO = 0.5;

/**
 * One `ax_xref` row per extended object: `extension_of` from a Chain of Command class, `event_handler` from a
 * class with handlers for it. find_references and analyze_impact then list the extension classes.
 */
function extensionXrefs(className: string, points: ExtensionPoint[]): dbUtils.XrefInput[] {
  const seen = new Set<string>();
  const out: dbUtils.XrefInput[] = [];
  for (const p of points) {
    const xrefKind = p.kind === 'coc' ? 'extension_of' : 'event_handler';
    const key = `${xrefKind}|${p.targetType}|${p.targetName.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ fromType: 'Class', fromName: className, toType: p.targetType, toName: p.targetName, xrefKind });
  }
  return out;
}

/** Object types whose method source is scanned for label references; re-read once by an index that predates `ax_label_refs`. */
const LABEL_REF_TYPES = new Set(['Class', 'Table', 'TableExtension', 'Form', 'DataEntity', 'View', 'Map', 'Query']);

/** Label references in an object's method source; form methods are named by owner (`DataSource.method`). */
function labelRefsOf(type: string, content: string): dbUtils.LabelRefInput[] {
  if (!content.includes('@')) return [];
  const methods =
    type === 'Form'
      ? extractFormMethodSources(content).map((m) => ({ name: m.qualifiedName, source: m.source }))
      : extractMethodSources(content);
  return extractLabelRefs(methods);
}

/** Object types whose files declare relations; re-read once by an index that predates `ax_relations`. */
const RELATION_SOURCE_TYPES = new Set(['Table', 'TableExtension', 'DataEntity', 'DataEntityExtension']);

function tableRelationRows(owner: string, relations: parser.AxRelation[]): dbUtils.RelationInput[] {
  return relations.map((r) => ({ kind: 'table', owner, ...r }));
}

function entityRelationRows(owner: string, relations: parser.AxRelation[]): dbUtils.RelationInput[] {
  return relations.map((r) => ({ kind: 'entity', owner, ...r }));
}

function entityJoinRows(owner: string, joins: parser.AxDataSourceJoin[]): dbUtils.RelationInput[] {
  return joins.map((j) => ({
    kind: 'datasource',
    owner,
    name: j.dataSource,
    related: j.table,
    constraints: j.constraints,
    extra: {
      parentDataSource: j.parentDataSource,
      parentTable: j.parentTable,
      dataSource: j.dataSource,
      joinMode: j.joinMode,
      relationName: j.relationName,
    },
  }));
}

/** Files written per transaction. */
const INDEX_BATCH_FILES = 500;

/** Files read from disk ahead of the one being parsed and written. */
const READ_AHEAD = 32;

interface PendingFile {
  file: ScannedFile;
  existing: dbUtils.ExistingObjectRow | undefined;
  read: Promise<{ content?: string; error?: unknown }>;
}

/** Settles with the error instead of rejecting, so a queued read never goes unhandled. */
function readContent(filePath: string): PendingFile['read'] {
  return fs.readFile(filePath, 'utf-8').then(
    (content) => ({ content }),
    (error: unknown) => ({ error })
  );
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
}

function shouldStoreRawXml(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.D365_INDEX_STORE_RAW_XML;
  if (value === undefined) return true;
  return !['0', 'false', 'no', 'off'].includes(value.trim().toLowerCase());
}

/** Labels of one `.label.txt` file, with the language and ids its file name implies. */
function readLabelFile(filePath: string, content: string): dbUtils.LabelInput[] {
  const { labelFileId, language } = parseLabelFileName(filePath);
  return parser.parseLabels(content, labelFileId).map((l) => ({ ...l, language }));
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
  stats: IndexStats
): Promise<number> {
  let recovered = 0;
  for (const filePath of seenLabelFiles) {
    const source = writer.getLabelSource(filePath);
    if (!source || source.label_count === 0) continue;
    if (writer.countLabelsFromSource(filePath) >= source.label_count) continue;

    try {
      const content = await fs.readFile(filePath, 'utf-8');
      const labels = readLabelFile(filePath, content);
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
  const storeRawXml = shouldStoreRawXml();
  let labelsChanged = false;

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

  // Older indexes keyed labels differently; drop them so every label file is read again.
  if (relabel) {
    db.exec('DELETE FROM ax_labels; DELETE FROM ax_label_sources;');
    if (hasLabels) {
      logger.info('Re-reading all label files: the index was built by an older version', { schemaVersion: builtSchema });
    }
  }

  const recordFailure = (file: ScannedFile, err: unknown) => {
    stats.errors++;
    stats.errorsByType[file.type] = (stats.errorsByType[file.type] ?? 0) + 1;
    logger.error('Failed to index file', { filePath: file.filePath, message: String(err) });
  };

  const writeObject = (file: ScannedFile, existing: dbUtils.ExistingObjectRow | undefined, content: string) => {
    // Keep the previous mtime until parsing succeeds, so a failed parse does not
    // permanently poison the incremental index by marking the object as up to date.
    const xrefs: dbUtils.XrefInput[] = [];

    writer.runInTransaction(() => {
      const objectId = writer.upsertObject({
        type: file.type,
        name: file.name,
        package: file.package,
        model: file.model,
        file_path: file.filePath,
        raw_xml: storeRawXml ? content : null,
        file_mtime: existing?.file_mtime ?? 0
      });

      switch (file.type) {
        case 'Table': {
          const parsed = parser.parseAxTable(content, file.name, file.package);
          writer.upsertFields(objectId, parsed.fields);
          writer.upsertMethods(objectId, parsed.methods);
          writer.upsertProperties(objectId, {
            label: parsed.label,
            extends: parsed.extends,
            saveDataPerCompany: parsed.saveDataPerCompany,
            indexes: parsed.indexes.join(','),
          });
          writer.upsertRelations(objectId, tableRelationRows(file.name, parsed.relations));
          if (parsed.extends) {
            xrefs.push({ fromType: 'Table', fromName: file.name, toType: 'Table', toName: parsed.extends, xrefKind: 'extends' });
          }
          for (const f of parsed.fields) {
            if (f.edt) {
              xrefs.push({ fromType: 'Table', fromName: file.name, toType: 'Edt', toName: f.edt, xrefKind: 'uses' });
            }
          }
          break;
        }
        case 'TableExtension': {
          const parsed = parser.parseAxTableExtension(content, file.name, file.package);
          writer.upsertFields(objectId, parsed.fields);
          writer.upsertProperties(objectId, { indexes: parsed.indexes.join(',') });
          const baseTable = file.name.split('.')[0];
          writer.upsertRelations(objectId, tableRelationRows(baseTable || file.name, parsed.relations));
          if (baseTable && baseTable !== file.name) {
            xrefs.push({ fromType: 'TableExtension', fromName: file.name, toType: 'Table', toName: baseTable, xrefKind: 'extends' });
          }
          for (const f of parsed.fields) {
            if (f.edt) {
              xrefs.push({ fromType: 'TableExtension', fromName: file.name, toType: 'Edt', toName: f.edt, xrefKind: 'uses' });
            }
          }
          break;
        }
        case 'FormExtension':
        case 'EdtExtension':
        case 'EnumExtension':
        case 'DataEntityExtension':
        case 'QueryExtension':
        case 'MenuExtension':
        case 'MenuItemDisplayExtension':
        case 'MenuItemActionExtension':
        case 'MenuItemOutputExtension': {
          if (file.type === 'EnumExtension') {
            writer.upsertEnumValues(objectId, parser.parseAxEnum(content, file.name, file.package).values);
          }
          if (file.type === 'DataEntityExtension') {
            const baseEntity = file.name.split('.')[0] || file.name;
            writer.upsertRelations(objectId, [
              ...entityRelationRows(baseEntity, parser.parseAxDataEntityRelations(content)),
              ...entityJoinRows(baseEntity, parser.parseAxDataEntityJoins(content)),
            ]);
          }
          // Extensions are named Base.Suffix; link them to the object they extend.
          const baseType = file.type.slice(0, -'Extension'.length);
          const baseName = file.name.split('.')[0];
          if (baseName && baseName !== file.name) {
            xrefs.push({ fromType: file.type, fromName: file.name, toType: baseType, toName: baseName, xrefKind: 'extends' });
          }
          break;
        }
        case 'Service': {
          const parsed = parser.parseAxService(content, file.name, file.package);
          writer.upsertProperties(objectId, {
            class: parsed.className,
            externalName: parsed.externalName,
            operations: parsed.operations.map((o) => o.method || o.name).join(','),
          });
          if (parsed.className) {
            xrefs.push({ fromType: 'Service', fromName: file.name, toType: 'Class', toName: parsed.className, xrefKind: 'service_class' });
          }
          break;
        }
        case 'ServiceGroup': {
          const parsed = parser.parseAxServiceGroup(content, file.name, file.package);
          for (const service of parsed.services) {
            xrefs.push({ fromType: 'ServiceGroup', fromName: file.name, toType: 'Service', toName: service, xrefKind: 'group_service' });
          }
          break;
        }
        case 'View': {
          const parsed = parser.parseAxView(content, file.name, file.package);
          writer.upsertFields(objectId, parsed.fields);
          writer.upsertDataSources(objectId, parsed.dataSources);
          writer.upsertProperties(objectId, { label: parsed.label });
          for (const ds of parsed.dataSources) {
            if (ds.table) {
              xrefs.push({ fromType: 'View', fromName: file.name, toType: 'Table', toName: ds.table, xrefKind: 'datasource' });
            }
          }
          break;
        }
        case 'Map': {
          const parsed = parser.parseAxMap(content, file.name, file.package);
          writer.upsertFields(objectId, parsed.fields);
          writer.upsertProperties(objectId, { label: parsed.label });
          for (const table of parsed.mappings) {
            xrefs.push({ fromType: 'Map', fromName: file.name, toType: 'Table', toName: table, xrefKind: 'maps' });
          }
          break;
        }
        case 'Class': {
          const parsed = parser.parseAxClass(content, file.name, file.package);
          writer.upsertMethods(objectId, parsed.methods);
          writer.upsertProperties(objectId, {
            extends: parsed.extends,
            implements: parsed.implements.join(','),
            isAbstract: parsed.isAbstract,
            isFinal: parsed.isFinal,
          });
          if (parsed.extends) {
            xrefs.push({ fromType: 'Class', fromName: file.name, toType: 'Class', toName: parsed.extends, xrefKind: 'extends' });
          }
          for (const iface of parsed.implements) {
            xrefs.push({ fromType: 'Class', fromName: file.name, toType: 'Class', toName: iface, xrefKind: 'implements' });
          }
          const points = extractExtensionPoints(parsed.declaration, parsed.methodSources);
          writer.upsertExtensionPoints(objectId, file.name, points);
          xrefs.push(...extensionXrefs(file.name, points));
          break;
        }
        case 'Enum': {
          const parsed = parser.parseAxEnum(content, file.name, file.package);
          writer.upsertEnumValues(objectId, parsed.values);
          writer.upsertProperties(objectId, { label: parsed.label, isExtensible: parsed.isExtensible });
          break;
        }
        case 'Form': {
          const parsed = parser.parseAxForm(content, file.name, file.package);
          writer.upsertDataSources(objectId, parsed.dataSources);
          writer.upsertFormControls(objectId, parsed.controls);
          writer.upsertProperties(objectId, {
            pattern: parsed.pattern,
            patternVersion: parsed.patternVersion,
            caption: parsed.caption,
          });
          for (const ds of parsed.dataSources) {
            if (ds.table) {
              xrefs.push({ fromType: 'Form', fromName: file.name, toType: 'Table', toName: ds.table, xrefKind: 'datasource' });
            }
          }
          break;
        }
        case 'Query': {
          const parsed = parser.parseAxQuery(content, file.name, file.package);
          writer.upsertDataSources(objectId, parsed.dataSources);
          writer.upsertProperties(objectId, { title: parsed.title });
          for (const ds of parsed.dataSources) {
            if (ds.table) {
              xrefs.push({ fromType: 'Query', fromName: file.name, toType: 'Table', toName: ds.table, xrefKind: 'datasource' });
            }
          }
          break;
        }
        case 'DataEntity': {
          const parsed = parser.parseAxDataEntity(content, file.name, file.package);
          writer.upsertFields(objectId, parsed.fields);
          writer.upsertDataSources(objectId, parsed.dataSources);
          writer.upsertProperties(objectId, {
            publicEntityName: parsed.publicEntityName,
            publicCollectionName: parsed.publicCollectionName,
            stagingTable: parsed.stagingTable,
            primaryKey: parsed.primaryKey,
            isPublic: parsed.isPublic,
            isReadOnly: parsed.isReadOnly,
            entityCategory: parsed.entityCategory,
            label: parsed.label,
          });
          writer.upsertRelations(objectId, [
            ...entityRelationRows(file.name, parsed.relations),
            ...entityJoinRows(file.name, parsed.joins),
          ]);
          for (const ds of parsed.dataSources) {
            if (ds.table) {
              xrefs.push({ fromType: 'DataEntity', fromName: file.name, toType: 'Table', toName: ds.table, xrefKind: 'datasource' });
            }
          }
          break;
        }
        case 'Edt': {
          const parsed = parser.parseAxEdt(content, file.name, file.package);
          writer.upsertProperties(objectId, {
            extends: parsed.extends,
            label: parsed.labelId,
            helpText: parsed.helpText,
            stringSize: parsed.stringSize,
            edtType: parsed.edtType,
          });
          if (parsed.extends) {
            xrefs.push({ fromType: 'Edt', fromName: file.name, toType: 'Edt', toName: parsed.extends, xrefKind: 'extends' });
          }
          break;
        }
        case 'SecurityRole':
        case 'SecurityRoleExtension': {
          const parsed = parser.parseAxSecurityRole(content, file.name, file.package);
          writer.upsertProperties(objectId, { label: parsed.label, description: parsed.description });
          const from = { fromType: file.type, fromName: file.name };
          for (const duty of parsed.duties) {
            xrefs.push({ ...from, toType: 'SecurityDuty', toName: duty, xrefKind: 'role_duty' });
          }
          for (const priv of parsed.privileges) {
            xrefs.push({ ...from, toType: 'SecurityPrivilege', toName: priv, xrefKind: 'role_privilege' });
          }
          for (const role of parsed.subRoles) {
            xrefs.push({ ...from, toType: 'SecurityRole', toName: role, xrefKind: 'subrole' });
          }
          if (file.type === 'SecurityRoleExtension') {
            xrefs.push({ ...from, toType: 'SecurityRole', toName: extensionBaseName(file.name), xrefKind: 'extends' });
          }
          break;
        }
        case 'SecurityDuty':
        case 'SecurityDutyExtension': {
          const parsed = parser.parseAxSecurityDuty(content, file.name, file.package);
          writer.upsertProperties(objectId, { label: parsed.label, description: parsed.description });
          for (const priv of parsed.privileges) {
            xrefs.push({ fromType: file.type, fromName: file.name, toType: 'SecurityPrivilege', toName: priv, xrefKind: 'duty_privilege' });
          }
          if (file.type === 'SecurityDutyExtension') {
            xrefs.push({ fromType: file.type, fromName: file.name, toType: 'SecurityDuty', toName: extensionBaseName(file.name), xrefKind: 'extends' });
          }
          break;
        }
        case 'SecurityPrivilege': {
          const parsed = parser.parseAxSecurityPrivilege(content, file.name, file.package);
          writer.upsertProperties(objectId, { label: parsed.label, description: parsed.description });
          writer.upsertSecurityGrants(objectId, parsed.grants);
          for (const g of parsed.grants) {
            xrefs.push({
              fromType: 'SecurityPrivilege',
              fromName: file.name,
              toType: g.objectType,
              toName: g.objectName,
              xrefKind: g.kind === 'dataentity' ? 'entity_permission' : 'entrypoint',
            });
          }
          break;
        }
        case 'MenuItemDisplay':
        case 'MenuItemAction':
        case 'MenuItemOutput': {
          const parsed = parser.parseAxMenuItem(content, file.type, file.name);
          writer.upsertProperties(objectId, {
            label: parsed.label,
            object: parsed.object,
            objectType: parsed.objectType,
            configurationKey: parsed.configurationKey,
            linkedPermissionObject: parsed.linkedPermissionObject,
          });
          if (parsed.object) {
            xrefs.push({ fromType: file.type, fromName: file.name, toType: parsed.objectType, toName: parsed.object, xrefKind: 'menuitem_target' });
          }
          break;
        }
      }

      if (LABEL_REF_TYPES.has(file.type)) writer.upsertLabelRefs(objectId, labelRefsOf(file.type, content));

      writer.deleteXrefsFrom(file.type, file.name);
      writer.upsertXrefs(xrefs);

      writer.updateObjectMtime(file.mtime, objectId);
    });
  };

  // Files are written in batches of INDEX_BATCH_FILES per transaction; each
  // file is a savepoint inside it, so a failed parse still rolls back alone.
  let batchFiles = 0;
  const commitBatch = () => {
    batchFiles = 0;
    if (db.isTransaction) db.exec('COMMIT');
  };

  // Up to READ_AHEAD files are read from disk while earlier ones are parsed and written.
  const queue: PendingFile[] = [];
  const finish = async ({ file, existing, read }: PendingFile) => {
    try {
      const { content, error } = await read;
      if (content === undefined) throw error;
      if (!db.isTransaction) db.exec('BEGIN');
      if (file.type === 'Label') {
        const labels = readLabelFile(file.filePath, content);
        writer.runInTransaction(() => {
          writer.upsertLabels(labels, file.filePath);
          writer.updateLabelSourceMtime(file.filePath, file.mtime, labels.length);
        });
        stats.updated++;
        labelsChanged = true;
      } else {
        writeObject(file, existing, content);
        if (!existing) stats.added++;
        else stats.updated++;
      }
    } catch (err) {
      recordFailure(file, err);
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
    for await (const file of scanPackagesDir(packagesDir, options)) {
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
          if (!force && existingLabelSource && existingLabelSource.file_mtime === file.mtime) {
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
            (rereadLabelRefs && LABEL_REF_TYPES.has(file.type));
          if (!force && !reread && !overwrites && existing && samePath && existing.file_mtime === file.mtime) {
            stats.skipped++;
            continue;
          }
        }
        if (claim) claim.queued = true;
        queue.push({ file, existing, read: readContent(file.filePath) });
      } catch (err) {
        recordFailure(file, err);
        continue;
      }

      if (queue.length >= READ_AHEAD) await finish(queue.shift()!);
    }
    while (queue.length > 0) await finish(queue.shift()!);
  } finally {
    commitBatch();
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
    stats.deleted = pruned.objects;
    if (pruned.objects > 0 || pruned.labels > 0 || pruned.xrefs > 0) {
      logger.info('Pruned stale index entries', { ...pruned });
    }
    if (pruned.labels > 0) labelsChanged = true;
  }

  // Deleting or re-reading a label file can drop a row another file still declares.
  if (labelsChanged) {
    const recovered = await recoverUnderContributingLabelSources(writer, seenLabelFiles, stats);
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

  stats.durationMs = Date.now() - startTime;
  recordBuildMeta(db, packagesDir, storeRawXml, stats.durationMs);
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
function recordBuildMeta(db: Database, packagesDir: string, storeRawXml: boolean, durationMs: number): void {
  const resolved = path.resolve(packagesDir);
  const normalized = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 16);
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
