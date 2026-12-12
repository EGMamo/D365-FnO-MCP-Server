function Get-AzureCreateFailureRecords {
    param([string]$CreateFailure)

    $start = $CreateFailure.IndexOf('{')
    $end = $CreateFailure.LastIndexOf('}')
    if ($start -lt 0 -or $end -le $start) { return }
    try {
        $root = $CreateFailure.Substring($start, $end - $start + 1) | ConvertFrom-Json -ErrorAction Stop
    }
    catch {
        Write-Verbose 'Azure CLI validation error was not JSON; relying on deployment operation details.'
        return
    }

    $records = [Collections.Generic.List[object]]::new()
    $visit = {
        param($node, [string]$inheritedTarget)
        if ($null -eq $node) { return }
        $properties = $node.PSObject.Properties
        $target = [string]$properties['target']?.Value
        if ($properties['resourceId']) { $target = [string]$properties['resourceId'].Value }
        if (-not $target) { $target = $inheritedTarget }
        $code = [string]$properties['code']?.Value
        if ($code) {
            $records.Add([pscustomobject]@{
                Type = ''; Name = ''; Target = $target; Code = $code
                Message = [string]$properties['message']?.Value
            })
        }
        foreach ($property in @('error', 'details')) {
            if ($properties[$property]) {
                foreach ($child in @($properties[$property].Value)) { & $visit $child $target }
            }
        }
    }
    & $visit $root ''
    return $records.ToArray()
}

function Get-AzureQuotaFailureHint {
    param([object[]]$FailureRecords = @(), [string]$CreateFailure = '')

    foreach ($failure in @($FailureRecords) + @(Get-AzureCreateFailureRecords $CreateFailure)) {
        $code = [string]$failure.PSObject.Properties['Code']?.Value
        $message = [string]$failure.PSObject.Properties['Message']?.Value
        if ($code -match '(?i)quota' -or ($code -eq 'OperationNotAllowed' -and $message -match '(?i)\bquota\b')) {
            return ' Azure reported a quota limit. Request a quota increase for the affected resource and region before retrying.'
        }
    }
    return ''
}

function Get-SpotWorkerFailureHint {
    param(
        [string]$WorkerPriority,
        [string]$WorkerVmName,
        [object[]]$FailureRecords = @(),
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
    foreach ($failure in @($FailureRecords) + @(Get-AzureCreateFailureRecords $CreateFailure)) {
        $type = [string]$failure.PSObject.Properties['Type']?.Value
        $name = [string]$failure.PSObject.Properties['Name']?.Value
        $target = [string]$failure.PSObject.Properties['Target']?.Value
        if (($type -ieq 'Microsoft.Compute/virtualMachines' -and $name -ceq $WorkerVmName) -or
            $target -match $workerTargetPattern) {
            $code = [string]$failure.PSObject.Properties['Code']?.Value
            if ($code -in $capacityCodes -or $code -in $documentedSpotCodes) { $workerCodes.Add($code) }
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
