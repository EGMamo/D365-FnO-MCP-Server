/**
 * verify_xpp_names: checks the AOT names a draft of X++ uses (src/xpp/nameRefs.ts) against the index, so a model can
 * catch an invented class, method, field or enum value before it presents the code. A name is reported missing only
 * when the index has the owner and the owner (its base types and Chain of Command extensions included) does not
 * declare the member; kernel types and anything the reader could not tie to a type are listed as not checked.
 * `next method()` and `this.member` in a Chain of Command class are checked against the element the class extends.
 */
import type { Database } from '../indexer/db.js';
import * as dbUtils from '../indexer/db.js';
import { dataSignature } from '../indexer/dataSignature.js';
import { osaDistance } from '../indexer/fuzzyNames.js';
import { closestMemberNames } from '../indexer/memberHints.js';
import { storedPlainMethods } from '../indexer/methodSource.js';
import { parseXppMethods } from '../indexer/parser.js';
import { extractNameRefs, KERNEL_TYPES, type NameRef } from '../xpp/nameRefs.js';

/** Element types a declaration or `new` may name. */
const TYPE_TYPES = ['Class', 'Table', 'View', 'Map', 'DataEntity', 'Edt', 'Enum'];
/** Element types with methods. */
const METHOD_TYPES = ['Class', 'Table', 'View', 'Map', 'DataEntity'];
/** Element types with fields a variable can read; also what a table intrinsic (`tableNum`, `fieldNum`) accepts. */
const TABLE_TYPES = ['Table', 'View', 'Map', 'DataEntity'];
const FIELD_TYPES = new Set(TABLE_TYPES);

/** System fields every table buffer has. Lower case. */
const SYSTEM_FIELDS = new Set(['recid', 'tableid', 'recversion', 'partition']);
/** System fields a table has only when a property turns them on (CreatedDateTime, ValidTimeStateFieldType...),
 * which the index does not keep. Lower case. */
const OPTIONAL_SYSTEM_FIELDS = new Set(
  'createddatetime modifieddatetime createdby modifiedby createdtransactionid modifiedtransactionid validfrom validto'.split(' ')
);

/** The element types a reference may name: a table intrinsic takes any table-like element. */
const typesFor = (elementType: string | undefined, fallback: readonly string[]): readonly string[] =>
  elementType === undefined ? fallback : elementType === 'Table' ? TABLE_TYPES : [elementType];

/** Methods every table buffer has from xRecord / Common: the list in Microsoft's "System tables" reference and
 * the rest of the Common class in the .NET API reference (setLink, the skipDataSource* family). The kernel is not
 * in the AOT, so no index holds these. Lower case. */
const RECORD_METHODS = new Set(
  (
    'insert update delete write validatewrite validatefield validatedelete validatefieldvalue validaterelations initvalue modifiedfield ' +
    'modifiedfieldvalue doinsert doupdate dodelete doclear dovalidatedelete clear data reread selectforupdate orig isformdatasource ' +
    'datasource skipdatamethods skipdatabaselog skipevents skipaosvalidation settmp istmp settmpdata settempdb checkrecord ' +
    'checkinvalidfieldaccess checkrestricteddeleteactions caption context getfieldvalue setfieldvalue renameprimarykey merge buf2con ' +
    'con2buf concurrencymodel selectlocked selectwithrepeatableread selectrefrecord readpast readcommittedlock recordlevelsecurity ' +
    'setconnection setcrosspartition getphysicaltablename gettabletype getsqlstatement getinstancerelationtype ' +
    'gettableininstancehierarchy getallowredefault getdefaultingdependencies getpresencefielddata aosvalidateinsert aosvalidateupdate ' +
    'aosvalidatedelete aosvalidateread postload helpfield tablename toolTipRecord tooltipfield validtimestatemode ' +
    'validtimestateupdatemode cancreatedonset cansubmittoworkflow hasfielddatachanged fieldchanged fieldstate fieldaccessright ' +
    'fieldbufferaccessright tableaccessright tablebufferaccessright inputstatus interactivecontext isfieldset isfielddataretrieved ' +
    'isnewrecord ispartofuowsavechanges companyinfo equal skipttscheck skipdeleteactions skipdeletemethod skipbusinessevents ' +
    'skippostload skipnumbersequencecheck skipdatasourcevalidatefield skipdatasourcevalidatewrite skipdatasourcevalidatedelete ' +
    'skipdatasourceinitvalue skipdatasourcedefaultrow overwritesystemfields company istempdb wascached disablecache dispose ' +
    'linkphysicaltableinstance defaultfield defaultrow getextension xml tostring joinchild joinparent takeownership ' +
    'takeownershipoftempdbtable useexistingtempdbtable setlink relatedtable hasrelatedtable relationpath setsqltracing setxdscontext ' +
    'suppresswarnings querytimeout querytimedout dbopintransaction rowcount ttsbegin ttscommit ttsabort'
  )
    .toLowerCase()
    .split(/\s+/)
);

