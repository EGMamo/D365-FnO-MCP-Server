/**
 * Builds the tool server the way `serve` does (createMcpServer in src/server/start.ts), over a
 * read-only index, and connects an MCP client to it in-process. Calls go through the client, so a
 * measurement includes argument validation, the knowledge filter wrapper and JSON serialization,
 * not just the SQL.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

const load = (dist, rel) => import(pathToFileURL(path.join(dist, rel)).href);

/**
 * The 12 most-called tools (docs/plan-performance-features-intelligence.md, A1), plus search_code, and the arguments
 * each is called with, then the hit-path probes. `probe` comes from the corpus; `i` varies a call so repeated calls do
 * not all hit one cached page.
 *
 * `expect` says whether a call should find something. Several of the original probes time the miss path on purpose (a
 * label text nothing holds reads every candidate row), so their figures are the cost of "no result", not of a typical
 * answer. The `hit` probes ask for objects and text that exist, on the real-shaped objects of the corpus, so the bench
 * also reports what a found answer costs and how big it is. run.mjs counts the calls whose answer was empty.
 */
export function toolCalls(probe, units, packages = Math.max(1, Math.ceil(units / 250))) {
  const unit = (i) => (probe.unit + i * 37) % units;
  const real = (type, i) => (probe.real?.[type] ? `${probe.real[type]}_B${unit(i)}` : null);
  const calls = [
    // A name prefix: one probe table matches.
    ['search_symbols', 'hit', (i) => ({ query: `Bench${unit(i)}Tab` })],
    ['get_table_schema', 'hit', (i) => ({ tableName: `Bench${unit(i)}Table` })],
    // A text no label holds: the substring scan reads every row. A text that matches stops at `limit`
    // after a share of the rows that depends on the order the scan inserted the label files in, which
    // varies between runs, so its timing would too.
    ['search_labels', 'miss', (i) => ({ query: 'Unmatched label text', ...(i % 2 ? { language: 'en-US' } : {}) })],
    ['find_security_path', 'hit', (i) => ({ objectType: 'Form', objectName: `Bench${unit(i)}Form` })],
    ['get_security_object flatten', 'hit', (i) => ({ type: 'Role', name: `Bench${unit(i)}ClerkRole`, flatten: true })],
    ['check_entity_odata_readiness', 'hit', (i) => ({ entityName: `Bench${unit(i)}Entity` })],
    ['find_field_access', 'hit', () => ({ table: probe.hotTable, field: 'AccountNum' })],
    ['find_usages', 'hit', (i) => ({ name: i % 2 ? probe.hotTable : `Bench${unit(i)}Table`, type: 'Table' })],
    ['search_release_plans', 'hit', (i) => ({ query: ['ledger', 'warehouse', 'approval workflow'][i % 3] })],
    ['get_task_guidance', 'hit', () => ({ task: 'Add a batch job that posts vendor invoice journals and sends a workflow approval.' })],
    // Full packages only (the last one may hold a single unit), at offsets inside a full package's tables.
    ['list_objects', 'hit', (i) => (packages > 1
      ? { type: 'Table', package: `BenchPkg${i % (packages - 1)}`, offset: (i % 4) * Math.floor((probe.tablesPerPackage ?? 20) / 4) }
      : { type: 'Table', package: 'BenchPkg0', offset: 0 })],
    ['get_index_stats', 'hit', () => ({})],
    // Wave 3: a text every class mentions (the hot table field), first page of matches.
    ['search_code', 'hit', () => ({ query: 'hot.AccountNum' })],
    // Hit path on real-shaped objects (review QW2).
    ['search_symbols hit', 'hit', (i) => ({ query: real('Table', i) })],
    // Words taken from en-US labels in the built index (run.mjs fills probe.labelWords), so they exist at any size.
    ['search_labels hit', 'hit', (i) => ({ query: probe.labelWords?.length ? probe.labelWords[i % probe.labelWords.length] : null, language: 'en-US' })],
    ['get_table_schema real', 'hit', (i) => ({ tableName: real('Table', i) })],
    ['find_security_path real', 'hit', (i) => ({ objectType: 'Form', objectName: real('Form', i) })],
    ['get_class_hierarchy real', 'hit', (i) => ({ className: real('Class', i) })],
  ];
  return calls
    // A corpus without real-shaped objects of a type (an older corpus, or a profile without it) skips that probe.
    .filter(([, , args]) => !Object.values(args(0)).includes(null))
    .map(([label, expect, args]) => ({ label, tool: label.split(' ')[0], expect, args }));
}

/**
 * True when a tool answer holds no result: an empty list, an object whose result list is empty, a plain "not found"
 * text, or a text that opens with a zero count. Pass the first text block only: the knowledge filter appends its own. Used to count the calls of a `hit` probe that came back empty, which would make its timing a miss timing.
 */
