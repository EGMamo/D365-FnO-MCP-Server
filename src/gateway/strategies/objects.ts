import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import * as dbUtils from '../../indexer/db.js';
import type { TruncationInfo } from '../../tools/bounds.js';
import { TABLE_LIKE_TYPES, tableExtensionsView } from '../../tools/metadata.js';
import { compareEntitiesOverTable, writesTable, type EntityOverTable } from '../../indexer/entityTables.js';
import { CODE_TYPES, fieldAccessReport } from '../../tools/codeQuality.js';
import {
  dedupeAcrossSides,
  dedupeBy,
  errorResult,
  jsonResult,
  parsePayload,
  sanitizeReason,
  tag,
  withWarnings,
  type ContentItem,
  type TaggedRow,
} from '../merge.js';
import type { MergeFn, ResultSource, RouteContext } from '../types.js';

// The router has already parsed the arguments with the local tool's zod shape. These schemas only narrow
// them to typed values for the strategy; the bounds are the ones in tools/metadata.ts and tools/codeQuality.ts.
const tableSchemaArgs = z.object({
  tableName: z.string(),
  include: z.array(z.string()).default([]),
  xrefLimit: z.number().int().min(1).default(100),
  maxItems: z.number().int().min(1).default(1000),
});

const classHierarchyArgs = z.object({
  className: z.string(),
  childLimit: z.number().int().min(1).default(100),
});

const fieldAccessArgs = z.object({
  table: z.string(),
  field: z.string(),
  access: z.enum(['Read', 'Write']).optional(),
  objectType: z.enum(CODE_TYPES).optional(),
  maxObjects: z.number().int().min(1).optional(),
});

type FieldAccessArgs = z.infer<typeof fieldAccessArgs>;

/** The `truncated` map capLists adds to a result. */
const truncationSchema = z.record(z.string(), z.object({ returned: z.number(), total: z.number() }));

/** The router's own warnings already start with one of these; they pass through unchanged. */
const ROUTER_WARNING = /^hosted (unavailable|lookup skipped):/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isLocal = (row: { source?: unknown }): boolean => row.source === 'local';

/** "hosted unavailable: <reason>" for a failed hosted call, without the "MCP error -32000:" framing of the SDK. */
function hostedWarning(error: unknown): string {
  const reason = sanitizeReason(error).replace(/^MCP error -?\d+: /, '');
  return ROUTER_WARNING.test(reason) ? reason : `hosted unavailable: ${reason}`;
}

/** What the hosted server made of one call. */
type HostedLeg =
  /** A JSON object; `extras` are the items that followed it (the hosted knowledge item). */
  | { kind: 'answer'; payload: Record<string, unknown>; extras: ContentItem[] }
  /** It answered, but with nothing to merge: plain-text not found, a tool error, or something that is not a JSON object. */
  | { kind: 'miss'; result: CallToolResult }
  /** The call failed or was withheld; `warning` says why. */
  | { kind: 'down'; warning: string };

/**
 * The single hosted call of a strategy. Nothing here throws: a failed or withheld call is a `down` leg and
 * the caller carries on with the local answer.
 */
async function askHosted(tool: string, raw: Record<string, unknown>, ctx: RouteContext): Promise<HostedLeg> {
  try {
    const result = await ctx.upstream.callTool(tool, raw);
    const { json, extras } = parsePayload(result);
    return result.isError !== true && isRecord(json) ? { kind: 'answer', payload: json, extras } : { kind: 'miss', result };
  } catch (error) {
    return { kind: 'down', warning: hostedWarning(error) };
  }
}

/** The warning a leg that gave no data deserves: a failure, or a hosted tool error. A plain not-found is an answer, not a warning. */
function legWarnings(leg: HostedLeg): string[] {
  if (leg.kind === 'down') return [leg.warning];
  if (leg.kind === 'miss' && leg.result.isError === true) {
    return [`hosted unavailable: ${sanitizeReason(parsePayload(leg.result).text || 'the hosted server returned an error')}`];
  }
  return [];
}

/** The answer when the hosted leg gave nothing to merge and there is nothing local to add: the hosted not-found text, or the local answer plus the reason the hosted server was not heard. */
async function withoutMerge(leg: HostedLeg, tool: string, args: Record<string, unknown>, ctx: RouteContext): Promise<CallToolResult> {
  if (leg.kind === 'miss') return leg.result;
  const local = await ctx.local.call(tool, args);
  return leg.kind === 'down' ? withWarnings(local, [leg.warning]) : local;
}