/** Methods every class has from the X++ Object class, and the .NET methods every object has (GetType, Equals).
 * Lower case. */
const OBJECT_METHODS = new Set(['new', 'tostring', 'equal', 'equals', 'gethashcode', 'gettype', 'handle', 'objectonserver', 'finalize']);

/** A name to check: read from code (with its line and text) or passed in as parts. */
export type NameRefInput = Omit<NameRef, 'line' | 'text'> & { line?: number; text?: string };

export interface NameIssue {
  text: string;
  /** Line in the source; absent for names passed as parts. */
  line?: number;
  kind: NameRef['kind'];
  owner: string;
  member?: string;
  elementType?: string;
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
  elementType?: string;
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
  /** The element and its base types (`extends`), nearest first. */
  chain: (number | bigint)[];
  /** Names of the chain's elements, in the same order. */
  names: string[];
  /** Chain of Command classes extending any element of the chain (only their non-private methods are callable). */
  extensions: (number | bigint)[];
  /** Member lists, read once per owner for the run. */
  methods?: MethodRow[];
  fields?: string[];
}

/** How many unknown owners of one call get close names looked up. */
const MAX_SUGGESTED = 15;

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
      found = { name: header.name, type, ...chainOf(db, header.name, type) };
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
    ...(ref.elementType === undefined ? {} : { elementType: ref.elementType }),
  });
  const miss = (ref: NameRefInput, problem: string, closest: string[]) => result.missing.push({ ...parts(ref), problem, closest });
  const skip = (ref: NameRefInput, reason: string) => result.notChecked.push({ ...parts(ref), reason });
  const isKernel = (name: string) => KERNEL_TYPES.has(name.toLowerCase());
  // Near names for an owner the index lacks, looked up once per name and for the first MAX_SUGGESTED names only:
  // each lookup reads every object name of the allowed types, on the thread that answers every other caller.
  const suggestions = new Map<string, string[]>();
  let unsuggested = 0;
  const suggestFor = (name: string, types: readonly string[]): string[] => {
    const key = `${types.join(',')}|${name.toLowerCase()}`;
    const known = suggestions.get(key);
    if (known) return known;
    if (suggestions.size >= MAX_SUGGESTED) {
      unsuggested++;
      return [];
    }
    const found = suggest(db, name, types);
    suggestions.set(key, found);
    return found;
  };
  const enumValues = new Map<string, string[]>();
  const valuesOf = (name: string): string[] => {
    const key = name.toLowerCase();
    let values = enumValues.get(key);
    if (!values) enumValues.set(key, (values = enumValueNames(db, name)));
    return values;
  };
  const extensionMembers = new Map<string, string[]>();
  const extensionMembersOf = (owner: string, kind: NameRef['kind'], types: readonly string[]): string[] => {
    const key = `${kind}|${types.join(',')}|${owner.toLowerCase()}`;
    let names = extensionMembers.get(key);
    if (!names) extensionMembers.set(key, (names = extensionMemberNames(db, owner, kind, types)));
    return names;
  };
  /** Whether the class around a `this.member()` call is in the index and has the method itself, private or not. */
  const declaredOnSelf = (ref: NameRefInput): boolean => {
    if (!ref.self || !ref.member) return false;
    const self = ownerOf(ref.self, ['Class']);
    return self !== null && has(methodNames(db, self), ref.member);
  };
  // Owners the code declares a variable of, or names in an intrinsic (the `classStr(X)` of an ExtensionOf): a missing
  // one is reported once, under that declaration or intrinsic, not again for every member read from it.
  const declaredTypes = new Set(refs.filter((ref) => ref.kind === 'type' || ref.kind === 'element').map((ref) => ref.owner.toLowerCase()));

  for (const ref of refs) {
    if (ref.declaredHere) {
      skip(ref, `${ref.owner} is declared in this code, not in the index yet`);
      continue;
    }
    if (ref.kind === 'type' || ref.kind === 'new' || ref.kind === 'element') {
      const types = typesFor(ref.elementType, ref.kind === 'new' ? ['Class'] : TYPE_TYPES);
      if (ownerOf(ref.owner, types)) result.verified++;
      else if (isKernel(ref.owner)) skip(ref, 'kernel type, not in the AOT index');
      else if (ref.mayBeClr) skip(ref, CLR_REASON);
      else miss(ref, `no ${types.length === 1 ? types[0].toLowerCase() : 'type'} named ${ref.owner}`, suggestFor(ref.owner, types));
      continue;
    }

    if (ref.kind === 'enumValue') {
      const enumOwner = ownerOf(ref.owner, ['Enum']);
      if (enumOwner) {
        const values = valuesOf(enumOwner.name);
        if (has(values, ref.member!)) result.verified++;
        else miss(ref, `enum ${enumOwner.name} has no value ${ref.member}`, closestMemberNames(values, ref.member!));
      } else if (has(valuesOf(ref.owner), ref.member!)) result.verified++; // an extension value; the base enum is elsewhere
      else if (ownerOf(ref.owner, METHOD_TYPES)) skip(ref, 'a constant or static member of a class or table; only methods are indexed');
      else if (isKernel(ref.owner)) skip(ref, 'kernel type, not in the AOT index');
      else if (ref.mayBeClr) skip(ref, CLR_REASON);
      else miss(ref, `no enum, class or table named ${ref.owner}`, suggestFor(ref.owner, ['Enum', ...METHOD_TYPES]));
      continue;
    }

    const memberTypes = typesFor(ref.elementType, METHOD_TYPES);
    const owner = ownerOf(ref.owner, memberTypes);
    if (!owner) {
      if (isKernel(ref.owner)) skip(ref, 'kernel type, not in the AOT index');
      else if (ownerOf(ref.owner, ['Edt', 'Enum'])) skip(ref, `${ref.owner} is an EDT or enum`);
      else if (declaredOnSelf(ref)) result.verified++;
      // A member an extension in this index adds (a custom index holds the extension but not the standard owner).
      else if (has(extensionMembersOf(ref.owner, ref.kind, memberTypes), ref.member!)) result.verified++;
      // Or a static extension class adds: its first parameter names the owner, wherever the owner itself is indexed.
      // An owner this index lacks may be a table, so a method added to every table buffer (`Common`) counts too.
      else if (ref.kind === 'method' && hasExtensionMethod(db, ref.elementType === 'Class' ? [ref.owner] : [ref.owner, 'Common'], ref.member!)) result.verified++;
      // A variable of an unknown type was already reported once, under its declaration.
      else if ((ref.kind === 'method' || ref.kind === 'field') && declaredTypes.has(ref.owner.toLowerCase())) skip(ref, `type ${ref.owner} is not in the index`);
      else if (ref.mayBeClr) skip(ref, CLR_REASON);
      else miss(ref, `no ${memberTypes.length === 1 ? memberTypes[0].toLowerCase() : 'class or table'} named ${ref.owner}`, suggestFor(ref.owner, memberTypes));
      continue;
    }

    if (ref.kind === 'field') {
      if (!FIELD_TYPES.has(owner.type)) {
        skip(ref, `${owner.type.toLowerCase()} members other than methods are not indexed`);
        continue;
      }
      const fields = fieldNames(db, owner);
      const lower = ref.member!.toLowerCase();
      if (has(fields, ref.member!) || SYSTEM_FIELDS.has(lower)) result.verified++;
      else if (lower === 'dataareaid') {
        if (owner.type === 'Table' && savesPerCompany(db, owner) === false) miss(ref, `table ${owner.name} is shared across companies and has no DataAreaId`, []);
        else result.verified++;
      } else if (OPTIONAL_SYSTEM_FIELDS.has(lower)) skip(ref, 'a system field the table has only when a table property turns it on; that property is not indexed');
      // A method passed as a value (a delegate); an intrinsic such as fieldNum must name a field.
      else if (!ref.elementType && has(methodNames(db, owner), ref.member!)) result.verified++;
      else miss(ref, `${owner.type.toLowerCase()} ${owner.name} has no field ${ref.member}`, closestMemberNames(fields, ref.member!));
      continue;
    }

    // method / staticMethod
    const all = methodRows(db, owner);
    const methods = all.map((m) => m.name);
    const found = all.filter((m) => m.name.toLowerCase() === ref.member!.toLowerCase());
    const inherited = owner.type === 'Class' ? OBJECT_METHODS : RECORD_METHODS;
    if (ref.kind === 'staticMethod' && found.length > 0 && found.every((m) => m.isStatic === false)) {
      miss(ref, `${ref.member} is an instance method of ${owner.name}; call it on a variable, not with ::`, []);
    } else if (found.length > 0 || (ref.kind === 'method' && inherited.has(ref.member!.toLowerCase())) || declaredOnSelf(ref)) result.verified++;
    else if (ref.kind === 'method' && hasExtensionMethod(db, FIELD_TYPES.has(owner.type) ? [...owner.names, 'Common'] : owner.names, ref.member!)) result.verified++;
    else if (owner.type === 'Class' && extendsKernel(db, owner)) skip(ref, `${owner.name} extends a kernel class whose methods are not indexed`);
    else if (owner.type === 'DataEntity' && !all.some((m) => m.own)) skip(ref, `no methods of data entity ${owner.name} are indexed`);
    else if (!extensionsIndexed(db)) skip(ref, 'this index predates Chain of Command extension rows, so extension methods cannot be ruled out; re-index');
    else miss(ref, `${owner.type.toLowerCase()} ${owner.name} has no method ${ref.member}`, closestMemberNames(methods, ref.member!));
  }

  result.note = noteFor(result);
  if (unsuggested > 0) result.note += ` Close names are listed for the first ${MAX_SUGGESTED} unknown owners only; look the others up with search_symbols.`;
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

