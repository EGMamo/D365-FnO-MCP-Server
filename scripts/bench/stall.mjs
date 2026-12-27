#!/usr/bin/env node
/**
 * Stall probe for a running server (`npm run bench:stall`): how long cheap calls wait while a heavy call runs.
 * Zero dependencies; it talks to /mcp as a 2025-era client over two sessions.
 *
 *   D365_STALL_API_KEY=<key> node scripts/bench/stall.mjs --url https://<host> --mode candidates [--repeat 2]
 *   D365_STALL_API_KEY=<key> node scripts/bench/stall.mjs --url https://<host> --mode stall --heavy "sod all"
 *       [--pings 30] [--interval 200] [--heavyCalls 3] [--calls <file.json>]
 *
 * `candidates` times every call of the list once per --repeat, to see which are heavy on that server. `stall` sends a
 * cheap call every --interval ms, first alone, then while --heavy runs --heavyCalls times in a row, and prints the
 * p50, p95 and max of the cheap calls for both. The default list names objects of the standard application;
 * --calls replaces it with a JSON list of [label, tool, arguments]. The key is read from D365_STALL_API_KEY (or the
 * file named by D365_STALL_API_KEY_FILE) and never printed. Mind the server's rate limit (500 requests per 15
 * minutes per address by default).
 */
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
const key = (process.env.D365_STALL_API_KEY ?? (process.env.D365_STALL_API_KEY_FILE ? fs.readFileSync(process.env.D365_STALL_API_KEY_FILE, 'utf8') : '')).trim();
if (!key || !args.url || !['candidates', 'stall'].includes(args.mode)) {
  console.error('Usage: D365_STALL_API_KEY=<key> node scripts/bench/stall.mjs --url <https://host> --mode candidates|stall [--heavy <label>]');
  process.exit(2);
}
const url = `${args.url.replace(/\/+$/, '')}/mcp`;

async function rpc(session, method, params, id) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-api-key': key };
  if (session) { headers['mcp-session-id'] = session; headers['mcp-protocol-version'] = '2025-06-18'; }
  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params }) });
  const text = await response.text();
  if (id === undefined) return { response };
  let message = null;
  if (/event-stream/.test(response.headers.get('content-type') ?? '')) {
    for (const event of text.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n');
      if (!data) continue;
      try { const parsed = JSON.parse(data); if (parsed.id === id) message = parsed; } catch { /* next */ }
    }
  } else {
    try { message = JSON.parse(text); } catch { message = { error: { message: `HTTP ${response.status}: ${text.slice(0, 200)}` } }; }
  }
  return { response, message: message ?? { error: { message: `HTTP ${response.status}: ${text.slice(0, 200)}` } }, bytes: text.length };
}

let nextId = 1;
async function open() {
  const { response, message } = await rpc(null, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'stall-probe', version: '1' } }, nextId++);
  const session = response.headers.get('mcp-session-id');
  if (!session) throw new Error(`no session: ${JSON.stringify(message).slice(0, 300)}`);
  await rpc(session, 'notifications/initialized', {});
  return session;
}
async function close(session) {
  await fetch(url, { method: 'DELETE', headers: { 'x-api-key': key, 'mcp-session-id': session } }).catch(() => {});
}
async function call(session, name, toolArgs) {
  const t = performance.now();
  const { message, bytes } = await rpc(session, 'tools/call', { name, arguments: toolArgs }, nextId++);
  const ms = performance.now() - t;
  const text = message.result?.content?.[0]?.text ?? '';
  const failed = Boolean(message.error || message.result?.isError);
  return { ms, bytes, failed, note: failed ? (message.error?.message ?? text).slice(0, 160) : '' };
}

