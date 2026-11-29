import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

/**
 * Curated query patterns: short, reviewed recipes for reading an entity or a business concept (OData
 * $filter/$select/$expand, keys, cross-company, enum literals, and the X++ select that does the same).
 * Each recipe is a markdown file in `d365-fno-assistant-knowledge/query-patterns/` with a YAML header that
 * says which entities, tables and terms it covers. The format mirrors the knowledge topics (`topics.ts`).
 */

const aotName = z.string().min(1).max(200).regex(/^[A-Za-z_][A-Za-z0-9_]*$/);

const patternHeaderSchema = z
  .object({
    entities: z.array(aotName).optional().describe('Data entities the recipe is about (AOT names).'),
    tables: z.array(aotName).optional().describe('Tables the recipe reads or that back its entities.'),
    terms: z.array(z.string().min(2).max(100)).optional().describe('Business terms the recipe answers.'),
    channels: z.array(z.enum(['odata', 'xpp'])).min(1).describe('Where the recipe runs: OData calls, X++ code, or both.'),
  })
  .strict();

export type QueryPatternHeader = z.infer<typeof patternHeaderSchema>;

export interface QueryPattern {
  slug: string;
  title: string;
  header: QueryPatternHeader;
  /** Markdown without the header. */
  body: string;
  summary: string;
  /** A pattern with no entities, tables or terms applies to every entity (general OData rules). */
  general: boolean;
}

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

/** Parses one pattern file. Throws when the header is missing or invalid. */
export function parseQueryPattern(slug: string, content: string): QueryPattern {
  const match = FRONT_MATTER.exec(content);
  if (!match) throw new Error('A query pattern needs a YAML header (channels at least).');
  const parsed = patternHeaderSchema.safeParse(parseYaml(match[1]) ?? {});
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `${issue.path.join('.') || '(header)'}: ${issue.message}`);
    throw new Error(`Invalid query pattern header: ${problems.join('; ')}`);
  }
  const body = content.slice(match[0].length);
  const prose = body.replace(/```[\s\S]*?```/g, '');
  const title = /^#\s+(.+)$/m.exec(prose)?.[1].trim() ?? slug;
  const summary =
    prose
      .replace(/^#\s+.+$/m, '')
      .split(/\n\s*\n/)
      .map((block) => block.replace(/^>\s?/gm, '').replace(/\s+/g, ' ').trim())
      .find((block) => block.length > 0) ?? '';
  const header = parsed.data;
  const general = !header.entities?.length && !header.tables?.length && !header.terms?.length;
  return { slug, title, header, body, summary: summary.slice(0, 400), general };
}

/** The query-patterns folder next to the knowledge resources folder, or null. */
export function findQueryPatternsDir(knowledgeResourcesDir: string | null): string | null {
  if (!knowledgeResourcesDir) return null;
  const dir = path.join(path.dirname(knowledgeResourcesDir), 'query-patterns');
  return fs.existsSync(dir) && fs.statSync(dir).isDirectory() ? dir : null;
}

/** Every pattern in `dir`, sorted by file name. Invalid files throw with their name. */
export function loadQueryPatterns(dir: string | null): QueryPattern[] {
  if (!dir || !fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((file) => file.endsWith('.md'))
    .sort()
    .map((file) => {
      try {
        return parseQueryPattern(file.slice(0, -3), fs.readFileSync(path.join(dir, file), 'utf8'));
      } catch (err) {
        throw new Error(`${file}: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
}
