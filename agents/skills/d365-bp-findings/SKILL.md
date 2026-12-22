---
name: d365-bp-findings
description: Read, count, explain and fix the best-practice (BP) errors and warnings the X++ compiler reported for a Dynamics 365 Finance and Operations model, from the Dynamics.AX.Model.xppbp.xml logs a build leaves on this machine. Use for questions such as which BP warnings my model has, what the last build reported for a class or table, or cleaning up a rule such as BPErrorLabelIsText.
---
# Compiler best-practice findings from the build log

A build with best-practice checks writes one XML log per model, `Dynamics.AX.<Model>.xppbp.xml`. The script in this
skill reads those logs and prints JSON. It needs only Windows PowerShell, changes nothing and sends nothing anywhere.
The d365-fno tools do not hold these findings; use them to understand and fix what the log reports.

## Steps

1. Run `scripts/Read-BpFindings.ps1` from this skill's folder. `-Path` takes log files, or folders to search: the
   model's package folder, or the whole custom metadata folder. Without `-Path` it uses `D365_CUSTOM_METADATA_DIR`.

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File <skill folder>\scripts\Read-BpFindings.ps1 -Path C:\Repo\Metadata\ContosoPackage
   ```

   If the skill came from the MCP server and its script is not on disk, read the `scripts/Read-BpFindings.ps1`
   resource of this skill, save it unchanged to a temporary folder and run it there.
2. Narrow a long list with `-Model`, `-Element`, `-ElementType`, `-Rule` (part of the rule name), `-Severity` and
   `-Limit` (default 100). The counts (`total`, `bySeverity`, `byRule`, `byElement`) cover every match, also when
   `findings` is cut off (`truncated`).
3. Look at `lastWritten` of each log. The findings describe the code as of that build: when the source changed since,
   say so and suggest a new build. `olderCopiesSkipped` names logs left out because a newer one has the same name.
4. When no log is found, say so. Best-practice checks must be on for the build: in Visual Studio, turn on running best
   practice checks in the project's properties, or in the options of **Dynamics 365 > Build models**, and build again.
   d365fo.tools' `Invoke-D365BestPractice` writes the same log. Never present a missing log as "no findings".

## Fixing findings

- Read the code before you change it: `get_method_source` for a method, `get_table_schema` for a table,
  `get_element_xml` for a property the other tools do not show. Line numbers in the log count from the build's source.
- A label finding (`BPErrorLabelIsText`, `BPErrorUnknownLabel`): find a real label with `search_labels_fts` or check
  the id with `resolve_label`. An existing label reported as unknown usually needs a full rebuild.
- Before you change a signature or remove something reported as unused, check who depends on it with `find_usages` or
  `find_references`.
- Run `check_xpp_best_practices` and `verify_xpp_names` on the X++ you propose. They are heuristic checks: only a new
  build with best-practice checks proves that a finding is gone.
- Fix the cause. Suggest suppressing a rule only when the developer asks, or when you can say why it does not apply.

## Answer

Start with the counts by severity and the most frequent rules, then the findings that matter, each with element,
method, line and rule. Name the log and when it was written. Say when the list was cut off.
