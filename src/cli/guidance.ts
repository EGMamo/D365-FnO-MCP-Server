import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { TOOL_FIRST_GUIDANCE } from '../server/toolGuidance.js';

/**
 * `install-guidance`: writes the files AI clients read before they pick a tool, so that a client calls the d365-fno
 * tools instead of answering X++ from memory. Server instructions alone are not enough: GitHub Copilot CLI drops them
 * by default, VS Code does not list them as supported, and Visual Studio starts MCP tools disabled. Every client reads
 * its repository (or user) instruction file, and Visual Studio 2026, VS Code, Copilot CLI and Claude Code load skills.
 *
 * The server and the gateway also serve the same skills over MCP (src/skills/servedSkills.ts). Claude Code and VS Code
 * load those by themselves; Visual Studio 2026 and Copilot CLI (by default) do not, so the files stay the default here.
 * `--no-skills` leaves them out, and takes away the skill files an earlier run wrote, for teams whose clients load
 * skills from the server and would otherwise list each skill twice.
 *
 * Nothing is written unless a developer runs this command. A file it did not write is never changed without --force;
 * in an instruction file that already exists it only adds or replaces its own block between the markers below.
 */

export const GUIDANCE_CLIENTS = ['copilot', 'claude'] as const;
export type GuidanceClient = (typeof GUIDANCE_CLIENTS)[number];

export const BLOCK_START = '<!-- BEGIN d365-fno-mcp guidance: written by install-guidance; run it again to update, or with --remove -->';
export const BLOCK_END = '<!-- END d365-fno-mcp guidance -->';
/** In every whole file this command writes, so that a later run knows the file is its own. */
export const FILE_MARKER = 'Written by d365-fno-mcp install-guidance';

/** The agent installed by default: the X++ developer, which already has edit rights. */
const AGENT = 'xpp-developer';

export interface GuidanceOptions {
  clients: readonly GuidanceClient[];
  /** Repository root for repo files; ignored with `user`. */
  repo: string;
  /** Write into the home folder (personal files for every repository) instead of a repository. */
  user: boolean;
  home?: string;
  /** Folder holding agents/skills, agents/github-copilot and agents/claude-code; found from this module by default. */
  assetsDir?: string;
  dryRun?: boolean;
  force?: boolean;
  remove?: boolean;
  output?: NodeJS.WritableStream;
}

/** Why a skill file is not written under --no-skills. */
const NO_SKILLS_REASON = 'skills come from the server (--no-skills)';

export type PlannedFile =
  | { kind: 'block'; path: string; block: string }
  | { kind: 'file'; path: string; content: string; skill?: true };

export type GuidanceAction = 'created' | 'updated' | 'unchanged' | 'removed' | 'absent' | 'skipped';

export interface GuidanceResult {
  path: string;
  action: GuidanceAction;
  reason?: string;
}

/** The always-on block for copilot-instructions.md and CLAUDE.md: short, because clients send it with every request. */
export function instructionsBlock(): string {
  return [
    BLOCK_START,
    '## Dynamics 365 Finance and Operations: use the d365-fno tools',
    '',
    'This code is X++ for Dynamics 365 Finance and Operations. The `d365-fno` MCP server indexes the AOT metadata of this installation (standard and custom models) and the X++ source of their methods. It is the source of truth for object, field, method, enum and label names.',
    '',
    '- For any question or code about D365 F&O objects or business processes, including requests in plain business words (create a sales order, post an invoice, add a field to a form), call the d365-fno tools before you answer. Do not write X++ from memory: APIs differ between versions. A name the index does not return is unconfirmed: replace it with one the tools return, or say plainly that it is unconfirmed. Only treat it as absent when the index covers its model: a gateway in local mode (no hosted server) and without the standard index holds only the custom models, so it cannot confirm standard names; local_index_status shows both.',
    '- If the d365-fno tools are not available in this chat, say so and ask the developer to enable the d365-fno server in the tools picker (Visual Studio starts MCP tools disabled) instead of answering from memory.',
    '- Before you present X++, run verify_xpp_names on the final code exactly as you will show it (every code block, not a snippet or a list of names), replace every name it lists as missing, and run it again after any change.',
    "- Write a Chain of Command wrapper with the method's parameters and types but without default values (`boolean _force`, not `boolean _force = false`), although get_method_source shows them: X++ does not allow them in a wrapper. Pass every parameter on to `next`.",
    '- Never invent a label ID: find a real one with search_labels_fts or resolve_label, or use a plain string and say a label is still needed.',
    '- When a result says it is truncated or capped (for example find_field_access scans 200 objects unless you raise maxObjects), raise the limit or say the list is partial.',
    '',
    TOOL_FIRST_GUIDANCE,
    '',
    'End an answer that used these tools with their names, on one line.',
    BLOCK_END,
  ].join('\n');
}

