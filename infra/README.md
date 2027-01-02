# Azure infrastructure

`main.bicep` provisions one environment of the hosted service into an existing resource group,
following the [Azure resource guide](../docs/azure-resource-guide.md) and the
[Azure artifact contract](../docs/azure-artifact-contract.md).

## Deploy with the scripts

Two PowerShell 7 scripts deploy an environment into any tenant and subscription. Neither contains
a tenant, subscription or resource name: they take them from parameters or the Azure CLI context.

```powershell
$env:D365_TRUSTED_PROXY_CIDRS = '<comma-separated direct proxy IPs or CIDR ranges seen by the container socket>'
# Infrastructure: sign-in, providers, resource group, generated parameters, what-if, deploy.
./scripts/azure-deploy.ps1 -TenantId <tenant-id> -SubscriptionId <subscription-id> `
  -ResourceGroup <resource-group> -Location <region> -EnvironmentName <env> -AlertEmail <address>

# Operator steps after the first deployment (see below). Reads every name from the deployment outputs.
# Without -DataverseUrl and -WorkerApplicationId it stops after setting up the worker VM.
./scripts/azure-post-deploy.ps1 -ResourceGroup <resource-group> -DataverseUrl https://<org>.crm.dynamics.com `
  -WorkerApplicationId <app id>
