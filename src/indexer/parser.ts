import { XMLParser } from 'fast-xml-parser';
import { maskXpp } from '../xpp/scanner.js';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  parseAttributeValue: true,
  cdataPropName: '__cdata',
});

/** Generic node produced by fast-xml-parser. */
export type XmlNode = Record<string, unknown>;

/**
 * fast-xml-parser collapses a single repeated child into an object and only
 * produces an array when there are 2+ occurrences. This normalizes both cases.
 */
function ensureArray<T>(value: T | T[] | undefined | null): T[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function node(value: unknown): XmlNode {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as XmlNode) : {};
}

function nodes(value: unknown): XmlNode[] {
  return ensureArray(value as unknown[]).map(node);
}

function text(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') {
    const inner = (value as XmlNode)['__cdata'] ?? (value as XmlNode)['#text'];
    return inner === undefined || inner === null ? '' : String(inner);
  }
  return String(value);
}

/** Metadata writes most flags as Yes/No, but some, such as IsExtensible of an enum, as true/false. */
function isYes(value: unknown): boolean {
  return ['yes', 'true'].includes(text(value).toLowerCase());
}

function isNo(value: unknown): boolean {
  return text(value).toLowerCase() === 'no';
}

export interface AxField {
  name: string;
  type: string;
  edt: string;
  labelId: string;
  mandatory: boolean;
  allowEdit: boolean;
}

export interface AxParam {
  name: string;
  type: string;
}

export interface AxMethod {
  name: string;
  returnType: string;
  isStatic: boolean;
  isAbstract: boolean;
  accessModifier: string;
  params: AxParam[];
}

export interface AxEnumValue {
  name: string;
  value: number | string;
  labelId: string;
}

export interface AxDataSource {
  name: string;
  table: string;
}

export interface AxControl {
  name: string;
  type: string;
  children: AxControl[];
}

export interface AxDataEntityField {
  name: string;
  dataSource: string;
  dataField: string;
  labelId: string;
  mandatory: boolean;
  allowEdit: boolean;
}

const FIELD_TYPE_MAP: Record<string, string> = {
  AxTableFieldString: 'String',
  AxTableFieldInt: 'Int',
  AxTableFieldInt64: 'Int64',
  AxTableFieldReal: 'Real',
  AxTableFieldDate: 'Date',
  AxTableFieldTime: 'Time',
  AxTableFieldUtcDateTime: 'UtcDateTime',
  AxTableFieldEnum: 'Enum',
  AxTableFieldContainer: 'Container',
  AxTableFieldGuid: 'Guid',
  AxTableFieldMemo: 'Memo',
};

/** Map a raw XML type token (e.g. AxTableFieldString) to a canonical type name. */
function canonicalFieldType(raw: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return 'Unknown';
  if (FIELD_TYPE_MAP[trimmed]) return FIELD_TYPE_MAP[trimmed];
  if (trimmed.startsWith('AxTableField')) {
    return trimmed.slice('AxTableField'.length) || 'Unknown';
  }
  if (trimmed.startsWith('AxEdt')) {
    return trimmed.slice('AxEdt'.length) || 'Unknown';
  }
  return trimmed;
}

function typeAttr(n: XmlNode): unknown {
  return n['@_i:type'] ?? n['@_xsi:type'] ?? n['@_type'];
}

function mapField(f: XmlNode, typeHint?: string): AxField {
  const raw = typeHint ?? text(typeAttr(f) ?? f['Type'] ?? f['FieldType'] ?? f['ExtendedDataTypeKind']);
  return {
    name: text(f['Name']),
    type: canonicalFieldType(raw),
    edt: text(f['ExtendedDataType']),
    labelId: text(f['Label']),
    mandatory: isYes(f['Mandatory']),
    allowEdit: !isNo(f['AllowEdit']),
  };
}

/**
 * Method signatures of a table, map or view: each `<Method>` under `SourceCode/Methods` (or `Methods`), with what
 * its source declares where the element leaves a property out.
 */
function parseSourceMethods(root: XmlNode): AxMethod[] {
  return nodes(node(node(root['SourceCode'])['Methods'] ?? root['Methods'])['Method']).map((m) => {
    const source = collectSource(m['Source']);
    const fromSource = source ? parseXppMethods(source)[0] : undefined;
    return {
      name: text(m['Name']) || fromSource?.name || '',
      returnType: text(m['ReturnType']) || fromSource?.returnType || 'void',
      isStatic: isYes(m['IsStatic']) || fromSource?.isStatic === true,
      isAbstract: isYes(m['IsAbstract']) || fromSource?.isAbstract === true,
      accessModifier: text(m['AccessModifier']) || fromSource?.accessModifier || 'public',
      params: fromSource?.params ?? [],
    };
  });
}

export function parseAxTable(xml: string, _name?: string, _pkg?: string) {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed['AxTable']);
  const fieldsNode = node(root['Fields']);

  const fields: AxField[] = [];
  // Generic form: <AxTableField i:type="AxTableFieldString">
  for (const f of nodes(fieldsNode['AxTableField'])) {
    fields.push(mapField(f));
  }
  // Typed-element form: <AxTableFieldString>...</AxTableFieldString>
  for (const key of Object.keys(fieldsNode)) {
    if (key === 'AxTableField' || !key.startsWith('AxTableField')) continue;
    for (const f of nodes(fieldsNode[key])) {
      fields.push(mapField(f, key));
    }
  }

  const methods = parseSourceMethods(root);

  const indexes = nodes(node(root['Indexes'])['AxTableIndex']).map((i) => text(i['Name']));

  return {
    fields,
    methods,
    indexes,
    relations: collectRelations(node(root['Relations']), 'AxTableRelation'),
    extends: text(root['Extends']),
    label: text(root['Label']),
    saveDataPerCompany: !isNo(root['SaveDataPerCompany']),
    captionSources: tableCaptionSources(root),
    properties: root,
  };
}


/** Fields of an `<AxTable>`-style Fields node, in both the generic and the typed-element form. */
function collectTableFields(fieldsNode: XmlNode): AxField[] {
  const fields: AxField[] = [];
  for (const f of nodes(fieldsNode['AxTableField'])) fields.push(mapField(f));
  for (const key of Object.keys(fieldsNode)) {
    if (key === 'AxTableField' || !key.startsWith('AxTableField')) continue;
    for (const f of nodes(fieldsNode[key])) fields.push(mapField(f, key));
  }
  return fields;
}

/** Parses an `AxTableExtension`: the fields and indexes an extension adds to `Table.Suffix`'s base table. */
export function parseAxTableExtension(xml: string, _name?: string, _pkg?: string) {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed['AxTableExtension']);
  return {
    fields: collectTableFields(node(root['Fields'])),
    indexes: nodes(node(root['Indexes'])['AxTableIndex']).map((i) => text(i['Name'])).filter(Boolean),
    captionSources: tableCaptionSources(root),
    relations: collectRelations(node(root['Relations']), 'AxTableRelation'),
  };
}

/** Tables referenced by the data sources of a view's embedded query (`ViewMetadata`). */
function collectViewDataSources(root: XmlNode): AxDataSource[] {
  const dataSources: AxDataSource[] = [];
  const walk = (dsNode: XmlNode) => {
    for (const key of Object.keys(dsNode)) {
      if (!key.startsWith('AxQuery')) continue;
      for (const ds of nodes(dsNode[key])) {
        dataSources.push({ name: text(ds['Name']), table: text(ds['Table']) });
        walk(node(ds['DataSources']));
      }
    }
  };
  for (const vm of nodes(root['ViewMetadata'])) walk(node(vm['DataSources']));
  return dataSources;
}

