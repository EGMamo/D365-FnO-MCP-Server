# Technical reference

This is the engineering reference for the D365 FnO MCP Server: what the components are, how data moves
between them, what the server exposes, and where each piece lives in the source. It is written for
contributors, reviewers and operators who need to know how the system works rather than how to use it.

For deep dives, this page links to the focused documents instead of repeating them:

| Topic | Document |
| --- | --- |
| Every environment variable and CLI flag | [README: Configuration](../README.md#configuration), [CLI reference](../README.md#cli-reference) |
| Design decisions, open findings and cleanup plan | [architecture.md](architecture.md) |
| Bundle format, manifest and pointer semantics | [azure-artifact-contract.md](azure-artifact-contract.md) |
| Hybrid gateway routing table and privacy rules | [hybrid-gateway.md](hybrid-gateway.md) |
| Azure resources and why they were chosen | [azure-resource-guide.md](azure-resource-guide.md), [infra/README.md](../infra/README.md) |
| How to deploy and operate it | [deployment-guide.md](deployment-guide.md), [operations-runbook.md](operations-runbook.md) |

## 1. What the system is

The server is a **code intelligence service** for Dynamics 365 Finance & Operations. It reads the AOT XML that
makes up an F&O application (`PackagesLocalDirectory`), stores a normalized, searchable copy of it in SQLite, and
exposes that copy to AI coding assistants through the [Model Context Protocol](https://modelcontextprotocol.io)
over Streamable HTTP.

It does **not** connect to a running F&O environment, read business data or execute queries against one. Generated
X++, AOT XML and KQL are returned as text for a person (or the agent, with the person's review) to save and run.

Three properties shape the design:

1. **Grounded answers.** Tools resolve every AOT name against the index and report what did not resolve.
   Generators fail closed rather than emit code for objects that do not exist.
2. **The standard application is indexed only in Azure.** A scheduled worker builds the standard index from the
   environment's own SDK and publishes it as an immutable, validated bundle. Developer machines index only their
   own custom models.
3. **Custom code never leaves the developer's machine.** The hybrid gateway merges the local custom index with the
   hosted one, and forwards to the hosted server only the caller's original tool arguments.

## 2. Components

```mermaid
flowchart LR
  subgraph DEV["Developer machine"]
    AGENT["AI agent<br/>(Copilot, Claude Code, Cursor…)"]
    VSX["Visual Studio extension<br/>(C#, optional)"]
    GW["gateway<br/>127.0.0.1:3101"]
    CIDX[("custom index<br/>SQLite")]
    CODE["custom models<br/>(AOT XML)"]
    AGENT -- "MCP + bearer token" --> GW
    VSX -- "starts / supervises" --> GW
    GW --> CIDX
    CODE -- "indexed + watched" --> CIDX
  end

  subgraph AZ["Azure (one environment)"]
    API["serve<br/>App Service container"]
    REG[("key registry<br/>d365-keys")]
    ART[("bundles + pointers<br/>d365-artifacts")]
    WORKER["Windows worker VM<br/>acquire → prepare-bundle"]
    LA["Logic App scheduler"]
    DV["Dataverse / Dev Tools<br/>(SDK download)"]
    API -- "poll every 5 s" --> REG
    API -- "pull active bundle at start" --> ART
    WORKER -- "publish + promote" --> ART
    DV --> WORKER
    LA -- "start, run, deallocate" --> WORKER
  end

  GW -- "HTTPS + developer key<br/>(hosted mode only)" --> API
  OP["Operator"] -- "/admin or keys CLI<br/>(admin key)" --> API
```

| Component | Runs as | Entry point | Responsibility |
| --- | --- | --- | --- |
| **API server** | `serve` in the Docker image on App Service (or any container host) | `src/server/start.ts` | Materializes the active bundle, opens it read-only, serves MCP over HTTP with API-key auth |
| **Acquisition worker** | `acquire` on a Windows VM, started by a Logic App | `src/indexer/acquisitionWorker.ts`, `src/cli/acquire-command.ts` | Downloads the SDK for the environment's version, runs `prepare-bundle`, validates, publishes, promotes |
| **Bundle builder** | `prepare-bundle` (a step of `acquire`) | `src/cli/prepare-bundle-command.ts` | Indexes the acquired SDK into a new SQLite file and writes the bundle options |
| **Hybrid gateway** | `gateway` on the developer machine (CLI or inside the VS extension) | `src/gateway/server.ts` | Indexes custom models locally, forwards to the hosted API, merges results |
| **Visual Studio extension** | VSIX in Visual Studio 2022 17.14+ / 2026 | `vs-extension/src/D365FnoMcp.Extension` | Owns the loopback `d365-fno` MCP entry, stores the key in Credential Manager, adds workspace tools |
| **Operator CLI** | `d365-fno-mcp-server` on an operator machine | `src/index.ts` | `setup --deploy`, `keys`, `artifact`, the optional importers |

### Two npm packages

| | Operator package | Developer package |
| --- | --- | --- |
| Name / binary | `d365-fno-mcp-server` | `d365-fno-mcp-client` / `d365-fno-mcp` |
| Entry | `src/index.ts` | `src/clientIndex.ts` |
| Commands | all (19, see `src/index.ts`) | `setup`, `gateway`, `doctor`, `help`, `version` |
| Built by | `npm run build` | `npm run pack:client` (`dist-client/*.tgz`) |

`tests/packageBoundary.test.ts` fails the build when the developer entry can reach server start-up, the key
registry, `keys`, `deploy`, the worker commands, the knowledge filter, the artifact stores or any `@azure/*` package.

## 3. Source layout

| Folder | Responsibility |
| --- | --- |
| `src/index.ts`, `src/clientIndex.ts` | CLI entry points (operator, developer). Commands are imported lazily so `doctor` and `setup` never load the server or its strict config validation |
| `src/config.ts`, `src/configLoader.ts` | Server environment, validated with `zod`. Validation is eager and exits the process on error, so gateway code must never import it |
| `src/server/` | Express app and Streamable HTTP transport, API-key auth, key registry (file / Azure Blob), `/admin` page and routes, `/status`, artifact start-up, session tool guidance |
| `src/indexer/` | SQLite schema and queries (`db.ts`), AOT XML scanner and parser, index build, label parsing, artifact contract / bundle / pointers, Azure Blob store, acquisition worker, all optional importers (XRef, traces, BP, docs, release plans, OData metadata), glossary and semantic layer |
| `src/tools/` | MCP tool handlers, one file per area. Handlers stay thin; queries live in `src/indexer/` |
| `src/gateway/` | Hybrid gateway: `config.ts` (its own zod config), `localIndex.ts`, `layeredIndex.ts`, `localTools.ts`, `upstream.ts`, `router.ts`, `merge.ts`, `strategies/` |
| `src/knowledge/` | Knowledge-base filter: local ONNX embedding model, topic matching, `digest` |
| `src/workspace/` | Visual Studio solution / `.rnrproj` discovery, model and package resolution, file targets for generated files, offline write safety |
| `src/xpp/` | Lightweight X++ scanner and best-practice / field-access / extension-point analysis |
| `src/security/` | Security model (role → duty → privilege → entry point) and the security-configuration converter |
| `src/validation/` | Grounding: resolving names against the index and reporting the unresolved ones |
| `src/cli/` | `setup`, `doctor`, `deploy` walkthrough, `keys`, `artifact`, the worker commands and every importer command |
| `d365-fno-assistant-knowledge/` | Curated knowledge-base topics (`resources/`) and query-pattern recipes (`query-patterns/`) |
| `agents/` | Prebuilt agent definitions. Edit `agents/source/*`, then `npm run build:agents` |
| `infra/` | Bicep for one Azure environment (`main.bicep` + `modules/`) |
| `scripts/` | Azure deploy / post-deploy / pause / rollback / GitHub trust (PowerShell 7), deploy smoke test, worker scripts, packaging and benchmark scripts |
| `vs-extension/` | C# Visual Studio extension (`D365FnoMcp.Core`, `D365FnoMcp.Extension`) and its xUnit tests |
| `tests/` | Vitest suite, including golden-master outputs (`tests/__golden__/`) |

## 4. Data model

The index is one SQLite file opened through Node's built-in `node:sqlite` (`DatabaseSync`), so there is no native
module to compile. The schema version is `INDEX_SCHEMA_VERSION` in `src/indexer/db.ts` (currently 3). Schema changes
are additive: an older index keeps working and is upgraded by the next incremental pass.

| Group | Tables | Filled by |
| --- | --- | --- |
| Core AOT | `ax_objects` (one row per element; optional `raw_xml`), `ax_fields`, `ax_methods`, `ax_properties`, `ax_relations`, `ax_enum_values`, `ax_datasources`, `ax_form_controls`, `ax_menu_elements` (entries of menus and menu extensions), `ax_form_layout` (form designs at full depth, with bound fields and menu items), `ax_caption_sources` (field group labels, enums and view bindings behind captions), `ax_extension_points`, `ax_xref` (references derived from XML) | Index build |
| Labels | `ax_labels`, `ax_label_sources`, `ax_label_refs` | Index build |
| Security | `ax_security_grants` | Index build |
| Full-text search | `ax_fts`, `ax_labels_fts`, `ax_doc_sections_fts` (FTS5 virtual tables kept current by triggers) | Index build / `index-docs` |
| Metadata | `ax_meta` (schema version, build time, application version and its source, …) | Index build |
| Compiler usages | `ax_usage_refs`, `ax_usage_snapshot` | `index-xref` |
| Best practices | `ax_bp_findings`, `ax_bp_snapshot` | `index-bp` |
| Performance traces | `ax_trace_imports`, `ax_trace_sessions`, `ax_trace_methods`, `ax_trace_sql` | `index-trace` |
| OData metadata | `ax_odata_imports`, `ax_odata_entity_types`, `ax_odata_navigation` | `index-odata-metadata` |
| Release plans | `ax_release_plan_imports`, `ax_release_plans` | `index-release-plans` |
| Documentation | `ax_doc_sources`, `ax_doc_pages`, `ax_doc_sections` | `index-docs` |

### How an index pass works

1. **Scan.** Only `<Package>/<Model>/Ax<Type>/` is read (never `bin/` or `XppMetadata/`). Files whose path and
   modification time are unchanged are skipped.
2. **Parse.** `fast-xml-parser` turns each element into rows; files are read ahead of parsing and written 500 per
   transaction.
3. **Labels.** `AxLabelFile/LabelResources/<lang>/<file>.<lang>.label.txt`, tracked by mtime like objects. Labels are
   stored without the `@` (`MyLabels:Greeting`, `SYS1`).
4. **Collisions.** When two files declare the same type and name, one is kept by a fixed rule (lowest package, then
   model, then path, case-insensitive ordinal) and the collision is counted.
5. **Prune.** Rows whose source file disappeared are removed at the end of a full pass, guarded so that a scan that
   overlaps less than half of the previous objects, finds nothing, or has parse errors cannot wipe the index
   (`D365_BYPASS_PRUNE_GUARD=1` lifts only the overlap guard).
6. **FTS.** Triggers update FTS row by row; a first build or `--force` rebuilds FTS once at the end.

## 5. Index lifecycle in hosted mode

```text
Logic App (schedule, UTC hours)
  └─ start worker VM → Run Command: node …/index.js acquire --config acquisition.json --run-id scheduled-<time>
       ├─ acquire      scripts/worker/acquire-ude-sources.ps1
       │                 Key Vault secret → Dataverse (F&O version) → Dev Tools (X++ SDK, VSIX, XRef backup)
       │                 per-version cache, sources.json with size + SHA-256 of every file
       ├─ build        prepare-bundle: index the SDK into a NEW SQLite file, write bundle options
       ├─ bundle       immutable directory: manifest.json + d365_index.db + validation-report.json
       ├─ validate     integrity, schema, counts, path sanitization, 4-part version, capabilities, hashes
       ├─ publish      acquisition lease → create-only uploads, each verified
       ├─ promote      conditional (ETag + revision) write of deployment-pointers.json
       └─ cleanup      work dir removed; old bundles pruned (keep active, previous, rolled-back-from, newest 2, <24 h)
  └─ deallocate worker VM (always)
```

- Every run writes `<runsRoot>/<runId>/status.json` with per-phase state, the bundle ID, every validation check and
  the promoted pointer revision. Reusing a run ID after success is a no-op; after failure it starts a numbered retry.
- Any failed check stops promotion and leaves the active pointer untouched.
- A rollback records a hold: later scheduled runs publish but do not promote until `artifact promote` or
  `artifact clear-rollback`.
- Hosted bundles carry **no compiler usage data**: the worker records the XRef backup for provenance but has no SQL
  Server to restore it. `get_usage_snapshot_status` answers `not-imported`, and an empty `find_usages` result does
  not prove an object is unused.

The bundle and pointer formats are specified in [azure-artifact-contract.md](azure-artifact-contract.md).

### API start-up (`D365_ARTIFACT_SOURCE=azure-blob`)

1. The HTTP listener starts **unready**: `/health` → `503 {"status":"starting"}`, `/live` → `200`, MCP → `503`.
2. Read `deployment-pointers.json` with the API's managed identity (Storage Blob Data Reader) and pin revision + ETag.
3. Remove interrupted downloads and superseded bundles; check free disk against the manifest sizes.
4. Download the pinned bundle into staging with size, SHA-256 and ETag checks (or revalidate an existing copy).
5. Validate manifest, hashes, compatibility, provenance, validation report and SQLite integrity; atomically activate
   the database at `D365_INDEX_DB_PATH` (a hard link when on the same mount).
6. Open read-only, run a representative query, report ready.

Any failure logs `Artifact startup failed; refusing to serve` and exits with code 1 so the platform restarts the
replica. A promotion reaches a replica only when it restarts.

## 6. HTTP interface

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /live` | none | Liveness: `200` whenever the process serves HTTP. Not rate limited |
| `GET /health` | none | Readiness: `503 {"status":"starting"}` until the index is open, then `200 {"status":"ok","version":…}`. Not rate limited |
| `GET /status` | API key | What this replica serves: index version and build time, activated bundle ID / revision, server version, session counts. Counts against the rate limit |
| `POST`, `GET`, `DELETE /mcp` | API key | MCP Streamable HTTP (sessions, server-sent events, session end) |
| `/admin` (page + JSON routes) | admin key, HTTPS only | Create, list and revoke developer keys. 20 requests a minute per address |

Request pipeline on the server (`src/server/httpTransport.ts`):

```text
Host allowlist (D365_ALLOWED_HOSTS) → per-IP rate limit → /admin (own body parser, admin key)
→ JSON body parser (1 MB) → /health, /live → API-key auth (fixed keys, then registry digests)
→ /status, x-d365-index-version header → readiness gate → JSON-RPC shape check → request timeout → /mcp sessions
```

**Authentication.** A key is sent as `X-API-Key: <key>` or `Authorization: Bearer <key>`. Fixed keys come from
`MCP_API_KEYS` (`name=key`, at least 32 characters each) or the legacy `MCP_API_KEY`; developer keys come from the
key registry (`MCP_KEY_REGISTRY=file|azure-blob`), which stores only SHA-256 fingerprints and is re-read every
5 seconds. Comparisons are constant-time and only key **names** are logged. A session is bound to the key that
opened it and is closed when that key is revoked.

**Limits.** `RATE_LIMIT_MAX_REQUESTS` per `RATE_LIMIT_WINDOW_MS` per client IP; `MAX_CONCURRENT_SESSIONS` (503 when
full); `MAX_SESSIONS_PER_API_KEY` (429); `SESSION_IDLE_TIMEOUT_MS` (swept every 60 s); `MCP_REQUEST_TIMEOUT_MS`.
Client IPs come from the socket unless `TRUST_PROXY_HOPS` > 0 *and* the direct peer is loopback or private.

**Protocol eras.** 2025-era clients (`initialize`, then `Mcp-Session-Id`) get a session and the session limits
above. A request carrying the 2026-07-28 per-request envelope is served without a session by the SDK's
`createMcpHandler`; its per-caller state (knowledge-filter task, pending write previews) is kept per API key
digest, dropped after 30 minutes idle (`src/server/callerState.ts`). List-change notices reach those clients on
their `subscriptions/listen` stream.

**Version negotiation.** A client may send `X-D365-Client-Sdk-Version: a.b.c.d` on `initialize`. The session's MCP
`instructions` then state the indexed version and warn when the client's build is older (different release wave),
or note revision drift or a newer client. Nothing is blocked. Ready responses carry `x-d365-index-version`.

## 7. MCP surface

All tools are registered with MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
`openWorldHint`). Every tool is read-only except the two write tools.

| Area | Tools | Source |
| --- | --- | --- |
| Metadata | `search_symbols`, `list_objects`, `list_packages`, `list_models`, `get_table_schema`, `get_class_hierarchy`, `get_method_signature`, `get_enum_values`, `get_edt_details`, `get_form_datasources`, `get_query_datasources`, `get_data_entity_details`, `get_element_xml`, `find_references`, `find_extensions`, `analyze_impact`, `find_usages`, `get_usage_snapshot_status`, `get_index_stats`, `get_index_staleness` | `tools/metadata.ts`, `tools/impact.ts` |
| Labels | `resolve_label`, `resolve_label_by_language`, `search_labels`, `search_labels_fts`, `find_message_source` | `tools/labels.ts` |
| Semantic layer | `get_entity_relationships`, `resolve_business_term`, `get_query_patterns` | `tools/semantic.ts`, `tools/queryPatterns.ts` |
| Navigation | `find_in_client` | `tools/navigation.ts` |
| Security | `get_security_object`, `find_security_path`, `analyze_sod_conflicts`, `diff_roles`, `convert_security_customizations` | `tools/security.ts` |
| Data entities / agent exposure | `check_entity_odata_readiness`, `create_data_entity`, `create_security_privilege`, `create_readonly_role_for_entities`, `create_odata_action` | `tools/entities.ts` |
| X++ generators | `create_coc_extension`, `create_table_extension`, `create_class_extension`, `create_event_handler`, `create_form_event_handler`, `generate_xpp_class`, `create_runbase_batch`, `create_sys_operation` | `tools/generators.ts` |
| Code quality | `get_method_source`, `check_xpp_best_practices`, `verify_xpp_names`, `find_field_access`, `get_bp_findings` | `tools/codeQuality.ts` |
| Performance traces | `list_trace_sessions`, `find_n_plus_one`, `find_slow_sql`, `get_top_methods`, `search_trace` | `tools/traces.ts` |
| Batch and telemetry | `analyze_batch_class`, `generate_kql_query` | `tools/telemetry.ts` |
| Release plans | `search_release_plans`, `check_feature_impact` | `tools/releasePlans.ts` |
| Documentation | `search_docs`, `get_doc_page` | `tools/docs.ts` |
| Knowledge base | `get_task_guidance` (when `D365_KNOWLEDGE_FILTER=1`), resource `d365kb://{slug}`, prompt `d365_pattern_assistant` | `tools/knowledge.ts`, `src/knowledge/` |
| Workspace | `get_visual_studio_workspace` | `tools/workspace.ts` |
| Write (opt-in) | `write_table_extension`, `apply_table_extension_change` (only with `D365_ENABLE_WRITE_TOOLS=1`; never hosted) | `tools/writers.ts` |
| Gateway-only | `local_index_status` | `gateway/localTools.ts` |
| VS extension-only | `workspace_get_context`, `workspace_add_to_project`, `workspace_build_project` | `vs-extension/` |

Tools that depend on an optional import (traces, BP findings, docs, release plans, XRef usages) only have data
after the matching `index-*` command has run against that index. Check before trusting an empty answer: the trace
tools say when no trace data was imported, and `get_usage_snapshot_status` reports whether compiler usages exist
(`not-imported` on every hosted bundle today).

**Generated files.** Every generator returns, as its last content item, `{"generatedFiles":[{aotType, name,
content, target?}]}`. Nothing is written by the server; the agent saves the files with its own editing tools so the
change shows up as a normal diff. `target` (absolute path, package, model, project item, `exists`, `inProject`,
`writable`) is added only where `D365_CUSTOM_METADATA_DIR` is set, which is never on the hosted server.

**Knowledge filter.** With `D365_KNOWLEDGE_FILTER=1` (default), index tool results are matched against the curated
topics in `d365-fno-assistant-knowledge/resources/` with a local `all-MiniLM-L6-v2` ONNX model (`fetch-model`
downloads it, hash-pinned; the Docker image bakes it in) and carry the relevant notes.

## 8. Hybrid gateway

The gateway (`gateway` command, default `127.0.0.1:3101`, bearer token stored beside the custom index) answers MCP
from three kinds of route, defined in `src/gateway/router.ts`:

| Route kind | Behaviour | Examples |
| --- | --- | --- |
| Local-only | Answered from the custom index alone | `local_index_status`, `get_visual_studio_workspace` |
| Owner-routed | Answered locally when the custom index holds the named object, by the hosted server otherwise | `get_enum_values`, `get_edt_details`, `get_method_signature`, `get_method_source`, `get_element_xml`, `get_data_entity_details`, `get_security_object`, the CoC / extension / event-handler generators; `check_xpp_best_practices` (always local when given pasted source) |
| Merged | Asked of both sides; rows tagged `local` / `hosted`, de-duplicated and ranked | `search_symbols`, `list_objects`, label tools, `get_table_schema`, `get_class_hierarchy`, `find_references`, `find_extensions`, `find_usages`, `find_field_access`, `analyze_impact` |
| Forwarded | Everything else goes to the hosted server with the caller's original arguments | security paths, traces, release plans, docs, telemetry |

Privacy rules enforced in code and covered by tests: the gateway sends upstream only the caller's own arguments,
never anything read from the local index or files, and never sends a name that starts with one of
`D365_GATEWAY_PRIVATE_PREFIXES`. Without `D365_HOSTED_MCP_URL` it runs in **local mode** and offers only the tools it
can answer. The full routing table, failure modes and refresh rules are in [hybrid-gateway.md](hybrid-gateway.md).

## 9. Security model

| Concern | Control |
| --- | --- |
| Who can call the API | Named API keys (fixed or registry); constant-time compare; per-session key binding; revocation closes sessions within ~5 s on every replica |
| Who can manage keys | Admin key only (`keys reset-admin` with Azure access to `d365-keys`); `/admin` HTTPS-only and rate limited |
| What the API identity can do | Read `d365-artifacts`, read/write `d365-keys`, read its own Key Vault, pull from ACR. It cannot acquire SDKs or promote bundles |
| What the worker identity can do | Write `d365-artifacts`, `d365-sources`, `d365-operations`; read its own Key Vault. No public endpoint |
| Secrets | No SAS tokens or account keys anywhere (Shared Key disabled); secrets live in Key Vault; connection strings only from env, never logged |
| Writes to code | Off by default; refused in hosted mode; only inside `D365_CUSTOM_METADATA_DIR` and only for `D365_WRITABLE_MODELS` |
| Network | Private endpoints for Storage, Key Vault and ACR; deny-all inbound NSGs; worker has no public IP; optional `allowedIngressCidrs` |
| Integrity | Content-addressed bundles, SHA-256 per file, create-only uploads, ETag-conditional pointer writes, validate-before-promote and validate-before-serve |
| DNS rebinding | `D365_ALLOWED_HOSTS` restricts the Host header |

See also [SECURITY.md](../SECURITY.md) and the [Responsible AI and security FAQ](responsible-ai-faq.md).

## 10. Observability

- **Logs.** `src/utils/logger.ts` writes one JSON object per line to **stderr** (stdout is reserved), at
  `MCP_LOG_LEVEL` (`DEBUG`…`FATAL`, or `SILENT`). Keys, tokens, SAS query strings and connection strings are never
  logged; key **names** are. On App Service the container's stderr flows to Log Analytics.
- **Health.** `/live` (liveness), `/health` (readiness), `/status` (authenticated facts), Docker `HEALTHCHECK` on
  `/health` with a 300 s start period.
- **Azure alerts** (`infra/modules/alerts.bicep`): API health, availability of `/live`, 5xx, CPU, memory, 401
  bursts, Blob authorization failures, worker run failure, index freshness. Responses are in the
  [operations runbook](operations-runbook.md#alerts).
- **Worker evidence.** `status.json` and per-step logs under `<runsRoot>\<runId>\`.

## 11. Versioning and compatibility

| Item | Where it is defined | Checked by |
| --- | --- | --- |
| Server version | `package.json`, `src/version.ts` | `/health`, `/status`, bundle compatibility |
| Index schema version | `INDEX_SCHEMA_VERSION` in `src/indexer/db.ts` | Bundle validation and API start-up |
| Bundle contract | `d365-fno-index-bundle` v1, `src/indexer/artifactContract.ts` | Worker, `artifact` commands, API start-up |
| Required capabilities | `D365_ARTIFACT_REQUIRED_CAPABILITIES`, `src/indexer/capabilityCoverage.ts` | Promotion and start-up |
| F&O application version | Four-part, from the UDE path or `D365_APP_VERSION`, stored in `ax_meta` | Session instructions, `/status`, header |
| VS extension version | `vs-extension/Directory.Build.props`, stamped by the release workflow | Visual Studio update rules |

Changes are recorded in [CHANGELOG.md](../CHANGELOG.md) (Keep a Changelog, SemVer).

## 12. Extending the server

### Adding a read-only tool

1. Put the query in `src/indexer/` (or reuse one); keep the handler in `src/tools/<area>.ts` thin.
2. Register it with `server.tool(name, description, zodShape, READ_ONLY_TOOL, handler)`; the annotations argument is
   mandatory (`tests/toolAnnotations.test.ts`).
3. Validate every input with `zod`, resolve every AOT name against the index and report unresolved names.
4. Bound the output (`src/tools/bounds.ts`) so a large index cannot produce an unbounded response.
5. Decide the gateway route: add the name to the right list in `src/gateway/router.ts` (and a merge strategy if it
   merges), update the routing table in [hybrid-gateway.md](hybrid-gateway.md), and add a test. A tool that is not
   read-only must not be registered in `src/gateway/localTools.ts`.
6. Run `npm run test:golden:update` to record its golden output, and document it in the README tool list.

### Adding an importer

Add a `src/cli/index-<name>-command.ts`, a `case` in `src/index.ts`, its help text in `src/cli/args.ts`, tables in
`src/indexer/db.ts` (additive, `IF NOT EXISTS`), and a status answer for "not imported". Importers never run on the
hosted API.

See [CONTRIBUTING.md](../CONTRIBUTING.md) for the full development workflow.
