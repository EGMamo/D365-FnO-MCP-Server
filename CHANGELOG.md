# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Indexing limits XML files to 16 MiB and label files to 32 MiB. Oversized files appear in the index errors.

- The hosted bundle can carry the compiler's cross-references of the standard application, so the hosted
  `find_usages` answers for Microsoft's code. `prepare-bundle --import-xref` restores the SDK's cross-reference
  backup into the SQL Server that `D365_XREF_CONNECTION_STRING` names and imports it into the index before the
  bundle is made; a failed restore or import fails the build. `azure-refresh-bundle.ps1 -StandardUsages On` runs a
  SQL Server (the free Express edition of SQL Server 2025) beside the worker container for the length of the run:
  reached on localhost only, with a password made for the run, deleted with the container group. The worker image
  now carries the `mssql` driver; the server image still does not. Off by default; the choice is saved with the
  other refresh settings. Measured on SDK 10.0.2919.42: 30,060,769 references, the bundle grows from 3.7 GiB to
  4.6 GiB, a refresh takes 59 to 101 minutes (about $0.26 to $0.45) instead of 21, and the hosted `find_usages`
  answers for standard code in 0.1 to 0.9 seconds on a B1 plan.
- `find_usages` takes `field` or `enumValue` beside `method`, so the references to one table field
  (`name: "CustTable", field: "CreditMax"`) or one enum value (`name: "NoYes", enumValue: "Yes"`) can be asked for.
  Rows name the member on both sides (`sourceMember`, `targetMember` with their kinds). Only one of the three may be
  passed.
- The README describes how to give the standard index the references of Microsoft's own code: restore the
  `DYNAMICSXREFDB.bak` that ships with each SDK version into a SQL Server (LocalDB is enough) and run `index-xref`
  against it. Measured on the SDK of 10.0.2919.42: 30,060,769 references imported in 11 minutes, 1.05 GB added to
  the index, answers in 2 to 90 ms. A gateway with a standard index on the same machine then answers `find_usages`
  for standard code without a hosted server.
- `serve` keeps answering while a long-running tool call is in progress. Node's SQLite driver is synchronous, so one
  call that read for seconds held the thread that answers every session: on the hosted one-core server (App Service
  B1, standard application 10.0.2919.42) cheap calls that take 0.1 s alone waited a median of 9 to 11 s, and up to 19 s,
  while one `analyze_sod_conflicts` or `find_message_source` call ran. The eight tools that took over a second
  there (`analyze_sod_conflicts`, `diff_roles`, `find_field_access`, `find_in_client`, `find_message_source`,
  `get_entity_relationships`, `search_code`, `search_labels`) now run on one worker thread with its own read-only
  connection (`src/server/heavyLane.ts`); every other tool stays on the main thread, and the operating system shares
  the core between the two. On the same hosted
  server with this change, cheap calls took a median of 0.12 s, 0.2 to 0.5 s at the 95th percentile and at most 1.0 s
  while those heavy calls ran, and the plan's memory stayed at 78 to 80%. The heavy calls themselves took as long as
  before or somewhat longer, since they now share the core with the calls they used to block.
  Heavy calls wait for each other in arrival order. A heavy call still waiting or running after 90% of
  `MCP_REQUEST_TIMEOUT_MS`, or cancelled by its client, is answered with an error and stopped with its worker, where
  the main thread could only answer 504 and keep reading (the worker ends when its current SQLite statement returns;
  `node:sqlite` has no interrupt). The worker starts with the first heavy call, is ended after
  `D365_HEAVY_TOOL_WORKER_IDLE_SECONDS` (600) without one, and its JavaScript heap is capped at
  `D365_HEAVY_TOOL_WORKER_HEAP_MB` (256), so a call that needs more fails alone. A worker that cannot start hands its
  tools back to the main thread. `D365_HEAVY_TOOL_WORKER=0` restores the old behaviour. The gateway is unchanged.
- `npm run bench:stall` (`scripts/bench/stall.mjs`) measures this on a running server: it times a list of calls to
  find the heavy ones, then reports how long cheap calls take alone and while a heavy call runs.
- The deploy scripts and the Deploy workflow work for the lowest-cost Azure setup (no worker VM, a Basic plan without
  a staging slot), which until now had to be deployed and released by hand:
  - `azure-deploy.ps1 -Worker None -ApiPlanSku B1` deploys it and asks for no VM password. A redeploy keeps the cost
    profile, the plan size and the absence of a worker VM that the environment was last deployed with, so running
    the script again no longer adds the VM or moves the plan to Premium.
  - `azure-post-deploy.ps1` sees that there is no worker VM: `-Step All` builds both images in the registry (the new
    `BuildImages` step), runs the first acquisition in a container (`azure-refresh-bundle.ps1`) and skips the VM and
    scheduler steps, which stop with a message when named. `-Step GitHub` sets a `WORKER_IMAGE` variable.
  - `azure-pause.ps1` no longer fails on the missing VM and scheduler, and stops while a refresh container runs.
  - The Deploy workflow finds no `staging` slot and replaces the image in production itself: it waits for the
    restarted container (told from the old one by its start time in `/status`), smoke-tests it and puts the previous
    image back if it never gets ready or fails the test. With `WORKER_IMAGE` set it also builds the worker image, so
    the next bundle refresh finds it under the tag the web app runs.
  - On a first deployment, when production serves nothing yet, the Deploy workflow no longer fails for want of an
    approved bundle: its gates then check only that the new release answers from an Azure Blob bundle.

- `scripts/azure-refresh-bundle.ps1` refreshes the hosted bundle of an environment without a worker VM inside Azure:
  it runs the new worker image (`Dockerfile.worker`, the server image plus PowerShell 7 and the acquire scripts) once
  in Azure Container Instances, where it downloads the SDK, indexes it and publishes the bundle, then restarts the web
  app. The operator machine only starts the run and reads its log, so neither the SDK nor the bundle crosses its own
  connection. The container is billed per second, runs as the worker identity (no key or secret is passed to it) and
  is deleted afterwards. Measured on SDK 10.0.2919.42 with five label languages: 21 minutes and about $0.10 a run,
  where the same refresh from an operator machine on a home line took 3 hours. `acr-build.yaml` builds the worker
  image with the server image. See
  [Lowest cost](infra/README.md#lowest-cost-no-worker-vm-basic-plan).
- `prepare-bundle --in-memory` builds the index in memory and writes the database file once, front to back, and
  `acquire-ude-sources.ps1 -IndexedFilesOnly` extracts only the files an index run reads from the SDK zip. Both are for
  a disk that is slow at many small writes: on a container group's disk a full extraction took 21 minutes and the index
  pass, which takes 90 seconds on a laptop SSD, 43; with both, extraction takes 3 minutes and the index pass 7. The
  container refresh uses both.
- Azure template: `deployWorker = false` leaves out the worker VM, its disks and its scheduler, and a Basic
  `apiPlanSku` (B1 to B3) leaves out the staging slot, for a dev environment at the lowest cost. An operator machine
  then publishes each bundle with `acquire`, and `acr-build.yaml` builds the image in the registry. See
  [Lowest cost](infra/README.md#lowest-cost-no-worker-vm-basic-plan).
- `verify_xpp_names` checks `next method()` and `this.member` in a Chain of Command class against the class, table, view,
  map or data entity the class extends, and `this.method()` in a subclass against its base class. An invented wrapped
  method or `this` call used to pass unread. Methods and variables the class declares itself are left alone, and so are
  the private methods of the class when the index already has it. Extensions of forms are not checked.
- `verify_xpp_names` no longer reports four kinds of correct code as missing names; all four showed up when the new
  checks ran over the extension classes Microsoft ships. A map call `buffer.MapName::method()` is read as a method of
  the map, not as a field of the table. A method that a static `_Extension` class adds (a public static method whose
  first parameter is the target, the form that predates Chain of Command) counts as a method of that target, of the
  types derived from it, and of every table buffer when the parameter is `Common`. The kernel methods of a table buffer
  follow Microsoft's reference (`setLink`, `isFieldDataRetrieved`, `skipDataSourceValidateField` and others were
  missing), and `GetType` and `Equals` count for every class.
- Map fields are indexed. Microsoft's files write each one as `AxMapBaseField`, which the parser did not read, so no
  shipped map had a field and every `map.Field` was reported as missing. The next index run re-reads the maps, without
  a rebuild.
- View extensions (`AxViewExtension`) are indexed as `ViewExtension` with the fields they add, and `verify_xpp_names`
  counts those fields as fields of the view.
- `get_method_signature` finds a method that a base type declares (private ones are not inherited and are left out),
  or that a Chain of Command class adds, and says where (`declaredIn`). It used to answer "not found" for every inherited method. On the gateway a custom class is read
  together with the standard index, so a method inherited from a standard class is found. A miss says when the base type
  is outside the index or the method is a kernel one such as `insert`.
- `get_data_entity_details` returns `isObsolete`, `isReadOnly` and `dataManagementEnabled`, and
  `check_entity_odata_readiness` warns about an obsolete entity.
- `find_entities_for_table`: which data entities load or read a table. It tells an entity that
  writes the table from one that only reads it, gives the public and staging names, puts obsolete entities last and
  includes custom entities and entity extensions. With `field` it lists only the entities that map that table field, and
  under which name. The next index run re-reads the data entities and their extensions, without a rebuild.
- Data sources that an entity extension adds are read. Their files hold them one level deeper than the parser looked, so
  none reached the index; `find_references` now lists those extensions too.
- Claude Code skill `hill-climb` (`.claude/skills`, for work on this repository; not shipped): raises the `eval:answers`
  score one measured change at a time. `npm run eval:climb` records each round, holds out half of the cases from 20 on,
  refuses runs that are incomplete or not comparable, and calls a change better only when chance is an unlikely
  explanation. `eval:answers` gains `--resume` and `--expect`.
- `evals/answers/cases.json` has 49 questions instead of 3: processes, extensions, lookups, entities, security, labels and
  menus, with every name confirmed on the real 10.0.2790.105 index. 24 of them are about mistakes an AI client makes from
  memory: obsolete calls, names that do not exist, wrapper signatures, incomplete lists. A case can name what the code
  must not use (`avoid`).
- Method signatures are read right after an attribute whose text holds a web address, such as the one that marks
  `CustTrans.settleTransact` obsolete; they came out as `void` without parameters. Classes are recorded as abstract or
  final when their declaration says so, and with every interface of a list that runs over several lines. The next index run
  re-reads classes, tables, maps and views, without a rebuild.
- The guidance that `install-guidance` writes says that a Chain of Command wrapper leaves out the default values of the
  method's parameters, the most common mistake in the 49-question baseline.
- `get_enum_values` reports extensible enums as extensible. Microsoft's files write the flag as `true`, which was read as
  no, so every standard enum came out as not extensible. The next index run re-reads the enums, without a rebuild.
- `verify_xpp_names` no longer lists system types such as `FieldId`, `TableId`, `RecId` and `ModifyFieldEventArgs` as
  missing, nor the kernel enum `IO_Status` that standard file code checks.
- `eval:answers` accepts placeholder names such as `salesTable.MyField` in cases whose question implies something of the
  developer's own (`ownNames`), and fails Chain of Command wrappers that repeat a parameter's default value.
- `eval:answers` checks names again: it still loaded the MCP SDK v1 package that the move to v2 removed, so every answer
  with X++ failed as unchecked. A run no longer starts when the server cannot check names.
- `find_in_client`: where something is in the client's menus. Give an AOT name (form, report, class, menu item, menu) or
  the text on screen; it returns every path from the main menu (`Accounts payable > Vendors > All vendors`), the AOT
  names behind it, the menu extension that adds it, and the configuration keys, features and countries it depends on.
  Custom menu extensions are included; the gateway joins them to the standard menus when it has a standard index. Menus
  and menu extensions now go to the index (`ax_menu_elements`): the next index run reads them, without a rebuild.
  Tiles and menus built in code are not covered.
- `find_in_client` also answers for fields and buttons. Give a field as `VendTable.PaymTermId`, or the whole caption as
  it is on screen (`Terms of payment`): it returns the forms that show it, the tabs and groups around it
  (`Payment > Payment > Terms of payment`), the form extension that adds it, and the menu paths of each form. A form on no
  menu comes with the buttons that open it, or the forms that show it as a part. Controls that are switched off in
  metadata are marked, not left out. Form designs go to the index at their full depth (`ax_form_layout`), with what gives
  a field its caption (`ax_caption_sources`): the next index run reads them, without a rebuild. Fields shown by a display
  method or moved by code are not covered.
- An index run that reads unchanged code again no longer rewrites its rows, which left old entries in the code search
  index (85 MB on 10.0.2790.105).
- Labels resolved without a language are English again when Microsoft's file spells it `en-us` (over half of the English
  labels of 10.0.2790.105). They could come out in another indexed language, such as Arabic.
