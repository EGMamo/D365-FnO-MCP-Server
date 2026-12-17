import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanPackagesDir } from '../src/indexer/scanner.js';
// @ts-expect-error plain ESM script without type declarations
import * as sdkCostModule from '../scripts/bench/sdk-cost.mjs';

interface Resolved { roots: string[]; config: { name: string; applicationVersion: string | null } | null }
const sdkCost = sdkCostModule as {
  configVersion(fileName: string): string | null;
  parseArgs(argv: string[]): { paths: string[]; xppconfig: string | null; build: boolean };
  resolveSdkRoots(opts: { paths: string[]; xppconfig: string | null }, configDir: string | null, exists?: (p: string) => boolean): Resolved;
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

function writeConfig(dir: string, name: string, body: Record<string, unknown>, bom = false): void {
  fs.writeFileSync(path.join(dir, `${name}.json`), (bom ? '\uFEFF' : '') + JSON.stringify(body));
}

describe('sdk-cost: finding the SDK', () => {
  it('prefers --path and rejects one that does not exist', () => {
    const root = tmp();
    expect(sdkCost.resolveSdkRoots({ paths: [root], xppconfig: null }, null).roots).toEqual([root]);
    expect(() => sdkCost.resolveSdkRoots({ paths: [path.join(root, 'gone')], xppconfig: null }, null)).toThrow(/does not exist/);
  });

  it('uses the only configuration, its reference folders, and never the custom metadata folder', () => {
    const configs = tmp();
    const sdk = tmp();
    const custom = tmp();
    writeConfig(configs, 'Dev___10.0.2345.67', { ReferencePackagesPaths: [sdk, custom], ModelStoreFolder: custom }, true);
    const resolved = sdkCost.resolveSdkRoots({ paths: [], xppconfig: null }, configs);
    expect(resolved.roots).toEqual([sdk]);
    expect(resolved.config?.applicationVersion).toBe('10.0.2345.67');
  });

  it('falls back to FrameworkDirectory and reports a moved folder', () => {
    const configs = tmp();
    const sdk = tmp();
    writeConfig(configs, 'Dev___1', { FrameworkDirectory: sdk });
    expect(sdkCost.resolveSdkRoots({ paths: [], xppconfig: null }, configs).roots).toEqual([sdk]);
    writeConfig(configs, 'Dev___1', { FrameworkDirectory: path.join(sdk, 'moved-away') });
    expect(() => sdkCost.resolveSdkRoots({ paths: [], xppconfig: null }, configs)).toThrow(/moved\?/);
  });

  it('asks which configuration when there are several, and finds one by name', () => {
    const configs = tmp();
    const a = tmp();
    const b = tmp();
    writeConfig(configs, 'A___1', { ReferencePackagesPaths: [a] });
    writeConfig(configs, 'B___2', { ReferencePackagesPaths: [b] });
    expect(() => sdkCost.resolveSdkRoots({ paths: [], xppconfig: null }, configs)).toThrow(/--xppconfig.*A___1, B___2/);
    expect(sdkCost.resolveSdkRoots({ paths: [], xppconfig: 'b___2' }, configs).roots).toEqual([b]);
  });

  it('reads the version after two or three underscores, as the VS extension does', () => {
    expect(sdkCost.configVersion('contoso-dev__10.0.2790.105')).toBe('10.0.2790.105');
    expect(sdkCost.configVersion('contoso-uat___10.0.2790.105')).toBe('10.0.2790.105');
    expect(sdkCost.configVersion('my__config__10.0.1')).toBe('10.0.1');
    expect(sdkCost.configVersion('noversion')).toBeNull();
    expect(sdkCost.configVersion('name__notaversion')).toBeNull();
  });

  it('excludes a reference folder that is a link to the custom folder', () => {
    const configs = tmp();
    const sdk = tmp();
    const custom = tmp();
    const alias = path.join(tmp(), 'alias');
    fs.symlinkSync(custom, alias, 'junction');
    writeConfig(configs, 'Dev__10.0.1', { ReferencePackagesPaths: [sdk, alias], ModelStoreFolder: custom });
    expect(sdkCost.resolveSdkRoots({ paths: [], xppconfig: null }, configs).roots).toEqual([sdk]);
  });

  it('drops a reference inside the custom folder and refuses one that contains it', () => {
    const configs = tmp();
    const sdk = tmp();
    const custom = tmp();
    fs.mkdirSync(path.join(custom, 'Nested'));
    writeConfig(configs, 'Dev__10.0.1', { ReferencePackagesPaths: [sdk, path.join(custom, 'Nested')], ModelStoreFolder: custom });
    expect(sdkCost.resolveSdkRoots({ paths: [], xppconfig: null }, configs).roots).toEqual([sdk]);
    const parent = tmp();
    const inner = path.join(parent, 'Custom');
    fs.mkdirSync(inner);
    writeConfig(configs, 'Dev__10.0.1', { ReferencePackagesPaths: [parent], ModelStoreFolder: inner });
    expect(() => sdkCost.resolveSdkRoots({ paths: [], xppconfig: null }, configs)).toThrow(/contains the custom metadata folder/);
  });

  it('says to pass --path when there is no configuration folder', () => {
    expect(() => sdkCost.resolveSdkRoots({ paths: [], xppconfig: null }, null)).toThrow(/--path/);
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
    expect(sdkCost.parseArgs(['--path', 'a', '--path', 'b', '--build', '--xppconfig', 'X'])).toMatchObject({ paths: ['a', 'b'], build: true, xppconfig: 'X' });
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
