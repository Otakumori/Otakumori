import {
  PETAL_ACCEPTANCE_EXECUTION_WINDOW,
  PetalAcceptanceError,
  assertGrantedState,
  assertZeroBaseline,
  type AccountEvidence,
} from '@/lib/acceptance/petal-economy-grant';

export const PETAL_ACCEPTANCE_CLAIM_PURPOSE = Object.freeze({
  claimed: 'petal_acceptance:claimed',
  grantCommitted: 'petal_acceptance:grant_committed',
  completed: 'petal_acceptance:completed',
  aborted: 'petal_acceptance:aborted',
});

export type PetalAcceptanceOperationState =
  | 'pristine'
  | 'claimed_without_grant'
  | 'committed_grant'
  | 'ready_for_reconciliation'
  | 'completed'
  | 'ambiguous';

export interface PetalAcceptanceOperationSnapshot {
  claimPurpose: string | null;
  userA: AccountEvidence | null;
  userB: AccountEvidence | null;
  finalAcceptanceVerified: boolean;
  baselineReconciled: boolean;
}

export interface PetalAcceptanceWindow {
  enabled: boolean;
  opensAt: string;
  closesAt: string;
}

export interface PetalAcceptanceOperationDependencies {
  readSnapshot(): Promise<PetalAcceptanceOperationSnapshot>;
  createClaim(): Promise<void>;
  markGrantCommitted(): Promise<void>;
  executeCanonicalGrant(): Promise<{
    status: 'VERIFIED' | 'RECOVERED';
    grant: { amount: number; balance: number | null; replayGranted: number | null };
  }>;
  reconcileTestRecords(outcome: 'completed' | 'aborted'): Promise<void>;
  deleteFinalizedClaim(): Promise<void>;
}

function invariant(condition: unknown, code: string): asserts condition {
  if (!condition) throw new PetalAcceptanceError(code);
}

function accountState(account: AccountEvidence | null) {
  if (!account) return 'absent' as const;
  try {
    assertZeroBaseline(account, 'ACCOUNT');
    return 'pristine' as const;
  } catch {
    try {
      assertGrantedState(account);
      return 'committed_grant' as const;
    } catch {
      return 'ambiguous' as const;
    }
  }
}

export function classifyPetalAcceptanceOperation(
  snapshot: PetalAcceptanceOperationSnapshot,
): PetalAcceptanceOperationState {
  const userA = accountState(snapshot.userA);
  const userB = accountState(snapshot.userB);
  const bothAbsent = userA === 'absent' && userB === 'absent';
  const bothPristine = userA === 'pristine' && userB === 'pristine';

  if (!snapshot.claimPurpose) {
    return bothPristine || (bothAbsent && snapshot.baselineReconciled) ? 'pristine' : 'ambiguous';
  }

  if (snapshot.claimPurpose === PETAL_ACCEPTANCE_CLAIM_PURPOSE.completed) {
    return bothAbsent && snapshot.baselineReconciled ? 'completed' : 'ambiguous';
  }

  if (snapshot.claimPurpose === PETAL_ACCEPTANCE_CLAIM_PURPOSE.aborted) {
    return bothAbsent && snapshot.baselineReconciled ? 'claimed_without_grant' : 'ambiguous';
  }

  const isActiveClaim =
    snapshot.claimPurpose === PETAL_ACCEPTANCE_CLAIM_PURPOSE.claimed ||
    snapshot.claimPurpose === PETAL_ACCEPTANCE_CLAIM_PURPOSE.grantCommitted;
  if (!isActiveClaim || userB !== 'pristine') return 'ambiguous';

  if (snapshot.finalAcceptanceVerified) return 'ready_for_reconciliation';
  if (userA === 'committed_grant') return 'committed_grant';
  if (userA === 'pristine' && snapshot.claimPurpose === PETAL_ACCEPTANCE_CLAIM_PURPOSE.claimed) {
    return 'claimed_without_grant';
  }
  return 'ambiguous';
}

function windowBounds(window: PetalAcceptanceWindow) {
  const opensAt = Date.parse(window.opensAt);
  const closesAt = Date.parse(window.closesAt);
  invariant(Number.isFinite(opensAt) && Number.isFinite(closesAt), 'EXECUTION_WINDOW_INVALID');
  invariant(opensAt < closesAt, 'EXECUTION_WINDOW_INVALID');
  return { opensAt, closesAt };
}

