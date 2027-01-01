import { ELEMENT_TYPES, NAME_REF_KINDS } from '../xpp/nameRefs.js';
import { SOD_PRESET_IDS } from '../security/sodPresets.js';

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

const flags = new Set(['acknowledgeOfflineProject', 'includeBusinessTerms', 'includeDependencies', 'readOnly',
  'instance', 'isAbstract', 'includeRelationships', 'includeIncoming', 'flatten', 'regex', 'explain']);
const counts = new Set(['limit', 'maxDepth', 'maxConflicts', 'maxFiles', 'maxItems', 'maxObjects', 'maxResults',
  'usageLimit', 'maxPaths', 'childLimit', 'maxChars', 'depth', 'maxScan', 'xrefLimit', 'offset']);
const qualified = (value: string) => value.length <= 256 && value.split('.').every(part => identifier.test(part));

function record(value: unknown, keys: string[]): value is Record<string, string> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.entries(value).every(([key, item]) => keys.includes(key) && typeof item === 'string' && identifier.test(item));
}

function reference(value: unknown): boolean {
  if (!record(value, ['kind', 'owner', 'member', 'elementType']) || !value.owner || !NAME_REF_KINDS.some(kind => kind === value.kind)) return false;
  if (value.elementType && !ELEMENT_TYPES.some(type => type === value.elementType)) return false;
  if (value.kind === 'element' && !value.elementType) return false;
  return ['type', 'new', 'element'].includes(value.kind) === (value.member === undefined);
}

type ListRule = [number, (item: unknown) => boolean, number?];
const id = (item: unknown) => typeof item === 'string' && identifier.test(item);
const lists = new Map<string, ListRule>([
  ['analyze_sod_conflicts.presets', [SOD_PRESET_IDS.length + 1, item => item === 'all' || SOD_PRESET_IDS.some(p => p === item), 1]],
  ['analyze_sod_conflicts.roles', [256, id]],
  ['check_xpp_best_practices.methods', [50, id]],
  ['check_xpp_best_practices.rules', [20, id]],
  ['convert_security_customizations.include', [200, id]],
  ['create_data_entity.keyFields', [50, id]],
  ['create_readonly_role_for_entities.entities', [256, id, 1]],
  ['generate_xpp_class.implements', [50, id]],
  ['get_table_schema.include', [2, item => item === 'methods' || item === 'references']],
  ['get_method_source.methods', [12, item => typeof item === 'string' && item.includes('.') && qualified(item), 1]],
  ['create_coc_extension.methods', [200, item => record(item, ['name']) && Boolean(item.name), 1]],
  ['create_table_extension.fields', [256, item => record(item, ['name', 'edt']) && Boolean(item.name && item.edt)]],
  ['verify_xpp_names.references', [4096, reference, 1]],
]);

function allowed(name: string, key: string, value: unknown): boolean {
  if (flags.has(key)) return typeof value === 'boolean';
  if (counts.has(key)) return typeof value === 'number' && Number.isSafeInteger(value) && value >= (key === 'offset' ? 0 : 1);
  const list = lists.get(name + '.' + key);
  if (list) {
    const [max, check, min = 0] = list;
    return Array.isArray(value) && value.length >= min && value.length <= max && value.every(check);
  }
  if (typeof value === 'string') {
    if (name === 'get_method_source' && (key === 'methodName' || key === 'owner')) {
      return qualified(value);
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
  return false;
}

export function canForward(name: string, args: Record<string, unknown>): boolean {
  const keys = routes.get(name);
  return !!keys && Object.entries(args).every(([key, value]) => keys.includes(key) && allowed(name, key, value));
}
