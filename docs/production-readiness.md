# Production readiness and implementation evidence

Updated: 2026-11-05. The goal remains an operationally reliable, feature-complete, grounded
D365 FnO code-intelligence server. **The full goal is not yet verified or complete.**
The feature and performance scope remains [Phases 8–13](plan-performance-features-intelligence.md);
the completed changes below do not replace that scope.

## Verified in this checkout

Validation ran on macOS with Node 26.8.1. These are local results, not a claim that the remote
Linux/Windows CI, Azure deployment, container, or Visual Studio extension were tested in this run.

| Gate | Current evidence |
|---|---|
| Full validation | Most recent: `npm run check` on macOS, Node 24.22.1, with local port binding enabled (2026-11-05): typecheck, lint, build, knowledge headers (26 topics) and tests passed; 1,756 tests passed, 1 skipped, 72 test files passed and 1 skipped. Earlier runs: 1,234 passed, 1 skipped on 2026-10-30; 680 passed, 4 skipped on 2026-10-10; 683 passed, 1 skipped with the embedding model installed; 1,155 passed, 5 skipped on Linux, Node 24.22.0, on 2026-10-17 |
| Dependency audit | `npm ci`, `npm audit`, and `npm audit --omit=dev` on 2026-11-05: 0 vulnerabilities reported by each audit |
| Compiled protocol | `npm run check` includes the compiled-server tests in `tests/mcpIntegration.test.ts` (real child processes and SDK clients over HTTP, occupied-port startup failure, hosted-mode startup); they passed in this run |
| Knowledge headers | All 26 topic headers valid; topic vectors generated from the installed embedding model during the latest check |
| Startup failure | An occupied TCP port returns exit code 1 in both local and hosted modes, without logging successful listening/readiness |
| Metadata grounding | Differently cased names return table references, derived classes, method signatures, and compiler usage locations in local indexes, current read-only snapshots, and read-only snapshots lacking the new indexes |
| Security grounding | Role extensions, cycles, privileges, entry points, and segregation-of-duties rules retain their meaning across input/reference casing differences |
| Code review tools | Best-practice analysis resolves differently cased object names and returns the indexed name and actual findings |

The four skipped tests in the first run are one opt-in DynamicsXrefDB test and three tests that
require the embedding model. The model (all-MiniLM-L6-v2, archive SHA-256 matched the value pinned in
`src/cli/fetch-model-command.ts`) was then installed under the gitignored `models/` folder and
the three semantic tests ran and passed. That verifies the embedding path and cached topic vectors
work; it is not a representative relevance evaluation of guidance quality, which is still open. Earlier in this session, with port binding blocked by the sandbox, 11 tests
(appVersion, mcpIntegration, transport) failed with `listen EPERM`; they pass now that binding
is allowed, so they were environment failures, not code defects. Passing the remaining suite does not establish those capabilities against
their external dependencies.

## Changes implemented

- Startup now exposes an awaitable listener result. A bind failure closes the local index and
  propagates to the CLI's failure exit; hosted artifact activation starts only after a successful
  bind. Successful hosted startup still exposes liveness while the bundle is being prepared.
- A shared object-row lookup preserves exact-name precedence and provides a case-insensitive
  fallback without loading child collections. Best-practice analysis and privilege resolution
  reuse it.
- Structural references and compiler usage queries match names case-insensitively, retaining
  object-type, method, relationship-kind, and result-limit filters. Results retain stored names.
- Security traversal resolves known references to indexed names before comparing identities.
  Missing references remain visible. Mixed-case duty rules no longer hide SoD conflicts.
- Additive indexes support these case-insensitive lookup paths. The object-name index includes
  the original spelling as a final key so deterministic name ordering can use the selective
  lookup. Snapshot creation opens/migrates the source database before copying these indexes.
- `npm run check` is the shared local/CI gate. `npm run test:e2e` always builds first, preventing
  accidental verification of stale compiled code. CI now includes knowledge-header validation.

- "Did you mean" suggestions (`suggestObjectNames`/`notFoundMessage`, bounded to 200 scored
  candidates) on the metadata tools' not-found responses; other tools' messages are unchanged.
- Read tuning pragmas on all connections (64 MB cache, 256 MB mmap, in-memory temp store, 5 s
  busy timeout). Effect on latency has not been measured.
