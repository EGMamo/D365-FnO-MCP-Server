#!/usr/bin/env node
// Generates the GitHub Copilot and Claude Code agent files from agents/source/*.md, and the Copilot agent plugin
// (plugins/d365-fno: Agent Plugins 1.0 manifest, MCP entry, the shipped skills, the xpp-developer agent and the
// guidance rule) with its marketplace entry (.github/plugin/marketplace.json).
// Usage: node --import tsx scripts/build-agents.mjs [--check] (npm run build:agents; tsx reads the guidance text from src)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceDir = path.join(root, 'agents', 'source');
const copilotDir = path.join(root, 'agents', 'github-copilot');
const claudeDir = path.join(root, 'agents', 'claude-code');
const skillsDir = path.join(root, 'agents', 'skills');
export const pluginDir = path.join(root, 'plugins', 'd365-fno');
const marketplaceFile = path.join(root, '.github', 'plugin', 'marketplace.json');

export const PLUGIN_NAME = 'd365-fno';
export const PLUGIN_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';
export const PLUGIN_MCP_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json';
/** The agents the plugin ships: the one install-guidance installs (it has edit rights and covers everyday work). */
const PLUGIN_AGENTS = ['xpp-developer'];

export const D365_SERVER = 'd365-fno';
export const LEARN_SERVER = 'microsoft-learn';
/** Microsoft's public Release Communications server (roadmap items); optional, an agent without it skips the roadmap. */
export const ROADMAP_SERVER = 'microsoft-roadmap';

const copilotFileTools = { read: ['read'], search: ['search'], edit: ['edit'], run: ['execute'] };
const claudeFileTools = { read: ['Read'], search: ['Grep', 'Glob'], edit: ['Edit', 'Write'], run: ['Bash', 'Skill'] };

export function parseAgentSource(text, file = 'agent') {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  if (!match) throw new Error(`${file}: missing front matter`);
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx < 0) throw new Error(`${file}: bad front matter line '${line}'`);
    fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
  }
  const list = (key) => (fields[key] ?? '').split(',').map((v) => v.trim()).filter(Boolean);
  const agent = {
    name: fields.name,
    description: fields.description,
    fileTools: list('file-tools'),
    d365Tools: list('d365-tools'),
    learnTools: list('learn-tools'),
    roadmapTools: list('roadmap-tools'),
    body: match[2].trim() + '\n',
  };
  if (!/^[a-z][a-z0-9-]*$/.test(agent.name ?? '')) throw new Error(`${file}: name must be lowercase-hyphenated`);
  if (!agent.description || agent.description.includes('"')) throw new Error(`${file}: description is required and must not contain double quotes`);
  for (const tool of agent.fileTools) {
    if (!(tool in copilotFileTools)) throw new Error(`${file}: unknown file tool '${tool}'`);
  }
  return agent;
}

function header(agent) {
  return `<!-- Generated from agents/source/${agent.name}.md by \`npm run build:agents\`. Edit the source, not this file. -->\n\n`;
}

export function renderCopilot(agent) {
  const tools = [
    ...agent.fileTools.flatMap((t) => copilotFileTools[t]),
    ...agent.d365Tools.map((t) => `${D365_SERVER}/${t}`),
    ...agent.learnTools.map((t) => `${LEARN_SERVER}/${t}`),
    ...agent.roadmapTools.map((t) => `${ROADMAP_SERVER}/${t}`),
  ];
  return [
    '---',
    `name: ${agent.name}`,
    `description: "${agent.description}"`,
    'tools:',
    ...tools.map((t) => `  - '${t}'`),
    '---',
    '',
  ].join('\n') + header(agent) + agent.body;
}

export function renderClaude(agent) {
  const tools = [
    ...agent.fileTools.flatMap((t) => claudeFileTools[t]),
    ...agent.d365Tools.map((t) => `mcp__${D365_SERVER}__${t}`),
    ...agent.learnTools.map((t) => `mcp__${LEARN_SERVER}__${t}`),
    ...agent.roadmapTools.map((t) => `mcp__${ROADMAP_SERVER}__${t}`),
  ];
  return [
    '---',
    `name: ${agent.name}`,
    `description: "${agent.description}"`,
    `tools: ${tools.join(', ')}`,
    '---',
    '',
  ].join('\n') + header(agent) + agent.body;
}

export function loadAgents(dir = sourceDir) {
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => parseAgentSource(fs.readFileSync(path.join(dir, f), 'utf8'), f));
}

export function expectedFiles(agents = loadAgents()) {
  const files = new Map();
  for (const agent of agents) {
    files.set(path.join(copilotDir, `${agent.name}.agent.md`), renderCopilot(agent));
    files.set(path.join(claudeDir, `${agent.name}.md`), renderClaude(agent));
  }
  return files;
}

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * The plugin's copy of a Copilot agent: no `tools` list. Tool names differ between clients and a plugin's MCP server
 * may be shown under a qualified name, so a list could leave the agent without the d365-fno tools; without one every
 * enabled tool is available. Same choice as install-guidance.
 */
