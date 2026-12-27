import type { Database } from './db.js';
import { prepareCached } from './db.js';
import { refreshObjectRank } from './objectRank.js';

export interface UsageRef {
  sourceType: string;
  sourceName: string;
  /** The source member when it is a method (`DataSource.method` for a method nested in a form part). */
  sourceMethod?: string;
  /** The source member when it is anything but a method (a field, a control, a field group), with its kind. */
  sourceMember?: string;
  sourceMemberKind?: string;
  targetType?: string;
  targetName: string;
  targetMethod?: string;
  /** The target member when it is anything but a method: `Field`, `EnumValue`, or the path's own word. */
  targetMember?: string;
  targetMemberKind?: string;
  referenceKind: string;
  sourceLine?: number;
  sourceColumn?: number;
  occurrenceCount?: number;
  sourceTable: string;
  raw: Record<string, unknown>;
  /**
   * Import only: the `dbo.Names` ids of the two ends, when the source has them. The import then keys its name
   * table on the id instead of the text, which keeps a 30 million row import in a few hundred MB of memory.
   */
  sourceNameId?: number;
  targetNameId?: number;
}

const value = (row: Record<string, unknown>, names: string[]): string => {
  const key = Object.keys(row).find((k) => names.includes(k.toLowerCase()));
  const v = key ? row[key] : '';
  return v === null || v === undefined ? '' : String(v);
};

const numberValue = (row: Record<string, unknown>, names: string[]): number | undefined => {
  const v = value(row, names);
  if (!v || Number.isNaN(Number(v))) return undefined;
  return Number(v);
};

const PATH_TYPES: Record<string, string> = {
  classes: 'Class',
  tables: 'Table',
  tableextensions: 'TableExtension',
  maps: 'Map',
  mapextensions: 'MapExtension',
  views: 'View',
  viewextensions: 'ViewExtension',
  forms: 'Form',
  formextensions: 'FormExtension',
  queries: 'Query',
  queryextensions: 'QueryExtension',
  dataentities: 'DataEntity',
  dataentity: 'DataEntity',
  dataentityviews: 'DataEntity',
  dataentityviewextensions: 'DataEntityExtension',
  enums: 'Enum',
  enumextensions: 'EnumExtension',
  edts: 'Edt',
  extendeddatatypes: 'Edt',
  extendeddatatypeextensions: 'EdtExtension',
  reports: 'Report',
  ssrsreports: 'SSRSReport',
  menus: 'Menu',
  menuitems: 'MenuItem',
  menuitemdisplay: 'MenuItemDisplay',
  menuitemdisplays: 'MenuItemDisplay',
  menuitemoutput: 'MenuItemOutput',
  menuitemoutputs: 'MenuItemOutput',
  menuitemaction: 'MenuItemAction',
  menuitemactions: 'MenuItemAction',
  jobs: 'Job',
  services: 'Service',
  servicegroups: 'ServiceGroup',
  cues: 'Cue',
  cuegroups: 'CueGroup',
  infoparts: 'InfoPart',
  formparts: 'FormPart',
  privileges: 'Privilege',
  duties: 'Duty',
  roles: 'Role',
  securityprivileges: 'SecurityPrivilege',
  securityduties: 'SecurityDuty',
  securityroles: 'SecurityRole',
  policies: 'Policy',
  securitykeys: 'SecurityKey',
  labels: 'Label',
  workflowtemplates: 'WorkflowType',
};

// dbo.References.Kind is the compiler CrossReferenceKind enum, not the
// Dynamics.AX.Application.xRefKind metadata enum.
const REFERENCE_KIND_NAMES: Record<string, string> = {
  '0': 'Any',
  '1': 'MethodCall',
  '2': 'TypeReference',
  '3': 'InterfaceImplementation',
  '4': 'ClassExtended',
  '5': 'TestCall',
  '6': 'Property',
  '7': 'Attribute',
  '8': 'TestHelperCall',
  '9': 'Tag',
  '10': 'MethodOverride',
};

/** Roots of the metadata provider's paths (`Table/CustTable/...`) whose name differs from the index's type name. */
const METADATA_TYPES: Record<string, string> = {
  dataentityview: 'DataEntity',
  dataentityviewextension: 'DataEntityExtension',
  querysimple: 'Query',
  querycomposite: 'Query',
  querysimpleextension: 'QueryExtension',
  workflowtemplate: 'WorkflowType',
};