/** The element and its base types (`extends`, up to 10 levels), and the CoC classes that extend any of them. */
function chainOf(db: Database, name: string, type: string): Pick<Owner, 'chain' | 'names' | 'extensions'> {
  const chain: (number | bigint)[] = [];
  const names: string[] = [];
  const extensions: (number | bigint)[] = [];
  const seen = new Set<string>();
  let current: string | undefined = name;
  for (let depth = 0; current && depth < 10 && !seen.has(current.toLowerCase()); depth++) {
    seen.add(current.toLowerCase());
    const header = dbUtils.getObjectHeader(db, current, type);
    if (!header) break;
    chain.push(header.id);
    names.push(header.name);
    extensions.push(...cocClassIds(db, header.name, type));
    current = extendsOf(db, header.id) ?? undefined;
  }
  return { chain, names, extensions };
}

// The lookups below read one table per statement and join here: over the gateway's layered index every table is a
// UNION ALL view, and SQLite cannot push a join key into one, so a joined statement reads both tables whole.

/** The Chain of Command classes that extend the element `name` of `type`. */
function cocClasses(db: Database, name: string, type: string): { id: number | bigint; name: string }[] {
  const targets = dbUtils
    .prepareCached(db, `SELECT DISTINCT from_name FROM ax_xref WHERE xref_kind = 'extension_of' AND to_name = ? COLLATE NOCASE AND to_type IN (?, ?)`)
    .all(name, type, cocTargetType(type)) as { from_name: string }[];
  const select = dbUtils.prepareCached(db, `SELECT id FROM ax_objects WHERE type = 'Class' AND name = ?`);
  return targets.flatMap((row) => (select.all(row.from_name) as { id: number | bigint }[]).map((o) => ({ id: o.id, name: row.from_name })));
}

