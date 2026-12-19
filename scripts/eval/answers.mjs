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
//
// Options: --cases <file> --case <id,...> --guidance none,repo (default both) --repeat <n> --out <dir> --model <id>
// The client runs in an empty temporary git repository, with only the d365-fno server registered and its shell and
// web tools denied. Raw output is kept under --out so a run can be scored again after the scorer changes.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SERVER_NAME, parseClaudeStreamJson, parseCopilotJsonl, renderMarkdown, scoreRun, extractXpp } from './answers-lib.mjs';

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
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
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

/** An empty git repository, with the guidance installed when asked: the folder the client runs in. */
function workspace(base, name, guidance, client) {
  const dir = path.join(base, name);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  if (guidance === 'repo') {
    const cli = path.join(root, 'dist', 'src', 'index.js');
    if (!fs.existsSync(cli)) fail('run npm run build first (install-guidance comes from dist)');
    const r = spawnSync(process.execPath, [cli, 'install-guidance', '--repo', dir, '--client', client], { encoding: 'utf8' });
    if (r.status !== 0) fail(`install-guidance failed: ${r.stderr || r.stdout}`);
  }
  return dir;
}

function runCopilot(dir, prompt, url, headers, flags) {
  const config = { mcpServers: { [SERVER_NAME]: { type: 'http', url, headers, tools: ['*'] } } };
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

function runClaude(dir, prompt, url, headers, flags) {
  const config = { mcpServers: { [SERVER_NAME]: { type: 'http', url, headers } } };
  const args = [
    '-p', prompt,
    '--mcp-config', JSON.stringify(config), '--strict-mcp-config',
    '--output-format', 'stream-json', '--verbose',
    '--allowedTools', `mcp__${SERVER_NAME}`, 'Skill', 'Read', 'Grep', 'Glob',
    '--disallowedTools', 'Bash', 'WebFetch', 'WebSearch', 'Edit', 'Write',
    ...(flags.model ? ['--model', flags.model] : []),
  ];
  return spawnSync(flags['client-bin'] ?? 'claude', args, { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60_000, input: '' });
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const rescoreDir = typeof flags.rescore === 'string' ? path.resolve(flags.rescore) : null;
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
  let meta;
  if (rescore) {
    meta = JSON.parse(fs.readFileSync(path.join(rescore, 'meta.json'), 'utf8'));
    if (flags.url) meta.url = flags.url;
  } else {
    if (typeof flags.url !== 'string') fail('--url <server or gateway /mcp URL> is required');
    const client = flags.client ?? 'copilot';
    if (!['copilot', 'claude'].includes(client)) fail('--client is copilot or claude');
    meta = { client, url: flags.url, started: new Date().toISOString(), model: flags.model ?? null };
  }
  const outDir = rescore ?? path.resolve(flags.out ?? path.join(root, 'evals', 'answers', 'out', meta.started.replace(/[:.]/g, '-')));
  fs.mkdirSync(path.join(outDir, 'raw'), { recursive: true });

  let server = null;
  try {
    server = await connect(meta.url, headers);
  } catch (err) {
    console.error(`eval:answers: cannot reach ${meta.url} (${err.message}); names in code are not checked, so answers with X++ fail.`);
  }

  // A rescore uses the settings the run was made with, so that no repetition is left out of the new report.
  const guidances = rescore && meta.guidances ? meta.guidances : String(flags.guidance ?? 'none,repo').split(',');
  const savedRepeat = () =>
    Math.max(1, ...fs.readdirSync(path.join(outDir, 'raw')).map((f) => Number(/--(\d+)\.jsonl$/.exec(f)?.[1] ?? 0)));
  const repeat = rescore ? (meta.repeat ?? savedRepeat()) : Math.max(1, Number(flags.repeat ?? 1));
  if (!rescore) {
    meta.guidances = guidances;
    meta.repeat = repeat;
    fs.writeFileSync(path.join(outDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
    fs.writeFileSync(path.join(outDir, 'cases.json'), `${JSON.stringify({ cases: allCases }, null, 2)}\n`);
  }
  const parse = meta.client === 'claude' ? parseClaudeStreamJson : parseCopilotJsonl;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-answers-'));
  const rows = [];
  for (const testCase of cases) {
    for (const guidance of guidances) {
      for (let n = 1; n <= repeat; n++) {
        const tag = `${testCase.id}--${guidance}--${n}`;
        const rawFile = path.join(outDir, 'raw', `${tag}.jsonl`);
        if (!rescore) {
          const dir = workspace(base, tag, guidance, meta.client);
          console.error(`running ${tag} ...`);
          const started = Date.now();
          const r = (meta.client === 'claude' ? runClaude : runCopilot)(dir, testCase.prompt, meta.url, headers, flags);
          if (r.error) fail(`${meta.client} did not run: ${r.error.message}`);
          fs.writeFileSync(rawFile, r.stdout ?? '');
          if (r.stderr) fs.writeFileSync(path.join(outDir, 'raw', `${tag}.stderr.txt`), r.stderr);
          console.error(`  done in ${Math.round((Date.now() - started) / 1000)} s`);
        } else if (!fs.existsSync(rawFile)) continue;
        const run = parse(fs.readFileSync(rawFile, 'utf8'));
        const verified = await verifyAnswer(server, run.answer);
        const row = { ...scoreRun(testCase, run, verified), guidance, repeat: n };
        rows.push(row);
        fs.writeFileSync(path.join(outDir, 'raw', `${tag}.answer.md`), run.answer);
      }
    }
  }
  await server?.close();
  if (rows.length === 0) fail(rescore ? `no saved output in ${rescore} matches the cases; the reports were left as they were` : 'no case ran');
  fs.rmSync(base, { recursive: true, force: true });
  fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify({ meta, rows }, null, 2)}\n`);
  const md = renderMarkdown(rows, meta);
  fs.writeFileSync(path.join(outDir, 'report.md'), md);
  process.stdout.write(md);
  console.error(`\nReport: ${path.join(outDir, 'report.md')}`);
  const withGuidance = rows.filter((r) => r.guidance === 'repo');
  process.exit(withGuidance.length > 0 && withGuidance.some((r) => !r.pass) ? 2 : 0);
}

main().catch((err) => fail(err.stack ?? String(err)));
