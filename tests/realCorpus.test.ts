/**
 * Conformance on real Finance and Operations metadata (review QW1).
 *
 * Every other indexer test reads the hand-written fixtures in tests/fixtures. This one indexes 77 Microsoft-authored
 * AOT XML files and two label files, copied unchanged from the FastTrack Implementation Assets repository (MIT; see
 * tests/fixtures/real/fasttrack/NOTICE.md), and checks that each supported file is indexed without an error, that the
 * counts match the files, and that the main read tools answer with the objects the files define.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildIndex, type IndexStats } from '../src/indexer/buildIndex.js';
import { openDb, type Database } from '../src/indexer/db.js';
import { registerCodeQualityTools } from '../src/tools/codeQuality.js';
import { registerEntityTools } from '../src/tools/entities.js';
import { registerSecurityTools } from '../src/tools/security.js';
import { collectLabelsTools, collectMetadataTools, fakeToolServer, type ToolResult } from './helpers/toolHarness.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'real', 'fasttrack');

/** AOT folders in the corpus that the indexer does not read. They must be skipped quietly, not counted as errors. */
const UNINDEXED_FOLDERS = ['AxIgnoreDiagnosticList', 'AxMacroDictionary', 'AxReference', 'AxRuleSet', 'AxLabelFile'];

/** What the corpus holds, by indexed type. A change here means the files or the indexer's reading of them changed. */
const EXPECTED_TYPES: Record<string, number> = {
  Class: 26,
  DataEntity: 1,
  Edt: 8,
  Enum: 2,
  Form: 4,
  FormExtension: 2,
  MenuExtension: 1,
  MenuItemAction: 6,
  MenuItemDisplay: 4,
  SecurityDuty: 1,
  SecurityPrivilege: 5,
  SecurityRole: 1,
  SecurityRoleExtension: 1,
  Table: 8,
};

function xmlFiles(dir: string): string[] {
  return fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.xml'))
    .map((f) => path.join(dir, f));
}

/** The AOT folder (AxClass, AxTable, ...) a file sits in. */
const aotFolder = (file: string) => path.basename(path.dirname(file));

let tmp: string;
let db: Database;
let stats: IndexStats;
const tools = new Map<string, (args: Record<string, unknown>) => Promise<ToolResult>>();

// Tool answers are free-form JSON; the assertions below name the fields they read.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(name: string, args: Record<string, unknown>): Promise<{ text: string; json: any }> {
  const handler = tools.get(name);
  if (!handler) throw new Error(`No tool ${name}`);
  const result = await handler(args);
  const text = result.content.map((c) => c.text).join('');
  expect(result.isError, `${name} failed: ${text}`).toBeFalsy();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Some tools answer in plain text.
  }
  return { text, json };
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-real-corpus-'));
  db = openDb(path.join(tmp, 'index.db'));
  stats = await buildIndex(db, ROOT, true, { indexWorkers: 0 });
  for (const [name, handler] of collectMetadataTools(db)) tools.set(name, handler);
  for (const [name, handler] of collectLabelsTools(db)) tools.set(name, handler);
  const server = fakeToolServer(tools as never);
  registerSecurityTools(server, db);
  registerEntityTools(server, db);
  registerCodeQualityTools(server, db);
}, 60_000);

