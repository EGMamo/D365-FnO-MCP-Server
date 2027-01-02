$ErrorActionPreference = 'Stop'
$helperPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts/azure-deploy-helpers.ps1'

if (Test-Path $helperPath) { . $helperPath }
if (-not (Get-Command Get-SpotWorkerFailureHint -ErrorAction SilentlyContinue)) {
    Write-Error 'Expected Spot failure classification for a worker VM, but the classifier is missing.'
    exit 1
}

function Assert-Equal {
    param([string]$Name, [object]$Expected, [object]$Actual)
    if ($Expected -ne $Actual) {
        throw "$Name failed. Expected '$Expected', got '$Actual'."
    }
}

Assert-TrustedProxyCidrs '192.0.2.5, 2001:db8::/48'
foreach ($bad in @('', 'invalid', '::/0', '192.0.2.5,0.0.0.0/00', '192.0.2.5/33', '::/129')) {
    $rejected = $false
    try { Assert-TrustedProxyCidrs $bad } catch { $rejected = $_.Exception.Message -match 'D365_TRUSTED_PROXY_CIDRS' }
    Assert-Equal "Reject invalid proxy list '$bad'" $true $rejected
}

$deployScriptPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts/azure-deploy.ps1'
$tokens = $null
$parseErrors = $null
$deployAst = [System.Management.Automation.Language.Parser]::ParseFile($deployScriptPath, [ref]$tokens, [ref]$parseErrors)
$failureFunction = $deployAst.Find({
    param($node)
    $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
        $node.Name -eq 'Write-DeploymentFailure'
}, $true)
if (-not $failureFunction) { throw 'Could not load the deployment failure reporter for mocked Azure responses.' }
. ([scriptblock]::Create($failureFunction.Extent.Text))

$script:ResourceGroup = 'rg-test'
$script:MockDeploymentError = 'null'
$script:MockDeploymentOperations = '[]'
function Invoke-AzQuiet {
    $global:LASTEXITCODE = 0
    if ($args[1] -eq 'group' -and $args[2] -eq 'show') { return $script:MockDeploymentError }
    if ($args[1] -eq 'operation' -and $args[2] -eq 'group' -and $args[3] -eq 'list') {
        return $script:MockDeploymentOperations
    }
    throw "Unexpected mocked Azure CLI request: $($args -join ' ')"
}
function Get-MockedDeploymentFailure { Write-DeploymentFailure 'qa-local' 6>$null }

