import { ProtocolError } from '@modelcontextprotocol/server';
import type { CallToolResult, Tool } from '@modelcontextprotocol/server';
import { ZodError } from 'zod';
import { getObjectHeader, prepareCached } from '../indexer/db.js';
import { batchMethodSources, CODE_TYPES, type MethodSourceArgs } from '../tools/codeQuality.js';
import { SECURITY_TYPE_TO_AOT } from '../tools/security.js';
import { logger } from '../utils/logger.js';
import {
  containsPrivateName,
  containsUnlistedName,
  errorResult,
  mapWarnings,
  privatePayloadReason,
  type PrivatePayloadReason,
  sanitizeReason,
  warningsOf,
  withWarnings,
} from './merge.js';
import { objectStrategies } from './strategies/objects.js';
import { searchStrategies } from './strategies/search.js';
import { xrefStrategies } from './strategies/xrefs.js';
import { KNOWN_HOSTED_TOOL_NAMES } from './surface.js';
import { relabelStandardRows } from './standardPort.js';
import { extractNameRefs, NAME_PATTERN } from '../xpp/nameRefs.js';
import { noteFor, refKey, refText, type NameCheckResult, type NameIssue, type NameRefInput, type NameSkip } from '../tools/verifyNames.js';
import type { LocalTools, MergeFn, RouteContext, StandardNameCheck, UpstreamPort } from './types.js';

/** How the gateway answers a tool call: from the local index only, by whoever owns the named object, by merging both sides, or by the hosted server alone. */
export type RouteKind = 'local' | 'owner' | 'merge' | 'forward';

/** Answered from the local index and never sent upstream. */
export const LOCAL_ONLY_TOOL_NAMES: readonly string[] = ['local_index_status', 'get_visual_studio_workspace'];

/** Hosted and local results are combined by a strategy module. */
export const MERGE_TOOL_NAMES: readonly string[] = [
  'search_symbols',
  'list_objects',
  'list_packages',
  'list_models',
  'search_labels',
  'search_labels_fts',
  'resolve_label',
  'resolve_label_by_language',
  'get_table_schema',
  'get_class_hierarchy',
  'find_field_access',
  'search_code',
  'find_references',
  'find_extensions',
  'find_message_source',
  'analyze_impact',
  'find_usages',
  'find_in_client',
  'find_entities_for_table',
];

/**
 * Merge tools whose answer runs through standard and custom metadata at once (a menu path, an entity and its custom
 * extension): with a standard index here they are read over both layers and nothing is sent upstream.
 */
const READ_LAYERED = new Set(['find_in_client', 'find_entities_for_table']);

/** The object a tool names, and the indexed types it may be. */
interface ObjectRef {
  name: string;
  types: readonly string[];
}

/** Finds the object a call is about from its parsed args; null when the call needs no hosted answer (check_xpp_best_practices with inline source). */
type OwnerLookup = (args: Record<string, unknown>) => ObjectRef | null;

/** The types validateCoCTarget resolves a Chain of Command target against, in its order. */
const COC_TARGET_TYPES = ['Class', 'Table', 'Form'];

const byName =
  (nameKey: string, types: readonly string[]): OwnerLookup =>
  (args) => {
    const name = args[nameKey];
    return typeof name === 'string' ? { name, types } : null;
  };

/**
 * The type comes from another arg when given, otherwise any of `fallback`. A given type is followed by the
 * other `fallback` types, as the local tools fall back when the type is wrong: a custom map asked for as a
 * Table is still answered locally instead of being sent to the hosted server.
 */
const byNameAndType =
  (nameKey: string, typeKey: string, fallback: readonly string[]): OwnerLookup =>
  (args) => {
    const name = args[nameKey];
    const type = args[typeKey];
    if (typeof name !== 'string') return null;
    return { name, types: typeof type === 'string' ? [type, ...fallback.filter((t) => t !== type)] : fallback };
  };

const securityObject: OwnerLookup = (args) => {
  const { name, type } = args;
  if (typeof name !== 'string' || typeof type !== 'string' || !Object.hasOwn(SECURITY_TYPE_TO_AOT, type)) return null;
  return { name, types: [SECURITY_TYPE_TO_AOT[type as keyof typeof SECURITY_TYPE_TO_AOT]] };
};

/** Tools answered by whoever owns the named object: the local index when it holds it, the hosted server otherwise. */
const OWNER_LOOKUPS: ReadonlyMap<string, OwnerLookup> = new Map<string, OwnerLookup>([
  ['get_enum_values', byName('enumName', ['Enum'])],
  ['get_edt_details', byName('edtName', ['Edt'])],
  ['get_form_datasources', byName('formName', ['Form'])],
  ['get_query_datasources', byName('queryName', ['Query'])],
  ['get_data_entity_details', byName('entityName', ['DataEntity'])],
  ['get_entity_relationships', byName('entity', ['DataEntity'])],
  ['get_method_signature', byName('className', ['Class', 'Table', 'View', 'Map'])],
  ['get_method_source', byNameAndType('objectName', 'objectType', CODE_TYPES)],
  ['get_element_xml', byNameAndType('name', 'type', [])],
  ['get_security_object', securityObject],
  // Pasted source is checked locally: custom code must not leave the machine.
  ['check_xpp_best_practices', (args) => (args.source !== undefined ? null : byNameAndType('objectName', 'objectType', CODE_TYPES)(args))],
  ['create_coc_extension', byName('targetClass', COC_TARGET_TYPES)],
  ['create_class_extension', byName('targetClass', COC_TARGET_TYPES)],
  ['create_table_extension', byName('targetTable', ['Table'])],
  ['create_event_handler', byNameAndType('targetName', 'targetType', ['Table', 'Class'])],
  ['create_form_event_handler', byName('formName', ['Form'])],
]);

/** Owner-routed tools; check_xpp_best_practices is also local-only whenever it is given source. */
export const OWNER_ROUTED_TOOL_NAMES: readonly string[] = [...OWNER_LOOKUPS.keys()];

