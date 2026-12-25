/**
 * The AOT names a piece of X++ uses, for verify_xpp_names: types in declarations, `new` targets, static calls and
 * enum values (`Owner::member`), members of declared variables (`custTable.AccountNum`, `salesTable.insert()`) and
 * the compile-time intrinsics that name an element (`tableNum(CustTable)`, `fieldNum(CustTable, AccountNum)`).
 * Heuristic like the rest of src/xpp: comments and strings are masked first, and anything it cannot tie to a
 * declared type (chained calls, `this`, members of members) is left out rather than guessed.
 */
import { lineAt, maskXpp } from './scanner.js';

export const NAME_REF_KINDS = ['type', 'new', 'staticMethod', 'enumValue', 'method', 'field', 'element'] as const;

export type NameRefKind =
  /** A type in a declaration or parameter: `CustTable custTable;`. */
  | 'type'
  /** `new SalesFormLetter_Invoice(...)`. */
  | 'new'
  /** `Owner::member(...)`: a static method. */
  | 'staticMethod'
  /** `Owner::Member` without a call: an enum value (or a static of a kernel type). */
  | 'enumValue'
  /** `variable.member(...)` on a declared variable: an instance method of its type. */
  | 'method'
  /** `variable.Member` on a declared variable: a field of its type. */
  | 'field'
  /** An element named inside an intrinsic: `tableNum(X)`, `classStr(X)`, `enumNum(X)`, `formStr(X)` ... */
  | 'element';

export interface NameRef {
  kind: NameRefKind;
  /** The type or element; for `method` and `field` the declared type of the variable. */
  owner: string;
  /** Method, field or enum value; absent for `type`, `new` and `element`. */
  member?: string;
  /** AOT element type an intrinsic names (`Table`, `Class`, `Enum`, `Edt`, `Form`, `MenuItem`...); absent otherwise. */
  elementType?: string;
  line: number;
  /** The text as written, e.g. `custTable.AccountNum` or `SalesTable::find`. */
  text: string;
  /** The owner is a class or interface the code itself declares (a new class is not in the index yet). */
  declaredHere?: true;
  /** The code has `using` directives, so an owner the index lacks may be a .NET type rather than an invented name. */
  mayBeClr?: true;
}

/** X++ keywords and primitive types: never AOT names. Compared in lower case. */
const KEYWORDS = new Set(
  (
    'abstract anytype as asc at avg boolean break breakpoint by byref case catch changecompany class client container continue count ' +
    'crosscompany date default delegate delete_from desc display div do edit else eventhandler exists extends false final finally firstfast ' +
    'firstonly firstonly1 firstonly10 firstonly100 firstonly1000 flush for forceliterals forcenestedloop forceplaceholders forceselectorder ' +
    'forupdate from generateonly group guid hint if implements in index insert_recordset int int64 interface internal is join like maxof minof ' +
    'mod new next noFetch nofetch notexists null optimisticlock order outer pessimisticlock print private protected public readonly real ' +
    'repeatableread retry return reverse select server setting static str sum super switch this throw true try ttsabort ttsbegin ttscommit ' +
    'unchecked update_recordset using utcdatetime validtimestate var void while window where with'
  ).split(/\s+/)
);

/** Kernel (system) types and classes: real, but not AOT elements, so the index cannot know them. Lower case. */
export const KERNEL_TYPES = new Set(
  (
    'args array asciiio binaryio binary bindata box classfactory comio commaio commatextio common connection dictclass dictenum dictfield ' +
    'dictindex dictmethod dictrelation dicttable dicttype dictionary datetimeutil enumerator error exception filename formrun formdatasource ' +
    'formcontrol formbuildcontrol formdesign global image info infolog io list listenumerator listiterator map mapenumerator mapiterator ' +
    'object query querybuilddatasource querybuildfieldlist querybuildlink querybuildrange querybuilddynalink queryrun queryfilter ' +
    'recordinsertlist recordsortedlist resultset session set setenumerator setiterator sqlstatementexecutepermission statement struct ' +
    'textbuffer textio timezone treenode userconnection xapplication xclassfactory xglobal xinfo xrecord xsession xversioncontrol ' +
    // Event handler arguments and system enums the generators and common code use.
    'xppprepostargs dataeventargs dataeventtype validateeventargs validatefieldvalueeventargs formeventtype formeventargs ' +
    'formdatasourceeventtype formdatasourceeventargs formcontroleventtype formcontroleventargs types tablegroupall xformrun ' +
    'formstringcontrol formintcontrol formint64control formrealcontrol formdatecontrol formdatetimecontrol formcheckboxcontrol ' +
    'formcomboboxcontrol formbuttoncontrol formcommandbuttoncontrol formmenubuttoncontrol formgroupcontrol formtabpagecontrol ' +
    'formgridcontrol formreferencegroupcontrol formsegmentedentrycontrol formdataobject formobjectset ' +
    // System types for the ids and names of elements, and the arguments of field events: standard code declares them.
    'fieldid tableid classid recid enumid extendedtypeid indexid dataareaid tablename fieldname classname methodname ' +
    'modifyfieldeventargs modifyfieldvalueeventargs ' +
    // System enums: the real 10.0.2790.105 index has no NoYes, yet every confirm/post answer uses NoYes::No. A name the
    // index does have is still checked against it, because the index lookup comes before this list.
    'noyes dialogbutton dialogboxtype sortorder joinmode fieldgroupextendedfieldtype querytype dbbackend ' +
    // Kernel enums standard code checks files and records with (`file.status() != IO_Status::Ok`).
    'io_status concurrencymodel utilelementtype tabletype'
  ).split(/\s+/)
);

