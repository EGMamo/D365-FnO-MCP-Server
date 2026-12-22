import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { fileURLToPath, pathToFileURL } from 'url';
import { createRequire } from 'node:module';
import { parse } from 'dotenv';
import { HELP_TEXT } from '../src/cli/args.js';
import { runIndexPass } from '../src/cli/index-command.js';
import { publishBundle } from './helpers/bundleStore.js';

const execFileAsync = promisify(execFile);
const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..');
const fixturesDir = path.join(testDir, 'fixtures');
const entry = path.join(repoRoot, 'src', 'index.ts');
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runCli(args: string[], env: Record<string, string>, cwd: string, input = ''): Promise<RunResult> {
  try {
    const inheritedEnv = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !/^(D365_|MCP_|DOTENV_)/.test(name))
    );
    const run = execFileAsync(process.execPath, ['--import', tsx, entry, ...args], {
      cwd,
      env: { ...inheritedEnv, ...env },
      timeout: 120_000,
    });
    // execFile leaves the child's stdin open, so a command that reads it would wait for the timeout.
    run.child.stdin?.end(input);
    const { stdout, stderr } = await run;
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

function stagePackages(root: string) {
  const layout: [string, string, string][] = [
    ['AxTable', 'AxTableSample.xml', 'SampleTable'],
    ['AxClass', 'AxClassSample.xml', 'SampleClass'],
    ['AxEnum', 'AxEnumSample.xml', 'SampleEnum'],
  ];
  for (const [typeDir, fixture, name] of layout) {
    const dir = path.join(root, 'TestPackage', 'TestModel', typeDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(path.join(fixturesDir, fixture), path.join(dir, `${name}.xml`));
  }
}

describe('CLI', () => {
  let workDir: string;
  let packagesDir: string;
  let baseEnv: Record<string, string>;

  beforeAll(async () => {
    workDir = fs.mkdtempSync(path.join(testDir, '.tmp-cli-'));
    packagesDir = path.join(workDir, 'PackagesLocalDirectory');
    stagePackages(packagesDir);
    // An index of the staged packages, published as the active bundle of a store: what `serve` runs from.
    const dbPath = path.join(workDir, 'index.db');
    await runIndexPass(packagesDir, dbPath, false);
    const storePath = path.join(workDir, 'store');
    publishBundle({ dbPath, storePath, sourceRoot: packagesDir, version: '10.0.2500.1' });
    baseEnv = {
      D365_ARTIFACT_STORE_PATH: storePath,
      MCP_API_KEY: 'a'.repeat(40),
      DOTENV_CONFIG_PATH: path.join(workDir, '.env.absent'),
    };
  });

  afterAll(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('doctor reads the active bundle and says to serve, with no warnings', async () => {
    const res = await runCli(['doctor'], baseEnv, workDir);
    expect(res.stdout).toMatch(/\[PASS\] artifact-store: Active bundle sha256:[a-f0-9]{64}: application version 10\.0\.2500\.1, 3 objects/);
    expect(res.stdout).toContain('[PASS] glossary');
    expect(res.stdout).toContain('0 failed, 0 warning(s)');
    expect(res.stdout).toContain('Next: run `d365-fno-mcp-server serve`');
    expect(res.stdout).not.toContain('workspace-capabilities');
    expect(res.code).toBe(0);
  }, 120_000);

  it('doctor warns when the store has no active bundle yet', async () => {
    const res = await runCli(['doctor'], { ...baseEnv, D365_ARTIFACT_STORE_PATH: path.join(workDir, 'empty-store') }, workDir);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('[WARN] artifact-store: No active bundle');
    expect(res.stdout).toContain('Next: publish a bundle to the store');
  }, 120_000);

  it('doctor points a machine with nothing configured at setup', async () => {
    const res = await runCli(['doctor'], { DOTENV_CONFIG_PATH: baseEnv.DOTENV_CONFIG_PATH }, workDir);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain('[FAIL] artifact-store: D365_ARTIFACT_STORE_PATH is not set');
    expect(res.stdout).toContain('Next: run `d365-fno-mcp-server setup`.');
  }, 120_000);

  it('doctor fails when the active bundle is missing from the store', async () => {
    const storePath = path.join(workDir, 'broken-store');
    fs.cpSync(baseEnv.D365_ARTIFACT_STORE_PATH, storePath, { recursive: true });
    fs.rmSync(path.join(storePath, 'bundles'), { recursive: true });
    const res = await runCli(['doctor'], { ...baseEnv, D365_ARTIFACT_STORE_PATH: storePath }, workDir);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain('[FAIL] artifact-store: Cannot read the active bundle');
  }, 120_000);

  it('doctor checks the Azure Blob settings without contacting the store', async () => {
    const env = { ...baseEnv, D365_ARTIFACT_SOURCE: 'azure-blob', D365_ARTIFACT_ACCOUNT_URL: 'https://account.blob.core.windows.net' };
    expect((await runCli(['doctor'], env, workDir)).stdout).toContain('[FAIL] artifact-store: D365_ARTIFACT_SOURCE=azure-blob also needs D365_ARTIFACT_CONTAINER.');
    const complete = await runCli(['doctor'], { ...env, D365_ARTIFACT_CONTAINER: 'd365-artifacts' }, workDir);
    expect(complete.stdout).toContain('[PASS] artifact-store: Azure Blob store configured');
    expect(complete.code).toBe(0);
  }, 120_000);

  it('serve refuses to start without a bundle store, also when an index file is configured', async () => {
    const res = await runCli(
      ['serve'],
      { DOTENV_CONFIG_PATH: baseEnv.DOTENV_CONFIG_PATH, MCP_API_KEY: 'a'.repeat(40), D365_INDEX_DB_PATH: path.join(workDir, 'index.db') },
      workDir
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('D365_ARTIFACT_STORE_PATH: is required: serve runs from a bundle store only');
  }, 120_000);

  it('index-status says that it was removed', async () => {
    const res = await runCli(['index-status'], baseEnv, workDir);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('index-status was removed');
    expect(res.stderr).not.toContain('Unknown command');
  }, 120_000);

  it('doctor fails on a malformed API key without echoing it', async () => {
    const res = await runCli(['doctor'], { ...baseEnv, MCP_API_KEY: 'shortkey' }, workDir);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain('[FAIL] api-keys');
    expect(res.stdout).not.toContain('shortkey');
  }, 120_000);

  it('doctor fails an HTTP deployment without API keys', async () => {
    const env = { ...baseEnv };
    delete env.MCP_API_KEY;
    const res = await runCli(['doctor'], env, workDir);
    expect(res.code).toBe(1);
    expect(res.stdout).toContain('[FAIL] api-keys');
  }, 120_000);

  it('doctor accepts named keys from MCP_API_KEYS', async () => {
    const env = { ...baseEnv, MCP_API_KEYS: `alice=${'a'.repeat(40)},bob=${'b'.repeat(40)}` };
    delete (env as Record<string, string>).MCP_API_KEY;
    const res = await runCli(['doctor'], env, workDir);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('[PASS] api-keys: 2 API key(s) configured: alice, bob');
  }, 120_000);

  it('index-release-plans says that it was removed and names the skill', async () => {
    const res = await runCli(['index-release-plans', '--all-products'], baseEnv, workDir);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('index-release-plans was removed');
    expect(res.stderr).toContain('d365-release-impact');
    expect(res.stderr).not.toContain('Unknown command');
  });

  it('index-trace says that it was removed and names the skill', async () => {
    const res = await runCli(['index-trace', '--trace', 'Posting'], baseEnv, workDir);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('index-trace was removed');
    expect(res.stderr).toContain('d365-trace-analysis');
    expect(res.stderr).not.toContain('Unknown command');
  });

  it('index-bp says that it was removed and names the skill', async () => {
    const res = await runCli(['index-bp', 'Dynamics.AX.MyModel.xppbp.xml'], baseEnv, workDir);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('index-bp was removed');
    expect(res.stderr).toContain('d365-bp-findings');
    expect(res.stderr).not.toContain('Unknown command');
  });

  it('index-docs says that it was removed and names the Learn MCP server', async () => {
    const res = await runCli(['index-docs', '--url', 'https://docs.example.com'], baseEnv, workDir);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('index-docs was removed');
    expect(res.stderr).toContain('https://learn.microsoft.com/api/mcp');
    expect(res.stderr).not.toContain('Unknown command');
  });

  it('index refuses: full local indexes are no longer supported', async () => {
    const untouched = path.join(workDir, 'never-built.db');
    const res = await runCli(['index', '--force'], { ...baseEnv, D365_INDEX_DB_PATH: untouched }, workDir);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('Full local indexes are no longer supported. Local mode indexes only your custom models (setup --mode local)');
    expect(fs.existsSync(untouched)).toBe(false);
  }, 120_000);

  it('setup --non-interactive --mode local writes the custom models folder, and keeps an existing .env without --force', async () => {
    const setupDir = fs.mkdtempSync(path.join(testDir, '.tmp-cli-setup-'));
    const env = { DOTENV_CONFIG_PATH: path.join(setupDir, '.env.absent') };
    const args = ['setup', '--non-interactive', '--mode', 'local', '--custom-dir', packagesDir];
    const res = await runCli(args, env, setupDir);

    expect(res.code).toBe(0);
    const envFile = fs.readFileSync(path.join(setupDir, '.env'), 'utf-8');
    expect(parse(envFile)).toEqual({ D365_CUSTOM_METADATA_DIR: packagesDir });
    expect(res.stdout).toContain('Next: run `d365-fno-mcp-server doctor`, then `d365-fno-mcp-server gateway`.');

    const again = await runCli(args, env, setupDir);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain('--force');
    expect(fs.readFileSync(path.join(setupDir, '.env'), 'utf-8')).toBe(envFile);
    fs.chmodSync(path.join(setupDir, '.env'), 0o644);
    expect((await runCli([...args, '--force'], env, setupDir)).code).toBe(0);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(setupDir, '.env')).mode & 0o777).toBe(0o600);
    fs.rmSync(setupDir, { recursive: true, force: true });
  }, 120_000);

  it('setup refuses the flags of the removed full-local-index mode by name', async () => {
    const setupDir = fs.mkdtempSync(path.join(testDir, '.tmp-cli-setup-'));
    const res = await runCli(
      ['setup', '--non-interactive', '--packages-dir', packagesDir, '--api-key', 'k'.repeat(40)],
      { DOTENV_CONFIG_PATH: path.join(setupDir, '.env.absent') },
      setupDir
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('--packages-dir is no longer supported: setup no longer builds a full local index.');
    expect(fs.existsSync(path.join(setupDir, '.env'))).toBe(false);
    fs.rmSync(setupDir, { recursive: true, force: true });
  }, 120_000);

  it('setup --non-interactive --mode hosted writes the gateway settings', async () => {
    const setupDir = fs.mkdtempSync(path.join(testDir, '.tmp-cli-setup-'));
    const keyFile = path.join(setupDir, 'hosted-api-key');
    fs.writeFileSync(keyFile, 'hosted-key-0123456789-abcdef\n');
    const res = await runCli(
      [
        'setup',
        '--non-interactive',
        '--mode',
        'hosted',
        '--hosted-url',
        'https://hosted.example.com',
        '--hosted-api-key-file',
        keyFile,
        '--custom-dir',
        packagesDir,
      ],
      { DOTENV_CONFIG_PATH: path.join(setupDir, '.env.absent') },
      setupDir
    );

    expect(res.code).toBe(0);
    expect(parse(fs.readFileSync(path.join(setupDir, '.env'), 'utf-8'))).toEqual({
      D365_HOSTED_MCP_URL: 'https://hosted.example.com/mcp',
      D365_HOSTED_API_KEY_FILE: keyFile,
      D365_CUSTOM_METADATA_DIR: packagesDir,
    });
    expect(res.stdout).toContain('Next: run `d365-fno-mcp-server doctor`, then `d365-fno-mcp-server gateway`.');
    if (process.platform !== 'win32') expect(fs.statSync(path.join(setupDir, '.env')).mode & 0o777).toBe(0o600);
    fs.rmSync(setupDir, { recursive: true, force: true });
  }, 120_000);

  it('setup rejects a bare --mode and a value swallowed by --non-interactive, writing nothing', async () => {
    const setupDir = fs.mkdtempSync(path.join(testDir, '.tmp-cli-setup-'));
    const env = { DOTENV_CONFIG_PATH: path.join(setupDir, '.env.absent') };

    const bare = await runCli(['setup', '--non-interactive', '--mode'], env, setupDir);
    expect(bare.code).toBe(1);
    expect(bare.stderr).toContain('--mode needs a value.');

    const swallowed = await runCli(['setup', '--non-interactive', 'hosted'], env, setupDir);
    expect(swallowed.code).toBe(1);
    expect(swallowed.stderr).toContain('--non-interactive does not take a value');

    const unknown = await runCli(['setup', '--non-interactive', '--mode', 'cloud'], env, setupDir);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('--mode must be "local" or "hosted".');

    expect(fs.existsSync(path.join(setupDir, '.env'))).toBe(false);
    fs.rmSync(setupDir, { recursive: true, force: true });
  }, 120_000);

  it('setup asks its questions on a pipe, reads every answer sent at once, and runs the real checks', async () => {
    const setupDir = fs.mkdtempSync(path.join(testDir, '.tmp-cli-setup-'));
    const answers = ['1', packagesDir, '', 'y'].join('\n') + '\n';
    const res = await runCli(['setup'], { DOTENV_CONFIG_PATH: path.join(setupDir, '.env.absent') }, setupDir, answers);

    expect(res.code).toBe(0);
    expect(parse(fs.readFileSync(path.join(setupDir, '.env'), 'utf-8'))).toEqual({ D365_CUSTOM_METADATA_DIR: packagesDir });
    expect(res.stdout).toContain('[PASS] gateway-hosted: local mode, no hosted server configured');
    expect(res.stdout).toContain('Next: run `d365-fno-mcp-server gateway`.');
    fs.rmSync(setupDir, { recursive: true, force: true });
  }, 120_000);

  it('setup with nothing on stdin exits 1 and writes nothing, instead of exiting 0 silently', async () => {
    const setupDir = fs.mkdtempSync(path.join(testDir, '.tmp-cli-setup-'));
    const res = await runCli(['setup'], { DOTENV_CONFIG_PATH: path.join(setupDir, '.env.absent') }, setupDir);

    expect(res.code).toBe(1);
    expect(res.stderr).toContain('Input ended before setup finished; nothing was written.');
    expect(fs.existsSync(path.join(setupDir, '.env'))).toBe(false);
    fs.rmSync(setupDir, { recursive: true, force: true });
  }, 120_000);

  it('prepare-bundle writes bundle options and prints only its JSON summary on stdout', async () => {
    const versioned = path.join(workDir, 'cache', '10.0.2645.124', 'PackagesLocalDirectory');
    stagePackages(versioned);
    const securityDir = path.join(versioned, 'TestPackage', 'TestModel', 'AxSecurityRole');
    fs.mkdirSync(securityDir, { recursive: true });
    fs.copyFileSync(path.join(fixturesDir, 'AxSecurityRoleSample.xml'), path.join(securityDir, 'SampleClerkRole.xml'));
    const labelDir = path.join(versioned, 'TestPackage', 'TestModel', 'AxLabelFile', 'LabelResources', 'en-US');
    fs.mkdirSync(labelDir, { recursive: true });
    fs.writeFileSync(path.join(labelDir, 'SampleLabels.en-US.label.txt'), 'Account=Account\n');
    const acquired = { fileName: 'asset', sha256: 'f'.repeat(64), bytes: 1, acquiredAt: '2025-10-04T05:30:00Z' };
    const sources = path.join(workDir, 'sources.json');
    fs.writeFileSync(sources, JSON.stringify({
      schemaVersion: 1,
      applicationVersion: '10.0.2645.124',
      dataverseEnvironmentUri: 'https://contoso.crm.dynamics.com/',
      packagesLocalDirectory: versioned,
      sources: { systemmetadata: acquired, finopsvsix22: acquired, crossreference: acquired },
    }));
    const bundleOptions = path.join(workDir, 'bundle-options.json');
    const args = [
      'prepare-bundle', '--sources', sources, '--db-path', path.join(workDir, 'candidate.db'),
      '--bundle-options', bundleOptions, '--release-id', 'service-update-45',
    ];

    const res = await runCli(args, baseEnv, workDir);
    expect(res.code).toBe(0);
    expect(res.stdout).not.toContain('\r');
    expect(JSON.parse(res.stdout)).toEqual({
      applicationVersion: '10.0.2645.124',
      objects: 4,
      releaseId: 'service-update-45',
      bundleOptionsFile: bundleOptions,
    });
    expect(JSON.parse(fs.readFileSync(bundleOptions, 'utf8'))).toMatchObject({ releaseId: 'service-update-45' });

    const again = await runCli(args, baseEnv, workDir);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain('Refusing to overwrite');
  }, 120_000);

  it('gateway prints every configuration problem and exits 1 without echoing the key', async () => {
    const key = 'hosted-secret-key-0123456789-abcdefghijklmnop';
    const res = await runCli(
      ['gateway'],
      { DOTENV_CONFIG_PATH: baseEnv.DOTENV_CONFIG_PATH, D365_HOSTED_MCP_URL: 'http://hosted.example.com/mcp', D365_HOSTED_API_KEY: key },
      workDir
    );
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('Gateway configuration validation failed');
    expect(res.stderr).toContain('D365_HOSTED_MCP_URL: must use https://');
    expect(res.stderr).toContain('D365_CUSTOM_METADATA_DIR: is required');
    expect(res.stdout + res.stderr).not.toContain(key);
    // Nothing was started or written beside the failing configuration.
    expect(fs.existsSync(path.join(workDir, '.d365'))).toBe(false);
  }, 120_000);

  it('doctor checks the gateway settings and the hosted server when D365_HOSTED_MCP_URL is set', async () => {
    const key = 'hosted-secret-key-0123456789-abcdefghijklmnop';
    const res = await runCli(
      ['doctor'],
      {
        ...baseEnv,
        // Port 9 (discard) refuses connections, so the hosted server counts as unreachable.
        D365_HOSTED_MCP_URL: 'http://127.0.0.1:9/mcp',
        D365_HOSTED_API_KEY: key,
        D365_CUSTOM_METADATA_DIR: packagesDir,
        D365_LOCAL_INDEX_DB_PATH: path.join(workDir, 'gateway-state', 'custom_index.db'),
        D365_GATEWAY_UPSTREAM_TIMEOUT_MS: '2000',
      },
      workDir
    );
    expect(res.code).toBe(1);
    expect(res.stdout).toContain('[PASS] gateway-config');
    expect(res.stdout).toContain('[PASS] gateway-custom-dir');
    expect(res.stdout).toContain('[PASS] gateway-local-index');
    expect(res.stdout).toContain('[FAIL] gateway-hosted-health');
    expect(res.stdout).toContain('still starts and answers your custom models');
    expect(res.stdout + res.stderr).not.toContain(key);
  }, 120_000);

  it('exits non-zero for an unknown command', async () => {
    const res = await runCli(['bogus'], baseEnv, workDir);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('Unknown command: bogus');
  }, 120_000);

  it('prints help', async () => {
    const res = await runCli(['--help'], baseEnv, workDir);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('Commands:');
    expect(res.stdout).toContain('prepare-bundle');
  }, 120_000);

  it('documents the gateway command and its environment in help', () => {
    expect(HELP_TEXT).toContain('gateway ');
    for (const name of ['D365_HOSTED_MCP_URL', 'D365_HOSTED_API_KEY', 'D365_CUSTOM_METADATA_DIR', 'D365_LOCAL_INDEX_DB_PATH', 'D365_GATEWAY_PORT', 'D365_GATEWAY_TOKEN']) {
      expect(HELP_TEXT).toContain(name);
    }
  });

  it('documents the setup modes and their flags in help', () => {
    for (const flag of ['--mode', '--index-path', '--deploy', '--hosted-url', '--hosted-api-key', '--hosted-api-key-file', '--custom-dir']) {
      expect(HELP_TEXT).toContain(flag);
    }
  });

  it('shows the same help text in the README CLI reference', () => {
    // Windows checkouts may convert the README to CRLF.
    const readme = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf-8').replace(/\r\n/g, '\n');
    expect(readme).toContain(HELP_TEXT.trimEnd());
  });

  it('omits retired index transfer commands from help', () => {
    expect(HELP_TEXT).not.toMatch(/index-status|publish-index|pull-index|upload-index|D365_INDEX_URL/);
    // --server belongs to keys alone now; the retired index transfer commands used it too.
    const serverLines = HELP_TEXT.split('\n').filter((line) => line.includes('--server'));
    expect(serverLines.length).toBeGreaterThan(0);
    for (const line of serverLines) expect(line).toMatch(/^\s+(keys |--server <url> {8}The hosted server)/);
  });
});