/** The fields under a view's or a view extension's `Fields`. */
function viewFields(fieldsNode: XmlNode): AxField[] {
  const fields: AxField[] = [];
  for (const key of Object.keys(fieldsNode)) {
    if (!key.startsWith('AxViewField')) continue;
    for (const f of nodes(fieldsNode[key])) {
      fields.push({
        name: text(f['Name']),
        type: text(typeAttr(f)).replace(/^AxView/, '') || key.replace(/^AxView/, '') || 'Field',
        edt: '',
        labelId: text(f['Label']),
        mandatory: isYes(f['Mandatory']),
        allowEdit: !isNo(f['AllowEdit']),
      });
    }
  }
  return fields;
}

/** Parses an `AxViewExtension`: the fields it adds to `View.Suffix`'s base view. */
export function parseAxViewExtension(xml: string) {
  const root = node((parser.parse(xml) as XmlNode)['AxViewExtension']);
  return { fields: viewFields(node(root['Fields'])) };
}

/** Parses an `AxView`: its mapped/computed fields and the tables its query reads. */
export function parseAxView(xml: string, _name?: string, _pkg?: string) {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed['AxView']);
  const fieldsNode = node(root['Fields']);
  const fields = viewFields(fieldsNode);
  const dataSources = collectViewDataSources(root);
  return { fields, methods: parseSourceMethods(root), dataSources, captionSources: viewCaptionSources(fieldsNode, dataSources), label: text(root['Label']) };
}

/** Parses an `AxMap`: its fields (a map holds no data; tables map onto it). Microsoft's files write each field as
 * `AxMapBaseField` with the kind in `i:type`; `AxMapField` and a kind-named element are read too. */
export function parseAxMap(xml: string, _name?: string, _pkg?: string) {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed['AxMap']);
  const fieldsNode = node(root['Fields']);
  const fields: AxField[] = [];
  for (const key of Object.keys(fieldsNode)) {
    if (key !== 'AxMapBaseField' && !key.startsWith('AxMapField')) continue;
    for (const f of nodes(fieldsNode[key])) {
      const raw = key === 'AxMapField' || key === 'AxMapBaseField' ? text(typeAttr(f)) : key;
      fields.push({
        name: text(f['Name']),
        type: canonicalFieldType(raw.replace(/^AxMapField/, 'AxTableField')),
        edt: text(f['ExtendedDataType']),
        labelId: text(f['Label']),
        mandatory: isYes(f['Mandatory']),
        allowEdit: !isNo(f['AllowEdit']),
      });
    }
  }
  const mappings = nodes(node(root['Mappings'])['AxTableMapping']).map((m) => text(m['MappingTable'])).filter(Boolean);
  return { fields, methods: parseSourceMethods(root), mappings, label: text(root['Label']) };
}


/** Parses an `AxService`: the X++ class it exposes and the operations (methods) it publishes. */
export function parseAxService(xml: string, _name?: string, _pkg?: string) {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed['AxService']);
  const operations = nodes(node(root['ServiceOperations'])['AxServiceOperation'])
    .map((o) => ({ name: text(o['Name']), method: text(o['Method']) }))
    .filter((o) => o.name || o.method);
  return { className: text(root['Class']), externalName: text(root['ExternalName']), operations };
}

/** Parses an `AxServiceGroup`: the services it bundles. */
export function parseAxServiceGroup(xml: string, _name?: string, _pkg?: string) {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed['AxServiceGroup']);
  const services = nodes(node(root['Services'])['AxServiceGroupService'])
    .map((s) => text(s['Service']) || text(s['Name']))
    .filter(Boolean);
  return { services };
}

const ACCESS_MODIFIERS = new Set(['public', 'protected', 'private', 'internal', 'default']);
const KEYWORD_BLOCKLIST = new Set([
  'if',
  'while',
  'for',
  'switch',
  'catch',
  'return',
  'new',
  'super',
  'else',
  'do',
  'using',
  'changecompany',
]);

function splitParams(raw: string): AxParam[] {
  const inner = raw.trim();
  if (!inner) return [];

  // Angle brackets nest only in a parameter's type (generics); after its `=` they are comparisons
  // (`_on = conLen(c) > 0`), and quoted text in a default may hold commas.
  const chunks: string[] = [];
  let depth = 0;
  let current = '';
  let inDefault = false;
  let quote = '';
  let escaped = false;
  for (const ch of inner) {
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
    } else if (inDefault && (ch === '"' || ch === "'")) {
      quote = ch;
    } else if (ch === '[' || ch === '(' || (!inDefault && ch === '<')) {
      depth++;
    } else if (ch === ']' || ch === ')' || (!inDefault && ch === '>')) {
      depth--;
    } else if (ch === '=' && depth === 0) {
      inDefault = true;
    }
    if (ch === ',' && depth === 0 && !quote) {
      chunks.push(current);
      current = '';
      inDefault = false;
    } else {
      current += ch;
    }
  }
  chunks.push(current);

  return chunks
    .map((p) => p.split('=')[0].trim())
    .filter((p) => p.length > 0)
    .map((p) => {
      const tokens = p.split(/\s+/).filter(Boolean);
      if (tokens.length === 1) return { name: tokens[0], type: '' };
      return { name: tokens[tokens.length - 1], type: tokens.slice(0, -1).join(' ') };
    })
    .filter((p) => p.name.length > 0);
}

