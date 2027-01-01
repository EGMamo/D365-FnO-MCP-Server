# Hybrid gateway

The gateway is a loopback MCP server for your agent that combines two indexes: the hosted server's
index of standard Microsoft and ISV metadata, and a second index of your own custom models that it
builds on your machine. The agent sees one `d365-fno` server. Your custom code is read from disk and
indexed locally; its contents are never sent to the hosted server (see [Privacy](#privacy) for what
is sent).

## Why

The hosted server serves an index that the Azure worker builds from the X++ SDK, so it knows only
standard metadata. It has no upload route, and custom code should not be sent to a shared server
anyway. An agent connected to the hosted server alone therefore cannot see your custom tables, table
extensions, Chain of Command classes, labels, security objects or the custom code that calls standard
objects.

The gateway closes that gap on the developer's machine: it indexes only the folder that holds your
custom models, answers questions about those objects itself, and merges its answers with the hosted
ones where both sides matter (search, labels, schemas, references, impact).

## Architecture

```text
Agent (Claude Code, Copilot, VS Code, Visual Studio)
        |
        | http://127.0.0.1:3101/mcp
        | Authorization: Bearer <gateway token>
        v
Hybrid gateway  (this machine; 127.0.0.1 only; Host allow-list)
        |
        |-- router: local-only | owner-routed | merged | forwarded
        |
        |-- local tool handlers --> custom index (SQLite, ./.d365/custom_index.db)
        |                                 ^
        |                                 | incremental re-index (file watcher + TTL)
        |                           D365_CUSTOM_METADATA_DIR  (your custom models)
        |
        `-- one hosted session per agent session
                |
                | HTTPS, X-API-Key, X-D365-Client-Sdk-Version
                v
        Hosted MCP server  (standard and ISV metadata index)
```

- The gateway reuses the server's HTTP transport (API-key check, sessions, rate limit, `/health`),
  so an agent talks to it exactly as it talks to `serve`. The hosted server's `GET /status` is not
  part of it: the gateway answers `404` there, and `local_index_status` is its counterpart.
- Every agent session opens its own session to the hosted server, so the hosted server keeps its
  per-agent state. The hosted tool list is shared and cached.
- The local tools are the same read-only handlers the server uses, run against the custom index.
  The gateway registers no write tools.

## Setup

You need Node.js 24 or higher, a build of this repo (`npm install`, `npm run build`), the hosted
server's URL and your personal API key from the operator, and the folder that holds your custom
models.

In Visual Studio you do not need the steps below: the extension's **Set Custom Models Folder...**
starts this gateway for you and keeps the hosted key in Windows Credential Manager (see
[Visual Studio extension](visual-studio-extension.md#custom-models)). Use the steps for other
clients such as Claude Code, Copilot CLI or VS Code.

### 1. Configure

Set these in the environment or in a `.env` file in the folder you start the gateway from (the same
`.env` loading as `serve`). They are also documented in [`.env.example`](../.env.example).

| Variable | Default | Description |
| --- | --- | --- |
| `D365_HOSTED_MCP_URL` | _(required)_ | Hosted MCP endpoint. Must be `https://`, except `http://` is accepted for `127.0.0.1`, `localhost` and `::1`. A URL without a path gets `/mcp` appended. No credentials in the URL. |
| `D365_HOSTED_API_KEY` or `D365_HOSTED_API_KEY_FILE` | _(one required)_ | Your hosted API key, sent as `X-API-Key`. Set exactly one. Prefer the file form: the file holds the key alone (surrounding whitespace is trimmed), which keeps it out of the environment and shell history. |
| `D365_CUSTOM_METADATA_DIR` | _(required)_ | Folder with your custom models, laid out as `<Package>/<Model>/Ax<Type>/*.xml`. It must exist. `D365_PROJECT_DIR` is accepted as a legacy fallback when this is empty. Point it at your own models only: standard models found there would be indexed locally and win over the hosted rows of the same name. |
| `D365_LOCAL_INDEX_DB_PATH` | `./.d365/custom_index.db` | SQLite file of the custom index, resolved to an absolute path from the folder you start the gateway in. `:memory:` is accepted (the index is then rebuilt on every start and a generated token is not kept). It must differ from `D365_INDEX_DB_PATH`; the main index is never touched. The token file lives in the same folder. |
| `D365_GATEWAY_PORT` | `3101` | Loopback port, 1 to 65535. The gateway always binds `127.0.0.1`. |
| `D365_GATEWAY_TOKEN` | _(generated)_ | Bearer token your agent presents. At least 32 characters, no whitespace, not a documentation placeholder; `openssl rand -hex 32` makes one. When unset, the gateway generates one and keeps it in a token file (see [Token](#3-start-and-find-the-token)). |
| `D365_APP_VERSION` | _(empty)_ | Four-part application version of your own `PackagesLocalDirectory`, e.g. `10.0.2645.136`. The gateway declares it to the hosted server in `X-D365-Client-Sdk-Version`, which tells the agent when its index describes a different application version (see [SDK version warnings](../README.md#sdk-version-warnings)). A version your agent's client declares itself takes precedence. A value that is not printable ASCII of 64 characters or fewer is not sent, with a warning. |
| `D365_GATEWAY_PRIVATE_PREFIXES` | _(empty)_ | Comma-separated name prefixes (for example your customer prefix) that must never be sent to the hosted server. See [Privacy](#privacy). |
| `D365_GATEWAY_FORWARD_POLICY` | `open` | `open` forwards names as before (the prefix checks still apply). `allowlist` forwards only names the standard index knows: an object, or a member it declares (`CustTable.find`). Anything else is treated like a private name, so without `D365_GATEWAY_STANDARD_INDEX_DB_PATH` no call that names anything is forwarded. The standard index must be the hosted standard bundle, never an index that holds customer models. See [Privacy](#privacy). |
| `D365_TOOL_PROFILE` | `full` | `core` offers agents only the core read tools (see [Tool profiles](../README.md#tool-profiles)) plus `local_index_status`, and refuses calls to the others without sending them anywhere. `full` lists every hosted tool. |
| `D365_GATEWAY_STANDARD_INDEX_DB_PATH` | _(empty)_ | Optional index of the standard application: the standard local index that `index-standard` builds from the SDK on this machine, or the `d365_index.db` of the validated bundle the hosted server serves (see [Standard index](#standard-index) for where each comes from and how to check it). The gateway opens it read-only and lays the custom index over it, so the forwarded tools run locally. It must be an existing file and differ from `D365_LOCAL_INDEX_DB_PATH`. See [Standard index](#standard-index). |
| `D365_GATEWAY_XREF_CONNECTION_STRING` | _(empty)_ | Optional connection string of the compiler's cross-reference database, for example `Server=(LocalDB)\MSSQLLocalDB;Database=XRef_<config>;Trusted_Connection=yes`. After the custom index is built, the references whose source or target is a custom object are imported into it, so `find_usages` lists call sites in custom code ahead of the hosted ones. Windows authentication needs the optional `msnodesqlv8` driver and an ODBC driver for SQL Server. A database without snapshot isolation is read serializably, which can hold a compile's writes until the read ends. SQL Server selects the rows: the gateway reads `dbo.Names` once, sends the IDs of the custom objects back as one JSON parameter and counts and streams only the `dbo.References` rows whose source or target is one of them (`OPENJSON`, so compatibility level 130 or later). When no `Names` row is a custom object, the import is a proven empty one. Older `SysXRef*` schemas, or a database without `OPENJSON`, fail instead of being read in full. Each SQL request times out after 2 minutes and the whole import after 3. A failure or timeout is logged, rolls the read back and keeps the previous import. The string is never logged. |
| `D365_GATEWAY_UPSTREAM_TIMEOUT_MS` | `15000` | How long to wait for the hosted server before falling back to local results with a warning. 1000 to 120000. |
| `D365_GATEWAY_REINDEX_TTL_MS` | `30000` | Longest the custom index is served without a re-check, in case the file watcher misses a change. 1000 to 3600000. |
| `D365_GATEWAY_SESSION_IDLE_TIMEOUT_MS` | `1800000` | The gateway holds at most 25 agent sessions; one nobody used for this long is closed. 60000 to 86400000. |
| `D365_GATEWAY_SESSION_EVICT_AFTER_MS` | `15000` | When all 25 sessions are taken, a new agent gets the slot of the least recently used session that has been idle this long and has no request or event stream open; that agent is answered `404 Session not found` and reconnects on its next call. For headless runs (for example `claude -p`) that never end their sessions. 0 to 3600000; `0` refuses new agents with 503 until a session times out. |
| `D365_VISUAL_STUDIO_WORKSPACE_DIR`, `D365_TARGET_SOLUTION`, `D365_TARGET_PROJECT`, `D365_TARGET_PACKAGE`, `D365_TARGET_MODEL` | _(empty)_ | Optional. Read by the local `get_visual_studio_workspace` tool exactly as `serve` reads them. |

An invalid value stops the gateway at startup with every problem listed. The messages never contain
the hosted key, the key file's path or the token. `MCP_LOG_LEVEL` sets the log level, as for `serve`.

Example `.env`:

```dotenv
D365_HOSTED_MCP_URL=https://<app>.azurewebsites.net/mcp
D365_HOSTED_API_KEY_FILE=C:\Users\me\.d365\hosted-api-key
D365_CUSTOM_METADATA_DIR=C:\Source\Metadata
D365_APP_VERSION=10.0.2645.136
D365_GATEWAY_PRIVATE_PREFIXES=Contoso
```

### 2. Check

```bash
npm run doctor
```

When `D365_HOSTED_MCP_URL` is set, `doctor` also validates the gateway settings, that the custom
folder is readable and holds metadata, that the local index path is writable, that the hosted server
answers `/health`, that the hosted key is accepted, whether the hosted server's major and minor
version match the gateway's and, when the hosted server provides `/status`, which index it serves
(application version and build time, bundle id, server version), compared with `D365_APP_VERSION`: a
difference is a warning, and an older hosted server without `/status` adds nothing. `/status` is asked
for beside the configured MCP URL (`https://<host>/d365/mcp` gives `https://<host>/d365/status`); a URL
that does not end in `/mcp` is not asked, so the key never goes to a path you did not configure. It reports no key
or token. On a machine that sets the hosted URL but
not `D365_ARTIFACT_STORE_PATH`, the bundle-store and API-key checks of `serve` are skipped.

With `D365_GATEWAY_STANDARD_INDEX_DB_PATH` set, `doctor` opens that file read-only the way the gateway
does and reports its object count and application version, or fails with the reason the gateway would
refuse to start on it.

When the hosted server cannot be reached, `doctor` fails that check but says the gateway still starts
and answers your custom models. A host that answers `/health` with a 403 page that is not this
server's JSON is named as what Azure App Service sends when the app is stopped or its subscription
is disabled; the key check still runs, because a proxy in front of a working server can refuse
`/health` alone.

### 3. Start and find the token

```bash
npm run gateway
# the same as: node dist/src/index.js gateway
# or, after npm link: d365-fno-mcp-server gateway
```

The first start indexes the custom folder before the gateway listens, which takes longer for a
large code base; later starts re-read only files that changed. The gateway then contacts the hosted
server once to learn its instructions, version and tool list, and answers `503` until that attempt
has finished (an unreachable hosted server delays this by up to the upstream timeout; it is not
fatal). It prints the URL it listens on and a client entry for VS Code and Visual Studio to paste.

The token is never printed. Without `D365_GATEWAY_TOKEN` the gateway generates 32 random bytes (64 hex
characters) on first start, stores them in `gateway-token` in the folder of the local index
(`./.d365/gateway-token` by default) and reuses the file on every later start. To rotate the token,
delete the file and restart, or set `D365_GATEWAY_TOKEN`. Stop the gateway with Ctrl+C.

To run two gateways on one machine (two code bases), give each its own `D365_GATEWAY_PORT` and
`D365_LOCAL_INDEX_DB_PATH`; each keeps its token next to its own index.

While it runs with a token file, the gateway also writes `~/.d365-fno/gateway.json` (owner-only; set
`D365_GATEWAY_STATE_FILE` to move it): its URL, the path of the token file and its process id, never the
token. `d365-fno-mcp connect`, which the [Copilot agent plugin](copilot-plugin.md) starts, reads it to find
the gateway. The file is removed when the gateway stops; with two gateways it describes the one started last.
A gateway whose token comes from `D365_GATEWAY_TOKEN` writes no state file.

### 4. Point the agent at the gateway

Register the gateway under the same name the hosted server uses, **`d365-fno`**, so the prebuilt
[local agents](local-agents.md) keep their tool prefixes. Use one `d365-fno` entry at a time: the
gateway replaces the hosted entry, it does not run beside it. Use `127.0.0.1` in the URL; the
gateway answers only to `127.0.0.1:<port>` and `localhost:<port>` (without the port for port 80,
which clients leave out).

**VS Code**: `.vscode/mcp.json`. **Visual Studio**: `.mcp.json` next to the solution, same shape.

```json
{
  "inputs": [
    {
      "id": "d365-gateway-token",
      "type": "promptString",
      "description": "D365 gateway token",
      "password": true
    }
  ],
  "servers": {
    "d365-fno": {
      "type": "http",
      "url": "http://127.0.0.1:3101/mcp",
      "headers": { "Authorization": "Bearer ${input:d365-gateway-token}" }
    },
    "microsoft-learn": {
      "type": "http",
      "url": "https://learn.microsoft.com/api/mcp"
    }
  }
}
```

**Claude Code**: `.mcp.json` in the project root. The file holds no secret; the token comes from the
environment of the shell that starts Claude Code.

```json
{
  "mcpServers": {
    "d365-fno": {
      "type": "http",
      "url": "http://127.0.0.1:3101/mcp",
      "headers": { "Authorization": "Bearer ${D365_GATEWAY_TOKEN}" }
    },
    "microsoft-learn": { "type": "http", "url": "https://learn.microsoft.com/api/mcp" }
  }
}
```

```bash
export D365_GATEWAY_TOKEN="$(cat .d365/gateway-token)"      # PowerShell: $env:D365_GATEWAY_TOKEN = (Get-Content .d365\gateway-token).Trim()
```

**GitHub Copilot CLI**: `~/.copilot/mcp-config.json`, with the same `D365_GATEWAY_TOKEN` variable.

```json
{
  "mcpServers": {
    "d365-fno": {
      "type": "http",
      "url": "http://127.0.0.1:3101/mcp",
      "headers": { "Authorization": "Bearer ${D365_GATEWAY_TOKEN}" },
      "tools": ["*"]
    },
    "microsoft-learn": { "type": "http", "url": "https://learn.microsoft.com/api/mcp", "tools": ["*"] }
  }
}
```

The gateway also accepts the token as `X-API-Key: <token>`. If you set `D365_GATEWAY_TOKEN` in the
environment before starting the gateway, the same variable serves both sides.

### 5. Verify

Ask the agent to call `local_index_status`. It reports the custom index (`objects`, `labels`,
`lastRefreshAt`, `watcher`, `lastError`), whether the hosted server is reachable and its version,
and any merge tools that are forwarded because of a schema mismatch. Then try `get_index_stats`
(forwarded, so it describes the hosted index) and a `search_symbols` for one of your own objects; a
custom hit carries `"source": "local"`.

## Which tools go where

Every tool call takes one of four routes. The route names below are the lists exported by
`src/gateway/router.ts` (`LOCAL_ONLY_TOOL_NAMES`, `OWNER_ROUTED_TOOL_NAMES`, `MERGE_TOOL_NAMES`);
every other tool is forwarded.

- **Local-only**: answered from this machine, never sent upstream.
- **Owner-routed**: the tool names one object. If the custom index holds that object, the local tool
  answers and nothing is sent upstream; otherwise the call goes to the hosted server unchanged.
- **Merged**: the gateway asks the hosted server and runs the local logic, then combines both
  answers.
- **Forwarded**: sent to the hosted server unchanged, and its answer is returned unchanged.

For local-only, owner-routed and merged tools, the arguments are checked with the same zod rules as
the server's own tools before anything is sent upstream; an invalid call is rejected locally with
the usual "Input validation error". Forwarded tools are validated by the hosted server.

| Route | Tool | What the gateway does |
| --- | --- | --- |
| Local-only | `local_index_status` | Gateway-only tool: custom index counts and state, hosted reachability and version, skewed tools, tool surface skew, tool profile. Shows the custom folder by name only. |
| Local-only | `get_visual_studio_workspace` | Reads this machine's workspace settings. Listed even when the hosted server lacks it. |
| Owner-routed | `get_enum_values` | By `enumName` (Enum). |
| Owner-routed | `get_edt_details` | By `edtName` (Edt). |
| Owner-routed | `get_form_datasources` | By `formName` (Form). |
| Owner-routed | `get_query_datasources` | By `queryName` (Query). |
| Owner-routed | `get_data_entity_details` | By `entityName` (DataEntity). |
| Owner-routed | `get_entity_relationships` | By `entity` (DataEntity, AOT name). A public entity or collection name is not found locally, so it goes to the hosted server. |
| Owner-routed | `get_method_signature` | By `className` (Class, then Table, View, Map). A custom class is read with the standard index laid under it when there is one, so a method it inherits from a standard class is found; without one the answer names the base class to ask about. |
| Owner-routed | `get_method_source` | By `objectName`, among the given `objectType` or Class, Table, Form, DataEntity, View, Map and Query. A custom element asked for under the wrong type is still answered locally, with a `typeNote`. A custom class or table is read with the standard index laid under it when there is one, so a method it inherits from a standard class is returned; without one the miss names the base class to ask about. A call with `methods` is split into one call per entry, each routed by its own element, and the answers are joined under `results`. |
| Owner-routed | `get_element_xml` | By `name` and `type`. |
| Split | `verify_xpp_names` | The names are read from `source` on the machine and checked against the custom index (or the standard index with custom laid on top). Without a standard index, only the names it could not resolve (an owner the custom index does not hold, never a private-prefixed name, each a single identifier) go to the hosted server as `references` parts; the source never leaves. A `next method()` or `this.member` call in a Chain of Command class goes out as the extended element and the member, without the name of the class it is written in. Listed in local mode and before the hosted tool list has loaded. They are sent in batches of 100 and scanned for custom content first. If the hosted server cannot be reached, or its answer was cut by the result budget, those names come back under `notChecked` with a warning. In local mode a name whose owner the custom index lacks is `notChecked` too (unknown, not invented). |
| Owner-routed | `get_security_object` | By `name` and `type` (Role, Duty or Privilege). |
| Owner-routed | `check_xpp_best_practices` | By `objectName`, among the given `objectType` or Class, Table, Form, DataEntity, View, Map and Query. A custom element asked for under the wrong type is still answered locally, with a `typeNote`. With `source` it always runs locally and nothing is sent upstream. With a [standard index](#standard-index), a custom element and pasted `source` are checked over both layers, so the standard class or table a Chain of Command class wraps is found for the `next` checks, and standard tables for `WhereNotIndexed`. Without one, those lookups see the custom index only and the notes say what was skipped. |
| Owner-routed | `create_coc_extension`, `create_class_extension` | By `targetClass` (Class, Table or Form). A custom target is drafted locally. |
| Owner-routed | `create_table_extension` | By `targetTable`. |
| Owner-routed | `create_event_handler` | By `targetName` among the given `targetType` or Table and Class. |
| Owner-routed | `create_form_event_handler` | By `formName`. |
| Merged | `search_symbols` | Local and hosted hits in one list, one row per type and name with the local row winning, ordered exact name, prefix, substring, other (the classes `explain` reports), local first within a class, then cut to `limit`. With `explain`, local rows get `match` and `explanation` too, and an advisory `score` and `why` from the custom index's own ranks; hosted rows keep the hosted ones. The two are counted in different indexes and are not comparable: the order above is canonical and the score never reorders. |
| Merged | `list_objects` | One page from each side, sorted by type and name within the page. A `package` that the custom index holds is answered locally and not sent upstream. See [Known gaps](#known-gaps). |
| Merged | `list_packages`, `list_models` | Union by name, sorted by name. A name on both sides gets the sum of the two `objectCount` values and `source: "both"`. |
| Merged | `search_labels`, `search_labels_fts` | Local labels first, then hosted; one row per label id and language (language compared without regard to case) with the local row winning; cut to `limit`. |
| Merged | `resolve_label`, `resolve_label_by_language` | Local first. Only a local miss goes upstream, and the hosted answer is returned as it came. |
| Merged | `get_table_schema` | A table in the custom index is answered locally; the fields that table extensions in other custom models add to it are listed under `extensions`. For a standard table: the hosted schema (its `extensions` are the standard ones), plus `localExtensions` (fields that custom table extensions add) and the custom objects that reference the table merged into `xrefs`. References (`xrefs`) are merged only when the call asks for them with `include: ["references"]`. A view or a map of that name is answered like a table. |
| Merged | `get_class_hierarchy` | A class in the custom index is answered locally. For a standard class: the hosted answer plus custom subclasses merged into `children`. |
| Merged | `find_field_access` | The hosted scan of standard X++ plus a local scan of custom X++, which is where code that reads or writes a standard field lives. One report; counts are added and every access row is tagged. |
| Merged | `search_code` | Custom X++ is searched only in the local index and standard X++ by the hosted server. Local matches first, then hosted ones, cut to `limit`; a hosted match in an object the custom index also holds (an overlayered object) is dropped. Every match is tagged. The query goes upstream only when it passes the privacy checks: a private name or pasted X++ keeps the search local. |
| Merged | `find_references` | Union of the hosted list and the custom objects that reference the same object, deduplicated, local first, cut to `limit`. |
| Merged | `find_message_source` | Labels from both sides ranked by score (a custom label first on a tie, listed once per id and language), cut to `limit`. Each label also lists its usages in the local index ahead of the hosted ones, so custom code raising a standard label shows up. |
| Merged | `find_extensions` | Custom extension classes and handlers from the local index first, then the hosted ones, deduplicated, cut to `limit`. The target counts as indexed when either side holds it. A hosted server without the tool leaves the local answer with a warning. |
| Merged | `analyze_impact` | The hosted levels extended by the custom dependents; the local walk starts from the root and from every hosted node. Totals and `truncated` are recomputed, and an object is listed once, at the shallowest depth. |
| Merged | `find_usages` | Hosted call sites plus local usage rows. The local side has rows only if a compiler cross-reference snapshot was imported into the custom index, so it usually adds nothing. With a standard index on this machine, the usages imported into it with `index-xref` (see the README, "The standard application's references") stand in for the hosted ones. `field` and `enumValue` narrow like `method`. |
| Merged | `find_in_client` | With a standard index on this machine: read over the standard and custom menus as one, so a custom entry shows its full path; nothing is sent upstream. Without one: the hosted paths plus those custom menu extensions add, each tagged. A custom entry under a standard menu then starts at that menu's AOT name (`incomplete: true`), because the menu is not in the custom index and its name is not sent upstream to ask. The same goes for a control a custom form extension adds to a standard form; it is found by field only when its data source is named like its table. |
| Merged | `find_entities_for_table` | With a standard index on this machine: read over the standard and custom entities as one; nothing is sent upstream. Without one: the hosted entities plus the custom ones over the table, and what custom extensions add under `extensions` of the entity they extend. A field a custom extension maps through a standard entity's own data source is then found only when that data source is named like its table. |
| Forwarded | everything else | See the list below. |

At the time of writing the forwarded tools of the hosted server are:

- Index: `get_index_stats`, `get_index_staleness`, `get_usage_snapshot_status`. They describe the
  hosted index (`get_index_stats` also gives its application version and bundle);
  `local_index_status` is the custom index's counterpart, and its `standardIndex.appVersion` is the
  copy on your machine.
- Security analysis: `find_security_path`, `analyze_sod_conflicts`, `diff_roles`. (`convert_security_customizations`
  takes a pasted export, so it always runs locally; see [Custom content](#custom-content-never-leaves-the-machine).)
- Entities and generators: `check_entity_odata_readiness`, `create_data_entity`,
  `create_security_privilege`, `create_readonly_role_for_entities`, `create_odata_action`,
  `generate_xpp_class`, `create_runbase_batch`, `create_sys_operation`.
- Semantic layer: `resolve_business_term`, `get_query_patterns` (the recipes ship with the server, so it is
  always forwarded, also with a standard index).
- Telemetry and batch analysis: `generate_kql_query`, `analyze_batch_class`.

A tool the hosted server adds later is forwarded as well, and so are the hosted resources (the
knowledge base) and prompts. The gateway offers no resource templates of its own. The write tools
are not registered in the gateway, and a hosted server refuses them.

## Standard index

The file is either the standard local index that `index-standard` builds from the SDK on your machine
(below), or the database of a bundle the hosted worker built. Either way it does not need the hosted server: the
tools below run on the machine in hosted and local mode alike, also while the hosted server is down. Without
such a file, leave the setting unset: the gateway then forwards these tools to the hosted server, and in local
mode they are not offered.

Forwarded tools are answered by the hosted index alone, so they cannot see custom objects: a custom
role is missing from `find_security_path`, and `create_data_entity` does not know a custom table.
Set `D365_GATEWAY_STANDARD_INDEX_DB_PATH` to an index of the standard application to fix that: the
standard local index, or the database of a bundle the hosted worker built, replaced when you move to a new
application version. `setup` does not offer this setting yet.

With a standard index set, it also stands in for the hosted server in the merge and owner-routed tools
(`search_symbols`, `get_table_schema`, `get_method_source`, `get_element_xml`, ...): in local mode always, and in
hosted mode whenever the hosted server cannot be asked (down, or the call is withheld for privacy). The strategies
merge it with the custom index exactly as they merge hosted answers, and its rows say `source: "standard"`. When
the hosted server was down, the warnings add "standard objects were answered from the standard index on this
machine instead". While the hosted server answers, it stays the source for standard objects.

### Standard local index (built on your machine)

Optional, for when the hosted server is not available. `index-standard` indexes Microsoft's SDK, the
`PackagesLocalDirectory` that the unified developer experience downloads, into its own file. It is never
the custom-code local index (`D365_LOCAL_INDEX_DB_PATH`) and never reads custom code:

```bash
npx d365-fno-mcp-server index-standard                      # SDK from Visual Studio's XPPConfig
npx d365-fno-mcp-server index-standard --packages <...>/PackagesLocalDirectory --app-version 10.0.2790.105
```

- **Where the SDK is.** `--packages` wins. Otherwise the command reads Visual Studio's metadata
  configuration (`%LOCALAPPDATA%\Microsoft\Dynamics365\XPPConfig\*.json`) and takes its "Folders for
  reference metadata". The SDK may move: rerun the command after moving it (and after Visual Studio points at
  the new folder). With several configurations, pick one with `--xppconfig <name>`.
- **Standard code only.** Every model descriptor must name Microsoft as publisher (`--allow-publisher` adds a
  licensed ISV), no package or model may start with a `D365_GATEWAY_PRIVATE_PREFIXES` prefix, a package with
  code but no descriptor is refused, and the folder may not hold, or sit inside, `D365_CUSTOM_METADATA_DIR` or
  the XPPConfig custom metadata folder. Any of these stops the run before anything is written.
- **Size.** By default the index keeps label languages en-US, en-GB, de, nl and ar (`--languages`, or
  `D365_INDEX_LABEL_LANGUAGES`) and leaves raw XML out (`--raw-xml keep` stores it). On the 10.0.2790.105 SDK
  that is about 2.3 GiB instead of 4.2 GiB with XML kept. Without stored XML, `search_code` and
  `find_field_access` still work from the method source rows; the full XML of a standard object is read from the
  SDK folder.
- **Where it goes.** `~/.d365/standard_index.db` (`--db-path` to change it), with
  `standard_index.db.source.json` beside it naming the SDK folder it read. A rerun over the same folder with the
  same XML setting updates the file in place; another folder or setting builds a new file and swaps it in, so
  stop the gateway first on Windows.
- **Turning it on.** `setup` offers the file when it is in its default place; `setup --standard-index <file>` takes any
  other. Both write `D365_GATEWAY_STANDARD_INDEX_DB_PATH`.
- **Provenance.** The index records `index_kind=standard` and the list of input packages, models and
  publishers (never a local path) in `ax_meta`.

### Hosted bundle copy

Where a copied bundle database comes from, and how to check it:

1. **Source.** The hosted worker (`acquire`, then `prepare-bundle`) builds each bundle from the UDE
   packages it acquires for one application version and publishes it to the artifact store (see
   [Azure artifact contract](azure-artifact-contract.md)). The file is the bundle member
   `bundles/<bundle hash>/d365_index.db`; use the bundle that `deployment-pointers.json` lists as
   `active`, the one the hosted server serves. Ask whoever operates the hosted server for a copy: reading
   the artifact store needs their access.
2. **Same bundle as the hosted server.** The bundle ID (`sha256:<hash>`) must equal
   `artifact.bundleId` in the hosted server's `GET /status`. The folder name is the 64-character
   hash without the `sha256:` prefix. Run `node scripts/mcp-deploy-smoke.mjs
   --status-baseline --url <hosted url>` to print the bundle ID (with the key in `MCP_SMOKE_API_KEY`).
3. **Unchanged file.** The SHA-256 of the copied file must equal `index.sha256` in that bundle's
   `manifest.json`, and `d365.applicationVersion` there must match your `D365_APP_VERSION`.
4. **Standard models only.** Use the manifest's `provenance` entries to confirm with the hosted
   server operator that every input is a standard package before using the bundle with
   `D365_GATEWAY_FORWARD_POLICY=allowlist`. See [the allowlist](#privacy).

Keep the file on local disk (not a network share) and replace it, with the same checks, when the
hosted server moves to a new bundle.

The gateway opens the file read-only and lays the custom index over it through views on a second
connection: each of `ax_objects`, `ax_fields`, `ax_methods`, `ax_enum_values`, `ax_datasources`,
`ax_form_controls`, `ax_menu_elements`, `ax_form_layout`, `ax_caption_sources`, `ax_properties`, `ax_security_grants`, `ax_relations`, `ax_extension_points`, `ax_label_refs`, `ax_labels`, `ax_label_sources` and
`ax_xref` reads the standard rows followed by the custom rows. Custom ids are offset by 2^40 so the
two never collide, and a custom object with the same type and name as a standard one (an
overlayered object) hides the standard row with its fields, methods and cross-references. A custom
label with the same id and language hides the standard one. The views read the custom index live, so
a refresh shows up on the next call. Nothing is written to either index through them.

With a standard index set, every forwarded tool the gateway implements runs over the layered index
and nothing is sent upstream for it, which also means a private prefix no longer blocks the call:

- Security analysis: `find_security_path`, `analyze_sod_conflicts`, `diff_roles`,
  `convert_security_customizations`.
- Entities and generators: `check_entity_odata_readiness`, `create_data_entity`,
  `create_security_privilege`, `create_readonly_role_for_entities`, `create_odata_action`,
  `generate_xpp_class`, `create_runbase_batch`, `create_sys_operation`.
- Semantic layer: `resolve_business_term` (custom labels are matched only when no standard label matches,
  because the label full-text table is not layered).

These keep going to the hosted server: the index tools (`get_index_stats`, `get_index_staleness`,
`get_usage_snapshot_status`), which describe the hosted index; the telemetry and batch
tools, which the gateway does not implement; and any tool whose hosted arguments differ
from the gateway's (it is listed in `skewedTools`). Local-only, owner-routed and merged tools are
routed as before. `local_index_status` reports the standard index under `standardIndex` by file name,
object count, build time and application version, never by path.

## How rows are tagged

Merged lists say which side each row came from.

| Field | Meaning |
| --- | --- |
| `source: "local"` | The row comes from the custom index on this machine. |
| `source: "hosted"` | The row comes from the hosted index. |
| `source: "standard"` | The row comes from the standard index on this machine (`D365_GATEWAY_STANDARD_INDEX_DB_PATH`), which answered in the hosted index's place. |
| `source: "both"` | `list_packages` and `list_models` only: the name exists on both sides. |
| `shadowedHosted: true` | On a local row: the hosted index has a row with the same identity (type and name; label id and language; the reference tuple), which was dropped in favour of the local one. |
| `shadowedStandard: true` | The same, when the dropped twin came from the standard index on this machine. |

Local rows lose their numeric `id`: it is a row id of the local database and would collide with
hosted ids. Rows inside merged whole-object answers are tagged too: `xrefs` and `localExtensions`
of `get_table_schema`, `children` of `get_class_hierarchy`, the access rows of `find_field_access`,
the matches of `search_code` and the dependents of `analyze_impact`. A table or class answered by the custom index alone is
that tool's own answer and carries no tags.

Owner-routed and forwarded answers come from one side as that tool gives them, so they carry no
tags. Items the hosted server appends after its payload, such as the `{"knowledge": ...}` hint, are
kept in place. When one side could not answer, a trailing item names the reason:

```json
{ "gateway": { "warnings": ["hosted unavailable: The hosted MCP server at <host> did not respond within 15000 ms."] } }
```

## Failure modes

**The hosted server is unavailable** (unreachable, too slow, or it rejects the key):

- Merged tools return the local results with a `hosted unavailable: <reason>` warning. A single
  failure is remembered for the rest of that call, so a tool that would make several hosted calls
  does not wait for a timeout on each.
- Owner-routed tools answer locally when the custom index holds the object. Otherwise they return
  the local answer (usually "not found" with local suggestions) plus the warning.
- Forwarded tools return an error result: `hosted server unavailable: <reason>.`
- Local-only tools are unaffected.
- `tools/list`: a hosted tool list that was received once is served stale while a refresh fails. If
  none has been received since the gateway started, the list holds only the tools the custom index
  can answer, with descriptions starting `[hosted unavailable]`; when the hosted tools arrive, the
  gateway sends `tools/list_changed` (some clients need a manual refresh).
- Recovery is automatic. The hosted tool list is cached for 60 seconds and, after a failure, retried
  no more often than every 5 seconds. After a failed call the hosted server is left alone for 5
  seconds (calls in that time fail at once with "not connected"); the first call after that goes
  through, and a success makes the hosted side available again, with no restart. A hosted session
  that expired is replaced once per request; any other failure drops the connection, asks the hosted
  server to end its session, and the next call starts a new one. `local_index_status` keeps showing
  `hosted.reachable: false` until a hosted call succeeds.
- Failing to reach the hosted server at startup is a warning, not an error. Reasons shown to the
  agent name the hosted host but contain no URL, file path or credential.

**Version or schema skew:**

- The gateway compares its version with the hosted server's by major and minor. A difference is
  logged and shown as `hosted.versionNote` in `local_index_status`. `doctor` reports it too.
- For each merged tool, the gateway compares the hosted tool's argument names with its own, and the
  allowed values (enum members, minimum and maximum) of each. When they differ, the tool is skewed: the call is forwarded without merging and answered with a warning
  that says so. `local_index_status` lists these under `skewedTools`. Update the gateway (or ask
  the operator to update the hosted server) to restore merging.
- The gateway also compares the hosted tool names with the ones it routes. A merged or owner-routed tool the
  hosted list lacks is reported as `missing`; a hosted tool the gateway does not know (a newer tool, or a renamed
  one) as `unknown`. Both are logged once and shown under `surfaceSkew` in `local_index_status`. An unknown tool is
  still forwarded, under the usual privacy checks, but its answer carries a `surface skew` warning saying the
  custom models were not included, so a renamed merge tool is never answered silently without them. Tools a
  `D365_TOOL_PROFILE=core` hosted server leaves out are not reported as missing.
- `D365_APP_VERSION` is separate: it lets the hosted server tell the agent when its index describes
  another application version than yours. `doctor` makes the same comparison and shows the hosted
  index it compared with.

**The custom index fails to refresh:** the previous index stays in service and `local_index_status`
shows `lastError` (folder paths replaced by `<customDir>` and `<dbDir>`). If the file watcher
cannot start or fails, `watcher` shows `error` and the periodic re-check takes over.

## Refresh behavior

- At startup the custom folder is scanned before the gateway listens. A scan is incremental: files
  whose path and modification time are unchanged are skipped.
- A recursive file watcher marks the index dirty when an XML file, a label file (`*.label.txt`) or
  an entry without a file extension, such as a directory, changes. A refresh waits until changes
  have stopped for one second (and at most five seconds into a burst that never stops, such as a
  build).
- The refresh is lazy and shared. It runs when the next tool call that uses the custom index arrives
  (local-only, owner-routed or merged), and that call waits for it, so the answer reflects the edit.
  Forwarded tools never touch the index.
- Independently of the watcher, the next such call re-checks the folder when the last check is older
  than `D365_GATEWAY_REINDEX_TTL_MS`.
- Deleted files are removed from the index. After a branch switch or mass delete, if rows of
  missing files remain, the gateway rebuilds the custom index from scratch by itself.
- A file whose real path is outside the custom folder is not indexed: a symbolic link or junction
  that leads elsewhere on the machine (or nowhere) is skipped, so a repository checked out into the
  folder cannot get other files read into the index. Links that stay inside the folder are followed.

## Privacy

The gateway indexes your custom code locally and does not upload it. It does send tool arguments to
the hosted server for most tools, and those arguments can contain custom object names.

**What never leaves the machine**

- The contents of the custom index and the files behind it: X++ source, method bodies, element XML,
  field and index definitions, label texts, cross-references, file names and folder paths. The
  gateway sends upstream only the arguments the agent passed, exactly as received; it adds nothing
  it read from the custom index. What the agent puts into those arguments, typically names it saw in
  earlier local answers, is covered below.
- Source passed in `check_xpp_best_practices` or `verify_xpp_names` (`source`), and the answers of `local_index_status` and
  `get_visual_studio_workspace`.
- Custom content in any argument: pasted XML, X++ source or any value over 4096 characters. See
  [Custom content never leaves the machine](#custom-content-never-leaves-the-machine).
- Calls the custom index answers by itself, as the table below shows.

**What can leave the machine**

- Connection facts on every hosted session: the hosted API key (as `X-API-Key`, over HTTPS), the
  client name `d365-fno-mcp-gateway` with the gateway version, and the application version from
  `D365_APP_VERSION` or declared by your client.
- The arguments of tool calls, exactly as the agent wrote them. A custom object, field or label name
  appears upstream whenever it is an argument of a call that goes there:

| Call | Sent to the hosted server |
| --- | --- |
| Forwarded tools | Always, with every argument (including the field lists of generators), unless an argument holds [custom content](#custom-content-never-leaves-the-machine). With a [standard index](#standard-index), never for the tools listed there. |
| Owner-routed tools | Only when the named object is not in the custom index; then with every argument, including a generator's draft specification (extension, field and method names). |
| `get_table_schema`, `get_class_hierarchy` | Only when the table or class is not in the custom index. |
| `resolve_label`, `resolve_label_by_language` | Only when the label is not found locally. |
| `list_objects` | Unless `package` names a package the custom index holds. |
| `search_symbols`, `search_labels`, `search_labels_fts`, `find_references`, `find_usages`, `find_field_access`, `search_code`, `analyze_impact` | Always, even when the name is a custom object (a query with a private name or pasted X++ is not sent). |
| `list_packages`, `list_models` | Always, with no arguments. |
| `verify_xpp_names` | Never the source. Only names the custom index could not resolve, as bare identifiers (`Owner`, `member`, kind): a name is unresolved when its owner is not in the custom index. That is usually a standard object, but it can also be a custom name the draft uses and the index does not hold (a new or misspelt helper). Names with a private prefix (`D365_GATEWAY_PRIVATE_PREFIXES`) are never sent, and with a [standard index](#standard-index) nothing is sent at all. |
| `local_index_status`, `get_visual_studio_workspace`, `check_xpp_best_practices` with `source`, `convert_security_customizations`, any call with custom content | Never. |

- Only reviewed tool names and fields can go upstream. Identifier queries work remotely.
  Free-form text, source fragments, unrecognized fields and nested structures without an explicit
  schema stay local or receive an error. Use a local standard index for full-text searches.
- Resource reads require a `d365kb://` slug path. Prompt names and arguments are limited to slugs
  in supported fields. New hosted tools need a gateway update before use.

**Custom content never leaves the machine**

Custom content that the gateway detects in a call (pasted or drafted XML, X++ source, large payloads)
is never sent to the hosted server, whatever the private prefixes are, in every routing path.
Detection is a heuristic over the argument text, not a classifier; see the limits below. A call
counts as carrying custom content when:

- it is `convert_security_customizations` (its `xml` is a pasted export) or `check_xpp_best_practices`
  with `source`, whatever the case of the argument name (`XML` counts too); or
- any string in its arguments, at any depth and including object keys, is
  - XML markup: `<?xml`, `<![CDATA[`, `<!--`, a closing tag (`</Name>`), a tag with an attribute
    (`<Field Name="x">`), a self-closing tag (`<Methods />`) or an AOT element (`<AxTable`, `<AxClass`, ...).
    A lone `<Name>` is not markup, so a .NET type such as `List<String>` still goes through. The same
    markup counts when it is entity-escaped (`&lt;AxClass&gt;`, `&#60;`, `&#x3C;`) or percent-encoded
    (`%3CAxClass%3E`), up to three levels deep (`&amp;lt;AxClass`, `%253CAxClass`), or when a base64
    run of 16 or more characters (standard or URL-safe, UTF-8 or UTF-16) decodes to such markup.
    Ordinary encoded text such as `Cust%20Table`, `Cust%2520Table` or `R&amp;D` still goes through, and
    so does base64 that decodes to anything else;
  - X++ source: a line break (including U+2028, U+2029 and NEL) together with `;`, `{` or `}`; or, on
    one line, `ttsbegin;`, `ttscommit;` or `ttsabort;`, or a `select` or `while select` statement (at
    the start of the text or after `;`, `{` or `}`) that ends in `;` or `{` and carries an X++ cue: a
    select option such as `firstonly` or `forupdate`, `==`, `!=`, `::`, or member access after `where`
    or `join` (`where custTable.AccountNum`). A one-line message with a semicolon, such as
    `Please select the customer; then post.`, still goes through;
  - longer than 4096 characters.

A call whose arguments are nested deeper than 32 levels is not scanned to the end, so it is withheld
in the same way; the warning or error then says it was the nesting depth, not custom content.

Limits: a short value that matches none of these still goes upstream when the route forwards it. That
covers other one-line X++ (an assignment such as `x = y + 1;`, a call such as `custTable.update();`,
a bare `select custTable;` or `select count(RecId) from custTable;` without one of the cues, or a
statement without its `;`), one-line X++ that does not start the text or follow `;`, `{` or `}`
(`Explain: select firstonly custTable where ...;`), X++ that is percent- or base64-encoded (only
encoded XML is decoded), XML escaped more than three levels deep or encoded in other ways (base64
of escaped XML, shorter than 16 characters, compressed, or split across arguments), and prose that
describes custom code. Keep such content out of free-text arguments of hosted tools, or combine this
check with `D365_GATEWAY_PRIVATE_PREFIXES` or `D365_GATEWAY_FORWARD_POLICY=allowlist`.

In the other direction, these count as custom content too, so a forwarded tool answers locally or
refuses, and a merge tool returns only local results:

- multi-line prose or messages with `;`, `{` or `}` (an infolog text such as `Cannot post voucher {1}.`
  followed by a second line);
- HTML such as `<b>bold</b>` or `<br/>`;
- a one-line SQL statement that ends in `;` and names a column after `where`
  (`select AccountNum from CustTable where CustTable.Blocked = 0;`);
- a sentence that writes `ttsbegin;`, `ttscommit;` or `ttsabort;`, including a knowledge-base sample
  that is only that line;
- a sentence that starts with `select` and reads like a statement, such as
  `Select firstonly returns one record; use it for lookups.`, `Select forupdate locks the row; be careful.`,
  `select NoYes::Yes; then save.` or `select the line where order.Status is open; then confirm.`

What happens then:

| Route | Result |
| --- | --- |
| Forwarded tool the gateway can run itself (it has a local handler) | Answered locally, from the custom index (and the standard index, if any), with a `hosted lookup skipped: the arguments contain custom content ...` warning. References to standard objects cannot be resolved without a standard index. |
| Forwarded tool with no local handler | Error result (`isError: true`, one text item): "Not sent to the hosted server: the arguments contain custom content (XML markup, X++ source or a value over 4096 characters), which never leaves this machine, and this tool is answered by the hosted server only." For arguments nested too deep: "Not sent to the hosted server: the call has arguments nested deeper than 32 levels, the nesting depth up to which the gateway checks for custom content, and this tool is answered by the hosted server only." |
| Owner-routed and merged tools | The local answer with the same warning; hosted calls a merge builds itself are checked too. For arguments nested too deep, the warning is `hosted lookup skipped: the call has arguments nested deeper than 32 levels, ...` instead, also when a private-prefix or allowlist check would have matched. |
| Prompt request or resource read | MCP error `InvalidParams`: "Not sent to the hosted server: the request contains custom content (XML markup, X++ source or a value over 4096 characters), which never leaves this machine." A nesting-depth variant exists but cannot normally be reached: prompt arguments and resource URIs are plain strings. |

On routes that may send the original arguments upstream, they are checked for custom content once
and the result is reused; that check runs before the private-prefix and allowlist checks, so its
reason is the one reported. Local-only and layered local routes do not need this check.

Local mode sends nothing anywhere, so it is unaffected. The result contracts are unchanged: the first
item is the tool's usual compact JSON or text, and the warning is the usual trailing
`{"gateway":{"warnings":[...]}}` item.

The hosted server and its operator can see these arguments. Treat a custom name as information you
share with them, and ask the operator what the hosted server logs.

**Mitigation: `D365_GATEWAY_PRIVATE_PREFIXES`**

Set it to the prefixes of your own objects, for example `Contoso,Fabrikam`. Each entry must be a
plain name prefix: letters, digits and underscores, not starting with a digit. An entry with
anything else (`Contoso*`, `@Contoso`, `Contoso.`) could never match a name, so the gateway refuses
to start and `doctor` fails instead of filtering nothing. Every string in a call's
arguments, at any depth, is split into identifiers; if one starts with a listed prefix
(case-insensitive), nothing is sent for that call. `Contoso` matches `ContosoCustTable`,
`CustTable.Contoso` and `@Contoso:Label` but not `NotContoso`. Argument names (keys) are not scanned.

- A forwarded tool returns an error: "Not sent to the hosted server: the arguments contain a name
  with a private prefix ...".
- An owner-routed or merged tool returns the local answer with a `hosted lookup skipped` warning.
  Hosted calls that a merge builds itself are checked too.

The prefix list is a name filter, not a classifier. A custom name without a listed prefix still
goes upstream, and the resource and prompt relays are not filtered. Without a naming convention
there is no protection, so keep the list in line with your customer and ISV prefixes. When the
gateway runs in hosted mode without `D365_GATEWAY_PRIVATE_PREFIXES`, every prefix check is a no-op
and the startup log says so explicitly; set the variable before relying on the privacy promise.

**Mitigation: `D365_GATEWAY_FORWARD_POLICY=allowlist`**

With a standard index configured, `allowlist` inverts the rule: a call is forwarded only when every
name in its arguments is verifiable standard metadata (an object of the standard index, or a member of
one, like `CustTable.insert`). A custom name with no prefix at all, or with a postfix, stays local with
the same warnings. It is deliberately strict: a free-text search is held back too unless every word is
an object name, and without `D365_GATEWAY_STANDARD_INDEX_DB_PATH` nothing can be verified, so no call
that names anything is forwarded (the startup log says so); a call without string arguments, such as
`list_packages`, still is. `D365_GATEWAY_PRIVATE_PREFIXES` still applies when both are set, and the
custom-content check runs first: a call with pasted XML or nested too deep reports that, not the allowlist.

**The standard index must be the hosted standard bundle.** The allowlist trusts every name in
`D365_GATEWAY_STANDARD_INDEX_DB_PATH`, and the gateway cannot tell a standard object from a customer
one inside that file. Use the `d365_index.db` of the bundle the hosted server serves, obtained and
checked as described under [Standard index](#standard-index). Never point it at an index built over a
developer `PackagesLocalDirectory` that also holds your own or a customer's models: every custom name
in it would pass as standard and be forwarded.

What counts as standard, exactly:

- **One name or a dotted chain:** the first part is a standard object, and every later part is a member it
  declares (method, field, enum value, data source) or another standard object: `CustTable`,
  `CustTable.find`, `NoYes.Yes`. Several standard objects can share a name (the table and the form
  `CustTable`); one of them must declare every part, so `CustTable.find` passes through the table, but
  members collected from the table and the form together do not.
- **An AOT type word** (`Table`, `Class`, `Enum`, ... as stored in the standard index) passes on its own,
  and with exactly one more part only when that part is a standard object of that type: `Table`,
  `Table.CustTable` and `Enum:NoYes` pass; `Table.Anything`, `Class.CustTable` (a table) and
  `Table.CustTable.AccountNum` are withheld. A type word never vouches for the name after it.
- **An owner and a member in separate arguments** pass only for these tools and argument pairs, and only
  when the owner names exactly one standard object (of the given type) that declares the member itself:

  | Tool | Owner | Member | Owner type |
  | --- | --- | --- | --- |
  | `get_method_signature` | `className` | `methodName` (a method) | `Class`, `Table`, `View` or `Map`: the member passes when a standard object of that name and one of those types declares it |
  | `get_method_source` | `objectName` | `methodName` (a method) | `objectType` when given; without it the owner name must be unique in the standard index. A call with `owner` (form methods) is withheld. |
  | `find_usages` | `name` | `method` (a method) | `type` when given; otherwise the owner name must be unique. |
  | `find_field_access` | `table` | `field` (a field) | `Table` |

  Both values must be bare identifiers (`run`, not `Grid.run`, `run()` or ` run`). The member argument is
  never accepted because its spelling is some other standard name: a `field` named after an unrelated
  standard EDT or enum, on a table that does not declare it, is withheld. Pairs are not verified for a
  tool listed in `skewedTools`, nor without a standard index. Every other argument is checked as usual.

Limits of `allowlist`:

- Only AOT object names, their members and AOT type names (`Table`, `Class`, ...) pass. Label ids
  (`@SYS12345`), language codes (`de`, `en-US`), package and model names, rule monikers and ordinary
  words are not object names, so `resolve_label`, `list_objects` with `package` and similar lookups get
  local results only, or a refusal for hosted-only tools.
- A member must be listed under its object in the standard index. Kernel and inherited methods that the
  object does not declare itself (`CustTable.insert` when CustTable does not override it) are withheld, and
  so is `NoYes::Yes`: `::` splits the name, so `Yes` is checked as an object on its own. `NoYes.Yes` passes.
  Form methods owned by a data source or control, and members of an owner name several standard objects
  share (when no type is given), are withheld as well.
- Option values are words, not names: `find_field_access` with `access: "Write"` is withheld, and so are
  free-text tools such as `get_task_guidance`,
  `generate_kql_query`, and `find_message_source` or `search_labels` with ordinary text. This strictness
  is deliberate; relaxing it is a go-live decision, not a default.
- Argument names (object keys) are not checked, as with the prefix list.
- Prompt requests and resource reads are not filtered by it (see above).
- A merge tool whose hosted version takes different arguments (listed in `skewedTools`) is forwarded
  without merging, so a call to it with an unknown or private name is refused instead of answered
  locally.

## Security notes

- **Loopback only.** The gateway binds `127.0.0.1`; no setting changes that.
- **Host allow-list.** Only `Host: 127.0.0.1:<port>` and `Host: localhost:<port>` are answered (also
  without the port when it is 80). Any
  other host name gets `403` before rate limiting and authentication, `/health` and `/live`
  included. This stops a web page in your browser from reaching the gateway through DNS rebinding.
- **Bearer token.** Every request except `/health` and `/live` must carry the token as
  `Authorization: Bearer <token>` or `X-API-Key: <token>`. It is compared in constant time. The
  token is never logged or printed; logs record only the key name `gateway`.
- **Token file.** `gateway-token` is created with mode `0600` (owner read and write), and the mode
  is set again on every start. Windows ignores POSIX modes, so there the gateway limits the file to
  your account with `icacls` (entries for other accounts and inherited access removed) on every start; if that fails, the start
  line says the file could not be limited, and you should keep the folder in your user profile.
  Keep the file, and the whole `.d365/` folder, out of source control and shared drives.
- **State file.** `gateway.json` does not hold the token, but `connect` sends the token to the address in it. It is
  limited to your account in the same way each time it is written; if that fails, the gateway logs a warning. The file
  is gone while no gateway runs, so if you move it with `D365_GATEWAY_STATE_FILE`, choose a folder where only you can
  create files.
- **The custom index holds your code.** `custom_index.db` has the same sensitivity as your source.
- **Hosted key.** It is sent only as the `X-API-Key` header to `D365_HOSTED_MCP_URL`, over HTTPS
  (plain HTTP only for loopback hosts), and is removed from every error message. Prefer
  `D365_HOSTED_API_KEY_FILE`.
- **Read-only.** The gateway registers no write tools and never enables `D365_ENABLE_WRITE_TOOLS`.
- **Limits.** 1000 requests per minute per client IP, 25 concurrent sessions, and sessions idle for
  30 minutes are closed together with their hosted session.

## Generated files

Generator results end with a `{"generatedFiles":[...]}` item: each AOT file's `aotType`, `name` and
full `content`, whether the generator ran locally or on the hosted server. The gateway adds a `target`
to every file on its way back to the agent: the absolute path under `D365_CUSTOM_METADATA_DIR`, the
package and model, the `.rnrproj` item to add, and whether the file exists already or the model is
writable (`D365_WRITABLE_MODELS`). The model is `D365_TARGET_MODEL`, or the model of the project
selected through `D365_VISUAL_STUDIO_WORKSPACE_DIR` and `D365_TARGET_PROJECT`. The gateway writes
nothing; the agent saves the file with its own tools. Targets are worked out on this machine after the
hosted answer arrives, so no local path or model name is sent upstream. In Visual Studio, the
extension's `workspace_add_to_project` then adds the saved files to the project without a reload
([Adding generated files to the project](visual-studio-extension.md#adding-generated-files-to-the-project)),
and `workspace_build_project` builds the project and returns the compiler's errors
([Building from the agent](visual-studio-extension.md#building-from-the-agent)).

## Known gaps

- **Generators check one index.** A generator whose target is a custom object runs locally and
  resolves EDTs and labels against the custom index, which holds no standard objects: a table
  extension field typed with a standard EDT is reported as not found. A generator whose target is a
  standard object is validated by the hosted index, which does not know your custom EDTs or labels.
  Without a [standard index](#standard-index), forwarded generators validate against the hosted
  index only, so a custom parent class (`generate_xpp_class`) or table (`create_data_entity`) is
  reported as not found.
- **Forwarded tools do not see custom objects** unless a [standard index](#standard-index) is set.
  This covers the security analysis tools (`find_security_path`, `analyze_sod_conflicts`,
  `diff_roles`), `check_entity_odata_readiness` and the other forwarded tools.
  `analyze_batch_class` stays hosted-only either way. `get_security_object` is
  owner-routed and works for custom roles, duties and privileges.
- **The standard index can be older than the hosted one.** Locally run tools see the application
  version the standard index was built from (`local_index_status` reports it), not the hosted one.
- **Role extensions are not merged.** For a standard role, duty or privilege, `get_security_object`
  returns the hosted answer; custom extensions of it in the custom index are not added.
- **Impact chains beyond `maxDepth`.** `analyze_impact` finds a custom dependent of a standard
  object at most `maxDepth` levels from the root; a chain standard, standard, custom that is longer
  can be under-reported (the result's `caveat` says so).
- **Paging in `list_objects` is per side.** `offset` and `limit` apply to the hosted list and, on
  their own, to the local list, because the gateway does not know how many hosted objects precede a
  custom one. A page can hold up to twice `limit` rows while both sides have rows, and the order is
  sorted within a page, not across pages. Stepping `offset` by `limit` still visits every row of
  both sides.
- **Cross-reference usages are hosted only** unless you imported a snapshot into the custom index,
  so `find_usages` rarely lists custom call sites. `find_references` (declared structural
  references) and `find_field_access` (a scan of the custom X++) work without a snapshot.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| Startup prints `Gateway configuration validation failed` | Each listed variable is wrong or missing. Fix them and start again; `npm run doctor` repeats the checks. |
| `Port <n> on 127.0.0.1 is already in use` | Another process (often a second gateway) holds the port. Stop it, or set `D365_GATEWAY_PORT` and update the client's URL. |
| Connection refused right after start | The first start is still indexing the custom folder; the gateway listens only after that. |
| HTTP `503 Server is starting` | The gateway is making its first contact with the hosted server. Retry shortly. |
| HTTP `503 Server busy` | All 25 agent sessions are in use and none has been idle for `D365_GATEWAY_SESSION_EVICT_AFTER_MS` with nothing open. Retry shortly, close agents you no longer use, or lower the setting. |
| HTTP `401 Unauthorized` | The token is missing or wrong. Compare the client's token with `gateway-token` (or `D365_GATEWAY_TOKEN`). If you deleted the file, the next start generated a new token. |
| HTTP `403 Forbidden: Host header not allowed` | The client used another host name or port than `127.0.0.1:<port>` or `localhost:<port>`, or a proxy rewrote `Host`. Use `http://127.0.0.1:<port>/mcp`. |
| Warning `hosted unavailable: ... rejected the API key (HTTP 401)` | The hosted key is wrong or revoked. Check `D365_HOSTED_API_KEY` or the key file. |
| Warning `hosted unavailable: ... is unreachable (<code>)` | The hosted URL, DNS, VPN or proxy. `npm run doctor` shows the `/health` result. |
| Warning `hosted unavailable: ... did not respond within <n> ms` | The hosted server is slow or starting. Raise `D365_GATEWAY_UPSTREAM_TIMEOUT_MS`. |
| Few tools, descriptions start with `[hosted unavailable]` | The gateway has not reached the hosted server since it started. Fix the connection; the full list follows, and the client may need to refresh its tools. |
| A custom object is missing from results | Check `local_index_status`: `objects` and `lastError`. The folder must be laid out as `<Package>/<Model>/Ax<Type>/*.xml`. A change appears at the next local call after the one-second quiet period; `watcher: "error"` means only the periodic re-check applies. |
| A tool is listed in `skewedTools` | The hosted server's version of that tool takes different arguments or allows other values. It is forwarded without merging until the gateway and the hosted server match. |
| `surface skew` warning, or `surfaceSkew` in `local_index_status` | The hosted server lists a tool this gateway does not know, or lacks one it merges: they run different versions, or a tool was renamed. The tool is forwarded without the custom models. Update both to the same version. |
| `hosted lookup skipped` warning | An argument contains a name that starts with one of the `D365_GATEWAY_PRIVATE_PREFIXES`, or (with `D365_GATEWAY_FORWARD_POLICY=allowlist`) a name the standard index does not know; nothing was sent upstream. |
| Rows have no `source` | The tool is owner-routed or forwarded; its answer comes from one side untagged. |
| Anything else | Run `npm run doctor`, call `local_index_status`, and start the gateway with `MCP_LOG_LEVEL=DEBUG`. |