```

`azure-deploy.ps1` writes `infra/main.<env>.local.bicepparam` (git-ignored, no secret values). On a
redeploy it keeps the running API image, the cost profile, the App Service plan size and whether the
environment has a worker VM, unless you pass another value. With a worker VM it prompts for the VM
password without echo unless `D365_WORKER_ADMIN_PASSWORD` is set. It asks before deploying. `-WhatIfOnly` stops after the
what-if; `-PostDeploy` continues straight into `azure-post-deploy.ps1`. Add `-UseDeviceCode` to sign
in with a device code (`az login --use-device-code`) instead of a browser, for example over SSH or
when the browser sign-in is blocked. Both scripts document their
parameters in `Get-Help`.

Verify the direct proxy peers for each environment with your network administrator. Use the
container’s socket peer (`req.socket.remoteAddress`). The public app address, DNS records,
outbound IPs and forwarded headers do not identify that peer. If a platform proxy uses a
link-local address, confirm its identity and scope independently. Never trust the whole
link-local range. Include only dedicated proxy addresses. The server rejects IPv4 and IPv6 /0 ranges. After deployment and after
front-end changes, check that an HTTPS HEAD request to `/admin/` returns 200 with key administration
enabled. The guided deployment checks this before resetting the admin key. A 403 with a healthy
`/health` endpoint can indicate that the proxy address or TLS forwarding changed. The server logs
`Ignored forwarding headers from an unlisted peer` at most once per minute. Verify any logged peer
independently before updating the list, then redeploy and repeat the check.

The minimal profile defaults to a Spot worker. Set `-WorkerPriority Regular` on
`azure-deploy.ps1` to choose Regular instead. If Azure reports an allocation/capacity failure for
the Spot VM, the script explains how to retry with Regular rather than silently increasing cost.
With `-ParameterFile`, set `param workerPriority = 'Regular'` (or `'Spot'`) in that file.

Both scripts take `-LogLevel Error|Warning|Info|Verbose|Debug` (default `Info`); `-Verbose` and
`-Debug` also work. `Verbose` adds each az command, the values behind each decision and step
timings, and passes `--verbose` to az; `Debug` adds internal values and passes `--debug`. Calls that
send or return a secret (the deployment that carries the worker password, Key Vault tokens, your
`-AcquisitionConfig`) never get those az flags, because `az --debug` logs whole requests and
responses. `Error` prints only errors and what the questions ask about. On `azure-post-deploy.ps1`
a level you pass also applies to the Run Command scripts on the worker, and `PrepareWorker` records
it in `acquisition.json`, so `acquire-ude-sources.ps1`, AzCopy and the Node worker use it in the
first and the scheduled acquisitions. Run `PrepareWorker` again without a level to go back to the
default; a worker set up before this option needs `SetupWorker` first.

To deploy by hand instead, run a what-if first and review it:

```bash
export D365_WORKER_ADMIN_PASSWORD='<from your secret store>'
export D365_TRUSTED_PROXY_CIDRS='<exact direct proxy IPs or CIDR ranges seen by the container socket>'
az deployment group what-if -g <resource-group> -p infra/main.dev.bicepparam
```

Do not restore or deploy the old `D365_INDEX_URL`, `D365_INDEX_UPLOAD_KEYS` or
`D365_INDEX_PUBLISH_URL` topology.

## Cost profiles

`costProfile` picks the sizing without changing the architecture. `azure-deploy.ps1 -CostProfile`
sets it, defaulting to `cheapest` for environment names starting with `dev` and `standard`
otherwise; `main.dev.bicepparam` uses `cheapest`.

| Setting | `standard` | `cheapest` | `minimal` (dev only) |
| --- | --- | --- | --- |
| App Service plan (`apiPlanSku` overrides) | P1v3, 8 GB | P0v3, 4 GB | P0v3, 4 GB |
| Worker OS and data disks (`workerDiskType` overrides) | Premium SSD | Standard SSD | Standard SSD |
| Worker data disk (`workerDataDiskSizeGb` overrides) | 512 GB | 512 GB | 256 GB |
| Worker VM (`workerPriority` overrides) | Regular | Regular | Spot, deallocated on eviction |
| Acquisition runs (`workerScheduleWeekDays` overrides) | Daily | Daily | Sundays; no freshness alert |
| Container registry | Premium with a private endpoint | Basic, no private endpoint; the API pulls with its identity over the public endpoint | As `cheapest` |
| Private networking (`enablePrivateNetworking`) | On | On | Off |
| Worker egress | NAT gateway | NAT gateway | Public IP on the worker NIC; the subnet NSG still denies all inbound |
| `/live` availability test | 3 locations every 5 minutes | 2 locations every 15 minutes | As `cheapest` |

The rough monthly cost in West Europe at list prices is about $470 for `standard` and $290 for
`cheapest`, with the worker VM running about 3 hours a night, and about $120 for `minimal`, most of
it the P0v3 plan and the worker disks. `workerLicenseType=Windows_Server` applies Azure Hybrid
Benefit to the worker in any profile (Windows Server licences with Software Assurance, or a Dev/Test
subscription) and bills it at the Linux rate.

`minimal` trades away things production needs: Storage and Key Vault accept public traffic (still
Entra ID only), a Spot eviction fails that run (the failed-run alert fires and the next scheduled
run retries), and the index can be up to a week old. If Spot capacity is unavailable while deploying,
choose `-WorkerPriority Regular`; this costs more but avoids Spot-capacity allocation failures. Log
alerts cannot look back more than 2 days, so with runs on fewer than every day the freshness alert is not deployed.
Pass `workerScheduleWeekDays` with all seven days to get daily runs and the alert back. P0v3 is the smallest plan with slots; the
staging slot shares its 4 GB during a deployment, so if the memory alert fires or the slot fails
to become ready, set `apiPlanSku=P1v3`. Private DNS zones are deployed only when private networking
and its private endpoints are enabled.

Moving an existing environment to `minimal`: a VM cannot change priority, a disk cannot shrink,
and an incremental deployment would leave the NAT gateway and private endpoints billing. Run
`azure-pause.ps1` first, which deletes exactly those, then `azure-deploy.ps1 -CostProfile minimal`
as the resume; `azure-deploy.ps1` stops with that advice when it finds them. The worker needs
`azure-post-deploy.ps1 -Step SetupWorker,PrepareWorker` afterwards, as after any resume.
Fresh minimal deployments do not create private DNS zones. An older minimal deployment redeployed
incrementally may still have the three zones from its earlier private-networking configuration:
incremental deployments do not delete resources omitted from the template, and `azure-pause.ps1`
keeps DNS zones. After confirming no remaining private endpoint or other workload uses them, remove
their virtual network links and then the zones:

```powershell
$resourceGroup = '<resource-group>'
$zones = @('privatelink.blob.core.windows.net', 'privatelink.vaultcore.azure.net', 'privatelink.azurecr.io')
foreach ($zone in $zones) {
    $links = az network private-dns link vnet list -g $resourceGroup -z $zone --query '[].name' -o tsv
    foreach ($link in $links) {
        az network private-dns link vnet delete -g $resourceGroup -z $zone -n $link --yes
    }
    az network private-dns zone delete -g $resourceGroup -n $zone --yes
}
```

These are the public Azure zone names; use the actual names from
`az network private-dns zone list -g <resource-group>` in other Azure clouds.

Moving an existing environment between `standard` and `cheapest`: the plan, registry SKU and availability test
update in place, but a disk's type only changes while the VM is deallocated, and a Premium registry
cannot drop to Basic while it has a private endpoint. `azure-deploy.ps1` detects both and stops;
rerun it with `-ReplaceIncompatible` to convert them (disk contents and images are kept).
`-RemoveExistingResources` instead deletes every resource in the group except the Key Vaults (purge
protection reserves vault names for 90 days) before deploying. It lists them and requires typing the
resource group name, even with `-Yes`; storage bundles, registry images and the worker disks are
lost, so run `azure-post-deploy.ps1`, the Deploy workflow and a first acquisition again afterwards.

## Lowest cost: no worker VM, Basic plan

For a dev environment where cost matters more than automation, two parameters remove the two largest
fixed costs of `minimal`:

```powershell
./scripts/azure-deploy.ps1 -ResourceGroup <group> -EnvironmentName <env> -CostProfile minimal -Worker None -ApiPlanSku B1
./scripts/azure-post-deploy.ps1 -ResourceGroup <group> -DataverseUrl https://<org>.crm.dynamics.com `
  -WorkerApplicationId <app id> -LabelLanguages en-US,de
