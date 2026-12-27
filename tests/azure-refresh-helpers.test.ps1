$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3.0
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $root 'scripts/azure-refresh-helpers.ps1')

function Assert-Equal {
    param([string]$Name, [object]$Expected, [object]$Actual)
    if ($Expected -ne $Actual) { throw "$Name failed. Expected '$Expected', got '$Actual'." }
}

function Assert-True {
    param([string]$Name, [bool]$Condition)
    if (-not $Condition) { throw "$Name failed." }
}

# Both scripts parse.
foreach ($script in 'scripts/azure-refresh-bundle.ps1', 'scripts/azure-refresh-helpers.ps1', 'scripts/worker/acquire-ude-sources.ps1') {
    $tokens = $null
    $parseErrors = $null
    [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $root $script), [ref]$tokens, [ref]$parseErrors) | Out-Null
    Assert-Equal "$script parses" 0 @($parseErrors).Count
}

# -- acquisition.json ---------------------------------------------------------------------------
$base = @{
    TenantId = '11111111-1111-1111-1111-111111111111'; ApplicationId = '22222222-2222-2222-2222-222222222222'
    DataverseUrl = 'https://contoso.crm4.dynamics.com/'; SecretName = 'power-platform-client-secret'
    ArtifactAccountUrl = 'https://stexample.blob.core.windows.net/'; ArtifactContainer = 'd365-artifacts'
    WorkerClientId = '33333333-3333-3333-3333-333333333333'; TimeoutMinutes = 180; MemoryGb = 16
}
$config = New-ContainerAcquisitionConfig @base -LabelLanguages 'en-US,de'
$json = $config | ConvertTo-Json -Depth 10
$parsed = $json | ConvertFrom-Json

Assert-Equal 'runs root is on the data volume' '/worker/data/runs' $parsed.runsRoot
Assert-Equal 'timeout leaves five minutes' ([long](175 * 60000)) ([long]$parsed.timeoutMs)
Assert-Equal 'one acquire step' 1 @($parsed.acquire).Count
$acquire = $parsed.acquire[0]
Assert-Equal 'acquire runs PowerShell 7' '/usr/local/bin/pwsh' $acquire.executable
$acquireArgs = @($acquire.args)
$argument = { param($name) $acquireArgs[[array]::IndexOf($acquireArgs, $name) + 1] }
Assert-Equal 'acquire script is the image copy' '/app/scripts/worker/acquire-ude-sources.ps1' (& $argument '-File')
Assert-Equal 'tenant' $base.TenantId (& $argument '-TenantId')
Assert-Equal 'application' $base.ApplicationId (& $argument '-ApplicationId')
Assert-Equal 'environment URL has no trailing slash' 'https://contoso.crm4.dynamics.com' (& $argument '-DataverseEnvironmentUri')
Assert-Equal 'secret helper comes from the config volume' '/worker/config/Get-WorkerSecret.ps1' (& $argument '-SecretHelper')
Assert-Equal 'cache is on the data volume' '/worker/data/cache' (& $argument '-CacheRoot')
Assert-Equal 'sources file is in the work folder' '${WORK_DIR}/sources.json' (& $argument '-SourcesFile')
Assert-Equal 'free space fits one version' '32' (& $argument '-RequiredFreeGb')
Assert-True 'no pinned version by default' ($acquireArgs -notcontains '-AppVersion')

$build = $parsed.build[0]
Assert-Equal 'build runs node' '/usr/local/bin/node' $build.executable
Assert-Equal 'heap is a quarter of the memory' '--max-old-space-size=8192' @((New-ContainerAcquisitionConfig @base -MemoryGb 32 -TimeoutMinutes 180).build[0].args)[0]
Assert-True 'the index is built in memory' (@($build.args)[-1] -eq '--in-memory')
Assert-True 'only the indexed files are extracted' (@($acquire.args) -contains '-IndexedFilesOnly')
Assert-True 'build runs prepare-bundle' (@($build.args) -contains 'prepare-bundle')
Assert-Equal 'label languages reach the indexer' 'en-US,de' $build.env.D365_INDEX_LABEL_LANGUAGES

