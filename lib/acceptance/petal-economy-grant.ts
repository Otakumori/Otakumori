import { createHash } from 'node:crypto';

export const PETAL_ACCEPTANCE_TARGET = Object.freeze({
  vercelEnvironment: 'preview',
  gitBranch: 'codex/unified-public-launch-readiness',
  projectId: 'prj_aokeqUJgtI3OzSZdEjE7K9g8XAAS',
  productionDomain: 'otaku-mori.com',
  gitRepositoryOwner: 'Otakumori',
  gitRepositorySlug: 'Otakumori',
  pullRequestId: '129',
  clerkInstanceId: 'ins_2x3IPWufjRP2tOvQNm5YjuHXa8c',
  clerkFrontendHost: 'pet-skylark-83.clerk.accounts.dev',
  neonBranchId: 'br-rough-boat-a50q8erf',
  databaseName: 'neondb',
  migrationCount: 26,
  grantAmount: 500,
  grantSource: 'admin_grant' as const,
  grantDescription: 'PR129 authorized Preview Petal economy acceptance grant',
  grantIdempotencyKey: 'otm-pr129-accept-20261119-a-grant-v1',
  operationClaimKey: 'otm:acceptance:pr129:petal-economy:v1',
  purchaseIdempotencyKeys: Object.freeze([
    'otm-pr129-accept-20261119-a-glasses-v1',
    'otm-pr129-accept-20261119-a-glasses-concurrent-v1',
    'otm-pr129-accept-20261119-a-insufficient-v1',
  ]),
});

// Deliberately closed in the review commit. Enabling this operation requires a
// separately reviewed source change with an exact, short UTC interval.
export const PETAL_ACCEPTANCE_EXECUTION_WINDOW = Object.freeze({
  enabled: false,
  opensAt: '2000-01-01T00:00:00.000Z',
  closesAt: '2000-01-01T00:15:00.000Z',
});

const LOCKED_IDENTITY_HASHES = Object.freeze({
  userAUsername: 'b64066dc2378303655e37e1a0fd6a8a8c4064ff27d95897150cbb11ec925abd0',
  userBUsername: '0f778926039e250b22306966c154c54b37f038144013f0d8a7418d1f85a2b9ee',
  acceptanceRun: '679c0b531acd931ca4ff8cf53aa522881fdff2ade95820f282bb52e0a3b34d7b',
});

const LOCKED_DATABASE_HOST_HASHES = Object.freeze({
  pooled: '89725c7389655440de66b06631d27889df5a1f31abc0053bb9e72ad41a07ba34',
  direct: 'f98fb1e4442e2005c0fd2270ea801be9c7e58b3dd20e7f848f8060a9e4958c10',
});

export class PetalAcceptanceError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'PetalAcceptanceError';
  }
}

function invariant(condition: unknown, code: string): asserts condition {
  if (!condition) throw new PetalAcceptanceError(code);
}

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function clerkHostFromPublishableKey(key: string) {
  invariant(key.startsWith('pk_test_'), 'CLERK_PUBLISHABLE_KEY_NOT_DEVELOPMENT');
  try {
    return Buffer.from(key.slice('pk_test_'.length), 'base64').toString('utf8').replace(/\$$/, '');
  } catch {
    throw new PetalAcceptanceError('CLERK_PUBLISHABLE_KEY_MALFORMED');
  }
}

function validateDatabaseUrl(value: string | undefined, expectedHostHash: string, code: string) {
  invariant(value, `${code}_MISSING`);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new PetalAcceptanceError(`${code}_MALFORMED`);
  }
  invariant(
    parsed.protocol === 'postgres:' || parsed.protocol === 'postgresql:',
    `${code}_PROTOCOL`,
  );
  invariant(
    parsed.pathname.replace(/^\//, '') === PETAL_ACCEPTANCE_TARGET.databaseName,
    `${code}_DATABASE`,
  );
  invariant(digest(parsed.hostname) === expectedHostHash, `${code}_HOST`);
}

export interface AcceptanceEnvironment {
  OTM_ACCEPTANCE_EXECUTION_CONTEXT?: string;
  VERCEL?: string;
  VERCEL_ENV?: string;
  VERCEL_GIT_COMMIT_REF?: string;
  VERCEL_GIT_COMMIT_SHA?: string;
  DATABASE_URL?: string;
  DATABASE_URL_UNPOOLED?: string;
  CLERK_SECRET_KEY?: string;
  NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY?: string;
}

