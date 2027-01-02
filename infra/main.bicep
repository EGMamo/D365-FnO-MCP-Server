// Hosted D365 FnO MCP service: read-only API on App Service with a staging
// slot, private Windows acquisition worker, Blob artifact store, ACR, Key
// Vault, managed identities, monitoring and private networking.
//
// Deploy into an existing resource group, one per environment. Always run
// `az deployment group what-if` first. This template never creates secret
// values; see infra/README.md for the operator steps around it.

targetScope = 'resourceGroup'

@description('Short environment name, for example dev or prod.')
@maxLength(8)
param environmentName string

@description('Short workload name used in resource names.')
@maxLength(10)
param workloadName string = 'd365mcp'

param location string = resourceGroup().location

param tags object = {}

@description('Deploy the API (App Service plan, site, staging slot) and the alerts that watch it. Set false to stand up only the worker, storage, vaults and registry, for example when the subscription has no App Service quota yet. A later redeploy with true adds them.')
param deployApi bool = true

@description('standard: production sizing. cheapest: the lowest-cost settings that keep the same architecture, for dev and test (P0v3 plan, Standard SSD worker disks, Basic ACR without a private endpoint, availability test from 2 locations every 15 minutes). minimal: cheapest plus fewer always-on resources, for dev only (no private networking or NAT gateway, a Spot worker with its own public IP and no inbound rules, a 256 GB data disk, weekly acquisition runs, no freshness alert). Explicit parameters below override the profile.')
@allowed(['standard', 'cheapest', 'minimal'])
param costProfile string = 'standard'

// ── API ────────────────────────────────────────────────────────────────────
@description('App Service plan SKU. Must hold a full local SQLite copy. Empty uses the cost profile: P1v3 (standard) or P0v3 (cheapest). A Basic SKU (B1, B2, B3) costs less but has no deployment slots: no staging slot is created, the Deploy workflow cannot run, and a new image restarts production (see infra/README.md).')
param apiPlanSku string = ''

@minValue(1)
param apiInstanceCount int = 1

@description('Image repository:tag in the registry. Pass the currently deployed tag on infrastructure-only redeploys.')
param apiImage string = 'd365-fno-mcp-server:latest'

@description('Comma-separated exact IP addresses or CIDR ranges for the direct proxies seen by the container socket that may supply forwarding headers.')
param trustedProxyCidrs string

@description('Client CIDR ranges allowed to reach the API. Empty allows all addresses (API keys still apply).')
param allowedIngressCidrs array = []

@description('Name of the API Key Vault secret holding MCP_API_KEYS. Operators create the secret.')
param apiKeysSecretName string = 'mcp-api-keys'

// ── Storage ────────────────────────────────────────────────────────────────
param artifactContainerName string = 'd365-artifacts'
param sourceContainerName string = 'd365-sources'
param operationsContainerName string = 'd365-operations'
@description('Container of the key registry: the developer keys and the admin key the API manages, as digests.')
param keyRegistryContainerName string = 'd365-keys'

@description('Public IP addresses or CIDR ranges allowed in the storage firewall. Only takes effect when enablePrivateNetworking is false.')
param storageAllowedIpRanges array = []

@minValue(7)
param versionRetentionDays int = 30
@minValue(1)
param rejectedRetentionDays int = 14
@minValue(1)
param runReportRetentionDays int = 90
@description('0 keeps source assets until deleted explicitly.')
@minValue(0)
param sourceRetentionDays int = 0

