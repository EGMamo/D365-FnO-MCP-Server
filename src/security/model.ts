import type { Database } from '../indexer/db.js';
import { keptPerConnection } from '../indexer/dataSignature.js';
import { getObjectHeader, getSecurityGrants, getXrefsTo, type SecurityGrantRow, prepareCached } from '../indexer/db.js';

/**
 * Read-only traversal of the indexed security model:
 * Role -(role_duty)-> Duty -(duty_privilege)-> Privilege -(entrypoint|entity_permission)-> MenuItem/DataEntity
 * plus Role -(role_privilege)-> Privilege, Role -(subrole)-> Role and
 * Role/Duty extensions that contribute to their base object via `extends`.
 */

const MENU_ITEM_TYPES = ['MenuItemDisplay', 'MenuItemAction', 'MenuItemOutput'] as const;

/** Keep unresolved references visible, but use indexed spelling for known objects. */
function indexedName(db: Database, name: string, type: string): string {
  return getObjectHeader(db, name, type)?.name ?? name;
}

/**
 * Names per `IN (...)` list. SQLite's bound-parameter limit is 32766 in the bundled build and 999 in old ones;
 * a chunk plus the query's other parameters stays under both.
 */
export const SECURITY_IN_CHUNK = 500;

/** SQLite's NOCASE folds ASCII letters only; names compare the same way here. */
const fold = (name: string): string => name.replace(/[A-Z]/g, (c) => c.toLowerCase());

function chunked<T>(items: readonly T[], size = SECURITY_IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const placeholders = (count: number): string => Array.from({ length: count }, () => '?').join(', ');

function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const list = out.get(k);
    if (list) list.push(row);
    else out.set(k, [row]);
  }
  return out;
}

/** `SystemUser.MyExtension` -> `SystemUser`: extension files are named after the object they extend. */
export function extensionBaseName(name: string): string {
  const dot = name.indexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}

/** The role or duty an xref source contributes to: extensions resolve to their base object. */
function owningName(fromType: string, fromName: string): string {
  return fromType.endsWith('Extension') ? extensionBaseName(fromName) : fromName;
}

interface Definition {
  name: string;
  extensions: string[];
  /** xref kind -> indexed target names, sorted. */
  targets: Map<string, string[]>;
}

/**
 * Memoized, batched reads of the security graph. A walk asks for a whole level of roles or duties at once, so each
 * level costs a few `IN (...)` queries (chunked by SECURITY_IN_CHUNK) instead of several queries per object. Answers
 * are the same as reading object by object: names resolve like getObjectHeader (an exact match wins, otherwise the
 * first case-insensitive match by name) and xrefs match names case-insensitively, as getXrefsFrom/getXrefsTo do.
 * Nothing is precomputed or stored, so it cannot go stale.
 */
class SecurityGraph {
  /** type -> requested name -> indexed spelling, or null when no object of that type has the name. */
  private readonly names = new Map<string, Map<string, string | null>>();
  /** `${baseType}|${indexed name}` -> definition. */
  private readonly definitions = new Map<string, Definition>();
  /** `${type}|${kind}|${folded name}` -> owning roles or duties, indexed and sorted. */
  private readonly referencing = new Map<string, string[]>();

  constructor(private readonly db: Database) {}

  private nameMap(type: string): Map<string, string | null> {
    let map = this.names.get(type);
    if (!map) {
      map = new Map();
      this.names.set(type, map);
    }
    return map;
  }

  /** Resolves every name of `type` not resolved yet, in chunked queries. */
  resolve(names: Iterable<string>, type: string): void {
    const map = this.nameMap(type);
    const missing = [...new Set(names)].filter((name) => !map.has(name));
    if (missing.length === 0) return;
    const byFold = new Map<string, string[]>();
    for (const chunk of chunked(missing)) {
      const rows = prepareCached(
        this.db,
        // +type keeps SQLite off the (type, name) index, which cannot seek a name in any casing and reads every
        // object of the type for each chunk (20,000 privileges on the standard application); the name index seeks.
        `SELECT name FROM ax_objects WHERE +type = ? AND name COLLATE NOCASE IN (${placeholders(chunk.length)}) ORDER BY name`
      ).all(type, ...chunk) as { name: string }[];
      for (const { name } of rows) {
        const list = byFold.get(fold(name));
        if (list) list.push(name);
        else byFold.set(fold(name), [name]);
      }
    }
    for (const name of missing) {
      const candidates = byFold.get(fold(name)) ?? [];
      map.set(name, candidates.includes(name) ? name : (candidates[0] ?? null));
    }
  }