Assert-Equal 'destination type' 'azure-blob' $parsed.destination.type
Assert-Equal 'account URL has no trailing slash' 'https://stexample.blob.core.windows.net' $parsed.destination.accountUrl
Assert-Equal 'worker identity publishes' $base.WorkerClientId $parsed.destination.managedIdentityClientId
Assert-True 'the config names the secret, never a value' ($json -notmatch '(?i)clientsecret|password')

$pinned = New-ContainerAcquisitionConfig @base -AppVersion '10.0.2095.13'
$pinnedArgs = @($pinned.acquire[0].args)
Assert-Equal 'a pinned version is passed on' '10.0.2095.13' $pinnedArgs[[array]::IndexOf($pinnedArgs, '-AppVersion') + 1]
Assert-True 'no label languages, no env' (-not $pinned.build[0].Contains('env'))
$base.MemoryGb = 4
Assert-Equal 'heap never drops under 4 GB' '--max-old-space-size=4096' @((New-ContainerAcquisitionConfig @base).build[0].args)[0]
$base.MemoryGb = 16

# -- Secret helper --------------------------------------------------------------------------------
$helper = New-ContainerSecretHelper -WorkerClientId $base.WorkerClientId -WorkerVault 'kv-wrk-example'
Assert-True 'helper asks the identity endpoint for the worker identity' ($helper.Contains("client_id=$($base.WorkerClientId)"))
Assert-True 'helper reads the worker vault' ($helper.Contains('https://kv-wrk-example.vault.azure.net/secrets/'))
Assert-True 'helper leaves no placeholder' ($helper -notmatch '__[A-Z_]+__')
$tokens = $null
$parseErrors = $null
[System.Management.Automation.Language.Parser]::ParseInput($helper, [ref]$tokens, [ref]$parseErrors) | Out-Null
Assert-Equal 'helper parses' 0 @($parseErrors).Count
foreach ($bad in @{ WorkerClientId = "x'; rm -rf /"; WorkerVault = 'kv-wrk-example' }, @{ WorkerClientId = $base.WorkerClientId; WorkerVault = 'kv.evil/..' }) {
    $threw = $false
    try { New-ContainerSecretHelper @bad | Out-Null } catch { $threw = $true }
    Assert-True 'helper refuses a value that is not a client ID or vault name' $threw
}

