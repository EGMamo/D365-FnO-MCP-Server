/**
 * Golden-master test: every read-only, index-backed tool is called over the fixture model in
 * `tests/fixtures/golden` and its output is compared with the files in `tests/__golden__`.
 *
 * A diff here means a tool's answer changed. When the change is intended, regenerate the files with
 * `npm run test:golden:update` and commit them with the change, so the review shows the exact output
 * difference. A new read-only tool must get at least one case in `CASES` (or a reason in `SKIPPED`).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import path from 'path';
import { fileURLToPath } from 'url';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Database } from '../src/indexer/db.js';
import { openDb } from '../src/indexer/db.js';
import { buildIndex } from '../src/indexer/buildIndex.js';
import { setSourceFileReads } from '../src/indexer/sourceFiles.js';
import { registerMetadataTools } from '../src/tools/metadata.js';
import { registerLabelsTools } from '../src/tools/labels.js';
import { registerSemanticTools } from '../src/tools/semantic.js';
import { registerSecurityTools } from '../src/tools/security.js';
import { registerEntityTools } from '../src/tools/entities.js';
import { registerCodeQualityTools } from '../src/tools/codeQuality.js';
import { registerGeneratorTools } from '../src/tools/generators.js';
import { registerQueryPatternTools } from '../src/tools/queryPatterns.js';
import { registerTraceTools } from '../src/tools/traces.js';
import { registerTelemetryTools } from '../src/tools/telemetry.js';
import { registerReleasePlanTools } from '../src/tools/releasePlans.js';
import { registerDocsTools } from '../src/tools/docs.js';

// glob walks folders concurrently, so files reach the indexer in a different order on every run and
// row ids (which break ties in several tools' ordering) change with it. Sorting the scan by path
// makes the index, and so every snapshot, the same on every run and machine.
vi.mock('../src/indexer/scanner.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/indexer/scanner.js')>();
  return {
    ...actual,
    async *scanPackagesDir(...args: Parameters<typeof actual.scanPackagesDir>) {
      const files = [];
      for await (const file of actual.scanPackagesDir(...args)) files.push(file);
      const key = (file: { filePath: string }) => file.filePath.replace(/\\/g, '/');
      files.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
      yield* files;
    },
  };
});

const testDir = path.dirname(fileURLToPath(import.meta.url));
const fixtureRoot = path.join(testDir, 'fixtures', 'golden');
const goldenDir = path.join(testDir, '__golden__');

interface ToolResult {
  content: { type: string; text: string }[];
  isError?: boolean;
}
type Handler = (args: Record<string, unknown>, extra?: unknown) => Promise<ToolResult>;

type Args = Record<string, unknown>;

/**
 * Calls per tool. Keep them few and representative: one hit, and one miss or edge case where the
 * tool has distinct behaviour for it. Names must exist in `tests/fixtures/golden` unless the case is
 * about a miss.
 */