```

`-Worker None` writes `deployWorker = false` and asks for no VM password; `-ApiPlanSku` writes
`apiPlanSku`. `-Worker None` needs the `minimal` profile: the container that builds the bundle runs
outside the VNet and cannot reach a vault and a storage account behind private networking, so the
script refuses the combination. A later `azure-deploy.ps1` without those switches keeps both, so a redeploy never adds
the VM or moves the plan back by accident (`-Worker Vm` and another `-ApiPlanSku` change them). An
incremental deployment deletes nothing: when a worker VM from an earlier deployment still exists, the
script says so and names `azure-pause.ps1`, which deletes it. `azure-post-deploy.ps1` sees that there
is no worker VM and runs other steps (see [Operator steps](#operator-steps-outside-the-template)),
and the Deploy workflow sees that there is no staging slot (see
[Deployment and rollback](#deployment-and-rollback)).

| Parameter | What it leaves out | What you do instead |
| --- | --- | --- |
| `deployWorker = false` | The worker VM, its two disks (billed while deallocated), its public IP and the scheduler. `workerAdminPassword` is not needed. | `scripts/azure-refresh-bundle.ps1` runs the same acquisition in a container that exists only for the run, when the environment gets a new Finance and Operations version (below). Nothing refreshes the index on a schedule, and the worker alerts are not deployed. |
| `apiPlanSku = 'B1'` (or `B2`, `B3`) | The staging slot: Basic plans have none. | A new image restarts production, which answers `/health` 503 while it loads the bundle again (about 10 minutes on B1). The Deploy workflow does that itself when it finds no slot, and puts the previous image back if the new one never gets ready or fails the smoke test. |

List prices in Sweden Central in December 2026, per month: B1 $13, B2 $26, B3 $52 against $65 for
P0v3; the worker's disks $29 (256 GB and 127 GB Standard SSD) plus its run hours. What stays billed
around the clock is the plan, the Basic registry ($5), storage by GB and the availability test.
The worker identity, its vault and its storage roles are still created, so a later redeploy with
`deployWorker = true` adds the VM.

**Refreshing the bundle inside Azure.** `scripts/azure-refresh-bundle.ps1` starts the worker image
(`Dockerfile.worker`: the server image plus PowerShell 7 and the acquire scripts) once in Azure
Container Instances, in the environment's region. The container runs the same steps as the worker
VM: download for the environment's version, index, bundle, validate, upload and promote. Then it
stops. Your machine only starts it and prints its log, so the SDK and the bundle (several GB each)
never cross your own connection.

```powershell
# First run: the settings azure-post-deploy.ps1 -Step PrepareWorker would have asked for.
./scripts/azure-refresh-bundle.ps1 -ResourceGroup <group> -DataverseUrl https://<org>.crm.dynamics.com `
  -WorkerApplicationId <app id> -LabelLanguages en-US,de