export function validateAcceptanceEnvironment(env: AcceptanceEnvironment) {
  const trustedOperator = env.OTM_ACCEPTANCE_EXECUTION_CONTEXT === 'trusted-operator';
  if (!trustedOperator) {
    invariant(env.VERCEL === '1', 'NOT_VERCEL');
    invariant(env.VERCEL_ENV === PETAL_ACCEPTANCE_TARGET.vercelEnvironment, 'NOT_PREVIEW');
    invariant(
      env.VERCEL_GIT_COMMIT_REF === PETAL_ACCEPTANCE_TARGET.gitBranch,
      'GIT_BRANCH_MISMATCH',
    );
    invariant(/^[a-f0-9]{40}$/.test(env.VERCEL_GIT_COMMIT_SHA ?? ''), 'GIT_SHA_MISSING');
  }
  invariant(env.CLERK_SECRET_KEY, 'CLERK_SECRET_KEY_MISSING');
  invariant(env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY, 'CLERK_PUBLISHABLE_KEY_MISSING');
  invariant(
    clerkHostFromPublishableKey(env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY) ===
      PETAL_ACCEPTANCE_TARGET.clerkFrontendHost,
    'CLERK_FRONTEND_HOST_MISMATCH',
  );
  validateDatabaseUrl(env.DATABASE_URL, LOCKED_DATABASE_HOST_HASHES.pooled, 'DATABASE_URL');
  validateDatabaseUrl(
    env.DATABASE_URL_UNPOOLED,
    LOCKED_DATABASE_HOST_HASHES.direct,
    'DATABASE_URL_UNPOOLED',
  );

  return {
    gitSha: env.VERCEL_GIT_COMMIT_SHA ?? null,
    executionContext: trustedOperator ? 'trusted-operator' : 'vercel',
  };
}

export interface ClerkAcceptanceIdentity {
  id: string;
  username: string | null;
  publicMetadata: Record<string, unknown>;
  privateMetadata?: Record<string, unknown>;
  unsafeMetadata?: Record<string, unknown>;
  banned?: boolean;
  locked?: boolean;
}

export interface BoundAcceptanceIdentities {
  userA: ClerkAcceptanceIdentity;
  userB: ClerkAcceptanceIdentity;
}

interface IdentityHashes {
  userAUsername: string;
  userBUsername: string;
  acceptanceRun: string;
}

function isAdmin(identity: ClerkAcceptanceIdentity) {
  const metadataSets = [
    identity.publicMetadata,
    identity.privateMetadata ?? {},
    identity.unsafeMetadata ?? {},
  ];
  return metadataSets.some(
    (metadata) => metadata.role === 'admin' || metadata.admin === true || metadata.isAdmin === true,
  );
}

export function resolveBoundAcceptanceIdentities(
  identities: ClerkAcceptanceIdentity[],
  expected: IdentityHashes = LOCKED_IDENTITY_HASHES,
): BoundAcceptanceIdentities {
  const owned = identities.filter((identity) => {
    const marker = identity.publicMetadata.acceptanceRun;
    return typeof marker === 'string' && digest(marker) === expected.acceptanceRun;
  });
  invariant(owned.length === 2, 'ACCEPTANCE_IDENTITY_COUNT_MISMATCH');

  const userA = owned.find(
    (identity) => identity.username && digest(identity.username) === expected.userAUsername,
  );
  const userB = owned.find(
    (identity) => identity.username && digest(identity.username) === expected.userBUsername,
  );
  invariant(userA && userB && userA.id !== userB.id, 'ACCEPTANCE_IDENTITY_BINDING_MISMATCH');

  for (const identity of [userA, userB]) {
    invariant(identity.publicMetadata.betaAccess === true, 'BETA_ACCESS_NOT_BOOLEAN_TRUE');
    invariant(!isAdmin(identity), 'ACCEPTANCE_IDENTITY_IS_ADMIN');
    invariant(identity.banned !== true && identity.locked !== true, 'ACCEPTANCE_IDENTITY_DISABLED');
  }
  return { userA, userB };
}

export interface AccountEvidence {
  localUserId: string;
  clerkId: string;
  compatibilityBalance: number;
  walletBalance: number | null;
  lifetimeEarned: number | null;
  inventoryCount: number;
  transactionCount: number;
  matchingTransactionCount: number;
  ledgerCount: number;
  matchingLedgerCount: number;
  idempotencyCount: number;
  idempotencyClaimed: boolean;
}

export interface GrantResult {
  success: boolean;
  granted: number;
  newBalance: number;
  lifetimeEarned: number;
  duplicate?: boolean;
}

