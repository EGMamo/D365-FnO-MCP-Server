import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { createHttpApp } from '../src/server/httpTransport.js';
import {
  compare, fingerprint, gradeRow, score, signFlipP, splitCases, tableCell, toRound, toTurns,
  // @ts-expect-error plain ESM script without type declarations
} from '../scripts/eval/climb-lib.mjs';

const API_KEY = 'eval-climb-test-key-0123456789abcdefghijkl';
const caseOf = (id: string, tags?: string[]) => ({ id, prompt: `Question ${id}`, mention: [['SalesTable'], ['CustTable']], ...(tags ? { tags } : {}) });
const checks = { completed: true, answered: true, enoughCalls: true, rightTool: true, mentions: true, noInventedNames: true, validWrappers: true, nothingToAvoid: true };
const rowOf = (id: string, repeat: number, over: Record<string, unknown> = {}) => ({
  id, guidance: 'repo', repeat, pass: true, checks, d365Calls: ['search_symbols'], skills: [], mentionsMissing: [], namesMissing: [], badWrappers: [], avoided: [],
  namesUnchecked: false, errors: [], sawCases: false, model: 'm', usage: null, costUsd: null, seconds: null, ...over,
});

describe('eval:climb split', () => {
  it('holds nothing out of a small set', () => {
    expect(splitCases(['a', 'b', 'c'].map((id) => caseOf(id)))).toEqual({ train_ids: ['a', 'b', 'c'], test_ids: [] });
  });
  it('halves each tag, the same way whatever the order of the cases', () => {
    const cases = Array.from({ length: 24 }, (_, i) => caseOf(`c${i}`, [i % 3 === 0 ? 'code' : 'lookup']));
    const split = splitCases(cases) as { train_ids: string[]; test_ids: string[] };
    expect(split.train_ids).toHaveLength(12);
    expect(split.test_ids).toHaveLength(12);
    expect(split.test_ids.filter((id) => Number(id.slice(1)) % 3 === 0)).toHaveLength(4);
    expect(new Set([...split.train_ids, ...split.test_ids]).size).toBe(24);
    expect(splitCases([...cases].reverse())).toEqual(split);
  });
});

describe('eval:climb rounds', () => {
  const meta = { client: 'claude', clientVersion: '1', model: 'm', repeat: 2, scorer: 's' };
  it('grades the checks and keeps the other guidance setting out', () => {
    const cases = [caseOf('a')];
    const rows = [rowOf('a', 1), rowOf('a', 2, { pass: false, mentionsMissing: ['CustTable'] }), rowOf('a', 1, { guidance: 'none', pass: false })];
    const { results, problems } = toRound({ meta, rows }, cases, 'repo');
    expect(problems).toEqual([]);
    expect(results).toHaveLength(2);
    expect(results[1].grade).toEqual({ pass: 0, grounded: 5.5 / 6, mentions: 0.5, calls: 1, tool: 1, names: 1, wrappers: 1, avoided: 1 });
    expect(score(results, ['a'], 'pass')).toBe(0.5);
  });
  it('refuses runs that measured nothing instead of scoring them zero', () => {
    const cases = ['a', 'b', 'c', 'd'].map((id) => caseOf(id));
    const rows = [
      rowOf('a', 1, { checks: { ...checks, completed: false }, errors: ['rate limited'] }),
      rowOf('b', 1, { sawCases: true }),
      rowOf('c', 1, { namesUnchecked: true }),
    ];
    const { problems } = toRound({ meta: { ...meta, repeat: 1 }, rows }, cases, 'repo') as { problems: string[] };
    expect(problems.map((p) => p.split(' ')[0])).toEqual(['a', 'b', 'c', 'd']);
    expect(problems[0]).toContain('rate limited');
  });
  it('names what makes two runs incomparable', () => {
    const base = fingerprint(meta, [caseOf('a')]);
    expect(fingerprint({ ...meta, tree: 'other' }, [caseOf('a')])).toEqual(base);
    expect(fingerprint({ ...meta, clientVersion: '2' }, [caseOf('a')])).not.toEqual(base);
    expect(fingerprint(meta, [caseOf('b')]).cases).not.toBe(base.cases);
  });
  it('counts an unmatched mention group once', () => {
    expect(gradeRow(rowOf('a', 1, { mentionsMissing: ['SalesTable', 'CustTable'] }), caseOf('a')).mentions).toBe(0);
  });
});