const cocClassIds = (db: Database, name: string, type: string) => cocClasses(db, name, type).map((row) => row.id);

/** Where a method that an element does not declare itself comes from. */
export interface InheritedMethod {
  /** The base type or Chain of Command class that declares it. */
  declaredIn: string;
  declaredInType: string;
  via: 'base' | 'extension';
}

/**
 * Looks for `method` above and beside the element `name` of `type`: the non-private methods of its base types
 * (`extends`), nearest first, then those of the Chain of Command classes that extend it or a base type. `unindexedBase` is the
 * base type the chain stops at when the index does not have it (a kernel class, or a standard one a custom index
 * lacks); `kernel` says the method is one every class or table buffer has without a declaration in the AOT.
 */
export function findInheritedMethod(
  db: Database,
  name: string,
  type: string,
  method: string
): { found: InheritedMethod | null; unindexedBase: string | null; kernel: boolean } {
  const lower = method.toLowerCase();
  const { chain, names } = chainOf(db, name, type);
  const select = dbUtils.prepareCached(db, `SELECT name, access_modifier FROM ax_methods WHERE object_id = ?`);
  type Row = { name: string; access_modifier: string | null };
  const declares = (id: number | bigint) =>
    (select.all(id) as Row[]).some((row) => row.name.toLowerCase() === lower && (row.access_modifier ?? '').toLowerCase() !== 'private');
  const top = chain.at(-1);
  const base = top === undefined ? null : extendsOf(db, top);
  const unindexedBase = base && !dbUtils.getObjectHeader(db, base, type) ? base : null;
  const kernel = (type === 'Class' ? OBJECT_METHODS : RECORD_METHODS).has(lower);
  for (let i = 1; i < chain.length; i++) {
    // A private method of a base type is not inherited: the subclass cannot call it.
    if (declares(chain[i])) return { found: { declaredIn: names[i], declaredInType: type, via: 'base' }, unindexedBase, kernel };
  }
  for (const owner of names) {
    for (const extension of cocClasses(db, owner, type)) {
      if (declares(extension.id)) return { found: { declaredIn: extension.name, declaredInType: 'Class', via: 'extension' }, unindexedBase, kernel };
    }
  }
  return { found: null, unindexedBase, kernel };
}