  /** Indexed spelling of a known object; an unknown name stays as it was written. */
  indexedName(name: string, type: string): string {
    this.resolve([name], type);
    return this.nameMap(type).get(name) ?? name;
  }

  exists(name: string, type: string): boolean {
    this.resolve([name], type);
    return this.nameMap(type).get(name) !== null;
  }

  /** Loads the definitions (the object plus its extensions, and their targets of `kinds`) of every name in one pass. */
  define(names: Iterable<string>, baseType: 'SecurityRole' | 'SecurityDuty', kinds: readonly string[]): void {
    const requested = [...new Set(names)];
    this.resolve(requested, baseType);
    const indexed = [...new Set(requested.map((name) => this.indexedName(name, baseType)))].filter(
      (name) => !this.definitions.has(`${baseType}|${name}`)
    );
    if (indexed.length === 0) return;
    const extensionType = `${baseType}Extension`;

    const extensionRows: { from_type: string; from_name: string; to_name: string }[] = [];
    for (const chunk of chunked(indexed)) {
      extensionRows.push(
        ...(prepareCached(
          this.db,
          `SELECT from_type, from_name, to_name FROM ax_xref
            WHERE to_type = ? AND xref_kind = 'extends' AND to_name COLLATE NOCASE IN (${placeholders(chunk.length)}) ORDER BY id`
        ).all(baseType, ...chunk) as { from_type: string; from_name: string; to_name: string }[])
      );
    }
    const extensionsByBase = groupBy(
      extensionRows.filter((row) => row.from_type === extensionType),
      (row) => fold(row.to_name)
    );
    const extensionsOf = (name: string) => (extensionsByBase.get(fold(name)) ?? []).map((row) => row.from_name).sort();

    const sources: { type: string; names: string[] }[] = [
      { type: baseType, names: indexed },
      { type: extensionType, names: [...new Set(indexed.flatMap(extensionsOf))] },
    ];
    const targetRows: { from_type: string; from_name: string; to_type: string; to_name: string; xref_kind: string }[] = [];
    for (const { type, names: sourceNames } of sources) {
      for (const chunk of chunked(sourceNames, SECURITY_IN_CHUNK - kinds.length)) {
        targetRows.push(
          ...(prepareCached(
            this.db,
            `SELECT from_type, from_name, to_type, to_name, xref_kind FROM ax_xref
              WHERE from_type = ? AND from_name COLLATE NOCASE IN (${placeholders(chunk.length)})
                AND xref_kind IN (${placeholders(kinds.length)}) ORDER BY id`
          ).all(type, ...chunk, ...kinds) as typeof targetRows)
        );
      }
    }
    for (const [type, rows] of groupBy(targetRows, (row) => row.to_type)) this.resolve(rows.map((row) => row.to_name), type);
    const targetsBySource = groupBy(targetRows, (row) => `${row.from_type}|${fold(row.from_name)}`);

    for (const name of indexed) {
      const extensions = extensionsOf(name);
      const rows = [
        ...(targetsBySource.get(`${baseType}|${fold(name)}`) ?? []),
        ...extensions.flatMap((extension) => targetsBySource.get(`${extensionType}|${fold(extension)}`) ?? []),
      ];
      const targets = new Map<string, string[]>();
      for (const kind of kinds) {
        const set = new Set(rows.filter((row) => row.xref_kind === kind).map((row) => this.indexedName(row.to_name, row.to_type)));
        targets.set(kind, [...set].sort());
      }
      this.definitions.set(`${baseType}|${name}`, { name, extensions, targets });
    }
  }

  definition(name: string, baseType: 'SecurityRole' | 'SecurityDuty', kinds: readonly string[]): Definition {
    this.define([name], baseType, kinds);
    return this.definitions.get(`${baseType}|${this.indexedName(name, baseType)}`)!;
  }

