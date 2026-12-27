---
name: d365-xpp-code
description: Write or change X++ code for Dynamics 365 Finance and Operations, including requests in plain business words such as create or post a sales order, purchase order, journal, invoice or inventory movement, and customizations such as Chain of Command, table or form extensions and batch jobs. Grounds every class, table, method and field in the d365-fno MCP tools instead of memory.
---
# Writing X++ with the d365-fno tools

X++ APIs differ between application versions, and names that look right are often wrong. The `d365-fno` MCP
server indexes this installation's AOT metadata and the X++ source of standard and custom code. Every class,
table, method, field and enum value in your answer comes from it. If the d365-fno tools are not available in this
chat, say so and ask the developer to enable the d365-fno server in the tools picker; do not write the code from
memory.

## Steps

1. If the server offers `get_task_guidance`, call it with a short English summary of the task in standard business
   terms (for example "batch job that posts arrival journals and creates product receipts"). Leave out code,
   customer names and the names of custom objects: the hosted server answers this tool, so the text leaves this
   machine. Read each topic it returns (its `d365kb://` URI) and the standard methods it lists under `read` with
   one `get_method_source` call (`methods`): that is standard code doing the same job, so follow its call order. A server without it
   (the gateway in local mode, or the knowledge filter turned off) starts at step 2.
2. Map business words to objects. `search_symbols` takes a name you half know, `Object.member` (for example
   `SalesTable.initFrom*`) and plain words. If the server offers `resolve_business_term`, use it for terms such as
   "delivery address".
3. Read the objects you will use: `get_table_schema` for fields and indexes, `get_class_hierarchy` and
   `get_method_signature` for classes, `get_method_source` for X++ (several methods in one call with `methods`
   `["Object.method", ...]`, not one call each). A field's default on a new
   record is set in the table's `initValue`. If the server offers `search_code`, use it to find how standard code
   calls an API (for example `salesTable.initFromCustTable(`).
4. Before you extend an object, run `find_extensions` on it (with `member` for one method) to reuse the Chain of
   Command classes and event handlers that already exist. Never suggest overlayering. Write a wrapper
   with the method's parameters and types but without default values (`boolean _force`, not `boolean _force = false`),
   although `get_method_source` shows them: X++ does not allow them in a wrapper. Pass every parameter on to `next`.
5. Before you change a method or field, run `find_usages` or `find_references`, and `find_field_access` for a
   table field, and say who depends on it.
6. Draft the code. Then run `verify_xpp_names` on the final code exactly as you will show it (all of it, not a
   shortened snippet or a list of names) and replace every name it lists as missing with one it suggests or one you
   confirm with `search_symbols`. If you change the code afterwards, run it again. Run `check_xpp_best_practices` on
   the same code (pass it in `source`) and fix what it reports.
7. Never invent a label ID. Find a real one with `search_labels_fts` or `resolve_label`, or use a plain string and
   say a label is still needed.

## Answer

- For each part of the task, name the class and method or the table and method the code relies on, as the index
  returned them, with the model.
- Show X++ in code blocks. Prefer extensions, SysOperation for batch jobs, and one `ttsbegin`/`ttscommit` per
  business transaction.
- Say which parts no tool confirmed. Never present a name the tools did not return as confirmed. On a gateway in
  local mode (no hosted server) and without the standard index, standard names cannot be checked
  (`local_index_status` shows both): say which ones you used unconfirmed.
- End with the d365-fno tools you called, on one line.