const MEMBER_KINDS: Record<string, string> = {
  methods: 'Method',
  method: 'Method',
  fields: 'Field',
  datafields: 'Field',
  enumvalues: 'EnumValue',
  enumvalue: 'EnumValue',
  dataentityviewmappedfield: 'Field',
  dataentityviewunmappedfield: 'Field',
};

/** `Classes` to `Class`, `Queries` to `Query`; a word that is not a plural stays as it is. */
function singular(word: string): string {
  if (/ies$/.test(word)) return `${word.slice(0, -3)}y`;
  if (/(?:sses|xes)$/.test(word)) return word.slice(0, -2);
  return /[^s]s$/.test(word) ? word.slice(0, -1) : word;
}

function memberKind(segment: string, compilerPath: boolean): string {
  const lower = segment.toLowerCase();
  const known = MEMBER_KINDS[lower];
  if (known) return known;
  // Table/X/TableFieldString/F, View/X/ViewFieldBound/F: typed field nodes of the metadata provider.
  if (/^(?:tablefield(?!group)|viewfield)/.test(lower)) return 'Field';
  return compilerPath ? singular(segment) : segment;
}

export interface UsagePathName {
  type: string;
  name: string;
  memberKind?: string;
  member?: string;
}

/**
 * Reads the two path grammars of `dbo.Names`. The compiler writes `/Classes/SalesFormLetter/Methods/run` (plural
 * roots, a leading slash); the metadata provider writes `Table/CustTable/TableFieldString/AccountNum` or
 * `Form/CustTable/FormDesign/FormDesign?Caption` (singular roots, typed nodes, the property after `?`). After the
 * object come kind and name pairs: the member is the names joined by a dot (`CustTable_ds.init`,
 * `run.localFunction`) and its kind is the last pair's. A path with one part only is not understood and keeps its
 * whole text as the name, with no type.
 */
export function parseUsagePath(path: string): UsagePathName {
  const compilerPath = /^[\\/]/.test(path);
  const parts = path.split(/[\\/]/).filter(Boolean);
  if (parts.length < 2) return { type: '', name: path };
  const last = parts.length - 1;
  const property = parts[last].indexOf('?');
  if (property > 0) parts[last] = parts[last].slice(0, property);
  const root = parts[0];
  const rootKey = root.toLowerCase();
  const type = (Object.hasOwn(PATH_TYPES, rootKey) ? PATH_TYPES[rootKey] : undefined)
    ?? (Object.hasOwn(METADATA_TYPES, rootKey) ? METADATA_TYPES[rootKey] : undefined)
    ?? (/^edt[a-z0-9]+$/.test(rootKey) && !compilerPath ? 'Edt' : compilerPath ? singular(root) : root);
  const name = parts[1];
  if (parts.length === 2) return { type, name };
  const members: string[] = [];
  let kind = '';
  for (let i = 2; i < parts.length; i += 2) {
    // A part without a partner is a function nested in a method: /Classes/C/Methods/run/localFunction.
    if (i === last) members.push(parts[i]);
    else {
      kind = parts[i];
      members.push(parts[i + 1]);
    }
  }
  return { type, name, memberKind: kind ? memberKind(kind, compilerPath) : 'Method', member: members.join('.') };
}

/** Whether a path is in the metadata provider's grammar: no leading slash and a singular root (`Table/...`). */
function isMetadataPath(path: string): boolean {
  if (/^[\\/]/.test(path)) return false;
  const parts = path.split(/[\\/]/).filter(Boolean);
  if (parts.length < 2) return false;
  const root = parts[0].toLowerCase();
  // `Classes/Caller/Methods/run` without its slash is still a compiler path.
  return !(Object.hasOwn(PATH_TYPES, root) && root.endsWith('s'));
}

/**
 * The lower-cased object name a compiler path names, by the same parse the import normalizes rows with, so a SQL-side
 * filter on Names paths keeps exactly the rows whose normalized source or target is that object.
 */
export function xrefPathObjectKey(path: string): string {
  return parseUsagePath(path).name.toLowerCase();
}

function normalizeReferenceKind(value: string, sourceTable: string): string {
  const normalized = value.trim();
  if (!normalized) return sourceTable;
  const kind = REFERENCE_KIND_NAMES[normalized];
  if (kind) return kind;
  return /^\d+$/.test(normalized) ? `Unknown(${normalized})` : normalized;
}

