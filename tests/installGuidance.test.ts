import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BLOCK_END,
  BLOCK_START,
  FILE_MARKER,
  copilotAgentForInstall,
  guidanceCommand,
  instructionsBlock,
  listSkillFiles,
  listSkills,
  parseGuidanceFlags,
  withBlock,
  withoutBlock,
  type GuidanceFlags,
} from '../src/cli/guidance.js';
import { runClient } from '../src/clientIndex.js';

const root = path.resolve('.');

function sink(): { stream: Writable; text: () => string } {
  let text = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      text += String(chunk);
      cb();
    },
  });
  return { stream, text: () => text };
}

function flags(input: Record<string, string | boolean>): GuidanceFlags {
  const parsed = parseGuidanceFlags(input);
  if ('error' in parsed) throw new Error(parsed.error);
  return parsed;
}

const toolsDir = path.resolve('src/tools');
const registeredTools = new Set(
  fs
    .readdirSync(toolsDir)
    .filter((f) => f.endsWith('.ts'))
    .flatMap((f) => [...fs.readFileSync(path.join(toolsDir, f), 'utf8').matchAll(/server\.registerTool\(\s*'([a-z_]+)'/g)].map((m) => m[1]))
);
/** Offered by the gateway only. */
const gatewayTools = new Set(['local_index_status']);

describe('shipped skills', () => {
  const skills = listSkills(root);

  it('ships the skills', () => {
    expect(skills).toEqual(expect.arrayContaining(['d365-bp-findings', 'd365-code-lookup', 'd365-release-impact', 'd365-trace-analysis', 'd365-xpp-code']));
  });

  it.each(skills)('%s follows the Agent Skills format and names only real tools', (name) => {
    const text = fs.readFileSync(path.join(root, 'agents', 'skills', name, 'SKILL.md'), 'utf8');
    const front = /^---\n([\s\S]*?)\n---\n/.exec(text);
    expect(front).not.toBeNull();
    const fields = Object.fromEntries(front![1].split('\n').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]));
    expect(fields.name).toBe(name);
    expect(name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(fields.description.length).toBeGreaterThan(50);
    expect(fields.description.length).toBeLessThanOrEqual(1024);
    expect(fields.description).not.toMatch(/[<>]/);
    // Every snake_case name in backticks is a tool the server or the gateway offers.
    const named = [...text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)].map((m) => m[1]);
    expect(named.length).toBeGreaterThan(5);
    expect(named.filter((t) => !registeredTools.has(t) && !gatewayTools.has(t))).toEqual([]);
  });
});

describe('instructions block', () => {
  it('carries the server tool guidance between the markers', () => {
    const block = instructionsBlock();
    expect(block.startsWith(BLOCK_START)).toBe(true);
    expect(block.endsWith(BLOCK_END)).toBe(true);
    expect(block).toContain('get_task_guidance');
    expect(block).toContain('verify_xpp_names');
    expect(block).toContain('tools picker');
  });

  it('adds, replaces and removes only its own block', () => {
    const block = instructionsBlock();
    expect(withBlock(null, block)).toBe(`${block}\n`);
    const mine = '# Team rules\n\nUse tabs.\n';
    const added = withBlock(mine, block)!;
    expect(added).toBe(`# Team rules\n\nUse tabs.\n\n${block}\n`);
    const old = added.replace(block, `${BLOCK_START}\nold text\n${BLOCK_END}`);
    expect(withBlock(old, block)).toBe(added);
    expect(withBlock(added, block)).toBe(added);
    expect(withoutBlock(added)).toBe(mine);
    expect(withoutBlock(mine)).toBeNull();
    expect(withBlock(`${BLOCK_START}\nbroken`, block)).toBeNull();
  });
});

describe('copilot agent for install', () => {
  it('drops the tools list and the build header, keeps name, description and body', () => {
    const generated = fs.readFileSync(path.join(root, 'agents', 'github-copilot', 'xpp-developer.agent.md'), 'utf8');
    const out = copilotAgentForInstall(generated);
    expect(out).not.toMatch(/^tools:/m);
    expect(out).not.toContain("  - 'd365-fno/");
    expect(out).not.toContain('Generated from');
    expect(out).toMatch(/^---\nname: xpp-developer\ndescription: "[^\n]+"\n---\n/);
    expect(out).toContain('## Grounding');
  });
});