/**
 * Tools the gateway answers from the custom index and completes from the hosted server when there is one: they work
 * in local mode and before the hosted tool list has loaded, so they are always listed.
 */
export const SPLIT_TOOL_NAMES: readonly string[] = ['verify_xpp_names'];

const LOCAL_ONLY = new Set(LOCAL_ONLY_TOOL_NAMES);
const MERGE = new Set(MERGE_TOOL_NAMES);

/** The static route of a tool; every name that is not listed above is forwarded unchanged. */
export function routeFor(name: string): RouteKind {
  if (LOCAL_ONLY.has(name)) return 'local';
  if (OWNER_LOOKUPS.has(name)) return 'owner';
  if (MERGE.has(name)) return 'merge';
  return 'forward';
}

/** Tools about the hosted index itself (its size, staleness, usage snapshot); they keep going to the hosted server. */
const HOSTED_INDEX_TOOLS = new Set(['get_index_stats', 'get_index_staleness', 'get_usage_snapshot_status']);

/**
 * Tools that would be forwarded but that the gateway can also run itself. With a standard index under the
 * custom one, these are answered locally (unless their hosted schema differs).
 */
export function layerableToolNames(local: LocalTools): string[] {
  return local
    .definitions()
    .map((definition) => definition.name)
    .filter((name) => routeFor(name) === 'forward' && !HOSTED_INDEX_TOOLS.has(name));
}

/** What a property's schema lets through besides its name: the enum members (as a set) and the numeric bounds. */
function constraintsOf(property: unknown): string {
  const schema = typeof property === 'object' && property !== null ? (property as Record<string, unknown>) : {};
  const members = Array.isArray(schema.enum) ? schema.enum.map(String).sort() : null;
  return JSON.stringify([members, schema.minimum ?? null, schema.maximum ?? null]);
}

/**
 * Merge tools whose hosted input schema has other properties than the local zod shape, or other enum members
 * or numeric bounds on them. Their hosted and local arguments no longer mean the same thing (the gateway
 * validates with its own schema, so it would reject a value the hosted server added), so the router forwards
 * them instead of merging. A tool the hosted server does not list is not skewed: its hosted leg fails and the
 * call degrades.
 */
export function computeSkewedTools(
  hostedTools: ReadonlyMap<string, Tool>,
  local: LocalTools,
  mergeToolNames: readonly string[]
): Set<string> {
  const skewed = new Set<string>();
  const localSchemas = new Map(local.definitions().map((definition) => [definition.name, definition.inputSchema]));
  for (const name of mergeToolNames) {
    const hosted = hostedTools.get(name);
    const localKeys = local.shapeKeys(name);
    if (!hosted || !localKeys) continue;
    const hostedProperties = hosted.inputSchema?.properties ?? {};
    const hostedKeys = new Set(Object.keys(hostedProperties));
    if (hostedKeys.size !== localKeys.length || localKeys.some((key) => !hostedKeys.has(key))) {
      skewed.add(name);
      continue;
    }
    const localProperties = localSchemas.get(name)?.properties ?? {};
    if (localKeys.some((key) => constraintsOf(localProperties[key]) !== constraintsOf(hostedProperties[key]))) skewed.add(name);
  }
  return skewed;
}

const HOSTED_UNAVAILABLE = 'hosted unavailable';
const HOSTED_SKIPPED = 'hosted lookup skipped';
const UNKNOWN_TOOL_WARNING = 'surface skew';
const KNOWN_HOSTED_TOOLS = new Set(KNOWN_HOSTED_TOOL_NAMES);

const PRIVATE_NAME_WARNING = `${HOSTED_SKIPPED}: the arguments contain a name with a private prefix (D365_GATEWAY_PRIVATE_PREFIXES), so nothing was sent to the hosted server; these are local results only`;
const PRIVATE_NAME_ERROR =
  'Not sent to the hosted server: the arguments contain a name with a private prefix (D365_GATEWAY_PRIVATE_PREFIXES), and this tool is answered by the hosted server only.';

/**
 * D365_GATEWAY_FORWARD_POLICY=allowlist: the standard index does not know a name in the arguments, so it
 * cannot be shown to be standard metadata and is treated like a private one.
 */
// "D365_GATEWAY_FORWARD_POLICY=allowlist" would be one 37-character token, which sanitizeReason hides as a secret.
const UNLISTED_NAME_WARNING = `${HOSTED_SKIPPED}: the arguments contain a name the standard index does not know (D365_GATEWAY_FORWARD_POLICY is allowlist), so nothing was sent to the hosted server; these are local results only`;
const UNLISTED_NAME_ERROR =
  'Not sent to the hosted server: the arguments contain a name the standard index does not know (D365_GATEWAY_FORWARD_POLICY is allowlist), and this tool is answered by the hosted server only.';

/**
 * Explicit owner/member argument pairs the allowlist verifies exactly: the member argument passes only when the
 * standard index shows that the owner (of the given type, when there is one) declares that member itself.
 * `forbidden` arguments change what the member means (a form's owner), so with one present nothing is verified.
 */
interface MemberPair {
  owner: string;
  member: string;
  kind: 'method' | 'field';
  /** fixed: the owner's type; anyOf: the tool tries these in order, so the member may belong to any of them. */
  type: { fixed: string } | { anyOf: readonly string[] } | { key: string };
  forbidden?: readonly string[];
}
const MEMBER_PAIRS: ReadonlyMap<string, MemberPair> = new Map<string, MemberPair>([
  ['get_method_signature', { owner: 'className', member: 'methodName', kind: 'method', type: { anyOf: ['Class', 'Table', 'View', 'Map'] } }],
  ['get_method_source', { owner: 'objectName', member: 'methodName', kind: 'method', type: { key: 'objectType' }, forbidden: ['owner'] }],
  ['find_usages', { owner: 'name', member: 'method', kind: 'method', type: { key: 'type' } }],
  ['find_field_access', { owner: 'table', member: 'field', kind: 'field', type: { fixed: 'Table' } }],
]);

