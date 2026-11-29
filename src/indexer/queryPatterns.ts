import type { QueryPattern } from '../knowledge/queryPatterns.js';
import type { Database } from './db.js';
import { getObjectHeader, suggestObjectNames } from './db.js';
import { curatedGlossary, matchGlossary, type GlossaryEntry } from './glossary.js';
import { findEntity } from './semantic.js';
import { matchScore, termForms } from './termMatch.js';

/**
 * get_query_patterns: the curated recipes that apply to an entity or a business term. Recipes are
 * hand-written; the objects they name are checked against the index and each is reported with `inIndex`,
 * so a caller never takes a recipe's name on trust.
 */

export interface PatternListing {
  slug: string;
  title: string;
  summary: string;
  channels: string[];
  entities: string[];
  tables: string[];
  terms: string[];
}

export interface PatternObject {
  type: 'DataEntity' | 'Table';
  name: string;
  inIndex: boolean;
}

export interface MatchedPattern extends PatternListing {
  score: number;
  /** Why the recipe applies: entity, root-table, term or glossary. */
  matchedBy: string[];
  objects: PatternObject[];
  /** The recipe, markdown. */
  body: string;
}

export interface QueryPatternsResult {
  entity?: string;
  term?: string;
  patterns: MatchedPattern[];
  /** General rules (paging, cross-company, enum literals) that apply to every entity; read one with `slug`. */
  seeAlso: PatternListing[];
  notes: string[];
}

export interface QueryPatternOptions {
  entity?: string;
  term?: string;
  slug?: string;
  limit?: number;
  glossary?: GlossaryEntry[];
}

const listing = (p: QueryPattern): PatternListing => ({
  slug: p.slug,
  title: p.title,
  summary: p.summary,
  channels: p.header.channels,
  entities: p.header.entities ?? [],
  tables: p.header.tables ?? [],
  terms: p.header.terms ?? [],
});

const lower = (values: string[] | undefined) => new Set((values ?? []).map((v) => v.toLowerCase()));

function groundedObjects(db: Database, p: QueryPattern): PatternObject[] {
  return [
    ...(p.header.entities ?? []).map((name) => ({ type: 'DataEntity' as const, name, inIndex: getObjectHeader(db, name, 'DataEntity') !== null })),
    ...(p.header.tables ?? []).map((name) => ({ type: 'Table' as const, name, inIndex: getObjectHeader(db, name, 'Table') !== null })),
  ];
}

/** The recipes for an entity, a term or a slug; with none of them, the list of every recipe without bodies. */
export function getQueryPatterns(db: Database, patterns: QueryPattern[], options: QueryPatternOptions): QueryPatternsResult | { error: string } {
  const limit = Math.min(Math.max(options.limit ?? 5, 1), 50);
  const notes: string[] = [];
  const general = patterns.filter((p) => p.general);
  const specific = patterns.filter((p) => !p.general);
  if (patterns.length === 0) notes.push('No query patterns are installed with this server.');

  const scored = new Map<string, { pattern: QueryPattern; score: number; matchedBy: Set<string> }>();
  const hit = (pattern: QueryPattern, score: number, reason: string) => {
    const seen = scored.get(pattern.slug) ?? { pattern, score: 0, matchedBy: new Set<string>() };
    seen.score = Math.max(seen.score, score);
    seen.matchedBy.add(reason);
    scored.set(pattern.slug, seen);
  };

  if (options.slug) {
    const pattern = patterns.find((p) => p.slug.toLowerCase() === options.slug!.toLowerCase());
    if (!pattern) return { error: `No query pattern '${options.slug}'. Available: ${patterns.map((p) => p.slug).join(', ')}.` };
    hit(pattern, 1, 'slug');
  }

  const matchEntity = (name: string, reason: string) => {
    const entity = findEntity(db, name);
    if (!entity) return false;
    for (const p of specific) {
      if (lower(p.header.entities).has(entity.name.toLowerCase())) hit(p, 1, reason);
      else if (entity.rootTable && lower(p.header.tables).has(entity.rootTable.toLowerCase())) hit(p, 0.8, 'root-table');
    }
    return true;
  };

  if (options.entity && !matchEntity(options.entity, 'entity')) {
    const suggestions = suggestObjectNames(db, options.entity, 'DataEntity');
    return {
      error: `DataEntity '${options.entity}' was not found in the index (AOT, public entity or collection name).${
        suggestions.length ? ` Did you mean: ${suggestions.join(', ')}?` : ''
      }`,
    };
  }

  if (options.term) {
    const forms = termForms(options.term);
    for (const p of specific) {
      for (const term of p.header.terms ?? []) {
        const exact = termForms(term).some((f) => forms.includes(f));
        const partial = Math.max(matchScore(term, forms), matchScore(options.term, termForms(term)));
        if (exact) hit(p, 1, 'term');
        else if (partial >= 0.5) hit(p, partial * 0.6, 'term');
      }
    }
    // A glossary entry for the term ('supplier' -> vendor) leads to the recipes over its tables and entities.
    for (const { entry, score } of matchGlossary(options.term, options.glossary ?? curatedGlossary())) {
      if (score < 1) continue;
      const entities = lower(entry.entities);
      const tables = lower(entry.tables);
      for (const p of specific) {
        const covers = (p.header.entities ?? []).some((e) => entities.has(e.toLowerCase())) || (p.header.tables ?? []).some((t) => tables.has(t.toLowerCase()));
        if (covers) hit(p, 0.9, 'glossary');
      }
    }
    // The term may itself be an entity name.
    matchEntity(options.term, 'entity');
  }

  if (!options.entity && !options.term && !options.slug) {
    return { patterns: [], seeAlso: patterns.map(listing), notes: [...notes, 'Pass entity, term or slug to get recipes; this is the list of all of them.'] };
  }

  const matched = [...scored.values()]
    .sort((a, b) => b.score - a.score || a.pattern.slug.localeCompare(b.pattern.slug))
    .slice(0, limit)
    .map(({ pattern, score, matchedBy }) => ({
      ...listing(pattern),
      score: Math.round(score * 100) / 100,
      matchedBy: [...matchedBy],
      objects: groundedObjects(db, pattern),
      body: pattern.body,
    }));

  for (const p of matched) {
    const missing = p.objects.filter((o) => !o.inIndex).map((o) => `${o.type} ${o.name}`);
    if (missing.length) notes.push(`${p.slug}: not in this index, so do not use these names without checking: ${missing.join(', ')}.`);
  }
  if (matched.length === 0) {
    notes.push('No curated recipe covers this. Use the general rules under seeAlso with get_data_entity_details and get_entity_relationships for field and navigation names.');
  }
  notes.push('Recipes are worked examples: confirm field names with get_data_entity_details before generating code.');

  return {
    ...(options.entity ? { entity: options.entity } : {}),
    ...(options.term ? { term: options.term } : {}),
    patterns: matched,
    seeAlso: general.filter((g) => !scored.has(g.slug)).map(listing),
    notes,
  };
}
