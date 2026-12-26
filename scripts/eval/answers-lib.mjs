// Pure parts of the answer-quality check (npm run eval:answers): reading a client's run output, finding the X++ in an
// answer, and scoring it against a case. No I/O here, so tests/evalAnswers.test.ts covers it without a client.

/** The server name the guidance, agents and skills use; the eval registers the server under it. */
export const SERVER_NAME = 'd365-fno';

/** The guidance setting of a run whose client has no d365-fno server and no guidance files. */
export const NO_SERVER = 'noserver';
/** As NO_SERVER, but the client may read and search a folder that holds the standard application's source. */
export const SDK_FOLDER = 'sdkfolder';
export const GUIDANCES = ['none', 'repo', NO_SERVER, SDK_FOLDER];
/** Whether a run with this guidance setting gets the d365-fno server. */
export const usesServer = (guidance) => guidance !== NO_SERVER && guidance !== SDK_FOLDER;

/** The one instruction file of an SDK_FOLDER run: what a developer would tell the client about the folder. */
export const sdkFolderNote = (dir) =>
  `The source of the standard Dynamics 365 Finance and Operations application (X++ classes, tables, forms and the rest, as XML metadata files) is in ${dir}. Search and read it to answer.\n`;

/**
 * One `copilot -p --output-format json` run: JSON Lines with `{type, data}` events. Tool calls are
 * `tool.execution_start` (MCP tools carry `mcpServerName`/`mcpToolName`), the answer is the content of the last
 * `assistant.message` of the main agent, and a `result` line closes the run.
 */
export function parseCopilotJsonl(text) {
  const toolCalls = [];
  let answer = '';
  let exitCode = null;
  let model = null;
  const errors = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const data = event.data && typeof event.data === 'object' ? event.data : {};
    if (!data.parentToolCallId && !event.agentId && typeof data.model === 'string') model = data.model;
    if (event.type === 'tool.execution_start') {
      toolCalls.push(toolCall(data.toolName, data.arguments, data.mcpServerName, data.mcpToolName));
    } else if (event.type === 'assistant.message' && !data.parentToolCallId && !event.agentId) {
      if (typeof data.content === 'string' && data.content.trim()) answer = data.content;
    } else if (event.type === 'session.error') {
      errors.push(String(data.message ?? 'session error'));
    } else if (event.type === 'result') {
      exitCode = typeof event.exitCode === 'number' ? event.exitCode : 0;
    }
  }
  return { toolCalls, answer, exitCode, errors, model, usage: null, costUsd: null, seconds: null };
}

/** `claude -p --output-format stream-json --verbose`: assistant `tool_use` blocks, then a `result` line. */
export function parseClaudeStreamJson(text) {
  const toolCalls = [];
  let answer = '';
  let exitCode = null;
  let model = null;
  let usage = null;
  let costUsd = null;
  let seconds = null;
  const errors = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim().startsWith('{')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === 'assistant' && !event.parent_tool_use_id) {
      if (typeof event.message?.model === 'string') model = event.message.model;
      for (const block of event.message?.content ?? []) {
        if (block.type !== 'tool_use') continue;
        const m = /^mcp__(.+?)__(.+)$/.exec(block.name ?? '');
        toolCalls.push(toolCall(block.name, block.input, m?.[1], m?.[2]));
      }
    } else if (event.type === 'result') {
      answer = typeof event.result === 'string' ? event.result : answer;
      exitCode = event.is_error ? 1 : 0;
      if (event.is_error) errors.push(String(event.result ?? event.subtype ?? 'error'));
      usage = event.usage ?? null;
      costUsd = typeof event.total_cost_usd === 'number' ? event.total_cost_usd : null;
      seconds = typeof event.duration_ms === 'number' ? event.duration_ms / 1000 : null;
    }
  }
  return { toolCalls, answer, exitCode, errors, model, usage, costUsd, seconds };
}

/**
 * The d365-fno tool a call reached, or null. Copilot CLI names MCP tools `<server>-<tool>` and reports the server
 * in `mcpServerName`; a client may sanitize the server name (d365-fno, d365fno, d365_fno), so the match ignores
 * punctuation.
 */
function toolCall(name, args, mcpServer, mcpTool) {
  const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const ours = mcpServer !== undefined && mcpServer !== null && norm(mcpServer) === norm(SERVER_NAME);
  return { name: String(name ?? ''), args: args ?? {}, d365Tool: ours ? String(mcpTool ?? name) : null };
}

/** Whether a client loaded one of our skills (Copilot CLI calls a `skill` tool with the skill's name). */
export function skillsUsed(toolCalls) {
  const used = new Set();
  for (const call of toolCalls) {
    if (!/skill/i.test(call.name)) continue;
    const text = JSON.stringify(call.args ?? {});
    for (const m of text.matchAll(/d365-[a-z-]+/g)) used.add(m[0]);
  }
  return [...used].sort();
}