export function assertPetalAcceptanceWindowOpen(
  now: Date,
  window: PetalAcceptanceWindow = PETAL_ACCEPTANCE_EXECUTION_WINDOW,
) {
  const bounds = windowBounds(window);
  invariant(window.enabled, 'EXECUTION_WINDOW_DISABLED');
  invariant(now.getTime() >= bounds.opensAt, 'EXECUTION_WINDOW_NOT_OPEN');
  invariant(now.getTime() < bounds.closesAt, 'EXECUTION_WINDOW_CLOSED');
}

export function assertPetalAcceptanceWindowClosed(
  now: Date,
  window: PetalAcceptanceWindow = PETAL_ACCEPTANCE_EXECUTION_WINDOW,
) {
  const { closesAt } = windowBounds(window);
  invariant(window.enabled, 'EXECUTION_WINDOW_DISABLED');
  invariant(now.getTime() >= closesAt, 'EXECUTION_WINDOW_STILL_OPEN');
}

export async function executeOneTimePetalAcceptanceGrant(
  deps: PetalAcceptanceOperationDependencies,
  options: { now?: Date; window?: PetalAcceptanceWindow } = {},
) {
  assertPetalAcceptanceWindowOpen(
    options.now ?? new Date(),
    options.window ?? PETAL_ACCEPTANCE_EXECUTION_WINDOW,
  );

  const before = await deps.readSnapshot();
  invariant(classifyPetalAcceptanceOperation(before) === 'pristine', 'OPERATION_NOT_PRISTINE');
  invariant(before.userA && before.userB, 'ACCEPTANCE_USERS_NOT_PROVISIONED');

  await deps.createClaim();
  invariant(
    classifyPetalAcceptanceOperation(await deps.readSnapshot()) === 'claimed_without_grant',
    'OPERATION_CLAIM_NOT_DURABLE',
  );

  const grant = await deps.executeCanonicalGrant();
  invariant(grant.status === 'VERIFIED', 'OPERATION_GRANT_NOT_FRESH');
  invariant(
    classifyPetalAcceptanceOperation(await deps.readSnapshot()) === 'committed_grant',
    'OPERATION_GRANT_STATE_MISMATCH',
  );
  await deps.markGrantCommitted();
  invariant(
    classifyPetalAcceptanceOperation(await deps.readSnapshot()) === 'committed_grant',
    'OPERATION_GRANT_MARKER_MISMATCH',
  );

  return {
    state: 'committed_grant' as const,
    grant: {
      amount: grant.grant.amount,
      balance: grant.grant.balance,
      replayGranted: grant.grant.replayGranted,
    },
  };
}

export async function reconcilePetalAcceptanceOperation(
  deps: PetalAcceptanceOperationDependencies,
  options: { now?: Date; window?: PetalAcceptanceWindow } = {},
) {
  assertPetalAcceptanceWindowClosed(
    options.now ?? new Date(),
    options.window ?? PETAL_ACCEPTANCE_EXECUTION_WINDOW,
  );
  const state = classifyPetalAcceptanceOperation(await deps.readSnapshot());
  invariant(
    state === 'ready_for_reconciliation' ||
      state === 'claimed_without_grant' ||
      state === 'committed_grant',
    'OPERATION_NOT_RECONCILABLE',
  );

  const outcome = state === 'ready_for_reconciliation' ? 'completed' : 'aborted';
  await deps.reconcileTestRecords(outcome);
  const after = classifyPetalAcceptanceOperation(await deps.readSnapshot());
  invariant(
    after === (outcome === 'completed' ? 'completed' : 'claimed_without_grant'),
    'OPERATION_RECONCILIATION_FAILED',
  );
  return { state: after, outcome };
}

export async function deleteFinalizedPetalAcceptanceClaim(
  deps: PetalAcceptanceOperationDependencies,
  options: { now?: Date; window?: PetalAcceptanceWindow } = {},
) {
  assertPetalAcceptanceWindowClosed(
    options.now ?? new Date(),
    options.window ?? PETAL_ACCEPTANCE_EXECUTION_WINDOW,
  );
  const before = await deps.readSnapshot();
  invariant(
    before.claimPurpose === PETAL_ACCEPTANCE_CLAIM_PURPOSE.completed ||
      before.claimPurpose === PETAL_ACCEPTANCE_CLAIM_PURPOSE.aborted,
    'OPERATION_CLAIM_NOT_FINALIZED',
  );
  invariant(before.baselineReconciled, 'OPERATION_BASELINE_NOT_RECONCILED');
  await deps.deleteFinalizedClaim();
  invariant(
    classifyPetalAcceptanceOperation(await deps.readSnapshot()) === 'pristine',
    'OPERATION_CLAIM_DELETE_FAILED',
  );
  return { state: 'completed' as const, claimRemoved: true };
}