afterAll(() => {
  db?.close();
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

describe('real metadata corpus (FastTrack, MIT)', () => {
  it('holds the 77 AOT XML files and 2 label files it was copied with', () => {
    expect(xmlFiles(ROOT)).toHaveLength(77);
    const labels = fs.readdirSync(ROOT, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.label.txt'));
    expect(labels).toHaveLength(2);
  });

  it('indexes every supported file without an error', () => {
    const supported = xmlFiles(ROOT).filter((f) => !UNINDEXED_FOLDERS.includes(aotFolder(f)));
    expect(stats.errors, JSON.stringify(stats.errorsByType)).toBe(0);
    expect(stats.collisions).toBe(0);
    expect(stats.objectFiles).toBe(supported.length);
    expect(stats.added).toBe(supported.length);
  });

  it('stores each object under its type, package and model', () => {
    const byType = Object.fromEntries(
      (db.prepare('SELECT type, COUNT(*) AS n FROM ax_objects GROUP BY type').all() as { type: string; n: number }[])
        .map((r) => [r.type, r.n])
    );
    expect(byType).toEqual(EXPECTED_TYPES);
    const packages = db.prepare('SELECT DISTINCT package, model FROM ax_objects ORDER BY package').all();
    expect(packages.map((p) => ({ ...p }))).toEqual([
      { package: 'CET', model: 'CET' },
      { package: 'CreditCardTokenMigration', model: 'CreditCardTokenMigration' },
      { package: 'SABatchTracing', model: 'SABatchTracing' },
    ]);
  });

  it('reads every label of both label files with its exact text, byte order mark and comments included', () => {
    // Expected rows straight from the files: <FileId>.<language>.label.txt holds `Id=Text` lines, comments start with a space.
    const expected = fs.readdirSync(ROOT, { recursive: true, encoding: 'utf8' })
      .filter((f) => f.endsWith('.label.txt'))
      .flatMap((f) => {
        const [fileId, language] = path.basename(f).split('.');
        const text = fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/^\uFEFF/, '');
        return text.split(/\r?\n/)
          .map((line) => /^([A-Za-z0-9_]+)=(.*)$/.exec(line))
          .filter((m): m is RegExpExecArray => m !== null)
          .map((m) => ({ label_id: `${fileId}:${m[1]}`, language, value: m[2].trim() }));
      });
    const order = (a: { label_id: string }, b: { label_id: string }) => (a.label_id < b.label_id ? -1 : a.label_id > b.label_id ? 1 : 0);
    const rows = (db.prepare('SELECT label_id, language, value FROM ax_labels').all() as { label_id: string; language: string; value: string }[])
      .map((r) => ({ label_id: r.label_id, language: r.language, value: r.value }));
    expect(expected).toHaveLength(144);
    expect(rows.sort(order)).toEqual(expected.sort(order));
    // The first label of a file follows the byte order mark; it must not keep it in its id.
    expect(rows.some((r) => r.label_id === 'CETM:NewLabel0')).toBe(true);
  });

  it('keeps every class method the XML declares, with its source', () => {
    const classes = xmlFiles(ROOT).filter((f) => aotFolder(f) === 'AxClass');
    for (const file of classes) {
      const xml = fs.readFileSync(file, 'utf8');
      const name = /<Name>([^<]+)<\/Name>/.exec(xml)![1];
      const declared = (xml.match(/<Method>/g) ?? []).length;
      const row = db.prepare(
        `SELECT COUNT(m.id) AS n FROM ax_objects o LEFT JOIN ax_methods m ON m.object_id = o.id WHERE o.type = 'Class' AND o.name = ?`
      ).get(name) as { n: number };
      expect(row.n, name).toBe(declared);
    }
    // Every class method keeps its own non-empty X++ source, not just some row somewhere in the corpus.
    const missing = db.prepare(
      `SELECT o.name AS object, m.name AS method FROM ax_objects o JOIN ax_methods m ON m.object_id = o.id
       WHERE o.type = 'Class' AND NOT EXISTS (
         SELECT 1 FROM ax_method_source s
         WHERE s.object_id = o.id AND s.method_name = m.name AND s.owner_kind = '' AND length(trim(s.source)) > 0)`
    ).all();
    expect(missing).toEqual([]);
  });

  it('answers get_table_schema with the fields the table declares', async () => {
    const file = path.join(ROOT, 'SABatchTracing', 'SABatchTracing', 'AxTable', 'SABatchTracingTable.xml');
    const declared = (fs.readFileSync(file, 'utf8').match(/<AxTableField /g) ?? []).length;
    const { json } = await call('get_table_schema', { tableName: 'SABatchTracingTable' });
    expect(json.name).toBe('SABatchTracingTable');
    expect(json.package).toBe('SABatchTracing');
    expect(json.fields).toHaveLength(declared);
    expect(json.fields.map((f: { name: string }) => f.name)).toContain('Status');
  });

  it('follows the real security chain from a form to its role', async () => {
    const { json } = await call('find_security_path', { objectType: 'Form', objectName: 'CET_MonitoringConfiguration' });
    expect(json.entryPoints).toEqual([{ type: 'MenuItemDisplay', name: 'CET_MonitoringConfigurationMenuItem' }]);
    expect(json.roles).toEqual(['CET_MonitoringManageRole']);
    const role = await call('get_security_object', { type: 'Role', name: 'CET_MonitoringManageRole', flatten: true });
    expect(role.json.duties.items).toContain('CET_MonitoringManageDuty');
  });

  it('reads forms, enums, EDTs and data entities as they are written', async () => {
    const form = await call('get_form_datasources', { formName: 'SABatchTracing' });
    expect(form.json.dataSources).toEqual([{ name: 'SABatchTracingTable', table_name: 'SABatchTracingTable' }]);

    const enumValues = await call('get_enum_values', { enumName: 'SABatchTracingStatus' });
    expect(enumValues.json.values[0]).toMatchObject({ name: 'NotReady', value: '0' });

    const edt = await call('get_edt_details', { edtName: 'CET_EventName' });
    expect(edt.json).toMatchObject({ edtType: 'String', stringSize: 512 });

    const entity = await call('get_data_entity_details', { entityName: 'FEImportAdyenCC' });
    expect(entity.json).toMatchObject({ stagingTable: 'FEImportAdyenCCStaging', isPublic: false });
    const readiness = await call('check_entity_odata_readiness', { entityName: 'FEImportAdyenCC' });
    expect(readiness.json.ready).toBe(false);
  });

  it('links classes to the base classes they extend', async () => {
    const { json } = await call('get_class_hierarchy', { className: 'CET_MonitoringBase' });
    const children = json.children.map((c: { from_name: string }) => c.from_name);
    expect(children).toEqual(expect.arrayContaining(['CET_MonitoringSQLBlocking', 'CET_MonitoringSQLPerf']));
  });

  it('finds code, field access and labels in real method bodies', async () => {
    const code = await call('search_code', { query: 'SABatchTracingTable', limit: 20 });
    expect(code.json.matches.length).toBeGreaterThan(0);

    const access = await call('find_field_access', { table: 'SABatchTracingTable', field: 'Status', limit: 20 });
    expect(access.json.summary.writes).toBeGreaterThan(0);
    expect(access.json.summary.reads).toBeGreaterThan(0);

    const labels = await call('search_labels', { query: 'tracing', limit: 20 });
    expect(labels.json.length).toBeGreaterThan(0);
    const symbols = await call('search_symbols', { query: 'SABatchTracing', limit: 20 });
    expect(symbols.json.some((s: { name: string; type: string }) => s.name === 'SABatchTracing' && s.type === 'Form')).toBe(true);
  });
});
