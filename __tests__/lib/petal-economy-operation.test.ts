import { describe, expect, it, vi } from 'vitest';

import {
  PETAL_ACCEPTANCE_CLAIM_PURPOSE,
  assertPetalAcceptanceWindowOpen,
  classifyPetalAcceptanceOperation,
  deleteFinalizedPetalAcceptanceClaim,
  executeOneTimePetalAcceptanceGrant,
  reconcilePetalAcceptanceOperation,
  type PetalAcceptanceOperationDependencies,
  type PetalAcceptanceOperationSnapshot,
} from '@/lib/acceptance/petal-economy-operation';
import type { AccountEvidence } from '@/lib/acceptance/petal-economy-grant';

const OPEN_WINDOW = {
  enabled: true,
  opensAt: '2026-11-30T12:00:00.000Z',
  closesAt: '2026-11-30T12:15:00.000Z',
};
const DURING_WINDOW = new Date('2026-11-30T12:05:00.000Z');
const AFTER_WINDOW = new Date('2026-11-30T12:16:00.000Z');

function account(kind: 'pristine' | 'granted', suffix: string): AccountEvidence {
  const granted = kind === 'granted';
  return {
    localUserId: `local-${suffix}`,
    clerkId: `clerk-${suffix}`,
    compatibilityBalance: granted ? 500 : 0,
    walletBalance: granted ? 500 : 0,
    lifetimeEarned: granted ? 500 : 0,
    inventoryCount: 0,
    transactionCount: granted ? 1 : 0,
    matchingTransactionCount: granted ? 1 : 0,
    ledgerCount: granted ? 1 : 0,
    matchingLedgerCount: granted ? 1 : 0,
    idempotencyCount: granted ? 1 : 0,
    idempotencyClaimed: granted,
  };
}

function snapshot(
  claimPurpose: string | null,
  userA: AccountEvidence | null = account('pristine', 'a'),
  userB: AccountEvidence | null = account('pristine', 'b'),
  overrides: Partial<PetalAcceptanceOperationSnapshot> = {},
): PetalAcceptanceOperationSnapshot {
  return {
    claimPurpose,
    userA,
    userB,
    finalAcceptanceVerified: false,
    baselineReconciled: false,
    ...overrides,
  };
}

function statefulDependencies(initial = snapshot(null)) {
  let current = structuredClone(initial);
  const deps: PetalAcceptanceOperationDependencies = {
    readSnapshot: vi.fn(async () => structuredClone(current)),
    createClaim: vi.fn(async () => {
      if (current.claimPurpose) throw new Error('duplicate claim');
      current.claimPurpose = PETAL_ACCEPTANCE_CLAIM_PURPOSE.claimed;
    }),
    markGrantCommitted: vi.fn(async () => {
      current.claimPurpose = PETAL_ACCEPTANCE_CLAIM_PURPOSE.grantCommitted;
    }),
    executeCanonicalGrant: vi.fn(async () => {
      current.userA = account('granted', 'a');
      return {
        status: 'VERIFIED' as const,
        grant: { amount: 500, balance: 500, replayGranted: 0 },
      };
    }),
    reconcileTestRecords: vi.fn(async (outcome) => {
      current = snapshot(
        outcome === 'completed'
          ? PETAL_ACCEPTANCE_CLAIM_PURPOSE.completed
          : PETAL_ACCEPTANCE_CLAIM_PURPOSE.aborted,
        null,
        null,
        { baselineReconciled: true },
      );
    }),
    deleteFinalizedClaim: vi.fn(async () => {
      current = snapshot(null, null, null, { baselineReconciled: true });
    }),
  };
  return { deps, getSnapshot: () => current };
}

