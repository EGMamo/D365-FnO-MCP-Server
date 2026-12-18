/**
 * verify_xpp_names: checks the AOT names a draft of X++ uses (src/xpp/nameRefs.ts) against the index, so a model can
 * catch an invented class, method, field or enum value before it presents the code. A name is reported missing only
 * when the index has the owner and the owner (its base types and Chain of Command extensions included) does not
 * declare the member; kernel types and anything the reader could not tie to a type are listed as not checked.
 */
import type { Database } from '../indexer/db.js';
import * as dbUtils from '../indexer/db.js';
import { osaDistance } from '../indexer/fuzzyNames.js';
import { closestMemberNames } from '../indexer/memberHints.js';
import { extractNameRefs, KERNEL_TYPES, type NameRef } from '../xpp/nameRefs.js';

/** Element types a declaration or `new` may name. */
const TYPE_TYPES = ['Class', 'Table', 'View', 'Map', 'DataEntity', 'Edt', 'Enum'];
/** Element types with methods. */
const METHOD_TYPES = ['Class', 'Table', 'View', 'Map', 'DataEntity'];
/** Element types with fields a variable can read. */
const FIELD_TYPES = new Set(['Table', 'View', 'Map', 'DataEntity']);

/** Fields every table buffer has (system fields). Lower case. */
const SYSTEM_FIELDS = new Set(
  'recid dataareaid tableid recversion partition createddatetime modifieddatetime createdby modifiedby createdtransactionid modifiedtransactionid validfrom validto'.split(' ')
);

/** Methods every table buffer has from xRecord / Common. Lower case. */
const RECORD_METHODS = new Set(
  (
    'insert update delete write validatewrite validatefield validatedelete validatefieldvalue initvalue modifiedfield modifiedfieldvalue ' +
    'doinsert doupdate dodelete clear data reread selectforupdate orig isformdatasource datasource skipdatamethods skipdatabaselog skipevents ' +
    'skipaosvalidation settmp istmp settmpdata checkrecord caption getfieldvalue setfieldvalue renameprimarykey merge buf2con con2buf ' +
    'concurrencymodel selectlocked selectwithrepeatableread readpast recordlevelsecurity setconnection getphysicaltablename ' +
    'aosvalidateinsert aosvalidateupdate aosvalidatedelete aosvalidateread postload helpfield tablename toolTipRecord tooltipfield ' +
    'validtimestatemode validtimestateupdatemode cancreatedonset hasfielddatachanged fieldchanged isfieldset companyinfo equal'
  )
    .toLowerCase()
    .split(/\s+/)
);

/** Methods every class has from Object. Lower case. */
const OBJECT_METHODS = new Set(['new', 'tostring', 'equal', 'gethashcode', 'handle', 'objectonserver', 'finalize']);

/** A name to check: read from code (with its line and text) or passed in as parts. */
export type NameRefInput = Omit<NameRef, 'line' | 'text'> & { line?: number; text?: string };

export interface NameIssue {
  text: string;
  /** 0 when the name was passed in rather than read from code. */
  /** Line in the source; absent for names passed as parts. */
  line?: number;
  kind: NameRef['kind'];
  owner: string;
  member?: string;
  problem: string;
  closest: string[];
}

export interface NameSkip {
  text: string;
  /** Line in the source; absent for names passed as parts. */
  line?: number;
  kind: NameRef['kind'];
  owner: string;
  member?: string;
  reason: string;
}

/** How a name reads when it was passed in as parts: `CustTable.find()`, `NoYes::Yes`, `tableNum(CustTable)`. */
export function refText(ref: NameRefInput): string {
  if (ref.text) return ref.text;
  switch (ref.kind) {
    case 'type':
      return ref.owner;
    case 'new':
      return `new ${ref.owner}`;
    case 'element':
      return `${ref.elementType ?? 'element'} ${ref.owner}`;
    case 'staticMethod':
      return `${ref.owner}::${ref.member}()`;
    case 'enumValue':
      return `${ref.owner}::${ref.member}`;
    case 'method':
      return `${ref.owner}.${ref.member}()`;
    case 'field':
      return `${ref.owner}.${ref.member}`;
  }
}