# -- Container group ------------------------------------------------------------------------------
$identityId = '/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/rg-example/providers/Microsoft.ManagedIdentity/userAssignedIdentities/id-worker-example'
$definition = New-ContainerGroupDefinition -Name 'aci-refresh-20260101t000000z' -Location 'swedencentral' `
    -Image 'crexample.azurecr.io/d365-fno-mcp-worker:abc123' -RegistryServer 'crexample.azurecr.io' `
    -WorkerIdentityId $identityId -RunId 'refresh-20260101t000000z' -AcquisitionJson $json -SecretHelper $helper `
    -Cpu 4 -MemoryGb 16 -Tags @{ purpose = 'd365mcp-bundle-refresh' }
$group = ($definition | ConvertTo-Json -Depth 20) | ConvertFrom-Json
Assert-Equal 'group type' 'Microsoft.ContainerInstance/containerGroups' $group.type
Assert-Equal 'runs once' 'Never' $group.properties.restartPolicy
Assert-Equal 'linux' 'Linux' $group.properties.osType
Assert-Equal 'identity type' 'UserAssigned' $group.identity.type
Assert-True 'the worker identity is assigned' ($null -ne $group.identity.userAssignedIdentities.PSObject.Properties[$identityId])
Assert-Equal 'the same identity pulls the image' $identityId $group.properties.imageRegistryCredentials[0].identity
Assert-Equal 'registry server' 'crexample.azurecr.io' $group.properties.imageRegistryCredentials[0].server
$container = $group.properties.containers[0].properties
Assert-Equal 'image' 'crexample.azurecr.io/d365-fno-mcp-worker:abc123' $container.image
Assert-Equal 'cpu' 4 $container.resources.requests.cpu
Assert-Equal 'memory' 16 $container.resources.requests.memoryInGB
$environment = @{}
foreach ($entry in $container.environmentVariables) { $environment[$entry.name] = $entry.value }
Assert-Equal 'run id reaches the container' 'refresh-20260101t000000z' $environment['D365_ACQUISITION_RUN_ID']
Assert-Equal 'config path reaches the container' '/worker/config/acquisition.json' $environment['D365_ACQUISITION_CONFIG']
$mounts = @{}
foreach ($mount in $container.volumeMounts) { $mounts[$mount.name] = $mount }
Assert-Equal 'config mount' '/worker/config' $mounts['config'].mountPath
Assert-True 'config is read-only' ([bool]$mounts['config'].readOnly)
Assert-Equal 'data mount' '/worker/data' $mounts['data'].mountPath
$volumes = @{}
foreach ($volume in $group.properties.volumes) { $volumes[$volume.name] = $volume }
$decode = { param($text) [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($text)) }
Assert-Equal 'acquisition.json travels unchanged' $json (& $decode $volumes['config'].secret.'acquisition.json')
Assert-Equal 'the secret helper travels unchanged' $helper (& $decode $volumes['config'].secret.'Get-WorkerSecret.ps1')
Assert-True 'the data volume is an empty one' ($null -ne $volumes['data'].PSObject.Properties['emptyDir'])

# -- With the SQL Server for the cross-reference backup -------------------------------------------
$withXref = New-ContainerAcquisitionConfig @base -ImportXref
Assert-True 'the build imports the cross-references' (@($withXref.build[0].args) -contains '--import-xref')
Assert-True 'without the switch it does not' (-not (@($config.build[0].args) -contains '--import-xref'))
Assert-True 'the config still carries no secret' (($withXref | ConvertTo-Json -Depth 10) -notmatch '(?i)password')
$password = New-SqlServerPassword
Assert-True 'the password is 40 letters and digits' ($password -cmatch '^[A-Za-z0-9]{40}$')
Assert-True 'the password has an upper-case letter, a lower-case letter and a digit' ($password -cmatch '[A-Z]' -and $password -cmatch '[a-z]' -and $password -match '[0-9]')
Assert-True 'two passwords differ' ($password -cne (New-SqlServerPassword))
$sqlDefinition = New-ContainerGroupDefinition -Name 'aci-refresh-20260101t000000z' -Location 'swedencentral' `
    -Image 'crexample.azurecr.io/d365-fno-mcp-worker:abc123' -RegistryServer 'crexample.azurecr.io' `
    -WorkerIdentityId $identityId -RunId 'refresh-20260101t000000z' -AcquisitionJson $json -SecretHelper $helper `
    -Cpu 4 -MemoryGb 16 -SqlServerImage 'mcr.microsoft.com/mssql/server:2025-latest' -SqlServerPassword $password