describe('eval:climb verdict', () => {
  const ids = Array.from({ length: 6 }, (_, i) => `c${i}`);
  const resultsOf = (values: number[]) => values.map((pass, i) => ({ prompt_id: `c${i}`, rep: 0, grade: { pass } }));
  it('needs at least five cases that moved the same way', () => {
    expect(signFlipP([1, 1, 1])).toBe(0.25);
    expect(signFlipP([1, 1, 1, 1])).toBe(0.125);
    expect(signFlipP([1, 1, 1, 1, 1, 0])).toBe(0.0625);
    expect(signFlipP([0, 0])).toBe(1);
  });
  it('gives the same answer each time for many cases', () => {
    const diffs = Array.from({ length: 30 }, (_, i) => (i % 5 === 0 ? -1 : 1));
    expect(signFlipP(diffs)).toBe(signFlipP(diffs));
    expect(signFlipP(diffs)).toBeLessThan(0.01);
    expect(signFlipP(diffs.map((d, i) => (i % 2 ? d : -d)))).toBeGreaterThan(0.1);
  });
  it('separates better, worse and no clear difference', () => {
    const low = resultsOf([0, 0, 0, 0, 0, 0]);
    const high = resultsOf([1, 1, 1, 1, 1, 0]);
    expect(compare(high, low, ids, 'pass')).toMatchObject({ verdict: 'better', up: 5, down: 0 });
    expect(compare(low, high, ids, 'pass').verdict).toBe('worse');
    expect(compare(resultsOf([1, 1, 0, 0, 0, 0]), low, ids, 'pass').verdict).toBe('no clear difference');
  });
});

describe('eval:climb status table', () => {
  it('keeps any change text inside its cell', () => {
    expect(tableCell('a|b')).toBe('a\\|b');
    expect(tableCell('a\\|b\nc')).toBe('a\\\\\\|b c');
  });
});

describe('eval:climb transcripts', () => {
  it('reads both clients', () => {
    const lines = [
      { type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } },
      { type: 'assistant.message', data: { content: 'hello' } },
      { type: 'tool.execution_complete', data: { toolCallId: '1', result: { content: 'x' } } },
    ];
    expect(toTurns('q', lines.map((l) => JSON.stringify(l)).join('\n')).map((t: { role: string }) => t.role)).toEqual(['user', 'assistant', 'assistant', 'user']);
  });
});

