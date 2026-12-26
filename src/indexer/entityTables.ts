import type { Database } from './db.js';
import { ENTITIES_VERSION, getMeta, getObjectHeader, getTableExtensions, META_KEYS, notFoundMessage, prepareCached } from './db.js';
import { labelText, relationsStatus, tableLineage } from './semantic.js';

/**
 * Which data entities read or load a table: the reverse of an entity's data sources. Read one table per statement:
 * the gateway runs this over views that lay the custom index on the standard one, where a join reads both whole.
 */

/** An entity field that maps the table field asked for. */
export interface EntityTableField {
  name: string;
  dataSource: string;
  allowEdit: boolean;
}

export interface EntityTableSource {
  name: string;
  role: 'root' | 'joined';
  /** The entity reads this data source but does not write it; null when the index predates the flag. */
  readOnly: boolean | null;
  /** Entity fields mapped to a field of this data source. */
  mappedFields: number;
}

/** What one entity extension adds over the table: data sources of its own, or fields mapped to the entity's. */
export interface EntityTableExtension {
  extension: string;
  dataSources: EntityTableSource[];
  /** Fields the extension maps to the table, through its own or the entity's data sources. */
  mappedFields: number;
  fields?: EntityTableField[];
}

export interface EntityOverTable {
  entity: string;
  /** Absent when only an extension of the entity is indexed here (a custom index without the standard one). */
  publicEntityName?: string;
  publicCollectionName?: string;
  label?: string;
  package?: string;
  isPublic?: boolean;
  isReadOnly?: boolean;
  isObsolete?: boolean;
  dataManagementEnabled?: boolean;
  stagingTable?: string;
  /** Whether a load through the entity writes the table (or the field asked for); null when the index cannot tell. */
  canWrite: boolean | null;
  dataSources: EntityTableSource[];
  fields?: EntityTableField[];
  extensions?: EntityTableExtension[];
}

export interface EntitiesForTable {
  table: string;
  field?: string;
  entityCount: number;
  entities: EntityOverTable[];
  notes: string[];
}

export interface EntitiesForTableOptions {
  field?: string;
  limit?: number;
  language?: string;
}

interface FieldMapping {
  object_id: number;
  name: string;
  allow_edit: number;
  data_source: string;
  data_field: string;
}

const same = (a: string | null | undefined, b: string | null | undefined): boolean => (a ?? '').toLowerCase() === (b ?? '').toLowerCase();

const IN_IDS = `IN (SELECT value FROM json_each(?))`;

function groupBy<T>(rows: readonly T[], key: (row: T) => number): Map<number, T[]> {
  const groups = new Map<number, T[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(row);
    else groups.set(key(row), [row]);
  }
  return groups;
}

/** Entities that write the table first, retired ones last; then root before joined, data management and public ones, the most mapped fields. */
export function compareEntitiesOverTable(a: EntityOverTable, b: EntityOverTable): number {
  const mapped = (row: EntityOverTable): number => [...row.dataSources, ...(row.extensions ?? [])].reduce((sum, part) => sum + part.mappedFields, 0);
  const rank = (row: EntityOverTable): number[] => [
    Number(row.isObsolete === true),
    row.canWrite === true ? 0 : row.canWrite === null ? 1 : 2,
    Number(!row.dataSources.some((ds) => ds.role === 'root')),
    Number(row.dataManagementEnabled !== true),
    Number(row.isPublic !== true),
    -mapped(row),
    row.entity.length,
  ];
  const [left, right] = [rank(a), rank(b)];
  const at = left.findIndex((value, i) => value !== right[i]);
  return at === -1 ? a.entity.localeCompare(b.entity) : left[at] - right[at];
}

/**
 * Whether a load writes the table through one of `sources`; with the `fields` that map a field asked for, whether it
 * writes that field. Null when only the missing flags of an older index stand in the way.
 */
export function writesTable(isReadOnly: boolean, sources: readonly EntityTableSource[], fields?: readonly EntityTableField[]): boolean | null {
  if (isReadOnly) return false;
  const used = fields ? fields.filter((f) => f.allowEdit).flatMap((f) => sources.filter((ds) => same(ds.name, f.dataSource))) : sources;
  if (used.some((ds) => ds.readOnly === false)) return true;
  return used.some((ds) => ds.readOnly === null) ? null : false;
}