$sqlGroup = ($sqlDefinition | ConvertTo-Json -Depth 20) | ConvertFrom-Json
Assert-Equal 'two containers' 2 @($sqlGroup.properties.containers).Count
$worker = @($sqlGroup.properties.containers | Where-Object name -EQ 'acquire')[0].properties
$sql = @($sqlGroup.properties.containers | Where-Object name -EQ 'sqlserver')[0].properties
Assert-Equal 'the worker gives up one CPU' 3 $worker.resources.requests.cpu
Assert-Equal 'the worker gives up 3 GB' 13 $worker.resources.requests.memoryInGB
Assert-Equal 'the SQL Server gets one CPU' 1 $sql.resources.requests.cpu
Assert-Equal 'the SQL Server gets 3 GB' 3 $sql.resources.requests.memoryInGB
Assert-Equal 'the SQL Server image' 'mcr.microsoft.com/mssql/server:2025-latest' $sql.image
$connection = @($worker.environmentVariables | Where-Object name -EQ 'D365_XREF_CONNECTION_STRING')[0]
Assert-True 'the connection string is a secure value' ($connection.secureValue -and -not $connection.PSObject.Properties['value'])
Assert-True 'the connection string names localhost and the password' ($connection.secureValue.StartsWith('Server=localhost,1433;') -and $connection.secureValue.Contains("Password=$password;"))
$sqlEnvironment = @{}
foreach ($entry in $sql.environmentVariables) { $sqlEnvironment[$entry.name] = $entry }
Assert-Equal 'the free edition' 'Express' $sqlEnvironment['MSSQL_PID'].value
Assert-Equal 'the license is accepted' 'Y' $sqlEnvironment['ACCEPT_EULA'].value
Assert-Equal 'the SQL Server password is a secure value' $password $sqlEnvironment['MSSQL_SA_PASSWORD'].secureValue
Assert-Equal 'the SQL Server sees the data volume at the worker path' '/worker/data' $sql.volumeMounts[0].mountPath
Assert-True 'and only reads it' ([bool]$sql.volumeMounts[0].readOnly)
Assert-True 'the group exposes no address' (-not $sqlGroup.properties.PSObject.Properties['ipAddress'])
Assert-Equal 'without the image there is one container' 1 @($group.properties.containers).Count
foreach ($bad in @{ SqlServerPassword = 'short' }, @{ SqlServerPassword = $password; Cpu = 1 }, @{ SqlServerPassword = $password; MemoryGb = 8 }) {
    $arguments = @{ Name = 'g'; Location = 'l'; Image = 'i'; RegistryServer = 'r'; WorkerIdentityId = $identityId; RunId = 'r'
        AcquisitionJson = '{}'; SecretHelper = 'x'; Cpu = 4; MemoryGb = 16; SqlServerImage = 'mcr.microsoft.com/mssql/server:2025-latest' }
    foreach ($key in $bad.Keys) { $arguments[$key] = $bad[$key] }
    $threw = $false
    try { New-ContainerGroupDefinition @arguments | Out-Null } catch { $threw = $true }
    Assert-True "a SQL Server group with $($bad.Keys -join ', ') is refused" $threw
}

# -- What the container printed -------------------------------------------------------------------
$okLog = @'
Acquisition run refresh-1, v26.15.1, PowerShell 7.7.1
50 GB free of 50 GB on /worker/data
{"runId":"refresh-1","state":"succeeded","bundleId":"sha256:abc","pointerRevision":2,"statusFile":"/worker/data/runs/refresh-1/status.json"}
--- run status
{"schemaVersion":1,"runId":"refresh-1","attempt":1,"state":"succeeded","bundleId":"sha256:abc","pointerRevision":2}
ACQUISITION-OK
'@
$ok = Get-ContainerAcquisitionResult $okLog
Assert-True 'a finished run succeeded' $ok.Succeeded
Assert-Equal 'bundle id' 'sha256:abc' $ok.BundleId
Assert-Equal 'pointer revision' 2 $ok.PointerRevision
Assert-True 'no rollback hold' (-not $ok.HeldByRollback)

$held = Get-ContainerAcquisitionResult ($okLog -replace '"pointerRevision":2\}', '"pointerRevision":2,"promotionHeldByRollback":true}')
Assert-True 'a rollback hold is reported' $held.HeldByRollback

$failedLog = @'
Acquisition worker failed: The cache needs at least 32 GB free
--- run status
{"schemaVersion":1,"runId":"refresh-1","attempt":1,"state":"failed","error":"boom"}
ACQUISITION-FAILED (exit 1)
'@
$failed = Get-ContainerAcquisitionResult $failedLog
Assert-True 'a failed run is not a success' (-not $failed.Succeeded)
Assert-Equal 'failed state' 'failed' $failed.State
Assert-True 'an empty log is not a success' (-not (Get-ContainerAcquisitionResult '').Succeeded)
Assert-True 'a log that only mentions the marker in a sentence is not a success' (-not (Get-ContainerAcquisitionResult 'see ACQUISITION-OK below').Succeeded)

