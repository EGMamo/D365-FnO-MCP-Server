# Hosted deployment

The production service has two trust zones: a private index-acquisition worker and a public
read-only MCP API. Developer workstations do not build or upload production indexes.

## Target architecture

```text
Scheduled Azure worker
  Entra workload identity / service principal
       |
       | Dev Tools service: download the X++ SDK and assets for the environment's version
       v
per-version source cache -> new run work directory
  parse -> build SQLite -> import approved data -> validate
       |
       | emit immutable, content-addressed bundle
       v
artifact store + atomic active/previous pointer
       |
       | validate -> copy to local sibling -> atomic local activation
       v
read-only MCP API -> HTTPS/API key -> Visual Studio gateway -> Copilot
```

The worker and API use separate identities. The API identity has read-only access to promoted
artifacts and cannot acquire SDK packages or promote candidates. The worker has no public MCP
endpoint.

## Index lifecycle

1. Authenticate noninteractively. Prefer managed identity where the acquisition endpoint supports
   it; otherwise store the Entra application secret in Key Vault and grant only the worker access.
2. Download SDK assets once per version into the worker's private cache and record non-secret
   source provenance. Each run builds its candidate in a new work directory.
3. Build a new SQLite database. Never update the active database in place.
4. Validate SQLite integrity, schema version, required metadata, object counts, source-path
   sanitization, four-part D365 application version, capability completeness and source hashes.
5. Stop promotion on any failed check and retain the current active index.
6. Finalize an immutable bundle containing the database, manifest and validation report.
7. Atomically update the active/previous pointer document with optimistic concurrency. Keep every
   referenced bundle for rollback.
8. Restart or slot-swap the API. With `D365_ARTIFACT_SOURCE=azure-blob`, each replica listens
   unready, reads the active pointer with managed identity and pins its ETag, downloads the
   immutable bundle to local disk, validates it, atomically activates the local copy and reports
   ready on `/health` only after a representative query. See the README section "Hosted startup
   from Azure Blob".

## Scheduled acquisition worker

Run one private worker cycle with:

```powershell
node F:\worker\app\dist\src\index.js acquire --config F:\worker\acquisition.json --run-id scheduled-2026-10-04
```

The scheduler supplies a stable, unique run ID. Reusing an ID after success is a no-op; reusing one
after failure removes the incomplete work directory and starts a numbered retry. Each run writes
`<runsRoot>/<runId>/status.json` with acquire, build, bundle, validate, publish and cleanup phase
states. The status document is the validation evidence: it includes the immutable bundle ID,
individual validation checks and the promoted pointer revision. The run's `work` directory is
removed after success, failure, cancellation or timeout unless `retainWorkDirectory` is explicitly
enabled for a secured diagnostic environment.

`scripts/azure-post-deploy.ps1 -Step PrepareWorker` writes the configuration for the Azure worker.
It has this shape:

```json
{
  "runsRoot": "F:\\worker\\runs",
  "sourceDatabase": "d365_index.db",
  "bundleOptionsFile": "bundle-options.json",
  "timeoutMs": 19800000,
  "acquire": [
    {
      "name": "acquire-ude-sources",
      "executable": "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      "args": ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-File", "F:\\worker\\app\\scripts\\worker\\acquire-ude-sources.ps1",
        "-TenantId", "<tenant>", "-ApplicationId", "<app>",
        "-DataverseEnvironmentUri", "https://contoso.crm.dynamics.com",
        "-SecretName", "power-platform-client-secret", "-CacheRoot", "F:\\worker\\cache",
        "-SourcesFile", "${WORK_DIR}\\sources.json"]
    }
  ],
  "build": [
    {
      "name": "prepare-bundle",
      "executable": "C:\\Program Files\\nodejs\\node.exe",
      "args": ["F:\\worker\\app\\dist\\src\\index.js", "prepare-bundle",
        "--sources", "${WORK_DIR}\\sources.json", "--db-path", "${SOURCE_DB}",
        "--bundle-options", "${BUNDLE_OPTIONS_FILE}"]
    }
  ],
  "destination": {
    "type": "azure-blob",
    "accountUrl": "https://example.blob.core.windows.net",
    "containerName": "d365-artifacts",
    "managedIdentityClientId": "<worker identity client id>"
  }
}
```

