# Operations runbook

What to do, day to day and when something breaks, for a hosted environment deployed from `infra/main.bicep`. Every
command reads names from the deployment; `<rg>` is the resource group, `<api>` the web app's host name,
`<scheduler>` the `schedulerName` output, `<account>` the storage account.

Related: [deployment-guide.md](deployment-guide.md) (install, release, rollback),
[infra/README.md](../infra/README.md) (resources and roles), [hosted-deployment.md](hosted-deployment.md) (worker and
keys), [technical-reference.md](technical-reference.md) (how it works).

## Service overview

| Part | Healthy looks like | Where to look |
| --- | --- | --- |
| API (App Service) | `/live` 200, `/health` 200, `/status` shows the expected bundle | App Service log stream, Log Analytics, Application Insights |
| Index | `/status` `index.builtAt` within the freshness window (default 2 days) | `/status`, `get_index_stats` |
| Worker | Latest run `Succeeded`, VM **deallocated** between runs | Logic App run history; `F:\worker\runs\<runId>\status.json` |
| Artifact store | Pointers verify, active and previous bundles present | `artifact status --verify --json` |
| Keys | Registry readable; no 401 bursts | `/admin`, `keys list`, the auth-failure alert |

Service objectives worth stating to your users: the index lags the F&O environment by at most one scheduled run
(nightly at `workerScheduleHoursUtc`, default 02:00 UTC); a new API instance takes several minutes to become ready
(it downloads and validates the bundle); revoked keys stop working within about 5 seconds.

## Routine tasks

