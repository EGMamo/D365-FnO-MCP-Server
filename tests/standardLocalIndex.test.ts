import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { locateStandardSdk, configVersion } from '../src/indexer/sdkLocation.js';
import { inspectStandardSdk, readStandardIndexSource } from '../src/indexer/standardSdk.js';
import { indexStandardCommand, lockStandardIndex, resolveApplicationVersion, resolveLabelLanguages } from '../src/cli/index-standard-command.js';
import { openDb, getMeta, META_KEYS } from '../src/indexer/db.js';

const FIXTURES = path.join(__dirname, 'fixtures');
const temps: string[] = [];

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-std-'));
  temps.push(dir);
  return dir;
}

function descriptor(name: string, publisher: string, layer = 0): string {
  return `\uFEFF<?xml version="1.0" encoding="utf-8"?>
<AxModelInfo xmlns:i="http://www.w3.org/2001/XMLSchema-instance">
  <Customization>DoNotAllow</Customization>
  <Id>1</Id>
  <Layer>${layer}</Layer>
  <ModelModule>${name}</ModelModule>
  <Name>${name}</Name>
  <Publisher>${publisher}</Publisher>
</AxModelInfo>
`;
}

/** A small PackagesLocalDirectory: one package with a class, a table and labels in three languages, plus bin/. */
function makeSdk(root: string, { publisher = 'Microsoft Corporation', name = 'ApplicationFoundation' } = {}): string {
  const model = path.join(root, name, name);
  fs.mkdirSync(path.join(root, name, 'Descriptor'), { recursive: true });
  fs.writeFileSync(path.join(root, name, 'Descriptor', `${name}.xml`), descriptor(name, publisher));
  fs.mkdirSync(path.join(model, 'AxClass'), { recursive: true });
  fs.copyFileSync(path.join(FIXTURES, 'AxClassSample.xml'), path.join(model, 'AxClass', 'SampleClass.xml'));
  fs.mkdirSync(path.join(model, 'AxTable'), { recursive: true });
  fs.copyFileSync(path.join(FIXTURES, 'AxTableSample.xml'), path.join(model, 'AxTable', 'SampleTable.xml'));
  for (const language of ['en-US', 'de', 'fr']) {
    const dir = path.join(model, 'AxLabelFile', 'LabelResources', language);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `Std.${language}.label.txt`), `Hello=Hello ${language}\n`);
  }
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'bin', 'x.dll'), '');
  return root;
}