/** Finds the folder that holds `agents/` from this module: the repository, the operator package or the developer package. */
export function findAssetsDir(start = path.dirname(fileURLToPath(import.meta.url))): string {
  let dir = start;
  for (;;) {
    if (fs.existsSync(path.join(dir, 'agents', 'skills')) && fs.existsSync(path.join(dir, 'agents', 'github-copilot'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`No agents/skills folder above ${start}; the package is incomplete.`);
    dir = parent;
  }
}

/** The skills shipped in agents/skills, each a folder with a SKILL.md. */
export function listSkills(assetsDir: string): string[] {
  const root = path.join(assetsDir, 'agents', 'skills');
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(root, e.name, 'SKILL.md')))
    .map((e) => e.name)
    .sort();
}

/** Every file of a skill folder, by path relative to it: SKILL.md first, then the scripts and references it names. */
export function listSkillFiles(assetsDir: string, skill: string): string[] {
  const dir = path.join(assetsDir, 'agents', 'skills', skill);
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)))
    .sort((a, b) => Number(b === 'SKILL.md') - Number(a === 'SKILL.md') || a.localeCompare(b));
}

/** Puts the ownership marker on the first line of a PowerShell script, where a Markdown comment would not parse. */
function markScript(text: string, note: string): string {
  return `# ${FILE_MARKER} (${note}). Run it again to update; a file without this line is never overwritten.\n${text}`;
}

/** Puts the ownership marker after the front matter (front matter must stay first). */
function markFile(text: string, note: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text);
  const comment = `<!-- ${FILE_MARKER} (${note}). Run it again to update; a file without this line is never overwritten. -->\n`;
  if (!match) return comment + text;
  return match[0] + comment + text.slice(match[0].length);
}

/**
 * The Copilot agent without its `tools` list and without the build header. Visual Studio names tools differently
 * from VS Code and Copilot CLI (its own docs say to check the names in its Tools panel), so a list written for one
 * can leave the agent without the d365-fno tools in another; without a list every enabled tool is available.
 */
export function copilotAgentForInstall(generated: string): string {
  const lines = generated.split(/\r?\n/);
  if (lines[0] !== '---') throw new Error('agent file without front matter');
  const end = lines.indexOf('---', 1);
  if (end < 0) throw new Error('agent file without front matter end');
  const front: string[] = [];
  let inTools = false;
  for (const line of lines.slice(1, end)) {
    if (/^tools:/.test(line)) {
      inTools = true;
      continue;
    }
    if (inTools && /^\s+-/.test(line)) continue;
    inTools = false;
    front.push(line);
  }
  const body = lines
    .slice(end + 1)
    .join('\n')
    .replace(/^\s*<!-- Generated from [^\n]*-->\n+/, '')
    .replace(/^\n+/, '');
  return ['---', ...front, '---', ''].join('\n') + body;
}

function claudeAgentForInstall(generated: string): string {
  const lines = generated.split(/\r?\n/);
  const end = lines.indexOf('---', 1);
  const body = lines
    .slice(end + 1)
    .join('\n')
    .replace(/^\s*<!-- Generated from [^\n]*-->\n+/, '')
    .replace(/^\n+/, '');
  return [...lines.slice(0, end + 1), ''].join('\n') + body;
}

