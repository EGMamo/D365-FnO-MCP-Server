import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Database } from '../indexer/db.js';
import { z } from 'zod';
import { likeContains, resolveLabel, resolveLabelByLanguage, searchLabelsFts } from '../indexer/db.js';
import { READ_ONLY_TOOL } from './annotations.js';
import { findMessageSource } from '../indexer/messageSource.js';

export function registerLabelsTools(server: McpServer, db: Database) {
  server.tool(
    'resolve_label',
    'Resolve a label ID to its value',
    { labelId: z.string() },
    READ_ONLY_TOOL,
    async ({ labelId }) => {
      const label = resolveLabel(db, labelId);

      if (!label) {
        return { content: [{ type: 'text', text: "Label not found" }] };
      }
      
      return { content: [{ type: 'text', text: label.value }] };
    }
  );

  server.tool(
    'search_labels',
    'Substring search over label values (matches inside words), optionally scoped to one language. This scans every label row, which is seconds on very large label sets; prefer search_labels_fts for whole-word queries.',
    { query: z.string(), language: z.string().optional(), limit: z.number().int().min(1).max(500).default(20) },
    READ_ONLY_TOOL,
    async ({ query, language, limit }) => {
      let sql = `SELECT label_id, language, value FROM ax_labels WHERE value LIKE ? ESCAPE '\\'`;
      const params: (string | number)[] = [likeContains(query)];
      if (language) {
        sql += ` AND language = ? COLLATE NOCASE`;
        params.push(language);
      }
      sql += ` LIMIT ?`;
      params.push(limit);
      const labels = db.prepare(sql).all(...params);
      return { content: [{ type: 'text', text: JSON.stringify(labels) }] };
    }
  );

  server.tool(
    'resolve_label_by_language',
    'Resolve a label ID to its value in a specific language',
    { labelId: z.string(), language: z.string().default('en-US') },
    READ_ONLY_TOOL,
    async ({ labelId, language }) => {
      const label = resolveLabelByLanguage(db, labelId, language);
      if (!label) {
        return { content: [{ type: 'text', text: 'not found' }] };
      }
      return { content: [{ type: 'text', text: label.value }] };
    }
  );

  server.tool(
    'search_labels_fts',
    'Full-text search across label values, optionally scoped to one language',
    { query: z.string(), language: z.string().optional(), limit: z.number().int().min(1).max(500).default(20) },
    READ_ONLY_TOOL,
    async ({ query, language, limit }) => {
      const labels = searchLabelsFts(db, query, language, limit);
      return { content: [{ type: 'text', text: JSON.stringify(labels) }] };
    }
  );

  server.tool(
    'find_message_source',
    'Trace a runtime message (infolog line, error dialog text) to the labels that produce it and the code that uses them. ' +
      'Paste the message as shown, with its filled-in values: %1..%9 in a label match any text. Each match says how well it fits ' +
      '(exact, contained in a longer message, or partial word overlap), what each placeholder stood for, and where the label is ' +
      'used: methods that reference it (@File:Id or @SYS123) and fields, enum values or objects labelled with it.',
    {
      text: z.string().min(3).max(2000).describe('The message text, as the user saw it.'),
      language: z.string().max(20).optional().describe('Label language to search, e.g. en-US or de. Default: all languages.'),
      limit: z.number().int().min(1).max(50).default(5).describe('Labels to return.'),
      usageLimit: z.number().int().min(1).max(200).default(20).describe('Usages listed per label.'),
    },
    READ_ONLY_TOOL,
    async ({ text, language, limit, usageLimit }) => ({
      content: [{ type: 'text', text: JSON.stringify(findMessageSource(db, { text, language, limit, usageLimit })) }],
    })
  );
}