/**
 * Cuts rows to `limit`, keeping their order, but takes the cut from the hosted rows first: a custom row is
 * what the developer needs the local index for and must not be crowded out by a long hosted list.
 */
function limitKeepingLocal<T extends { source?: unknown }>(rows: readonly T[], limit: number): T[] {
  if (rows.length <= limit) return [...rows];
  let localLeft = Math.min(rows.filter(isLocal).length, limit);
  let hostedLeft = limit - localLeft;
  return rows.filter((row) => (isLocal(row) ? localLeft-- > 0 : hostedLeft-- > 0));
}

const keyOf = (row: TaggedRow, ...parts: string[]): string =>
  parts.map((part) => String(row[part] ?? '').toLowerCase()).join('|');

const tagList = (value: unknown, source: ResultSource): TaggedRow[] => (Array.isArray(value) ? tag(value, source) : []);

/** The rows a capLists-style result says it cut from list `key`; 0 when it cut none. */
function clippedRows(truncated: Record<string, TruncationInfo>, key: string): number {
  const info = truncated[key];
  return info ? Math.max(0, info.total - info.returned) : 0;
}

/**
 * get_table_schema: a table of the local index is answered locally and never sent upstream, with the fields that
 * the table extensions of other custom models add under `extensions`. A standard table comes from the hosted server
 * (its `extensions` are the standard ones), with the fields custom table extensions add (`localExtensions`) and the
 * custom objects that reference it merged into `xrefs`.
 */
const tableSchema: MergeFn = async (args, ctx, raw) => {
  const { tableName, include, xrefLimit, maxItems } = tableSchemaArgs.parse(args);
  const withReferences = include.includes('references');
  const db = ctx.localIndex.db;
  if (dbUtils.getObjectHeader(db, tableName, 'Table')) return ctx.local.call('get_table_schema', args);

  const hosted = await askHosted('get_table_schema', raw, ctx);
  const answer = hosted.kind === 'answer' ? hosted.payload : undefined;
  // A custom view or map answers only when no standard table, view or map has the name: names are unique per type,
  // and a standard table of that name is what the caller means.
  if (!answer && TABLE_LIKE_TYPES.some((type) => dbUtils.getObjectHeader(db, tableName, type))) {
    return withWarnings(await ctx.local.call('get_table_schema', args), legWarnings(hosted));
  }
  const table = typeof answer?.name === 'string' ? answer.name : tableName;
  // The hosted answer may be a view or a map of that name; only a table has table extensions.
  const type = TABLE_LIKE_TYPES.find((candidate) => candidate === answer?.type) ?? 'Table';
  const extensions = type === 'Table' ? dbUtils.getTableExtensions(db, table) : [];
  // References are part of the answer only when asked for (include), on both sides.
  const localXrefs = withReferences
    ? tag(dbUtils.getXrefsTo(db, table, type, xrefLimit).map(({ from_type, from_name, xref_kind }) => ({ from_type, from_name, xref_kind })), 'local')
    : [];
  if (!answer && extensions.length === 0 && localXrefs.length === 0) return withoutMerge(hosted, 'get_table_schema', args, ctx);

  // Without a hosted answer the table itself is unknown, so only what the custom models say about it is shown.
  const base = answer ?? {
    name: tableName,
    type: 'Table',
    notes: [`Table ${tableName} itself was not available from the hosted server; showing its custom table extensions and references from the local index only.`],
  };
  const truncated = { ...truncationSchema.catch({}).parse(base.truncated) };
  const merged = dedupeAcrossSides([...tagList(base.xrefs, 'hosted'), ...localXrefs], (row) => keyOf(row, 'from_type', 'from_name', 'xref_kind'));
  // xrefLimit is a query limit in the original tool (silent); only the maxItems cut is reported.
  const total = Math.min(xrefLimit, merged.length + clippedRows(truncated, 'xrefs'));
  const xrefs = limitKeepingLocal(merged, Math.min(xrefLimit, maxItems));
  delete truncated.xrefs;
  if (withReferences && total > xrefs.length) truncated.xrefs = { returned: xrefs.length, total };

  const shown = tableExtensionsView(extensions, maxItems);
  const shownExtensions = tag(shown.items, 'local');
  if (shown.truncation) truncated.localExtensions = shown.truncation;

  // An older hosted server still sends the table's stored XML; it is never part of the schema answer.
  const result: Record<string, unknown> = { ...base, xrefs, localExtensions: shownExtensions };
  // An older hosted server sends its references unasked; they are shown only on request.
  if (!withReferences) delete result.xrefs;
  delete result.raw_xml;
  if (Object.keys(truncated).length > 0) result.truncated = truncated;
  else delete result.truncated;
  return jsonResult(result, hosted.kind === 'answer' ? hosted.extras : [], legWarnings(hosted));
};

