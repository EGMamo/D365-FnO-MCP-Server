import vm from 'node:vm';
import { loadObjectXml } from '../indexer/sourceFiles.js';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Database } from '../indexer/db.js';
import * as dbUtils from '../indexer/db.js';
import {
  BP_ATTRIBUTION, BP_RULES, checkXppMethods, extensionTarget, OPT_IN_RULES, severityAtLeast, type BpFinding, type BpSeverity,
} from '../xpp/bestPractices.js';
import { FIELD_ACCESS_ATTRIBUTION, findFieldAccess, type FieldAccess } from '../xpp/fieldAccess.js';
import {
  extractFormMethodSources, extractMethodSources, maskXpp, splitClassSource, type XppMethodOwner, type XppMethodSource, type XppOwnedMethodSource,
} from '../xpp/scanner.js';
import { READ_ONLY_TOOL } from './annotations.js';
import { selectWheres, whereNotIndexedFindings, type TableIndexInfo } from '../xpp/whereNotIndexed.js';
import { parseAxTableKeys } from '../indexer/parser.js';
import { fail, ok, type ToolResult } from './generators.js';
import { prepareCached } from '../indexer/db.js';
import { jsonText } from './result.js';
import { usageSourceNames } from '../indexer/xrefUsage.js';
import { findInheritedMethod, verifyNameRefs, verifyXppNames } from './verifyNames.js';
import { closestMemberNames } from '../indexer/memberHints.js';
import { ELEMENT_TYPES, NAME_PATTERN, NAME_REF_KINDS } from '../xpp/nameRefs.js';
import { methodsWithSource, methodSourceCapability, firstObjectsWithSource, storedOwnedMethods, storedPlainMethods, storedPlainMethodsByIds } from '../indexer/methodSource.js';

/** Reference kinds that name an element alone, without a member. */
const MEMBERLESS_KINDS: ReadonlySet<string> = new Set(['type', 'new', 'element']);

/** AOT element types that carry X++ method source, in the order a lookup without a type tries them. */
export const CODE_TYPES = ['Class', 'Table', 'Form', 'DataEntity', 'View', 'Map', 'Query'] as const;
const MAX_INLINE_SOURCE = 500_000;

interface CodeObject {
  id: number | bigint;
  type: string;
  name: string;
  raw_xml: string | null;
  file_path: string;
}

/**
 * The indexed element with code named `name`. A given type is tried first; when nothing of that type
 * has the name, the other types with code are tried, and `note` says which type the element really is
 * (an agent guessing Map for a table, or Table for a map, still gets the source).
 */
function findCodeObject(db: Database, name: string, type?: string): (CodeObject & { note?: string }) | null {
  const types = type ? [type, ...CODE_TYPES.filter((t) => t !== type)] : [...CODE_TYPES];
  for (const t of types) {
    const row = dbUtils.getObjectHeader(db, name, t);
    if (!row) continue;
    return type && row.type !== type ? { ...row, note: `${row.name} is a ${row.type}, not a ${type}; showing the ${row.type}.` } : row;
  }
  return null;
}

const lowerMethodNames = (db: Database, name: string, type: string): Set<string> | null => {
  const obj = dbUtils.getObjectByName(db, name, type);
  return obj ? new Set<string>(obj.methods.map((m: { name: string }) => String(m.name).toLowerCase())) : null;
};

/**
 * Whitespace-only tidy of method source taken from element XML, so an agent is not sent the XML's padding:
 * CRLF becomes LF, trailing spaces go, the indentation every line shares is removed (relative indentation
 * stays), blank lines at either end are dropped and runs of blank lines become one. Code is unchanged.
 */
export function compactSource(source: string): string {
  const lines = source.replace(/\r\n?/g, '\n').split('\n').map((line) => line.trimEnd());
  while (lines.length && lines[0] === '') lines.shift();
  while (lines.length && lines.at(-1) === '') lines.pop();
  let indent: string | null = null;
  for (const line of lines) {
    if (line === '') continue;
    const lead = /^[ \t]*/.exec(line)![0];
    if (indent === null) indent = lead;
    else {
      let i = 0;
      while (i < indent.length && i < lead.length && indent[i] === lead[i]) i++;
      indent = indent.slice(0, i);
    }
    if (indent === '') break;
  }
  const cut = indent?.length ?? 0;
  const out: string[] = [];
  for (const line of lines) {
    if (line === '' && out.at(-1) === '') continue;
    out.push(line.slice(cut));
  }
  return out.join('\n');
}

function sizeList<T>(items: T[]): { items: T[]; truncated: boolean } {
  return items.length <= 100 ? { items, truncated: false } : { items: items.slice(0, 20), truncated: true };
}

export interface BestPracticeArgs {
  objectName?: string;
  objectType?: string;
  source?: string;
  rules?: string[];
  minSeverity?: BpSeverity;
  methods?: string[];
}

/** Temporary tables hold few rows per session and parameter tables one per company: a scan costs nothing there. */
const SKIPPED_TABLE_TYPES = new Set(['tempdb', 'inmemory']);

