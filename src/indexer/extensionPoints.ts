import type { SQLInputValue } from 'node:sqlite';
import type { Database } from './db.js';
import { EXTENSIONS_VERSION, META_KEYS, getMeta, getObjectHeader, suggestObjectNames, prepareCached } from './db.js';

/** A row of `ax_extension_points` with the extension class's package and model. */
export interface ExtensionPointRow {
  kind: string;
  extensionClass: string;
  method: string;
  targetType: string;
  targetName: string;
  targetElement: string;
  targetMember: string;
  event: string;
  line: number;
  package: string;
  model: string;
}

export interface ExtensionQuery {
  name: string;
  type?: string;
  /** Method or delegate wrapped or handled; matched case-insensitively. */
  member?: string;
  /** Form data source, `DataSource.Field` or control. */
  element?: string;
  limit: number;
}

/**
 * Whether this index holds extension points, and a note when they can be missing: the table is absent (an
 * index built by an older version) or the last run predates the extraction.
 */
export function extensionPointsStatus(db: Database): { available: boolean; note: string | null } {
  if (prepareCached(db, `SELECT 1 FROM sqlite_master WHERE name = 'ax_extension_points'`).get() === undefined) {
    return {
      available: false,
      note: 'This index was built by a version without extension-point extraction (no ax_extension_points table). Run the index command again with this version.',
    };
  }
  let recorded = 0;
  try {
    recorded = Number(getMeta(db, META_KEYS.extensionsVersion) ?? 0);
  } catch {
    return { available: true, note: null };
  }
  if (recorded < EXTENSIONS_VERSION) {
    return {
      available: true,
      note: 'The index was last built before extension points were extracted, so extensions can be missing. Run the index command again; it re-reads every class once.',
    };
  }
  return { available: true, note: null };
}

/** Kinds in the order the tool lists them: CoC first, then method handlers, then events. */
const KIND_ORDER = `CASE e.kind WHEN 'coc' THEN 0 WHEN 'pre' THEN 1 WHEN 'post' THEN 2 WHEN 'delegate' THEN 3 WHEN 'data' THEN 4 ELSE 5 END`;

/**
 * Extension points that target `name` (and `type`, `member`, `element` when given). An index without the
 * table (built by an older version) returns no rows.
 */
export function findExtensionPoints(db: Database, query: ExtensionQuery): ExtensionPointRow[] {
  if (prepareCached(db, `SELECT 1 FROM sqlite_master WHERE name = 'ax_extension_points'`).get() === undefined) return [];
  const where = ['e.target_name = ? COLLATE NOCASE'];
  const params: SQLInputValue[] = [query.name];
  if (query.type) {
    where.push('e.target_type = ?');
    params.push(query.type);
  }
  if (query.member) {
    where.push('e.target_member = ? COLLATE NOCASE');
    params.push(query.member);
  }
  if (query.element) {
    where.push(`(e.target_element = ? COLLATE NOCASE OR e.target_element LIKE ? ESCAPE '\\' COLLATE NOCASE)`);
    params.push(query.element, `${query.element.replace(/[\\%_]/g, '\\$&')}.%`);
  }
  params.push(query.limit);
  return prepareCached(db, 
      `SELECT e.kind, e.class_name AS extensionClass, e.method, e.target_type AS targetType, e.target_name AS targetName,
              e.target_element AS targetElement, e.target_member AS targetMember, e.event, e.line,
              COALESCE(o.package, '') AS package, COALESCE(o.model, '') AS model
         FROM ax_extension_points e
         LEFT JOIN ax_objects o ON o.id = e.object_id
        WHERE ${where.join(' AND ')}
        ORDER BY ${KIND_ORDER}, e.target_member COLLATE NOCASE, e.target_element COLLATE NOCASE, e.class_name COLLATE NOCASE, e.method COLLATE NOCASE
        LIMIT ?`
    )
    .all(...params) as unknown as ExtensionPointRow[];
}

export interface FindExtensionsResult {
  target: { name: string; type: string | null; member: string | null; element: string | null };
  /** Whether the index holds an object of that name (of `type`, when given). */
  targetIndexed: boolean;
  summary: Record<string, number>;
  extensions: ExtensionPointRow[];
  truncated: boolean;
  notes: string[];
}

const TARGET_TYPES = ['Class', 'Table', 'Form', 'DataEntity', 'View', 'Map'] as const;

/** The find_extensions answer: matching extension points, counts per kind and notes on gaps. */
export function findExtensions(db: Database, query: ExtensionQuery): FindExtensionsResult {
  const rows = findExtensionPoints(db, { ...query, limit: query.limit + 1 });
  const truncated = rows.length > query.limit;
  const extensions = rows.slice(0, query.limit);
  const summary: Record<string, number> = {};
  for (const row of extensions) summary[row.kind] = (summary[row.kind] ?? 0) + 1;

  const types = query.type ? [query.type] : TARGET_TYPES;
  const targetIndexed = types.some((type) => getObjectHeader(db, query.name, type) !== null);
  const notes: string[] = [];
  const status = extensionPointsStatus(db);
  if (status.note) notes.push(status.note);
  if (!targetIndexed) {
    const hints = types.flatMap((type) => suggestObjectNames(db, query.name, type, 3));
    notes.push(
      `${query.type ?? 'Object'} ${query.name} is not in this index${hints.length ? `; did you mean ${[...new Set(hints)].join(', ')}?` : '.'}`
    );
  }
  notes.push(
    'Read from class source at index time: [ExtensionOf] classes (a method that calls next is a wrapper), pre/post handlers, ' +
      '[SubscribesTo] delegate subscribers, and data and form event handlers. Handlers registered at run time (eventHandler(), ' +
      'onInserted += ...) are not listed.'
  );
  return {
    target: { name: query.name, type: query.type ?? null, member: query.member ?? null, element: query.element ?? null },
    targetIndexed,
    summary,
    extensions,
    truncated,
    notes,
  };
}