const CASES: Record<string, Args[]> = {
  // metadata
  get_usage_snapshot_status: [{}],
  search_symbols: [
    { query: 'GoldCust' },
    { query: 'AccountNum', type: 'Table' },
    { query: 'post', explain: true },
    { query: 'customer', limit: 5 },
    { query: 'NoSuchThing' },
    { query: 'GoldCustTable.validateWrite' },
    { query: 'GoldCustTable.Ext' },
    { query: 'GoldCust*.p*', explain: true },
    { query: 'GoldCustTable.GoldenExt' },
    { query: 'GoldCustTrans.*', type: 'Table' },
    // A member the object does not have: its closest members, marked similar.
    { query: 'GoldCustTable.validateWirte' },
    { query: 'GoldCustTable.validateWirte', explain: true },
    // An explained miss still carries the next-step hint.
    { query: 'NoSuchThing', explain: true },
  ],
  get_table_schema: [{ tableName: 'GoldCustTable' }, { tableName: 'GoldCustTrans' }, { tableName: 'GoldCustTabel' }],
  get_class_hierarchy: [{ className: 'GoldCustPosting' }, { className: 'GoldCustPostingBase' }],
  get_method_signature: [
    { className: 'GoldCustPosting', methodName: 'post' },
    { className: 'GoldCustPosting', methodName: 'parmAccountNum' },
    { className: 'GoldCustPosting', methodName: 'missing' },
    { className: 'GoldCustPosting', methodName: 'pots' },
    // A table method.
    { className: 'GoldCustTable', methodName: 'validateWrite' },
  ],
  find_extensions: [
    { name: 'GoldCustTable' },
    { name: 'GoldCustPosting', type: 'Class', member: 'post' },
    { name: 'GoldCustTable', type: 'Form', element: 'PostButton' },
    { name: 'GoldCustTabel' },
  ],
  find_references: [{ name: 'GoldCustTable' }, { name: 'GoldCustPosting', type: 'Class' }],
  analyze_impact: [
    { name: 'GoldCustTable', type: 'Table' },
    { name: 'GoldCustAccount', type: 'Edt' },
  ],
  find_usages: [{ name: 'GoldCustTable' }, { name: 'GoldCustPosting', method: 'post' }],
  get_enum_values: [{ enumName: 'GoldCustStatus' }],
  get_edt_details: [{ edtName: 'GoldCustAccount' }],
  get_form_datasources: [{ formName: 'GoldCustTable' }],
  get_query_datasources: [{ queryName: 'GoldCustQuery' }],
  get_data_entity_details: [{ entityName: 'GoldCustomerEntity' }, { entityName: 'GoldCustomer' }],
  get_element_xml: [{ name: 'GoldCustStatus', type: 'Enum' }],
  list_objects: [{}, { type: 'Class' }, { package: 'GoldenExt' }],
  list_packages: [{}],
  list_models: [{}],
  get_index_staleness: [{}],
  get_index_stats: [{}],
  // labels
  resolve_label: [{ labelId: '@GoldLabels:CustBlocked' }, { labelId: '@GoldLabels:Missing' }],
  search_labels: [{ query: 'blocked' }, { query: 'Debitor', language: 'de' }],
  resolve_label_by_language: [{ labelId: '@GoldLabels:CustTable', language: 'de' }],
  search_labels_fts: [{ query: 'customer blocked' }, { query: 'posting failed' }],
  find_message_source: [
    { text: 'Customer US-1001 is blocked and cannot be updated.' },
    { text: 'Error: Posting failed for the customer. Contact your administrator.' },
    { text: 'Debitor 4711 ist gesperrt und kann nicht aktualisiert werden.', language: 'de' },
    { text: 'customer blocked' },
    { text: 'Something entirely unrelated happened' },
  ],
  // semantic
  get_entity_relationships: [{ entity: 'GoldCustomerEntity' }, { entity: 'GoldCustomers', includeIncoming: true }],
  resolve_business_term: [{ term: 'customer' }, { term: 'credit limit' }],
  // security
  get_security_object: [
    { type: 'Role', name: 'GoldCustClerk', flatten: true },
    { type: 'Privilege', name: 'GoldCustTableMaintain' },
  ],
  find_security_path: [{ objectType: 'MenuItemDisplay', objectName: 'GoldCustTable' }],
  analyze_sod_conflicts: [
    {
      rules: [{ name: 'Clerk vs viewer', dutyA: 'GoldCustMaintainDuty', dutyB: 'GoldCustMaintainDuty' }],
    },
  ],
  diff_roles: [{ roleA: 'GoldCustClerk', roleB: 'GoldCustViewer' }],
  convert_security_customizations: [
    {
      xml:
        '<Export><AxSecurityRole><Name>GoldCustClerkCopy</Name><Duties><AxSecurityDutyReference><Name>GoldCustMaintainDuty</Name>' +
        '</AxSecurityDutyReference><AxSecurityDutyReference><Name>GoldUnknownDuty</Name></AxSecurityDutyReference></Duties></AxSecurityRole></Export>',
      prefix: 'Contoso',
    },
  ],
  // entities
  check_entity_odata_readiness: [{ entityName: 'GoldCustomerEntity' }],
  create_data_entity: [{ table: 'GoldCustTable', entityName: 'GoldCustV2Entity' }],
  create_security_privilege: [
    { name: 'GoldCustEntityView', targets: [{ type: 'DataEntity', name: 'GoldCustomerEntity', access: 'view' }] },
  ],
  create_readonly_role_for_entities: [{ roleName: 'GoldCustReader', entities: ['GoldCustomerEntity'] }],
  create_odata_action: [{ entityName: 'GoldCustomerEntity', actionName: 'block' }],
  // code quality
  verify_xpp_names: [
    {
      source: [
        'void run(GoldCustAccount _account)',
        '{',
        '    GoldCustTable cust = GoldCustTable::find(_account);',
        '    GoldCustTable::findByName(_account);',
        '    cust.CreditLimt = 0;',
        '    if (cust.Status == GoldCustStatus::Blocked) { cust.validateWrite(); }',
        '}',
      ].join('\n'),
    },
    { references: [{ kind: 'method', owner: 'GoldCustTable', member: 'insert' }, { kind: 'type', owner: 'GoldCustTabel' }] },
  ],
  check_xpp_best_practices: [
    { objectName: 'GoldCustPosting', objectType: 'Class' },
    { objectName: 'GoldCustTable', objectType: 'Table' },
    { objectName: 'GoldCustPosting', objectType: 'Class', rules: ['WhereNotIndexed', 'QueryInLoop'] },
    {
      source: [
        'void markPosted(GoldCustAccount _account)',
        '{',
        '    GoldCustTrans trans;',
        '    select firstonly forupdate trans where trans.Posted == NoYes::No;',
        '    trans.Posted = NoYes::Yes;',
        '    trans.update();',
        '}',
      ].join('\n'),
      rules: ['WhereNotIndexed', 'ForUpdateOutsideTts'],
    },
  ],
  get_method_source: [
    { objectName: 'GoldCustPosting', methodName: 'post' },
    { objectName: 'GoldCustTable', objectType: 'Form', methodName: 'init' },
    { objectName: 'GoldCustTable_GoldenExt_Extension' },
  ],
  search_code: [
    { query: 'AccountNum' },
    { query: 'select\\s+firstonly', regex: true, limit: 5 },
    { query: 'select|update', regex: true },
    { query: 'no such text anywhere' },
  ],
  find_field_access: [
    { table: 'GoldCustTrans', field: 'Posted' },
    { table: 'GoldCustTable', field: 'AccountNum', access: 'Read' },
  ],
  get_bp_findings: [{}],
  // generators
  create_coc_extension: [{ targetClass: 'GoldCustPosting', extensionName: 'GoldCustPosting_Contoso_Extension', methods: [{ name: 'post', returnType: 'void' }] }],
  create_table_extension: [{ targetTable: 'GoldCustTable', extensionName: 'Contoso' }],
  create_event_handler: [
    { handlerClass: 'GoldCustContosoHandlers', kind: 'data', targetType: 'Table', targetName: 'GoldCustTable', event: 'Inserted' },
  ],
  create_form_event_handler: [
    { handlerClass: 'GoldCustFormHandlers', formName: 'GoldCustTable', scope: 'control', event: 'Clicked', elementName: 'PostButton' },
  ],
  create_class_extension: [{ targetClass: 'GoldCustPosting', extensionName: 'GoldCustPosting_Contoso_Extension' }],
  generate_xpp_class: [{ className: 'GoldCustHelper', extends: 'GoldCustPostingBase' }],
  create_runbase_batch: [{ className: 'GoldCustCleanupBatch', description: 'Clean up gold customers' }],
  create_sys_operation: [{ baseName: 'GoldCustRecalc', description: 'Recalculate gold customers' }],
  // query patterns (none loaded in this test)
  get_query_patterns: [{ objects: ['GoldCustTable'] }],
  // traces, telemetry, release plans, docs: nothing imported into the fixture index
  list_trace_sessions: [{}],
  find_n_plus_one: [{}],
  find_slow_sql: [{}],
  get_top_methods: [{}],
  search_trace: [{ keyword: 'GoldCustTable' }],
  generate_kql_query: [{ scenario: 'batch-failures', timespan: '1d' }],
  analyze_batch_class: [{ className: 'GoldCustPosting' }],
  search_release_plans: [{ query: 'customer' }],
  check_feature_impact: [{ terms: ['customer'] }],
  search_docs: [{ query: 'chain of command' }],
  get_doc_page: [{ pageId: 999 }],
};

