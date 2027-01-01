// Explicitly reviewed hosted fields. New server options stay local until classified.
const routes = new Map<string, string[]>([
  ['analyze_batch_class', ['className']],
  ['analyze_impact', ['limit', 'maxDepth', 'name', 'type']],
  ['analyze_sod_conflicts', ['maxConflicts', 'presets', 'roles']],
  ['apply_table_extension_change', ['acknowledgeOfflineProject', 'changeId']],
  ['check_entity_odata_readiness', ['entityName', 'includeBusinessTerms', 'includeRelationships']],
  ['check_xpp_best_practices', ['methods', 'rules', 'minSeverity', 'objectName', 'objectType']],
  ['convert_security_customizations', ['include', 'includeDependencies', 'maxFiles', 'prefix']],
  ['create_class_extension', ['extensionName', 'targetClass']],
  ['create_coc_extension', ['extensionName', 'methods', 'targetClass']],
  ['create_data_entity', ['entityCategory', 'entityName', 'keyFields', 'publicCollectionName', 'publicEntityName', 'readOnly', 'table']],
  ['create_event_handler', ['event', 'handlerClass', 'kind', 'methodName', 'targetName', 'targetType']],
  ['create_form_event_handler', ['elementName', 'event', 'formName', 'handlerClass', 'scope']],
  ['create_odata_action', ['actionName', 'entityName', 'extensionName', 'instance', 'returnType']],
  ['create_readonly_role_for_entities', ['dutyName', 'entities', 'privilegeName', 'roleName']],
  ['create_runbase_batch', ['className', 'menuItemName']],
  ['create_security_privilege', ['name']],
  ['create_sys_operation', ['baseName', 'menuItemName']],
  ['create_table_extension', ['extensionName', 'targetTable', 'fields']],
  ['diff_roles', ['maxItems', 'roleA', 'roleB']],
  ['find_entities_for_table', ['field', 'language', 'limit', 'table']],
  ['find_extensions', ['element', 'limit', 'member', 'name', 'type']],
  ['find_field_access', ['access', 'field', 'maxObjects', 'objectType', 'table']],
  ['find_in_client', ['language', 'maxResults', 'query']],
  ['find_message_source', ['language', 'limit', 'usageLimit', 'text']],
  ['find_references', ['limit', 'name', 'type']],
  ['find_security_path', ['maxPaths', 'objectName', 'objectType']],
  ['find_usages', ['enumValue', 'field', 'limit', 'method', 'name', 'type']],
  ['generate_kql_query', ['className', 'endTime', 'scenario', 'startTime', 'timespan']],
  ['generate_xpp_class', ['className', 'extends', 'implements', 'isAbstract']],
  ['get_class_hierarchy', ['childLimit', 'className']],
  ['get_data_entity_details', ['entityName', 'includeBusinessTerms', 'includeRelationships', 'maxItems']],
  ['get_edt_details', ['edtName']],
  ['get_element_xml', ['maxChars', 'name', 'type']],
  ['get_entity_relationships', ['depth', 'entity', 'includeIncoming', 'language', 'limit']],
  ['get_enum_values', ['enumName', 'maxItems']],
  ['get_form_datasources', ['formName', 'maxItems']],
  ['get_index_staleness', ['limit', 'maxScan']],
  ['get_index_stats', []],
  ['get_method_signature', ['className', 'methodName']],
  ['get_method_source', ['maxChars', 'methodName', 'methods', 'objectName', 'objectType', 'owner']],
  ['get_query_datasources', ['maxItems', 'queryName']],
  ['get_query_patterns', ['entity', 'limit', 'slug', 'term']],
  ['get_security_object', ['flatten', 'maxItems', 'name', 'type']],
  ['get_table_schema', ['include', 'maxItems', 'tableName', 'xrefLimit']],
  ['get_task_guidance', ['task']],
  ['get_usage_snapshot_status', []],
  ['get_visual_studio_workspace', ['projectName']],
  ['list_models', []],
  ['list_objects', ['limit', 'offset', 'package', 'type']],
  ['list_packages', []],
  ['resolve_business_term', ['language', 'limit', 'term']],
  ['resolve_label', ['labelId']],
  ['resolve_label_by_language', ['labelId', 'language']],
  ['search_code', ['limit', 'objectName', 'objectType', 'query', 'regex']],
  ['search_labels', ['language', 'limit', 'query']],
  ['search_labels_fts', ['language', 'limit', 'query']],
  ['search_symbols', ['explain', 'limit', 'query', 'type']],
  ['verify_xpp_names', ['references']],
  ['write_table_extension', ['extensionName', 'modelName', 'packageName', 'projectName', 'tableName']],
]);
const identifier = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const slug = /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,127}$/;

function allowed(name: string, key: string, value: unknown): boolean {
  if (typeof value === 'boolean' || typeof value === 'number') return true;
  if (typeof value === 'string') {
    if (name === 'get_method_source' && (key === 'methodName' || key === 'owner')) {
      return value.length <= 256 && value.split('.').every(part => identifier.test(part));
    }
    if (name === 'generate_kql_query') {
      if (key === 'timespan') return /^\d{1,4}[dhm]$/.test(value);
      if (key === 'startTime' || key === 'endTime') {
        return /^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?(?:Z|[+-]\d\d:\d\d)?)?$/.test(value)
          && Number.isFinite(Date.parse(value));
      }
    }
    if (key === 'labelId') return /^@?[A-Za-z0-9_]{1,128}(?::[A-Za-z0-9_]{1,128})?$/.test(value);
    if (key === 'language' || key === 'slug' || key === 'task' || key === 'scenario') return slug.test(value);
    if (key === 'query' || key === 'name') {
      // AOT qualified names, including Type:Owner.Member and Enum::Value.
      return value.length <= 256 && value.split(/::|[.:]/).every(part => identifier.test(part));
    }
    return identifier.test(value);
  }
  if (!Array.isArray(value) || value.length > (name === 'verify_xpp_names' ? 4096 : 256)) return false;
  const nested = name === 'verify_xpp_names' && key === 'references' ? ['kind', 'owner', 'member', 'elementType']
    : name === 'create_table_extension' && key === 'fields' ? ['name', 'edt']
    : name === 'create_coc_extension' && key === 'methods' ? ['name'] : [];
  return value.every((item: unknown) => {
    if (typeof item === 'string') {
      return name === 'analyze_sod_conflicts' && key === 'presets' ? slug.test(item) : identifier.test(item);
    }
    return nested.length > 0 && typeof item === 'object' && item !== null && !Array.isArray(item)
      && Object.entries(item).every(([field, text]) => nested.includes(field) && typeof text === 'string' && identifier.test(text));
  });
}

export function canForward(name: string, args: Record<string, unknown>): boolean {
  const keys = routes.get(name);
  return !!keys && Object.entries(args).every(([key, value]) => keys.includes(key) && allowed(name, key, value));
}