# -- Small readers --------------------------------------------------------------------------------
Assert-Equal 'tag of the web app image' 'e19f9e2' (Get-ImageTagFromLinuxFxVersion 'DOCKER|crexample.azurecr.io/d365-fno-mcp-server:e19f9e2')
Assert-Equal 'no tag in a digest reference' '' (Get-ImageTagFromLinuxFxVersion 'DOCKER|crexample.azurecr.io/d365-fno-mcp-server@sha256:abc')
Assert-Equal 'no tag in an empty setting' '' (Get-ImageTagFromLinuxFxVersion '')
Assert-Equal 'new log text' 'cd' (Get-NewLogText -Log 'abcd' -PrintedLength 2)
Assert-Equal 'nothing new' '' (Get-NewLogText -Log 'abcd' -PrintedLength 4)
Assert-Equal 'a shorter log prints nothing' '' (Get-NewLogText -Log 'ab' -PrintedLength 4)

# -- Selective extraction in acquire-ude-sources.ps1 --------------------------------------------
# The script runs as a whole, so its function is read from the parsed file and defined here.
$sourcesScript = Join-Path $PSScriptRoot '..' 'scripts' 'worker' 'acquire-ude-sources.ps1'
$ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $sourcesScript), [ref]$null, [ref]$null)
$function = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Expand-IndexedSdkFiles' }, $true)
Assert-True 'acquire-ude-sources.ps1 defines Expand-IndexedSdkFiles' ($null -ne $function)
. ([scriptblock]::Create($function.Extent.Text))
Add-Type -AssemblyName System.IO.Compression.FileSystem

