import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM script without type declarations
import { GUIDANCES, NO_SERVER, SDK_FOLDER, sdkFolderNote, usesServer, totals, extractXpp, parseClaudeStreamJson, parseCopilotJsonl, renderMarkdown, scoreRun, skillsUsed, wrappersWithDefaults } from '../scripts/eval/answers-lib.mjs';
// @ts-expect-error plain ESM script without type declarations
import { MIN_CASES_TO_SPLIT } from '../scripts/eval/climb-lib.mjs';

interface Call { name: string; args: unknown; d365Tool: string | null }
interface Run { toolCalls: Call[]; answer: string; exitCode: number | null; errors: string[] }

const ANSWER = 'Use SalesTable.initFromCustTable.\n\n```xpp\nttsbegin;\nsalesTable.initValue();\nsalesTable.insert();\nttscommit;\n```\n\n```json\n{"a":1}\n```';

const copilotLines = [
  { type: 'session.start', data: { sessionId: 's' } },
  { type: 'tool.execution_start', data: { toolCallId: '1', toolName: 'skill', arguments: { skill: 'd365-xpp-code' } } },
  { type: 'tool.execution_start', data: { toolCallId: '2', toolName: 'd365-fno-get_task_guidance', arguments: { task: 'x' }, mcpServerName: 'd365-fno', mcpToolName: 'get_task_guidance' } },
  { type: 'tool.execution_start', data: { toolCallId: '3', toolName: 'view', arguments: {} } },
  { type: 'assistant.message', data: { content: 'sub', parentToolCallId: '9' } },
  { type: 'assistant.message', data: { content: ANSWER } },
  { type: 'result', sessionId: 's', exitCode: 0 },
].map((l) => JSON.stringify(l)).join('\n');

describe('eval:answers parsing', () => {
  it('reads a Copilot CLI JSONL run', () => {
    const run = parseCopilotJsonl(`noise\n${copilotLines}\n`) as Run;
    expect(run.toolCalls.map((c) => c.d365Tool)).toEqual([null, 'get_task_guidance', null]);
    expect(run.answer).toBe(ANSWER);
    expect(run.exitCode).toBe(0);
    expect(skillsUsed(run.toolCalls)).toEqual(['d365-xpp-code']);
  });

  it('reads a Claude Code stream-json run', () => {
    const text = [
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__d365-fno__search_symbols', input: { query: 'SalesTable' } }, { type: 'text', text: 'hi' }] } },
      { type: 'assistant', parent_tool_use_id: 'x', message: { content: [{ type: 'tool_use', name: 'mcp__d365-fno__get_table_schema', input: {} }] } },
      { type: 'result', result: ANSWER, is_error: false },
    ].map((l) => JSON.stringify(l)).join('\n');
    const run = parseClaudeStreamJson(text) as Run;
    expect(run.toolCalls.map((c) => c.d365Tool)).toEqual(['search_symbols']);
    expect(run.answer).toBe(ANSWER);
  });

  it('finds the X++ blocks only', () => {
    expect(extractXpp(ANSWER)).toEqual(['ttsbegin;\nsalesTable.initValue();\nsalesTable.insert();\nttscommit;\n']);
    expect(extractXpp('```csharp\nvar x = 1;\n```')).toEqual([]);
    expect(extractXpp('```\nSalesTable::find(id);\n```')).toHaveLength(1);
  });
});