/** The opt-in WhereNotIndexed rule: reads the index keys of every table the methods' selects filter. */
async function whereNotIndexed(db: Database, methods: XppMethodSource[], notes: string[]): Promise<BpFinding[]> {
  const wheres = selectWheres(methods);
  const tables = new Map<string, TableIndexInfo>();
  const missing = new Set<string>();
  for (const name of new Set(wheres.map((w) => w.table))) {
    const row = dbUtils.getObjectHeader(db, name, 'Table');
    if (!row) {
      missing.add(name);
      continue;
    }
    const xml = await loadObjectXml(row);
    if (!xml) {
      missing.add(name);
      continue;
    }
    const keys = parseAxTableKeys(xml);
    const skipReason = SKIPPED_TABLE_TYPES.has(keys.tableType.toLowerCase())
      ? `${keys.tableType} table`
      : keys.tableGroup.toLowerCase() === 'parameter'
        ? 'parameter table'
        : undefined;
    tables.set(name.toLowerCase(), { indexes: keys.indexes.filter((i) => i.enabled).map((i) => i.fields), skipReason });
  }
  if (missing.size > 0) {
    notes.push(`WhereNotIndexed skipped selects on ${[...missing].sort().join(', ')}: not indexed as tables or their XML is unavailable.`);
  }
  return whereNotIndexedFindings(wheres, tables);
}

export async function checkBestPractices(db: Database, args: BestPracticeArgs): Promise<ToolResult> {
  const notes: string[] = [
    'Heuristic checks over comment/string-masked X++ source; they approximate, not replace, the compiler best-practice checks (xppbp).',
  ];
  let methods: XppMethodSource[];
  let target: Record<string, unknown>;
  let wrappedMethods: Set<string> | undefined;

  if (args.source !== undefined) {
    if (args.source.length > MAX_INLINE_SOURCE) return fail(`source exceeds ${MAX_INLINE_SOURCE} characters; check an indexed object instead.`);
    const isXml = args.source.trimStart().startsWith('<');
    // A whole class pasted as text is checked like an indexed one: its declaration, then each method by name.
    methods = isXml ? extractMethodSources(args.source) : (splitClassSource(args.source) ?? [{ name: '(source)', source: args.source }]);
    if (isXml && methods.length === 0) return fail('No X++ methods (<Method><Source>) or declaration found in the XML.');
    target = { source: isXml ? 'inline AOT XML' : 'inline X++' };
  } else if (args.objectName) {
    const obj = findCodeObject(db, args.objectName, args.objectType);
    if (!obj) return fail(`${args.objectType ?? 'Object'} ${args.objectName} not found in the index (types with code: ${CODE_TYPES.join(', ')}).`);
    const stored = storedPlainMethods(db, obj.id);
    if (stored) {
      methods = stored;
    } else {
      const xml = await loadObjectXml(obj);
      if (!xml) return fail(`Source of ${obj.type} ${obj.name} is unavailable: raw XML was not stored and ${obj.file_path} is not readable.`);
      methods = extractMethodSources(xml);
    }
    target = { type: obj.type, name: obj.name, ...(obj.note ? { note: obj.note } : {}) };
  } else {
    return fail('Provide objectName (an indexed class, table, form, data entity, view, map or query) or source (X++ or AOT XML).');
  }

  const decl = methods.find((m) => m.name === 'classDeclaration');
  const ext = decl ? extensionTarget(decl.source) : null;
  if (ext) {
    wrappedMethods = lowerMethodNames(db, ext.name, ext.type) ?? undefined;
    target.extensionOf = ext;
    if (!wrappedMethods) notes.push(`${ext.type} ${ext.name} is not indexed, so Chain of Command next() calls were not checked.`);
  }
  if (args.methods?.length) {
    const wanted = new Set(args.methods.map((m) => m.toLowerCase()));
    methods = methods.filter((m) => wanted.has(m.name.toLowerCase()) || m.name === 'classDeclaration');
  }

  const optIn = (args.rules ?? []).map((r) => r.toLowerCase()).filter((r) => OPT_IN_RULES.has(r));
  const extra = optIn.includes('wherenotindexed') ? await whereNotIndexed(db, methods, notes) : [];
  const all = [...checkXppMethods(methods, { wrappedMethods, rules: args.rules }), ...extra]
    .filter((f) => severityAtLeast(f.severity, args.minSeverity ?? 'Info'));
  const summary = { Error: 0, Warning: 0, Info: 0 } as Record<BpSeverity, number>;
  const byRule: Record<string, number> = {};
  for (const f of all) {
    summary[f.severity]++;
    byRule[f.rule] = (byRule[f.rule] ?? 0) + 1;
  }
  const { items, truncated } = sizeList<BpFinding>(all);
  if (truncated) notes.push(`Showing the first 20 of ${all.length} findings (errors first); filter with rules, methods or minSeverity.`);

  const result: Record<string, unknown> = {
    target,
    methodsChecked: methods.filter((m) => m.name !== 'classDeclaration').length,
    summary,
    byRule,
    findings: items,
    notes,
    attribution: BP_ATTRIBUTION,
  };
  return ok(jsonText(result));
}

export interface FieldAccessArgs {
  table: string;
  field: string;
  access?: 'Read' | 'Write';
  objectType?: string;
  maxObjects?: number;
}

