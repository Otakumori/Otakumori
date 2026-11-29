import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const runner = readFileSync(resolve('scripts/petal-economy-acceptance-runner.ts'), 'utf8');
const workflow = readFileSync(resolve('scripts/petal-economy-acceptance-workflow.ts'), 'utf8');

describe('Petal economy acceptance executable safety', () => {
  it('attests source and environment before importing credential-bearing modules', () => {
    const sourceAttestation = runner.indexOf('attestCurrentPetalAcceptanceSource(process.env)');
    const environmentAttestation = runner.indexOf('validateAcceptanceEnvironment(process.env)');
    const dependencyCreation = runner.indexOf('const dependencies = await createDependencies()');

    expect(sourceAttestation).toBeGreaterThan(0);
    expect(environmentAttestation).toBeGreaterThan(sourceAttestation);
    expect(dependencyCreation).toBeGreaterThan(environmentAttestation);
  });

  it('reuses and preserves the two bound Clerk identities', () => {
    expect(workflow).toContain('resolveBoundAcceptanceIdentities');
    expect(workflow).not.toContain('.createUser(');
    expect(workflow).not.toContain('.deleteUser(');
    expect(workflow).not.toContain('.updateUserMetadata(');
    expect(workflow).not.toContain('dotenv');
  });

  it('contains only the approved Petal purchase, isolation, and exact cleanup workflow', () => {
    expect(workflow).toContain("itemId: 'accessory-glasses-round'");
    expect(workflow).toContain("itemId: 'outfit-casual-pink'");
    expect(workflow).toContain('CROSS_ACCOUNT_EQUIP_NOT_DENIED');
    expect(workflow).toContain('UNAUTHENTICATED_PURCHASE_NOT_REJECTED');
    expect(workflow).toContain('CLEANUP_BASELINE_RECONCILIATION_FAILED');
    expect(workflow).not.toContain('PetalShopItem');
    expect(workflow).not.toContain('/api/v1/petals/grant');
  });
});
