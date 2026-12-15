import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { listSurface } from './helpers/toolSurface.js';

/**
 * The Wave 1 tool-selection benchmark (evals/tool-selection) and the $0 checks on the descriptions it measures.
 * Nothing here calls a model. The files the eval tools read (tools*.json, toolright-prompts.json) are generated
 * from the source and the splits; npm run test:surface:update rewrites them, and this test fails while they are stale.
 */
const EVALS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'evals', 'tool-selection');
const UPDATE = process.env.UPDATE_TOOL_SURFACE === '1';
const SPLITS = ['train', 'validation', 'test'] as const;

/** The confusion families the dataset is stratified by, and the tools each one is about. */
const FAMILIES: Record<string, readonly string[]> = {
  'references-usages-impact': ['find_references', 'find_usages', 'analyze_impact'],
  'discovery-search-vs-list': ['search_symbols', 'list_objects'],
  'typed-details-vs-raw-xml': ['get_table_schema', 'get_enum_values', 'get_edt_details', 'get_data_entity_details', 'get_form_datasources', 'get_element_xml'],
  'code-source-access-bp': ['get_method_source', 'find_field_access', 'check_xpp_best_practices', 'get_bp_findings'],
  labels: ['resolve_label', 'resolve_label_by_language', 'search_labels', 'search_labels_fts', 'find_message_source'],
  entities: ['get_entity_relationships', 'get_data_entity_details', 'check_entity_odata_readiness'],
  security: ['get_security_object', 'find_security_path', 'analyze_sod_conflicts', 'diff_roles'],
  'generators-and-docs': ['create_coc_extension', 'create_class_extension', 'create_table_extension', 'create_sys_operation', 'create_runbase_batch', 'generate_xpp_class', 'search_docs', 'search_symbols'],
};
const ABSTAIN = 'no-tool-abstention';

interface Case {
  description: string;
  vars: { prompt: string; expected_tool: string | null; acceptable_tools: string[] };
  metadata: { id: string; family: string; kind: 'direct' | 'near-miss'; split: (typeof SPLITS)[number] };
}

const readSplit = (split: string): Case[] =>
  fs
    .readFileSync(path.join(EVALS, `${split}.jsonl`), 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Case);

/** Writes `file` in update mode; otherwise checks that the committed copy equals what the source gives now. */
function generated(file: string, content: unknown): void {
  const target = path.join(EVALS, file);
  const text = `${JSON.stringify(content, null, 2)}\n`;
  if (UPDATE) fs.writeFileSync(target, text);
  // A Windows checkout may have turned LF into CRLF; the content is what must match.
  const committed = fs.existsSync(target) ? fs.readFileSync(target, 'utf8').replace(/\r\n/g, '\n') : '';
  expect(committed, `${file} is stale; run npm run test:surface:update`).toBe(text);
}

const asOpenAiTools = (tools: Tool[]) =>
  tools.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description ?? '', parameters: tool.inputSchema } }));

let full: Tool[];
let core: Tool[];
const cases = Object.fromEntries(SPLITS.map((split) => [split, readSplit(split)])) as Record<(typeof SPLITS)[number], Case[]>;
const all = SPLITS.flatMap((split) => cases[split]);

beforeAll(async () => {
  full = await listSurface({ profile: 'full' });
  core = await listSurface({ profile: 'core' });
});