/** Identity of a name for matching results across indexes: kind, owner and member, case-insensitive. */
export const refKey = (ref: { kind: string; owner: string; member?: string; elementType?: string }) =>
  `${ref.kind}|${(ref.elementType ?? '').toLowerCase()}|${ref.owner.toLowerCase()}|${(ref.member ?? '').toLowerCase()}`;

export interface NameCheckResult {
  /** Names read from the code. */
  checked: number;
  /** Names the index confirms. */
  verified: number;
  /** Names the index contradicts: the owner is missing, or it does not declare the member. */
  missing: NameIssue[];
  /** Names that could not be checked (kernel types, enum or EDT owners), with the reason. */
  notChecked: NameSkip[];
  note: string;
}

interface Owner {
  name: string;
  type: string;
  ids: (number | bigint)[];
}

export function verifyXppNames(db: Database, source: string): NameCheckResult {
  return verifyNameRefs(db, extractNameRefs(source));
}

export function verifyNameRefs(db: Database, refs: readonly NameRefInput[]): NameCheckResult {
  const result: NameCheckResult = { checked: refs.length, verified: 0, missing: [], notChecked: [], note: '' };
  const owners = new Map<string, Owner | null>();

  /** The first indexed element named `name` among `types`, with its base types and CoC extension classes. */
  const ownerOf = (name: string, types: readonly string[]): Owner | null => {
    const key = `${types.join(',')}|${name.toLowerCase()}`;
    if (owners.has(key)) return owners.get(key)!;
    let found: Owner | null = null;
    for (const type of types) {
      const header = dbUtils.getObjectHeader(db, name, type);
      if (!header) continue;
      found = { name: header.name, type, ids: chainIds(db, header.name, type) };
      break;
    }
    owners.set(key, found);
    return found;
  };

  const parts = (ref: NameRefInput) => ({
    text: refText(ref),
    ...(ref.line === undefined ? {} : { line: ref.line }),
    kind: ref.kind,
    owner: ref.owner,
    ...(ref.member === undefined ? {} : { member: ref.member }),
  });
  const miss = (ref: NameRefInput, problem: string, closest: string[]) => result.missing.push({ ...parts(ref), problem, closest });
  const skip = (ref: NameRefInput, reason: string) => result.notChecked.push({ ...parts(ref), reason });
  const isKernel = (name: string) => KERNEL_TYPES.has(name.toLowerCase());

  for (const ref of refs) {
    if (ref.kind === 'type' || ref.kind === 'new' || ref.kind === 'element') {
      const types = ref.elementType ? [ref.elementType] : ref.kind === 'new' ? ['Class'] : TYPE_TYPES;
      if (ownerOf(ref.owner, types)) result.verified++;
      else if (isKernel(ref.owner)) skip(ref, 'kernel type, not in the AOT index');
      else miss(ref, `no ${types.length === 1 ? types[0].toLowerCase() : 'type'} named ${ref.owner}`, suggest(db, ref.owner, types));
      continue;
    }

    if (ref.kind === 'enumValue') {
      const enumOwner = ownerOf(ref.owner, ['Enum']);
      if (enumOwner) {
        const values = enumValueNames(db, enumOwner.name);
        if (has(values, ref.member!)) result.verified++;
        else miss(ref, `enum ${enumOwner.name} has no value ${ref.member}`, closestMemberNames(values, ref.member!));
      } else if (ownerOf(ref.owner, METHOD_TYPES)) skip(ref, 'a constant or static member of a class or table; only methods are indexed');
      else if (isKernel(ref.owner)) skip(ref, 'kernel type, not in the AOT index');
      else miss(ref, `no enum, class or table named ${ref.owner}`, suggest(db, ref.owner, ['Enum', ...METHOD_TYPES]));
      continue;
    }

    const memberTypes = ref.elementType ? [ref.elementType] : METHOD_TYPES;
    const owner = ownerOf(ref.owner, memberTypes);
    if (!owner) {
      if (isKernel(ref.owner)) skip(ref, 'kernel type, not in the AOT index');
      else if (ownerOf(ref.owner, ['Edt', 'Enum'])) skip(ref, `${ref.owner} is an EDT or enum`);
      // A member an extension in this index adds (a custom index holds the extension but not the standard owner).
      else if (has(extensionMemberNames(db, ref.owner, ref.kind), ref.member!)) result.verified++;
      // A variable of an unknown type was already reported once, under its declaration.
      else if (ref.kind === 'method' || ref.kind === 'field') skip(ref, `type ${ref.owner} is not in the index`);
      else miss(ref, `no ${memberTypes.length === 1 ? memberTypes[0].toLowerCase() : 'class or table'} named ${ref.owner}`, suggest(db, ref.owner, memberTypes));
      continue;
    }

    if (ref.kind === 'field') {
      if (!FIELD_TYPES.has(owner.type)) {
        skip(ref, `${owner.type.toLowerCase()} members other than methods are not indexed`);
        continue;
      }
      const fields = fieldNames(db, owner);
      if (has(fields, ref.member!) || SYSTEM_FIELDS.has(ref.member!.toLowerCase())) result.verified++;
      else if (has(methodNames(db, owner), ref.member!)) result.verified++; // a method passed as a value, e.g. a delegate
      else miss(ref, `${owner.type.toLowerCase()} ${owner.name} has no field ${ref.member}`, closestMemberNames(fields, ref.member!));
      continue;
    }

    // method / staticMethod
    const methods = methodNames(db, owner);
    const inherited = owner.type === 'Class' ? OBJECT_METHODS : RECORD_METHODS;
    if (has(methods, ref.member!) || inherited.has(ref.member!.toLowerCase())) result.verified++;
    else if (owner.type === 'Class' && extendsKernel(db, owner)) skip(ref, `${owner.name} extends a kernel class whose methods are not indexed`);
    else miss(ref, `${owner.type.toLowerCase()} ${owner.name} has no method ${ref.member}`, closestMemberNames(methods, ref.member!));
  }

  result.note = noteFor(result);
  return result;
}

