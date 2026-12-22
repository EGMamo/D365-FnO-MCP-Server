import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LOCAL_ONLY_TOOL_NAMES } from '../src/gateway/router.js';
// @ts-expect-error plain ESM script without type declarations
import { PLUGIN_MCP_SCHEMA, PLUGIN_SCHEMA, expectedFiles, expectedPluginFiles, loadAgents, parseAgentSource, pluginDir, renderClaude, renderCopilot } from '../scripts/build-agents.mjs';

interface Agent {
  name: string;
  description: string;
  fileTools: string[];
  d365Tools: string[];
  learnTools: string[];
  roadmapTools: string[];
  body: string;
}

const toolsDir = path.resolve('src/tools');
const registeredTools = new Set(
  fs.readdirSync(toolsDir)
    .filter((f) => f.endsWith('.ts'))
    .flatMap((f) => [...fs.readFileSync(path.join(toolsDir, f), 'utf8').matchAll(/server\.registerTool\(\s*'([a-z_]+)'/g)].map((m) => m[1]))

    // The gateway's own tools (local_index_status) are offered when d365-fno is the gateway.
    .concat(LOCAL_ONLY_TOOL_NAMES)
);
const learnTools = new Set(['microsoft_docs_search', 'microsoft_docs_fetch', 'microsoft_code_sample_search']);
/** The names the server lists (checked 2026-12-21); Microsoft's page about it shows them without `m365`. */
const roadmapTools = new Set(['get_recent_m365_roadmaps', 'get_m365_roadmap_by_id']);

describe('local agent definitions', () => {
  const agents = loadAgents() as Agent[];

  it('finds the registered tools', () => {
    expect(registeredTools.has('search_symbols')).toBe(true);
    expect(registeredTools.size).toBeGreaterThan(40);
  });

  it('defines the four agents', () => {
    expect(agents.map((a) => a.name)).toEqual(['performance-reviewer', 'release-planner', 'security-reviewer', 'xpp-developer']);
  });

  it.each(agents.map((a) => [a.name, a] as const))('%s references only existing tools', (_name, agent) => {
    expect(agent.d365Tools.length).toBeGreaterThan(0);
    expect(agent.d365Tools.filter((t) => !registeredTools.has(t))).toEqual([]);
    expect(agent.learnTools.filter((t) => !learnTools.has(t))).toEqual([]);
    expect(agent.roadmapTools.filter((t) => !roadmapTools.has(t))).toEqual([]);
    expect(new Set(agent.d365Tools).size).toBe(agent.d365Tools.length);
  });

  it('never grants the write tools', () => {
    for (const agent of agents) {
      expect(agent.d365Tools).not.toContain('apply_table_extension_change');
      expect(agent.d365Tools).not.toContain('write_table_extension');
    }
  });

  it('keeps the generated files up to date (run npm run build:agents)', () => {
    for (const [file, content] of expectedFiles() as Map<string, string>) {
      expect(fs.existsSync(file), file).toBe(true);
      expect(fs.readFileSync(file, 'utf8'), file).toBe(content);
    }
  });

  it('renders both formats with prefixed MCP tool names', () => {
    const agent = parseAgentSource(
      '---\nname: demo\ndescription: Demo agent.\nfile-tools: read, edit\nd365-tools: search_symbols\nlearn-tools: microsoft_docs_search\n---\nBody\n'
    ) as Agent;
    const copilot = renderCopilot(agent) as string;
    const claude = renderClaude(agent) as string;
    expect(copilot).toContain("  - 'read'\n  - 'edit'\n  - 'd365-fno/search_symbols'\n  - 'microsoft-learn/microsoft_docs_search'\n");
    expect(copilot.endsWith('Body\n')).toBe(true);
    expect(claude).toContain('tools: Read, Edit, Write, mcp__d365-fno__search_symbols, mcp__microsoft-learn__microsoft_docs_search\n');
    expect(claude).toContain('description: "Demo agent."');
  });

  it('rejects invalid sources', () => {
    expect(() => parseAgentSource('no front matter')).toThrow(/front matter/);
    expect(() => parseAgentSource('---\nname: Bad Name\ndescription: x\n---\nb')).toThrow(/lowercase/);
    expect(() => parseAgentSource('---\nname: ok\ndescription: say "hi"\n---\nb')).toThrow(/double quotes/);
    expect(() => parseAgentSource('---\nname: ok\ndescription: x\nfile-tools: execute\n---\nb')).toThrow(/unknown file tool/);
  });
});

describe('Copilot agent plugin (plugins/d365-fno)', () => {
  const read = (relative: string): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(pluginDir as string, relative), 'utf8'));

  it('keeps the generated plugin files up to date (run npm run build:agents)', async () => {
    for (const [file, content] of (await expectedPluginFiles()) as Map<string, string>) {
      expect(fs.existsSync(file), file).toBe(true);
      expect(fs.readFileSync(file, 'utf8'), file).toBe(content);
    }
  });

  // The structural rules of the Agent Plugins 1.0 schemas (agent-plugins.org/schemas/1.0.0): required keys, the name
  // pattern and no other top-level keys. Clients skip an invalid entry, so a mistake here fails silently there.
  it('has a valid Agent Plugins 1.0 manifest', () => {
    const manifest = read('plugin.json');
    expect(manifest.$schema).toBe(PLUGIN_SCHEMA);
    expect(manifest.name).toMatch(/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/);
    expect((manifest.name as string).length).toBeLessThanOrEqual(64);
    const allowed = ['$schema', 'name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'extensions'];
    expect(Object.keys(manifest).filter((k) => !allowed.includes(k))).toEqual([]);
  });

  it('starts the d365-fno server through connect, over stdio', () => {
    const mcp = read('mcp.json');
    expect(Object.keys(mcp).sort()).toEqual(['$schema', 'mcpServers']);
    expect(mcp.$schema).toBe(PLUGIN_MCP_SCHEMA);
    // The name the agent, the skills and the guidance use for the tools.
    expect(mcp.mcpServers).toEqual({
      'd365-fno': { type: 'stdio', command: 'd365-fno-mcp', args: ['connect'] },
      'microsoft-learn': { type: 'streamable-http', url: 'https://learn.microsoft.com/api/mcp' },
    });
  });

  it('ships every skill and the xpp-developer agent without a tools list', () => {
    for (const skill of fs.readdirSync(path.resolve('agents/skills'))) {
      for (const file of fs.readdirSync(path.resolve('agents/skills', skill), { recursive: true })) {
        expect(fs.existsSync(path.join(pluginDir as string, 'skills', skill, String(file))), `${skill}/${file}`).toBe(true);
      }
    }
    const agent = fs.readFileSync(path.join(pluginDir as string, 'com.github.copilot', 'agents', 'xpp-developer.agent.md'), 'utf8');
    expect(agent).toMatch(/^---\nname: xpp-developer\ndescription: "[^"]+"\n---\n/);
    expect(agent).not.toContain('tools:');
  });

  // Copilot CLI loads only .mdc rules, and with `globs` a rule waits until the agent reads a matching file.
  it('ships the guidance as an always-on .mdc rule', () => {
    const rule = fs.readFileSync(path.join(pluginDir as string, 'com.github.copilot', 'rules', 'd365-fno.mdc'), 'utf8');
    const front = /^---\n([\s\S]*?)\n---\n/.exec(rule)![1]!;
    expect(front).toContain('alwaysApply: true');
    expect(front).toMatch(/^description: "[^"]+"$/m);
    expect(front).not.toMatch(/^globs:/m);
    expect(rule).toContain('verify_xpp_names');
    expect(rule).not.toContain('BEGIN d365-fno-mcp guidance');
  });

  it('lists the plugin in the repository marketplace', () => {
    const marketplace = JSON.parse(fs.readFileSync(path.resolve('.github/plugin/marketplace.json'), 'utf8')) as {
      name: string;
      plugins: { name: string; source: string }[];
    };
    expect(marketplace.name).toBe('d365-fno-mcp');
    expect(marketplace.plugins).toHaveLength(1);
    expect(marketplace.plugins[0]!.name).toBe(read('plugin.json').name);
    expect(path.resolve(marketplace.plugins[0]!.source)).toBe(path.resolve(pluginDir as string));
  });
});