describe('tool-selection benchmark dataset', () => {
  it('names only tools that exist, and gives every case a unique id and the split it is filed under', () => {
    const names = new Set(full.map((tool) => tool.name));
    const unknown = all.flatMap((c) => [c.vars.expected_tool, ...c.vars.acceptable_tools]).filter((name) => name !== null && !names.has(name));
    expect(unknown).toEqual([]);
    expect(new Set(all.map((c) => c.metadata.id)).size).toBe(all.length);
    for (const split of SPLITS) expect(cases[split].every((c) => c.metadata.split === split)).toBe(true);
  });

  it('keeps the held-out splits free of prompts seen in training', () => {
    const normalize = (text: string) => text.toLowerCase().replace(/\W+/g, ' ').trim();
    const train = new Set(cases.train.map((c) => normalize(c.vars.prompt)));
    const leaked = [...cases.validation, ...cases.test].filter((c) => train.has(normalize(c.vars.prompt))).map((c) => c.metadata.id);
    expect(leaked).toEqual([]);
    expect(new Set(all.map((c) => normalize(c.vars.prompt))).size).toBe(all.length);
  });

  it('stratifies every confusion family and the abstention cases across all three splits', () => {
    for (const family of [...Object.keys(FAMILIES), ABSTAIN]) {
      for (const split of SPLITS) {
        const count = cases[split].filter((c) => c.metadata.family === family).length;
        expect(count, `${family} in ${split}`).toBeGreaterThanOrEqual(3);
      }
    }
    expect(all.filter((c) => c.metadata.family === ABSTAIN).every((c) => c.vars.expected_tool === null)).toBe(true);
    expect(all.filter((c) => c.metadata.family !== ABSTAIN).every((c) => c.vars.expected_tool !== null)).toBe(true);
  });

  it('includes near-miss prompts in every family', () => {
    for (const family of [...Object.keys(FAMILIES), ABSTAIN]) {
      expect(all.some((c) => c.metadata.family === family && c.metadata.kind === 'near-miss'), family).toBe(true);
    }
  });

  it('ships the tool lists and the toolright prompt file the eval tools read, current with the source', () => {
    generated('tools.json', full);
    generated('tools.openai.json', asOpenAiTools(full));
    generated('tools.core.openai.json', asOpenAiTools(core));
    // toolright needs an expected tool on every prompt, so the abstention cases stay in the promptfoo splits only.
    generated('toolright-prompts.json', {
      version: 1,
      toolNames: full.map((tool) => tool.name),
      prompts: all
        .filter((c) => c.vars.expected_tool !== null)
        .map((c) => ({
          id: c.metadata.id,
          text: c.vars.prompt,
          expected: c.vars.expected_tool,
          kind: c.metadata.kind,
          split: c.metadata.split === 'validation' ? 'validate' : c.metadata.split,
        })),
    });
  });
});

describe('tool description checks (no model)', () => {
  const words = (text: string) => new Set(text.toLowerCase().match(/[a-z_]{3,}/g) ?? []);
  const STOP = new Set(['the', 'and', 'for', 'with', 'use', 'its', 'one', 'from', 'that', 'this', 'are', 'not', 'when', 'each', 'all', 'any', 'only', 'what']);

  it('uses no superlatives or marketing words', () => {
    const vague = /\b(best(?![- ]practice)|powerful|comprehensive|ultimate|seamless(ly)?|robust|cutting-edge|state-of-the-art|blazing)\b/i;
    expect(full.filter((tool) => vague.test(tool.description ?? '')).map((tool) => tool.name)).toEqual([]);
  });

  it('has every tool of a confusion family name a sibling it should be told apart from', () => {
    const missing: string[] = [];
    for (const [family, tools] of Object.entries(FAMILIES)) {
      for (const name of tools) {
        // A tool in two families may name a sibling from either.
        const siblings = Object.values(FAMILIES).filter((members) => members.includes(name)).flat();
        const description = full.find((tool) => tool.name === name)?.description ?? '';
        if (!siblings.some((other) => other !== name && description.includes(other))) missing.push(`${family}: ${name}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('tells apart every pair of tools whose descriptions overlap heavily', () => {
    const vocab = new Map(full.map((tool) => [tool.name, new Set([...words(tool.description ?? '')].filter((word) => !STOP.has(word)))]));
    const unresolved: string[] = [];
    for (let i = 0; i < full.length; i++) {
      for (let j = i + 1; j < full.length; j++) {
        const [a, b] = [full[i], full[j]];
        const [wa, wb] = [vocab.get(a.name)!, vocab.get(b.name)!];
        const shared = [...wa].filter((word) => wb.has(word)).length;
        const jaccard = shared / (wa.size + wb.size - shared || 1);
        const crossReferenced = (a.description ?? '').includes(b.name) || (b.description ?? '').includes(a.name);
        if (jaccard >= 0.45 && !crossReferenced) unresolved.push(`${a.name} ~ ${b.name} (${jaccard.toFixed(2)})`);
      }
    }
    expect(unresolved).toEqual([]);
  });
});
