<#
.SYNOPSIS
Reads a Trace Parser database (AxTrace) and prints one report as JSON.

.DESCRIPTION
Read-only: runs SELECT statements against the SQL Server you name (this machine by default) and writes JSON to standard
output, nothing else. Runs in Windows PowerShell 5.1 and PowerShell 7. Exits 1 when the database cannot be read.

The queries and default thresholds follow the Trace Parser views of Microsoft's Dynamics 365 FastTrack
(vw_NPlusOnePatterns, vw_SlowQueries), MIT License, Copyright (c) Microsoft Corporation.

.PARAMETER Report
databases: Trace Parser databases on the server. sessions: traced sessions, slowest first. methods: X++ methods by time.
nplusone: one method call that sent many cheap statements. sql: slow statements. search: methods and statements that
contain -Keyword.

.PARAMETER ConnectionString
Used instead of -Server and -Database. Default: D365_TRACE_CONNECTION_STRING, when neither is given.

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File Read-Trace.ps1 -Report sql -Database AxTrace -SessionId 12
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('databases', 'sessions', 'methods', 'nplusone', 'sql', 'search')] [string] $Report,
    [string] $Server,
    [string] $Database,
    [string] $ConnectionString,
    [string] $Trace,
    [Nullable[long]] $SessionId,
    [ValidateSet('exclusive', 'inclusive', 'db')] [string] $OrderBy = 'exclusive',
    [ValidateSet('max', 'total')] [string] $Metric = 'max',
    [double] $MinMs = 5000,
    [int] $MinCalls = 100,
    [double] $MaxAvgMs = 5,
    [string] $Keyword,
    [ValidateRange(1, 500)] [int] $Limit = 25,
    [ValidateRange(1, 3600)] [int] $TimeoutSeconds = 300,
    [switch] $IncludeUsers
)

$ErrorActionPreference = 'Stop'
# Windows PowerShell writes the console's code page by default, which garbles names outside it.
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { Write-Verbose 'No console to set.' }
$MaxStatementLength = 4000

function Stop-WithMessage([string] $Message) {
    [Console]::Error.WriteLine($Message)
    exit 1
}

if ($Report -eq 'search' -and -not "$Keyword".Trim()) { Stop-WithMessage 'The search report needs -Keyword.' }
if (-not $ConnectionString -and -not $Server -and -not $Database) { $ConnectionString = $env:D365_TRACE_CONNECTION_STRING }
if (-not $ConnectionString) {
    $builder = New-Object System.Data.SqlClient.SqlConnectionStringBuilder
    $builder['Data Source'] = $(if ($Server) { $Server } else { '(local)' })
    $builder['Initial Catalog'] = $(if ($Report -eq 'databases') { 'master' } elseif ($Database) { $Database } else { 'AxTrace' })
    $builder['Integrated Security'] = $true
    $ConnectionString = $builder.ConnectionString
}

# Columns the reports read; checked first so that a wrong database fails clearly.
$RequiredColumns = @{
    Traces                    = 'TraceId', 'TraceName', 'TimeStampBegin', 'TimeStampEnd'
    UserSessions              = 'SessionId', 'TraceId', 'SessionName', 'UserId'
    Users                     = 'UserId', 'UserName'
    UserSessionProcessThreads = 'UserSessionProcessThreadId', 'SessionId', 'TraceId'
    TraceLines                = 'UserSessionProcessThreadId', 'ParentSequence', 'MethodHash', 'InclusiveDurationNano',
                                'ExclusiveDurationNano', 'DatabaseDurationNano', 'DatabaseCalls', 'RowFetchCount',
                                'QueryStatementHash', 'QueryTableHash'
    MethodNames               = 'MethodHash', 'Name'
    QueryStatements           = 'QueryStatementHash', 'Statement'
    QueryTables               = 'QueryTableHash', 'TableNames'
}

$DatabasesQuery = @'
SELECT name AS [database] FROM sys.databases
WHERE state = 0 AND HAS_DBACCESS(name) = 1
  AND OBJECT_ID(QUOTENAME(name) + N'.dbo.TraceLines', 'U') IS NOT NULL
  AND OBJECT_ID(QUOTENAME(name) + N'.dbo.UserSessionProcessThreads', 'U') IS NOT NULL
ORDER BY name
'@

$SessionsQuery = @'
SELECT TOP (@limit) us.SessionId AS sessionId, t.TraceName AS trace, us.SessionName AS session, u.UserName AS userName,
  CONVERT(varchar(33), t.TimeStampBegin, 126) AS startedAt, CONVERT(varchar(33), t.TimeStampEnd, 126) AS endedAt,
  SUM(CASE WHEN tl.ParentSequence IS NULL THEN CAST(tl.InclusiveDurationNano AS float) ELSE 0 END) / 1000000.0 AS totalMs,
  ISNULL(SUM(CAST(tl.DatabaseDurationNano AS float)), 0) / 1000000.0 AS dbMs,
  ISNULL(SUM(CAST(tl.DatabaseCalls AS bigint)), 0) AS dbCalls,
  ISNULL(SUM(CAST(tl.RowFetchCount AS bigint)), 0) AS rowsFetched