// The stand-in client is a script with a shebang, which Windows cannot start.
describe.skipIf(process.platform === 'win32')('eval:answers and eval:climb together', () => {
  let stop: (() => Promise<void>) | null = null;
  let dir = '';
  afterEach(async () => {
    await stop?.();
    stop = null;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function serve(): Promise<string> {
    const mcp = createHttpApp(
      () => {
        const server = new McpServer({ name: 'stand-in', version: '1' }, { instructions: 'Use the stand-in tools.' });
        server.registerTool('verify_xpp_names', { description: 'Checks names.', inputSchema: z.object({ source: z.string() }) }, async ({ source }) => {
          // While the file `lost` exists, one check of an answer fails and removes it.
          const lost = path.join(dir, 'lost');
          if (source.includes('salesTable.') && fs.existsSync(lost)) {
            fs.rmSync(lost);
            throw new Error('connection lost');
          }
          return { content: [{ type: 'text' as const, text: JSON.stringify({ checked: 1, missing: source.includes('inventedMethod') ? [{ text: 'inventedMethod' }] : [] }) }] };
        });
        return server;
      },
      { port: 0, apiKeys: [{ name: 'eval', key: API_KEY }], version: '1', rateLimitMaxRequests: 10_000, rateLimitWindowMs: 60_000, requestTimeoutMs: 5_000 }
    );
    const server = await new Promise<Server>((resolve) => {
      const created = createServer(mcp);
      created.listen(0, '127.0.0.1', () => resolve(created));
    });
    stop = async () => {
      clearInterval(mcp.locals.sessionSweep as NodeJS.Timeout);
      (mcp.locals.closeAllSessions as () => void)();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    };
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  }

  const script = (name: string, args: string[]) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(process.execPath, [`scripts/eval/${name}.mjs`, ...args], (err, stdout, stderr) =>
        resolve({ code: err ? Number(err.code) : 0, stdout, stderr }));
    });

  it('checks names on the server, resumes a broken run and records only complete, comparable rounds', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-climb-'));
    const at = (name: string) => path.join(dir, name);
    const url = await serve();
    fs.writeFileSync(at('key.txt'), API_KEY);
    fs.writeFileSync(at('cases.json'), JSON.stringify({ cases: Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, prompt: `Question ${i}`, mention: [['SalesTable']] })) }));
    // Answers with what answer.txt holds; while the file `break` exists, one call ends in an error and removes it.
    fs.writeFileSync(at('client.mjs'), `#!${process.execPath}
import fs from 'node:fs';
if (process.argv.includes('--version')) { console.log('9.9'); process.exit(0); }
fs.appendFileSync(${JSON.stringify(at('calls'))}, 'x');
const out = (o) => console.log(JSON.stringify(o));
if (fs.existsSync(${JSON.stringify(at('break'))})) { fs.rmSync(${JSON.stringify(at('break'))}); out({ type: 'result', is_error: true, result: 'rate limited' }); process.exit(1); }
out({ type: 'assistant', message: { model: 'stand-in-model', content: [{ type: 'tool_use', name: 'mcp__d365-fno__search_symbols', input: {} }] } });
out({ type: 'result', is_error: false, result: fs.readFileSync(${JSON.stringify(at('answer.txt'))}, 'utf8'), total_cost_usd: 0.01, duration_ms: 1000, usage: { input_tokens: 1, output_tokens: 1 } });
`, { mode: 0o755 });
    const answer = (code: string) => fs.writeFileSync(at('answer.txt'), `SalesTable\n\`\`\`xpp\n${code}\n\`\`\`\n`);
    const run = (name: string, ...more: string[]) =>
      script('answers', ['--url', url, '--api-key-file', at('key.txt'), '--client', 'claude', '--client-bin', at('client.mjs'), '--cases', at('cases.json'), '--guidance', 'none', '--model', 'stand-in', '--out', at(name), ...more]);
    const record = (name: string, change: string, ...more: string[]) =>
      script('climb', ['--flow', at('flow'), '--run', at(name), '--change', change, '--guidance', 'none', ...more]);

    // Text that reaches the client nowhere stops the run before the first client call.
    answer('salesTable.inventedMethod();');
    expect((await run('unwired', '--expect', 'not in there')).stderr).toContain('no client was run');
    expect(fs.existsSync(at('calls'))).toBe(false);

    fs.writeFileSync(at('break'), '');
    expect((await run('r0', '--expect', 'stand-in tools')).code).toBe(0);
    expect((await record('r0', 'baseline')).stderr).toContain('rate limited');
    expect(fs.existsSync(at('flow'))).toBe(false);
    const resumed = await script('answers', ['--resume', at('r0'), '--api-key-file', at('key.txt'), '--client-bin', at('client.mjs')]);
    expect(resumed.stdout).toContain('| c0 | none | no | 1 (search_symbols) | - | - | inventedMethod | - | - |');
    expect(fs.readFileSync(at('calls'), 'utf8')).toHaveLength(6);
    expect((await record('r0', 'baseline')).code).toBe(0);

    // A name check that fails once is asked again on a new connection.
    fs.writeFileSync(at('lost'), '');
    const checked = await script('answers', ['--rescore', at('r0'), '--case', 'c0', '--api-key-file', at('key.txt')]);
    expect(fs.existsSync(at('lost'))).toBe(false);
    expect(checked.stdout).toContain('| c0 | none | no | 1 (search_symbols) | - | - | inventedMethod |');
    await script('answers', ['--rescore', at('r0'), '--api-key-file', at('key.txt')]);

    // A run of one case asks only that case when it is resumed.
    const callsBefore = fs.readFileSync(at('calls'), 'utf8').length;
    fs.writeFileSync(at('break'), '');
    await run('one', '--case', 'c1');
    await script('answers', ['--resume', at('one'), '--api-key-file', at('key.txt'), '--client-bin', at('client.mjs')]);
    expect(fs.readFileSync(at('calls'), 'utf8')).toHaveLength(callsBefore + 2);

    // A rescore against changed cases leaves the run with the cases it was scored against.
    fs.cpSync(at('r0'), at('rescored'), { recursive: true });
    fs.writeFileSync(at('changed.json'), fs.readFileSync(at('cases.json'), 'utf8').replaceAll('"SalesTable"', '"PurchTable"'));
    await script('answers', ['--rescore', at('rescored'), '--cases', at('changed.json'), '--api-key-file', at('key.txt')]);
    expect(fs.readFileSync(at('rescored/cases.json'), 'utf8')).toContain('PurchTable');
    expect(fs.readFileSync(at('calls'), 'utf8')).toHaveLength(callsBefore + 2);

    answer('salesTable.insert();');
    await run('r1');
    expect((await record('r1', 'no invented names')).stdout).toContain('better (+100.0 points on pass, 5 up, 0 down, p 0.06, round 0)');
    expect((await record('r1', 'again')).stderr).toContain('already recorded');
    await run('r2', '--repeat', '2');
    expect((await record('r2', 'more runs')).stderr).toContain('repeat was 1, now 2');

    const state = JSON.parse(fs.readFileSync(at('flow/_state.json'), 'utf8')) as { best: { round: number }; current_round: number };
    expect(state).toMatchObject({ best: { round: 1 }, current_round: 1 });
    expect(JSON.parse(fs.readFileSync(at('flow/v1/train.json'), 'utf8'))).toHaveLength(5);
    expect(fs.existsSync(at('flow/v1/traces/c0_rep0.json'))).toBe(true);
  }, 60_000);

  it('does not start a run when the server cannot be reached', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-climb-'));
    const out = path.join(dir, 'out');
    const result = await script('answers', ['--url', 'http://127.0.0.1:9/mcp', '--client', 'claude', '--client-bin', process.execPath, '--out', out]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('no client was run');
  }, 30_000);
});
