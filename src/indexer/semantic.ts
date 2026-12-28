import type { Database } from './db.js';
import { keptPerConnection } from './dataSignature.js';
import { getMeta, getObjectHeader, labelReferences, META_KEYS, RELATIONS_VERSION, suggestObjectNames, prepareCached } from './db.js';
import type { AxRelationConstraint } from './parser.js';
import { odataEntityType, odataImport } from './odataMetadata.js';
import { curatedGlossary, matchGlossary, resolveGlossaryEntry, type GlossaryEntry } from './glossary.js';
import { matchScore, normalize, termForms } from './termMatch.js';

/**
 * The first slice of the semantic layer: entity relationships derived from `ax_relations`, and business
 * terms resolved against labels and object names. Everything returned is read from the index; nothing
 * is inferred by a model, and a name that does not resolve is reported rather than guessed.
 */

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/** Whether this index holds `ax_relations`, and whether it was filled by a run that extracts relations. */
export function relationsStatus(db: Database): { available: boolean; note: string | null } {
  try {
    prepareCached(db, `SELECT 1 FROM ax_relations LIMIT 1`).get();
  } catch {
    return {
      available: false,
      note: 'This index was built by a version without relation extraction (no ax_relations table). Run the index command again with this version.',
    };
  }
  let recorded = 0;
  try {
    recorded = Number(getMeta(db, META_KEYS.relationsVersion) ?? 0);
  } catch {
    // A connection without ax_meta (a bare test database) has nothing to say about it.
    return { available: true, note: null };
  }
  if (recorded < RELATIONS_VERSION) {
    return {
      available: true,
      note: 'The index was last built before relations were extracted, so relationships can be missing. Run the index command again; it re-reads tables and entities once.',
    };
  }
  return { available: true, note: null };
}

interface RelationRow {
  kind: string;
  owner: string;
  name: string;
  related: string;
  cardinality: string;
  related_cardinality: string;
  relationship_type: string;
  role: string;
  related_role: string;
  constraints: string;
  extra: string;
}

function parseConstraints(json: string): AxRelationConstraint[] {
  try {
    const value = JSON.parse(json) as unknown;
    return Array.isArray(value) ? (value as AxRelationConstraint[]) : [];
  } catch {
    return [];
  }
}

