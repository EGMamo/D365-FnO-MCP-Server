import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Database } from '../indexer/db.js';
import { getQueryPatterns } from '../indexer/queryPatterns.js';
import type { QueryPattern } from '../knowledge/queryPatterns.js';
import { READ_ONLY_TOOL } from './annotations.js';
import { jsonText } from './result.js';

const text = (value: unknown, isError = false) => ({
  content: [{ type: 'text' as const, text: typeof value === 'string' ? value : jsonText(value) }],
  ...(isError ? { isError: true } : {}),
});

/**
 * get_query_patterns: curated recipes shipped with the server (d365-fno-assistant-knowledge/query-patterns).
 * Registered by the server only: the hybrid gateway forwards it, since the developer package carries no recipes.
 */
export function registerQueryPatternTools(server: McpServer, db: Database, patterns: QueryPattern[]): void {
  server.registerTool(
    'get_query_patterns',
    {
      description: 'Curated, reviewed recipes for reading a data entity or business concept: the OData $filter/$select/$expand, key, cross-company and enum-literal syntax, and the X++ select that does the same, with pitfalls. Pass entity (AOT, public or collection name), term (e.g. "open sales order") or slug; with none, lists every recipe. Each recipe lists the objects it names with inIndex, and general rules come under seeAlso. Recipes are worked examples, not schema: confirm field names with get_data_entity_details',
      inputSchema: z.object({
        entity: z.string().min(1).max(200).optional(),
        term: z.string().min(2).max(100).optional(),
        slug: z.string().min(1).max(100).optional().describe('A recipe by its slug, e.g. one listed under seeAlso.'),
        limit: z.number().int().min(1).max(50).default(5),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ entity, term, slug, limit }) => {
      const result = getQueryPatterns(db, patterns, { entity, term, slug, limit });
      return 'error' in result ? text(result.error, true) : text(result);
    }
  );
}