// The parameter list may hold calls in default values, nested two deep: `container _roles = conNull()`,
// `SalesType _type = SalesParameters::find().OrderType`.
// Keywords are matched in any case (`Static public`), a return type may carry a length or an array (`str 30`,
// `System.String[]`), and a short body may follow on the same line (`static void typenew() { }`).
const METHOD_RE =
  /^((?:(?:public|protected|private|internal|default|static|abstract|final|server|client|display|edit|delegate)\s+)*)([a-z_][\w.]*(?:\s*<[^>]*>)?(?:\s*\[\s*\])?(?:\s+\d+)?\s+)?([a-z_]\w*)\s*\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)\s*(?:\{.*)?$/i;

function matchMethodDeclaration(signature: string): AxMethod | null {
  const s = signature.replace(/\s+/g, ' ').trim();
  const m = METHOD_RE.exec(s);
  if (!m) return null;

  const modifiers = (m[1] || '').trim().split(/\s+/).filter(Boolean);
  let returnType = (m[2] || '').trim();
  const name = m[3];

  if (KEYWORD_BLOCKLIST.has(name.toLowerCase())) return null;
  if (returnType && KEYWORD_BLOCKLIST.has(returnType.toLowerCase())) return null;
  // A bare `foo(x)` with neither modifier nor return type is a call, not a declaration.
  if (modifiers.length === 0 && !returnType) return null;

  const accessModifier = modifiers.find((t) => ACCESS_MODIFIERS.has(t.toLowerCase())) ?? 'public';
  const isStatic = modifiers.some((t) => t.toLowerCase() === 'static');
  const isAbstract = modifiers.some((t) => t.toLowerCase() === 'abstract');
  if (!returnType) returnType = 'void';

  return { name, returnType, isStatic, isAbstract, accessModifier, params: splitParams(m[4] || '') };
}

/**
 * Line-based X++ method declaration scanner. Handles multi-line signatures,
 * comments, attributes, and optional access modifiers / return types.
 */
export function parseXppMethods(source: string): AxMethod[] {
  // Text in strings is blanked too: a web address in an attribute is no comment, a bracket in it opens nothing.
  const cleaned = maskXpp(source).code;
  const methods: AxMethod[] = [];
  const seen = new Set<string>();

  let buffer = '';
  let depth = 0; // brace depth; declarations only live at class-body level

  for (const rawLine of cleaned.split(/\r?\n/)) {
    const line = rawLine.trim();

    if (line && depth <= 1) {
      buffer = buffer ? `${buffer} ${line}` : line;
      const open = (buffer.match(/\(/g) || []).length;
      const close = (buffer.match(/\)/g) || []).length;
      if (open > 0 && open === close) {
        const decl = matchMethodDeclaration(buffer);
        if (decl && !seen.has(decl.name)) {
          seen.add(decl.name);
          methods.push(decl);
        }
        buffer = '';
      } else if (open === 0) {
        buffer = '';
      }
    }

    depth += (rawLine.match(/\{/g) || []).length;
    depth -= (rawLine.match(/\}/g) || []).length;
    if (depth < 0) depth = 0;
  }

  return methods;
}

function collectSource(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (Array.isArray(value)) return value.map(collectSource).join('\n');
  return text(value);
}

export function parseAxClass(xml: string, _name?: string, _pkg?: string) {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed['AxClass']);
  const sourceCode = node(root['SourceCode']);

  // Real D365 layout is <SourceCode><Methods><Method>; older/simplified files use <Methods>.
  const methodsContainer = node(sourceCode['Methods'] ?? root['Methods']);
  const methodNodes = nodes(methodsContainer['Method']);
  const methods: AxMethod[] = [];

  for (const m of methodNodes) {
    const msrc = collectSource(m['Source']);
    const parsedMethods = msrc ? parseXppMethods(msrc) : [];
    const declaredName = text(m['Name']);
    const match = parsedMethods.find((p) => !declaredName || p.name === declaredName) ?? parsedMethods[0];
    if (match) {
      methods.push({ ...match, name: declaredName || match.name });
    } else if (declaredName) {
      methods.push({
        name: declaredName,
        returnType: 'void',
        isStatic: false,
        isAbstract: false,
        accessModifier: 'public',
        params: [],
      });
    }
  }

  const classSource = collectSource(root['Source']);
  if (methods.length === 0 && classSource) {
    methods.push(...parseXppMethods(classSource));
  }

  const declarationSource = collectSource(sourceCode['Declaration']) || classSource;
  const declMatch =
    /((?:\b(?:public|internal|static|abstract|final)\s+)*)\b(?:class|interface)\s+[\w.]+((?:\s+(?:extends|implements)\s+[\w.]+(?:\s*,\s*[\w.]+)*)*)/i.exec(maskXpp(declarationSource).code);
  // Microsoft's files have no IsAbstract or IsFinal element for a class; only the declaration says it.
  const modifiers = (declMatch?.[1] ?? '').toLowerCase().split(/\s+/);
  const declExtends = /\bextends\s+([\w.]+)/i.exec(declMatch?.[2] ?? '')?.[1] ?? '';
  // The list may run over several lines.
  const declImplements = (/\bimplements\s+([\w.]+(?:\s*,\s*[\w.]+)*)/i.exec(declMatch?.[2] ?? '')?.[1] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const implementsRaw = root['Implements'];
  const implementsList = (
    typeof implementsRaw === 'object' && implementsRaw !== null
      ? nodes(node(implementsRaw)['AxClassImplement']).map((i) => text(i['Name']))
      : ensureArray(implementsRaw).map((i) => text(i))
  ).filter((v) => v.length > 0);

  // Per-method source keyed by the declared name, for the extension-point pass; a single-source (legacy)
  // class has none and its whole source is checked as the declaration.
  const methodSources = new Map<string, string>();
  for (const m of methodNodes) {
    const name = text(m['Name']);
    if (name) methodSources.set(name, collectSource(m['Source']));
  }

  return {
    methods,
    declaration: declarationSource,
    methodSources,
    source:
      classSource ||
      [declarationSource, ...methodNodes.map((m) => collectSource(m['Source']))].filter(Boolean).join('\n'),
    extends: text(root['Extends']) || declExtends,
    implements: implementsList.length > 0 ? implementsList : declImplements,
    isAbstract: isYes(root['IsAbstract']) || modifiers.includes('abstract'),
    isFinal: isYes(root['IsFinal']) || modifiers.includes('final'),
    properties: root,
  };
}

export interface AxClassSources {
  declaration: string;
  /** Method bodies keyed by lower-case method name; empty for single-source (legacy) classes. */
  methods: Map<string, string>;
  /** Whole class source: the declaration and every method. */
  all: string;
}

/** Declaration and per-method X++ source of an AxClass, comments preserved. */
export function parseAxClassSources(xml: string): AxClassSources {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed['AxClass']);
  const sourceCode = node(root['SourceCode']);
  const methodNodes = nodes(node(sourceCode['Methods'] ?? root['Methods'])['Method']);
  const methods = new Map<string, string>();
  for (const m of methodNodes) {
    const src = collectSource(m['Source']);
    const name = text(m['Name']) || parseXppMethods(src)[0]?.name || '';
    if (name) methods.set(name.toLowerCase(), src);
  }
  const classSource = collectSource(root['Source']);
  const declaration = collectSource(sourceCode['Declaration']) || classSource;
  const all = classSource || [declaration, ...methods.values()].filter(Boolean).join('\n');
  return { declaration, methods, all };
}

export function parseAxEnum(xml: string, _name?: string, _pkg?: string) {
  const parsed = parser.parse(xml) as XmlNode;
  // An AxEnumExtension has the same EnumValues shape as the enum it extends.
  const root = node(parsed['AxEnum'] ?? parsed['AxEnumExtension']);

  let nextImplicit = 0;
  const values: AxEnumValue[] = nodes(node(root['EnumValues'])['AxEnumValue']).map((v) => {
    const rawValue = text(v['Value']);
    let value: number | string;
    if (rawValue === '') {
      value = nextImplicit;
      nextImplicit += 1;
    } else if (Number.isNaN(Number(rawValue))) {
      value = rawValue;
      nextImplicit += 1;
    } else {
      value = Number(rawValue);
      nextImplicit = value + 1;
    }
    return {
      name: text(v['Name']),
      value,
      labelId: text(v['Label']),
    };
  });

  return {
    values,
    label: text(root['Label']),
    isExtensible: isYes(root['IsExtensible']),
    properties: root,
  };
}

function collectControls(container: unknown, depth = 0): AxControl[] {
  const c = node(container);
  const controls: AxControl[] = [];
  for (const key of Object.keys(c)) {
    if (!key.startsWith('AxFormControl')) continue;
    for (const ctrl of nodes(c[key])) {
      const t = text(typeAttr(ctrl) ?? ctrl['Type']);
      controls.push({
        name: text(ctrl['Name']),
        type: canonicalControlType(t || key),
        children: depth >= 2 ? [] : collectControls(ctrl['Controls'], depth + 1),
      });
    }
  }
  return controls;
}

function canonicalControlType(raw: string): string {
  const trimmed = (raw || '').trim();
  if (trimmed === 'AxFormControl') return 'Control';
  if (trimmed.startsWith('AxFormControl')) return trimmed.slice('AxFormControl'.length) || 'Control';
  return trimmed;
}

/** Where the caption of a field or a field group comes from, when the field itself does not carry it. */
export interface AxCaptionSource {
  /**
   * `group`: a table field group and its label. `enum`: the enum behind a field (or, unnamed, an EDT) with no label of
   * its own. `field`: the label a table extension gives an existing field. `edt`: the EDT of a computed view field.
   * `bound`: the `Table.Field` a view field shows. `element`: the label of a further element of an array EDT, named by
   * its index.
   */
  kind: 'group' | 'enum' | 'field' | 'edt' | 'bound' | 'element';
  name: string;
  value: string;
}

/** What gives the unlabelled fields of a view their captions. */
function viewCaptionSources(fields: XmlNode, dataSources: readonly AxDataSource[]): AxCaptionSource[] {
  const tables = new Map(dataSources.map((ds) => [ds.name.toLowerCase(), ds.table]));
  return Object.keys(fields)
    .filter((key) => key.startsWith('AxViewField'))
    .flatMap((key) => nodes(fields[key]))
    .filter((field) => text(field['Name']) && !text(field['Label']))
    .flatMap((field): AxCaptionSource[] => {
      const name = text(field['Name']);
      const table = tables.get(text(field['DataSource']).toLowerCase());
      if (table && text(field['DataField'])) return [{ kind: 'bound', name, value: `${table}.${text(field['DataField'])}` }];
      if (text(field['ExtendedDataType'])) return [{ kind: 'edt', name, value: text(field['ExtendedDataType']) }];
      return text(field['EnumType']) ? [{ kind: 'enum', name, value: text(field['EnumType']) }] : [];
    });
}

