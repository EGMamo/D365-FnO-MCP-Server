/**
 * The AOT names a piece of X++ uses, for verify_xpp_names: types in declarations, `new` targets, static calls and
 * enum values (`Owner::member`), members of declared variables (`custTable.AccountNum`, `salesTable.insert()`) and
 * the compile-time intrinsics that name an element (`tableNum(CustTable)`, `fieldNum(CustTable, AccountNum)`).
 * Inside a class the code declares, `next method()` and `this.member` are tied to the element a Chain of Command
 * class extends (`[ExtensionOf(classStr(X))]`), and `this.method()` to the base class of a class that `extends` one.
 * Heuristic like the rest of src/xpp: comments and strings are masked first, and anything it cannot tie to a
 * declared type (chained calls, members of members, `this` without a class header) is left out rather than guessed.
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
  /** For `this.member()`: the class the code declares around the call. Its own indexed methods (private ones
   * included) are callable too, when the pasted code is part of a class the index already has. */
  self?: string;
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
/** What follows `buffer.MapName` in a map call, `buffer.MapName::method(...)`: the map method runs on the buffer. */
const MAP_CALL = new RegExp(`\\s*::\\s*(${IDENT})(\\s*\\()?`, 'y');
/** `Type name(`: a method signature's return type. A call has no second word before its `(`, and `return f(`,
 * `new X(` or `void run(` start with a keyword. */
const SIGNATURE = new RegExp(`(?<![\\w.:])(${IDENT})(?:\\[\\])?\\s+(${IDENT})\\s*\\(`, 'g');
/** `class X extends Y implements A, B` and `interface X extends A, B`. */
const TYPE_DECLARATION = new RegExp(
  `\\b(?:class|interface)\\s+(${IDENT})(?:\\s+extends\\s+(${IDENT}(?:\\s*,\\s*${IDENT})*))?(?:\\s+implements\\s+(${IDENT}(?:\\s*,\\s*${IDENT})*))?`,
  'g'
);
/** `[ExtensionOf(classStr(Target))]`: the intrinsic and the element a Chain of Command class extends. */
const EXTENSION_OF = new RegExp(`\\bExtensionOf\\s*\\(\\s*(${IDENT})\\s*\\(\\s*(${IDENT})\\s*(?:,[^()]*)?\\)\\s*\\)`, 'gi');
/** What may stand between an attribute and the class it is on: other attributes and modifiers. */
const BEFORE_CLASS = /^\s*(?:,[^\]]*)?\]\s*(?:\[[^\]]*\]\s*|(?:public|internal|final|abstract|static)\s+)*$/i;
/** Element types whose methods the index holds, by the intrinsic an `ExtensionOf` names them with. Forms and their
 * data sources and controls are left out: their members are not checked. */
const EXTENSION_TARGETS: Readonly<Record<string, string>> = {
  classstr: 'Class',
  tablestr: 'Table',
  viewstr: 'View',
  mapstr: 'Map',
  dataentityviewstr: 'DataEntity',
};
/** Element types with fields: `this.Field` in an extension class of one of them is a field. */
const FIELD_TARGETS = new Set(['Table', 'View', 'Map', 'DataEntity']);
/** `next method(`: the call a Chain of Command wrapper makes to the method it wraps. */
const NEXT_CALL = new RegExp(`(?<![\\w.:])next\\s+(${IDENT})\\s*\\(`, 'g');
/** Words that can stand where a return type does but start a statement: `return f(`, `new X(`, `next f(`. */
const STATEMENT_WORDS = new Set('return new next throw else case in is as do print retry break continue select where while'.split(' '));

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

/** A class the code declares: where its header is, what it extends, and the element it is a CoC extension of. */
interface ClassScope {
  name: string;
  at: number;
  base?: string;
  target?: { name: string; type: string };
}

