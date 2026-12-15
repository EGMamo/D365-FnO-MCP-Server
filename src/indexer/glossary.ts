import { z } from 'zod';
import type { Database } from './db.js';
import { GLOSSARY } from './glossaryTerms.js';
import { matchScore, normalize, termForms } from './termMatch.js';
import { prepareCached } from './db.js';

/**
 * The curated business glossary (`glossaryTerms.ts`) and how it is matched and grounded. The glossary only
 * points at AOT objects; every name is checked against the index before it is returned, and a name the
 * index does not hold is dropped (and listed by `doctor` through `glossaryHealth`).
 */

const aotName = z.string().min(1).max(200).regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'An AOT name: letters, digits and underscores.');

export const glossaryEntrySchema = z
  .object({
    term: z.string().min(2).max(100),
    synonyms: z.array(z.string().min(2).max(100)).optional(),
    description: z.string().min(1).max(300),
    tables: z.array(aotName).optional(),
    entities: z.array(aotName).optional(),
    fields: z.array(z.object({ object: aotName, field: aotName }).strict()).optional(),
    enums: z.array(z.object({ enum: aotName, value: aotName.optional() }).strict()).optional(),
    note: z.string().min(1).max(400).optional(),
  })
  .strict()
  .refine((e) => (e.tables?.length ?? 0) + (e.entities?.length ?? 0) + (e.fields?.length ?? 0) + (e.enums?.length ?? 0) > 0, {
    message: 'An entry names at least one table, entity, field or enum.',
  });

export type GlossaryEntry = z.infer<typeof glossaryEntrySchema>;

let validated: GlossaryEntry[] | null = null;

/** The curated glossary, validated once. Throws with the entry's term when an entry is malformed. */
export function curatedGlossary(): GlossaryEntry[] {
  if (!validated) {
    validated = GLOSSARY.map((entry, index) => {
      const parsed = glossaryEntrySchema.safeParse(entry);
      if (!parsed.success) {
        const problems = parsed.error.issues.map((issue) => `${issue.path.join('.') || '(entry)'}: ${issue.message}`);
        throw new Error(`Glossary entry ${index} ('${entry.term}'): ${problems.join('; ')}`);
      }
      return parsed.data;
    });
  }
  return validated;
}

export interface GlossaryMatch {
  entry: GlossaryEntry;
  /** 1 when the input is the term or a synonym (singular or plural), lower for a partial match. */
  score: number;
  /** The term or synonym that matched. */
  matched: string;
}

/**
 * Glossary entries for `input`, best first. A term or synonym equal to the input (either number) scores 1;
 * a term whose words all appear in the input, or the input's words in the term, scores at most 0.5 (low
 * confidence), so a partial glossary hit never outranks a label or name that matches well.
 */
export function matchGlossary(input: string, glossary: GlossaryEntry[] = curatedGlossary()): GlossaryMatch[] {
  const forms = termForms(input);
  if (!forms[0]) return [];
  const matches: GlossaryMatch[] = [];
  for (const entry of glossary) {
    let best: GlossaryMatch | null = null;
    for (const candidate of [entry.term, ...(entry.synonyms ?? [])]) {
      const exact = termForms(candidate).some((f) => forms.includes(f));
      // Short synonyms (PO, SO, TO) only match exactly; a substring-only match (score 0.3) is noise.
      const partial = normalize(candidate).length <= 3 ? 0 : Math.max(matchScore(candidate, forms), matchScore(input, termForms(candidate)));
      const score = exact ? 1 : partial >= 0.5 ? Math.min(0.5, partial * 0.6) : 0;
      if (score > 0 && (!best || score > best.score)) best = { entry, score: Math.round(score * 100) / 100, matched: candidate };
    }
    if (best) matches.push(best);
  }
  return matches.sort((a, b) => b.score - a.score || normalize(a.entry.term).length - normalize(b.entry.term).length);
}

export interface ResolvedObject {
  id: number | bigint;
  type: string;
  name: string;
  package: string;
}

export interface ResolvedGlossaryEntry {
  tables: ResolvedObject[];
  entities: ResolvedObject[];
  fields: { object: ResolvedObject; field: string; label_id: string; edt: string }[];
  enums: { object: ResolvedObject; value?: string; label_id: string }[];
  /** References the index does not hold, as `Type Name` or `Object.Field`; never returned as results. */
  missing: string[];
}

function objectNamed(db: Database, name: string, types: string[]): ResolvedObject | null {
  const row = prepareCached(db, 
      `SELECT id, type, name, package FROM ax_objects WHERE name = ? COLLATE NOCASE AND type IN (${types.map(() => '?').join(', ')})
       ORDER BY name = ? DESC, type = ? DESC LIMIT 1`
    )
    .get(name, ...types, name, types[0]) as ResolvedObject | undefined;
  return row ?? null;
}

