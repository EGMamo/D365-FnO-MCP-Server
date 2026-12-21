import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/configLoader.js';
import { TOOL_FIRST_GUIDANCE } from '../src/server/toolGuidance.js';
import { CORE_DESCRIPTION_EDITS, CORE_TOOL_NAMES, describeForProfile, inToolProfile } from '../src/tools/profiles.js';
import { listSurface } from './helpers/toolSurface.js';

const names = (tools: { name: string }[]) => tools.map((tool) => tool.name).sort();

describe('tool profiles', () => {
  it('registers every tool in the full profile, unchanged', async () => {
    expect(await listSurface({ profile: 'full' })).toHaveLength(67);
  });

  it('registers only the core read tools in the core profile, even with write tools on', async () => {
    const core = await listSurface({ profile: 'core', writeTools: true });
    expect(names(core)).toEqual([...CORE_TOOL_NAMES].sort());
    expect(core.length).toBeGreaterThanOrEqual(22);
    expect(core.length).toBeLessThanOrEqual(31);
    expect(core.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true);
  });

  it('leaves out get_task_guidance in core when the knowledge filter is off', async () => {
    const core = await listSurface({ profile: 'core', knowledgeFilter: false });
    expect(names(core)).toEqual(CORE_TOOL_NAMES.filter((name) => name !== 'get_task_guidance').sort());
  });

  it('lists only tools that exist in the full profile', async () => {
    const full = new Set(names(await listSurface({ profile: 'full' })));
    expect(CORE_TOOL_NAMES.filter((name) => !full.has(name))).toEqual([]);
  });

  it('includes the usage and documentation workflow prerequisites', async () => {
    const core = names(await listSurface({ profile: 'core' }));
    expect(core).toEqual(expect.arrayContaining(['find_usages', 'get_usage_snapshot_status', 'search_docs', 'get_doc_page']));
  });

  it('directs a core caller to no tool that core leaves out', async () => {
    const full = names(await listSurface({ profile: 'full' }));
    const core = await listSurface({ profile: 'core' });
    const unavailable = full.filter((name) => !inToolProfile('core', name));
    const pointers = core.flatMap((tool) =>
      unavailable.filter((name) => new RegExp(`\\b${name}\\b`).test(tool.description ?? '')).map((name) => `${tool.name} -> ${name}`)
    );
    expect(pointers).toEqual([]);
  });

  it('keeps every core description edit current and leaves full descriptions unchanged', async () => {
    const full = new Map((await listSurface({ profile: 'full' })).map((tool) => [tool.name, tool.description ?? '']));
    const core = new Map((await listSurface({ profile: 'core' })).map((tool) => [tool.name, tool.description ?? '']));
    for (const [name, edits] of Object.entries(CORE_DESCRIPTION_EDITS)) {
      expect(CORE_TOOL_NAMES, name).toContain(name);
      for (const [from] of edits) expect(full.get(name), `${name}: "${from}"`).toContain(from);
      expect(core.get(name), name).not.toBe(full.get(name));
      expect(describeForProfile('full', name, full.get(name)!)).toBe(full.get(name));
    }
    for (const name of CORE_TOOL_NAMES.filter((n) => !(n in CORE_DESCRIPTION_EDITS) && core.has(n))) {
      expect(core.get(name), name).toBe(full.get(name));
    }
  });

  it('names no tool in the session guidance that core leaves out', async () => {
    const full = names(await listSurface({ profile: 'full' }));
    const named = full.filter((name) => new RegExp(`\\b${name}\\b`).test(TOOL_FIRST_GUIDANCE));
    expect(named.length).toBeGreaterThan(10);
    expect(named.filter((name) => !inToolProfile('core', name))).toEqual([]);
  });
});

describe('D365_TOOL_PROFILE', () => {
  const base = { MCP_API_KEY: 'a'.repeat(40), D365_ARTIFACT_STORE_PATH: '/artifacts' };

  it('defaults to full and accepts core', () => {
    expect(loadConfig({ ...base }).toolProfile).toBe('full');
    expect(loadConfig({ ...base, D365_TOOL_PROFILE: 'core' }).toolProfile).toBe('core');
  });

  it('rejects an unknown profile', () => {
    expect(() => loadConfig({ ...base, D365_TOOL_PROFILE: 'tiny' })).toThrow(ConfigError);
  });
});