/** The data entities over `table`, best one to load it first; a message when nothing here knows the table. */
export function findEntitiesForTable(db: Database, table: string, options: EntitiesForTableOptions = {}): EntitiesForTable | { error: string } {
  const { field, limit = 25, language = 'en-US' } = options;
  const flagsRead = Number(getMeta(db, META_KEYS.entitiesVersion) ?? 0) >= ENTITIES_VERSION;

  // An entity's own row holds its root data source, an extension's row the ones it adds; joined ones are relations.
  const direct = prepareCached(db, `SELECT object_id, name FROM ax_datasources WHERE table_name = ? COLLATE NOCASE ORDER BY id`).all(table) as {
    object_id: number;
    name: string;
  }[];
  const relations = relationsStatus(db);
  const joined = (
    relations.available ? prepareCached(db, `SELECT object_id, name FROM ax_relations WHERE kind = 'datasource' AND related = ? COLLATE NOCASE ORDER BY id`).all(table) : []
  ) as { object_id: number; name: string }[];
  const ids = [...new Set([...direct, ...joined].map((row) => row.object_id))];
  const entities = prepareCached(db, `SELECT id, name, package FROM ax_objects WHERE id ${IN_IDS} AND type = 'DataEntity'`).all(JSON.stringify(ids)) as {
    id: number;
    name: string;
    package: string;
  }[];
  const extensions = prepareCached(db, `SELECT id, name FROM ax_objects WHERE type = 'DataEntityExtension' ORDER BY name`).all() as { id: number; name: string }[];

  const read = JSON.stringify([...entities, ...extensions].map((row) => row.id));
  const properties = new Map(
    [
      ...groupBy(
        prepareCached(db, `SELECT object_id, key, value FROM ax_properties WHERE object_id ${IN_IDS}`).all(read) as { object_id: number; key: string; value: string }[],
        (row) => row.object_id
      ),
    ].map(([id, rows]) => [id, Object.fromEntries(rows.map((row) => [row.key, row.value]))])
  );
  const mappings = groupBy(
    prepareCached(
      db,
      `SELECT object_id, name, allow_edit, data_source, data_field FROM ax_fields WHERE object_id ${IN_IDS} AND data_source <> '' AND data_field <> '' ORDER BY id`
    ).all(read) as unknown as FieldMapping[],
    (row) => row.object_id
  );
  const directOf = groupBy(direct, (row) => row.object_id);
  const joinedOf = groupBy(joined, (row) => row.object_id);

  const mappedTo = (id: number, source: string): FieldMapping[] => (mappings.get(id) ?? []).filter((row) => same(row.data_source, source));
  // An object whose file could not be read again keeps its old rows, without this property, whatever the marker says.
  const readOnlyOf = new Map(
    [...properties].flatMap(([id, props]) => (props.readOnlyDataSources === undefined ? [] : [[id, new Set((JSON.parse(props.readOnlyDataSources) as string[]).map((ds) => ds.toLowerCase()))] as const]))
  );
  const stale = flagsRead ? [...entities, ...extensions.filter((ext) => directOf.has(ext.id))].filter((row) => !readOnlyOf.has(row.id)) : [];
  const sourceOf = (id: number, name: string, role: EntityTableSource['role']): EntityTableSource => ({
    name,
    role,
    readOnly: readOnlyOf.get(id)?.has(name.toLowerCase()) ?? null,
    mappedFields: mappedTo(id, name).length,
  });
  const asked = (rows: readonly FieldMapping[]): EntityTableField[] =>
    rows.filter((row) => same(row.data_field, field)).map((row) => ({ name: row.name, dataSource: row.data_source, allowEdit: row.allow_edit !== 0 }));

  /**
   * What each extension of `entity` adds, given the data sources the entity itself has over the table. An extension
   * may map its fields through a data source that another one adds.
   */
  const extensionsOf = (entity: string, own: readonly EntityTableSource[]): EntityTableExtension[] => {
    const all = extensions
      .filter((ext) => same(ext.name.split('.')[0], entity))
      .map((ext) => ({ ...ext, dataSources: (directOf.get(ext.id) ?? []).map((ds) => sourceOf(ext.id, ds.name, 'joined')) }));
    const names = [...new Set([...own, ...all.flatMap((ext) => ext.dataSources)].map((ds) => ds.name.toLowerCase()))];
    const added = all.map(({ id, name, dataSources }) => {
      const mapped = names.flatMap((source) => mappedTo(id, source));
      return { extension: name, dataSources, mappedFields: mapped.length, ...(field ? { fields: asked(mapped) } : {}) };
    });
    if (!field) return added.filter((ext) => ext.dataSources.length > 0 || ext.mappedFields > 0);
    // The extension that owns the data source stays when only another one maps the field through it.
    const used = new Set(added.flatMap((ext) => ext.fields ?? []).map((row) => row.dataSource.toLowerCase()));
    return added.filter((ext) => ext.fields?.length || ext.dataSources.some((ds) => used.has(ds.name.toLowerCase())));
  };

  const rowOf = (
    entity: { name: string; package: string },
    props: Record<string, string>,
    dataSources: EntityTableSource[],
    fields: EntityTableField[],
    added: EntityTableExtension[]
  ): EntityOverTable => ({
    entity: entity.name,
    publicEntityName: props.publicEntityName ?? '',
    publicCollectionName: props.publicCollectionName ?? '',
    label: props.label ?? '',
    package: entity.package,
    isPublic: props.isPublic === 'true',
    isReadOnly: props.isReadOnly === 'true',
    ...(props.isObsolete !== undefined ? { isObsolete: props.isObsolete === 'true', dataManagementEnabled: props.dataManagementEnabled === 'true' } : {}),
    stagingTable: props.stagingTable ?? '',
    canWrite: writesTable(
      props.isReadOnly === 'true',
      [...dataSources, ...added.flatMap((ext) => ext.dataSources)],
      field ? [...fields, ...added.flatMap((ext) => ext.fields ?? [])] : undefined
    ),
    dataSources,
    ...(field ? { fields } : {}),
    ...(added.length ? { extensions: added } : {}),
  });

  const rows: EntityOverTable[] = [];
  for (const entity of entities) {
    const dataSources = [
      ...(directOf.get(entity.id) ?? []).map((ds) => sourceOf(entity.id, ds.name, 'root')),
      ...(joinedOf.get(entity.id) ?? []).map((ds) => sourceOf(entity.id, ds.name, 'joined')),
    ];
    const fields = asked(dataSources.flatMap((ds) => mappedTo(entity.id, ds.name)));
    const added = extensionsOf(entity.name, dataSources);
    if (field && fields.length === 0 && added.length === 0) continue;
    rows.push(rowOf(entity, properties.get(entity.id) ?? {}, dataSources, fields, added));
  }

  // Extensions that bring the table to an entity which does not use it otherwise, or which is not in this index. For
  // the latter the entity's data sources are unknown, so one named like the table is taken to read it.
  const listed = new Set(entities.map((row) => row.name.toLowerCase()));
  for (const base of [...new Set(extensions.map((ext) => ext.name.split('.')[0]))]) {
    if (listed.has(base.toLowerCase())) continue;
    listed.add(base.toLowerCase());
    const assumed: EntityTableSource[] = [{ name: table, role: 'joined', readOnly: null, mappedFields: 0 }];
    if (extensionsOf(base, assumed).length === 0) continue;
    const header = getObjectHeader(db, base, 'DataEntity');
    const added = extensionsOf(base, header ? [] : assumed);
    if (added.length === 0) continue;
    if (!header) {
      rows.push({ entity: base, canWrite: null, dataSources: [], extensions: added });
      continue;
    }
    const props = prepareCached(db, `SELECT key, value FROM ax_properties WHERE object_id = ?`).all(header.id) as { key: string; value: string }[];
    rows.push(rowOf(header, Object.fromEntries(props.map((row) => [row.key, row.value])), [], [], added));
  }

  // An entity may read a view or another entity, so those are answered too.
  const target = ['Table', 'View', 'DataEntity'].map((type) => getObjectHeader(db, table, type)).find((row) => row !== null);
  if (rows.length === 0 && !target) return { error: notFoundMessage(db, 'Table', table, 'Table') };

  const notes: string[] = [];
  if (!flagsRead) {
    notes.push('This index predates read-only data sources and extension data sources, so canWrite can be null and extensions can be missing. Run the index command again; it re-reads the entities once.');
  }
  // The layered index reads this marker from the standard index, which may be older than the custom one.
  if (relations.note) notes.push('Joined data sources can be missing: this index was built before they were read. Run the index command again.');
  if (stale.length) notes.push(`${stale.map((row) => row.name).join(', ')}: the file could not be read again, so whether its data sources are read-only is unknown.`);
  if (rows.length === 0) {
    const parents = target?.type === 'Table' ? tableLineage(db, target.name).slice(1) : [];
    const known = !field || !target || target.type !== 'Table' || hasField(db, [target.name, ...parents], field);
    notes.push(
      known
        ? `No indexed entity ${field ? `maps ${table}.${field}` : `has ${table} as a data source`}. One that reaches it through a view or another entity is not listed.`
        : `${target.name} has no field ${field} in this index.`
    );
    if (parents.length) notes.push(`${target?.name} extends ${parents.join(', ')}: entities may use the parent table.`);
  }

  rows.sort(compareEntitiesOverTable);
  return {
    table: target?.name ?? table,
    ...(field ? { field } : {}),
    entityCount: rows.length,
    entities: rows.slice(0, limit).map((row) => (row.label === undefined ? row : { ...row, label: labelText(db, row.label, language) })),
    notes,
  };
}

/** Whether one of `tables`, or an extension of one, has the field. */
function hasField(db: Database, tables: readonly string[], field: string): boolean {
  return tables.some((table) => {
    const header = getObjectHeader(db, table, 'Table');
    const own = header && prepareCached(db, `SELECT 1 FROM ax_fields WHERE object_id = ? AND name = ? COLLATE NOCASE LIMIT 1`).get(header.id, field);
    return Boolean(own) || getTableExtensions(db, table).some((ext) => ext.fields.some((row) => same(row.name, field)));
  });
}
