// Pure parts of the hill-climb record (npm run eval:climb): the train/test split, turning an eval:answers report into
// a round, and deciding whether a round beats the best one. No I/O here; tests/evalClimb.test.ts covers it.
import { createHash } from 'node:crypto';

/** Below this many cases a held-out half is too small to decide anything, so all cases are used and nothing is held out. */
export const MIN_CASES_TO_SPLIT = 20;
/** A round is better (or worse) only when chance alone gives such a difference at most this often. */
export const MAX_P = 0.1;

const sha = (text) => createHash('sha256').update(text).digest('hex');

/** Splits the cases once, half and half within each first tag, by a hash of the id: never by how they scored. */
export function splitCases(cases) {
  const ids = cases.map((c) => c.id);
  if (ids.length < MIN_CASES_TO_SPLIT) return { train_ids: ids, test_ids: [] };
  const groups = Map.groupBy(cases, (c) => c.tags?.[0] ?? '');
  const train = [];
  const test = [];
  for (const tag of [...groups.keys()].sort()) {
    const sorted = groups.get(tag).map((c) => c.id).sort((a, b) => sha(a).localeCompare(sha(b)));
    // The odd case of a group goes to the smaller side, so that many small groups still end up half and half.
    for (const id of sorted) (test.length < train.length ? test : train).push(id);
  }
  return { train_ids: train, test_ids: test };
}

/** What must be the same in two runs for their scores to be comparable. */
export function fingerprint(meta, cases) {
  return {
    client: meta.client ?? null,
    clientVersion: meta.clientVersion ?? null,
    model: meta.model ?? null,
    repeat: meta.repeat ?? 1,
    scorer: meta.scorer ?? null,
    cases: sha(JSON.stringify(cases)).slice(0, 16),
  };
}

/** The scores of one scored run. `grounded` is the mean of the six checks: it moves before `pass` does. */
export function gradeRow(row, testCase) {
  const groups = testCase.mention?.length ?? 0;
  const mentions = groups ? 1 - row.mentionsMissing.length / groups : 1;
  const calls = Number(row.checks.enoughCalls);
  const tool = Number(row.checks.rightTool);
  const names = Number(row.checks.noInventedNames);
  const wrappers = Number(row.checks.validWrappers);
  const avoided = Number(row.checks.nothingToAvoid);
  const grounded = (calls + tool + mentions + names + wrappers + avoided) / 6;
  return { pass: Number(row.pass), grounded, mentions, calls, tool, names, wrappers, avoided };
}

/**
 * The rows of one guidance setting as hill-climb results. `problems` lists why the round cannot be recorded (a run
 * that is missing, did not finish, read the cases or was not checked measured nothing); it is empty for a complete one.
 */
