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
 * each is called with. `probe` comes from the corpus; `i` varies a call so repeated calls do not
 * all hit one cached page.
 */
export function toolCalls(probe, units, packages = Math.max(1, Math.ceil(units / 250))) {
  const unit = (i) => (probe.unit + i * 37) % units;
  return [
    ['search_symbols', (i) => ({ query: `Bench${unit(i)}Tab` })],
    ['get_table_schema', (i) => ({ tableName: `Bench${unit(i)}Table` })],
    // A text no label holds: the substring scan reads every row. A text that matches stops at `limit`
    // after a share of the rows that depends on the order the scan inserted the label files in, which
    // varies between runs, so its timing would too.
    ['search_labels', (i) => ({ query: 'Unmatched label text', ...(i % 2 ? { language: 'en-US' } : {}) })],
    ['find_security_path', (i) => ({ objectType: 'Form', objectName: `Bench${unit(i)}Form` })],
    ['get_security_object flatten', (i) => ({ type: 'Role', name: `Bench${unit(i)}ClerkRole`, flatten: true })],
    ['check_entity_odata_readiness', (i) => ({ entityName: `Bench${unit(i)}Entity` })],
    ['find_field_access', () => ({ table: probe.hotTable, field: 'AccountNum' })],
    ['find_usages', (i) => ({ name: i % 2 ? probe.hotTable : `Bench${unit(i)}Table`, type: 'Table' })],
    ['search_release_plans', (i) => ({ query: ['ledger', 'warehouse', 'approval workflow'][i % 3] })],
    ['get_task_guidance', () => ({ task: 'Add a batch job that posts vendor invoice journals and sends a workflow approval.' })],
    ['list_objects', (i) => ({ type: 'Table', package: `BenchPkg${i % packages}`, offset: (i % 5) * 50 })],
    ['get_index_stats', () => ({})],
    // Wave 3: a text every class mentions (the hot table field), first page of matches.
    ['search_code', () => ({ query: 'hot.AccountNum' })],
  ].map(([label, args]) => ({ label, tool: label.split(' ')[0], args }));
}

/** Opens the index read-only, registers the read-only tools and returns a connected client. */
export async function connectToolServer(dist, dbFile, repoRoot) {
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
  const withBudget = (register) => (result ? result.registerWithResultBudget(server, register) : register());

  const handle = db.openDbReadOnly(dbFile);
  const knowledgeDir = knowledge.findKnowledgeDir(repoRoot);
  // Topic rules only: the embedding model is an optional download, and loading it would make the
  // get_task_guidance figure depend on whether this machine has it.
  const rules = await filter.KnowledgeFilter.create(knowledgeDir);
  const session = new filter.KnowledgeSession();
  const server = new McpServer({ name: 'd365-fno-bench', version: '0.0.0' });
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

  const client = new Client({ name: 'd365-fno-bench-client', version: '0.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return {
    client,
    async close() {
      await client.close();
      await server.close();
      handle.close();
    },
  };
}
