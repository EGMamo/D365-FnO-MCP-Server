import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Database } from '../indexer/db.js';
import { findEntitiesForTable } from '../indexer/entityTables.js';
import { getEntityRelationships, resolveBusinessTerm } from '../indexer/semantic.js';
import { READ_ONLY_TOOL } from './annotations.js';
import { jsonText } from './result.js';

const text = (value: unknown, isError = false) => ({
  content: [{ type: 'text' as const, text: typeof value === 'string' ? value : jsonText(value) }],
  ...(isError ? { isError: true } : {}),
});

/** The semantic layer: entity relationships, the entities over a table and business-term resolution, all derived from the index. */
export function registerSemanticTools(server: McpServer, db: Database): void {
  server.registerTool(
    'get_entity_relationships',
    {
      description: 'Neighbours of a data entity, with the kind of link (header-lines, lines-header, lookup, extends...), cardinality and join fields. Combines relations declared on the entity (OData navigation), relations declared on its root table and table extensions (mapped to the entities over the related table), table inheritance, and how its own data sources join. Accepts the AOT, public entity or collection name. For the entity fields use get_data_entity_details; for OData exposure check_entity_odata_readiness.',
      inputSchema: z.object({
        entity: z.string().min(1).max(200),
        depth: z.number().int().min(1).max(3).default(1).describe('Hops to follow from the entity. Default 1.'),
        includeIncoming: z
          .boolean()
          .default(false)
          .describe('Also list lookups from other tables to this one (can be many). Incoming compositions (lines) are always listed.'),
        limit: z.number().int().min(1).max(500).default(50),
        language: z.string().max(20).default('en-US').describe('Language of the label texts returned.'),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ entity, depth, includeIncoming, limit, language }) => {
      const result = getEntityRelationships(db, entity, { depth, includeIncoming, limit, language });
      return 'error' in result ? text(result.error, true) : text(result);
    }
  );

  server.registerTool(
    'find_entities_for_table',
    {
      description: 'Which data entities load or read a table: the ones that write it (canWrite) first, then the ones that only read it, obsolete ones last, with public and staging names and custom entity extensions. With field, only the entities that map that table field, and under which name. For what is in one entity use get_data_entity_details.',
      inputSchema: z.object({
        table: z.string().trim().min(1).max(200).describe('AOT table name, e.g. CustTable.'),
        field: z.string().trim().min(1).max(200).optional().describe('Table field, e.g. CreditMax.'),
        limit: z.number().int().min(1).max(200).default(25),
        language: z.string().max(20).default('en-US').describe('Language of the label texts returned.'),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ table, field, limit, language }) => {
      const result = findEntitiesForTable(db, table, { field, limit, language });
      return 'error' in result ? text(result.error) : text(result);
    }
  );

  server.registerTool(
    'resolve_business_term',
    {
      description: "Map a plain business term ('customer', 'sales order', 'on-hand') to the data entities, tables, fields and enums it most likely means, ranked, with the reason for each match (label, name, public name, backing table) and a confidence. Matches labels in one language and object names; nothing is guessed",
      inputSchema: z.object({
        term: z.string().min(2).max(100),
        language: z.string().max(20).default('en-US'),
        limit: z.number().int().min(1).max(100).default(10).describe('Results per section.'),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ term, language, limit }) => text(resolveBusinessTerm(db, term, { language, limit }))
  );
}
