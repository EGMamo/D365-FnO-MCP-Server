<#
.SYNOPSIS
Reads X++ compiler best-practice logs (Dynamics.AX.<Model>.xppbp.xml) and prints their findings as JSON.

.DESCRIPTION
Read-only: opens the logs, writes JSON to standard output and nothing else. Runs in Windows PowerShell 5.1 and
PowerShell 7. Exits 1 when no log is found (at all, or for
-Model) or a named log cannot be read.

.PARAMETER Path
Log files, or folders to search for *.xppbp.xml: a package folder or the custom metadata folder that holds the packages.
Default: D365_CUSTOM_METADATA_DIR.

.PARAMETER Rule
Part of a rule name, for example LabelIsText.

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File Read-BpFindings.ps1 -Path C:\Repo\Metadata\ContosoPackage -Severity Error
#>
[CmdletBinding()]
param(
    [string[]] $Path,
    [string] $Model,
    [string] $Element,
    [string] $ElementType,
    [string] $Rule,
    [string] $Severity,
    [ValidateRange(1, 5000)] [int] $Limit = 100
)

$ErrorActionPreference = 'Stop'
# Windows PowerShell writes the console's code page by default, which garbles names outside it.
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { Write-Verbose 'No console to set.' }
# Folder levels searched below a given folder: <metadata>\<Package>\bin\<log> is two, with room for a build output folder.
$MaxDepth = 4

function Stop-WithMessage([string] $Message) {
    [Console]::Error.WriteLine($Message)
    exit 1
}

# Metadata folders (Ax*, Descriptor, XppMetadata) hold no logs and can hold tens of thousands of files.
function Find-BpLog([string] $Folder, [int] $Depth) {
    Get-ChildItem -LiteralPath $Folder -Filter '*.xppbp.xml' -File -ErrorAction SilentlyContinue
    if ($Depth -ge $MaxDepth) { return }
    Get-ChildItem -LiteralPath $Folder -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -notmatch '^(Ax[A-Z].*|Descriptor|XppMetadata|\.git|node_modules)$' } |
        ForEach-Object { Find-BpLog $_.FullName ($Depth + 1) }
}

# A value from a child element or an attribute; the names differ between compiler versions.
function Get-Value([System.Xml.XmlElement] $Node, [string[]] $Names) {
    foreach ($child in $Node.ChildNodes) {
        if ($child.NodeType -eq 'Element' -and $Names -contains $child.LocalName) { return $child.InnerText.Trim() }
    }
    foreach ($attribute in $Node.Attributes) {
        if ($Names -contains $attribute.LocalName) { return $attribute.Value.Trim() }
    }
    return ''
}

function ConvertTo-Number([string] $Text) {
    $number = 0
    if ([int]::TryParse($Text, [ref] $number)) { return $number }
    return $null
}

function Get-LogModel([System.IO.FileInfo] $File) {
    $File.Name -replace '^Dynamics\.AX\.', '' -replace '\.xppbp\.xml$', '' -replace '\.xml$', ''
}

function Read-BpLog([System.IO.FileInfo] $File) {
    $modelName = Get-LogModel $File
    $document = New-Object System.Xml.XmlDocument
    $document.XmlResolver = $null
    $document.Load($File.FullName)
    foreach ($node in $document.SelectNodes("//*[translate(local-name(), 'DIAGNOSTC', 'diagnostc') = 'diagnostic']")) {
        $location = Get-Value $node @('Path', 'ElementPath')
        $moniker = Get-Value $node @('Moniker', 'Rule', 'Id')
        $message = Get-Value $node @('Message', 'Text')
        if (-not ($location -or $moniker -or $message)) { continue }
        # dynamics://Table/CustTable/Method/validateWrite
        $parts = @(($location -replace '^dynamics://', '') -split '[\\/]' | Where-Object { $_ })
        $method = ''
        for ($i = 2; $i -lt $parts.Count - 1; $i++) {
            if ($parts[$i] -match '^methods?$') { $method = $parts[$i + 1]; break }
        }
        $level = Get-Value $node @('Severity', 'Level')
        [pscustomobject][ordered]@{
            model       = $modelName
            severity    = $(if ($level) { $level } else { 'Unknown' })
            rule        = $(if ($moniker) { $moniker } else { 'Unknown' })
            elementType = $(if ($parts.Count -gt 0) { $parts[0] } else { '' })
            element     = $(if ($parts.Count -gt 1) { $parts[1] } else { '' })
            method      = $method
            line        = ConvertTo-Number (Get-Value $node @('Line', 'StartLine'))
            column      = ConvertTo-Number (Get-Value $node @('Column', 'StartColumn', 'Col'))
            message     = $message
            path        = $location
        }
    }
}

