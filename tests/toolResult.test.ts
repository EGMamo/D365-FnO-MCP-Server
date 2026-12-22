/**
 * A7: tool results are serialized once (compact by default, D365_PRETTY_JSON=1 indents), the knowledge filter reads
 * the value back instead of parsing it, and every result is capped at D365_MAX_RESULT_BYTES with valid JSON and
 * truncation metadata.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import { KnowledgeFilter } from '../src/knowledge/filter.js';
import { resetRuntimeTuning } from '../src/runtimeTuning.js';
import { enforceResultBudget, jsonText, registerWithResultBudget, takeJsonPayload } from '../src/tools/result.js';

/** A tool result as the tools build it. */
const jsonResult = (value: unknown) => ({ content: [{ type: 'text' as const, text: jsonText(value) }] });

const texts = (result: CallToolResult) => result.content.map((item) => (item.type === 'text' ? item.text : ''));
const size = (result: CallToolResult) => texts(result).reduce((sum, text) => sum + Buffer.byteLength(text), 0);

afterEach(() => {
  delete process.env.D365_PRETTY_JSON;
  resetRuntimeTuning();
});

describe('jsonText', () => {
  it('writes compact JSON by default and indents with D365_PRETTY_JSON=1', () => {
    expect(jsonText({ a: [1, 2] })).toBe('{"a":[1,2]}');
    process.env.D365_PRETTY_JSON = '1';
    resetRuntimeTuning();
    expect(jsonText({ a: [1] })).toBe('{\n  "a": [\n    1\n  ]\n}');
  });

  it('hands the serialized value back once, and nothing for text it did not write', () => {
    const value = { rows: [{ name: 'CustTable' }] };
    const text = jsonText(value);
    expect(takeJsonPayload(text)).toBe(value);
    expect(takeJsonPayload(text)).toBeUndefined();
    expect(takeJsonPayload('{"rows":[]}')).toBeUndefined();
  });
});

describe('knowledge filter on a jsonText result', () => {
  let kbDir: string;
  beforeAll(() => {
    kbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-kb-result-'));
    fs.writeFileSync(
      path.join(kbDir, '01-mirrors.md'),
      "---\nappliesTo:\n  tools: [search_symbols]\nfilter:\n  exclude: [{ field: file_path, pattern: '*XppMetadata*' }]\nnote: Mirrors.\n---\n# M\n"
    );
  });
  afterAll(() => fs.rmSync(kbDir, { recursive: true, force: true }));

  it('filters without parsing the text the tool just serialized', async () => {
    const filter = await KnowledgeFilter.create(kbDir);
    const result = jsonResult([
      { name: 'SalesTable', type: 'Table', file_path: '/pkg/Model/AxTable/SalesTable.xml' },
      { name: 'SalesTable', type: 'Table', file_path: '/pkg/XppMetadata/SalesTable.xml' },
    ]);
    const primary = texts(result)[0];
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const filtered = await filter.apply('search_symbols', { query: 'Sales' }, result);
      expect(parse.mock.calls.filter(([text]) => text === primary)).toEqual([]);
      expect(texts(filtered)[0]).toBe('[{"name":"SalesTable","type":"Table","file_path":"/pkg/Model/AxTable/SalesTable.xml"}]');
    } finally {
      parse.mockRestore();
    }
  });
});

describe('enforceResultBudget', () => {
  const LIMIT = 8 * 1024;

  it('returns a result within the limit unchanged', () => {
    const result = jsonResult({ ok: true });
    expect(enforceResultBudget(result, LIMIT)).toBe(result);
  });

  it('drops list items from the end, keeps valid JSON and says what was cut', () => {
    const rows = Array.from({ length: 2000 }, (_, i) => ({ name: `Table${i}`, package: 'ApplicationSuite' }));
    const cut = enforceResultBudget(jsonResult(rows), LIMIT);
    expect(size(cut)).toBeLessThanOrEqual(LIMIT);
    const kept = JSON.parse(texts(cut)[0]) as { name: string }[];
    expect(kept.length).toBeGreaterThan(50);
    expect(kept.map((row) => row.name)).toEqual(rows.slice(0, kept.length).map((row) => row.name));
    const note = JSON.parse(texts(cut)[1]) as { truncated: { limitBytes: number; cuts: unknown[] } };
    expect(note.truncated).toMatchObject({ limitBytes: LIMIT, cuts: [{ path: '$', kind: 'list', kept: kept.length, total: 2000 }] });
  });

  it('cuts nested lists and long strings, and keeps the items after the answer whole', () => {
    const value = { name: 'BigForm', controls: Array.from({ length: 900 }, (_, i) => `Control${i}`), source: 'x'.repeat(20_000) };
    const knowledge = { type: 'text' as const, text: JSON.stringify({ knowledge: { notes: [] } }) };
    const result: CallToolResult = { content: [{ type: 'text', text: jsonText(value) }, knowledge] };
    const cut = enforceResultBudget(result, LIMIT);
    expect(size(cut)).toBeLessThanOrEqual(LIMIT);
    const kept = JSON.parse(texts(cut)[0]) as typeof value;
    expect(kept.name).toBe('BigForm');
    expect(kept.source.length).toBeLessThan(20_000);
    expect(texts(cut)).toContain(knowledge.text);
    const note = JSON.parse(texts(cut)[1]) as { truncated: { cuts: { path: string }[] } };
    expect(note.truncated.cuts.map((c) => c.path)).toContain('source');
  });

  it('cuts plain text at a line break', () => {
    const text = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join('\n');
    const cut = enforceResultBudget({ content: [{ type: 'text', text }] }, LIMIT);
    expect(size(cut)).toBeLessThanOrEqual(LIMIT);
    expect(text.startsWith(texts(cut)[0])).toBe(true);
    expect(texts(cut)[0].endsWith('\n')).toBe(false);
    expect(JSON.parse(texts(cut)[1]).truncated.cuts[0]).toMatchObject({ path: '$', kind: 'text' });
  });

  it('never splits a character', () => {
    const cut = enforceResultBudget({ content: [{ type: 'text', text: '€😀'.repeat(5000) }] }, LIMIT);
    expect(texts(cut)[0]).not.toMatch(/�/);
    expect(Buffer.from(texts(cut)[0], 'utf8').toString('utf8')).toBe(texts(cut)[0]);
  });

  it('caps every tool registered inside registerWithResultBudget at D365_MAX_RESULT_BYTES (default 256 KiB)', async () => {
    const callbacks: ((...args: unknown[]) => Promise<CallToolResult>)[] = [];
    const server = { registerTool: (...args: unknown[]) => void callbacks.push(args.at(-1) as (typeof callbacks)[number]) } as unknown as McpServer;
    registerWithResultBudget(server, () => {
      server.registerTool(
        'big',
        { description: 'A big result.' },
        async () => jsonResult(Array.from({ length: 50_000 }, (_, i) => ({ i, pad: 'p'.repeat(10) })))
      );
    });
    const result = await callbacks[0]({});
    expect(size(result)).toBeLessThanOrEqual(256 * 1024);
    expect(JSON.parse(texts(result)[1]).truncated.limitBytes).toBe(256 * 1024);
  });
});