/** One bare identifier, nothing else: "SalesFormLetter", not "Grid.init", " find" or "find()". */
const PLAIN_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * The member argument of `name`, when the call has one: `verified` is true only when the standard index proves
 * it is declared by the requested standard owner for these exact arguments. Null for other tools, or without one.
 */
function memberArgument(
  name: string,
  args: Record<string, unknown>,
  ctx: RouteContext,
  check: StandardNameCheck
): { key: string; verified: boolean } | null {
  const pair = MEMBER_PAIRS.get(name);
  if (!pair || args[pair.member] === undefined) return null;
  const unverified = { key: pair.member, verified: false };
  // A skewed tool takes other arguments on the hosted server, so its pair cannot be read as this gateway reads it.
  if (!check.member || ctx.skewedTools.has(name)) return unverified;
  const owner = args[pair.owner];
  const member = args[pair.member];
  if (typeof owner !== 'string' || typeof member !== 'string' || !PLAIN_IDENTIFIER.test(owner) || !PLAIN_IDENTIFIER.test(member)) return unverified;
  if (pair.forbidden?.some((key) => args[key] !== undefined)) return unverified;
  // A standard member of any type the tool may resolve names nothing private, whichever one the tool picks.
  if ('anyOf' in pair.type) {
    const verified = pair.type.anyOf.some((type) => check.member!(owner, member, pair.kind, type));
    return { key: pair.member, verified };
  }
  let type: string | null = null;
  if ('fixed' in pair.type) type = pair.type.fixed;
  else if (args[pair.type.key] !== undefined) {
    const given = args[pair.type.key];
    if (typeof given !== 'string' || !PLAIN_IDENTIFIER.test(given)) return unverified;
    type = given;
  }
  return { key: pair.member, verified: check.member(owner, member, pair.kind, type) };
}

/**
 * Whether the allowlist policy is on for this call and a name in `args` is not standard metadata. The member
 * argument of the tools in MEMBER_PAIRS needs proof in context: it passes only when verified with its owner,
 * never because its spelling happens to be some other standard name. Every other argument, the owner included,
 * is checked as usual.
 */
function hasUnlistedName(name: string, args: Record<string, unknown>, ctx: RouteContext): boolean {
  const check = ctx.standardNames;
  if (check === null || check === undefined) return false;
  const member = memberArgument(name, args, ctx, check);
  if (member === null) return containsUnlistedName(args, check);
  if (!member.verified) return true;
  return containsUnlistedName(Object.fromEntries(Object.entries(args).filter(([key]) => key !== member.key)), check);
}

/**
 * F03: caller-supplied custom content (pasted XML, X++ source, any value over 4096 characters) never leaves the
 * machine. A call carrying it is answered locally when the gateway can, with this warning; otherwise refused.
 */
const PAYLOAD_DESCRIPTION = 'custom content (XML markup, X++ source or a value over 4096 characters)';
const PRIVATE_PAYLOAD_WARNING = `${HOSTED_SKIPPED}: the arguments contain ${PAYLOAD_DESCRIPTION}, so nothing was sent to the hosted server; these are local results only`;
const PRIVATE_PAYLOAD_ERROR = `Not sent to the hosted server: the arguments contain ${PAYLOAD_DESCRIPTION}, which never leaves this machine, and this tool is answered by the hosted server only.`;

/** Arguments nested deeper than the scan goes were not checked to the end, so they are withheld too, and said so. */
const TOO_DEEP = 'arguments nested deeper than 32 levels, the nesting depth up to which the gateway checks for custom content';
const NESTING_DEPTH_WARNING = `${HOSTED_SKIPPED}: the call has ${TOO_DEEP}, so nothing was sent to the hosted server; these are local results only`;
const NESTING_DEPTH_ERROR = `Not sent to the hosted server: the call has ${TOO_DEEP}, and this tool is answered by the hosted server only.`;

/** Why a call's arguments must not go to the hosted server, computed once per call; null when they may. */
type PayloadVerdict = PrivatePayloadReason | null;

const payloadWarning = (verdict: PrivatePayloadReason): string => (verdict === 'depth' ? NESTING_DEPTH_WARNING : PRIVATE_PAYLOAD_WARNING);
const payloadError = (verdict: PrivatePayloadReason): string => (verdict === 'depth' ? NESTING_DEPTH_ERROR : PRIVATE_PAYLOAD_ERROR);

/**
 * Arguments that hold pasted custom content by definition, whatever their text looks like, in lower case. Keys are
 * compared case-insensitively: the hosted server may accept `XML` where this gateway's schema says `xml`.
 */
const PAYLOAD_ARGUMENTS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['convert_security_customizations', new Set(['xml'])],
  ['check_xpp_best_practices', new Set(['source'])],
  ['verify_xpp_names', new Set(['source'])],
]);

/** Why a call's arguments must not be sent to the hosted server (custom content or too deep to check), or null. */
export function payloadVerdict(name: string, args: Record<string, unknown>): PayloadVerdict {
  const payloadKeys = PAYLOAD_ARGUMENTS.get(name);
  if (payloadKeys) {
    for (const [key, value] of Object.entries(args)) {
      if (value !== undefined && payloadKeys.has(key.toLowerCase())) return key.toLowerCase() === 'xml' ? 'xml' : 'source';
    }
  }
  return privatePayloadReason(args);
}

const unavailableWarning = (reason: string) => `${HOSTED_UNAVAILABLE}: ${reason}`;
const NOT_CONNECTED = 'the hosted server is not connected';

/** A hosted call the gateway withheld or that failed; carries the warning to show. */
class HostedLegError extends Error {}

