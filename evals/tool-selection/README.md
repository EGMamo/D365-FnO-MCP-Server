# Tool-selection benchmark (Wave 1)

Measures whether a model picks the right D365 FnO MCP tool for a request, on the eight tool families that are
easiest to confuse, and whether it answers without a tool when none fits. **Nothing here has been run against a
model.** Running it calls a paid (or local) model API; get the cost estimate approved before you do.

## Files

| File | What it is |
| --- | --- |
| `train.jsonl`, `validation.jsonl`, `test.jsonl` | The cases, one promptfoo test per line: `vars.prompt`, `vars.expected_tool` (`null` = answer without a tool), `vars.acceptable_tools` (other correct picks), `metadata.family`, `metadata.kind` (`direct` or `near-miss`), `metadata.split`. |
| `promptfooconfig.yaml`, `assert-tool.cjs` | promptfoo setup and the assertion (first tool call is the expected or an acceptable tool; no tool call for abstention cases). The provider is left commented out on purpose. |
| `tools.json` | The full-profile `tools/list` (MCP format), for `toolright --tools`. |
| `tools.openai.json`, `tools.core.openai.json` | The same tools as OpenAI function definitions, full and core profile. The supplied promptfoo cases require the full profile; core-specific expectations are not provided. |
| `toolright-prompts.json` | The non-abstention cases in toolright's prompt format (`validation` is named `validate` there). toolright requires an expected tool, so the 15 abstention cases are promptfoo-only. |

The generated files are rewritten by `npm run test:surface:update`; `tests/toolEvalDataset.test.ts` fails while
they differ from the source.

## Splits

135 cases: 15 per family, stratified 9 / 3 / 3 (train / validation / test), each family with near-miss prompts.

| Family | Tools | Train | Validation | Test |
| --- | --- | --- | --- | --- |
| `references-usages-impact` | `find_references`, `find_usages`, `analyze_impact` | 9 | 3 | 3 |
| `discovery-search-vs-list` | `search_symbols`, `list_objects` (and `list_packages`) | 9 | 3 | 3 |
| `typed-details-vs-raw-xml` | `get_table_schema`, `get_enum_values`, `get_edt_details`, `get_data_entity_details`, `get_form_datasources`, `get_element_xml` | 9 | 3 | 3 |
| `code-source-access-bp` | `get_method_source`, `find_field_access`, `check_xpp_best_practices`, `get_bp_findings` | 9 | 3 | 3 |
| `labels` | `resolve_label`, `resolve_label_by_language`, `search_labels`, `search_labels_fts`, `find_message_source` | 9 | 3 | 3 |
| `entities` | `get_entity_relationships`, `get_data_entity_details`, `check_entity_odata_readiness` | 9 | 3 | 3 |
| `security` | `get_security_object`, `find_security_path`, `analyze_sod_conflicts`, `diff_roles` | 9 | 3 | 3 |
| `generators-and-docs` | the `create_*` generators, `generate_xpp_class`, `search_docs` vs `search_symbols` | 9 | 3 | 3 |
| `no-tool-abstention` | none: chat, general knowledge, and requests that need a live environment | 9 | 3 | 3 |

Rules: tune descriptions on `train`, choose between candidates on `validation`, and report only on `test`. Never
copy a test prompt into a description. Object names in prompts are either standard objects or clearly custom
(`Contoso*`); they are requests, not index facts.

## $0 checks (run in `npm run check`)

`tests/toolEvalDataset.test.ts`: every named tool exists; ids are unique; no validation or test prompt repeats a
training prompt; each family and the abstention cases appear in all three splits; no superlatives in descriptions;
every tool in a family names a sibling; every pair of descriptions with a word overlap of 0.45 or more names the
other. `tests/toolSurfaceSnapshot.test.ts` keeps the surface stable and the description budget.

The tier-1 `toolright lint` (no model, no key) can also be run by hand:

```bash
npx toolright@0.0.3 lint --tools evals/tool-selection/tools.json
```

It reports 0 errors, 36 warnings and 129 notes (66 tools, with `search_code` from Wave 3), with no too-short
description (1 before Wave 1). 10 look-alike pairs have no cross-guidance (19 before Wave 1, 12 after it). In none
of the 10 are both tools in the same family above:

| Pair | toolright similarity |
|---|---:|
| `find_extensions` / `create_event_handler` | 53% |
| `list_objects` / `list_models` | 53% |
| `find_extensions` / `get_method_source` | 51% |
| `get_method_signature` / `get_form_datasources` | 50% |
| `create_data_entity` / `create_readonly_role_for_entities` | 50% |
| `find_extensions` / `create_class_extension` | 50% |
| `find_extensions` / `create_form_event_handler` | 49% |
| `get_class_hierarchy` / `create_coc_extension` | 49% |
| `get_class_hierarchy` / `get_method_signature` | 49% |
| `create_data_entity` / `create_odata_action` | 47% |

The other 26 warnings are 24 undocumented parameters, plus the word "best" in `check_xpp_best_practices` and
`get_bp_findings` (from "best practice", which `tests/toolEvalDataset.test.ts` allows). The 135 eval cases predate
`search_code` and do not test it.

## Running with a model (needs approval)

```bash
# promptfoo: uncomment one provider in promptfooconfig.yaml first
npx promptfoo@latest eval -c evals/tool-selection/promptfooconfig.yaml

# toolright: free with a local Ollama model, paid with a cloud one
npx toolright@0.0.3 eval -m ollama:<model> --prompts evals/tool-selection/toolright-prompts.json --tools evals/tool-selection/tools.json
```