/** The closing advice for a result, also used after the gateway merges two. */
export function noteFor(result: NameCheckResult): string {
  return result.missing.length > 0
      ? 'Replace each missing name with one the index has (the closest are listed) or confirm it with search_symbols "Object.member"; do not present code that uses a missing name.'
      : 'Every name that could be checked is in the index. Names under notChecked were not verified.';
}

const has = (names: readonly string[], name: string) => names.some((n) => n.toLowerCase() === name.toLowerCase());

/** Up to 3 near names across the allowed types, closest spelling first (ties keep each type's own ranking). */
function suggest(db: Database, name: string, types: readonly string[]): string[] {
  const q = name.toLowerCase();
  const seen = new Set<string>();
  const all: { name: string; dist: number; order: number }[] = [];
  for (const type of types) {
    for (const candidate of dbUtils.suggestObjectNames(db, name, type, 3)) {
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      all.push({ name: candidate, dist: osaDistance(q, candidate.toLowerCase(), 64), order: all.length });
    }
  }
  return all.sort((a, b) => a.dist - b.dist || a.order - b.order).slice(0, 3).map((c) => c.name);
}

/** Ids of the element, its base types (`extends`, up to 10 levels) and the CoC classes that extend any of them. */
function chainIds(db: Database, name: string, type: string): (number | bigint)[] {
  const ids: (number | bigint)[] = [];
  const seen = new Set<string>();
  let current: string | undefined = name;
  for (let depth = 0; current && depth < 10 && !seen.has(current.toLowerCase()); depth++) {
    seen.add(current.toLowerCase());
    const header = dbUtils.getObjectHeader(db, current, type);
    if (!header) break;
    ids.push(header.id);
    const extensions = dbUtils
      .prepareCached(db, `SELECT o.id FROM ax_xref x JOIN ax_objects o ON o.type = 'Class' AND o.name = x.from_name
         WHERE x.xref_kind = 'extension_of' AND x.to_name = ? COLLATE NOCASE`)
      .all(header.name) as { id: number | bigint }[];
    ids.push(...extensions.map((row) => row.id));
    const base = dbUtils.prepareCached(db, `SELECT value FROM ax_properties WHERE object_id = ? AND key = 'extends'`).get(header.id) as
      | { value: string | null }
      | undefined;
    current = base?.value || undefined;
  }
  return ids;
}

