# Pure helpers of scripts/azure-refresh-bundle.ps1: they build what the worker container gets and
# read what it prints, without calling Azure. tests/azure-refresh-helpers.test.ps1 covers them.

# Paths inside the worker image (Dockerfile.worker) and its two mounted volumes.
$script:ContainerAppRoot = '/app'
$script:ContainerConfigRoot = '/worker/config'
$script:ContainerDataRoot = '/worker/data'

# Room for one version's downloads (the SDK zip, 4 GB, and the other assets, 8 GB), the files
# extracted from it, the index and the copies the bundle step makes. The container starts empty
# each run, so no room for a second version is needed.
$script:ContainerRequiredFreeGb = 32

# acquisition.json for a run in the worker container: the same pipeline azure-post-deploy.ps1
# writes for the worker VM, with the image's paths. It carries no secret: the acquire step reads the
# client secret at run time through the secret helper.
function New-ContainerAcquisitionConfig {
    param(
        [Parameter(Mandatory)][string]$TenantId,
        [Parameter(Mandatory)][string]$ApplicationId,
        [Parameter(Mandatory)][string]$DataverseUrl,
        [Parameter(Mandatory)][string]$SecretName,
        [Parameter(Mandatory)][string]$ArtifactAccountUrl,
        [Parameter(Mandatory)][string]$ArtifactContainer,
        [Parameter(Mandatory)][string]$WorkerClientId,
        [Parameter(Mandatory)][int]$TimeoutMinutes,
        [Parameter(Mandatory)][int]$MemoryGb,
        [string]$AppVersion,
        [string]$LabelLanguages
    )

    $sourcesArgs = @('-NoProfile', '-NonInteractive',
        '-File', "$script:ContainerAppRoot/scripts/worker/acquire-ude-sources.ps1",
        '-TenantId', $TenantId, '-ApplicationId', $ApplicationId,
        '-DataverseEnvironmentUri', $DataverseUrl.TrimEnd('/'), '-SecretName', $SecretName,
        '-SecretHelper', "$script:ContainerConfigRoot/Get-WorkerSecret.ps1",
        '-CacheRoot', "$script:ContainerDataRoot/cache", '-SourcesFile', '${WORK_DIR}/sources.json',
        '-RequiredFreeGb', "$script:ContainerRequiredFreeGb",
        # A container group's disk is slow at many small writes (about 75 a second, measured), so the
        # run extracts only the files the index reads and builds the index in memory.
        '-IndexedFilesOnly')
    if ($AppVersion) { $sourcesArgs += @('-AppVersion', $AppVersion) }

    # A quarter of the container's memory for the indexer's heap, at least Node's default of about
    # 4 GB: the index itself is held in memory outside that heap until it is written (--in-memory).
    $heapMb = [Math]::Max(4096, [int]($MemoryGb * 1024 / 4))
    $build = [ordered]@{
        name       = 'prepare-bundle'
        executable = '/usr/local/bin/node'
        args       = @("--max-old-space-size=$heapMb", "$script:ContainerAppRoot/dist/src/index.js", 'prepare-bundle',
            '--sources', '${WORK_DIR}/sources.json', '--db-path', '${SOURCE_DB}',
            '--bundle-options', '${BUNDLE_OPTIONS_FILE}', '--in-memory')
    }
    if ($LabelLanguages) { $build['env'] = [ordered]@{ D365_INDEX_LABEL_LANGUAGES = $LabelLanguages } }

    return [ordered]@{
        runsRoot          = "$script:ContainerDataRoot/runs"
        sourceDatabase    = 'd365_index.db'
        bundleOptionsFile = 'bundle-options.json'
        # Five minutes inside the caller's limit, so the run stops and reports before it is cut off.
        timeoutMs         = [long](($TimeoutMinutes - 5) * 60000)
        acquire           = @([ordered]@{
                name       = 'acquire-ude-sources'
                executable = '/usr/local/bin/pwsh'
                args       = $sourcesArgs
            })
        build             = @($build)
        destination       = [ordered]@{
            type                    = 'azure-blob'
            accountUrl              = $ArtifactAccountUrl.TrimEnd('/')
            containerName           = $ArtifactContainer
            managedIdentityClientId = $WorkerClientId
        }
    }
}

# Get-WorkerSecret.ps1 for the container: reads one secret of the worker vault with the worker
# identity. The identity endpoint of a new container group can take a moment to answer, so the
# token request is retried. The value goes to the caller only.
function New-ContainerSecretHelper {
    param(
        [Parameter(Mandatory)][string]$WorkerClientId,
        [Parameter(Mandatory)][string]$WorkerVault
    )
    if ($WorkerClientId -notmatch '^[0-9a-fA-F-]{36}$') { throw "'$WorkerClientId' is not a client ID." }
    if ($WorkerVault -notmatch '^[A-Za-z0-9-]{3,24}$') { throw "'$WorkerVault' is not a Key Vault name." }
    return @'
param([Parameter(Mandatory = $true)][string]$Name)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$tokenUri = 'http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https%3A%2F%2Fvault.azure.net&client_id=__CLIENT_ID__'
$token = $null
for ($attempt = 1; $attempt -le 6 -and -not $token; $attempt++) {
    try { $token = (Invoke-RestMethod -Headers @{ Metadata = 'true' } -Uri $tokenUri -TimeoutSec 30).access_token }
    catch {
        if ($attempt -eq 6) { throw "The worker identity gave no token for the vault: $($_.Exception.Message)" }
        Start-Sleep -Seconds 10
    }
}
(Invoke-RestMethod -Headers @{ Authorization = "Bearer $token" } -Uri "https://__VAULT__.vault.azure.net/secrets/$($Name)?api-version=7.4").value
'@.Replace('__CLIENT_ID__', $WorkerClientId).Replace('__VAULT__', $WorkerVault)
}