`acquire-ude-sources.ps1` reads the Power Platform client secret from the worker Key Vault with the
worker's managed identity, asks Dataverse for the environment's Finance and Operations version, and
downloads the X++ SDK (`systemmetadata`, the package `pac tool xpp install` uses), the Visual Studio
tools VSIX and the cross-reference backup for that version from the Dev Tools service. It keeps the
extracted SDK per version under `F:\worker\cache\<version>\PackagesLocalDirectory`, so a run for an
unchanged version downloads nothing, and writes `sources.json` with each file's size and SHA-256.
`prepare-bundle` indexes that SDK and writes the bundle options with that provenance. Nothing needs
PAC, RDP or a signed-in user. By default the cross-reference backup is recorded but not imported:
restoring it needs a SQL Server, so such bundles carry no XRef usages, the hosted
`get_usage_snapshot_status` tool reports `not-imported`, and an empty `find_usages` result does not
prove that an object is unused. `prepare-bundle --import-xref` imports it: it restores the backup
into the SQL Server that `D365_XREF_CONNECTION_STRING` names (the login must be allowed to create a
database) and reads it into the index before the bundle is made; a failed restore or import fails the
build. The container refresh does this with `azure-refresh-bundle.ps1 -StandardUsages On`, which
runs a SQL Server beside the worker for the length of the run (see
[Lowest cost](../infra/README.md#lowest-cost-no-worker-vm-basic-plan)). The worker VM has no SQL
Server and does not import. Local operators can still restore the
backup to a SQL Server and run `index-xref` against it when they build their own index. The README's
section "The standard application's references" has the commands and the measured size and time.

`PrepareWorker -LogLevel <level>` (or `-Verbose`, `-Debug`) adds `-LogLevel <level>` to the acquire
step's `args` and an `env` with the matching `MCP_LOG_LEVEL` (`ERROR`, `WARN`, `INFO`, or `DEBUG` for
`Verbose` and `Debug`) to the build step, so scheduled runs log at that level. No level prints the
client secret, a token or a SAS query string.

Without `policy`, the worker applies the API's startup checks: this server's version, its index
schema version, and the capabilities the indexer covers completely (none yet, see
`src/indexer/capabilityCoverage.ts`).

Command placeholders are limited to `${RUN_DIR}`, `${WORK_DIR}`, `${SOURCE_DB}` and
`${BUNDLE_OPTIONS_FILE}`. A custom pipeline (`-Step UploadConfig -AcquisitionConfig <file>`) must
write the source database and a `CreateArtifactBundleOptions` JSON document at the configured
relative paths. Commands run without a shell, so name an `.exe` (`powershell.exe`, `node.exe`)
rather than a `.cmd` wrapper. Read credentials at run time from the worker Key Vault (for example
with `F:\worker\bin\Get-WorkerSecret.ps1`); never put secrets, connection strings, SAS URLs or
tokens in arguments, `env` values (stored literally in the file) or the bundle-options document. Each step's output is kept in `<runsRoot>\<runId>\logs`; `SetupWorker`
limits the worker folder to SYSTEM and Administrators, and steps must still not print credentials.

`destination.type` may be `local` with `storeRoot`, or `azure-blob` with `accountUrl`,
`containerName`, and optional `managedIdentityClientId`. Azure publication obtains the existing
acquisition lease, uploads and verifies the immutable bundle, then conditionally promotes the
pointer. Local publication performs the same validate-before-pointer-update sequence. Cancellation
(`SIGINT`/`SIGTERM`) and the run timeout stop the current child process, skip publication, preserve
the active pointer and still execute cleanup.

The repository retains reusable `indexSnapshot` and `indexActivation` primitives for candidate
validation and same-volume atomic replacement. It also implements the local versioned
[Azure artifact contract](azure-artifact-contract.md), producer/consumer and pointer semantics. The
retired manifest download, `publish-index`, `pull-index`, direct upload routes and Visual Studio index
builder are removed.

## API configuration

The hosted API needs:

- `MCP_TRANSPORT=http`
- `MCP_KEY_REGISTRY=azure-blob`, `MCP_KEY_REGISTRY_ACCOUNT_URL=<blob endpoint>` and
  `MCP_KEY_REGISTRY_CONTAINER=d365-keys`: where the developer keys live (see [Developer keys](#developer-keys))
- `MCP_API_KEYS=name=<32+ character key>,...` for fixed keys (the template keeps the deploy smoke key `ci-smoke` here)
- `D365_ARTIFACT_STORE_PATH=<mounted or synchronized immutable artifact-store root>` (required; `serve` does not
  start without it)
- `D365_INDEX_DB_PATH=<container-local path where the active database is placed>`
- `D365_ENABLE_WRITE_TOOLS=0`
- `TRUST_PROXY_HOPS=<actual trusted proxy hop count>`
- `TRUSTED_PROXY_CIDRS=<comma-separated proxy IPs or CIDR ranges>`; required when the hop count is positive

It does not accept `D365_INDEX_URL`, upload keys, publish SAS URLs or index packages from clients.
Health becomes ready only after a valid active database is available.
Startup validates the entire bundle referenced by the
active pointer, stages its database at `D365_INDEX_DB_PATH`, and opens that local file read-only. If
there is no active validated bundle yet, the API keeps its listener live but unready and retries
activation every 10 seconds; health remains 503 and authenticated MCP requests are refused until
validation succeeds. Any contract, compatibility, capability, checksum or SQLite failure aborts
startup and leaves the previous local snapshot untouched.

## Client connection

The Visual Studio extension is the preferred client. It stores the hosted key in Windows Credential
Manager, starts a loopback gateway, writes that gateway to `.mcp.json`, forwards the installed SDK
version and merges local workspace tools into the hosted tool list. See
[Visual Studio extension](visual-studio-extension.md).

Other clients may connect directly to `https://<api>/mcp` with `X-API-Key`, but they do not receive
Visual Studio workspace tools.

To see what a server is serving, ask it. Any valid key works. Probes belong on `/live` (liveness) and
`/health` (readiness), which are not rate limited: `/status` spends the same rate-limit budget as the MCP
routes.

```bash
curl -H "X-API-Key: $D365_MCP_API_KEY" https://<api>/status
```

The answer names the application version and build time of the index, the bundle id, pointer
revision and creation time of the bundle this replica activated at startup, and the server version.
It answers while a replica is still starting. See [Transport](../README.md#transport) for the fields.

## Deploy from setup

`d365-fno-mcp-server setup`, answered **Hosted**, then **No: deploy one now** (or
`setup --mode hosted --deploy`), walks through a first deployment from a clone of this repository:

1. It checks the Azure CLI, PowerShell 7 and the GitHub CLI, and that you are signed in to Azure and GitHub. It
   never signs in for you.
2. It asks for the subscription, region, environment name, resource group, cost profile (`minimal` about $120 a
   month for dev only, `cheapest` about $290, `standard` about $470, the worker VM included), an alert email, the Dataverse URL of the environment linked
   to Finance and Operations, the worker app registration's application ID, the GitHub repository, and the name of
   your own developer key. Enter the verified direct proxy IPs or CIDRs seen by the container socket when prompted. For unattended
   deployment, pass `--trusted-proxy-cidrs` or set `D365_TRUSTED_PROXY_CIDRS`. Separate entries with commas.
3. It shows all of it and deploys only after you confirm. Then it runs `scripts/azure-deploy.ps1` and
   `scripts/azure-post-deploy.ps1 -SmokeKeyOnly`; PowerShell asks for the worker VM password and the worker app
   secret itself. The worker pulls the sources from Dataverse and builds the standard index: nothing is indexed
   from a local `PackagesLocalDirectory`.
4. It waits for `/health`, checks HTTPS on `/admin/` before changing keys, gives you Storage Blob Data Contributor on the `d365-keys` container, makes the admin key
   (shown once) and your developer key, and writes your `.env` as for an already deployed server.

A failed step stops the walkthrough and prints the script command to resume from it.

## Developer keys

Developers never create keys. The operator does, on the server itself, with the **admin key**; there is no
Microsoft sign-in for it. The server keeps only a SHA-256 fingerprint of each key, in `key-registry.json` in the
`d365-keys` container, which its managed identity can read and write and nothing else of its can change.

A replica that cannot refresh the registry for 60 seconds reports unready, drops registry sessions and
refuses registry credentials until a fresh read succeeds. After an admin reset, retry pending key changes
with the new admin key. The initial read allows up to two minutes for storage retries. A snapshot
older than the freshness limit must be read again before it can be used. When a key write loses its
reply, the server checks for the generated fingerprint before returning the one-time key. If storage
also prevents confirmation, check the registry before reissuing the key.

1. Make the admin key once, with your own Azure access to that container (the deploy walkthrough does this):

   ```bash
   d365-fno-mcp-server keys reset-admin --registry azure-blob --account-url https://<account>.blob.core.windows.net
   ```

   It is shown once. Keep it in your password manager. Running it again replaces it and keeps the developer keys.
2. Create a key per developer, from the page or the command:
   - `https://<api>/admin`: paste the admin key, then **New key**, **Revoke**.
   - `D365_MCP_ADMIN_KEY=<admin key> d365-fno-mcp-server keys new alice --server https://<api>`
     (also `keys list` and `keys revoke alice`). The admin key is read from `D365_MCP_ADMIN_KEY`,
     `--admin-key-file` or a hidden prompt, never from a command-line value.
3. Send the key to the developer over a channel you trust. They run
   `d365-fno-mcp setup --mode hosted --hosted-url https://<api>/mcp` and paste it.

A new key works at once. A revoked key gets `401` at once on the replica that revoked it and within about
5 seconds on every other one, and the sessions it opened are closed. Admin requests are rate limited
(20 a minute per address), served over HTTPS only (the app's own TLS socket, a trusted proxy's `https`
report with a local peer, or this machine), and logged with the key name and the action, never a key.

## Operations

| Task | Action |
| --- | --- |
| Refresh | Run the scheduled worker; promotion occurs only after validation |
| Roll back | Swap the active/previous pointer to the retained validated bundle and signal the API |
| Issue or revoke client access | `keys new <name>` / `keys revoke <name>` with the admin key, or the `/admin` page; no restart |
| Replace the admin key | `keys reset-admin --registry azure-blob --account-url <url>` (needs your Azure access to `d365-keys`) |
| Rotate acquisition credentials | Add a new Key Vault secret version, update the worker, verify, then retire the old credential |
| Smoke-test a deployment | `MCP_SMOKE_API_KEY=<key> node scripts/mcp-deploy-smoke.mjs --url https://<host> [--expect-bundle-id sha256:… --expect-pointer-revision <n> --expect-app-version <a.b.c.d> --expect-usage-status not-imported]`: one MCP session (initialize, `get_index_stats` from an `azure-blob` artifact, `get_table_schema` for `CustTable`), always closed with `DELETE /mcp`. The deploy workflow runs it on staging before and after the swap preview and on production after the swap, against the bundle production served when the run started (or the `expected_*` inputs), and cancels or reverses the swap on a failure |
| Check what is live | `GET /status` with a key: bundle id, pointer revision, application version and build time of what this replica activated at startup |
| Diagnose mismatch | Read `index.applicationVersion` from `GET /status` (or `get_index_stats`) and compare it with the client's `X-D365-Client-Sdk-Version` |
| Diagnose candidate failure | Inspect worker logs and validation report; do not alter the active database |

The operator CLI can publish and control the same immutable Blob artifact store without
upload keys or SAS URLs:

```bash
d365-fno-mcp-server artifact publish --bundle-dir ./artifact-store/bundles/<bundle-hash>
d365-fno-mcp-server artifact status --verify --json
d365-fno-mcp-server artifact promote --bundle-id sha256:<bundle-hash> --expected-revision <revision>
d365-fno-mcp-server artifact rollback --expected-revision <revision>
```

`promote` and `rollback` require the pointer revision read by the operator. A stale revision
fails closed through both the revision check and Azure Blob conditional ETag write. The CLI uses
`DefaultAzureCredential`; set `D365_ARTIFACT_MANAGED_IDENTITY_CLIENT_ID` only when a user-assigned
managed identity is required.

`infra/main.bicep` provisions the API (with a staging slot), the scheduled Windows worker, the
artifact store, registry, vaults, identities, monitoring and private networking; see
[infra/README.md](../infra/README.md). Do not deploy the legacy SAS/manifest topology from an older
checkout.