- Skill `d365-release-impact`: reads what a version changes (What's new and deprecation pages on Microsoft Learn) and what
  is planned (Microsoft's public roadmap), then maps each feature through the d365-fno tools to indexed objects and the
  custom code that extends or uses them. The `release-planner` agent works the same way and can use Microsoft's Release
  Communications MCP server, registered as `microsoft-roadmap` (new `roadmap-tools` line in `agents/source`).
- Skill `d365-trace-analysis`: reads the developer's own Trace Parser (`AxTrace`) database with a read-only PowerShell
  script (sessions, top methods, N+1 queries, slow SQL, search) and ties each finding to the code through the d365-fno
  tools. User names are left out unless asked for. `install-guidance`, the agent plugin and the skills served over MCP
  carry every file of a skill, not only its `SKILL.md`.
- Skill `d365-bp-findings`: reads the best-practice findings the compiler reported from the
  `Dynamics.AX.<Model>.xppbp.xml` logs of the developer's own build, with a read-only PowerShell script that prints
  JSON. `install-guidance`, the agent plugin and the skills served over MCP now carry every file of a skill, not only
  its `SKILL.md`.
- `setup` offers the standard local index: it asks about `~/.d365/standard_index.db` when `index-standard` has built it,
  and `--standard-index <file>` names one. It writes `D365_GATEWAY_STANDARD_INDEX_DB_PATH`.
- GitHub Copilot agent plugin `plugins/d365-fno` (Agent Plugins 1.0: GitHub Copilot app, Copilot CLI, VS Code) and a
  marketplace entry in `.github/plugin/marketplace.json`, both generated by `npm run build:agents`: the d365-fno server
  entry, the `d365-xpp-code` and `d365-code-lookup` skills, the `xpp-developer` agent and the install-guidance block as
  an always-on rule. Install: `copilot plugin marketplace add EGMamo/D365-FnO-MCP-Server`, then
  `copilot plugin install d365-fno@d365-fno-mcp`.
- `connect` (both packages): serves MCP on stdio and forwards to the running gateway. A plugin's HTTP server entry
  takes no environment variables, so it cannot carry each developer's gateway token; the plugin starts `connect`
  instead. It finds the gateway through the new state file `~/.d365-fno/gateway.json` (URL and token file path, never
  the token; `D365_GATEWAY_STATE_FILE` moves it), then the default address, and repeats the handshake when the gateway
  restarts. `D365_GATEWAY_URL` and `D365_GATEWAY_TOKEN` override.
- Skills over MCP: the server and the gateway serve the `d365-xpp-code` and `d365-code-lookup` skills from
  `agents/skills/` through the MCP Skills extension (`io.modelcontextprotocol/skills`, SEP-2640): `skills/list`,
  `skills/get` and `skill://<skill>/SKILL.md` resources, on both protocol eras. Claude Code and VS Code (GitHub Copilot)
  load them by connecting; Visual Studio 2026 does not yet, so `install-guidance` keeps writing them. The gateway serves
  its own copy, in local mode too, and never relays skill reads to the hosted server.
- `install-guidance --no-skills`: leaves the skills out, and takes away skill files an earlier run wrote, for clients
  that load the skills from the server and would otherwise list each one twice.

- `install-guidance` (both packages): writes the files AI clients read before they pick a tool, only when a developer
  runs it: an always-on block in `.github/copilot-instructions.md` (or `CLAUDE.md`) that says to call the d365-fno
  tools first and which tool answers what (the server's own tool guidance), the `xpp-developer` agent, and two skills,
  `d365-xpp-code` and `d365-code-lookup` (new `agents/skills/`). `--client copilot|claude|all`, `--user` for the home
  folder, `--dry-run`, `--remove`. It changes only its own block in an existing instruction file and never replaces a
  file it did not write without `--force`. Reason: server instructions do not reach the model by default in Copilot
  CLI, VS Code does not list them, and Visual Studio starts MCP tools disabled.
- `npm run eval:answers`: asks a real client (GitHub Copilot CLI or Claude Code) the plain-language questions in
  `evals/answers/cases.json`, with and without the guidance, and scores each answer: d365-fno calls made, the classes
  and methods a grounded answer names, and invented names in its X++ (checked with `verify_xpp_names`). Raw output is
  kept so a run can be scored again with `--rescore`.
- `verify_xpp_names` lists system enums the index has no element for (`NoYes`, `SortOrder`, `DialogButton` and a few
  more) as not checked instead of missing. Found by `eval:answers` on the real 10.0.2790.105 index: every correct
  "confirm and post a packing slip" answer uses `NoYes::No`, and the tool told the model to remove it.
- `verify_xpp_names`: checks a draft of X++ for invented names before it is shown. It reads every type, `new X`,
  `Class::method`, `Enum::Value`, `tableNum`/`fieldNum`/`methodStr`-style name and member of a declared variable,
  looks each up in the index (base classes, CoC extensions, table and enum extensions and system fields count), and
  lists the missing ones with the line and the closest real names; kernel types it cannot check are listed apart.
  `get_task_guidance` now ends with "run verify_xpp_names on the draft". In the hybrid gateway the source never
  leaves the machine: only bare names the custom index lacks go to the hosted server, as parts. In the core profile.
  Types the draft declares itself, kernel types and system fields that depend on a table property are listed as not
  checked; a `::` call to an instance method is reported. Owners and members must be single identifiers, so no code
  can pass as a name; with `using` directives an unknown owner is listed as a possible .NET type. The gateway lists the
  tool in local mode and before the hosted tool list loads.
- Next steps for plain-language requests, from a trace of GitHub Copilot CLI on the real 10.0.2790.105 index: given
  "create a sales order in code", it made 0 to 4 server calls and wrote the rest from memory, inventing API names in
  every run. `get_task_guidance` now returns `nextSteps` (read the topic, read the standard methods it lists, confirm
  every name with `search_symbols "Object.member"` before presenting X++) and, per topic, `read`: standard methods that
  do the job (new topic header field `reference`). New knowledge topic `28-create-sales-order-in-code` with the facts
  models got wrong (`ShippingDateRequested`, `insert` needs a `SalesId` and a transaction and overwrites
  `DeliveryDate`). Keyword matching ignores common words and splits CamelCase, so "that"/"with" no longer pull in
  unrelated topics.
- Helpful misses: a dotted `search_symbols` query whose object exists but has no such member returns the object's
  closest members (`memberMatch: similar`, e.g. `DirParty.createPostalAddress` -> `createOrUpdatePostalAddress`);
  an empty `search_symbols` result and an empty `find_usages` result on an index without an XRef snapshot add a
  hint with the next call to make. `get_method_signature` reads table methods too, and a missing
  method lists the closest ones.

- Fuzzy object-name matching (plan C1.2, `src/indexer/fuzzyNames.ts`): misspelt names (`CustTabel`,
  `TaxRuntimeLokoupStructureBindingVersion`) and CamelCase abbreviations (`InvTransOrig` for `InventTransOrigin`).
  Every "not found ... Did you mean" now puts these near misses first, and `search_symbols` returns them as its last
  fallback, tagged `fuzzy: typo|abbreviation` (typos also carry `distance`), ranked below every other match class
  (`explain` and the gateway merge say so). The index lives in memory, is built on the first miss and dropped when the
  connection's data changes; no schema change and nothing added to the bundle. On the real 10.0.2790.105 index
  (191,046 objects) the old suggestions found the meant name in their top 5 for 39.7% of one- and two-typo queries;
  the fuzzy index puts it first 99.7% of the time (0.9 ms median, 0.5 s build, 23 MB of postings). Typos need five
  characters or more.
- `npm run bench:fuzzy -- --db <index.db>`: measures those suggestions on an index, read-only, against the SQLite
  trigram table and an abbreviation matcher; the JSON holds no object names unless `--examples`.

- `D365_INDEX_LABEL_LANGUAGES`: the label languages an index run reads (default `*`, every language). Other languages'
  label files are skipped and their rows pruned on the next run; `index-status` applies the same filter. On the real
  10.0.2790 SDK, labels are 64% of what an index reads (76 languages); `en-US,en-GB,de,nl,ar` keeps 6.6% of them.
- Benchmark calibration against a real SDK: `npm run bench:sdk` counts label rows per language; `--profile` sizes the
  corpus's labels from the profile (bytes per byte of the object types it generates, and the profile's row size);
  `compare.mjs --calibrate` compares only the generated object types (others such as SSRS reports are listed) and
  checks label bytes, label row size, and index and bundle bytes per byte of source. Against 10.0.2790.105 a
  `--profile` corpus is within 25% on every figure.
- Benchmark concurrency probe (report-only): 8 and 32 parallel clients over one shared connection, cheap tools alone
  and with one client running `find_field_access`; `--concurrency 8,32` and `--concurrency-calls` set it, `0` turns it off.
- Benchmark hit-path probes: five probes on real-shaped objects, an `expect` (hit or miss) per probe with a count of
  empty answers (an empty answer from a hit probe fails the run), and answer bytes at p50, p95 and max.
- Real-shaped benchmark corpus: `npm run bench` builds each unit from the probe fixtures plus the real Microsoft
  metadata in `tests/fixtures/real/fasttrack` (about 4.1 KB a file instead of 0.6 KB). `--scale sdk` runs 300,000
  objects; `--profile <sdk-cost.json>` follows a real SDK's type mix, file size and label volume; and
  `node scripts/bench/compare.mjs --calibrate <sdk-cost.json> <bench.json>` checks a run is within 25% of the SDK.
  The 50,000 / 2,000,000 hard ceilings are now 850 MiB bundle and 1.5 GiB working index (measured 741 and 1,312 MiB).

- Method source index (Spike S4 / B2): `ax_method_source` keeps the X++ of every method of classes, tables, forms,
  data entities, views, maps and queries, with a trigram index `ax_source_tri` (marker `method_source_version`, no
  schema or contract change, layered for the gateway). `find_field_access`, `check_xpp_best_practices` and
  `get_method_source` read it, with the element XML as the fallback for older bundles; `find_field_access` p50 at
  50,000 objects fell from 26.5 to about 17.5 ms on this machine.
- `search_code`: a text or regex across indexed X++ method source, returning object, type, method and line. A merged
  tool in the hybrid gateway (custom matches first; the query goes upstream only through the privacy checks).
- `D365_SNAPSHOT_DROP_RAW_XML=1`: a hosted snapshot without the element XML of the types with code (off by default).
- Extension and security coverage (B1): `extends_object` on every extension; what form, data entity, EDT and query
  extensions add (query extensions are now scanned from `AxQuerySimpleExtension`); `AxSecurityPolicy` (XDS) with
  its tables and query; privilege table, field and entity field grants.
- Advisory ranking (C2): `search_symbols` with `explain` reports a `score` and `why` per hit from `ax_object_rank`
  (declared references, compiled usages, core package); the order does not change.
- `analyze_sod_conflicts` presets: 10 Finance and Operations conflict pairs, resolved against the indexed duties.
- Business terms for consultants and testers (supplier bill, purchase receipt, stock balance, accounting entry,
  import template...), and a knowledge topic that ranks the primary object of each business area first.

- Opt-in `D365_TOOL_PROFILE=core` on the server and the hybrid gateway: 30 high-frequency read tools instead of 65,
  about 6,000 instead of 12,200 tokens of tool definitions. `full` stays the default and unchanged.
- Tool surface snapshot (`tests/toolSurfaceSnapshot.test.ts`, `npm run test:surface:update`): fails on an
  unapproved tool or input-key removal, rename or addition, and keeps the full profile's descriptions within
  4,800 tokens.
- The gateway checks the hosted tool names against the ones it routes: a missing merge tool or an unknown hosted
  tool (for example a renamed one) is logged, shown under `surfaceSkew` in `local_index_status`, and a call to an
  unknown tool carries a `surface skew` warning instead of silently leaving out the custom models.
- Wave 1 tool-selection benchmark in `evals/tool-selection`: stratified train, validation and test splits over the
  eight tool confusion families plus no-tool cases, ready for promptfoo and toolright (not run; needs an approved
  model budget), and $0 description checks in `tests/toolEvalDataset.test.ts`.
- `costProfile=minimal` for dev environments, about $120 a month instead of $290: no private networking or NAT
  gateway (the worker gets a public IP, inbound still denied), a Spot worker with a 256 GB data disk, and weekly
  acquisition runs without the freshness alert. New parameters `workerScheduleWeekDays`, `workerPriority` and
  `workerLicenseType` (Azure Hybrid Benefit) work in every profile. `azure-deploy.ps1 -CostProfile minimal` and the
  `deploy` walkthrough offer it; an existing environment moves to it through `azure-pause.ps1`.

- Trigram substring search (Spike S3): `ax_labels_tri` for the label languages in `D365_INDEX_SEARCH_LANGUAGES`
  (default `en-US`) and `ax_names_tri` for object names, behind a `trigram_version` marker in `ax_meta`.
  `search_labels` p50 at 50,000 objects / 2,000,000 labels fell from 135 ms to 0.28 ms (same machine); the bundle grew
  from 338 to 355 MiB. Answers are unchanged (every hit is re-checked with the old LIKE); schema-3 bundles without the
  tables and the gateway's layered connection keep the LIKE scan. No schema version or artifact contract change.
- Worker-thread XML parsing for `index` (`D365_INDEX_WORKERS`, default CPUs - 1 up to 8): an objects-only 50,000-file
  build took 2.7 s instead of 3.7 s. The main thread stays the only writer, in scan order with a savepoint per file.
  File sizes are tracked next to mtimes, so a change that keeps the mtime is re-read.
- `D365_MAX_RESULT_BYTES` (default 256 KiB) caps every tool result, keeping JSON valid and adding a `truncated` item.
  `D365_PRETTY_JSON=1` indents JSON results; the default stays compact.
- `D365_SQLITE_CACHE_MB` (64) and `D365_SQLITE_MMAP_MB` (256) tune each SQLite connection.
- `npm run bench` fails a 50,000 / 2,000,000 run whose bundle exceeds 700 MiB or working index 1.6 GiB, and reports
  the working index size as a metric.

### Changed

- Visual Studio defaults to user configuration, confirms solution writes and creates gateway files with owner-only access.

- Limit concurrent HTTP body reads, separate gateway authentication traffic from the client quota, and reserve hosted session capacity for other keys by default.

- Compiler cross-references are stored compactly: each name once (`ax_usage_names`) and each reference as a row of
  small integers (`ax_usage_edges`), with `ax_usage_refs` kept as a view of the old columns. The old table repeated
  both names as text on every row and could not hold a whole application's references in a usable size. A usage table
  from an earlier version is still read until the next `index-xref` import replaces it. Fully identical rows of the
  source database (same source, target, kind, line and column) are stored once with their count in `occurrenceCount`.
- `index-xref` reads the names of the metadata provider (`Table/CustTable/TableFieldString/AccountNum`) as well as the
  compiler's (`/Tables/CustTable/Fields/AccountNum`). Such names used to be stored whole with an empty type, so a
  form data source, an entity field or a field group pointing at a table field was not found under the table. A
  reference from metadata is reported as coming from its object (the form, the entity), without a member.
- `index-xref` logs its progress every million rows; an import of a whole application takes minutes.

- `get_method_source` reads several methods in one call: `methods: ["SalesTable.insert", "SalesLine.initFromSalesTable"]`
  returns one entry per method under `results`, sharing `maxChars`; a method that is not found is reported in its own
  entry and does not fail the others. The gateway routes every entry by its own element, so a custom class in the list
  is answered on the machine and never named to the hosted server. In 147 recorded answers of a coding assistant, 631
  of 1,720 tool calls read one method each, and the cost of an answer followed its number of calls.
- `get_method_source` returns a method the class or table inherits, or that a Chain of Command class adds to it, from
  the element that declares it, with a note naming that element, instead of a miss. A miss on an element with more than 30 methods names the closest ones instead of
  the first 50.
- `get_table_schema` leaves the method signatures and the incoming references out unless asked for with
  `include: ["methods", "references"]`; it gives `methodCount` and says how to get them. On a real standard index the
  default answer for SalesTable goes from 146,000 characters to about 19,000: a client that keeps large results in a
  file (VS Code chat did for every 40 to 145 KB answer) had the model call the tool again.
- What `get_table_schema` lists is about half the size: a field lists `edt`, `label_id`, `data_source` and `data_field` only when
  set, `mandatory` only when 1 and `allow_edit` only when 0; a method is one signature line
  (`static CustTable find(CustAccount _custAccount, boolean _forUpdate)`); a reference row no longer repeats the table
  it points at or the index's row id; empty lists are left out. It also answers for a view or a map of that name, and
  sends a data entity to `get_data_entity_details`.
- The gateway's instructions no longer ask the client to call `local_index_status` (it was called in 126 of 147
  recorded answers, none of which needed it), and in local mode they no longer name `get_task_guidance`, which local
  mode does not offer.
- The index is smaller: a label row names its label file by a number instead of repeating the file's full path, in the
  row and again in an index on it. Measured on the standard application (SDK 10.0.2790.105, five label languages, 1.8
  million labels): 2.58 GB before, 1.96 GB after, with every label kept. An index written by an earlier version is
  moved the first time it is opened for writing (`index`, `index-standard`, `prepare-bundle`, the gateway's own custom
  index) and its file is compacted once; that took 25 seconds on this index and needs free disk space for a second
  copy while it runs. Hosted bundles already left the paths out, so their size does not change, and a server of the
  earlier version still reads an index of this one.

- The build and type check run on TypeScript 7 (`tsc`, installed as `@typescript/native`). The `typescript` package
  stays on the TypeScript 6 API (`@typescript/typescript6`) for typescript-eslint, `scripts/pack-client.mjs` and the
  tests that read source files, until those tools support the TypeScript 7 API.
- `verify_xpp_names` over the gateway's standard index no longer reads whole tables to find extensions.
- A request of a 2026-07-28 client reuses the tool schemas instead of rebuilding them, so it costs about as much as a
  request in a 2025-era session.
- `npm run check` fails on an export of `src/` that only tests use (`npm run lint:exports`, knip).
- Moved to the MCP TypeScript SDK v2 (`@modelcontextprotocol/server` and `client` 2.6, `node` 2.1) from
  `@modelcontextprotocol/sdk` 1.32, whose fixes end around 27 January 2027. Clients on the 2026-07-28 protocol
  revision are now served next to today's clients: their requests carry the per-request envelope and get a fresh
  server each (no session), with the same API keys, rate limit, readiness gate and timeout. What such a caller must
  keep between requests (the task the knowledge filter was told about, write previews waiting for apply) is kept per
  API key for 30 minutes of idleness. 2025-era clients keep their sessions unchanged, so `MAX_CONCURRENT_SESSIONS`,
  `MAX_SESSIONS_PER_API_KEY` and `SESSION_IDLE_TIMEOUT_MS` apply to them only. The gateway serves both eras too:
  2026-era requests share one hosted connection per declared SDK version and hear of hosted tool list changes on
  their `subscriptions/listen` stream. Wire changes from the SDK: tool input schemas are listed as JSON Schema
  2020-12 without `execution.taskSupport`; an unknown or unregistered tool is a protocol error `-32602` instead of an
  error result; relayed hosted errors no longer carry the `MCP error <code>:` prefix.
- Node is pinned to a minor in CI, the deploy and release workflows and the Docker image (26.15 and 24.24);
  `tests/runtimePin.test.ts` fails when the pins for one major drift apart. `node:sqlite`'s database class is loaded
  in one place, `src/indexer/sqlite.ts`, which prefers `Database` (Node 26.11+, DEP0210) over `DatabaseSync`.
- `search_labels` description says when it is indexed (D365_INDEX_SEARCH_LANGUAGES) and when it scans.
- The best-practice rule list moved from the `check_xpp_best_practices` description into its `rules` parameter.
- `npm run bench` measures `search_code`, skips tools an older build lacks, and reports the bundle size with code XML
  dropped.

- `get_index_stats` reads object and label counts recorded in `ax_meta` by the last index run and recomputed when a
  snapshot is normalized; every write drops them, and an older index counts live (p50 1.6 ms to 0.03 ms).
- Prepared statements are cached per connection (bounded LRU, `prepareCached`); security role, duty and privilege
  walks read a whole level per chunked `IN (...)` query. Answers are unchanged.
- The knowledge filter no longer parses the JSON a tool has just serialized.
- Rewrote the 12 tool descriptions of 12 words or fewer and the eight confusion families (references, usages and
  impact; search and list; typed details and raw XML; method source, field access and BP checks; labels; entities;
  security; generators and docs) to say what each returns, when to use it, which sibling to pick instead, and what
  to call first. No tool was renamed or removed and no input changed. The session guidance states the routing
  decision trees.
- In `D365_TOOL_PROFILE=core` (server and gateway), the eight core tool descriptions that pointed at a tool core does
  not offer (`get_query_datasources`, `list_packages`, `get_index_staleness`, `check_entity_odata_readiness`,
  `resolve_label_by_language`, `get_bp_findings`, `diff_roles`) are listed without that pointer. `full` is unchanged
  apart from new cross-guidance between `get_table_schema` and `get_enum_values`, and between `generate_xpp_class`
  and `create_runbase_batch`.
- `doctor` no longer leaves a developer at a dead end when the hosted server is down: if that is the only failure,
  the next step says `gateway` still answers custom models. A `/health` answered by a non-JSON 403 page (a stopped
  Azure App Service, or one whose subscription is disabled) is named as such; the key check still runs. Local mode says
  standard objects need a hosted server or a standard index file, and says when one is set. A new
  `gateway-standard-index` check opens that file read-only and fails, with the fix, on one the gateway cannot use. Docs state what standard objects need (deployment guide, README, hybrid
  gateway).

### Fixed

- The gateway replaces insecure token files and skips automatic discovery when file or folder permissions cannot be verified.

- Three calls no longer hold up every other caller of `serve` for seconds. Timed on a hosted B1 core with the
  standard application of 10.0.2919.42 indexed, a status request from another connection waited as long as the call:
  - `search_symbols` for a word that starts a package or type name (`a` 12 to 19 s, `App` 4 to 8 s, `Table` 3 s):
    most of the index carries such a package or type, and every one of those rows was ranked before the first 20
    were kept. Names that start with the word are now ranked on their own, and objects that match by type or package
    alone fill what is left of `limit` without ranking. The order among name matches can differ where the package or
    type matched as well.
  - `list_models` (10 to 12 s on every call): no index covers the model column, so each call read every object row.
    The counts are kept per connection, counted again when the index changes, and `serve` reads them before readiness.
  - `verify_xpp_names` with many wrong names (40 s for 500 names, a third of them wrong): every method the index
    lacks was compared with every method name in it. The methods that static `_Extension` classes add are now read
    once per connection. Close names are looked up for the first 15 unknown owners of a call, once per name, and the
    note says so when there were more. On a workstation copy of that index the 500 names take 0.3 to 0.8 s, from 5
    to 7 s, with the same names reported missing.
- Hosted replicas suspend registry access after 60 seconds without a refresh. A clock rollback cannot extend that deadline.
  Key changes recheck admin authority on retry. File registry writers lock the version check and replacement together.
  If a crash leaves a `.lock` directory beside the registry, stop all writers before removing that empty directory.
- Seven tools that took seconds on a hosted B1 core (standard application of 10.0.2919.42) read the same rows again on
  every call, or read every match before keeping the few they return. Times after the change are from a workstation
  copy of that index, where each call took about a tenth of its hosted time before:
  - `find_field_access` (2 to 15 s, 13 to 40 s with `maxObjects: 2000`): it listed every object whose source mentions
    the field (36,000 for `RecId`) and sorted them before scanning the first 200. It now stops one past the cap, reads
    only the source of objects that use the table when the cross-references are imported, and skips methods that do
    not name the field. 0.4 s became 0.02 s; 2,000 objects take 0.3 s, from 0.9 to 1.5 s. When more objects mention
    the field than the cap, the ones scanned are the first found, no longer the first by name, and the note reads
    "More than 200 objects mention ..." in place of an exact count. Under the cap the report is the same.
  - `find_message_source` (3 to 5 s, 31 s with `limit: 50`): for each label of the answer, every field, enum value and
    property was read, twice. Three partial indexes (`idx_ax_fields_label_ref`, `idx_ax_enum_values_label_ref`,
    `idx_ax_properties_label_ref`, about 6 MB on the standard application) answer those lookups: 50 labels take
    0.02 s, from 3.9 s. An index gets them on its next index run; a hosted bundle on its next refresh.
  - `get_entity_relationships` (1 to 17 s), and `get_data_entity_details` with `includeRelationships`: the entities
    over each related table were found by walking every entity's data sources, once per table. The entities are now
    listed by root table once per connection: 0.2 to 0.9 s became 0.01 to 0.03 s, with the same answers.
  - `find_in_client` (3 to 12 s): every call read the whole menu tree and the label of each of its 9,000 entries. The
    tree is kept per connection until the index changes: 0.1 to 0.17 s became 0.002 to 0.07 s.
  - `analyze_sod_conflicts` with every preset (6 to 9 s): looking up duty and privilege names read every object of the
    type for each batch of names, and nothing was kept between calls. Names are now found through the name index and
    the duties of a role are kept per connection: the first call takes 0.18 s, from 0.57 s, a repeat 0.02 s.
  - `search_labels_fts` for a word in very many labels (`the`: 1.3 to 1.9 s, on the serving thread): all 260,000
    matches were ranked. At most 20,000 matches are ranked now (`LABEL_RANK_CAP`), in the asked language when one is
    given: 0.11 s became 0.015 s. A query with fewer matches gets the same labels as before.
- An index built on Linux left out every object whose type folder the standard SDK spells in another letter case:
  `axsecurityprivilege`, `axsecurityduty`, `axsecurityrole`, `axMap`, `AxEDT`, and label files under `AxlabelFile`. On
  SDK 10.0.2919.42 that is 16,756 of 194,512 objects, among them two thirds of the security privileges, with no error.
  Windows and macOS ignore letter case in file names by themselves, so an index built there was complete. The folder
  walk now ignores letter case on every platform, and a file ending in `.XML` is read as well.
- `index-standard` keeps the application version of the last run when it runs again over the same SDK folder without
  `--app-version`. It cleared the version in the file beside the index and in the recorded provenance.
- Gateway with a standard index on the machine: `check_xpp_best_practices` on a custom Chain of Command class (or on
  pasted source) now finds the standard class or table it wraps, so wrappers that leave out `next` are reported. It
  looked in the custom index alone and said the wrapped object "is not indexed".
- `check_xpp_best_practices` reads a whole class pasted as X++ text as its declaration and its methods, so the checks
  that go by method (`next` in a wrapper, documentation, the declaration rules) apply and findings name the method.
  Before, the text was one block named `(source)` and those checks were skipped.
- `get_table_schema` lists the fields that table extensions add to the table, under `extensions` (name, package, model
  and fields of each). A table extended by another model in the same index showed only its own fields; through the
  gateway that was every custom table extended by a second custom model, while standard tables already had
  `localExtensions`.
- Gateway with a standard index on the machine: `resolve_business_term` no longer takes many seconds. It joined the
  label search to the layered label view, which checked every standard label against every custom label, and scanned
  all data sources once per matching table. A term now takes well under a second on a made-up index of 60,000 objects,
  600,000 labels and 4,000 custom labels (13 s before). It also matches custom labels when standard labels match too;
  before, custom labels were searched only when no standard label matched.
- `search_code` with `regex: true` stops a pattern that takes more than 2 seconds and returns an error that says so.
  Before, a pattern with nested repeats (`(\s+\s*)+x`) could hold the whole server for minutes, for every client.
- `find_message_source` matches a message against a label in one pass. A label with several placeholders in a row
  (`%1 %2 %3 does not exist`) could take seconds to minutes on a long message, on the server's only thread.
- Hosted server: requests from 2026-era clients, which have no session, now count against limits too.
  `MAX_OPEN_REQUESTS` (default 200) caps the requests and event streams open at once, and
  `MAX_OPEN_REQUESTS_PER_API_KEY` (default 32, `0` for the total only) caps them per key. Over the total the answer
  is 503, over the key's share 429, both with `Retry-After`. Before, the session caps did not apply to these clients.
- Windows: the gateway's token file and the `.env` file that `setup` writes are limited to your account with `icacls`.
  Before, they kept the folder's access rules while the messages called them owner-only. When the limit cannot be
  set, the gateway's start line and `setup` say so.
- Windows: the gateway's state file (`gateway.json`) is limited to your account in the same way. It never holds the
  token, but `connect` sends the token to the address in it, so nobody else may change it. The gateway logs a warning
  when the limit cannot be set.
- Static delegates, static methods returning an array or a sized string (`System.String[]`, `str 30`), methods whose
  modifiers are capitalized (`Static`) and methods with a one-line body were indexed as public instance methods without
  parameters, so `verify_xpp_names` rejected valid `Class::method` calls. The next index run reads all method signatures
  again; rebuild a standard index with `index-standard`.
- Skill `d365-release-impact` and the `release-planner` agent read the application version from `local_index_status` on
  a gateway; `get_index_stats` is refused there without a hosted server.
- A second `gateway` start on a port that is already taken (another VS Code window, a terminal or Visual Studio's
  gateway) stops before it indexes, instead of writing the custom index the running gateway serves and failing only
  when it binds.
- Method signatures whose parameter defaults call a method (`container _roles = conNull()`,
  `SalesParameters::find().OrderType`) were stored as `void` with no parameters; they are parsed in full now.
  The next `index` run re-reads every class, table, view and map once to pick it up (`methods_version` in
  `ax_meta`).
- View and map methods were never stored as signatures, so `get_method_signature` and dotted `search_symbols`
  (`MyView.method`) did not find them; they are indexed now, and `get_method_signature` reads them (routed and
  allowlisted by the gateway as Class, Table, View, Map).

- Minimal deployments no longer create unused private DNS zones, and the post-deploy secret seeding step leaves
  public Key Vault access enabled when the deployed profile has no private networking. The deploy script supports
  `-WorkerPriority Regular`; a Spot allocation failure now explains how to retry with Regular without silently
  increasing the cost.
- Kernel types are no longer answered with "not found. Did you mean ..." and a list of other names. `NoYes`,
  `RecId`, `Object`, `Common` and the other types built into the runtime have no metadata file, so no index has a
  row for them; `get_enum_values`, `get_edt_details`, `get_class_hierarchy`, `get_method_signature`,
  `get_table_schema`, `analyze_impact` and every other tool that reports a missing element now answer that the
  name is a kernel enum, class, system type or the base of every table buffer, that it exists and can be used as it
  is, and, when the tool asked for another kind of element, which kind it is. `search_symbols` adds the same note
  when it finds only other names. `generate_class` accepts a kernel class as the parent. A name the index does have
  is still answered from the index. The list is the one `verify_xpp_names` already used (`src/xpp/kernelTypes.ts`).
- `convert_security_customizations` can be sent the 2,000,000 characters of XML it declares. The HTTP server read
  at most 1 MB of request body, so a larger export was refused with "Request body too large" before the tool saw
  it. The limit is now 8 MB, which holds 2,000,000 characters after JSON escaping, and the refusal names it. The
  body is read after the API key is checked, not before, so a caller without a valid key cannot make the server
  read a large body.
- The hosted server answers faster in four places found by timing every tool on it. `verify_xpp_names` runs on the
  worker thread of `serve`, and the close names it and every "not found, did you mean" answer suggest are read from
  the name list already in memory, not with a search of every object on disk (0.1 s a wrong name, on the thread every
  other caller waited for). `find_field_access` with usage data reads only the methods of the objects that use the
  table and that the text index offers for the field, instead of every method that mentions the field: for
  `SalesTable.RecId` that was 146,000 methods and 27 s on a B1 plan; the answers are the same. The worker thread now
  starts with the server and reads ahead what its tools keep in memory (menus, entities by table, role duties, name
  lists), so the first caller of each no longer waits 5 to 12 s for it. And the Azure deployment keeps the worker
  between calls (`D365_HEAVY_TOOL_WORKER_IDLE_SECONDS=0`): starting it again after ten idle minutes took 7 s on the
  one core, for the call that needed it and for every call beside it.

### Documentation

- New [technical reference](docs/technical-reference.md) (components, data model, HTTP and MCP surface, gateway
  routes, security model, observability, how to add a tool), [deployment guide](docs/deployment-guide.md) (local,
  hosted + gateway, self-hosted container and Azure, CI/CD settings, release, rollback, pause and teardown),
  [operations runbook](docs/operations-runbook.md) (alert responses, incident procedures, index and key operations,
  secret rotation, recovery), [CONTRIBUTING.md](CONTRIBUTING.md) and a [documentation index](docs/README.md).
- The user and administrator guide no longer tells operators to run `index` against `PackagesLocalDirectory`, which
  has not been supported since local indexing was limited to custom models.

### Removed

- `index-release-plans`, `search_release_plans` and `check_feature_impact` (decided 2026-12-17, `docs/architecture.md`
  2.1). Microsoft stopped publishing release plans in September 2026 and the feed the command downloaded now redirects to
  the Microsoft roadmap page. The `d365-release-impact` skill replaces them; the command prints that and exits 1. An index
  that still holds the `ax_release_plan*` tables keeps working: they are ignored.
- `index-trace` and the trace tools `list_trace_sessions`, `find_n_plus_one`, `find_slow_sql`, `get_top_methods` and
  `search_trace` (decided 2026-12-17, `docs/architecture.md` 2.1). The `d365-trace-analysis` skill replaces them; the
  command prints that and exits 1. An index that still holds the `ax_trace_*` tables keeps working: they are ignored,
  and publishing an index still empties them.
- `index-bp` and `get_bp_findings` (decided 2026-12-17, `docs/architecture.md` 2.1): no supported setup could fill
  them any more. The `d365-bp-findings` skill replaces them; the command prints that and exits 1. An index that still
  holds the `ax_bp_*` tables keeps working; they are ignored. `check_xpp_best_practices` no longer returns
  `compilerBestPractice`.
- `serve` no longer opens `D365_INDEX_DB_PATH` directly (decided 2026-12-17, `docs/architecture.md` 2.2). It runs from a
  bundle store only and refuses to start without `D365_ARTIFACT_STORE_PATH`: a mounted store folder, or Azure Blob with
  `D365_ARTIFACT_SOURCE=azure-blob`. The write tools stay, off by default, for a server run from a mounted store; Azure
  Blob mode still refuses them. `serve` no longer prints a client entry.
- `index-status` (it prints why and exits 1), `D365_PACKAGES_DIR`, and the `packages-dir`, `db-dir` and `db-open` checks of
  `doctor`, which now checks the bundle store instead (`artifact-store`).
- `index-docs`, `search_docs` and `get_doc_page` (decided 2026-12-17, `docs/architecture.md` 2.1): no supported setup
  could fill the local documentation copy any more. Use Microsoft's public Learn MCP server
  (`https://learn.microsoft.com/api/mcp`), which the agent plugin and the prebuilt agents already register. The command
  now prints that pointer and exits 1. An index that still holds the `ax_doc_*` tables keeps working; they are ignored.
- Visual Studio extension (0.2.4): the **Select Tools...** command, the tool picker in Configure Connection and
  the gateway's allow list. The gateway now offers every tool, and you turn tools off in Visual Studio's own
  MCP Servers > Tools list. A saved `AllowedTools` setting is ignored, so tools you had unchecked come back
  until you turn them off there.

### Added

- **Tool-first session instructions.** The server (and the gateway, in local mode or when the hosted server does
  not send them) now tells the agent to use its tools before grepping the XML under PackagesLocalDirectory, to load
  them with its tool search when its client defers MCP tools, and which tool answers what: method source, field
  reads and comparisons, enum values, extension XML, and field defaults (`initValue`). The terse descriptions of
  `get_class_hierarchy`, `get_method_signature`, `get_enum_values`, `get_edt_details`, `list_objects` and
  `get_element_xml` now say what they return, and the tables-and-fields knowledge note covers default values.

- **`D365_GATEWAY_FORWARD_POLICY=allowlist` for the hybrid gateway.** The default `open` forwards names as before.
  `allowlist` forwards a tool call only when every identifier in its arguments is an object of the standard index
  (`D365_GATEWAY_STANDARD_INDEX_DB_PATH`, which must be the hosted standard bundle), a member it declares
  (`CustTable.find`), an AOT type word on its own, or a type word followed by one standard object of that type.
  `get_method_signature`, `get_method_source`, `find_usages` and `find_field_access` also pass an owner and a member
  given in separate arguments, once the standard index shows that exactly one standard owner declares that member.
  Anything else is treated like a private-prefix name (local answer with a warning, or a refusal). Without a standard
  index nothing with a name is forwarded. The custom-content check still runs first, so its warning (or the
  nesting-depth one) wins when a call has both. It is strict on purpose: label ids, language codes, package names,
  option values and free-text words are withheld too, and prompt and resource relays are not filtered by name.
- Hybrid gateway: a merge tool now shows the whole nesting-depth or allowlist warning; it was cut at 200 characters.
- **Four more performance rules in `check_xpp_best_practices`.** `QueryInLoop` (a select inside any while, for, do
  or while select loop; a braced nested while select stays `NestedSearch`), `UpdateInLoop` (record-by-record
  `update()` in a loop; suggests `update_recordset`), `ForUpdateOutsideTts` (a record selected `forupdate` is
  updated or deleted with no `ttsbegin` before it in the method) and `WhereNotIndexed` (Info, opt-in: runs only when
  named in `rules`; a select whose where clause uses no leading field of any enabled index of the buffer's table,
  read from the indexed table XML; temporary and parameter tables are skipped).
- **`search_symbols` takes `Object.member`.** `CustTable.insert` or `SalesTable.SalesId` lists that object's fields
  and methods, exact member first, then members the name prefixes; fields added by its table extensions and Chain
  of Command wrappers of the method are listed too. `*` makes either part a prefix (`Cust*.ins*`, `CustTable.*`).
  An object named like the query (a table extension such as `CustTable.Contoso`) still comes first, and a dotted
  query that matches no member falls back to the usual search. Rows say how the member matched (`memberMatch`), and
  the gateway ranks an exact member from either side ahead of a prefix one. Visual Studio extension 0.2.7.
- **`find_message_source`: trace an error or infolog message to its label and code.** Paste the message as shown:
  the tool searches label text in full-text (any language, or one), reads `%1`..`%9` as wildcards and ranks labels
  as exact, contained in a longer message, or partial word overlap, with the value each placeholder stood for. Each
  label lists where it is used: methods that reference it (`@File:Id` or `@SYS123`, from a new table
  `ax_label_refs` filled from method source of classes, tables, table extensions, forms (by owner, e.g.
  `CustTable.validateWrite`), entities, views, maps and queries) and fields, enum values and objects labelled with
  it. In the gateway, labels from both sides are ranked together and every label also lists custom code that uses
  it. **Additive schema change** guarded by `label_refs_version` (an older index re-reads objects with methods once).
  Messages that are literal strings in code are not searched yet. Visual Studio extension 0.2.6.
- **`find_extensions`: Chain of Command and event-handler discovery.** The indexer reads every class's source for
  `[ExtensionOf(...)]` (with wrapper methods: same-named methods that call `next`), `[PreHandlerFor]`,
  `[PostHandlerFor]`, `[SubscribesTo]`, `[DataEventHandler]` and the form, form data source, form data field and form
  control event-handler attributes, into a new table `ax_extension_points`. `find_extensions(name, type?, member?,
  element?)` lists them per target, local custom rows first in the gateway. No compiler XRef is needed, so it works
  for the hosted standard index and for unbuilt custom code. Extension classes also get `extension_of` /
  `event_handler` rows in `ax_xref`, so `find_references` and `analyze_impact` list them. **Additive schema change**
  guarded by its own `extensions_version` meta key (like `relations_version`): an older index re-reads every class
  once on its next `index` run, and a hosted bundle without the table answers with a note to re-index.
  The Visual Studio extension (0.2.5) bundles the gateway with the new merge route.
- **Golden-master test for every read-only tool.** `tests/goldenMaster.test.ts` indexes a fixture model
  (`tests/fixtures/golden`: tables, classes, a form, an entity, security, labels in two languages, and a custom
  package with Chain of Command classes, event handlers and a table extension) and compares each tool's output
  with `tests/__golden__/<tool>.json`. `npm run test:golden:update` rewrites the files after an intended change.
  Test only; no runtime change.
- **Semantic layer: optional OData `$metadata` import.** `index-odata-metadata --file <metadata.xml>` reads a
  saved `GET /data/$metadata` response (offline; the server never calls an environment) into three new tables,
  `ax_odata_entity_types`, `ax_odata_navigation` and `ax_odata_imports` (provenance: file, time, SHA-256), created
  by the first import. With an import, `get_entity_relationships` adds an `odata` section that cross-checks the
  relations declared on the entity against the service's navigation properties. **Additive schema change**: no
  existing table changes and `INDEX_SCHEMA_VERSION` stays the same, so bundles without the tables stay valid and
  the tools behave as before on them.
- **Semantic layer: `get_query_patterns`.** Curated, reviewed recipes in
  `d365-fno-assistant-knowledge/query-patterns/` (YAML header naming entities, tables, terms and channels, then
  markdown) for reading customers, sales orders, purchase orders, released products and on-hand, plus general
  OData rules (cross-company, keys, enum literals, paging). The tool finds recipes by entity (AOT, public or
  collection name), term (directly or through the glossary) or slug, lists every object a recipe names with
  `inIndex`, and returns the general rules under `seeAlso`. Registered by the server only; the hybrid gateway
  forwards it. No index schema change.
- **Semantic layer: entity sections.** `get_data_entity_details` and `check_entity_odata_readiness` take
  `includeRelationships` and `includeBusinessTerms` (both off by default, so existing output is unchanged).
  `relationships` lists the entity's direct neighbours with kind and join fields (from `ax_relations`, as
  `get_entity_relationships` at depth 1); `businessTerms` lists the entity and root table labels and the curated
  glossary terms that name the entity or its root table. No index schema change.