/** Ids of the extension elements of `name` (`Name.Suffix`) of one type, e.g. TableExtension. */
function extensionIds(db: Database, name: string, extensionType: string): (number | bigint)[] {
  // '/' is the character after '.', so the range holds exactly the names that start with `Name.`, in any casing. The
  // unary + keeps SQLite on the name index: there are thousands of extensions of a type and a few of one element.
  const rows = dbUtils
    .prepareCached(db, `SELECT id FROM ax_objects WHERE name >= ? COLLATE NOCASE AND name < ? COLLATE NOCASE AND +type = ?`)
    .all(`${name}.`, `${name}/`, extensionType) as { id: number | bigint }[];
  return rows.map((row) => row.id);
}

/** Distinct member names of the given objects. */
function memberNames(db: Database, table: 'ax_fields' | 'ax_enum_values', ids: readonly (number | bigint)[]): string[] {
  const select = dbUtils.prepareCached(db, `SELECT name FROM ${table} WHERE object_id = ?`);
  return [...new Set(ids.flatMap((id) => (select.all(id) as { name: string }[]).map((row) => row.name)))];
}

/** How a CoC class names its target: `tableStr` for every table-like element, so those are recorded as Table. */
const cocTargetType = (type: string): string => (FIELD_TYPES.has(type) ? 'Table' : type);

const extendsOf = (db: Database, id: number | bigint): string | null => {
  const row = dbUtils.prepareCached(db, `SELECT value FROM ax_properties WHERE object_id = ? AND key = 'extends'`).get(id) as
    | { value: string | null }
    | undefined;
  return row?.value || null;
};

/** True when the top of the inheritance chain extends a type the index does not have (a kernel class such as FormRun). */
function extendsKernel(db: Database, owner: Owner): boolean {
  const top = owner.chain.at(-1);
  if (top === undefined) return false;
  const base = extendsOf(db, top);
  return Boolean(base && !dbUtils.getObjectHeader(db, base, owner.type));
}