function New-TestZip([string]$Path, [string[]]$Names) {
    $zip = [IO.Compression.ZipFile]::Open($Path, [IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($name in $Names) {
            $writer = New-Object IO.StreamWriter ($zip.CreateEntry($name).Open())
            try { $writer.Write("content of $name") } finally { $writer.Dispose() }
        }
    }
    finally { $zip.Dispose() }
}
function Get-RelativeFiles([string]$Root) {
    $full = (Resolve-Path -LiteralPath $Root).Path
    return @(Get-ChildItem -LiteralPath $full -Recurse -File | ForEach-Object { $_.FullName.Substring($full.Length + 1).Replace('\', '/') } | Sort-Object)
}

$extractRoot = Join-Path ([IO.Path]::GetTempPath()) "refresh-helpers-$PID"
New-Item -ItemType Directory -Force -Path $extractRoot | Out-Null
try {
    $sdkEntries = @(
        'bin/xppc.exe', 'bin/Microsoft.Dynamics.AX.Metadata.dll',
        'ApplicationSuite/Foundation/AxClass/SalesFormLetter.xml',
        'ApplicationSuite/Foundation/AxTable/SalesTable.xml',
        'ApplicationSuite/Foundation/AxLabelFile/LabelResources/en-US/SYS.en-US.label.txt',
        'ApplicationSuite/Foundation/AxLabelFile/LabelResources/ar/Leave.ar.Label.txt',
        'ApplicationSuite/Foundation/AxLabelFile/SYS_en-US.xml',
        'ApplicationSuite/Foundation/AxClass/Delta/SalesFormLetter.xml',
        'ApplicationSuite/Foundation/AxReport/SalesInvoice.xml',
        'ApplicationSuite/bin/Dynamics.AX.ApplicationSuite.dll',
        'ApplicationSuite/XppMetadata/Foundation/AxClass/SalesFormLetter.xml',
        'ApplicationSuite/Descriptor/Foundation.xml',
        'ApplicationSuite/Foundation/AxClass/Notes.txt'
    )
    $expected = @(
        'ApplicationSuite/Foundation/AxClass/SalesFormLetter.xml',
        'ApplicationSuite/Foundation/AxLabelFile/LabelResources/ar/Leave.ar.Label.txt',
        'ApplicationSuite/Foundation/AxLabelFile/LabelResources/en-US/SYS.en-US.label.txt',
        'ApplicationSuite/Foundation/AxLabelFile/SYS_en-US.xml',
        'ApplicationSuite/Foundation/AxReport/SalesInvoice.xml',
        'ApplicationSuite/Foundation/AxTable/SalesTable.xml',
        'bin/xppc.exe'
    )
    $flatZip = Join-Path $extractRoot 'flat.zip'
    New-TestZip $flatZip $sdkEntries
    $flat = Join-Path $extractRoot 'flat'
    Assert-Equal 'files extracted from a zip with the SDK at its root' $expected.Count (Expand-IndexedSdkFiles $flatZip $flat)
    Assert-Equal 'only what the index reads, and the marker' ($expected -join '|') ((Get-RelativeFiles $flat) -join '|')
    Assert-Equal 'file content is intact' 'content of ApplicationSuite/Foundation/AxTable/SalesTable.xml' (Get-Content -Raw (Join-Path $flat 'ApplicationSuite/Foundation/AxTable/SalesTable.xml'))

    # A single wrapping folder, with the zip's entries written with backslashes.
    $wrappedZip = Join-Path $extractRoot 'wrapped.zip'
    New-TestZip $wrappedZip (@($sdkEntries | ForEach-Object { "PackagesLocalDirectory\$($_.Replace('/', '\'))" }) + 'readme.xml')
    $wrapped = Join-Path $extractRoot 'wrapped'
    Assert-Equal 'files extracted from a wrapped zip' $expected.Count (Expand-IndexedSdkFiles $wrappedZip $wrapped)
    Assert-Equal 'the wrapping folder is kept, as a full extraction keeps it' (@($expected | ForEach-Object { "PackagesLocalDirectory/$_" } | Sort-Object) -join '|') ((Get-RelativeFiles $wrapped) -join '|')

    # The standard SDK spells some folders and endings in another letter case; a Linux run must still get them.
    $oddCase = @(
        'bin/xppc.exe',
        'ApplicationSuite/Foundation/axsecurityprivilege/CustTableView.xml',
        'ApplicationSuite/Foundation/axsecurityduty/CustTableMaintain.xml',
        'ApplicationPlatform/ApplicationPlatform/axMap/SysDataSetCacheTableMap.xml',
        'PersonnelManagement/PersonnelManagement/AxEDT/PayrollRate.xml',
        'Directory/Directory/AxClass/Upper.XML',
        'FinancialReporting/FinancialReporting/AxlabelFile/LabelResources/en-us/FinancialReporting.en-US.label.txt'
    )
    $oddCaseZip = Join-Path $extractRoot 'oddcase.zip'
    New-TestZip $oddCaseZip $oddCase
    $odd = Join-Path $extractRoot 'oddcase'
    Assert-Equal 'files extracted whatever their letter case' $oddCase.Count (Expand-IndexedSdkFiles $oddCaseZip $odd)
    Assert-Equal 'folders and endings in another letter case are kept as spelled' (@($oddCase | Sort-Object) -join '|') ((Get-RelativeFiles $odd) -join '|')

    $noSdkZip = Join-Path $extractRoot 'nosdk.zip'
    New-TestZip $noSdkZip @('ApplicationSuite/Foundation/AxClass/A.xml')
    $refused = $false
    try { Expand-IndexedSdkFiles $noSdkZip (Join-Path $extractRoot 'nosdk') | Out-Null } catch { $refused = $_.Exception.Message -like '*no bin\xppc.exe*' }
    Assert-True 'a zip without bin\xppc.exe is refused' $refused

    $escapeZip = Join-Path $extractRoot 'escape.zip'
    New-TestZip $escapeZip @('bin/xppc.exe', '../outside/AxClass/A.xml')
    $escape = Join-Path $extractRoot 'escape' 'inner'
    $refused = $false
    try { Expand-IndexedSdkFiles $escapeZip $escape | Out-Null } catch { $refused = $_.Exception.Message -like '*outside its root*' }
    Assert-True 'an entry that leaves the destination is refused' $refused
    Assert-True 'and nothing is written outside it' (-not (Test-Path -LiteralPath (Join-Path $extractRoot 'escape' 'outside')))
}
finally {
    Remove-Item -LiteralPath $extractRoot -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output 'azure-refresh-helpers: all checks passed.'