FROM dbo.UserSessions us
JOIN dbo.Traces t ON t.TraceId = us.TraceId
LEFT JOIN dbo.Users u ON u.UserId = us.UserId
LEFT JOIN dbo.UserSessionProcessThreads p ON p.SessionId = us.SessionId AND p.TraceId = us.TraceId
LEFT JOIN dbo.TraceLines tl ON tl.UserSessionProcessThreadId = p.UserSessionProcessThreadId
WHERE (@trace IS NULL OR t.TraceName = @trace) AND (@session IS NULL OR us.SessionId = @session)
GROUP BY us.SessionId, t.TraceName, us.SessionName, u.UserName, t.TimeStampBegin, t.TimeStampEnd
ORDER BY totalMs DESC
'@

$LinesFrom = @'
  FROM dbo.TraceLines tl
  JOIN dbo.UserSessionProcessThreads p ON p.UserSessionProcessThreadId = tl.UserSessionProcessThreadId
  JOIN dbo.Traces t ON t.TraceId = p.TraceId
  WHERE (@trace IS NULL OR t.TraceName = @trace) AND (@session IS NULL OR p.SessionId = @session)
'@

# Totals per session and method, plus the one call with the most database round trips (FastTrack's N+1 unit).
$MethodsQuery = @"
WITH lines AS (
  SELECT p.SessionId, tl.MethodHash, tl.InclusiveDurationNano, tl.ExclusiveDurationNano,
    tl.DatabaseDurationNano, tl.DatabaseCalls, tl.RowFetchCount,
    ROW_NUMBER() OVER (PARTITION BY p.SessionId, tl.MethodHash
      ORDER BY tl.DatabaseCalls DESC, tl.DatabaseDurationNano DESC) AS rn
$LinesFrom AND tl.MethodHash IS NOT NULL
), agg AS (
  SELECT SessionId, MethodHash, COUNT_BIG(*) AS calls,
    SUM(CAST(InclusiveDurationNano AS float)) / 1000000.0 AS inclusiveMs,
    SUM(CAST(ExclusiveDurationNano AS float)) / 1000000.0 AS exclusiveMs,
    SUM(CAST(DatabaseDurationNano AS float)) / 1000000.0 AS dbMs,
    SUM(CAST(DatabaseCalls AS bigint)) AS dbCalls, SUM(CAST(RowFetchCount AS bigint)) AS rowsFetched
  FROM lines GROUP BY SessionId, MethodHash
), methods AS (
  SELECT a.SessionId AS sessionId, mn.Name AS method, a.calls, a.inclusiveMs, a.exclusiveMs, a.dbMs, a.dbCalls, a.rowsFetched,
    w.DatabaseCalls AS dbCallsInOneCall, CAST(w.DatabaseDurationNano AS float) / 1000000.0 AS dbMsInOneCall
  FROM agg a
  JOIN lines w ON w.SessionId = a.SessionId AND w.MethodHash = a.MethodHash AND w.rn = 1
  JOIN dbo.MethodNames mn ON mn.MethodHash = a.MethodHash
)
SELECT TOP (@limit) * FROM methods
"@

# Totals per session and statement, with the method and tables of its slowest execution.
$StatementsQuery = @"
WITH lines AS (
  SELECT p.SessionId, tl.QueryStatementHash, tl.QueryTableHash, tl.MethodHash, tl.DatabaseDurationNano, tl.RowFetchCount,
    ROW_NUMBER() OVER (PARTITION BY p.SessionId, tl.QueryStatementHash ORDER BY tl.DatabaseDurationNano DESC) AS rn
$LinesFrom AND tl.QueryStatementHash IS NOT NULL
), agg AS (
  SELECT SessionId, QueryStatementHash, COUNT_BIG(*) AS executions,
    SUM(CAST(DatabaseDurationNano AS float)) / 1000000.0 AS totalMs,
    MAX(CAST(DatabaseDurationNano AS float)) / 1000000.0 AS maxMs, SUM(CAST(RowFetchCount AS bigint)) AS rowsFetched
  FROM lines GROUP BY SessionId, QueryStatementHash
), statements AS (
  SELECT a.SessionId AS sessionId, qs.Statement AS statement, qt.TableNames AS tables, mn.Name AS calledFrom,
    a.executions, a.totalMs, a.maxMs, a.rowsFetched
  FROM agg a
  JOIN lines w ON w.SessionId = a.SessionId AND w.QueryStatementHash = a.QueryStatementHash AND w.rn = 1
  JOIN dbo.QueryStatements qs ON qs.QueryStatementHash = a.QueryStatementHash
  LEFT JOIN dbo.QueryTables qt ON qt.QueryTableHash = w.QueryTableHash
  LEFT JOIN dbo.MethodNames mn ON mn.MethodHash = w.MethodHash
)
SELECT TOP (@limit) * FROM statements
"@

$connection = $null

