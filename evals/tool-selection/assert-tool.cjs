/**
 * promptfoo assertion: passes when the model's first tool call is the expected tool (or one of the
 * acceptable ones), or, for an abstention case (expected_tool null), when it calls no tool at all.
 * Reads tool calls from the output in the shapes providers return them: an OpenAI-style array of
 * { function: { name } } or { name }, a JSON string of that array, or metadata.toolCalls.
 */
function toolNames(output, context) {
  let value = output;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      value = null;
    }
  }
  const calls = Array.isArray(value) ? value : (value && Array.isArray(value.tool_calls) ? value.tool_calls : []);
  const fromMetadata = context?.providerResponse?.metadata?.toolCalls ?? [];
  return [...calls, ...fromMetadata]
    .map((call) => call?.function?.name ?? call?.name)
    .filter((name) => typeof name === 'string');
}

module.exports = (output, context) => {
  const expected = context.vars.expected_tool ?? null;
  const acceptable = [expected, ...(context.vars.acceptable_tools ?? [])].filter(Boolean);
  const called = toolNames(output, context);
  if (expected === null) {
    return { pass: called.length === 0, score: called.length === 0 ? 1 : 0, reason: called.length === 0 ? 'abstained' : `called ${called[0]} instead of answering without a tool` };
  }
  const pass = called.length > 0 && acceptable.includes(called[0]);
  return { pass, score: pass ? 1 : 0, reason: called.length === 0 ? `no tool called; expected ${expected}` : `called ${called[0]}; expected ${acceptable.join(' or ')}` };
};
