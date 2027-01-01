# Gateway custom lookup

Gateway custom lookup lets a developer start a loopback MCP gateway in local mode, confirm the custom index, find `GoldCustTable`, and read its schema without a hosted server.

## Sub-features

- `gateway-start` indexes the custom folder and listens on loopback.
- `gateway-status` reports local index counts through `local_index_status`.
- `gateway-search` finds `GoldCustTable` with `search_symbols`.
- `gateway-schema` returns `GoldCustTable` fields and the `GoldenExt` extension.

## How to get to it (user POV)

- Set `D365_CUSTOM_METADATA_DIR` and run `d365-fno-mcp-server gateway` (or `npm run gateway`).
- Paste the printed client entry into an MCP client, with `Authorization: Bearer <token>`.
- Call `local_index_status`, then `search_symbols`, then `get_table_schema`.

## Driving it with control-d365

Preconditions:

- `control-d365 init` has finished.
- No process this run started is already listening on the run's gateway port.
- Harness doctor is not required before launch; it is required before MCP calls.

- **Start gateway.** Launch local mode. Run `control-d365 launch gateway`. Stdout contains `local mode: custom models only`. Stderr contains `Custom model index ready` with `"objects":18`. `GET /health` is `ok`.
- **Doctor.** Confirm the instance is ours. Run `control-d365 doctor gateway`. It prints `gateway doctor ok`.
- **Index status.** Ask the gateway what it indexed. Run `control-d365 mcp gateway call local_index_status '{}'`. The first text payload has `"objects":18`, `"labels":14`, `"hosted":{"configured":false}`.
- **Search.** Find the fixture table. Run `control-d365 mcp gateway call search_symbols '{"query":"GoldCustTable","type":"Table"}'`. The payload contains `"name":"GoldCustTable"` and `"type":"Table"`.
- **Schema.** Open the table. Run `control-d365 mcp gateway call get_table_schema '{"tableName":"GoldCustTable"}'`. The payload contains `"AccountNum"`, `"CreditLimit"`, and `"GoldCustTable.GoldenExt"`.
- **Proof.** Keep launch logs, `local_index_status`, search, and schema JSON under the evidence dir. The schema call is the second view of the same table the search returned.

## Gotchas

- `/live` is not ready. Wait for `/health` `ok` and `Custom model index ready`.
- Default port `3101` may already be a developer's gateway. Drive only the port `init` chose.
- Local mode does not include standard `CustTable`. `search_symbols` with `CustTable` can still return `GoldCustTable` by substring. Assert `GoldCustTable`.
- The gateway token is not printed. Read it from the work dir token file; do not copy it into evidence.
- `D365_GATEWAY_STATE_FILE` must stay inside the work dir so a running user gateway's state file is left alone.
- Two gateways need different ports and different `D365_LOCAL_INDEX_DB_PATH` values. `init` already does that per run id.