/** Labels of the field groups a table or table extension declares, the enums its unlabelled fields show, and changed field labels. */
function tableCaptionSources(root: XmlNode): AxCaptionSource[] {
  const fields = node(root['Fields']);
  const enums = Object.keys(fields)
    .filter((key) => key.startsWith('AxTableField'))
    .flatMap((key) => nodes(fields[key]))
    .filter((field) => !text(field['Label']) && !text(field['ExtendedDataType']))
    .map((field): AxCaptionSource => ({ kind: 'enum', name: text(field['Name']), value: text(field['EnumType']) }));
  const groups = nodes(node(root['FieldGroups'])['AxTableFieldGroup']).map(
    (group): AxCaptionSource => ({ kind: 'group', name: text(group['Name']), value: text(group['Label']) })
  );
  const changes = nodes(node(root['FieldModifications'])['AxExtensionModification']).map(
    (mod): AxCaptionSource => ({ kind: 'field', name: text(mod['Name']), value: propertyModifications(mod)['modified.Label'] ?? '' })
  );
  return [...enums, ...groups, ...changes].filter((source) => source.name && source.value);
}

/**
 * One element of a form's design at its full depth: a control, a data source that is not a root one (`source`), or
 * (`change`) what a form extension changes on an existing control. A control that shows nothing is kept as well,
 * because an extension may give it a caption.
 */
export interface AxLayoutElement {
  kind: 'control' | 'change' | 'source';
  name: string;
  type: string;
  /** The control it sits in; empty for the top level of the design. */
  parent: string;
  /** Its own Caption, Label or Text. For a `change`, null when the extension leaves it as it is. */
  captionId: string | null;
  /** The table behind its data source, or empty with `dataSource` set when this file does not declare that data source. */
  dataTable: string;
  dataSource: string;
  /** The bound field; of an array field (`Field[2]`) without the index, which `arrayIndex` holds. */
  dataField: string;
  /** Which element of an array field, counted from 1; 0 when the binding names none. */
  arrayIndex: number;
  dataGroup: string;
  menuItemType: string;
  menuItemName: string;
  configurationKey: string;
  countryRegionCodes: string;
  /** Visible = No. For a `change`: null when the extension does not set Visible. */
  hidden: boolean | null;
}

/** Type of an element that shows another form in place rather than opening it. */
export const FORM_PART = 'FormPart';

const LAYOUT_ELEMENT: Omit<AxLayoutElement, 'kind' | 'name'> = {
  type: '', parent: '', captionId: '', dataTable: '', dataSource: '', dataField: '', arrayIndex: 0, dataGroup: '',
  menuItemType: '', menuItemName: '', configurationKey: '', countryRegionCodes: '', hidden: false,
};

/** `TabPage` from `<Type>TabPage</Type>` or `i:type="AxFormTabPageControl"`. */
function layoutControlType(ctrl: XmlNode): string {
  return text(ctrl['Type']) || text(typeAttr(ctrl)).replace(/^AxForm(\w+)Control$/, '$1') || 'Control';
}

/** Tables by data source name (lower case), and an element for each data source below the root ones. */
function formDataSources(root: XmlNode): { tables: Map<string, string>; nested: AxLayoutElement[] } {
  const tables = new Map<string, string>();
  const nested: AxLayoutElement[] = [];
  const walk = (ds: XmlNode, top: boolean): void => {
    const name = text(ds['Name']);
    const table = text(ds['Table']);
    if (name && table) {
      tables.set(name.toLowerCase(), table);
      if (!top) nested.push({ ...LAYOUT_ELEMENT, kind: 'source', name, dataTable: table });
    }
    for (const child of nodes(node(ds['DerivedDataSources'])['AxFormDataSourceDerived'])) walk(child, false);
    for (const child of nodes(node(ds['ReferencedDataSources'])['AxFormReferencedDataSource'])) walk(child, false);
  };
  for (const ds of nodes(node(root['DataSources'])['AxFormDataSource'])) walk(ds, true);
  return { tables, nested };
}

/** The display menu item whose form a FormPartControl shows in place. */
function embeddedMenuItem(ctrl: XmlNode): string {
  const extension = node(ctrl['FormControlExtension']);
  if (text(extension['Name']) !== 'FormPartControl') return '';
  const target = nodes(node(extension['ExtensionProperties'])['AxFormControlExtensionProperty']).find((p) => text(p['Name']) === 'targetName');
  return text(target?.['Value']);
}

/** The form parts (fact boxes) of a form or form extension, as controls of type FormPart. */
function layoutParts(root: XmlNode): AxLayoutElement[] {
  return nodes(node(root['Parts'])['AxFormPartReference'])
    .map((part): AxLayoutElement => ({
      ...LAYOUT_ELEMENT, kind: 'control', name: text(part['Name']), type: FORM_PART, menuItemType: 'MenuItemDisplay', menuItemName: text(part['MenuItemName']),
    }))
    .filter((part) => part.name && part.menuItemName);
}

/** `Dimension[2]` as its field and element; the element is 0 without an index. */
export function splitArrayIndex(field: string): { field: string; index: number } {
  const match = /^(.*)\[(\d+)\]$/.exec(field);
  return match ? { field: match[1], index: Number(match[2]) } : { field, index: 0 };
}

/** A control and everything in it, flattened in design order. */
function layoutControls(ctrl: XmlNode, parent: string, tables: ReadonlyMap<string, string>): AxLayoutElement[] {
  const name = text(ctrl['Name']);
  if (!name) return [];
  const captionId = text(ctrl['Caption']) || text(ctrl['Label']) || text(ctrl['Text']);
  const embedded = embeddedMenuItem(ctrl);
  const menuItemName = text(ctrl['MenuItemName']) || embedded;
  // A reference group shows the fields of the record its ReferenceField points to.
  const { field: dataField, index: arrayIndex } = splitArrayIndex(text(ctrl['DataField']) || text(ctrl['ReferenceField']));
  const dataGroup = text(ctrl['DataGroup']);
  const source = dataField || dataGroup ? text(ctrl['DataSource']) : '';
  const table = tables.get(source.toLowerCase()) ?? '';
  return [
    {
      kind: 'control',
      name,
      type: embedded ? FORM_PART : layoutControlType(ctrl),
      parent,
      captionId,
      dataTable: table,
      dataSource: table ? '' : source,
      dataField,
      arrayIndex,
      dataGroup,
      menuItemType: menuItemName ? `MenuItem${text(ctrl['MenuItemType']) || 'Display'}` : '',
      menuItemName,
      configurationKey: text(ctrl['ConfigurationKey']),
      countryRegionCodes: text(ctrl['CountryRegionCodes']),
      hidden: isNo(ctrl['Visible']),
    },
    ...childControls(ctrl).flatMap((child) => layoutControls(child, name, tables)),
  ];
}

function childControls(parent: XmlNode): XmlNode[] {
  const controls = node(parent['Controls']);
  return Object.keys(controls).filter((key) => key.startsWith('AxFormControl')).flatMap((key) => nodes(controls[key]));
}

export function parseAxForm(xml: string, _name?: string, _pkg?: string) {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed['AxForm']);

  const dataSources: AxDataSource[] = nodes(node(root['DataSources'])['AxFormDataSource']).map((ds) => ({
    name: text(ds['Name']),
    table: text(ds['Table']),
  }));

  const design = node(root['Design']);
  const { tables, nested } = formDataSources(root);

  return {
    dataSources,
    controls: collectControls(design['Controls']),
    pattern: text(design['Pattern']),
    patternVersion: text(design['PatternVersion']),
    caption: text(design['Caption']),
    layout: [...nested, ...childControls(design).flatMap((ctrl) => layoutControls(ctrl, '', tables)), ...layoutParts(root)],
    properties: root,
  };
}