/** Read-only tools left out on purpose, with the reason. */
const SKIPPED: Record<string, string> = {};

/** Registers every read-only, index-backed tool set the server registers, in the server's order. */
function collectTools(db: Database): Map<string, Handler> {
  const handlers = new Map<string, Handler>();
  const server = {
    tool: (name: string, ...rest: unknown[]) => {
      const handler = rest.at(-1);
      if (typeof handler !== 'function') throw new Error(`Tool ${name} has no handler.`);
      const annotations = rest.find(
        (item) => typeof item === 'object' && item !== null && 'readOnlyHint' in item
      ) as { readOnlyHint?: boolean } | undefined;
      if (annotations?.readOnlyHint !== true) return;
      // Apply the tool's zod shape as the SDK would, so defaults are filled in and bad cases fail loudly.
      const shape = rest.find(
        (item) => typeof item === 'object' && item !== null && Object.values(item).some((v) => typeof v === 'object' && v !== null && '_zod' in v)
      ) as z.ZodRawShape | undefined;
      const schema = shape ? z.object(shape) : null;
      handlers.set(name, (args, extra) =>
        schema ? (handler as Handler)(schema.parse(args), extra) : (handler as (extra: unknown) => Promise<ToolResult>)(extra)
      );
    },
  } as unknown as McpServer;
  registerMetadataTools(server, db, { sourceFilesAvailable: true });
  registerLabelsTools(server, db);
  registerSemanticTools(server, db);
  registerQueryPatternTools(server, db, []);
  registerTraceTools(server, db);
  registerTelemetryTools(server, db);
  registerCodeQualityTools(server, db);
  registerReleasePlanTools(server, db);
  registerDocsTools(server, db);
  registerSecurityTools(server, db);
  registerEntityTools(server, db);
  registerGeneratorTools(server, db);
  return handlers;
}

