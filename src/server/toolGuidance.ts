/**
 * Sent with the session instructions so that a client picks these tools before it greps the AOT XML on
 * disk. Clients that defer MCP tools (loaded only through a tool search) still show server instructions,
 * so this is where an agent learns that the tools exist and which one answers what.
 *
 * Every tool named here is in the core profile (src/tools/profiles.ts), so the guidance holds for both
 * profiles; tests/toolProfile.test.ts checks that.
 */
const TASK_LINE =
  '- Writing new code for a business process: get_task_guidance with the request first, read the standard methods it lists with get_method_source, and confirm every Class::method and Table.field you write with search_symbols "Object.member" before presenting the code.';

export const TOOL_FIRST_GUIDANCE = [
  'Use these tools before searching or reading the XML under PackagesLocalDirectory (rg, grep, Select-String): they answer from the indexed AOT metadata with exact names, faster than a file search.',
  'If your client defers MCP tools, load the ones you need with its tool search first (for example search_symbols, get_table_schema, get_method_source, find_extensions, find_field_access).',
  'Which tool answers what:',
  '- Finding an object: search_symbols first (a name you half know, Object.member such as VendParameters.*, type TableExtension for table extensions) -> then the typed get_* tool -> raw XML only through get_element_xml, for what the typed tool lacks.',
  '- Typed details: table fields and properties get_table_schema; enum values get_enum_values; EDT get_edt_details; data entity get_data_entity_details; form get_form_datasources.',
  '- The X++ of methods: get_method_source; read several in one call with methods ["Object.method", ...] instead of one call each. Chain of Command wrappers and event handlers: find_extensions.',
  '- Who depends on an object: declared metadata links one level deep -> find_references; compiler call sites (who calls X.method) -> find_usages; everything that breaks if it changes, walked transitively -> analyze_impact.',
  '- Where a table field is read, written or compared (e.g. paymModeTable.FurtherPosting == NoYes::No): find_field_access.',
  "- A field's default on a new record: there is no field property for it; read the table's initValue with get_method_source and its wrappers with find_extensions (member initValue).",
  '- Labels: an exact label ID (@SYS12345, @File:Id) -> resolve_label; words of a caption or text -> search_labels_fts (search_labels only for text inside words); a runtime message the user saw -> find_message_source.',
  TASK_LINE,
  'Search the files only for what these tools do not return, and say that you did.',
].join('\n');

/**
 * The same guidance for a gateway in local mode, which has no knowledge base and so no get_task_guidance: naming a
 * tool that is not offered sends the client looking for it.
 */
export const LOCAL_TOOL_FIRST_GUIDANCE = TOOL_FIRST_GUIDANCE.replace(
  TASK_LINE,
  '- Writing new code for a business process: find the standard class that already does it with search_symbols and search_code, read its methods with get_method_source in one call, and confirm every Class::method and Table.field you write with search_symbols "Object.member" before presenting the code.'
);
