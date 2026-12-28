import type { Database } from '../indexer/db.js';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { warmEntityLookups } from '../indexer/semantic.js';
import { warmNameChecks } from '../tools/verifyNames.js';

/** A name no index holds: the calls below then read what their tools keep per connection and answer "not found". */
const NO_SUCH_NAME = 'ZzWarmUpNoSuchName';

type Call = (args: unknown) => CallToolResult | Promise<CallToolResult>;

/**
 * What the heavy tool worker reads before its first real call (WARM_UP_REQUEST in heavyLane.ts). Each tool below keeps
 * something per connection that takes seconds to read on a small plan, and without this the first caller of each
 * waited for it: 5 to 12 s for find_in_client and 8 s for an unknown entity on the hosted plan (2026-12-28).
 * Returns the milliseconds each step took; a step that fails is reported and the rest still run.
 */
export async function warmHeavyTools(db: Database, tools: ReadonlyMap<string, Call>): Promise<Record<string, number | string>> {
  const steps: [string, () => unknown][] = [
    // The menu tree and its label texts.
    ['find_in_client', () => tools.get('find_in_client')?.({ query: NO_SUCH_NAME, maxResults: 1 })],
    // The name index of the close-name search, which an unknown entity name builds.
    ['get_entity_relationships', () => tools.get('get_entity_relationships')?.({ entity: NO_SUCH_NAME, depth: 1, includeIncoming: false, limit: 1, language: 'en-US' })],
    ['entities', () => warmEntityLookups(db)],
    // Every role with its duties, and the duties the presets match.
    ['analyze_sod_conflicts', () => tools.get('analyze_sod_conflicts')?.({ presets: ['all'], maxConflicts: 1 })],
    ['verify_xpp_names', () => (tools.has('verify_xpp_names') ? warmNameChecks(db) : undefined)],
  ];
  const took: Record<string, number | string> = {};
  for (const [name, run] of steps) {
    const startedAt = Date.now();
    try {
      await run();
      took[name] = Date.now() - startedAt;
    } catch (error) {
      took[name] = error instanceof Error ? error.message : String(error);
    }
  }
  return took;
}
