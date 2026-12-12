function Get-SpotWorkerFailureHint {
    param(
        [string]$WorkerPriority,
        [string]$WorkerVmName,
        [object[]]$FailureRecords = @(),
        [string]$DeploymentFailure = '',
        [string]$CreateFailure = '',
        [switch]$CustomParameterFile,
        [string]$ParameterPath
    )

    if ($WorkerPriority -ne 'Spot' -or -not $WorkerVmName) { return '' }

    $workerName = [regex]::Escape($WorkerVmName)
    $workerTargetPattern = '(?i)Microsoft\.Compute/virtualMachines(?:/|[\s:''"]+)' +
        $workerName + '(?=$|[\s/''",.:])'
    $capacityCodes = @('AllocationFailed', 'ZonalAllocationFailed', 'OverconstrainedAllocationRequest', 'SkuNotAvailable')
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

    $workerCodes = [Collections.Generic.List[string]]::new()
    foreach ($failure in $FailureRecords) {
        $type = [string]$failure.Type
        $name = [string]$failure.Name
        $target = [string]$failure.Target
        if (($type -ieq 'Microsoft.Compute/virtualMachines' -and $name -ceq $WorkerVmName) -or
            $target -match $workerTargetPattern) {
            $code = [string]$failure.Code
            if ($code) { $workerCodes.Add($code) }
            if ([string]$failure.Message -match '(?i)This size does not support Azure Spot') {
                $workerCodes.Add('SpotSkuNotSupported')
            }
        }
    }

    foreach ($text in @($DeploymentFailure, $CreateFailure)) {
        if (-not $text) { continue }
        foreach ($line in ($text -split '\r?\n')) {
            if ($line -notmatch $workerTargetPattern) { continue }
            foreach ($code in @($capacityCodes) + @($documentedSpotCodes)) {
                if ($line -match "(?i)(?<![A-Za-z0-9_])$([regex]::Escape($code))(?![A-Za-z0-9_])") {
                    $workerCodes.Add($code)
                }
            }
            if ($line -match '(?i)This size does not support Azure Spot') {
                $workerCodes.Add('SpotSkuNotSupported')
            }
        }
    }

    if ($CreateFailure) {
        $jsonStart = $CreateFailure.IndexOf('{')
        $jsonEnd = $CreateFailure.LastIndexOf('}')
        if ($jsonStart -ge 0 -and $jsonEnd -gt $jsonStart) {
            try {
                $root = $CreateFailure.Substring($jsonStart, $jsonEnd - $jsonStart + 1) | ConvertFrom-Json
                $visit = {
                    param($node, [string]$inheritedTarget)
                    if ($null -eq $node) { return }
                    $properties = $node.PSObject.Properties
                    $codeProperty = $properties['code']
                    $targetProperty = $properties['target']
                    $resourceProperty = $properties['resourceId']
                    $messageProperty = $properties['message']
                    $target = if ($targetProperty) { [string]$targetProperty.Value } else { '' }
                    if ($resourceProperty) { $target += " $([string]$resourceProperty.Value)" }
                    if (-not $target) { $target = $inheritedTarget }
                    $message = if ($messageProperty) { [string]$messageProperty.Value } else { '' }
                    if (($target -match $workerTargetPattern) -and $codeProperty) {
                        $workerCodes.Add([string]$codeProperty.Value)
                    }
                    if (($target -match $workerTargetPattern) -and $message -match '(?i)This size does not support Azure Spot') {
                        $workerCodes.Add('SpotSkuNotSupported')
                    }
                    $details = $properties['details']
                    if ($details) {
                        foreach ($child in @($details.Value)) { & $visit $child $target }
                    }
                }
                & $visit $root ''
            }
            catch {
                Write-Verbose 'Azure CLI validation error was not JSON; relying on deployment operation details.'
            }
        }
    }

    if ($workerCodes.Count -eq 0) { return '' }
    if (@($workerCodes | Where-Object { $_ -in $capacityCodes }).Count -gt 0) {
        $retry = if ($CustomParameterFile) {
            "set workerPriority = 'Regular' in $ParameterPath and run the deployment again"
        }
        else {
            'rerun with -WorkerPriority Regular'
        }
        return " Azure could not allocate the Spot worker. If Spot capacity is unavailable in this region, $retry. Regular costs more and is not evicted for Spot capacity."
    }

    $codes = @($workerCodes | Sort-Object -Unique)
    $retry = if ($CustomParameterFile) {
        "set workerPriority = 'Regular' in $ParameterPath if you want a non-Spot worker"
    }
    else {
        'choose -WorkerPriority Regular if you want a non-Spot worker'
    }
    return " Azure reported a Spot-specific worker error ($($codes -join ', ')). Review the errors above; $retry. Regular costs more."
}

function Get-PrivateDnsZoneBillingSummary {
    param([object[]]$Resources = @())

    $count = @($Resources | Where-Object { $_.type -ieq 'Microsoft.Network/privateDnsZones' }).Count
    $noun = if ($count -eq 1) { 'private DNS zone' } else { 'private DNS zones' }
    $monthlyCost = ([math]::Round($count * 0.5, 2)).ToString('0.00', [Globalization.CultureInfo]::InvariantCulture)
    return "$count $noun (about `$$monthlyCost/month)"
}
