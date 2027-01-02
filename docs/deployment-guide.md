# Deployment guide

This guide takes you from nothing to a working installation, for every supported topology, and covers upgrades,
rollback, pausing and teardown. It is a path through the material; each step links to the reference that holds the
details.

| You want to… | Go to |
| --- | --- |
| Use it on your own machine with only your custom models | [A. Developer, local only](#a-developer-local-only) |
| Connect to a server your team already runs | [B. Developer, connected to a hosted server](#b-developer-connected-to-a-hosted-server) |
| Run the server in your own container platform | [C. Self-hosted container](#c-self-hosted-container) |
| Stand up the supported Azure environment | [D. Azure production environment](#d-azure-production-environment) |
| Ship a new server version | [E. Releasing and upgrading](#e-releasing-and-upgrading) |
| Undo a bad release or index | [F. Rollback](#f-rollback) |
| Stop paying for an idle environment | [G. Pause, resume and teardown](#g-pause-resume-and-teardown) |

## Topologies at a glance

| Topology | What runs where | Standard F&O objects | Custom models | Credentials |
| --- | --- | --- | --- | --- |
| **A. Local only** | `gateway` on the developer machine | not known | indexed locally | none (loopback token) |
| **B. Hosted + gateway** | `gateway` (CLI or VS extension) locally, `serve` in Azure | from the hosted bundle | indexed locally, never uploaded | developer key |
| **C. Self-hosted container** | `serve` in your container runtime | from a bundle you provide | via a gateway in front of it | fixed API keys |
| **D. Azure** | App Service API, Windows worker VM, Storage, Key Vault, ACR, Logic App | built nightly by the worker | via developers' gateways | developer keys + admin key |

Full local indexes of `PackagesLocalDirectory` are no longer supported: `index` exits with an explanation. The
standard application is indexed only by the Azure worker. See [architecture.md](architecture.md#11-who-runs-what).

**What standard objects need.** Only a bundle built by the acquisition worker (`acquire`, then `prepare-bundle`)
carries the standard application. The worker downloads the SDK for one application version from the Dev Tools
service, so it needs a Power Platform environment linked to Finance and Operations and an Entra app registration;
topology D also needs an active Azure subscription. Topologies B and C get their standard objects from such a bundle.
A developer with a copy of a bundle's database can set
`D365_GATEWAY_STANDARD_INDEX_DB_PATH` to it ([standard index](hybrid-gateway.md#standard-index)) and get standard objects
on the machine, in local mode too, with no hosted server running. Without any bundle, use topology A: `gateway`
answers your custom models and tells the agent that standard objects are not known, and `doctor` says the same. An optional *standard local index*, built on the developer machine from the SDK
that UDE already downloads there and never holding custom code, is planned.

## Prerequisites

| For | You need |
| --- | --- |
| Every topology | Node.js **24+** (`node --version`), git |
| Developer machine | The folder with your custom models (`<Package>/<Model>/Ax<Type>/*.xml`) — the *custom metadata folder* configured in the Finance Operations Visual Studio extension |
| Visual Studio users | Visual Studio 2022 17.14+ or Visual Studio 2026 |
| Self-hosted container | Docker (BuildKit) and a validated artifact store (see C) |
| Azure | PowerShell 7.2+, Azure CLI with Bicep, GitHub CLI; Owner or User Access Administrator on the target resource group; an alert email; a Power Platform environment linked to F&O; permission to create an app registration |

---

## A. Developer, local only

No server, no key. The gateway indexes your custom models and serves them on `127.0.0.1`.

```bash
git clone https://github.com/EGMamo/D365-FnO-MCP-Server.git
cd D365-FnO-MCP-Server
npm install && npm run build && npm link     # puts d365-fno-mcp-server on PATH

d365-fno-mcp-server setup --non-interactive --mode local --custom-dir "C:\AOSService\PackagesLocalDirectory\MyCustom"
d365-fno-mcp-server doctor
d365-fno-mcp-server gateway
```

`gateway` prints an MCP client entry for `http://127.0.0.1:3101/mcp`; the bearer token is written to a file beside
the custom index (`./.d365/`), never printed. Paste the entry into your client (Copilot, Claude Code, Cursor, Cline —
see [local-agents.md](local-agents.md#2-register-the-two-mcp-servers)).

Developers who only need the gateway can install the smaller developer package instead: `npm run pack:client` writes
`dist-client/d365-fno-mcp-client-*.tgz`; install it with `npm install -g <file>.tgz` and use `d365-fno-mcp`.

## B. Developer, connected to a hosted server

Ask your operator for the hosted URL (`https://<app>.azurewebsites.net/mcp`) and a personal developer key.

### B1. Visual Studio (recommended)

1. Download `D365FnoMcp.Extension.vsix` from the
   [latest release](https://github.com/EGMamo/D365-FnO-MCP-Server/releases/latest) and check its SHA-256 against
   the release notes.
2. Close Visual Studio, double-click the VSIX, start Visual Studio.
3. **Extensions > D365 F&O MCP > Configure Connection...**: server URL, then the key. The key goes to Windows
   Credential Manager.
4. Optionally set the custom models folder so the extension runs the Node hybrid gateway for your code.

Details: [visual-studio-extension.md](visual-studio-extension.md).

### B2. Any MCP client, through the gateway

```bash
# Prefer a key file: a key on the command line shows up in the process list.
d365-fno-mcp-server setup --non-interactive --mode hosted \
  --hosted-url "https://<app>.azurewebsites.net/mcp" \
  --hosted-api-key-file "$HOME/.d365/hosted-api-key" \
  --custom-dir "/path/to/custom/metadata"
d365-fno-mcp-server doctor
d365-fno-mcp-server gateway
```

Register the printed entry. Verify with the `local_index_status` tool, then a `search_symbols` call for a standard
object (`CustTable`) and one of yours: rows are tagged `hosted` and `local`. Routing, privacy rules and failure modes:
[hybrid-gateway.md](hybrid-gateway.md).

### B3. Direct connection (no custom models)

Clients may call the API directly with `X-API-Key`; they then get only the hosted index. See
[README: Transport](../README.md#transport).

---

## C. Self-hosted container

The image (`Dockerfile`) runs `serve` read-only on port **8080** as the unprivileged `node` user. It contains no
index; it stays unready until it has a validated bundle. The CI `docker` job proves both sides: with an empty store
`/live` answers 200 while `/health` and `/mcp` answer 503, and with a small published store the server becomes ready.

### C1. Build

```bash
docker build -t d365-fno-mcp-server:local .
# Behind a private registry or TLS-inspecting proxy, without baking credentials in:
docker build --secret id=npmrc,src=$HOME/.npmrc --secret id=cafile,src=/path/ca.crt -t d365-fno-mcp-server:local .
```

The build downloads the hash-pinned embedding model (`fetch-model`) and checks the knowledge base, so it needs
outbound access to the model host.

### C2. Provide an artifact store

The server serves only bundles that follow the [artifact contract](azure-artifact-contract.md): a store root with
`deployment-pointers.json` and `bundles/<hash>/{manifest.json, d365_index.db, validation-report.json}`. Produce one
with the acquisition worker (`acquire` with `"destination": {"type": "local", "storeRoot": "…"}`) on a Windows
machine that can reach the Dev Tools service, or copy one from an Azure environment's `d365-artifacts` container.

### C3. Run

Local store, mounted into the container:

```bash
KEY=$(openssl rand -hex 32)
docker run -d --name d365-mcp -p 127.0.0.1:8080:8080 \
  -v /srv/d365/artifact-store:/artifacts \
  -e MCP_API_KEYS="alice=$KEY" \
  -e D365_ALLOWED_HOSTS="mcp.example.internal" \
  d365-fno-mcp-server:local
```

Or pull from Azure Blob at start-up with a managed / workload identity (no SAS, no account key):

```bash
docker run -d --name d365-mcp -p 8080:8080 \
  -e D365_ARTIFACT_SOURCE=azure-blob \
  -e D365_ARTIFACT_ACCOUNT_URL=https://<account>.blob.core.windows.net \
  -e D365_ARTIFACT_CONTAINER=d365-artifacts \
  -e D365_ARTIFACT_STORE_PATH=/data/artifacts \
  -e MCP_API_KEYS="alice=$KEY" \
  d365-fno-mcp-server:local
```

Rules that matter in any container platform:

- `D365_ARTIFACT_STORE_PATH` (Blob mode) and `D365_INDEX_DB_PATH` must be on **container-local disk** with room for
  the bundle (and a second copy if they are on different mounts), never on a network share.
- Probe `/live` for liveness and `/health` for readiness; allow several minutes for a large bundle (the image's
  `HEALTHCHECK` uses a 300 s start period).
- Terminate TLS in front of it, set `TRUST_PROXY_HOPS` to the real number of trusted proxies, and set
  `TRUSTED_PROXY_CIDRS` to their exact IP addresses or CIDR ranges.
- Keep `D365_ENABLE_WRITE_TOOLS=0` (the image default) on anything shared: with a mounted store it can be switched
  on, and then every API key can use the write tools. With `azure-blob` the server refuses to start with it.
- For managed developer keys instead of fixed ones, set `MCP_KEY_REGISTRY` (see
  [Developer keys](hosted-deployment.md#developer-keys)).

### C4. Verify

```bash
curl -fsS http://127.0.0.1:8080/live
curl -fsS http://127.0.0.1:8080/health                 # 200 once the index is open
curl -fsS -H "X-API-Key: $KEY" http://127.0.0.1:8080/status
MCP_SMOKE_API_KEY=$KEY node scripts/mcp-deploy-smoke.mjs --url http://127.0.0.1:8080
```

The smoke script expects an Azure Blob–sourced bundle by default; for a local store, judge it by `/status` and an
MCP `get_index_stats` call.

---

## D. Azure production environment

The supported production topology is one Azure resource group per environment, defined by `infra/main.bicep`. What
it creates, its cost profiles and its least-privilege roles are in [infra/README.md](../infra/README.md); the
reasoning is in [azure-resource-guide.md](azure-resource-guide.md).

```text
Operator machine ──azure-deploy.ps1──► Bicep: VNet, Storage, 2× Key Vault, ACR, App Service (+staging),
                                              Windows worker VM, Logic App, Log Analytics, App Insights, alerts
                 ──azure-post-deploy.ps1──► secrets, worker setup, first bundle, scheduler, GitHub trust
GitHub Actions  ──deploy.yml──► image → ACR → staging slot → smoke → two-phase swap → production
```

### D0. Decide and collect

| Item | Example / note |
| --- | --- |
| Tenant ID, subscription ID | `az account list -o table` |
| Resource group, region, environment name | `rg-d365mcp-prod`, `westeurope`, `prod` (names starting `dev` default to the `cheapest` profile) |
| Cost profile | `cheapest` ≈ $290/month (P0v3, Standard SSD, Basic ACR) or `standard` ≈ $470/month (P1v3, Premium SSD, Premium ACR + private endpoint); both include ~3 h/night of worker VM. `minimal` ≈ $120/month for dev only: no private networking or NAT gateway, a Spot worker run weekly, 256 GB disk ([details](../infra/README.md#cost-profiles)) |
| Alert email | goes to the action group |
| Dataverse URL | the Power Platform environment linked to F&O, `https://<org>.crm.dynamics.com` |
| Worker app registration | a dedicated Entra app; its client secret is stored in the worker vault; added as an **application user** with Basic User (not System Administrator) in that environment |
| Trusted proxy addresses | Set `D365_TRUSTED_PROXY_CIDRS` to the comma-separated direct proxy IPs or CIDR ranges seen by the container socket before generating parameters. |
| Worker VM admin password | prompted, or `D365_WORKER_ADMIN_PASSWORD`; never in a parameter file |
| GitHub repository | the repository whose `production` environment will deploy |
| Organization policies | check required tags, allowed regions/SKUs, public network rules — see [Organization policies](../infra/README.md#organization-policies) |

### D1. Option 1 — the guided walkthrough

From a clone of the repository, with `az` and `gh` signed in:

```bash
npm install && npm run build
node dist/src/index.js setup --mode hosted --deploy
```

It checks tools and sign-ins, asks for the values above, shows a summary, deploys only after you confirm, runs the
two scripts below, waits for `/health`, creates the admin key (shown **once** — store it in your password manager)
and your developer key, and writes your `.env`. A failed step prints the script command to resume from. Details:
[Deploy from setup](hosted-deployment.md#deploy-from-setup).

### D2. Option 2 — the scripts, step by step

**1. Infrastructure**

```powershell
./scripts/azure-deploy.ps1 -TenantId <tenant> -SubscriptionId <sub> `
  -ResourceGroup rg-d365mcp-prod -Location westeurope -EnvironmentName prod `
  -AlertEmail ops@example.com -CostProfile standard -WhatIfOnly     # review first
./scripts/azure-deploy.ps1 ...same parameters without -WhatIfOnly...
```

It registers providers, creates the resource group, writes `infra/main.<env>.local.bicepparam` (git-ignored, no
secrets), runs a what-if and asks before deploying. Useful switches: `-UseDeviceCode`, `-Tags @{…}`,
`-ReplaceIncompatible` (profile change), `-PostDeploy` (continue straight into step 2), `-LogLevel Verbose`.

**2. Operator steps** (all through Run Command; the worker needs no RDP or inbound rule)

```powershell
./scripts/azure-post-deploy.ps1 -ResourceGroup rg-d365mcp-prod `
  -DataverseUrl https://contoso.crm.dynamics.com -WorkerApplicationId <app id> -SmokeKeyOnly
```

`-Step All` runs, in order:

| Step | Does | Prompts for |
| --- | --- | --- |
| `PauseScheduler` | keeps the Logic App off while the worker is unprepared | — |
| `SeedApiKeys` | stores `MCP_API_KEYS` in the API vault (with `-SmokeKeyOnly`: only `ci-smoke`) | — (keys go to your clipboard) |
| `SeedWorkerSecret` | stores the Power Platform client secret in the worker vault | the secret |
| `SetupWorker` | data disk, Node.js 24, AzCopy, a build of `master` under `F:\worker\app` | — |
| `PrepareWorker` | proves Dataverse + SDK download access, writes `F:\worker\acquisition.json` | — |
| `FirstAcquisition` | runs one acquisition, verifies the promoted bundle | — |
| `ResumeScheduler` | turns the nightly schedule on | — |
| `GitHub` | trusts this repository's `production` environment (federated credential) and fills its secrets / variables | — |
| `Deploy` | starts the Deploy workflow on `master` and watches it | — |

Until `FirstAcquisition` promotes a bundle, the API **fails closed** (no `/health` 200); that is expected.

**3. Keys**

```bash
# Once, with your own Azure access to the d365-keys container. Shown once.
d365-fno-mcp-server keys reset-admin --registry azure-blob --account-url https://<account>.blob.core.windows.net

# Per developer (or use https://<api>/admin)
D365_MCP_ADMIN_KEY=<admin key> d365-fno-mcp-server keys new alice --server https://<api>
```

Send each key over a channel you trust. Details: [Developer keys](hosted-deployment.md#developer-keys).

### D3. CI/CD configuration

`.github/workflows/deploy.yml` runs on `v*` tags and on manual dispatch, in the GitHub **`production`** environment.
`azure-post-deploy.ps1 -Step GitHub` configures it; to do it by hand:

| Kind | Name | Value |
| --- | --- | --- |
| secret | `AZURE_CLIENT_ID` | deployment output `deployClientId` (federated, no client secret) |
| secret | `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID` | your tenant and subscription |
| secret | `MCP_SMOKE_API_KEY` | the `ci-smoke` entry of the API's `MCP_API_KEYS` secret |
| variable | `RESOURCE_GROUP`, `WEBAPP_NAME`, `ACR_NAME` | resource group, outputs `webAppName`, `registryName` |
| variable | `WORKER_IMAGE` | `true` when the environment has no worker VM (output `workerDeployed` is false): the workflow then also builds the worker image `azure-refresh-bundle.ps1` runs |

The federated credential is created by `scripts/azure-github-trust.ps1` (run it again after moving the repository;
see [moving-the-repository.md](moving-the-repository.md)). Add required reviewers to the `production` environment if
releases need approval.

What a deployment does:

1. Reads the bundle production serves now (`/status`) as the baseline, or takes the `expected_*` inputs.
2. Checks the slot's app settings (`D365_ARTIFACT_SOURCE=azure-blob`, `WEBSITES_ENABLE_APP_SERVICE_STORAGE=false`,
   `D365_ENABLE_WRITE_TOOLS=0`, artifact paths, keys).
3. Builds the image (single-manifest Docker v2, no attestations — App Service rejects OCI indexes), pushes
   `<sha>` and `latest` to ACR.
4. Starts it in the `staging` slot and waits up to 30 minutes for `/health` 200.
5. **Gate 1**: smoke test on staging against the baseline bundle.
6. Swap **preview** (production settings on staging), wait for `/health`, **gate 2**, complete the swap; any failure
   cancels the swap and production is untouched.
7. **Gate 3** on production; if production never becomes ready, swap back.
8. Stops `staging` so only production holds a copy of the index.

An environment on a Basic plan has no staging slot. The workflow sees that and, instead of steps 4 to 8, sets the
new image on production, waits for the restarted container to load the bundle (production answers 503 meanwhile,
about 10 minutes on B1), smoke-tests it and puts the previous image back if it never gets ready or fails the test.
See [Deployment and rollback](../infra/README.md#deployment-and-rollback).

### D4. Post-deployment verification checklist

- [ ] `curl https://<api>/live` → 200, `curl https://<api>/health` → `{"status":"ok"}`.
- [ ] `curl -H "X-API-Key: <key>" https://<api>/status` shows the expected `bundleId`, `pointerRevision` and four-part
      `applicationVersion`.
- [ ] `MCP_SMOKE_API_KEY=<key> node scripts/mcp-deploy-smoke.mjs --url https://<api>` passes.
- [ ] A request without a key gets 401; `https://<api>/admin` accepts only the admin key.
- [ ] Worker: the latest `status.json` is `succeeded`; the Logic App is enabled.
- [ ] Alerts: the action group email is confirmed; no alert is firing.
- [ ] A developer connects through the gateway and sees both `hosted` and `local` rows.
- [ ] Admin key and the generated keys are in the password manager, not in files or chat.

---

## E. Releasing and upgrading

| What | How |
| --- | --- |
| **API server** | Update `CHANGELOG.md`, bump `package.json` if the release is versioned, merge to `master`, then tag: `git tag v0.2.0 && git push origin v0.2.0`. The Deploy workflow does the rest. Manual dispatch can deploy a chosen `image_tag` |
| **Worker** | `azure-post-deploy.ps1 -ResourceGroup <rg> -Step SetupWorker` rebuilds the worker from `master`; rerun `PrepareWorker` if `acquisition.json` must change |
| **Infrastructure** | Rerun `azure-deploy.ps1` with the same parameters. It keeps the running API image and the scheduler state. A hand-run `az deployment` must pass the current `apiImage` and `workerSchedulerEnabled=true`, or it resets them |
| **VS extension** | `git tag extension-v0.2.5 && git push origin extension-v0.2.5` (or run *Release VS extension* on `master`). Plain `major.minor.patch`, always higher than the last; never a `v` prefix, which would deploy the API |
| **Developer package** | `npm run pack:client` and distribute the `.tgz` (not yet on npm) |

**Compatibility on upgrade.** A new server checks each bundle's contract, server version, schema version and required
capabilities at start-up. If a release changes `INDEX_SCHEMA_VERSION` or the required capabilities, run an
acquisition with the new worker build **before** deploying the API, or the new API will refuse the old bundle and
the deployment gates will stop the swap. Schema changes are additive, so a newer API normally reads an older
bundle.

## F. Rollback

| Problem | Roll back | Reference |
| --- | --- | --- |
| A bad **image** | The stopped `staging` slot holds the previous image after a successful deploy: start it, wait for `/health`, swap in two phases, stop it. Or redeploy a known-good SHA tag with the Deploy workflow's `image_tag` input | [infra/README: Deployment and rollback](../infra/README.md#deployment-and-rollback) |
| A bad **index** | `artifact rollback --expected-revision <n>` (pointer swap to the previous bundle, plus a hold so the nightly run does not re-promote). Run it where Storage is reachable — on the worker via Run Command when private networking is on — or with `scripts/rollback.ps1`. Then restart the web app | [README: Artifact operator workflow](../README.md#artifact-operator-workflow) |
| End the hold | `artifact promote --bundle-id … --expected-revision <n>` or `artifact clear-rollback` | same |

A replica switches bundles only when it restarts; `/health` answers 503 while it reloads. To stay available, load
the rolled-back bundle in `staging` and swap, as for an image.

## G. Pause, resume and teardown

- **Pause**: `./scripts/azure-pause.ps1 -ResourceGroup <rg> -WhatIfOnly`, then without `-WhatIfOnly`. Deletes compute,
  NAT, private endpoints, alerts and the GitHub trust; keeps storage (bundles), vaults, identities, registry, logs
  and network. Costs drop to roughly storage plus registry.
- **Resume**: `azure-deploy.ps1` with the same group and environment name (it redeploys the image recorded at pause
  time), then `azure-github-trust.ps1`, then `azure-post-deploy.ps1 -Step SetupWorker,PrepareWorker` and
  `-Step ResumeScheduler` if scheduled runs were on. No acquisition is needed for the API to come back.
- **Teardown**: delete the resource group. Key Vault names stay reserved for 90 days (purge protection), so reuse a
  different environment name or wait. Remove the GitHub `production` environment and the worker app registration.

Details: [infra/README: Pausing an environment](../infra/README.md#pausing-an-environment).

## Troubleshooting deployments

| Symptom | Likely cause | Check |
| --- | --- | --- |
| `/health` stays 503 after a fresh deploy | No bundle promoted yet | Run `FirstAcquisition`; `artifact status --verify` |
| Container exits with `Artifact startup failed; refusing to serve` | Bundle invalid, incompatible, or disk too small | App Service log stream; manifest sizes vs instance disk (15 GB shared per instance) |
| Staging never gets ready during a deploy on `cheapest` | P0v3 memory shared by both slots | Set `apiPlanSku=P1v3` |
| `Unsupported image manifest` | Image pushed with attestations / OCI index | Build with `provenance: false`, `sbom: false` as the workflow does |
| Deploy workflow cannot sign in | Federated credential missing (after pause or repository move) | `scripts/azure-github-trust.ps1 -ResourceGroup <rg>` |
| Deployment denied at preflight | Organization policy | `azure-deploy.ps1` prints the policy; see [Organization policies](../infra/README.md#organization-policies) |
| `PrepareWorker` reports a missing privilege | Worker application user lacks a role | Add the privilege through a custom role in the Power Platform environment |
| Production restarts unexpectedly while you change the staging image | `az webapp config container set --slot` also rewrites production's app settings | Patch the slot's `config/web` with `az rest`, as the Deploy workflow does |

For running-system incidents see the [operations runbook](operations-runbook.md).