/** The reason text for a failure of the hosted server, without the "MCP error -32000:" framing of the SDK. */
function failureReason(error: unknown): string {
  return sanitizeReason(error).replace(/^MCP error -?\d+: /, '');
}

/** The hosted server answered but refused the call (unknown tool, invalid params): it is reachable. */
const isRefusal = (error: unknown): boolean => error instanceof ProtocolError;

/** The answer to a tool only the hosted server can give, in local mode. */
const localModeToolError = (name: string): string =>
  `This gateway runs in local mode (custom models only); ${name} needs a hosted server. Run setup --mode hosted.`;

/** Added to a lookup the custom index could not answer, in local mode. */
const LOCAL_MODE_HINT =
  'Local mode indexes only your custom models; standard objects need a hosted server (setup --mode hosted).';

/** True in local mode: there is no hosted server at all, which is not the same as one that is down. */
const isLocalMode = (ctx: RouteContext): boolean => ctx.upstream.configured === false;

/** Sends a call to the hosted server alone. Privacy and availability are checked before anything is sent. */
async function forwardOnly(name: string, args: Record<string, unknown>, ctx: RouteContext, payload: PayloadVerdict): Promise<CallToolResult> {
  if (isLocalMode(ctx)) return errorResult(localModeToolError(name));
  if (payload !== null) return runPayloadLocally(name, args, ctx, payload);
  if (containsPrivateName(args, ctx.privatePrefixes)) return errorResult(PRIVATE_NAME_ERROR);
  if (hasUnlistedName(name, args, ctx)) return errorResult(UNLISTED_NAME_ERROR);
  if (!ctx.upstream.isAvailable()) return errorResult(`hosted server unavailable: ${NOT_CONNECTED}.`);
  try {
    return await ctx.upstream.callTool(name, args);
  } catch (error) {
    return errorResult(
      isRefusal(error)
        ? `hosted server rejected the call: ${failureReason(error)}`
        : `hosted server unavailable: ${failureReason(error)}`
    );
  }
}

/**
 * A call that carries custom content and would otherwise go to the hosted server: run by the local handler (over
 * the custom index only) with a warning saying so, or refused when the gateway has no handler for the tool.
 */
async function runPayloadLocally(
  name: string,
  args: Record<string, unknown>,
  ctx: RouteContext,
  payload: PrivatePayloadReason
): Promise<CallToolResult> {
  if (!ctx.local.has(name) || HOSTED_INDEX_TOOLS.has(name)) return errorResult(payloadError(payload));
  const checked = parseLocally(name, args, ctx);
  if ('rejected' in checked) return checked.rejected;
  await ctx.localIndex.ensureFresh();
  return withWarnings(await ctx.local.call(name, checked.parsed), [payloadWarning(payload)]);
}

/** The tools/call arguments of a request, which may arrive without any. */
const argsOf = (rawArgs: Record<string, unknown> | undefined): Record<string, unknown> =>
  typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs) ? rawArgs : {};

/** The text the SDK builds for invalid tool arguments, so a local rejection reads like a hosted one. */
function describeIssues(name: string, error: ZodError): string {
  const issues = error.issues.map((issue) => (issue.path.length > 0 ? `${issue.path.map(String).join('.')}: ${issue.message}` : issue.message)).join(', ');
  return `Input validation error: Invalid arguments for tool ${name}: ${issues}`;
}

/** Parses args with the tool's local zod shape (defaults applied); invalid args become the result to return. */
function parseLocally(
  name: string,
  args: Record<string, unknown>,
  ctx: RouteContext
): { parsed: Record<string, unknown> } | { rejected: CallToolResult } {
  try {
    return { parsed: ctx.local.parseArgs(name, args) };
  } catch (error) {
    if (error instanceof ZodError) return { rejected: errorResult(describeIssues(name, error)) };
    throw error;
  }
}

async function runLocal(name: string, args: Record<string, unknown>, ctx: RouteContext): Promise<CallToolResult> {
  if (!ctx.local.has(name)) return errorResult(`Tool ${name} is not available in the gateway.`);
  const checked = parseLocally(name, args, ctx);
  if ('rejected' in checked) return checked.rejected;
  await ctx.localIndex.ensureFresh();
  return ctx.local.call(name, checked.parsed);
}

/** The type under which the local index holds the object (same casing rules as the tools themselves); null when it does not. */
function localTypeOf(ref: ObjectRef, ctx: RouteContext): string | null {
  return ref.types.find((type) => getObjectHeader(ctx.localIndex.db, ref.name, type) !== null) ?? null;
}

/**
 * Owner-routed tools whose answer about custom code also reads standard objects: check_xpp_best_practices looks up
 * the class or table a Chain of Command class wraps (for the next() checks) and the tables its selects filter. With a
 * standard index on this machine they run over both layers, so those lookups find standard objects too; the custom
 * element is asked for under the type the custom index holds it under, so a standard object of the same name never
 * answers in its place. `typeKey` is the argument that carries the type.
 *
 * get_method_signature looks for a method the element does not declare in its base types, which for custom code are
 * mostly standard classes. It takes no type and tries Class first, so only a custom class is asked for over both
 * layers (it hides a standard class of the same name); a custom table, view or map is answered by the custom index
 * alone, where a standard class of that name cannot answer in its place.
 */
const READS_STANDARD: ReadonlyMap<string, { typeKey: string } | { firstType: string }> = new Map<string, { typeKey: string } | { firstType: string }>([
  ['check_xpp_best_practices', { typeKey: 'objectType' }],
  ['get_method_signature', { firstType: 'Class' }],
  // A custom class or table inherits most of its methods from standard ones, which only the layered index can follow.
  ['get_method_source', { typeKey: 'objectType' }],
]);