const nameId = (text: string): number | undefined => (/^\d{1,15}$/.test(text) ? Number(text) : undefined);

/** Normalizes one compiler-xref row. Unknown vendor columns are retained in raw. */
export function normalizeUsageRow(
  row: Record<string, unknown>,
  sourceTable: string,
  names: Map<string, string> = new Map()
): UsageRef | null {
  const sourcePath = value(row, ['sourcepath', 'source_name', 'sourcename', 'referencingname']);
  const targetPath = value(row, ['targetpath', 'target_name', 'targetname', 'referencedname', 'referencename']);
  const sourceId = value(row, ['sourceid', 'source_id']);
  const targetId = value(row, ['targetid', 'target_id', 'refid', 'referenceid']);
  const sourceText = sourcePath || names.get(sourceId) || '';
  // A metadata node that points at something (a form control, a field group entry, an entity's mapped field) is
  // reported as its object: "form CustTable uses this field" is the answer, and the node paths are two thirds of
  // all names for a tenth of the references.
  const metadataSource = isMetadataPath(sourceText);
  const parsedSource = parseUsagePath(sourceText);
  const source = metadataSource ? { type: parsedSource.type, name: parsedSource.name } as UsagePathName : parsedSource;
  const target = parseUsagePath(targetPath || names.get(targetId) || '');
  const sourceName = source.name || value(row, ['sourcetable', 'sourceclass', 'sourcemethod', 'fromname']);
  const targetName = target.name || value(row, ['reftable', 'refclass', 'refmethod', 'toname']);
  if (!sourceName || !targetName) return null;

  const sourceMethod = (source.memberKind === 'Method' ? source.member : undefined) || value(row, ['sourcemethod', 'frommethod']) || undefined;
  const targetMethod = (target.memberKind === 'Method' ? target.member : undefined) || value(row, ['targetmethod', 'tomethod', 'refmethod']) || undefined;
  const ref: UsageRef = {
    sourceType: source.type || value(row, ['sourcetype', 'fromtype']) || 'Unknown',
    sourceName,
    sourceMethod,
    targetType: target.type || value(row, ['targettype', 'totype', 'reftype']) || undefined,
    targetName,
    targetMethod,
    referenceKind: normalizeReferenceKind(value(row, ['kind', 'referencekind', 'reftype', 'type']), sourceTable),
    sourceLine: numberValue(row, ['line', 'sourceline']),
    sourceColumn: numberValue(row, ['column', 'sourcecolumn']),
    occurrenceCount: numberValue(row, ['count', 'occurrencecount']),
    sourceTable,
    raw: row,
  };
  if (!sourceMethod && source.member) { ref.sourceMember = source.member; ref.sourceMemberKind = source.memberKind; }
  if (!targetMethod && target.member) { ref.targetMember = target.member; ref.targetMemberKind = target.memberKind; }
  // The ids identify a name only when the path came from the row itself (the joined modern schema).
  // A metadata source stands for its object, which many paths share, so it is keyed by its text instead.
  if (sourcePath && targetPath) {
    if (!metadataSource) ref.sourceNameId = nameId(sourceId);
    ref.targetNameId = nameId(targetId);
  }
  return ref;
}

/**
 * How this database stores usages. `compact` is the current storage (names once, references as integers); `flat` is
 * the one-row-per-reference text table of earlier versions, still read until the next import replaces it; `none` is a
 * database from before usages existed. Names resolve the way a query's would (temp, main, then attached in order),
 * so this is right on the gateway's layered connection too.
 */
export type UsageLayout = 'compact' | 'flat' | 'none';

export function usageLayout(db: Database): UsageLayout {
  const row = prepareCached(db, `
    SELECT l.type AS type FROM pragma_table_list('ax_usage_refs') l
    LEFT JOIN pragma_database_list d ON d.name = l.schema
    ORDER BY CASE l.schema WHEN 'temp' THEN -1 ELSE COALESCE(d.seq, 1000000) END LIMIT 1`).get() as { type: string } | undefined;
  if (!row) return 'none';
  return row.type === 'view' ? 'compact' : 'flat';
}