export interface PetalAcceptanceDependencies {
  getClerkInstance(): Promise<{ id: string; environmentType: string }>;
  resolveIdentities(): Promise<BoundAcceptanceIdentities>;
  getDatabaseIdentity(): Promise<{ database: string; branchId: string | null }>;
  getMigrationState(): Promise<{ applied: number; unresolved: number }>;
  readAccountEvidence(clerkId: string): Promise<AccountEvidence>;
  grant(input: {
    userId: string;
    amount: 500;
    source: 'admin_grant';
    description: string;
    idempotencyKey: string;
  }): Promise<GrantResult>;
}

export function assertZeroBaseline(account: AccountEvidence, code: string) {
  invariant(account.walletBalance === 0, `${code}_WALLET_NOT_ZERO`);
  invariant(account.lifetimeEarned === 0, `${code}_LIFETIME_NOT_ZERO`);
  invariant(account.compatibilityBalance === 0, `${code}_COMPATIBILITY_NOT_ZERO`);
  invariant(account.inventoryCount === 0, `${code}_INVENTORY_NOT_EMPTY`);
  invariant(account.transactionCount === 0, `${code}_TRANSACTIONS_NOT_EMPTY`);
  invariant(account.matchingTransactionCount === 0, `${code}_MATCHING_TRANSACTIONS_NOT_EMPTY`);
  invariant(account.ledgerCount === 0, `${code}_LEDGER_NOT_EMPTY`);
  invariant(account.matchingLedgerCount === 0, `${code}_MATCHING_LEDGER_NOT_EMPTY`);
  invariant(account.idempotencyCount === 0, `${code}_IDEMPOTENCY_NOT_EMPTY`);
  invariant(account.idempotencyClaimed === false, `${code}_IDEMPOTENCY_ALREADY_CLAIMED`);
}

export function assertGrantedState(account: AccountEvidence) {
  invariant(account.walletBalance === 500, 'GRANTED_WALLET_BALANCE_MISMATCH');
  invariant(account.lifetimeEarned === 500, 'GRANTED_LIFETIME_MISMATCH');
  invariant(account.compatibilityBalance === 500, 'GRANTED_COMPATIBILITY_BALANCE_MISMATCH');
  invariant(account.inventoryCount === 0, 'GRANTED_INVENTORY_CHANGED');
  invariant(account.transactionCount === 1, 'GRANTED_TRANSACTION_COUNT_MISMATCH');
  invariant(account.matchingTransactionCount === 1, 'GRANTED_MATCHING_TRANSACTION_MISMATCH');
  invariant(account.ledgerCount === 1, 'GRANTED_LEDGER_COUNT_MISMATCH');
  invariant(account.matchingLedgerCount === 1, 'GRANTED_MATCHING_LEDGER_MISMATCH');
  invariant(account.idempotencyCount === 1, 'GRANTED_IDEMPOTENCY_COUNT_MISMATCH');
  invariant(account.idempotencyClaimed === true, 'GRANTED_IDEMPOTENCY_MISSING');
}

export type PetalAcceptanceStartingState = 'pristine' | 'recoverable_committed_grant';

export function resolvePetalAcceptanceStartingState(
  userA: AccountEvidence,
  userB: AccountEvidence,
): PetalAcceptanceStartingState {
  assertZeroBaseline(userB, 'USER_B');

  const userAIsPristine =
    userA.walletBalance === 0 &&
    userA.lifetimeEarned === 0 &&
    userA.compatibilityBalance === 0 &&
    userA.inventoryCount === 0 &&
    userA.transactionCount === 0 &&
    userA.matchingTransactionCount === 0 &&
    userA.ledgerCount === 0 &&
    userA.matchingLedgerCount === 0 &&
    userA.idempotencyCount === 0 &&
    userA.idempotencyClaimed === false;

  if (userAIsPristine) return 'pristine';

  // The only accepted recovery state is the exact atomic result of the fixed grant.
  // Any missing, foreign, duplicate, or unrelated record fails one of these assertions.
  assertGrantedState(userA);
  return 'recoverable_committed_grant';
}

