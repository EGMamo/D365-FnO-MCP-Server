<#
.SYNOPSIS
    Builds and publishes a new index bundle inside Azure, without a worker VM and without uploading
    the bundle from your machine.

.DESCRIPTION
    For an environment deployed with deployWorker = false. It starts the worker image
    (Dockerfile.worker) once in Azure Container Instances, next to the storage account. The container
    downloads the X++ SDK for the environment's Finance and Operations version, indexes it, validates
    the bundle, publishes and promotes it, and stops. Your machine only starts it and reads its log,
    so nothing large crosses your own connection. The container is billed per second while it runs
    and deleted afterwards.

    Run it with PowerShell 7 and the Azure CLI signed in (az login). Every resource name is read
    from the outputs of the infra/main.bicep deployment in -ResourceGroup. The Azure CLI's default
    subscription is never changed: pass -SubscriptionId when the group is in another subscription.

    The first run needs -DataverseUrl and -WorkerApplicationId (and -PowerPlatformTenantId when that
    tenant is not the subscription's), like azure-post-deploy.ps1 -Step PrepareWorker. They are then
    saved as d365mcp-refresh-* tags on the resource group, with -LabelLanguages, so later runs need
    only -ResourceGroup. None of them is a secret. The client secret stays in the worker Key Vault:
    the container reads it at run time with the worker identity.

    What it does, in order:
      1. Reads the deployment outputs and the saved settings.
      2. Picks the image tag: -ImageTag, or the tag the web app runs. The worker image
         d365-fno-mcp-worker:<tag> must be in the registry (acr-build.yaml builds it with the
         server image).
      3. Makes sure the subscription can run container groups (registers Microsoft.ContainerInstance)
         and that the worker identity may pull from the registry (AcrPull). Both are done once.
      4. Starts the container group, prints its log while it runs and waits for it to end.
      5. On success: deletes the container group, restarts the web app so it loads the new bundle
         (unless -NoRestart) and waits for /health.
      On failure the container group is kept, stopped and not billed, so its log stays readable.

    Rollback is unchanged: `artifact rollback` activates the previous bundle (see README.md).

.EXAMPLE
    ./scripts/azure-refresh-bundle.ps1 -ResourceGroup rg-d365mcp-dev -DataverseUrl https://contoso.crm.dynamics.com -WorkerApplicationId 00000000-0000-0000-0000-000000000000 -LabelLanguages en-US,de

.EXAMPLE
    ./scripts/azure-refresh-bundle.ps1 -ResourceGroup rg-d365mcp-dev

.EXAMPLE
    ./scripts/azure-refresh-bundle.ps1 -ResourceGroup rg-d365mcp-dev -ImageTag 0123abc -NoRestart
#>
#Requires -Version 7.2
[CmdletBinding()]
param(
    # Resource group the infra/main.bicep deployment went into.
    [Parameter(Mandatory)]
    [string]$ResourceGroup,

    # Subscription holding the resource group. Defaults to the Azure CLI's current subscription,
    # which this script never changes.
    [ValidatePattern('^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$', ErrorMessage = '{0} is not a subscription ID (a GUID). Run az account list -o table.')]
    [string]$SubscriptionId,

    # Name of the infra/main.bicep deployment. Defaults to the newest successful one in the group.
    [string]$DeploymentName,

    # Dataverse URL of the Power Platform environment linked to Finance and Operations.
    [ValidatePattern('^https://[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+/?$', ErrorMessage = '{0} is not a Dataverse URL like https://contoso.crm.dynamics.com.')]
    [string]$DataverseUrl,

    # Application (client) ID of the worker's app registration, whose secret is in the worker vault.
    [ValidatePattern('^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$', ErrorMessage = '{0} is not an application ID (a GUID).')]
    [string]$WorkerApplicationId,

    # Tenant of that app registration and environment. Defaults to the subscription's tenant.
    [ValidatePattern('^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$', ErrorMessage = '{0} is not a tenant ID (a GUID).')]
    [string]$PowerPlatformTenantId,

    # Label languages of the hosted index, for example en-US,de. Without it the saved list is used,
    # or the indexer's default.
    [ValidatePattern('^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*(,[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*)*$', ErrorMessage = '{0} is not a language like en-US, or a comma-separated list of them.')]
    [string[]]$LabelLanguages,

    # Pins the Finance and Operations version instead of following the environment's version. Not saved.
    [ValidatePattern('^\d+\.\d+\.\d+\.\d+$', ErrorMessage = '{0} is not a four-part version like 10.0.2095.13.')]
    [string]$AppVersion,

    [ValidatePattern('^[0-9A-Za-z-]{1,127}$', ErrorMessage = '{0} is not a Key Vault secret name.')]
    [string]$WorkerSecretName = 'power-platform-client-secret',

    # Tag of the worker image to run. Defaults to the tag of the image the web app runs.
    [ValidatePattern('^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$', ErrorMessage = '{0} is not an image tag.')]
    [string]$ImageTag,

    [ValidateRange(1, 31)]
    [int]$Cpu = 4,

    [ValidateRange(8, 240)]
    [int]$MemoryGb = 16,

    # The run is stopped after this long.
    [ValidateRange(30, 480)]
    [int]$TimeoutMinutes = 180,

    # On: the bundle also carries the compiler's cross-references of the standard application, so
    # find_usages answers for Microsoft's code. A SQL Server (Express edition, free) runs beside the
    # worker for the run, restores the SDK's cross-reference backup and is deleted with the group.
    # Running it accepts Microsoft's license terms for that image. The choice is saved like the
    # other settings; Off turns it off again. It adds about 1 GB to the bundle.
    [ValidateSet('On', 'Off')]
    [string]$StandardUsages,

    # The SQL Server image for -StandardUsages On. The 2025 Express edition takes databases up to 50 GB.
    [ValidatePattern('^[a-z0-9][a-z0-9./_-]*:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$', ErrorMessage = '{0} is not an image reference with a tag.')]
    [string]$SqlServerImage = 'mcr.microsoft.com/mssql/server:2025-latest',

    # Leave the web app running on the bundle it loaded at its last start.
    [switch]$NoRestart,

    # Keep the container group after a successful run too (it is stopped and not billed).
    [switch]$KeepContainer
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
. (Join-Path $PSScriptRoot 'azure-refresh-helpers.ps1')

$WorkerRepository = 'd365-fno-mcp-worker'
$SettingTags = [ordered]@{
    DataverseUrl          = 'd365mcp-refresh-dataverse-url'
    WorkerApplicationId   = 'd365mcp-refresh-worker-application-id'
    PowerPlatformTenantId = 'd365mcp-refresh-power-platform-tenant-id'
    LabelLanguages        = 'd365mcp-refresh-label-languages'
    StandardUsages        = 'd365mcp-refresh-standard-usages'
}

function Write-Step([string]$Text) { Write-Host "`n== $Text ==" -ForegroundColor Cyan }

# Every call names the subscription, so the Azure CLI's default subscription is left alone.
function Invoke-Az {
    Write-Verbose "az $args"
    $output = & az @args @script:Scope
    if ($LASTEXITCODE -ne 0) { throw "az $($args[0..1] -join ' ') failed (exit $LASTEXITCODE)." }
    return $output
}

function Invoke-AzBestEffort {
    Write-Verbose "az $args"
    & az @args @script:Scope
}

# -- 1. Environment and settings ------------------------------------------------------------------
Write-Step 'Reading the environment'
if (-not (Get-Command az -ErrorAction SilentlyContinue)) { throw 'The Azure CLI (az) is not on PATH.' }
$script:Scope = @()
if ($SubscriptionId) { $script:Scope = @('--subscription', $SubscriptionId) }
$account = Invoke-Az account show -o json | ConvertFrom-Json
$subscription = [string]$account.id
$script:Scope = @('--subscription', $subscription)

if (-not $DeploymentName) {
    $DeploymentName = Invoke-Az deployment group list -g $ResourceGroup `
        --query "[?properties.provisioningState=='Succeeded' && properties.outputs.webAppName != null] | sort_by(@, &properties.timestamp) | [-1].name" -o tsv
    if (-not $DeploymentName) { throw "No successful infra/main.bicep deployment found in $ResourceGroup. Pass -DeploymentName." }
}
$outputs = Invoke-Az deployment group show -g $ResourceGroup -n $DeploymentName --query properties.outputs -o json | ConvertFrom-Json
$value = {
    param($key)
    $entry = $outputs.PSObject.Properties[$key]
    if (-not $entry -or -not $entry.Value.value) { throw "Deployment '$DeploymentName' has no '$key' output. Redeploy infra/main.bicep from master." }
    return [string]$entry.Value.value
}
$optional = { param($key) $entry = $outputs.PSObject.Properties[$key]; if ($entry -and $entry.Value.value) { [string]$entry.Value.value } else { '' } }
$registry = & $value registryName
$artifactAccountUrl = & $value artifactAccountUrl
$artifactContainer = & $value artifactContainerName
$workerClientId = & $value workerManagedIdentityClientId
$workerVault = & $value workerKeyVaultName
$webApp = & $optional webAppName
$webAppHost = & $optional webAppHostName

$group = Invoke-Az group show -n $ResourceGroup -o json | ConvertFrom-Json
$location = [string]$group.location
$groupTags = if ($group.PSObject.Properties['tags'] -and $group.tags) { $group.tags } else { [pscustomobject]@{} }
$saved = { param($name) $entry = $groupTags.PSObject.Properties[$SettingTags[$name]]; if ($entry) { [string]$entry.Value } else { '' } }
# New variables: a validated parameter refuses the empty value a missing setting gives.
$dataverse = if ($DataverseUrl) { $DataverseUrl.TrimEnd('/') } else { & $saved DataverseUrl }
$workerApplication = if ($WorkerApplicationId) { $WorkerApplicationId } else { & $saved WorkerApplicationId }
$powerPlatformTenant = if ($PowerPlatformTenantId) { $PowerPlatformTenantId } else { & $saved PowerPlatformTenantId }
# -LabelLanguages en-US,de is an array in PowerShell and one string from another shell.
$languages = if ($LabelLanguages) { $LabelLanguages -join ',' } else { & $saved LabelLanguages }
if (-not $powerPlatformTenant) { $powerPlatformTenant = [string]$account.tenantId }
$usages = if ($StandardUsages) { $StandardUsages } else { & $saved StandardUsages }
$importXref = $usages -eq 'On'
if (-not $dataverse -or -not $workerApplication) {
    throw "The first run needs -DataverseUrl and -WorkerApplicationId (and -PowerPlatformTenantId when that tenant is not the subscription's). They are saved on $ResourceGroup for later runs."
}

$identity = Invoke-Az identity list -g $ResourceGroup --query "[?clientId=='$workerClientId'] | [0].{id: id, principalId: principalId}" -o json | ConvertFrom-Json
if (-not $identity -or -not $identity.id) { throw "No user-assigned identity with client ID $workerClientId (the worker identity) in $ResourceGroup." }
$registryInfo = Invoke-Az acr show -n $registry --query '{id: id, loginServer: loginServer}' -o json | ConvertFrom-Json

Write-Host "Subscription $($account.name) ($subscription)"
Write-Host "Resource group $ResourceGroup ($location), deployment '$DeploymentName', web app $webApp"
Write-Host "Environment $dataverse, worker app $workerApplication, tenant $powerPlatformTenant"
Write-Host "Label languages: $(if ($languages) { $languages } else { '(the indexer default)' })"
Write-Host "Standard usages (find_usages on Microsoft's code): $(if ($importXref) { "on, with $SqlServerImage" } else { 'off' })"

# -- 2. Image ---------------------------------------------------------------------------------------
Write-Step 'Choosing the worker image'
$tag = $ImageTag
if (-not $tag) {
    if (-not $webApp) { throw 'This deployment has no web app to read the image tag from. Pass -ImageTag.' }
    $linuxFxVersion = Invoke-Az webapp config show -g $ResourceGroup -n $webApp --query linuxFxVersion -o tsv
    $tag = Get-ImageTagFromLinuxFxVersion $linuxFxVersion
    if (-not $tag) { throw "Could not read an image tag from the web app's image setting. Pass -ImageTag." }
    Write-Host "The web app runs tag $tag."
}
$image = "$($registryInfo.loginServer)/${WorkerRepository}:$tag"
& az acr repository show -n $registry --image "${WorkerRepository}:$tag" --query name -o tsv @script:Scope 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw ("The registry has no ${WorkerRepository}:$tag. Build both images from a checkout of that commit:`n" +
        "  az acr run -r $registry -f acr-build.yaml --set tag=$tag . --subscription $subscription")
}
Write-Host "Worker image $image"

# -- 3. One-time prerequisites ------------------------------------------------------------------
Write-Step 'Checking the prerequisites'
$providerState = Invoke-Az provider show -n Microsoft.ContainerInstance --query registrationState -o tsv
if ($providerState -ne 'Registered') {
    Write-Host 'Registering Microsoft.ContainerInstance in the subscription (once, free; a few minutes)...'
    Invoke-Az provider register -n Microsoft.ContainerInstance --wait | Out-Null
}
$pull = Invoke-Az role assignment list --assignee $identity.principalId --scope $registryInfo.id --role AcrPull --query 'length(@)' -o tsv
if ($pull -eq '0') {
    Write-Host "Letting the worker identity pull from $registry (AcrPull, once)..."
    Invoke-Az role assignment create --assignee-object-id $identity.principalId --assignee-principal-type ServicePrincipal `
        --role AcrPull --scope $registryInfo.id --output none | Out-Null
    # A new role assignment takes a moment to reach the registry.
    Start-Sleep -Seconds 60
}
Write-Host 'Ready.'

# -- 4. Run -----------------------------------------------------------------------------------------
$runId = 'refresh-' + (Get-Date).ToUniversalTime().ToString('yyyyMMdd') + 't' + (Get-Date).ToUniversalTime().ToString('HHmmss') + 'z'
$groupName = "aci-$runId"
Write-Step "Starting run $runId"
$acquisition = New-ContainerAcquisitionConfig -TenantId $powerPlatformTenant -ApplicationId $workerApplication `
    -DataverseUrl $dataverse -SecretName $WorkerSecretName -ArtifactAccountUrl $artifactAccountUrl `
    -ArtifactContainer $artifactContainer -WorkerClientId $workerClientId -TimeoutMinutes $TimeoutMinutes `
    -MemoryGb $MemoryGb -AppVersion $AppVersion -LabelLanguages $languages -ImportXref:$importXref
$sqlServer = if ($importXref) { @{ SqlServerImage = $SqlServerImage; SqlServerPassword = (New-SqlServerPassword) } } else { @{} }
$definition = New-ContainerGroupDefinition -Name $groupName -Location $location -Image $image `
    -RegistryServer $registryInfo.loginServer -WorkerIdentityId $identity.id -RunId $runId `
    -AcquisitionJson ($acquisition | ConvertTo-Json -Depth 10) `
    -SecretHelper (New-ContainerSecretHelper -WorkerClientId $workerClientId -WorkerVault $workerVault) `
    -Cpu $Cpu -MemoryGb $MemoryGb -Tags @{ purpose = 'd365mcp-bundle-refresh' } @sqlServer

$file = Join-Path ([IO.Path]::GetTempPath()) "$groupName.yaml"
[IO.File]::WriteAllText($file, ($definition | ConvertTo-Json -Depth 20))
$started = Get-Date
try {
    Invoke-Az container create -g $ResourceGroup --file $file --no-wait --output none | Out-Null
}
finally {
    Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
}
Write-Host "Container group ${groupName}: $Cpu vCPU, $MemoryGb GB. Stop it at any time with:"
Write-Host "  az container stop -g $ResourceGroup -n $groupName --subscription $subscription"

$deadline = $started.AddMinutes($TimeoutMinutes)
$printed = 0
$log = ''
$state = ''
$exitCode = $null
$lastState = ''
$containerState = ''
while ($true) {
    Start-Sleep -Seconds 30
    # A failed poll is retried at the next round rather than abandoning a running acquisition.
    $json = & az container show -g $ResourceGroup -n $groupName @script:Scope `
        --query "{state: instanceView.state, containerState: containers[?name=='acquire'] | [0].instanceView.currentState.state, exitCode: containers[?name=='acquire'] | [0].instanceView.currentState.exitCode}" -o json 2>$null
    if ($LASTEXITCODE -eq 0 -and $json) {
        # The projection makes absent fields null.
        $view = $json | ConvertFrom-Json
        $state = [string]$view.state
        $containerState = [string]$view.containerState
        if ($null -ne $view.exitCode) { $exitCode = [int]$view.exitCode }
        if ("$state/$containerState" -ne $lastState) {
            Write-Host "$(Get-Date -Format HH:mm:ss) group $state, container $(if ($containerState) { $containerState } else { 'not started' })"
            $lastState = "$state/$containerState"
        }
    }
    $text = & az container logs -g $ResourceGroup -n $groupName --container-name acquire @script:Scope 2>$null
    if ($LASTEXITCODE -eq 0 -and $text) {
        $log = ($text -join "`n")
        $new = Get-NewLogText -Log $log -PrintedLength $printed
        if ($new.Trim()) { Write-Host $new.Trim() }
        $printed = $log.Length
    }
    if ($state -in @('Succeeded', 'Failed', 'Stopped')) { break }
    if ($containerState -eq 'Terminated' -and $importXref) {
        # The SQL Server never ends by itself, so the group would stay running, and billed.
        Invoke-AzBestEffort container stop -g $ResourceGroup -n $groupName --output none
        $state = if ($exitCode -eq 0) { 'Succeeded' } else { 'Failed' }
        break
    }
    if ((Get-Date) -gt $deadline) {
        Write-Warning "Run $runId passed $TimeoutMinutes minutes; stopping the container group."
        Invoke-AzBestEffort container stop -g $ResourceGroup -n $groupName --output none
        $state = 'TimedOut'
        break
    }
}
$elapsed = (Get-Date) - $started
$result = Get-ContainerAcquisitionResult $log
$hours = $elapsed.TotalHours
Write-Host ("Run {0} ended as {1} after {2:N0} min: {3:N2} vCPU hours and {4:N2} GB hours of Container Instances." -f `
        $runId, $state, $elapsed.TotalMinutes, ($Cpu * $hours), ($MemoryGb * $hours))

if ($state -ne 'Succeeded' -or ($null -ne $exitCode -and $exitCode -ne 0) -or -not $result.Succeeded) {
    throw ("Run $runId did not publish a bundle (group $state, exit code $exitCode); see the log above. The container group is kept, " +
        "stopped and not billed. Read its log again with az container logs, then delete it:`n" +
        "  az container delete -g $ResourceGroup -n $groupName --yes --subscription $subscription")
}