export function parseAxQuery(xml: string, _name?: string, _pkg?: string) {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed['AxQuery']);

  const dataSources: AxDataSource[] = [];
  const walk = (container: unknown, level: number) => {
    const dsNode = node(container);
    for (const key of Object.keys(dsNode)) {
      if (!key.startsWith('AxQuery')) continue;
      for (const ds of nodes(dsNode[key])) {
        dataSources.push({ name: text(ds['Name']), table: text(ds['Table']) });
        if (level < 3) walk(ds['DataSources'], level + 1);
      }
    }
  };
  walk(root['DataSources'], 0);

  return {
    dataSources,
    title: text(root['Title']),
    properties: root,
  };
}

/** A data source of an entity and the ones joined below it, flattened in design order. */
function entityDataSources(ds: XmlNode, depth = 0): (AxDataSource & { readOnly: boolean })[] {
  if (depth > 10) return [];
  const joined = node(ds['DataSources']);
  return [
    { name: text(ds['Name']), table: text(ds['Table']), readOnly: isYes(ds['IsReadOnly']) },
    ...Object.keys(joined)
      .filter((key) => key.startsWith('AxQuery'))
      .flatMap((key) => nodes(joined[key]).flatMap((child) => entityDataSources(child, depth + 1))),
  ];
}

export function parseAxDataEntity(xml: string, _name?: string, _pkg?: string) {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed['AxDataEntityView']);
  const fieldsNode = node(root['Fields']);

  const fields: AxDataEntityField[] = [];
  for (const key of Object.keys(fieldsNode)) {
    if (!key.startsWith('AxDataEntityViewField')) continue;
    for (const f of nodes(fieldsNode[key])) {
      fields.push({
        name: text(f['Name']),
        dataSource: text(f['DataSource']),
        dataField: text(f['DataField']),
        labelId: text(f['Label']),
        mandatory: isYes(f['Mandatory']),
        allowEdit: !isNo(f['AllowEdit']),
      });
    }
  }

  const dataSources: AxDataSource[] = [];
  const readOnlyDataSources: string[] = [];
  for (const vm of nodes(root['ViewMetadata'])) {
    const dsNode = node(vm['DataSources']);
    for (const key of Object.keys(dsNode)) {
      if (!key.startsWith('AxQuery')) continue;
      for (const ds of nodes(dsNode[key])) {
        dataSources.push({ name: text(ds['Name']), table: text(ds['Table']) });
        readOnlyDataSources.push(...entityDataSources(ds).filter((d) => d.readOnly).map((d) => d.name));
      }
    }
  }

  return {
    fields,
    dataSources,
    publicEntityName: text(root['PublicEntityName']),
    publicCollectionName: text(root['PublicCollectionName']),
    stagingTable: text(root['DataManagementStagingTable']),
    primaryKey: text(root['PrimaryKey']),
    isPublic: isYes(root['IsPublic']),
    isReadOnly: isYes(root['IsReadOnly']),
    isObsolete: isYes(root['IsObsolete']),
    dataManagementEnabled: isYes(root['DataManagementEnabled']),
    /** Data sources at any depth that the entity reads but does not write. */
    readOnlyDataSources,
    entityCategory: text(root['EntityCategory']),
    label: text(root['Label']),
    relations: collectRelations(node(root['Relations']), 'AxDataEntityViewRelation'),
    joins: entityJoinsOf(root),
    properties: root,
  };
}

export interface AxTableIndexDetail {
  name: string;
  fields: string[];
  /** AOT default is No, i.e. a unique index. */
  allowDuplicates: boolean;
  alternateKey: boolean;
  enabled: boolean;
}

export interface AxTableKeys {
  indexes: AxTableIndexDetail[];
  primaryIndex: string;
  replacementKey: string;
  clusteredIndex: string;
  /** Regular, TempDB or InMemory. */
  tableType: string;
  tableGroup: string;
  saveDataPerCompany: boolean;
}

/** Index and key details of an AxTable, parsed on demand (not stored in the index). */
export function parseAxTableKeys(xml: string): AxTableKeys {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed['AxTable']);
  const indexes = nodes(node(root['Indexes'])['AxTableIndex']).map((i) => ({
    name: text(i['Name']),
    fields: nodes(node(i['Fields'])['AxTableIndexField'])
      .map((f) => text(f['DataField']))
      .filter(Boolean),
    allowDuplicates: isYes(i['AllowDuplicates']),
    alternateKey: isYes(i['AlternateKey']),
    enabled: !isNo(i['Enabled']),
  }));
  return {
    indexes,
    primaryIndex: text(root['PrimaryIndex']),
    replacementKey: text(root['ReplacementKey']),
    clusteredIndex: text(root['ClusteredIndex']),
    tableType: text(root['TableType']) || 'Regular',
    tableGroup: text(root['TableGroup']),
    saveDataPerCompany: !isNo(root['SaveDataPerCompany']),
  };
}

export interface AxDataEntityKey {
  name: string;
  fields: string[];
}

export interface AxDataEntityDetails {
  keys: AxDataEntityKey[];
  primaryKey: string;
  isPublic: boolean;
  isReadOnly: boolean;
  dataManagementEnabled: boolean;
  publicEntityName: string;
  publicCollectionName: string;
  stagingTable: string;
  entityCategory: string;
  /** Field name -> i:type such as AxDataEntityViewMappedField or AxDataEntityViewUnmappedFieldString. */
  fieldKinds: Record<string, string>;
}

/** Entity keys and OData-relevant flags of an AxDataEntityView, parsed on demand. */
export function parseAxDataEntityDetails(xml: string): AxDataEntityDetails {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed['AxDataEntityView']);
  const keys = nodes(node(root['Keys'])['AxDataEntityViewKey']).map((k) => ({
    name: text(k['Name']),
    fields: nodes(node(k['Fields'])['AxDataEntityViewKeyField'])
      .map((f) => text(f['DataField']))
      .filter(Boolean),
  }));
  const fieldKinds: Record<string, string> = {};
  const fieldsNode = node(root['Fields']);
  for (const key of Object.keys(fieldsNode)) {
    if (!key.startsWith('AxDataEntityViewField')) continue;
    for (const f of nodes(fieldsNode[key])) {
      fieldKinds[text(f['Name'])] = text(typeAttr(f)) || 'AxDataEntityViewMappedField';
    }
  }
  return {
    keys,
    primaryKey: text(root['PrimaryKey']),
    isPublic: isYes(root['IsPublic']),
    isReadOnly: isYes(root['IsReadOnly']),
    dataManagementEnabled: isYes(root['DataManagementEnabled']),
    publicEntityName: text(root['PublicEntityName']),
    publicCollectionName: text(root['PublicCollectionName']),
    stagingTable: text(root['DataManagementStagingTable']),
    entityCategory: text(root['EntityCategory']),
    fieldKinds,
  };
}

export function parseAxEdt(xml: string, _name?: string, _pkg?: string) {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed['AxEdt']);
  const rawSize = text(root['StringSize']);

  return {
    extends: text(root['Extends']),
    labelId: text(root['Label']),
    helpText: text(root['HelpText']),
    stringSize: rawSize === '' ? 0 : Number(rawSize) || 0,
    edtType: canonicalFieldType(text(typeAttr(root))),
    captionSources: [
      ...(text(root['EnumType']) && !text(root['Label']) ? [{ kind: 'enum' as const, name: '', value: text(root['EnumType']) }] : []),
      ...nodes(node(root['ArrayElements'])['AxEdtArrayElement'])
        .map((element) => ({ kind: 'element' as const, name: text(element['Index']), value: text(element['Label']) }))
        .filter((element) => element.name && element.value),
    ] satisfies AxCaptionSource[],
    properties: root,
  };
}