const DEFAULT_CALLS = [
  ["cheap enum", "get_enum_values", {"enumName": "NoYes"}],
  ["table schema big", "get_table_schema", {"tableName": "SalesTable"}],
  ["search_symbols hit", "search_symbols", {"query": "SalesTable"}],
  ["search_symbols miss", "search_symbols", {"query": "zzqxnotathing"}],
  ["search_symbols typo", "search_symbols", {"query": "SalesTabel"}],
  ["search_labels hit", "search_labels", {"query": "customer account"}],
  ["search_labels miss", "search_labels", {"query": "zzqxnotathing"}],
  ["search_labels_fts", "search_labels_fts", {"query": "customer account"}],
  ["find_in_client", "find_in_client", {"query": "credit limit"}],
  ["resolve_business_term", "resolve_business_term", {"term": "sales order"}],
  ["find_message_source", "find_message_source", {"text": "Account number for transaction type Sales order does not exist"}],
  ["search_code plain", "search_code", {"query": "ttsbegin"}],
  ["search_code rare", "search_code", {"query": "zzqxnotathing"}],
  ["search_code regex", "search_code", {"query": "select\\s+forupdate\\s+\\w+\\s+where", "regex": true}],
  ["find_field_access", "find_field_access", {"table": "CustTable", "field": "AccountNum"}],
  ["find_references", "find_references", {"name": "CustTable"}],
  ["find_usages", "find_usages", {"name": "CustTable"}],
  ["analyze_impact", "analyze_impact", {"name": "CustTable", "type": "Table"}],
  ["find_extensions", "find_extensions", {"name": "SalesTable", "type": "Table"}],
  ["class hierarchy Object", "get_class_hierarchy", {"className": "RunBaseBatch"}],
  ["element xml big", "get_element_xml", {"name": "SalesTable", "type": "Form"}],
  ["method source", "get_method_source", {"objectName": "SalesTable", "objectType": "Table", "methodName": "validateWrite"}],
  ["security path", "find_security_path", {"objectName": "SalesTable", "objectType": "Form"}],
  ["diff_roles", "diff_roles", {"roleA": "LedgerAccountant", "roleB": "LedgerAccountingManager"}],
  ["sod all", "analyze_sod_conflicts", {"presets": ["all"]}],
  ["entities for table", "find_entities_for_table", {"table": "CustTable"}],
  ["entity relationships", "get_entity_relationships", {"entity": "SalesOrderHeaderV2Entity", "depth": 2}],
  ["odata readiness", "check_entity_odata_readiness", {"entityName": "SalesOrderHeaderV2Entity"}],
  ["list_objects", "list_objects", {"type": "Class", "limit": 200}],
  ["verify names", "verify_xpp_names", {"source": "public void foo(){ SalesTable s; CustTabel c; s.SalesIdd = '1'; select firstonly c where c.AccountNum == s.CustAccount; SalesTableTyp t = s.type(); }"}],
];
const CANDIDATES = args.calls ? JSON.parse(fs.readFileSync(args.calls, 'utf8')) : DEFAULT_CALLS;
const CHEAP = [
  ['get_enum_values', { enumName: 'NoYes' }],
  ['get_table_schema', { tableName: 'CustGroup' }],
  ['resolve_label', { labelId: '@SYS1' }],
];
const pct = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
const stats = (times) => { const s = [...times].sort((a, b) => a - b); return { n: s.length, p50: Math.round(pct(s, 50)), p95: Math.round(pct(s, 95)), max: Math.round(s.at(-1) ?? 0) }; };

if (args.mode === 'candidates') {
  const session = await open();
  for (const [label, name, toolArgs] of CANDIDATES) {
    const runs = [];
    for (let i = 0; i < Number(args.repeat ?? 2); i++) runs.push(await call(session, name, toolArgs));
    console.log(JSON.stringify({ label, name, ms: runs.map((r) => Math.round(r.ms)), bytes: runs[0].bytes, failed: runs.some((r) => r.failed), note: runs.find((r) => r.note)?.note ?? '' }));
  }
  await close(session);
} else {
  const heavy = CANDIDATES.find(([label]) => label === args.heavy);
  if (!heavy) throw new Error(`no candidate ${args.heavy}`);
  const pings = Number(args.pings ?? 40);
  const interval = Number(args.interval ?? 150);
  const [pinger, worker] = [await open(), await open()];
  for (const [name, a] of CHEAP) { const r = await call(pinger, name, a); if (r.failed) throw new Error(`${name}: ${r.note}`); }
  const pingRun = async (until) => {
    const times = []; const pending = [];
    for (let i = 0; until ? !until.done : i < pings; i++) {
      const [name, a] = CHEAP[i % CHEAP.length];
      pending.push(call(pinger, name, a).then((r) => { times.push(r.ms); if (r.failed) times.failed = (times.failed ?? 0) + 1; }));
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
    await Promise.all(pending);
    return times;
  };
  const alone = await pingRun(null);
  const flag = { done: false };
  const heavyTimes = [];
  const heavyRun = (async () => {
    for (let i = 0; i < Number(args.heavyCalls ?? 3); i++) { const r = await call(worker, heavy[1], heavy[2]); heavyTimes.push(Math.round(r.ms)); if (r.failed) heavyTimes.note = r.note; }
    flag.done = true;
  })();
  const loaded = await pingRun(flag);
  await heavyRun;
  console.log(JSON.stringify({ heavy: args.heavy, heavyMs: heavyTimes, heavyNote: heavyTimes.note ?? '', alone: stats(alone), withHeavy: stats(loaded), failedPings: (alone.failed ?? 0) + (loaded.failed ?? 0) }));
  await close(pinger); await close(worker);
}