# -- 5. After a published bundle ----------------------------------------------------------------
Write-Step 'Finishing'
if (-not $KeepContainer) {
    Invoke-AzBestEffort container delete -g $ResourceGroup -n $groupName --yes --output none
    Write-Host "Deleted container group $groupName."
}
$changed = @()
foreach ($setting in @{ DataverseUrl = $dataverse; WorkerApplicationId = $workerApplication; PowerPlatformTenantId = $powerPlatformTenant; LabelLanguages = $languages; StandardUsages = $usages }.GetEnumerator()) {
    if ($setting.Value -and (& $saved $setting.Key) -ne $setting.Value) { $changed += "$($SettingTags[$setting.Key])=$($setting.Value)" }
}
if ($changed) {
    # Merge adds these tags and leaves every other tag of the group as it is.
    Invoke-AzBestEffort tag update --resource-id $group.id --operation Merge --tags @changed --output none
    if ($LASTEXITCODE -eq 0) { Write-Host "Saved the settings of this run on $ResourceGroup, so the next run needs only -ResourceGroup." }
    else { Write-Warning "Could not save the settings on $ResourceGroup; pass them again next time." }
}

Write-Host "Bundle $($result.BundleId), pointer revision $($result.PointerRevision)."
if ($result.HeldByRollback) {
    Write-Warning 'A rollback hold is active, so the bundle was uploaded but not promoted. Run artifact promote or artifact clear-rollback to activate it.'
    return
}
if ($NoRestart -or -not $webApp) {
    Write-Host 'The web app loads the new bundle at its next start.'
    return
}
Write-Host "Restarting $webApp so it loads the new bundle. /health answers 503 until the bundle is loaded..."
Invoke-Az webapp restart -g $ResourceGroup -n $webApp --output none | Out-Null
$restarted = Get-Date
# Give the old instance time to go away, so its 200 is not taken for the new one's.
Start-Sleep -Seconds 60
$healthy = $false
while (((Get-Date) - $restarted).TotalMinutes -lt 30) {
    try {
        $response = Invoke-WebRequest -Uri "https://$webAppHost/health" -TimeoutSec 30 -SkipHttpErrorCheck
        if ($response.StatusCode -eq 200) { $healthy = $true; break }
    }
    catch { Write-Verbose "The health check failed: $($_.Exception.Message)" }
    Start-Sleep -Seconds 30
}
if (-not $healthy) { throw "$webApp did not answer /health with 200 within 30 minutes of the restart. Check its log stream." }
Write-Host ("{0} is ready again after {1:N0} min." -f $webApp, ((Get-Date) - $restarted).TotalMinutes)
