/**
 * Extension points declared in X++ class source: Chain of Command classes and their wrapper methods,
 * pre/post handlers, delegate subscribers, and data and form event handlers. Read from the source the
 * indexer already has, so it works for unbuilt custom code and for the hosted standard index, where no
 * compiler cross-reference database exists.
 *
 * Re-implemented from Microsoft's documented attribute syntax. Heuristic like the rest of src/xpp: comments
 * are ignored, attribute arguments are read as `xxxStr(...)` intrinsics, string literals or `Type::Value`.
 */
import { lineAt, matchBrace, maskXpp } from './scanner.js';

export type ExtensionPointKind =
  /** `[ExtensionOf(...)]` on the class (member empty), or one of its methods that calls `next` (member set). */
  | 'coc'
  | 'pre'
  | 'post'
  /** `[SubscribesTo(..., delegateStr(...))]`. */
  | 'delegate'
  /** `[DataEventHandler(tableStr(T), DataEventType::X)]`. */
  | 'data'
  | 'form'
  | 'formDataSource'
  | 'formDataField'
  | 'formControl';

export interface ExtensionPoint {
  kind: ExtensionPointKind;
  /** The method of the extension class that carries the attribute or wraps the target; empty for the class-level CoC row. */
  method: string;
  /** AOT type of the extended object: Class, Table, Form, DataEntity, View or Map. */
  targetType: string;
  targetName: string;
  /** Form data source, `DataSource.Field` or control the point is on; empty otherwise. */
  targetElement: string;
  /** Wrapped or handled method, or the delegate; empty for event handlers and the class-level CoC row. */
  targetMember: string;
  /** Event of a data or form event handler (`Inserted`, `Clicked`, ...); empty otherwise. */
  event: string;
  /** 1-based line of the attribute or the `next` call in the method (or declaration) source. */
  line: number;
}

/** Intrinsic function prefix -> AOT type of the object it names. */
const INTRINSIC_TYPES: Readonly<Record<string, string>> = {
  class: 'Class',
  table: 'Table',
  form: 'Form',
  dataentityview: 'DataEntity',
  view: 'View',
  map: 'Map',
  formdatasource: 'Form',
  formdatafield: 'Form',
  formcontrol: 'Form',
};

/** An attribute argument, read as an intrinsic call, a string literal, an enum value or a bare word. */
interface Arg {
  /** Lower-case intrinsic name without `Str` (`table`, `tablemethod`, `delegate`, ...); empty when not an intrinsic. */
  intrinsic: string;
  /** The intrinsic's own arguments, or the literal / word itself. */
  parts: string[];
  /** For `Enum::Value`, the value. */
  enumValue: string;
}

const ATTRIBUTE_NAMES = [
  'ExtensionOf',
  'PreHandlerFor',
  'PostHandlerFor',
  'SubscribesTo',
  'DataEventHandler',
  'FormEventHandler',
  'FormDataSourceEventHandler',
  'FormDataFieldEventHandler',
  'FormControlEventHandler',
] as const;

type AttributeName = (typeof ATTRIBUTE_NAMES)[number];

const ATTRIBUTE_RE = new RegExp(`[\\[,]\\s*(${ATTRIBUTE_NAMES.join('|')})\\s*\\(`, 'gi');
const CANONICAL = new Map(ATTRIBUTE_NAMES.map((name) => [name.toLowerCase(), name]));