/** True when the top of the chain extends a type the index does not have (a kernel class such as FormRun). */
function extendsKernel(db: Database, owner: Owner): boolean {
  const last = owner.ids.length > 0 ? owner.ids[owner.ids.length - 1] : null;
  if (last === null) return false;
  const row = dbUtils
    .prepareCached(db, `SELECT p.value FROM ax_objects o JOIN ax_properties p ON p.object_id = o.id AND p.key = 'extends' WHERE o.id = ?`)
    .get(last) as { value: string | null } | undefined;
  return Boolean(row?.value && !dbUtils.getObjectHeader(db, row.value, owner.type));
}

function methodNames(db: Database, owner: Owner): string[] {
  const select = dbUtils.prepareCached(db, `SELECT name FROM ax_methods WHERE object_id = ?`);
  return owner.ids.flatMap((id) => (select.all(id) as { name: string }[]).map((row) => row.name));
}

function fieldNames(db: Database, owner: Owner): string[] {
  const select = dbUtils.prepareCached(db, `SELECT name FROM ax_fields WHERE object_id = ?`);
  const own = owner.ids.flatMap((id) => (select.all(id) as { name: string }[]).map((row) => row.name));
  const extensionType = owner.type === 'Table' ? 'TableExtension' : owner.type === 'DataEntity' ? 'DataEntityExtension' : null;
  if (!extensionType) return own;
  const escaped = owner.name.replace(/[\\%_]/g, (c) => `\\${c}`).toLowerCase();
  const added = dbUtils
    .prepareCached(db, `SELECT DISTINCT f.name FROM ax_fields f JOIN ax_objects o ON o.id = f.object_id
       WHERE o.type = ? AND lower(o.name) LIKE ? ESCAPE '\\'`)
    .all(extensionType, `${escaped}.%`) as { name: string }[];
  return [...own, ...added.map((row) => row.name)];
}

/** Values of the enum and of its indexed extensions (`Enum.Suffix`). */
function enumValueNames(db: Database, enumName: string): string[] {
  const escaped = enumName.replace(/[\\%_]/g, (c) => `\\${c}`).toLowerCase();
  const rows = dbUtils
    .prepareCached(db, `SELECT v.name FROM ax_enum_values v JOIN ax_objects o ON o.id = v.object_id
       WHERE (o.type = 'Enum' AND o.name = ? COLLATE NOCASE) OR (o.type = 'EnumExtension' AND lower(o.name) LIKE ? ESCAPE '\\')`)
    .all(enumName, `${escaped}.%`) as { name: string }[];
  return rows.map((row) => row.name);
}

/** Members that extensions in this index add to `owner` without the owner itself being indexed: fields of table and
 * entity extensions (`Owner.Suffix`), methods of Chain of Command classes. */
function extensionMemberNames(db: Database, owner: string, kind: NameRef['kind']): string[] {
  if (kind === 'field') {
    const escaped = owner.replace(/[\\%_]/g, (c) => `\\${c}`).toLowerCase();
    const rows = dbUtils
      .prepareCached(db, `SELECT DISTINCT f.name FROM ax_fields f JOIN ax_objects o ON o.id = f.object_id
         WHERE o.type IN ('TableExtension', 'DataEntityExtension') AND lower(o.name) LIKE ? ESCAPE '\\'`)
      .all(`${escaped}.%`) as { name: string }[];
    return rows.map((row) => row.name);
  }
  if (kind !== 'method' && kind !== 'staticMethod') return [];
  const rows = dbUtils
    .prepareCached(db, `SELECT DISTINCT m.name FROM ax_xref x JOIN ax_objects o ON o.type = 'Class' AND o.name = x.from_name
       JOIN ax_methods m ON m.object_id = o.id WHERE x.xref_kind = 'extension_of' AND x.to_name = ? COLLATE NOCASE`)
    .all(owner) as { name: string }[];
  return rows.map((row) => row.name);
}
