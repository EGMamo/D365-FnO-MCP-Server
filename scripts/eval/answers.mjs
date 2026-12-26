#!/usr/bin/env node
// Answer-quality check: asks a real AI client the plain-language questions in evals/answers/cases.json, with and
// without the guidance files install-guidance writes, and scores each answer: did the client call the d365-fno tools,
// does the answer name the classes and methods a grounded answer needs, and does its X++ use only names the index has
// (checked with verify_xpp_names on the same server).
//
// Needs a running server or gateway, and a signed-in client CLI (GitHub Copilot CLI by default, or Claude Code).
//
//   npm run build
//   npm run eval:answers -- --url http://127.0.0.1:3101/mcp --token-file .d365/gateway-token
//   npm run eval:answers -- --url https://<app>.azurewebsites.net/mcp --api-key-file key.txt --client claude
//   npm run eval:answers -- --rescore evals/answers/out/<run>     (score saved raw output again, no client)
//   npm run eval:answers -- --resume evals/answers/out/<run>      (run again only what is missing or did not finish)
//
// Options: --cases <file> --case <id,...> --guidance none,repo (default both) --repeat <n> --out <dir> --model <id>
// --guidance noserver asks the client with no d365-fno server and no guidance files at all: the baseline for comparing
// answers, cost and time with and without this project. The server is still needed, to check the names in the answers.
// --guidance sdkfolder --sdk-dir <folder> is the same baseline with the standard application's source at hand: the
// client (Claude Code only) may search and read that folder, the way a developer would open it next to the question.
// --expect <text>: stop before the first client run unless the text is in what the client will see (see findExpected).
// The client runs in an empty temporary git repository, with only the d365-fno server registered and its shell and
// web tools denied. Raw output is kept under --out so a run can be scored again after the scorer changes.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { GUIDANCES, SDK_FOLDER, SERVER_NAME, sdkFolderNote, usesServer, parseClaudeStreamJson, parseCopilotJsonl, renderMarkdown, scoreRun, extractXpp } from './answers-lib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const [k, v] = a.slice(2).split('=', 2);
    if (v !== undefined) flags[k] = v;
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
    else flags[k] = true;
  }
  return flags;
}

function fail(message) {
  console.error(`eval:answers: ${message}`);
  process.exit(1);
}

function headersFrom(flags) {
  if (flags['token-file']) return { Authorization: `Bearer ${fs.readFileSync(flags['token-file'], 'utf8').trim()}` };
  if (flags['api-key-file']) return { 'X-API-Key': fs.readFileSync(flags['api-key-file'], 'utf8').trim() };
  if (process.env.D365_EVAL_TOKEN) return { Authorization: `Bearer ${process.env.D365_EVAL_TOKEN}` };
  return {};
}

