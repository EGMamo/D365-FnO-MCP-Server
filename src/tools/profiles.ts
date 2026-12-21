import type { McpServer } from '@modelcontextprotocol/server';

/**
 * Which tools a session lists. `full` (the default) is every tool the server registers, unchanged.
 * `core` is opt-in (D365_TOOL_PROFILE=core): only the high-frequency read tools below, so a client
 * that loads every tool description up front spends fewer tokens on them.
 */
export const TOOL_PROFILES = ['full', 'core'] as const;
export type ToolProfile = (typeof TOOL_PROFILES)[number];

/**
 * The core read tools: discovery, typed details, method source, references, labels, entities, security
 * paths, the best-practice check and docs search. Trace, telemetry, release-plan, generator and writer
 * tools are left out. get_task_guidance is listed only when the knowledge filter registers it.
 *
 * Every tool named in TOOL_FIRST_GUIDANCE must stay in this list (tests/toolProfile.test.ts).
 */
export const CORE_TOOL_NAMES: readonly string[] = Object.freeze([
  // Discovery
  'search_symbols',
  'list_objects',
  'get_index_stats',
  // Typed details
  'get_table_schema',
  'get_enum_values',
  'get_edt_details',
  'get_data_entity_details',
  'get_form_datasources',
  'get_class_hierarchy',
  'get_method_signature',
  'get_element_xml',
  // Code
  'get_method_source',
  'find_extensions',
  'find_field_access',
  'check_xpp_best_practices',
  'verify_xpp_names',
  // Dependencies
  'find_references',
  'find_usages',
  'get_usage_snapshot_status',
  'analyze_impact',
  // Labels
  'resolve_label',
  'search_labels',
  'search_labels_fts',
  'find_message_source',
  // Entities and security
  'get_entity_relationships',
  'get_security_object',
  'find_security_path',
  // Navigation
  'find_in_client',
  // Docs, workspace and knowledge
  'search_docs',
  'get_doc_page',
  'get_visual_studio_workspace',
  'get_task_guidance',
]);

const CORE = new Set(CORE_TOOL_NAMES);

/**
 * Core-profile wording for the core tools whose full description sends the caller to a tool that core
 * does not offer. Each entry replaces one exact phrase; `full` descriptions are never changed.
 * tests/toolProfile.test.ts fails when a core description names a tool core leaves out, or when a phrase
 * below no longer occurs in the description it edits (so an edit cannot go stale silently).
 */
export const CORE_DESCRIPTION_EDITS: Readonly<Record<string, readonly (readonly [string, string])[]>> = Object.freeze({
  get_form_datasources: [['For a query use get_query_datasources; for form methods get_method_source;', 'For form methods use get_method_source;']],
  list_objects: [['; for the package names use list_packages.', '.']],
  get_index_stats: [['; for changed source files use get_index_staleness.', '.']],
  get_data_entity_details: [['; for OData exposure, keys and granting roles use check_entity_odata_readiness.', '.']],
  get_entity_relationships: [['; for OData exposure check_entity_odata_readiness.', '.']],
  resolve_label: [['For another language use resolve_label_by_language; to find', 'To find']],
  check_xpp_best_practices: [['; for compiler BP results imported from build logs use get_bp_findings.', '.']],
  get_security_object: [['; to compare two roles diff_roles.', '.']],
  get_method_source: [['Finding code by text: search_code; field reads and writes', 'Field reads and writes']],
});

/** The description `name` is listed with under `profile`: unchanged in full, without pointers to non-core tools in core. */
export function describeForProfile(profile: ToolProfile, name: string, description: string): string {
  if (profile === 'full') return description;
  let text = description;
  for (const [from, to] of CORE_DESCRIPTION_EDITS[name] ?? []) text = text.replace(from, to);
  return text;
}

/** True when `name` is listed under `profile`. */
export function inToolProfile(profile: ToolProfile, name: string): boolean {
  return profile === 'full' || CORE.has(name);
}

/**
 * Runs `register` with `server.registerTool` patched so that a tool outside `profile` is not registered at all
 * (a client cannot list or call it), and a core tool gets its core description (describeForProfile). With `full` nothing is patched. Wrap the whole registration in it,
 * outermost, so the other registration wrappers bind to the patched function.
 */
export function registerWithToolProfile(server: McpServer, profile: ToolProfile, register: () => void): void {
  if (profile === 'full') {
    register();
    return;
  }
  const original = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  const patched = (...args: unknown[]) => {
    const [name, config] = args as [unknown, { description?: unknown } | undefined];
    if (typeof name !== 'string') return original(...args);
    if (!CORE.has(name)) return undefined;
    if (typeof config?.description === 'string') args[1] = { ...config, description: describeForProfile(profile, name, config.description) };
    return original(...args);
  };
  (server as unknown as { registerTool: typeof patched }).registerTool = patched;
  try {
    register();
  } finally {
    (server as unknown as { registerTool: typeof original }).registerTool = original;
  }
}