describe('eval:answers scoring', () => {
  const testCase = { id: 'c', minD365Calls: 1, anyTool: ['get_task_guidance'], mention: [['initFromCustTable'], ['NumberSeq', 'SalesTable']] };
  it('passes a grounded answer', () => {
    const run = parseCopilotJsonl(copilotLines) as Run;
    const row = scoreRun(testCase, run, { checked: 3, missing: [] });
    expect(row.pass).toBe(true);
    expect(row.d365Calls).toEqual(['get_task_guidance']);
    expect(renderMarkdown([{ ...row, guidance: 'repo' }], { client: 'copilot', url: 'u', started: 't' })).toContain('| c | repo | yes | 1 (get_task_guidance) | d365-xpp-code | - | 0 | - | - |');
  });
  it('fails on no calls, a missing mention or an invented name', () => {
    const run: Run = { toolCalls: [], answer: 'Use SalesTable.createOrder', exitCode: 0, errors: [] };
    const row = scoreRun(testCase, run, { checked: 1, missing: [{ text: 'SalesTable.createOrder()' }] });
    expect(row.pass).toBe(false);
    expect(row.checks).toMatchObject({ enoughCalls: false, rightTool: false, mentions: false, noInventedNames: false });
    expect(row.mentionsMissing).toEqual(['initFromCustTable']);
    expect(row.namesMissing).toEqual(['SalesTable.createOrder()']);
  });
  it('judges a run without the server on its answer alone', () => {
    const run: Run = { toolCalls: [], answer: 'Call initFromCustTable on SalesTable.', exitCode: 0, errors: [] };
    expect(scoreRun(testCase, run, null).pass).toBe(false);
    const row = scoreRun(testCase, run, null, { withoutServer: true });
    expect(row.pass).toBe(true);
    const invented = scoreRun(testCase, run, { checked: 1, missing: [{ text: 'SalesTable.createOrder()' }] }, { withoutServer: true });
    expect(invented.pass).toBe(false);
    expect(invented.checks).toMatchObject({ enoughCalls: true, rightTool: true, noInventedNames: false, withoutProject: true });
    // A baseline that reached the server or one of this project's skills did not run without the project.
    const called: Run = { ...run, toolCalls: [{ name: 'x', args: {}, d365Tool: 'get_task_guidance' }] };
    expect(scoreRun(testCase, called, null, { withoutServer: true }).checks.withoutProject).toBe(false);
    const skill: Run = { ...run, toolCalls: [{ name: 'Skill', args: { skill: 'd365-xpp-code' }, d365Tool: null }] };
    expect(scoreRun(testCase, skill, null, { withoutServer: true }).pass).toBe(false);
    expect(scoreRun(testCase, called, null).checks.withoutProject).toBe(true);
  });
  it('totals each guidance setting for a comparison', () => {
    const row = (guidance: string, pass: boolean, costUsd: number | null, seconds: number | null, out: number | null) => ({
      guidance, pass, namesMissing: pass ? [] : ['A.b()'], costUsd, seconds, usage: out === null ? null : { output_tokens: out },
    });
    const rows = [row('noserver', false, 0.1, 20, 400), row('noserver', true, 0.3, 40, 600), row('repo', true, null, null, null)];
    expect(totals(rows)).toEqual([
      { guidance: 'noserver', runs: 2, passed: 1, namesMissing: 1, costUsd: 0.4, seconds: 30, outputTokens: 500 },
      { guidance: 'repo', runs: 1, passed: 1, namesMissing: 0, costUsd: null, seconds: null, outputTokens: null },
    ]);
    expect(GUIDANCES).toContain(NO_SERVER);
    expect(GUIDANCES.filter((g: string) => !usesServer(g))).toEqual([NO_SERVER, SDK_FOLDER]);
    expect(sdkFolderNote('/sdk')).toContain(' is in /sdk. ');
  });
});

