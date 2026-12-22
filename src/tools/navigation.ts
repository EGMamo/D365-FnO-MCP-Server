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
        'Where something is in the D365 client: the menu paths (Module > Submenu > Entry) to a form, report, class, menu item or menu, ' +
        'by AOT name or by the text on screen, including entries custom menu extensions add. For which roles can open it use find_security_path.',
      inputSchema: z.object({
        query: z.string().trim().min(1).max(200).describe('AOT name (VendTable) or menu text (All vendors).'),
        language: z.string().optional().describe('Label language, default en-US.'),
        maxResults: z.number().int().min(1).max(200).default(25).describe('Cap on matches, and on paths per match.'),
      }),
      annotations: READ_ONLY_TOOL,
    },
    async ({ query, language, maxResults }) => ({
      content: [{ type: 'text' as const, text: jsonText(findInClient(db, query, { language, maxResults })) }],
    })
  );
}