/** False when a table's SaveDataPerCompany is No; null when the index does not say. */
function savesPerCompany(db: Database, owner: Owner): boolean | null {
  const row = dbUtils
    .prepareCached(db, `SELECT value FROM ax_properties WHERE object_id = ? AND key = 'saveDataPerCompany'`)
    .get(owner.chain[0]) as { value: string | null } | undefined;
  return row?.value == null ? null : row.value !== 'false';
}

interface MethodRow {
  name: string;
  /** null when the declaration could not be read (staticness is then left unchecked). */
  isStatic: boolean | null;
  /** Declared on the element or a base type, not added by an extension class. */
  own: boolean;
}

const CLR_REASON = 'not in the index; the code has using directives, so this may be a .NET type';

/** Whether the index has the `extension_of` rows of Chain of Command classes (extensions_version in ax_meta). */
function extensionsIndexed(db: Database): boolean {
  try {
    return Number(dbUtils.getMeta(db, 'extensions_version') ?? 0) >= 1;
  } catch {
    return false;
  }
}

/** Methods callable on the owner: its chain's, and the non-private ones of its CoC extensions. Data entities keep
 * no signatures, so their method names come from the method source rows. */
function loadMethodRows(db: Database, owner: Owner): MethodRow[] {
  const select = dbUtils.prepareCached(db, `SELECT name, is_static, access_modifier FROM ax_methods WHERE object_id = ?`);
  type Row = { name: string; is_static: number | null; access_modifier: string | null };
  const toRow = (own: boolean) => (row: Row): MethodRow => ({ name: row.name, isStatic: Boolean(row.is_static), own });
  const own = owner.chain.flatMap((id) => (select.all(id) as Row[]).map(toRow(true)));
  const added = owner.extensions.flatMap((id) =>
    (select.all(id) as Row[]).filter((row) => (row.access_modifier ?? '').toLowerCase() !== 'private').map(toRow(false))
  );
  if (owner.type === 'DataEntity' && own.length === 0) {
    for (const id of owner.chain) {
      for (const m of storedPlainMethods(db, id) ?? []) {
        if (m.name === 'classDeclaration') continue;
        // Modifiers come from the parsed declaration (comments and the body are not read for them).
        const declaration = parseXppMethods(m.source).find((d) => d.name.toLowerCase() === m.name.toLowerCase());
        own.push({ name: m.name, isStatic: declaration ? declaration.isStatic : null, own: true });
      }
    }
  }
  return [...own, ...added];
}

/**
 * Whether a static `_Extension` class gives one of the target types this method: the extension-method form that
 * predates Chain of Command (`public static class X_Extension`, a public static method whose first parameter is the
 * target), called on an instance of the target. `targets` are the owner, its base types, and `Common` for anything
 * with a table buffer. A Chain of Command class is left out: it is not static, and its static methods are called
 * with `::`. Read only for a name nothing else explains, so the unindexed scan of method names runs on that path alone.
 */
function hasExtensionMethod(db: Database, targets: readonly string[], method: string): boolean {
  const givenTo = extensionMethods(db).get(method.toLowerCase());
  return givenTo !== undefined && targets.some((name) => givenTo.has(name.toLowerCase()));
}

/**
 * Reads what a name check keeps per connection (the methods static `_Extension` classes add), so `serve` pays for it
 * before readiness instead of inside the first call that names a method the index lacks.
 */
export function warmNameChecks(db: Database): void {
  extensionMethods(db);
}

const extensionMethodLists = new WeakMap<Database, { signature: string; byMethod: Map<string, Set<string>> }>();

/**
 * Every method a static `_Extension` class gives a type: method name to the types of its first parameter, lower case.
 * Read once per connection and again after the index changes. Asking the index per name instead compared every
 * method name in it (no index fits a comparison that ignores case): 50 to 100 ms a name on a workstation and several
 * times that on a small hosted core, for every name the code got wrong.
 */