- `list_objects` pages in a deterministic `type, name, id` order.
- `get_element_xml` is capped by `maxChars` (default 100,000) and states when it truncates.
  `get_table_schema`, `get_form_datasources`, `get_data_entity_details`, `get_enum_values` and
  `get_query_datasources` cap each list at
  `maxItems` (default 1000, 10-10,000) and report clipped lists under `truncated`; output shape is
  unchanged when nothing is clipped. Source-read audit of the rest: label search tools take a `limit` (max 500); security tools
  return a capped list with the true total and `truncated`; traces and code-quality tools take
  limits. `telemetry`, `entities` and `knowledge` were only counted for limit-style code, not
  exercised with large inputs, so they remain unverified.

- A1 benchmark harness, `npm run bench` (`scripts/bench/`): generates a deterministic synthetic
  PackagesLocalDirectory from the parser fixtures (12 cross-referencing objects per unit, label
  files in five languages), then measures full index build, an incremental no-op run, one label file
  changed, one object file changed, the hosted snapshot (bundle) size, and p50/p95/p99 of the 12
  most-called tools through an in-process MCP client. Emits JSON; `scripts/bench/compare.mjs` fails
  on a >25% regression beyond a per-metric noise floor. CI (`bench` job) benchmarks each pull
  request's base and head on the same runner at 10,000 objects / 400,000 labels and keeps the JSON
  per commit as an artifact. At 50,000 objects / 2,000,000 labels on a 4-core cloud VM (Node 24,
  2026-12-11): full build 40 s, no-op 2.5 s, one label file 3.1 s, one object file 2.4 s; bundle
  338 MiB (working index 900 MiB); tool p50 under 1.2 ms except `search_labels` 187 ms (substring
  scan over every label row, no match), `find_field_access` 43 ms, `check_entity_odata_readiness`
  9.4 ms, `search_release_plans` 3.9 ms and `get_index_stats` 2.7 ms. Still open: the full-SDK
  nightly on the Azure acquisition runner and a concurrency measurement (both since addressed; see the 2026-12-17 entries).
  The older SQL-level probe moved to `npm run bench:lookups` (`scripts/bench/lookups.mjs`).
- Wave 2 read path and indexer, `npm run bench` at 50,000 objects / 2,000,000 labels, master `474e31f` against
  the Wave 2 branch on the same machine (Apple, 12 cores, 24 GB, Node 26, 2026-12-15): `search_labels` p50
  134.9 ms to 0.28 ms (trigram index, en-US), `get_index_stats` 1.64 ms to 0.03 ms (counts in `ax_meta`),
  `get_table_schema` 0.12 ms to 0.10 ms (statement cache); other tools within noise. Bundle 338.0 to 354.8 MiB
  (ceiling 700 MiB), working index 1,083 to 1,099 MiB (ceiling 1.6 GiB). Full build 10.9 s to 11.3 s, no-op
  0.89 s to 0.87 s, one label file 1.13 s to 1.24 s (trigram triggers), one object file 0.87 s both. Worker
  threads cut an objects-only 50,000-file build from 3.7 s to 2.7 s; a 2,000,000-label build stays about 7.2 s
  because label writes, not parsing, dominate it, so the full-corpus build barely moves. `scripts/bench/compare.mjs`
  now fails a full-size run over either ceiling. Incremental FTS (A4) stays out: the trigram rebuild after a full
  run is about 0.5 s.
- Wave 3, `npm run bench` at 50,000 objects / 2,000,000 labels, master `e145326` against the Wave 3 branch on the
  same machine (Apple, 12 cores, Node 26, 2026-12-15): `find_field_access` p50 26.5 ms to 17.6 ms (method source
  index), `search_code` p50 6.9 ms (new), `search_labels` 0.29 ms (unchanged, under 100 ms), other tools within
  noise. Bundle 354.8 to 363.1 MiB with `ax_method_source`, `ax_source_tri` and `ax_object_rank` (339.5 MiB with
  `D365_SNAPSHOT_DROP_RAW_XML=1`), working index 1,095 to 1,108 MiB; both ceilings hold. Full build 12.3 s to
  11.6 s, no-op 0.96 s to 0.91 s. The synthetic corpus has small methods: a real SDK's method source and its trigram
  index are a larger share of the bundle; measure before turning the XML drop on or off for a hosted profile.