// ── Worker ─────────────────────────────────────────────────────────────────
@description('Deploy the acquisition worker VM, its disks and its scheduler. Set false for the lowest cost: an operator machine then builds and publishes each bundle (see infra/README.md), and nothing refreshes the index on a schedule. The worker identity, its vault and its storage roles are still created, so a later redeploy with true adds the VM.')
param deployWorker bool = true
param workerVmSize string = 'Standard_D8s_v5'
@description('Worker data disk size in GB, at least 128. 0 uses the cost profile: 256 (minimal) or 512. Azure cannot shrink a disk; see infra/README.md before lowering it on an existing environment.')
@minValue(0)
param workerDataDiskSizeGb int = 0
@description('Worker OS and data disk type. Empty uses the cost profile: Premium_LRS (standard) or StandardSSD_LRS (cheapest). Disks bill while the VM is deallocated.')
@allowed(['', 'Premium_LRS', 'StandardSSD_LRS'])
param workerDiskType string = ''
param workerAdminUsername string = 'workeradmin'
@secure()
@description('Local administrator password for the worker VM. Supply it at deployment time from a secure source; never commit it. Not used when deployWorker is false.')
param workerAdminPassword string = ''
param workerRoot string = 'F:\\worker'
@description('UTC hours at which acquisition runs start.')
param workerScheduleHoursUtc array = [2]
@description('Days on which acquisition runs start, for example [\'Sunday\']. Empty uses the cost profile: [\'Sunday\'] (minimal) or every day. With fewer than every day, the freshness alert is off, because log alerts cannot look back more than 2 days; the failed-run alert still applies.')
param workerScheduleWeekDays array = []
@description('Worker VM priority. Empty uses the cost profile: Spot (minimal) or Regular. When Azure evicts a Spot worker, the run fails and the next scheduled run tries again. If deployment has no Spot capacity, rerun with workerPriority=Regular. Changing it on an existing VM needs azure-pause.ps1 first.')
@allowed(['', 'Regular', 'Spot'])
param workerPriority string = ''
@description('Windows_Server applies Azure Hybrid Benefit to the worker (Windows Server licences with Software Assurance, or a Dev/Test subscription), billing it at the Linux rate. Empty pays the Windows licence by the hour.')
@allowed(['', 'Windows_Server'])
param workerLicenseType string = ''
@minValue(1)
@maxValue(23)
param workerRunTimeoutHours int = 6
@description('Turn scheduled acquisition runs on. Leave false for a new environment: azure-post-deploy.ps1 turns them on after the first acquisition succeeds, and azure-deploy.ps1 keeps the current setting on redeploys.')
param workerSchedulerEnabled bool = false

// ── Networking ─────────────────────────────────────────────────────────────
@description('Private endpoints for Storage, Key Vault and ACR with public access disabled, and VNet integration for the API. The VNet and worker subnet are always created. Ignored (always off) in the minimal profile.')
param enablePrivateNetworking bool = true
param vnetAddressPrefix string = '10.40.0.0/22'
param appSubnetPrefix string = '10.40.0.0/26'
param privateEndpointSubnetPrefix string = '10.40.0.64/26'
param workerSubnetPrefix string = '10.40.1.0/26'

@description('Keep ACR reachable publicly (authenticated only) so GitHub-hosted runners can push. The API pulls over the private endpoint when private networking is on.')
param registryPublicNetworkAccess bool = true

// ── Monitoring ─────────────────────────────────────────────────────────────
@minValue(30)
@maxValue(730)
param logRetentionDays int = 30
param alertEmailReceivers array = []
@description('Freshness objective: alert when no acquisition run succeeded within this window. P2D tolerates one missed daily run.')
@allowed(['PT6H', 'P1D', 'P2D'])
param freshnessWindow string = 'P2D'
param authFailureThreshold int = 50

var namePrefix = '${workloadName}-${environmentName}'
var minimal = costProfile == 'minimal'
// minimal keeps every cheapest setting.
var cheapest = costProfile == 'cheapest' || minimal
var privateNetworking = enablePrivateNetworking && !minimal
// Without private networking the API has no VNet integration, so only the worker needs egress: a
// NAT gateway bills around the clock, a public IP on the worker NIC (inbound still denied) does not.
var workerPublicIp = minimal
var effectiveWorkerDataDiskSizeGb = workerDataDiskSizeGb > 0 ? max(workerDataDiskSizeGb, 128) : (minimal ? 256 : 512)
var effectiveWorkerScheduleWeekDays = empty(workerScheduleWeekDays) && minimal ? ['Sunday'] : workerScheduleWeekDays
var effectiveWorkerPriority = empty(workerPriority) ? (minimal ? 'Spot' : 'Regular') : workerPriority
var effectiveApiPlanSku = empty(apiPlanSku) ? (cheapest ? 'P0v3' : 'P1v3') : apiPlanSku
// Free, Shared and Basic plans have no deployment slots.
var apiStagingSlot = !contains(['F', 'D', 'B'], toUpper(take(effectiveApiPlanSku, 1)))
var effectiveWorkerDiskType = empty(workerDiskType) ? (cheapest ? 'StandardSSD_LRS' : 'Premium_LRS') : workerDiskType
// Premium ACR exists only for its private endpoint. The cheapest profile uses Basic and pulls over
// the registry's public endpoint with the API identity (anonymous pull and the admin user stay off).
var registryPrivateEndpoint = privateNetworking && !cheapest
// Storage account and registry names allow only lowercase letters and digits.
var compactName = toLower(replace(replace('${workloadName}${environmentName}', '-', ''), '_', ''))
var suffix = take(uniqueString(resourceGroup().id, namePrefix), 6)
var allTags = union({ workload: workloadName, environment: environmentName }, tags)