  /** Loads the roles or duties that reference each name through `kind`, extensions resolved to their base. */
  loadReferencing(names: Iterable<string>, type: string, kind: string): void {
    const missing = [...new Set([...names].map(fold))].filter((name) => !this.referencing.has(`${type}|${kind}|${name}`));
    if (missing.length === 0) return;
    const rows: { from_type: string; from_name: string; to_name: string }[] = [];
    for (const chunk of chunked(missing)) {
      rows.push(
        ...(prepareCached(
          this.db,
          `SELECT from_type, from_name, to_name FROM ax_xref
            WHERE to_type = ? AND xref_kind = ? AND to_name COLLATE NOCASE IN (${placeholders(chunk.length)}) ORDER BY id`
        ).all(type, kind, ...chunk) as typeof rows)
      );
    }
    const owners = rows.map((row) => ({
      key: fold(row.to_name),
      name: owningName(row.from_type, row.from_name),
      type: row.from_type.replace(/Extension$/, ''),
    }));
    for (const [ownerType, list] of groupBy(owners, (owner) => owner.type)) this.resolve(list.map((owner) => owner.name), ownerType);
    const byTarget = groupBy(owners, (owner) => owner.key);
    for (const name of missing) {
      const set = new Set((byTarget.get(name) ?? []).map((owner) => this.indexedName(owner.name, owner.type)));
      this.referencing.set(`${type}|${kind}|${name}`, [...set].sort());
    }
  }

  referencingOf(name: string, type: string, kind: string): string[] {
    this.loadReferencing([name], type, kind);
    return this.referencing.get(`${type}|${kind}|${fold(name)}`)!;
  }

  /**
   * Roles that include each of `roles` as a sub-role, transitively, keyed by the indexed role name. The upward graph
   * is read one level at a time for all roles together; each closure is then walked in memory. Cycle-safe.
   */
  parentRoles(roles: readonly string[]): Map<string, string[]> {
    this.resolve(roles, 'SecurityRole');
    const starts = [...new Set(roles.map((role) => this.indexedName(role, 'SecurityRole')))];
    let level = starts;
    const fetched = new Set<string>();
    while (level.length > 0) {
      this.loadReferencing(level, 'SecurityRole', 'subrole');
      level.forEach((role) => fetched.add(fold(role)));
      level = [...new Set(level.flatMap((role) => this.referencingOf(role, 'SecurityRole', 'subrole')))].filter(
        (role) => !fetched.has(fold(role))
      );
    }
    const out = new Map<string, string[]>();
    for (const role of starts) {
      const found = new Set<string>();
      const queue = [role];
      while (queue.length > 0) {
        const current = queue.shift()!;
        for (const parent of this.referencingOf(current, 'SecurityRole', 'subrole')) {
          if (parent !== role && !found.has(parent)) {
            found.add(parent);
            queue.push(parent);
          }
        }
      }
      out.set(role, [...found].sort());
    }
    return out;
  }
}

const ROLE_KINDS = ['role_duty', 'role_privilege', 'subrole'] as const;
const DUTY_KINDS = ['duty_privilege'] as const;

/** Graphs shared by the calls of one expandRole cache (analyzeSodConflicts flattens many roles with one). */
const graphsByCache = new WeakMap<Map<string, EffectiveRole>, SecurityGraph>();

export interface RoleDefinition {
  name: string;
  extensions: string[];
  duties: string[];
  privileges: string[];
  subRoles: string[];
}

function roleDefinitionOf(graph: SecurityGraph, role: string): RoleDefinition {
  const def = graph.definition(role, 'SecurityRole', ROLE_KINDS);
  return {
    name: def.name,
    extensions: def.extensions,
    duties: def.targets.get('role_duty')!,
    privileges: def.targets.get('role_privilege')!,
    subRoles: def.targets.get('subrole')!,
  };
}

/** A role's direct content including what its extensions add. */
export function getRoleDefinition(db: Database, role: string): RoleDefinition {
  return roleDefinitionOf(new SecurityGraph(db), role);
}

/** A duty's privileges including what its extensions add. */
export function getDutyPrivileges(db: Database, duty: string): { extensions: string[]; privileges: string[] } {
  const def = new SecurityGraph(db).definition(duty, 'SecurityDuty', DUTY_KINDS);
  return { extensions: def.extensions, privileges: def.targets.get('duty_privilege')! };
}

export interface EffectiveRole {
  role: string;
  /** Roles included through sub-role nesting (excluding the role itself). */
  subRoles: string[];
  duties: string[];
  /** Privilege name -> how it is granted ("duty:X", or "role:Y" for a direct grant). */
  privileges: Map<string, string[]>;
  /** Roles/duties referenced but not present in the index. */
  missing: string[];
}

/**
 * Flattens a role through sub-roles, duties and extensions, breadth first: each level of sub-roles and the duties
 * it adds are read together (SecurityGraph). Cycle-safe: each role is expanded once. `cache` can be shared across
 * calls for batch analysis.
 */
