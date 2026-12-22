import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Database } from '../indexer/db.js';
import { findInClient } from '../indexer/navigation.js';
import { READ_ONLY_TOOL } from './annotations.js';
import { jsonText } from './result.js';

export function registerNavigationTools(server: McpServer, db: Database) {
  server.registerTool(
    'find_in_client',
    {
      description:
        'Where something is in the D365 client: menu paths (Module > Submenu > Entry) to a form, report, class or menu item, ' +
        'the forms, tabs and groups that show a table field, and the buttons that open a form; by AOT name or text on screen, ' +
        'custom extensions included. For which roles can open it use find_security_path.',
      inputSchema: z.object({
        query: z.string().trim().min(1).max(200).describe('AOT name (VendTable), field (VendTable.PaymTermId) or text on screen (Terms of payment).'),
        language: z.string().optional().describe('Label language, default en-US.'),
        maxResults: z.number().int().min(1).max(200).default(25).describe('Cap on matches, and on paths or forms per match.'),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ query, language, maxResults }) => ({
      content: [{ type: 'text' as const, text: jsonText(findInClient(db, query, { language, maxResults })) }],
    })
  );
}
