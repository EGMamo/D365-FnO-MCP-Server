#!/usr/bin/env node
/**
 * Drive this repo's Streamable HTTP MCP endpoint the way a client does.
 * Run with cwd = the repository root so `@modelcontextprotocol/client` resolves.
 *
 *   node mcp.mjs --url <mcpUrl> --auth bearer|api-key --secret-file <file> [--out <json>] list
 *   node mcp.mjs --url <mcpUrl> --auth bearer|api-key --secret-file <file> [--out <json>] call <tool> <jsonArgs>
 */
import fs from 'node:fs';
import path from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  if (i === -1) return fallback;
  return process.argv[i + 1];
}

const url = arg('--url');
const auth = arg('--auth');
const secretFile = arg('--secret-file');
const out = arg('--out');
const rest = process.argv.slice(2).filter((value, index, all) => {
  const flags = new Set(['--url', '--auth', '--secret-file', '--out']);
  if (flags.has(value)) return false;
  if (index > 0 && flags.has(all[index - 1])) return false;
  return true;
});
const command = rest[0];

if (!url || !auth || !secretFile || !command) {
  console.error('Usage: node mcp.mjs --url <mcpUrl> --auth bearer|api-key --secret-file <file> [--out <json>] list|call ...');
  process.exit(2);
}

const secret = fs.readFileSync(secretFile, 'utf8').trim();
if (secret.length < 32) {
  console.error('Secret file is missing or shorter than 32 characters.');
  process.exit(1);
}

const headers =
  auth === 'bearer'
    ? { Authorization: `Bearer ${secret}` }
    : auth === 'api-key'
      ? { 'X-API-Key': secret }
      : null;
if (!headers) {
  console.error('--auth must be bearer or api-key');
  process.exit(2);
}

const client = new Client({ name: 'verify-d365-fno', version: '1.0.0' });
await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));

let payload;
try {
  if (command === 'list') {
    const listed = await client.listTools();
    payload = { command: 'list', url, tools: listed.tools.map((tool) => tool.name).sort() };
  } else if (command === 'call') {
    const name = rest[1];
    const rawArgs = rest[2] ?? '{}';
    if (!name) {
      console.error('call needs a tool name');
      process.exit(2);
    }
    const args = JSON.parse(rawArgs);
    const result = await client.callTool({ name, arguments: args });
    payload = {
      command: 'call',
      url,
      tool: name,
      arguments: args,
      isError: result.isError === true,
      content: result.content,
    };
  } else {
    console.error(`Unknown mcp command: ${command}`);
    process.exit(2);
  }
} finally {
  await client.close();
}

const text = `${JSON.stringify(payload, null, 2)}\n`;
if (out) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, text);
}
process.stdout.write(text);
if (payload.isError) process.exit(1);