/** Intrinsic functions whose first argument names an element of this type, and whose second (if any) a member. */
const INTRINSICS: Readonly<Record<string, { type: string; member?: 'field' | 'method' | 'staticMethod' }>> = {
  tablenum: { type: 'Table' },
  tablestr: { type: 'Table' },
  tablepname: { type: 'Table' },
  classnum: { type: 'Class' },
  classstr: { type: 'Class' },
  enumnum: { type: 'Enum' },
  enumstr: { type: 'Enum' },
  extendedtypenum: { type: 'Edt' },
  extendedtypestr: { type: 'Edt' },
  formstr: { type: 'Form' },
  querystr: { type: 'Query' },
  viewstr: { type: 'View' },
  mapstr: { type: 'Map' },
  dataentitystr: { type: 'DataEntity' },
  dataentityviewstr: { type: 'DataEntity' },
  menuitemdisplaystr: { type: 'MenuItemDisplay' },
  menuitemactionstr: { type: 'MenuItemAction' },
  menuitemoutputstr: { type: 'MenuItemOutput' },
  fieldnum: { type: 'Table', member: 'field' },
  fieldstr: { type: 'Table', member: 'field' },
  fieldpname: { type: 'Table', member: 'field' },
  methodstr: { type: 'Class', member: 'method' },
  staticmethodstr: { type: 'Class', member: 'staticMethod' },
  tablemethodstr: { type: 'Table', member: 'method' },
  tablestaticmethodstr: { type: 'Table', member: 'staticMethod' },
};

/** The AOT element types an intrinsic can name; the values `elementType` takes. */
export const ELEMENT_TYPES = [...new Set(Object.values(INTRINSICS).map((spec) => spec.type))] as [string, ...string[]];

const IDENT = '[A-Za-z_][A-Za-z0-9_]*';
/** A whole string that is one X++ identifier: what an owner or member must be, so no code can pass as a name. */
export const NAME_PATTERN = new RegExp(`^${IDENT}$`);

/** Declarations and parameters: `Type name;`, `Type name =`, `Type name,` or `Type name)`; also `Type[] name`. */
const DECLARATION = new RegExp(`(?<![\\w.:])(${IDENT})(?:\\[\\])?\\s+(${IDENT})\\s*(?=[;,=)])`, 'g');
const NEW_CALL = new RegExp(`\\bnew\\s+(${IDENT})\\s*\\(`, 'g');
const STATIC_REF = new RegExp(`(?<![\\w.])(${IDENT})\\s*::\\s*(${IDENT})(\\s*\\()?`, 'g');
const MEMBER_REF = new RegExp(`(?<![\\w.:])(${IDENT})\\.(${IDENT})(?![\\w.])(\\s*\\()?`, 'g');
/** `Type name(`: a method signature's return type. A call has no second word before its `(`, and `return f(`,
 * `new X(` or `void run(` start with a keyword. */
const SIGNATURE = new RegExp(`(?<![\\w.:])(${IDENT})(?:\\[\\])?\\s+(${IDENT})\\s*\\(`, 'g');
/** `class X extends Y implements A, B` and `interface X extends A, B`. */
const TYPE_DECLARATION = new RegExp(
  `\\b(?:class|interface)\\s+(${IDENT})(?:\\s+extends\\s+(${IDENT}(?:\\s*,\\s*${IDENT})*))?(?:\\s+implements\\s+(${IDENT}(?:\\s*,\\s*${IDENT})*))?`,
  'g'
);
/** `using System.Diagnostics;` at the top of a file (not the `using (var x = ...)` statement). */
const USING_DIRECTIVE = new RegExp(`\\busing\\s+${IDENT}(?:\\s*\\.\\s*${IDENT})*\\s*(?:=[^;()]*)?;`);
/** `, name` in a declaration, to be followed by `,`, `;` or `=`. */
const NEXT_DECLARATOR = new RegExp(`\\s*,\\s*(${IDENT})(?:\\[\\])?\\s*(?=[,;=])`, 'y');

/** From `at`, the end of an initializer (`= expr`): the first `,` or `;` outside brackets, or -1. */
function initializerEnd(code: string, at: number): number {
  let depth = 0;
  for (let i = at; i < code.length; i++) {
    const c = code[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return -1;
      depth--;
    } else if (depth === 0 && (c === ',' || c === ';')) return i;
  }
  return -1;
}

/**
 * The names after the first in `Type a = f(1, 2), b, c;`, with their positions. Starts where the first declarator
 * ended. A parameter list (`Type a, Type b`) yields nothing, because its next item has two words.
 */