/** One row per reference, as earlier versions stored them; reads of the compact storage go through it too. */
const COMPACT_VIEW = `
  CREATE VIEW IF NOT EXISTS ax_usage_refs AS
  SELECT s.type AS source_type, s.name AS source_name,
         CASE WHEN s.member_kind = 'Method' THEN s.member END AS source_method,
         NULLIF(t.type, '') AS target_type, t.name AS target_name,
         CASE WHEN t.member_kind = 'Method' THEN t.member END AS target_method,
         k.name AS reference_kind, NULLIF(e.line, 0) AS source_line, NULLIF(e.col, 0) AS source_column,
         e.occurrence_count AS occurrence_count, k.source_table AS source_table, COALESCE(e.raw_json, '{}') AS raw_json
  FROM ax_usage_edges e
  JOIN ax_usage_names t ON t.id = e.target_id
  JOIN ax_usage_names s ON s.id = e.source_id
  JOIN ax_usage_kinds k ON k.id = e.kind_id`;

/**
 * A full standard cross-reference database holds about 30 million references between 6 million names. Stored as text
 * per reference that is several GB; here each name is stored once and a reference is five small integers, clustered
 * by target so "who uses X" is one range read without a second index.
 */
/** Lookups go from a target's name to its references, so only names that are a target are indexed (about a third). */
const NAMES_INDEX = `CREATE INDEX IF NOT EXISTS idx_ax_usage_names_target
    ON ax_usage_names(name COLLATE NOCASE, type, member COLLATE NOCASE) WHERE is_target = 1;`;

const COMPACT_TABLES = `
  CREATE TABLE IF NOT EXISTS ax_usage_names (
    id INTEGER PRIMARY KEY,
    type TEXT NOT NULL,
    name TEXT NOT NULL,
    member_kind TEXT,
    member TEXT,
    is_target INTEGER NOT NULL DEFAULT 0
  );
  ${NAMES_INDEX}
  CREATE TABLE IF NOT EXISTS ax_usage_kinds (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    source_table TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ax_usage_edges (
    target_id INTEGER NOT NULL,
    source_id INTEGER NOT NULL,
    kind_id INTEGER NOT NULL,
    line INTEGER NOT NULL DEFAULT 0,
    col INTEGER NOT NULL DEFAULT 0,
    occurrence_count INTEGER,
    raw_json TEXT,
    PRIMARY KEY (target_id, source_id, kind_id, line, col)
  ) WITHOUT ROWID;`;

