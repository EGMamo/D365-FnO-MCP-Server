// Pure parts of the answer-quality check (npm run eval:answers): reading a client's run output, finding the X++ in an
// answer, and scoring it against a case. No I/O here, so tests/evalAnswers.test.ts covers it without a client.

/** The server name the guidance, agents and skills use; the eval registers the server under it. */
export const SERVER_NAME = 'd365-fno';

/**
 * One `copilot -p --output-format json` run: JSON Lines with `{type, data}` events. Tool calls are
 * `tool.execution_start` (MCP tools carry `mcpServerName`/`mcpToolName`), the answer is the content of the last
 * `assistant.message` of the main agent, and a `result` line closes the run.
 */
export function parseCopilotJsonl(text) {
  const toolCalls = [];
  let answer = '';
  let exitCode = null;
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
  return { toolCalls, answer, exitCode, errors };
}

/** `claude -p --output-format stream-json --verbose`: assistant `tool_use` blocks, then a `result` line. */
export function parseClaudeStreamJson(text) {
  const toolCalls = [];
  let answer = '';
  let exitCode = null;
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
      for (const block of event.message?.content ?? []) {
        if (block.type !== 'tool_use') continue;
        const m = /^mcp__(.+?)__(.+)$/.exec(block.name ?? '');
        toolCalls.push(toolCall(block.name, block.input, m?.[1], m?.[2]));
      }
    } else if (event.type === 'result') {
      answer = typeof event.result === 'string' ? event.result : answer;
      exitCode = event.is_error ? 1 : 0;
      if (event.is_error) errors.push(String(event.result ?? event.subtype ?? 'error'));
    }
  }
  return { toolCalls, answer, exitCode, errors };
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

/**
 * Scores one run against its case. `verified` is verify_xpp_names' answer for the answer's X++ (null when there was
 * no code or no server to ask; an answer with X++ and no check fails noInventedNames). A run passes when the client completed without an error, called enough d365-fno tools (and one of `anyTool` when the
 * case names some), mentioned every group, and its code used no name the index lacks.
 */
export function scoreRun(testCase, run, verified) {
  const d365Calls = run.toolCalls.filter((c) => c.d365Tool).map((c) => c.d365Tool);
  const answerLower = run.answer.toLowerCase();
  const mentions = (testCase.mention ?? []).map((group) => ({ group, found: group.find((s) => answerLower.includes(s.toLowerCase())) ?? null }));
  const xppBlocks = extractXpp(run.answer).length;
  const missingNames = verified ? verified.missing.map((m) => m.text ?? JSON.stringify(m)) : [];
  // X++ whose names could not be checked (no server) never counts as grounded.
  const namesUnchecked = xppBlocks > 0 && !verified;
  const checks = {
    // The client ran to the end: a result line with exit code 0 and no session error.
    completed: run.exitCode === 0 && run.errors.length === 0,
    answered: run.answer.trim().length > 0,
    enoughCalls: d365Calls.length >= (testCase.minD365Calls ?? 1),
    rightTool: !testCase.anyTool || testCase.anyTool.some((t) => d365Calls.includes(t)),
    mentions: mentions.every((m) => m.found !== null),
    noInventedNames: missingNames.length === 0 && !namesUnchecked,
  };
  return {
    id: testCase.id,
    pass: Object.values(checks).every(Boolean),
    checks,
    d365Calls,
    otherCalls: run.toolCalls.filter((c) => !c.d365Tool).map((c) => c.name),
    skills: skillsUsed(run.toolCalls),
    mentionsMissing: mentions.filter((m) => m.found === null).map((m) => m.group.join(' | ')),
    xppBlocks,
    namesUnchecked,
    namesChecked: verified?.checked ?? 0,
    namesMissing: missingNames,
    errors: run.errors,
  };
}

/** A short Markdown table of scored runs, one row per case and guidance setting. */
export function renderMarkdown(rows, meta) {
  const lines = [
    '# Answer-quality check',
    '',
    `Client: ${meta.client}. Server: ${meta.url}. Run: ${meta.started}.`,
    '',
    '| Case | Guidance | Pass | d365-fno calls | Skills | Missing mentions | Names not in index |',
    '| --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const r of rows) {
    lines.push(
      `| ${r.id} | ${r.guidance} | ${r.pass ? 'yes' : 'no'} | ${r.d365Calls.length}${r.d365Calls.length ? ` (${[...new Set(r.d365Calls)].join(', ')})` : ''} | ${r.skills.join(', ') || '-'} | ${r.mentionsMissing.join('; ') || '-'} | ${r.namesUnchecked ? 'not checked' : r.namesMissing.join(', ') || (r.xppBlocks ? '0' : 'no code')} |`
    );
  }
  return `${lines.join('\n')}\n`;
}