/** A call about custom code that stays on this machine: over both layers when the tool reads standard objects and there is a standard index. */
function callHere(name: string, parsed: Record<string, unknown>, ctx: RouteContext, localType: string | null): Promise<CallToolResult> {
  const reads = READS_STANDARD.get(name);
  if (!reads || !ctx.layered?.has(name)) return ctx.local.call(name, parsed);
  if ('firstType' in reads) return localType === reads.firstType ? ctx.layered.call(name, parsed) : ctx.local.call(name, parsed);
  if (localType === null) return ctx.layered.call(name, parsed);
  // Asked for under a type the custom index does not hold it under: over both layers a standard object of that type
  // and name would answer, so the custom index answers alone, as it does without a standard index.
  const asked = parsed[reads.typeKey];
  if (asked !== undefined && asked !== localType) return ctx.local.call(name, parsed);
  return ctx.layered.call(name, { ...parsed, [reads.typeKey]: localType });
}

async function runOwner(name: string, args: Record<string, unknown>, ctx: RouteContext, payload: PayloadVerdict): Promise<CallToolResult> {
  const lookup = OWNER_LOOKUPS.get(name);
  if (!lookup || !ctx.local.has(name)) return forwardOnly(name, args, ctx, payload);
  const checked = parseLocally(name, args, ctx);
  if ('rejected' in checked) return checked.rejected;
  await ctx.localIndex.ensureFresh();

  const ref = lookup(checked.parsed);
  const localType = ref === null ? null : localTypeOf(ref, ctx);
  if (ref === null || localType !== null) return callHere(name, checked.parsed, ctx, localType);
  // The standard index on this machine answers for the hosted server when there is none, or when it cannot be asked.
  const standard = ctx.standard ?? null;
  const fromStandard = async (warnings: string[] = []) => withWarnings(await standard!.callTool(name, checked.parsed), warnings);
  if (isLocalMode(ctx)) {
    if (standard) return fromStandard();
    const local = await ctx.local.call(name, checked.parsed);
    return { ...local, content: [...local.content, { type: 'text', text: LOCAL_MODE_HINT }] };
  }

  // The hosted server owns it, unless the call cannot or must not go there: then the standard index on this machine
  // answers, or else the local answer (usually "not found", with local suggestions) is all there is, and the warning
  // says why. A call withheld for privacy needs no warning when the standard index answered it here.
  const withheld = async (warning: string) => withWarnings(await ctx.local.call(name, checked.parsed), [warning]);
  const kept = async (warning: string) => (standard ? fromStandard() : withheld(warning));
  const down = async (warning: string) => (standard ? fromStandard([warning, STANDARD_FALLBACK_NOTE]) : withheld(warning));
  if (payload !== null) return kept(payloadWarning(payload));
  if (containsPrivateName(args, ctx.privatePrefixes)) return kept(PRIVATE_NAME_WARNING);
  if (hasUnlistedName(name, args, ctx)) return kept(UNLISTED_NAME_WARNING);
  if (!ctx.upstream.isAvailable()) return down(unavailableWarning(NOT_CONNECTED));
  try {
    return await ctx.upstream.callTool(name, args);
  } catch (error) {
    return down(unavailableWarning(failureReason(error)));
  }
}

/** Added when the standard index on this machine answered because the hosted server could not. */
const STANDARD_FALLBACK_NOTE = 'standard objects were answered from the standard index on this machine instead';

/**
 * The hosted server as a merge strategy sees it. Nothing private is ever sent: a call is refused when
 * the original arguments or the ones the strategy passes contain a private name. After the first
 * failure the hosted leg stays down for the rest of the call, so a strategy that makes several
 * hosted calls does not wait for a timeout on each. `warnings` says what, if anything, was lost.
 */
function guardUpstream(
  toolName: string,
  args: Record<string, unknown>,
  ctx: RouteContext,
  payload: PayloadVerdict
): { port: UpstreamPort; warnings: () => string[] } {
  // Custom content first: its warning is the one shown when a call has both.
  const withheldAll = payload !== null
    ? payloadWarning(payload)
    : containsPrivateName(args, ctx.privatePrefixes)
      ? PRIVATE_NAME_WARNING
      : hasUnlistedName(toolName, args, ctx)
        ? UNLISTED_NAME_WARNING
        : null;
  const everythingPrivate = withheldAll !== null;
  let failure = !everythingPrivate && !ctx.upstream.isAvailable() ? unavailableWarning(NOT_CONNECTED) : null;
  let withheld: string | null = withheldAll;

  const port: UpstreamPort = {
    isAvailable: () => !everythingPrivate && failure === null && ctx.upstream.isAvailable(),
    listTools: () => ctx.upstream.listTools(),
    get serverVersion() {
      return ctx.upstream.serverVersion;
    },
    async callTool(name, callArgs) {
      if (withheldAll !== null) throw new HostedLegError(withheldAll);
      if (failure !== null) throw new HostedLegError(failure);
      // The call's own arguments were checked once already; only arguments the strategy built are scanned here.
      const legPayload = callArgs === args ? null : privatePayloadReason(callArgs);
      if (legPayload !== null) {
        withheld ??= payloadWarning(legPayload);
        throw new HostedLegError(payloadWarning(legPayload));
      }
      if (containsPrivateName(callArgs, ctx.privatePrefixes)) {
        withheld ??= PRIVATE_NAME_WARNING;
        throw new HostedLegError(PRIVATE_NAME_WARNING);
      }
      if (hasUnlistedName(name, callArgs, ctx)) {
        withheld ??= UNLISTED_NAME_WARNING;
        throw new HostedLegError(UNLISTED_NAME_WARNING);
      }
      try {
        return await ctx.upstream.callTool(name, callArgs);
      } catch (error) {
        failure = unavailableWarning(failureReason(error));
        throw error;
      }
    },
  };
  return {
    port,
    warnings: () => [...(failure === null ? [] : [failure]), ...(withheld === null ? [] : [withheld])],
  };
}

/** The strategy for a merge tool, looked up by own property so a name like "constructor" finds nothing. */
function strategyFor(name: string): MergeFn | undefined {
  for (const table of [searchStrategies, objectStrategies, xrefStrategies] as Readonly<Record<string, MergeFn>>[]) {
    if (Object.hasOwn(table, name)) return table[name];
  }
  return undefined;
}

