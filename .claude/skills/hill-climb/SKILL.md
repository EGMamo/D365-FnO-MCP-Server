---
name: hill-climb
description: Improve how well AI clients answer D365 F&O questions with this server, by measuring, changing one thing, measuring again and keeping only what helps. Use when asked to hill climb, raise the eval:answers score, tune the guidance, skills, server instructions, tool descriptions or knowledge topics against an eval, or prove that such a change helped.
---

# Hill climb the answer quality

The loop: run `npm run eval:answers`, read the failures, make one change, run it again, keep the change only if the
score clearly rose. `npm run eval:climb` records each round and gives the verdict. This is the `hillclimb` flow of
Claude Code's `claude-api` skill fitted to this repository; where that skill is available, its
`shared/evals/eval-hillclimb.md` explains the reasons behind each rule.

The result is the difference between the baseline and the winner, not the best number seen on the way.

## 1. Check that the eval can be climbed

- **An index.** The cases ask about the standard application, so the server or gateway must have a standard index
  (`index-standard`, or a hosted server). The test fixtures are not enough. Do not reindex between rounds.
- **A signed-in client.** GitHub Copilot CLI (default) or Claude Code (`--client claude`). Always pass `--model`.
- **Enough cases.** From 20 cases the recorder holds half of them out as a test set, and the verdict needs at least 5 of
  those to move the same way. `evals/answers/cases.json` has 25, enough to show a broad gain but not a small one: add
  cases (section 2) for the kind of failure you want to fix.
- **A fair scorer.** Read the answers of a few failed runs (`raw/*.answer.md`). If a correct answer failed, fix the case
  or `scripts/eval/answers-lib.mjs` first, then `--rescore`. Scores from before and after such a fix do not compare.

## 2. Add cases

Write what a developer would type, in plain business words, without naming the tool or the class to use. Cover different
work: creating and posting documents, extending standard code, finding who writes a field, entities, security, labels,
menu paths. Give each case a `tags` list; the first tag balances the split.

Put a name in `mention` only after a d365-fno tool returned it from the standard index, and list every correct
alternative in the same group. `avoid` lists what the code
must not use, such as an obsolete method. Check each case both ways: a correct answer passes, a plausible wrong one fails. Fix the
case set before the baseline and leave it alone until the climb ends.

## 3. Agree on the plan

Every round costs model calls on the user's account: cases x repetitions, per guidance setting. Time one case, then ask
once, with a recommendation for each:

- the budget: number of rounds and repetitions (suggest 3 repetitions, and stopping after 3 rounds without a gain);
- what may change (section 5), and anything that must stay as it is;
- the score that decides: `pass` (all checks met) or `grounded` (the mean of the checks, which moves sooner).

Do not start a paid run before the user agrees. Work on a branch.

## 4. Take the baseline

```bash
npm run build     # then start the server or gateway from this build
npm run eval:answers -- --url <url> --token-file <file> --model <id> --guidance repo --repeat 3 --out evals/answers/out/r0
npm run eval:climb -- --flow evals/answers/climb/<name> --run evals/answers/out/r0 --change "baseline"
```

`--guidance repo` measures a client with the files `install-guidance` writes. Use `none` in both commands to climb on
what the server alone achieves. `eval:answers` exits with 2 when an answer failed; that is a result, not an error. Run
it in the background when it takes long, and continue a broken run with `--resume <run folder>`.

If nearly everything passes, stop and say so: there is nothing to climb until there are harder cases.

## 5. Run a round

1. **Read** `train.json` in the best round's folder (`baseline/` or `vN/`) and the traces it lists, worst first.
   Never open the other traces or `raw/` files of the test cases: a change tuned on them proves nothing. If you can
   start a subagent, give a fresh one only those files and let it propose the change.
2. **Name one behaviour** that costs the most cases, for example "answers without calling a tool". Say how many cases
   show it; a fix cannot gain more than that. Under 5 cases, expect no verdict.
3. **Change one thing** that addresses the cause, in the place that reaches the client. Describe the behaviour, never the
   case: an object name or a phrase from a case in the guidance is cheating. Prefer replacing text to adding it.
4. **Make it live**, and check it with `--expect "<a phrase from the change>"`: the run stops before the first model call
   when the phrase reaches the client nowhere.
5. **Run and record** with the same options as the baseline, plus `--expect`, `--out evals/answers/out/rN` and
   `--change "<one line>"`. The recorder refuses runs that are incomplete or not comparable; do not work around it.
6. **Decide** by the verdict. `better`: commit it. `worse` or `no clear difference`: revert it, unless it only removes
   text, which may stay when nothing got worse. Save the diff as `vN/change.patch` either way.
7. **Tell the user** in one line: round, score before and after, the change, kept or reverted.

| What fails | Change here | Make it live |
| --- | --- | --- |
| No tool calls, code from memory | `instructionsBlock` in `src/cli/guidance.ts` | `npm run build` |
| The same, without guidance files | `src/server/toolGuidance.ts`; the gateway's own notes in `src/gateway/server.ts` | build, restart |
| Tools called, answer still wrong | `agents/skills/d365-xpp-code` or `d365-code-lookup` | `npm run build:agents`, build, restart |
| The agent's way of working | `agents/source/xpp-developer.md` | `npm run build:agents` |
| Wrong tool chosen | that tool's description in `src/tools/` | build, restart, `npm run test:surface:update` |
| Right tool, result misread or empty | the tool's output or its hints (`src/tools/missHints.ts`) | build, restart, `npm run test:golden:update` |
| A business process nobody described | a topic in `d365-fno-assistant-knowledge/resources/` | build, restart, `npm run knowledge-check` |

Read the diff after an `:update` command and keep it only if every line follows from the change.

Off limits: the cases and the scorer during a climb, generated copies under `agents/github-copilot`,
`agents/claude-code` and `plugins/`, `D365_ENABLE_WRITE_TOOLS`, the description token budget and any test that fails
because of a change. The instructions block goes out with every request, so its length is a cost.

## 6. When rounds stop helping

After 3 rounds in a row without `better`, stop changing text. Sort the remaining train failures: missing knowledge (keep
climbing), a wrong case or scorer (fix it, start a new flow), the client or server failing (fix that), a rule that is
there but not followed (move or shorten it, do not repeat it), or chance (the same case passes and fails with the same
build: more repetitions or cases). Report the counts and recommend one next step.

## 7. Finish

1. Keep the winner's changes only, and run `npm run check`.
2. Confirm it once: new baseline and winner runs on the same day, recorded in a new `--flow` folder. The winner was
   picked for its high score, so expect the confirmed gain to be smaller. That is the number to report.
3. Open a pull request with both scores, cases, repetitions, client, model, index version, the verdict with its p value,
   and what was tried and dropped. Without a test set, call the result directional.

`evals/answers/out/` and `evals/answers/climb/` stay out of Git: transcripts quote the indexed source code. Copy the
flow folder somewhere lasting when the machine is temporary.

## Tool descriptions alone

`evals/tool-selection` checks which tool a model picks first, and is cheaper per case. It has its own fixed split: read
failures in `train.jsonl`, choose between wordings on `validation.jsonl`, and run `test.jsonl` once at the end. Its
README has the commands; it also needs the user's approval, and `eval:climb` does not read its results. Confirm a gain
there with `eval:answers`, because a better first call does not always give a better answer.