function extensionMethods(db: Database): Map<string, Set<string>> {
  const signature = dataSignature(db);
  const cached = extensionMethodLists.get(db);
  if (cached?.signature === signature) return cached.byMethod;
  const byMethod = new Map<string, Set<string>>();
  // One statement per table: the gateway serves these tables as views over two indexes, where a join in SQL is slow.
  const classes = dbUtils.prepareCached(db, `SELECT id, name FROM ax_objects WHERE type = 'Class' AND name LIKE '%\\_extension' ESCAPE '\\'`).all() as { id: number | bigint; name: string }[];
  // A Chain of Command class is not static; its static methods are called with `::`.
  const wraps = dbUtils.prepareCached(db, `SELECT 1 FROM ax_xref WHERE from_type = 'Class' AND from_name = ? COLLATE NOCASE AND xref_kind = 'extension_of' LIMIT 1`);
  const methods = dbUtils.prepareCached(db, `SELECT name, params FROM ax_methods WHERE object_id = ? AND is_static = 1 AND lower(coalesce(access_modifier, '')) <> 'private'`);
  for (const holder of classes) {
    if (wraps.get(holder.name) !== undefined) continue;
    for (const row of methods.all(holder.id) as { name: string; params: string | null }[]) {
      const target = firstParameterType(row.params);
      if (!target) continue;
      const key = row.name.toLowerCase();
      const targets = byMethod.get(key);
      if (targets) targets.add(target);
      else byMethod.set(key, new Set([target]));
    }
  }
  extensionMethodLists.set(db, { signature, byMethod });
  return byMethod;
}

/** The type of a stored method's first parameter, lower case; '' when it has none or the row cannot be read. */
function firstParameterType(params: string | null): string {
  try {
    const first = (JSON.parse(params ?? '[]') as { type?: unknown }[])[0];
    return typeof first?.type === 'string' ? first.type.toLowerCase() : '';
  } catch {
    return '';
  }
}

const methodRows = (db: Database, owner: Owner): MethodRow[] => (owner.methods ??= loadMethodRows(db, owner));
const methodNames = (db: Database, owner: Owner): string[] => methodRows(db, owner).map((m) => m.name);
const fieldNames = (db: Database, owner: Owner): string[] => (owner.fields ??= loadFieldNames(db, owner));

/** The extension type (`Owner.Suffix`) that adds fields to an element type. */
const FIELD_EXTENSION_TYPES: Record<string, string> = { Table: 'TableExtension', View: 'ViewExtension', DataEntity: 'DataEntityExtension' };

function loadFieldNames(db: Database, owner: Owner): string[] {
  const extensionType = FIELD_EXTENSION_TYPES[owner.type] ?? null;
  // Extensions (`Owner.Suffix`) of the element and of every base table it inherits from.
  const added = extensionType ? owner.names.flatMap((name) => extensionIds(db, name, extensionType)) : [];
  return memberNames(db, 'ax_fields', [...owner.chain, ...added]);
}

/** Values of the enum and of its indexed extensions (`Enum.Suffix`). */
function enumValueNames(db: Database, enumName: string): string[] {
  const enums = dbUtils.prepareCached(db, `SELECT id FROM ax_objects WHERE type = 'Enum' AND name = ? COLLATE NOCASE`).all(enumName) as {
    id: number | bigint;
  }[];
  return memberNames(db, 'ax_enum_values', [...enums.map((row) => row.id), ...extensionIds(db, enumName, 'EnumExtension')]);
}

/** Members that extensions in this index add to `owner` without the owner itself being indexed: fields of
 * table, view and entity extensions (`Owner.Suffix`), methods of Chain of Command classes. */
function extensionMemberNames(db: Database, owner: string, kind: NameRef['kind'], types: readonly string[]): string[] {
  if (kind === 'field') {
    return memberNames(db, 'ax_fields', Object.values(FIELD_EXTENSION_TYPES).flatMap((type) => extensionIds(db, owner, type)));
  }
  if (kind !== 'method' && kind !== 'staticMethod') return [];
  const select = dbUtils.prepareCached(db, `SELECT name FROM ax_methods
       WHERE object_id = ? AND lower(coalesce(access_modifier, '')) <> 'private' AND (? = 0 OR is_static = 1)`);
  const isStatic = kind === 'staticMethod' ? 1 : 0;
  const ids = new Set(types.flatMap((type) => cocClassIds(db, owner, type)));
  return [...new Set([...ids].flatMap((id) => (select.all(id, isStatic) as { name: string }[]).map((row) => row.name)))];
}