- **Semantic layer: curated business glossary.** A reviewed glossary (`src/indexer/glossaryTerms.ts`, about 50
  terms such as "open PO", "on-hand", "supplier", "return order") maps plain terms and their synonyms to standard
  tables, entities, fields and enum values. `resolve_business_term` merges glossary matches with label and name
  matches (source `glossary`, plus a new `glossary` section with the entry's description and pitfall note), and
  `search_symbols` falls back to it when no object or member name matches (rows carry `glossaryTerm`). Every name
  is resolved against the index first: one the index does not hold is dropped, never returned, and `doctor` lists
  them. No index schema change.
- **Semantic layer, first increment.** The indexer extracts table relations (`AxTableRelation`, including
  those added by table extensions), entity relations (`AxDataEntityViewRelation`) and the joins between an
  entity's nested data sources into a new `ax_relations` table, and stores each entity's label, category
  and read-only flag. Two read-only tools use it: `get_entity_relationships` (neighbours of an entity with
  kind, cardinality and join fields mapped to entity fields) and `resolve_business_term` (a business term to
  ranked entities, tables, fields and enums, matched on labels and names). The relation extraction has its
  own version (`relations_version` in `ax_meta`), so the index schema version and the artifact contract are
  unchanged; the next `index` run re-reads every table, entity and their extensions once to fill it.
- `search_symbols` finds fields and methods: when no object name matches, it lists the objects whose field or method
  name contains the term (each row names the `member` and its `memberType`). A custom field such as a NoYes flag on
  a table extension used to give `[]`, which sent agents to grep the metadata folder instead.
- Visual Studio extension: ships Node.js and the Node gateway for custom models inside the VSIX, so custom
  objects reach Copilot without installing `d365-fno-mcp-server` (before, a missing command left Copilot with the
  hosted index only). `NodeGatewayCommand` still runs your own build.
- Visual Studio extension: finds the XPP configuration automatically, the one ticked Current in Manage local XPP
  configurations (read from the registry value `CurrentMetadataConfig`), else the only one, else the most recently
  saved. It indexes that configuration's custom metadata folder, whatever its name, and sends its version. It keeps
  one index per configuration and restarts for a switch. **Set Custom Models Folder...** overrides the folder by
  hand and is validated whenever it is set or changed.
- Hybrid gateway: `D365_GATEWAY_XREF_CONNECTION_STRING` imports the compiler references that touch the custom
  models into the custom index after indexing, so `find_usages` lists call sites in custom code. In Visual Studio
  this is **Import Cross-References...**, off by default, using the XPP configuration's cross-reference database.
- Hybrid gateway: the cross-reference import is filtered in SQL Server: `dbo.Names` is read once and only the
  `dbo.References` rows with a custom source or target are counted and streamed (`OPENJSON`, compatibility level 130
  or later; older `SysXRef*` schemas fail instead of being read in full). Each SQL request times out after 2 minutes
  and the import after 3; a timeout or shutdown cancels the read, rolls it back and keeps the previous import.
- `index-xref --request-timeout-ms <ms>` (1000 to 3600000, default 900000) limits each SQL request; the command
  still reads the whole source.
- Deploy: `scripts/mcp-deploy-smoke.mjs` runs one MCP session against a slot (`get_index_stats` from the approved
  Azure Blob bundle, `get_table_schema` for `CustTable`) and closes it. The deploy workflow runs it on staging
  before and after the swap preview and on production after the swap, cancelling or reversing the swap on a failure.

- `D365_ALLOWED_HOSTS` (comma-separated Host header values) for the main server: when set, requests with
  any other Host are refused with 403 before rate limiting and auth, closing the DNS-rebinding window
  the gateway already closed for itself.

### Fixed

- `get_method_source`, `check_xpp_best_practices` and `find_field_access` read views, maps and queries too:
  `objectType` accepts `View`, `Map` and `Query`. Before, asking for a map method such as
  `CustVendPaymModeTable.isBridgingByBankAccount` was rejected with "Invalid option", and agents fell back to
  grepping PackagesLocalDirectory.
- A wrong `objectType` no longer fails: the tools fall back to the type the element has and say so
  (`typeNote`, e.g. "CustVendPaymModeTable is a Map, not a Table"). The hybrid gateway does the same when
  deciding who owns the object, so a custom element asked for with the wrong type is answered locally instead
  of being sent to the hosted server.
- `get_method_source` sends tidier source: CRLF becomes LF, and trailing spaces, the indentation the XML adds
  to every line and padding blank lines are removed (relative indentation is kept). Output is about 10–25%
  smaller and `totalChars` counts the tidied text.

### Changed

- Hybrid gateway: custom content is also recognised when it is escaped up to three levels (`&amp;lt;AxClass`,
  `%253CAxClass`), base64 that decodes to XML markup, or one-line X++ (`ttsbegin;`, or a `select` /
  `while select` statement with an X++ cue such as `firstonly`, `==` or `where custTable.AccountNum`). Arguments
  nested deeper than 32 levels are withheld with a message that names the nesting depth instead of XML or X++.
  The gateway scans a call's arguments once instead of up to three times. The custom-content message now says
  "X++ source" rather than "multi-line X++ source".
- **API alerts no longer fire on every restart or deployment.** `/health` answers 503 `starting` for about
  12 minutes while an instance loads the bundle, which tripped three alerts each time. `alert-api-5xx` is now a
  log alert on `AppServiceHTTPLogs` that leaves out `/health` and `/live` (the `Http5xx` metric has no path
  dimension); the old metric rule is kept disabled so a redeploy turns it off. `alert-api-health` fires only
  when health checks have not passed once in 30 minutes. The availability test probes `/live` instead of
  `/health`, so it still catches a server that is down or unreachable within minutes. Adds about $1.50 a month
  for the log alert.
- **Sessions bind to the API key's SHA-256 digest, not its name.** Key names are unique within the fixed
  `MCP_API_KEYS` list and within the key registry, but not across the two; a colliding name could adopt
  another key's session or fill its `MAX_SESSIONS_PER_API_KEY` quota. Ownership checks and per-key caps
  now compare digests.
- **`X-Forwarded-For`/`-Proto` are only believed when the direct socket peer is a trusted proxy** (loopback
  or a private address). A remote client that connects directly — no proxy in between — is never the proxy:
  it can no longer forge `X-Forwarded-Proto: https` to get the admin key past the HTTPS guard, or rotate
  `X-Forwarded-For` to rotate rate-limit buckets.
- The gateway warns loudly at startup when a hosted server is configured without
  `D365_GATEWAY_PRIVATE_PREFIXES`: with no prefixes, names of custom objects (never the code itself) may be
  forwarded to the hosted server, including objects saved but not yet indexed.
- `fetch-model` downloads with a 120-second timeout, aborts cleanly on Ctrl-C, and extracts with
  `tar --no-same-owner` (the archive stays hash-pinned; this is defense in depth).
- The blob key registry refuses a registry blob larger than 1 MiB — by declared length and while streaming —
  instead of buffering a hostile blob into memory (the file registry already had this cap).
- The artifact blob verifier downloads into a private `mkdtemp` directory instead of a predictable
  `/tmp` file name that could be pre-planted as a symlink.
- Azure Blob artifact calls (`uploadFile`, `uploadBuffer`, `downloadToFile`, `downloadToBuffer`,
  `getProperties`, leases) now take an abort signal: the acquisition worker's timeout and cancellation
  actually stop them, and a hung upload no longer keeps the process alive. Hosted startup runs
  `materializeAzureArtifactIndex` under a 30-minute deadline (a `Promise.race` backstop, not just the
  signal) and exits with an actionable message instead of listening unready forever.
- The acquisition run lock's stale-takeover is now race-free: a dead owner's lock is quarantined with an
  atomic rename, re-verified, and restored when it turns out live, so two workers starting at once can no
  longer both acquire the same run. The artifact pointer lock records its pid and age, takes over a lock
  left by a crashed process after ten minutes, and names the file to delete in its error. Index activation
  (`activateIndexFile`) is serialized across processes sharing a disk with a steal-able lock beside the
  target, and fsyncs the candidate file and its directory so a power loss cannot leave the active index
  name empty or truncated (the pointer writer fsyncs its directory too).
- The gateway's layered index compares object names, label ids and languages case-insensitively
  (`COLLATE NOCASE`), so a custom copy whose file differs in casing from the standard index still shadows
  the standard rows instead of leaking them into the union view.
- When the file watcher cannot run (Linux has no recursive `fs.watch`), the gateway caps the effective
  refresh TTL at 30 seconds regardless of `D365_GATEWAY_REINDEX_TTL_MS`, so saves are picked up quickly
  by polling instead of silently serving stale custom metadata for up to an hour.
- The gateway's generated token file is adopted on a concurrent first start: whichever process wins the
  race, every printed client entry stays valid after a restart.
- `serve` opens an existing local index read-only when write tools are off (a read-only mount now works),
  and says so when it creates an empty index instead of failing, so an operator knows why no objects are
  served. Index refresh failures name `SQLITE_BUSY` as another process writing the index.
- `verifySnapshot` removes the destination file when verification fails, so a corrupt/partial candidate is
  never left on disk for a later run to trip over.
- `npm audit` is clean: `hono` and `@hono/node-server` are pinned past their advisories via `overrides`
  (both within the MCP SDK's declared ranges).
- `npm run bench` works again (`suggestObjectNames` is exported from the DB layer and covered by a test).

### Changed

- **Full local indexes are no longer supported.** `setup` asks "Local only" (your custom models, indexed by the
  gateway itself, no hosted server) or "Hosted" (a hosted server plus your custom models), and for hosted
  whether the server is already deployed. `--mode local` now means custom models only; the old local-mode flags
  (`--packages-dir`, `--api-key`, `--db-path`, `--transport`, `--host`) are refused by name, and
  non-interactive setup needs `--mode`. `index` exits 1 and says why: the standard application is indexed
  only by the hosted worker in Azure.
- The gateway runs without `D365_HOSTED_MCP_URL` (local mode): local tools only, no `[hosted unavailable]`
  prefixes or warnings, a fixed error for tools that need the hosted server, and a hint on a standard object
  it cannot know. `local_index_status` reports `hosted: { "configured": false }` and `doctor` one
  `gateway-hosted` row. A hosted key without a URL is a configuration error.

### Added

- A deploy walkthrough: `setup`, answered Hosted and "deploy one now" (`--mode hosted --deploy`), checks the tools
  and sign-ins, asks what to deploy, and after one confirmation runs `azure-deploy.ps1` and
  `azure-post-deploy.ps1 -SmokeKeyOnly` (new: only the deploy smoke key goes into the vault), waits for the
  server, makes the admin key and the deployer's developer key, and writes the `.env`. Operator package only.
- Developer keys managed on the server, with no Microsoft sign-in: an admin key (`adm_…`, made with
  `keys reset-admin`) creates and revokes developer keys through `https://<server>/admin` or
  `d365-fno-mcp-server keys new|list|revoke --server <url>`. The key registry (`MCP_KEY_REGISTRY=file` or
  `azure-blob`) stores SHA-256 fingerprints only; every replica re-reads it every 5 seconds, a new key works at
  once and a revoked one gets 401 and loses its sessions without a restart. The Azure template adds a `d365-keys`
  container the API can write and nothing else. `GET /status` reports `server.keyRegistry`.
- Errors that say what to do: separate 401 texts for "no key sent" and "key not recognized (it may have been
  revoked)", the seconds to wait on a rate-limit 429, `Retry-After: 30` and the idle timeout on both session caps,
  and gateway and `doctor` messages that say whether to ask the operator or retry.
- A developer package, `d365-fno-mcp-client` (command `d365-fno-mcp`): `setup`, `gateway`, `doctor`, `help`
  and `version` only, without the server, the Azure libraries, the embedding model or key management.
  `npm run pack:client` builds it; `tests/packageBoundary.test.ts` keeps operator code out of it.

- `MAX_SESSIONS_PER_API_KEY` caps how many simultaneous sessions one API key may hold. A key at its
  cap gets HTTP 429 on `initialize`, while other keys can still open sessions. `0` (the default)
  keeps the old behaviour of a single global `MAX_CONCURRENT_SESSIONS` cap.
- MCP tool annotations: every tool of the Node server, and `workspace_get_context` in the Visual
  Studio extension, now says what it does to the workspace in `tools/list`. Lookups, searches,
  analyses and generators, which only read the index or return text drafts, are read-only. The two
  write tools, off unless `D365_ENABLE_WRITE_TOOLS=1`, are not: `write_table_extension` only holds a
  pending change in memory and is not idempotent, and `apply_table_extension_change` is destructive
  and not idempotent. `tests/toolAnnotations.test.ts` fails when a tool is registered without
  annotations. Whether a client acts on them is the client's decision.
- `setup` asks how you will use the server, then checks each answer as you give it: build the index
  here from `PackagesLocalDirectory` (local), or use a hosted server and index only your custom
  models (hosted). A wrong answer is asked again with the reason; API keys are typed hidden and never
  echoed. It then offers to build the index and run `doctor` on the answers it just collected, and
  ends with the command to start. `setup --non-interactive` gains `--mode local|hosted`, `--host`,
  `--hosted-url`, `--hosted-api-key-file` (or `--hosted-api-key`) and `--custom-dir`. Without `--mode`
  it behaves as before, except that it now also refuses an API key that `serve` would refuse (a
  `change-me` documentation placeholder). A flag that belongs to the other mode, a
  `setup` flag without its value and an unknown `--mode` are now errors instead of being ignored.
  When `setup` generates the API key it says where it saved it.
- `serve` prints its MCP URL and a paste-ready client entry once it is listening (not in hosted
  artifact mode). The key is never printed. The entry is built by the same code as the gateway's, so
  both use the `d365-fno` name and replace each other rather than adding a second server.
- `doctor` ends with a `Next:` line saying what to run, or what to fix first.
- `index` shows a live `Scanned <n> files` count when stdout is a terminal. It stays silent when
  piped, in `prepare-bundle` and in the gateway's refreshes.
- `GET /status` tells an authenticated caller what a server is serving: the server version and uptime,
  the application version and build time of the index, the bundle a hosted server activated at
  startup, and the session counts. It answers while a hosted replica is still starting. The indexed
  application version is also sent in the `x-d365-index-version` response header, which the code
  always documented but never sent, and `get_index_stats` reports `applicationVersion`,
  `applicationVersionSource` and, on a hosted server, `artifact`; its old fields are unchanged. The
  gateway `doctor` adds `gateway-hosted-index`: what the hosted server serves, a warning when
  `D365_APP_VERSION` differs from it, and nothing for a hosted server that has no `/status`.
  `/health` and `/live` are unchanged.

### Fixed

- **The hosted API stopped answering `/live` and `/health` while it started.** Bundle validation hashed the
  multi-GB index and ran SQLite `quick_check` on the main thread, so a restarting replica answered no probe
  until the bundle was ready (minutes on App Service) and `/health` went straight from timing out to 200,
  never 503. Startup now hashes as a stream and inspects the database in a worker thread, and the activation
  copy and fsync are asynchronous, so `/live` answers 200 and `/health` 503 `starting` throughout.

- **Scheduled acquisitions never ran.** The worker scheduler's `Run_acquisition` step returned as soon as Azure
  created the run command (201 with an `Azure-AsyncOperation` header, which the Logic App Http action does not
  follow), so the VM was deallocated about a second later, before the script started, and the run was still
  reported as succeeded. The scheduler now starts the run command asynchronously, polls it every five minutes
  until it ends, and reports success only when the script finished as `Succeeded` with exit code 0. Redeploy
  the infrastructure (`infra/main.bicep`) to apply it.

- The HTTP transport answers a request body it cannot decode (unsupported charset or
  `Content-Encoding`, aborted upload) with the parser's own 4xx status and a JSON-RPC error, instead
  of a 500 "Internal error" logged at error level.
- Interactive `setup` no longer exits 0 without a word when its input ends, and no longer drops
  answers that arrive together (a pipe, a script). The input ending now exits 1 with nothing
  written, and Ctrl-C exits 130.
- `setup` and the files it writes: an API key or path containing `#`, or with leading or trailing
  space, was cut or trimmed when `dotenv` read the `.env` back. Such values are now quoted, and a
  value that cannot be written is refused before any folder is created.

### Security

- `tedious` (the optional `mssql` driver's dependency) moved to 20.3.7, which drops `sprintf-js`
  (GHSA-hp3w-g68c-fv3c); `npm audit` now reports no vulnerabilities.
- The HTTP transport (server and gateway) now rate-limits before it parses the body. A malformed
  or oversized JSON body used to fail in the parser and skip the limiter, so such requests were
  never counted.

### Changed

- `convert_security_customizations` lists file paths in `files.items` and carries the contents once,
  in the generated files item.
- `create_runbase_batch` no longer leaves a blank line after the summary when no menu item is given.
- The build no longer emits `.d.ts` and declaration maps: the package is a CLI with no library API,
  and the maps pointed at `src/`, which is not published. The packed tarball drops from 416 to 230 files.
- `package.json` names the repository, homepage and issue tracker.

- Indexing is faster: the scan reads only `<Package>/<Model>/Ax<Type>/` instead of the whole tree
  (it no longer walks `bin/` or `XppMetadata/`), files are read ahead and written 500 per transaction,
  the change check reads from a covering index instead of the XML row, and triggers keep the FTS
  indexes current so an incremental run no longer rebuilds them. On a 29k-object synthetic tree a
  cold build went from about 25s to 14s.
- Interactive `setup` binds the server to `127.0.0.1` by default (`MCP_HOST`), as `.env.example`
  advises for a local server. Answer no to bind every interface. `setup --non-interactive` still
  writes no `MCP_HOST` unless `--host` is given.
- `doctor` reports `workspace-capabilities` and an unconfigured Visual Studio workspace only when
  write tools are on or a workspace is configured, so a healthy machine no longer shows two warnings.
- The packages-folder check in `doctor` no longer walks the whole tree to count metadata files: it
  finds a sample file and reports its path instead of a count, which is quick on a full
  `PackagesLocalDirectory`.
- The gateway rejects a hosted API key that holds a space or a non-ASCII character when it reads its
  configuration, as the hosted connection always did, instead of failing only when it connects.

### Added

- Generated files: generators (`create_coc_extension`, `create_table_extension`,
  `create_class_extension`, `create_event_handler`, `create_form_event_handler`, `generate_xpp_class`,
  `create_runbase_batch`, `create_sys_operation`, `create_data_entity`, `create_security_privilege`,
  `create_readonly_role_for_entities`, `create_odata_action`) and `convert_security_customizations`
  end their result with a `{"generatedFiles":[...]}` item holding each AOT file's type, name and full
  content. Class generators now also produce the `AxClass` XML, with one entry per method. Where a
  custom metadata folder is configured, local `serve` and the hybrid gateway add each file's target
  path, package, model, `.rnrproj` item and whether it exists or the model is writable, so an agent can
  save the file itself. Nothing is written by the server. The gateway reads `D365_WRITABLE_MODELS`.
- Visual Studio extension: `workspace_add_to_project` adds saved metadata files to the open Finance
  and Operations project through Visual Studio's project system and saves it, so the project needs
  no reload. It checks each file's layout, model and folder first, never edits the `.rnrproj`
  itself, and reports per file what the saved project lists afterwards.
- Visual Studio extension: `workspace_build_project` runs Visual Studio's build of the open Finance
  and Operations project and returns the X++ compiler and best-practice errors and warnings read
  from the logs that build wrote, errors first, with the elements of the project marked. The
  `xpp-developer` agent saves, adds, builds and fixes generated code with it.
- Visual Studio extension: **Set Custom Models Folder...** runs the Node hybrid gateway as a child
  process and forwards to it, so Copilot in Visual Studio sees custom code merged with the hosted
  index. The hosted key and the gateway token reach the child through its environment only, the
  custom index stays in memory, and if the Node gateway cannot start the extension forwards to Azure
  as before. Tool selection and `workspace_get_context` are unchanged.
- Hybrid gateway: `D365_GATEWAY_STANDARD_INDEX_DB_PATH` lays the custom index over a read-only
  standard index through union views, so the tools that were forwarded unchanged (security paths,
  SoD, `diff_roles`, entity readiness, BP findings and the generators) run locally over standard and
  custom objects together and send nothing upstream. Custom ids are offset so rows never collide, and
  an overlayered custom object hides the standard one. The Visual Studio extension asks for the file
  in **Set Custom Models Folder...**.
- `index-docs` command and `search_docs` / `get_doc_page` tools: crawl a documentation site (same
  host, under a scope, robots.txt respected, optional sitemap) or import a folder of markdown/HTML
  files into the local index, split into heading sections with an FTS5 index (porter stemming). Each
  `--source` label is replaced on re-import. Imported docs are kept apart from the curated knowledge
  base.
- `gateway` command: a hybrid gateway for developers who use a hosted server. It indexes only the
  custom models in `D365_CUSTOM_METADATA_DIR` into a separate local SQLite file, listens on
  `127.0.0.1` behind a bearer token, forwards tool calls to the hosted server and merges both sides
  where custom code matters (search, labels, table schema, references, impact, field access). Custom
  code is never sent upstream; `D365_GATEWAY_PRIVATE_PREFIXES` also keeps custom names at home. New
  settings: `D365_HOSTED_MCP_URL`, `D365_HOSTED_API_KEY` / `_FILE`, `D365_LOCAL_INDEX_DB_PATH`,
  `D365_GATEWAY_PORT`, `D365_GATEWAY_TOKEN`, `D365_GATEWAY_PRIVATE_PREFIXES`,
  `D365_GATEWAY_UPSTREAM_TIMEOUT_MS` and `D365_GATEWAY_REINDEX_TTL_MS`. `doctor` checks the gateway
  settings, folders and hosted key, and the HTTP transport takes an `allowedHosts` Host allow-list.
  See docs/hybrid-gateway.md.
- Tools: `analyze_impact` (bounded transitive dependents over declared references), `get_method_source`
  (one method's X++ from stored XML), `create_event_handler` (table data events and pre/post method
  handlers) and `create_form_event_handler` (form, data source and control events), all grounded
  against the index. `search_symbols` takes `explain` to say why each hit matched.
- Indexing: table, form, EDT, enum, data entity, query, menu and menu item extensions (linked to the
  extended object; enum extensions keep added values), views, maps, services and service groups
  (with class and service links), and by name only SSRS reports, menus, workflow types/approvals/
  tasks/categories, aggregate measurements/dimensions and KPIs. Rebuild an existing index to get them.
- `get_table_schema`, `get_form_datasources`, `get_data_entity_details`, `get_enum_values` and
  `get_query_datasources` take `maxItems` (default 1000) and report clipped lists under `truncated`;
  `get_element_xml` takes `maxChars` (default 100000).
- `npm run bench` measures read-path latency and FTS rebuild cost on a synthetic corpus.
- Not-found responses on the metadata tools suggest close indexed names.

- `scripts/azure-pause.ps1` pauses an idle environment: it deletes the App Service app and plan,
  the worker VM and disks, the NAT gateway, private endpoints and alerts, and keeps storage (the
  artifact bundles), Key Vaults, identities, the registry and the network. `azure-deploy.ps1`
  resumes it with the API image recorded at pause time. See "Pausing an environment" in
  infra/README.md.
- `scripts/azure-github-trust.ps1` adds the GitHub federated credential the Deploy workflow signs in
  with, on demand, using the repository's ID-based OIDC subject looked up on GitHub; `-Remove`
  deletes every GitHub credential on the deploy identity. `azure-post-deploy.ps1 -Step GitHub` runs
  it, and `azure-pause.ps1` removes the trust.
- `azure-deploy.ps1 -GitHubRepository` and `azure-post-deploy.ps1 -Repository` default to the
  GitHub repository of the clone's `origin` remote instead of a fixed owner, and
  docs/moving-the-repository.md lists what to update when the repository moves.
- Visual Studio extension: **Extensions > D365 F&O MCP > Set API Key...** enters or replaces the
  hosted API key on its own (tested, stored in Windows Credential Manager, gateway restarted).
  The key prompt in Configure Connection now has its own title and says which key to paste, and
  Test Connection points to Set API Key when no key is saved.
- Visual Studio extension: choose which tools Copilot may use. After the connection test passes,
  Configure Connection shows a checkbox list of the server's tools; **Select Tools...** edits it
  later. The local gateway hides unchecked tools from `tools/list` and refuses calls to them.
- `-LogLevel Error|Warning|Info|Verbose|Debug` on `azure-deploy.ps1`, `azure-post-deploy.ps1`,
  `scripts/worker/acquire-ude-sources.ps1`, `acquire-ude-assets.ps1` and `verify-windows-xpp.ps1`
  (default `Info`, output unchanged); `-Verbose` and `-Debug` also work and never stop for input.
  `Verbose` adds each az command, decisions and step timings and passes `--verbose` to az; `Debug`
  adds internal values and `--debug`. Calls that send or return a secret never get az logging flags,
  and no level prints a secret, token or SAS query string. `azure-post-deploy.ps1` passes a level you
  set to the Run Command scripts, and `PrepareWorker` records it in `acquisition.json` for
  `acquire-ude-sources.ps1`, AzCopy (`--log-level`) and the Node worker (`MCP_LOG_LEVEL`).
- `costProfile` parameter in `infra/main.bicep` (`standard` or `cheapest`). `cheapest` keeps the
  same architecture at the lowest cost: P0v3 App Service plan, Standard SSD worker disks, Basic
  ACR without a private endpoint, and the `/health` availability test from 2 locations every 15
  minutes. `main.dev.bicepparam` and `azure-deploy.ps1` (`-CostProfile`, defaulting to `cheapest`
  for environment names starting with `dev`) use it; `apiPlanSku` and `workerDiskType` still
  override it.
- `azure-deploy.ps1 -ReplaceIncompatible` converts existing resources a profile change cannot
  update in place (worker disk type while the VM is deallocated, the registry private endpoint that
  blocks a Premium to Basic downgrade); without it the script stops before deploying and says so.
  `-RemoveExistingResources` deletes every resource in the group except the Key Vaults after listing
  them and asking for the resource group name to be typed.
- Automated worker preparation: `azure-post-deploy.ps1 -Step PrepareWorker -DataverseUrl <url>
  -WorkerApplicationId <app id>` checks through Run Command that the worker can read its secret,
  sign in to Dataverse, read the Finance and Operations version and resolve the downloads, then
  writes an `acquisition.json` that needs no RDP, PAC or manual SDK install. Its acquire step,
  `scripts/worker/acquire-ude-sources.ps1`, downloads the X++ SDK (`systemmetadata`), the VS tools
  VSIX and the cross-reference backup for the environment's current version into a per-version
  cache and writes `sources.json`; the new `prepare-bundle` command indexes that SDK and writes the
  bundle options with source provenance. The cross-reference backup is hashed but not imported.
- Acquisition steps write their output to `<runsRoot>/<runId>/logs`, and a failed step's error
  names its log file. `FirstAcquisition` prints the log tails when a run fails.
- New environments create the acquisition scheduler disabled (`workerSchedulerEnabled`), and its
  recurrence has a fixed start time, so deploying or enabling it no longer starts a run on an
  unprepared worker. `azure-deploy.ps1` keeps an enabled scheduler enabled on redeploys, and
  `ResumeScheduler` enables it after the first acquisition. A run whose VM deallocation fails now
  fails, so the worker-run alert reports a VM left running.
- `Release VS extension` workflow: an `extension-v<version>` tag, or a manual run on `master`,
  builds the Visual Studio extension with that version and publishes a GitHub release with the
  VSIX and its SHA-256 checksum. `docs/visual-studio-extension.md` now covers installing it.
- Knowledge filter: index tool results pass through the knowledge base, which drops rows topics
  mark as noise (build-output mirrors), moves preferred rows first and attaches matching topic
  notes as a second content item. Topics gain an optional YAML header (`appliesTo`, `match`,
  `filter`, `rank`, `note`); all 24 shipped topics have one. Matching by meaning uses a local
  all-MiniLM-L6-v2 embedding model run through ONNX Runtime WebAssembly (`fetch-model`, included in
  the Docker image); without it the filter runs on header rules. `D365_KNOWLEDGE_FILTER=0` turns it off.
- `get_task_guidance` tool: matches a whole request against the knowledge base clause by clause,
  rates coverage, lists the parts no topic covers, and keeps the task for the session so later
  index and generator results carry the task's topics once. Generator tools now pass through the
  filter too.
- Knowledge topic 25: posting arrival journals and product receipts in batch (API names marked for
  verification against an index).
- Knowledge topic 26: creating sales orders from an Excel file, standard import first, then the
  custom X++ pattern (API names marked for verification against an index).
- `digest` blocks drafts that repeat an existing topic in different words (meaning-based check with
  the same model) and validates topic headers. New `knowledge-check` command validates headers and
  caches topic vectors.
- Storage and Key Vault firewalls list the app and worker subnets (with service endpoints) next
  to their private endpoints, so deployments pass "require VNet ACLs" policies.
  `azure-deploy.ps1` prints denied resources and failed operations when a deployment fails.
- PowerShell deployment scripts that work in any tenant and subscription:
  `scripts/azure-deploy.ps1` (sign-in, provider registration, resource group, generated parameter
  file without secrets, what-if, deploy) and `scripts/azure-post-deploy.ps1` (API keys, worker
  secret and setup, first acquisition, GitHub environment and API deploy), which reads every
  resource name from the deployment outputs.
- Azure infrastructure as code (`infra/main.bicep`, not yet deployed): App Service API with a
  staging slot and startup Blob materialization settings, a deallocated-by-default Windows
  acquisition VM run on schedule by a Logic App through Run Command, a Shared-Key-free artifact
  store with lifecycle rules that never delete bundles, ACR, separate API and worker Key Vaults,
  user-assigned identities with container- and resource-scoped roles, a GitHub OIDC deploy
  identity, private endpoints, NAT egress, Log Analytics, Application Insights availability
  testing and alerts for health, capacity, auth failures, Blob denials, worker failures and index
  freshness. CI builds and lints the templates. `deploy.yml` now deploys to the staging slot,
  waits for bundle activation, smoke-tests, swaps and swaps back if production is unhealthy.
- Per-replica startup materialization from Azure Blob (`D365_ARTIFACT_SOURCE=azure-blob`): the
  replica listens unready, reads the active pointer with managed identity and pins its ETag,
  checks local disk, downloads the immutable bundle into a staging directory, validates it,
  atomically publishes and activates it on instance-local disk, and reports ready only after a
  representative query on the opened index. `/health` is now readiness (`503` while starting) and
  the new `/live` route reports liveness. Startup failures exit with code 1.

- A fail-closed Azure artifact contract for immutable content-addressed index bundles, including
  source provenance, capability inventory, compatibility bounds, durable validation reports,
  concurrency-safe active/previous promotion, pointer-only rollback and validated local API
  activation, plus an Azure Blob adapter with managed identity, create-only bundle writes, ETag
  pointer promotion, acquisition leases, rollback-safe retention, and fail-closed materialization.
- A guided Azure resource plan. The default SDK acquisition worker is Windows because Microsoft
  documents `pac tool xpp install` as a .NET Full Framework command; Linux Container Apps Jobs remain
  conditional on a documented and complete X++ SDK acquisition proof. A candidate Windows ARM64 VM
  acquired and registered SDK `10.0.2645.124`; X++ compiler `7.0.7996.111` starts successfully under
  ARM64 emulation. A separate work-laptop configuration supplies layout evidence only. The new
  `scripts/verify-windows-xpp.ps1` captures non-secret PAC registrations, optional generated XPP
  configurations, package-directory presence, compiler discovery from both configuration and
  versioned SDK paths, and optional bounded compiler startup evidence.
- Knowledge topic `24-form-patterns-ui-layout`: how the web client splits a form into logical and
  physical halves, how to select a form pattern from `Form.Design.Style` and form shape, the
  available top-level, support, and subpattern families, and the layout properties
  (`ArrangeMethod`, `ColumnsMode`, `HeightMode`/`WidthMode`) that drive responsive sizing.
- Visual Studio single-gateway foundation: a loopback-only MCP gateway proxies hosted tools,
  forwards the installed D365 SDK version, keeps the hosted API key in Windows Credential Manager,
  and adds a privacy-safe `workspace_get_context` tool.
- Session-start SDK version warnings. The index records the four-part D365 application version it was built from (read from Unified Developer Experience paths, or from the new `D365_APP_VERSION` for layouts that do not name it), and every session is told which version it is querying through the MCP `instructions`. A client declaring an older *build* over the `X-D365-Client-SDK-Version` header is warned that returned elements may not exist locally; an older *revision* of the same build is only a notice. Nothing is blocked. See [SDK version warnings](README.md#sdk-version-warnings).
- `acquire` command and scheduled acquisition worker: acquire source assets, build and validate an immutable artifact bundle, publish it, and promote it with retry-safe run IDs.
- `artifact` command for Azure Blob bundle status, publication, promotion, and rollback.
- A role-separated [user and administrator guide](docs/user-and-admin-guide.md), and expanded security knowledge on naming, grants, extensions, and non-admin testing.
- `MCP_LOG_LEVEL` filters the structured stderr log (`DEBUG` by default, or `INFO`, `WARN`, `ERROR`, `FATAL`, `SILENT`).
- Code quality tools, adapted from GitHub community projects (all MIT):
  - `check_xpp_best_practices`: heuristic X++ checks modelled on AppChecker's rule catalog.
  - `find_field_access`: read vs write uses of a table field, after TRUDUtils.
  - `index-bp` command and `get_bp_findings` tool: import and query `xppbp.exe` XML logs, as produced by d365fo.tools.
- `convert_security_customizations`: turns a Security configuration export into AOT security XML, after D365FOSecurityConverter.
- Table methods stored under `<SourceCode><Methods>` are now indexed. Run `index --force` to pick them up in an existing index.
- `llms-install.md` and `glama.json` so MCP directories and AI agents can install the server.
- The `xpp-developer`, `performance-reviewer` and `security-reviewer` agents use the new tools.

- Security model indexing: `AxSecurityRole`, `AxSecurityDuty`, `AxSecurityPrivilege` (plus
  role/duty extensions) and `AxMenuItemDisplay/Action/Output` are indexed. Privilege entry-point
  and data-entity grants go to a new `ax_security_grants` table. Role/duty/privilege/menu-item
  links are stored as cross-references. The index schema version is now `2`. Run `index` again
  (no `--force` needed) to pick up the new types.
- Security tools: `get_security_object`, `find_security_path`, `analyze_sod_conflicts` and
  `diff_roles`. `search_symbols`, `list_objects` and `get_element_xml` accept the new object types.
- Knowledge topic `20-security-model`.
- Data entity and agent-exposure tools: `check_entity_odata_readiness`, `create_data_entity`,
  `create_security_privilege`, `create_readonly_role_for_entities` and `create_odata_action`.
  Table indexes and entity keys are parsed on demand from the stored XML, so no re-index is needed.
- Knowledge topic `21-exposing-fno-to-agents`.
- `index-trace` command: imports Trace Parser (`AxTrace`) aggregates from SQL Server
  (`D365_TRACE_CONNECTION_STRING`) or a JSON file into the local index, one replaceable import
  per `--source`.
- Trace tools: `list_trace_sessions`, `find_n_plus_one`, `find_slow_sql`, `get_top_methods` and
  `search_trace`. Findings link methods to AOT objects and SQL tables to their indexes and table
  group. Default thresholds come from the FastTrack Trace Parser Agent (MIT).
- Knowledge topic `22-performance-antipatterns`.
- `analyze_batch_class`: reports a class's batch framework and inheritance, batch capability,
  `BatchRetryable` status, pack/unpack versioning and idempotency or set-based hints, together
  with KQL for its batch telemetry.
- `generate_kql_query`: KQL templates for F&O batch telemetry, X++ exceptions and slow SQL in
  Application Insights, and for Commerce store health in Log Analytics. Queries are generated,
  never executed. Adapted from the FastTrack FSCM Telemetry Samples (MIT).
- Knowledge topic `23-batch-and-telemetry`.
- `index-release-plans` command: imports Microsoft release plans for the F&O products (or
  `--all-products`) from releaseplans.microsoft.com, following every feed page, or from a saved
  JSON file. It is the only command that downloads from a public internet source.
- Release plan tools: `search_release_plans` (keywords, product, wave, status, details by plan ID)
  and `check_feature_impact` (maps a feature or AOT name fragments to indexed objects and to
  matching or referencing objects in the packages you name).
- Local agents in `agents/`: `xpp-developer`, `performance-reviewer`, `security-reviewer` and
  `release-planner`, as GitHub Copilot custom agents and Claude Code subagents generated from
  `agents/source/` by `npm run build:agents`. They use this server and the Microsoft Learn MCP
  server, and a test checks that every tool they name exists. Setup in `docs/local-agents.md`.
- `docs/responsible-ai-faq.md`: what the server reads, stores, sends and logs, who can access it,
  and the limits of its results.
- `docs/roadmap.md`: expansion roadmap drawn from Microsoft's Dynamics 365 FastTrack
  implementation assets, with a catalog of its AI ERP agents.
- `index-status` command: compares the local packages folder with the local index and reports
  added, changed and removed files per model. `--json` for tools.
- `index --packages-dir/--db-path`.
- `index-xref` signs in with Windows authentication (`Trusted_Connection=yes`) through the optional
  `msnodesqlv8` driver, which also reaches LocalDB.

- Hosted mode: `D365_ARTIFACT_STORE_PATH` makes `serve` validate the active local artifact bundle
  before listening, so the server runs read-only without a `PackagesLocalDirectory`.
- `MCP_API_KEYS`: named API keys (`name=key,...`) alongside the legacy `MCP_API_KEY`; requests log
  the key name only and a session is bound to the key that opened it.
- `ax_meta` build metadata (`built_at`, server version, raw-XML setting); `get_index_stats` reports
  it and `get_index_staleness` reports `mode: "snapshot"` on a server without source files.
- `MCP_HOST` to bind a single interface; graceful shutdown that closes sessions before exit.
- `Dockerfile`, `.dockerignore`, a `deploy.yml` workflow (OIDC → ACR → App Service), a CI job that
  builds and smoke-tests the image, and `docs/hosted-deployment.md` with Visual Studio / Claude Code /
  VS Code client configuration.

### Changed

- `MCP_LOG_LEVEL` defaults to `INFO` instead of `DEBUG`, and log metadata can no longer overwrite a
  line's `ts`, `level`, `scope` or `message`.
- `serve` logs and exits with code 1 on an unhandled exception or rejection, and on a shutdown that
  times out (it used to exit 0). Both paths close the database first.
- CI tests on Node 26 (the image's runtime) as well as Node 24, runs `npm audit` on runtime
  dependencies and scans the built image, failing on fixable high or critical findings.
- The runtime image no longer ships npm or corepack; nothing in it runs them, and their bundled
  dependencies carried fixable high-severity advisories.
- `list_objects` pages in a deterministic `type, name, id` order.
- Connections use a larger page cache, memory-mapped reads, in-memory temp tables and a busy timeout,
  and the index has an `ax_objects(package, type, name, id)` index.
- `create_table_extension` rejects fields that another indexed table extension already adds.
- `infra/main.bicep` no longer creates the deploy identity's GitHub federated credential and drops
  the `githubRepository` and `githubEnvironment` parameters, so no deployment names a GitHub owner or
  repository. Run `scripts/azure-github-trust.ps1` (or `azure-post-deploy.ps1 -Step GitHub`) to let
  the Deploy workflow sign in. A redeploy does not delete an existing credential; the trust script
  replaces it. A `-ParameterFile` that still sets those parameters must drop them.
- Bundles declare capability coverage from what the indexer actually reads
  (`src/indexer/capabilityCoverage.ts`): code, data model, forms, labels, extensions and security
  graphs are partial, and workflows, services, reporting and reports are partial (name-level for most
  of them; see docs/production-readiness.md). A capability whose source
  files failed to index is at most partial. The API, the `artifact` commands and the acquisition
  worker used to require all nine to be complete, which no real bundle could honestly claim; by
  default they now require the complete ones, which is none yet. Set
  `D365_ARTIFACT_REQUIRED_CAPABILITIES` to require more. `prepare-bundle` still refuses an index with
  no code, data model, label or security items. The worker's `policy` block is optional and
  defaults to the same checks the API applies.
- `azure-post-deploy.ps1`: `SetupWorker` no longer installs the PAC CLI and builds from
  `-Repository`; `FirstAcquisition` passes its script as a file (multi-line inline scripts break
  in `az.cmd`), waits for a terminal state and requires the verification to finish;
  `ResumeScheduler` deallocates the VM before enabling the schedule so an immediate run is not cut
  off; `Deploy` waits for the run it started.
- Upgraded glob to 13, fast-xml-parser to 5, ESLint to 10 and Vitest to 5, and moved the CI and deploy workflows to action versions that run on Node 24. `npm ci` no longer reports deprecated packages or audit findings.
- `D365_PACKAGES_DIR` is required only for indexing; HTTP transport and API keys are mandatory for
  `serve`.
- `getIndexStats().lastIndexed` now reports the recorded build time instead of the call time.
- `mssql` moved to `optionalDependencies`; the container image and `--omit=optional` installs leave
  it out and `index-xref` explains how to install it.
- Configuration parsing is a pure `loadConfig()` (`src/configLoader.ts`) with tests.
- Artifact bundle validation reports record checks that actually ran (SQLite integrity, index
  metadata, source provenance, capability inventory) with their details; a failed check stops the
  bundle from being built.
- `scripts/acquire-ude-assets.ps1` also verifies Content-MD5 when the blob reports one, redacts SAS
  values from AzCopy errors, and checks native exit codes explicitly under Windows PowerShell 5.1;
  `scripts/verify-windows-xpp.ps1` exits 1 when `pac tool xpp list` fails.
- Visual Studio extension: `.mcp.json` is rewritten only when our entry changes, under a
  cross-process lock and through an atomic replace, and `.bak` keeps the pre-extension file; an
  instance no longer overwrites another running instance's gateway entry; cancelling Configure
  Connection leaves the saved key and settings untouched; remote server URLs must use HTTPS; SDK
  folders sort by version and `AosService` is no longer sent as an SDK version.

### Removed

- The `digest_knowledge` MCP tool. Only the server owner adds knowledge, with `digest` in the
  repository, so no MCP client can change what other clients read.
- stdio transport and keyless local sessions. The server now exposes only authenticated Streamable
  HTTP, and `MCP_API_KEYS` (or `MCP_API_KEY`) is mandatory.
- Retired developer-built index distribution: `publish-index`, `pull-index`, `upload-index`,
  manifest download at server startup, direct upload routes, SAS/publish configuration, and the
  Visual Studio Index and Upload/freshness/update workflows. Production candidates are now expected
  to be built, validated and atomically promoted by private Azure automation.

- `docs/vs-addin-plan.md`: the extension that applies generated code was not pursued; the Visual
  Studio extension now handles connection setup and the loopback MCP gateway instead.

### Added (initial scaffold)

- Initial project scaffold: strict TypeScript configuration, ESLint flat config, and build pipeline.
- AOT metadata parsers and indexer covering tables, classes, enums, EDTs, forms, and labels, with all object types wired into the indexer.
- SQLite index with incremental passes (path + mtime based), `--force` full rebuild, stale-entry pruning, rename detection, and duplicate-name collision reporting.
- MCP metadata tools: `search_symbols`, `get_table_schema`, `get_class_hierarchy`, `get_method_signature`, `find_references`, `get_enum_values`, `get_edt_details`, `get_form_datasources`, `get_element_xml`, `list_objects`, `get_index_stats`.
- MCP label tools: `resolve_label`, `search_labels`.
- X++ generators grounded against the index with validation gates: `create_coc_extension`, `create_table_extension`, `create_class_extension`, `generate_xpp_class`, `create_runbase_batch`, `create_sys_operation`.
- Streamable HTTP transport for MCP clients.
- CLI with `serve`, `index`, `doctor`, and `setup` commands, including non-interactive setup flags.
- Packaging and documentation polish: comprehensive README, `files`/`keywords` metadata, CHANGELOG, and a GitHub Actions CI workflow running typecheck, lint, build, and tests (now on Node 24).

### Fixed

- The Deploy workflow tagged the image with an empty registry address (`/d365-fno-mcp-server:<sha>`)
  and failed to build it, because the deploy identity can push images but cannot read the registry
  resource that `az acr show` asks for. It now takes the login server from `az acr login
  --expose-token` and stops if it is still empty.
- The Deploy workflow would have restarted production while setting the new image on the staging
  slot: `az webapp config container set --slot staging` also rewrites production's app settings, so
  production would download its bundle again and answer 503 during the deployment. The workflow now
  patches the staging slot's site config directly, and the image rollback steps in
  `infra/README.md` do the same.
- The hosted API could not fit a full-size index on App Service: each running slot kept the
  downloaded bundle and a copy of its database (about 12 GB for the 5.9 GB index), and the
  production and staging slots share each instance's 15 GB host disk. Startup from Azure Blob now
  hard-links the database into `D365_INDEX_DB_PATH` and its free-space check asks for one copy; when
  a test link between the two paths fails (separate mounts) it copies as before, and a copy now
  checks its own room even when a local bundle is reused. The Deploy workflow starts `staging` if
  it is stopped and stops it at the end while production is healthy, so only production holds a
  copy between deployments. `infra/README.md` has the new manual rollback steps.
- `prepare-bundle` crashed with exit code 134 (JavaScript heap out of memory) on a full X++ SDK:
  the index pass's cleanup loaded every label row in every language into memory to find stale
  ones. SQLite now finds and deletes stale objects and labels itself, so memory no longer grows
  with the number of labels. The worker also gives `prepare-bundle` an 8 GB heap.
- The acquisition run spent hours on avoidable disk work at full SDK size:
  - Index databases use `synchronous = NORMAL`, so an index run no longer flushes the disk once per
    file (about 600,000 times on a full SDK).
  - Bundles leave out each label row's file path and its index, which only index runs use. Creating
    a bundle compacts a scratch copy once with `VACUUM INTO` instead of vacuuming twice in place. On a
    test index this was 2.4 times faster and the bundle 30% smaller.
  - `FirstAcquisition` no longer runs `artifact status --verify`, which downloaded the bundle again
    right after promote had downloaded and validated it.
- The acquisition worker's publish step revalidated the whole active bundle against the current
  policy (downloading it first for Azure), so every promotion after a server upgrade failed. Local
  and Azure promotion now read only the active bundle's manifest to check the candidate is newer.
- `get_task_guidance` matched a one-line request to an unrelated topic because a trailing period
  shifted the embedding score; clauses are now matched without trailing punctuation, and a request
  that does not split into clauses is reported as uncovered when no topic reaches the threshold.
- `get_task_guidance` rated a long spec "strong" when one short fragment matched a topic; strong
  coverage now also needs at least half of the request's parts covered.
- `azure-post-deploy.ps1 -Step SetupWorker` no longer fails with a 404 on the Node.js download:
  the VM script (Windows PowerShell 5.1) picks the Node 24 x64 installer from the release's
  `SHASUMS256.txt` and verifies its checksum, and npm warnings on stderr no longer stop the build.
- Concurrent knowledge-digest writes now reserve the shared numeric prefix atomically, preventing
  different article slugs from receiving the same sequence number.
- Label files are found where Visual Studio keeps them
  (`AxLabelFile/LabelResources/<language>/<LabelFile>.<language>.label.txt`); before, a real
  `PackagesLocalDirectory` indexed no labels. The language comes from the file name, and labels are
  stored under the id code references (`MyLabels:Greeting` for `@MyLabels:Greeting`, `SYS1` for a
  legacy `@SYS1`). The index schema version is now `3`; the next `index` run re-reads every label
  file once, and `index-status` reports an index built by an older schema as out of date.
- `resolve_label` prefers the `en-US` text when a label exists in several languages, and language
  filters match case-insensitively.
- An `index` run that stops before its search rebuild (a file deleted mid-scan, Ctrl-C) no longer
  leaves new objects out of `search_symbols` for good: the next run rebuilds the FTS tables. A file
  deleted during the scan is skipped instead of stopping the run.
- Files restored with an older modification time are re-indexed; `index` and `index-status` treat
  any different time as a change.
- A label two files declare no longer disappears when the file that owned the row stops declaring
  it.
- `index-status` reports an XRef import that was not uploaded, and an index built by an older schema.
- The server refuses an uploaded index built by an older schema (new `schema` check), and a hosted
  server warns when it downloads one.
- `upload-index --stop-on-stdin-close`: the Visual Studio extension's **Cancel** now aborts the
  server upload and deletes the staging copy instead of killing the CLI, which left the server
  refusing uploads for two hours.
- Visual Studio extension: CLI INFO logs are no longer shown as errors (and DEBUG lines are off);
  Check Index Freshness does not run while an index run holds the index; the CLI runs in a neutral
  folder so a project `.env` cannot fill in settings; moving the API key out of `.mcp.json` no
  longer leaves it in `.mcp.json.bak`; Test Connection handles an invalid saved URL and a timeout
  while closing its test session.
- `scripts/publish-index.ps1` never prunes the version `latest/manifest.json` points at, and only
  treats version-named folders as versions.
- `get_bp_findings` treats `%` and `_` in the moniker filter as literal text.
- `search_symbols` matches name prefixes (`Cust` finds `CustTable`), ranks exact names first and
  falls back to a substring match on the name.
- Object lookups by name are case-insensitive, as X++ names are; an exact spelling still wins.
- `search_labels` treats `%` and `_` in the query as literal text.
- A hosted server no longer fails to start when a large index takes longer than five minutes to
  download: the download timeout is now a two-minute stall timeout.
- `setup` refuses to overwrite an existing `.env` unless `--force` is given, and a replaced file is
  made owner-only again.
- Parser and indexer robustness issues, including interface declarations and enum implicit counter edge cases.
- Chain of Command wrappers now preserve the original method's access modifier and `static` flag.
- Generators fail closed on ungrounded Chain of Command and table extension input instead of emitting unverified code.
- Transport-level server leaks and unbounded concurrent sessions; session lifecycle is now pre-checked against the session cap.

### Security

- HTTP transport requires an API key of at least 32 characters on every request (`X-API-Key` or `Authorization: Bearer`), with `/health` as the only unauthenticated route.
- Rate limiting is keyed on client IP only, preventing bypass through credential rotation.
- Proxy trust is opt-in via `TRUST_PROXY_HOPS` (default `0`), so `X-Forwarded-For` cannot be spoofed to evade rate limiting by default.
- Concurrent session cap and idle-session timeout bound resource usage.
- Tools never read the source file an index names when the index was downloaded or uploaded, so a
  crafted index cannot make `get_element_xml` return server files such as the process environment.
- Decoding an uploaded or downloaded index stops at the declared size (compression bombs), the
  manifest SAS is only forwarded to a database on the manifest's own host, and only the key that
  started an upload may send its chunks or complete it.
- X++ best-practice checks, method extraction and security export parsing run in linear time on
  hostile input (a 500 KB method used to block the server for about a minute), `find_field_access`
  no longer loads every candidate's XML at once, and tool array inputs have upper bounds.
- Keys containing `change-me` are refused; `.env.example` no longer ships a usable placeholder key.
- CI's token is read-only, Dependabot is configured, and `SECURITY.md` explains how to report a
  vulnerability.
