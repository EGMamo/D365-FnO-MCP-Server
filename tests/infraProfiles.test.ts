import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file: string): string => fs.readFileSync(path.join(root, file), 'utf8');

describe('minimal infrastructure profile', () => {
  it('does not deploy private DNS zones without private networking', () => {
    const main = read('infra/main.bicep');
    const network = read('infra/modules/network.bicep');

    expect(main).toMatch(/deployPrivateDnsZones:\s*privateNetworking/);
    expect(network).toMatch(/resource zones .* = \[for zone in zoneNames: if \(deployPrivateDnsZones\)/);
    expect(network).toMatch(/resource zoneLinks .* = \[for \(zone, i\) in zoneNames: if \(deployPrivateDnsZones\)/);
    expect(network).toMatch(/output blobDnsZoneId string = deployPrivateDnsZones \? zones\[0\]!\.id : ''/);
  });

  it('keeps vault public access unchanged when seeding a profile without private networking', () => {
    const postDeploy = read('scripts/azure-post-deploy.ps1');

    expect(postDeploy).toMatch(/\$script:PrivateNetworking\s*=\s*\$true/);
    expect(postDeploy).toMatch(/if \(\$script:PrivateNetworking\) \{\s*Invoke-Az keyvault update -n \$Vault --public-network-access Enabled --default-action Deny/);
    expect(postDeploy).toMatch(/if \(\$script:PrivateNetworking\) \{\s*Write-Info "Closing \$Vault to public traffic again\.\.\."[\s\S]*?Invoke-AzBestEffort keyvault update -n \$Vault --public-network-access Disabled/);
  });

  it('exposes an explicit worker priority and explains how to recover from Spot capacity failures', () => {
    const deploy = read('scripts/azure-deploy.ps1');
    const deployHelpers = read('scripts/azure-deploy-helpers.ps1');
    const main = read('infra/main.bicep');
    const docs = read('infra/README.md');

    expect(deploy).toMatch(/\[ValidateSet\('Regular', 'Spot'\)\]\s*\[string\]\$WorkerPriority/);
    expect(deploy).toContain('"param workerPriority = $(ConvertTo-BicepString $WorkerPriority)"');
    expect(deploy).toContain('Get-SpotWorkerFailureHint');
    expect(deployHelpers).toContain('SkuNotAvailable');
    expect(main).toContain("@allowed(['', 'Regular', 'Spot'])");
    expect(docs).toContain('-WorkerPriority Regular');
    expect(docs).toMatch(/Spot capacity[\s\S]*Regular[\s\S]*costs more/i);
  });

  it('can leave out the worker VM, with its alerts and outputs', () => {
    const main = read('infra/main.bicep');
    const alerts = read('infra/modules/alerts.bicep');

    expect(main).toMatch(/param deployWorker bool = true/);
    expect(main).toMatch(/module worker 'modules\/worker\.bicep' = if \(deployWorker\)/);
    expect(main).toMatch(/schedulerId: deployWorker \? worker!\.outputs\.schedulerId : ''/);
    expect(main).toMatch(/output workerVmName string = deployWorker \? worker!\.outputs\.vmName : ''/);
    // No VM, so no password to ask for.
    expect(main).toMatch(/param workerAdminPassword string = ''/);
    expect(alerts).toMatch(/resource workerFailed .* = if \(!empty\(schedulerId\)\)/);
    expect(alerts).toMatch(/resource stale .* = if \(freshnessAlert && !empty\(schedulerId\)\)/);
  });

  it('creates no staging slot on a plan without slots', () => {
    const main = read('infra/main.bicep');
    const api = read('infra/modules/apiApp.bicep');

    expect(main).toMatch(/var apiStagingSlot = !contains\(\['F', 'D', 'B'\], toUpper\(take\(effectiveApiPlanSku, 1\)\)\)/);
    expect(main).toMatch(/stagingSlot: apiStagingSlot/);
    for (const resource of ['staging', 'stagingFtp', 'stagingScm', 'stagingDiagnostics']) {
      expect(api).toMatch(new RegExp(`resource ${resource} .* = if \\(stagingSlot\\)`));
    }
    expect(api).toMatch(/output stagingHostName string = stagingSlot \? staging!\.properties\.defaultHostName : ''/);
  });

  it('deploys without a staging slot by replacing the image in production', () => {
    // A Windows checkout has CRLF line endings.
    const workflow = read('.github/workflows/deploy.yml').replace(/\r\n/g, '\n');
    const step = (name: string): string => {
      const start = workflow.indexOf(`- name: ${name}`);
      expect(start, name).toBeGreaterThan(-1);
      const next = workflow.indexOf('\n      - ', start + 1);
      return workflow.slice(start, next === -1 ? undefined : next);
    };

    // A failed slot listing must fail the run, not read as "no slot".
    expect(step('Choose the deployment path')).toMatch(/SLOTS="\$\(az webapp deployment slot list[^\n]*\)"\n\s+if \[ "\$SLOTS" = "0" \]/);
    for (const name of ['Start the new image in the staging slot', 'Wait for the staging slot to activate its bundle',
      'Smoke test the staging slot', 'Swap staging into production', 'Verify production, or swap back']) {
      expect(step(name), name).toMatch(/if: steps\.path\.outputs\.slot == 'true'/);
    }
    const inPlace = step('Replace the image in production (no staging slot)');
    expect(inPlace).toMatch(/if: steps\.path\.outputs\.slot == 'false'/);
    // The production site's own config, never a slot's.
    expect(inPlace).toMatch(/sites\/\$\{\{ vars\.WEBAPP_NAME \}\}\/config\/web/);
    expect(inPlace).not.toMatch(/--slot|\/slots\//);
    // The old container can still answer, so the smoke test waits for a new start time, and a failure restores the image.
    // Also when production was not ready at the start: only a container started after the image change counts.
    expect(inPlace).toMatch(/\[ "\$NOW" != "\$BEFORE" \] && \[\[ "\$NOW" > "\$CHANGED" \]\]/);
    expect(inPlace).toMatch(/CHANGED="\$\(date -u \+%Y-%m-%dT%H:%M:%S\.000Z\)"\n\s+set_image "DOCKER\|\$IMAGE"/);
    expect(inPlace).toMatch(/set_image "\$PREVIOUS"/);
    // Under `bash -e` an unguarded failing command would end the step before the restore.
    expect(inPlace).not.toMatch(/curl -fsS[^\n|]*\/health"; echo/);
    expect(step('Build and push the worker image')).toMatch(/if: vars\.WORKER_IMAGE == 'true'[\s\S]*file: Dockerfile\.worker/);
  });

  it('keeps an environment without a worker VM that way in the scripts', () => {
    const deploy = read('scripts/azure-deploy.ps1');
    const postDeploy = read('scripts/azure-post-deploy.ps1');
    const pause = read('scripts/azure-pause.ps1');

    expect(deploy).toMatch(/\[ValidateSet\('Vm', 'None'\)\]\s+\[string\]\$Worker/);
    expect(deploy).toMatch(/\$lines \+= 'param deployWorker = false'/);
    // No VM, so the password is neither read nor asked for.
    expect(deploy).toMatch(/\$passwordWasSet = -not \$targetWorker -or /);
    expect(postDeploy).toMatch(/\$script:WorkerVm = & \$optional workerVmName/);
    expect(postDeploy).toMatch(/if \(-not \$WorkerVm\) \{ Invoke-ContainerAcquisition; return \}/);
    expect(postDeploy).toMatch(/WORKER_IMAGE = if \(\$WorkerVm\) \{ 'false' \} else \{ 'true' \}/);
    expect(pause).toMatch(/\$workerVm = & \$optional workerVmName/);
    expect(pause).toMatch(/if \(\$workerVm\) \{\s+\$power = /);
    // A worker left by an earlier deployment is found by name, so it is checked before it is deleted.
    expect(pause).toMatch(/\$retainedVm = "vm-worker-\$workloadName-\$environmentName"/);
    expect(read('infra/modules/worker.bicep')).toMatch(/name: 'vm-worker-\$\{namePrefix\}'/);
    expect(read('infra/modules/worker.bicep')).toMatch(/name: 'logic-worker-\$\{namePrefix\}'/);
    // The acquisition container is outside the VNet, so private networking without a worker VM is refused.
    expect(deploy).toMatch(/if \(-not \$targetWorker -and \$targetPrivateNetworking\) \{\s+throw/);
    expect(postDeploy).toMatch(/if \(\$script:PrivateNetworking\) \{\s+throw/);
    // A serving app is restarted onto the new bundle before the Deploy workflow pins what production serves.
    expect(postDeploy).toMatch(/if \(-not \$serving\) \{ \$refresh\.NoRestart = \$true \}/);
  });
});
