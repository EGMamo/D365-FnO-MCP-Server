import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';
import { VERSION } from '../version.js';
import type { LocalTools, UpstreamPort } from './types.js';

/**
 * The standard index on this machine (the standard local index that index-standard builds, or a copied hosted
 * bundle) in the place of the hosted server. The merge strategies and owner routing then combine it with the custom
 * index exactly as they combine the hosted answers, so a lookup of a standard object works without a hosted server.
 * Nothing leaves the machine, so none of the privacy checks of the hosted leg apply.
 */
export function standardPort(tools: LocalTools): UpstreamPort {
  return {
    configured: true,
    isAvailable: () => true,
    listTools: () =>
      Promise.resolve(tools.definitions().map((definition): Tool => ({ name: definition.name, description: definition.description, inputSchema: definition.inputSchema }))),
    callTool: (name, args) => tools.call(name, args),
    serverVersion: VERSION,
  };
}

/** Renames the hosted tags of a merged payload: rows from the standard index on this machine say `standard`. */
function relabel(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(relabel);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === 'source' && entry === 'hosted') out.source = 'standard';
    else if (key === 'shadowedHosted') out.shadowedStandard = entry;
    else out[key] = relabel(entry);
  }
  return out;
}

/**
 * The first text item of a merged result is its JSON payload; its `source: "hosted"` and `shadowedHosted` tags
 * become `source: "standard"` and `shadowedStandard`. Other items (warnings, hints) and non-JSON text are kept as they are.
 */
export function relabelStandardRows(result: CallToolResult): CallToolResult {
  const index = result.content.findIndex((item) => item.type === 'text');
  if (index < 0) return result;
  const item = result.content[index] as { type: 'text'; text: string };
  let parsed: unknown;
  try {
    parsed = JSON.parse(item.text);
  } catch {
    return result;
  }
  const pretty = /^\{\n|^\[\n/.test(item.text);
  const text = JSON.stringify(relabel(parsed), null, pretty ? 2 : undefined);
  const content = [...result.content];
  content[index] = { ...item, text };
  return { ...result, content };
}