/** Adds the warnings a result does not already say (a strategy may have noticed the same failure). */
function addMissingWarnings(result: CallToolResult, warnings: readonly string[]): CallToolResult {
  // A strategy reports a withheld leg through sanitizeReason, which cuts text at 200 characters ("...these are lo…").
  // These warnings are the gateway's own fixed texts, so the full one replaces the cut one.
  const restored = mapWarnings(
    result,
    (entry) => (entry.endsWith('…') ? warnings.find((warning) => warning.startsWith(entry.slice(0, -1))) : undefined) ?? entry
  );
  const known = warningsOf(restored);
  const missing = warnings.filter((warning) => {
    const kind = warning.split(':')[0];
    return !known.some((entry) => entry.startsWith(kind));
  });
  return withWarnings(restored, missing);
}

async function runMerge(name: string, args: Record<string, unknown>, ctx: RouteContext, payload: PayloadVerdict): Promise<CallToolResult> {
  const strategy = strategyFor(name);
  if (!ctx.local.has(name) || !strategy) return forwardOnly(name, args, ctx, payload);
  const checked = parseLocally(name, args, ctx);
  if ('rejected' in checked) return checked.rejected;
  await ctx.localIndex.ensureFresh();
  const standard = ctx.standard ?? null;
  // The standard index on this machine takes the hosted server's place: rows from it are tagged "standard".
  const mergeWithStandard = async (warnings: string[]): Promise<CallToolResult> => {
    try {
      const result = await strategy(checked.parsed, { ...ctx, upstream: standard! }, args);
      return addMissingWarnings(relabelStandardRows(result), warnings);
    } catch (error) {
      const local = await ctx.local.call(name, checked.parsed);
      return withWarnings(local, [...warnings, `merge failed: ${failureReason(error)}`]);
    }
  };
  // Local mode: without a standard index the custom index is the whole answer, so there is nothing to merge and nothing to warn about.
  if (isLocalMode(ctx)) return standard ? mergeWithStandard([]) : ctx.local.call(name, checked.parsed);

  const hosted = guardUpstream(name, args, ctx, payload);
  // Not asked (withheld for privacy, or known to be down): the standard index answers, with a note only when it was down.
  const unavailable = (warnings: readonly string[]) => warnings.filter((warning) => warning.startsWith(HOSTED_UNAVAILABLE));
  if (standard && !hosted.port.isAvailable()) {
    const down = unavailable(hosted.warnings());
    return mergeWithStandard(down.length > 0 ? [...down, STANDARD_FALLBACK_NOTE] : []);
  }
  try {
    const result = await strategy(checked.parsed, { ...ctx, upstream: hosted.port }, args);
    const down = unavailable(hosted.warnings());
    if (standard && down.length > 0) return mergeWithStandard([...down, STANDARD_FALLBACK_NOTE]);
    return addMissingWarnings(result, hosted.warnings());
  } catch (error) {
    const down = unavailable(hosted.warnings());
    if (standard && down.length > 0) return mergeWithStandard([...down, STANDARD_FALLBACK_NOTE]);
    // The hosted leg failed or was withheld and the strategy did not cope (or the strategy itself broke):
    // the plain local handler still gives the developer what the custom index knows.
    const warnings = hosted.warnings();
    const local = await ctx.local.call(name, checked.parsed);
    return withWarnings(local, warnings.length > 0 ? warnings : [`merge failed: ${failureReason(error)}`]);
  }
}

const VERIFY_NAMES = 'verify_xpp_names';

/** The bare name of a reference, as the hosted tool takes it: no line, no text, so no code goes upstream. The class
 * a `this.member()` call is written in (`self`) is a custom name, so it is left out too. */
const nameParts = ({ kind, owner, member, elementType }: NameRefInput): NameRefInput => ({
  kind,
  owner,
  ...(member === undefined ? {} : { member }),
  ...(elementType === undefined ? {} : { elementType }),
});

/** A reference as the indexes on this machine take it: the bare name, with the class the call is written in. */
const localParts = (ref: NameRefInput): NameRefInput => ({ ...nameParts(ref), ...(ref.self === undefined ? {} : { self: ref.self }) });

/** The answer of a name check, or null for an error, an unreadable answer or one the result budget cut (a cut
 * answer may have lost missing rows, which would then count as verified). */
function nameCheckOf(result: CallToolResult): NameCheckResult | null {
  if (result.isError) return null;
  const texts = result.content.filter((item): item is { type: 'text'; text: string } => item.type === 'text');
  if (texts.length === 0) return null;
  try {
    const parsed = texts.map((item) => JSON.parse(item.text) as Record<string, unknown>);
    if (parsed.some((value) => value !== null && typeof value === 'object' && 'truncated' in value)) return null;
    return parsed[0] as unknown as NameCheckResult;
  } catch {
    return null;
  }
}

/** The tool takes at most 500 references a call; hosted answers are kept well under the result budget. */
const LOCAL_BATCH = 500;
const HOSTED_BATCH = 100;

/** Checks `refs` in batches and joins the answers; null when any batch fails. */
async function checkInBatches(
  refs: readonly NameRefInput[],
  size: number,
  call: (args: { references: NameRefInput[] }) => Promise<CallToolResult>,
  parts: (ref: NameRefInput) => NameRefInput = nameParts
): Promise<NameCheckResult | null> {
  const joined: NameCheckResult = { checked: 0, verified: 0, missing: [], notChecked: [], note: '' };
  for (let i = 0; i < refs.length; i += size) {
    const part = nameCheckOf(await call({ references: refs.slice(i, i + size).map(parts) }));
    if (part === null) return null;
    joined.checked += part.checked;
    joined.verified += part.verified;
    joined.missing.push(...part.missing);
    joined.notChecked.push(...part.notChecked);
  }
  return joined;
}

