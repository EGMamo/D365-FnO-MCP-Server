function Assert-TrustedProxyCidrs {
    param([string]$Cidrs)

    foreach ($entry in $Cidrs.Split(',')) {
        $parts = $entry.Trim().Split('/')
        $ip = $null
        if ($parts.Count -gt 2 -or -not [IPAddress]::TryParse($parts[0], [ref]$ip) -or
            ($ip.AddressFamily -eq 'InterNetwork' -and $ip.ToString() -ne $parts[0])) {
            throw 'Set D365_TRUSTED_PROXY_CIDRS to the comma-separated direct proxy IPs or CIDR ranges seen by the container socket for this environment.'
        }
        $max = if ($ip.AddressFamily -eq 'InterNetwork' -or $ip.IsIPv4MappedToIPv6) { 32 } else { 128 }
        if ($parts.Count -eq 2 -and ($parts[1] -notmatch '^[0-9]+$' -or [double]$parts[1] -lt 1 -or [double]$parts[1] -gt $max)) {
            throw "D365_TRUSTED_PROXY_CIDRS requires a prefix between 1 and $max for this address."
        }
    }
}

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

# True when an App Service plan of this size has deployment slots. Free, Shared (D) and Basic plans
# have none; the empty size means the cost profile's own, which is a Premium plan.
# Matches apiStagingSlot in infra/main.bicep.
function Test-PlanHasSlots {
    param([string]$Sku)

    if ([string]::IsNullOrWhiteSpace($Sku)) { return $true }
    return $Sku.Substring(0, 1).ToUpperInvariant() -notin @('F', 'D', 'B')
}

# The settings a redeploy keeps unless told otherwise, from the properties of the environment's
# newest infra/main.bicep deployment ($null for a new environment). Empty values mean "not known":
# CostProfile ('' or a profile name), ApiPlanSku ('' when the profile chose the size) and Worker
# ('' , 'Vm' or 'None').
function Get-DeployedSettings {
    param($Deployment)

    $settings = [pscustomobject]@{ CostProfile = ''; ApiPlanSku = ''; Worker = '' }
    if ($null -eq $Deployment) { return $settings }
    $read = {
        param([string]$Section, [string]$Key)
        $bag = $Deployment.PSObject.Properties[$Section]?.Value
        if ($null -eq $bag) { return $null }
        $entry = $bag.PSObject.Properties[$Key]?.Value
        if ($null -eq $entry) { return $null }
        return $entry.PSObject.Properties['value']?.Value
    }
    $costProfile = [string](& $read 'parameters' 'costProfile')
    if (-not $costProfile) { $costProfile = [string](& $read 'outputs' 'costProfile') }
    if ($costProfile -in @('standard', 'cheapest', 'minimal')) { $settings.CostProfile = $costProfile }

    # The parameter, not the apiPlanSku output: the output also names the size a profile chose.
    $sku = [string](& $read 'parameters' 'apiPlanSku')
    if ($sku -match '^[A-Za-z][A-Za-z0-9]{1,9}$') { $settings.ApiPlanSku = $sku }

    # Deployments from before these values existed always had a worker VM.
    $worker = & $read 'outputs' 'workerDeployed'
    if ($null -eq $worker) { $worker = & $read 'parameters' 'deployWorker' }
    if ($null -eq $worker) { $worker = [bool][string](& $read 'outputs' 'workerVmName') }
    $settings.Worker = if ([bool]$worker) { 'Vm' } else { 'None' }
    return $settings
}

# The steps azure-post-deploy.ps1 runs, in order. With a worker VM, -Step All is every VM step
# (stopping after SetupWorker when the acquisition cannot be prepared yet). Without one there is
# no VM or scheduler to act on: the images are built in the registry and the first acquisition
# runs in a container, and a VM step named explicitly is an error rather than a silent skip.
function Get-PostDeploySteps {
    param(
        [string[]]$Requested = @('All'),
        [bool]$WorkerDeployed = $true,
        [bool]$CanPrepare = $false,
        [bool]$HasAcquisitionConfig = $false
    )

    $order = @('PauseScheduler', 'SeedApiKeys', 'SeedWorkerSecret', 'SetupWorker', 'PrepareWorker', 'UploadConfig',
        'BuildImages', 'FirstAcquisition', 'ResumeScheduler', 'GitHub', 'Deploy')
    $vmOnly = @('PauseScheduler', 'SetupWorker', 'PrepareWorker', 'UploadConfig', 'ResumeScheduler')

    if (-not $WorkerDeployed) {
        $refused = @($Requested | Where-Object { $_ -in $vmOnly })
        if ($refused.Count -gt 0) {
            throw ("$($refused -join ', ') need$(if ($refused.Count -eq 1) { 's' }) the worker VM, and this environment was deployed without one " +
                '(deployWorker = false). Its bundle is built in a container: use -Step BuildImages,FirstAcquisition, or scripts/azure-refresh-bundle.ps1 for a later refresh.')
        }
        if ($Requested -contains 'All') {
            if ($CanPrepare) { return @('SeedApiKeys', 'SeedWorkerSecret', 'BuildImages', 'FirstAcquisition', 'GitHub', 'Deploy') }
            return @('SeedApiKeys', 'SeedWorkerSecret')
        }
        return @($order | Where-Object { $Requested -contains $_ })
    }

    if ($Requested -contains 'All') {
        # The worker VM builds its own copy of the server, so no image is built for it here.
        $all = @($order | Where-Object { $_ -ne 'BuildImages' })
        if ($CanPrepare -or $HasAcquisitionConfig) {
            return @($all | Where-Object { ($_ -ne 'PrepareWorker' -or $CanPrepare) -and ($_ -ne 'UploadConfig' -or $HasAcquisitionConfig) })
        }
        return @($all[0..3])
    }
    return @($order | Where-Object { $Requested -contains $_ })
}
