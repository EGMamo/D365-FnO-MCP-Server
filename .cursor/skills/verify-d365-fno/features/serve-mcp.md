# Serve MCP

Serve MCP lets an operator start the HTTP MCP server from a bundle store and lets a client search the served index and read `get_index_stats`.

## Sub-features

- `serve-start` activates the store's bundle and becomes ready.
- `serve-auth` rejects `/mcp` without a key and accepts `X-API-Key`.
- `serve-stats` reports object counts and the active bundle through `get_index_stats` and `GET /status`.
- `serve-search` finds `GoldCustTable` on the served index.
- `serve-writes-off` lists no `write_table_extension` when write tools stay off.

## How to get to it (user POV)

- Point `D365_ARTIFACT_STORE_PATH` at a store that already has an active bundle, set `MCP_API_KEY`, and run `d365-fno-mcp-server serve`.
- Register `http://<host>:<port>/mcp` with header `X-API-Key`.
- Call `get_index_stats` or `search_symbols`.
- Check `GET /health` (no key) and `GET /status` (with the key).

## Driving it with control-d365

Preconditions:

- `control-d365 init` has finished.
- A disposable bundle store exists. `control-d365 launch serve` builds one from the golden fixtures when needed. That store is verification scaffolding with made-up provenance.
- Write tools stay off.

- **Start serve.** Launch the server. Run `control-d365 launch serve`. Stderr contains `MCP server ready`. `GET /health` is `ok`. `/live` alone is not enough.
- **Doctor.** Confirm the instance is ours. Run `control-d365 doctor serve`. It prints `serve doctor ok`. Evidence includes `serve-status.json` with `"objects":18` and `serve-tools.json` listing `get_index_stats` and not `write_table_extension`.
- **Stats.** Read the index the way a client does. Run `control-d365 mcp serve call get_index_stats '{}'`. The payload has `"totalObjects":18` and `"totalLabels":14`.
- **Search.** Find the fixture table. Run `control-d365 mcp serve call search_symbols '{"query":"GoldCustTable","type":"Table"}'`. The payload contains `"name":"GoldCustTable"`.
- **Proof.** Keep launch stderr, `/health`, `/status`, tool list, stats, and search JSON.

## Gotchas

- `serve` listens before the index is open. Wait for `MCP server ready` and `/health` `ok`.
- `serve` refuses to start usefully without `D365_ARTIFACT_STORE_PATH` and an API key of at least 32 characters.
- There is no local full-index `serve` mode. A raw `d365_index.db` is not enough.
- On a machine with no `models/` embedding files, the knowledge filter runs on topic rules only. Tool calls still succeed.
- Do not enable `D365_ENABLE_WRITE_TOOLS` for this verification.
- The fixture store is not a hosted production bundle. Do not publish it or point a real deployment at it.