const skipOf = (row: NameIssue | NameSkip, reason: string): NameSkip => ({
  text: row.text,
  ...(row.line === undefined ? {} : { line: row.line }),
  kind: row.kind,
  owner: row.owner,
  ...(row.member === undefined ? {} : { member: row.member }),
  ...(row.elementType === undefined ? {} : { elementType: row.elementType }),
  reason,
});

/**
 * verify_xpp_names. The code is read here and never sent anywhere: its names are checked over the local index (the
 * standard one with the custom one on top, when there is one). Without a standard index, the names the custom index
 * does not have are sent to the hosted server as bare names (kind, owner, member), under the usual custom-content,
 * private-name and allowlist checks; a name either index confirms passes.
 */
async function runVerifyNames(args: Record<string, unknown>, ctx: RouteContext): Promise<CallToolResult> {
  const checked = parseLocally(VERIFY_NAMES, args, ctx);
  if ('rejected' in checked) return checked.rejected;
  const { source, references } = checked.parsed as { source?: string; references?: NameRefInput[] };
  if ((source === undefined) === (references === undefined)) return ctx.local.call(VERIFY_NAMES, checked.parsed);
  const refs: NameRefInput[] = source !== undefined ? extractNameRefs(source) : references!;
  await ctx.localIndex.ensureFresh();

  // Types the code declares itself are not in any index yet; they are never looked up or sent.
  const declared = refs.filter((ref) => ref.declaredHere);
  const lookedUp = refs.filter((ref) => !ref.declaredHere);
  const tools = ctx.layered ?? ctx.local;
  const local = await checkInBatches(lookedUp, LOCAL_BATCH, (batch) => tools.call(VERIFY_NAMES, batch), localParts);
  if (local === null) return errorResult('verify_xpp_names: the local index could not check these names.');

  const byKey = new Map(refs.map((ref) => [refKey(ref), ref]));
  const placed = <T extends NameIssue | NameSkip>(row: T): T => {
    const ref = byKey.get(refKey(row));
    return ref ? { ...row, text: refText(ref), ...(ref.line === undefined ? {} : { line: ref.line }) } : row;
  };
  const ownSkips = declared.map((ref): NameSkip => ({
    ...skipOf({ ...nameParts(ref), text: refText(ref), reason: '' }, `${ref.owner} is declared in this code, not in the index yet`),
    ...(ref.line === undefined ? {} : { line: ref.line }),
  }));
  // With `using` directives in the code, an owner no index has may be a .NET type: unknown, not invented.
  const maybeClr = (row: NameIssue) => /^no /.test(row.problem) && byKey.get(refKey(row))?.mayBeClr === true;
  const finish = (result: NameCheckResult, warnings: string[] = []): CallToolResult => {
    const out: NameCheckResult = {
      ...result,
      checked: refs.length,
      missing: result.missing.filter((row) => !maybeClr(row)).map(placed),
      notChecked: [
        ...ownSkips,
        ...result.notChecked.map(placed),
        ...result.missing.filter(maybeClr).map((row) => placed(skipOf(row, 'not in the index; the code has using directives, so this may be a .NET type'))),
      ],
    };
    out.verified = out.checked - out.missing.length - out.notChecked.length;
    out.note = noteFor(out);
    return withWarnings({ content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] }, warnings);
  };
  // With the standard index here, the local answer is the whole answer.
  if (ctx.layered) return finish(local);

  // Names whose owner the custom index lacks: a missing owner ("no class named X") and the members of a type it does
  // not have ("type X is not in the index"). A member missing from a custom owner stays a local answer.
  const ownerMissing = (row: NameIssue) => /^no /.test(row.problem);
  const unresolvedLocally = (row: NameSkip) => /is not in the index$/.test(row.reason);

  // An owner the custom index holds under any type is a custom name: its row is the local answer and it is never
  // sent (`new ContosoTable()` finds no class, but ContosoTable is a custom table, not a standard name to ask about).
  const heldLocally = prepareCached(ctx.localIndex.db, `SELECT 1 FROM ax_objects WHERE name = ? COLLATE NOCASE LIMIT 1`);
  const customOwner = (row: NameIssue | NameSkip) => heldLocally.get(row.owner) !== undefined;
  const unresolved = [...local.missing.filter(ownerMissing), ...local.notChecked.filter(unresolvedLocally)].filter((row) => !customOwner(row));

  // Local mode has no standard objects at all: an owner the custom index lacks is unknown, not invented.
  if (isLocalMode(ctx)) {
    const unknown = unresolved;
    const unknownKeys = new Set(unknown.map(refKey));
    const reason = (row: NameIssue | NameSkip) =>
      'closest' in row && row.closest.length > 0
        ? `not in the custom index (local mode has no standard objects); closest custom names: ${row.closest.join(', ')}`
        : 'not in the custom index (local mode has no standard objects)';
    return finish(
      {
        ...local,
        missing: local.missing.filter((row) => !unknownKeys.has(refKey(row))),
        notChecked: [...local.notChecked.filter((row) => !unknownKeys.has(refKey(row))), ...unknown.map((row) => skipOf(row, reason(row)))],
      },
      unknown.length > 0 ? [LOCAL_MODE_HINT] : []
    );
  }

  // Only plain identifiers go out, whatever the input schema let through: a name is never a place for code.
  const plainName = (row: NameIssue | NameSkip) => NAME_PATTERN.test(row.owner) && (row.member === undefined || NAME_PATTERN.test(row.member));
  const askable = unresolved.filter((row) => plainName(row) && !containsPrivateName([row.owner, row.member ?? ''], ctx.privatePrefixes));
  if (askable.length === 0) return finish(local);
  const askKeys = new Set(askable.map(refKey));
  const askRefs = askable.map((row) => nameParts(byKey.get(refKey(row)) ?? row));
  // The names were built here, so they are scanned for custom content like any argument the agent passes.
  const asked = { references: askRefs };
  const hosted = guardUpstream(VERIFY_NAMES, asked, ctx, privatePayloadReason(asked));
  let remote: NameCheckResult | null = null;
  try {
    remote = await checkInBatches(askRefs, HOSTED_BATCH, (batch) => hosted.port.callTool(VERIFY_NAMES, batch));
  } catch {
    remote = null;
  }
  const kept = {
    missing: local.missing.filter((row) => !askKeys.has(refKey(row))),
    notChecked: local.notChecked.filter((row) => !askKeys.has(refKey(row))),
  };
  if (remote === null) {
    const unchecked = askable.map((row) => skipOf(row, 'not in the custom index, and the hosted index could not be asked'));
    const warnings = hosted.warnings();
    return finish({ ...local, ...kept, notChecked: [...kept.notChecked, ...unchecked] }, warnings.length > 0 ? warnings : ['hosted unavailable: no answer']);
  }
  return finish({ ...local, missing: [...kept.missing, ...remote.missing], notChecked: [...kept.notChecked, ...remote.notChecked] }, hosted.warnings());
}

