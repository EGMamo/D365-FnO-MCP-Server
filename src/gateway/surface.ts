import { CORE_TOOL_NAMES } from '../tools/profiles.js';

/**
 * Every tool a hosted server of this version can list (D365_TOOL_PROFILE=full, write tools and the knowledge
 * filter on). tests/toolSurfaceSnapshot.test.ts fails when this list and the server's registrations differ, so a
 * tool added, renamed or removed on the server side has to be added here too.
 */
export const KNOWN_HOSTED_TOOL_NAMES: readonly string[] = Object.freeze([
  'analyze_batch_class',
  'analyze_impact',
  'analyze_sod_conflicts',
  'apply_table_extension_change',
  'check_entity_odata_readiness',
  'check_feature_impact',
  'check_xpp_best_practices',
  'convert_security_customizations',
  'create_class_extension',
  'create_coc_extension',
  'create_data_entity',
  'create_event_handler',
  'create_form_event_handler',
  'create_odata_action',
  'create_readonly_role_for_entities',
  'create_runbase_batch',
  'create_security_privilege',
  'create_sys_operation',
  'create_table_extension',
  'diff_roles',
  'find_extensions',
  'find_field_access',
  'find_in_client',
  'find_message_source',
  'find_n_plus_one',
  'find_references',
  'find_security_path',
  'find_slow_sql',
  'find_usages',
  'generate_kql_query',
  'generate_xpp_class',
  'get_bp_findings',
  'get_class_hierarchy',
  'get_data_entity_details',
  'get_doc_page',
  'get_edt_details',
  'get_element_xml',
  'get_entity_relationships',
  'get_enum_values',
  'get_form_datasources',
  'get_index_staleness',
  'get_index_stats',
  'get_method_signature',
  'get_method_source',
  'get_query_datasources',
  'get_query_patterns',
  'get_security_object',
  'get_table_schema',
  'get_task_guidance',
  'get_top_methods',
  'get_usage_snapshot_status',
  'get_visual_studio_workspace',
  'list_models',
  'list_objects',
  'list_packages',
  'list_trace_sessions',
  'resolve_business_term',
  'resolve_label',
  'resolve_label_by_language',
  'search_code',
  'search_docs',
  'search_labels',
  'search_labels_fts',
  'search_release_plans',
  'search_symbols',
  'search_trace',
  'verify_xpp_names',
  'write_table_extension',
]);

/** How the hosted tool list differs from the one this gateway was built for. Both lists are sorted. */
export interface SurfaceSkew {
  /**
   * Tools the gateway merges with or routes to the local index that the hosted server does not list. A hosted
   * server that lists only core tools (D365_TOOL_PROFILE=core) is not reported for the tools core leaves out.
   */
  missing: string[];
  /**
   * Hosted tools this gateway does not know. They are forwarded unchanged and never merged with the local
   * index, so their results leave out the custom models; a renamed merge tool shows up here and under missing.
   */
  unknown: string[];
}

const KNOWN = new Set(KNOWN_HOSTED_TOOL_NAMES);
const CORE = new Set(CORE_TOOL_NAMES);

/**
 * Compares the hosted tool names with what the gateway routes. `routed` are the tools the gateway merges or
 * answers by owner; `gatewayTools` are the names the gateway defines itself (they are never unknown).
 */
export function computeSurfaceSkew(
  hostedNames: Iterable<string>,
  routed: readonly string[],
  gatewayTools: Iterable<string>
): SurfaceSkew {
  const hosted = new Set(hostedNames);
  const own = new Set(gatewayTools);
  const unknown = [...hosted].filter((name) => !KNOWN.has(name) && !own.has(name)).sort();
  // A core-profile hosted server lists no tool outside core; the ones core leaves out are not missing.
  const hostedIsCore = hosted.size > 0 && [...hosted].every((name) => CORE.has(name) || !KNOWN.has(name));
  const missing = routed.filter((name) => !hosted.has(name) && (!hostedIsCore || CORE.has(name))).sort();
  return { missing, unknown };
}

/** One line for the log and for local_index_status; null when the surfaces agree. */
export function describeSurfaceSkew(skew: SurfaceSkew): string | null {
  if (skew.missing.length === 0 && skew.unknown.length === 0) return null;
  const parts: string[] = [];
  if (skew.missing.length > 0) {
    parts.push(`the hosted server does not list ${skew.missing.join(', ')}, which this gateway merges with the custom models`);
  }
  if (skew.unknown.length > 0) {
    parts.push(`it lists ${skew.unknown.join(', ')}, which this gateway does not know and forwards without the custom models`);
  }
  const renamed = skew.missing.length > 0 && skew.unknown.length > 0 ? ' A tool may have been renamed.' : '';
  return `The hosted tool surface differs from this gateway: ${parts.join('; ')}.${renamed} Update the gateway and the hosted server to the same version.`;
}
