import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/configLoader.js';
import { TOOL_FIRST_GUIDANCE } from '../src/server/toolGuidance.js';
import { CORE_TOOL_NAMES, inToolProfile } from '../src/tools/profiles.js';
import { listSurface } from './helpers/toolSurface.js';

const names = (tools: { name: string }[]) => tools.map((tool) => tool.name).sort();

describe('tool profiles', () => {
  it('registers every tool in the full profile, unchanged', async () => {
    expect(await listSurface({ profile: 'full' })).toHaveLength(65);
  });

  it('registers only the core read tools in the core profile, even with write tools on', async () => {
    const core = await listSurface({ profile: 'core', writeTools: true });
    expect(names(core)).toEqual([...CORE_TOOL_NAMES].sort());
    expect(core.length).toBeGreaterThanOrEqual(22);
    expect(core.length).toBeLessThanOrEqual(30);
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

  it('names no tool in the session guidance that core leaves out', async () => {
    const full = names(await listSurface({ profile: 'full' }));
    const named = full.filter((name) => new RegExp(`\\b${name}\\b`).test(TOOL_FIRST_GUIDANCE));
    expect(named.length).toBeGreaterThan(10);
    expect(named.filter((name) => !inToolProfile('core', name))).toEqual([]);
  });
});

describe('D365_TOOL_PROFILE', () => {
  const key = 'a'.repeat(40);

  it('defaults to full and accepts core', () => {
    expect(loadConfig({ MCP_API_KEY: key }).toolProfile).toBe('full');
    expect(loadConfig({ MCP_API_KEY: key, D365_TOOL_PROFILE: 'core' }).toolProfile).toBe('core');
  });

  it('rejects an unknown profile', () => {
    expect(() => loadConfig({ MCP_API_KEY: key, D365_TOOL_PROFILE: 'tiny' })).toThrow(ConfigError);
  });
});