# Later runs: the settings are read from the resource group's tags.
./scripts/azure-refresh-bundle.ps1 -ResourceGroup <group>
```

`-StandardUsages On` also puts the compiler's cross-references of the standard application into the
bundle, so the hosted `find_usages` answers for Microsoft's code. For the length of the run a SQL
Server (`mcr.microsoft.com/mssql/server:2025-latest`, the free Express edition, which takes a
database of up to 50 GB) runs in the same container group. It restores the SDK's cross-reference
backup from the worker's volume, and `prepare-bundle --import-xref` reads it into the index. The SQL
Server is reached on localhost only (the group has no address), its password is made for the run and
passed as a secure value, and it is deleted with the group. Running it accepts Microsoft's license
terms for that image. The choice is saved with the other settings; `-StandardUsages Off` turns it off
again. It takes 1 vCPU and 3 GB of the group's 4 vCPU and 16 GB.

Measured on SDK 10.0.2919.42 (Sweden Central, December 2026): 30,060,769 references, and the bundle
grew from 3.7 GiB to 4.6 GiB. Two runs took 59 and 101 minutes and cost about $0.26 and $0.45 (without
the references: 21 minutes, about $0.10). The import was most of the difference, 14 minutes in one
run and 40 in the other: its speed follows the disk the container group happens to get. The restored
database is dropped as soon as it is read, which left 14 GB of the group's 49 GB free at the lowest
point. On a B1 plan the hosted `find_usages` then answered for standard code in 0.1 to 0.9 seconds,
with the plan's memory where it was before.

- **Needs:** PowerShell 7 and an Azure CLI sign-in that can create a container group in the resource
  group, and once, on the first run, register `Microsoft.ContainerInstance` in the subscription and
  give the worker identity `AcrPull` on the registry (Owner or User Access Administrator). The
  client secret of the worker's app registration must be in the worker vault as
  `power-platform-client-secret`, as for the worker VM. `-SubscriptionId` names the subscription;
  the Azure CLI's default subscription is never changed.
- **Image:** the worker image must be in the registry under the tag the web app runs, or the tag
  you pass as `-ImageTag`. `acr-build.yaml` builds it together with the server image (below), and so
  does the Deploy workflow when the `production` environment's `WORKER_IMAGE` variable is `true`
  (`azure-post-deploy.ps1 -Step GitHub` sets it for an environment without a worker VM), so the
  bundle is written by the code that serves it.
- **Identity and secrets:** the container runs as the worker identity the template creates. It reads
  the client secret from the worker vault and writes to the artifact containers with that identity.
  No key, password or secret is passed to the container, stored in its definition or printed.
- **Time and cost:** a run on SDK 10.0.2919.42 with five label languages took 21 minutes from start
  to a promoted 3.7 GiB bundle (measured in Sweden Central, December 2026): download 5 min,
  extraction 3 min, index 7 min, bundle 3 min, validation and publishing 2 min. It is billed per
  second while it runs, at the list price of 4 vCPU and 16 GB (about $0.27 an hour there; `-Cpu`
  and `-MemoryGb` change the size): that run used 1.41 vCPU hours and 5.63 GB hours, about $0.10.
  Nothing stays deployed between runs: the container group is deleted after a successful run. After
  a failed run it is kept, stopped and not billed, so `az container logs` still shows what
  happened; the script prints the command that deletes it.
- **Limits:** a container group has 50 GB of disk, enough for one version, and that disk is slow at
  many small writes (about 75 a second, measured). So the run extracts only the files the index
  reads from the SDK zip (`-IndexedFilesOnly`) and builds the index in memory, writing the database
  once at the end (`prepare-bundle --in-memory`); the default 16 GB of memory covers a full SDK with
  five label languages (the run above never had less than 22 GB of disk free). Without those two
  switches the same run was stopped after 97 minutes, before it had published. There is no cache
  between runs, so every run downloads the SDK again, inside Azure. The run is stopped after
  `-TimeoutMinutes` (180).
- **After the run:** the script restarts the web app, which answers `/health` 503 while it loads the
  new bundle, and waits until it answers 200. `-NoRestart` leaves the app on the bundle it has
  loaded, for example when a new image is about to be deployed anyway (the Deploy workflow pins the
  bundle production serves when it starts, so give it the new bundle as its `expected_*` inputs
  then). The previous bundle stays the
  rollback target (`artifact rollback`).

Only Microsoft's standard code belongs in a hosted bundle: the acquire step downloads it from
Dataverse and never reads a folder of your own models.

**Publishing a bundle from an operator machine instead.** `acquire` also runs on your own machine,
which then downloads the SDK and uploads the bundle over its own connection: plan for hours on a
home line, against minutes of transfer inside Azure. It needs PowerShell 7, Node.js 24, a build of
this repository and an Azure CLI sign-in that holds Storage Blob Data Contributor on the storage
account and Key Vault Secrets User on the worker vault. Write an `acquisition.json` like the one
`azure-post-deploy.ps1` writes (`New-AcquisitionConfig`), with local paths, `pwsh` as the executable
of the acquire step, `-SecretHelper` pointing at a script that prints the secret
(`az keyvault secret show --vault-name <worker vault> --name $Name --query value -o tsv`), and
`destination` without `managedIdentityClientId`, so the Azure CLI sign-in is used. Put the label
languages of the hosted index in the build step's `env` (`D365_INDEX_LABEL_LANGUAGES`). The cache
needs 40 GB free. Then run `node dist/src/index.js acquire --config <path>/acquisition.json --run-id
<id>` and restart the web app so it loads the new bundle.

**Building and setting the image without the Deploy workflow.** `acr-build.yaml` builds the server
image and the worker image in the registry itself, so the machine needs no Docker
(`azure-post-deploy.ps1 -Step BuildImages` runs the first line for this clone's commit):

```bash
az acr run -r <registry> -f acr-build.yaml --set tag=$(git rev-parse HEAD) .
az deployment group create -g <group> -p <file>   # with apiImage = 'd365-fno-mcp-server:<tag>'
```

## Pausing an environment

`scripts/azure-pause.ps1 -ResourceGroup <group>` cuts an idle environment to a few dollars a month
while keeping what a resume needs. It deletes the App Service app and plan, the worker VM with its
NIC and disks, the NAT gateway and its public IP, the private endpoints, the availability test, the
alert rules and every GitHub federated credential on the deploy identity. It keeps the storage
account (the artifact bundles the API loads), the Key Vaults, the managed identities with their
role assignments, the registry
and its images, Log Analytics and Application Insights, the VNet, NSGs and private DNS zones, and
the scheduler Logic App (disabled). Only resources tagged with the deployment's `workload` and
`environment` are deleted; names come from the newest successful deployment.

Run it with `-WhatIfOnly` first to see the list. It stops while the worker VM is running, records
the API image and scheduler state as `d365mcp-paused-*` tags on the resource group, then asks you
to type the group name. What stays billed is mostly storage by GB and the registry (Basic about $5
a month, Premium about $50, so move to `cheapest` first if it is still Premium).

To resume, run `azure-deploy.ps1` with the same resource group and environment name. It recreates
the deleted resources, deploys the image recorded at pause time and removes the tags; the API pulls
the active bundle from storage when it starts, so no acquisition run is needed. The GitHub
`production` environment's values stay valid because the identities were kept, but the Deploy
workflow can sign in only after `azure-github-trust.ps1` (below) runs again. The new worker VM
starts empty, so run `azure-post-deploy.ps1 -Step SetupWorker,PrepareWorker` before the next
acquisition and `-Step ResumeScheduler` if scheduled runs were on.

An environment without a worker VM pauses the same way, with less to delete (no VM, disks or
scheduler) and no worker steps after the resume: `azure-deploy.ps1` brings it back without a worker
and on the same plan size. The script stops while a bundle refresh container
(`azure-refresh-bundle.ps1`) is running.

## GitHub trust

The template names no GitHub owner or repository. `scripts/azure-github-trust.ps1 -ResourceGroup
<group>` adds the one federated credential the Deploy workflow needs, `github-production` on the
deploy identity, for the repository of the clone's `origin` remote (or `-Repository owner/name`).
It looks up the owner and repository IDs on GitHub and uses the ID-based subject
`repo:<owner>@<owner-id>/<name>@<repo-id>:environment:production`, which GitHub sends for
repositories created, renamed or transferred after 15 July 2026; `-SubjectFormat Name` uses
`repo:<owner>/<name>:environment:production` for older ones. It deletes any other GitHub credential
on the identity, so one repository is trusted at a time. `-Remove` deletes them all.
`azure-post-deploy.ps1 -Step GitHub` runs it before it configures the environment. After moving
the repository, run it again from a clone of the new location: the owner ID changes.

## What it creates

| Module | Resources |
| --- | --- |
| `monitoring` | Log Analytics workspace, workspace-based Application Insights (local auth off), action group |
| `network` | VNet with app-integration, private-endpoint and worker subnets; NAT gateway for egress except in minimal; deny-all inbound NSGs; private DNS zones for Blob, Key Vault and ACR only when private networking is enabled |
| `identities` | User-assigned identities for the API, the worker and the GitHub deploy workflow. The deploy identity has no federated credential until `scripts/azure-github-trust.ps1` adds one |
| `storage` | StorageV2 account with Shared Key and public blob access disabled; `d365-artifacts`, `d365-sources` and `d365-operations` containers; versioning and soft delete; lifecycle rules that never touch bundles |
| `keyVault` (x2) | One RBAC vault for API secrets and one for worker secrets, purge protection on. Separate vaults keep the internet-facing API's identity away from the worker's Power Platform credential; vaults have no fixed cost |
| `registry` | ACR with admin user and anonymous pull disabled (Premium with a private endpoint when private networking is on, except in the `cheapest` profile) |
| `apiApp` | Linux App Service plan, the web app and a `staging` slot running the API container |
| `worker` | Windows Server VM (no public IP, Trusted Launch, platform patching), Azure Monitor Agent, and a Logic App that runs `acquire` on schedule |
| `alerts` | Health, availability, 5xx, CPU, memory, 401 bursts, Blob 403s, worker run failure and freshness |

`enablePrivateNetworking` (default `true`) puts Storage, both vaults and ACR behind private endpoints
with public access disabled and integrates the API with the VNet. ACR stays publicly reachable for
authenticated pushes from GitHub-hosted runners unless `registryPublicNetworkAccess` is `false`; the
API still pulls over the private endpoint.

The app and worker subnets also carry `Microsoft.Storage` and `Microsoft.KeyVault` service
endpoints, and the storage account and both vaults list those subnets in their firewall VNet rules.
The private endpoints remain the access path; the VNet rules exist because some organizations deny
storage accounts and vaults that have none (for example a "storage accounts require VNet ACLs"
policy). `storageAllowedIpRanges` adds IP rules to the storage firewall when private networking is
off.

### Organization policies

Deployments into a governed subscription can be denied by policy at preflight. The template already
meets the common baselines (TLS 1.2, HTTPS only, no Shared Key or public blob access, RBAC vaults
with purge protection, no VM public IP, Trusted Launch, local auth off for monitoring). Settings that
stricter policies may still reject, and the parameter that changes them:

| Resource | Setting a policy may deny | Option |
| --- | --- | --- |
| Container registry | Public network access for GitHub-hosted pushes | `registryPublicNetworkAccess=false` with a self-hosted runner in the VNet |
| Web app | Public network access (the API is internet-facing) | `allowedIngressCidrs` to restrict callers; a policy exemption otherwise |
| Worker VM | No encryption at host or customer-managed disk keys | Needs the `EncryptionAtHost` feature registered; not set by default |
| Any resource | Required tags | `-Tags @{ key = 'value' }` on `azure-deploy.ps1` |
| Any resource | Allowed regions or VM sizes | `-Location`, `workerVmSize` |

`azure-deploy.ps1` prints each denied resource and the policy's message when a deployment fails.
A failed deployment can leave some resources behind; rerunning the script redeploys incrementally
over them.

## Least-privilege roles

| Identity | Role | Scope |
| --- | --- | --- |
| API | Storage Blob Data Reader | `d365-artifacts` container |
| API | Key Vault Secrets User | API vault |
| API | AcrPull | registry |
| Worker | Storage Blob Data Contributor | `d365-artifacts`, `d365-sources`, `d365-operations` containers |
| Worker | Key Vault Secrets User | worker vault |
| Deploy (GitHub) | AcrPush | registry |
| Deploy (GitHub) | Website Contributor | web app (and its slot) |
| Scheduler (Logic App) | Virtual Machine Contributor | worker VM |

No identity has a subscription or resource-group role. Assigning these roles requires the deploying
principal to hold Owner or User Access Administrator on the resource group.

## How the API gets its index

Each API instance runs the startup pull described in the architecture decision: it reads
`deployment-pointers.json` with the API identity, downloads the immutable active bundle to
instance-local disk, validates it and opens it. Until then `/health` (readiness) answers 503 while
`/live` (liveness) answers 200; App Service health checks and slot swap warm-up both use `/health`.
The template sets:

| Setting | Value |
| --- | --- |
| `D365_ARTIFACT_ACCOUNT_URL` | the storage account's Blob endpoint |
| `D365_ARTIFACT_CONTAINER` | `d365-artifacts` |
| `D365_ARTIFACT_MANAGED_IDENTITY_CLIENT_ID`, `AZURE_CLIENT_ID` | the API identity |
| `D365_ARTIFACT_SOURCE` | `azure-blob` |
| `D365_ARTIFACT_STORE_PATH` | `/data/artifacts` (container filesystem, writable by the runtime user) |
| `D365_INDEX_DB_PATH` | `/data/d365_index.db` (container filesystem) |
| `WEBSITES_ENABLE_APP_SERVICE_STORAGE` | `false`, so nothing lands on the `/home` network share |
| `WEBSITES_CONTAINER_START_TIME_LIMIT` | `1800` seconds for download and validation |
| `MCP_API_KEYS` | Key Vault reference to the `mcp-api-keys` secret |
| `TRUST_PROXY_HOPS` | `1` (direct App Service proxy) |
| `TRUSTED_PROXY_CIDRS` | Explicit direct proxy IPs or CIDRs seen by the container socket; deployment must supply these before the API can become ready |

These names match the startup materialization in the server configuration (`src/configLoader.ts`).

## Deployment and rollback

`.github/workflows/deploy.yml` pushes the image, starts it in the `staging` slot, waits for the slot
to report healthy (it has then materialized and validated the bundle), smoke-tests `/mcp` and swaps.
A swap restarts `staging` with production's settings, and the restarted container loads the bundle
again, which takes minutes, so the workflow swaps in two phases: `--action preview` applies
production's settings to `staging` (its warm-up accepts the 503 that `/health` answers while the
bundle loads, `WEBSITE_SWAP_WARMUP_PING_STATUSES=200,503`), the workflow waits until `staging`'s
`/health` answers 200, and only then completes the swap; if it never does, it cancels the swap
(`--action reset`) and production is untouched. Production can still restart after the swap and
load the bundle again, answering `/live` 200 and `/health` 503 meanwhile, so the workflow waits up
to 30 minutes for `/health`. It swaps back only if production never gets ready, or stops answering
`/live` for about 3 minutes: swapping back starts the previous release, which loads the bundle again too. It then stops `staging` while production is
healthy (otherwise it leaves `staging` running and warns), and the next deployment starts it again.

**Without a staging slot** (a Basic plan, `apiPlanSku` B1 to B3) the workflow finds no `staging`
slot and replaces the image in production itself. Production restarts and answers `/health` 503
while it loads the bundle again, about 10 minutes on B1: a plan without slots cannot avoid that. The
old container can still answer for a moment after the change, so the workflow waits for a container
that started after the change (`server.startedAt` in `/status`) before it runs the smoke test, and restarts
the app once if the same tag was deployed again and nothing restarted. If production does not get
ready within 40 minutes, stops answering `/live` for about 6 minutes or fails the smoke test, the
workflow sets the previous image again, which then loads the bundle too, and fails.

On a first deployment production serves nothing, so there is no approved bundle to compare with: the
smoke gates then check only that the new release answers from an Azure Blob bundle.

Disk: each App Service instance has a 15 GB host disk for images and container data that is not
expandable and is shared by every container in the plan, both slots included
([App Service on Linux FAQ](https://learn.microsoft.com/troubleshoot/azure/app-service/faqs-app-service-linux-new#custom-containers)).
A running slot keeps one copy of the index in its container (the downloaded bundle and the active
database are hard links to the same file), so a deployment briefly needs room for two copies and
production alone holds one between deployments.

Rollback paths:

- **Image, without a staging slot:** set the previous tag on the web app and wait for `/health`
  (the same downtime as a deployment): `az rest --method patch --url
  "/subscriptions/{subscriptionId}/resourceGroups/<resource-group>/providers/Microsoft.Web/sites/<web-app>/config/web?api-version=2023-12-01"
  --body '{"properties":{"linuxFxVersion":"DOCKER|<registry>/d365-fno-mcp-server:<tag>"}}'`, or run
  the Deploy workflow with `image_tag` set to a commit that was deployed before.
- **Image:** after a successful deployment the stopped `staging` slot holds the previous image;
  after a failed one it holds the candidate that failed. Check with `az webapp config show --slot
  staging --query linuxFxVersion`, and if needed point it at a known-good tag (deployments tag
  images with the commit SHA) with `az rest --method patch --url
  "/subscriptions/{subscriptionId}/resourceGroups/<resource-group>/providers/Microsoft.Web/sites/<web-app>/slots/staging/config/web?api-version=2023-12-01"
  --body '{"properties":{"linuxFxVersion":"DOCKER|<registry>/d365-fno-mcp-server:<tag>"}}'`, as the
  Deploy workflow does. Avoid `az webapp config container set --slot staging`: it also rewrites
  production's app settings, which restarts production. Then start `staging` (`az webapp start
  --slot staging`), wait until its `/health` answers 200, swap in two phases as the workflow does
  (`az webapp deployment slot swap --slot staging --target-slot production --action preview`, wait
  for `/health` 200 again, then `--action swap`), and stop `staging` again.
- **Index, without a worker VM:** run `scripts/rollback.ps1 -Action Rollback -ExpectedRevision <n>`
  from an operator machine whose Azure CLI sign-in holds Storage Blob Data Contributor on the
  artifact container (`-AccountUrl` and `-Container` are the deployment outputs
  `artifactAccountUrl` and `artifactContainerName`), then restart the web app.
- **Index:** run `node F:\worker\app\dist\src\index.js artifact rollback --expected-revision <n>`
  on the worker VM through Run Command (`az vm start`, then `az vm run-command invoke
  --command-id RunPowerShellScript --scripts @rollback.ps1`), with `D365_ARTIFACT_ACCOUNT_URL`,
  `D365_ARTIFACT_CONTAINER` and `D365_ARTIFACT_MANAGED_IDENTITY_CLIENT_ID` set in the script from
  the deployment outputs; it reaches Storage privately. Then restart the web app so each instance
  pulls the previous bundle; `/health` answers 503 until it has. To keep the API available instead,
  set `staging` to production's image first (a swap also exchanges images), then start it, wait for
  its `/health`, swap and stop it again.

Infrastructure-only redeploys must pass the currently deployed image as `apiImage`, or the web app
and slot are reset to that parameter's value.

## Worker schedule

The worker VM is deallocated between runs. At each `workerScheduleHoursUtc` hour the Logic App starts
it, runs this through managed Run Command with run ID `scheduled-<yyyyMMddTHHmmZ>`:

```powershell
node <workerRoot>\app\dist\src\index.js acquire --config <workerRoot>\acquisition.json --run-id <run id>
```

It starts the run command asynchronously and polls it every five minutes until the script ends
(the Http action alone returns as soon as the run command is created, not when the script finishes).
It then deallocates the VM whatever the outcome, and fails its own run (raising the worker-run
alert) unless the script finished as `Succeeded` with exit code 0 and the deallocation succeeded. The worker's Blob acquisition lease remains the guard
against overlapping runs.

A new environment is created with the schedule off (`workerSchedulerEnabled = false`), so nothing
runs before the worker is prepared. `azure-post-deploy.ps1` turns it on after the first acquisition
succeeds, and `azure-deploy.ps1` keeps it on for later redeploys. A hand-run redeploy must pass
`workerSchedulerEnabled = true` once the schedule is on, or it is turned off again. The trigger has
a fixed past start time, so saving or enabling the workflow does not start a run.

To see recent runs and why one failed:

```powershell
az rest --method get --url "/subscriptions/{subscriptionId}/resourceGroups/<group>/providers/Microsoft.Logic/workflows/<scheduler>/runs?api-version=2019-05-01&`$top=5" `
  --query "value[].{run:name, status:properties.status, start:properties.startTime, error:properties.error.message}" -o table
az rest --method get --url "/subscriptions/{subscriptionId}/resourceGroups/<group>/providers/Microsoft.Logic/workflows/<scheduler>/runs/<run>/actions?api-version=2019-05-01" `
  --query "value[].{action:name, status:properties.status, code:properties.code}" -o table
