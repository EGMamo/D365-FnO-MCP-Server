import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkCustomMetadataDir } from '../src/cli/checks.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(testDir, 'fixtures');

let root: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'd365-checks-')));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

/** Puts one fixture XML file at `<base>/<pkg>/<model>/<typeDir>/<name>.xml` and returns its path. */
function stageObject(
  base: string,
  options: { pkg?: string; model?: string; typeDir?: string; fixture?: string; name?: string } = {}
): string {
  const { pkg = 'Package', model = 'Model', typeDir = 'AxTable', fixture = 'AxTableSample.xml', name = 'X' } = options;
  const dir = path.join(base, pkg, model, typeDir);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.xml`);
  fs.copyFileSync(path.join(fixturesDir, fixture), file);
  return file;
}

describe('checkCustomMetadataDir', () => {
  it('fails for a folder that does not exist', async () => {
    const result = await checkCustomMetadataDir(path.join(root, 'missing'));
    expect(result).toMatchObject({ name: 'gateway-custom-dir', status: 'fail' });
    expect(result.message).toContain('is not readable (ENOENT)');
  });

  it('warns for an empty readable folder', async () => {
    const result = await checkCustomMetadataDir(root);
    expect(result).toMatchObject({ name: 'gateway-custom-dir', status: 'warn' });
    expect(result.message).toContain('the local index would be empty');
  });

  it('passes for the Package/Model/AxTable layout and names the object it found', async () => {
    stageObject(root, { pkg: 'MyPackage', model: 'My Model', name: 'SampleTable' });
    const result = await checkCustomMetadataDir(root);
    expect(result).toMatchObject({ name: 'gateway-custom-dir', status: 'pass' });
    expect(result.message).toMatch(/found Table SampleTable in MyPackage\/My Model/);
  });
});