function moreDeclarators(code: string, from: number): { name: string; at: number }[] {
  const out: { name: string; at: number }[] = [];
  let at = from;
  for (;;) {
    while (/\s/.test(code[at] ?? '')) at++;
    if (code[at] === '=') {
      at = initializerEnd(code, at + 1);
      if (at < 0) break;
    }
    NEXT_DECLARATOR.lastIndex = at;
    const next = NEXT_DECLARATOR.exec(code);
    if (!next) break;
    out.push({ name: next[1], at: next.index });
    at = next.index + next[0].length;
  }
  return out;
}
const INTRINSIC_CALL = new RegExp(`(?<![\\w.])(${IDENT})\\s*\\(\\s*(${IDENT})\\s*(?:,\\s*(${IDENT})\\s*)?\\)`, 'g');

const isKeyword = (word: string) => KEYWORDS.has(word.toLowerCase());

/** Identity of a reference: kind, element type, owner and member, case-insensitive. */
const identity = (ref: Pick<NameRef, 'kind' | 'owner' | 'member' | 'elementType'>) =>
  `${ref.kind}|${(ref.elementType ?? '').toLowerCase()}|${ref.owner.toLowerCase()}|${(ref.member ?? '').toLowerCase()}`;

interface Declaration {
  name: string;
  type: string;
  at: number;
}

/** The names `source` uses, each once per kind, element type, owner and member (the first line it appears on). */
export function extractNameRefs(source: string): NameRef[] {
  const code = maskXpp(source).code;
  const refs = new Map<string, NameRef>();
  const add = (ref: NameRef) => {
    const key = identity(ref);
    if (!refs.has(key)) refs.set(key, ref);
  };
  const typeRef = (type: string, at: number) => {
    if (!isKeyword(type)) add({ kind: 'type', owner: type, line: lineAt(code, at), text: type });
  };

  // Classes and interfaces the code declares, with their base types and interfaces.
  const declaredTypes = new Set<string>();
  for (const m of code.matchAll(TYPE_DECLARATION)) {
    declaredTypes.add(m[1].toLowerCase());
    for (const list of [m[2], m[3]]) {
      if (!list) continue;
      for (const base of list.split(',')) typeRef(base.trim(), m.index + m[0].indexOf(base.trim()));
    }
  }

  // Variables with their declared types and positions; a member access binds to the nearest declaration before it
  // (scopes are not tracked, so a name declared in two methods takes the one above the access).
  const declarations: Declaration[] = [];
  for (const m of code.matchAll(DECLARATION)) {
    const [, type, name] = m;
    if (isKeyword(type) || isKeyword(name)) continue;
    declarations.push({ name: name.toLowerCase(), type, at: m.index });
    typeRef(type, m.index);
    // `Type a = x, b, c;`: the names after the first share its type.
    for (const next of moreDeclarators(code, m.index + m[0].length)) {
      if (!isKeyword(next.name)) declarations.push({ name: next.name.toLowerCase(), type, at: next.at });
    }
  }
  const typeOf = (variable: string, at: number): string | undefined => {
    let best: Declaration | undefined;
    for (const d of declarations) if (d.name === variable && d.at < at && (!best || d.at > best.at)) best = d;
    return best?.type;
  };

  for (const m of code.matchAll(SIGNATURE)) {
    const [, type, name] = m;
    if (isKeyword(type) || isKeyword(name)) continue;
    typeRef(type, m.index);
  }

  for (const m of code.matchAll(NEW_CALL)) {
    add({ kind: 'new', owner: m[1], line: lineAt(code, m.index), text: `new ${m[1]}` });
  }

  for (const m of code.matchAll(STATIC_REF)) {
    const [, owner, member, call] = m;
    if (isKeyword(owner)) continue;
    add({ kind: call ? 'staticMethod' : 'enumValue', owner, member, line: lineAt(code, m.index), text: `${owner}::${member}` });
  }

  for (const m of code.matchAll(MEMBER_REF)) {
    const [, variable, member, call] = m;
    const type = typeOf(variable.toLowerCase(), m.index);
    if (!type) continue;
    add({ kind: call ? 'method' : 'field', owner: type, member, line: lineAt(code, m.index), text: `${variable}.${member}` });
  }

  for (const m of code.matchAll(INTRINSIC_CALL)) {
    const [, fn, element, member] = m;
    const spec = INTRINSICS[fn.toLowerCase()];
    if (!spec) continue;
    const line = lineAt(code, m.index);
    if (spec.member && member) {
      add({ kind: spec.member, owner: element, member, elementType: spec.type, line, text: `${fn}(${element}, ${member})` });
    } else if (!spec.member) {
      add({ kind: 'element', owner: element, elementType: spec.type, line, text: `${fn}(${element})` });
    }
  }

  const mayBeClr = USING_DIRECTIVE.test(code);
  return [...refs.values()]
    .map((ref) => (declaredTypes.has(ref.owner.toLowerCase()) ? { ...ref, declaredHere: true as const } : ref))
    .map((ref) => (mayBeClr && !ref.elementType ? { ...ref, mayBeClr: true as const } : ref))
    .sort((a, b) => a.line - b.line);
}