export function expandRole(db: Database, role: string, cache: Map<string, EffectiveRole> = new Map()): EffectiveRole {
  let graph = graphsByCache.get(cache);
  if (!graph) {
    graph = new SecurityGraph(db);
    graphsByCache.set(cache, graph);
  }
  role = graph.indexedName(role, 'SecurityRole');
  const cached = cache.get(role);
  if (cached) return cached;

  const duties = new Set<string>();
  const privileges = new Map<string, string[]>();
  const missing = new Set<string>();
  const visitedRoles = new Set<string>();
  const dutyPrivileges = new Map<string, string[]>();

  const addPrivilege = (priv: string, via: string) => {
    const list = privileges.get(priv);
    if (!list) privileges.set(priv, [via]);
    else if (!list.includes(via)) list.push(via);
  };

  let queue = [role];
  while (queue.length > 0) {
    // One level, in queue order, each role once.
    const level: string[] = [];
    for (const current of queue) {
      if (visitedRoles.has(current)) continue;
      visitedRoles.add(current);
      level.push(current);
    }
    graph.define(level, 'SecurityRole', ROLE_KINDS);
    const defs = level.map((current) => roleDefinitionOf(graph, current));
    const newDuties = defs.flatMap((def) => def.duties).filter((duty) => !dutyPrivileges.has(duty));
    graph.define(newDuties, 'SecurityDuty', DUTY_KINDS);
    graph.resolve(newDuties, 'SecurityDuty');

    const next: string[] = [];
    level.forEach((current, i) => {
      if (current !== role && !graph.exists(current, 'SecurityRole')) missing.add(`SecurityRole:${current}`);
      const def = defs[i];
      for (const priv of def.privileges) addPrivilege(priv, `role:${current}`);
      for (const duty of def.duties) {
        duties.add(duty);
        let privs = dutyPrivileges.get(duty);
        if (!privs) {
          privs = graph.definition(duty, 'SecurityDuty', DUTY_KINDS).targets.get('duty_privilege')!;
          dutyPrivileges.set(duty, privs);
          if (!graph.exists(duty, 'SecurityDuty')) missing.add(`SecurityDuty:${duty}`);
        }
        for (const priv of privs) addPrivilege(priv, `duty:${duty}`);
      }
      for (const sub of def.subRoles) if (!visitedRoles.has(sub)) next.push(sub);
    });
    queue = next;
  }

  visitedRoles.delete(role);
  const result: EffectiveRole = {
    role,
    subRoles: [...visitedRoles].sort(),
    duties: [...duties].sort(),
    privileges: new Map([...privileges.entries()].sort(([a], [b]) => a.localeCompare(b))),
    missing: [...missing].sort(),
  };
  cache.set(role, result);
  return result;
}

/** Duties that contain a privilege (extensions resolved to their base duty). */
export function dutiesContainingPrivilege(db: Database, privilege: string): string[] {
  return new SecurityGraph(db).referencingOf(privilege, 'SecurityPrivilege', 'duty_privilege');
}

/** Roles that directly contain a duty (extensions resolved to their base role). */
export function rolesContainingDuty(db: Database, duty: string): string[] {
  return new SecurityGraph(db).referencingOf(duty, 'SecurityDuty', 'role_duty');
}

/** Roles that grant a privilege directly, without a duty. */
export function rolesContainingPrivilegeDirectly(db: Database, privilege: string): string[] {
  return new SecurityGraph(db).referencingOf(privilege, 'SecurityPrivilege', 'role_privilege');
}

/** Roles that include `role` as a sub-role, transitively. Cycle-safe. */
export function parentRoles(db: Database, role: string): string[] {
  const graph = new SecurityGraph(db);
  const parents = graph.parentRoles([role]);
  return parents.get(graph.indexedName(role, 'SecurityRole'))!;
}

export function getPrivilegeGrants(db: Database, privilege: string): SecurityGrantRow[] {
  return getSecurityGrants(db, privilege);
}

export interface EntryPointTarget {
  type: string;
  name: string;
  /** The object a menu item opens, when the entry point was resolved from that object. */
  target?: { type: string; name: string };
}

/**
 * Entry points that expose an object. Menu items and data entities are entry
 * points themselves; forms, classes and reports are reached through the menu
 * items that target them.
 */