module monitoring 'modules/monitoring.bicep' = {
  name: 'monitoring'
  params: {
    location: location
    tags: allTags
    namePrefix: namePrefix
    logRetentionDays: logRetentionDays
    alertEmailReceivers: alertEmailReceivers
  }
}

// Always deployed: the worker needs its private subnet and NAT egress either way.
module network 'modules/network.bicep' = {
  name: 'network'
  params: {
    location: location
    tags: allTags
    namePrefix: namePrefix
    addressPrefix: vnetAddressPrefix
    appSubnetPrefix: appSubnetPrefix
    privateEndpointSubnetPrefix: privateEndpointSubnetPrefix
    workerSubnetPrefix: workerSubnetPrefix
    deployNatGateway: !workerPublicIp
    deployPrivateDnsZones: privateNetworking
  }
}

module identities 'modules/identities.bicep' = {
  name: 'identities'
  params: {
    location: location
    tags: allTags
    namePrefix: namePrefix
  }
}

var privateEndpointSubnetId = privateNetworking ? network.outputs.privateEndpointSubnetId : ''

module storage 'modules/storage.bicep' = {
  name: 'storage'
  params: {
    location: location
    tags: allTags
    accountName: take('st${compactName}${suffix}', 24)
    artifactContainerName: artifactContainerName
    sourceContainerName: sourceContainerName
    operationsContainerName: operationsContainerName
    keyRegistryContainerName: keyRegistryContainerName
    apiPrincipalId: identities.outputs.apiPrincipalId
    workerPrincipalId: identities.outputs.workerPrincipalId
    versionRetentionDays: versionRetentionDays
    rejectedRetentionDays: rejectedRetentionDays
    runReportRetentionDays: runReportRetentionDays
    sourceRetentionDays: sourceRetentionDays
    enablePrivateNetworking: privateNetworking
    allowedSubnetIds: [network.outputs.workerSubnetId, network.outputs.appSubnetId]
    allowedIpRanges: storageAllowedIpRanges
    privateEndpointSubnetId: privateEndpointSubnetId
    blobDnsZoneId: privateNetworking ? network.outputs.blobDnsZoneId : ''
    workspaceId: monitoring.outputs.workspaceId
  }
}

// One vault per trust zone: the API reads MCP_API_KEYS, the worker reads its
// Power Platform credential. Neither identity can read the other's secrets.
module apiVault 'modules/keyVault.bicep' = {
  name: 'kv-api'
  params: {
    location: location
    tags: allTags
    name: take('kv-api-${environmentName}-${suffix}', 24)
    secretReaderPrincipalIds: [identities.outputs.apiPrincipalId]
    enablePrivateNetworking: privateNetworking
    allowedSubnetIds: [network.outputs.appSubnetId]
    privateEndpointSubnetId: privateEndpointSubnetId
    vaultDnsZoneId: privateNetworking ? network.outputs.vaultDnsZoneId : ''
    workspaceId: monitoring.outputs.workspaceId
  }
}

// Created after the API vault: Key Vault can fail one of two vaults created at the same moment
// with an internal 409 BlobAlreadyExists conflict.
module workerVault 'modules/keyVault.bicep' = {
  name: 'kv-worker'
  dependsOn: [apiVault]
  params: {
    location: location
    tags: allTags
    name: take('kv-wrk-${environmentName}-${suffix}', 24)
    secretReaderPrincipalIds: [identities.outputs.workerPrincipalId]
    enablePrivateNetworking: privateNetworking
    allowedSubnetIds: [network.outputs.workerSubnetId]
    privateEndpointSubnetId: privateEndpointSubnetId
    vaultDnsZoneId: privateNetworking ? network.outputs.vaultDnsZoneId : ''
    workspaceId: monitoring.outputs.workspaceId
  }
}

module registry 'modules/registry.bicep' = {
  name: 'registry'
  params: {
    location: location
    tags: allTags
    name: take('cr${compactName}${suffix}', 50)
    sku: registryPrivateEndpoint ? 'Premium' : 'Basic'
    publicNetworkAccess: registryPrivateEndpoint ? registryPublicNetworkAccess : true
    apiPrincipalId: identities.outputs.apiPrincipalId
    deployPrincipalId: identities.outputs.deployPrincipalId
    enablePrivateEndpoint: registryPrivateEndpoint
    privateEndpointSubnetId: privateEndpointSubnetId
    registryDnsZoneId: registryPrivateEndpoint ? network.outputs.registryDnsZoneId : ''
    workspaceId: monitoring.outputs.workspaceId
  }
}