- Real-shaped benchmark corpus (review QW2, 2026-12-17). The old corpus repeated the 0.6 KB parser fixtures, about
  eight times smaller than real metadata, so every size figure above understates a real install. Each unit of
  `scripts/bench/corpus.mjs` now holds the 12 probe objects plus the 70 real files of `tests/fixtures/real/fasttrack`,
  renamed per unit: 4.1 KB a file on average, real method bodies and property sets. `--profile <sdk-cost.json>` makes
  the corpus follow a real SDK's type mix, average file size (padding classes, tables and forms with real methods) and
  label volume and label row size; `node scripts/bench/compare.mjs --calibrate <sdk-cost.json> <bench.json>` then
  checks the corpus is within 25% of the SDK on average file size, label bytes per object byte, label row size, and
  index and bundle bytes per byte of source (object XML plus labels). `--scale sdk` runs
  300,000 objects. Measured on a 4-core cloud VM (Node 24, 2026-12-17; JSON in the project's `bench/` files):

  | Corpus | Full build | No-op | One label file | One object file | Bundle (XML dropped) | Working index |
  |---|---:|---:|---:|---:|---:|---:|
  | 50,000 objects / 2M labels | 43.5 s | 2.7 s | 4.0 s | 2.7 s | 741 MiB (549 MiB) | 1,312 MiB |
  | 300,000 objects / 2M labels | 191 s | 13.6 s | 16.7 s | 15.8 s | 3,131 MiB (1,976 MiB) | 3,804 MiB |

  At 300,000 objects the slowest tools are `find_field_access` (p50 51 ms), `search_code` (20 ms) and
  `check_entity_odata_readiness` (11 ms); every other measured tool is under 3 ms p50. These probes still time
  mostly the probe objects (see the hit-path entry below).

  The hard ceilings for the 50,000 / 2M run moved from 700 MiB bundle and 1.6 GiB working index (set on the small
  corpus) to 850 MiB and 1.5 GiB, about 15% above the new measurement. They guard against growth only. A full
  standard application makes a bundle of about 3 GB, more than the old 700 MiB figure assumed for the 4 GB P0v3
  hosted plan; whether that plan's disk and memory hold it is not measured here.
- Calibration against a real SDK (review step 2, 2026-12-17). `npm run bench:sdk -- --build` on the real UDE
  download 10.0.2790.105 (Mac mini M4 Pro, Node 26.13; `bench/sdk-cost-real-10.0.2790.105.json` and
  `bench/sdk-index-breakdown-real-10.0.2790.105.json` in the project files): 251,135 files in 174 packages, 191,061
  object files (1.9 GB) and 60,074 label files in 76 languages (3.15 GB, 26.5 million label rows, 119 B a row). Full
  build 518 s at 3.5 GiB peak memory, no-op 75 s, working index 16.2 GiB, bundle 7.7 GiB (285 s). Labels are 79% of
  the working index: about 275 B a row in `ax_labels` plus about 180 B in its `source_file` index.
  Since then a label row names its file by a number in `ax_label_sources` instead of carrying the path: on the
  five-language standard index that took the working index from 2.58 GB to 1.96 GB (measured 2026-12-26).

  The first calibration was off by 2x on index and bundle size. Two causes: the SDK side counted SSRS reports (1,058
  files, 28% of the object XML, indexed by name only), and the corpus sized labels from those bytes in rows half the
  real length, so it paid the per-row cost twice as often. Calibration now compares only the object types the corpus
  generates (30% of the SDK's object XML is left out and listed), the corpus takes its label rows and row size from
  the profile (`bench:sdk` now counts label rows), and index and bundle are compared per byte of source. A
  20,000-object corpus with `--profile`, against that SDK with all 76 languages and against a second build that
  indexed five (`D365_INDEX_LABEL_LANGUAGES=en-US,en-GB,de,nl,ar`: 83 s build, 4.5 GB working index, 3.8 GB bundle,
  1.8 million label rows):

  | Figure | SDK, 76 languages | Corpus | Difference | SDK, 5 languages | Corpus | Difference |
  |---|---:|---:|---:|---:|---:|---:|
  | Average object file bytes (generated types) | 7,313 | 6,856 | -6.2% | 7,313 | 6,856 | -6.2% |
  | Label file bytes per object byte | 2.37 | 2.37 | 0.0% | 0.16 | 0.16 | 0.0% |
  | Average label row bytes | 119 | 119 | 0.0% | 116 | 116 | 0.0% |
  | Working index bytes per source byte | 3.89 | 3.77 | -3.0% | 2.92 | 2.79 | -4.6% |
  | Bundle bytes per source byte | 1.85 | 2.20 | +18.8% | 2.49 | 2.44 | -2.1% |

  The no-profile corpus that CI runs keeps its shorter label rows (51 B) so its ceilings stay comparable; use
  `--profile` for any figure meant to stand for a real install. The real figures above, not the synthetic ones, are
  what a hosted plan has to hold: a 7.7 GiB bundle is ten times the 700 MiB the P0v3 hosted plan was sized
  for, and most of it is label rows in 76 languages.
- Hit-path probes and answer sizes (review QW2, 2026-12-17). Each probe now says whether it should find something
  (`expect`), and the run counts calls whose answer came back empty; a `hit` probe with an empty answer fails the run.
  Only `search_labels` (a text no label holds) is a deliberate miss: `search_symbols` (75 B) was a one-row hit all
  along, not a miss as the review thought. Five probes on the real-shaped objects were added (`search_symbols hit`,
  `search_labels hit` on vocabulary words, `get_table_schema real`, `find_security_path real`,
  `get_class_hierarchy real`), and every row reports answer bytes at p50, p95 and max (`tool.<probe>.bytes_p50`,
  information only). At 50,000 objects / 2M labels (same VM): every hit probe is under 0.6 ms p50 with answers of
  0.1 to 2.8 KB; `search_labels` hit 0.59 ms against 1.0 ms for the miss. The largest answers are `find_usages`
  (26 KB), `find_field_access` (13 KB) and `list_objects` (10 KB).
- Concurrency probe (review QW2, 2026-12-17, report-only). `npm run bench` now runs 8 and 32 in-process clients,
  each with its own McpServer over one shared read-only connection as the hosted server runs sessions, calling cheap
  tools (`get_table_schema`, `search_symbols`, `find_security_path`, `list_objects`) 50 times each: once alone, once
  with one client calling `find_field_access` in a loop. At 50,000 objects / 2M labels (same VM): with 8 clients the
  cheap p95 goes from 3.3 ms to 23 ms (6.9x) while the heavy tool runs; with 32 clients from 10.6 ms to 50 ms (4.7x).
  This is the stall the A6 finding below predicted, now measured: one heavy call holds up every other session's call,
  well over the 2x target set for moving heavy tools off the main thread (review R3). Metrics
  `concurrency.c<n>.*` are information only and never fail a run.
- `ax_objects(package, type, name, id)` index: package-filtered `list_objects` paging p50 fell
  from 0.54 ms to 0.047 ms at 20,000 objects (synthetic corpus).

- Real-metadata conformance (`tests/realCorpus.test.ts`, 2026-12-17): 77 Microsoft-authored AOT XML files and two
  label files from the MIT-licensed FastTrack Implementation Assets repository, copied unchanged into
  `tests/fixtures/real/fasttrack/` (source commit and license in its `NOTICE.md`). All 70 files of indexed types
  (14 types: classes, tables, forms, form and menu extensions, EDTs, enums, menu items, a data entity, privileges, a
  duty, a role and a role extension) index with no error, every class keeps the methods its XML declares, all 144
  labels load, and the read tools answer with what the files define (table fields, a form-to-role security path,
  form data sources, enum values, EDT, entity staging table, class hierarchy, `search_code`, `find_field_access`).
  It is three small models, not the standard application: views, maps, table extensions, queries and services
  are not in it, and scale is still measured only by the benchmark.
- B1 partial: `AxTableExtension` (added fields, indexes, `extends` xref to the base table),
  `AxView` (fields, query tables) and `AxMap` (fields, mapped tables) are scanned, parsed, stored
  and exposed to tools that accept an indexed type. `create_table_extension` now rejects fields
  that another indexed extension already adds. Verified with parser tests and an index-build
  integration test on synthetic XML; not yet validated against real Finance and Operations
  metadata. Form, EDT, enum (with added values), data entity and query extensions are indexed by
  name and `extends` link only; their added controls and properties are not parsed. Menu and menu
  item extensions are linked the same way.
- Services and service groups are parsed (class, external name, operations; service-to-class and
  group-to-service links that `analyze_impact` follows), tested on synthetic XML in the shape I
  expect from the AOT, not on real metadata. Name-level indexing (name, package, searchable via
  any tool accepting an indexed type; contents not parsed) of SSRS reports, menus, workflow types/approvals/tasks/
  automated tasks/categories, aggregate measurements/dimensions and KPIs. Their capabilities are
  now `partial` rather than `absent`, with notes stating that nothing inside them is parsed. Table/
  field grants, code permissions and security policies, macros and resources remain unindexed. Existing indexes need a rebuild to gain them.

- `analyze_impact`: bounded transitive dependents of an object over declared structural
  references (extensions, subclasses, data sources, EDT use), by depth, with cycle protection and
  an explicit `truncated` flag. Covered by unit tests on a synthetic graph. It reports declared
  references, not call sites, and does not yet weight or explain results (C-track ranking remains).

- `create_event_handler` generator: table data-event handlers (Inserting/Inserted/Updating/
  Updated/Deleting/Deleted) and pre/post handlers for indexed Class or Table methods, grounded
  against the index with canonical casing and method-existence checks. Output is unit-tested as
  text only; it has not been compiled with the Finance and Operations compiler. Field-level data
  events and the other planned generators remain.
- `create_form_event_handler`: form (Initialized/PostRun/Closing/Closed), data source
  (Initialized/Activated/Written/Writing/Deleted/Deleting) and control (Clicked/Modified) handlers,
  grounded on the indexed form, data source and control names. The event lists are deliberately
  limited to ones I am confident exist; output is unit-tested as text and not compiled.

- `search_symbols` `explain` option (default off, output unchanged): each hit states whether it
  matched exactly, by name prefix, by name substring, or on another indexed token, and why that
  places it where it is. This restates the existing ordering (exact name, then full-text rank); it
  adds no type weighting, popularity or package tiering of its own. Wave 3 (C2) adds an advisory `score` and `why`
  per hit from `ax_object_rank` (declared references, compiled usages, core package); the order is unchanged.

- Bench now includes labels. Synthetic, disk-backed, this machine: 20,000 objects / 100,000 label
  rows rebuild object FTS in 38 ms and label FTS in 97 ms; 100,000 objects / 500,000 label rows
  take 195 ms and 592 ms (about 1.2 microseconds per label row, roughly linear). A label full-text
  query is p95 0.73 ms at 100,000 rows. A full rebuild after a single label-file edit is therefore
  seconds, not minutes, at plausible sizes (extrapolated, not measured, for a multi-million-row
  install), so incremental FTS (A4) is lower priority than the plan assumed; measure on a real
  corpus before building it.

- `get_method_source`: returns one method's (or the class declaration's) X++ source from the
  stored element XML, case-insensitive, capped by `maxChars` with a truncation flag, and lists
  the available methods when the name is wrong. `traces.ts` already told callers to use this
  tool, which did not exist. It needs raw XML stored or readable source files; it does not
  index method bodies, so full-text search over source (B2) remains open.

- Query cancellation (A6) finding, Node 26.8.1: `node:sqlite` exposes no interrupt or progress
  handler (`DatabaseSync` has `function`, `aggregate`, `setAuthorizer`, `serialize`, ...; statements
  have no cancel). A running synchronous query therefore cannot be stopped in-process; the HTTP
  request timeout only replies 504. Real cancellation needs read queries moved to worker threads,
  each with its own read-only connection, that can be terminated on timeout. That is an
  architecture change to be built and load-tested with port binding available; it is not started.
  Built 2026-12-26 for the tools that read for seconds (`HEAVY_TOOLS` in `src/server/heavyLane.ts`): one worker
  thread with its own read-only connection, ended at the deadline. Measured there: `worker.terminate()` does not
  interrupt a running statement either, so the thread ends when the statement returns (0.4 to 1.1 s in the test),
  but the caller is answered on time and the main thread never waits.

- Worst-case synchronous scan cost, measured (synthetic, disk-backed, this machine, warm cache):
  a no-hit `LIKE '%q%'` over 3,000,000 label rows blocks the event loop for about 1.2 s; a no-hit
  `raw_xml LIKE` over 20,000 objects of about 25 KB each takes about 0.23 s. Given the A6 finding
  above and these bounds, moving every tool to terminable worker threads is a large rewrite of
  the tool layer (tools query the shared connection directly) for a bounded, second-scale stall,
  so it is deferred, not built. Revisit if a real corpus or concurrent load shows worse stalls;
  `search_labels` keeps its substring semantics (full-text matching is whole-token and would change
  results), so its description now states the scan cost and points to `search_labels_fts`.

- Container smoke test (CI `docker` job: build, empty-start behaviour, health, `mssql` omitted from
  the image) was not run: the Docker CLI is installed but its daemon socket
  (`~/.docker/run/docker.sock`) was not reachable from this sandbox, and `az bicep` could not
  initialise here. Both need to be run by the CI runner or by the user with Docker Desktop running.

Existing hosted snapshots remain read-only and are not migrated by the server. Rebuild and
republish a bundle to receive the new indexes. Older snapshots can answer the new queries using
their existing schema, but their case-insensitive lookups may be slower.

A targeted in-memory SQLite probe used 50,000 synthetic tables, 10 warmups, and 100 calls to
`getObjectHeader` for the last table with lowercase input. On this machine, p95 was 0.016 ms
with the new object index and 1.622 ms after dropping it. `EXPLAIN QUERY PLAN` confirmed a
name/type search with the index versus a type-only scan without it. This isolates one lookup;
it does not establish full-SDK, disk-backed, concurrent, or end-to-end tool latency.

## Remaining release evidence and work

| Requirement | What remains |
|---|---|
| Dependency security | The 2026-10-30 lockfile refresh resolved the current transitive advisories: `@azure/identity` 4.14.1 / `@azure/msal-node` 7.1.2 (GHSA-xcx6-jx8p-x3h5), `body-parser` 2.4.0 (GHSA-27r3-jxmh-p828), `@hono/node-server` 2.1.5 (GHSA-rmxm-3fg6-px4f), `fast-uri` 3.1.9 (GHSA-w74x-v6f9-j3xg, GHSA-xhq7-xmqj-769h, GHSA-wjr9-j795-jxcr, GHSA-333x-w4r6-6crp), `ip-address` 10.7.5 (GHSA-rxp7-6hxx-x8q5), and `qs` 6.17.1 (GHSA-6pq8-jhm2-2vcw). On 2026-11-05, `glob` moved to 14.0.3 (GHSA-3g3m-2fjr-6pw4) and an npm override pins `minimatch` to 11.0.4 for `glob`, ESLint and typescript-eslint (GHSA-g3hv-75wg-m249). Both full and production-only npm audits report 0 vulnerabilities. `tedious` is at 20.4.4 (GHSA-2mw9-3rwf-qwcg, 2026-12-15), which also keeps the earlier GHSA-hp3w-g68c-fv3c fix. CI keeps gating runtime dependencies on high/critical, and Dependabot covers new advisories. |
| Deployment | Run Linux/Windows Node 24 CI, container smoke tests, infrastructure checks, and staged hosted startup/rollback under the actual deployment identity. |
| Live integrations | Run the opt-in read-only DynamicsXrefDB contract against an authorized development database; validate generated X++ through the Finance Operations compiler. |
| Semantic guidance | Install the configured embedding model and run the three skipped semantic tests plus a representative relevance evaluation. Header validation alone is insufficient. |
| Performance | A1 harness is in place (`npm run bench`, CI `bench` job) with a real-shaped corpus, an SDK-scale run (`--scale sdk`), hit-path probes and a concurrency probe. Calibrated against the real 10.0.2790.105 SDK: with `--profile` the corpus is within 25% on all five figures. Real full SDK: 518 s build, 16.2 GiB working index, 7.7 GiB bundle, 79% of it label rows. Heavy tools run on a worker thread in `serve` since 2026-12-26 (`src/server/heavyLane.ts`): on the hosted one-core B1 server, cheap calls behind one heavy call went from a 9 to 11 s median (19 s worst) to 0.12 s (1.0 s worst); `npm run bench:stall` repeats the measurement. Remaining: heavy calls still wait for each other, and a dropped connection does not cancel a call. |
| Resource limits | Implement and verify A4/A5/A6/A7 incremental FTS, indexer throughput, query cancellation/workers, and bounded tool responses. |
| Metadata and source coverage | Complete B1/B2 extension/view/map/security-policy coverage and method-source indexing, including deployment bundle/capability evidence. |
| Features and intelligence | Complete the remaining generators, impact analysis/index diff, tool schemas/descriptions, explainable ranking, grounded hotspot fixes, privilege recommendations, and gated semantic object search in Tracks B/C. |

Next implementation priority: the cleanup in section 4 of [architecture.md](architecture.md). Full-SDK performance targets and
feature coverage must be proven before declaring their roadmap phases complete.

## Reproduce the local gates

```bash
npm ci
npm run check

# Focused protocol/deployment regression run, including its build:
npm run test:e2e
```

The HTTP tests need permission to bind local sockets. The test suite's write-enabled cases use
isolated temporary fixture workspaces; the server's normal write-tools setting remains disabled.