/** A permission granted by a privilege: an entry point (menu item, service op) or a data entity. */
export interface AxSecurityGrant {
  /** entrypoint and dataentity are object grants; table and field come from DirectAccessPermissions, dataentityfield from an entity permission's Fields. */
  kind: 'entrypoint' | 'dataentity' | 'table' | 'field' | 'dataentityfield';
  objectType: string;
  objectName: string;
  /** Child object for entry points that target a form control or service operation. */
  childName: string;
  /** Granted access levels, e.g. ['Read', 'Update']. */
  grants: string[];
}

const GRANT_LEVELS = ['Read', 'Update', 'Create', 'Correct', 'Delete', 'Invoke'] as const;

function parseGrant(value: unknown): string[] {
  const grant = node(value);
  return GRANT_LEVELS.filter((level) => text(grant[level]).toLowerCase() === 'allow');
}

/** Names of `<Container><AxXxxReference><Name>..</Name></AxXxxReference></Container>` children. */
function referenceNames(container: unknown): string[] {
  const names: string[] = [];
  const containerNode = node(container);
  for (const key of Object.keys(containerNode)) {
    if (!key.startsWith('Ax')) continue;
    for (const ref of nodes(containerNode[key])) {
      const name = text(ref['Name']);
      if (name) names.push(name);
    }
  }
  return names;
}

/** Parses `AxSecurityRole` and `AxSecurityRoleExtension`. */
export function parseAxSecurityRole(xml: string, _name?: string, _pkg?: string) {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed['AxSecurityRole'] ?? parsed['AxSecurityRoleExtension']);
  return {
    label: text(root['Label']),
    description: text(root['Description']),
    duties: referenceNames(root['Duties']),
    privileges: referenceNames(root['Privileges']),
    subRoles: referenceNames(root['SubRoles']),
    properties: root,
  };
}

/** Parses `AxSecurityDuty` and `AxSecurityDutyExtension`. */
export function parseAxSecurityDuty(xml: string, _name?: string, _pkg?: string) {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed['AxSecurityDuty'] ?? parsed['AxSecurityDutyExtension']);
  return {
    label: text(root['Label']),
    description: text(root['Description']),
    privileges: referenceNames(root['Privileges']),
    properties: root,
  };
}

export function parseAxSecurityPrivilege(xml: string, _name?: string, _pkg?: string) {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed['AxSecurityPrivilege']);
  const grants: AxSecurityGrant[] = [];

  const entryPoints = node(root['EntryPoints']);
  for (const key of Object.keys(entryPoints)) {
    if (!key.startsWith('AxSecurityEntryPoint')) continue;
    for (const ep of nodes(entryPoints[key])) {
      const objectName = text(ep['ObjectName']) || text(ep['Name']);
      if (!objectName) continue;
      grants.push({
        kind: 'entrypoint',
        objectType: text(ep['ObjectType']) || 'MenuItemDisplay',
        objectName,
        childName: text(ep['ObjectChildName']),
        grants: parseGrant(ep['Grant']),
      });
    }
  }

  const entityPermissions = node(root['DataEntityPermissions']);
  for (const key of Object.keys(entityPermissions)) {
    if (!key.startsWith('AxSecurityDataEntity')) continue;
    for (const perm of nodes(entityPermissions[key])) {
      const objectName = text(perm['Name']);
      if (!objectName) continue;
      grants.push({
        kind: 'dataentity',
        objectType: 'DataEntity',
        objectName,
        childName: '',
        grants: parseGrant(perm['Grant']),
      });
    }
  }

  // Table and field grants. The child element names of DirectAccessPermissions and of an entity permission's Fields
  // are not relied on: every child with a Name and a Grant counts (the names are read by structure, not by tag).
  const named = (container: unknown): XmlNode[] =>
    Object.values(node(container)).flatMap((value) => nodes(value)).filter((item) => text(item['Name']));
  for (const perm of named(root['DirectAccessPermissions'])) {
    const table = text(perm['Name']);
    grants.push({ kind: 'table', objectType: 'Table', objectName: table, childName: '', grants: parseGrant(perm['Grant']) });
    for (const field of named(perm['Fields'])) {
      grants.push({ kind: 'field', objectType: 'Table', objectName: table, childName: text(field['Name']), grants: parseGrant(field['Grant']) });
    }
  }
  for (const key of Object.keys(entityPermissions)) {
    if (!key.startsWith('AxSecurityDataEntity')) continue;
    for (const perm of nodes(entityPermissions[key])) {
      const entity = text(perm['Name']);
      if (!entity) continue;
      for (const field of named(perm['Fields'])) {
        grants.push({ kind: 'dataentityfield', objectType: 'DataEntity', objectName: entity, childName: text(field['Name']), grants: parseGrant(field['Grant']) });
      }
    }
  }

  return {
    label: text(root['Label']),
    description: text(root['Description']),
    grants,
    properties: root,
  };
}

const MENU_ITEM_DEFAULT_OBJECT_TYPE: Record<string, string> = {
  MenuItemDisplay: 'Form',
  MenuItemAction: 'Class',
  MenuItemOutput: 'SSRSReport',
};

/** Parses `AxMenuItemDisplay`, `AxMenuItemAction` and `AxMenuItemOutput`. */
export function parseAxMenuItem(xml: string, type: string, _name?: string) {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed[`Ax${type}`]);
  return {
    label: text(root['Label']),
    object: text(root['Object']),
    objectType: text(root['ObjectType']) || MENU_ITEM_DEFAULT_OBJECT_TYPE[type] || '',
    configurationKey: text(root['ConfigurationKey']),
    linkedPermissionObject: text(root['LinkedPermissionObject']),
    properties: root,
  };
}

/**
 * Parses a `.label.txt` file (`Id=Text` lines; indented lines are comments).
 *
 * With `labelFileId`, ids are stored the way code references them, minus the
 * leading `@`: `Id` in label file `MyLabels` becomes `MyLabels:Id`
 * (`@MyLabels:Id`), while legacy ids that the file already writes with `@`
 * (`@SYS1=...` in `SYS.en-US.label.txt`) stay global (`SYS1`, for `@SYS1`).
 */
export function parseLabels(content: string, labelFileId?: string) {
  const labels: { labelId: string; value: string }[] = [];
  const lines = content.replace(/^\uFEFF/, '').split('\n');
  for (const line of lines) {
    if (line.includes('=')) {
      const [key, ...valueParts] = line.split('=');
      if (key && !key.startsWith(' ') && !key.startsWith('\t')) {
        labels.push({ labelId: labelKey(key.trim(), labelFileId), value: valueParts.join('=').trim() });
      }
    }
  }
  return labels;
}

function labelKey(id: string, labelFileId?: string): string {
  if (id.startsWith('@')) return id.slice(1);
  return labelFileId ? `${labelFileId}:${id}` : id;
}

/** One condition of a relation: a field pair, or a field fixed to a value on either side. */
export interface AxRelationConstraint {
  /** `field` (field = relatedField), `fixed` (field = value) or `relatedFixed` (relatedField = value). */
  kind: 'field' | 'fixed' | 'relatedFixed';
  field: string;
  relatedField: string;
  value: string;
}

/** An `AxTableRelation` or `AxDataEntityViewRelation`: a declared link to another table or entity. */
export interface AxRelation {
  name: string;
  /** The related table (table relations) or data entity (entity relations). */
  related: string;
  cardinality: string;
  relatedCardinality: string;
  /** Association, Composition, Aggregation, Link, Specialization... as written in the AOT. */
  relationshipType: string;
  role: string;
  relatedRole: string;
  constraints: AxRelationConstraint[];
}