function parseExtra(json: string): Record<string, string> {
  try {
    const value = JSON.parse(json) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function propertiesOf(db: Database, objectId: number | bigint): Record<string, string> {
  const rows = prepareCached(db, `SELECT key, value FROM ax_properties WHERE object_id = ?`).all(objectId) as {
    key: string;
    value: string;
  }[];
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

/** The label text of a label reference, in `language` or else en-US; the reference itself when it is literal text. */
export function labelText(db: Database, ref: string, language: string): string {
  if (!ref) return '';
  if (!ref.startsWith('@')) return ref;
  const clean = ref.slice(1);
  const legacy = /^([A-Za-z]+)\d+$/.exec(clean);
  const ids = legacy ? [clean, `${legacy[1]}:${clean}`] : [clean];
  const row = prepareCached(db, 
      `SELECT value FROM ax_labels WHERE label_id IN (${ids.map(() => '?').join(', ')})
       ORDER BY language = ? COLLATE NOCASE DESC, language = 'en-US' COLLATE NOCASE DESC LIMIT 1`
    )
    .get(...ids, language) as { value: string } | undefined;
  return row?.value ?? '';
}

// ---------------------------------------------------------------------------
// Entities
// ---------------------------------------------------------------------------

export interface EntitySummary {
  name: string;
  publicEntityName: string;
  publicCollectionName: string;
  isPublic: boolean;
  isReadOnly: boolean;
  category: string;
  label: string;
  /** Table of the entity's root data source. */
  rootTable: string;
  rootDataSource: string;
}

interface EntityRecord extends EntitySummary {
  id: number | bigint;
}

function entityRecord(db: Database, id: number | bigint, name: string, language: string): EntityRecord {
  const props = propertiesOf(db, id);
  const root = prepareCached(db, `SELECT name, table_name FROM ax_datasources WHERE object_id = ? ORDER BY id LIMIT 1`)
    .get(id) as { name: string; table_name: string } | undefined;
  return {
    id,
    name,
    publicEntityName: props.publicEntityName ?? '',
    publicCollectionName: props.publicCollectionName ?? '',
    isPublic: props.isPublic === 'true',
    isReadOnly: props.isReadOnly === 'true',
    category: props.entityCategory ?? '',
    label: labelText(db, props.label ?? '', language),
    rootTable: root?.table_name ?? '',
    rootDataSource: root?.name ?? '',
  };
}

function summary(entity: EntityRecord): EntitySummary {
  const { name, publicEntityName, publicCollectionName, isPublic, isReadOnly, category, label, rootTable, rootDataSource } = entity;
  return { name, publicEntityName, publicCollectionName, isPublic, isReadOnly, category, label, rootTable, rootDataSource };
}

/** A data entity by AOT name, or by its public entity or collection name (case-insensitive). */
export function findEntity(db: Database, input: string, language = 'en-US'): EntityRecord | null {
  const header = getObjectHeader(db, input, 'DataEntity');
  if (header) return entityRecord(db, header.id, header.name, language);
  const byPublicName = prepareCached(db, 
      `SELECT o.id, o.name FROM ax_properties p JOIN ax_objects o ON o.id = p.object_id
       WHERE o.type = 'DataEntity' AND p.key IN ('publicEntityName', 'publicCollectionName') AND p.value = ? COLLATE NOCASE
       ORDER BY o.name LIMIT 1`
    )
    .get(input) as { id: number | bigint; name: string } | undefined;
  return byPublicName ? entityRecord(db, byPublicName.id, byPublicName.name, language) : null;
}

/** Ids per statement when rows are read by a list of ids; a fixed count, so one prepared statement serves every call. */
const ID_CHUNK = 200;
const ID_PLACEHOLDERS = Array.from({ length: ID_CHUNK }, () => '?').join(', ');

/**
 * Rows of one table read by a list of ids, `ID_CHUNK` ids a statement. `sql` gets the placeholder list for the ids,
 * which are bound first; `rest` is bound after them. One table per statement on purpose: over the gateway's layered
 * index every ax_* name is a view of two indexes, and a join of two of them makes SQLite read both whole, on every
 * call. Reading the first table, then the rows of the second by id, stays on the indexes of both.
 */
function rowsByIds<T>(db: Database, sql: (ids: string) => string, ids: readonly (number | bigint)[], rest: readonly (string | number)[] = []): T[] {
  if (ids.length === 0) return [];
  const statement = prepareCached(db, sql(ID_PLACEHOLDERS));
  const rows: T[] = [];
  for (let start = 0; start < ids.length; start += ID_CHUNK) {
    const chunk = ids.slice(start, start + ID_CHUNK);
    // No row has a negative id, so the padding matches nothing.
    while (chunk.length < ID_CHUNK) chunk.push(-1);
    rows.push(...(statement.all(...chunk, ...rest) as T[]));
  }
  return rows;
}

interface EntityOverTable {
  id: number | bigint;
  name: string;
  isPublic: boolean;
}

/**
 * Every data entity by the table of its root data source (lower case), public ones first, then shorter names; at most
 * 50 a table. Read once per connection: asked table by table, each answer walked every entity's data sources again,
 * and one get_entity_relationships call asks for some hundred tables (94% of its time on the standard application).
 */
const entitiesByRootTable = keptPerConnection((db: Database): Map<string, EntityOverTable[]> => {
  const entities = prepareCached(db, `SELECT id, name FROM ax_objects WHERE type = 'DataEntity'`).all() as { id: number | bigint; name: string }[];
  const ids = entities.map((entity) => entity.id);
  // The root data source is the first one stored for an entity.
  const roots = new Map<number | bigint, string>();
  for (const row of rowsByIds<{ object_id: number | bigint; table_name: string | null }>(
    db,
    (list) => `SELECT object_id, table_name, MIN(id) FROM ax_datasources WHERE object_id IN (${list}) GROUP BY object_id`,
    ids
  )) {
    roots.set(row.object_id, row.table_name ?? '');
  }
  const publicIds = new Set(
    rowsByIds<{ object_id: number | bigint }>(
      db,
      (list) => `SELECT object_id FROM ax_properties WHERE object_id IN (${list}) AND key = 'isPublic' AND value = 'true'`,
      ids
    ).map((row) => row.object_id)
  );
  const byTable = new Map<string, EntityOverTable[]>();
  for (const { id, name } of entities) {
    const table = roots.get(id);
    if (!table) continue;
    const key = table.toLowerCase();
    const list = byTable.get(key);
    const entry = { id, name, isPublic: publicIds.has(id) };
    if (list) list.push(entry);
    else byTable.set(key, [entry]);
  }
  for (const [table, list] of byTable) {
    list.sort((x, y) => Number(y.isPublic) - Number(x.isPublic) || x.name.length - y.name.length || (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
    if (list.length > 50) byTable.set(table, list.slice(0, 50));
  }
  return byTable;
});

/** Reads what the entity tools keep per connection, ahead of their first call (heavyWarmUp.ts). */
export function warmEntityLookups(db: Database): void {
  entitiesByRootTable(db);
}

interface ObjectName {
  id: number | bigint;
  type: string;
  name: string;
}

/** The objects with these ids that are of one of `types`, by id. */
function objectsOfTypes(db: Database, ids: Iterable<number | bigint>, types: readonly string[]): Map<number | bigint, ObjectName> {
  const wanted = new Set(types);
  const found = new Map<number | bigint, ObjectName>();
  for (const row of rowsByIds<ObjectName>(db, (list) => `SELECT id, type, name FROM ax_objects WHERE id IN (${list})`, [...new Set(ids)])) {
    if (wanted.has(row.type)) found.set(row.id, row);
  }
  return found;
}

/** Rows resolved to their owners at a time by `rowsOwnedBy`. */
const OWNER_BATCH = 1000;

/**
 * The rows of `sql` (each with an `object_id`) whose owner is an object of one of `types`, with that owner, in the
 * order the statement gives them. The rows are read as the caller takes them and the owners are looked up a batch at a
 * time, so a caller that stops after its first N pays for those only, and no row cap on the statement can cut off the
 * rows of the wanted types behind rows of other types.
 */
function* rowsOwnedBy<T extends { object_id: number | bigint }>(
  db: Database,
  sql: string,
  params: readonly (string | number)[],
  types: readonly string[]
): Generator<[T, ObjectName]> {
  let batch: T[] = [];
  const owned = function* (rows: T[]): Generator<[T, ObjectName]> {
    const owners = objectsOfTypes(db, rows.map((row) => row.object_id), types);
    for (const row of rows) {
      const owner = owners.get(row.object_id);
      if (owner) yield [row, owner];
    }
  };
  // Not a cached statement: an open iterator on one would be reset by a nested call with the same SQL.
  for (const row of db.prepare(sql).iterate(...params) as Iterable<T>) {
    batch.push(row);
    if (batch.length < OWNER_BATCH) continue;
    yield* owned(batch);
    batch = [];
  }
  yield* owned(batch);
}

/** Which of these objects are public entities (property isPublic). */
function publicAmong(db: Database, ids: Iterable<number | bigint>): Set<number | bigint> {
  const rows = rowsByIds<{ object_id: number | bigint }>(
    db,
    (list) => `SELECT object_id FROM ax_properties WHERE object_id IN (${list}) AND key = 'isPublic' AND value = 'true'`,
    [...new Set(ids)]
  );
  return new Set(rows.map((row) => row.object_id));
}

/**
 * Every data entity of the index and, on the first request, the table of each one's root data source: read once for a
 * call that asks about many tables. Two statements over the entities replace one scan of all data sources per table.
 */
function entityRoots(db: Database): { entities: ObjectName[]; overTable: (table: string) => ObjectName[] } {
  const entities = prepareCached(db, `SELECT id, type, name FROM ax_objects WHERE type = 'DataEntity'`).all() as unknown as ObjectName[];
  let byTable: Map<string, ObjectName[]> | undefined;
  const group = (): Map<string, ObjectName[]> => {
    // The root data source is the first one stored for an entity.
    const first = new Map<number | bigint, { id: number | bigint; table: string }>();
    const sources = rowsByIds<{ id: number | bigint; object_id: number | bigint; table_name: string | null }>(
      db,
      (list) => `SELECT id, object_id, table_name FROM ax_datasources WHERE object_id IN (${list})`,
      entities.map((entity) => entity.id)
    );
    for (const source of sources) {
      const seen = first.get(source.object_id);
      if (!seen || source.id < seen.id) first.set(source.object_id, { id: source.id, table: source.table_name ?? '' });
    }
    const grouped = new Map<string, ObjectName[]>();
    for (const entity of entities) {
      const table = first.get(entity.id)?.table.toLowerCase();
      if (!table) continue;
      const list = grouped.get(table);
      if (list) list.push(entity);
      else grouped.set(table, [entity]);
    }
    return grouped;
  };
  return { entities, overTable: (table) => (byTable ??= group()).get(table.toLowerCase()) ?? [] };
}

// ---------------------------------------------------------------------------
// get_entity_relationships
// ---------------------------------------------------------------------------

export type RelationshipKind =
  | 'header-lines'
  | 'lines-header'
  | 'composition'
  | 'lookup'
  | 'one-to-many'
  | 'referenced-by'
  | 'extends'
  | 'extended-by';

export interface JoinField {
  /** Field on the entity the edge starts from (entity field name when it maps one, else the table field). */
  field: string;
  /** Field on the other side. */
  relatedField: string;
  /** Table fields behind them, for edges derived from table relations. */
  tableField?: string;
  relatedTableField?: string;
}

export interface FixedCondition {
  side: 'this' | 'related';
  field: string;
  value: string;
}

export interface Relationship {
  from: string;
  kind: RelationshipKind;
  /** Where the edge comes from: a relation declared on an entity, one declared on a table, or table inheritance. */
  source: 'entity-relation' | 'table-relation' | 'table-inheritance';
  /** 'outgoing' when the relation is declared on `from` (or its table); 'incoming' when on the other side. */
  direction: 'outgoing' | 'incoming';
  relation: string;
  /** Related entity, when one is known. Table-derived edges name the best candidate over the related table. */
  toEntity: string | null;
  toPublicEntityName: string | null;
  /** Table of the related side (table-derived edges) or the related entity's root table. */
  toTable: string;
  /** Further entities over the same related table, best first, when there are several. */
  otherEntities?: string[];
  cardinality: string;
  relatedCardinality: string;
  relationshipType: string;
  role?: string;
  relatedRole?: string;
  joinFields: JoinField[];
  fixedConditions?: FixedCondition[];
  /** Hops from the requested entity (1 = direct neighbour). */
  depth: number;
}

export interface DataSourceJoinSummary {
  dataSource: string;
  table: string;
  parentDataSource: string;
  parentTable: string;
  joinMode: string;
  relationName?: string;
  joinFields: { parentField: string; field: string }[];
}

/** A navigation property from an imported `$metadata` document, matched to the derived relationships. */
export interface ODataNavigationCheck {
  name: string;
  /** Target EntityType (public entity name) and the AOT entity behind it, when the index has one. */
  targetType: string;
  targetEntity: string | null;
  isCollection: boolean;
  constraints: { property: string; referencedProperty: string }[];
  /** Whether a relation declared on the entity (source entity-relation) has this name or role. */
  derived: boolean;
}

/** Present when a `$metadata` document was imported with index-odata-metadata. */
export interface ODataCrossCheck {
  origin: string;
  importedAt: string;
  entityType: string | null;
  entitySet: string;
  keyFields: string[];
  navigation: ODataNavigationCheck[];
  /** Declared entity relations that the metadata has no navigation property for. */
  notInMetadata: string[];
}

export interface EntityRelationshipsResult {
  entity: EntitySummary;
  relationships: Relationship[];
  dataSources: DataSourceJoinSummary[];
  truncated: boolean;
  notes: string[];
  odata?: ODataCrossCheck;
}

export interface EntityRelationshipOptions {
  depth?: number;
  includeIncoming?: boolean;
  limit?: number;
  language?: string;
}

const isMany = (cardinality: string) => /more/i.test(cardinality);
const isOne = (cardinality: string) => /one/i.test(cardinality) && !isMany(cardinality);

/** Kind of an edge seen from the side that declares the relation. */
function classify(relationshipType: string, cardinality: string, relatedCardinality: string): RelationshipKind {
  const composition = /^composition$/i.test(relationshipType);
  if (composition) {
    if (isMany(relatedCardinality)) return 'header-lines';
    if (isMany(cardinality) || isOne(relatedCardinality)) return 'lines-header';
    return 'composition';
  }
  if (isMany(relatedCardinality)) return 'one-to-many';
  return 'lookup';
}

const INVERSE: Record<RelationshipKind, RelationshipKind> = {
  'header-lines': 'lines-header',
  'lines-header': 'header-lines',
  composition: 'composition',
  lookup: 'referenced-by',
  'one-to-many': 'lookup',
  'referenced-by': 'lookup',
  extends: 'extended-by',
  'extended-by': 'extends',
};

const KIND_ORDER: RelationshipKind[] = [
  'header-lines',
  'lines-header',
  'composition',
  'extends',
  'extended-by',
  'lookup',
  'one-to-many',
  'referenced-by',
];

/** Entity field that maps `dataField` of the entity's root data source; empty when the entity does not expose it. */
function entityFieldFor(db: Database, entity: { id: number | bigint; rootDataSource: string }, dataField: string): string {
  if (!dataField) return '';
  const row = prepareCached(db, 
      `SELECT name FROM ax_fields WHERE object_id = ? AND data_source = ? COLLATE NOCASE AND data_field = ? COLLATE NOCASE
       ORDER BY id LIMIT 1`
    )
    .get(entity.id, entity.rootDataSource, dataField) as { name: string } | undefined;
  return row?.name ?? '';
}

function splitConstraints(
  constraints: AxRelationConstraint[],
  invert: boolean
): { pairs: { field: string; relatedField: string }[]; fixed: FixedCondition[] } {
  const pairs: { field: string; relatedField: string }[] = [];
  const fixed: FixedCondition[] = [];
  for (const c of constraints) {
    if (c.kind === 'field') {
      pairs.push(invert ? { field: c.relatedField, relatedField: c.field } : { field: c.field, relatedField: c.relatedField });
    } else if (c.kind === 'fixed') {
      fixed.push({ side: invert ? 'related' : 'this', field: c.field, value: c.value });
    } else {
      fixed.push({ side: invert ? 'this' : 'related', field: c.relatedField, value: c.value });
    }
  }
  return { pairs, fixed };
}

/** Table names up the `Extends` chain of `table`, itself first. */
export function tableLineage(db: Database, table: string): string[] {
  const chain: string[] = [];
  let current: string | null = table;
  while (current && !chain.some((t) => t.toLowerCase() === current!.toLowerCase()) && chain.length < 10) {
    chain.push(current);
    const header = getObjectHeader(db, current, 'Table');
    if (!header) break;
    const parent = prepareCached(db, `SELECT value FROM ax_properties WHERE object_id = ? AND key = 'extends'`)
      .get(header.id) as { value: string } | undefined;
    current = parent?.value || null;
  }
  return chain;
}

interface EdgeContext {
  db: Database;
  language: string;
  includeIncoming: boolean;
  /** Cache of entity records by lower-case name. */
  entities: Map<string, EntityRecord | null>;
  /** entitiesByRootTable of this connection, read once for the call. */
  overTable: Map<string, EntityOverTable[]>;
}

function cachedEntity(ctx: EdgeContext, name: string): EntityRecord | null {
  const key = name.toLowerCase();
  if (!ctx.entities.has(key)) {
    const header = getObjectHeader(ctx.db, name, 'DataEntity');
    ctx.entities.set(key, header ? entityRecord(ctx.db, header.id, header.name, ctx.language) : null);
  }
  return ctx.entities.get(key) ?? null;
}

/** Best entity over `table` and the runners-up, excluding `exclude`. */
function entityCandidates(ctx: EdgeContext, table: string, exclude: string): { best: EntityRecord | null; others: string[] } {
  const candidates = (ctx.overTable.get(table.toLowerCase()) ?? []).filter((c) => c.name.toLowerCase() !== exclude.toLowerCase());
  const best = candidates[0] ? cachedEntity(ctx, candidates[0].name) : null;
  return { best, others: candidates.slice(1, 6).map((c) => c.name) };
}

/** Direct edges of one entity. */
function edgesOf(ctx: EdgeContext, entity: EntityRecord, depth: number): Relationship[] {
  const { db } = ctx;
  const edges: Relationship[] = [];
  const linked = new Set<string>();

  // 1. Relations declared on the entity (its OData navigation properties).
  const declared = prepareCached(db, `SELECT * FROM ax_relations WHERE kind = 'entity' AND owner = ? COLLATE NOCASE ORDER BY id`)
    .all(entity.name) as unknown as RelationRow[];
  for (const r of declared) {
    const target = cachedEntity(ctx, r.related);
    const { pairs, fixed } = splitConstraints(parseConstraints(r.constraints), false);
    linked.add(r.related.toLowerCase());
    edges.push({
      from: entity.name,
      kind: classify(r.relationship_type, r.cardinality, r.related_cardinality),
      source: 'entity-relation',
      direction: 'outgoing',
      relation: r.name,
      toEntity: target?.name ?? r.related,
      toPublicEntityName: target?.publicEntityName || null,
      toTable: target?.rootTable ?? '',
      cardinality: r.cardinality,
      relatedCardinality: r.related_cardinality,
      relationshipType: r.relationship_type,
      role: r.role || undefined,
      relatedRole: r.related_role || undefined,
      joinFields: pairs,
      ...(fixed.length ? { fixedConditions: fixed } : {}),
      depth,
    });
  }

  // 2. Relations other entities declare towards this one.
  const incomingDeclared = prepareCached(db, 
      `SELECT * FROM ax_relations WHERE kind = 'entity' AND related = ? COLLATE NOCASE AND owner <> ? COLLATE NOCASE ORDER BY id`
    )
    .all(entity.name, entity.name) as unknown as RelationRow[];
  for (const r of incomingDeclared) {
    if (linked.has(r.owner.toLowerCase())) continue;
    const source = cachedEntity(ctx, r.owner);
    const { pairs, fixed } = splitConstraints(parseConstraints(r.constraints), true);
    linked.add(r.owner.toLowerCase());
    edges.push({
      from: entity.name,
      kind: INVERSE[classify(r.relationship_type, r.cardinality, r.related_cardinality)],
      source: 'entity-relation',
      direction: 'incoming',
      relation: r.name,
      toEntity: source?.name ?? r.owner,
      toPublicEntityName: source?.publicEntityName || null,
      toTable: source?.rootTable ?? '',
      cardinality: r.related_cardinality,
      relatedCardinality: r.cardinality,
      relationshipType: r.relationship_type,
      role: r.related_role || undefined,
      relatedRole: r.role || undefined,
      joinFields: pairs,
      ...(fixed.length ? { fixedConditions: fixed } : {}),
      depth,
    });
  }

  if (!entity.rootTable) return edges;

  // 3. Relations declared on the root table and the tables it extends, mapped to entities over the related table.
  const lineage = tableLineage(db, entity.rootTable);
  const tableEdge = (
    r: RelationRow,
    direction: 'outgoing' | 'incoming',
    otherTable: string
  ): Relationship | null => {
    const { best, others } = entityCandidates(ctx, otherTable, entity.name);
    if (best && linked.has(best.name.toLowerCase())) return null;
    const invert = direction === 'incoming';
    const { pairs, fixed } = splitConstraints(parseConstraints(r.constraints), invert);
    const baseKind = classify(r.relationship_type, r.cardinality, r.related_cardinality);
    return {
      from: entity.name,
      kind: invert ? INVERSE[baseKind] : baseKind,
      source: 'table-relation',
      direction,
      relation: `${r.owner}.${r.name}`,
      toEntity: best?.name ?? null,
      toPublicEntityName: best?.publicEntityName || null,
      toTable: otherTable,
      ...(others.length ? { otherEntities: others } : {}),
      cardinality: invert ? r.related_cardinality : r.cardinality,
      relatedCardinality: invert ? r.cardinality : r.related_cardinality,
      relationshipType: r.relationship_type,
      joinFields: pairs.map((p) => ({
        field: entityFieldFor(db, entity, p.field) || p.field,
        relatedField: (best && entityFieldFor(db, best, p.relatedField)) || p.relatedField,
        tableField: p.field,
        relatedTableField: p.relatedField,
      })),
      ...(fixed.length ? { fixedConditions: fixed } : {}),
      depth,
    };
  };

  const ownerPlaceholders = lineage.map(() => '?').join(', ');
  const outgoing = prepareCached(db, 
      `SELECT * FROM ax_relations WHERE kind = 'table' AND owner COLLATE NOCASE IN (${ownerPlaceholders}) ORDER BY id`
    )
    .all(...lineage) as unknown as RelationRow[];
  for (const r of outgoing) {
    if (lineage.some((t) => t.toLowerCase() === r.related.toLowerCase())) continue;
    const edge = tableEdge(r, 'outgoing', r.related);
    if (edge) edges.push(edge);
  }

  // Incoming table relations: compositions always (the lines of a header), the rest on request.
  const incoming = prepareCached(db, 
      `SELECT * FROM ax_relations WHERE kind = 'table' AND related = ? COLLATE NOCASE AND owner <> ? COLLATE NOCASE
         ${ctx.includeIncoming ? '' : `AND relationship_type = 'Composition' COLLATE NOCASE`}
       ORDER BY id LIMIT 500`
    )
    .all(entity.rootTable, entity.rootTable) as unknown as RelationRow[];
  for (const r of incoming) {
    const edge = tableEdge(r, 'incoming', r.owner);
    if (edge) edges.push(edge);
  }

  // 4. Table inheritance: the supertable's entities, and on request the entities over derived tables.
  if (lineage.length > 1) {
    const parentTable = lineage[1];
    const { best, others } = entityCandidates(ctx, parentTable, entity.name);
    edges.push({
      from: entity.name,
      kind: 'extends',
      source: 'table-inheritance',
      direction: 'outgoing',
      relation: `${entity.rootTable} extends ${parentTable}`,
      toEntity: best?.name ?? null,
      toPublicEntityName: best?.publicEntityName || null,
      toTable: parentTable,
      ...(others.length ? { otherEntities: others } : {}),
      cardinality: 'ExactlyOne',
      relatedCardinality: 'ExactlyOne',
      relationshipType: 'Specialization',
      joinFields: [{ field: 'RecId', relatedField: 'RecId', tableField: 'RecId', relatedTableField: 'RecId' }],
      depth,
    });
  }
  if (ctx.includeIncoming) {
    const derived = prepareCached(db, 
        `SELECT o.name FROM ax_properties p JOIN ax_objects o ON o.id = p.object_id
         WHERE o.type = 'Table' AND p.key = 'extends' AND p.value = ? COLLATE NOCASE ORDER BY o.name LIMIT 50`
      )
      .all(entity.rootTable) as { name: string }[];
    for (const { name: childTable } of derived) {
      const { best, others } = entityCandidates(ctx, childTable, entity.name);
      edges.push({
        from: entity.name,
        kind: 'extended-by',
        source: 'table-inheritance',
        direction: 'incoming',
        relation: `${childTable} extends ${entity.rootTable}`,
        toEntity: best?.name ?? null,
        toPublicEntityName: best?.publicEntityName || null,
        toTable: childTable,
        ...(others.length ? { otherEntities: others } : {}),
        cardinality: 'ExactlyOne',
        relatedCardinality: 'ZeroOne',
        relationshipType: 'Specialization',
        joinFields: [{ field: 'RecId', relatedField: 'RecId', tableField: 'RecId', relatedTableField: 'RecId' }],
        depth,
      });
    }
  }

  return edges;
}

/** How each embedded data source of the entity joins its parent, with the join fields resolved through table relations when the join names one. */
function dataSourceJoins(db: Database, entityName: string): DataSourceJoinSummary[] {
  const rows = prepareCached(db, `SELECT * FROM ax_relations WHERE kind = 'datasource' AND owner = ? COLLATE NOCASE ORDER BY id`)
    .all(entityName) as unknown as RelationRow[];
  return rows.map((r) => {
    const extra = parseExtra(r.extra);
    let pairs = parseConstraints(r.constraints)
      .filter((c) => c.kind === 'field')
      .map((c) => ({ parentField: c.field, field: c.relatedField }));
    const relationName = extra.relationName ?? '';
    if (pairs.length === 0 && relationName) {
      // UseRelations: the join follows a relation declared on the joined table (towards the parent) or on the parent table.
      const onChild = prepareCached(db, `SELECT constraints FROM ax_relations WHERE kind = 'table' AND owner = ? COLLATE NOCASE AND name = ? COLLATE NOCASE LIMIT 1`)
        .get(r.related, relationName) as { constraints: string } | undefined;
      const onParent = onChild
        ? undefined
        : (prepareCached(db, `SELECT constraints FROM ax_relations WHERE kind = 'table' AND owner = ? COLLATE NOCASE AND name = ? COLLATE NOCASE LIMIT 1`)
            .get(extra.parentTable ?? '', relationName) as { constraints: string } | undefined);
      const fields = parseConstraints((onChild ?? onParent)?.constraints ?? '[]').filter((c) => c.kind === 'field');
      pairs = onChild
        ? fields.map((c) => ({ parentField: c.relatedField, field: c.field }))
        : fields.map((c) => ({ parentField: c.field, field: c.relatedField }));
    }
    return {
      dataSource: extra.dataSource || r.name,
      table: r.related,
      parentDataSource: extra.parentDataSource ?? '',
      parentTable: extra.parentTable ?? '',
      joinMode: extra.joinMode ?? '',
      ...(relationName ? { relationName } : {}),
      joinFields: pairs,
    };
  });
}

/** An entity's neighbours, breadth-first up to `depth` hops, at most `limit` edges. */
export function getEntityRelationships(
  db: Database,
  input: string,
  options: EntityRelationshipOptions = {}
): EntityRelationshipsResult | { error: string } {
  const language = options.language ?? 'en-US';
  const depth = Math.min(Math.max(options.depth ?? 1, 1), 3);
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 500);
  const status = relationsStatus(db);
  const entity = findEntity(db, input, language);
  if (!entity) {
    const hints = suggestObjectNames(db, input, 'DataEntity');
    return {
      error: `DataEntity '${input}' was not found by AOT, public entity or collection name.${hints.length ? ` Did you mean: ${hints.join(', ')}?` : ''}`,
    };
  }
  const notes: string[] = [];
  if (status.note) notes.push(status.note);
  if (!status.available) {
    return { entity: summary(entity), relationships: [], dataSources: [], truncated: false, notes };
  }

  const ctx: EdgeContext = {
    db,
    language,
    includeIncoming: options.includeIncoming ?? false,
    entities: new Map([[entity.name.toLowerCase(), entity]]),
    overTable: entitiesByRootTable(db),
  };
  const relationships: Relationship[] = [];
  const visited = new Set([entity.name.toLowerCase()]);
  let frontier: EntityRecord[] = [entity];
  let truncated = false;

  for (let hop = 1; hop <= depth && frontier.length > 0 && !truncated; hop++) {
    const next: EntityRecord[] = [];
    for (const current of frontier) {
      const edges = edgesOf(ctx, current, hop).sort(
        (a, b) =>
          KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
          Number(b.toEntity !== null) - Number(a.toEntity !== null) ||
          (a.source === 'entity-relation' ? 0 : 1) - (b.source === 'entity-relation' ? 0 : 1)
      );
      for (const edge of edges) {
        if (relationships.length >= limit) {
          truncated = true;
          break;
        }
        relationships.push(edge);
        const neighbour = edge.toEntity ? cachedEntity(ctx, edge.toEntity) : null;
        if (neighbour && !visited.has(neighbour.name.toLowerCase())) {
          visited.add(neighbour.name.toLowerCase());
          next.push(neighbour);
        }
      }
      if (truncated) break;
    }
    frontier = next;
  }

  if (truncated) notes.push(`Stopped at ${limit} relationships; raise limit or lower depth for the rest.`);
  if (!ctx.includeIncoming) {
    notes.push('Incoming lookups (other tables that reference this one) are left out; pass includeIncoming=true to list them.');
  }
  const unresolved = relationships.filter((r) => r.source === 'entity-relation' && !cachedEntity(ctx, r.toEntity ?? ''));
  if (unresolved.length > 0) {
    notes.push(
      `Declared relations name entities that are not in the index: ${[...new Set(unresolved.map((r) => r.toEntity))].join(', ')}.`
    );
  }

  const odata = odataCrossCheck(db, entity, relationships);
  if (odata && !odata.entityType) notes.push(`The imported $metadata has no entity type '${entity.publicEntityName || entity.name}'; it may not be public in that environment.`);
  return {
    entity: summary(entity),
    relationships,
    dataSources: dataSourceJoins(db, entity.name),
    truncated,
    notes,
    ...(odata ? { odata } : {}),
  };
}

/** Compares the relations declared on the entity with the navigation properties of an imported $metadata document. */
function odataCrossCheck(db: Database, entity: EntityRecord, relationships: Relationship[]): ODataCrossCheck | null {
  const imported = odataImport(db);
  if (!imported) return null;
  const type = odataEntityType(db, entity.publicEntityName);
  const declared = relationships.filter((r) => r.depth === 1 && r.source === 'entity-relation' && r.direction === 'outgoing');
  const namesOf = (r: Relationship) => [r.relation, r.role, r.relatedRole].filter((n): n is string => !!n).map((n) => n.toLowerCase());
  const navigation: ODataNavigationCheck[] = (type?.navigation ?? []).map((nav) => ({
    name: nav.name,
    targetType: nav.targetType,
    targetEntity: findEntity(db, nav.targetType)?.name ?? null,
    isCollection: nav.isCollection,
    constraints: nav.constraints,
    derived: declared.some((r) => namesOf(r).includes(nav.name.toLowerCase())),
  }));
  const navNames = new Set(navigation.map((n) => n.name.toLowerCase()));
  const notInMetadata = type ? declared.filter((r) => !namesOf(r).some((n) => navNames.has(n))).map((r) => r.relation) : [];
  return {
    origin: imported.origin,
    importedAt: imported.importedAt,
    entityType: type?.name ?? null,
    entitySet: type?.entitySet ?? '',
    keyFields: type?.keyFields ?? [],
    navigation,
    notInMetadata: [...new Set(notInMetadata)],
  };
}

// ---------------------------------------------------------------------------
// resolve_business_term
// ---------------------------------------------------------------------------

export type Confidence = 'high' | 'medium' | 'low';

export interface TermMatch {
  /** entity-label, table-label, view-label, entity-name, public-name, table-name, backing-table or glossary. */
  source: string;
  text: string;
  labelId?: string;
  table?: string;
}

export interface TermEntity extends EntitySummary {
  score: number;
  confidence: Confidence;
  matchedBy: TermMatch[];
}

export interface TermTable {
  name: string;
  label: string;
  score: number;
  confidence: Confidence;
  entities: string[];
  matchedBy: TermMatch[];
}

export interface TermField {
  objectType: string;
  object: string;
  field: string;
  label: string;
  edt: string;
  score: number;
}

export interface TermEnum {
  enum: string;
  /** Set when the match is one value of the enum rather than the enum itself. */
  value?: string;
  label: string;
  score: number;
}

/** A curated glossary entry the term matched; its objects are merged into the sections above. */
export interface TermGlossaryHit {
  term: string;
  /** The term or synonym that matched. */
  matched: string;
  description: string;
  note?: string;
  score: number;
}

export interface BusinessTermResult {
  term: string;
  language: string;
  glossary: TermGlossaryHit[];
  entities: TermEntity[];
  tables: TermTable[];
  fields: TermField[];
  enums: TermEnum[];
  notes: string[];
}

export interface BusinessTermOptions {
  language?: string;
  limit?: number;
  /** The glossary to consult; the curated one by default. */
  glossary?: GlossaryEntry[];
}

function confidenceOf(score: number): Confidence {
  if (score >= 0.9) return 'high';
  if (score >= 0.6) return 'medium';
  return 'low';
}

interface LabelMatch {
  labelId: string;
  value: string;
  score: number;
}

/** Label rows read per search, before scoring. */
const LABEL_ROWS = 400;

/**
 * Label rows in `language` that the full-text query matches, shortest first. Each index behind the connection is
 * searched on its own, in its own tables (the gateway's layered connection attaches two): the full-text tables are not
 * layered, and joining one to the layered label view reads every label of both indexes on each call. A label of a
 * later index (the custom one) hides the label with the same id and language of an earlier one, as the layered view
 * does, also when the later text does not match.
 */
function labelsByFullText(db: Database, match: string, language: string): { label_id: string; value: string }[] {
  const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;
  const has = (schema: string, table: string) => prepareCached(db, `SELECT 1 FROM ${schema}.sqlite_master WHERE name = ?`).get(table) !== undefined;
  const schemas = (prepareCached(db, `PRAGMA database_list`).all() as { name: string }[]).map(({ name }) => quoted(name)).filter((schema) => has(schema, 'ax_labels'));
  const found: { label_id: string; value: string }[] = [];
  schemas.forEach((schema, position) => {
    try {
      if (!has(schema, 'ax_labels_fts')) return;
      // A label that a later index also holds is hidden, whatever its text there: the later row is the label.
      const hidden = schemas
        .slice(position + 1)
        .map((later) => ` AND NOT EXISTS (SELECT 1 FROM ${later}.ax_labels o WHERE o.label_id = l.label_id COLLATE NOCASE AND o.language = l.language COLLATE NOCASE)`)
        .join('');
      const rows = prepareCached(
        db,
        `SELECT l.label_id, l.value FROM ${schema}.ax_labels_fts f JOIN ${schema}.ax_labels l ON l.id = f.rowid
         WHERE f.ax_labels_fts MATCH ? AND l.language = ? COLLATE NOCASE AND length(l.value) <= 80${hidden}
         ORDER BY length(l.value) LIMIT ${LABEL_ROWS}`
      ).all(match, language) as { label_id: string; value: string }[];
      found.push(...rows);
    } catch {
      // An index whose full-text table cannot be searched adds nothing; the LIKE scan below still reads its labels.
    }
  });
  return found.sort((a, b) => a.value.length - b.value.length).slice(0, LABEL_ROWS);
}

/** Labels in `language` whose text matches the term, best first. FTS prefix search, falling back to LIKE. */
function matchingLabels(db: Database, term: string, language: string): LabelMatch[] {
  const words = normalize(term).split(' ').filter(Boolean);
  if (words.length === 0) return [];
  const forms = termForms(term);
  // Every word as a prefix of its singular stem, so 'customer' finds 'Customers' and 'orders' finds 'order'.
  const stem = (w: string) => (w.length > 3 && w.endsWith('ies') ? w.slice(0, -3) : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
  let rows = labelsByFullText(db, words.map((w) => `"${stem(w).replace(/"/g, '""')}"*`).join(' '), language);
  if (rows.length === 0) {
    rows = prepareCached(db, 
        `SELECT label_id, value FROM ax_labels WHERE value LIKE ? ESCAPE '\\' AND language = ? COLLATE NOCASE
           AND length(value) <= 80 ORDER BY length(value) LIMIT ${LABEL_ROWS}`
      )
      .all(`%${words.join(' ').replace(/[\\%_]/g, (c) => `\\${c}`)}%`, language) as { label_id: string; value: string }[];
  }
  return rows
    .map((r) => ({ labelId: r.label_id, value: r.value, score: matchScore(r.value, forms) }))
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || a.value.length - b.value.length)
    .slice(0, 150);
}

interface LabelledObject {
  id: number | bigint;
  type: string;
  name: string;
  label: string;
}

/** Objects of `types` whose `label` property is one of the matched labels. */
function objectsWithLabels(db: Database, labels: LabelMatch[], types: string[]): (LabelledObject & { match: LabelMatch })[] {
  if (labels.length === 0) return [];
  const byRef = new Map<string, LabelMatch>();
  for (const l of labels) for (const ref of labelReferences(l.labelId)) if (!byRef.has(ref)) byRef.set(ref, l);
  const refs = [...byRef.keys()];
  const labelled = `SELECT object_id, value FROM ax_properties WHERE key = 'label' AND value IN (${refs.map(() => '?').join(', ')})`;
  const rows: (LabelledObject & { match: LabelMatch })[] = [];
  for (const [{ value }, object] of rowsOwnedBy<{ object_id: number | bigint; value: string }>(db, labelled, refs, types)) {
    rows.push({ ...object, label: value, match: byRef.get(value)! });
    if (rows.length === 500) break;
  }
  return rows;
}

/** Objects of `types` whose name contains the term with its spaces removed. */
function objectsByName(db: Database, term: string, types: string[]): { id: number | bigint; type: string; name: string }[] {
  const compact = normalize(term).replace(/ /g, '');
  if (compact.length < 3) return [];
  const pattern = `%${compact.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  return prepareCached(db, 
      `SELECT id, type, name FROM ax_objects
       WHERE type IN (${types.map(() => '?').join(', ')}) AND name LIKE ? ESCAPE '\\'
       ORDER BY length(name) LIMIT 200`
    )
    .all(...types, pattern) as { id: number | bigint; type: string; name: string }[];
}

/** Name match score: the term as the whole name or the name minus a common suffix scores highest. */
function nameScore(name: string, term: string): number {
  const compact = normalize(term).replace(/ /g, '');
  const forms = termForms(term).map((f) => f.replace(/ /g, ''));
  const lower = name.toLowerCase();
  const stem = lower.replace(/(v\d+)?(entity|table|trans|line|lines)$/, '').replace(/v\d+$/, '');
  if (forms.includes(lower) || forms.includes(stem)) return 0.85;
  if (lower.startsWith(compact)) return 0.6;
  return 0.4;
}

/** One row per object field, keeping the best score (a glossary field can also match by label). */
function dedupedFields(fields: TermField[]): TermField[] {
  const best = new Map<string, TermField>();
  for (const f of fields) {
    const key = `${f.object}|${f.field}`.toLowerCase();
    const seen = best.get(key);
    if (!seen || seen.score < f.score) best.set(key, { ...f, score: Math.round(f.score * 100) / 100, label: f.label || seen?.label || '' });
  }
  return [...best.values()];
}

/** Ranked entities, tables, fields and enums for a plain business term, labels, names and the curated glossary. */
export function resolveBusinessTerm(db: Database, term: string, options: BusinessTermOptions = {}): BusinessTermResult {
  const language = options.language ?? 'en-US';
  const limit = Math.min(Math.max(options.limit ?? 10, 1), 100);
  const notes: string[] = [];
  const labels = matchingLabels(db, term, language);
  const glossaryMatches = matchGlossary(term, options.glossary ?? curatedGlossary()).slice(0, 5);
  if (labels.length === 0) {
    notes.push(`No ${language} label matches '${term}'; results come from ${glossaryMatches.length > 0 ? 'the glossary and ' : ''}object names only.`);
  }

  // A term can match hundreds of entities and only `limit` are returned, so a hit keeps the id and the full record
  // (properties, root data source, label) is read for the ones that make the list.
  const entityHits = new Map<string, { id: number | bigint; name: string; score: number; matchedBy: TermMatch[] }>();
  const addEntity = (id: number | bigint, name: string, score: number, match: TermMatch) => {
    const key = name.toLowerCase();
    let hit = entityHits.get(key);
    if (!hit) {
      hit = { id, name, score: 0, matchedBy: [] };
      entityHits.set(key, hit);
    }
    hit.score = Math.max(hit.score, score);
    if (hit.matchedBy.length < 6 && !hit.matchedBy.some((m) => m.source === match.source && m.text === match.text)) {
      hit.matchedBy.push(match);
    }
  };
  const tableHits = new Map<string, TermTable>();
  const addTable = (name: string, label: string, score: number, match: TermMatch) => {
    const key = name.toLowerCase();
    let hit = tableHits.get(key);
    if (!hit) {
      hit = { name, label, score: 0, confidence: 'low', entities: [], matchedBy: [] };
      tableHits.set(key, hit);
    }
    hit.score = Math.max(hit.score, score);
    if (!hit.label && label) hit.label = label;
    if (hit.matchedBy.length < 4 && !hit.matchedBy.some((m) => m.source === match.source && m.text === match.text)) {
      hit.matchedBy.push(match);
    }
  };
  const enums: TermEnum[] = [];

  // Objects whose own label matches.
  for (const obj of objectsWithLabels(db, labels, ['DataEntity', 'Table', 'View', 'Enum'])) {
    const match: TermMatch = { source: '', text: obj.match.value, labelId: obj.match.labelId };
    if (obj.type === 'DataEntity') addEntity(obj.id, obj.name, obj.match.score, { ...match, source: 'entity-label' });
    else if (obj.type === 'Enum') enums.push({ enum: obj.name, label: obj.match.value, score: obj.match.score });
    else addTable(obj.name, obj.match.value, obj.match.score * (obj.type === 'View' ? 0.9 : 1), { ...match, source: `${obj.type.toLowerCase()}-label` });
  }

  // Names: entities, their public names and tables.
  for (const obj of objectsByName(db, term, ['DataEntity', 'Table'])) {
    const score = nameScore(obj.name, term);
    if (obj.type === 'DataEntity') addEntity(obj.id, obj.name, score, { source: 'entity-name', text: obj.name });
    else addTable(obj.name, '', score, { source: 'table-name', text: obj.name });
  }
  let roots: ReturnType<typeof entityRoots> | undefined;
  const entityIndex = () => (roots ??= entityRoots(db));
  const compact = normalize(term).replace(/ /g, '');
  if (compact.length >= 3) {
    const { entities: all } = entityIndex();
    const nameOf = new Map(all.map((entity) => [entity.id, entity.name]));
    const publicNames = rowsByIds<{ object_id: number | bigint; value: string }>(
      db,
      (list) =>
        `SELECT object_id, value FROM ax_properties
         WHERE object_id IN (${list}) AND key IN ('publicEntityName', 'publicCollectionName') AND value LIKE ? ESCAPE '\\'`,
      all.map((entity) => entity.id),
      [`%${compact.replace(/[\\%_]/g, (c) => `\\${c}`)}%`]
    )
      .sort((a, b) => a.value.length - b.value.length)
      .slice(0, 200);
    for (const row of publicNames) addEntity(row.object_id, nameOf.get(row.object_id)!, nameScore(row.value, term), { source: 'public-name', text: row.value });
  }

  // Curated glossary entries: only the objects this index holds are used; the rest are dropped.
  const glossary: TermGlossaryHit[] = [];
  const glossaryFields: TermField[] = [];
  for (const { entry, score, matched } of glossaryMatches) {
    const resolved = resolveGlossaryEntry(db, entry);
    const found = resolved.tables.length + resolved.entities.length + resolved.fields.length + resolved.enums.length;
    if (found === 0) continue;
    glossary.push({ term: entry.term, matched, description: entry.description, ...(entry.note ? { note: entry.note } : {}), score });
    const match: TermMatch = { source: 'glossary', text: entry.term };
    // The entry lists objects in order of preference (header before lines), so later ones score a little lower.
    const ranked = (index: number) => score * Math.max(0.7, 1 - 0.1 * index);
    resolved.tables.forEach((t, i) => addTable(t.name, labelText(db, propertiesOf(db, t.id).label ?? '', language), ranked(i), match));
    resolved.entities.forEach((e, i) => addEntity(e.id, e.name, ranked(i), match));
    for (const f of resolved.fields) {
      glossaryFields.push({ objectType: f.object.type, object: f.object.name, field: f.field, label: labelText(db, f.label_id, language), edt: f.edt, score: score * 0.9 });
    }
    for (const e of resolved.enums) {
      enums.push({ enum: e.object.name, ...(e.value ? { value: e.value } : {}), label: labelText(db, e.label_id, language), score: score * 0.9 });
    }
  }

  // Entities over the matched tables inherit the table's score, a little lower than a direct match.
  if (tableHits.size > 0) {
    const { overTable } = entityIndex();
    const over = new Map([...tableHits.values()].map((table) => [table, overTable(table.name)]));
    const isPublic = publicAmong(db, [...over.values()].flat().map((entity) => entity.id));
    for (const [table, found] of over) {
      // Public entities first, then the shortest name.
      const ordered = found
        .map((entity) => ({ ...entity, isPublic: isPublic.has(entity.id) }))
        .sort((a, b) => Number(b.isPublic) - Number(a.isPublic) || a.name.length - b.name.length || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      table.entities = ordered.slice(0, 5).map((e) => e.name);
      for (const e of ordered.slice(0, 10)) {
        addEntity(e.id, e.name, table.score * 0.9, { source: 'backing-table', text: table.label || table.name, table: table.name });
      }
    }
  }

  // Enum values and fields of tables and entities with a matching label.
  const fields: TermField[] = [...glossaryFields];
  if (labels.length > 0) {
    const byRef = new Map<string, LabelMatch>();
    for (const l of labels.slice(0, 60)) for (const ref of labelReferences(l.labelId)) if (!byRef.has(ref)) byRef.set(ref, l);
    const refs = [...byRef.keys()];
    const placeholders = refs.map(() => '?').join(', ');

    const valueRows = `SELECT object_id, name, label_id FROM ax_enum_values WHERE label_id IN (${placeholders})`;
    let enumRows = 0;
    for (const [v, owner] of rowsOwnedBy<{ object_id: number | bigint; name: string; label_id: string }>(db, valueRows, refs, ['Enum'])) {
      const match = byRef.get(v.label_id)!;
      enums.push({ enum: owner.name, value: v.name, label: match.value, score: match.score * 0.9 });
      if (++enumRows === 100) break;
    }

    const fieldRows = `SELECT object_id, name, label_id, edt FROM ax_fields WHERE label_id <> '' AND label_id IN (${placeholders})`;
    let kept = 0;
    for (const [r, owner] of rowsOwnedBy<{ object_id: number | bigint; name: string; label_id: string; edt: string | null }>(db, fieldRows, refs, ['Table', 'DataEntity'])) {
      const match = byRef.get(r.label_id)!;
      fields.push({ objectType: owner.type, object: owner.name, field: r.name, label: match.value, edt: r.edt ?? '', score: match.score * 0.8 });
      if (++kept === 300) break;
    }
  }

  const rank = <T extends { score: number }>(items: T[], tie: (a: T, b: T) => number) =>
    items.sort((a, b) => b.score - a.score || tie(a, b)).slice(0, limit);

  const publicHits = publicAmong(db, [...entityHits.values()].map((hit) => hit.id));
  const entities = rank(
    [...entityHits.values()].map((hit) => {
      // Public entities are the ones code and integrations can call; prefer them among equals.
      const isPublic = publicHits.has(hit.id);
      return { ...hit, isPublic, score: Math.min(1, Math.round((hit.score + (isPublic ? 0.05 : 0)) * 100) / 100) };
    }),
    (a, b) => Number(b.isPublic) - Number(a.isPublic) || a.name.length - b.name.length || a.name.localeCompare(b.name)
  ).map(({ id, name, score, matchedBy }) => ({ ...summary(entityRecord(db, id, name, language)), score, confidence: confidenceOf(score), matchedBy }));
  const tables = rank(
    [...tableHits.values()].map((t) => ({ ...t, score: Math.round(t.score * 100) / 100, confidence: confidenceOf(t.score) })),
    (a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name)
  );
  const dedupedEnums = new Map<string, TermEnum>();
  for (const e of enums) {
    const key = `${e.enum}|${e.value ?? ''}`.toLowerCase();
    if (!dedupedEnums.has(key) || dedupedEnums.get(key)!.score < e.score) dedupedEnums.set(key, { ...e, score: Math.round(e.score * 100) / 100 });
  }

  if (entities.length > 0 && entities[0].confidence === 'low') {
    notes.push('No strong match: every entity found matches only part of the term. Check the label text before relying on them.');
  }
  if (entities.length === 0 && tables.length === 0) {
    notes.push(`Nothing in the index matches '${term}'. Try a shorter term, a synonym, or search_labels_fts.`);
  }

  return {
    term,
    language,
    glossary,
    entities,
    tables,
    fields: rank(dedupedFields(fields), (a, b) => a.object.localeCompare(b.object) || a.field.localeCompare(b.field)),
    enums: rank([...dedupedEnums.values()], (a, b) => a.enum.localeCompare(b.enum)),
    notes,
  };
}

// ---------------------------------------------------------------------------
// Optional sections for get_data_entity_details and check_entity_odata_readiness
// ---------------------------------------------------------------------------

/** One direct neighbour of an entity, without the depth and cardinality detail get_entity_relationships gives. */
export interface RelationshipBrief {
  kind: RelationshipKind;
  relation: string;
  source: Relationship['source'];
  toEntity: string | null;
  toPublicEntityName: string | null;
  toTable: string;
  joinFields: JoinField[];
}

export interface EntityTerm {
  term: string;
  /** glossary (a curated entry names the entity or its root table), entity-label or table-label. */
  source: 'glossary' | 'entity-label' | 'table-label';
  description?: string;
  note?: string;
}

export interface EntitySemanticSections {
  relationships?: { items: RelationshipBrief[]; truncated: boolean; notes: string[] };
  businessTerms?: EntityTerm[];
}

export interface EntitySemanticOptions {
  relationships?: boolean;
  businessTerms?: boolean;
  language?: string;
  /** Maximum relationships listed (default 25). */
  limit?: number;
  glossary?: GlossaryEntry[];
}

/** The business terms an entity answers to: its own label, its root table's label, and curated glossary entries. */
export function entityBusinessTerms(db: Database, entity: EntitySummary & { id?: number | bigint }, language = 'en-US', glossary = curatedGlossary()): EntityTerm[] {
  const terms: EntityTerm[] = [];
  const seen = new Set<string>();
  const add = (term: EntityTerm) => {
    const key = normalize(term.term);
    if (!key || seen.has(key)) return;
    seen.add(key);
    terms.push(term);
  };
  if (entity.label) add({ term: entity.label, source: 'entity-label' });
  if (entity.rootTable) {
    const table = getObjectHeader(db, entity.rootTable, 'Table');
    const label = table ? labelText(db, propertiesOf(db, table.id).label ?? '', language) : '';
    if (label) add({ term: label, source: 'table-label' });
  }
  const entityName = entity.name.toLowerCase();
  const rootTable = entity.rootTable.toLowerCase();
  for (const entry of glossary) {
    const names = (entry.entities ?? []).some((e) => e.toLowerCase() === entityName);
    const overTable = !!rootTable && (entry.tables ?? []).some((t) => t.toLowerCase() === rootTable);
    if (names || overTable) add({ term: entry.term, source: 'glossary', description: entry.description, ...(entry.note ? { note: entry.note } : {}) });
  }
  return terms;
}

/**
 * The optional `relationships` and `businessTerms` sections of an entity tool, both derived from the index
 * (relations, labels) and the curated glossary. Null when the entity is not in the index.
 */
export function entitySemanticSections(db: Database, entityName: string, options: EntitySemanticOptions): EntitySemanticSections | null {
  const language = options.language ?? 'en-US';
  const entity = findEntity(db, entityName, language);
  if (!entity) return null;
  const sections: EntitySemanticSections = {};
  if (options.relationships) {
    const limit = Math.min(Math.max(options.limit ?? 25, 1), 200);
    const result = getEntityRelationships(db, entity.name, { depth: 1, includeIncoming: false, limit, language });
    if ('error' in result) {
      sections.relationships = { items: [], truncated: false, notes: [result.error] };
    } else {
      sections.relationships = {
        items: result.relationships.map(({ kind, relation, source, toEntity, toPublicEntityName, toTable, joinFields }) => ({
          kind,
          relation,
          source,
          toEntity,
          toPublicEntityName,
          toTable,
          joinFields,
        })),
        truncated: result.truncated,
        notes: [...result.notes, 'Direct neighbours only; get_entity_relationships gives cardinality, incoming lookups and more hops.'],
      };
    }
  }
  if (options.businessTerms) sections.businessTerms = entityBusinessTerms(db, entity, language, options.glossary);
  return sections;
}