/** The names `source` uses, each once per kind, element type, owner and member (the first line it appears on). */
export function extractNameRefs(source: string): NameRef[] {
  const code = maskXpp(source).code;
  const refs = new Map<string, NameRef>();
  const add = (ref: NameRef) => {
    const key = identity(ref);
    const first = refs.get(key);
    const wraps = (r: NameRef) => r.text.startsWith('next ');
    if (!first) refs.set(key, ref);
    // `next m()` needs m on the extended element itself, so it replaces a `this.m()` of the same name and never takes
    // that call's class: a method of the class around it would otherwise vouch for the wrapped one.
    else if (wraps(ref) && !wraps(first)) refs.set(key, ref);
    // The same name read again from inside its class: keep that class, so its own methods still count.
    else if (ref.self && !first.self && !wraps(first)) refs.set(key, { ...first, self: ref.self });
  };
  const typeRef = (type: string, at: number) => {
    if (!isKeyword(type)) add({ kind: 'type', owner: type, line: lineAt(code, at), text: type });
  };

  // Classes and interfaces the code declares, with their base types and interfaces.
  const declaredTypes = new Set<string>();
  const classes: ClassScope[] = [];
  let headerFrom = 0;
  for (const m of code.matchAll(TYPE_DECLARATION)) {
    declaredTypes.add(m[1].toLowerCase());
    if (/^class/i.test(m[0])) {
      // The last ExtensionOf since the previous type header, with only attributes and modifiers after it.
      const before = code.slice(headerFrom, m.index);
      const attribute = [...before.matchAll(EXTENSION_OF)].at(-1);
      const type = attribute && EXTENSION_TARGETS[attribute[1].toLowerCase()];
      const onThisClass = attribute && BEFORE_CLASS.test(before.slice(attribute.index + attribute[0].length));
      classes.push({
        name: m[1],
        at: m.index,
        // A class extends one class; an extension class extends none.
        ...(m[2] && !m[2].includes(',') ? { base: m[2].trim() } : {}),
        ...(type && onThisClass ? { target: { name: attribute[2], type } } : {}),
      });
    }
    headerFrom = m.index + m[0].length;
    for (const list of [m[2], m[3]]) {
      if (!list) continue;
      for (const base of list.split(',')) typeRef(base.trim(), m.index + m[0].indexOf(base.trim()));
    }
  }

  /** The class whose header is the nearest one above `at`. */
  const classAt = (at: number): ClassScope | undefined => classes.findLast((scope) => scope.at < at);
  /** The names collected for the class around `at`: what one class declares says nothing about the next one. */
  const namesIn = (byClass: Map<ClassScope | undefined, Set<string>>, at: number): Set<string> => {
    const scope = classAt(at);
    let names = byClass.get(scope);
    if (!names) byClass.set(scope, (names = new Set()));
    return names;
  };

  // Variables with their declared types and positions; a member access binds to the nearest declaration before it
  // (scopes are not tracked, so a name declared in two methods takes the one above the access).
  const declarations: Declaration[] = [];
  // Every variable name the code declares, those of primitive types included (`int counter;`): `this.counter` is then
  // a variable of the class, not a field of the element it extends.
  const declaredNames = new Map<ClassScope | undefined, Set<string>>();
  for (const m of code.matchAll(DECLARATION)) {
    const [, type, name] = m;
    if (isKeyword(name) || STATEMENT_WORDS.has(type.toLowerCase())) continue;
    // `Type a = x, b, c;`: the names after the first share its type.
    const more = moreDeclarators(code, m.index + m[0].length).filter((next) => !isKeyword(next.name));
    for (const declared of [name, ...more.map((next) => next.name)]) namesIn(declaredNames, m.index).add(declared.toLowerCase());
    if (isKeyword(type)) continue;
    declarations.push({ name: name.toLowerCase(), type, at: m.index });
    typeRef(type, m.index);
    for (const next of more) declarations.push({ name: next.name.toLowerCase(), type, at: next.at });
  }
  const typeOf = (variable: string, at: number): string | undefined => {
    let best: Declaration | undefined;
    for (const d of declarations) if (d.name === variable && d.at < at && (!best || d.at > best.at)) best = d;
    return best?.type;
  };

  // Methods the code declares (`void run(`, `public SalesTable parmTable(`): callable on `this` without the index.
  const ownMethods = new Map<ClassScope | undefined, Set<string>>();
  for (const m of code.matchAll(SIGNATURE)) {
    const [, type, name] = m;
    if (!isKeyword(name) && !STATEMENT_WORDS.has(type.toLowerCase())) namesIn(ownMethods, m.index).add(name.toLowerCase());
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

  // `next method(...)` in a Chain of Command class calls a method of the element the class extends.
  for (const m of code.matchAll(NEXT_CALL)) {
    const target = classAt(m.index)?.target;
    if (!target || isKeyword(m[1])) continue;
    add({ kind: 'method', owner: target.name, member: m[1], elementType: target.type, line: lineAt(code, m.index), text: `next ${m[1]}` });
  }

  for (const m of code.matchAll(MEMBER_REF)) {
    const [, variable, member, call] = m;
    const isThis = variable.toLowerCase() === 'this';
    MAP_CALL.lastIndex = m.index + m[0].length;
    const mapCall = call ? null : MAP_CALL.exec(code);
    if (mapCall) {
      // `member` is a map here, never a field. `System.Math::Round(` has the same shape, so only `this` and a
      // declared variable count as a buffer.
      const [, mapMethod, called] = mapCall;
      if (called && (isThis || typeOf(variable.toLowerCase(), m.index))) {
        add({ kind: 'method', owner: member, member: mapMethod, elementType: 'Map', line: lineAt(code, m.index), text: `${member}::${mapMethod}` });
      }
      continue;
    }
    if (isThis) {
      // `this` is the extended element in a CoC class, and an instance of the base class in a subclass. A member the
      // code declares itself (a method, a class variable) needs no index.
      const scope = classAt(m.index);
      const lower = member.toLowerCase();
      if (!scope || ownMethods.get(scope)?.has(lower) || declaredNames.get(scope)?.has(lower)) continue;
      const at = { line: lineAt(code, m.index), text: `this.${member}` };
      if (scope.target && call) {
        add({ kind: 'method', owner: scope.target.name, member, elementType: scope.target.type, self: scope.name, ...at });
      } else if (scope.target && FIELD_TARGETS.has(scope.target.type)) {
        add({ kind: 'field', owner: scope.target.name, member, elementType: scope.target.type, ...at });
      } else if (!scope.target && scope.base && call) {
        add({ kind: 'method', owner: scope.base, member, elementType: 'Class', self: scope.name, ...at });
      }
      continue;
    }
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