```

`<scheduler>` is the deployment's `schedulerName` output. The worker's own report for a run is
`<workerRoot>\runs\scheduled-<time>\status.json`, with step output in the `logs` folder next to it.

## Operator steps outside the template

These are deliberately not done by the template. `scripts/azure-post-deploy.ps1` runs them from an
operator machine, reading every name from this deployment's outputs (`Get-Help` lists its steps).
Every VM step goes through Run Command, so the worker needs no RDP, Bastion or inbound rule.

```powershell
./scripts/azure-post-deploy.ps1 -ResourceGroup <group> -DataverseUrl https://<org>.crm.dynamics.com `
  -WorkerApplicationId <app id>
```

1. Create the `mcp-api-keys` secret in the API vault and the Power Platform client secret in the
   worker vault. Never put secret values in parameter files, source control, logs or chat.
2. Initialize and format the worker data disk and install Node.js 24, AzCopy and a build of the
   current `master` commit of `-Repository` (default this repository) under `F:\worker\app`
   (`SetupWorker`). Rerun it to pick up worker changes. The scripts assume the default
   `workerRoot` of `F:\worker`.
3. Check that the worker can read the secret, sign in to Dataverse, read the Finance and
   Operations version and resolve the X++ SDK downloads, then write `F:\worker\acquisition.json`
   with the destination from the deployment outputs (`PrepareWorker`).
4. Publish, promote and verify a first bundle (`FirstAcquisition`); until then the API fails
   closed. Then re-enable the scheduler.
5. Let the repository's `production` jobs sign in as the deploy identity, configure that
   environment with the outputs listed in `deploy.yml` (`GitHub`) and run the Deploy workflow.

In an environment without a worker VM (`deployWorker = false`) steps 2 to 4 become two others, and
`-Step All` picks them by itself: `BuildImages` builds the server image and the worker image of this
clone's commit in the registry (`az acr run`, no Docker needed), and `FirstAcquisition` runs
`azure-refresh-bundle.ps1`, which builds and promotes the bundle in a container that exists only for
the run. There is no scheduler to pause or resume. `SetupWorker`, `PrepareWorker`, `UploadConfig`,
`PauseScheduler` and `ResumeScheduler` stop with a message when you name them there. `GitHub` also
sets the `WORKER_IMAGE` variable, so the Deploy workflow builds the worker image with every release.

Two things only you can do, before `PrepareWorker`:

- Create a dedicated app registration for the worker, store its client secret with
  `SeedWorkerSecret`, and add it as an application user with a security role in the Power Platform
  environment (Power Platform admin center, the environment, Settings > Users + permissions >
  Application users). Give it Basic User; if `PrepareWorker` reports a missing privilege, add it
  through a custom role. Avoid System Administrator, because code on the worker can read this
  secret.
- Hosted XRef import is not currently provisioned. The worker downloads and hashes the backup for
  provenance, but does not provision SQL Server to restore it, so hosted bundles have no compiler
  usage data; the hosted usage-status tool reports `not-imported`. This does not affect local
  `index-xref` imports from a SQL Server where the backup has been restored.

## Validation

CI builds and lints the templates (`infra` job). Locally:

```bash
bicep build infra/main.bicep --stdout > /dev/null
bicep lint infra/main.bicep
D365_WORKER_ADMIN_PASSWORD=placeholder D365_TRUSTED_PROXY_CIDRS=127.0.0.1 bicep build-params infra/main.dev.bicepparam --stdout > /dev/null
```
