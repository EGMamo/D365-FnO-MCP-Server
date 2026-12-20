import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import { ProtocolError, ProtocolErrorCode, ResourceNotFoundError, type ReadResourceResult, type Server } from '@modelcontextprotocol/server';
import {
  SKILLS_EXTENSION_ID,
  SKILLS_GET_METHOD,
  SKILLS_LIST_METHOD,
  SkillsExtension,
  skillEntry,
  type Skill,
} from '@modelcontextprotocol/server/ext/skills';
import { findAssetsDir } from '../cli/guidance.js';
import { logger } from '../utils/logger.js';

/**
 * Skills over MCP (the `io.modelcontextprotocol/skills` extension, SEP-2640): the server and the gateway serve the
 * skills in agents/skills, the same files `install-guidance` copies into a repository. A client that loads skills
 * from servers (Claude Code, VS Code with GitHub Copilot) gets them by connecting, and always the copy that matches
 * the tools it is talking to; clients that do not (Visual Studio 2026 today) still need `install-guidance`.
 *
 * Every file of a skill is a `skill://<skill>/<file>` resource. `skills/list` and `skills/get` give each skill's
 * front matter and the SHA-256 digest of every file, which clients check before they load a skill.
 */

export const SKILL_URI_SCHEME = 'skill://';

/** The first protocol revision whose results carry cache fields (`ttlMs`, `cacheScope`). */
const FIRST_MODERN_REVISION = '2026-07-28';

/** The skills one process serves: their entries and the text of every file, read once at startup. */
export interface ServedSkills {
  readonly entries: readonly Skill[];
  /** The text of each served file, by URI. */
  readonly files: ReadonlyMap<string, string>;
  /** The extension for an `McpServer`: `new McpServer(info, { extensions: [skills.extension] })`. */
  readonly extension: SkillsExtension;
}

/** Every file under `dir`, by `/`-separated path relative to it. */
function readTree(dir: string, prefix = ''): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(files, readTree(full, relative));
    else if (entry.isFile()) files[relative] = fs.readFileSync(full, 'utf8');
  }
  return files;
}

/** The skill folders under `skillsDir`: each holds a SKILL.md. */
function skillFolders(skillsDir: string): string[] {
  return fs
    .readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(skillsDir, entry.name, 'SKILL.md')))
    .map((entry) => entry.name)
    .sort();
}

/** The MIME type a skill file is served with. */
function mimeTypeOf(uri: string): string {
  return uri.endsWith('.md') ? 'text/markdown' : 'text/plain';
}

/** Builds the served skills from a folder of skill folders (agents/skills), each with a SKILL.md. */
export async function loadServedSkills(skillsDir: string): Promise<ServedSkills> {
  const entries: Skill[] = [];
  const files = new Map<string, string>();
  for (const name of skillFolders(skillsDir)) {
    const tree = readTree(path.join(skillsDir, name));
    const entry = await skillEntry(name, tree, { baseUri: SKILL_URI_SCHEME });
    entries.push(entry);
    for (const [relative, text] of Object.entries(tree)) files.set(`${SKILL_URI_SCHEME}${name}/${relative}`, text);
  }
  entries.sort((a, b) => a.uri.localeCompare(b.uri));
  const byUri = new Map(entries.map((entry) => [entry.uri, entry]));
  const extension = new SkillsExtension({
    source: {
      list: async () => ({ skills: [...entries] }),
      get: async (uri) => byUri.get(uri),
      read: async (uri) => {
        const text = files.get(uri);
        return text === undefined ? undefined : { text, mimeType: mimeTypeOf(uri) };
      },
    },
  });
  return { entries, files, extension };
}

/**
 * The skills shipped with this package, or null when the package has none (an incomplete install) or they do not
 * load. Never throws: the tools work without skills.
 */
export async function loadShippedSkills(): Promise<ServedSkills | null> {
  try {
    const skills = await loadServedSkills(path.join(findAssetsDir(), 'agents', 'skills'));
    // An install that lost the SKILL.md files must not declare the extension and then list nothing.
    if (skills.entries.length === 0) throw new Error('agents/skills holds no SKILL.md');
    logger.info('Serving skills over MCP', { skills: skills.entries.map((entry) => entry.frontmatter.name) });
    return skills;
  } catch (error) {
    logger.warn('Skills are not served: the shipped skills could not be loaded', { message: (error as Error).message });
    return null;
  }
}

/** True for a URI in the skill scheme, whatever its case (URI schemes are case-insensitive), served or not. */
export function isSkillUri(uri: string): boolean {
  return /^skill:\/\//i.test(uri);
}

/** The capability a low-level `Server` declares to serve skills. */
export const SKILLS_CAPABILITY = { [SKILLS_EXTENSION_ID]: {} } as const;

const ListParams = z.object({ cursor: z.string().optional() }).passthrough().optional();
const GetParams = z.object({ uri: z.string() }).passthrough();

/**
 * Serves `skills` on a low-level `Server` (the gateway's), which cannot take an `McpServer` extension. The server
 * must declare {@link SKILLS_CAPABILITY} under `capabilities.extensions`, and its `resources/read` handler must
 * answer skill URIs with {@link readSkillResource}.
 */
export function serveSkillsOnLowLevelServer(server: Server, skills: ServedSkills): void {
  const cacheFields = (): { ttlMs?: number; cacheScope?: 'private' } => {
    const version = server.getNegotiatedProtocolVersion() ?? '';
    return version >= FIRST_MODERN_REVISION ? { ttlMs: 0, cacheScope: 'private' } : {};
  };
  server.setRequestHandler(SKILLS_LIST_METHOD, { params: ListParams }, async (params) => {
    // One page holds every skill, so the only cursor a client can have is one this server never gave out.
    if (params?.cursor !== undefined) throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid cursor');
    return { skills: [...skills.entries], ...cacheFields() };
  });
  server.setRequestHandler(SKILLS_GET_METHOD, { params: GetParams }, async (params) => {
    const skill = skills.entries.find((entry) => entry.uri === params.uri);
    if (!skill) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `No skill is served at ${params.uri}`);
    return { skill, ...cacheFields() };
  });
}

/** The `resources/read` answer for a skill file; a URI that is not a served file is an error. */
export function readSkillResource(skills: ServedSkills | null, uri: string): ReadResourceResult {
  const text = skills?.files.get(uri);
  if (text === undefined) throw new ResourceNotFoundError(uri);
  return { contents: [{ uri, mimeType: mimeTypeOf(uri), text }] };
}