export function createUsageSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ax_usage_snapshot (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      run_id TEXT NOT NULL,
      imported_at TEXT NOT NULL,
      row_count INTEGER NOT NULL,
      source_json TEXT NOT NULL
    );
  `);
  // A flat table of an earlier version keeps serving reads until the next import replaces it (publishUsageSnapshot).
  if (usageLayout(db) === 'flat') return;
  db.exec(`${COMPACT_TABLES}${COMPACT_VIEW}`);
}

interface Staging {
  /** Name key (the source's own name id, or the name's text when it has none) to the staged id. */
  names: Map<number | string, number>;
  /** `kind` and source table to the staged kind id. */
  kinds: Map<string, number>;
  /** Staged name ids already marked as a target. */
  targets: Set<number>;
}

const stagings = new WeakMap<Database, Staging>();

const STAGING_TABLES = ['ax_usage_staging_edges', 'ax_usage_staging_names', 'ax_usage_staging_kinds'];

/** Drops the staging tables of this connection; safe when there are none. */
export function discardUsageStaging(db: Database): void {
  stagings.delete(db);
  for (const table of STAGING_TABLES) db.exec(`DROP TABLE IF EXISTS temp.${table}`);
}

/** TEMP staging is private to this connection; readers keep seeing the last complete snapshot. */
export function stageUsageSnapshot(db: Database): void {
  discardUsageStaging(db);
  db.exec(`
    CREATE TEMP TABLE ax_usage_staging_names (id INTEGER PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL, member_kind TEXT, member TEXT,
      is_target INTEGER NOT NULL DEFAULT 0);
    CREATE TEMP TABLE ax_usage_staging_kinds (id INTEGER PRIMARY KEY, name TEXT NOT NULL, source_table TEXT NOT NULL);
    CREATE TEMP TABLE ax_usage_staging_edges (target_id INTEGER, source_id INTEGER, kind_id INTEGER, line INTEGER, col INTEGER,
      occurrence_count INTEGER, raw_json TEXT);`);
  stagings.set(db, { names: new Map(), kinds: new Map(), targets: new Set() });
}

export function stageUsageBatch(db: Database, refs: UsageRef[]): void {
  const staging = stagings.get(db);
  if (!staging) throw new Error('stageUsageSnapshot must be called before stageUsageBatch.');
  const insertName = prepareCached(db, 'INSERT INTO temp.ax_usage_staging_names (id, type, name, member_kind, member) VALUES (?, ?, ?, ?, ?)');
  const insertKind = prepareCached(db, 'INSERT INTO temp.ax_usage_staging_kinds (id, name, source_table) VALUES (?, ?, ?)');
  const markTarget = prepareCached(db, 'UPDATE temp.ax_usage_staging_names SET is_target = 1 WHERE id = ?');
  const insertEdge = prepareCached(db, `INSERT INTO temp.ax_usage_staging_edges
    (target_id, source_id, kind_id, line, col, occurrence_count, raw_json) VALUES (?, ?, ?, ?, ?, ?, ?)`);

  const nameOf = (hint: number | undefined, type: string, name: string, method?: string, member?: string, kind?: string): number => {
    const memberName = method ?? member ?? null;
    const memberKindName = method ? 'Method' : memberName === null ? null : kind ?? null;
    const key = hint ?? `${type}\u0000${name}\u0000${memberKindName ?? ''}\u0000${memberName ?? ''}`;
    let id = staging.names.get(key);
    if (id === undefined) {
      id = staging.names.size + 1;
      staging.names.set(key, id);
      insertName.run(id, type, name, memberKindName, memberName);
    }
    return id;
  };

  db.exec('BEGIN');
  try {
    for (const ref of refs) {
      const source = nameOf(ref.sourceNameId, ref.sourceType, ref.sourceName, ref.sourceMethod, ref.sourceMember, ref.sourceMemberKind);
      const target = nameOf(ref.targetNameId, ref.targetType ?? '', ref.targetName, ref.targetMethod, ref.targetMember, ref.targetMemberKind);
      if (!staging.targets.has(target)) {
        staging.targets.add(target);
        markTarget.run(target);
      }
      const kindKey = `${ref.referenceKind}\u0000${ref.sourceTable}`;
      let kind = staging.kinds.get(kindKey);
      if (kind === undefined) {
        kind = staging.kinds.size + 1;
        staging.kinds.set(kindKey, kind);
        insertKind.run(kind, ref.referenceKind, ref.sourceTable);
      }
      const raw = Object.keys(ref.raw).length > 0 ? JSON.stringify(ref.raw) : null;
      insertEdge.run(target, source, kind, ref.sourceLine ?? 0, ref.sourceColumn ?? 0, ref.occurrenceCount ?? null, raw);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function usageSnapshotVersion(db: Database): string | null {
  const row = prepareCached(db, 'SELECT run_id FROM ax_usage_snapshot WHERE singleton = 1').get() as
    { run_id: string } | undefined;
  return row?.run_id ?? null;
}

/** Whether any usage is stored, whichever the layout. */
function hasUsageRows(db: Database): boolean {
  const layout = usageLayout(db);
  if (layout === 'none') return false;
  return prepareCached(db, `SELECT 1 FROM ${layout === 'compact' ? 'ax_usage_edges' : 'ax_usage_refs'} LIMIT 1`).get() !== undefined;
}

/** The number of stored references (identical source rows are one row in the compact storage). */
export function countUsageRows(db: Database): number {
  const layout = usageLayout(db);
  if (layout === 'none') return 0;
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${layout === 'compact' ? 'ax_usage_edges' : 'ax_usage_refs'}`).get() as { n: number | bigint };
  return Number(row.n);
}

/**
 * The SQL expression counting the usages whose target is the object `nameExpr`/`typeExpr` (columns of an outer
 * query), or `0` when the database has no usages table. For the object ranks.
 */
export function inboundUsageCountSql(db: Database, nameExpr: string, typeExpr: string): string {
  const layout = usageLayout(db);
  if (layout === 'none') return '0';
  if (layout === 'flat') {
    return `(SELECT COUNT(*) FROM ax_usage_refs u WHERE u.target_name = ${nameExpr} COLLATE NOCASE AND u.target_type = ${typeExpr})`;
  }
  return `(SELECT COUNT(*) FROM ax_usage_names n JOIN ax_usage_edges e ON e.target_id = n.id
    WHERE n.name = ${nameExpr} COLLATE NOCASE AND n.type = ${typeExpr} AND n.is_target = 1)`;
}

