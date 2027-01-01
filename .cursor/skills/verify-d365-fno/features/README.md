# D365 FnO MCP Server verification map

This directory is the maintained source for verifying the user-facing behavior of the D365 FnO MCP Server. Read the index before driving, then use the matching feature file as the recipe.

## Baseline preconditions

- Node.js 24 or newer, `npm install` and `npm run build` already done in the repo root.
- `PATH` includes `.cursor/skills/verify-d365-fno/bin`, and `D365_VERIFY_RUN_ID` is set to a unique id.
- `control-d365 init` has copied `tests/fixtures/golden` into the run work dir. That fixture holds packages `GoldenApp` and `GoldenExt`, table `GoldCustTable`, and the en-US label `Gold customers`. A second `init` for the same run id fails until `cleanup`.
- Gateway and serve ports are the free loopback ports `init` chose, not the product defaults `3101` and `3000`.
- `D365_ENABLE_WRITE_TOOLS` stays `0`.
- Never drive an instance that was not started by this verification run.

## Driving conventions

- Start every recipe from the baseline state unless its preconditions say otherwise.
- Prefer CLI subcommands, HTTP paths, and MCP tool names over log scraping alone.
- Treat every command as literal. Keep quoted JSON arguments unchanged.
- Run process and MCP actions through `control-d365`.
- Capture product `doctor` with `control-d365 cli-doctor`.
- Do not remove proof artifacts during cleanup.

## Proof and skip reporting

- Capture the user action and the resulting state, not only a final log line.
- CLI proof includes the command, stdout, stderr, and exit code.
- MCP proof includes the tool name, arguments, and the first text payload.
- HTTP proof includes `/health` (readiness) and, for `serve`, `/status`.
- Record the feature ID and entry point used with every artifact.
- Report an unreachable path with the attempted command and the unmet precondition.
- Do not report a skipped entry point as verified through a different path.
- Local-mode gateway cannot prove hosted merge, private-prefix forwarding, or standard `CustTable` lookup. Those need a hosted server or `D365_GATEWAY_STANDARD_INDEX_DB_PATH`.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses exactly four H2 sections in this order.

1. `Sub-features` lists short IDs with one line for each behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with control-d365` starts with `Preconditions:` and uses labeled bullets that pair each user action with an exact command and observable result.
4. `Gotchas` lists traps that can waste or invalidate a verification run.

Keep implementation details out of the map. Name only user paths, stable handles, required state, commands, and observable proof.

## Features

- [Environment doctor](./doctor.md) covers the product `doctor` CLI for gateway local mode and for `serve`.
- [Gateway custom lookup](./gateway-custom-lookup.md) covers starting the local gateway, `local_index_status`, `search_symbols`, and `get_table_schema` against custom fixtures.
- [Serve MCP](./serve-mcp.md) covers starting `serve` from a disposable bundle store, `get_index_stats`, and `search_symbols`.
- [Search labels](./search-labels.md) covers `search_labels` on the local gateway.