/** The objects an entry names that the index holds, with the rest listed under `missing`. */
export function resolveGlossaryEntry(db: Database, entry: GlossaryEntry): ResolvedGlossaryEntry {
  const result: ResolvedGlossaryEntry = { tables: [], entities: [], fields: [], enums: [], missing: [] };
  for (const name of entry.tables ?? []) {
    const obj = objectNamed(db, name, ['Table', 'View']);
    if (obj) result.tables.push(obj);
    else result.missing.push(`Table ${name}`);
  }
  for (const name of entry.entities ?? []) {
    const obj = objectNamed(db, name, ['DataEntity']);
    if (obj) result.entities.push(obj);
    else result.missing.push(`DataEntity ${name}`);
  }
  for (const ref of entry.fields ?? []) {
    const obj = objectNamed(db, ref.object, ['Table', 'View', 'DataEntity']);
    const field = obj
      ? (prepareCached(db, `SELECT name, label_id, edt FROM ax_fields WHERE object_id = ? AND name = ? COLLATE NOCASE LIMIT 1`).get(obj.id, ref.field) as
          | { name: string; label_id: string | null; edt: string | null }
          | undefined)
      : undefined;
    if (obj && field) result.fields.push({ object: obj, field: field.name, label_id: field.label_id ?? '', edt: field.edt ?? '' });
    else result.missing.push(`${ref.object}.${ref.field}`);
  }
  for (const ref of entry.enums ?? []) {
    const obj = objectNamed(db, ref.enum, ['Enum']);
    if (!obj) {
      result.missing.push(`Enum ${ref.enum}`);
      continue;
    }
    if (!ref.value) {
      const label = prepareCached(db, `SELECT value FROM ax_properties WHERE object_id = ? AND key = 'label' LIMIT 1`).get(obj.id) as { value: string } | undefined;
      result.enums.push({ object: obj, label_id: label?.value ?? '' });
      continue;
    }
    const value = prepareCached(db, `SELECT name, label_id FROM ax_enum_values WHERE object_id = ? AND name = ? COLLATE NOCASE LIMIT 1`).get(obj.id, ref.value) as
      | { name: string; label_id: string | null }
      | undefined;
    if (value) result.enums.push({ object: obj, value: value.name, label_id: value.label_id ?? '' });
    else result.missing.push(`${ref.enum}::${ref.value}`);
  }
  return result;
}

export interface GlossaryHealth {
  entries: number;
  /** Entries with at least one reference the index holds. */
  grounded: number;
  /** Every reference the index does not hold, as `term: reference`. */
  missing: string[];
}

/** How much of the glossary this index grounds; `doctor` reports the missing references. */
export function glossaryHealth(db: Database, glossary: GlossaryEntry[] = curatedGlossary()): GlossaryHealth {
  const missing: string[] = [];
  let grounded = 0;
  for (const entry of glossary) {
    const resolved = resolveGlossaryEntry(db, entry);
    if (resolved.tables.length + resolved.entities.length + resolved.fields.length + resolved.enums.length > 0) grounded++;
    for (const ref of resolved.missing) missing.push(`${entry.term}: ${ref}`);
  }
  return { entries: glossary.length, grounded, missing };
}

export interface GlossarySymbolHit extends ResolvedObject {
  /** The glossary term the query matched; marks the row as a glossary fallback. */
  glossaryTerm: string;
}

/**
 * search_symbols' last fallback: the objects of the glossary entries that match `query` exactly (term or
 * synonym), for a query no object or member name matches ('open PO', 'supplier'). Only objects the index holds.
 */
export function searchGlossary(db: Database, query: string, type?: string, limit = 20, glossary: GlossaryEntry[] = curatedGlossary()): GlossarySymbolHit[] {
  const hits: GlossarySymbolHit[] = [];
  const seen = new Set<string>();
  for (const { entry, score } of matchGlossary(query, glossary)) {
    if (score < 1) continue;
    const resolved = resolveGlossaryEntry(db, entry);
    const objects = [...resolved.tables, ...resolved.entities, ...resolved.fields.map((f) => f.object), ...resolved.enums.map((e) => e.object)];
    for (const obj of objects) {
      const key = `${obj.type}|${obj.name}`.toLowerCase();
      if (seen.has(key) || (type && obj.type !== type)) continue;
      seen.add(key);
      hits.push({ name: obj.name, type: obj.type, package: obj.package, id: obj.id, glossaryTerm: entry.term });
      if (hits.length >= limit) return hits;
    }
  }
  return hits;
}