export function toRound(report, cases, guidance) {
  const results = [];
  const problems = [];
  const repeat = report.meta.repeat ?? 1;
  const rows = report.rows.filter((r) => r.guidance === guidance);
  for (const testCase of cases) {
    for (let n = 1; n <= repeat; n++) {
      const row = rows.find((r) => r.id === testCase.id && r.repeat === n);
      const slot = `${testCase.id} run ${n}`;
      if (!row) {
        problems.push(`${slot}: not in the report`);
        continue;
      }
      if (!row.checks.completed) problems.push(`${slot}: the client did not finish (${row.errors.join('; ') || 'no result'}); use eval:answers --resume`);
      else if (row.sawCases) problems.push(`${slot}: the client read the eval cases; delete raw/${row.id}--${guidance}--${n}.jsonl and use eval:answers --resume`);
      else if (row.namesUnchecked) problems.push(`${slot}: its X++ names were not checked; use eval:answers --rescore with the server running`);
      results.push({
        prompt_id: row.id,
        rep: n - 1,
        prompt: testCase.prompt,
        tags: testCase.tags ?? [],
        grade: gradeRow(row, testCase),
        model: row.model ?? report.meta.model ?? null,
        ...(row.usage ? { usage: row.usage } : {}),
        ...(row.costUsd !== null && row.costUsd !== undefined ? { cost_usd: row.costUsd } : {}),
        ...(row.seconds !== null && row.seconds !== undefined ? { latency_s: row.seconds } : {}),
        tool_calls: row.d365Calls.length,
        meta: { mentionsMissing: row.mentionsMissing, namesMissing: row.namesMissing, badWrappers: row.badWrappers, avoided: row.avoided, d365Calls: row.d365Calls, skills: row.skills },
      });
    }
  }
  const models = [...new Set(results.map((r) => r.model))];
  if (models.length > 1) problems.push(`more than one model answered: ${models.join(', ')}`);
  return { results, problems };
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const valueOf = (row, metric) => row.grade[metric] ?? row[metric] ?? 0;

/** Mean over cases of the mean over repetitions. */
export function score(results, ids, metric) {
  return mean(ids.map((id) => mean(results.filter((r) => r.prompt_id === id).map((r) => valueOf(r, metric)))));
}

/**
 * How often chance alone gives a mean difference at least this large (two-sided paired sign-flip test). Exact up to
 * 16 cases that moved, then 20,000 seeded draws, so the same data always gives the same answer.
 */
export function signFlipP(diffs) {
  const moved = diffs.filter((d) => Math.abs(d) > 1e-9);
  if (moved.length === 0) return 1;
  const observed = Math.abs(moved.reduce((a, b) => a + b, 0)) - 1e-9;
  const exact = moved.length <= 16;
  const draws = exact ? 2 ** moved.length : 20_000;
  let seed = 1;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  let hits = 0;
  for (let i = 0; i < draws; i++) {
    let sum = 0;
    for (let k = 0; k < moved.length; k++) sum += (exact ? (i >> k) & 1 : next() < 0.5) ? moved[k] : -moved[k];
    if (Math.abs(sum) >= observed) hits++;
  }
  return exact ? hits / draws : (hits + 1) / (draws + 1);
}

/** Case-by-case comparison of a round with the best one so far. */
export function compare(candidate, best, ids, metric) {
  const diffs = ids.map((id) => score(candidate, [id], metric) - score(best, [id], metric));
  const p = signFlipP(diffs);
  const delta = mean(diffs);
  return {
    delta,
    p,
    up: diffs.filter((d) => d > 1e-9).length,
    down: diffs.filter((d) => d < -1e-9).length,
    verdict: p > MAX_P || delta === 0 ? 'no clear difference' : delta > 0 ? 'better' : 'worse',
  };
}

const pct = (x) => `${Math.round(x * 100)}%`;

/** Free text as one Markdown table cell: a line break or a bare | would break the row, a bare \ would undo the escape. */
export const tableCell = (text) => text.replace(/\s+/g, ' ').replace(/[\\|]/g, '\\$&');

/** The status table: one line per recorded round. */
export function renderStatus(rounds, state) {
  const held = state.test_ids.length > 0;
  const lines = [
    `# Hill climb: ${state.goal.target} with guidance \`${state.guidance}\``,
    '',
    held
      ? `${state.train_ids.length} train and ${state.test_ids.length} test cases, ${state.reps} run(s) each. Rounds are decided on the test cases.`
      : `${state.train_ids.length} cases, ${state.reps} run(s) each, none held out (fewer than ${MIN_CASES_TO_SPLIT}): scores are directional.`,
    '',
    `| Round | Change | ${held ? 'Test' : 'All'} pass | ${held ? 'Test' : 'All'} grounded | ${held ? 'Train pass | ' : ''}d365-fno calls | Cost | Against the best before it |`,
    `| --- | --- | --- | --- | ${held ? '--- | ' : ''}--- | --- | --- |`,
  ];
  const decide = held ? state.test_ids : state.train_ids;
  for (const { round, change, results, comparison } of rounds) {
    const cost = results.every((r) => typeof r.cost_usd === 'number') ? `$${results.reduce((a, r) => a + r.cost_usd, 0).toFixed(2)}` : '-';
    const against = comparison
      ? `${comparison.verdict} (${comparison.delta >= 0 ? '+' : ''}${(comparison.delta * 100).toFixed(1)} points on ${comparison.metric}, ${comparison.up} up, ${comparison.down} down, p ${comparison.p.toFixed(2)}, round ${comparison.round})`
      : '-';
    lines.push(
      `| ${round} | ${tableCell(change)} | ${pct(score(results, decide, 'pass'))} | ${pct(score(results, decide, 'grounded'))} | ${held ? `${pct(score(results, state.train_ids, 'pass'))} | ` : ''}${score(results, decide, 'tool_calls').toFixed(1)} | ${cost} | ${against} |`
    );
  }
  lines.push('', `Best so far: round ${state.best.round}.`);
  return `${lines.join('\n')}\n`;
}

/** A client's raw output as `{role, content}` turns, for a person or an analyzer to read. */
export function toTurns(prompt, raw) {
  const turns = [{ role: 'user', content: prompt }];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if ((event.type === 'assistant' || event.type === 'user') && event.message) {
      turns.push({ role: event.type, content: event.message.content });
    } else if (event.type === 'assistant.message' && event.data?.content) {
      turns.push({ role: 'assistant', content: event.data.content });
    } else if (event.type === 'tool.execution_start') {
      turns.push({ role: 'assistant', content: [{ type: 'tool_use', id: event.data?.toolCallId, name: event.data?.toolName, input: event.data?.arguments ?? {} }] });
    } else if (event.type === 'tool.execution_complete') {
      const result = event.data?.result ?? event.data?.error ?? '';
      turns.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: event.data?.toolCallId, content: typeof result === 'string' ? result : JSON.stringify(result) }] });
    }
  }
  return turns;
}
