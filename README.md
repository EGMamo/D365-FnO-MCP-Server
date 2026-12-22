# D365 FnO MCP Server

A Model Context Protocol (MCP) server that gives AI coding assistants first-class access to a Dynamics 365 Finance & Operations codebase: AOT metadata search, label lookup, and grounded X++ code generation.

## Features

- **Metadata search** — search AOT objects, inspect table schemas, class hierarchies, method signatures, EDTs, enums, form data sources, and raw element XML.
- **Security model analysis**: traces Role → Duty → Privilege → entry point (including extensions and sub-roles), answers "who can open this form?", compares roles, and checks segregation-of-duties rules you supply.
- **Exposing F&O to AI agents**: checks whether a data entity is OData-ready and generates read-only entities, privileges, read-only roles and OData actions, all grounded against the index.
- **Performance trace analysis**: imports Trace Parser (`AxTrace`) aggregates and reports N+1 queries, slow SQL and top methods, each linked back to the X++ object, and the table indexes and table group involved.
- **Batch and telemetry helpers**: classifies batch classes (RunBaseBatch / SysOperation), checks batch capability, `BatchRetryable`, pack/unpack versioning and idempotency, and generates ready-to-run KQL for F&O batch telemetry, X++ exceptions, slow SQL and Commerce store health.
- **Documentation search** (optional): imports a documentation site (crawled, or a local folder of markdown/HTML) into the local index and searches it offline with `search_docs` and `get_doc_page`.
- **Release plan awareness** (optional): imports Microsoft release plans for Finance, SCM, Commerce, Project Operations and HR, searches them offline, and maps a feature to the indexed objects and your packages' customizations that it may affect.
- **Label lookup** — resolve label IDs and full-text search label files across packages.
- **X++ generators with grounding** — Chain of Command extensions, table/class extensions, plain classes, RunBase batch jobs, and SysOperation classes. Generators validate their inputs against the index and fail closed rather than emit code for objects that do not exist.
- **Hosted MCP transport** — Streamable HTTP protected by named API keys for remote/shared use.
- **SQLite index** — an incrementally built D365 SDK index; production candidates are built, validated and atomically promoted by Azure automation.
- **CLI** — `setup`, `doctor`, `index`, `index-status` and `serve`, plus import commands for compiler cross-references, Trace Parser data, best-practice logs and release plans (see the [CLI reference](#cli-reference)).
- **Artifact operations** — `artifact publish`, `artifact status`, `artifact promote`, `artifact rollback`, `artifact clear-rollback` and `artifact prune` provide idempotent Azure Blob publication and optimistic-concurrency deployment control.
- **Hosted mode** — a read-only Azure API serves the active Azure-built index. Developer machines never build, upload or activate production indexes. Scheduled hosted acquisition records the downloaded XRef backup for provenance but does not restore/import it, so hosted bundles currently have no compiler usage data. See [docs/hosted-deployment.md](docs/hosted-deployment.md).
- **Visual Studio extension** — exposes one loopback MCP gateway for Copilot, proxies the hosted tools, keeps the Azure key in Windows Credential Manager, reports the installed SDK version and adds local workspace tools. See [docs/visual-studio-extension.md](docs/visual-studio-extension.md).
- **Hybrid gateway** — `gateway` runs a loopback MCP endpoint that indexes only your custom models on your machine, forwards everything else to the hosted server and merges both into search, label, schema, reference and impact answers. The contents of your custom code are never sent to the hosted server. See [docs/hybrid-gateway.md](docs/hybrid-gateway.md).
- **GitHub Copilot agent plugin** — `plugins/d365-fno` packages the d365-fno tools (through your gateway), the `xpp-developer` agent, the X++ skills and the always-on guidance as one plugin for the GitHub Copilot app, Copilot CLI and VS Code. See [docs/copilot-plugin.md](docs/copilot-plugin.md).
- **User and operator guide** — [docs/user-and-admin-guide.md](docs/user-and-admin-guide.md) separates developer workflows from server configuration, index maintenance, and access controls.

## Documentation

The [documentation index](docs/README.md) lists every guide by role. The main ones:

| For | Read |
| --- | --- |
| Deploying (local, container, Azure) | [Deployment guide](docs/deployment-guide.md) |
| Running a hosted environment | [Operations runbook](docs/operations-runbook.md) |
| How it works | [Technical reference](docs/technical-reference.md) |
| Using it day to day | [User and administrator guide](docs/user-and-admin-guide.md) |
| Changing the code | [CONTRIBUTING](CONTRIBUTING.md) |

## Prerequisites

- Node.js **24 or higher**
- The folder with your custom models. For the standard application, a hosted server (see
  [Hosted deployment](docs/hosted-deployment.md)); its worker builds the standard index in Azure.

## Two packages

| | Operator package | Developer package |
| --- | --- | --- |
| For | Whoever deploys and runs the hosted server | Developers: local only, or connecting to a hosted server |
| Name, command | `d365-fno-mcp-server` | `d365-fno-mcp-client`, `d365-fno-mcp` |
| Commands | everything, including `serve`, the deploy walkthrough and `keys` | `setup`, `gateway`, `doctor`, `help`, `version` |

The developer package leaves out the server, the Azure libraries, the embedding model and key management.
Build it from a clone with `npm run pack:client` (it writes a `.tgz` into `dist-client/`).

## Installation

From a clone:

```bash
npm install
npm run build
npm link          # exposes the `d365-fno-mcp-server` binary globally
```

Alternatively, install the local checkout globally:

```bash
npm install -g .
```

The packages are not published to npm yet, so `npx d365-fno-mcp-server` is not available.

## Quick start

```bash
d365-fno-mcp-server setup     # or, with the developer package: d365-fno-mcp setup
```

`setup` asks how you will use it, checks each answer as you give it (and asks again when one is wrong),
writes a `.env` file, and offers to run the checks. The file gets owner-only permissions on macOS and Linux; on
Windows it keeps the folder's access rules, so keep the project folder private, because the file can hold a key:

1. **Local only.** Only your custom models are indexed, on this machine, by the gateway itself. There is no
   hosted server, no URL and no key; standard Microsoft objects are not known in this mode. It asks for the
   folder with your custom models and, optionally, where to keep the local index.
2. **Hosted.** A hosted server answers for the standard application, and your custom models are still indexed
   here. It then asks whether the server is already deployed:
   - **Yes**: the hosted MCP URL, your developer key (typed, or read from a file) and the custom models folder.
   - **No, deploy one now**: the deploy walkthrough (operator package only; see
     [Hosted deployment](docs/hosted-deployment.md)). It ends with the same `.env`, already connected.

Either way, start it with `d365-fno-mcp-server gateway` (see [Hybrid gateway](docs/hybrid-gateway.md)); it
prints a client entry to paste into your MCP client. Full local indexes of `PackagesLocalDirectory` are no longer
supported: the standard application is indexed only by the hosted worker.

Nothing is written if the input ends or you press Ctrl-C, and `setup` refuses to replace an existing
`.env` unless you pass `--force`.

Non-interactive setup, for scripts and CI:

```bash
d365-fno-mcp-server setup --non-interactive --mode local --custom-dir "/path/to/custom/metadata"

# Prefer the key file: a key on the command line is visible in the process list.
d365-fno-mcp-server setup --non-interactive --mode hosted \
  --hosted-url "https://<your-app>.azurewebsites.net/mcp" \
  --hosted-api-key-file "$HOME/.d365/hosted-api-key" \
  --custom-dir "/path/to/custom/metadata"
```

## Configuration

Configuration comes from environment variables (a `.env` file in the working directory is loaded automatically). Validation is strict: an invalid value aborts startup with a descriptive error.

| Variable | Default | Description |
| --- | --- | --- |
| `MCP_TRANSPORT` | `http` | Must remain `http`; the server exposes Streamable HTTP only. |
| `MCP_PORT` | `3000` | HTTP listen port (HTTP transport only). |
| `MCP_HOST` | _(all interfaces)_ | Interface to bind, e.g. `127.0.0.1` to keep a local server off the network. |
| `MCP_KEY_REGISTRY` | _(empty)_ | Where developer keys live: `file` (with `MCP_KEY_REGISTRY_PATH`) or `azure-blob` (with `MCP_KEY_REGISTRY_ACCOUNT_URL` and `MCP_KEY_REGISTRY_CONTAINER`, default `d365-keys`). Keys are created and revoked with the admin key through `/admin` or `keys`, take effect without a restart, and only their SHA-256 fingerprints are stored. See [Developer keys](docs/hosted-deployment.md#developer-keys). |
| `MCP_API_KEYS` | _(empty)_ | Fixed named API keys for HTTP authentication: `name=key,name=key` (commas or newlines), each key **at least 32 characters**. Only the name is logged, and a session can only be used with the key that opened it. |
| `MCP_API_KEY` | _(empty)_ | Single legacy key, reported under the name `default`. At least one key is required. |
| `D365_PACKAGES_DIR` | _(empty)_ | Path to `PackagesLocalDirectory`. Required by `index`, `index-status` and local `doctor`; the hosted API receives an Azure-built database instead. |
| `D365_APP_VERSION` | _(empty)_ | Four-part D365 application version of this host's `PackagesLocalDirectory`, e.g. `10.0.2645.136`. Only needed when the packages path does not name the version — Unified Developer Experience paths (`…\Dynamics365\<version>\PackagesLocalDirectory`) are detected automatically. See [SDK version warnings](#sdk-version-warnings). |
| `D365_INDEX_DB_PATH` | `./d365_index.db` | Location of the SQLite index file. |
| `D365_ARTIFACT_STORE_PATH` | _(empty)_ | Hosted mode only. With `D365_ARTIFACT_SOURCE=local`: immutable artifact-store root containing `deployment-pointers.json` and `bundles/`. With `azure-blob`: this replica's instance-local materialization directory. Startup validates the active bundle into `D365_INDEX_DB_PATH` and opens the local snapshot read-only. |
| `D365_ARTIFACT_SOURCE` | `local` | `azure-blob` makes each replica pull the active bundle from Blob Storage at startup (see [Hosted startup from Azure Blob](#hosted-startup-from-azure-blob)). |
| `D365_ARTIFACT_ACCOUNT_URL` | _(empty)_ | Storage account origin, e.g. `https://<account>.blob.core.windows.net`. Required for `azure-blob` and the `artifact` commands. No SAS or key is accepted. |
| `D365_ARTIFACT_CONTAINER` | _(empty)_ | Artifact container name. Required for `azure-blob` and the `artifact` commands. |
| `D365_ARTIFACT_MANAGED_IDENTITY_CLIENT_ID` | _(empty)_ | Client ID of a user-assigned managed identity; empty uses the default `DefaultAzureCredential` chain. |
| `D365_ARTIFACT_REQUIRED_CAPABILITIES` | _(empty)_ | Comma-separated capabilities the active bundle must declare `complete`, for hosted startup and the `artifact` commands. Empty requires the ones the indexer covers completely, which is none yet (see `src/indexer/capabilityCoverage.ts`). A value that names no capability, or an unknown one, fails validation. |
| `D365_INDEX_STORE_RAW_XML` | `1` | Set to `0` to keep full AOT XML out of `ax_objects.raw_xml` and reduce DB size. `get_element_xml` then reads the source XML from `file_path` on demand, so source files must remain available. |
| `D365_INDEX_WORKERS` | CPUs - 1, at most 8 | Worker threads that parse AOT XML during `index`. They start only once a run has more than 256 files to parse; the main thread stays the only database writer and writes in scan order, so the index does not depend on the number of workers. `0` parses on the main thread. |
| `D365_INDEX_SEARCH_LANGUAGES` | `en-US` | Label languages that get the trigram substring index (`ax_labels_tri`) used by `search_labels`. Comma-separated codes, or `*` for all (a larger bundle). Other languages are still searched, through the word index or a scan. A change re-indexes the trigram table on the next `index` run. |
| `D365_INDEX_LABEL_LANGUAGES` | `*` | Label languages an `index` run reads, as the label files name them (`en-US,en-GB,de,nl,ar`); case is ignored, so `en-us` files count as `en-US`. Label files in other languages are skipped, and their rows are pruned from an existing index on the next run. The default `*` reads every language. On the 10.0.2790 SDK labels are 3.0 of the 4.7 GB an index reads, in 76 languages; those five base languages are 6.6% of the label bytes. Regional variants (`de-AT`, `ar-AE`) are separate codes; list them to keep them. |
| `D365_SNAPSHOT_DROP_RAW_XML` | `0` | `1` leaves the element XML of classes, tables, forms, data entities, views, maps and queries out of a hosted snapshot when the index has its method source rows: a smaller bundle, and `get_method_source`, `search_code`, `find_field_access` and `check_xpp_best_practices` still work from the rows. `get_element_xml` then answers that the XML was not stored for those types, and the entity, telemetry, trace and grounding tools that read other parts of that XML lose it. Off by default. |
| `D365_SQLITE_CACHE_MB` | `64` | SQLite page cache per connection, in MiB. |
| `D365_SQLITE_MMAP_MB` | `256` | SQLite memory-mapped read window per connection, in MiB (`0` turns it off). The defaults fit the 4 GB P0v3 hosted plan. |
| `D365_PRETTY_JSON` | `0` | `1` indents JSON tool results. The default is compact JSON, which costs a client fewer tokens. |
| `D365_MAX_RESULT_BYTES` | `262144` | Largest tool result, in bytes of text (256 KiB). A larger JSON result loses list items from the end (and long strings are shortened) so it stays valid JSON; other text is cut at a line break. A `{"truncated": ...}` item says what was left out. |
| `D365_KNOWLEDGE_FILTER` | `1` | Passes index tool results through the knowledge base filter (see [Knowledge filter](#knowledge-filter)). Set to `0` for raw results. |
| `D365_TOOL_PROFILE` | `full` | `full` lists every tool, unchanged. `core` (opt-in) lists only 30 high-frequency read tools (discovery, typed details, method source, references, labels, entities, security paths, the best-practice check, docs search, workspace and task guidance) and leaves out the trace, telemetry, release-plan, generator and writer tools, even with `D365_ENABLE_WRITE_TOOLS=1`. A client that loads every tool definition up front spends about 6,000 instead of 12,200 tokens on them (see [Tool profiles](#tool-profiles)). |
| `D365_EMBEDDING_MODEL_DIR` | _(empty)_ | Folder holding the embedding model files. Empty uses `models/all-MiniLM-L6-v2` at the package root, where `fetch-model` puts it. |
| `D365_ENABLE_WRITE_TOOLS` | `0` | Set to `1` to register metadata preview/apply tools. Model writes also require `D365_WRITABLE_MODELS`. |
| `D365_CUSTOM_METADATA_DIR` | _(empty)_ | The **Folder for your own custom metadata** configured in the Finance Operations Visual Studio extension. Required for write tools. |
| `D365_VISUAL_STUDIO_WORKSPACE_DIR` | _(empty)_ | Folder containing the Visual Studio `.sln` or `.slnx` solution and Finance Operations `.rnrproj` projects. Enables workspace discovery and automatic project membership updates. |
| `D365_TARGET_SOLUTION` | _(empty)_ | Relative/absolute `.sln` or `.slnx` path. Required when multiple solutions are present unless supplied per call. |
| `D365_TARGET_PROJECT` | _(empty)_ | Default `.rnrproj` path or unique display name. Required when project selection is ambiguous unless supplied per call. |
| `D365_TARGET_PACKAGE` | _(empty)_ | Default custom package. If omitted, resolve a unique matching model descriptor; do not assume package and model names are identical. |
| `D365_TARGET_MODEL` | _(empty)_ | Default model. The selected `.rnrproj` project's `<Model>` must match it. |
| `D365_WRITABLE_MODELS` | _(empty)_ | Comma-separated literal `Package/Model` allowlist. An empty list rejects all metadata writes. Spaces in model names are supported. |
| `D365_PROJECT_DIR` | _(empty)_ | Deprecated compatibility alias for `D365_CUSTOM_METADATA_DIR`. |
| `D365_BYPASS_PRUNE_GUARD` | `0` | Set to `1` to skip the "scan must overlap at least half of the previously indexed objects" prune guard. The zero-scan and parse-error guards still apply. Use only for an intentional large deletion. |
| `RATE_LIMIT_MAX_REQUESTS` | `500` | Max requests per client IP per rate-limit window. |
| `RATE_LIMIT_WINDOW_MS` | `900000` | Rate-limit window in milliseconds (15 minutes). |
| `MCP_REQUEST_TIMEOUT_MS` | `120000` | Per-request timeout in milliseconds. |
| `TRUST_PROXY_HOPS` | `0` | Number of trusted reverse-proxy hops. `0` ignores `X-Forwarded-For`; set this to the real hop count **only** when behind a trusted proxy. Even with hops set, the forwarded headers are believed only when the direct socket peer is loopback or a private address (where a proxy can actually sit). |
| `D365_ALLOWED_HOSTS` | _(empty)_ | Comma-separated Host header values the server answers. Empty answers any Host; set it to the public hostname(s) the server sits behind to refuse DNS-rebinding requests. |
| `MAX_CONCURRENT_SESSIONS` | `100` | Max simultaneous MCP sessions; further sessions receive HTTP `503`. |
| `MAX_SESSIONS_PER_API_KEY` | `0` | Max simultaneous sessions one API key may hold; further sessions for that key receive HTTP `429`. `0` applies only `MAX_CONCURRENT_SESSIONS`. Set it when several named keys share a server, so one client cannot lock the others out. |
| `SESSION_IDLE_TIMEOUT_MS` | `1800000` | Idle sessions are closed after this period (swept every 60s). |
| `MCP_LOG_LEVEL` | `INFO` | Lowest level written to the structured stderr log: `DEBUG`, `INFO`, `WARN`, `ERROR`, `FATAL` or `SILENT`. |

CLI commands also read these; the server ignores them:

| Variable | Used by | Description |
| --- | --- | --- |
| `D365_XREF_CONNECTION_STRING` | `index-xref` | SQL Server connection string for `DynamicsXrefDB` (read-only login). |
| `D365_TRACE_CONNECTION_STRING` | `index-trace` | SQL Server connection string for the Trace Parser `AxTrace` database. |

Prefer these variables to `--connection-string` on the command line, where other users of the
machine can see it in the process list.

See `.env.example` for a starting point.

### Artifact operator workflow

Artifact commands use `DefaultAzureCredential`; in Azure automation, prefer a managed identity
and grant it only Blob Data Contributor access to the artifact container. Configure
`D365_ARTIFACT_ACCOUNT_URL`, `D365_ARTIFACT_CONTAINER`, and the `D365_ARTIFACT_*` compatibility
settings shown in `.env.example`. No SAS token or account key is accepted or logged.

```bash
d365-fno-mcp-server artifact publish --bundle-dir ./artifact-store/bundles/<sha256>
d365-fno-mcp-server artifact status --verify --json
d365-fno-mcp-server artifact promote \
  --bundle-id sha256:<64 lowercase hex characters> \
  --expected-revision 3 --json
d365-fno-mcp-server artifact rollback --expected-revision 4 --json
```

A rollback sticks: it records a hold in the pointers, and the scheduled acquisition run then uploads its
new bundle without promoting it (the run reports `promotionHeldByRollback`). `artifact promote` or
`artifact clear-rollback` ends the hold. After each scheduled run, bundles other than the active, previous
and rolled-back-from ones are pruned, keeping the newest two and anything under 24 hours old;
`artifact prune --dry-run` previews that. `scripts/rollback.ps1` wraps status, rollback and clear-rollback.

Promotion and rollback fail when the expected pointer revision is stale. Promotion first
materializes and validates every remote bundle file, while publication uses create-only blob
conditions and verifies each upload, so retries are safe and incomplete uploads cannot be promoted.

### Hosted startup from Azure Blob

With `D365_ARTIFACT_SOURCE=azure-blob`, every API replica materializes the active bundle itself:

1. The HTTP listener starts unready: `GET /health` answers `503 {"status":"starting"}` and MCP
   requests get `503` until the index is open. `GET /live` answers `200` throughout, and an
   authenticated `GET /status` answers `200` with `"status":"starting"` (see [Transport](#transport)).
2. The replica reads `deployment-pointers.json` with its managed identity (grant it only
   **Storage Blob Data Reader** on the container) and pins that pointer revision and ETag.
3. It removes interrupted downloads and superseded bundles from `D365_ARTIFACT_STORE_PATH`, checks
   free local disk against the manifest's declared sizes, and downloads the pinned immutable bundle
   into a staging directory with size, SHA-256 and ETag checks.
4. It validates manifest, hashes, compatibility, provenance, validation report and SQLite
   integrity, atomically publishes the local bundle directory, records the pinned pointers, and
   atomically activates the database into `D365_INDEX_DB_PATH`. An already materialized copy of the
   same bundle is revalidated and reused instead of downloaded again.
5. It opens the index read-only, runs a representative query and only then reports ready.

Any failure logs `Artifact startup failed; refusing to serve` and exits with code 1, so the platform
restarts the replica. `D365_ARTIFACT_STORE_PATH` and `D365_INDEX_DB_PATH` must be on instance-local
disk (for App Service, not the `/home` share) with room for the bundle. When the two paths can
be hard-linked (one mount) the active database is a link to the bundle's file, so the replica holds
a single copy; otherwise it is copied and needs room for a second one.
A promotion takes effect when a replica restarts; for App Service, warm a staging slot running the
same image against
`/health` (`WEBSITE_SWAP_WARMUP_PING_PATH=/health`, `WEBSITE_SWAP_WARMUP_PING_STATUSES=200,503`) and
swap in two phases (preview, wait for `/health` 200, complete), and roll back by promoting the previous pointer and restarting.

## CLI reference

```
d365-fno-mcp-server <command> [options]

Commands:
  serve                     Start the MCP server (default command)
  connect                   Serve MCP on stdin/stdout and forward to the running gateway, for clients that start
                            a command instead of calling a URL (the Copilot agent plugin uses it). Finds the
                            gateway and its token itself; set D365_GATEWAY_URL and D365_GATEWAY_TOKEN to override
  gateway                   Start the local gateway: your custom models are indexed on this machine and, with a
                            hosted server, merged with its standard index (without one it runs in local mode).
                            Listens on 127.0.0.1 only and prints an MCP client entry (the bearer token itself is
                            never printed). Environment:
      D365_HOSTED_MCP_URL        Hosted MCP endpoint, https:// unless loopback (empty: local mode)
      D365_HOSTED_API_KEY        Developer key; or D365_HOSTED_API_KEY_FILE with the key in a file (hosted mode)
      D365_CUSTOM_METADATA_DIR   Folder with your custom models (legacy alias D365_PROJECT_DIR; required)
      D365_LOCAL_INDEX_DB_PATH   Custom index file (default ./.d365/custom_index.db; must differ from D365_INDEX_DB_PATH)
      D365_GATEWAY_PORT          Loopback port (default 3101)
      D365_GATEWAY_TOKEN         Bearer token for agents, 32+ characters (default: generated beside the custom index)
      D365_APP_VERSION           Four-part version of your PackagesLocalDirectory, declared to the hosted server
      D365_GATEWAY_PRIVATE_PREFIXES  Object-name prefixes that are never sent to the hosted server (comma separated)
      D365_GATEWAY_FORWARD_POLICY  open (default) forwards names as before; allowlist forwards only names the standard index knows
      D365_GATEWAY_STANDARD_INDEX_DB_PATH  Optional standard index, read-only; forwarded tools then run locally over both
      D365_GATEWAY_UPSTREAM_TIMEOUT_MS  Wait for the hosted server before using local results (default 15000)
      D365_GATEWAY_REINDEX_TTL_MS       Longest the custom index is served without a re-check (default 30000)
      D365_GATEWAY_SESSION_IDLE_TIMEOUT_MS  An agent session unused this long is closed (default 1800000)
      D365_GATEWAY_SESSION_EVICT_AFTER_MS   With all 25 sessions taken, a new agent gets the slot of one idle this long (default 15000; 0 = off)
  acquire                   Run one private acquisition/build/validation/publication cycle
      --config <file>       Worker JSON config (default D365_ACQUISITION_CONFIG)
      --run-id <id>         Stable run identifier for restart idempotency (default UTC timestamp)
  prepare-bundle            Worker build step: index acquired UDE assets and write the bundle options
      --sources <file>      sources.json written by the acquire step
      --db-path <path>      New SQLite index to build (must not exist yet)
      --bundle-options <path> CreateArtifactBundleOptions JSON to write (never overwritten)
      --release-id <id>     Release identity for the manifest (default ude-<applicationVersion>)
  index                     No longer supported: use index-standard for the standard SDK, gateway for custom models
  index-standard            Build the standard local index: Microsoft's SDK on this machine, never custom code.
                            Optional: for when the hosted server is not available. Use the file it writes as
                            D365_GATEWAY_STANDARD_INDEX_DB_PATH; rerun it after an SDK update or move.
      --packages <dir>      The SDK's PackagesLocalDirectory (default: Visual Studio's XPPConfig reference folder)
      --xppconfig <name>    The XPPConfig configuration to follow when there are several
      --db-path <path>      Index file (default ~/.d365/standard_index.db; never the custom-code index)
      --raw-xml drop|keep   drop (default) reads full XML from the SDK folder; keep stores it (about 2x the size)
      --languages <codes>   Label languages (default D365_INDEX_LABEL_LANGUAGES, else en-US,en-GB,de,nl,ar; * = all)
      --app-version <v>     Four-part application version, when neither the folder nor XPPConfig names it
      --allow-publisher <p> Also accept models of this publisher (a licensed ISV); comma separated
      --force               Rebuild from scratch instead of updating
  index-xref                 Import compiler cross-reference snapshot from SQL Server
      --connection-string    SQL Server connection string (prefer D365_XREF_CONNECTION_STRING)
      --db-path <path>       SQLite index path (default D365_INDEX_DB_PATH or ./d365_index.db)
      --allow-empty          Explicitly permit replacing the snapshot with no references
      --allow-source-locks   Allow serializable source reads if snapshot isolation is disabled
      --store-raw            Retain raw SQL rows (larger database; off by default)
      --request-timeout-ms <ms> Timeout of each SQL request, 1000 to 3600000 (default 900000)
  index-trace                Import Trace Parser (AxTrace) aggregates for the trace tools
      --connection-string    Trace database connection string (prefer D365_TRACE_CONNECTION_STRING)
      --from-json <file>     Import aggregates from a JSON file instead of SQL Server
      --source <label>       Label for this import; re-importing a label replaces it (default: database or file name)
      --trace <name>         Only this TraceName (default: every trace in the database)
      --max-rows <n>         Per-session cap for methods and SQL statements (default 1000)
      --db-path <path>       SQLite index path (default D365_INDEX_DB_PATH or ./d365_index.db)
  index-bp <file...>         Import compiler best-practice logs (Dynamics.AX.<Model>.xppbp.xml) for get_bp_findings
      --model <name>         Model name (default: taken from the file name)
      --allow-empty          Replace the previous import even if the logs contain no diagnostics
      --db-path <path>       SQLite index path (default D365_INDEX_DB_PATH or ./d365_index.db)
  index-release-plans        Store Microsoft release plans for the release plan tools (network; opt-in)
      --from-json <file>     Import a saved releaseplans.microsoft.com feed instead of downloading
      --url <url>            Feed URL (default https://releaseplans.microsoft.com/en-US/allreleaseplans/)
      --products <a,b>       Product names to keep (default: Finance, SCM, Commerce, Project Operations, HR, cross-app)
      --all-products         Keep every product in the feed
      --db-path <path>       SQLite index path (default D365_INDEX_DB_PATH or ./d365_index.db)
  index-odata-metadata       Import a saved OData $metadata file to cross-check get_entity_relationships (offline)
      --file <path>          The saved response of GET https://<environment>/data/$metadata
      --db-path <path>       SQLite index path (default D365_INDEX_DB_PATH or ./d365_index.db)
  index-docs                 Store a documentation site for search_docs and get_doc_page (network unless --from-dir)
      --url <url>            Start page to crawl (same site, HTML pages, robots.txt respected)
      --scope <prefix>       Only crawl URLs starting with this (default: the start page's folder)
      --sitemap <url>        Also queue the pages listed in this sitemap.xml
      --max-pages <n>        Stop after this many requests (default 2000)
      --delay-ms <n>         Pause between requests (default 500)
      --from-dir <folder>    Import local .md/.html files instead of crawling
      --base-url <url>       With --from-dir: site URL the folder's files map to
      --include <a,b>        Only store these folders (relative to --from-dir or --scope), e.g. dev-tools,sysadmin
      --source <label>       Label for this import; re-importing a label replaces it (default: site host or folder name)
      --db-path <path>       SQLite index path (default D365_INDEX_DB_PATH or ./d365_index.db)
  doctor                    Validate environment and report issues (exit 1 on failure)
                            Also checks the gateway settings and the hosted server when D365_HOSTED_MCP_URL is set
  index-status              Report whether the local index is current for the packages folder
      --packages-dir <dir>  PackagesLocalDirectory to check (default D365_PACKAGES_DIR)
      --db-path <path>      Local SQLite index (default D365_INDEX_DB_PATH or ./d365_index.db)
      --list <n>            Changed files to list (default 20)
      --json                Print one JSON object on stdout
  digest --file <path>      Validate a draft knowledge base article and add it if it passes
      --slug <slug>          Filename slug override (kebab-case, no number prefix)
      --dry-run              Validate only, do not write the file
      --force                Write despite a near-duplicate match (missing sections/secrets still block)
      --kb-dir <dir>         Override the knowledge base resources directory
      --db-path <path>       Index DB to cross-check mentioned identifiers against
  fetch-model               Download the embedding model for the knowledge filter (network; once)
      --dir <dir>            Models directory (default models/ at the package root)
  knowledge-check           Validate topic headers and cache topic vectors for the knowledge filter
      --kb-dir <dir>         Override the knowledge base resources directory
  setup [--non-interactive] Create a .env configuration file. It asks how you will use it: local only (your
                            custom models, no hosted server), or a hosted server plus your custom models, and
                            then whether that server is already deployed or should be deployed now. It checks
                            each answer as you give it and offers to run doctor.
      --mode <local|hosted> local: index only your custom models here. hosted: use a hosted server too
      --custom-dir <dir>    Folder with your custom models (both modes)
      --index-path <path>   Where to keep the local index (local; default ./.d365/custom_index.db)
      --standard-index <file>  Index of the standard application the gateway answers from (both modes). Without it, setup
                            offers ~/.d365/standard_index.db when index-standard has built it
      --hosted-url <url>    Hosted MCP endpoint, https:// unless loopback (hosted, already deployed)
      --hosted-api-key-file <file>  File holding your developer key (hosted; preferred)
      --hosted-api-key <key>        Your developer key (hosted; visible in the process list, so prefer the file)
      --deploy              Deploy a new hosted server on Azure first (hosted; run from a clone of the repository,
                            with the Azure CLI, PowerShell 7 and the GitHub CLI signed in). With --non-interactive
                            it needs --yes, --environment-name, --dataverse-url and --worker-application-id, and
                            takes --subscription-id, --location, --resource-group, --cost-profile, --alert-email,
                            --repository and --developer-name
      --force               Replace an existing .env
  install-guidance          Write the files AI clients read first, so they call the d365-fno tools: an instruction
                            block in .github/copilot-instructions.md (or CLAUDE.md), the xpp-developer agent and
                            the d365-xpp-code and d365-code-lookup skills. Only when you run it; a file it did not
                            write is never replaced, and in an existing instruction file only its own block changes
      --client <name>       copilot (Visual Studio 2026, VS Code, Copilot CLI; default), claude, or all
      --repo <dir>          Repository root to write into (default: the current folder, which must be a git root)
      --user                Write your personal files in the home folder instead (every repository)
      --dry-run             List what would change, change nothing
      --remove              Take the block and the files it wrote away again
      --force               Replace or remove files it did not write
      --no-skills           Leave the skills out (and take away skill files it wrote): the server serves them to
                            clients that load skills from MCP servers, such as Claude Code and VS Code
  keys new <name>           Create a developer key on a hosted server, shown once, and print the command the
                            developer runs. Uses the server's admin key (D365_MCP_ADMIN_KEY or --admin-key-file)
      --server <url>        The hosted server, for example https://<your-app>.azurewebsites.net
  keys list                 List the developer keys of a hosted server (--server)
  keys revoke <name>        Revoke a developer key; its sessions end at once (--server)
  keys reset-admin          Make a new admin key, shown once, keeping the developer keys; writes the registry itself
      --registry <kind>     file (with --path <file>) or azure-blob (with --account-url <url> [--container <name>])
  artifact publish         Validate and idempotently upload a local bundle
      --bundle-dir <dir>   Validated local artifact bundle directory
  artifact status          Inspect remote deployment pointers (use --verify to validate bundles)
      --verify              Materialize and validate active/previous bundles
  artifact promote         Validate and promote a remotely complete bundle
      --bundle-id <id>     Immutable sha256 bundle ID
      --expected-revision <n> Required pointer revision for optimistic concurrency
  artifact rollback        Validate and activate the previous bundle. The rollback holds: scheduled runs upload
                           new bundles but do not promote them until you run promote or clear-rollback
      --expected-revision <n> Required pointer revision for optimistic concurrency
  artifact clear-rollback  Lift the rollback hold so scheduled promotions resume
      --expected-revision <n> Required pointer revision for optimistic concurrency
  artifact prune           Delete old bundles; the active, previous and rolled-back-from bundles are always kept
      --keep-recent <n>    Other bundles to keep, newest first (default 2)
      --min-age-hours <n>  Never delete a bundle younger than this (default 24)
      --dry-run            List what would be deleted
  artifact commands accept --json and use D365_ARTIFACT_* configuration.

Options:
  -h, --help                Show help
  -v, --version             Show version

Flags accept --flag, --flag=value, and --flag value forms.
```

### Knowledge filter

`d365-fno-assistant-knowledge/resources/` (see its own README) is a curated, project-agnostic
markdown knowledge base. Clients can read it as `d365kb://{slug}` resources, but its main job is to
shape index results: every metadata, label, security, entity, trace, telemetry, code-quality and
release-plan tool result passes through it before it reaches the client.

- **Filter** drops rows a topic marks as noise, such as `XppMetadata`/`XppSource` build-output
  mirrors, and reports how many were removed.
- **Rank** moves rows a topic prefers to the front.
- **Annotate** attaches up to three matching topics with a one-line note, found by the topic's
  header rules and, with the embedding model installed, by meaning.

**Task guidance.** For a multi-step request, the client calls `get_task_guidance` with the user's
request first (the server's instructions tell it to). The request is matched clause by clause, so
"post the arrival journals and create product receipts using the packing slip id" finds the topics
for each part. The result lists the topics that apply, a coverage rating (`strong`, `partial` or
`none`) and the clauses no topic covers, which tells you where the knowledge base has a gap. The
request is kept for the MCP session: later index and generator calls get the task's topics attached
once, on the tools those topics name. The embedding model reads English only, so the client passes
the request in English and translates one written in another language.

The filter only removes, reorders or adds notes. It never adds or renames objects, so every name in
a result still comes from the index. The tool's own JSON stays the first content item, and the
knowledge section is a second item: `{"knowledge": {"notes": [...], "filtered": [...], "reordered": [...]}}`.

Each topic starts with an optional YAML header that drives this:

```yaml
---
appliesTo:
  tools: [get_class_hierarchy, search_symbols]  # tools the topic may act on (omit for all)
  objectTypes: [Class]                          # rows or arguments of these types trigger the note
match:
  names: ['*_Extension']                        # object names that trigger the note (glob)
  tools: [analyze_batch_class]                  # tools whose every call gets the note
filter:
  exclude: [{ field: file_path, pattern: '*XppMetadata*' }]
rank:
  prefer: [{ field: name, pattern: '*_Extension' }]
note: "One line the client sees with the result."
---
```

The embedding model is all-MiniLM-L6-v2 (Apache-2.0, about 90 MB), run on the CPU inside the
server through the WebAssembly build of ONNX Runtime. There is no API call or cost. The Docker
image includes it. For a local install run `npm run build`, `npm run fetch-model` (one hash-pinned
download) and `npm run knowledge-check`, which validates every header and caches the topic vectors
so the server starts without embedding the knowledge base. Without the model the filter still runs
on header rules, and the server logs that it did so.

### Adding to the knowledge base

Only the server owner adds knowledge, in the repository during development. MCP clients cannot add
or change topics, and the image ships with the topics that were merged. Run each draft through the
digester, which validates before writing anything:

```bash
npm run digest -- --file ./my-draft.md            # validate + write if it passes
npm run digest -- --file ./my-draft.md --dry-run   # validate only, report findings
npm run digest -- --file ./my-draft.md --force     # write despite a duplicate match
npm run knowledge-check                            # after adding or editing topics
```

The digester checks:
- **Structure** — a `# Title` and a `## Pattern` section are required, and a header, if present,
  must be valid (these always block the write, even with `--force`); `When to use this`,
  `Gotchas / notes`, and `Related` are recommended.
- **Sanitization** — likely un-redacted emails, connection-string secrets, and API keys always
  block the write, even with `--force`. Probable company-prefixed object names (for example,
  `ABCSalesTable`) and IPv4-shaped strings (which also match D365 version numbers such as
  `10.0.39.0`) are warnings only because those heuristics are prone to false positives.
- **Duplicates by meaning** — with the embedding model installed, the draft's passages are compared
  with every topic's passages. A draft that says the same as an existing topic in different words
  (62% or more) is blocked unless you pass `--force`, and 50% or more is reported as an overlap.
  On the shipped topics a reworded copy scores about 64% and unrelated drafts stay under 30%, while
  the closest pair of distinct topics (form groups and form patterns) scores 67%, so a block can
  mean "extend that topic instead".
- **Duplicates by wording** — bag-of-words similarity; 80% or more blocks without `--force`.
- **Feasibility** — cross-checks PascalCase identifiers mentioned in the draft against the
  indexed AOT metadata (pass `--db-path`) and reports which ones weren't found, so you can verify
  or replace them with `<Prefix>`/`<Model>` placeholders.

## Visual Studio 2022/2026 and unified Finance Operations development

The MCP server runs as a separate process, so Visual Studio does **not** automatically transmit its
active solution, selected project, current model, Power Platform connection, or Application Explorer
selection over MCP. Configure those server-side so every write has a deterministic target:

```dotenv
D365_ENABLE_WRITE_TOOLS=1
D365_VISUAL_STUDIO_WORKSPACE_DIR=C:\Source\MySolution
D365_CUSTOM_METADATA_DIR=C:\Source\Metadata
D365_TARGET_SOLUTION=MySolution.slnx
D365_TARGET_PROJECT=MyFinanceOperationsProject
D365_TARGET_PACKAGE=MyCustomPackage
D365_TARGET_MODEL=MyCustomModel
D365_WRITABLE_MODELS=MyCustomPackage/MyCustomModel
```

`D365_CUSTOM_METADATA_DIR` must be the same path configured in Visual Studio under **Extensions >
Dynamics 365 > Configure Metadata > Folder for your own custom metadata**. The reference metadata
folders in that Visual Studio configuration should include the downloaded
`PackagesLocalDirectory`. Run `d365-fno-mcp-server doctor` after configuring these values.

The read-only `get_visual_studio_workspace` tool reads actual `.sln`/`.slnx` membership, reports literal
project/model information and configuration provenance, and lists AOT elements. It does not infer
that every nearby project belongs to the chosen solution. With no solution, it supports standalone
`.rnrproj` discovery. Duplicate display names require explicit paths.

**Safety change for existing users:** `write_table_extension` now only prepares a preview. It never
writes files. To persist an extension:

1. Call `write_table_extension` to ground the table/EDTs/labels and inspect the resolved project,
   descriptor-backed package/model, XML, hashes, and planned project change.
2. Save and unload/close the selected Visual Studio project and stop other writers/builds.
3. Explicitly call `apply_table_extension_change` with the preview's `changeId` and
   `acknowledgeOfflineProject: true`. IDs expire after five minutes, belong to that MCP server
   session, and are consumed on apply. They do not survive a server restart.
4. Apply rechecks project/descriptor/metadata inputs. It rejects stale previews and existing target
   files, writes `<package>/<model>/AxTableExtension/<Table>.<Extension>.xml`, and adds the matching
   unconditional project Content entry only if the offline project representation is supported.
5. Reload the project and verify the result in Visual Studio. A successful apply is not a successful
   compile, database synchronization, or deployment.

Existing metadata files are never overwritten, paths are contained under the configured custom
metadata root, and a project/model mismatch is rejected. Keep the solution and metadata under source
control so Visual Studio and the MCP server operate on the same files.
Descriptor identity and explicit writable-model authorization are checked, not just descriptor-file
existence. SDK/import-dependent or conditional/dynamic project configurations that cannot be
resolved safely by the offline reader are reported as unsupported rather than evaluated.
**This includes ordinary `.rnrproj` files with the standard `Microsoft.Common.targets` or Dynamics
BuildTasks imports.** Read-only inspection can report saved literal properties, but project-integrated
preview/apply is currently blocked for these files until a trusted native adapter can establish the
effective project/model. Do not remove required imports to bypass this guard.

Locks/journals protect cooperating MCP writers and provide evidence for manual reconciliation after
a crash. They cannot control an arbitrary editor, and multi-file/power-loss atomicity is not
guaranteed. If a result reports `recoveryRequired`, stop further writes and reconcile the reported
artifacts before retrying; do not simply delete a lock or blindly replay a consumed change ID.

Visual Studio remains authoritative for compilation, best-practice checks, database synchronization,
debugging, and deployment. After a write, refresh Solution/Application Explorer, build the project,
run DB synchronization when required, and use the installed Finance Operations extension and Power
Platform Tools to deploy to the connected unified developer environment. The MCP intentionally does
not automate undocumented Visual Studio UI commands, credentials, or deployment actions.
Native IDE state, native metadata-provider authoring, compiler execution, and dependency evaluation
are reported as unavailable until the planned Windows adapter has passed a sandbox compatibility
proof. Visual Studio's MCP client support alone does not establish F&O extension compatibility.

Microsoft setup references:

- [Install and configure Finance Operations development tools](https://learn.microsoft.com/power-platform/developer/unified-experience/finance-operations-install-config-tools)
- [Create and build Finance Operations projects](https://learn.microsoft.com/training/modules/customize-visual-studio-finance-operations/2-projects)
- [Manage metadata with Application Explorer](https://learn.microsoft.com/training/modules/customize-visual-studio-finance-operations/3-metadata)

## Hosted mode

Production indexing is an Azure responsibility:

1. A scheduled Azure worker authenticates noninteractively, downloads the D365 SDK assets, builds a
   sibling SQLite candidate, imports approved supporting data and validates its schema, integrity,
   counts and SDK version.
2. The worker emits an immutable validated bundle and atomically updates one revisioned
   active/previous pointer document. Rollback swaps pointers; it never mutates a bundle.
3. The read-only MCP API validates the selected bundle, copies SQLite to local disk, atomically
   activates that local snapshot and opens it read-only. It has no upload route.
4. The Visual Studio extension connects Copilot to a local loopback gateway. The gateway forwards
   hosted tools with the installed SDK version and adds local workspace capabilities.

The Azure acquisition worker is intentionally separate from the public API and is the only
production component allowed to build or promote an index. Standard objects therefore need a bundle
from this pipeline: a running hosted server, or a copy of a bundle's database set as
`D365_GATEWAY_STANDARD_INDEX_DB_PATH` on the developer machine, which keeps answering the layered tools while
the hosted server is stopped. With neither, the [gateway](#hybrid-gateway-hosted-standard-index-plus-your-custom-code)
still answers your custom models and says that standard objects are unavailable. See
[`docs/hosted-deployment.md`](docs/hosted-deployment.md) and the guided
[`Azure resource plan`](docs/azure-resource-guide.md).

A running server says what it is serving: ask `GET /status` with an API key, or call the
`get_index_stats` tool. Both name the application version and build time of the index and, on a hosted
server, the bundle it activated; see [Transport](#transport).

## Hybrid gateway (hosted standard index plus your custom code)

The hosted server knows only standard Microsoft and ISV metadata, and uploads are removed, so an
agent connected to it alone cannot see your custom tables, extensions, labels or the custom code that
calls standard objects. `gateway` closes that gap on the developer's machine:

```bash
export D365_HOSTED_MCP_URL=https://<app>.azurewebsites.net/mcp
export D365_HOSTED_API_KEY_FILE="$HOME/.d365/hosted-api-key"
export D365_CUSTOM_METADATA_DIR=/path/to/custom/metadata
npm run gateway      # or: d365-fno-mcp-server gateway
```

It indexes only `D365_CUSTOM_METADATA_DIR` into a separate SQLite file (`./.d365/custom_index.db`),
listens on `127.0.0.1:3101` behind a bearer token (generated on first start unless you set
`D365_GATEWAY_TOKEN`), and prints a client entry. Register that URL as `d365-fno` in `.mcp.json` or
`.vscode/mcp.json` in place of the hosted entry. Searches, labels, table schemas, class hierarchies,
references and impact analysis merge the hosted and the local answers and tag each row
`source: "local"` or `"hosted"`; tools that name one object go to whichever side owns it; everything
else is forwarded. Write tools stay off. If the hosted server is down, the gateway still answers
from the custom index and says so in a warning.

Custom code stays on the machine, but tool arguments, which can contain custom object names, are
sent to the hosted server for most tools. `D365_GATEWAY_PRIVATE_PREFIXES` blocks names with your prefixes.
With `D365_GATEWAY_STANDARD_INDEX_DB_PATH` pointing at the `d365_index.db` of the hosted server's validated bundle
([where it comes from](docs/hybrid-gateway.md#standard-index); the `index` command no longer builds one), the tools
that would otherwise be forwarded (security analysis, entity readiness, BP findings, generators) run
on the machine over the standard and custom models together, and nothing is sent upstream for them.
The gateway's variables are not part of the `serve` configuration table above; they are listed in
[docs/hybrid-gateway.md](docs/hybrid-gateway.md#1-configure) and `.env.example`, with the routing
table, the exact [privacy](docs/hybrid-gateway.md#privacy) statement, failure modes and known gaps.

## Transport

### HTTP (default, `MCP_TRANSPORT=http`)

Streamable HTTP endpoint at `http://localhost:3000/mcp`. Every request must present one of the configured API keys (`MCP_API_KEYS=alice=<key>,bob=<key>` or the single `MCP_API_KEY`) as either `X-API-Key: <key>` or `Authorization: Bearer <key>`.

```json
{
  "mcpServers": {
    "d365-fno": {
      "type": "http",
      "url": "http://localhost:3000/mcp",
      "headers": { "X-API-Key": "your-api-key" }
    }
  }
}
```

Health check (no auth): `GET http://localhost:3000/health` → `{ "status": "ok", "version": "0.1.0" }`.

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | none | Readiness and server version: `503 {"status":"starting"}` while a hosted replica is still activating its artifact bundle, then `200`. |
| `GET /live` | none | Liveness: `200` whenever the process is serving HTTP. |
| `GET /status` | API key | What this server is serving: the index's application version and build time, the bundle a hosted server activated, the server version and the session counts. Answers `200` while a hosted replica is still starting. |
| `POST`, `GET`, `DELETE /mcp` | API key | MCP Streamable HTTP endpoint. |

`GET /status` tells an authenticated caller which index it is talking to:

```bash
curl -H "X-API-Key: your-api-key" http://localhost:3000/status
```

```json
{
  "status": "ok",
  "you": { "keyName": "alice" },
  "server": { "version": "0.1.0", "startedAt": "2026-10-25T08:00:00.000Z", "uptimeSeconds": 3600 },
  "index": {
    "applicationVersion": "10.0.2428.63", "applicationVersionSource": "packages-dir",
    "builtAt": "2026-10-24T22:10:00.000Z", "schemaVersion": 3, "objects": 312044, "labels": 88120
  },
  "artifact": {
    "source": "azure-blob", "bundleId": "sha256:…", "pointerRevision": 12,
    "createdAt": "2026-10-24T21:40:00.000Z", "applicationVersion": "10.0.2428.63"
  },
  "sessions": { "active": 3, "max": 100, "maxPerKey": 0 }
}
```

- `status` is `ok`, or `starting` while a hosted replica activates its bundle; `index` and `artifact` are then `null`.
- `index.applicationVersion` is the version the session instructions state, written as four numbers, or `null` when it is unknown. `applicationVersionSource` says where it came from: the source recorded with the index (`packages-dir`), `configured` when the index records no version and this server's own `D365_APP_VERSION` supplied it, or `null`.
- `artifact` is what a hosted server activated *at startup*, and `null` on a local server. A promote or rollback in the artifact store changes it only after the replica restarts.
- `sessions.active` counts open and opening sessions, the number `MAX_CONCURRENT_SESSIONS` limits; `maxPerKey` is `0` when only that global limit applies.
- The description of the index (version, build time and counts) is cached for 60 seconds, so `/status` and the response header can trail a change to the index by up to a minute; `get_index_stats` reads the index each time. Nothing in the document names a path, an environment variable or a secret, and `you.keyName` is the name of the key that asked, never the key.
- `/status` spends the same per-IP rate-limit budget as `/mcp`. Probes belong on `/live` (liveness) and `/health` (readiness), which are not rate limited; ask `/status` only when you need the facts.
- A server older than this feature answers `/status` with `404`.

Once the server is ready, responses to authenticated requests also carry the indexed version in the `x-d365-index-version` header, when it is known. `/health`, `/live`, `/status` while starting and refused requests (`401`, `429`) carry none.

## Indexing

The standard application is indexed by the hosted worker in Azure (`acquire`, then `prepare-bundle`), and the
gateway indexes your custom models itself; `d365-fno-mcp-server index` no longer runs. How an index pass behaves:

- **Incremental by default** — files whose path and modification time are unchanged since the last pass are skipped, so re-indexing after a sync is fast.
- **Label files are incremental too** — label files are read from `AxLabelFile/LabelResources/<language>/<LabelFile>.<language>.label.txt`, and their mtimes are tracked separately so unchanged files are skipped on later passes. Labels are stored under the id code uses without the `@`: `MyLabels:Greeting` for `@MyLabels:Greeting`, and `SYS1` for a legacy `@SYS1`.
- **Raw XML storage** — full element XML is stored by default for backward compatibility. Set `D365_INDEX_STORE_RAW_XML=0` to shrink the database; raw XML requests will fall back to reading the original source file from disk.
- **Search index updates** — triggers keep the FTS indexes current row by row, so an incremental run touches only the changed rows. A first build, `--force`, or a run after an interrupted one rebuilds them once at the end instead.
- **Fixed-depth scan, batched writes** — only `<Package>/<Model>/Ax<Type>/` is read, never `bin/` or `XppMetadata/` (a folder that is not a packages root, such as a single package, falls back to a full search). Files are read ahead of parsing and written 500 per transaction.
- **`--force`** — ignores mtimes and re-parses every file without deleting the database or its independently imported compiler usage snapshot. It is *not* required after upgrading the server. For a corrupt SQLite file, first back it up/move it explicitly; `--force` will not destroy it.
- **Upgrading an existing index** — schema changes are additive, so an existing `d365_index.db` keeps working; the next pass without `--force` upgrades it. Unchanged AOT objects stay skipped, and any `raw_xml` already stored is preserved even if you set `D365_INDEX_STORE_RAW_XML=0` (the flag only stops writing new raw XML). The first upgraded run re-reads every label file once (indexes older than schema 3 stored labels under different ids), after which labels are skipped like every other file. `index-status` reports an index built by an older schema as out of date.
- **Pruning** — entries whose source files no longer exist (deleted or renamed objects) are removed at the end of a full pass, along with their cross-references and labels.
- **Collisions** — when two files declare the same object type and name, the collision is counted and reported so duplicate/overlayed metadata is visible rather than silently overwritten. The index keeps one of them by a fixed rule, whatever order the files are found in: the lowest package name, then the lowest model name, then the lowest file path (case-insensitive, ordinal comparison). `index-status` applies the same rule.

Index statistics are also available at runtime through the `get_index_stats` tool, which also reports the application version the index describes and, on a hosted server, the bundle it activated.

## SDK version warnings

A server answers from one indexed SDK snapshot. When a client's own `PackagesLocalDirectory` is a
different build, the tools can describe objects, fields, methods and labels that do not exist on the
client's side, so every session is told which application version it is talking to.

The server records the application version at index time: Unified Developer Experience paths
(`…\Dynamics365\10.0.2645.136\PackagesLocalDirectory`) name it, and layouts that do not — such as the
classic `K:\AosService\PackagesLocalDirectory` — take it from `D365_APP_VERSION`. The version travels
inside the index file, so an index served from an artifact bundle keeps it.

A client declares its own version in one of two ways:

| Transport | How to declare |
| --- | --- |
| HTTP | The `X-D365-Client-Sdk-Version` request header on `initialize`, e.g. `X-D365-Client-Sdk-Version: 10.0.2645.136`. |

The result is sent as the MCP `instructions` at session start:

| Case | Message |
| --- | --- |
| Versions match | States the indexed version; no warning. |
| Client is an **older build** (`10.0.2541.21` vs `10.0.2645.136`) | **Warning.** Different release waves add and remove objects, so answers may not apply. Also logged server-side. |
| Client is an older **revision** of the same build | Notice only. Hotfix drift is constant and rarely changes metadata shape. |
| Client is **newer** than the index | Notice that the index is behind. |
| Client declared nothing, or the value is unparseable | States the indexed version and how to declare one. |

Nothing is ever blocked: exploring newer metadata while planning an upgrade is a legitimate use.
Versions must be four-part (`major.minor.build.revision`); a three-part marketing version such as
`10.0.39` is reported as undeclared rather than guessed at.

Once it is ready, the server also tells authenticated callers which version its index describes in
the `x-d365-index-version` response header: four numbers, left out when the version is unknown, and
never sent to a caller without a valid key. `GET /status` and `get_index_stats` report the same
version (`/status` and the header can trail a change to the index by up to a minute); see
[Transport](#transport).

## MCP tools

### Tool profiles

`D365_TOOL_PROFILE=full` (the default) registers every tool below; existing `.mcp.json` entries and gateway
sessions see no change. `D365_TOOL_PROFILE=core` registers only the core read tools listed in
[`src/tools/profiles.ts`](src/tools/profiles.ts); a call to any other tool fails as an unknown tool. In core, a
core tool whose description points at a tool core leaves out is listed without that pointer (`CORE_DESCRIPTION_EDITS`). The hybrid
gateway accepts the same setting. Measured on this version (tokens estimated as characters / 4, the size of
`tools/list` that a client loads; `tests/__surface__/tool-surface-size.json` is rewritten by `npm run test:surface:update`):

| Profile | Tools | Description tokens | Schema tokens | Total tokens |
| --- | --- | --- | --- | --- |
| `full` (server) | 66 | 4,797 | 8,066 | 12,862 |
| `core` (server) | 30 | 2,314 | 3,606 | 5,920 |
| `full` (gateway, adds `local_index_status`) | 67 | 4,851 | 8,087 | 12,937 |
| `core` (gateway) | 31 | 2,367 | 3,628 | 5,995 |

The 66 counts every tool the server can register (write tools and the knowledge filter on); a server with the
default `D365_ENABLE_WRITE_TOOLS=0` lists 64. `tests/toolSurfaceSnapshot.test.ts` fails when a tool or one of its
input keys is removed, renamed or added without updating `tests/__surface__/tool-surface.json`, and when the
full profile's descriptions grow past 4,800 tokens. The tool-selection benchmark that measures the descriptions
lives in [`evals/tool-selection`](evals/tool-selection/README.md).

Metadata:
`search_symbols`, `list_objects`, `list_packages`, `list_models`, `get_table_schema`, `get_class_hierarchy`, `get_method_signature`, `get_enum_values`, `get_edt_details`, `get_form_datasources`, `get_query_datasources`, `get_data_entity_details`, `get_element_xml`, `find_references`, `find_extensions`, `analyze_impact`, `find_usages`, `get_usage_snapshot_status`, `get_index_stats`, `get_index_staleness`, `get_visual_studio_workspace`

Labels:
`resolve_label`, `resolve_label_by_language`, `search_labels`, `search_labels_fts`, `find_message_source`

Navigation (menus, form designs and their extensions are indexed, custom ones included):
`find_in_client` (the menu paths to a form, report, class, menu item or menu; the forms, tabs and groups that show a table field such as `VendTable.PaymTermId`; and the buttons that open a form. By AOT name or by the text on screen, with the configuration keys, features and countries each path depends on)

Security (roles, duties, privileges and menu items are indexed, including role/duty extensions):
`get_security_object` (role/duty/privilege, optionally flattened with sub-roles and extensions), `find_security_path` (which roles, duties and privileges reach a form, class, report, menu item or data entity), `analyze_sod_conflicts` (report roles holding both duties of a segregation-of-duties rule: your own duty pairs, and/or 10 built-in Finance and Operations presets resolved against the indexed duties by name and label), `diff_roles` (compare two roles' effective duties and privileges)

Data entities and agent exposure (previews only; table and entity keys are read from the stored XML):
`check_entity_odata_readiness` (public names, key backed by a unique index, unsupported fields, OData URL, granting privileges/roles), `create_data_entity` (read-only entity for a table, keyed on its natural key), `create_security_privilege` (menu item and data entity grants with view/maintain presets), `create_readonly_role_for_entities` (privilege + duty + role granting Read on a list of entities, e.g. for an AI agent), `create_odata_action` (entity extension with a `[SysODataActionAttribute]` method)

Semantic layer (derived from the index; relations need an index built by this version):
`get_entity_relationships` (an entity's neighbours with kind such as header-lines, lines-header, lookup or extends, cardinality and join fields, from relations declared on the entity, on its root table and table extensions, and table inheritance; plus how its own data sources join; `depth` up to 3), `resolve_business_term` (a plain term such as "customer", "sales order" or "open PO" to ranked entities, tables, fields and enums, each with the label, name or curated glossary entry that matched and a confidence). The curated glossary lives in `src/indexer/glossaryTerms.ts`; `search_symbols` falls back to it when no name matches (and then to misspelt or abbreviated names, rows tagged `fuzzy`), and `doctor` lists glossary names the index does not hold (they are left out of results). `get_data_entity_details` and `check_entity_odata_readiness` add the same data on request (`includeRelationships`, `includeBusinessTerms`). `get_query_patterns` (curated recipes for reading an entity or concept: OData `$filter`/`$select`/`$expand`, keys, `cross-company`, enum literals, and the matching X++ select; by entity, term or slug; recipes live in `d365-fno-assistant-knowledge/query-patterns/`)

Performance traces (after `index-trace`; see below):
`list_trace_sessions`, `find_n_plus_one` (method lines with many cheap statements), `find_slow_sql` (slowest statements by max or total time, with table indexes), `get_top_methods` (by exclusive, inclusive or database time), `search_trace` (methods, SQL text and tables)

Batch and telemetry:
`analyze_batch_class` (framework, batch capability, retryability, pack/unpack and idempotency findings, plus KQL for the class), `generate_kql_query` (KQL templates for Application Insights and Log Analytics; see below)

Release plans (after `index-release-plans`; see below):
`search_release_plans` (keywords, product, wave and status as of today, or full details by plan ID), `check_feature_impact` (maps a feature or AOT name fragments to indexed objects, and to the objects in your packages that match or reference them)

Documentation (after `index-docs`; see below):
`search_docs` (full-text search with stemming over imported documentation pages, best sections first), `get_doc_page` (one page as markdown, in parts for long pages)

Code quality (heuristic checks modelled on AppChecker and TRUDUtils; not a replacement for the compiler):
`get_method_source` (one method's X++ from the method source index, or stored XML on older indexes, case-insensitive, size-capped; omit `methodName` to list methods, and on forms name data source or control methods as `Owner.method`), `search_code` (a text or regex across indexed X++ method source, with object, method and line), `check_xpp_best_practices` (tts balance, breakpoints, direct SQL, row-by-row DML in loops, nested `while select`, unused `forupdate`, CoC without `next`, empty `catch`, missing docs; on an indexed object or pasted source), `verify_xpp_names` (checks draft X++ before it is shown: every type, `Class::method`, `Enum::Value`, `tableNum`/`fieldNum` name and member of a declared variable is looked up in the index, and missing names come back with the closest real ones; takes `source` or `references` as parts), `find_field_access` (read vs write uses of a table field across indexed code; reads the method source index, or raw XML on older indexes), `get_bp_findings` (compiler best-practice results after `index-bp`)

Security customizations:
`convert_security_customizations` (turns a Security configuration export into AOT role, duty and privilege XML files, with an optional prefix or renames and checks against the index; returns files and writes nothing)

X++ generators (grounded against the index):
`create_coc_extension`, `create_table_extension`, `create_class_extension`, `create_event_handler`, `create_form_event_handler`, `generate_xpp_class`, `create_runbase_batch`, `create_sys_operation`

Generated files: every generator above, the data entity and security generators and
`convert_security_customizations` end their result with a `{"generatedFiles":[...]}` item. It lists
each AOT file with its `aotType` (the folder, e.g. `AxClass`), `name` and complete `content`; class
generators give the `AxClass` XML (declaration and one entry per method), not only the X++ listing.
Nothing is written: the agent saves the files with its own editing tools, so you review a normal diff.
Where `D365_CUSTOM_METADATA_DIR` is set (local `serve` and the hybrid gateway; never the hosted server),
each file also gets a `target`: the absolute `path`, `package`, `model`, the `projectItem` to add to
the `.rnrproj` (`AxClass\\MyClass`), the selected `project`, and whether the file `exists`, is
`inProject`, and is `writable` (the model is listed in `D365_WRITABLE_MODELS` and no file of that name
exists). The model comes from `D365_TARGET_MODEL`, or the project selected with
`D365_VISUAL_STUDIO_WORKSPACE_DIR`/`D365_TARGET_PROJECT`; without one, `targets` says why there are none.
In Visual Studio, the extension's `workspace_add_to_project` adds the saved files to the project through
Visual Studio's project system, so the project needs no reload
([details](docs/visual-studio-extension.md#adding-generated-files-to-the-project)), and
`workspace_build_project` builds it and returns the X++ compiler's errors and warnings
([details](docs/visual-studio-extension.md#building-from-the-agent)).

Write tools (only with `D365_ENABLE_WRITE_TOOLS=1`):
`write_table_extension`, `apply_table_extension_change`

Annotations: each tool carries MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
`openWorldHint`) describing what it does; the Node server's tools are read-only except the two write tools.
Whether a client skips its own confirmation for read-only tools is the client's decision, so do not rely on it.

Resources and prompts:
`d365kb://{slug}` knowledge base topics, and the `d365_pattern_assistant` prompt. Index tool results also carry matching topic notes, and `get_task_guidance` matches a whole request against the knowledge base (see [Knowledge filter](#knowledge-filter)).

## Optional compiler cross-reference usage data

Development VMs can generate compiler cross-reference data in the `DynamicsXrefDB` SQL Server
database. This is different from the structural AOT metadata index: it records compiler-resolved
references such as method calls and object/field references. The database is only as current as the
last IDE cross-reference generation/build.

The importer requires the `.mdf`/`.ldf` database files to be attached or restored to a reachable SQL
Server instance. The raw MDF file cannot be read directly by this application. Set a connection
string in `D365_XREF_CONNECTION_STRING`, preferably through a secret manager or an untracked `.env`
file rather than a literal command in shell history. Use a read-only SQL login with access to the
xref tables and their schema metadata. For example, configure the following locally with real
values (never commit them):

```dotenv
D365_XREF_CONNECTION_STRING="Server=devvm;Database=DynamicsXrefDB;User Id=<read-only-user>;Password=<secret>;Encrypt=true;TrustServerCertificate=false"
```

```text
d365-fno-mcp-server index-xref --db-path ./d365_index.db
```

To sign in as the current Windows user (a local SQL Server or LocalDB on a development VM), use
`Trusted_Connection=yes` (or `Integrated Security=SSPI`) and install the optional native driver
where the CLI is installed: `npm install msnodesqlv8` (add `-g` for a global install), plus ODBC
Driver 17 or 18 for SQL Server. The connection string is then passed to ODBC, with
`Driver={ODBC Driver 17 for SQL Server}` added when it names none. `index-trace` works the same way.
Keep TLS certificate verification enabled on remote connections.

The importer probes `dbo` columns and uniqueness constraints before reading. Modern
`References`/`Names` tables are joined in SQL and consumed through one backpressured stream, so the
`References` heap does not need a synthetic unique paging key. `SysXRef*References` variants are
accepted only when they expose verifiable `SourcePath`/`TargetPath` columns. Unrecognized schemas
fail explicitly, rather than importing guessed or partially resolved rows.

Every SQL request (schema probes, row counts and the stream) times out after 15 minutes by default;
`--request-timeout-ms` sets another limit from 1000 to 3600000. The connection timeout is the one in the
connection string. `index-xref` always reads the whole source; only the hybrid gateway filters it to the
custom models.

Snapshot isolation must be enabled by the database administrator. If unavailable, the explicit
`--allow-source-locks` option permits a serializable read transaction; this can block compiler writes
until the import finishes. The importer never changes the source database's settings or data.

The complete import is staged in connection-local temporary SQLite storage. Only a successful,
row-count-verified import replaces the live usage snapshot in one transaction. Query failures,
unresolved references, cancellation, or a competing import leave the previous complete snapshot
available. An empty source is rejected unless `--allow-empty` is supplied. `--store-raw` retains the
original SQL rows for diagnosis; it is off by default to avoid unnecessary database growth.

SQL identifiers come from allowlisted tables and inspected columns. The driver is loaded only by
this command, so indexing and serving do not require SQL Server. Refresh the snapshot after relevant
compiler cross-reference updates.

The `find_usages` MCP tool searches these compiler-derived rows by target object and optional method.
Its results may include source/target methods, decoded compiler reference kinds such as
`MethodCall`, `TypeReference`, and `MethodOverride`, line/column, and the source table. Numeric kinds
not present in the compiler `CrossReferenceKind` enum are retained as `Unknown(<value>)` instead of
being silently mislabeled.
Check `get_usage_snapshot_status` before interpreting an empty result: no import, legacy rows without
recorded provenance, and an intentionally empty successful snapshot are distinct states. The import
timestamp does not prove that the compiler database itself is current. `find_references` remains the
separate structural/declared relationship query and should not be interpreted as a compiler call graph.

## Optional performance trace data (Trace Parser)

Trace Parser imports an `.etl` trace into an `AxTrace` SQL Server database. `index-trace` reads
per-session aggregates from it (session totals, per-method call counts and times, and SQL
statements with their tables) and stores them in the local index. Set the connection string in
`D365_TRACE_CONNECTION_STRING` (read-only login, same guidance as for XRef):

```text
d365-fno-mcp-server index-trace --db-path ./d365_index.db --trace "Sales order posting"
```

Without SQL Server access, import a JSON file with the same fields:

```text
d365-fno-mcp-server index-trace --from-json ./trace.json --source posting-trace
```

```json
{
  "sessions": [{ "session_id": "1", "trace_name": "Posting", "user_name": "admin", "total_ms": 12000, "db_ms": 8000, "db_calls": 5200 }],
  "methods": [{ "session_id": "1", "method_name": "SalesFormLetter::run", "calls": 1, "inclusive_ms": 11000, "exclusive_ms": 50, "db_ms": 10, "db_calls": 4, "worst_line_db_calls": 3, "worst_line_db_ms": 8 }],
  "statements": [{ "session_id": "1", "statement": "SELECT ... FROM SALESLINE ...", "table_names": "SALESLINE", "method_name": "SalesLine::find", "executions": 400, "total_ms": 900, "max_ms": 12 }]
}
```

The command checks the `AxTrace` columns before reading and fails if they are missing. Queries are
parameterized, and methods and statements are capped per session (`--max-rows`). Each `--source`
label is one import: importing it again replaces it in one transaction, and a failed import keeps
the previous data. The N+1 (more than 100 calls, under 5 ms average) and slow SQL (over 5 s)
defaults come from the FastTrack Trace Parser Agent (MIT License, Copyright (c) Microsoft
Corporation), and each tool accepts its own thresholds.

Traces contain user names and SQL text. They stay in the local index unless the private Azure
worker explicitly includes the import in a production candidate.

## Telemetry queries (KQL)

`generate_kql_query` returns KQL text for you to run in Application Insights or Log Analytics.
The server never connects to Azure. Scenarios:

| Target | Scenarios |
|---|---|
| Application Insights (`customEvents`, `exceptions`) | `batch-failures`, `batch-failures-over-time`, `batch-long-running-tasks`, `batch-throttling`, `batch-throttled-vs-running`, `batch-thread-availability`, `batch-priority-distribution`, `batch-queue-sizes`, `batch-exceptions`, `xpp-exceptions`, `slow-sql` |
| Log Analytics (Commerce Store Monitoring Agent) | `store-heartbeat`, `store-commerce-events`, `store-db-metrics`, `store-perf` |

Optional filters:
- `timespan` (for example `24h`) or `startTime`/`endTime`
- `environmentId`
- `batchJobIds`
- `className`, which is checked against the index
- `computer`

Values are escaped as KQL string literals. Each result lists its target and prerequisites. Batch
events need 10.0.44 (build 7.0.7606.126+) or 10.0.45 (build 7.0.7690.21+) or later, with batch
telemetry enabled in *Monitoring and telemetry parameters*. `analyze_batch_class` includes the
failure and long-running queries for the analysed class.

Query shapes and field names are adapted from Microsoft's Dynamics-365-FastTrack-FSCM-Telemetry-Samples
(MIT License, Copyright (c) Microsoft Corporation).

## Optional OData metadata

`index-odata-metadata` imports a `$metadata` document you saved from an environment
(`GET https://<environment>/data/$metadata`, signed in as usual). The server still never connects to an
environment: the command only reads the file. With an import, `get_entity_relationships` adds an `odata`
section: the entity's entity type, entity set and key as the service publishes them, each navigation
property with its target entity and referential constraints, whether a relation declared on the entity
matches it (`derived`), and the declared relations the service does not publish (`notInMetadata`).

```text
d365-fno-mcp-server index-odata-metadata --file ./metadata.xml --db-path ./d365_index.db
```

Each import replaces the previous one in one transaction and records the file name, time and SHA-256.
The data lives in three tables of their own (`ax_odata_entity_types`, `ax_odata_navigation`,
`ax_odata_imports`), created by the first import; an index without them behaves as before. The metadata
reflects the configuration of the environment it came from, so import one from an environment on the
same application version as the index.

## Optional release plans

`index-release-plans` downloads the public feed behind
[releaseplans.microsoft.com](https://releaseplans.microsoft.com) and stores the Finance, Supply
Chain Management, Commerce, Project Operations, Human Resources and F&O cross-app features in the
local index. It and `index-docs` are the only commands that call the public internet, and they run only when you start them.
The MCP tools read the local copy.

```text
d365-fno-mcp-server index-release-plans --db-path ./d365_index.db
```

The feed returns 100 features per page, so a full download reads about 13 pages and takes around a
minute. Each import replaces the previous one in one transaction; a failed import keeps the old data.
Without internet access, save the feed JSON elsewhere (one page, an array of pages, or an array of
features) and import it with `--from-json`. Release plans are public and may be included in an
Azure-built production candidate.

`check_feature_impact` is a name-based heuristic: it turns the feature name into AOT prefixes
(vendor → `Vend`, warehouse → `WHS`, …) or uses the `terms` you pass, and with `packages` lists
your objects that match or extend, use or reference the matching objects. Use it to decide what to
regression test, not as a Microsoft impact analysis.

Microsoft announced it would stop publishing release plans after September 2026 in favour of the
Microsoft AI at Work roadmap. If the feed is gone, the command fails and the last imported copy stays
in the index; `--from-json` still works with a saved feed. The paging and product scope follow the FastTrack Release Planner Helper
(MIT License, Copyright (c) Microsoft Corporation).

## Optional documentation sites

`index-docs` stores a documentation site, such as guides for finance and operations development,
integration and administration, in the local index. `search_docs` and `get_doc_page` read that copy,
so the server never calls the site. Imported pages are reference material. They are separate from
the curated [knowledge base](#knowledge-filter): they never filter or annotate other tools' results,
and the digester is not involved.

```text
# Crawl a site: same host, under the start page's folder (or --scope), robots.txt respected
d365-fno-mcp-server index-docs --url https://docs.example.com/fno/ --source fno-docs --db-path ./d365_index.db

# Or import a local copy (for example a cloned docs repository) of .md/.html files
d365-fno-mcp-server index-docs --from-dir ./docs-repo/articles --base-url https://docs.example.com/fno --source fno-docs
```

For the finance and operations docs on Microsoft Learn, import a sparse clone of the public
`MicrosoftDocs/Dynamics-365-Unified-Operations-Public` repository instead of crawling the site.
`--include` keeps only the folders you want:

```text
git clone --depth 1 --filter=blob:none --sparse https://github.com/MicrosoftDocs/Dynamics-365-Unified-Operations-Public
cd Dynamics-365-Unified-Operations-Public
git sparse-checkout set articles/fin-ops-core/dev-itpro
d365-fno-mcp-server index-docs --from-dir articles/fin-ops-core/dev-itpro \
  --base-url https://learn.microsoft.com/en-us/dynamics365/fin-ops-core/dev-itpro --source fno-learn \
  --include dev-tools,extensibility,dev-ref,perf-test,user-interface,data-entities,business-events,power-platform,sysadmin,deployment,database,lifecycle-services,migration-upgrade,organization-administration \
  --db-path ./d365_index.db
```

Folder imports skip `includes` and `media` folders, map `index.md` to its folder URL, and drop
Learn-only markup (`[!INCLUDE]`, `:::image`, `[!div]`) while keeping `[!NOTE]`-style alerts as
labels. An `--include` name that matches no files is reported.

The crawler fetches one page at a time with `--delay-ms` between requests (default 500), follows
links on HTML pages, skips pages marked `noindex` and non-HTML files, and stops at `--max-pages`
(default 2000), saying so when links were left. With `--include`, pages outside those folders are
still read for their links but are not stored. Each page is split into its `##`/`###` sections, and
long sections are split again, so a search hit points at the part of the page that matched.
Re-importing a `--source` label replaces that source in one transaction and keeps the others; a run
that finds no pages leaves the old copy in place. Check the site's terms before importing it,
and keep private documentation out of a hosted index that other people can query.

## Local agents (GitHub Copilot and Claude Code)

[`agents/`](agents) contains four ready-made agents: `xpp-developer`, `performance-reviewer`,
`security-reviewer` and `release-planner`. They come as GitHub Copilot custom agents
(`agents/github-copilot/*.agent.md`, for VS Code and Copilot CLI) and as Claude Code subagents
(`agents/claude-code/*.md`). Each uses a focused set of this server's tools plus the Microsoft
Learn MCP server, and none of them can use the write tools. Register the servers as `d365-fno`
and `microsoft-learn`, then copy the files into `.github/agents/` or `.claude/agents/` in your X++
repo. Setup, client configs and customization: [docs/local-agents.md](docs/local-agents.md).
Edit `agents/source/` and run `npm run build:agents` to regenerate both formats.

For the GitHub Copilot app, Copilot CLI and VS Code, the same agent and skills also ship as an agent plugin with the
d365-fno server entry and the guidance rule: `copilot plugin marketplace add EGMamo/D365-FnO-MCP-Server`, then
`copilot plugin install d365-fno@d365-fno-mcp`. See [docs/copilot-plugin.md](docs/copilot-plugin.md).

What the server reads, stores, sends and logs, and the limits of its results:
[docs/responsible-ai-faq.md](docs/responsible-ai-faq.md).

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for the rules the code follows and the pull request checklist.

```bash
npm install
npm run check       # typecheck, lint, build, knowledge headers, full test suite
npm run test:e2e    # rebuild and run the compiled HTTP/MCP suite only
npm run test:golden:update  # rewrite the golden-master tool snapshots after an intended output change
npm run typecheck   # tsc --noEmit
npm run lint        # eslint src/ tests/
npm run build       # emits to dist/
npm test            # vitest run
npm run dev         # tsx watch src/index.ts
docker build -t d365-fno-mcp-server:local .   # hosted image (needs Docker with BuildKit)
```

Build before running the full suite: compiled-server integration tests launch `dist/src/index.js`
and use real SDK clients over HTTP. They cover tool discovery, resources/prompts, disabled
writes and indexing, an offline project write, a prebuilt index served without a packages directory
under named API keys, SDK version warnings, and nonzero startup failures when the port is occupied.
`npm run check` and `npm run test:e2e` build first so these tests always use current code.
`.worktrees` are excluded from discovery. CI runs `npm run check` on Node 26 on Linux and Windows and
on Node 24 (the minimum) on Linux, each pinned to a minor that the Dockerfile shares, and builds and smoke-tests the container image; these checks do not substitute for a live Finance
Operations compiler test.

The golden-master test (`tests/goldenMaster.test.ts`) indexes the small fixture model in
`tests/fixtures/golden` (a standard-like package and a custom extension package) and calls every
read-only index-backed tool on it. Each tool's output is kept in `tests/__golden__/<tool>.json`; any
change to a tool's answer fails the test with a field-level diff. When the change is intended, run
`npm run test:golden:update` and commit the rewritten files with the change, so the review shows the
exact output difference. A new read-only tool needs a case in the test's `CASES` table.

The current readiness evidence and remaining work are tracked in
[docs/production-readiness.md](docs/production-readiness.md).

An opt-in SQL contract test executes only read queries against a populated development xref
database. Set `D365_RUN_SQL_INTEGRATION=1` and `D365_XREF_CONNECTION_STRING`, then run
`npx vitest run tests/xrefSql.live.test.ts`. If source locks are acceptable, additionally set
`D365_TEST_ALLOW_SOURCE_LOCKS=1`. Without opt-in this test is reported as skipped, not live-validated.

`mssql` is an optional dependency: only `index-xref` and `index-trace` load it, so the container image and
`npm install --omit=optional` leave it out.

## Security notes

- **API keys** — every key must be at least 32 characters; generate one per person with `openssl rand -hex 32` and list them in `MCP_API_KEYS`. Each request is checked against every key in constant time, only the key's name is logged, and a session is bound to the SHA-256 digest of the key that opened it (never the name, which can collide across the fixed list and the registry). The `/health` and `/live` endpoints are the only unauthenticated routes.
- **Rate limiting** — requests are limited per client IP (`RATE_LIMIT_MAX_REQUESTS` per `RATE_LIMIT_WINDOW_MS`). Limiting is deliberately keyed on IP only, so rotating credentials cannot bypass the limit.
- **Trust proxy** — `TRUST_PROXY_HOPS` defaults to `0`, meaning `X-Forwarded-For` is ignored and the socket address is used. Only raise it when the server genuinely sits behind that many trusted proxies; otherwise clients can spoof their IP and evade rate limiting. Even with hops set, the forwarded headers are believed only when the direct socket peer is loopback or a private address, and the key-administration HTTPS guard never accepts a forged `X-Forwarded-Proto` from a remote client that connects directly.
- **Host allowlist** — set `D365_ALLOWED_HOSTS` to the public hostname(s) the server sits behind to refuse requests with any other `Host` header (DNS-rebinding protection) before rate limiting and auth.
- **Session limits** — `MAX_CONCURRENT_SESSIONS`, `MAX_SESSIONS_PER_API_KEY` and `SESSION_IDLE_TIMEOUT_MS` bound memory use and clean up abandoned sessions.
- **Exposure** — the server grants read access to your source metadata and should not be exposed to untrusted networks. It binds every interface unless `MCP_HOST` says otherwise; set `MCP_HOST=127.0.0.1` for a local server, and front a shared one with TLS (App Service terminates HTTPS in hosted mode).
- **Write tools over HTTP** — with `D365_ENABLE_WRITE_TOOLS=1` every API key can use the write tools. Enable them only on a local or single-user server. No tool adds or changes knowledge base topics.
- **Data and AI use** — see the [Responsible AI and security FAQ](docs/responsible-ai-faq.md) for what the server reads, stores and sends, and how to review AI output that uses it.
- **Reporting a vulnerability** — see [SECURITY.md](SECURITY.md).

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| HTTP `401 Unauthorized` | The answer says which: no key was sent (send it as `X-API-Key: <key>` or `Authorization: Bearer <key>`), or the key was not recognized: it may have been revoked, so ask your operator for a new one (`keys new`). |
| HTTP `429 Too Many Requests` | Too many requests from your address (the answer says how many seconds to wait), or your key holds its maximum number of sessions: close one, or wait for idle sessions to end. |
| HTTP `503 Service Unavailable` | The server is starting, or every session slot is taken; retry after the `Retry-After` seconds. |
| Startup fails with `key for '<name>' is N characters` | Keys need at least 32 characters. Generate one with `openssl rand -hex 32`. |
| Startup fails with `documentation placeholder` | The key is still the sample value from an old `.env.example`. Generate a real one. |
| HTTP `403 Session belongs to a different API key` | A client reused another key's `mcp-session-id`. Reconnect so the client starts a new session. |
| HTTP `404 Session not found` | The session expired (`SESSION_IDLE_TIMEOUT_MS`) or the server restarted. Reconnect. |
| `index` logs `Pruning skipped` and deleted objects stay in the index | The scan overlapped less than half of the objects already indexed, usually a wrong or partly mounted `D365_PACKAGES_DIR`. Fix the path; set `D365_BYPASS_PRUNE_GUARD=1` only for an intended large deletion. |
| `index-xref` says the `mssql` or `msnodesqlv8` driver is missing | Install it where the CLI is installed: `npm install mssql`, and for Windows sign-in also `npm install msnodesqlv8` plus ODBC Driver 17 or 18. |
| `get_element_xml` cannot read the source file | The index was built with `D365_INDEX_STORE_RAW_XML=0` and the file has moved, or the index is served from an artifact bundle. Rebuild with raw XML stored. |
| Not sure which index a server is serving | Call `GET /status` or the `get_index_stats` tool: application version, build time and, on a hosted server, the bundle. A server older than this feature answers `/status` with `404`. |
| Anything else | Run `d365-fno-mcp-server doctor`; it checks configuration, paths and index access. |

## License

MIT — see [LICENSE](LICENSE).
