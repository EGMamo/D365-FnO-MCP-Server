# D365 FnO MCP Server — Agent & Repo Guide

This repository is a **Model Context Protocol (MCP) server** that gives AI coding assistants
first-class, *grounded* access to a Microsoft Dynamics 365 Finance & Operations (D365 FnO)
codebase by indexing `PackagesLocalDirectory` AOT XML into a local SQLite database.

This file is intentionally **provider-agnostic**. It is meant to be usable by Codex, Claude,
Copilot, Gemini, Cursor, and any other LLM-based coding tool.

## What this repo does

- Builds an incremental SQLite index from D365 FnO AOT XML.
- Exposes MCP tools (over **Streamable HTTP**) to query that index.
- Optionally imports extra datasets (XRef, Trace Parser, BP logs, Microsoft release plans).
- Can run in "local" mode (developer-built index) or "hosted" mode (read-only artifact bundle).
- Can run a local hybrid gateway (`gateway`) in front of a hosted server: it indexes only the
  developer's custom models into a separate local SQLite file and merges that with the hosted
  index. The contents of custom code never leave the machine.

**Important:** This project does **not** connect to a live D365 environment. It is a code
intelligence server. Generated KQL is produced as text; it is not executed.

## Quick start (developer)

```bash
npm install
npm run build

# interactive .env creation
npm run start -- setup

# validates config + DB access
npm run start -- doctor

# The standard index comes from a validated hosted bundle built by the Azure worker.
# See docs/hosted-deployment.md and docs/hybrid-gateway.md#standard-index.

# runs the MCP server (Streamable HTTP)
npm run start -- serve

# or, on a developer machine that uses a hosted server: the hybrid gateway
# (needs D365_HOSTED_MCP_URL, a hosted API key and D365_CUSTOM_METADATA_DIR; docs/hybrid-gateway.md)
npm run gateway        # node dist/src/index.js gateway
```

If you are an agent setting this up *for a user*, start with `llms-install.md`.

## Repo map

- `src/` — TypeScript source
  - `src/index.ts` — CLI entry point (`serve`, `gateway`, `index`, `doctor`, `setup`, etc.)
  - `src/server/` — MCP server startup, HTTP transport, API key auth, hosted artifact startup
  - `src/indexer/` — scanning/parsing AOT XML, DB schema, bundle building/imports
  - `src/tools/` — MCP tool handlers (metadata, labels, security, traces, generators, etc.)
  - `src/validation/` — grounding/resolution and input validation helpers
  - `src/gateway/` — the hybrid gateway (`gateway` command)
    - `config.ts` — zod-validated gateway settings, token file; `types.ts` — shared contracts
    - `localIndex.ts` — custom-model SQLite index with file watcher + TTL refresh
    - `layeredIndex.ts` — read-only union views of an optional standard index with the custom one on top
    - `localTools.ts` — captures the read-only tool handlers against the local database
    - `upstream.ts` — MCP client session to the hosted server
    - `router.ts` — route name lists (local-only, owner-routed, merged) and `executeToolCall`
    - `merge.ts`, `strategies/` — result tagging, dedupe, ranking and the per-tool merges
    - `server.ts` — per-session low-level MCP `Server`, startup, client entry printing
  - `src/workspace/` — Visual Studio workspace discovery + safe offline writes
- `tests/` — `vitest` test suite
- `docs/` — operator + user docs (hosted deployment, VS extension, local agents, etc.)
- `agents/` — **source-of-truth agent definitions**
  - Edit `agents/source/*` only; generated agent files live in `agents/github-copilot/*` and
    `agents/claude-code/*`.
- `infra/` — Azure infrastructure (Bicep) for hosted deployments

## Conventions (for contributors and agents)

- Validate tool inputs + environment with `zod`.
- Prefer named exports.
- Keep MCP tool handlers thin; put shared DB queries/index logic in `src/indexer/`.
- Every tool passes annotations at registration, right before the handler: `READ_ONLY_TOOL` from
  `src/tools/annotations.ts` for a read-only tool, an explicit literal with all four hints otherwise.
  `tests/toolAnnotations.test.ts` fails when a registration lacks them. The hybrid gateway lists every
  local tool as read-only (`asTool` in `src/gateway/server.ts`), so a tool that is not read-only must
  not be registered in `src/gateway/localTools.ts`.