/**
 * get_class_hierarchy: a class of the local index is answered locally. For a standard class the hosted
 * children are joined by the custom classes that extend it, which only the local index knows.
 */
const classHierarchy: MergeFn = async (args, ctx, raw) => {
  const { className, childLimit } = classHierarchyArgs.parse(args);
  const db = ctx.localIndex.db;
  if (dbUtils.getObjectHeader(db, className, 'Class')) return ctx.local.call('get_class_hierarchy', args);

  const hosted = await askHosted('get_class_hierarchy', raw, ctx);
  const answer = hosted.kind === 'answer' ? hosted.payload : undefined;
  const name = typeof answer?.class === 'string' ? answer.class : className;
  const localChildren = tag(dbUtils.getXrefsTo(db, name, 'Class', childLimit, 'extends'), 'local');
  if (!answer && localChildren.length === 0) return withoutMerge(hosted, 'get_class_hierarchy', args, ctx);

  const base = answer ?? {
    class: className,
    notes: [`Class ${className} itself was not available from the hosted server; showing the subclasses from the local index only.`],
  };
  const merged = dedupeBy([...tagList(base.children, 'hosted'), ...localChildren], (row) => keyOf(row, 'from_type', 'from_name'));
  const children = limitKeepingLocal(merged, childLimit);
  return jsonResult({ ...base, children }, hosted.kind === 'answer' ? hosted.extras : [], legWarnings(hosted));
};

/** The report find_field_access prints. Unknown keys of a newer hosted server pass through; the rest is checked. */
const reportSchema = z.looseObject({
  fieldIndexed: z.boolean().catch(false),
  scannedObjects: z.number().catch(0),
  narrowedByUsageSnapshot: z.boolean().catch(false),
  summary: z.object({ writes: z.number(), reads: z.number(), methods: z.number().catch(0) }),
  byMethod: z.array(z.looseObject({ writes: z.number(), reads: z.number() })).catch([]),
  accesses: z.array(z.looseObject({ access: z.string() })),
  notes: z.array(z.string()).catch([]),
  attribution: z.string().optional().catch(undefined),
});

type FieldAccessReport = z.infer<typeof reportSchema>;

// The display rules of fieldAccessReport (tools/codeQuality.ts).
const SHOW_ALL_UP_TO = 100;
const WRITES_SHOWN = 50;
const READS_SHOWN = 20;
const BY_METHOD_SHOWN = 50;

// The notes fieldAccessReport writes about the indexed table; they are worked out again from both sides.
const TABLE_NOT_INDEXED = / is not indexed; scanning by name only\.$/;
const FIELD_NOT_INDEXED = / is not a field of .+ in the index \(it may come from a table extension\)\.$/;
const ACCESSES_CUT = /^Showing up to \d+ writes and \d+ reads of \d+ accesses;/;
const SCAN_CAPPED = /^(?:More than )?\d+ objects mention /;

const NOTHING_TO_SCAN = 'The local index holds no custom objects to scan, and the hosted server gave no field access report.';

/**
 * The local scan of custom X++: a report, no report at all when the local index holds no objects, or the local
 * result that explains why the scan failed.
 */
async function scanLocal(
  args: FieldAccessArgs,
  ctx: RouteContext
): Promise<{ report?: FieldAccessReport } | { failed: CallToolResult }> {
  // fieldAccessReport reads an index without objects as one built without raw XML and says so; here there is just nothing to scan.
  if (ctx.localIndex.db.prepare('SELECT 1 FROM ax_objects LIMIT 1').get() === undefined) return {};
  let result: CallToolResult;
  try {
    result = await fieldAccessReport(ctx.localIndex.db, args);
  } catch (error) {
    return { failed: { content: [{ type: 'text', text: sanitizeReason(error) }], isError: true } };
  }
  const parsed = result.isError === true ? undefined : reportSchema.safeParse(parsePayload(result).json);
  return parsed?.success ? { report: parsed.data } : { failed: result };
}