async function connect(url, headers) {
  const client = new Client({ name: 'eval-answers', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  return client;
}

async function verifyAnswer(client, answer) {
  const code = extractXpp(answer).join('\n\n');
  if (!client || !code.trim()) return null;
  try {
    const res = await client.callTool({ name: 'verify_xpp_names', arguments: { source: code } });
    if (res.isError) return null;
    // The check is the first text block; a server can append others (a size note), which are not part of it.
    const first = (res.content ?? []).find((c) => c.type === 'text');
    const parsed = JSON.parse(first?.text ?? '');
    // Anything that is not a check result means the names were not checked, never that none are missing.
    return Array.isArray(parsed?.missing) ? parsed : null;
  } catch {
    return null;
  }
}

/** What the client is steered by, as one hash: the commit plus every change to the files that reach it. */
function steeringTree() {
  const paths = ['src', 'agents', 'd365-fno-assistant-knowledge'];
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? r.stdout : '';
  };
  const hash = createHash('sha256').update(git('rev-parse', 'HEAD')).update(git('diff', 'HEAD', '--', ...paths));
  for (const file of git('ls-files', '-z', '--others', '--exclude-standard', '--', ...paths).split('\0').filter(Boolean)) {
    hash.update(file).update(fs.readFileSync(path.join(root, file)));
  }
  return hash.digest('hex').slice(0, 16);
}

/** Where `text` reaches the client: the server's instructions, a tool, the task guidance of a case, or a guidance file. */
async function findExpected(server, cases, guidanceDir, text) {
  const places = [];
  if ((server.getInstructions() ?? '').includes(text)) places.push('server instructions');
  for (const tool of (await server.listTools()).tools) {
    if ([tool.description ?? '', JSON.stringify(tool.inputSchema)].some((s) => s.includes(text))) places.push(`tool ${tool.name}`);
  }
  for (const testCase of cases) {
    const res = await server.callTool({ name: 'get_task_guidance', arguments: { task: testCase.prompt } }).catch(() => null);
    // The result is JSON text, so the phrase is looked for as JSON spells it too.
    const spelled = [text, JSON.stringify(text).slice(1, -1)];
    if (res?.content?.some((c) => c.type === 'text' && spelled.some((s) => c.text.includes(s)))) places.push(`get_task_guidance for ${testCase.id}`);
  }
  if (guidanceDir) {
    for (const entry of fs.readdirSync(guidanceDir, { recursive: true, withFileTypes: true })) {
      const file = path.join(entry.parentPath, entry.name);
      if (entry.isFile() && fs.readFileSync(file, 'utf8').includes(text)) places.push(path.relative(guidanceDir, file));
    }
  }
  return places;
}

/** An empty git repository, with the guidance installed when asked: the folder the client runs in. */
function workspace(base, name, guidance, client, sdkDir) {
  const dir = path.join(base, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  if (guidance === 'repo') {
    const cli = path.join(root, 'dist', 'src', 'index.js');
    if (!fs.existsSync(cli)) fail('run npm run build first (install-guidance comes from dist)');
    const r = spawnSync(process.execPath, [cli, 'install-guidance', '--repo', dir, '--client', client], { encoding: 'utf8' });
    if (r.status !== 0) fail(`install-guidance failed: ${r.stderr || r.stdout}`);
  }
  if (guidance === SDK_FOLDER) fs.writeFileSync(path.join(dir, 'CLAUDE.md'), sdkFolderNote(sdkDir));
  return dir;
}

/**
 * What `install-guidance --user` leaves in the home folder (the block it writes says "d365-fno-mcp guidance", its
 * skills are named d365-*): a client loads these in every folder, so a baseline run would not be without this project.
 */
function personalGuidance(home = os.homedir()) {
  const found = [];
  for (const file of [path.join(home, '.claude', 'CLAUDE.md'), path.join(home, '.copilot', 'copilot-instructions.md')]) {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('d365-fno-mcp guidance')) found.push(file);
  }
  for (const dir of [path.join(home, '.claude', 'skills'), path.join(home, '.copilot', 'skills')]) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) if (name.startsWith('d365-')) found.push(path.join(dir, name));
  }
  return found;
}

/** The folder an sdkfolder run may search: --sdk-dir, or the one a resumed run was made with. Null when not asked for. */
function sdkFolder(guidances, meta, flags) {
  if (!guidances.includes(SDK_FOLDER)) return null;
  if (meta.client !== 'claude') fail('--guidance sdkfolder runs with --client claude only');
  const given = meta.sdkDir ?? flags['sdk-dir'];
  if (typeof given !== 'string') fail('--guidance sdkfolder needs --sdk-dir <folder with the standard application source>');
  const dir = path.resolve(given);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) fail(`--sdk-dir ${dir} is not a folder`);
  return dir;
}

function runCopilot(dir, prompt, url, headers, flags) {
  // No url: the client gets no server at all (--guidance noserver).
  const config = { mcpServers: url ? { [SERVER_NAME]: { type: 'http', url, headers, tools: ['*'] } } : {} };
  const args = [
    '-p', prompt,
    '--additional-mcp-config', JSON.stringify(config),
    '--disable-builtin-mcps',
    '--allow-all-tools', '--deny-tool', 'shell', '--deny-tool', 'web_fetch', '--deny-tool', 'write',
    '--no-ask-user', '--no-auto-update',
    '--output-format', 'json',
    ...(flags.model ? ['--model', flags.model] : []),
  ];
  return spawnSync(flags['client-bin'] ?? 'copilot', args, { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60_000, input: '' });
}

