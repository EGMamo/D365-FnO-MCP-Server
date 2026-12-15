import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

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
  // Docs, workspace and knowledge
  'search_docs',
  'get_doc_page',
  'get_visual_studio_workspace',
  'get_task_guidance',
]);

const CORE = new Set(CORE_TOOL_NAMES);

/** True when `name` is listed under `profile`. */
export function inToolProfile(profile: ToolProfile, name: string): boolean {
  return profile === 'full' || CORE.has(name);
}

/**
 * Runs `register` with `server.tool` patched so that a tool outside `profile` is not registered at all
 * (a client cannot list or call it). With `full` nothing is patched. Wrap the whole registration in it,
 * outermost, so the other registration wrappers bind to the patched function.
 */
export function registerWithToolProfile(server: McpServer, profile: ToolProfile, register: () => void): void {
  if (profile === 'full') {
    register();
    return;
  }
  const original = server.tool.bind(server) as (...args: unknown[]) => unknown;
  const patched = (...args: unknown[]) => (typeof args[0] === 'string' && !CORE.has(args[0]) ? undefined : original(...args));
  (server as unknown as { tool: typeof patched }).tool = patched;
  try {
    register();
  } finally {
    (server as unknown as { tool: typeof original }).tool = original;
  }
}