/** Every file the options ask for, with its content. Reads the shipped agent and skill files; writes nothing. */
export function planGuidance(options: GuidanceOptions): PlannedFile[] {
  const assets = options.assetsDir ?? findAssetsDir();
  const home = options.home ?? os.homedir();
  const block = instructionsBlock();
  const skillFiles = listSkills(assets).flatMap((name) =>
    listSkillFiles(assets, name).map((file) => {
      const text = fs.readFileSync(path.join(assets, 'agents', 'skills', name, file), 'utf8');
      return { file: path.join('skills', name, file), content: file.endsWith('.ps1') ? markScript(text, 'skill') : markFile(text, 'skill') };
    })
  );
  const plan: PlannedFile[] = [];
  for (const client of options.clients) {
    if (client === 'copilot') {
      const agent = markFile(
        copilotAgentForInstall(fs.readFileSync(path.join(assets, 'agents', 'github-copilot', `${AGENT}.agent.md`), 'utf8')),
        'agent'
      );
      const base = options.user ? path.join(home, '.copilot') : path.join(options.repo, '.github');
      plan.push({ kind: 'block', path: path.join(base, 'copilot-instructions.md'), block });
      plan.push({ kind: 'file', path: path.join(base, 'agents', `${AGENT}.agent.md`), content: agent });
      // Visual Studio looks for personal agents in %USERPROFILE%\.github\agents, not ~/.copilot/agents.
      if (options.user) plan.push({ kind: 'file', path: path.join(home, '.github', 'agents', `${AGENT}.agent.md`), content: agent });
      for (const { file, content } of skillFiles) plan.push({ kind: 'file', path: path.join(base, file), content, skill: true });
    } else {
      const agent = markFile(claudeAgentForInstall(fs.readFileSync(path.join(assets, 'agents', 'claude-code', `${AGENT}.md`), 'utf8')), 'agent');
      const base = options.user ? path.join(home, '.claude') : path.join(options.repo, '.claude');
      plan.push({ kind: 'block', path: options.user ? path.join(base, 'CLAUDE.md') : path.join(options.repo, 'CLAUDE.md'), block });
      plan.push({ kind: 'file', path: path.join(base, 'agents', `${AGENT}.md`), content: agent });
      for (const { file, content } of skillFiles) plan.push({ kind: 'file', path: path.join(base, file), content, skill: true });
    }
  }
  return plan;
}

function blockRange(text: string): { start: number; end: number } | null {
  const start = text.indexOf(BLOCK_START);
  if (start < 0) return null;
  const endAt = text.indexOf(BLOCK_END, start);
  if (endAt < 0) return null;
  return { start, end: endAt + BLOCK_END.length };
}

/** The file's text with the block added or replaced; null when the start marker has no end (left alone). */
export function withBlock(existing: string | null, block: string): string | null {
  if (existing === null || existing.trim() === '') return `${block}\n`;
  const range = blockRange(existing);
  if (range) return existing.slice(0, range.start) + block + existing.slice(range.end);
  if (existing.includes(BLOCK_START)) return null;
  return `${existing.replace(/\s*$/, '')}\n\n${block}\n`;
}

/** The file's text without the block; null when it has none. */
export function withoutBlock(existing: string): string | null {
  const range = blockRange(existing);
  if (!range) return null;
  const before = existing.slice(0, range.start).replace(/\s*$/, '');
  const after = existing.slice(range.end).replace(/^\s*/, '');
  return [before, after].filter(Boolean).join('\n\n') + (before || after ? '\n' : '');
}

function readOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function removeEmptyDirs(dir: string, stopAt: string): void {
  let current = dir;
  while (current.startsWith(stopAt) && current !== stopAt) {
    try {
      if (fs.readdirSync(current).length > 0) return;
      fs.rmdirSync(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

/** Writes (or with `remove`, takes away) the planned files. With `dryRun` it reports what it would do. */
export function applyGuidance(
  plan: readonly PlannedFile[],
  options: Pick<GuidanceOptions, 'dryRun' | 'force' | 'remove'> & { root: string; noSkills?: boolean }
): GuidanceResult[] {
  const results: GuidanceResult[] = [];
  const write = (file: string, text: string): void => {
    if (options.dryRun) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  for (const item of plan) {
    const existing = readOrNull(item.path);
    if (options.noSkills && !options.remove && item.kind === 'file' && item.skill) {
      // A skill file an earlier run wrote goes, so the client does not list the skill twice; any other file stays.
      if (existing === null) results.push({ path: item.path, action: 'absent', reason: NO_SKILLS_REASON });
      else if (!existing.includes(FILE_MARKER)) results.push({ path: item.path, action: 'unchanged', reason: 'not written by install-guidance; left as it is' });
      else {
        if (!options.dryRun) {
          fs.rmSync(item.path);
          removeEmptyDirs(path.dirname(item.path), options.root);
        }
        results.push({ path: item.path, action: 'removed', reason: NO_SKILLS_REASON });
      }
      continue;
    }
    if (options.remove) {
      if (existing === null) {
        results.push({ path: item.path, action: 'absent' });
        continue;
      }
      if (item.kind === 'block') {
        const rest = withoutBlock(existing);
        if (rest === null) results.push({ path: item.path, action: 'absent' });
        else {
          if (!options.dryRun) {
            if (rest.trim() === '') fs.rmSync(item.path);
            else fs.writeFileSync(item.path, rest);
          }
          results.push({ path: item.path, action: 'removed' });
        }
        continue;
      }
      if (!existing.includes(FILE_MARKER) && !options.force) {
        results.push({ path: item.path, action: 'skipped', reason: 'not written by install-guidance (use --force to remove it)' });
        continue;
      }
      if (!options.dryRun) {
        fs.rmSync(item.path);
        removeEmptyDirs(path.dirname(item.path), options.root);
      }
      results.push({ path: item.path, action: 'removed' });
      continue;
    }
    if (item.kind === 'block') {
      const next = withBlock(existing, item.block);
      if (next === null) {
        results.push({ path: item.path, action: 'skipped', reason: 'has the start marker but no end marker; fix the file by hand' });
        continue;
      }
      if (next === existing) results.push({ path: item.path, action: 'unchanged' });
      else {
        write(item.path, next);
        results.push({ path: item.path, action: existing === null ? 'created' : 'updated' });
      }
      continue;
    }
    if (existing === item.content) {
      results.push({ path: item.path, action: 'unchanged' });
      continue;
    }
    if (existing !== null && !existing.includes(FILE_MARKER) && !options.force) {
      results.push({ path: item.path, action: 'skipped', reason: 'a file install-guidance did not write is already there (use --force to replace it)' });
      continue;
    }
    write(item.path, item.content);
    results.push({ path: item.path, action: existing === null ? 'created' : 'updated' });
  }
  return results;
}

export interface GuidanceFlags {
  clients: GuidanceClient[];
  repo?: string;
  user: boolean;
  dryRun: boolean;
  force: boolean;
  remove: boolean;
  /** --no-skills: leave the skill files out (the client loads them from the server). */
  noSkills: boolean;
}

export function parseGuidanceFlags(flags: Readonly<Record<string, string | boolean>>): GuidanceFlags | { error: string } {
  const known = new Set(['client', 'repo', 'user', 'dry-run', 'force', 'remove', 'no-skills']);
  const unknown = Object.keys(flags).filter((f) => !known.has(f));
  if (unknown.length > 0) return { error: `install-guidance: unknown flag ${unknown.map((f) => `--${f}`).join(', ')}` };
  const rawClient = flags.client === undefined ? 'copilot' : flags.client;
  if (typeof rawClient !== 'string') return { error: 'install-guidance: --client needs a value: copilot, claude or all' };
  const clients: GuidanceClient[] = [];
  for (const part of rawClient.split(',').map((p) => p.trim().toLowerCase())) {
    if (part === 'all') clients.push(...GUIDANCE_CLIENTS);
    else if ((GUIDANCE_CLIENTS as readonly string[]).includes(part)) clients.push(part as GuidanceClient);
    else return { error: `install-guidance: unknown client '${part}'; use copilot (Visual Studio, VS Code, Copilot CLI), claude or all` };
  }
  if (flags.repo === true) return { error: 'install-guidance: --repo needs a folder' };
  const repo = typeof flags.repo === 'string' ? flags.repo : undefined;
  const user = flags.user === true;
  if (user && repo) return { error: 'install-guidance: use --repo or --user, not both' };
  if (flags['no-skills'] !== undefined && flags['no-skills'] !== true) return { error: 'install-guidance: --no-skills takes no value' };
  return {
    clients: [...new Set(clients)],
    repo,
    user,
    dryRun: flags['dry-run'] === true,
    force: flags.force === true,
    remove: flags.remove === true,
    noSkills: flags['no-skills'] === true,
  };
}

const LABEL: Record<GuidanceAction, string> = {
  created: 'created  ',
  updated: 'updated  ',
  unchanged: 'unchanged',
  removed: 'removed  ',
  absent: 'not there',
  skipped: 'SKIPPED  ',
};

export async function guidanceCommand(
  parsed: GuidanceFlags,
  deps: { cwd?: string; home?: string; assetsDir?: string; output?: NodeJS.WritableStream; errors?: NodeJS.WritableStream } = {}
): Promise<number> {
  const out = deps.output ?? process.stdout;
  const err = deps.errors ?? process.stderr;
  const cwd = deps.cwd ?? process.cwd();
  const home = deps.home ?? os.homedir();
  const repo = path.resolve(cwd, parsed.repo ?? '.');
  if (!parsed.user) {
    if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) {
      err.write(`install-guidance: ${repo} is not a folder.\n`);
      return 1;
    }
    // Without --repo, write only into the root of a repository, so that a run from the wrong folder does nothing.
    if (parsed.repo === undefined && !fs.existsSync(path.join(repo, '.git'))) {
      err.write(`install-guidance: ${repo} is not the root of a git repository. Run it from your X++ repository's root, pass --repo <folder>, or use --user for your personal settings.\n`);
      return 1;
    }
  }
  let plan: PlannedFile[];
  try {
    plan = planGuidance({ clients: parsed.clients, repo, user: parsed.user, home, assetsDir: deps.assetsDir });
  } catch (e) {
    err.write(`install-guidance: ${(e as Error).message}\n`);
    return 1;
  }
  const root = parsed.user ? home : repo;
  const results = applyGuidance(plan, { dryRun: parsed.dryRun, force: parsed.force, remove: parsed.remove, root, noSkills: parsed.noSkills });
  const verb = parsed.dryRun ? 'Would write' : parsed.remove ? 'Removed' : 'Wrote';
  out.write(`${verb} d365-fno guidance for ${parsed.clients.join(' and ')} ${parsed.user ? `in ${home} (personal)` : `in ${repo}`}${parsed.dryRun ? ' (dry run, nothing changed)' : ''}:\n`);
  for (const r of results) out.write(`  ${LABEL[r.action]} ${path.relative(root, r.path) || r.path}${r.reason ? `: ${r.reason}` : ''}\n`);
  if (!parsed.remove && !parsed.dryRun) {
    out.write(
      [
        '',
        'Next:',
        '- Register the server under the name d365-fno in your client (docs/local-agents.md); the agent and skills name its tools.',
        '- Visual Studio: in Copilot Chat agent mode, open the Tools panel and enable the d365-fno tools (they start disabled).',
        parsed.noSkills
          ? ''
          : '- Claude Code and VS Code also load these skills from the server itself. If your client lists each d365 skill twice, run this again with --no-skills.',
        parsed.user ? '' : '- Commit the files so the rest of the team gets them.',
      ]
        .filter(Boolean)
        .join('\n') + '\n'
    );
  }
  return results.some((r) => r.action === 'skipped') ? 2 : 0;
}