export async function fieldAccessReport(db: Database, args: FieldAccessArgs): Promise<ToolResult> {
  const tableObj = dbUtils.getObjectByName(db, args.table, 'Table');
  const notes: string[] = [
    'Static text heuristic: buffers are resolved from local/member declarations; aliasing, macros, Common/generic buffers and dynamic field access (fieldId2Name, DictField) are not followed.',
  ];
  if (!tableObj) notes.push(`Table ${args.table} is not indexed; scanning by name only.`);
  const fieldIndexed = tableObj ? tableObj.fields.some((f: { name: string }) => f.name.toLowerCase() === args.field.toLowerCase()) : false;
  if (tableObj && !fieldIndexed) notes.push(`${args.field} is not a field of ${args.table} in the index (it may come from a table extension).`);

  // With the method source index (src/indexer/methodSource.ts) the candidates are the objects whose method source
  // mentions the field; without it (older bundles), the objects whose element XML does.
  const fromRows = methodSourceCapability(db).rows;
  const hasRaw = fromRows || prepareCached(db, 'SELECT 1 FROM ax_objects WHERE raw_xml IS NOT NULL LIMIT 1').get();
  if (!hasRaw) return fail('The index was built without raw XML (D365_INDEX_STORE_RAW_XML=false), so source cannot be searched. Rebuild with raw XML stored.');

  const maxObjects = args.maxObjects ?? 200;
  const types = args.objectType ? [args.objectType] : [...CODE_TYPES];
  const like = `%${args.field.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const sources = usageSourceNames(db, args.table);
  const narrowed = sources.length > 0;
  const allowed = narrowed ? new Set([...sources, args.table].map((name) => name.toLowerCase())) : null;
  let candidates: { id?: number | bigint; type: string; name: string; methodIds?: (number | bigint)[] }[];
  let truncated: boolean;
  /** How many objects mention the field; a lower bound when the search stopped at the cap. */
  let mentioned: string;
  if (fromRows) {
    // One past the cap tells whether there are more, without reading the source of every other object.
    const found = firstObjectsWithSource(db, args.field, types, { limit: maxObjects + 1, ...(allowed ? { names: [...allowed] } : {}) });
    truncated = found.length > maxObjects;
    mentioned = truncated ? `More than ${maxObjects}` : String(found.length);
    candidates = found.slice(0, maxObjects).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.type < b.type ? -1 : a.type > b.type ? 1 : 0));
  } else {
    // Names only: a short field name matches most of the index, and loading every
    // candidate's XML at once would hold gigabytes in memory before truncation.
    let named = prepareCached(db, `SELECT type, name FROM ax_objects
      WHERE type IN (${types.map(() => '?').join(',')}) AND raw_xml LIKE ? ESCAPE '\\' ORDER BY name`)
      .all(...types, like) as unknown as { type: string; name: string }[];
    if (allowed) named = named.filter((c) => allowed.has(c.name.toLowerCase()));
    truncated = named.length > maxObjects;
    mentioned = String(named.length);
    candidates = named.slice(0, maxObjects);
  }
  if (truncated) {
    notes.push(`${mentioned} objects mention "${args.field}"; scanned the first ${maxObjects}${fromRows ? ' found' : ' by name'}. Raise maxObjects or filter objectType${narrowed ? '' : ', or import the XRef snapshot (index-xref) to narrow candidates'}.`);
  }

  const fieldWord = args.field.toLowerCase();
  const accesses: (FieldAccess & { objectType: string; object: string })[] = [];
  const objectId = prepareCached(db, 'SELECT id FROM ax_objects WHERE type = ? AND name = ?');
  const rawXml = prepareCached(db, 'SELECT raw_xml FROM ax_objects WHERE type = ? AND name = ?');
  for (const obj of candidates) {
    const id = obj.id ?? (objectId.get(obj.type, obj.name) as { id: number } | undefined)?.id;
    // With the rows that can hold the field known, only they and the declaration are read.
    const stored = id === undefined ? null : obj.methodIds ? storedPlainMethodsByIds(db, id, obj.methodIds) : storedPlainMethods(db, id);
    const methods = stored ?? extractMethodSources((rawXml.get(obj.type, obj.name) as { raw_xml: string | null } | undefined)?.raw_xml ?? '');
    const decl = methods.find((m) => m.name === 'classDeclaration');
    const ext = decl ? extensionTarget(decl.source) : null;
    const thisIsTable = (obj.type === 'Table' && obj.name.toLowerCase() === args.table.toLowerCase()) ||
      (ext?.type === 'Table' && ext.name.toLowerCase() === args.table.toLowerCase());
    const declaration = decl ? maskXpp(decl.source).code : undefined;
    for (const method of methods) {
      if (method.name === 'classDeclaration') continue;
      // Every access names the field, so a method without the word has none: most methods of a candidate, and
      // masking and scanning each was most of a scan of 2,000 objects.
      if (!method.source.toLowerCase().includes(fieldWord)) continue;
      for (const a of findFieldAccess(method, { table: args.table, field: args.field, thisIsTable, declaration })) {
        if (!args.access || a.access === args.access) accesses.push({ objectType: obj.type, object: obj.name, ...a });
      }
    }
  }

  const writes = accesses.filter((a) => a.access === 'Write');
  const reads = accesses.filter((a) => a.access === 'Read');
  const perMethod = new Map<string, { objectType: string; object: string; method: string; reads: number; writes: number }>();
  for (const a of accesses) {
    const key = `${a.objectType}|${a.object}|${a.method}`;
    const row = perMethod.get(key) ?? { objectType: a.objectType, object: a.object, method: a.method, reads: 0, writes: 0 };
    if (a.access === 'Write') row.writes++; else row.reads++;
    perMethod.set(key, row);
  }
  const shown = accesses.length <= 100 ? accesses : [...writes.slice(0, 50), ...reads.slice(0, 20)];
  if (accesses.length > 100) notes.push(`Showing up to 50 writes and 20 reads of ${accesses.length} accesses; see byMethod for the full distribution.`);

  return ok(jsonText({
    table: args.table,
    field: args.field,
    fieldIndexed,
    scannedObjects: candidates.length,
    narrowedByUsageSnapshot: narrowed,
    summary: { writes: writes.length, reads: reads.length, methods: perMethod.size },
    byMethod: [...perMethod.values()].sort((a, b) => b.writes - a.writes || b.reads - a.reads).slice(0, 50),
    accesses: shown,
    notes,
    attribution: FIELD_ACCESS_ATTRIBUTION,
  }));
}

export interface MethodSourceArgs {
  /** Required unless `methods` is given. */
  objectName?: string;
  objectType?: string;
  /** Omit to list the element's methods. On forms, "Owner.method" (e.g. "CustTable.init") picks one owner. */
  methodName?: string;
  /** Forms only: "form", or the data source, "DataSource.Field" or control that owns the method. */
  owner?: string;
  maxChars?: number;
  /** Set by the tool itself when the method is read from a base type or an extension class: the note that says so. */
  inheritedFrom?: string;
  /** Several methods in one call, each "Object.method"; the other arguments but maxChars are then ignored. */
  methods?: string[];
}

/** Element types whose methods a base type can declare. */
const INHERITING_TYPES: ReadonlySet<string> = new Set(['Class', 'Table']);
const MAX_LISTED_METHODS = 300;
/** A miss lists every method of an element with this many or fewer; a longer list is cut to the closest names. */
const SHORT_METHOD_LIST = 30;
/** Methods one get_method_source call may ask for. */
export const MAX_BATCH_METHODS = 12;
const DEFAULT_SOURCE_CHARS = 60_000;

/** One entry of `methods`: the element before the first dot, the method (on a form "<owner>.<method>") after it. */
export function splitMethodRef(ref: string): { objectName: string; methodName?: string } {
  const text = ref.trim().replace(/::/g, '.').replace(/\(\)$/, '');
  const dot = text.indexOf('.');
  return dot <= 0 || dot === text.length - 1 ? { objectName: dot > 0 ? text.slice(0, dot) : text } : { objectName: text.slice(0, dot), methodName: text.slice(dot + 1) };
}

/** Source characters in a single-method answer, to share `maxChars` between the entries of a batch. */
function sourceChars(result: ToolResult): number {
  try {
    const parsed = JSON.parse(result.content[0]?.text ?? '') as { sources?: { source?: string }[] };
    return (parsed.sources ?? []).reduce((sum, entry) => sum + (entry.source?.length ?? 0), 0);
  } catch {
    return 0;
  }
}

/**
 * The answer to a call with `methods`: one entry per request, in order. An entry is the single-method answer, or
 * `{ request, error }` when that method could not be returned; a miss never fails the others. Content items after the
 * first of any answer (a gateway's warnings) are kept after the combined item.
 */
export function combineMethodSources(answers: { request: string; result: ToolResult }[]): ToolResult {
  const extras: ToolResult['content'] = [];
  const results = answers.map(({ request, result }) => {
    extras.push(...result.content.slice(1).filter((item) => !extras.some((kept) => kept.text === item.text)));
    const text = result.content[0]?.text ?? '';
    if (result.isError) return { request, error: text };
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return { request, error: text };
    }
  });
  return { content: [{ type: 'text', text: jsonText({ results }) }, ...extras] };
}

/**
 * Runs the entries of `methods` one after the other through `one` (the single-method call), sharing `maxChars`.
 * The gateway passes its own routed call, so each entry is answered by the index that owns its element.
 */
export async function batchMethodSources(
  methods: readonly string[],
  maxChars: number | undefined,
  one: (args: MethodSourceArgs) => Promise<ToolResult>
): Promise<ToolResult> {
  let room = maxChars ?? DEFAULT_SOURCE_CHARS;
  const answers: { request: string; result: ToolResult }[] = [];
  for (const request of [...new Set(methods)]) {
    const result = await one({ ...splitMethodRef(request), maxChars: Math.max(500, room) });
    room -= sourceChars(result);
    answers.push({ request, result });
  }
  return combineMethodSources(answers);
}

function ownerLabel(owner: XppMethodOwner): string {
  if (owner.kind === 'form') return 'form';
  const kind = owner.kind === 'dataSourceField' ? 'dataSource field' : owner.kind;
  return `${kind} ${owner.name}${owner.controlType ? ` (${owner.controlType})` : ''}`;
}

/** Method names grouped by owner: "form" first, then data sources, fields and controls in file order. */
function groupByOwner(methods: XppOwnedMethodSource[]): Record<string, string[]> {
  const groups: Record<string, string[]> = {};
  let listed = 0;
  for (const m of [...methods.filter((x) => x.owner.kind === 'form'), ...methods.filter((x) => x.owner.kind !== 'form')]) {
    if (listed++ >= MAX_LISTED_METHODS) break;
    (groups[ownerLabel(m.owner)] ??= []).push(m.name);
  }
  return groups;
}

function ownerMatches(owner: XppMethodOwner, wanted: string): boolean {
  const w = wanted.toLowerCase();
  if (owner.kind === 'form') return w === 'form' || w === 'element' || w === 'formrun';
  return owner.name?.toLowerCase() === w;
}

/**
 * Returns the X++ source of one method (or "classDeclaration") of an indexed class, table, form or
 * data entity, read from the stored element XML. Name matching ignores case. Without methodName,
 * or when the method is not found, the result lists the methods the element has; form methods are
 * grouped by owner (form, data source, data source field, control) because names such as init,
 * active or selectionChanged repeat across owners.
 */
export async function getMethodSource(db: Database, args: MethodSourceArgs): Promise<ToolResult> {
  if (args.methods?.length) return batchMethodSources(args.methods, args.maxChars, (one) => getMethodSource(db, one));
  if (!args.objectName) return fail('Give objectName, or methods with "Object.method" entries.');
  const obj = findCodeObject(db, args.objectName, args.objectType);
  if (!obj) {
    return fail(dbUtils.notFoundMessage(db, args.objectType ?? 'Object', args.objectName, args.objectType ?? 'Class') +
      ` (types with code: ${CODE_TYPES.join(', ')}).`);
  }
  const isForm = obj.type === 'Form';
  const asOwned = (methods: XppMethodSource[]): XppOwnedMethodSource[] =>
    methods.map((m) => ({ ...m, owner: { kind: 'form' as const }, qualifiedName: m.name }));
  let listed = isForm ? storedOwnedMethods(db, obj.id) : (() => {
    const plain = storedPlainMethods(db, obj.id);
    return plain && asOwned(plain);
  })();
  if (!listed) {
    const xml = await loadObjectXml(obj);
    if (!xml) return fail(`Source of ${obj.type} ${obj.name} is unavailable: raw XML was not stored and ${obj.file_path} is not readable.`);
    listed = isForm ? extractFormMethodSources(xml) : asOwned(extractMethodSources(xml));
  }
  const all: XppOwnedMethodSource[] = listed.map((m) => ({ ...m, source: compactSource(m.source) }));
  const object = { type: obj.type, name: obj.name };
  const typeNote = obj.note ? { typeNote: obj.note } : {};

  if (!args.methodName) {
    if (isForm) {
      return ok(jsonText({
        object,
        ...typeNote,
        methodCount: all.length,
        methodsByOwner: groupByOwner(all),
        truncated: all.length > MAX_LISTED_METHODS,
        hint: 'Fetch one with methodName "<method>" for a form-level method or "<owner>.<method>" (e.g. a data source or control name), or pass owner.',
      }));
    }
    const names = all.map((m) => m.name);
    return ok(jsonText({ object, ...typeNote, methodCount: names.length, methods: names.slice(0, MAX_LISTED_METHODS), truncated: names.length > MAX_LISTED_METHODS }));
  }

  let methodName = args.methodName;
  let owner = args.owner;
  if (isForm && !owner && methodName.includes('.')) {
    const dot = methodName.lastIndexOf('.');
    owner = methodName.slice(0, dot);
    methodName = methodName.slice(dot + 1);
  }
  const wanted = methodName.toLowerCase();
  const matches = all.filter((m) => m.name.toLowerCase() === wanted && (!isForm || !owner || ownerMatches(m.owner, owner)));
  if (matches.length === 0) {
    const where = owner && isForm ? ` on ${owner}` : '';
    if (isForm) {
      const groups = Object.entries(groupByOwner(all)).map(([label, names]) => `${label}: ${names.join(', ')}`);
      return fail([
        `${obj.note ? `${obj.note} ` : ''}Method ${methodName}${where} was not found in ${obj.type} ${obj.name}.`,
        groups.length ? `Methods by owner — ${groups.join('; ')}${all.length > MAX_LISTED_METHODS ? '; ...' : ''}.` : 'No method source is present in this element.',
        'Call get_method_source without methodName to list methods; use "<owner>.<method>" to pick a data source or control method.',
      ]);
    }
    // Not declared here: a base type or an extension class may declare it, and its source is what the caller is after.
    const searchesBases = !args.inheritedFrom && INHERITING_TYPES.has(obj.type);
    const inherited = searchesBases ? findInheritedMethod(db, obj.name, obj.type, methodName) : null;
    if (inherited?.found) {
      const { declaredIn, declaredInType, via } = inherited.found;
      const how = via === 'base' ? `it inherits it from ${declaredIn}` : `the extension class ${declaredIn} adds it`;
      return getMethodSource(db, {
        objectName: declaredIn,
        objectType: declaredInType,
        methodName,
        maxChars: args.maxChars,
        inheritedFrom: `${obj.name} does not declare ${methodName}; ${how}.`,
      });
    }
    const names = all.map((m) => m.name);
    const closest = closestMemberNames(names, methodName);
    // Only a class or a table has its base types read, and only as far as this index holds them.
    const searched = inherited ? `${obj.type} ${obj.name} or the base types in this index` : `${obj.type} ${obj.name}`;
    return fail([
      `${obj.note ? `${obj.note} ` : ''}Method ${methodName} was not found in ${searched}.`,
      ...(inherited?.unindexedBase
        ? [`${obj.name} inherits from ${inherited.unindexedBase}, which is not in this index, so an inherited method cannot be ruled out; ask for ${inherited.unindexedBase}.${methodName}.`]
        : []),
      ...(inherited?.kernel ? [`${methodName} is a kernel method every ${obj.type === 'Class' ? 'class' : 'table buffer'} has; it has no X++ source.`] : []),
      names.length === 0
        ? 'No method source is present in this element.'
        : names.length <= SHORT_METHOD_LIST
          ? `Methods with source: ${names.join(', ')}.`
          : closest.length
            ? `Closest of its ${names.length} methods: ${closest.join(', ')}.`
            : `It has ${names.length} methods, none with a similar name.`,
      'Call get_method_source without methodName to list all methods.',
    ]);
  }
  const maxChars = args.maxChars ?? DEFAULT_SOURCE_CHARS;
  let used = 0;
  let truncated = false;
  const sources = matches.map((m) => {
    const room = Math.max(0, maxChars - used);
    const cut = m.source.length > room;
    if (cut) truncated = true;
    used += Math.min(m.source.length, room);
    const body = cut ? m.source.slice(0, room) : m.source;
    return isForm
      ? { method: m.name, owner: ownerLabel(m.owner), qualifiedName: m.qualifiedName, source: body, totalChars: m.source.length, truncated: cut }
      : { method: m.name, source: body, totalChars: m.source.length, truncated: cut };
  });
  const result: Record<string, unknown> = { object, ...typeNote, sources, truncated };
  if (args.inheritedFrom) result.note = args.inheritedFrom;
  if (isForm && matches.length > 1) {
    result.note = `${matches.length} owners define ${methodName}: ${matches.map((m) => m.qualifiedName).join(', ')}. Use "<owner>.<method>" to fetch only one.`;
  }
  return ok(jsonText(result));
}

export interface CodeSearchArgs {
  query: string;
  regex?: boolean;
  objectType?: (typeof CODE_TYPES)[number];
  objectName?: string;
  limit?: number;
}

/** One line of method source that matched search_code. */
export interface CodeSearchMatch {
  object: string;
  type: string;
  /** The method; on forms "<owner>.<method>" for a data source, field or control method. */
  method: string;
  /** 1-based line inside the method source. */
  line: number;
  /** 1-based line of the element XML file, when it could be placed. */
  fileLine?: number;
  excerpt: string;
}

/** Methods read per search: enough for a page of matches, bounded so a common word cannot read the whole SDK. */
const CODE_SEARCH_METHOD_CAP = 2000;
/** Objects whose XML an older index (no method source rows) is scanned in. */
const CODE_SEARCH_XML_OBJECT_CAP = 200;
const EXCERPT_CHARS = 200;
const REGEX_LINE_CHARS = 2000;
/**
 * How long the lines of one search may be matched against a caller's regex. A pattern with nested quantifiers
 * can backtrack for minutes on one short line, and tools run on the thread that serves every caller.
 */
const REGEX_BUDGET_MS = 2000;
const REGEX_TOO_SLOW =
  'The regex took too long to match and was stopped. Nested or overlapping repeats such as (\\s+)+ or (a|a)* backtrack without end: ' +
  'simplify the pattern, or search for a literal part of it with regex=false.';
const regexSandbox = vm.createContext(Object.create(null) as object);

/**
 * Runs `work` and stops it after `budgetMs`: V8 can interrupt a regex in the middle of its backtracking, which a
 * timer on this thread cannot. Returns null when the time ran out.
 */
export function withinRegexBudget<T>(work: () => T, budgetMs: number = REGEX_BUDGET_MS): { value: T } | null {
  const sandbox = regexSandbox as { work?: () => T };
  sandbox.work = work;
  try {
    return { value: vm.runInContext('work()', regexSandbox, { timeout: budgetMs }) as T };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return null;
    throw error;
  } finally {
    delete sandbox.work;
  }
}

const asciiLower = (text: string): string => text.replace(/[A-Z]/g, (c) => c.toLowerCase());

/**
 * The longest run of literal characters a regex requires (outside groups, classes and optional parts), used to
 * find candidate methods through the index; null when the regex has a top-level alternation (no literal is
 * required). Escaped punctuation counts as literal; \w, \d and the like end a run.
 */
export function requiredLiteral(pattern: string): string | null {
  let best = '';
  let run = '';
  let depth = 0;
  const end = () => {
    if (run.length > best.length) best = run;
    run = '';
  };
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\') {
      const next = pattern[i + 1] ?? '';
      i++;
      if (depth === 0 && /[^A-Za-z0-9]/.test(next)) run += next;
      else end();
      continue;
    }
    if (c === '[') {
      end();
      while (i < pattern.length && pattern[i] !== ']') i += pattern[i] === '\\' ? 2 : 1;
      continue;
    }
    if (c === '(') {
      end();
      depth++;
      continue;
    }
    if (c === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (c === '|') {
      if (depth === 0) return null;
      continue;
    }
    if (depth > 0) continue;
    if (c === '?' || c === '*' || c === '{') {
      // The character before is optional (or repeated a variable number of times, possibly zero).
      run = run.slice(0, -1);
      end();
      if (c === '{') while (i < pattern.length && pattern[i] !== '}') i++;
      continue;
    }
    if (c === '+') {
      end();
      continue;
    }
    if ('.^$'.includes(c)) {
      end();
      continue;
    }
    run += c;
  }
  end();
  return best;
}

interface CandidateMethod {
  object: string;
  type: string;
  method: string;
  source: string;
  line: number;
}

/**
 * search_code: lines of indexed X++ method source that contain a text (case-insensitive, like LIKE) or match a
 * regex. Methods come from the method source index (src/indexer/methodSource.ts); an older index is scanned
 * through the element XML of at most CODE_SEARCH_XML_OBJECT_CAP objects.
 */
export async function searchCode(db: Database, args: CodeSearchArgs): Promise<ToolResult> {
  const limit = args.limit ?? 50;
  const types = args.objectType ? [args.objectType] : [...CODE_TYPES];
  const notes: string[] = [];
  let test: (line: string) => boolean;
  let literal: string;
  if (args.regex) {
    let re: RegExp;
    try {
      re = new RegExp(args.query, 'i');
    } catch (error) {
      return fail(`Invalid regex: ${error instanceof Error ? error.message : String(error)}`);
    }
    const required = requiredLiteral(args.query);
    if (required === null || required.length < 3) {
      return fail('A regex needs 3 or more literal characters that every match contains (outside groups, classes and alternatives), e.g. "CustTable::find\\(", so the index can narrow the search. Split an alternation into separate searches.');
    }
    literal = required;
    test = (line) => re.test(line.length > REGEX_LINE_CHARS ? line.slice(0, REGEX_LINE_CHARS) : line);
  } else {
    literal = args.query;
    const wanted = asciiLower(args.query);
    test = (line) => asciiLower(line).includes(wanted);
  }

  const candidates: CandidateMethod[] = [];
  let cappedMethods = false;
  if (methodSourceCapability(db).rows) {
    const rows = methodsWithSource(db, literal, { types, objectName: args.objectName, limit: CODE_SEARCH_METHOD_CAP + 1 });
    cappedMethods = rows.length > CODE_SEARCH_METHOD_CAP;
    for (const r of rows.slice(0, CODE_SEARCH_METHOD_CAP)) {
      const method = r.owner_kind && r.owner_kind !== 'form' ? `${r.owner_name}.${r.method_name}` : r.method_name;
      candidates.push({ object: r.name, type: r.type, method, source: r.source, line: r.line_offset });
    }
  } else {
    notes.push('This index has no method source rows (built before Wave 3), so element XML was scanned instead, for at most 200 objects.');
    const objects = prepareCached(db, `SELECT id, type, name, raw_xml, file_path FROM ax_objects
        WHERE type IN (${types.map(() => '?').join(', ')}) AND raw_xml LIKE ? ESCAPE '\\' ${args.objectName ? 'AND name = ? COLLATE NOCASE' : ''}
        ORDER BY name, type LIMIT ?`)
      .all(...types, dbUtils.likeContains(literal), ...(args.objectName ? [args.objectName] : []), CODE_SEARCH_XML_OBJECT_CAP + 1) as unknown as CodeObject[];
    cappedMethods = objects.length > CODE_SEARCH_XML_OBJECT_CAP;
    const needle = asciiLower(literal);
    for (const obj of objects.slice(0, CODE_SEARCH_XML_OBJECT_CAP)) {
      const xml = await loadObjectXml(obj);
      if (!xml) continue;
      const methods: XppOwnedMethodSource[] = obj.type === 'Form'
        ? extractFormMethodSources(xml)
        : extractMethodSources(xml).map((m) => ({ ...m, owner: { kind: 'form' as const }, qualifiedName: m.name }));
      for (const m of methods) {
        if (asciiLower(m.source).includes(needle)) candidates.push({ object: obj.name, type: obj.type, method: m.qualifiedName, source: m.source, line: 0 });
      }
    }
  }

  const matches: CodeSearchMatch[] = [];
  let truncated = cappedMethods;
  let methodsMatched = 0;
  const scan = (): void => {
  outer: for (const c of candidates) {
    const lines = c.source.replace(/\r\n?/g, '\n').split('\n');
    let hit = false;
    for (let i = 0; i < lines.length; i++) {
      if (!test(lines[i])) continue;
      if (matches.length >= limit) {
        truncated = true;
        break outer;
      }
      hit = true;
      const text = lines[i].trim();
      matches.push({
        object: c.object,
        type: c.type,
        method: c.method,
        line: i + 1,
        ...(c.line > 0 ? { fileLine: c.line + i } : {}),
        excerpt: text.length > EXCERPT_CHARS ? `${text.slice(0, EXCERPT_CHARS)}…` : text,
      });
    }
    if (hit) methodsMatched++;
  }
  };
  if (!args.regex) scan();
  else if (withinRegexBudget(scan) === null) return fail(REGEX_TOO_SLOW);
  if (truncated) notes.push(`More matches exist than shown; narrow with objectType, objectName or a longer query (limit ${limit}).`);
  if (matches.length === 0 && candidates.length > 0 && !args.regex) notes.push('The text only occurs across line breaks; search for a part of one line.');

  return ok(jsonText({
    query: args.query,
    regex: args.regex ?? false,
    matches,
    methodsMatched,
    truncated,
    notes,
  }));
}

export function registerCodeQualityTools(server: McpServer, db: Database): void {
  server.registerTool(
    'check_xpp_best_practices',
    {
      description: 'Static best-practice review of X++ code: an indexed class, table, form, data entity, view, map or query, or pasted X++/AOT XML. ' +
        '17 rules adapted from Dynamics365FO-AppChecker (MIT): tts balance, next calls, direct SQL, queries and writes in loops and more (see rules). ' +
        'Reports rule, severity, method and line. Heuristic, runs now on the code; to read the code itself use get_method_source.',
      inputSchema: z.object({
        objectName: z.string().min(1).optional().describe('Indexed element name.'),
        objectType: z.enum(CODE_TYPES).optional().describe(`Element type (default: first match of ${CODE_TYPES.join(', ')}). A wrong type falls back to the type the element has.`),
        source: z.string().optional().describe('Pasted X++ code or AOT element XML instead of an indexed object.'),
        rules: z.array(z.string()).max(20).optional().describe(`Only these rule monikers: ${BP_RULES.map((r) => r.moniker).join(', ')}. WhereNotIndexed runs only when named here (it reads table indexes and is noisier).`),
        minSeverity: z.enum(['Error', 'Warning', 'Info']).optional().describe('Lowest severity to report (default Info).'),
        methods: z.array(z.string()).max(50).optional().describe('Only these methods.'),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async (args) => checkBestPractices(db, args)
  );

  server.registerTool(
    'verify_xpp_names',
    {
      description: 'Check draft X++ before showing it: lists types, Class::method, Enum::Value, fields and methods not in the index, ' +
        'with the closest real names.',
      inputSchema: z.object({
        source: z.string().min(1).max(200_000).optional().describe('X++ code: methods or a whole class.'),
        references: z
          .array(
            z
              .object({
                kind: z.enum(NAME_REF_KINDS),
                owner: z.string().min(1).max(200).regex(NAME_PATTERN, 'owner must be one identifier'),
                member: z.string().min(1).max(200).regex(NAME_PATTERN, 'member must be one identifier').optional(),
                elementType: z.enum(ELEMENT_TYPES).optional(),
                self: z.string().min(1).max(200).regex(NAME_PATTERN, 'self must be one identifier').optional().describe('For this.member(): the class the call is written in.'),
              })
              .refine((ref) => MEMBERLESS_KINDS.has(ref.kind) === (ref.member === undefined), {
                message: 'member is required for method, staticMethod, field and enumValue, and not allowed otherwise',
                path: ['member'],
              })
              .refine((ref) => ref.kind !== 'element' || ref.elementType !== undefined, {
                message: 'elementType is required for kind element',
                path: ['elementType'],
              })
          )
          .min(1)
          .max(500)
          .optional()
          .describe('Names instead of source, e.g. {kind:"method", owner:"SalesTable", member:"insert"}.'),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ source, references }) => {
      if ((source === undefined) === (references === undefined)) {
        return { content: [{ type: 'text' as const, text: 'Pass either source or references.' }], isError: true };
      }
      const result = source !== undefined ? verifyXppNames(db, source) : verifyNameRefs(db, references!);
      return { content: [{ type: 'text' as const, text: jsonText(result) }] };
    }
  );

  server.registerTool(
    'get_method_source',
    {
      description: 'Return the X++ source of methods (or "classDeclaration") of an indexed class, table, form, data entity, view, map or query. ' +
        'Read several in one call with methods ["SalesTable.insert", "SalesLine.initFromSalesTable"]; an inherited method comes from its base type. ' +
        'Omit methodName to list the element\'s methods. Form methods are grouped by owner; name one "<owner>.<method>" or pass owner. ' +
        'Finding code by text: search_code; field reads and writes: find_field_access.',
      inputSchema: z.object({
        objectName: z.string().min(1).optional().describe('The element; not needed with methods.'),
        methodName: z.string().min(1).optional().describe('Method name; on forms "<owner>.<method>" also works. Omit to list the methods.'),
        methods: z.array(z.string().min(3).max(300)).min(1).max(MAX_BATCH_METHODS).optional().describe('"Object.method" entries to read together.'),
        objectType: z.enum(CODE_TYPES).optional().describe('Element type to try first when names collide; a wrong type falls back to the type the element has.'),
        owner: z.string().min(1).optional().describe('Forms only: "form", or the data source, "DataSource.Field" or control that owns the method.'),
        maxChars: z.number().int().min(500).max(500_000).optional().describe('Maximum source characters to return (default 60000); truncation is reported.'),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async (args) => getMethodSource(db, args)
  );

  server.registerTool(
    'find_field_access',
    {
      description: 'Find where a table field is read vs written across indexed X++ (classes, tables, forms, data entities, views, maps, queries): assignments, +=/-=, ' +
        'setField(fieldNum()), update_recordset setting and insert_recordset targets are writes; everything else is a read. ' +
        'Uses the TRUDUtilsD365 read/write heuristic (MIT); narrowed by the XRef snapshot when imported. Callers of a method: find_usages; a method body: get_method_source.',
      inputSchema: z.object({
        table: z.string().min(1),
        field: z.string().min(1),
        access: z.enum(['Read', 'Write']).optional().describe('Only reads or only writes.'),
        objectType: z.enum(CODE_TYPES).optional().describe('Only scan this element type.'),
        maxObjects: z.number().int().min(1).max(2000).optional().describe('Cap on objects scanned (default 200).'),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async (args) => fieldAccessReport(db, args)
  );

  server.registerTool(
    'search_code',
    {
      description: 'Search the X++ method source of indexed classes, tables, forms, data entities, views, maps and queries for a text ' +
        '(case-insensitive) or, with regex=true, a regular expression; returns object, type, method, line and the matching line. ' +
        'Reads or writes of one table field: find_field_access; one method in full: get_method_source; its signature: get_method_signature.',
      inputSchema: z.object({
        query: z.string().min(3).max(200).refine((q) => !/[\r\n]/.test(q), 'One line of text.').describe('Text, or a regex with regex=true, matched per line.'),
        regex: z.boolean().default(false).describe('Treat query as a regular expression (it must contain 3+ literal characters).'),
        objectType: z.enum(CODE_TYPES).optional().describe('Only search this element type.'),
        objectName: z.string().min(1).optional().describe('Only search this element.'),
        limit: z.number().int().min(1).max(200).default(50).describe('Matching lines returned.'),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async (args) => searchCode(db, args)
  );
}