const ISO_TIMESTAMP = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})\b/g;
// Row ids depend on the order the scanner meets files in, which differs between file systems and runs.
const VOLATILE_NUMBER_KEY = /(^id|Id|_id|mtime|At|Ms|_ms|Age|Seconds|duration)$/;

/** Replaces what differs between machines and runs: the checkout path, file times, clock readings. */
function normalize(value: unknown): unknown {
  if (typeof value === 'string') return normalizeText(value);
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        typeof item === 'number' && VOLATILE_NUMBER_KEY.test(key) ? '<volatile>' : normalize(item),
      ])
    );
  }
  return value;
}

function normalizeText(text: string): string {
  const backslashes = fixtureRoot.replace(/\//g, '\\');
  // As written by the OS, with forward slashes, and JSON-escaped inside text that embeds JSON.
  const variants = [fixtureRoot, fixtureRoot.replace(/\\/g, '/'), backslashes, backslashes.replace(/\\/g, '\\\\')];
  let out = text;
  for (const variant of [...new Set(variants)].sort((a, b) => b.length - a.length)) {
    out = out.split(variant).join('<fixtures>');
  }
  return out.replace(/<fixtures>[\\/][^"\s]*/g, (match) => match.replace(/\\/g, '/')).replace(ISO_TIMESTAMP, '<timestamp>');
}

/** One content item: JSON is parsed so the snapshot diffs by field, anything else stays text. */
function readContent(item: { type: string; text: string }): unknown {
  if (item.type !== 'text') return item;
  try {
    return normalize(JSON.parse(item.text));
  } catch {
    return normalizeText(item.text);
  }
}

let db: Database;
let tools: Map<string, Handler>;

beforeAll(async () => {
  setSourceFileReads(true, fixtureRoot);
  db = openDb(':memory:');
  await buildIndex(db, fixtureRoot, true);
  tools = collectTools(db);
}, 60_000);

afterAll(() => {
  db?.close();
  setSourceFileReads(false);
});

describe('golden master', () => {
  it('has a case for every read-only tool', () => {
    const registered = [...tools.keys()].filter((name) => !(name in SKIPPED)).sort();
    expect(Object.keys(CASES).sort()).toEqual(registered);
  });

  for (const [name, cases] of Object.entries(CASES)) {
    it(name, async () => {
      const handler = tools.get(name);
      if (!handler) throw new Error(`Tool ${name} is not registered.`);
      const results = [];
      for (const args of cases) {
        const result = await handler(args, {});
        results.push({
          args,
          ...(result.isError ? { isError: true } : {}),
          content: result.content.map(readContent),
        });
      }
      await expect(`${JSON.stringify(results, null, 2)}\n`).toMatchFileSnapshot(path.join(goldenDir, `${name}.json`));
    });
  }
});