describe('one-time Petal acceptance operation', () => {
  it('recognizes only the explicit recovery states', () => {
    expect(classifyPetalAcceptanceOperation(snapshot(null))).toBe('pristine');
    expect(classifyPetalAcceptanceOperation(snapshot(PETAL_ACCEPTANCE_CLAIM_PURPOSE.claimed))).toBe(
      'claimed_without_grant',
    );
    expect(
      classifyPetalAcceptanceOperation(
        snapshot(PETAL_ACCEPTANCE_CLAIM_PURPOSE.claimed, account('granted', 'a')),
      ),
    ).toBe('committed_grant');
    expect(
      classifyPetalAcceptanceOperation(
        snapshot(
          PETAL_ACCEPTANCE_CLAIM_PURPOSE.grantCommitted,
          account('granted', 'a'),
          account('pristine', 'b'),
          {
            finalAcceptanceVerified: true,
          },
        ),
      ),
    ).toBe('ready_for_reconciliation');
    expect(
      classifyPetalAcceptanceOperation(
        snapshot(PETAL_ACCEPTANCE_CLAIM_PURPOSE.completed, null, null, {
          baselineReconciled: true,
        }),
      ),
    ).toBe('completed');
    expect(
      classifyPetalAcceptanceOperation(
        snapshot(
          PETAL_ACCEPTANCE_CLAIM_PURPOSE.claimed,
          account('granted', 'a'),
          account('granted', 'b'),
        ),
      ),
    ).toBe('ambiguous');
  });

  it('fails closed while disabled, before opening, and after closing', () => {
    expect(() =>
      assertPetalAcceptanceWindowOpen(DURING_WINDOW, { ...OPEN_WINDOW, enabled: false }),
    ).toThrow('EXECUTION_WINDOW_DISABLED');
    expect(() =>
      assertPetalAcceptanceWindowOpen(new Date('2026-11-30T11:59:59.000Z'), OPEN_WINDOW),
    ).toThrow('EXECUTION_WINDOW_NOT_OPEN');
    expect(() => assertPetalAcceptanceWindowOpen(AFTER_WINDOW, OPEN_WINDOW)).toThrow(
      'EXECUTION_WINDOW_CLOSED',
    );
  });

  it('prevents a disabled immutable deployment from mutating later operation records', async () => {
    const { deps } = statefulDependencies(
      snapshot(PETAL_ACCEPTANCE_CLAIM_PURPOSE.grantCommitted, account('granted', 'a')),
    );
    await expect(
      reconcilePetalAcceptanceOperation(deps, {
        now: AFTER_WINDOW,
        window: { ...OPEN_WINDOW, enabled: false },
      }),
    ).rejects.toThrow('EXECUTION_WINDOW_DISABLED');
    await expect(
      deleteFinalizedPetalAcceptanceClaim(deps, {
        now: AFTER_WINDOW,
        window: { ...OPEN_WINDOW, enabled: false },
      }),
    ).rejects.toThrow('EXECUTION_WINDOW_DISABLED');
    expect(deps.reconcileTestRecords).not.toHaveBeenCalled();
    expect(deps.deleteFinalizedClaim).not.toHaveBeenCalled();
  });

  it('claims durably, grants once, and records the committed state', async () => {
    const { deps, getSnapshot } = statefulDependencies();
    await expect(
      executeOneTimePetalAcceptanceGrant(deps, { now: DURING_WINDOW, window: OPEN_WINDOW }),
    ).resolves.toEqual({
      state: 'committed_grant',
      grant: { amount: 500, balance: 500, replayGranted: 0 },
    });
    expect(deps.createClaim).toHaveBeenCalledOnce();
    expect(deps.executeCanonicalGrant).toHaveBeenCalledOnce();
    expect(getSnapshot().claimPurpose).toBe(PETAL_ACCEPTANCE_CLAIM_PURPOSE.grantCommitted);
  });

  it('rejects replay after the durable claim', async () => {
    const { deps } = statefulDependencies();
    await executeOneTimePetalAcceptanceGrant(deps, { now: DURING_WINDOW, window: OPEN_WINDOW });
    await expect(
      executeOneTimePetalAcceptanceGrant(deps, { now: DURING_WINDOW, window: OPEN_WINDOW }),
    ).rejects.toThrow('OPERATION_NOT_PRISTINE');
    expect(deps.executeCanonicalGrant).toHaveBeenCalledOnce();
  });

  it('allows only one concurrent caller to pass the atomic claim', async () => {
    const { deps } = statefulDependencies();
    const results = await Promise.allSettled([
      executeOneTimePetalAcceptanceGrant(deps, { now: DURING_WINDOW, window: OPEN_WINDOW }),
      executeOneTimePetalAcceptanceGrant(deps, { now: DURING_WINDOW, window: OPEN_WINDOW }),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(deps.executeCanonicalGrant).toHaveBeenCalledOnce();
  });

  it('does not automatically grant after interruption immediately after claiming', async () => {
    const { deps } = statefulDependencies(snapshot(PETAL_ACCEPTANCE_CLAIM_PURPOSE.claimed));
    await expect(
      executeOneTimePetalAcceptanceGrant(deps, { now: DURING_WINDOW, window: OPEN_WINDOW }),
    ).rejects.toThrow('OPERATION_NOT_PRISTINE');
    expect(deps.executeCanonicalGrant).not.toHaveBeenCalled();
  });

  it('does not automatically replay a grant committed before verification', async () => {
    const { deps } = statefulDependencies(
      snapshot(PETAL_ACCEPTANCE_CLAIM_PURPOSE.claimed, account('granted', 'a')),
    );
    await expect(
      executeOneTimePetalAcceptanceGrant(deps, { now: DURING_WINDOW, window: OPEN_WINDOW }),
    ).rejects.toThrow('OPERATION_NOT_PRISTINE');
    expect(deps.executeCanonicalGrant).not.toHaveBeenCalled();
  });

  it('permits exact cleanup only after the immutable execution window closes', async () => {
    const { deps } = statefulDependencies(
      snapshot(PETAL_ACCEPTANCE_CLAIM_PURPOSE.grantCommitted, account('granted', 'a')),
    );
    await expect(
      reconcilePetalAcceptanceOperation(deps, { now: DURING_WINDOW, window: OPEN_WINDOW }),
    ).rejects.toThrow('EXECUTION_WINDOW_STILL_OPEN');
    await expect(
      reconcilePetalAcceptanceOperation(deps, { now: AFTER_WINDOW, window: OPEN_WINDOW }),
    ).resolves.toEqual({ state: 'claimed_without_grant', outcome: 'aborted' });
  });

  it('records completed only after exact final evidence and baseline reconciliation', async () => {
    const { deps } = statefulDependencies(
      snapshot(
        PETAL_ACCEPTANCE_CLAIM_PURPOSE.grantCommitted,
        account('granted', 'a'),
        account('pristine', 'b'),
        { finalAcceptanceVerified: true },
      ),
    );
    await expect(
      reconcilePetalAcceptanceOperation(deps, { now: AFTER_WINDOW, window: OPEN_WINDOW }),
    ).resolves.toEqual({ state: 'completed', outcome: 'completed' });
  });

  it('refuses cleanup for ambiguous or foreign records', async () => {
    const { deps } = statefulDependencies(
      snapshot(
        PETAL_ACCEPTANCE_CLAIM_PURPOSE.grantCommitted,
        account('granted', 'a'),
        account('granted', 'b'),
      ),
    );
    await expect(
      reconcilePetalAcceptanceOperation(deps, { now: AFTER_WINDOW, window: OPEN_WINDOW }),
    ).rejects.toThrow('OPERATION_NOT_RECONCILABLE');
    expect(deps.reconcileTestRecords).not.toHaveBeenCalled();
  });

  it('removes only a finalized claim after baseline reconciliation and cannot reopen the window', async () => {
    const { deps } = statefulDependencies(
      snapshot(PETAL_ACCEPTANCE_CLAIM_PURPOSE.completed, null, null, {
        baselineReconciled: true,
      }),
    );
    await expect(
      deleteFinalizedPetalAcceptanceClaim(deps, { now: AFTER_WINDOW, window: OPEN_WINDOW }),
    ).resolves.toEqual({ state: 'completed', claimRemoved: true });
    await expect(
      executeOneTimePetalAcceptanceGrant(deps, { now: AFTER_WINDOW, window: OPEN_WINDOW }),
    ).rejects.toThrow('EXECUTION_WINDOW_CLOSED');
  });
});
