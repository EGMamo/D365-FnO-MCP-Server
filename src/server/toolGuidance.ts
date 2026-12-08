/**
 * Sent with the session instructions so that a client picks these tools before it greps the AOT XML on
 * disk. Clients that defer MCP tools (loaded only through a tool search) still show server instructions,
 * so this is where an agent learns that the tools exist and which one answers what.
 */
export const TOOL_FIRST_GUIDANCE = [
  'Use these tools before searching or reading the XML under PackagesLocalDirectory (rg, grep, Select-String): they answer from the indexed AOT metadata with exact names, faster than a file search.',
  'If your client defers MCP tools, load the ones you need with its tool search first (for example search_symbols, get_table_schema, get_method_source, find_extensions, find_field_access).',
  'Which tool answers what:',
  '- An object or member by name, or a name you half know: search_symbols (Object.member works, e.g. VendParameters.*; type TableExtension lists table extensions).',
  '- Table fields and properties: get_table_schema. Enum values: get_enum_values. EDT: get_edt_details. Data entity: get_data_entity_details. Form: get_form_datasources.',
  '- The X++ of one method: get_method_source. Chain of Command wrappers and event handlers: find_extensions.',
  '- Where a table field is read, written or compared (e.g. paymModeTable.FurtherPosting == NoYes::No): find_field_access. Who depends on an object: find_references (declared) or find_usages (compiler XRef).',
  "- A field's default on a new record: there is no field property for it; read the table's initValue with get_method_source and its wrappers with find_extensions (member initValue).",
  '- The XML of any element, extensions included: get_element_xml.',
  'Search the files only for what these tools do not return, and say that you did.',
].join('\n');
