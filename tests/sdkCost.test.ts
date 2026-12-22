import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanPackagesDir } from '../src/indexer/scanner.js';
import { locateStandardSdk } from '../src/indexer/sdkLocation.js';
// @ts-expect-error plain ESM script without type declarations
import * as sdkCostModule from '../scripts/bench/sdk-cost.mjs';

interface Resolved { roots: string[]; config: { name: string; applicationVersion: string | null } | null }
const sdkCost = sdkCostModule as {
  parseArgs(argv: string[]): { paths: string[]; xppconfig: string | null; build: boolean };
  resolveSdkRoots(opts: { paths: string[]; xppconfig: string | null }, locate: typeof locateStandardSdk, configDir?: string | null): Resolved;
  inventory(scan: typeof scanPackagesDir, root: string): Promise<{ files: number; packages: number; byType: Record<string, { files: number; rows?: number }>; labelLanguages: Record<string, { files: number; rows: number }> }>;
  snapshotForBenchmark(
    snapshotIndex: (dbFile: string, bundleFile: string, options: { relativePathsRoot: string; allowNoRawXml: boolean }) => void,
    dbFile: string,
    bundleFile: string,
    root: string
  ): void;
};

const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-cost-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// How the SDK is found is locateStandardSdk's job and is tested in standardLocalIndex.test.ts.
describe('sdk-cost: finding the SDK', () => {
  it('takes every --packages folder and rejects one that does not exist', () => {
    const roots = [tmp(), tmp()];
    expect(sdkCost.resolveSdkRoots({ paths: roots, xppconfig: null }, locateStandardSdk, null).roots).toEqual(roots);
    expect(() => sdkCost.resolveSdkRoots({ paths: [path.join(roots[0], 'gone')], xppconfig: null }, locateStandardSdk, null)).toThrow(/does not exist/);
  });

  it('otherwise follows the Visual Studio configuration, by name when there are several', () => {
    const configs = tmp();
    const sdk = tmp();
    const write = (name: string, body: Record<string, unknown>) => fs.writeFileSync(path.join(configs, `${name}.json`), JSON.stringify(body));
    write('A___10.0.1', { ReferencePackagesPaths: [tmp()] });
    write('B___10.0.2', { ReferencePackagesPaths: [sdk] });
    const found = sdkCost.resolveSdkRoots({ paths: [], xppconfig: 'b___10.0.2' }, locateStandardSdk, configs);
    expect(found.roots).toEqual([sdk]);
    expect(found.config?.applicationVersion).toBe('10.0.2');
    expect(() => sdkCost.resolveSdkRoots({ paths: [], xppconfig: null }, locateStandardSdk, configs)).toThrow(/--xppconfig/);
  });
});

describe('sdk-cost: inventory', () => {
  it('counts object and label files by type and language, and skips a linked package', async () => {
    const root = tmp();
    const outside = tmp();
    const put = (rel: string, text = '<x/>') => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    };
    put('Pkg/Model/AxTable/T1.xml');
    put('Pkg/Model/AxClass/C1.xml');
    put('Pkg/Model/AxLabelFile/LabelResources/en-US/L.en-US.label.txt', 'A=a\n');
    put('Pkg/Model/AxLabelFile/LabelResources/de/L.de.label.txt', '\uFEFFA=a\n ;comment = not a row\nB=b=c\r\n=no key\n');
    fs.mkdirSync(path.join(outside, 'Model', 'AxClass'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'Model', 'AxClass', 'Custom.xml'), '<x/>');
    fs.symlinkSync(outside, path.join(root, 'Linked'), 'junction');

    const inv = await sdkCost.inventory(scanPackagesDir, root);
    expect(inv.byType.Table.files).toBe(1);
    expect(inv.byType.Class.files).toBe(1);
    expect(inv.byType.Label.files).toBe(2);
    expect(Object.keys(inv.labelLanguages).sort()).toEqual(['de', 'en-US']);
    // Rows by the indexer's rule: comments (indented) and lines without a key are not rows.
    expect(inv.labelLanguages['en-US'].rows).toBe(1);
    expect(inv.labelLanguages.de.rows).toBe(2);
    expect(inv.byType.Label.rows).toBe(3);
    expect(inv.packages).toBe(1);
  });

  it('parses its options', () => {
    expect(sdkCost.parseArgs(['--packages', 'a', '--path', 'b', '--build', '--xppconfig', 'X'])).toMatchObject({ paths: ['a', 'b'], build: true, xppconfig: 'X' });
    expect(() => sdkCost.parseArgs(['--nope'])).toThrow(/Unknown option/);
  });

  it('allows snapshots for benchmark output when raw XML storage is disabled', () => {
    let captured:
      | { dbFile: string; bundleFile: string; options: { relativePathsRoot: string; allowNoRawXml: boolean } }
      | undefined;
    const snapshotIndex = (dbFile: string, bundleFile: string, options: { relativePathsRoot: string; allowNoRawXml: boolean }) => {
      captured = { dbFile, bundleFile, options };
    };
    sdkCost.snapshotForBenchmark(snapshotIndex, 'a.db', 'b.db', 'root');
    expect(captured).toEqual({
      dbFile: 'a.db',
      bundleFile: 'b.db',
      options: { relativePathsRoot: 'root', allowNoRawXml: true },
    });
  });
});