describe('parseGuidanceFlags', () => {
  it('defaults to copilot in the current repository', () => {
    expect(parseGuidanceFlags({})).toEqual({ clients: ['copilot'], repo: undefined, user: false, dryRun: false, force: false, remove: false, noSkills: false });
  });
  it('reads clients, all and the switches', () => {
    expect(flags({ client: 'all', user: true, 'dry-run': true }).clients).toEqual(['copilot', 'claude']);
    expect(flags({ client: 'claude,copilot' }).clients).toEqual(['claude', 'copilot']);
    expect(flags({ 'no-skills': true }).noSkills).toBe(true);
    expect(parseGuidanceFlags({ 'no-skills': 'yes' })).toHaveProperty('error');
  });
  it('refuses unknown values and mixed scopes', () => {
    expect(parseGuidanceFlags({ client: 'cursor' })).toHaveProperty('error');
    expect(parseGuidanceFlags({ repo: 'x', user: true })).toHaveProperty('error');
    expect(parseGuidanceFlags({ repo: true })).toHaveProperty('error');
    expect(parseGuidanceFlags({ yes: true })).toHaveProperty('error');
  });
});

describe('guidanceCommand', () => {
  let tmp: string;
  let repo: string;
  let home: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guidance-'));
    repo = path.join(tmp, 'repo');
    home = path.join(tmp, 'home');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(home);
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const run = async (f: GuidanceFlags, cwd = repo) => {
    const out = sink();
    const err = sink();
    const code = await guidanceCommand(f, { cwd, home, assetsDir: root, output: out.stream, errors: err.stream });
    return { code, out: out.text(), err: err.text() };
  };

  it('writes the Copilot files into the repository, then reports them unchanged', async () => {
    const first = await run(flags({}));
    expect(first.code).toBe(0);
    for (const rel of [
      '.github/copilot-instructions.md',
      '.github/agents/xpp-developer.agent.md',
      '.github/skills/d365-xpp-code/SKILL.md',
      '.github/skills/d365-code-lookup/SKILL.md',
    ]) {
      expect(fs.existsSync(path.join(repo, rel)), rel).toBe(true);
      expect(first.out).toContain(`created   ${rel.split('/').join(path.sep)}`);
    }
    const skill = fs.readFileSync(path.join(repo, '.github/skills/d365-xpp-code/SKILL.md'), 'utf8');
    expect(skill.startsWith('---\nname: d365-xpp-code\n')).toBe(true);
    expect(skill).toContain(FILE_MARKER);
    // A skill's scripts come along, marked in a way PowerShell still parses.
    const script = fs.readFileSync(path.join(repo, '.github/skills/d365-bp-findings/scripts/Read-BpFindings.ps1'), 'utf8');
    expect(script.startsWith(`# ${FILE_MARKER}`)).toBe(true);
    expect(script).toContain('\n<#\n.SYNOPSIS');
    expect(fs.existsSync(path.join(repo, 'CLAUDE.md'))).toBe(false);
    const second = await run(flags({}));
    expect(second.out).not.toContain('created');
    expect(second.out.match(/unchanged/g)).toHaveLength(2 + listSkills(root).flatMap((name) => listSkillFiles(root, name)).length);
  });

  it('keeps the team text of an existing instruction file and never overwrites a foreign file', async () => {
    fs.mkdirSync(path.join(repo, '.github', 'skills', 'd365-xpp-code'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.github', 'copilot-instructions.md'), '# Ours\n');
    fs.writeFileSync(path.join(repo, '.github', 'skills', 'd365-xpp-code', 'SKILL.md'), 'our own skill\n');
    const result = await run(flags({}));
    expect(result.code).toBe(2);
    expect(result.out).toContain('SKIPPED');
    expect(fs.readFileSync(path.join(repo, '.github', 'skills', 'd365-xpp-code', 'SKILL.md'), 'utf8')).toBe('our own skill\n');
    const instructions = fs.readFileSync(path.join(repo, '.github', 'copilot-instructions.md'), 'utf8');
    expect(instructions.startsWith('# Ours\n\n<!-- BEGIN')).toBe(true);
    const forced = await run(flags({ force: true }));
    expect(forced.code).toBe(0);
    expect(fs.readFileSync(path.join(repo, '.github', 'skills', 'd365-xpp-code', 'SKILL.md'), 'utf8')).toContain(FILE_MARKER);
  });

  it('removes what it wrote and leaves the rest', async () => {
    fs.mkdirSync(path.join(repo, '.github'));
    fs.writeFileSync(path.join(repo, '.github', 'copilot-instructions.md'), '# Ours\n');
    await run(flags({ client: 'all' }));
    expect(fs.existsSync(path.join(repo, 'CLAUDE.md'))).toBe(true);
    expect(fs.existsSync(path.join(repo, '.claude', 'agents', 'xpp-developer.md'))).toBe(true);
    const removed = await run(flags({ client: 'all', remove: true }));
    expect(removed.code).toBe(0);
    expect(fs.readFileSync(path.join(repo, '.github', 'copilot-instructions.md'), 'utf8')).toBe('# Ours\n');
    expect(fs.existsSync(path.join(repo, 'CLAUDE.md'))).toBe(false);
    expect(fs.existsSync(path.join(repo, '.claude'))).toBe(false);
    expect(fs.existsSync(path.join(repo, '.github', 'skills'))).toBe(false);
    expect(fs.existsSync(path.join(repo, '.github', 'agents'))).toBe(false);
  });

  it('leaves the skills out with --no-skills and takes away only the skill files it wrote', async () => {
    await run(flags({ client: 'all' }));
    // A team's own skill under the same name is never touched.
    fs.writeFileSync(path.join(repo, '.claude', 'skills', 'd365-code-lookup', 'SKILL.md'), 'our own skill\n');
    const result = await run(flags({ client: 'all', 'no-skills': true }));
    expect(result.code).toBe(0);
    expect(result.out).toContain('skills come from the server (--no-skills)');
    expect(result.out).not.toContain('--no-skills.\n');
    expect(fs.existsSync(path.join(repo, '.github', 'skills'))).toBe(false);
    expect(fs.existsSync(path.join(repo, '.claude', 'skills', 'd365-xpp-code'))).toBe(false);
    expect(fs.readFileSync(path.join(repo, '.claude', 'skills', 'd365-code-lookup', 'SKILL.md'), 'utf8')).toBe('our own skill\n');
    expect(fs.existsSync(path.join(repo, '.github', 'copilot-instructions.md'))).toBe(true);
    expect(fs.existsSync(path.join(repo, '.claude', 'agents', 'xpp-developer.md'))).toBe(true);
    // In a fresh repository nothing is written for the skills.
    const fresh = path.join(tmp, 'fresh');
    fs.mkdirSync(path.join(fresh, '.git'), { recursive: true });
    expect((await run(flags({ 'no-skills': true }), fresh)).code).toBe(0);
    expect(fs.existsSync(path.join(fresh, '.github', 'skills'))).toBe(false);
    expect(fs.existsSync(path.join(fresh, '.github', 'agents', 'xpp-developer.agent.md'))).toBe(true);
  });

  it('points to --no-skills after a normal run', async () => {
    expect((await run(flags({}))).out).toContain('run this again with --no-skills');
  });

  it('changes nothing on a dry run', async () => {
    const result = await run(flags({ 'dry-run': true, client: 'all' }));
    expect(result.code).toBe(0);
    expect(result.out).toContain('dry run');
    expect(fs.readdirSync(repo)).toEqual(['.git']);
  });

  it('writes personal files, including the Visual Studio agent folder', async () => {
    const result = await run(flags({ user: true, client: 'all' }));
    expect(result.code).toBe(0);
    for (const rel of [
      '.copilot/copilot-instructions.md',
      '.copilot/agents/xpp-developer.agent.md',
      '.github/agents/xpp-developer.agent.md',
      '.copilot/skills/d365-code-lookup/SKILL.md',
      '.claude/CLAUDE.md',
      '.claude/agents/xpp-developer.md',
      '.claude/skills/d365-xpp-code/SKILL.md',
    ]) {
      expect(fs.existsSync(path.join(home, rel)), rel).toBe(true);
    }
    expect(fs.readdirSync(repo)).toEqual(['.git']);
  });

  it('refuses a folder that is not a repository root unless --repo names it', async () => {
    const plain = path.join(tmp, 'plain');
    fs.mkdirSync(plain);
    const refused = await run(flags({}), plain);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('not the root of a git repository');
    const named = await run(flags({ repo: plain }), tmp);
    expect(named.code).toBe(0);
  });
});

describe('developer package', () => {
  it('lists install-guidance in its help and refuses a bad flag', async () => {
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => errors.push(args.join(' '));
    try {
      expect((await runClient(['install-guidance', '--client', 'cursor'])).code).toBe(1);
    } finally {
      console.error = original;
    }
    expect(errors.join('\n')).toContain("unknown client 'cursor'");
  });
});