/**
 * Joins the report of the hosted scan (standard code) with the report of the local scan (custom code).
 * The two scan disjoint sets of objects, so counts add up. Totals come from each summary, which counts every
 * access even when a side listed only some of them.
 */
function combineReports(
  args: FieldAccessArgs,
  hosted: FieldAccessReport | undefined,
  local: FieldAccessReport | undefined,
  extensionAddsField: boolean
): Record<string, unknown> {
  // Local goes first: custom code that touches a standard field is what the developer can change,
  // so it must survive the cut to 50 writes and 20 reads.
  const sides: [ResultSource, FieldAccessReport][] = [];
  if (local) sides.push(['local', local]);
  if (hosted) sides.push(['hosted', hosted]);
  const sum = (count: (report: FieldAccessReport) => number) => sides.reduce((total, [, report]) => total + count(report), 0);

  const writes = sum((report) => report.summary.writes);
  const reads = sum((report) => report.summary.reads);
  const everyAccess = sides.flatMap(([source, report]) => tag(report.accesses, source));
  const shown =
    writes + reads <= SHOW_ALL_UP_TO
      ? everyAccess
      : [
          ...everyAccess.filter((row) => row.access === 'Write').slice(0, WRITES_SHOWN),
          ...everyAccess.filter((row) => row.access === 'Read').slice(0, READS_SHOWN),
        ];
  const count = (row: TaggedRow, key: 'writes' | 'reads') => Number(row[key]);
  const byMethod = sides
    .flatMap(([source, report]) => tag(report.byMethod, source))
    .sort((a, b) => count(b, 'writes') - count(a, 'writes') || count(b, 'reads') - count(a, 'reads'))
    .slice(0, BY_METHOD_SHOWN);

  // Each side judges the table against its own index, and a standard table is only in the hosted one: the table
  // (and the field) count as indexed when either side, or a local table extension, says so.
  const tableIndexed = sides.some(([, report]) => !report.notes.some((note) => TABLE_NOT_INDEXED.test(note)));
  const fieldIndexed = extensionAddsField || sides.some(([, report]) => report.fieldIndexed);
  const notes = [
    ...new Set(
      sides.flatMap(([source, report]) =>
        report.notes
          .filter((note) => !TABLE_NOT_INDEXED.test(note) && !FIELD_NOT_INDEXED.test(note) && !ACCESSES_CUT.test(note))
          .map((note) => (SCAN_CAPPED.test(note) ? `(${source} index) ${note}` : note))
      )
    ),
  ];
  if (!tableIndexed) notes.push(`Table ${args.table} is not indexed; scanning by name only.`);
  else if (!fieldIndexed) notes.push(`${args.field} is not a field of ${args.table} in the index (it may come from a table extension).`);
  if (writes + reads > SHOW_ALL_UP_TO) {
    notes.push(
      `Showing up to ${WRITES_SHOWN} writes and ${READS_SHOWN} reads of ${writes + reads} accesses; see byMethod for the full distribution.`
    );
  }

  return {
    ...local,
    ...hosted,
    table: args.table,
    field: args.field,
    fieldIndexed,
    scannedObjects: sum((report) => report.scannedObjects),
    narrowedByUsageSnapshot: sides.some(([, report]) => report.narrowedByUsageSnapshot),
    summary: { writes, reads, methods: sum((report) => report.summary.methods) },
    byMethod,
    accesses: shown,
    notes,
    attribution: hosted?.attribution ?? local?.attribution,
  };
}

/**
 * find_field_access: the hosted scan covers standard X++ and the local scan covers custom X++, which is where
 * code that reads or writes a standard field lives. Both reports are joined into one in the original shape,
 * every access and method row tagged with the side it came from.
 */