module api 'modules/apiApp.bicep' = if (deployApi) {
  name: 'api'
  params: {
    location: location
    tags: allTags
    namePrefix: namePrefix
    planSku: effectiveApiPlanSku
    stagingSlot: apiStagingSlot
    instanceCount: apiInstanceCount
    apiIdentityId: identities.outputs.apiIdentityId
    apiClientId: identities.outputs.apiClientId
    deployPrincipalId: identities.outputs.deployPrincipalId
    registryLoginServer: registry.outputs.loginServer
    image: apiImage
    apiKeyVaultName: apiVault.outputs.name
    apiKeysSecretName: apiKeysSecretName
    artifactBlobEndpoint: storage.outputs.blobEndpoint
    artifactContainerName: storage.outputs.artifactContainerName
    keyRegistryContainerName: storage.outputs.keyRegistryContainerName
    trustedProxyCidrs: trustedProxyCidrs
    allowedIngressCidrs: allowedIngressCidrs
    enablePrivateNetworking: privateNetworking
    appSubnetId: privateNetworking ? network.outputs.appSubnetId : ''
    workspaceId: monitoring.outputs.workspaceId
  }
}

module worker 'modules/worker.bicep' = if (deployWorker) {
  name: 'worker'
  params: {
    location: location
    tags: allTags
    namePrefix: namePrefix
    subnetId: network.outputs.workerSubnetId
    workerIdentityId: identities.outputs.workerIdentityId
    vmSize: workerVmSize
    dataDiskSizeGb: effectiveWorkerDataDiskSizeGb
    diskType: effectiveWorkerDiskType
    adminUsername: workerAdminUsername
    adminPassword: workerAdminPassword
    workerRoot: workerRoot
    scheduleHoursUtc: workerScheduleHoursUtc
    scheduleWeekDays: effectiveWorkerScheduleWeekDays
    priority: effectiveWorkerPriority
    licenseType: workerLicenseType
    publicIp: workerPublicIp
    runTimeoutHours: workerRunTimeoutHours
    schedulerEnabled: workerSchedulerEnabled
    workspaceId: monitoring.outputs.workspaceId
  }
}

module alerts 'modules/alerts.bicep' = if (deployApi) {
  name: 'alerts'
  params: {
    location: location
    tags: allTags
    namePrefix: namePrefix
    actionGroupId: monitoring.outputs.actionGroupId
    workspaceId: monitoring.outputs.workspaceId
    appInsightsId: monitoring.outputs.appInsightsId
    siteId: api!.outputs.siteId
    siteHostName: api!.outputs.defaultHostName
    planId: api!.outputs.planId
    schedulerId: deployWorker ? worker!.outputs.schedulerId : ''
    freshnessWindow: freshnessWindow
    // Log alerts look back at most 2 days, so a schedule that skips days cannot have one.
    freshnessAlert: deployWorker && (empty(effectiveWorkerScheduleWeekDays) || length(effectiveWorkerScheduleWeekDays) == 7)
    authFailureThreshold: authFailureThreshold
    availabilityTestCheap: cheapest
  }
}

// Non-secret values for the GitHub environment (vars) and the worker's
// acquisition.json destination block.
output resourceGroupName string = resourceGroup().name
output webAppName string = deployApi ? api!.outputs.siteName : ''
output webAppHostName string = deployApi ? api!.outputs.defaultHostName : ''
output stagingHostName string = deployApi ? api!.outputs.stagingHostName : ''
output registryName string = registry.outputs.name
output deployClientId string = identities.outputs.deployClientId
output artifactAccountUrl string = storage.outputs.blobEndpoint
output artifactContainerName string = storage.outputs.artifactContainerName
output keyRegistryContainerName string = storage.outputs.keyRegistryContainerName
output workerManagedIdentityClientId string = identities.outputs.workerClientId
output apiKeyVaultName string = apiVault.outputs.name
output workerKeyVaultName string = workerVault.outputs.name
output workerVmName string = deployWorker ? worker!.outputs.vmName : ''
output schedulerName string = deployWorker ? worker!.outputs.schedulerName : ''
output workerRunTimeoutHours int = workerRunTimeoutHours
output costProfile string = costProfile
output apiPlanSku string = effectiveApiPlanSku
output workerDiskType string = effectiveWorkerDiskType
output privateNetworking bool = privateNetworking
output workerPriority string = effectiveWorkerPriority
output workerDeployed bool = deployWorker
output apiStagingSlot bool = deployApi && apiStagingSlot
