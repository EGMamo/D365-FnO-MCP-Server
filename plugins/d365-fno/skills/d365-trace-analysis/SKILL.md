---
name: d365-trace-analysis
description: Find why a Dynamics 365 Finance and Operations process is slow from a Trace Parser capture (an AxTrace SQL Server database on this machine), covering N+1 queries, slow SQL statements and the X++ methods that take the time, and tie each finding to the X++ code and table indexes. Use for questions about a trace, Trace Parser, slow forms, batch jobs or postings that were traced, or database round trips.
---
# Analyzing a Trace Parser capture

Trace Parser imports an `.etl` trace into a SQL Server database, usually on the developer's own machine. The script in
this skill reads that database and prints one report as JSON. It only runs `SELECT` statements, needs only Windows
PowerShell, and keeps no copy. The d365-fno tools do not hold trace data; use them for the code behind each finding.

## Privacy

What the script prints becomes part of this chat. It leaves out user names unless you pass `-IncludeUsers`, but SQL text
can hold values. Do not repeat user names or values unless the developer asks, and never put SQL text, values or custom
names from the trace into a web or documentation search.

## Steps

1. Run `scripts/Read-Trace.ps1` from this skill's folder. If you do not know the database, list them first:

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File <skill folder>\scripts\Read-Trace.ps1 -Report databases
   powershell -NoProfile -ExecutionPolicy Bypass -File <skill folder>\scripts\Read-Trace.ps1 -Report sessions -Database AxTrace
   ```

   It signs in to `(local)` as the Windows user; `-Server` names another instance, such as `(localdb)\MSSQLLocalDB`. For
   a SQL login the developer sets `D365_TRACE_CONNECTION_STRING` themselves: never ask for a password in the chat or put
   one on the command line. If the skill came from the MCP server and its script is not on disk, read the
   `scripts/Read-Trace.ps1` resource of this skill, save it unchanged to a temporary folder and run it there.
2. Pick the session: `sessions` lists them slowest first, with total and database time. Pass `-SessionId` (or `-Trace`
   with the trace name) to the other reports.
3. Run the reports that fit the question:

   | Report | Shows | Options (default) |
   | --- | --- | --- |
   | `methods` | X++ methods by time | `-OrderBy` exclusive, inclusive or db (exclusive) |
   | `nplusone` | One method call that sent many cheap statements | `-MinCalls` (100), `-MaxAvgMs` (5) |
   | `sql` | Slow statements, with the method that ran them and their tables | `-MinMs` (5000), `-Metric` max or total (max) |
   | `search` | Methods and statements containing a text | `-Keyword` |

   Each returns 25 rows unless you pass `-Limit`. An empty `sql` report means only that nothing reached the threshold:
   try `-Metric total` or a lower `-MinMs`.
4. If no Trace Parser database exists, say so and stop: the developer captures a trace of the slow scenario and imports
   it in Trace Parser first.

## From a finding to the code

- A method such as `Dynamics.AX.Application.SalesFormLetter::run` is class or table `SalesFormLetter`, method `run`. Read
  it with `get_method_source`; find its extensions with `find_extensions`. Kernel frames (`xRecord::insert`) have no X++.
- Table names in SQL are upper case. `get_table_schema` gives the table's real name, its table group and indexes: compare the
  statement's `WHERE`, `JOIN` and `ORDER BY` columns with the leading fields of each index.
- Many cheap round trips from one call usually mean a `select` or `find()` inside a loop. Confirm it in the source, then
  suggest a join, an exists join, a set-based operation (insert_recordset, update_recordset, delete_from) or caching.
- Run `check_xpp_best_practices` on hot classes. With `rules` set to `WhereNotIndexed` it lists selects that filter on no
  leading index field. `search_code` finds other places with the same pattern, and `find_field_access` other code that
  writes a hot field.
- For batch jobs, `analyze_batch_class` lists what the class does; `generate_kql_query` writes a telemetry query for the
  developer to run.

## Answer

Rank findings by measured time and quote the numbers from the reports, never estimates. For each one give the method, the
statement or tables, the likely cause in the code and the fix. Mark a fix as a hypothesis until a new trace confirms it,
and suggest checking the query plan before adding an index.