/** Splits `a, f(b, c), 'd,e'` at top-level commas; `source` has comments removed but strings intact. */
function splitArgs(source: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = '';
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === ',' && depth === 0) {
      out.push(source.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = source.slice(start).trim();
  if (last || out.length > 0) out.push(last);
  return out;
}

const unquote = (value: string): string => {
  const v = value.trim();
  return /^(['"]).*\1$/s.test(v) ? v.slice(1, -1).trim() : v;
};

function readArg(raw: string): Arg {
  const text = raw.trim();
  const call = /^(\w+?)Str\s*\(([\s\S]*)\)$/i.exec(text);
  if (call) return { intrinsic: call[1].toLowerCase(), parts: splitArgs(call[2]).map(unquote), enumValue: '' };
  const enumValue = /^\w+\s*::\s*(\w+)$/.exec(text);
  if (enumValue) return { intrinsic: '', parts: [text], enumValue: enumValue[1] };
  return { intrinsic: '', parts: [unquote(text)], enumValue: '' };
}

/** The object an argument names: its type from the intrinsic, or `fallbackType` for a literal. */
function targetOf(arg: Arg | undefined, fallbackType: string): { type: string; name: string; element: string } | null {
  if (!arg) return null;
  const name = arg.parts[0] ?? '';
  if (!/^\w+$/.test(name)) return null;
  const type = arg.intrinsic ? INTRINSIC_TYPES[arg.intrinsic] : fallbackType;
  if (!type) return null;
  // formDataFieldStr(Form, DataSource, Field) names DataSource.Field; formDataSourceStr and formControlStr name one element.
  const element = arg.intrinsic.startsWith('form') && arg.intrinsic !== 'form' ? arg.parts.slice(1).filter(Boolean).join('.') : '';
  return { type, name, element };
}

/** The method a `tableMethodStr(T, m)` / `classStr`-style second argument or a string literal names. */
function memberOf(arg: Arg | undefined): string {
  if (!arg) return '';
  const value = arg.intrinsic ? (arg.parts[1] ?? '') : (arg.parts[0] ?? '');
  return /^\w+$/.test(value) ? value : '';
}

interface FoundAttribute {
  name: AttributeName;
  args: Arg[];
  line: number;
}

/** The extension attributes in one piece of source, with their arguments. */
function findAttributes(source: string, masked?: string): FoundAttribute[] {
  // Most methods carry no attribute; skip the scan for them (this runs for every method of every class).
  if (!source.includes('[')) return [];
  masked ??= maskXpp(source).code;
  // Comments are blanked, string literals kept, so offsets match `masked` and literal arguments stay readable.
  const withStrings = blankComments(source, masked);
  const found: FoundAttribute[] = [];
  ATTRIBUTE_RE.lastIndex = 0;
  for (let m = ATTRIBUTE_RE.exec(masked); m; m = ATTRIBUTE_RE.exec(masked)) {
    const open = m.index + m[0].length - 1;
    const end = matchBrace(masked, open, '(', ')');
    if (masked[end - 1] !== ')') continue;
    const close = end - 1;
    const name = CANONICAL.get(m[1].toLowerCase());
    if (!name) continue;
    found.push({
      name,
      args: splitArgs(withStrings.slice(open + 1, close)).map(readArg),
      line: lineAt(masked, m.index),
    });
    ATTRIBUTE_RE.lastIndex = close;
  }
  return found;
}

/** `source` with the characters `maskXpp` blanked as comments blanked too, and string literals left as written. */
function blankComments(source: string, masked: string): string {
  let out = '';
  let inString = '';
  for (let i = 0; i < source.length; i++) {
    const c = source[i];
    if (inString) {
      out += c;
      if (c === inString && masked[i] === inString) inString = '';
      continue;
    }
    if ((c === '"' || c === "'") && masked[i] === c) {
      inString = c;
      out += c;
      continue;
    }
    out += masked[i] === c ? c : masked[i];
  }
  return out;
}

const HANDLER_KINDS: Partial<Record<AttributeName, ExtensionPointKind>> = {
  PreHandlerFor: 'pre',
  PostHandlerFor: 'post',
  SubscribesTo: 'delegate',
  DataEventHandler: 'data',
  FormEventHandler: 'form',
  FormDataSourceEventHandler: 'formDataSource',
  FormDataFieldEventHandler: 'formDataField',
  FormControlEventHandler: 'formControl',
};

/** Default target type when an event-handler attribute names its object with a string literal. */
const LITERAL_TARGET_TYPE: Partial<Record<ExtensionPointKind, string>> = {
  data: 'Table',
  form: 'Form',
  formDataSource: 'Form',
  formDataField: 'Form',
  formControl: 'Form',
};

function handlerPoint(attribute: FoundAttribute, method: string): ExtensionPoint | null {
  const kind = HANDLER_KINDS[attribute.name];
  if (!kind) return null;
  const [first, second] = attribute.args;
  // Pre/post handlers and delegates name a class or table; a literal is ambiguous, so it is read as a class.
  const target = targetOf(first, LITERAL_TARGET_TYPE[kind] ?? 'Class');
  if (!target) return null;
  const isEvent = kind !== 'pre' && kind !== 'post' && kind !== 'delegate';
  return {
    kind,
    method,
    targetType: target.type,
    targetName: target.name,
    targetElement: target.element,
    targetMember: isEvent ? '' : memberOf(second),
    event: isEvent ? (second?.enumValue ?? '') : '',
    line: attribute.line,
  };
}

const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Extension points of one class: `declaration` is the class declaration source and `methods` maps each method
 * name, as declared, to its source (`parseAxClass(...).methodSources`).
 */
export function extractExtensionPoints(declaration: string, methods: ReadonlyMap<string, string>): ExtensionPoint[] {
  const points: ExtensionPoint[] = [];
  const extensionOf = findAttributes(declaration).find((a) => a.name === 'ExtensionOf');
  const cocTarget = extensionOf ? targetOf(extensionOf.args[0], '') : null;
  if (extensionOf && cocTarget) {
    points.push({
      kind: 'coc',
      method: '',
      targetType: cocTarget.type,
      targetName: cocTarget.name,
      targetElement: cocTarget.element,
      targetMember: '',
      event: '',
      line: extensionOf.line,
    });
  }
  for (const [method, source] of methods) {
    if (method.toLowerCase() === 'classdeclaration') continue;
    const mayWrap = cocTarget !== null && /\bnext\b/i.test(source);
    if (!mayWrap && !source.includes('[')) continue;
    const masked = maskXpp(source).code;
    if (cocTarget && mayWrap) {
      // A wrapper is a method of the same name that calls `next <name>(...)`; a same-named method without it is a new method.
      const next = new RegExp(`\\bnext\\s+${escapeRe(method)}\\s*\\(`, 'i').exec(masked);
      if (next) {
        points.push({
          kind: 'coc',
          method,
          targetType: cocTarget.type,
          targetName: cocTarget.name,
          targetElement: cocTarget.element,
          targetMember: method,
          event: '',
          line: lineAt(masked, next.index),
        });
      }
    }
    for (const attribute of findAttributes(source, masked)) {
      const point = handlerPoint(attribute, method);
      if (point) points.push(point);
    }
  }
  return points;
}