/** How an embedded data source of an entity (or view) joins its parent data source. */
export interface AxDataSourceJoin {
  /** The parent data source and its table. */
  parentDataSource: string;
  parentTable: string;
  /** The joined (child) data source and its table. */
  dataSource: string;
  table: string;
  joinMode: string;
  /** Table relation the join uses when `UseRelations` is on and no explicit fields are given. */
  relationName: string;
  /** `field` is on the parent data source, `relatedField` on the joined one. */
  constraints: AxRelationConstraint[];
}

function constraintKind(typeName: string): AxRelationConstraint['kind'] {
  const t = typeName.toLowerCase();
  if (t.endsWith('relatedfixed')) return 'relatedFixed';
  if (t.endsWith('fixed')) return 'fixed';
  return 'field';
}

/** Constraints of a relation, in the generic (`i:type`) and the typed-element form. */
function relationConstraints(constraintsNode: XmlNode, elementPrefix: string): AxRelationConstraint[] {
  const out: AxRelationConstraint[] = [];
  for (const key of Object.keys(constraintsNode)) {
    if (!key.startsWith(elementPrefix)) continue;
    for (const c of nodes(constraintsNode[key])) {
      const typeName = key === elementPrefix ? text(typeAttr(c)) : key;
      out.push({
        kind: constraintKind(typeName),
        field: text(c['Field']),
        relatedField: text(c['RelatedField']),
        value: text(c['Value'] ?? c['ValueStr']),
      });
    }
  }
  return out;
}

/** `<Relations>` of a table, table extension, entity or entity extension. */
function collectRelations(relationsNode: XmlNode, element: 'AxTableRelation' | 'AxDataEntityViewRelation'): AxRelation[] {
  const relatedKey = element === 'AxTableRelation' ? 'RelatedTable' : 'RelatedDataEntity';
  const relatedCardinalityKey = element === 'AxTableRelation' ? 'RelatedTableCardinality' : 'RelatedDataEntityCardinality';
  const relatedRoleKey = element === 'AxTableRelation' ? 'RelatedTableRole' : 'RelatedDataEntityRole';
  const constraintElement = element === 'AxTableRelation' ? 'AxTableRelationConstraint' : 'AxDataEntityViewRelationConstraint';
  const relations: AxRelation[] = [];
  for (const key of Object.keys(relationsNode)) {
    // AxTableRelation, plus typed forms such as AxTableRelationForeignKey.
    if (!key.startsWith(element)) continue;
    for (const r of nodes(relationsNode[key])) {
      const related = text(r[relatedKey]);
      if (!related) continue;
      relations.push({
        name: text(r['Name']),
        related,
        cardinality: text(r['Cardinality']),
        relatedCardinality: text(r[relatedCardinalityKey]),
        relationshipType: text(r['RelationshipType']),
        role: text(r['Role']),
        relatedRole: text(r[relatedRoleKey]),
        constraints: relationConstraints(node(r['Constraints']), constraintElement),
      });
    }
  }
  return relations;
}

/** Declared relations (OData navigation) of an `AxDataEntityView` or `AxDataEntityViewExtension`. */
export function parseAxDataEntityRelations(xml: string): AxRelation[] {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed['AxDataEntityView'] ?? parsed['AxDataEntityViewExtension']);
  return collectRelations(node(root['Relations']), 'AxDataEntityViewRelation');
}

/** Every parent/child join among the nested data sources of an entity's `ViewMetadata`. */
export function parseAxDataEntityJoins(xml: string): AxDataSourceJoin[] {
  const parsed = parser.parse(xml) as XmlNode;
  return entityJoinsOf(node(parsed['AxDataEntityView'] ?? parsed['AxDataEntityViewExtension']));
}

function entityJoinsOf(root: XmlNode): AxDataSourceJoin[] {
  const joins: AxDataSourceJoin[] = [];
  const walk = (dsNode: XmlNode, parent: { name: string; table: string } | null, depth: number) => {
    if (depth > 10) return;
    for (const key of Object.keys(dsNode)) {
      if (!key.startsWith('AxQuery')) continue;
      for (const ds of nodes(dsNode[key])) {
        const current = { name: text(ds['Name']), table: text(ds['Table']) };
        if (parent && current.table) {
          const relationsNode = node(ds['Relations']);
          let relationName = '';
          const constraints: AxRelationConstraint[] = [];
          for (const relKey of Object.keys(relationsNode)) {
            if (!relKey.startsWith('AxQuery')) continue;
            for (const rel of nodes(relationsNode[relKey])) {
              const field = text(rel['Field']);
              const relatedField = text(rel['RelatedField']);
              if (field || relatedField) constraints.push({ kind: 'field', field, relatedField, value: '' });
              relationName ||= text(rel['JoinRelationName']);
            }
          }
          joins.push({
            parentDataSource: parent.name,
            parentTable: parent.table,
            dataSource: current.name,
            table: current.table,
            joinMode: text(ds['JoinMode']) || 'InnerJoin',
            relationName,
            constraints,
          });
        }
        walk(node(ds['DataSources']), current, depth + 1);
      }
    }
  };
  for (const vm of nodes(root['ViewMetadata'])) walk(node(vm['DataSources']), null, 0);
  return joins;
}

// ---- Extensions and security policies (B1) -------------------------------------------------------------------
// Element names below are the ones in AOT XML written by Visual Studio (checked against public extension files).

/** `<PropertyModifications><AxPropertyModification><Name/><Value/>`: the base properties an extension changes. */
function propertyModifications(root: XmlNode): Record<string, string> {
  const out: Record<string, string> = {};
  for (const mod of nodes(node(root['PropertyModifications'])['AxPropertyModification'])) {
    const name = text(mod['Name']);
    if (name) out[`modified.${name}`] = text(mod['Value']);
  }
  return out;
}

/** One entry of a menu: what a menu file or a menu extension adds, or (`change`) what an extension changes on an existing entry. */
export interface AxMenuElement {
  name: string;
  kind: 'item' | 'submenu' | 'reference' | 'change';
  /** Name of the submenu it sits in, in this file or (from an extension) elsewhere; empty for the top level of the menu. */
  parent: string;
  labelId: string;
  /** Menu item type, or `Menu` for a menu reference; empty for a submenu that opens nothing itself. */
  targetType: string;
  targetName: string;
  configurationKey: string;
  featureClass: string;
  countryRegionCodes: string;
  /** Visible = No. For a `change`: true or false when the extension sets Visible, null when it does not. */
  hidden: boolean | null;
}

const MENU_ELEMENT_KINDS: Record<string, AxMenuElement['kind']> = {
  AxMenuElementMenuItem: 'item',
  AxMenuElementSubMenu: 'submenu',
  AxMenuElementMenuReference: 'reference',
};

/** One menu entry and everything nested in it. Tiles and separators lead nowhere by themselves and are left out. */
function menuElement(raw: XmlNode, parent: string): AxMenuElement[] {
  const kind = MENU_ELEMENT_KINDS[text(typeAttr(raw))];
  const name = text(raw['Name']);
  if (!kind || !name) return [];
  const menuItem = text(raw['MenuItemName']);
  const menu = kind === 'reference' ? text(raw['MenuName']) || name : '';
  return [
    {
      name,
      kind,
      parent,
      labelId: text(raw['Label']),
      targetType: menu ? 'Menu' : menuItem ? `MenuItem${text(raw['MenuItemType']) || 'Display'}` : '',
      targetName: menu || menuItem,
      configurationKey: text(raw['ConfigurationKey']),
      featureClass: text(raw['FeatureClass']),
      countryRegionCodes: text(raw['CountryRegionCodes']),
      hidden: isNo(raw['Visible']),
    },
    ...nodes(node(raw['Elements'])['AxMenuElement']).flatMap((child) => menuElement(child, name)),
  ];
}