export function resolveEntryPoints(db: Database, objectType: string, objectName: string): EntryPointTarget[] {
  objectName = indexedName(db, objectName, objectType);
  if ((MENU_ITEM_TYPES as readonly string[]).includes(objectType) || objectType === 'DataEntity') {
    return [{ type: objectType, name: objectName }];
  }
  return getXrefsTo(db, objectName, objectType, undefined, 'menuitem_target')
    .map((x) => ({ type: x.from_type, name: x.from_name, target: { type: objectType, name: objectName } }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export interface SecurityPath {
  entryPoint: { type: string; name: string };
  privilege: string;
  grants: string;
  /** Null when the privilege is granted directly to the role. */
  duty: string | null;
  role: string;
  /** Set when `role` gets access only because it nests this sub-role. */
  viaSubRole?: string;
}

/**
 * Every Role -> (Duty) -> Privilege path that grants access to an entry point. The duties, roles and parent roles of
 * all privileges are read level by level in batches (SecurityGraph); the paths come out in the same order as walking
 * one privilege at a time.
 */
export function findSecurityPaths(db: Database, entryPoint: EntryPointTarget): SecurityPath[] {
  const kind = entryPoint.type === 'DataEntity' ? 'entity_permission' : 'entrypoint';
  const privileges = [...new Set(getXrefsTo(db, entryPoint.name, entryPoint.type, undefined, kind).map((x) => x.from_name))].sort();
  const graph = new SecurityGraph(db);
  graph.loadReferencing(privileges, 'SecurityPrivilege', 'duty_privilege');
  graph.loadReferencing(privileges, 'SecurityPrivilege', 'role_privilege');
  const duties = privileges.flatMap((privilege) => graph.referencingOf(privilege, 'SecurityPrivilege', 'duty_privilege'));
  graph.loadReferencing(duties, 'SecurityDuty', 'role_duty');

  const directByPrivilege = privileges.map((privilege) => {
    const direct: { duty: string | null; role: string }[] = [];
    for (const duty of graph.referencingOf(privilege, 'SecurityPrivilege', 'duty_privilege')) {
      for (const role of graph.referencingOf(duty, 'SecurityDuty', 'role_duty')) direct.push({ duty, role });
    }
    for (const role of graph.referencingOf(privilege, 'SecurityPrivilege', 'role_privilege')) direct.push({ duty: null, role });
    return direct;
  });
  const parents = graph.parentRoles(directByPrivilege.flat().map((d) => d.role));

  const paths: SecurityPath[] = [];
  privileges.forEach((privilege, i) => {
    const grantRow = getSecurityGrants(db, privilege).find(
      (g) => g.target_name.toLowerCase() === entryPoint.name.toLowerCase() && g.target_type === entryPoint.type
    );
    const base = {
      entryPoint: { type: entryPoint.type, name: entryPoint.name },
      privilege,
      grants: grantRow?.grants ?? '',
    };
    for (const d of directByPrivilege[i]) {
      paths.push({ ...base, ...d });
      const roleParents = parents.get(graph.indexedName(d.role, 'SecurityRole')) ?? [];
      for (const parent of roleParents) paths.push({ ...base, duty: d.duty, role: parent, viaSubRole: d.role });
    }
  });
  return paths;
}

export interface SodRule {
  name: string;
  dutyA: string;
  dutyB: string;
}

export interface SodConflict {
  rule: string;
  role: string;
  dutyA: string;
  dutyB: string;
}

/**
 * The effective duties of roles, by the name a role was asked under, kept per connection until the index changes.
 * Expanding every role of the standard application took 6 to 8 s on the hosted plan, on each call.
 */
const roleDuties = keptPerConnection(() => new Map<string, { role: string; duties: Map<string, string> }>());

/** Roles whose effective duties include both duties of a segregation-of-duties rule. */
export function analyzeSodConflicts(db: Database, rules: SodRule[], roles: string[]): SodConflict[] {
  const known = roleDuties(db);
  const cache = new Map<string, EffectiveRole>();
  const conflicts: SodConflict[] = [];
  for (const role of roles) {
    let effective = known.get(role);
    if (!effective) {
      const expanded = expandRole(db, role, cache);
      effective = { role: expanded.role, duties: new Map(expanded.duties.map((duty) => [duty.toLowerCase(), duty])) };
      known.set(role, effective);
    }
    for (const rule of rules) {
      const dutyA = effective.duties.get(rule.dutyA.toLowerCase());
      const dutyB = effective.duties.get(rule.dutyB.toLowerCase());
      if (dutyA && dutyB) {
        conflicts.push({ rule: rule.name, role: effective.role, dutyA, dutyB });
      }
    }
  }
  return conflicts;
}

export function listRoleNames(db: Database): string[] {
  return (
    prepareCached(db, `SELECT name FROM ax_objects WHERE type = 'SecurityRole' ORDER BY name`).all() as { name: string }[]
  ).map((r) => r.name);
}