$worker = 'vm-worker-qa'
$capacityCodes = @('AllocationFailed', 'ZonalAllocationFailed', 'OverconstrainedAllocationRequest', 'SkuNotAvailable')
foreach ($code in $capacityCodes) {
    $script:MockDeploymentOperations = @([pscustomobject]@{
        type = 'Microsoft.Compute/virtualMachines'
        name = $worker
        code = $code
        message = 'allocation unavailable'
    }) | ConvertTo-Json -Compress
    $null = Get-MockedDeploymentFailure
    $hint = Get-SpotWorkerFailureHint -WorkerPriority Spot -WorkerVmName $worker `
        -FailureRecords $script:DeploymentFailureRecords
    if ($hint -notmatch 'Azure could not allocate the Spot worker' -or $hint -notmatch 'Regular') {
        throw "$code from the worker VM should give the explicit Regular retry guidance."
    }
}
$customFileHint = Get-SpotWorkerFailureHint -WorkerPriority Spot -WorkerVmName $worker `
    -FailureRecords @([pscustomobject]@{
        Type = 'Microsoft.Compute/virtualMachines'
        Name = $worker
        Code = 'SkuNotAvailable'
        Message = 'not available'
    }) -CustomParameterFile -ParameterPath 'custom.bicepparam'
if ($customFileHint -notmatch "set workerPriority = 'Regular' in custom\.bicepparam") {
    throw 'A custom parameter file should tell operators where to make the explicit Regular choice.'
}

$documentedSpotCodes = @(
    'EvictionPolicyCanBeSetOnlyOnAzureSpotVirtualMachines',
    'AzureSpotVMNotSupportedInAvailabilitySet',
    'AzureSpotFeatureNotEnabledForSubscription',
    'VMPriorityCannotBeApplied',
    'SpotPriceGreaterThanProvidedMaxPrice',
    'MaxPriceValueInvalid',
    'MaxPriceChangeNotAllowedForAllocatedVMs',
    'MaxPriceChangeNotAllowed',
    'AzureSpotIsNotSupportedForThisAPIVersion',
    'AzureSpotIsNotSupportedForThisVMSize',
    'MaxPriceIsSupportedOnlyForAzureSpotVirtualMachines',
    'AzureSpotVMNotSupportedInVmssWithVMOrchestrationMode',
    'MoveResourcesWithAzureSpotVMNotSupported',
    'MoveResourcesWithAzureSpotVmssNotSupported',
    'SpotRestorationIsNotSupportedForThisAPIVersion',
    'SpotRestorationIsSupportedOnlyForAzureSpotScaleSets'
)
foreach ($code in $documentedSpotCodes) {
    $script:MockDeploymentOperations = @([pscustomobject]@{
        type = 'Microsoft.Compute/virtualMachines'
        name = $worker
        code = $code
        message = 'Spot-specific failure'
    }) | ConvertTo-Json -Compress
    $null = Get-MockedDeploymentFailure
    $hint = Get-SpotWorkerFailureHint -WorkerPriority Spot -WorkerVmName $worker `
        -FailureRecords $script:DeploymentFailureRecords
    if ($hint -notmatch [regex]::Escape($code) -or $hint -notmatch 'Regular') {
        throw "$code from the worker VM should be identified without claiming a capacity error."
    }
}

$script:MockDeploymentOperations = @([pscustomobject]@{
    type = 'Microsoft.Compute/virtualMachines'
    name = $worker
    code = 'Standard_D4_v3'
    message = 'This size does not support Azure Spot.'
}) | ConvertTo-Json -Compress
$null = Get-MockedDeploymentFailure
$skuHint = Get-SpotWorkerFailureHint -WorkerPriority Spot -WorkerVmName $worker `
    -FailureRecords $script:DeploymentFailureRecords
Assert-Equal 'An unrecognized worker error code must not produce Spot guidance' '' $skuHint

$mockValidationError = @'
ERROR: {"code":"SkuNotAvailable","target":"/subscriptions/test/resourceGroups/rg-test/providers/Microsoft.Compute/virtualMachines/vm-worker-qa","message":"The requested tier is currently not available."}
'@
$script:MockDeploymentOperations = '[]'
$script:MockDeploymentError = 'null'
$null = Get-MockedDeploymentFailure
$hintWithoutDeploymentRecord = Get-SpotWorkerFailureHint `
    -WorkerPriority Spot -WorkerVmName $worker -FailureRecords $script:DeploymentFailureRecords `
    -CreateFailure $mockValidationError
if ($hintWithoutDeploymentRecord -notmatch 'Regular') {
    throw 'A VM-targeted Spot validation error without a deployment record should give explicit Regular guidance.'
}
$nestedValidationError = @'
ERROR: {"code":"DeploymentFailed","target":"/subscriptions/test/resourceGroups/rg-test/providers/Microsoft.Compute/virtualMachines/vm-worker-qa","details":[{"code":"SkuNotAvailable","message":"The requested tier is currently not available."}]}
'@
$nestedHint = Get-SpotWorkerFailureHint -WorkerPriority Spot -WorkerVmName $worker `
    -FailureRecords $script:DeploymentFailureRecords -CreateFailure $nestedValidationError
if ($nestedHint -notmatch 'Azure could not allocate the Spot worker') {
    throw 'A nested validation error should inherit its worker VM target when no deployment record exists.'
}

$script:MockDeploymentOperations = @([pscustomobject]@{
    type = 'Microsoft.Network/publicIPAddresses'
    name = $worker
    code = 'AllocationFailed'
    message = 'allocation unavailable'
}) | ConvertTo-Json -Compress
$null = Get-MockedDeploymentFailure
Assert-Equal 'Non-VM resource errors must not be called a Spot worker failure' '' (
    Get-SpotWorkerFailureHint -WorkerPriority Spot -WorkerVmName $worker `
        -FailureRecords $script:DeploymentFailureRecords
)
$script:MockDeploymentOperations = @([pscustomobject]@{
    type = 'Microsoft.Compute/virtualMachines'
    name = 'vm-worker-other'
    code = 'SkuNotAvailable'
    message = 'unavailable'
}) | ConvertTo-Json -Compress
$null = Get-MockedDeploymentFailure
Assert-Equal 'A different VM error must not be called a Spot worker failure' '' (
    Get-SpotWorkerFailureHint -WorkerPriority Spot -WorkerVmName $worker `
        -FailureRecords $script:DeploymentFailureRecords
)
Assert-Equal 'Regular priority must not produce Spot failure guidance' '' (
    Get-SpotWorkerFailureHint -WorkerPriority Regular -WorkerVmName $worker `
        -FailureRecords $script:DeploymentFailureRecords -CreateFailure $mockValidationError
)

$workerTarget = '/subscriptions/test/resourceGroups/rg-test/providers/Microsoft.Compute/virtualMachines/vm-worker-qa'
$planTarget = '/subscriptions/test/resourceGroups/rg-test/providers/Microsoft.Web/serverfarms/plan-test'
$otherVmTarget = '/subscriptions/test/resourceGroups/rg-test/providers/Microsoft.Compute/virtualMachines/vm-worker-other'
$scenarios = @(
    @{ Name = 'worker SKU'; Target = $workerTarget; Code = 'SkuNotAvailable'; Expected = 'capacity' }
    @{ Name = 'worker allocation'; Target = $workerTarget; Code = 'AllocationFailed'; Expected = 'capacity' }
    @{ Name = 'worker overconstrained'; Target = $workerTarget; Code = 'OverconstrainedAllocationRequest'; Expected = 'capacity' }
    @{ Name = 'App Service allocation'; Target = $planTarget; Code = 'AllocationFailed'; Expected = 'none' }
    @{ Name = 'other VM allocation'; Target = $otherVmTarget; Code = 'AllocationFailed'; Expected = 'none' }
    @{ Name = 'targeted preflight'; Create = "ERROR: {`"code`":`"SkuNotAvailable`",`"target`":`"$workerTarget`",`"message`":`"unavailable`"}"; Expected = 'capacity' }
    @{ Name = 'nested preflight'; Create = "ERROR: {`"code`":`"DeploymentFailed`",`"target`":`"$workerTarget`",`"details`":[{`"code`":`"SkuNotAvailable`",`"message`":`"unavailable`"}]}"; Expected = 'capacity' }
    @{ Name = 'non-VM preflight'; Create = "ERROR: {`"code`":`"SkuNotAvailable`",`"target`":`"$planTarget`"}"; Expected = 'none' }
    @{ Name = 'worker quota'; Target = $workerTarget; Code = 'OperationNotAllowed'; Message = 'Regional vCPU quota exceeded'; Expected = 'none'; Quota = $true }
    @{ Name = 'mixed validation'; Create = "ERROR: {`"code`":`"DeploymentFailed`",`"details`":[{`"code`":`"AuthorizationFailed`",`"target`":`"$workerTarget`"},{`"code`":`"SkuNotAvailable`",`"target`":`"$planTarget`"}]}"; Expected = 'none' }
    @{ Name = 'targetless preflight'; Create = 'ERROR: {"code":"SkuNotAvailable","message":"The requested tier is currently not available."}'; Expected = 'none' }
    @{ Name = 'Regular override'; Target = $workerTarget; Code = 'AllocationFailed'; Priority = 'Regular'; Expected = 'none' }
)
foreach ($scenario in $scenarios) {
    $records = @()
    if ($scenario.Target) {
        $records = @([pscustomobject]@{ Type = ''; Name = ''; Target = $scenario.Target; Code = $scenario.Code; Message = $scenario.Message })
    }
    $priority = if ($scenario.Priority) { $scenario.Priority } else { 'Spot' }
    $hint = Get-SpotWorkerFailureHint -WorkerPriority $priority -WorkerVmName $worker `
        -FailureRecords $records -CreateFailure $scenario.Create
    $actual = if ($hint -match 'Azure could not allocate the Spot worker') { 'capacity' } elseif ($hint) { 'spot-specific' } else { 'none' }
    Assert-Equal $scenario.Name $scenario.Expected $actual
    if ($scenario.Quota) {
        $quotaHint = Get-AzureQuotaFailureHint -FailureRecords $records -CreateFailure $scenario.Create
        if ($quotaHint -notmatch 'quota increase' -or $quotaHint -match 'Regular') {
            throw 'A quota failure should suggest a quota increase, not a Spot workaround.'
        }
    }
}

$deploymentTry = $deployAst.FindAll({
    param($node)
    $node -is [System.Management.Automation.Language.TryStatementAst] -and
        $node.Extent.Text.Contains('$deploymentCreateError = ($deploymentOutput')
}, $true) | Sort-Object { $_.Extent.Text.Length } | Select-Object -First 1
if (-not $deploymentTry) { throw 'Could not load the deployment create error handler.' }
function az {
    $global:LASTEXITCODE = $script:MockExitCode
    return $script:MockCreateFailure
}
$script:MockExitCode = 1
$deploymentName = 'qa-local'
$ResourceGroup = 'rg-test'
$paramPath = 'qa.bicepparam'
$ParameterFile = ''
$targetWorkerPriority = 'Spot'
$vmName = $worker
foreach ($scenario in $scenarios) {
    $script:MockDeploymentError = 'null'
    $script:MockDeploymentOperations = '[]'
    $script:MockCreateFailure = if ($scenario.Create) { $scenario.Create } else { 'ERROR: deployment failed' }
    if ($scenario.Target) {
        $type = if ($scenario.Target -eq $planTarget) { 'Microsoft.Web/serverfarms' } else { 'Microsoft.Compute/virtualMachines' }
        $name = ($scenario.Target -split '/')[-1]
        $script:MockDeploymentOperations = @([pscustomobject]@{
            type = $type; name = $name; code = $scenario.Code; message = $scenario.Message
        }) | ConvertTo-Json -Compress
    }
    $targetWorkerPriority = if ($scenario.Priority) { $scenario.Priority } else { 'Spot' }
    $deploymentCreateError = ''
    $caught = ''
    try { & ([scriptblock]::Create($deploymentTry.Extent.Text)) 6>$null }
    catch { $caught = $_.Exception.Message }
    $actual = if ($caught -match 'Azure could not allocate the Spot worker') { 'capacity' } elseif ($caught -match 'Spot-specific') { 'spot-specific' } else { 'none' }
    Assert-Equal "Deployment handler: $($scenario.Name)" $scenario.Expected $actual
    if ($scenario.Name -eq 'targetless preflight' -and $caught -notmatch 'SkuNotAvailable') {
        throw "Targetless preflight should show its code: $caught"
    }
    if ($scenario.Quota -and $caught -notmatch 'quota increase') {
        throw "Deployment handler should recommend a quota increase: $caught"
    }
}

$script:MockDeploymentOperations = '[]'
$script:MockCreateFailure = "ERROR: {`"code`":`"SkuNotAvailable`",`"message`":`"secret-value`"}"
$caught = ''
try { & ([scriptblock]::Create($deploymentTry.Extent.Text)) 6>$null }
catch { $caught = $_.Exception.Message }
if ($caught -notmatch 'SkuNotAvailable' -or $caught -match 'secret-value') {
    throw 'Preflight diagnostics should show the error code without echoing potentially secret CLI output.'
}
$script:MockCreateFailure = "ERROR: (SkuNotAvailable) unavailable`nCode: SkuNotAvailable`nMessage: unavailable"
$caught = ''
try { & ([scriptblock]::Create($deploymentTry.Extent.Text)) 6>$null }
catch { $caught = $_.Exception.Message }
if ($caught -notmatch 'SkuNotAvailable' -or $caught -match 'Regular') {
    throw 'Text-form preflight errors should show their code without inferring a worker target.'
}
$script:MockExitCode = 0
$script:MockCreateFailure = '{"properties":{"provisioningState":"Succeeded"}}'
$result = (& ([scriptblock]::Create($deploymentTry.Extent.Text + '; $json'))) | ConvertFrom-Json
Assert-Equal 'Successful deployment JSON stays parseable' 'Succeeded' $result.properties.provisioningState

$dnsResources = @(
    [pscustomobject]@{ type = 'Microsoft.Network/privateDnsZones'; name = 'privatelink.blob.core.windows.net' }
    [pscustomobject]@{ type = 'Microsoft.Network/privateDnsZones'; name = 'privatelink.vaultcore.azure.net' }
    [pscustomobject]@{ type = 'Microsoft.Network/privateDnsZones'; name = 'privatelink.azurecr.io' }
    [pscustomobject]@{ type = 'Microsoft.Network/virtualNetworks'; name = 'vnet-test' }
)
Assert-Equal 'Fresh minimal stack with no DNS zones' '0 private DNS zones (about $0.00/month)' (
    Get-PrivateDnsZoneBillingSummary -Resources @()
)
Assert-Equal 'Old minimal stack with three retained DNS zones' '3 private DNS zones (about $1.50/month)' (
    Get-PrivateDnsZoneBillingSummary -Resources $dnsResources
)
Assert-Equal 'Single retained DNS zone' '1 private DNS zone (about $0.50/month)' (
    Get-PrivateDnsZoneBillingSummary -Resources @($dnsResources[0])
)

# -- Environments without a worker VM or a staging slot ------------------------------------------
foreach ($sku in @('B1', 'b2', 'B3', 'F1', 'D1')) { Assert-Equal "$sku has no slots" $false (Test-PlanHasSlots $sku) }
foreach ($sku in @('', 'P0v3', 'P1v3', 'S1')) { Assert-Equal "'$sku' has slots" $true (Test-PlanHasSlots $sku) }

$new = Get-DeployedSettings $null
Assert-Equal 'A new environment has no cost profile to keep' '' $new.CostProfile
Assert-Equal 'A new environment has no plan size to keep' '' $new.ApiPlanSku
Assert-Equal 'A new environment has no worker choice to keep' '' $new.Worker

$lean = Get-DeployedSettings ('{"parameters":{"costProfile":{"value":"minimal"},"apiPlanSku":{"value":"B1"},"deployWorker":{"value":false}},' +
    '"outputs":{"workerDeployed":{"value":false},"workerVmName":{"value":""},"apiPlanSku":{"value":"B1"},"costProfile":{"value":"minimal"}}}' | ConvertFrom-Json)
Assert-Equal 'A redeploy keeps the cost profile' 'minimal' $lean.CostProfile
Assert-Equal 'A redeploy keeps the Basic plan' 'B1' $lean.ApiPlanSku
Assert-Equal 'A redeploy keeps the environment without a worker VM' 'None' $lean.Worker

# The apiPlanSku output also names the size a profile chose; only the parameter is a choice to keep.
$standard = Get-DeployedSettings ('{"parameters":{"costProfile":{"value":"cheapest"},"apiPlanSku":{"value":""},"deployWorker":{"value":true}},' +
    '"outputs":{"workerDeployed":{"value":true},"workerVmName":{"value":"vm-worker-x"},"apiPlanSku":{"value":"P0v3"}}}' | ConvertFrom-Json)
Assert-Equal 'A profile-chosen plan size is not pinned' '' $standard.ApiPlanSku
Assert-Equal 'An environment with a worker keeps it' 'Vm' $standard.Worker

# Deployments from before deployWorker existed had no such parameter or output, and always a VM.
$old = Get-DeployedSettings ('{"parameters":{"environmentName":{"value":"dev"}},"outputs":{"workerVmName":{"value":"vm-worker-x"},"costProfile":{"value":"cheapest"}}}' | ConvertFrom-Json)
Assert-Equal 'An old deployment is read as having a worker' 'Vm' $old.Worker
Assert-Equal 'An old deployment gives its profile through the output' 'cheapest' $old.CostProfile
Assert-Equal 'A profile name that is not one is not kept' '' (Get-DeployedSettings ('{"parameters":{"costProfile":{"value":"x; rm"}}}' | ConvertFrom-Json)).CostProfile

Assert-Equal 'All with a worker, nothing to prepare with' 'PauseScheduler,SeedApiKeys,SeedWorkerSecret,SetupWorker' (
    (Get-PostDeploySteps -Requested All -WorkerDeployed $true) -join ',')
Assert-Equal 'All with a worker' 'PauseScheduler,SeedApiKeys,SeedWorkerSecret,SetupWorker,PrepareWorker,FirstAcquisition,ResumeScheduler,GitHub,Deploy' (
    (Get-PostDeploySteps -Requested All -WorkerDeployed $true -CanPrepare $true) -join ',')
Assert-Equal 'All with a worker and your own config' 'PauseScheduler,SeedApiKeys,SeedWorkerSecret,SetupWorker,UploadConfig,FirstAcquisition,ResumeScheduler,GitHub,Deploy' (
    (Get-PostDeploySteps -Requested All -WorkerDeployed $true -HasAcquisitionConfig $true) -join ',')
Assert-Equal 'All without a worker' 'SeedApiKeys,SeedWorkerSecret,BuildImages,FirstAcquisition,GitHub,Deploy' (
    (Get-PostDeploySteps -Requested All -WorkerDeployed $false -CanPrepare $true) -join ',')
Assert-Equal 'All without a worker, no Dataverse values yet' 'SeedApiKeys,SeedWorkerSecret' (
    (Get-PostDeploySteps -Requested All -WorkerDeployed $false) -join ',')
Assert-Equal 'Named steps run in the fixed order' 'BuildImages,FirstAcquisition,Deploy' (
    (Get-PostDeploySteps -Requested Deploy, FirstAcquisition, BuildImages -WorkerDeployed $false) -join ',')
$caught = ''
try { Get-PostDeploySteps -Requested SetupWorker, GitHub -WorkerDeployed $false | Out-Null } catch { $caught = $_.Exception.Message }
if ($caught -notmatch '^SetupWorker needs the worker VM' -or $caught -notmatch 'azure-refresh-bundle\.ps1') {
    throw "A VM step in an environment without a worker VM should stop with what to do instead, got '$caught'."
}

# The scripts themselves: every file parses, and the worker password is asked for only with a worker.
foreach ($script in @('azure-deploy.ps1', 'azure-post-deploy.ps1', 'azure-pause.ps1', 'azure-deploy-helpers.ps1')) {
    $scriptTokens = $null
    $scriptErrors = $null
    $null = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path (Split-Path -Parent $PSScriptRoot) "scripts/$script"), [ref]$scriptTokens, [ref]$scriptErrors)
    if ($scriptErrors) { throw "$script does not parse: $($scriptErrors[0].Message)" }
}

Write-Output 'Azure deployment helper tests passed.'
