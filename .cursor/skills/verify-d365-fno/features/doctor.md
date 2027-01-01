# Environment doctor

Environment doctor lets a user check that Node, the custom metadata folder, gateway settings, or the serve bundle store and API keys are usable before starting a process.

## Sub-features

- `doctor-gateway` validates local-mode gateway settings and the custom metadata folder.
- `doctor-serve` validates the artifact store and API keys `serve` needs.
- `doctor-next` prints a `Next:` line naming `gateway` or `serve`.
- `doctor-fail` exits 1 when a required check fails.

## How to get to it (user POV)

- Run `d365-fno-mcp-server doctor` or `npm run doctor` after `setup`.
- Run `node dist/src/index.js doctor` from a clone after `npm run build`.
- After a failed `gateway` or `serve` start, rerun `doctor` with the same environment.

## Driving it with control-d365

Preconditions:

- `control-d365 init` has finished.
- For `doctor-serve`, `control-d365 prepare-serve` has written the disposable store (or `launch serve` has done that).
- Product `doctor` is run with this run's env, from the work dir, so a repo-root `.env` is not loaded.

- **Gateway doctor.** Validate local mode. Run `control-d365 cli-doctor gateway`. Exit code `0`. Stdout contains `[PASS] gateway-config: Local mode (custom models only)`, `[PASS] gateway-custom-dir:` with `GoldCustTable.GoldenExt`, and `Next: run \`d365-fno-mcp-server gateway\``. Evidence: `cli-doctor-gateway.txt`.
- **Serve doctor.** Validate the bundle store. Run `control-d365 cli-doctor serve`. Exit code `0`. Stdout contains `[PASS] artifact-store:` with `18 objects` and `[PASS] api-keys:`. Evidence: `cli-doctor-serve.txt`.
- **Proof.** Keep both doctor transcripts. A `[PASS]` line is the observable end state; `doctor` does not start a listener.

## Gotchas

- Product `doctor` does not prove `gateway` or `serve` is up. After launch, use harness `control-d365 doctor gateway|serve`.
- If the shell still has `D365_CUSTOM_METADATA_DIR` set, a serve-oriented doctor also runs gateway checks. `control-d365 cli-doctor serve` unsets inherited `D365_*` first.
- `doctor` loads `.env` from the process cwd. Running it at the repo root can pick up a developer's file. The helper runs it in the work dir.
- An empty custom folder is a `gateway-custom-dir` warning, not a pass. The golden copy must stay a `<Package>/<Model>/Ax<Type>` tree.
- Glossary on the golden serve index reports `0/53` terms resolved and still `[PASS]`. That is expected for fixtures that hold no standard objects.
