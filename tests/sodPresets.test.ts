/**
 * C5: segregation-of-duties presets resolve against indexed duties (by name pattern and label words) and never
 * name a duty the index does not hold; a side no indexed duty matches is reported, not guessed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { openDb, type Database } from '../src/indexer/db.js';
import { expandPresets, SOD_PRESET_IDS, SOD_PRESETS } from '../src/security/sodPresets.js';
import { registerSecurityTools } from '../src/tools/security.js';

let db: Database;

function analyze(args: Record<string, unknown>) {
  let callback: ((a: Record<string, unknown>) => Promise<CallToolResult>) | undefined;
  const server = { tool: (...a: unknown[]) => { if (a[0] === 'analyze_sod_conflicts') callback = a.at(-1) as typeof callback; } } as unknown as McpServer;
  registerSecurityTools(server, db);
  return callback!({ maxConflicts: 200, ...args });
}
const payload = (r: CallToolResult) => JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;

beforeAll(() => {
  db = openDb(':memory:');
  const obj = db.prepare(`INSERT INTO ax_objects (type, name, package, file_path) VALUES (?, ?, 'P', ?) RETURNING id`);
  const prop = db.prepare(`INSERT INTO ax_properties (object_id, key, value) VALUES (?, 'label', ?)`);
  const xref = db.prepare(`INSERT INTO ax_xref (from_type, from_name, to_type, to_name, xref_kind) VALUES ('SecurityRole', ?, 'SecurityDuty', ?, 'role_duty')`);
  const duty = (name: string, label?: string) => {
    const { id } = obj.get('SecurityDuty', name, name) as { id: number };
    if (label) prop.run(id, label);
  };
  // Synthetic duties: two match by name pattern, one by label words only, one matches nothing.
  duty('TestVendVendorMasterMaintain');
  duty('TestVendPaymentProcess');
  duty('TestDutyApInvoiceApprove', '@Lbl:Approve');
  duty('TestDutyApInvoiceEntry', '@Lbl:Enter');
  duty('TestUnrelatedDuty', 'Inquire on stock');
  db.exec(`INSERT INTO ax_labels (label_id, language, value) VALUES ('Lbl:Approve', 'en-US', 'Approve vendor invoices'), ('Lbl:Enter', 'en-US', 'Enter vendor invoices')`);
  obj.get('SecurityRole', 'TestApClerk', 'TestApClerk');
  obj.get('SecurityRole', 'TestApManager', 'TestApManager');
  xref.run('TestApClerk', 'TestVendVendorMasterMaintain');
  xref.run('TestApClerk', 'TestVendPaymentProcess');
  xref.run('TestApManager', 'TestDutyApInvoiceApprove');
  xref.run('TestApManager', 'TestDutyApInvoiceEntry');
});

afterAll(() => db.close());

describe('SoD presets', () => {
  it('ships the 10 canonical Finance and Operations conflict pairs', () => {
    expect(SOD_PRESETS).toHaveLength(10);
    expect(new Set(SOD_PRESET_IDS).size).toBe(10);
  });

  it('resolves sides to indexed duties by name and by label, and reports sides nothing matches', () => {
    const { presets, rules } = expandPresets(db, ['vendor-master-vs-payment', 'vendor-invoice-create-vs-approve', 'gl-journal-create-vs-post']);
    const byId = Object.fromEntries(presets.map((p) => [p.id, p]));
    expect(byId['vendor-master-vs-payment'].sideA.duties).toEqual(['TestVendVendorMasterMaintain']);
    expect(byId['vendor-master-vs-payment'].sideB.duties).toEqual(['TestVendPaymentProcess']);
    expect(byId['vendor-invoice-create-vs-approve'].sideA.duties).toEqual(['TestDutyApInvoiceEntry']);
    expect(byId['vendor-invoice-create-vs-approve'].sideB.duties).toEqual(['TestDutyApInvoiceApprove']);
    expect(byId['gl-journal-create-vs-post'].unresolved).toMatch(/no indexed duty matches/);
    const indexed = new Set(['TestVendVendorMasterMaintain', 'TestVendPaymentProcess', 'TestDutyApInvoiceApprove', 'TestDutyApInvoiceEntry']);
    expect(rules.every((r) => indexed.has(r.dutyA) && indexed.has(r.dutyB))).toBe(true);
  });

  it('finds the conflicts of the presets in analyze_sod_conflicts, alone or with explicit rules', async () => {
    const result = payload(await analyze({ presets: ['all'] }));
    const conflicts = (result.conflicts as { items: { rule: string; role: string }[] }).items;
    expect(conflicts.map((c) => [c.role, c.rule.split(':')[0]]).sort()).toEqual([
      ['TestApClerk', 'vendor-master-vs-payment'],
      ['TestApManager', 'vendor-invoice-create-vs-approve'],
    ]);
    expect((result.presets as unknown[]).length).toBe(10);
    expect(result.unknownDuties).toEqual([]);

    const mixed = payload(await analyze({ rules: [{ name: 'own', dutyA: 'TestVendPaymentProcess', dutyB: 'NoSuchDuty' }], presets: ['po-create-vs-approve'] }));
    expect(mixed.unknownDuties).toEqual(['NoSuchDuty']);
    expect((mixed.presets as { unresolved?: string }[])[0].unresolved).toMatch(/not checked/);
  });

  it('asks for rules or presets when given neither', async () => {
    const result = await analyze({});
    expect(result.isError).toBe(true);
  });
});