| Frequency | Task | How |
| --- | --- | --- |
| Daily (or on alert) | Confirm last night's run | Logic App runs (below) or the freshness alert staying quiet |
| Weekly | Review CI's scheduled run | It re-audits runtime dependencies and rescans the Docker base image; act on red |
| Weekly | Merge Dependabot updates | They run through CI; release as usual |
| Per joiner / leaver | Issue or revoke a developer key | `/admin`, or `keys new <name>` / `keys revoke <name>` |
| After F&O upgrades | Check the index follows | `/status` `applicationVersion` should change after the next run |
| Quarterly | Rotate the worker's Power Platform secret | [Rotate secrets](#rotate-secrets) |
| Quarterly | Test a rollback in a non-production environment | [Rollback drill](#rollback-drill) |
| As needed | Cost review | `azure-pause.ps1` for idle environments; [cost profiles](../infra/README.md#cost-profiles) |

## Common commands

```bash
# Health and what is served
curl -fsS https://<api>/live
curl -fsS https://<api>/health
curl -fsS -H "X-API-Key: $KEY" https://<api>/status

# End-to-end smoke test (one MCP session, always closed)
MCP_SMOKE_API_KEY=$KEY node scripts/mcp-deploy-smoke.mjs --url https://<api>

# Artifact pointers (needs Blob Data Contributor and network access to Storage)
export D365_ARTIFACT_ACCOUNT_URL=https://<account>.blob.core.windows.net D365_ARTIFACT_CONTAINER=d365-artifacts
d365-fno-mcp-server artifact status --verify --json
d365-fno-mcp-server artifact prune --dry-run
```

```powershell
# Last five scheduler runs, then the actions of one run
az rest --method get --url "/subscriptions/{subscriptionId}/resourceGroups/<rg>/providers/Microsoft.Logic/workflows/<scheduler>/runs?api-version=2019-05-01&`$top=5" `
  --query "value[].{run:name, status:properties.status, start:properties.startTime, error:properties.error.message}" -o table
az rest --method get --url "/subscriptions/{subscriptionId}/resourceGroups/<rg>/providers/Microsoft.Logic/workflows/<scheduler>/runs/<run>/actions?api-version=2019-05-01" `
  --query "value[].{action:name, status:properties.status, code:properties.code}" -o table

# API container log stream
az webapp log tail -g <rg> -n <web-app>
```

When private networking is on, Storage has no public endpoint: run `artifact` commands on the worker VM through Run
Command (`az vm start`, then `az vm run-command invoke --command-id RunPowerShellScript --scripts @script.ps1`) with
`D365_ARTIFACT_ACCOUNT_URL`, `D365_ARTIFACT_CONTAINER` and `D365_ARTIFACT_MANAGED_IDENTITY_CLIENT_ID` set from the
deployment outputs, and deallocate the VM afterwards.

## Alerts

Defined in `infra/modules/alerts.bicep`; all go to the action group created with the environment.

| Alert | Means | First response |
| --- | --- | --- |
| `alert-api-health-*` | `/health` has not passed once in 30 minutes: no bundle materialized, or the server stayed unready | [API not ready](#api-not-ready) |
| `alert-api-availability-*` | `/live` unreachable from at least two test locations | [API down](#api-down) |
| `alert-api-5xx-*` | More than 10 server errors to clients in 15 minutes (probes excluded) | [Server errors](#server-errors) |
| `alert-api-cpu-*` / `alert-api-memory-*` | Sustained plan pressure | [Capacity](#capacity) |
| `alert-api-auth-failures-*` | Repeated 401s (default threshold 50): a revoked key in use, or key guessing | [Authentication failures](#authentication-failures) |
| `alert-storage-authz-*` | Blob requests denied: a role was removed, or something wrote where it may not | [Storage authorization failures](#storage-authorization-failures) |
| `alert-worker-run-failed-*` | A scheduled acquisition failed, timed out or was rejected by validation; active bundle unchanged | [Worker run failed](#worker-run-failed) |
| `alert-worker-freshness-*` | No successful run within the freshness objective (default 2 days) | [Stale index](#stale-index) |

Severity guide: availability and health are **user-facing** (act now); 5xx and memory are **degraded**; worker,
freshness and storage authorization are **index quality** (same business day — the API keeps serving the last good
bundle); auth failures are **security** (investigate the same day).

## Incident procedures

Log every incident with start time, symptom, actions and end time. Do not change the active bundle or app settings
to "see what happens" — every change here is a deployment.

### API not ready

`/live` 200, `/health` 503 for longer than a normal start (about 12 minutes for a full bundle).

1. Log stream: look for `Artifact startup failed; refusing to serve` and the reason that follows.
2. Common reasons:
   - **No active bundle** (`no active validated bundle`): a new environment before `FirstAcquisition`, or the pointer
     names a pruned bundle. Run `artifact status --verify`.
   - **Disk**: the 15 GB per-instance disk is shared by both slots. Make sure `staging` is stopped
     (`az webapp stop --slot staging`) and restart production.
   - **Compatibility / capability / checksum** failure: the bundle does not match this server version. Either roll
     the image back ([deployment-guide F](deployment-guide.md#f-rollback)) or produce a compatible bundle.
   - **Identity**: a 403 reading `deployment-pointers.json` means the API identity lost Storage Blob Data Reader on
     `d365-artifacts` — redeploy the infrastructure to restore roles.
3. If the newest bundle is the cause, roll back the index (below) and restart.

### API down

`/live` failing.

1. `az webapp show -g <rg> -n <web-app> --query state` — if stopped, start it.
2. Log stream for crash loops (the container exits with code 1 on any start-up failure, then App Service restarts it).
3. If a deployment just ran: the workflow swaps back automatically when production never gets ready; if it did not,
   roll back the image ([deployment-guide F](deployment-guide.md#f-rollback)).
4. Check Azure status for the region.

### Server errors

1. Application Insights / Log Analytics: group failed requests by operation; look at the structured stderr lines at
   `ERROR` for the same window.
2. One tool failing for one input is a bug: capture the tool name and arguments (no keys) and file an issue.
3. Widespread errors right after a release: roll back the image.
4. Request timeouts (`MCP_REQUEST_TIMEOUT_MS`, default 120 s) under load point to capacity.

### Capacity

1. Check sessions: `/status` → `sessions.active` vs `max`. 503 on new sessions means `MAX_CONCURRENT_SESSIONS` is
   reached; 429 means one key hit `MAX_SESSIONS_PER_API_KEY`.
2. Memory alerts on `cheapest` (P0v3, 4 GB): move to `apiPlanSku=P1v3` through `azure-deploy.ps1`.
3. Scale out with `apiInstanceCount`: every instance downloads and holds its own copy of the bundle.

### Authentication failures

1. Find the source: 401s are logged with the client address and never with the key.
2. A known client with a revoked key: give the person a new key.
3. Unknown sources: restrict callers with `allowedIngressCidrs`, lower `RATE_LIMIT_MAX_REQUESTS`, and confirm
   `D365_ALLOWED_HOSTS` is set.
4. If a key may have leaked: revoke it (`keys revoke <name>`). Its sessions close within about 5 seconds on every
   replica. If the **admin key** may have leaked: `keys reset-admin` (developer keys are kept).
5. If a fixed key in `MCP_API_KEYS` (for example `ci-smoke`) leaked: write a new Key Vault secret version, update
   `MCP_SMOKE_API_KEY` in GitHub, restart the app.

### Storage authorization failures

1. In the storage account's logs, find the caller identity and the container.
2. API identity writing to `d365-artifacts`, or the worker writing outside its three containers: a bug or a
   misconfiguration — investigate before changing roles.
3. An identity that should have access but is denied: a role assignment was removed. Rerun `azure-deploy.ps1`
   (role assignments are in the template).

### Worker run failed

The API keeps serving the previous bundle; there is no user impact until the index goes stale.

1. Logic App run history (above): did the VM start, did Run Command finish, what exit code?
2. On the worker (Run Command): `F:\worker\runs\scheduled-<time>\status.json` tells which phase failed —
   `acquire`, `build`, `bundle`, `validate`, `publish` or `cleanup` — and every validation check; step output is in
   the `logs` folder beside it.
3. By phase:
   - **acquire**: Power Platform secret expired or the application user lost its role → [rotate](#rotate-secrets) or
     fix the role; Dev Tools service unavailable → wait for the next run.
   - **build / validate**: an SDK the indexer cannot handle, or a validation check failed. Do **not** promote by hand.
     File an issue with `status.json` (it contains no secrets).
   - **publish**: lease held by another run (overlapping runs are refused) or Storage access → check the
     storage-authorization alert.
   - **timeout** (`workerRunTimeoutHours`, default 6): the run was cancelled and cleaned up; check disk and VM size.
4. Rerun on demand: `azure-post-deploy.ps1 -ResourceGroup <rg> -Step FirstAcquisition`, or start the Logic App
   manually. The VM is deallocated afterwards either way.
5. A run that reports `promotionHeldByRollback` is **not** a failure: a rollback hold is in place.

### Stale index

1. Work through [Worker run failed](#worker-run-failed) for the most recent runs.
2. Check the scheduler is enabled: a hand-run redeploy without `workerSchedulerEnabled=true` turns it off. Fix with
   `azure-post-deploy.ps1 -Step ResumeScheduler`.
3. Check for a rollback hold left in place (`artifact status`); end it with `artifact clear-rollback` once the cause
   is fixed.
4. A promoted bundle is served only after a restart: restart the web app (or deploy) to pick it up.

## Index operations

### Roll back the index

```bash
d365-fno-mcp-server artifact status --json                          # note the pointer revision n
d365-fno-mcp-server artifact rollback --expected-revision <n> --json
az webapp restart -g <rg> -n <web-app>                              # instances reload the previous bundle
```

`scripts/rollback.ps1 -AccountUrl … -Container d365-artifacts [-Action Rollback|ClearRollback -ExpectedRevision n]`
wraps the same commands. A stale revision is refused, so a decision made before a newer promotion never applies.
The rollback **holds**: nightly runs publish but do not promote until you run `artifact promote` or
`artifact clear-rollback`.

### Promote a specific bundle

```bash
d365-fno-mcp-server artifact promote --bundle-id sha256:<hash> --expected-revision <n> --json
```

Promotion materializes and validates every file of the bundle first; incomplete uploads cannot be promoted.

### Rollback drill

In a non-production environment: note `/status`, roll back, restart, confirm `/status` shows the previous bundle and
the smoke test passes, clear the hold, promote the original, restart, confirm again.

## Access management

| Task | Command |
| --- | --- |
| New developer key | `D365_MCP_ADMIN_KEY=… d365-fno-mcp-server keys new <name> --server https://<api>` or `/admin` |
| List keys | `keys list` (names and creation times only) |
| Revoke | `keys revoke <name>` — effective in about 5 s, sessions closed |
| Replace the admin key | `keys reset-admin --registry azure-blob --account-url https://<account>.blob.core.windows.net` (needs your own Blob Data Contributor on `d365-keys`) |

The admin key is read from `D365_MCP_ADMIN_KEY`, `--admin-key-file` or a hidden prompt, never from a command-line
value. Keep it in a password manager.

## Rotate secrets

| Secret | Where | Rotation |
| --- | --- | --- |
| Power Platform client secret | worker Key Vault (`power-platform-client-secret`) | Create a new secret on the app registration, `azure-post-deploy.ps1 -Step SeedWorkerSecret`, run `-Step PrepareWorker` (proves access), then delete the old secret |
| Fixed API keys (`ci-smoke`) | API Key Vault `mcp-api-keys` | New secret version, update GitHub `MCP_SMOKE_API_KEY`, restart the app |
| Worker VM admin password | VM | Reset through Azure; it is not used by the service (Run Command needs no login) |
| Admin key | key registry | `keys reset-admin` |

There are no storage keys or SAS tokens to rotate: Shared Key is disabled and every identity is managed or federated.

## Backup and recovery

- **Bundles** are immutable, versioned and soft-deleted in Storage; the active, previous and rolled-back-from bundles
  are never pruned. A lost bundle can be rebuilt by the next acquisition.
- **Key registry** (`d365-keys/key-registry.json`) has blob versioning and soft delete; restore a previous version
  to recover keys deleted by mistake, or issue new keys.
- **Key Vaults** have purge protection; a deleted secret can be recovered for the retention period.
- **Infrastructure** is fully described by `infra/main.bicep`; rebuild with `azure-deploy.ps1` and the post-deploy
  steps. Nothing on the API instances needs backing up.
- **Regional outage**: deploy a second environment in another region with a new environment name, run a first
  acquisition, and repoint clients (they need the new URL; keys are per environment).

## Logs and data handling

- Logs are structured JSON on stderr at `MCP_LOG_LEVEL` (default `INFO`); they contain key **names**, client
  addresses, tool names and errors — never keys, tokens, SAS strings or connection strings. Retention is
  `logRetentionDays` (default 30).
- The index holds F&O application metadata (code and labels), not business data. Developers' custom code is never
  sent to the hosted API by the gateway.
- Worker run reports are kept `runReportRetentionDays` (default 90) in `d365-operations`.

See the [Responsible AI and security FAQ](responsible-ai-faq.md) for what data the service reads and stores.
