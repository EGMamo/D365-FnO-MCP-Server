import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { runtimeTuning } from '../runtimeTuning.js';

/**
 * How tool results become text, in one place.
 *
 * - jsonText(value) serializes a JSON result once: compact by default, indented with D365_PRETTY_JSON=1. It also
 *   remembers which value produced the text, so the knowledge filter (src/knowledge/filter.ts) reads that value back
 *   with takeJsonPayload instead of parsing the text it was just given.
 * - registerWithResultBudget caps every result at D365_MAX_RESULT_BYTES (default 256 KiB of text). A JSON result is
 *   cut by dropping list items from the end and shortening long strings, so it stays valid JSON; any other text is
 *   cut at a line break. A cut result carries a `{"truncated": ...}` text item saying what was left out.
 */

/** JSON text of `value`, compact unless D365_PRETTY_JSON=1. */
export function serializeJson(value: unknown): string {
  return runtimeTuning().D365_PRETTY_JSON ? JSON.stringify(value, null, 2) : JSON.stringify(value);
}

/**
 * Text → the value it was serialized from, for the last few results. Keyed by the text itself, so a lookup can
 * only ever return a value whose JSON is exactly that text; a miss just means the reader parses.
 */
const PAYLOADS_KEPT = 16;
const payloads = new Map<string, unknown>();

/** serializeJson(value), remembering the value for takeJsonPayload. */
export function jsonText(value: unknown): string {
  const text = serializeJson(value);
  // undefined serializes to undefined, not text; such a value is never a JSON payload.
  if (typeof text !== 'string') return text;
  payloads.delete(text);
  payloads.set(text, value);
  if (payloads.size > PAYLOADS_KEPT) payloads.delete(payloads.keys().next().value as string);
  return text;
}

/**
 * The value `text` was serialized from by jsonText, removed from the cache (the caller may change it), or
 * `undefined` when the text did not come from jsonText or was taken already.
 */
export function takeJsonPayload(text: string): unknown {
  if (!payloads.has(text)) return undefined;
  const value = payloads.get(text);
  payloads.delete(text);
  return value;
}

/** A JSON tool result: one text item. */
export function jsonResult(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: jsonText(value) }] };
}

const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');

/** Room kept for the truncation item and for the separators a trimmed list still needs. */
const METADATA_RESERVE = 1024;

/** The longest prefix of `text` of at most `limit` UTF-8 bytes, never splitting a character. */
function utf8Prefix(text: string, limit: number): string {
  if (bytes(text) <= limit) return text;
  let low = 0;
  let high = Math.min(text.length, limit);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (bytes(text.slice(0, mid)) <= limit) low = mid;
    else high = mid - 1;
  }
  // Do not end on the high half of a surrogate pair.
  const code = text.charCodeAt(low - 1);
  if (low > 0 && code >= 0xd800 && code <= 0xdbff) low--;
  return text.slice(0, low);
}

interface Cut {
  path: string;
  kind: 'list' | 'text';
  kept: number;
  total: number;
}

type Container = Record<string, unknown> | unknown[];

interface Candidate {
  parent: Container;
  key: string | number;
  path: string;
}

/** Lists and long strings up to three levels deep: what a JSON result can lose and stay valid. */
function candidates(holder: { $: unknown }): Candidate[] {
  const out: Candidate[] = [];
  const visit = (parent: Container, key: string | number, path: string, depth: number) => {
    const child = (parent as Record<string | number, unknown>)[key];
    if (Array.isArray(child) || (typeof child === 'string' && child.length > 256)) out.push({ parent, key, path });
    if (depth >= 3 || child === null || typeof child !== 'object') return;
    if (Array.isArray(child)) return;
    for (const k of Object.keys(child)) visit(child as Record<string, unknown>, k, path ? `${path}.${k}` : k, depth + 1);
  };
  visit(holder, '$', '', 0);
  return out;
}

/**
 * Shrinks `payload` (in place) until its JSON fits `limit` bytes: the largest list loses items from the end, or the
 * largest string is shortened, one candidate at a time. Returns the cuts, or null when it cannot fit.
 */