function writeConfig(dir: string, name: string, body: Record<string, unknown>): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.json`), `\uFEFF${JSON.stringify(body)}`);
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('locateStandardSdk', () => {
  it('takes an explicit folder and refuses one that overlaps the custom folder', () => {
    const sdk = makeSdk(tmp());
    expect(locateStandardSdk({ packagesDir: sdk }, null).root).toBe(path.resolve(sdk));
    expect(() => locateStandardSdk({ packagesDir: path.join(sdk, 'gone') }, null)).toThrow(/not a folder/);
    expect(() => locateStandardSdk({ packagesDir: sdk, customDirs: [path.join(sdk, 'ApplicationFoundation')] }, null)).toThrow(
      /overlaps the custom metadata folder/
    );
    expect(() => locateStandardSdk({ packagesDir: path.join(sdk, 'ApplicationFoundation'), customDirs: [sdk] }, null)).toThrow(/overlaps/);
  });

  it('follows the only XPPConfig and reports a moved SDK', () => {
    const sdk = makeSdk(tmp());
    const configs = path.join(tmp(), 'XPPConfig');
    writeConfig(configs, 'dev__10.0.2790.105', { ReferencePackagesPaths: [sdk], ModelStoreFolder: path.join(tmp(), 'custom') });
    const found = locateStandardSdk({}, configs);
    expect(found.root).toBe(path.resolve(sdk));
    expect(found.config?.applicationVersion).toBe('10.0.2790.105');
    expect(found.note).toBe('from XPPConfig dev__10.0.2790.105');
    writeConfig(configs, 'dev__10.0.2790.105', { ReferencePackagesPaths: [path.join(sdk, 'moved-away')] });
    expect(() => locateStandardSdk({}, configs)).toThrow(/moved\?/);
  });

  it('asks which configuration when there are several, and which folder when one lists several', () => {
    const a = makeSdk(tmp());
    const b = makeSdk(tmp());
    const configs = path.join(tmp(), 'XPPConfig');
    writeConfig(configs, 'A___1', { FrameworkDirectory: a });
    writeConfig(configs, 'B___2', { ReferencePackagesPaths: [b, a] });
    expect(() => locateStandardSdk({}, configs)).toThrow(/--xppconfig.*A___1, B___2/);
    expect(locateStandardSdk({ xppConfig: 'a___1.json' }, configs).root).toBe(path.resolve(a));
    expect(() => locateStandardSdk({ xppConfig: 'B___2' }, configs)).toThrow(/2 reference folders/);
    expect(() => locateStandardSdk({ xppConfig: 'C' }, configs)).toThrow(/No configuration named C/);
  });

  it('drops a reference folder inside the custom folder and refuses one that holds it', () => {
    const sdk = makeSdk(tmp());
    const custom = tmp();
    const configs = path.join(tmp(), 'XPPConfig');
    writeConfig(configs, 'Dev', { ReferencePackagesPaths: [sdk, path.join(custom, 'Pkg')], ModelStoreFolder: custom });
    fs.mkdirSync(path.join(custom, 'Pkg'));
    expect(locateStandardSdk({}, configs).root).toBe(path.resolve(sdk));
    const inner = path.join(sdk, 'Custom');
    fs.mkdirSync(inner);
    writeConfig(configs, 'Dev', { ReferencePackagesPaths: [sdk], ModelStoreFolder: inner });
    expect(() => locateStandardSdk({}, configs)).toThrow(/contains the custom metadata folder/);
  });

  it('reads a file with a byte order mark and drops a reference folder that links to the custom folder', () => {
    const sdk = makeSdk(tmp());
    const custom = tmp();
    const alias = path.join(tmp(), 'alias');
    fs.symlinkSync(custom, alias, 'junction');
    const configs = tmp();
    fs.writeFileSync(path.join(configs, 'Dev__10.0.1.json'), '\uFEFF' + JSON.stringify({ ReferencePackagesPaths: [sdk, alias], ModelStoreFolder: custom }));
    expect(locateStandardSdk({}, configs).root).toBe(path.resolve(sdk));
  });

  it('reads the version after two or three underscores, as the VS extension does', () => {
    expect(configVersion('contoso-dev__10.0.2790.105')).toBe('10.0.2790.105');
    expect(configVersion('my__config__10.0.1')).toBe('10.0.1');
    expect(configVersion('noversion')).toBeNull();
    expect(configVersion('name__notaversion')).toBeNull();
  });

  it('says to pass --packages when there is no configuration', () => {
    expect(() => locateStandardSdk({}, null)).toThrow(/--packages/);
    expect(configVersion('contoso-uat___10.0.2790.105')).toBe('10.0.2790.105');
  });
});

describe('inspectStandardSdk', () => {
  it('lists Microsoft packages and ignores build output', () => {
    const sdk = makeSdk(tmp());
    const inventory = inspectStandardSdk(sdk);
    expect(inventory.packages).toEqual([
      { name: 'ApplicationFoundation', models: [{ name: 'ApplicationFoundation', publisher: 'Microsoft Corporation', layer: 0 }] },
    ]);
    expect(inventory.ignoredFolders).toEqual(['bin']);
  });

  it('refuses another publisher unless allowed', () => {
    const sdk = makeSdk(tmp(), { publisher: 'Contoso', name: 'ContosoExt' });
    expect(() => inspectStandardSdk(sdk)).toThrow(/ContosoExt\/ContosoExt: publisher "Contoso" is not Microsoft/);
    expect(inspectStandardSdk(sdk, { extraPublishers: ['contoso'] }).packages).toHaveLength(1);
  });

  it('refuses a private prefix and a package with code but no descriptor', () => {
    const sdk = makeSdk(tmp(), { name: 'ConCore' });
    expect(() => inspectStandardSdk(sdk, { privatePrefixes: ['Con'] })).toThrow(/private prefix Con/);
    const bare = makeSdk(tmp());
    fs.mkdirSync(path.join(bare, 'Loose', 'Loose', 'AxClass'), { recursive: true });
    expect(() => inspectStandardSdk(bare)).toThrow(/Loose: has AOT folders but no model descriptor/);
  });

  it('refuses a model folder with code that no descriptor of its package names', () => {
    const sdk = makeSdk(tmp());
    fs.mkdirSync(path.join(sdk, 'ApplicationFoundation', 'PrivateModel', 'AxClass'), { recursive: true });
    expect(() => inspectStandardSdk(sdk)).toThrow(/ApplicationFoundation\/PrivateModel: has AOT folders but no model descriptor/);
    const named = makeSdk(tmp());
    fs.writeFileSync(
      path.join(named, 'ApplicationFoundation', 'Descriptor', 'Foundation.xml'),
      descriptor('Foundation', 'Microsoft').replace('<Id>1</Id>', '<DisplayName>Foundation Upgrade</DisplayName><Id>1</Id>')
    );
    fs.mkdirSync(path.join(named, 'ApplicationFoundation', 'Foundation Upgrade', 'AxClass'), { recursive: true });
    expect(inspectStandardSdk(named).packages[0].models.map((model) => model.name)).toEqual(['ApplicationFoundation', 'Foundation']);
  });

  it('refuses a folder with no packages', () => {
    expect(() => inspectStandardSdk(tmp())).toThrow(/no packages with a model descriptor/);
  });
});

describe('index-standard settings', () => {
  it('picks label languages from the flag, then the environment, then the team five', () => {
    expect(resolveLabelLanguages(undefined, {})).toEqual(['en-US', 'en-GB', 'de', 'nl', 'ar']);
    expect(resolveLabelLanguages(undefined, { D365_INDEX_LABEL_LANGUAGES: 'en-US,fr' })).toEqual(['en-US', 'fr']);
    expect(resolveLabelLanguages('de', { D365_INDEX_LABEL_LANGUAGES: 'fr' })).toEqual(['de']);
    expect(resolveLabelLanguages('en-US,*', {})).toEqual(['*']);
    expect(() => resolveLabelLanguages('en US', {})).toThrow(/Not a label language/);
  });

  it('takes the application version from the flag, path or XPPConfig, and refuses a disagreement', () => {
    const location = { root: '/x', note: '', config: { name: 'dev__10.0.1.2', applicationVersion: '10.0.1.2', referencePaths: [], modelStore: null } };
    expect(resolveApplicationVersion(location, undefined, null)).toBe('10.0.1.2');
    expect(resolveApplicationVersion({ ...location, config: null }, '10.0.3.4', null)).toBe('10.0.3.4');
    expect(resolveApplicationVersion({ ...location, config: null }, undefined, null)).toBeNull();
    expect(() => resolveApplicationVersion(location, '10.0.3.4', null)).toThrow(/ambiguous/);
  });
});

describe('index-standard command', () => {
  let out: string[];
  let err: string[];
  beforeEach(() => {
    out = [];
    err = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => void out.push(line));
    vi.spyOn(console, 'error').mockImplementation((line: string) => void err.push(line));
  });

  function readIndex(dbPath: string) {
    const db = openDb(dbPath);
    try {
      return {
        kind: getMeta(db, META_KEYS.indexKind),
        rawXml: getMeta(db, META_KEYS.storeRawXml),
        appVersion: getMeta(db, META_KEYS.appVersion),
        provenance: JSON.parse(getMeta(db, META_KEYS.standardProvenance) ?? 'null'),
        storedXml: (db.prepare('SELECT COUNT(*) AS n FROM ax_objects WHERE raw_xml IS NOT NULL').get() as { n: number }).n,
        objects: (db.prepare('SELECT COUNT(*) AS n FROM ax_objects').get() as { n: number }).n,
        languages: (db.prepare('SELECT DISTINCT language FROM ax_labels ORDER BY language').all() as { language: string }[]).map((r) => r.language),
      };
    } finally {
      db.close();
    }
  }

  it('builds without raw XML and with the team languages by default, then updates in place', async () => {
    const sdk = makeSdk(tmp());
    const dbPath = path.join(tmp(), 'std', 'standard_index.db');
    const code = await indexStandardCommand({ packagesDir: sdk, dbPath, appVersion: '10.0.2790.105' }, {});
    expect(err.join('\n')).not.toContain('failed');
    expect(code).toBe(0);
    const index = readIndex(dbPath);
    expect(index).toMatchObject({ kind: 'standard', rawXml: '0', appVersion: '10.0.2790.105', storedXml: 0, objects: 2, languages: ['de', 'en-US'] });
    expect(index.provenance).toMatchObject({ kind: 'standard', located: '--packages', storeRawXml: false, publishers: { 'Microsoft Corporation': 1 } });
    expect(JSON.stringify(index.provenance)).not.toContain(sdk);
    expect(readStandardIndexSource(dbPath)).toMatchObject({ packagesDir: path.resolve(sdk), storeRawXml: false, applicationVersion: '10.0.2790.105' });
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ rebuilt: true, objects: 2, storeRawXml: false });

    expect(await indexStandardCommand({ packagesDir: sdk, dbPath, appVersion: '10.0.2790.105' }, {})).toBe(0);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ rebuilt: false, added: 0 });
    expect(fs.existsSync(`${dbPath}.building`)).toBe(false);
  }, 60_000);

  it('keeps the application version of the last run over the same folder', async () => {
    const dbPath = path.join(tmp(), 'standard.db');
    const sdk = makeSdk(tmp());
    const versions = () => ({ index: readIndex(dbPath).appVersion, source: readStandardIndexSource(dbPath)?.applicationVersion });
    expect(await indexStandardCommand({ packagesDir: sdk, dbPath, appVersion: '10.0.2790.105' }, {})).toBe(0);
    // In place, then as a new file.
    for (const options of [{}, { force: true }]) {
      expect(await indexStandardCommand({ packagesDir: sdk, dbPath, ...options }, {})).toBe(0);
      expect(versions()).toEqual({ index: '10.0.2790.105', source: '10.0.2790.105' });
    }
    expect(await indexStandardCommand({ packagesDir: sdk, dbPath, appVersion: '10.0.2800.1' }, {})).toBe(0);
    expect(versions()).toEqual({ index: '10.0.2800.1', source: '10.0.2800.1' });
    // Another folder may hold another version.
    expect(await indexStandardCommand({ packagesDir: makeSdk(tmp()), dbPath }, {})).toBe(0);
    expect(versions()).toEqual({ index: null, source: null });
  }, 60_000);

  it('rebuilds from scratch when raw XML is switched on', async () => {
    const sdk = makeSdk(tmp());
    const dbPath = path.join(tmp(), 'standard_index.db');
    expect(await indexStandardCommand({ packagesDir: sdk, dbPath }, {})).toBe(0);
    expect(await indexStandardCommand({ packagesDir: sdk, dbPath, rawXml: 'keep', languages: '*' }, {})).toBe(0);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ rebuilt: true });
    expect(readIndex(dbPath)).toMatchObject({ rawXml: '1', storedXml: 2, languages: ['de', 'en-US', 'fr'] });
  }, 60_000);

  it('never overwrites another index and never reads custom code', async () => {
    const sdk = makeSdk(tmp());
    const other = path.join(tmp(), 'custom_index.db');
    openDb(other).close();
    expect(await indexStandardCommand({ packagesDir: sdk, dbPath: other }, {})).toBe(1);
    expect(err.join('\n')).toMatch(/is not a standard local index; refusing to overwrite/);

    const dbPath = path.join(tmp(), 'standard_index.db');
    expect(await indexStandardCommand({ packagesDir: sdk, dbPath }, { D365_LOCAL_INDEX_DB_PATH: dbPath })).toBe(1);
    expect(err.join('\n')).toMatch(/never mixed/);

    const custom = makeSdk(tmp(), { publisher: 'Contoso', name: 'ContosoExt' });
    expect(await indexStandardCommand({ packagesDir: custom, dbPath }, {})).toBe(1);
    expect(err.join('\n')).toMatch(/never reads custom code/);
    expect(fs.existsSync(dbPath)).toBe(false);

    expect(await indexStandardCommand({ packagesDir: sdk, dbPath }, { D365_CUSTOM_METADATA_DIR: path.join(sdk, 'ApplicationFoundation') })).toBe(1);
    expect(err.join('\n')).toMatch(/overlaps the custom metadata folder/);
  }, 60_000);

  it('lets one run at a time build an index, and takes over the lock of a run that is gone', async () => {
    const dbPath = path.join(tmp(), 'standard_index.db');
    const release = lockStandardIndex(dbPath);
    expect(await indexStandardCommand({ packagesDir: makeSdk(tmp()), dbPath }, {})).toBe(1);
    expect(err.join('\n')).toMatch(new RegExp(`Another index-standard run \\(process ${process.pid}\\)`));
    release();
    fs.writeFileSync(`${dbPath}.lock`, '999999999');
    expect(await indexStandardCommand({ packagesDir: makeSdk(tmp()), dbPath }, {})).toBe(0);
    expect(fs.existsSync(`${dbPath}.lock`)).toBe(false);
  }, 60_000);

  it('rejects a bad application version', async () => {
    expect(await indexStandardCommand({ packagesDir: makeSdk(tmp()), dbPath: path.join(tmp(), 'x.db'), appVersion: '10.0' }, {})).toBe(1);
    expect(err.join('\n')).toMatch(/four-part version/);
  });
});

describe('gateway over a standard local index without raw XML', () => {
  it('reads the full XML of a standard object from the SDK folder', async () => {
    const { Client } = await import('@modelcontextprotocol/client');
    const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
    const { loadGatewayConfig } = await import('../src/gateway/config.js');
    const { launchGateway } = await import('../src/gateway/server.js');
    const { createServer } = await import('node:net');
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const root = tmp();
    const sdk = makeSdk(path.join(root, 'sdk'));
    const customDir = path.join(root, 'custom');
    fs.mkdirSync(path.join(customDir, 'ContosoPkg', 'ContosoPkg', 'AxClass'), { recursive: true });
    const dbPath = path.join(root, 'standard_index.db');
    expect(await indexStandardCommand({ packagesDir: sdk, dbPath }, {})).toBe(0);

    const port = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, '127.0.0.1', () => {
        const { port: free } = probe.address() as { port: number };
        probe.close(() => resolve(free));
      });
    });
    const token = 't'.repeat(40);
    const gateway = await launchGateway(
      loadGatewayConfig({
        D365_CUSTOM_METADATA_DIR: customDir,
        D365_LOCAL_INDEX_DB_PATH: path.join(root, 'state', 'custom_index.db'),
        D365_INDEX_DB_PATH: path.join(root, 'unused.db'),
        D365_GATEWAY_TOKEN: token,
        D365_GATEWAY_PORT: String(port),
        D365_GATEWAY_STANDARD_INDEX_DB_PATH: dbPath,
      })
    );
    const client = new Client({ name: 'standard-local-index-test', version: '1.0.0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(gateway.url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
      const result = (await client.callTool({ name: 'get_element_xml', arguments: { type: 'Class', name: 'SampleClass' } })) as {
        isError?: boolean;
        content: { type: string; text: string }[];
      };
      const text = result.content.map((part) => part.text).join('\n');
      expect(result.isError).not.toBe(true);
      expect(text).toContain('class SampleClass extends RunBaseBatch');
    } finally {
      await client.close();
      await gateway.stop();
    }
  }, 60_000);
});

describe('relabelStandardRows', () => {
  it('retags hosted rows of the payload as standard and leaves other items alone', async () => {
    const { relabelStandardRows } = await import('../src/gateway/standardPort.js');
    const payload = [{ name: 'CustTable', source: 'hosted' }, { name: 'X', source: 'local', shadowedHosted: true, nested: { source: 'hosted' } }];
    const warning = JSON.stringify({ gateway: { warnings: ['hosted unavailable: x'] } });
    const result = relabelStandardRows({ content: [{ type: 'text', text: JSON.stringify(payload) }, { type: 'text', text: warning }] });
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual([
      { name: 'CustTable', source: 'standard' },
      { name: 'X', source: 'local', shadowedStandard: true, nested: { source: 'standard' } },
    ]);
    expect((result.content[1] as { text: string }).text).toBe(warning);
    const plain = { content: [{ type: 'text' as const, text: 'not json' }] };
    expect(relabelStandardRows(plain)).toBe(plain);
  });
});