function Invoke-Query([string] $Text) {
    $command = $connection.CreateCommand()
    $command.CommandText = $Text
    $command.CommandTimeout = $TimeoutSeconds
    $like = '%' + ("$Keyword".Trim() -replace '([\\%_\[])', '\$1') + '%'
    $values = @{
        trace = $(if ($Trace) { $Trace } else { [DBNull]::Value }); session = $(if ($null -ne $SessionId) { $SessionId } else { [DBNull]::Value })
        limit = $Limit; minMs = $MinMs; minCalls = $MinCalls; maxAvgMs = $MaxAvgMs; like = $like
    }
    $types = @{ trace = 'NVarChar'; session = 'BigInt'; limit = 'Int'; minMs = 'Float'; minCalls = 'Int'; maxAvgMs = 'Float'; like = 'NVarChar' }
    foreach ($name in $values.Keys) {
        $command.Parameters.Add("@$name", [System.Data.SqlDbType] $types[$name]).Value = $values[$name]
    }
    $reader = $command.ExecuteReader()
    try {
        while ($reader.Read()) {
            $row = [ordered]@{}
            for ($i = 0; $i -lt $reader.FieldCount; $i++) {
                $value = $reader.GetValue($i)
                if ($value -is [DBNull]) { $value = $null }
                elseif ($value -is [double]) { $value = [Math]::Round($value, 2) }
                elseif ($value -is [string] -and $value.Length -gt $MaxStatementLength) { $value = $value.Substring(0, $MaxStatementLength) + ' [cut]' }
                $row[$reader.GetName($i)] = $value
            }
            [pscustomobject] $row
        }
    }
    finally { $reader.Dispose(); $command.Dispose() }
}

function Assert-TraceDatabase {
    $present = @{}
    foreach ($column in @(Invoke-Query "SELECT t.name AS tableName, c.name AS columnName FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id JOIN sys.columns c ON c.object_id = t.object_id WHERE s.name = 'dbo'")) {
        $present["$($column.tableName).$($column.columnName)"] = $true
    }
    $missing = @(foreach ($table in ($RequiredColumns.Keys | Sort-Object)) {
        foreach ($column in $RequiredColumns[$table]) { if (-not $present.ContainsKey("$table.$column")) { "$table.$column" } }
    })
    if ($missing.Count -gt 0) {
        throw "Not a Trace Parser database; missing $(($missing | Select-Object -First 8) -join ', ')$(if ($missing.Count -gt 8) { ', ...' }). The databases report lists the ones on this server."
    }
}

$result = [ordered]@{ report = $Report }
try {
    $connection = New-Object System.Data.SqlClient.SqlConnection $ConnectionString
    $connection.Open()
    if ($Report -eq 'databases') { $result.rows = @(Invoke-Query $DatabasesQuery) }
    else {
        Assert-TraceDatabase
        switch ($Report) {
            'sessions' {
                $result.rows = @(Invoke-Query $SessionsQuery)
                if (-not $IncludeUsers) { $result.rows = @($result.rows | Select-Object -Property * -ExcludeProperty userName) }
            }
            'methods' {
                $result.orderBy = $OrderBy
                $result.note = 'inclusiveMs sums every call, so recursive methods are counted more than once.'
                $result.rows = @(Invoke-Query "$MethodsQuery ORDER BY $(@{ exclusive = 'exclusiveMs'; inclusive = 'inclusiveMs'; db = 'dbMs' }[$OrderBy]) DESC")
            }
            'nplusone' {
                $result.thresholds = [ordered]@{ minCalls = $MinCalls; maxAvgMs = $MaxAvgMs }
                $result.rows = @(Invoke-Query "$MethodsQuery WHERE dbCallsInOneCall >= @minCalls AND dbMsInOneCall / NULLIF(dbCallsInOneCall, 0) < @maxAvgMs ORDER BY dbCallsInOneCall DESC")
            }
            'sql' {
                $column = @{ max = 'maxMs'; total = 'totalMs' }[$Metric]
                $result.thresholds = [ordered]@{ minMs = $MinMs; metric = $Metric }
                $result.rows = @(Invoke-Query "$StatementsQuery WHERE $column >= @minMs ORDER BY $column DESC")
            }
            'search' {
                $result.keyword = $Keyword.Trim()
                $result.methods = @(Invoke-Query "$MethodsQuery WHERE method LIKE @like ESCAPE '\' ORDER BY inclusiveMs DESC")
                $result.statements = @(Invoke-Query "$StatementsQuery WHERE statement LIKE @like ESCAPE '\' OR tables LIKE @like ESCAPE '\' OR calledFrom LIKE @like ESCAPE '\' ORDER BY totalMs DESC")
            }
        }
    }
}
catch {
    # SqlException texts name the server and login, never the password; the connection string itself is not printed.
    $reason = $_.Exception
    while ($reason.InnerException) { $reason = $reason.InnerException }
    Stop-WithMessage "Cannot read the trace database: $($reason.Message)"
}
finally { if ($connection) { $connection.Dispose() } }

[pscustomobject] $result | ConvertTo-Json -Depth 5
exit 0