const fieldAccess: MergeFn = async (args, ctx, raw) => {
  const parsed = fieldAccessArgs.parse(args);
  const [hosted, local] = await Promise.all([askHosted('find_field_access', raw, ctx), scanLocal(parsed, ctx)]);

  const warnings = legWarnings(hosted);
  let hostedReport: FieldAccessReport | undefined;
  if (hosted.kind === 'answer') {
    const checked = reportSchema.safeParse(hosted.payload);
    if (checked.success) hostedReport = checked.data;
    else warnings.push('hosted unavailable: the hosted answer is not a field access report');
  }

  if ('failed' in local) {
    const skipped = `local scan skipped: ${sanitizeReason(parsePayload(local.failed).text || 'no result')}`;
    // No report from either side: the hosted answer stands when the hosted server was heard, else the local failure does.
    if (!hostedReport) return hosted.kind === 'miss' ? withWarnings(hosted.result, [skipped]) : withWarnings(local.failed, warnings);
    warnings.push(skipped);
  }

  const localReport = 'failed' in local ? undefined : local.report;
  if (!hostedReport && !localReport) {
    // Nothing local to scan and no hosted report: the hosted answer stands when the hosted server was heard.
    return hosted.kind === 'miss' ? hosted.result : withWarnings(errorResult(NOTHING_TO_SCAN), warnings);
  }

  const fieldName = parsed.field.toLowerCase();
  const extensionAddsField = dbUtils.getTableExtensionFieldNames(ctx.localIndex.db, parsed.table).some((name) => name.toLowerCase() === fieldName);
  return jsonResult(
    combineReports(parsed, hostedReport, localReport, extensionAddsField),
    hosted.kind === 'answer' ? hosted.extras : [],
    warnings
  );
};

const inClientArgs = z.object({ query: z.string(), language: z.string().optional(), maxResults: z.number().int().min(1).default(25) });

/** A control on a form: where a field is shown, or a button that opens a form. */
const controlSchema = z.looseObject({ form: z.string().optional(), control: z.string(), source: z.string().optional() });

/** A find_in_client answer, narrowed to what the merge touches; everything else in a row is passed through. */
const inClientSchema = z.looseObject({
  matchedBy: z.enum(['name', 'text']).nullable(),
  matches: z.array(
    z.looseObject({
      type: z.string(),
      name: z.string(),
      // The menu a submenu is in.
      menu: z.string().optional(),
      source: z.string().optional(),
      // A menu item, report, class or menu.
      opens: z.looseObject({ type: z.string(), name: z.string() }).optional(),
      paths: z.array(z.looseObject({ path: z.string(), elements: z.array(z.string()), source: z.string().optional() })).optional(),
      pathCount: z.number().optional(),
      openedFrom: z.array(controlSchema).optional(),
      // A field, or a control found by its caption.
      forms: z
        .array(
          z.looseObject({
            form: z.string(),
            shownAt: z.array(controlSchema),
            menuPaths: z.array(z.string()).default([]),
            menuPathCount: z.number().default(0),
            openedFrom: z.array(controlSchema).optional(),
            source: z.string().optional(),
          })
        )
        .optional(),
      formCount: z.number().optional(),
    })
  ),
  matchCount: z.number(),
  notes: z.array(z.string()),
});
type InClient = z.infer<typeof inClientSchema>;
type InClientMatch = InClient['matches'][number];
type InClientForm = NonNullable<InClientMatch['forms']>[number];

/** Hosted menu items, and hosted forms, looked up again in the custom index; a local read each, but an answer can hold many. */
const MAX_LOOKUPS = 50;

const controlKey = (row: { form?: string; control: string }): string => `${row.form ?? ''}|${row.control}`;

/** The rows held, then the ones of `more` with a new key (in any casing); undefined when neither side has the list. */
function joinRows<T>(held: readonly T[] | undefined, more: readonly T[] | undefined, id: (row: T) => string): T[] | undefined {
  if (!held && !more) return undefined;
  const known = new Set((held ?? []).map((row) => id(row).toLowerCase()));
  return [...(held ?? []), ...(more ?? []).filter((row) => !known.has(id(row).toLowerCase()))];
}

/** The total of two capped lists, given their own totals and the rows left when they are joined: less what both show. */
function joinedCount(heldCount = 0, held: readonly unknown[] = [], moreCount = 0, more: readonly unknown[] = [], joined: readonly unknown[] = []): number {
  return heldCount + moreCount - (held.length + more.length - joined.length);
}