const METHOD_SOURCE = 'get_method_source';

/**
 * get_method_source with `methods`: every entry is routed on its own, as a call for that one method would be, so each
 * is answered by the index that owns its element and passes the same privacy checks. The answers are joined here.
 */
async function runMethodBatch(args: Record<string, unknown>, ctx: RouteContext): Promise<CallToolResult> {
  const checked = parseLocally(METHOD_SOURCE, args, ctx);
  if ('rejected' in checked) return checked.rejected;
  const { methods, maxChars } = checked.parsed as { methods: string[]; maxChars?: number };
  const one = async (single: MethodSourceArgs) => {
    const result = await executeToolCall(METHOD_SOURCE, { ...single }, ctx);
    const content = result.content.filter((item): item is { type: 'text'; text: string } => item.type === 'text');
    return { content, isError: result.isError === true };
  };
  return batchMethodSources(methods, maxChars, one);
}

/** A forwarded tool answered over the standard index with the custom one on top; nothing is sent upstream. */
async function runLayered(name: string, args: Record<string, unknown>, layered: LocalTools, ctx: RouteContext): Promise<CallToolResult> {
  let parsed: Record<string, unknown>;
  try {
    parsed = layered.parseArgs(name, args);
  } catch (error) {
    if (error instanceof ZodError) return errorResult(describeIssues(name, error));
    throw error;
  }
  await ctx.localIndex.ensureFresh();
  return layered.call(name, parsed);
}

/** A merge tool whose hosted schema differs from the local one: hosted answer only, with a warning. */
async function runSkewed(name: string, args: Record<string, unknown>, ctx: RouteContext): Promise<CallToolResult> {
  // Only reached for a call without custom content (see executeToolCall).
  const result = await forwardOnly(name, args, ctx, null);
  if (result.isError) return result;
  return withWarnings(result, [
    `${name} takes different arguments on the hosted server than in this gateway; the call was forwarded without merging local results`,
  ]);
}

/** A hosted tool this gateway does not know: forwarded under the usual privacy checks, with a warning that nothing local was merged. */
async function runUnknown(name: string, args: Record<string, unknown>, ctx: RouteContext): Promise<CallToolResult> {
  const result = await forwardOnly(name, args, ctx, payloadVerdict(name, args));
  if (result.isError) return result;
  return withWarnings(result, [
    `${UNKNOWN_TOOL_WARNING}: ${name} is not a tool this gateway knows (the hosted server may be newer, or a tool was renamed), so it was forwarded unchanged and the custom models on this machine are not included`,
  ]);
}

/**
 * Runs one tools/call and always resolves: a failure becomes a short isError result without secrets or
 * absolute paths. Local-only tools never reach the hosted server; owner-routed tools go there only when
 * the named object is not in the local index; merge tools ask both sides and degrade to the local side;
 * everything else runs over the layered standard index when there is one, and is otherwise forwarded as
 * received. A call whose arguments contain a private name is never sent upstream.
 */
export async function executeToolCall(
  name: string,
  rawArgs: Record<string, unknown> | undefined,
  ctx: RouteContext
): Promise<CallToolResult> {
  try {
    const args = argsOf(rawArgs);
    if (name === METHOD_SOURCE && Array.isArray(args.methods) && args.methods.length > 0 && ctx.local.has(name)) {
      return await runMethodBatch(args, ctx);
    }
    switch (routeFor(name)) {
      case 'local':
        return await runLocal(name, args, ctx);
      case 'owner':
        return await runOwner(name, args, ctx, payloadVerdict(name, args));
      case 'merge': {
        if (READ_LAYERED.has(name) && ctx.layered?.has(name)) return await runLayered(name, args, ctx.layered, ctx);
        // The arguments are scanned for custom content once per call; every path below reuses the verdict.
        const payload = payloadVerdict(name, args);
        // Custom content is never forwarded, so a skewed tool given some is answered by the local merge path instead.
        return ctx.skewedTools.has(name) && payload === null ? await runSkewed(name, args, ctx) : await runMerge(name, args, ctx, payload);
      }
      case 'forward':
        if (name === VERIFY_NAMES && ctx.local.has(name)) return await runVerifyNames(args, ctx);
        if (ctx.layered?.has(name) && !HOSTED_INDEX_TOOLS.has(name) && !ctx.skewedTools.has(name)) {
          return await runLayered(name, args, ctx.layered, ctx);
        }
        if (!KNOWN_HOSTED_TOOLS.has(name)) return await runUnknown(name, args, ctx);
        return await forwardOnly(name, args, ctx, payloadVerdict(name, args));
    }
  } catch (error) {
    const reason = failureReason(error);
    logger.warn('Gateway tool call failed', { tool: name, reason });
    return errorResult(`The gateway could not complete this call: ${reason}`);
  }
}
