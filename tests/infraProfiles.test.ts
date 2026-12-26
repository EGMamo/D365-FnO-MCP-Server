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
});
