# Answer-quality check (`npm run eval:answers`)

Asks a real AI client the plain-language questions in [`cases.json`](cases.json), the way a developer would, and scores
the answers. It measures what the tool-selection eval (`evals/tool-selection`) cannot: whether a client calls the
d365-fno tools at all, and whether its answer is grounded.

Each case runs in an empty temporary git repository with only the d365-fno server registered (shell, web and write
tools denied), once per guidance setting:

- `none`: no instruction files, so only the server's own instructions and tool descriptions steer the client.
- `repo`: the files `install-guidance` writes (instructions block, `xpp-developer` agent, skills).

A run passes when the client:

1. made at least `minD365Calls` d365-fno tool calls (and one of `anyTool`, when the case names some),
2. mentioned every `mention` group (any string of a group, case-insensitive), and
3. wrote X++ that uses no name the index lacks: the answer's X++ blocks go through `verify_xpp_names` on the same server.

## Run it

Start a server or gateway with an index of the standard application (for example the gateway in local mode over the
standard local index from `index-standard`), sign in to the client CLI, then:

```bash
npm run build
npm run eval:answers -- --url http://127.0.0.1:3101/mcp --token-file .d365/gateway-token          # Copilot CLI
npm run eval:answers -- --url http://127.0.0.1:3101/mcp --token-file .d365/gateway-token --client claude
```

Options: `--case <id,...>`, `--guidance none,repo`, `--repeat <n>` (answers vary between runs), `--model <id>`,
`--out <dir>`, `--api-key-file <file>` for a hosted server's `X-API-Key`, `--client-bin <path>`.

The report goes to `evals/answers/out/<time>/report.md` (and `report.json`), with each run's raw client output and
answer under `raw/`. `--rescore <dir>` scores saved output again without running the client, after a change to the
scorer or the cases. The command exits with 2 when a run with the guidance failed.

The client and its model change between runs and versions, so compare runs made the same day with the same client,
and use `--repeat 3` before reading much into one difference.
