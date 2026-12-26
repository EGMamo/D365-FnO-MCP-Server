---
name: verify
description: Check a change in this repo with its real commands, fastest first, and fix what fails. Use after editing code, tests, docs, agents or infra here, and before saying the work is done, committing or preparing a pull request.
---

# Verify a change

Follow `AGENTS.md` and `CLAUDE.md`. Run everything from the repository root.

**Setup:** Node.js 24 or newer (`node -v`; on the OpenBot server it is in `/data/.local/bin`). Run `npm ci` if `node_modules` is missing or `package-lock.json` changed.

## 1. Fast checks

```bash
npm run typecheck
npm run lint
npm run lint:exports   # knip: exports and files in src/ that nothing but tests uses
```

Delete an unused export instead of hiding it. Tag it `@internal` only if a test really needs it.

## 2. Tests for the changed area

```bash
npx vitest run tests/<name>.test.ts
npx vitest run tests/<name>.test.ts -t "<part of the test name>"
```

- Tool output changed on purpose: `npm run test:golden:update`, then read the diff in `tests/__golden__/`.
- Tool added, removed, renamed or given other inputs on purpose: `npm run test:surface:update`, then read the diff in `tests/__surface__/` and `evals/tool-selection/`.
- Never run these two just to turn a test green.

## 3. Full check

```bash
npm run check   # typecheck, lint, lint:exports, build, knowledge-check, test: the main CI job
```

To run its later parts alone: `npm run build`, then `npm run knowledge-check` (it needs the build), then `npm test`.

Run these too when they apply:

| Changed | Command |
|---|---|
| HTTP, MCP sessions or server startup | `npm run test:e2e` |
| `src/clientIndex.ts`, `src/gateway/`, or what they import | `npm run pack:client` (runs `build:client` first) |
| `agents/source/*` (never edit the generated copies) | `npm run build:agents`, and include the generated files |
| `vs-extension/` (Windows) | `dotnet test vs-extension/tests/D365FnoMcp.Core.Tests` |
| `infra/` (needs the Bicep CLI) | `bicep build infra/main.bicep --stdout` and `bicep lint infra/main.bicep` |

## Limits

- The HTTP tests need permission to open ports on 127.0.0.1.
- The tests of the PowerShell skill scripts need `pwsh`. Without it they skip, or fail when `CI` is set. Report them as not run.
- The embedding tests skip without a model in `models/`; `npm run fetch-model` downloads it.
- The live XRef test (`D365_RUN_SQL_INTEGRATION=1`), the Docker image and the Visual Studio extension need tools or data that may be missing. Report them as not run.
- Keep `D365_ENABLE_WRITE_TOOLS` off.

## Finish

- Fix every failure at its cause and rerun that check, then the full check. Never weaken, skip or delete a test to pass.
- Report each command you ran with its pass, fail and skip counts, and list what you could not run and why. Never call a failed or skipped check a pass.
- Never print secrets or `.env` values. Without the user's approval, do not push, open or comment on pull requests or issues, deploy, change Azure, or install global tools.