/** One form as both sides see it. Buttons are listed for a form on no menu only, as in either answer. */
function joinForm(held: InClientForm, added: InClientForm): InClientForm {
  const { openedFrom: heldOpeners, ...form } = held;
  const menuPaths = joinRows(held.menuPaths, added.menuPaths, (path) => path) ?? [];
  const openedFrom = menuPaths.length === 0 ? joinRows(heldOpeners, added.openedFrom, controlKey) : undefined;
  return {
    ...form,
    shownAt: joinRows(held.shownAt, added.shownAt, controlKey) ?? [],
    menuPaths,
    menuPathCount: joinedCount(held.menuPathCount, held.menuPaths, added.menuPathCount, added.menuPaths, menuPaths),
    ...(openedFrom?.length ? { openedFrom } : {}),
  };
}

/**
 * find_in_client without a standard index on this machine: the hosted answer, plus what custom extensions of menus and
 * forms add.
 * Custom entries under a standard menu start at that menu's AOT name, because the custom index does not hold the menu
 * and nothing read from it may be sent upstream to ask. The hosted server resolves a standard form to its menu items,
 * so each of those is looked up locally as well: a custom menu may list a standard item. So is each form that shows a
 * field, because a custom menu item may open it.
 */
const inClient: MergeFn = async (args, ctx, raw) => {
  const { query, language, maxResults } = inClientArgs.parse(args);
  const askLocal = async (name: string): Promise<InClient | null> => {
    const checked = inClientSchema.safeParse(parsePayload(await ctx.local.call('find_in_client', { query: name, language, maxResults })).json);
    return checked.success ? checked.data : null;
  };
  const [hosted, local] = await Promise.all([askHosted('find_in_client', raw, ctx), askLocal(query)]);
  const parsed = hosted.kind === 'answer' ? inClientSchema.safeParse(hosted.payload) : null;
  if (!parsed?.success) {
    // A failed hosted tool must not hide what the custom index knows.
    if (hosted.kind === 'miss' && local?.matchedBy) return withWarnings(await ctx.local.call('find_in_client', args), legWarnings(hosted));
    return withoutMerge(hosted, 'find_in_client', args, ctx);
  }
  const answer = parsed.data;

  const keyOfMatch = (match: InClientMatch): string => `${match.type}|${match.menu ?? ''}|${match.name}`.toLowerCase();
  const merged = new Map<string, InClientMatch>();
  // Both sides cap their rows and paths but count them all, so the totals add up the counts, less what both sides show.
  // Duplicates beyond a cap cannot be seen; the total is then an upper bound, which still says that there is more.
  let matchCount = 0;
  const customAdded = new Set<string>();
  const add = (matches: readonly InClientMatch[], source: ResultSource): void => {
    for (const match of matches) {
      if (source === 'local') {
        if (customAdded.has(keyOfMatch(match))) continue;
        customAdded.add(keyOfMatch(match));
      }
      const from = <T extends object>(rows: readonly T[] | undefined): (T & { source: ResultSource })[] | undefined => rows?.map((row) => ({ ...row, source }));
      const tagged: InClientMatch = {
        ...match,
        ...(match.paths ? { paths: from(match.paths) } : {}),
        ...(match.openedFrom ? { openedFrom: from(match.openedFrom) } : {}),
        ...(match.forms ? { forms: from(match.forms)?.map((form) => ({ ...form, shownAt: from(form.shownAt) ?? [], ...(form.openedFrom ? { openedFrom: from(form.openedFrom) } : {}) })) } : {}),
        source,
      };
      const held = merged.get(keyOfMatch(match));
      if (!held) {
        merged.set(keyOfMatch(match), tagged);
        continue;
      }
      const paths = joinRows(held.paths, tagged.paths, (path) => path.elements.join('/'));
      if (paths) Object.assign(held, { paths, pathCount: joinedCount(held.pathCount, held.paths, match.pathCount, match.paths, paths) });
      const openedFrom = joinRows(held.openedFrom, tagged.openedFrom, controlKey);
      if (openedFrom) held.openedFrom = openedFrom;
      const forms = joinRows(held.forms, tagged.forms, (form) => form.form);
      if (forms) {
        Object.assign(held, { formCount: joinedCount(held.formCount, held.forms, match.formCount, match.forms, forms) });
        // A custom extension of a standard form: its controls, and the custom ways to the form, join the hosted ones.
        held.forms = forms.map((form) => {
          const added = tagged.forms?.find((row) => row.form.toLowerCase() === form.form.toLowerCase());
          return added && added !== form ? joinForm(form, added) : form;
        });
      }
    }
  };
  // An object the custom index holds is answered from it; hosted text matches do not belong next to a name match.
  const sameKind = !local?.matchedBy || !answer.matchedBy || local.matchedBy === answer.matchedBy;
  const hostedKept = sameKind || answer.matchedBy === 'name';
  const localKept = local !== null && (sameKind || local.matchedBy === 'name');
  if (hostedKept) {
    add(answer.matches, 'hosted');
    matchCount += answer.matchCount;
  }
  const hostedKeys = new Set(merged.keys());
  for (const match of [...merged.values()].filter((row) => row.type.startsWith('MenuItem')).slice(0, MAX_LOOKUPS)) {
    const custom = await askLocal(match.name);
    if (custom?.matchedBy === 'name') add(custom.matches.filter((row) => keyOfMatch(row) === keyOfMatch(match) && ((row.pathCount ?? 0) > 0 || row.openedFrom !== undefined)), 'local');
  }
  if (localKept) {
    add(local.matches, 'local');
    matchCount += local.matchCount - local.matches.filter((match) => hostedKeys.has(keyOfMatch(match))).length;
  }

  const leadsNowhere = (match: InClientMatch): number => Number((match.pathCount ?? match.formCount) === 0);
  const rows = [...merged.values()].sort((a, b) => leadsNowhere(a) - leadsNowhere(b));
  const matches = limitKeepingLocal(rows, maxResults).map((match) => ({
    ...match,
    ...(match.paths ? { paths: limitKeepingLocal(match.paths, maxResults) } : {}),
    ...(match.forms ? { forms: limitKeepingLocal(match.forms, maxResults) } : {}),
  }));
  const hostedForms = new Set(matches.flatMap((match) => match.forms ?? []).filter((form) => form.source === 'hosted').map((form) => form.form));
  for (const name of [...hostedForms].slice(0, MAX_LOOKUPS)) {
    const custom = await askLocal(name);
    const items = custom?.matches.filter((row) => row.opens?.type === 'Form' && row.opens.name.toLowerCase() === name.toLowerCase()) ?? [];
    if (items.length === 0) continue;
    const listed = items.flatMap((item) => (item.paths ?? []).map((path) => path.path));
    const menuPaths = [...new Set(listed)];
    const ways: InClientForm = {
      form: name,
      shownAt: [],
      menuPaths,
      menuPathCount: items.reduce((sum, item) => sum + (item.pathCount ?? 0), 0) - (listed.length - menuPaths.length),
      openedFrom: items.flatMap((item) => item.openedFrom ?? []).map((row) => ({ ...row, source: 'local' })),
    };
    for (const match of matches) match.forms = match.forms?.map((form) => (form.form === name ? joinForm(form, ways) : form));
  }
  // A side that found nothing says so in its notes; the other side's matches make that untrue.
  const notes = [
    ...new Set([...(hostedKept && (answer.matchedBy || rows.length === 0) ? answer.notes : []), ...(localKept && local.matchedBy ? local.notes : [])]),
  ];
  return jsonResult(
    {
      ...answer,
      matchedBy: (hostedKept ? answer.matchedBy : null) ?? local?.matchedBy ?? null,
      matches,
      matchCount,
      notes,
    },
    hosted.kind === 'answer' ? hosted.extras : [],
    legWarnings(hosted)
  );
};

