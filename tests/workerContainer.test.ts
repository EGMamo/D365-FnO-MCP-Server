import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/** With LF line ends, as a Windows checkout can hold these files with CRLF. */
const read = (file: string): string => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');

describe('worker image', () => {
  it('keeps the entry script with LF line ends on every checkout', () => {
    // /bin/sh in the image reads a CR as part of the command, and the registry build sends the checkout as it is.
    expect(read('.gitattributes')).toMatch(/^scripts\/worker\/\*\.sh text eol=lf$/m);
    expect(fs.readFileSync(path.join(root, 'scripts/worker/container-acquire.sh'), 'utf8')).not.toContain('\r');
  });

  it('is the server image of the same build plus a pinned PowerShell', () => {
    const dockerfile = read('Dockerfile.worker');

    expect(dockerfile).toMatch(/^ARG SERVER_IMAGE=\S+$/m);
    expect(dockerfile).toMatch(/^FROM \$\{SERVER_IMAGE\}$/m);
    // The SQL Server driver comes from the same lock file, installed in a stage of its own (the server image has no npm).
    expect(dockerfile).toMatch(/^FROM node:\S+ AS modules$/m);
    expect(dockerfile).toMatch(/^COPY --from=modules \/app\/node_modules \.\/node_modules$/m);
    expect(dockerfile.indexOf('AS modules')).toBeLessThan(dockerfile.indexOf('FROM ${SERVER_IMAGE}'));
    expect(dockerfile).toMatch(/^ARG PWSH_VERSION=\d+\.\d+\.\d+$/m);
    expect(dockerfile).toMatch(/^ARG PWSH_SHA256=[0-9a-f]{64}$/m);
    expect(dockerfile).toMatch(/ADD --checksum=sha256:\$\{PWSH_SHA256\} \\\n\s+https:\/\/github\.com\/PowerShell\/PowerShell\/releases\/download\/v\$\{PWSH_VERSION\}\//);
    // Not a server: the health check of the base image would mark every run unhealthy.
    expect(dockerfile).toMatch(/^HEALTHCHECK NONE$/m);
    expect(dockerfile).toMatch(/^ENTRYPOINT \["\/bin\/sh", "\/app\/scripts\/worker\/container-acquire\.sh"\]$/m);
  });

  it('gets the acquire scripts through .dockerignore, and nothing else from scripts', () => {
    const ignore = read('.dockerignore').split(/\r?\n/);
    const dockerfile = read('Dockerfile.worker');

    expect(ignore.indexOf('scripts')).toBeGreaterThanOrEqual(0);
    expect(ignore.filter((line) => line.startsWith('!scripts')).sort()).toEqual([
      '!scripts/acquire-ude-assets.ps1',
      '!scripts/worker',
    ]);
    expect(ignore.indexOf('!scripts/worker')).toBeGreaterThan(ignore.indexOf('scripts'));
    expect(ignore.indexOf('!scripts/acquire-ude-assets.ps1')).toBeGreaterThan(ignore.indexOf('scripts'));
    expect(dockerfile).toContain('COPY scripts/acquire-ude-assets.ps1 ./scripts/acquire-ude-assets.ps1');
    expect(dockerfile).toContain('COPY scripts/worker ./scripts/worker');
    // The acquire step finds the asset script next to its own folder.
    expect(read('scripts/worker/acquire-ude-sources.ps1')).toContain(
      "Join-Path (Split-Path $PSScriptRoot -Parent) 'acquire-ude-assets.ps1'",
    );
  });

  it('is built in the registry from the server image of the same tag', () => {
    const build = read('acr-build.yaml');
    const server = build.indexOf('-t $Registry/d365-fno-mcp-server:{{.Values.tag}} -f Dockerfile .');
    const worker = build.indexOf('-t $Registry/d365-fno-mcp-worker:{{.Values.tag}} -f Dockerfile.worker');

    expect(server).toBeGreaterThanOrEqual(0);
    expect(worker).toBeGreaterThan(build.indexOf('- $Registry/d365-fno-mcp-server:{{.Values.tag}}'));
    expect(build).toContain('--build-arg SERVER_IMAGE=$Registry/d365-fno-mcp-server:{{.Values.tag}} .');
    expect(build).toContain('- $Registry/d365-fno-mcp-worker:{{.Values.tag}}');
  });

  it('is built and its helpers are tested in CI', () => {
    const ci = read('.github/workflows/ci.yml');

    expect(ci).toContain('run: ./tests/azure-refresh-helpers.test.ps1');
    expect(ci).toContain('docker build -f Dockerfile.worker --build-arg SERVER_IMAGE=d365-fno-mcp-server:ci');
    // A change to the worker image or to what it copies runs the Docker job.
    expect(ci).toMatch(/out docker "\$\(has '\^\(Dockerfile\(\\\.worker\)\?\|[^']*scripts\/acquire-ude-assets\\\.ps1\)\$\|\^\([^']*scripts\/worker\)\/'\)"/);
  });
});

describe('bundle refresh in a container', () => {
  it('names the subscription on every Azure CLI call and never changes the default one', () => {
    const script = read('scripts/azure-refresh-bundle.ps1');

    expect(script).not.toMatch(/az account set|account', 'set'|account set /);
    expect(script).toMatch(/\$script:Scope = @\('--subscription', \$subscription\)/);
    // Every call carries the scope: the two wrappers add it, and so does each direct call.
    const calls = script.split(/\r?\n/).filter((line) => line.includes('& az '));
    expect(calls.length).toBeGreaterThan(3);
    for (const line of calls) expect(line, line).toContain('@script:Scope');
    expect(script).not.toMatch(/^\s*az [a-z]/m);
  });

  it('starts a run that stops by itself and holds no stored credential', () => {
    const helpers = read('scripts/azure-refresh-helpers.ps1');

    expect(helpers).toMatch(/restartPolicy\s*=\s*'Never'/);
    expect(helpers).toMatch(/type\s*=\s*'UserAssigned'/);
    // The registry is read with the same identity, not with an admin user or a password.
    expect(helpers).toContain('imageRegistryCredentials = @([ordered]@{ server = $RegistryServer; identity = $WorkerIdentityId })');
    expect(helpers).not.toMatch(/username/i);
    // The only password is the one made for the run's own SQL Server, and Azure gets it as secure values only.
    const passwordLines = helpers.split(/\r?\n/).filter((line) => /password/i.test(line) && !line.trimStart().startsWith('#'));
    expect(passwordLines.length).toBeGreaterThan(0);
    for (const line of passwordLines) expect(line).toMatch(/SqlServerPassword|secureValue/);
    expect(helpers).not.toMatch(/value\s*=\s*[^\n]*SqlServerPassword/);
    // The client secret stays in the vault: the config names only the helper that reads it.
    expect(helpers).toContain(`'-SecretHelper', "$script:ContainerConfigRoot/Get-WorkerSecret.ps1"`);
  });
});

const shell = process.platform === 'win32' ? undefined : '/bin/sh';

describe.skipIf(!shell)('container-acquire.sh', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A stand-in server whose `acquire` writes the run status the real one writes, then exits. */
  function run(exitCode: number, env: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-container-'));
    dirs.push(dir);
    const runsRoot = path.join(dir, 'data', 'runs');
    fs.mkdirSync(path.join(dir, 'app', 'dist', 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'acquisition.json'), JSON.stringify({ runsRoot }));
    fs.writeFileSync(
      path.join(dir, 'app', 'dist', 'src', 'index.js'),
      `const fs = require('node:fs'); const path = require('node:path');
       const args = process.argv.slice(2); const runId = args[args.indexOf('--run-id') + 1];
       const runDir = path.join(${JSON.stringify(runsRoot)}, runId);
       fs.mkdirSync(path.join(runDir, 'logs'), { recursive: true });
       const failed = ${exitCode} !== 0;
       fs.writeFileSync(path.join(runDir, 'logs', 'acquire.log'), 'step line 1\\nstep line 2\\n');
       fs.writeFileSync(path.join(runDir, 'status.json'), JSON.stringify({
         runId, state: failed ? 'failed' : 'succeeded', bundleId: failed ? undefined : 'sha256:abc', pointerRevision: failed ? undefined : 3,
         phases: { acquire: { state: failed ? 'failed' : 'succeeded', startedAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-01T00:00:05Z', error: failed ? 'download refused' : undefined } },
       }));
       process.exit(${exitCode});`,
    );
    fs.writeFileSync(path.join(dir, 'app', 'package.json'), '{"type":"commonjs"}');
    const result = spawnSync(shell!, [path.join(root, 'scripts/worker/container-acquire.sh')], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '',
        D365_ACQUISITION_CONFIG: path.join(dir, 'acquisition.json'),
        D365_ACQUISITION_RUN_ID: 'run-1',
        D365_WORKER_APP_ROOT: path.join(dir, 'app'),
        ...env,
      },
      timeout: 60_000,
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  it('prints the run status and a marker line the starter script reads', () => {
    const result = run(0);

    expect(result.status).toBe(0);
    const lines = result.stdout.trim().split('\n');
    expect(lines.at(-1)).toBe('ACQUISITION-OK');
    expect(result.stdout).toMatch(/succeeded: acquire=succeeded 5s/);
    const status = JSON.parse(lines.find((line) => line.startsWith('{"runId"')) ?? '{}') as Record<string, unknown>;
    expect(status).toEqual({ runId: 'run-1', state: 'succeeded', bundleId: 'sha256:abc', pointerRevision: 3 });
    // A passing run does not dump step logs.
    expect(result.stdout).not.toContain('step line 1');
  });

  it('exits with the code of a failed run and shows the error and the end of each step log', () => {
    const result = run(1);

    expect(result.status).toBe(1);
    expect(result.stdout.trim().split('\n').at(-1)).toBe('ACQUISITION-FAILED (exit 1)');
    expect(result.stdout).toContain('acquire: download refused');
    expect(result.stdout).toContain('--- acquire.log, last lines\nstep line 1\nstep line 2');
  });

  it('refuses to start without a run id or a readable config', () => {
    const noRun = run(0, { D365_ACQUISITION_RUN_ID: '' });
    expect(noRun.status).toBe(2);
    expect(noRun.stderr).toContain('Set D365_ACQUISITION_RUN_ID.');

    const noConfig = run(0, { D365_ACQUISITION_CONFIG: '/nonexistent/acquisition.json' });
    expect(noConfig.status).toBe(2);
    expect(noConfig.stderr).toContain('Cannot read /nonexistent/acquisition.json');
  });
});
