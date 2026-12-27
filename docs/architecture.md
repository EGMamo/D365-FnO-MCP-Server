# Architecture, recommendations and cleanup plan

Section 1 and the decisions in section 2 are current at `master` `dff8b4c` (2026-12-17): 142 source files (about
36,600 lines), 110 test files (about 33,000 lines), 2,355 passing tests. The findings in section 2 and sections 3
and 4 were measured at `239ecca` (2026-11-10), after the two-package split, server-side keys and the deploy
walkthrough; their line counts are from then unless a newer one is given.

## 1. The architecture

### 1.1 Who runs what

| Role | Installs | Runs | Holds |
| --- | --- | --- | --- |
| **Developer** | `d365-fno-mcp-client` (command `d365-fno-mcp`) | `setup`, `gateway`, `doctor` | A developer key (hosted mode only), the custom models |
| **Operator** | `d365-fno-mcp-server` (a clone of the repository for deploying) | `setup --deploy`, `keys`, `artifact`, `serve` | The admin key, Azure access |
| **Azure** | The Docker image and the worker VM | `serve` (App Service), `acquire` and `prepare-bundle` (worker) | Managed identities, the bundles, the key registry |

Two rules shape everything else:

1. **The local index (the developer's custom index) only ever covers custom code.** The standard application is indexed by the worker VM, from
   Dataverse. An optional *standard local index* (decided 2026-12-17, not built yet) indexes the standard SDK that
   UDE downloads to the developer machine into the same bundle format; it reads only the reference packages, never
   the custom metadata folder, so custom code still never leaves the machine and never mixes into it.
2. **Developers cannot create keys.** Keys are made on the server with the admin key.

### 1.2 Runtime picture

```mermaid
flowchart LR
  subgraph DEV["Developer machine"]
    AGENT["AI agent<br/>(Copilot, Claude Code)"]
    GW["gateway<br/>127.0.0.1:3101"]
    CIDX[("custom index<br/>SQLite")]
    CODE["custom models<br/>(XML)"]
    AGENT -- "MCP + bearer token" --> GW
    GW --> CIDX
    CODE -- "indexed by the gateway,<br/>re-read on change" --> CIDX
  end

  subgraph AZ["Azure"]
    API["serve<br/>(App Service, container)"]
    REG[("key registry<br/>d365-keys/key-registry.json")]
    ART[("bundles<br/>d365-artifacts")]
    WORKER["worker VM<br/>acquire, prepare-bundle"]
    KV["Key Vault<br/>(smoke key, worker secret)"]
    DV["Dataverse<br/>(F&O sources)"]
    API -- "reads and writes, every 5 s" --> REG
    API -- "reads the active bundle at start" --> ART
    WORKER -- "publishes and promotes" --> ART
    DV --> WORKER
    KV --> API
    KV --> WORKER
  end

  GW -- "hosted mode only:<br/>HTTPS + developer key" --> API
  OP["Operator"] -- "/admin or keys,<br/>admin key" --> API
```

- **Local mode**: the right-hand side does not exist. The gateway answers from the custom index alone, offers only
  the tools it can answer, and says so when asked about a standard object.
- **Hosted mode**: merge tools ask both sides and tag rows `local` or `hosted`; custom code never leaves the machine
  (names with a private prefix are not even sent as arguments).

### 1.3 Source layout

| Folder | Lines | Responsibility | In the developer package |
| --- | ---: | --- | --- |
| `src/indexer` | 13,462 | SQLite schema and queries, XML parser, scanner, index build, bundles, Azure Blob store, acquisition worker | Parser, scanner, build and DB only |
| `src/tools` | 5,887 | The MCP tools (metadata, labels, security, entities, generators, code quality, traces, docs, telemetry, writers) | The ones the gateway answers locally |
| `src/cli` | 4,014 | `setup`, `doctor`, `deploy`, `keys`, the worker and import commands, prompt and `.env` helpers | `setup`, `doctor`, checks, prompt |
| `src/gateway` | 5,066 | Config, local and layered index, router, merge strategies, hosted connection | All of it |
| `src/server` | 2,380 | HTTP transport, key registry and admin routes, status, start-up, artifact start-up | Transport, `apiKeys`, status only |
| `src/knowledge` | 1,523 | Knowledge-base filter (embedding model), digest | No |
| `src/workspace`, `src/xpp`, `src/security`, `src/validation`, `src/utils` | 3,597 | Visual Studio workspace discovery, X++ scanner and best practices, security model, grounding, logger | Yes |

Entry points: `src/index.ts` (operator, every command) and `src/clientIndex.ts` (developer, five commands).
`tests/packageBoundary.test.ts` fails the build when the developer entry reaches server start-up, the key registry,
`keys`, `deploy`, the worker commands, the knowledge filter, the artifact stores or an `@azure/*` package.

### 1.4 Request path on the server

Host allowlist → per-IP rate limit → `/admin` (own body parser, admin key) → JSON parser → `/health`, `/live` →
API-key auth (fixed keys, then registry digests) → `/status` and version header → readiness gate → JSON-RPC check →
timeout → `/mcp` sessions. A session is bound to the key that opened it and is closed when that key leaves the
registry.

### 1.5 Data and secrets

| Thing | Where | Who can change it |
| --- | --- | --- |
| Standard index (bundle) | `d365-artifacts` blob container; staged on the API's local disk | Worker identity only |
| Developer and admin keys | SHA-256 digests in `d365-keys/key-registry.json` | API identity, and the operator for `reset-admin` |
| Deploy smoke key, worker client secret | Key Vault | Operator |
| Custom index, gateway token | `./.d365/` on the developer machine, owner-only | The developer |
| Developer key | `.env` (0600) or a key file | The developer |

## 2. Findings and decisions

These are gaps the two-package change opened, not style points. Each has a written decision; 2.1 has a
separate one for each of its five features; the work each decision implies is listed in section 4, step 4.

### 2.1 Five optional data features have no home any more (high)

`index-xref`, `index-trace`, `index-bp`, `index-docs` and `index-release-plans` write into a "local index"
(`D365_INDEX_DB_PATH`). After rule 1 a developer has no such index, and hosted bundles carry none of this data
(`docs/hosted-deployment.md` says bundles have no XRef usages because the worker has no SQL Server). So the tools
that read it, `find_usages`, the trace tools, `get_bp_findings`, `search_docs`, `get_doc_page` and the release-plan
tools, can no longer be given data by any supported path. Their code (about 2,300 lines in `src/indexer` and
`src/tools`, plus five commands) is reachable but empty-handed.

Decide per feature, one of:

- **Move it to the worker**: the worker runs the import as a build step and the bundle carries the data. Natural
  for docs and release plans (public sources), possible for XRef if the worker restores the cross-reference
  database, wrong for traces (they hold user names and SQL text and belong to one team).
- **Move it to the gateway**: the import writes into the custom index on the developer machine. Natural for
  `index-bp` (a developer's own compiler logs) and for traces.
- **Remove it**.

Recommendation at the time: docs and release plans → worker; best-practice logs and traces → gateway (custom
index); XRef → worker only if the SQL restore is acceptable there, otherwise remove `find_usages`'s compiler-data
path and keep the metadata-based references.

**Decision (2026-12-17), per feature.** Each of the five has its own special case, so each was decided on its own.
The team works in Visual Studio 2026, which supports skills, so features that move to skills leave no thin server
tools behind. Until each change lands, the tools and commands stay as they are.

| Feature | Decision |
| --- | --- |
| `index-xref` (`find_usages`) | **Keep (2026-12-17)**: `find_usages` depends on it. Standard references go into the hosted bundle: the worker restores the UDE `DYNAMICSXREFDB.bak` and imports it, and it holds standard code only, never custom code. Custom references stay on the developer machine: the gateway imports the custom slice of the developer's `DynamicsXrefDB` into the custom index (`src/gateway/xrefImport.ts`, exists). The worker step is new and changes the boundary in `docs/hosted-deployment.md` (no SQL Server on the worker today); the container refresh does this with `azure-refresh-bundle.ps1 -StandardUsages On` (a SQL Server beside the worker for the run, `prepare-bundle --import-xref`), and the standard local index runs the same import today (README, "The standard application's references"), and the storage was made compact for it |
| `index-trace` (trace tools) | **Ship as a skill (2026-12-17)**: the skill runs the existing trace SQL against the developer's own local `AxTrace` database; traces never leave the machine. The five trace tools and `index-trace` leave the server. **Done**: `agents/skills/d365-trace-analysis` |
| `index-bp` (`get_bp_findings`) | **Ship as a skill (2026-12-17)**: a script reads the compiler's `Dynamics.AX.<Model>.xppbp.xml` files from the developer's build output. `get_bp_findings` and `index-bp` leave the server. **Done**: `agents/skills/d365-bp-findings` |
| `index-docs` (`search_docs`, `get_doc_page`) | **Remove (2026-12-17)**: Microsoft's public Learn MCP server replaces the crawler and the local copy. `index-docs`, `search_docs`, `get_doc_page` and their tables go. **Done** |
| `index-release-plans` (release-plan tools) | **Ship as a hybrid skill (2026-12-17)**: the skill reads the release plans on Learn and calls the server's search tools to map a feature to indexed objects and customizations. `index-release-plans`, `search_release_plans` and `check_feature_impact` leave the server. **Done**: `agents/skills/d365-release-impact`. Microsoft stopped publishing release plans on Learn in September 2026, so the skill reads the What's new and deprecation pages on Learn and the public roadmap instead |

### 2.2 `serve` still has a "local server" personality (medium)

`serve` without an artifact source opens `D365_INDEX_DB_PATH` directly and prints a client entry; `doctor` still
runs `packages-dir`, `db-*` checks; `index-status` compares an index with `D365_PACKAGES_DIR`; `configLoader`
still reads `D365_PACKAGES_DIR`. None of these has a supported way to get an index now. Either make `serve`
bundle-only (fail without `D365_ARTIFACT_STORE_PATH` or `D365_ARTIFACT_SOURCE=azure-blob`, keep a documented
test-only escape), or state plainly that a self-hosted Docker server with a mounted bundle store is supported and
trim the rest. The second is less work and keeps the Docker smoke test honest.

**Decision (2026-12-17): `serve` runs from a bundle store only, and the direct database path is deleted.**
Supported sources are Azure Blob and a mounted store folder (a self-hosted container, or the bundle the standard
local index writes). Remove opening `D365_INDEX_DB_PATH` directly, `index-status`, the `packages-dir` and `db-*`
checks in `doctor`, `checkPackagesDir`, `D365_PACKAGES_DIR` and `printServeClientEntry`. The Docker smoke test and
the integration tests that use the direct path move to a small bundle store fixture in the same PR. **Done.** The write
tools stay, off by default, for a server you run from a mounted store (decided 2026-12-21); Azure Blob mode refuses them.

### 2.3 `D365_GATEWAY_STANDARD_INDEX_DB_PATH` contradicts rule 1 (medium)

It lays a standard index file under the custom one on the developer machine. Nothing builds such a file for a
developer any more; the only source is a bundle's database copied by hand. Either remove the setting and
`src/gateway/layeredIndex.ts` (148 lines, plus the layered paths in `router.ts`, `server.ts`, `localTools.ts`), or
make it a supported feature ("download the active bundle's database with your developer key"). Removing it is
consistent with what was asked.

**Decision (2026-12-17): keep it and make it supported.** It becomes the input for the optional standard local
index, which builds the file on the developer machine from the UDE SDK; a copy of the hosted bundle's database
still works. `src/gateway/layeredIndex.ts` (now 243 lines) and the layered paths stay. Rule 1 is amended above
rather than reversed: the custom index and the standard index stay separate files.

### 2.4 The deploy walkthrough is unproven end to end (high, before anyone relies on it)

Verified: the questions, the exact script arguments, failure handling, and the blob key registry against real
Azure. Not verified: a full run, the App Service managed identity writing `d365-keys`, and the `-SmokeKeyOnly`
change in `azure-post-deploy.ps1` (PowerShell was not available). Run it once on a throwaway environment before
calling it done.

**Decision (2026-12-17): unchanged, and blocked.** Azure hosting stays the primary path, so the full run is still
required, but it waits for an active Azure subscription. Until then the walkthrough is documented as unproven.

## 3. Recommendations

### Security

1. **Bind the admin API to a network rule as well as the key.** `allowedIngressCidrs` already exists in the
   template; document that `/admin` should be reachable from operator addresses only, or add
   `MCP_ADMIN_ALLOWED_CIDRS`.
2. **Lock out repeated wrong admin keys.** The limit is 20 requests a minute per address, which is fine against
   guessing a 256-bit key but gives no signal. Add an alert on the `Key administration refused` log line
   (the `authFailureThreshold` alert rule can cover it).
3. **Give developer keys an optional expiry** (`expiresAt` in the registry). Today a key lives until someone
   remembers to revoke it.
4. **Record last use per key** (a date, in memory, flushed rarely) so `keys list` shows which keys are dead.
5. **Rotate the smoke key into the registry** and drop `MCP_API_KEYS` from the template, so there is one key
   system in Azure, not two.
6. **Keep `apt-get upgrade` out of the final image long term**: pin the base image by digest and let Dependabot
   bump it, so image contents are reproducible and the scan result is tied to a known base.

### Reliability and operations

7. **Blob lifecycle for the registry**: confirm the storage lifecycle rules do not age out `key-registry.json`
   versions in a way that matters, and turn on soft delete for the `d365-keys` container.
8. **Health of the registry in `/status`**: it reports `loadedAt`; add `stale: true` when the last re-read failed,
   so an operator sees a replica running on old keys.
9. **Resume for the walkthrough**: it prints the script command to resume from. Store the answers in
   `.d365/deploy-answers.json` (no secrets are in them) so `setup --deploy --resume` can continue at the failed step.
10. **Publish the two packages** from a release workflow, with `npm pack` provenance; until then `npx` in the
    printed commands does not work for anyone.

### Code structure

11. **Split the three largest files**: `indexer/db.ts` (1,453 lines: schema, upserts, queries, labels, xref),
    `gateway/server.ts` (766: catalog, runtime, two server factories, launch) and `cli/doctor.ts` (647: serve
    checks and gateway checks). At `dff8b4c` they are 1,791, 887 and 679 lines. Split by responsibility, not by size.
12. **One home for CLI messages that tests assert.** Exact sentences live in `setup.ts`, `router.ts`,
    `adminRoutes.ts`, `httpTransport.ts` and `index.ts`; a `messages.ts` per area keeps wording changes to one place.
13. **Add `npm run build:client` to CI** as its own step. The boundary and pack tests cover it today, but a
    build step makes a broken developer build fail fast and obviously.
14. **Adopt `knip`** in `npm run check`, so unused exports cannot build up again. Done: `npm run lint:exports`.
15. **Run CI on Windows for Node 24 too**; the Windows-only failures in the last PR were all in tests, which
    means Windows behaviour is only as good as that one job.

### Documentation

16. README still describes the removed model in places: the feature list names `index` and "the local index",
    the configuration table says `D365_PACKAGES_DIR` is "required by `index`", the optional-data sections show
    `--db-path ./d365_index.db`, and the troubleshooting table has an `index` row. `.env.example` still has
    `D365_PACKAGES_DIR`. Rewrite these with the step 4 PRs for sections 2.1 and 2.2.
17. Keep `docs/architecture.md` (this file) as the one place that states the two rules; link it from README and
    `AGENTS.md`.

## 4. Cleanup plan

Measured with the TypeScript language service over `src/` and `tests/` (references to each exported name).

### Step 1: delete what nothing uses (safe, no behaviour change) — done

| Item | Where | Why it is dead |
| --- | --- | --- |
| `upsertEnumValues`, `upsertDataSources`, `upsertFormControls` | `src/indexer/db.ts:414, 434, 453` | No reference in source or tests; the batched writer replaced them |
| `getLabelSource`, `updateLabelSourceMtime`, `countLabelsFromSource` | `src/indexer/db.ts:533, 539, 556` | No reference |
| `deleteXrefsFrom` | `src/indexer/db.ts:653` | No reference |
| `ObjectType` type | `src/validation/grounding.ts:53` | No reference |
| `createProgressLine` and its tests | `src/cli/index-command.ts:63`, `tests/indexProgress.test.ts` | Only the removed `index` command drew it |
| `firstProblem` | `src/cli/checks.ts:15` | Only the removed local setup used it |
| `d365_index.db`, `-shm`, `-wal` in the repository root | untracked, 17 MB | A full local index, which is no longer a thing |
| `.claude/worktrees/` | empty | Left from earlier agent runs |

### Step 2: stop exporting what only its own file uses — done (88 exports)

267 exports are used only inside their own file, 90 of them values (the rest are types that describe a public
shape, which is fine). Remove `export` from the values that no test needs: for example `canonicalFieldType`
(`parser.ts`), `XREF_TABLES`, `DEFAULT_ODBC_DRIVER` (`xrefSql.ts`), `decodeEntities`, `htmlTitle`, `isNoIndex`,
`normalizeIncludes`, `defaultScope` (`docs.ts`), `labelIdCandidates`, `suggestObjectNames` (`db.ts`),
`gatewayConfiguredIn` (`doctor.ts`), `cleanPathAnswer`, `OPERATOR_BIN` (`setup.ts`), `SELECT_KEYWORDS`
(`xpp/scanner.ts`), `declaredTypes` (`fieldAccess.ts`). `runClient` stays exported on purpose: it is the developer entry's
importable function. A rescan after step 1 found no test that imports any of the others.

### Step 3: test-only exports, decide each — done

- **Second write path**: `upsertObject`, `upsertFields`, `upsertProperties`, `upsertMethods`, `upsertLabels` left
  `db.ts`. Tests seed through `tests/helpers/seedRows.ts`, which uses the index run's own batched writer.
- **Leftovers, deleted**: the local `rollbackArtifactBundle` and `clearArtifactRollbackHold` (`artifact rollback` and
  `artifact clear-rollback` use the Azure store's own), the synchronous bundle activation, `readKnowledgeEntry`,
  `isMiss`, `textResult` and `containsPrivatePayload` (`gateway/merge.ts`), `jsonResult` (`tools/result.ts`),
  `xrefPageQuery`, `parseAxTableRelations`, and re-exports nobody imported.
- **Kept for tests**, tagged `@internal`: `LAYERED_TABLES`, `cachedStatementCount`, `resetRuntimeTuning`.

### Step 4: act on the section 2 decisions (behaviour changes)

| Decision | Work |
| --- | --- |
| 2.1 XRef: keep, standard in the bundle, custom local | Worker: restore `DYNAMICSXREFDB.bak` and run the standard XRef import into the bundle; update `docs/hosted-deployment.md` and the README XRef section. Gateway import of custom references already exists |
| 2.1 docs: remove | Remove `index-docs`, `search_docs`, `get_doc_page`, `src/tools/docs.ts`, `src/indexer/docs.ts`, their tables, tests and README section; point to the Learn MCP server. **Done** |
| 2.1 release plans, BP logs, traces: skills | Build each skill (release plans hybrid with the server's search tools; BP logs from `xppbp.xml`; traces against the local `AxTrace`), then remove its command, tools, tables, tests and README section in the same PR |
| 2.2: `serve` from a bundle store only | Remove the direct `D365_INDEX_DB_PATH` mode of `serve`, `index-status` (command, `indexStatus.ts`), the `packages-dir` and `db-*` checks in `doctor`, `checkPackagesDir`, `D365_PACKAGES_DIR` in `configLoader` and `.env.example`, `printServeClientEntry`; move the Docker smoke and integration tests to a bundle store fixture. **Done** |
| 2.3: keep the standard index file | Nothing removed; the standard local index produces the file |
| Always | The `index` entry in the help text and its refusal message after one release; the removed-flag refusals in `setup` after one release |

### Order and safety

1. Step 1 and step 2 in one PR: no behaviour change, the suite must stay green untouched except for the deleted
   tests.
2. Step 3 in a second PR.
3. Step 4 lands as one PR per decision, each with its README rewrite.
4. The unused-export check (`npm run lint:exports`, part of `npm run check`) is in: it fails on an export only tests use.