describe('eval:answers placeholders and wrappers', () => {
  const run = { toolCalls: [{ name: 'x', args: {}, d365Tool: 'search_symbols' }], answer: ANSWER, exitCode: 0, errors: [] };
  const namesLeft = (names: string[], ownNames: boolean) =>
    (scoreRun({ id: 'c', mention: [], ownNames }, run, { checked: 1, missing: names.map((text) => ({ text })) }) as { namesMissing: string[] }).namesMissing;
  it("accepts names of the developer's own only where the question implies them", () => {
    const own = ['salesTable.ContosoField', 'salesTable.MyOrderField', 'custInvoiceJour.My_Field', 'salesTable.myField', 'ContosoSalesOrderCheck::validate', 'MySalesOrderCheck::newFromSalesTable()', 'new ContosoCheck', 'classStr(ContosoCheck)', 'classNum(MyVendOutPaymRecord)', 'classnum(VendOutPaymRecord_MyFormat)', 'new VendOutPaym_Contoso', 'fieldStr(SalesTable, MyField)'];
    expect(namesLeft(own, true)).toEqual([]);
    expect(namesLeft(own, false)).toEqual(own);
    const invented = ['salesTable.initFromMyOrder()', 'SalesTable.createOrder(myOrder)', 'mySalesTable.createOrder()', 'NewsletterHelper::run', 'CustomerHelper::find', 'SalesFormLetter::newFromSalesTable', 'new SalesOrderHelper', 'classNum(VendOutPaymRecord_Format)', 'fieldStr(SalesTable, OrderField)'];
    expect(namesLeft(invented, true)).toEqual(invented);
  });
  it('looks for what to avoid in the code only', () => {
    const avoided = (answer: string) => (scoreRun({ id: 'c', mention: [], avoid: ['settleTransact('] }, { ...run, answer }, { checked: 1, missing: [] }) as { avoided: string[] }).avoided;
    expect(avoided('Do not use settleTransact().\n```xpp\nttsbegin; // not settleTransact(x)\n```')).toEqual([]);
    expect(avoided('```xpp\nttsbegin; CustTrans::settletransact(x);\n```')).toEqual(['settleTransact(']);
    expect(avoided('```xpp\nttsbegin; CustTrans::settleTransact (x);\n```')).toEqual(['settleTransact(']);
  });
  it('finds wrappers that repeat a default value, and nothing else', () => {
    const wrapper = (params: string, body = '') => `[ExtensionOf(tableStr(CustInvoiceJour))]\nfinal class X\n{\n    void init(${params})\n    {\n        ${body}next init(_a, _b);\n    }\n}`;
    expect(wrappersWithDefaults([wrapper('SalesTable _a, Common _b = null')])).toEqual(['init']);
    expect(wrappersWithDefaults([wrapper('SalesTable _a, date _b = DateTimeUtil::date(DateTimeUtil::utcNow())')])).toEqual(['init']);
    expect(wrappersWithDefaults([wrapper('SalesTable _a, Common _b')])).toEqual([]);
    expect(wrappersWithDefaults([wrapper('SalesTable _a, Common _b /* = null in the base */', 'int i = 0; if (i == 1) { i = 2; } ')])).toEqual([]);
    expect(wrappersWithDefaults(['void other(int _a = 1)\n{\n}\nvoid init()\n{\n    next init();\n}'])).toEqual([]);
    expect(wrappersWithDefaults(['void other(int _a = 1)\n{\n}'])).toEqual([]);
  });
});

describe('eval:answers cases', () => {
  it('are well formed', () => {
    const { cases } = JSON.parse(fs.readFileSync('evals/answers/cases.json', 'utf8')) as { cases: Array<{ id: string; tags: string[]; prompt: string; anyTool?: string[]; mention: string[][] }> };
    // eval:climb holds a test half out from this many cases on.
    expect(cases.length).toBeGreaterThanOrEqual(MIN_CASES_TO_SPLIT);
    const tools = new Set((JSON.parse(fs.readFileSync('evals/tool-selection/tools.json', 'utf8')) as Array<{ name: string }>).map((t) => t.name));
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    for (const c of cases) {
      expect(c.prompt.length).toBeGreaterThan(20);
      expect(c.tags.length).toBeGreaterThan(0);
      expect((c.anyTool ?? []).filter((t) => !tools.has(t))).toEqual([]);
      expect(c.mention.every((g) => g.length > 0)).toBe(true);
    }
  });
});

describe('eval:answers without a name check', () => {
  it('does not pass X++ whose names were not checked', () => {
    const run = { toolCalls: [{ name: 'x', args: {}, d365Tool: 'get_task_guidance' }], answer: ANSWER, exitCode: 0, errors: [] };
    const row = scoreRun({ id: 'c', mention: [] }, run, null);
    expect(row.namesUnchecked).toBe(true);
    expect(row.checks.noInventedNames).toBe(false);
    expect(renderMarkdown([{ ...row, guidance: 'repo' }], { client: 'c', url: 'u', started: 't' })).toContain('| not checked |');
    expect(scoreRun({ id: 'c', mention: [] }, { ...run, answer: 'No code.' }, null).checks.noInventedNames).toBe(true);
  });
});

describe('eval:answers client failures', () => {
  it('does not pass a run that ended in an error or never finished', () => {
    const base = { toolCalls: [{ name: 'x', args: {}, d365Tool: 'get_task_guidance' }], answer: 'No code here.', exitCode: 0, errors: [] as string[] };
    const testCase = { id: 'c', mention: [] };
    expect(scoreRun(testCase, base, null).pass).toBe(true);
    expect(scoreRun(testCase, { ...base, errors: ['rate limited'] }, null).checks.completed).toBe(false);
    expect(scoreRun(testCase, { ...base, exitCode: 1 }, null).pass).toBe(false);
    expect(scoreRun(testCase, { ...base, exitCode: null }, null).pass).toBe(false);
  });
});
