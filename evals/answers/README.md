# Answer-quality check (`npm run eval:answers`)

Asks a real AI client the plain-language questions in [`cases.json`](cases.json), the way a developer would, and scores
the answers. It measures what the tool-selection eval (`evals/tool-selection`) cannot: whether a client calls the
d365-fno tools at all, and whether its answer is grounded.

Each case runs in an empty temporary git repository with only the d365-fno server registered (shell, web and write
tools denied), once per guidance setting:

- `none`: no instruction files, so only the server's own instructions and tool descriptions steer the client.
- `repo`: the files `install-guidance` writes (instructions block, `xpp-developer` agent, skills).
- `noserver` (only when asked for with `--guidance`): no d365-fno server and no instruction files, so the client answers
  from what the model knows. It is the baseline for comparing answers, cost and time with and without this project.
  The two tool-call checks do not apply to it; the server is still needed, to check the names in the answers.
- `sdkfolder` (only when asked for, with `--sdk-dir <folder>`, Claude Code only): as `noserver`, but the client may
  search and read the folder with the standard application's source, and a one-line `CLAUDE.md` says what the folder
  is. It measures what a developer gets by opening the source next to the question instead of using this project.

A `noserver` or `sdkfolder` run does not start while this project's personal guidance (`install-guidance --user`) is
installed, and a run that called the server or loaded one of this project's skills all the same fails. Claude Code runs
with only the eval's own MCP configuration; Copilot CLI also loads the servers of your own configuration, so check that
none of them is this server before a Copilot baseline. `--expect` needs a setting that gives the client the server.

The report ends with totals per setting: runs passed, names the index lacks, and the cost, time and output tokens the
client reported (Claude Code reports them; Copilot CLI does not).

A run passes when the client:

1. made at least `minD365Calls` d365-fno tool calls (and one of `anyTool`, when the case names some),
2. mentioned every `mention` group (any string of a group, case-insensitive),
3. wrote X++ that uses no name the index lacks: the answer's X++ blocks go through `verify_xpp_names` on the same server. A
   case with `ownNames: true`, whose question implies a field or class of the developer's own, also accepts placeholders
   such as `salesTable.MyField` or `ContosoCheck::validate`,
4. repeated no default parameter value in a Chain of Command wrapper, which X++ does not allow, and
5. used nothing from the case's `avoid` list in its code (an obsolete method, a table that is the wrong one); saying in
   words that it should not be used is fine.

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

`--expect <text>` stops before the first client run unless the text is in what the client will see (server instructions,
tools, `get_task_guidance` or the guidance files), which catches a change that was not built or a server that was not
restarted. A run does not start when the server cannot be reached or does not check names.

The report goes to `evals/answers/out/<time>/report.md` (and `report.json`), with each run's raw client output and
answer under `raw/`. `--rescore <dir>` scores saved output again without running the client, after a change to the
scorer or the cases (add `--cases evals/answers/cases.json` to score against changed cases). `--resume <dir>` runs again only what is missing or did not finish. The command exits with 2 when a run with the guidance failed.

The client and its model change between runs and versions, so compare runs made the same day with the same client,
and use `--repeat 3` before reading much into one difference.

## Compare changes (`npm run eval:climb`)

Records a run as one round of a hill climb and compares it with the best round so far:

```bash
npm run eval:climb -- --flow evals/answers/climb/<name> --run evals/answers/out/<run> --change "<one line>"
```

The first run is the baseline (it needs `--model`). It fixes the guidance setting (`--guidance`, default `repo`), the
score that decides (`--target pass` or `grounded`, the mean of the checks) and, from 20 cases, a random half that is held
out for the decision, balanced by each case's first `tags` entry. Later runs must use the same client, version, model,
cases, scorer and `--repeat`; a run that is incomplete or differs is refused.

A round is `better` or `worse` when a paired sign-flip test over the cases gives p of 0.10 or less, which takes at least
5 cases that moved the same way. Anything else is `no clear difference`. The folder holds `status.md`, the results and
transcripts of each round, and `train.json`: the failures that may be read to choose the next change.

The whole loop is in the Claude Code skill [`hill-climb`](../../.claude/skills/hill-climb/SKILL.md).