- Do not invent AOT object names: always resolve against the index and report what was
  unresolved.
- Write tools are **off by default**; do not enable `D365_ENABLE_WRITE_TOOLS=1` unless explicitly
  requested.
- Gateway code (`src/gateway/`) must **never import `src/config.ts`** (or `src/server/start.ts`):
  they validate the server's environment eagerly and exit the process. Use `src/gateway/config.ts`.
- **Custom code must not be forwarded upstream.** The gateway may send the hosted server only the
  caller's original tool arguments, never anything read from the local index or from custom files.
  A new gateway route goes through `router.ts` (so the private-prefix check applies), is added to the
  route name lists and the routing table in `docs/hybrid-gateway.md`, and gets a test.

## Build / lint / tests

```bash
npm run typecheck
npm run lint
npm test
```

A change to any read-only tool's output fails `tests/goldenMaster.test.ts`. If the change is intended, run
`npm run test:golden:update` and commit the rewritten `tests/__golden__/*.json` with it.

A tool added, removed or renamed, or an input key changed, fails `tests/toolSurfaceSnapshot.test.ts` (and the
gateway's `KNOWN_HOSTED_TOOL_NAMES` in `src/gateway/surface.ts` must list it). If the change is intended, run
`npm run test:surface:update` and commit `tests/__surface__/*.json` and the regenerated `evals/tool-selection/*.json`
with it. Tool descriptions say what the tool returns, when to use it, which sibling to pick instead and what to call
first, and the full profile stays within 4,800 description tokens. A core tool whose description points at a tool
`core` leaves out gets a core wording in `CORE_DESCRIPTION_EDITS` (`src/tools/profiles.ts`).

Read path rules:

- Prepare SQL with `prepareCached(db, sql)` from `src/indexer/db.ts` (a bounded per-connection cache; never a
  module-wide statement map). Do not `.iterate()` a cached statement; use `db.prepare` for that.
- Build JSON tool results with `jsonText` / `jsonResult` from `src/tools/result.ts` (one serialization, compact by
  default, read back by the knowledge filter without a parse). Every server tool is capped by
  `D365_MAX_RESULT_BYTES`.
- New performance settings go in `src/runtimeTuning.ts` (zod), not `config.ts`, so the indexer and gateway read them.
- Optional data (trigram tables, counts, method source, object ranks) is gated by an `ax_meta` marker plus a check
  of the connection's own `main` schema, with the old query as the fallback. Do not bump `INDEX_SCHEMA_VERSION` or
  add artifact-contract members for additive data. A new table a forward tool reads goes into `LAYERS`
  (`src/gateway/layeredIndex.ts`) with `optional: true`, as a `CHILD` when it has an `object_id`.
- Read X++ method source through `src/indexer/methodSource.ts` (`storedPlainMethods`, `storedOwnedMethods`,
  `methodsWithSource`), not by parsing `raw_xml`: a hosted bundle may leave the XML out.
- Never build a duty, role or object name into the code: resolve against the index (see the SoD presets in
  `src/security/sodPresets.ts` and the glossary) and report what does not resolve.

If you change agent definitions under `agents/source/`, regenerate them:

```bash
npm run build:agents
```

## Key docs

- `README.md` — full feature list + configuration table
- `docs/README.md` — documentation index by role
- `docs/technical-reference.md` — components, data model, HTTP and MCP surface, security model, extending
- `docs/deployment-guide.md` — every deployment topology, CI/CD, release, rollback
- `docs/operations-runbook.md` — alerts, incident procedures, key and index operations
- `CONTRIBUTING.md` — development workflow, rules, tests, pull requests, releases
- `llms-install.md` — step-by-step install instructions written for agents
- `docs/user-and-admin-guide.md` — user + operator workflows
- `docs/hosted-deployment.md` — hosted-mode and artifact bundle model
- `docs/local-agents.md` — how to install/use the repo's prebuilt agents
- `docs/hybrid-gateway.md` — the hybrid gateway: setup, routing table, privacy, failure modes