export function isEmptyAnswer(text) {
  const trimmed = text.trim();
  if (trimmed === '' || trimmed === '[]' || trimmed === '{}') return true;
  // A short plain-text refusal ("No labels found", "Method x not found in Y."); JSON answers are checked below.
  if (!/^[[{]/.test(trimmed) && trimmed.length < 300 && /^no |\bnot found\b/i.test(trimmed)) return true;
  // A text answer that opens with a zero count ("0 release plan feature(s). ...") of any length.
  if (/^0 [a-z]/i.test(trimmed)) return true;
  try {
    const json = JSON.parse(trimmed);
    if (Array.isArray(json)) return json.length === 0;
    for (const key of ['matches', 'items', 'results', 'paths', 'usages', 'children', 'accesses', 'byMethod']) {
      const v = json?.[key];
      if (Array.isArray(v)) return v.length === 0;
      if (Array.isArray(v?.items)) return v.items.length === 0;
    }
  } catch {
    // Plain text with content.
  }
  return false;
}

/** Opens the index read-only, registers the read-only tools and returns a connected client. */
export async function connectToolServer(dist, dbFile, repoRoot) {
  const { clients, close } = await connectToolServers(dist, dbFile, repoRoot, 1);
  return { client: clients[0], close };
}

/**
 * `count` connected clients, each with its own McpServer, over one read-only connection: how the hosted server runs,
 * one McpServer per session sharing the index handle in one process. The concurrency probe uses it.
 */
export async function connectToolServers(dist, dbFile, repoRoot, count) {
  const [db, knowledge, filter, toolWrapper, fileTargets, codeQuality, docs, entities, generators, labels, metadata,
    releasePlans, security, semantic, queryPatterns, qp, telemetry, traces] = await Promise.all([
    load(dist, 'src/indexer/db.js'),
    load(dist, 'src/tools/knowledge.js'),
    load(dist, 'src/knowledge/filter.js'),
    load(dist, 'src/knowledge/toolWrapper.js'),
    load(dist, 'src/workspace/fileTargets.js'),
    load(dist, 'src/tools/codeQuality.js'),
    load(dist, 'src/tools/docs.js'),
    load(dist, 'src/tools/entities.js'),
    load(dist, 'src/tools/generators.js'),
    load(dist, 'src/tools/labels.js'),
    load(dist, 'src/tools/metadata.js'),
    load(dist, 'src/tools/releasePlans.js'),
    load(dist, 'src/tools/security.js'),
    load(dist, 'src/tools/semantic.js'),
    load(dist, 'src/tools/queryPatterns.js'),
    load(dist, 'src/knowledge/queryPatterns.js'),
    load(dist, 'src/tools/telemetry.js'),
    load(dist, 'src/tools/traces.js'),
  ]);

  // The result budget wrapper (src/tools/result.ts) exists from Wave 2 on; an older build is measured without it.
  const result = await load(dist, 'src/tools/result.js').catch(() => null);

  const handle = db.openDbReadOnly(dbFile);
  const knowledgeDir = knowledge.findKnowledgeDir(repoRoot);
  // Topic rules only: the embedding model is an optional download, and loading it would make the
  // get_task_guidance figure depend on whether this machine has it.
  const rules = await filter.KnowledgeFilter.create(knowledgeDir);
  // One McpServer per session, as httpTransport.ts creates them; all share `handle`.
  const build = () => {
    const session = new filter.KnowledgeSession();
    const server = new McpServer({ name: 'd365-fno-bench', version: '0.0.0' });
    const withBudget = (register) => (result ? result.registerWithResultBudget(server, register) : register());
    withBudget(() => toolWrapper.registerWithKnowledgeFilter(server, () => rules, () => {
      metadata.registerMetadataTools(server, handle, { sourceFilesAvailable: false });
      labels.registerLabelsTools(server, handle);
      semantic.registerSemanticTools(server, handle);
      queryPatterns.registerQueryPatternTools(server, handle, qp.loadQueryPatterns(qp.findQueryPatternsDir(knowledgeDir)));
      traces.registerTraceTools(server, handle);
      telemetry.registerTelemetryTools(server, handle);
      codeQuality.registerCodeQualityTools(server, handle);
      releasePlans.registerReleasePlanTools(server, handle);
      docs.registerDocsTools(server, handle);
      fileTargets.registerWithFileTargets(server, {
        customMetadataDir: '', targetModel: '', targetPackage: '', writableModels: [],
        workspaceDir: '', targetSolution: '', targetProject: '',
      }, () => {
        security.registerSecurityTools(server, handle);
        entities.registerEntityTools(server, handle);
        generators.registerGeneratorTools(server, handle);
      });
    }, session));
    withBudget(() => knowledge.registerTaskGuidanceTool(server, () => rules, session));
    return server;
  };

  const servers = [];
  const clients = [];
  for (let n = 0; n < count; n++) {
    const server = build();
    const client = new Client({ name: `d365-fno-bench-client-${n}`, version: '0.0.0' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    servers.push(server);
    clients.push(client);
  }
  return {
    clients,
    async close() {
      for (const client of clients) await client.close();
      for (const server of servers) await server.close();
      handle.close();
    },
  };
}