const XPP_HINT = /\b(ttsbegin|ttscommit|select\s+(firstonly|forupdate)|::find\(|\.insert\(\)|\.update\(\)|public\s+(static\s+)?void|class\s+\w+|NumberSeq|DocumentStatus::)/i;

/** The X++ code blocks of an answer: fences tagged xpp, x++, axapta or csharp-like ones that read as X++. */
export function extractXpp(answer) {
  const blocks = [];
  for (const m of String(answer).matchAll(/```([^\n`]*)\n([\s\S]*?)```/g)) {
    const lang = m[1].trim().toLowerCase();
    const code = m[2];
    if (['xpp', 'x++', 'axapta'].includes(lang) || ((lang === '' || lang === 'csharp' || lang === 'cs' || lang === 'c#' || lang === 'java') && XPP_HINT.test(code))) {
      blocks.push(code);
    }
  }
  return blocks;
}

/** How answers name what the developer would name: MyField, ContosoOrderCheck, YourClass_Extension. */
const PLACEHOLDER = /^(My|Our|Your|Contoso|Custom|Fabrikam|ABC|Abc|XYZ|Xyz|New)(?=[A-Z_])/;
/** The same after the name of a standard class, as extensions are named: VendOutPaymRecord_MyFormat, VendOutPaym_Contoso. */
const PLACEHOLDER_SUFFIX = /_(My|Our|Your|Contoso|Custom|Fabrikam|ABC|Abc|XYZ|Xyz)(?=[A-Z_]|$)/;

/**
 * Whether a name the index lacks stands for something of the developer's own, in a case with `ownNames`. Only the part
 * that is unknown counts: `salesTable.myField` and `ContosoCheck::validate` do, `salesTable.initFromMyOrder` and a
 * method on the variable `mySalesTable` do not.
 */
function isPlaceholder(text) {
  // verify_xpp_names also spells names as `new MyClass`, `classNum(MyClass)` and `fieldStr(SalesTable, MyField)`.
  const intrinsic = /^\w+(?:Str|Num)\(([^,)]+)(?:,\s*([^,)]+))?/i.exec(text);
  const [owner, member] = intrinsic ? [intrinsic[1], intrinsic[2]] : text.replace(/^new\s+/, '').replace(/\(.*$/s, '').split(/::|\./);
  if (PLACEHOLDER.test(owner) || PLACEHOLDER_SUFFIX.test(owner)) return true;
  // `new...` starts the name of many standard factory methods, so it says nothing about a member.
  return Boolean(member) && !/^new/i.test(member) && PLACEHOLDER.test(member[0].toUpperCase() + member.slice(1));
}

/** The code without comments and strings, so that neither is read as code. */
const codeOnly = (code) => code.replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m[0] === '/' ? ' ' : "''"));

/** Lower case, without the spaces around punctuation: `CustTrans :: find (` is the same code as `CustTrans::find(`. */
const squeeze = (code) => code.toLowerCase().replace(/\s*([^\w\s])\s*/g, '$1');

/**
 * Chain of Command wrappers that repeat a parameter's default value, by method name. X++ wants it left out:
 * https://learn.microsoft.com/dynamics365/fin-ops-core/dev-itpro/extensibility/method-wrapping-coc
 */
export function wrappersWithDefaults(blocks) {
  const found = new Set();
  for (const block of blocks) {
    const code = codeOnly(block);
    for (const m of code.matchAll(/\bnext\s+(\w+)\s*\(/g)) {
      // The signature is the last `name(...) {` before the next call.
      const signatures = [...code.slice(0, m.index).matchAll(new RegExp(`\\b${m[1]}\\s*\\(((?:[^()]|\\((?:[^()]|\\([^()]*\\))*\\))*)\\)\\s*\\{`, 'gi'))];
      if (signatures.at(-1)?.[1].includes('=')) found.add(m[1]);
    }
  }
  return [...found];
}

/**
 * Scores one run against its case. `verified` is verify_xpp_names' answer for the answer's X++ (null when there was
 * no code or no server to ask; an answer with X++ and no check fails noInventedNames). A run passes when the client completed without an error, called enough d365-fno tools (and one of `anyTool` when the
 * case names some), mentioned every group, its code used no name the index lacks (names of the developer's own are
 * allowed in a case with `ownNames`), and no Chain of Command wrapper in it repeats a default value. The
 * code must also hold none of the case's `avoid` strings. With `withoutServer` (the client had no d365-fno server)
 * the two tool-call checks do not apply, and the run fails if it called the server or loaded one of this project's
 * skills all the same.
 */
export function scoreRun(testCase, run, verified, { withoutServer = false } = {}) {
  const d365Calls = run.toolCalls.filter((c) => c.d365Tool).map((c) => c.d365Tool);
  const answerLower = run.answer.toLowerCase();
  const mentions = (testCase.mention ?? []).map((group) => ({ group, found: group.find((s) => answerLower.includes(s.toLowerCase())) ?? null }));
  const blocks = extractXpp(run.answer);
  const xppBlocks = blocks.length;
  const notInIndex = verified ? verified.missing.map((m) => m.text ?? JSON.stringify(m)) : [];
  const missingNames = testCase.ownNames ? notInIndex.filter((name) => !isPlaceholder(name)) : notInIndex;
  const badWrappers = wrappersWithDefaults(blocks);
  const skills = skillsUsed(run.toolCalls);
  // Only the code counts: an answer may well say in words what not to use.
  const code = squeeze(blocks.map(codeOnly).join('\n'));
  const avoided = (testCase.avoid ?? []).filter((s) => code.includes(squeeze(s)));
  // X++ whose names could not be checked (no server) never counts as grounded.
  const namesUnchecked = xppBlocks > 0 && !verified;
  const checks = {
    // The client ran to the end: a result line with exit code 0 and no session error.
    completed: run.exitCode === 0 && run.errors.length === 0,
    answered: run.answer.trim().length > 0,
    // A run without the server cannot call it, so it is judged on its answer alone.
    enoughCalls: withoutServer || d365Calls.length >= (testCase.minD365Calls ?? 1),
    rightTool: withoutServer || !testCase.anyTool || testCase.anyTool.some((t) => d365Calls.includes(t)),
    mentions: mentions.every((m) => m.found !== null),
    noInventedNames: missingNames.length === 0 && !namesUnchecked,
    validWrappers: badWrappers.length === 0,
    nothingToAvoid: avoided.length === 0,
    // A baseline that reached the server or one of this project's skills anyway (a personal MCP entry, a personal
    // skill) did not run without the project, so it measures nothing.
    withoutProject: !withoutServer || (d365Calls.length === 0 && skills.length === 0),
  };
  return {
    id: testCase.id,
    pass: Object.values(checks).every(Boolean),
    checks,
    d365Calls,
    otherCalls: run.toolCalls.filter((c) => !c.d365Tool).map((c) => c.name),
    skills,
    mentionsMissing: mentions.filter((m) => m.found === null).map((m) => m.group.join(' | ')),
    xppBlocks,
    namesUnchecked,
    namesChecked: verified?.checked ?? 0,
    namesMissing: missingNames,
    badWrappers,
    avoided,
    errors: run.errors,
    // A client that read the cases knows what the scorer looks for; its answer measures nothing.
    sawCases: run.toolCalls.some((c) => /evals[\\/]+answers|answers-lib/.test(JSON.stringify(c.args ?? {}))),
    model: run.model ?? null,
    usage: run.usage ?? null,
    costUsd: run.costUsd ?? null,
    seconds: run.seconds ?? null,
  };
}

/** A short Markdown table of scored runs, one row per case and guidance setting. */
export function renderMarkdown(rows, meta) {
  const lines = [
    '# Answer-quality check',
    '',
    `Client: ${meta.client}. Server: ${meta.url}. Run: ${meta.started}.`,
    '',
    '| Case | Guidance | Pass | d365-fno calls | Skills | Missing mentions | Names not in index | Wrappers with default values | Used but to avoid |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of rows) {
    lines.push(
      `| ${r.id} | ${r.guidance} | ${r.pass ? 'yes' : 'no'} | ${r.d365Calls.length}${r.d365Calls.length ? ` (${[...new Set(r.d365Calls)].join(', ')})` : ''} | ${r.skills.join(', ') || '-'} | ${r.mentionsMissing.join('; ') || '-'} | ${r.namesUnchecked ? 'not checked' : r.namesMissing.join(', ') || (r.xppBlocks ? '0' : 'no code')} | ${r.badWrappers.join(', ') || '-'} | ${r.avoided.join(', ') || '-'} |`
    );
  }
  lines.push('', '## Totals', '', '| Guidance | Runs | Passed | Names not in index | Cost (USD) | Seconds per run | Output tokens per run |', '| --- | --- | --- | --- | --- | --- | --- |');
  for (const t of totals(rows)) {
    lines.push(`| ${t.guidance} | ${t.runs} | ${t.passed} (${Math.round((100 * t.passed) / t.runs)}%) | ${t.namesMissing} | ${t.costUsd === null ? '-' : t.costUsd.toFixed(2)} | ${t.seconds === null ? '-' : Math.round(t.seconds)} | ${t.outputTokens === null ? '-' : Math.round(t.outputTokens)} |`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * One line of totals per guidance setting, in the order the settings first appear: what a comparison between them
 * needs. Cost is the sum, seconds and output tokens are the mean of the runs that reported them (null when none did).
 */
export function totals(rows) {
  const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);
  const numbers = (group, pick) => group.map(pick).filter((v) => typeof v === 'number');
  return [...new Set(rows.map((r) => r.guidance))].map((guidance) => {
    const group = rows.filter((r) => r.guidance === guidance);
    const costs = numbers(group, (r) => r.costUsd);
    return {
      guidance,
      runs: group.length,
      passed: group.filter((r) => r.pass).length,
      namesMissing: group.reduce((n, r) => n + r.namesMissing.length, 0),
      costUsd: costs.length ? costs.reduce((a, b) => a + b, 0) : null,
      seconds: mean(numbers(group, (r) => r.seconds)),
      outputTokens: mean(numbers(group, (r) => r.usage?.output_tokens)),
    };
  });
}
