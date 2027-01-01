# Search labels

Search labels lets a user find label text in the indexed label files and distinguish a hit from a miss.

## Sub-features

- `labels-match` returns the fixture label whose en-US text contains the query.
- `labels-miss` returns an empty list for text the fixture does not hold.
- `labels-gateway` runs the search on the local gateway.
- `labels-serve` runs the same search on `serve`.

## How to get to it (user POV)

- After connecting an MCP client to `gateway` or `serve`, call `search_labels` with a `query`.
- Use `search_labels_fts` for whole-word search; this feature drives substring `search_labels`.
- Use `resolve_label` when the label id is already known.

## Driving it with control-d365

Preconditions:

- The target process is the one this run launched (`gateway` or `serve`).
- Harness doctor for that target succeeds.
- The golden fixture label file is indexed: `CustTable=Gold customers`.

- **Gateway match.** Search label text. Run `control-d365 mcp gateway call search_labels '{"query":"Gold customers"}'`. The payload contains `"label_id":"GoldLabels:CustTable"` and `"value":"Gold customers"`.
- **Gateway miss.** Search absent text. Run `control-d365 mcp gateway call search_labels '{"query":"volcano-label-xyz"}'`. The first text payload is `[]`.
- **Serve match.** After `launch serve` and `doctor serve`, run `control-d365 mcp serve call search_labels '{"query":"Gold customers"}'`. The same `GoldLabels:CustTable` row is present.
- **Proof.** Keep the match and miss JSON. A match without the label id is not enough; the value `Gold customers` must appear on `GoldLabels:CustTable`.

## Gotchas

- Default substring search is scoped to `D365_INDEX_SEARCH_LANGUAGES` (default `en-US`). The fixture also has a `de` label file; do not assert German text unless the launch env indexes that language.
- `search_labels` takes `query`, not `text` or `term`.
- Local gateway mode only searches labels from the custom folder. Standard application labels are absent unless a standard index or hosted server is configured.
- An empty list is a successful miss. An MCP `isError` is a failed call, not a miss.
