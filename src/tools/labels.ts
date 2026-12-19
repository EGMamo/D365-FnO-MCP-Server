import { McpServer } from '@modelcontextprotocol/server';
import type { Database } from '../indexer/db.js';
import { z } from 'zod';
import { resolveLabel, resolveLabelByLanguage, searchLabelsFts } from '../indexer/db.js';
import { searchLabelsSubstring } from '../indexer/trigram.js';
import { READ_ONLY_TOOL } from './annotations.js';
import { findMessageSource } from '../indexer/messageSource.js';
import { jsonText } from './result.js';

export function registerLabelsTools(server: McpServer, db: Database) {
  server.registerTool(
    'resolve_label',
    {
      description: 'Text of one label ID (@SYS12345, @File:Id, with or without @), en-US preferred. Use it when you have the ID. For another language use resolve_label_by_language; to find an ID from text use search_labels_fts.',
      inputSchema: z.object({ labelId: z.string() }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ labelId }) => {
      const label = resolveLabel(db, labelId);

      if (!label) {
        return { content: [{ type: 'text', text: "Label not found" }] };
      }
      
      return { content: [{ type: 'text', text: label.value }] };
    }
  );

  server.registerTool(
    'search_labels',
    {
      description: 'Substring search in label text (inside words), optionally one language. Indexed for D365_INDEX_SEARCH_LANGUAGES (default en-US); other languages and older bundles scan all rows. Whole words: search_labels_fts; a runtime message: find_message_source.',
      inputSchema: z.object({ query: z.string(), language: z.string().optional(), limit: z.number().int().min(1).max(500).default(20) }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ query, language, limit }) => {
      // The trigram index answers what it covers; the rest is the LIKE scan this tool always ran (src/indexer/trigram.ts).
      const labels = searchLabelsSubstring(db, query, language, limit);
      return { content: [{ type: 'text', text: jsonText(labels) }] };
    }
  );

  server.registerTool(
    'resolve_label_by_language',
    {
      description: 'Text of one label ID in one language (default en-US); says not found when that language lacks it. For the default text use resolve_label; to find an ID from text use search_labels_fts.',
      inputSchema: z.object({ labelId: z.string(), language: z.string().default('en-US') }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ labelId, language }) => {
      const label = resolveLabelByLanguage(db, labelId, language);
      if (!label) {
        return { content: [{ type: 'text', text: 'not found' }] };
      }
      return { content: [{ type: 'text', text: label.value }] };
    }
  );

  server.registerTool(
    'search_labels_fts',
    {
      description: 'Whole-word full-text search over label text, optionally in one language; returns label IDs with text. Use it to find the label of a caption or word. Inside words: search_labels; a pasted runtime message: find_message_source; a known ID: resolve_label.',
      inputSchema: z.object({ query: z.string(), language: z.string().optional(), limit: z.number().int().min(1).max(500).default(20) }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ query, language, limit }) => {
      const labels = searchLabelsFts(db, query, language, limit);
      return { content: [{ type: 'text', text: jsonText(labels) }] };
    }
  );

  server.registerTool(
    'find_message_source',
    {
      description: 'Trace a runtime message (infolog line, error dialog text) to the labels that produce it and the code that uses them. ' +
        'Paste the message as shown, with its filled-in values: %1..%9 in a label match any text. Each match says how well it fits ' +
        '(exact, contained in a longer message, or partial word overlap), what each placeholder stood for, and where the label is ' +
        'used: methods that reference it (@File:Id or @SYS123) and fields, enum values or objects labelled with it. For a known label ID use resolve_label.',
      inputSchema: z.object({
        text: z.string().min(3).max(2000).describe('The message text, as the user saw it.'),
        language: z.string().max(20).optional().describe('Label language to search, e.g. en-US or de. Default: all languages.'),
        limit: z.number().int().min(1).max(50).default(5).describe('Labels to return.'),
        usageLimit: z.number().int().min(1).max(200).default(20).describe('Usages listed per label.'),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ text, language, limit, usageLimit }) => ({
      content: [{ type: 'text', text: jsonText(findMessageSource(db, { text, language, limit, usageLimit })) }],
    })
  );
}
