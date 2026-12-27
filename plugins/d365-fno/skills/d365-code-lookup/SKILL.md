---
name: d365-code-lookup
description: Answer questions about existing Dynamics 365 Finance and Operations code and metadata, such as what a table, class, form, data entity, EDT or enum contains, where a field is set or read, who calls a method, what extends an object, what a label ID says or where an infolog error comes from. Uses the d365-fno MCP tools instead of searching AOT XML files.
---
# Looking up D365 F&O code with the d365-fno tools

The `d365-fno` MCP server indexes this installation's AOT metadata (standard and custom models) and the X++ source
of their methods. Answer from it before you search or read the XML under PackagesLocalDirectory, and give exact
names with their model. If the d365-fno tools are not available in this chat, say so and ask the developer to
enable the d365-fno server in the tools picker.

## Which tool answers what

| Question | Tool |
| --- | --- |
| Find an object or member from part of its name | `search_symbols` (`CustTable`, `SalesTable.initFrom*`, type `TableExtension`) |
| Fields, indexes and properties of a table, view or map (its methods and who references it with `include`) | `get_table_schema` |
| Enum values, EDT details, data entity fields, form data sources | `get_enum_values`, `get_edt_details`, `get_data_entity_details`, `get_form_datasources` |
| A class's parents, children and methods; one method's parameters | `get_class_hierarchy`, `get_method_signature` |
| The X++ of one method, or of several in one call (`methods`) | `get_method_source` |
| Chain of Command wrappers and event handlers on an object or method | `find_extensions` |
| Who calls a method (compiler call sites) | `find_usages` |
| Metadata that points at an object, one level | `find_references` |
| Everything that breaks if an object changes | `analyze_impact` |
| Where a table field is read, written or compared | `find_field_access` |
| A field's default on a new record | `get_method_source` on the table's `initValue`, then `find_extensions` with member `initValue` |
| Text of a label ID such as `@SYS12345` | `resolve_label` |
| A label from words of its text | `search_labels_fts` |
| Where a message the user saw is raised | `find_message_source` with the message as shown, values included |
| Joins between entities | `get_entity_relationships` |
| Which entity loads or reads a table, or one of its fields | `find_entities_for_table` |
| Which roles and duties grant access to an object | `get_security_object`, `find_security_path` |
| Where a form, report, menu item or field is in the client | `find_in_client` with its name (a field as `Table.Field`) or the text on screen |
| Raw XML, only for what the typed tools lack | `get_element_xml` |

## Answer

- When a result says it is truncated or capped (`find_field_access` scans 200 objects unless you raise
  `maxObjects`), raise the limit and ask again, or say the list is partial.
- If a lookup finds nothing, say so and give the closest matches `search_symbols` returns. Never invent an
  object, field, method or label.
- If the answer depends on recent edits, check `get_index_stats` (or `local_index_status` on a gateway) and say
  when the index is older than the files.
- Search the files only for what the tools do not return, and say that you did.
- End with the d365-fno tools you called, on one line.
