---
name: verify-d365-fno
description: Drive the D365 FnO MCP Server the way a developer or agent does — CLI doctor, local gateway, and serve over Streamable HTTP — and capture proof. Use when verifying serve, gateway, doctor, MCP tool answers, or any change that should still start and answer from an index.
---

# Verify D365 FnO MCP Server

This repo's primary surface is an MCP server and its CLI, not a web UI. A user (or an AI client acting for them) runs `doctor`, starts `gateway` or `serve`, then calls tools over Streamable HTTP.

Read [features/README.md](features/README.md) before driving. Use the matching feature file as the recipe. Other surfaces exist and are out of this skill's default path: the `connect` stdio bridge, the Visual Studio extension, Azure artifact commands, and `index-standard` (needs a real SDK folder).

Helpers live in `bin/` next to this file. Put `control-d365` on `PATH` or call it by path:

```bash
REPO_ROOT="$(git rev-parse --show-toplevel)"
export PATH="$REPO_ROOT/.cursor/skills/verify-d365-fno/bin:$PATH"
export D365_VERIFY_RUN_ID="local-$(date +%s)-$$"
```

Every command below assumes those two exports. `control-d365 help` lists the subcommands.

## Launch

From an empty machine the checkout must build first:

```bash
cd "$REPO_ROOT"
node -v    # must be 24 or newer
npm install
npm run build
control-d365 init
```

`init` creates a disposable work dir (default `/tmp/d365-fno-verify/$D365_VERIFY_RUN_ID`), copies `tests/fixtures/golden` into it (`GoldenApp` / `GoldenExt`, table `GoldCustTable`, label `Gold customers`), picks two free loopback ports, and writes secrets into that work dir. Evidence goes to `/tmp/d365-fno-verify-evidence/$D365_VERIFY_RUN_ID` (override with `D365_VERIFY_EVIDENCE`). If that run already has state (`$WORK/run.env`), `init` refuses: run `control-d365 cleanup` first so a live gateway or `serve` is not orphaned.

Launch only an instance this run started. Never attach to port `3101` or `3000`, or to any process you did not start: a developer's Visual Studio gateway or a shared `serve` may already own them. Two verification runs can sit side by side if each has its own `D365_VERIFY_RUN_ID` (own ports, index files, and state file). Gateway and `serve` from the same run can run together.

### Gateway (local mode, custom models only)

This is the path a developer uses with no hosted server. The gateway indexes the custom folder itself; there is no separate index command.

```bash
control-d365 launch gateway
```

Ready means all of:

- stderr contains `Custom model index ready` (golden fixtures: 18 objects, 14 labels)
- stdout contains `D365 gateway listening on http://127.0.0.1:<port>/mcp (local mode: custom models only, no hosted server)`
- `GET http://127.0.0.1:<port>/health` returns `{"status":"ok",...}`

`GET /live` only means the process is up. `/health` stays 503 until the gateway is usable. The token is never printed. This run stores it in `$WORK/gateway.token` and points `D365_GATEWAY_STATE_FILE` at the work dir so `~/.d365-fno/gateway.json` is not overwritten.

The process cwd is the work dir, so a `.env` at the repo root is not loaded. Write tools stay off (`D365_ENABLE_WRITE_TOOLS=0`).

### Serve (bundle store)

`serve` runs only from a validated bundle store. It never opens a loose SQLite file. There is no SDK on a typical verification VM, so launch builds a disposable store from the same golden fixtures. That store uses the CI helper `scripts/ci/bundle-store.mjs`; its provenance hashes are made up. It is verification scaffolding, not a production bundle.

```bash
control-d365 launch serve
```

`launch serve` runs `control-d365 prepare-serve` when the store is missing. Ready means:

- stderr contains `MCP HTTP transport listening` and later `MCP server ready`
- `GET /health` returns `{"status":"ok",...}`

`serve` listens before the bundle is open. `/live` can succeed while `/health` is still 503. Wait for `/health`, not `/live`. With no embedding model in `models/`, stderr logs `Knowledge filter running on topic rules only`; that is expected and still usable.

### Teardown

```bash
control-d365 cleanup
```

Sends SIGTERM to the PIDs this run recorded, then removes the work dir. Evidence is kept. See Cleanup.

## Doctor

Harness doctor answers "is this instance worth driving?" Run it whenever anything looks off, and before every MCP drive (`control-d365 mcp` already does):

```bash
control-d365 doctor gateway
control-d365 doctor serve
```

It requires: the recorded PID is alive; `lsof` shows that PID owns the run's port; `/health` is `ok`; unauthenticated `POST /mcp` is HTTP 401; an authenticated MCP `tools/list` succeeds. For `serve` it also reads `GET /status` with this run's API key and fails if `write_table_extension` is listed.