function Get-Count([object[]] $Rows, [string[]] $Property, [int] $Top) {
    $Rows | Group-Object -Property $Property | Sort-Object -Property @{ Expression = 'Count'; Descending = $true }, Name |
        Select-Object -First $Top | ForEach-Object {
            $row = [ordered]@{}
            foreach ($name in $Property) { $row[$name] = $_.Group[0].$name }
            $row['count'] = $_.Count
            [pscustomobject] $row
        }
}

if (-not $Path) {
    if (-not $env:D365_CUSTOM_METADATA_DIR) { Stop-WithMessage 'Pass -Path: a .xppbp.xml log, or a folder that holds one (D365_CUSTOM_METADATA_DIR is not set).' }
    $Path = @($env:D365_CUSTOM_METADATA_DIR)
}
# With powershell -File, a list arrives as one comma-separated string.
$Path = @($Path | ForEach-Object { if (Test-Path -LiteralPath $_) { $_ } else { $_ -split ',' } } | ForEach-Object { $_.Trim() } | Where-Object { $_ })

$named = @()
$found = @()
foreach ($item in $Path) {
    if (Test-Path -LiteralPath $item -PathType Leaf) { $named += Get-Item -LiteralPath $item }
    elseif (Test-Path -LiteralPath $item -PathType Container) { $found += @(Find-BpLog (Get-Item -LiteralPath $item).FullName 0) }
    else { Stop-WithMessage "Not found: $item" }
}
# Of several logs with one name (an old build output next to the current one) only the newest counts.
$logs = @($named)
$older = @()
foreach ($group in @($found | Sort-Object FullName -Unique | Group-Object Name)) {
    $sorted = @($group.Group | Sort-Object LastWriteTimeUtc -Descending)
    $logs += $sorted[0]
    $older += @($sorted | Select-Object -Skip 1)
}
$logs = @($logs | Sort-Object FullName -Unique)
if ($logs.Count -eq 0) {
    Stop-WithMessage "No *.xppbp.xml log under $($Path -join ', '). Build the model with best-practice checks on, then run this again."
}
# A model without a log was not checked, which is not the same as a model without findings.
if ($Model) {
    $models = @($logs | ForEach-Object { Get-LogModel $_ } | Sort-Object -Unique)
    $logs = @($logs | Where-Object { (Get-LogModel $_) -eq $Model })
    if ($logs.Count -eq 0) {
        Stop-WithMessage "No best-practice log for model $Model; logs found for: $($models -join ', '). Build $Model with best-practice checks on, then run this again."
    }
    $older = @($older | Where-Object { (Get-LogModel $_) -eq $Model })
}

$all = @()
$logInfo = @()
foreach ($log in $logs) {
    try { $rows = @(Read-BpLog $log) }
    catch { Stop-WithMessage "Cannot read $($log.FullName): $($_.Exception.Message)" }
    $all += $rows
    $logInfo += [pscustomobject][ordered]@{
        file = $log.FullName; lastWritten = $log.LastWriteTimeUtc.ToString('yyyy-MM-ddTHH:mm:ssZ'); findings = $rows.Count
    }
}

$match = @($all | Where-Object {
    (-not $Element -or $_.element -eq $Element) -and
    (-not $ElementType -or $_.elementType -eq $ElementType) -and
    (-not $Severity -or $_.severity -eq $Severity) -and
    (-not $Rule -or $_.rule.IndexOf($Rule, [StringComparison]::OrdinalIgnoreCase) -ge 0)
})
$rank = @{ Expression = { switch ($_.severity) { 'Fatal' { 0 } 'Error' { 0 } 'Warning' { 1 } default { 2 } } } }
$findings = @($match | Sort-Object -Property $rank, element, method, line | Select-Object -First $Limit)

[pscustomobject][ordered]@{
    logs               = @($logInfo)
    olderCopiesSkipped = @($older | ForEach-Object { $_.FullName })
    total              = $match.Count
    returned           = $findings.Count
    truncated          = $findings.Count -lt $match.Count
    bySeverity         = @(Get-Count $match @('severity') 10)
    byRule             = @(Get-Count $match @('rule', 'severity') 20)
    byElement          = @(Get-Count $match @('elementType', 'element') 20)
    findings           = $findings
} | ConvertTo-Json -Depth 5
exit 0
