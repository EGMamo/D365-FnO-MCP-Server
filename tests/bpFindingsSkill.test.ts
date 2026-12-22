import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { POWERSHELL, runScript } from './helpers/powershell.js';

const SCRIPT = path.resolve('agents/skills/d365-bp-findings/scripts/Read-BpFindings.ps1');
const LOG = `<?xml version="1.0" encoding="utf-8"?><Diagnostics><Items>
<Diagnostic><DiagnosticType>BestPractices</DiagnosticType><Moniker>BPUpgradeCodeToday</Moniker><Severity>Warning</Severity>
<Path>dynamics://Class/MyClass/Method/run</Path><Message>Use DateTimeUtil für “today”</Message><Line>12</Line><Column>5</Column></Diagnostic>
<Diagnostic><Moniker>BPErrorLabelIsText</Moniker><Severity>Error</Severity>
<Path>dynamics://Table/MyTable/Field/Qty</Path><Message>Label is text</Message><Line>0</Line><Column>0</Column></Diagnostic>
</Items></Diagnostics>`;

interface Output {
  logs: { file: string; lastWritten: string; findings: number }[];
  olderCopiesSkipped: string[];
  total: number;
  returned: number;
  truncated: boolean;
  bySeverity: { severity: string; count: number }[];
  byRule: { rule: string; severity: string; count: number }[];
  byElement: { elementType: string; element: string; count: number }[];
  findings: Record<string, unknown>[];
}

describe.skipIf(POWERSHELL === null)('d365-bp-findings skill script', () => {
  let root: string;
  let current: string;
  let old: string;
  const read = (args: string[], env?: NodeJS.ProcessEnv): Output => {
    const result = runScript(SCRIPT, args, env);
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    return JSON.parse(result.stdout) as Output;
  };

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bp-skill-')));
    current = path.join(root, 'MyPackage', 'bin', 'Dynamics.AX.MyModel.xppbp.xml');
    old = path.join(root, 'MyPackage', 'previous', 'Dynamics.AX.MyModel.xppbp.xml');
    const hidden = path.join(root, 'MyPackage', 'MyModel', 'AxClass', 'Dynamics.AX.Hidden.xppbp.xml');
    for (const file of [current, old, hidden]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, LOG);
    }
    fs.utimesSync(old, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('finds the newest log of each name below a folder and lists errors first', () => {
    const out = read(['-Path', root]);
    expect(out.logs.map((log) => [path.basename(log.file), log.findings])).toEqual([['Dynamics.AX.MyModel.xppbp.xml', 2]]);
    expect(out.logs[0].file).toContain('bin');
    expect(out.olderCopiesSkipped).toHaveLength(1);
    expect(out).toMatchObject({ total: 2, returned: 2, truncated: false });
    expect(out.findings[0]).toMatchObject({ severity: 'Error', rule: 'BPErrorLabelIsText', elementType: 'Table', element: 'MyTable', method: '' });
    expect(out.findings[1]).toMatchObject({
      model: 'MyModel', rule: 'BPUpgradeCodeToday', element: 'MyClass', method: 'run', line: 12, column: 5, message: 'Use DateTimeUtil für “today”',
    });
    expect(out.bySeverity).toEqual([{ severity: 'Error', count: 1 }, { severity: 'Warning', count: 1 }]);
  }, 60_000);

  it('filters, and says when the list is cut off', () => {
    const one = read(['-Path', current, '-Rule', 'labelistext']);
    expect(one.findings.map((row) => row.rule)).toEqual(['BPErrorLabelIsText']);
    expect(one.byElement).toEqual([{ elementType: 'Table', element: 'MyTable', count: 1 }]);
    const cut = read(['-Limit', '1'], { D365_CUSTOM_METADATA_DIR: root });
    expect(cut).toMatchObject({ total: 2, returned: 1, truncated: true });
    expect(read(['-Path', current, '-Element', 'Nope'])).toMatchObject({ total: 0, findings: [], bySeverity: [] });
  }, 60_000);

  it('tells a model without a log from a model without findings', () => {
    const clean = path.join(root, 'Clean', 'bin', 'Dynamics.AX.CleanModel.xppbp.xml');
    fs.mkdirSync(path.dirname(clean), { recursive: true });
    fs.writeFileSync(clean, '<Diagnostics><Items /></Diagnostics>');
    const out = read(['-Path', root, '-Model', 'cleanmodel']);
    expect(out).toMatchObject({ total: 0, findings: [], olderCopiesSkipped: [] });
    expect(out.logs.map((log) => path.basename(log.file))).toEqual(['Dynamics.AX.CleanModel.xppbp.xml']);
    const missing = runScript(SCRIPT, ['-Path', root, '-Model', 'Unbuilt']);
    expect(missing.code).toBe(1);
    expect(missing.stdout).toBe('');
    expect(missing.stderr).toContain('No best-practice log for model Unbuilt; logs found for: CleanModel, MyModel');
  }, 60_000);

  it('fails, rather than reporting no findings, without a readable log', () => {
    const empty = path.join(root, 'empty');
    fs.mkdirSync(empty);
    const none = runScript(SCRIPT, ['-Path', empty]);
    expect(none.code).toBe(1);
    expect(none.stderr).toContain('Build the model with best-practice checks on');
    const broken = path.join(empty, 'broken.xml');
    fs.writeFileSync(broken, 'not xml');
    const unreadable = runScript(SCRIPT, ['-Path', broken]);
    expect(unreadable.code).toBe(1);
    expect(unreadable.stderr).toContain('Cannot read');
  }, 60_000);
});