The product CLI `doctor` is a user-facing feature, not this check. Drive it with `control-d365 cli-doctor gateway` or `control-d365 cli-doctor serve` as in [features/doctor.md](features/doctor.md). Product `doctor` validates config; it does not prove a process is listening.

## Drive

Stable handles: CLI subcommands `doctor` / `gateway` / `serve`; HTTP `/health`, `/live`, `/status`, `/mcp`; MCP tool names `search_symbols`, `get_table_schema`, `search_labels`, `local_index_status`, `get_index_stats`. Gateway auth is `Authorization: Bearer <token>`. Serve auth is `X-API-Key` (Bearer also works). Tool JSON is the first `content[]` item with `type: "text"`. Later items can be knowledge-filter metadata; parse the first text item.

```bash
control-d365 mcp gateway list
control-d365 mcp gateway call search_symbols '{"query":"GoldCustTable","type":"Table"}'
control-d365 mcp gateway call get_table_schema '{"tableName":"GoldCustTable"}'
control-d365 mcp gateway call local_index_status '{}'
control-d365 mcp serve call search_symbols '{"query":"GoldCustTable","type":"Table"}'
control-d365 mcp serve call get_index_stats '{}'
control-d365 mcp gateway call search_labels '{"query":"Gold customers"}'
```

Each `mcp` call writes a timestamped JSON file under the evidence dir and prints the same JSON. Assert on that file. Do not scrape implementation internals or call test-only harnesses (`tests/helpers/toolHarness.ts`) as proof of user behavior.

Golden fixture facts used by the map (from a real local index of `tests/fixtures/golden`):

- `search_symbols` with `query=GoldCustTable` and `type=Table` returns one row named `GoldCustTable`, type `Table`, package `GoldenApp`
- `get_table_schema` with `tableName=GoldCustTable` returns fields `AccountNum`, `Name`, `Status`, `CreditLimit` and extension `GoldCustTable.GoldenExt`
- `search_labels` with `query=Gold customers` returns `GoldLabels:CustTable` = `Gold customers`
- local gateway `tools/list` includes `local_index_status` and does not need a hosted server
- `serve` `tools/list` includes `get_index_stats` and, with write tools off, does not include `write_table_extension`

Local mode does not know standard Microsoft objects. A query for `CustTable` can still return `GoldCustTable` because search matches substrings. Assert the exact fixture name, not "some customer table".

## Evidence

Proof standard: exercise the real CLI or MCP path a user would use; capture the action and the resulting state; check side effects (index counts, `/status`, files) as well as the tool payload. Mocks are not used. The disposable bundle store is scaffolding for `serve` because this environment has no hosted artifact; say so in the proof. Do not treat `cli-doctor` as proof that tools answer, and do not treat a passing vitest file as proof that `gateway` or `serve` started.

Keep, for the feature you drove:

- `init.txt`, launch stdout/stderr, `/health` JSON
- product `doctor` stdout and exit code when that feature is in scope
- MCP request/response JSON (tool name, arguments, first text payload)
- for `serve`, `/status` JSON (object count, bundle id) as a second view of the index

Default evidence directory: `/tmp/d365-fno-verify-evidence/$D365_VERIFY_RUN_ID`. Do not put secrets in evidence. The helpers write tokens only under the work dir.

## Cleanup

```bash
control-d365 cleanup
```

Kills only the PIDs stored in this run's state file. Never `pkill node` or kill by process name. Cleanup deletes `/tmp/d365-fno-verify/$D365_VERIFY_RUN_ID` and leaves `/tmp/d365-fno-verify-evidence/$D365_VERIFY_RUN_ID`. After cleanup, confirm the evidence files are still there. If a launch failed, still run cleanup so ports and PIDs are not stranded.

## Helpers

All three files are executable. Invoke them from the repo root after `PATH` includes `bin/`:

| Helper | Role |
| --- | --- |
| `control-d365` | init, launch, doctor, MCP drive, cleanup |
| `mcp.mjs` | Streamable HTTP MCP client used by `control-d365 mcp` |
| `prepare-serve-store.mjs` | verification scaffolding: index golden fixtures and publish a disposable bundle store |

```bash
control-d365 help
control-d365 init
control-d365 launch gateway
control-d365 doctor gateway
control-d365 mcp gateway call search_symbols '{"query":"GoldCustTable","type":"Table"}'
control-d365 cleanup
```

`mcp.mjs` must run with cwd = repo root (`control-d365` already does that) so `@modelcontextprotocol/client` resolves.

## Maintenance

When commands, ports, tool names, or fixture object names change, update this skill and `features/`. Keep the map honest with `/maintain-verification-skill`.
