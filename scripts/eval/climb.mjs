#!/usr/bin/env node
// Records an eval:answers run as one round of a hill climb, and says whether it beats the best round so far.
//
//   npm run eval:climb -- --flow evals/answers/climb/<name> --run evals/answers/out/<run> --change "baseline"
//   npm run eval:climb -- --flow evals/answers/climb/<name> --run evals/answers/out/<run> --change "shorter tool rule"
//
// The first run recorded in a flow is the baseline and fixes the train/test split, the guidance setting (--guidance,
// default repo) and the score that decides (--target pass or grounded, default pass). Later runs must come from the
// same client, model, cases, scorer and number of repetitions. Nothing is written for a run that is not comparable or
// not complete. The folder layout is the one the claude-api skill's hill-climb report builder reads.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { compare, fingerprint, renderStatus, splitCases, toRound, toTurns } from './climb-lib.mjs';

function fail(message) {
  console.error(`eval:climb: ${message}`);
  process.exit(1);
}

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const readRows = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const writeJson = (file, value) => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
const writeRows = (file, rows) => fs.writeFileSync(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
const roundDir = (flow, round) => path.join(flow, round === 0 ? 'baseline' : `v${round}`);

const { values: flags } = parseArgs({
  options: {
    flow: { type: 'string' },
    run: { type: 'string' },
    change: { type: 'string' },
    guidance: { type: 'string' },
    target: { type: 'string' },
  },
});
if (!flags.flow || !flags.run || !flags.change) fail('--flow <folder>, --run <eval:answers output> and --change <one line> are required');

const flow = path.resolve(flags.flow);
const run = path.resolve(flags.run);
const stateFile = path.join(flow, '_state.json');
if (!fs.existsSync(path.join(run, 'report.json'))) fail(`no report.json in ${run}; finish the run with eval:answers --resume first`);
const report = readJson(path.join(run, 'report.json'));
// Only the cases the run asked: --case leaves the others out of the report.
const cases = readJson(path.join(run, 'cases.json')).cases.filter((c) => report.rows.some((r) => r.id === c.id));
const print = fingerprint(report.meta, cases);

let state;
if (fs.existsSync(stateFile)) {
  state = readJson(stateFile);
  const changed = Object.keys(print).filter((k) => print[k] !== state.fingerprint[k]);
  if (changed.length) {
    fail(`not comparable with the baseline: ${changed.map((k) => `${k} was ${state.fingerprint[k]}, now ${print[k]}`).join('; ')}. Record a new baseline in a new --flow folder.`);
  }
  if (flags.guidance && flags.guidance !== state.guidance) fail(`this climb is on guidance ${state.guidance}`);
  if (flags.target && flags.target !== state.goal.target) fail(`this climb decides on ${state.goal.target}`);
} else {
  if (!print.model) fail('run the baseline with --model <id>: a client left to choose its model can change it between rounds');
  const target = flags.target ?? 'pass';
  if (!['pass', 'grounded'].includes(target)) fail('--target is pass or grounded');
  state = {
    current_round: -1,
    reps: print.repeat,
    guidance: flags.guidance ?? 'repo',
    goal: { target, direction: 'higher' },
    best: { round: 0 },
    ...splitCases(cases),
    metrics: [
      { id: 'pass', kind: 'binary', label: 'Pass' },
      ...['grounded', 'mentions', 'calls', 'tool', 'names', 'wrappers', 'avoided'].map((id) => ({ id, kind: 'float', scale: 1 })),
    ],
    fingerprint: print,
    rounds: [],
  };
}

const { results, problems } = toRound(report, cases, state.guidance);
if (problems.length) fail(`the run was not recorded:\n  ${problems.join('\n  ')}`);
if (state.rounds.some((r) => r.run === report.meta.started)) fail('this run is already recorded');

const round = state.current_round + 1;
const decide = state.test_ids.length ? state.test_ids : state.train_ids;
let comparison = null;
if (round > 0) {
  const best = readRows(path.join(roundDir(flow, state.best.round), 'results.jsonl'));
  comparison = { round: state.best.round, metric: state.goal.target, ...compare(results, best, decide, state.goal.target) };
  if (comparison.verdict === 'better') state.best = { round };
}
state.current_round = round;
state.rounds.push({ round, run: report.meta.started, tree: report.meta.tree ?? null, change: flags.change, comparison });

const dir = roundDir(flow, round);
fs.mkdirSync(path.join(dir, 'traces'), { recursive: true });
writeRows(path.join(dir, 'results.jsonl'), results);
writeJson(path.join(dir, 'summary.json'), { description: flags.change });
const tracePath = (r) => path.join(dir, 'traces', `${r.prompt_id}_rep${r.rep}.json`);
for (const r of results) {
  const raw = fs.readFileSync(path.join(run, 'raw', `${r.prompt_id}--${state.guidance}--${r.rep + 1}.jsonl`), 'utf8');
  writeJson(tracePath(r), toTurns(r.prompt, raw));
}
// What whoever proposes the next change may read: the train cases only, worst first.
const train = results.filter((r) => state.train_ids.includes(r.prompt_id)).sort((a, b) => a.grade.grounded - b.grade.grounded);
writeJson(path.join(dir, 'train.json'), train.map((r) => ({ case: r.prompt_id, rep: r.rep, grade: r.grade, ...r.meta, trace: path.relative(process.cwd(), tracePath(r)) })));
writeJson(stateFile, state);

const status = renderStatus(
  state.rounds.map((r) => ({ ...r, results: readRows(path.join(roundDir(flow, r.round), 'results.jsonl')) })),
  state
);
fs.writeFileSync(path.join(flow, 'status.md'), status);
process.stdout.write(status);
console.error(`\nFor the next change, read only ${path.relative(process.cwd(), path.join(dir, 'train.json'))} and the traces it lists.`);