const entitiesForTableArgs = z.object({ field: z.string().optional(), limit: z.number().int().min(1).default(25) });

/** The most entities one call may ask for (tools/semantic.ts). Both sides are asked for that many before they are joined. */
const MAX_ENTITIES = 200;

const entityFieldSchema = z.looseObject({ name: z.string(), dataSource: z.string(), allowEdit: z.boolean() });

const entitySourceSchema = z.looseObject({ name: z.string(), role: z.enum(['root', 'joined']), readOnly: z.boolean().nullable(), mappedFields: z.number() });

/** A find_entities_for_table answer, narrowed to what the merge reads; everything else in a row is passed through. */
const entitiesForTableSchema = z.looseObject({
  entityCount: z.number(),
  entities: z.array(
    z.looseObject({
      entity: z.string(),
      isPublic: z.boolean().optional(),
      isReadOnly: z.boolean().optional(),
      isObsolete: z.boolean().optional(),
      canWrite: z.boolean().nullable(),
      dataSources: z.array(entitySourceSchema),
      fields: z.array(entityFieldSchema).optional(),
      extensions: z
        .array(z.looseObject({ extension: z.string(), dataSources: z.array(entitySourceSchema), mappedFields: z.number(), fields: z.array(entityFieldSchema).optional() }))
        .optional(),
    })
  ),
  notes: z.array(z.string()),
});

