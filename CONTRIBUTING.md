# Contributing

Thanks for improving the D365 FnO MCP Server. This guide covers the development setup, the rules the code follows,
how to test a change and how a change gets released. Agents working in the repository should also read
[AGENTS.md](AGENTS.md); the two agree.

## Development setup

| Need | Version |
| --- | --- |
| Node.js | 24 or later (CI runs 24 and 26; the Docker image runs 26) |
| npm | the one bundled with Node |
| For the VS extension | Windows, .NET 8 SDK, Visual Studio 2022 17.14+ or 2026 |
| For infrastructure | Azure CLI with Bicep, PowerShell 7.2+ |

```bash
git clone https://github.com/EGMamo/D365-FnO-MCP-Server.git
cd D365-FnO-MCP-Server
npm install
npm run build
npm test
```

`npm run dev` runs the CLI from source with `tsx watch`. The SQLite engine is Node's built-in `node:sqlite`, so there
is no native module to compile. `mssql` is optional and only needed for `index-xref` and `index-trace`.

To work on the knowledge filter, download the embedding model once with `npm run fetch-model` (or set
`D365_KNOWLEDGE_FILTER=0`).

## Where things go

The [technical reference](docs/technical-reference.md#3-source-layout) maps every folder. The short version:

- MCP tool handlers in `src/tools/`, thin; queries and index logic in `src/indexer/`.
- The hybrid gateway in `src/gateway/` — and it must **never import `src/config.ts` or `src/server/start.ts`**
  (they validate the server environment eagerly and exit the process). Use `src/gateway/config.ts`.
- CLI commands in `src/cli/`, wired in `src/index.ts` (and `src/clientIndex.ts` for the five developer commands).
- Agent definitions: edit `agents/source/*` only, then `npm run build:agents`. The files in
  `agents/github-copilot/` and `agents/claude-code/` are generated.

## Rules the code follows

- **Validate inputs and environment with `zod`.** Invalid configuration fails at start-up with a clear message.
- **Never invent AOT names.** Resolve every name against the index and report what did not resolve. Generators fail
  closed.
- **Annotate every tool** at registration: `READ_ONLY_TOOL` from `src/tools/annotations.ts`, or an explicit literal
  with all four hints. `tests/toolAnnotations.test.ts` enforces it.
- **Read-only by default.** Write tools are registered only with `D365_ENABLE_WRITE_TOOLS=1`, are refused in hosted
  mode, and must not be registered in `src/gateway/localTools.ts` (the gateway lists every local tool as read-only).
  Do not turn write tools on in examples, tests' defaults or deployment files.
- **Custom code never goes upstream.** The gateway may send the hosted server only the caller's original arguments.
  A new gateway route goes through `router.ts`, is added to its route list and to the routing table in
  [docs/hybrid-gateway.md](docs/hybrid-gateway.md), and gets a test.
- **Keep the developer package small.** `tests/packageBoundary.test.ts` fails when `src/clientIndex.ts` can reach
  server start-up, keys, deploy, the worker, the knowledge filter, the artifact stores or `@azure/*`.
- **No secrets in code, logs, arguments or files.** Log key names, never keys. No SAS tokens or account keys.
- **Bound outputs.** Use the caps in `src/tools/bounds.ts` so a large index cannot produce an unbounded response.
- **Additive schema changes.** New tables and columns use `IF NOT EXISTS`; bump `INDEX_SCHEMA_VERSION` only when an
  older index must be rebuilt, and say so in the changelog.
- Prefer named exports. Follow `.editorconfig` and ESLint.

## Testing

| Command | What it runs |
| --- | --- |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run lint` | ESLint over `src/` and `tests/` |
| `npm test` | The Vitest suite |
| `npm run lint:exports` | Lists exports of `src/` that only tests use, or nothing ([knip](https://knip.dev), `knip.json`). Delete them; tag one a test really needs with `@internal` |
| `npm run check` | typecheck, lint, unused exports, build, `knowledge-check`, tests — what CI runs |
| `npm run test:e2e` | Build, then the MCP-over-HTTP integration test (needs permission to bind local sockets) |
| `npm run test:golden:update` | Re-records `tests/__golden__/*.json` |
| `npm run bench` | Build, then the A1 benchmark harness (`scripts/bench/run.mjs`): indexing, bundle size and tool latency over a synthetic corpus; `-- --objects N --labels M --out file.json --baseline other.json` |
| `npm run bench:compare` | Compare two benchmark JSON files; exits 1 on a >25% regression |
| `npm run bench:lookups` | Build, then the older SQL-level lookup probe (`scripts/bench/lookups.mjs`) |
| `npm run bench:sdk` | Build, then measure what indexing a real SDK costs on this machine (`scripts/bench/sdk-cost.mjs`): finds the reference `PackagesLocalDirectory` from the Visual Studio metadata configuration (XPPConfig) or `-- --packages <folder>`, counts files by type and label language, and with `-- --build` times a throwaway index and bundle. Only reads the SDK folder; the JSON holds no paths or names |
| `dotnet test vs-extension/tests/D365FnoMcp.Core.Tests` | VS extension core tests (Windows) |
| `bicep build infra/main.bicep` and `bicep lint infra/main.bicep` | Infrastructure checks |

**Golden masters.** Any change to a read-only tool's output fails `tests/goldenMaster.test.ts`. If the change is
intended, run `npm run test:golden:update` and commit the updated JSON in the same change, so the reviewer sees the
output difference.

**Write tests** next to the existing ones in `tests/`; shared fixtures are in `tests/helpers/`. Write-enabled test
cases use isolated temporary workspaces.

## Pull requests

1. Branch from `master`.
2. Keep the change focused; one behaviour per pull request is easiest to review.
3. Run `npm run check` (and the extension or Bicep checks if you touched them).
4. Add an entry under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md) for anything a user or operator would notice.
5. Update documentation in the same change: the README tool list and configuration table, the relevant page under
   `docs/`, and [docs/hybrid-gateway.md](docs/hybrid-gateway.md) for a new tool's route.

CI (`.github/workflows/ci.yml`) runs only the jobs a pull request's files need — Node build and tests on Ubuntu and
Windows, `npm audit` when dependencies change, the VS extension on Windows, Bicep, and a Docker build with a
container smoke test and vulnerability scan. The single `ci-ok` check summarizes them for branch protection.

Checklist for reviewers:

- [ ] Inputs validated with `zod`; names resolved against the index.
- [ ] Tool annotations present and correct; nothing writable reachable from the gateway.
- [ ] No custom-code content forwarded upstream; no secrets logged.
- [ ] Tests added or updated; golden files updated only for intended output changes.
- [ ] CHANGELOG and docs updated.

## Releasing

| Artifact | Trigger | Workflow |
| --- | --- | --- |
| API image and Azure deployment | tag `v<major>.<minor>.<patch>` on `master` | `deploy.yml` (staging slot, smoke gates, two-phase swap) |
| Visual Studio extension | tag `extension-v<major>.<minor>.<patch>`, or run *Release VS extension* on `master` | `release-vs-extension.yml` (GitHub release with VSIX + SHA-256) |
| Developer package | `npm run pack:client` | manual (`dist-client/*.tgz`) |

Move the `[Unreleased]` changelog entries under a dated version heading before tagging. See
[docs/deployment-guide.md](docs/deployment-guide.md#e-releasing-and-upgrading) for upgrade order and compatibility.

## Reporting security issues

Do not open a public issue. Follow [SECURITY.md](SECURITY.md).

## License

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE).