export function renderPluginAgent(agent) {
  return [
    '---',
    `name: ${agent.name}`,
    `description: "${agent.description}"`,
    '---',
    '',
  ].join('\n') + `<!-- Generated from agents/source/${agent.name}.md by \`npm run build:agents\`. Edit the source, not this file. -->\n\n` + agent.body;
}

/**
 * The always-on rule: the install-guidance block without its BEGIN/END markers. Copilot CLI (1.0.109 to 1.0.129 at
 * least) loads only `.mdc` files from com.github.copilot/rules and ignores `.instructions.md` and `applyTo`
 * (github/copilot-cli#5440). Tested on 1.0.129: `alwaysApply: true` without `globs` is in every session from the
 * start; with `globs` the rule only arrives once the agent reads a matching file. `applyTo` stays for clients that
 * read the instructions format; it does not change what the CLI does.
 */
export async function renderPluginRule() {
  const { instructionsBlock, BLOCK_START, BLOCK_END } = await import('../src/cli/guidance.ts');
  const body = instructionsBlock().replace(`${BLOCK_START}\n`, '').replace(`\n${BLOCK_END}`, '');
  return [
    '---',
    'description: "Dynamics 365 Finance and Operations: ground X++ answers in the d365-fno tools."',
    "applyTo: '**'",
    'alwaysApply: true',
    '---',
    '',
    '<!-- Generated by `npm run build:agents` from src/cli/guidance.ts (the install-guidance block). Edit that, not this file. -->',
    '',
    body,
    '',
  ].join('\n');
}

export async function expectedPluginFiles(agents = loadAgents()) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const description =
    'D365 Finance and Operations for GitHub Copilot: the d365-fno tools (through your local gateway), the xpp-developer agent and the X++ skills, so answers use this installation\'s real names instead of memory.';
  const files = new Map();
  files.set(path.join(pluginDir, 'plugin.json'), json({
    $schema: PLUGIN_SCHEMA,
    name: PLUGIN_NAME,
    version: pkg.version,
    description,
    author: { name: 'EGMamo' },
    homepage: pkg.homepage,
    repository: pkg.repository.url.replace(/^git\+/, ''),
    license: pkg.license,
    keywords: ['d365', 'dynamics365', 'finance-and-operations', 'x++', 'mcp'],
  }));
  files.set(path.join(pluginDir, 'mcp.json'), json({
    $schema: PLUGIN_MCP_SCHEMA,
    mcpServers: {
      [D365_SERVER]: { type: 'stdio', command: 'd365-fno-mcp', args: ['connect'] },
      // The xpp-developer agent's documentation workflow; Microsoft's public endpoint, no key.
      [LEARN_SERVER]: { type: 'streamable-http', url: 'https://learn.microsoft.com/api/mcp' },
    },
  }));
  for (const name of fs.readdirSync(skillsDir).sort()) {
    const skill = path.join(skillsDir, name);
    if (!fs.existsSync(path.join(skill, 'SKILL.md'))) continue;
    for (const file of listFiles(skill)) files.set(path.join(pluginDir, 'skills', name, path.relative(skill, file)), fs.readFileSync(file, 'utf8'));
  }
  for (const agent of agents.filter((a) => PLUGIN_AGENTS.includes(a.name))) {
    files.set(path.join(pluginDir, 'com.github.copilot', 'agents', `${agent.name}.agent.md`), renderPluginAgent(agent));
  }
  files.set(path.join(pluginDir, 'com.github.copilot', 'rules', `${D365_SERVER}.mdc`), await renderPluginRule());
  files.set(marketplaceFile, json({
    name: 'd365-fno-mcp',
    owner: { name: 'EGMamo' },
    metadata: { description: 'Plugins of the D365 FnO MCP Server repository.' },
    plugins: [{ name: PLUGIN_NAME, source: './plugins/d365-fno', description, version: pkg.version }],
  }));
  return files;
}

/** Every file under `dir`, recursively. */
function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true }).map((f) => path.join(dir, String(f))).filter((f) => fs.statSync(f).isFile());
}

async function main() {
  const check = process.argv.includes('--check');
  const files = new Map([...expectedFiles(), ...(await expectedPluginFiles())]);
  const stale = [];
  for (const [file, content] of files) {
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (current === content) continue;
    if (check) stale.push(path.relative(root, file));
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      console.log(`wrote ${path.relative(root, file)}`);
    }
  }
  for (const dir of [copilotDir, claudeDir, pluginDir]) {
    if (!fs.existsSync(dir)) continue;
    for (const full of dir === pluginDir ? listFiles(dir) : fs.readdirSync(dir).map((f) => path.join(dir, f))) {
      if (files.has(full) || full === path.join(pluginDir, 'README.md')) continue;
      if (check) stale.push(path.relative(root, full));
      else {
        fs.rmSync(full);
        console.log(`removed ${path.relative(root, full)}`);
      }
    }
  }
  if (check && stale.length > 0) {
    console.error(`Agent files are out of date; run npm run build:agents:\n  ${stale.join('\n  ')}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