function shrinkJson(payload: { $: unknown }, limit: number): Cut[] | null {
  const cuts = new Map<string, Cut>();
  for (let round = 0; round < 64; round++) {
    const size = bytes(serializeJson(payload.$));
    if (size <= limit) return [...cuts.values()];
    const sized = candidates(payload)
      .map((candidate) => {
        const value = (candidate.parent as Record<string | number, unknown>)[candidate.key];
        return { candidate, value, size: bytes(serializeJson(value)) };
      })
      .filter(({ value }) => (Array.isArray(value) ? value.length > 0 : typeof value === 'string' && value.length > 0))
      .sort((a, b) => b.size - a.size);
    const largest = sized[0];
    if (!largest) return null;
    const excess = size - limit;
    const { candidate, value } = largest;
    const path = candidate.path || '$';
    if (Array.isArray(value)) {
      const total = cuts.get(path)?.total ?? value.length;
      // Drop items from the end until their bytes (plus a comma each) cover the excess, at least one.
      let removed = 0;
      let freed = 0;
      while (removed < value.length && freed < excess) {
        freed += bytes(serializeJson(value[value.length - 1 - removed])) + 1;
        removed++;
      }
      value.splice(value.length - Math.max(1, removed));
      cuts.set(path, { path, kind: 'list', kept: value.length, total });
    } else if (typeof value === 'string') {
      const total = cuts.get(path)?.total ?? value.length;
      const keep = utf8Prefix(value, Math.max(0, bytes(value) - excess - 16));
      (candidate.parent as Record<string | number, unknown>)[candidate.key] = `${keep}…`;
      cuts.set(path, { path, kind: 'text', kept: keep.length, total });
    }
  }
  return null;
}

/**
 * Cuts `result` to `limit` bytes of text (D365_MAX_RESULT_BYTES by default). Only the first text item, the answer
 * itself, is cut; the items after it (knowledge notes, generated files) are kept whole and counted against the limit.
 */
export function enforceResultBudget(result: CallToolResult, limit: number = runtimeTuning().D365_MAX_RESULT_BYTES): CallToolResult {
  if (!Array.isArray(result.content)) return result;
  const texts = result.content.filter((item) => item.type === 'text') as { type: 'text'; text: string }[];
  const total = texts.reduce((sum, item) => sum + bytes(item.text), 0);
  if (total <= limit) return result;
  const index = result.content.findIndex((item) => item.type === 'text');
  const first = result.content[index] as { type: 'text'; text: string };
  const others = total - bytes(first.text);
  const room = Math.max(0, limit - others - METADATA_RESERVE);

  let text: string | null = null;
  let cuts: Cut[] = [];
  let payload = takeJsonPayload(first.text);
  if (payload === undefined) {
    try {
      payload = JSON.parse(first.text);
    } catch {
      payload = undefined;
    }
  }
  if (payload !== undefined && payload !== null && typeof payload === 'object') {
    const holder = { $: payload };
    const shrunk = shrinkJson(holder, room);
    if (shrunk) {
      text = jsonText(holder.$);
      cuts = shrunk;
    }
  }
  if (text === null) {
    const prefix = utf8Prefix(first.text, room);
    const lineBreak = prefix.lastIndexOf('\n');
    text = lineBreak >= prefix.length * 0.9 ? prefix.slice(0, lineBreak) : prefix;
    cuts = [{ path: '$', kind: 'text', kept: text.length, total: first.text.length }];
  }

  const note = {
    truncated: {
      reason: 'The result was larger than D365_MAX_RESULT_BYTES.',
      limitBytes: limit,
      originalBytes: total,
      cuts,
      hint: 'Narrow the request (a filter, a smaller limit or maxItems) to see the rest.',
    },
  };
  const content = [...result.content];
  content[index] = { ...first, text };
  content.splice(index + 1, 0, { type: 'text', text: serializeJson(note) });
  return { ...result, content };
}

type ToolCallback = (...args: unknown[]) => CallToolResult | Promise<CallToolResult>;

/**
 * Runs `register` with `server.tool` patched so every tool it registers has its result capped by
 * enforceResultBudget. Wrap it around the other result wrappers (the knowledge filter), so the limit applies to the
 * final result.
 */
export function registerWithResultBudget(server: McpServer, register: () => void): void {
  const original = server.tool.bind(server) as (...args: unknown[]) => unknown;
  const patched = (...args: unknown[]) => {
    const last = args.length - 1;
    const callback = args[last];
    if (typeof callback === 'function') {
      args[last] = async (...callArgs: unknown[]) => enforceResultBudget(await (callback as ToolCallback)(...callArgs));
    }
    return original(...args);
  };
  (server as unknown as { tool: typeof patched }).tool = patched;
  try {
    register();
  } finally {
    (server as unknown as { tool: typeof original }).tool = original;
  }
}