/** Names of the objects that reference `targetName` (any type, any member), for narrowing a text scan. */
export function usageSourceNames(db: Database, targetName: string): string[] {
  const layout = usageLayout(db);
  if (layout === 'none') return [];
  const sql = layout === 'flat'
    ? 'SELECT DISTINCT source_name AS name FROM ax_usage_refs WHERE target_name = ? COLLATE NOCASE'
    : `SELECT DISTINCT s.name AS name FROM ax_usage_names t JOIN ax_usage_edges e ON e.target_id = t.id
       JOIN ax_usage_names s ON s.id = e.source_id WHERE t.name = ? COLLATE NOCASE AND t.is_target = 1`;
  return (prepareCached(db, sql).all(targetName) as { name: string }[]).map((row) => row.name);
}

export function getUsageSnapshotStatus(db: Database): object {
  const snapshot = prepareCached(db, 'SELECT run_id, imported_at, row_count, source_json FROM ax_usage_snapshot WHERE singleton = 1')
    .get() as { run_id: string; imported_at: string; row_count: number; source_json: string } | undefined;
  if (!snapshot) {
    const hasLegacyRows = hasUsageRows(db);
    return {
      status: hasLegacyRows ? 'legacy-unverified' : 'not-imported',
      message: hasLegacyRows
        ? 'Usage rows exist, but their source consistency and import time were not recorded. Reimport to establish provenance.'
        : 'No compiler usage snapshot has been imported. Empty usage results do not prove that an object is unused.',
    };
  }
  return {
    status: 'imported', runId: snapshot.run_id, importedAt: snapshot.imported_at,
    rowCount: snapshot.row_count, source: JSON.parse(snapshot.source_json) as object,
    message: 'Static compiler references from the recorded import; freshness relative to subsequent compiler builds is unknown.',
  };
}

