import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanPackagesDir } from '../src/indexer/scanner.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('scanPackagesDir', () => {
  it.each(['proj [Main]', 'proj {a,b}', 'proj +(x)'])(
    'finds objects when the folder name contains glob syntax: %s',
    async (folderName) => {
      const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-scanner-'));
      roots.push(parent);
      const root = path.join(parent, folderName);
      const klass = path.join(root, 'PkgA', 'ModelA', 'AxClass', 'Foo.xml');
      fs.mkdirSync(path.dirname(klass), { recursive: true });
      fs.writeFileSync(klass, '<AxClass/>');

      const found: string[] = [];
      for await (const file of scanPackagesDir(root)) found.push(`${file.type}:${file.name}`);
      // Also the fallback depth, where the folder given is a single package.
      const inner: string[] = [];
      for await (const file of scanPackagesDir(path.join(root, 'PkgA'))) inner.push(`${file.type}:${file.name}`);

      expect(found).toEqual(['Class:Foo']);
      expect(inner).toEqual(['Class:Foo']);
    }
  );

  it('returns metadata and modification times collected during the glob walk', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-scanner-'));
    roots.push(root);
    const table = path.join(root, 'ApplicationSuite', 'Foundation', 'AxTable', 'CustTable.xml');
    const label = path.join(
      root,
      'ApplicationPlatform',
      'Platform',
      'AxLabelFile',
      'LabelResources',
      'en-US',
      'SYS.en-US.label.txt'
    );
    fs.mkdirSync(path.dirname(table), { recursive: true });
    fs.mkdirSync(path.dirname(label), { recursive: true });
    fs.writeFileSync(table, '<AxTable/>');
    fs.writeFileSync(label, 'SYS1=Customer');
    const tableMtime = fs.statSync(table).mtimeMs;
    const labelMtime = fs.statSync(label).mtimeMs;

    const files = [];
    for await (const file of scanPackagesDir(root)) files.push(file);

    expect(files).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'Table',
        name: 'CustTable',
        package: 'ApplicationSuite',
        model: 'Foundation',
        filePath: table,
        mtime: tableMtime,
      }),
      expect.objectContaining({
        type: 'Label',
        name: 'SYS.en-US',
        package: 'ApplicationPlatform',
        model: 'Platform',
        filePath: label,
        mtime: labelMtime,
      }),
    ]));
  });

  it('keeps only the label languages asked for, ignoring case, and never filters objects', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-scanner-'));
    roots.push(root);
    const put = (...parts: string[]) => {
      const file = path.join(root, ...parts);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'X');
      return file;
    };
    const labels = (language: string, pkg = 'Pkg') =>
      put(pkg, 'Model', 'AxLabelFile', 'LabelResources', language, `SYS.${language}.label.txt`);
    put('Pkg', 'Model', 'AxClass', 'Foo.xml');
    for (const language of ['en-US', 'de', 'de-AT', 'fr', 'ar']) labels(language);
    // Another package: on a case-insensitive file system (Windows, macOS) en-us would share the en-US folder.
    labels('en-us', 'Pkg2');

    const names = async (labelLanguages?: string[]) => {
      const found: string[] = [];
      for await (const file of scanPackagesDir(root, { labelLanguages })) found.push(`${file.type}:${file.name}`);
      return found.sort();
    };

    expect(await names(['EN-us', 'de', 'ar'])).toEqual(['Class:Foo', 'Label:SYS.ar', 'Label:SYS.de', 'Label:SYS.en-US', 'Label:SYS.en-us']);
    expect(await names(['*'])).toHaveLength(7);
    expect(await names([])).toHaveLength(7);
    expect(await names()).toHaveLength(7);
    // The fallback depth (a single package folder) filters the same way.
    const inner: string[] = [];
    for await (const file of scanPackagesDir(path.join(root, 'Pkg'), { labelLanguages: ['fr'] })) inner.push(`${file.type}:${file.name}`);
    expect(inner.sort()).toEqual(['Class:Foo', 'Label:SYS.fr']);
  });

  it('reads label files whose suffix is .Label.txt, as the SDK Leave package spells 15 of them', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-scanner-'));
    roots.push(root);
    const dir = (language: string) => path.join(root, 'Leave', 'Leave', 'AxLabelFile', 'LabelResources', language);
    for (const [language, file] of [['de', 'Leave.de.Label.txt'], ['fr', 'Leave.fr.Label.txt'], ['en-US', 'Leave.en-US.label.txt']]) {
      fs.mkdirSync(dir(language), { recursive: true });
      fs.writeFileSync(path.join(dir(language), file), '@Leave1=x\n');
    }

    const found: string[] = [];
    for await (const file of scanPackagesDir(root, { labelLanguages: ['en-US', 'de'] })) found.push(`${file.type}:${file.name}:${file.package}`);

    expect(found.sort()).toEqual(['Label:Leave.de:Leave', 'Label:Leave.en-US:Leave']);
  });

  it('reads only the package/model/type depth, skipping build output folders', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-scanner-'));
    roots.push(root);
    const put = (...parts: string[]) => {
      const file = path.join(root, ...parts);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '<AxClass/>');
      return file;
    };
    const real = put('ApplicationSuite', 'Foundation', 'AxClass', 'Real.xml');
    put('ApplicationSuite', 'XppMetadata', 'Foundation', 'AxClass', 'Real.xml');
    put('ApplicationSuite', 'bin', 'Nested', 'AxClass', 'Compiled.xml');

    const files = [];
    for await (const file of scanPackagesDir(root)) files.push(file.filePath);

    expect(files).toEqual([real]);
  });

  it('searches the whole tree when pointed at a single package folder', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-scanner-'));
    roots.push(root);
    const file = path.join(root, 'ApplicationSuite', 'Foundation', 'AxClass', 'Real.xml');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '<AxClass/>');

    const files = [];
    for await (const scanned of scanPackagesDir(path.join(root, 'ApplicationSuite'))) files.push(scanned);

    expect(files).toEqual([
      expect.objectContaining({ type: 'Class', name: 'Real', package: 'ApplicationSuite', model: 'Foundation', filePath: file }),
    ]);
  });

  // The standard SDK spells some type folders in another case (axsecurityprivilege, AxEDT, axMap, AxlabelFile).
  // Windows and macOS find them whatever the spelling; a Linux file system does not, so the walk must not care.
  const oddCase: [string[], string][] = [
    [['ApplicationSuite', 'Foundation', 'axsecurityprivilege', 'CustTableView.xml'], 'SecurityPrivilege:CustTableView'],
    [['ApplicationSuite', 'Foundation', 'axsecurityduty', 'CustTableMaintain.xml'], 'SecurityDuty:CustTableMaintain'],
    [['ApplicationFoundation', 'ApplicationFoundation', 'axsecurityrole', 'SystemUser.xml'], 'SecurityRole:SystemUser'],
    [['ApplicationPlatform', 'ApplicationPlatform', 'axMap', 'SysDataSetCacheTableMap.xml'], 'Map:SysDataSetCacheTableMap'],
    [['PersonnelManagement', 'PersonnelManagement', 'AxEDT', 'PayrollRate.xml'], 'Edt:PayrollRate'],
    [['Directory', 'Directory', 'AxClass', 'Upper.XML'], 'Class:Upper'],
    [['FinancialReporting', 'FinancialReporting', 'AxlabelFile', 'LabelResources', 'en-us', 'FinancialReporting.en-US.label.txt'], 'Label:FinancialReporting.en-US'],
    [['FleetManagement', 'FleetManagement', 'AxLabelFile', 'labelresources', 'en-Us', 'FLM.en-us.label.txt'], 'Label:FLM.en-us'],
  ];

  it('finds type folders, label folders and file endings spelled in another letter case', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-scanner-'));
    roots.push(root);
    for (const [parts] of oddCase) {
      const file = path.join(root, ...parts);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '<x/>');
    }

    const found: string[] = [];
    for await (const file of scanPackagesDir(root, { labelLanguages: ['en-US'] })) {
      found.push(`${file.type}:${file.name}`);
      // The path is the one on disk, so the file can be opened where names are case-sensitive.
      expect(fs.existsSync(file.filePath)).toBe(true);
    }
    expect(found.sort()).toEqual(oddCase.map(([, expected]) => expected).sort());

    // The same at the fallback depth, pointed at one package.
    const inner: string[] = [];
    for await (const file of scanPackagesDir(path.join(root, 'ApplicationSuite'))) inner.push(`${file.type}:${file.name}`);
    expect(inner.sort()).toEqual(['SecurityDuty:CustTableMaintain', 'SecurityPrivilege:CustTableView']);
  });

  it('reads both folders when one model holds a type folder in two spellings', async (context) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-scanner-'));
    roots.push(root);
    const model = path.join(root, 'ApplicationSuite', 'Foundation');
    fs.mkdirSync(path.join(model, 'AxSecurityPrivilege'), { recursive: true });
    // Only a case-sensitive file system can hold both folders.
    if (fs.existsSync(path.join(model, 'axsecurityprivilege'))) return context.skip();
    fs.mkdirSync(path.join(model, 'axsecurityprivilege'));
    fs.writeFileSync(path.join(model, 'AxSecurityPrivilege', 'First.xml'), '<x/>');
    fs.writeFileSync(path.join(model, 'axsecurityprivilege', 'Second.xml'), '<x/>');
    fs.mkdirSync(path.join(model, 'AxEdt'));
    fs.mkdirSync(path.join(model, 'AxEDT'));
    fs.writeFileSync(path.join(model, 'AxEdt', 'One.xml'), '<x/>');
    fs.writeFileSync(path.join(model, 'AxEDT', 'Two.xml'), '<x/>');

    const found: string[] = [];
    for await (const file of scanPackagesDir(root)) found.push(`${file.type}:${file.name}`);

    expect(found.sort()).toEqual(['Edt:One', 'Edt:Two', 'SecurityPrivilege:First', 'SecurityPrivilege:Second']);
  });

  describe.skipIf(process.platform === 'win32')('confined to the scanned folder', () => {
    function tree() {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'd365-scanner-'));
      roots.push(root);
      const outside = path.join(root, 'outside');
      const packages = path.join(root, 'packages');
      fs.mkdirSync(path.join(outside, 'classes'), { recursive: true });
      fs.writeFileSync(path.join(outside, 'secret.xml'), '<AxClass/>');
      fs.writeFileSync(path.join(outside, 'classes', 'Foreign.xml'), '<AxClass/>');
      const model = path.join(packages, 'Pkg', 'Model');
      fs.mkdirSync(path.join(model, 'AxClass'), { recursive: true });
      fs.writeFileSync(path.join(model, 'AxClass', 'Real.xml'), '<AxClass/>');
      return { packages, outside, model };
    }

    async function names(dir: string, confined: boolean): Promise<string[]> {
      const found = [];
      for await (const file of scanPackagesDir(dir, { confined })) found.push(`${file.type}:${file.name}`);
      return found.sort();
    }

    it('skips a file or a folder whose real path is elsewhere, and a link that leads nowhere', async () => {
      const { packages, outside, model } = tree();
      fs.symlinkSync(path.join(outside, 'secret.xml'), path.join(model, 'AxClass', 'Linked.xml'));
      fs.symlinkSync(path.join(outside, 'missing.xml'), path.join(model, 'AxClass', 'Dangling.xml'));
      fs.symlinkSync(path.join(outside, 'classes'), path.join(model, 'AxEnum'));

      expect(await names(packages, true)).toEqual(['Class:Real']);
      // The scan alone follows links, which is why the gateway asks for the confined one.
      expect(await names(packages, false)).toEqual(['Class:Dangling', 'Class:Linked', 'Class:Real', 'Enum:Foreign']);
    });

    it('keeps a link that stays inside the folder, whether the folder itself is reached through a link', async () => {
      const { packages, model } = tree();
      fs.symlinkSync(path.join(model, 'AxClass', 'Real.xml'), path.join(model, 'AxClass', 'Alias.xml'));
      const viaLink = path.join(path.dirname(packages), 'packages-link');
      fs.symlinkSync(packages, viaLink);

      expect(await names(packages, true)).toEqual(['Class:Alias', 'Class:Real']);
      expect(await names(viaLink, true)).toEqual(['Class:Alias', 'Class:Real']);
    });

    it('yields nothing for a folder that does not exist', async () => {
      expect(await names(path.join(os.tmpdir(), 'd365-scanner-missing-folder'), true)).toEqual([]);
    });
  });
});