# The container group for `az container create --file`: one container that runs once, the worker
# identity for the image pull, the vault and the storage account, the two generated files as a
# read-only volume, and an empty volume for the cache and the work files. JSON is valid YAML, so
# the caller writes this with ConvertTo-Json.
function New-ContainerGroupDefinition {
    param(
        [Parameter(Mandatory)][string]$Name,
        [Parameter(Mandatory)][string]$Location,
        [Parameter(Mandatory)][string]$Image,
        [Parameter(Mandatory)][string]$RegistryServer,
        [Parameter(Mandatory)][string]$WorkerIdentityId,
        [Parameter(Mandatory)][string]$RunId,
        [Parameter(Mandatory)][string]$AcquisitionJson,
        [Parameter(Mandatory)][string]$SecretHelper,
        [Parameter(Mandatory)][int]$Cpu,
        [Parameter(Mandatory)][int]$MemoryGb,
        [hashtable]$Tags = @{}
    )
    $encode = { param($text) [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($text)) }
    return [ordered]@{
        apiVersion = '2023-05-01'
        type       = 'Microsoft.ContainerInstance/containerGroups'
        name       = $Name
        location   = $Location
        tags       = $Tags
        identity   = [ordered]@{
            type                   = 'UserAssigned'
            userAssignedIdentities = @{ $WorkerIdentityId = @{} }
        }
        properties = [ordered]@{
            osType                   = 'Linux'
            sku                      = 'Standard'
            restartPolicy            = 'Never'
            imageRegistryCredentials = @([ordered]@{ server = $RegistryServer; identity = $WorkerIdentityId })
            containers               = @([ordered]@{
                    name       = 'acquire'
                    properties = [ordered]@{
                        image                = $Image
                        environmentVariables = @(
                            [ordered]@{ name = 'D365_ACQUISITION_CONFIG'; value = "$script:ContainerConfigRoot/acquisition.json" },
                            [ordered]@{ name = 'D365_ACQUISITION_RUN_ID'; value = $RunId })
                        resources            = [ordered]@{ requests = [ordered]@{ cpu = $Cpu; memoryInGB = $MemoryGb } }
                        volumeMounts         = @(
                            [ordered]@{ name = 'config'; mountPath = $script:ContainerConfigRoot; readOnly = $true },
                            [ordered]@{ name = 'data'; mountPath = $script:ContainerDataRoot; readOnly = $false })
                    }
                })
            volumes                  = @(
                [ordered]@{
                    name   = 'config'
                    secret = [ordered]@{
                        'acquisition.json'     = (& $encode $AcquisitionJson)
                        'Get-WorkerSecret.ps1' = (& $encode $SecretHelper)
                    }
                },
                [ordered]@{ name = 'data'; emptyDir = @{} })
        }
    }
}

# What the container printed at the end: container-acquire.sh ends with ACQUISITION-OK or
# ACQUISITION-FAILED, and `acquire` prints one JSON line with the run's result before that.
function Get-ContainerAcquisitionResult {
    param([string]$Log)

    $result = [ordered]@{ Succeeded = $false; State = ''; BundleId = ''; PointerRevision = $null; HeldByRollback = $false }
    if (-not $Log) { return [pscustomobject]$result }
    $lines = @($Log -split "`r?`n" | Where-Object { $_ })
    $result.Succeeded = [bool]($lines | Where-Object { $_ -match '^ACQUISITION-OK\s*$' })
    foreach ($line in $lines) {
        if ($line -notmatch '^\{.*"runId".*\}\s*$') { continue }
        try { $json = $line | ConvertFrom-Json -ErrorAction Stop } catch { continue }
        $properties = $json.PSObject.Properties
        if ($properties['state']) { $result.State = [string]$json.state }
        if ($properties['bundleId'] -and $json.bundleId) { $result.BundleId = [string]$json.bundleId }
        if ($properties['pointerRevision'] -and $null -ne $json.pointerRevision) { $result.PointerRevision = [int]$json.pointerRevision }
        if ($properties['promotionHeldByRollback'] -and $json.promotionHeldByRollback) { $result.HeldByRollback = $true }
    }
    return [pscustomobject]$result
}

# The tag of a web app's container image setting, 'DOCKER|<registry>/<repository>:<tag>'.
function Get-ImageTagFromLinuxFxVersion {
    param([string]$LinuxFxVersion)
    if ($LinuxFxVersion -match '^DOCKER\|[^|@]+/[^/:@|]+:([A-Za-z0-9_][A-Za-z0-9_.-]{0,127})$') { return $Matches[1] }
    return ''
}

# The part of a log that was not printed yet. Container logs are fetched whole each time.
function Get-NewLogText {
    param([string]$Log, [int]$PrintedLength)
    if (-not $Log -or $Log.Length -le $PrintedLength) { return '' }
    return $Log.Substring($PrintedLength)
}