export function publishUsageSnapshot(
  db: Database,
  expectedVersion: string | null,
  runId: string,
  count: number,
  source: object
): void {
  if (!stagings.has(db)) throw new Error('stageUsageSnapshot must be called before publishUsageSnapshot.');
  db.exec('BEGIN IMMEDIATE');
  try {
    if (usageSnapshotVersion(db) !== expectedVersion) {
      throw new Error('Another import published a snapshot while this import was running. Retry the import.');
    }
    // The first import after an upgrade replaces the flat table of earlier versions with the compact storage.
    if (usageLayout(db) === 'flat') db.exec('DROP TABLE ax_usage_refs');
    // Every write below is in key order: names by id with their index built afterwards in one sort, references
    // sorted by the grouping. Filling the name index row by row instead is millions of scattered page writes.
    db.exec(`${COMPACT_TABLES}${COMPACT_VIEW};
      DELETE FROM ax_usage_edges; DELETE FROM ax_usage_names; DELETE FROM ax_usage_kinds;
      DROP INDEX IF EXISTS idx_ax_usage_names_target;
      INSERT INTO ax_usage_kinds (id, name, source_table) SELECT id, name, source_table FROM temp.ax_usage_staging_kinds;
      INSERT INTO ax_usage_names (id, type, name, member_kind, member, is_target)
        SELECT id, type, name, member_kind, member, is_target FROM temp.ax_usage_staging_names ORDER BY id;
      ${NAMES_INDEX}
      -- Grouping sorts the references into the table's own order. Identical source rows (same ends, kind, line and
      -- column) become one row whose occurrence count says how many there were.
      INSERT INTO ax_usage_edges (target_id, source_id, kind_id, line, col, occurrence_count, raw_json)
        SELECT target_id, source_id, kind_id, line, col,
          CASE WHEN COUNT(*) = 1 THEN MAX(occurrence_count) ELSE SUM(COALESCE(occurrence_count, 1)) END, MAX(raw_json)
        FROM temp.ax_usage_staging_edges GROUP BY target_id, source_id, kind_id, line, col`);
    prepareCached(db, `INSERT INTO ax_usage_snapshot VALUES (1, ?, ?, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET run_id=excluded.run_id, imported_at=excluded.imported_at,
      row_count=excluded.row_count, source_json=excluded.source_json`)
      .run(runId, new Date().toISOString(), count, JSON.stringify(source));
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  discardUsageStaging(db);
  // Compiled usages feed the object ranks (index-xref, and the gateway's custom import via importXrefSnapshotInto).
  refreshObjectRank(db);
}

/** Narrows find_usages to one member of the target that is not a method. */
export interface UsageMember {
  kind: 'Field' | 'EnumValue';
  name: string;
}

/** The member filter of find_usages' `field` and `enumValue` arguments. */
export function usageMember(field?: string, enumValue?: string): UsageMember | undefined {
  if (field !== undefined) return { kind: 'Field', name: field };
  return enumValue === undefined ? undefined : { kind: 'EnumValue', name: enumValue };
}

interface UsageRow {
  source_type: string; source_name: string; source_member_kind: string | null; source_member: string | null;
  target_type: string | null; target_name: string; target_member_kind: string | null; target_member: string | null;
  reference_kind: string; source_line: number | null; source_column: number | null;
  occurrence_count: number | null; source_table: string; raw_json: string | null;
}

function usageRef(row: UsageRow): UsageRef {
  const ref: UsageRef = {
    sourceType: row.source_type,
    sourceName: row.source_name,
    sourceMethod: row.source_member_kind === 'Method' && row.source_member ? row.source_member : undefined,
    targetType: row.target_type || undefined,
    targetName: row.target_name,
    targetMethod: row.target_member_kind === 'Method' && row.target_member ? row.target_member : undefined,
    referenceKind: row.reference_kind,
    sourceLine: row.source_line ? Number(row.source_line) : undefined,
    sourceColumn: row.source_column ? Number(row.source_column) : undefined,
    occurrenceCount: row.occurrence_count === null ? undefined : Number(row.occurrence_count),
    sourceTable: row.source_table,
    raw: row.raw_json ? JSON.parse(row.raw_json) as Record<string, unknown> : {},
  };
  if (!ref.sourceMethod && row.source_member) { ref.sourceMember = row.source_member; ref.sourceMemberKind = row.source_member_kind ?? undefined; }
  if (!ref.targetMethod && row.target_member) { ref.targetMember = row.target_member; ref.targetMemberKind = row.target_member_kind ?? undefined; }
  return ref;
}

/**
 * References to an object, most specific filter first: `targetMethod` keeps one method's call sites, `member` one
 * field's or enum value's; without either, every reference to the object and its members is listed.
 */
export function findUsageRefs(
  db: Database,
  targetName: string,
  targetType?: string,
  targetMethod?: string,
  limit = 100,
  member?: UsageMember
): UsageRef[] {
  const layout = usageLayout(db);
  if (layout === 'none') return [];
  const params: (string | number)[] = [targetName];
  let sql: string;
  if (layout === 'flat') {
    // The flat table of earlier versions records methods only.
    if (member) return [];
    sql = `SELECT source_type, source_name, CASE WHEN source_method IS NULL THEN NULL ELSE 'Method' END AS source_member_kind,
        source_method AS source_member, target_type, target_name,
        CASE WHEN target_method IS NULL THEN NULL ELSE 'Method' END AS target_member_kind, target_method AS target_member,
        reference_kind, source_line, source_column, occurrence_count, source_table, raw_json
      FROM ax_usage_refs WHERE target_name = ? COLLATE NOCASE`;
    if (targetType) { sql += ' AND target_type = ?'; params.push(targetType); }
    if (targetMethod) { sql += ' AND target_method = ? COLLATE NOCASE'; params.push(targetMethod); }
    sql += ' ORDER BY source_name, source_method LIMIT ?';
  } else {
    sql = `SELECT s.type AS source_type, s.name AS source_name, s.member_kind AS source_member_kind, s.member AS source_member,
        t.type AS target_type, t.name AS target_name, t.member_kind AS target_member_kind, t.member AS target_member,
        k.name AS reference_kind, e.line AS source_line, e.col AS source_column, e.occurrence_count AS occurrence_count,
        k.source_table AS source_table, e.raw_json AS raw_json
      FROM ax_usage_names t
      JOIN ax_usage_edges e ON e.target_id = t.id
      JOIN ax_usage_names s ON s.id = e.source_id
      JOIN ax_usage_kinds k ON k.id = e.kind_id
      WHERE t.name = ? COLLATE NOCASE AND t.is_target = 1`;
    if (targetType) { sql += ' AND t.type = ?'; params.push(targetType); }
    const wanted = targetMethod ? { kind: 'Method', name: targetMethod } : member;
    if (wanted) { sql += ' AND t.member = ? COLLATE NOCASE AND t.member_kind = ?'; params.push(wanted.name, wanted.kind); }
    sql += ' ORDER BY s.name, s.member, e.line, e.col LIMIT ?';
  }
  params.push(limit);
  return (prepareCached(db, sql).all(...params) as unknown as UsageRow[]).map(usageRef);
}