export async function runPetalEconomyAcceptanceGrant(deps: PetalAcceptanceDependencies) {
  const clerk = await deps.getClerkInstance();
  invariant(clerk.id === PETAL_ACCEPTANCE_TARGET.clerkInstanceId, 'CLERK_INSTANCE_MISMATCH');
  invariant(clerk.environmentType === 'development', 'CLERK_ENVIRONMENT_MISMATCH');

  const identities = await deps.resolveIdentities();
  const database = await deps.getDatabaseIdentity();
  invariant(database.database === PETAL_ACCEPTANCE_TARGET.databaseName, 'DATABASE_NAME_MISMATCH');
  invariant(database.branchId === PETAL_ACCEPTANCE_TARGET.neonBranchId, 'DATABASE_BRANCH_MISMATCH');

  const migrations = await deps.getMigrationState();
  invariant(
    migrations.applied === PETAL_ACCEPTANCE_TARGET.migrationCount && migrations.unresolved === 0,
    'MIGRATION_LEDGER_MISMATCH',
  );

  const beforeA = await deps.readAccountEvidence(identities.userA.id);
  const beforeB = await deps.readAccountEvidence(identities.userB.id);
  invariant(beforeA.clerkId === identities.userA.id, 'LOCAL_USER_A_BINDING_MISMATCH');
  invariant(beforeB.clerkId === identities.userB.id, 'LOCAL_USER_B_BINDING_MISMATCH');
  invariant(beforeA.localUserId !== beforeB.localUserId, 'LOCAL_USER_COLLISION');
  const startingState = resolvePetalAcceptanceStartingState(beforeA, beforeB);

  const grantInput = {
    userId: beforeA.localUserId,
    amount: PETAL_ACCEPTANCE_TARGET.grantAmount,
    source: PETAL_ACCEPTANCE_TARGET.grantSource,
    description: PETAL_ACCEPTANCE_TARGET.grantDescription,
    idempotencyKey: PETAL_ACCEPTANCE_TARGET.grantIdempotencyKey,
  } as const;

  if (startingState === 'recoverable_committed_grant') {
    // Recovery is evidence-only. Never call the mutating grant service again.
    return {
      status: 'RECOVERED' as const,
      startingState,
      target: {
        clerkEnvironment: clerk.environmentType,
        neonBranch: database.branchId,
        database: database.database,
        migrations: migrations.applied,
      },
      grant: {
        amount: 500,
        balance: beforeA.walletBalance,
        lifetimeEarned: beforeA.lifetimeEarned,
        transactionCount: beforeA.transactionCount,
        ledgerCount: beforeA.ledgerCount,
        replayGranted: null,
        replayDuplicate: null,
      },
      isolation: {
        userBBalance: beforeB.walletBalance,
        userBInventoryCount: beforeB.inventoryCount,
        userBTransactions: beforeB.transactionCount,
      },
      cleanup: {
        source: PETAL_ACCEPTANCE_TARGET.grantSource,
        description: PETAL_ACCEPTANCE_TARGET.grantDescription,
        idempotencyPurpose: `petal_grant:${PETAL_ACCEPTANCE_TARGET.grantSource}`,
        expectedTransactions: 1,
        expectedLedgerEntries: 1,
        expectedIdempotencyClaims: 1,
      },
    };
  }

  const first = await deps.grant(grantInput);
  invariant(
    first.success &&
      first.granted === 500 &&
      first.newBalance === 500 &&
      first.lifetimeEarned === 500 &&
      first.duplicate !== true,
    'CANONICAL_GRANT_FAILED',
  );
  assertGrantedState(await deps.readAccountEvidence(identities.userA.id));

  const replay = await deps.grant(grantInput);
  invariant(
    replay.success &&
      replay.granted === 0 &&
      replay.newBalance === 500 &&
      replay.lifetimeEarned === 500 &&
      replay.duplicate === true,
    'CANONICAL_GRANT_REPLAY_FAILED',
  );

  const afterA = await deps.readAccountEvidence(identities.userA.id);
  const afterB = await deps.readAccountEvidence(identities.userB.id);
  assertGrantedState(afterA);
  assertZeroBaseline(afterB, 'USER_B_AFTER_GRANT');

  return {
    status: 'VERIFIED' as const,
    startingState,
    target: {
      clerkEnvironment: clerk.environmentType,
      neonBranch: database.branchId,
      database: database.database,
      migrations: migrations.applied,
    },
    grant: {
      amount: first.granted,
      balance: afterA.walletBalance,
      lifetimeEarned: afterA.lifetimeEarned,
      transactionCount: afterA.transactionCount,
      ledgerCount: afterA.ledgerCount,
      replayGranted: replay.granted,
      replayDuplicate: replay.duplicate,
    },
    isolation: {
      userBBalance: afterB.walletBalance,
      userBInventoryCount: afterB.inventoryCount,
      userBTransactions: afterB.transactionCount,
    },
    cleanup: {
      source: PETAL_ACCEPTANCE_TARGET.grantSource,
      description: PETAL_ACCEPTANCE_TARGET.grantDescription,
      idempotencyPurpose: `petal_grant:${PETAL_ACCEPTANCE_TARGET.grantSource}`,
      expectedTransactions: 1,
      expectedLedgerEntries: 1,
      expectedIdempotencyClaims: 1,
    },
  };
}
