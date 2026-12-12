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
    $deploymentFailure = Get-MockedDeploymentFailure
    $hint = Get-SpotWorkerFailureHint -WorkerPriority Spot -WorkerVmName $worker `
        -FailureRecords $script:DeploymentFailureRecords -DeploymentFailure $deploymentFailure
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
    $deploymentFailure = Get-MockedDeploymentFailure
    $hint = Get-SpotWorkerFailureHint -WorkerPriority Spot -WorkerVmName $worker `
        -FailureRecords $script:DeploymentFailureRecords -DeploymentFailure $deploymentFailure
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
$deploymentFailure = Get-MockedDeploymentFailure
$skuHint = Get-SpotWorkerFailureHint -WorkerPriority Spot -WorkerVmName $worker `
    -FailureRecords $script:DeploymentFailureRecords -DeploymentFailure $deploymentFailure
if ($skuHint -notmatch 'SpotSkuNotSupported' -or $skuHint -notmatch 'Regular') {
    throw 'The documented VM-size-does-not-support-Spot response should suggest an explicit Regular choice.'
}

$mockValidationError = @'
ERROR: {"code":"SkuNotAvailable","target":"/subscriptions/test/resourceGroups/rg-test/providers/Microsoft.Compute/virtualMachines/vm-worker-qa","message":"The requested tier is currently not available."}
'@
$script:MockDeploymentOperations = '[]'
$script:MockDeploymentError = 'null'
$deploymentFailure = Get-MockedDeploymentFailure
$hintWithoutDeploymentRecord = Get-SpotWorkerFailureHint `
    -WorkerPriority Spot -WorkerVmName $worker -FailureRecords $script:DeploymentFailureRecords `
    -DeploymentFailure $deploymentFailure -CreateFailure $mockValidationError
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
$deploymentFailure = Get-MockedDeploymentFailure
Assert-Equal 'Non-VM resource errors must not be called a Spot worker failure' '' (
    Get-SpotWorkerFailureHint -WorkerPriority Spot -WorkerVmName $worker `
        -FailureRecords $script:DeploymentFailureRecords -DeploymentFailure $deploymentFailure
)
$script:MockDeploymentOperations = @([pscustomobject]@{
    type = 'Microsoft.Compute/virtualMachines'
    name = 'vm-worker-other'
    code = 'SkuNotAvailable'
    message = 'unavailable'
}) | ConvertTo-Json -Compress
$deploymentFailure = Get-MockedDeploymentFailure
Assert-Equal 'A different VM error must not be called a Spot worker failure' '' (
    Get-SpotWorkerFailureHint -WorkerPriority Spot -WorkerVmName $worker `
        -FailureRecords $script:DeploymentFailureRecords -DeploymentFailure $deploymentFailure
)
Assert-Equal 'Regular priority must not produce Spot failure guidance' '' (
    Get-SpotWorkerFailureHint -WorkerPriority Regular -WorkerVmName $worker `
        -FailureRecords $script:DeploymentFailureRecords -DeploymentFailure $deploymentFailure -CreateFailure $mockValidationError
)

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

Write-Output 'Azure deployment helper tests passed.'