/** AxMenu: its own label and conditions, and its entries flattened, each with the submenu it sits in. */
export function parseAxMenu(xml: string) {
  const root = node((parser.parse(xml) as XmlNode)['AxMenu']);
  return {
    label: text(root['Label']),
    configurationKey: text(root['ConfigurationKey']),
    featureClass: text(root['FeatureClass']),
    countryRegionCodes: text(root['CountryRegionCodes']),
    elements: nodes(node(root['Elements'])['AxMenuElement']).flatMap((child) => menuElement(child, '')),
  };
}

/**
 * AxMenuExtension: the entries it adds and the properties it changes. Microsoft ships no extension that changes an
 * existing entry, so MenuElementModifications is read in the shape form extensions use for ControlModifications
 * (AxExtensionModification with a Name and PropertyModifications).
 */
export function parseAxMenuExtension(xml: string) {
  const root = node((parser.parse(xml) as XmlNode)['AxMenuExtension']);
  const elements = nodes(node(root['Elements'])['AxMenuExtensionElement']).flatMap((added) =>
    menuElement(node(added['MenuElement']), text(added['Parent']))
  );
  for (const mod of nodes(node(root['MenuElementModifications'])['AxExtensionModification'])) {
    const name = text(mod['Name']);
    const changed = propertyModifications(mod);
    if (!name || Object.keys(changed).length === 0) continue;
    const visible = changed['modified.Visible'];
    elements.push({
      name,
      kind: 'change',
      parent: '',
      labelId: changed['modified.Label'] ?? '',
      targetType: '',
      targetName: '',
      configurationKey: changed['modified.ConfigurationKey'] ?? '',
      featureClass: changed['modified.FeatureClass'] ?? '',
      countryRegionCodes: changed['modified.CountryRegionCodes'] ?? '',
      hidden: visible === undefined ? null : isNo(visible),
    });
  }
  return { elements, propertyModifications: propertyModifications(root) };
}

export interface AxExtensionControl {
  name: string;
  type: string;
  /** The base form control the extension adds it under. */
  parent: string;
  children: AxControl[];
}

/** AxFormExtension: added controls (with the base control they go under), added data sources, changed properties. */
export function parseAxFormExtension(xml: string) {
  const root = node((parser.parse(xml) as XmlNode)['AxFormExtension']);
  const controls: AxExtensionControl[] = [];
  const { tables, nested: layout } = formDataSources(root);
  for (const added of nodes(node(root['Controls'])['AxFormExtensionControl'])) {
    const ctrl = node(added['FormControl']);
    const name = text(ctrl['Name']);
    if (!name) continue;
    controls.push({
      name,
      type: canonicalControlType(text(typeAttr(ctrl) ?? ctrl['Type'])),
      parent: text(added['Parent']),
      children: collectControls(ctrl['Controls'], 1),
    });
    layout.push(...layoutControls(ctrl, text(added['Parent']), tables));
  }
  for (const mod of nodes(node(root['ControlModifications'])['AxExtensionModification'])) {
    const changed = propertyModifications(mod);
    const visible = changed['modified.Visible'];
    const captionId = changed['modified.Caption'] ?? changed['modified.Label'] ?? changed['modified.Text'] ?? null;
    if (!text(mod['Name']) || (visible === undefined && captionId === null)) continue;
    layout.push({ ...LAYOUT_ELEMENT, kind: 'change', name: text(mod['Name']), captionId, hidden: visible === undefined ? null : isNo(visible) });
  }
  const dataSources: AxDataSource[] = nodes(node(root['DataSources'])['AxFormDataSource'])
    .map((ds) => ({ name: text(ds['Name']), table: text(ds['Table']) }))
    .filter((ds) => ds.name);
  layout.push(...layoutParts(root));
  return { controls, dataSources, layout, propertyModifications: propertyModifications(root) };
}

/** AxDataEntityViewExtension: added fields (with their data source and field), added data sources, changed properties. */
export function parseAxDataEntityExtension(xml: string) {
  const root = node((parser.parse(xml) as XmlNode)['AxDataEntityViewExtension']);
  const fields: AxDataEntityField[] = [];
  const fieldsNode = node(root['Fields']);
  for (const key of Object.keys(fieldsNode)) {
    if (!key.startsWith('AxDataEntityViewField')) continue;
    for (const f of nodes(fieldsNode[key])) {
      const name = text(f['Name']);
      if (!name) continue;
      fields.push({
        name,
        dataSource: text(f['DataSource']),
        dataField: text(f['DataField']),
        labelId: text(f['Label']),
        mandatory: isYes(f['Mandatory']),
        allowEdit: !isNo(f['AllowEdit']),
      });
    }
  }
  const dsNode = node(root['DataSources']);
  // An added data source sits in a wrapper that names its parent: <AxQueryExtensionEmbeddedDataSource><Parent/><DataSource>.
  const added = Object.keys(dsNode)
    .flatMap((key) => nodes(dsNode[key]).flatMap((ds) => entityDataSources(ds['DataSource'] === undefined ? ds : node(ds['DataSource']))))
    .filter((ds) => ds.name);
  return {
    fields,
    dataSources: added.map(({ name, table }): AxDataSource => ({ name, table })),
    readOnlyDataSources: added.filter((ds) => ds.readOnly).map((ds) => ds.name),
    propertyModifications: propertyModifications(root),
  };
}

/** AxEdtExtension: the properties it changes (StringSize, Label, ...). */
export function parseAxEdtExtension(xml: string) {
  const root = node((parser.parse(xml) as XmlNode)['AxEdtExtension']);
  return { propertyModifications: propertyModifications(root) };
}

/** AxQuerySimpleExtension: added data sources, added data source fields (under their parent data source), ranges. */
export function parseAxQueryExtension(xml: string) {
  const parsed = parser.parse(xml) as XmlNode;
  const root = node(parsed['AxQuerySimpleExtension'] ?? parsed['AxQueryExtension']);
  const dataSources: AxDataSource[] = [];
  const walk = (container: unknown, level: number) => {
    const dsNode = node(container);
    for (const key of Object.keys(dsNode)) {
      if (!key.startsWith('AxQuery')) continue;
      for (const ds of nodes(dsNode[key])) {
        const inner = node(ds['QueryDataSource'] ?? ds);
        const name = text(inner['Name']);
        if (name) dataSources.push({ name, table: text(inner['Table']) });
        if (level < 3) walk(inner['DataSources'], level + 1);
      }
    }
  };
  walk(root['DataSources'], 0);
  const fields: { name: string; dataSource: string; dataField: string }[] = [];
  for (const added of nodes(node(root['Fields'])['AxQueryExtensionQueryDataSourceField'])) {
    const field = node(added['QueryDataSourceField']);
    const dataField = text(field['Field']) || text(field['Name']);
    if (dataField) fields.push({ name: text(field['Name']) || dataField, dataSource: text(added['Parent']), dataField });
  }
  const ranges = Object.values(node(root['Ranges'])).flatMap((value) => nodes(value)).length;
  return { dataSources, fields, ranges, propertyModifications: propertyModifications(root) };
}

/** AxSecurityPolicy (extensible data security): the primary table, its query, the context, and the constrained tables. */
export function parseAxSecurityPolicy(xml: string) {
  const root = node((parser.parse(xml) as XmlNode)['AxSecurityPolicy']);
  const constrained: { name: string; expression: string }[] = [];
  const walk = (container: unknown, depth: number) => {
    for (const entity of nodes(node(container)['AxSecurityPolicyConstrainedEntity'])) {
      const name = text(entity['Name']);
      if (name) constrained.push({ name, expression: text(entity['Value']) });
      if (depth < 3) walk(entity['ConstrainedTables'], depth + 1);
    }
  };
  walk(root['ConstrainedTables'], 0);
  return {
    label: text(root['Label']),
    primaryTable: text(root['PrimaryTable']),
    query: text(root['Query']),
    contextType: text(root['ContextType']),
    contextString: text(root['ContextString']),
    operation: text(root['Operation']),
    enabled: !isNo(root['Enabled']),
    constrainedTable: isYes(root['ConstrainedTable']),
    constrained,
  };
}