function runClaude(dir, prompt, url, headers, flags, sdkDir) {
  const config = { mcpServers: url ? { [SERVER_NAME]: { type: 'http', url, headers } } : {} };
  const args = [
    '-p', prompt,
    '--mcp-config', JSON.stringify(config), '--strict-mcp-config',
    '--output-format', 'stream-json', '--verbose',
    ...(sdkDir ? ['--add-dir', sdkDir] : []),
    '--allowedTools', ...(url ? [`mcp__${SERVER_NAME}`] : []), 'Skill', 'Read', 'Grep', 'Glob',
    '--disallowedTools', 'Bash', 'WebFetch', 'WebSearch', 'Edit', 'Write',
    ...(flags.model ? ['--model', flags.model] : []),
  ];
  return spawnSync(flags['client-bin'] ?? 'claude', args, { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60_000, input: '' });
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const resume = typeof flags.resume === 'string';
  const savedDir = resume ? flags.resume : flags.rescore;
  if (resume && flags.cases) fail('--resume keeps the cases of the run; use --cases with --rescore');
  const rescoreDir = typeof savedDir === 'string' ? path.resolve(savedDir) : null;
  // A rescore reads the cases the run saved, so a run made with --cases <file> is scored against the same cases.
  const savedCases = rescoreDir && !flags.cases ? path.join(rescoreDir, 'cases.json') : null;
  const casesFile = savedCases && fs.existsSync(savedCases) ? savedCases : (flags.cases ?? path.join(root, 'evals', 'answers', 'cases.json'));
  const allCases = JSON.parse(fs.readFileSync(casesFile, 'utf8')).cases;
  let cases = allCases;
  if (typeof flags.case === 'string') {
    const wanted = new Set(flags.case.split(','));
    cases = cases.filter((c) => wanted.has(c.id));
    if (cases.length === 0) fail(`no case named ${flags.case}`);
  }
  const headers = headersFrom(flags);
  const rescore = rescoreDir;
  const clientVersion = (client) => {
    const r = spawnSync(flags['client-bin'] ?? client, ['--version'], { encoding: 'utf8', timeout: 60_000 });
    if (r.error) fail(`${client} did not run: ${r.error.message}`);
    return r.stdout.trim().split(/\r?\n/)[0] ?? '';
  };
  let meta;
  if (rescore) {
    meta = JSON.parse(fs.readFileSync(path.join(rescore, 'meta.json'), 'utf8'));
    if (flags.url) meta.url = flags.url;
    if (resume) {
      // Half a run with one version of the guidance or client and half with another measures neither.
      if (meta.tree !== steeringTree()) fail('src, agents or the knowledge base changed since this run started; start a new run');
      if (meta.clientVersion !== clientVersion(meta.client)) fail(`${meta.client} is no longer ${meta.clientVersion}; start a new run`);
      if (meta.model) flags.model = meta.model;
      // A run made with --case asks only those questions, also when it is resumed.
      if (meta.cases) cases = cases.filter((c) => meta.cases.includes(c.id));
      if (cases.length === 0) fail(`this run was made for ${meta.cases.join(', ')} only`);
    }
  } else {
    if (typeof flags.url !== 'string') fail('--url <server or gateway /mcp URL> is required');
    const client = flags.client ?? 'copilot';
    if (!['copilot', 'claude'].includes(client)) fail('--client is copilot or claude');
    meta = { client, url: flags.url, started: new Date().toISOString(), model: flags.model ?? null, clientVersion: clientVersion(client), tree: steeringTree() };
  }
  const outDir = rescore ?? path.resolve(flags.out ?? path.join(root, 'evals', 'answers', 'out', meta.started.replace(/[:.]/g, '-')));
  fs.mkdirSync(path.join(outDir, 'raw'), { recursive: true });

  let server = null;
  try {
    server = await connect(meta.url, headers);
  } catch (err) {
    // Every answer with X++ would fail unchecked, so a run that costs model calls does not start.
    if (!rescore || resume) fail(`cannot reach ${meta.url} (${err.message}); no client was run`);
    console.error(`eval:answers: cannot reach ${meta.url} (${err.message}); names in code are not checked, so answers with X++ fail.`);
  }

  if (server && !(await verifyAnswer(server, '```xpp\nSalesTable salesTable;\n```'))) {
    if (!rescore || resume) fail(`verify_xpp_names does not answer on ${meta.url}; no client was run`);
    console.error('eval:answers: verify_xpp_names does not answer; names in code are not checked, so answers with X++ fail.');
  }

  // A rescore uses the settings the run was made with, so that no repetition is left out of the new report.
  const guidances = rescore && meta.guidances ? meta.guidances : String(flags.guidance ?? 'none,repo').split(',');
  const unknown = guidances.filter((g) => !GUIDANCES.includes(g));
  if (unknown.length > 0) fail(`--guidance is a list of ${GUIDANCES.join(', ')}; got ${unknown.join(', ')}`);
  // Only a run that asks the client needs the folder; a rescore reads saved answers.
  const sdkDir = rescore && !resume ? null : sdkFolder(guidances, meta, flags);
  if ((!rescore || resume) && guidances.some((g) => !usesServer(g))) {
    const personal = personalGuidance();
    if (personal.length > 0) fail(`a run without the server cannot start while this project's personal guidance is installed (${personal.join(', ')}); remove it with install-guidance --user --remove`);
  }
  const savedRepeat = () =>
    Math.max(1, ...fs.readdirSync(path.join(outDir, 'raw')).map((f) => Number(/--(\d+)\.jsonl$/.exec(f)?.[1] ?? 0)));
  const repeat = rescore ? (meta.repeat ?? savedRepeat()) : Math.max(1, Number(flags.repeat ?? 1));
  if (!rescore) {
    meta.guidances = guidances;
    meta.repeat = repeat;
    if (typeof flags.case === 'string') meta.cases = cases.map((c) => c.id);
    if (sdkDir) meta.sdkDir = sdkDir;
    fs.writeFileSync(path.join(outDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
    fs.writeFileSync(path.join(outDir, 'cases.json'), `${JSON.stringify({ cases: allCases }, null, 2)}\n`);
  }
  const parse = meta.client === 'claude' ? parseClaudeStreamJson : parseCopilotJsonl;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-answers-'));
  // The text can only reach a client that gets the server or the guidance files.
  if (typeof flags.expect === 'string' && !guidances.some(usesServer)) fail('--expect needs a guidance setting that gives the client the server (none or repo); no client was run');
  if (typeof flags.expect === 'string' && server) {
    const dir = guidances.includes('repo') ? workspace(base, 'expect', 'repo', meta.client) : null;
    const places = await findExpected(server, cases, dir, flags.expect);
    if (places.length === 0) fail('the --expect text reaches the client nowhere: rebuild, restart the server and check the text; no client was run');
    console.error(`eval:answers: the --expect text is in ${places.join(', ')}`);
  }
  const reachable = server !== null;
  const rows = [];
  for (const testCase of cases) {
    for (const guidance of guidances) {
      for (let n = 1; n <= repeat; n++) {
        const tag = `${testCase.id}--${guidance}--${n}`;
        const rawFile = path.join(outDir, 'raw', `${tag}.jsonl`);
        const finished = () => {
          if (!fs.existsSync(rawFile)) return false;
          const { exitCode, errors } = parse(fs.readFileSync(rawFile, 'utf8'));
          return exitCode === 0 && errors.length === 0;
        };
        if (!rescore || (resume && !finished())) {
          const dir = workspace(base, tag, guidance, meta.client, sdkDir);
          console.error(`running ${tag} ...`);
          const started = Date.now();
          const r = (meta.client === 'claude' ? runClaude : runCopilot)(dir, testCase.prompt, usesServer(guidance) ? meta.url : null, headers, flags, guidance === SDK_FOLDER ? sdkDir : null);
          if (r.error) fail(`${meta.client} did not run: ${r.error.message}`);
          fs.writeFileSync(rawFile, r.stdout ?? '');
          if (r.stderr) fs.writeFileSync(path.join(outDir, 'raw', `${tag}.stderr.txt`), r.stderr);
          console.error(`  done in ${Math.round((Date.now() - started) / 1000)} s`);
        } else if (!fs.existsSync(rawFile)) continue;
        const run = parse(fs.readFileSync(rawFile, 'utf8'));
        let verified = await verifyAnswer(server, run.answer);
        if (reachable && !verified && extractXpp(run.answer).length > 0) {
          // The process is blocked while the client runs, so the server may have closed the connection meanwhile.
          await server?.close().catch(() => {});
          server = await connect(meta.url, headers).catch(() => null);
          verified = await verifyAnswer(server, run.answer);
          if (!verified) console.error(`eval:answers: the names of ${tag} were not checked, so it fails; use --rescore when the server answers again`);
        }
        const row = { ...scoreRun(testCase, run, verified, { withoutServer: !usesServer(guidance) }), guidance, repeat: n };
        rows.push(row);
        fs.writeFileSync(path.join(outDir, 'raw', `${tag}.answer.md`), run.answer);
      }
    }
  }
  await server?.close();
  if (rows.length === 0) fail(rescore ? `no saved output in ${rescore} matches the cases; the reports were left as they were` : 'no case ran');
  fs.rmSync(base, { recursive: true, force: true });
  // The run is now scored against these cases, so they are the ones eval:climb and a later rescore must read.
  if (rescore && flags.cases) fs.writeFileSync(path.join(outDir, 'cases.json'), `${JSON.stringify({ cases: allCases }, null, 2)}\n`);
  meta.scorer = createHash('sha256').update(fs.readFileSync(new URL('./answers-lib.mjs', import.meta.url))).digest('hex').slice(0, 16);
  fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify({ meta, rows }, null, 2)}\n`);
  const md = renderMarkdown(rows, meta);
  fs.writeFileSync(path.join(outDir, 'report.md'), md);
  process.stdout.write(md);
  console.error(`\nReport: ${path.join(outDir, 'report.md')}`);
  const withGuidance = rows.filter((r) => r.guidance === 'repo');
  process.exit(withGuidance.length > 0 && withGuidance.some((r) => !r.pass) ? 2 : 0);
}

main().catch((err) => fail(err.stack ?? String(err)));