/**
 * find_entities_for_table without a standard index on this machine: the hosted entities and the custom ones over the
 * same table. What a custom extension adds to a standard entity joins that entity's hosted row.
 */
const entitiesForTable: MergeFn = async (args, ctx, raw) => {
  const { field, limit } = entitiesForTableArgs.parse(args);
  const localResult = await ctx.local.call('find_entities_for_table', { ...args, limit: MAX_ENTITIES });
  const localAnswer = entitiesForTableSchema.safeParse(parsePayload(localResult).json);
  const local = localAnswer.success ? localAnswer.data : null;
  // A hosted list cut at the caller's limit would hide the entity a custom extension belongs to.
  const hosted = await askHosted('find_entities_for_table', { ...raw, limit: MAX_ENTITIES }, ctx);
  const hostedAnswer = hosted.kind === 'answer' ? entitiesForTableSchema.safeParse(hosted.payload) : null;
  if (!hostedAnswer?.success) {
    // A hosted server that does not know the table, or the tool, must not hide what the custom index knows: its
    // entities, or that a custom table has none. A table the custom index lacks too gives no local answer.
    if (hosted.kind === 'miss' && local) return withWarnings(await ctx.local.call('find_entities_for_table', args), legWarnings(hosted));
    return withoutMerge(hosted, 'find_entities_for_table', args, ctx);
  }
  const answer = hostedAnswer.data;
  const customRows = local?.entities ?? [];
  const customOf = new Map(customRows.map((row) => [row.entity.toLowerCase(), row]));
  // A custom entity replaces the standard one of its name, also when it does not use the table or field any more.
  const standard = answer.entities.filter((row) => customOf.has(row.entity.toLowerCase()) || dbUtils.getObjectHeader(ctx.localIndex.db, row.entity, 'DataEntity') === null);
  let shared = 0;
  const rows = standard.map((row) => {
    const custom = customOf.get(row.entity.toLowerCase());
    if (!custom) return { ...row, source: 'hosted' as const };
    shared += 1;
    customOf.delete(row.entity.toLowerCase());
    // An entity the custom index holds itself replaces the standard one; otherwise only extensions of it are custom.
    if (custom.isPublic !== undefined) return { ...custom, source: 'local' as const };
    const added = custom.extensions ?? [];
    const extensions = [...(row.extensions ?? []), ...added];
    const canWrite = writesTable(
      row.isReadOnly === true,
      [...row.dataSources, ...extensions.flatMap((ext) => ext.dataSources)],
      field ? [...(row.fields ?? []), ...extensions.flatMap((ext) => ext.fields ?? [])] : undefined
    );
    return { ...row, canWrite, extensions: [...(row.extensions ?? []), ...tag(added, 'local')], source: 'hosted' as const };
  });
  const all = [...rows, ...[...customOf.values()].map((row) => ({ ...row, source: 'local' as const }))].sort((a, b) =>
    compareEntitiesOverTable(a as unknown as EntityOverTable, b as unknown as EntityOverTable)
  );
  const cut = customRows.length > 0 && (answer.entityCount > answer.entities.length || local!.entityCount > customRows.length);
  return jsonResult(
    {
      ...answer,
      entityCount: answer.entityCount - (answer.entities.length - standard.length) + (local?.entityCount ?? 0) - shared,
      entities: limitKeepingLocal(all, limit),
      notes: [
        ...new Set([
          ...(standard.length || !customRows.length ? answer.notes : []),
          ...(customRows.length ? local!.notes : []),
          ...(cut
            ? [`Only the first ${MAX_ENTITIES} standard and custom entities were joined: entityCount can count an entity twice, and an extension can be listed apart from its entity. Ask for one field to narrow the list.`]
            : []),
        ]),
      ],
    },
    hosted.kind === 'answer' ? hosted.extras : []
  );
};

export const objectStrategies: Record<string, MergeFn> = {
  find_in_client: inClient,
  find_entities_for_table: entitiesForTable,
  get_table_schema: tableSchema,
  get_class_hierarchy: classHierarchy,
  find_field_access: fieldAccess,
};
