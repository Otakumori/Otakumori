import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  PETAL_ACCEPTANCE_TARGET,
  resolveBoundAcceptanceIdentities,
  runPetalEconomyAcceptanceGrant,
  validateAcceptanceEnvironment,
  type AccountEvidence,
  type ClerkAcceptanceIdentity,
  type PetalAcceptanceDependencies,
} from '@/lib/acceptance/petal-economy-grant';

function hash(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function publishableKey(host = PETAL_ACCEPTANCE_TARGET.clerkFrontendHost) {
  return `pk_test_${Buffer.from(`${host}$`).toString('base64')}`;
}

function validEnvironment() {
  return {
    VERCEL: '1',
    VERCEL_ENV: 'preview',
    VERCEL_GIT_COMMIT_REF: PETAL_ACCEPTANCE_TARGET.gitBranch,
    VERCEL_GIT_COMMIT_SHA: 'a'.repeat(40),
    CLERK_SECRET_KEY: 'test-only-not-a-real-secret',
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: publishableKey(),
    DATABASE_URL:
      'postgresql://fixture:fixture@ep-morning-glade-a54vdbz6-pooler.us-east-2.aws.neon.tech/neondb',
    DATABASE_URL_UNPOOLED:
      'postgresql://fixture:fixture@ep-morning-glade-a54vdbz6.us-east-2.aws.neon.tech/neondb',
  };
}

function identity(id: string, username: string, marker: string): ClerkAcceptanceIdentity {
  return {
    id,
    username,
    publicMetadata: { acceptanceRun: marker, betaAccess: true },
    privateMetadata: {},
    unsafeMetadata: {},
    banned: false,
    locked: false,
  };
}

function account(clerkId: string, localUserId: string): AccountEvidence {
  return {
    clerkId,
    localUserId,
    compatibilityBalance: 0,
    walletBalance: 0,
    lifetimeEarned: 0,
    inventoryCount: 0,
    transactionCount: 0,
    matchingTransactionCount: 0,
    ledgerCount: 0,
    matchingLedgerCount: 0,
    idempotencyCount: 0,
    idempotencyClaimed: false,
  };
}

describe('Petal economy acceptance runner boundaries', () => {
  it('accepts only the locked Vercel Preview, Clerk host, and Neon endpoint pair', () => {
    expect(validateAcceptanceEnvironment(validEnvironment())).toEqual({
      gitSha: 'a'.repeat(40),
      executionContext: 'vercel',
    });

    expect(() =>
      validateAcceptanceEnvironment({ ...validEnvironment(), VERCEL_ENV: 'production' }),
    ).toThrow('NOT_PREVIEW');
    expect(() =>
      validateAcceptanceEnvironment({
        ...validEnvironment(),
        VERCEL_GIT_COMMIT_REF: 'main',
      }),
    ).toThrow('GIT_BRANCH_MISMATCH');
    expect(() =>
      validateAcceptanceEnvironment({
        ...validEnvironment(),
        NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: publishableKey('accounts.otaku-mori.com'),
      }),
    ).toThrow('CLERK_FRONTEND_HOST_MISMATCH');
    expect(() =>
      validateAcceptanceEnvironment({
        ...validEnvironment(),
        DATABASE_URL: 'postgresql://fixture:fixture@production.example.com/neondb',
      }),
    ).toThrow('DATABASE_URL_HOST');
  });

  it('accepts the source-attested operator context without spoofed Vercel runtime markers', () => {
    const env = validEnvironment();
    const operatorEnvironment = {
      ...env,
      OTM_ACCEPTANCE_EXECUTION_CONTEXT: 'trusted-operator',
      VERCEL: undefined,
      VERCEL_ENV: undefined,
      VERCEL_GIT_COMMIT_REF: undefined,
      VERCEL_GIT_COMMIT_SHA: undefined,
    };

    expect(validateAcceptanceEnvironment(operatorEnvironment)).toEqual({
      gitSha: null,
      executionContext: 'trusted-operator',
    });
  });

  it('binds exactly two non-admin identities to the ownership marker', () => {
    const marker = 'synthetic-acceptance-run';
    const userA = identity('clerk-a', 'synthetic-a', marker);
    const userB = identity('clerk-b', 'synthetic-b', marker);
    const expected = {
      userAUsername: hash('synthetic-a'),
      userBUsername: hash('synthetic-b'),
      acceptanceRun: hash(marker),
    };

    expect(resolveBoundAcceptanceIdentities([userA, userB], expected)).toEqual({ userA, userB });
    expect(() =>
      resolveBoundAcceptanceIdentities(
        [userA, { ...userB, publicMetadata: { ...userB.publicMetadata, role: 'admin' } }],
        expected,
      ),
    ).toThrow('ACCEPTANCE_IDENTITY_IS_ADMIN');
    expect(() => resolveBoundAcceptanceIdentities([userA], expected)).toThrow(
      'ACCEPTANCE_IDENTITY_COUNT_MISMATCH',
    );
  });
});

describe('Petal economy acceptance grant', () => {
  let stateA: AccountEvidence;
  let stateB: AccountEvidence;
  let grantCalls = 0;
  let deps: PetalAcceptanceDependencies;

  beforeEach(() => {
    grantCalls = 0;
    stateA = account('clerk-a', 'local-a');
    stateB = account('clerk-b', 'local-b');
    deps = {
      getClerkInstance: vi.fn().mockResolvedValue({
        id: PETAL_ACCEPTANCE_TARGET.clerkInstanceId,
        environmentType: 'development',
      }),
      resolveIdentities: vi.fn().mockResolvedValue({
        userA: identity('clerk-a', 'synthetic-a', 'synthetic-run'),
        userB: identity('clerk-b', 'synthetic-b', 'synthetic-run'),
      }),
      getDatabaseIdentity: vi.fn().mockResolvedValue({
        database: PETAL_ACCEPTANCE_TARGET.databaseName,
        branchId: PETAL_ACCEPTANCE_TARGET.neonBranchId,
      }),
      getMigrationState: vi.fn().mockResolvedValue({ applied: 26, unresolved: 0 }),
      readAccountEvidence: vi.fn(async (clerkId: string) =>
        structuredClone(clerkId === 'clerk-a' ? stateA : stateB),
      ),
      grant: vi.fn(async (input) => {
        expect(input).toMatchObject({ amount: 500, source: 'admin_grant' });
        grantCalls += 1;
        if (grantCalls === 1) {
          stateA = {
            ...stateA,
            compatibilityBalance: 500,
            walletBalance: 500,
            lifetimeEarned: 500,
            transactionCount: 1,
            matchingTransactionCount: 1,
            ledgerCount: 1,
            matchingLedgerCount: 1,
            idempotencyCount: 1,
            idempotencyClaimed: true,
          };
          return { success: true, granted: 500, newBalance: 500, lifetimeEarned: 500 };
        }
        return {
          success: true,
          granted: 0,
          newBalance: 500,
          lifetimeEarned: 500,
          duplicate: true,
        };
      }),
    };
  });

  it('invokes only the canonical fixed grant and proves replay plus B isolation', async () => {
    const evidence = await runPetalEconomyAcceptanceGrant(deps);

    expect(deps.grant).toHaveBeenCalledTimes(2);
    expect(deps.grant).toHaveBeenNthCalledWith(1, {
      userId: 'local-a',
      amount: 500,
      source: 'admin_grant',
      description: PETAL_ACCEPTANCE_TARGET.grantDescription,
      idempotencyKey: PETAL_ACCEPTANCE_TARGET.grantIdempotencyKey,
    });
    expect(deps.grant).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        userId: 'local-a',
        amount: 500,
        source: 'admin_grant',
      }),
    );
    expect(evidence).toMatchObject({
      status: 'VERIFIED',
      grant: { amount: 500, balance: 500, replayGranted: 0, replayDuplicate: true },
      isolation: { userBBalance: 0, userBInventoryCount: 0, userBTransactions: 0 },
    });
  });

  it('refuses an unexpected starting balance before invoking grantPetals', async () => {
    stateA.walletBalance = 1;

    await expect(runPetalEconomyAcceptanceGrant(deps)).rejects.toThrow(
      'GRANTED_WALLET_BALANCE_MISMATCH',
    );
    expect(deps.grant).not.toHaveBeenCalled();
  });

  it('refuses an incorrect Clerk instance or database branch before mutation', async () => {
    vi.mocked(deps.getClerkInstance).mockResolvedValueOnce({
      id: 'ins_wrong',
      environmentType: 'development',
    });
    await expect(runPetalEconomyAcceptanceGrant(deps)).rejects.toThrow('CLERK_INSTANCE_MISMATCH');
    expect(deps.grant).not.toHaveBeenCalled();

    vi.mocked(deps.getClerkInstance).mockResolvedValueOnce({
      id: PETAL_ACCEPTANCE_TARGET.clerkInstanceId,
      environmentType: 'development',
    });
    vi.mocked(deps.getDatabaseIdentity).mockResolvedValueOnce({
      database: PETAL_ACCEPTANCE_TARGET.databaseName,
      branchId: 'br-production',
    });
    await expect(runPetalEconomyAcceptanceGrant(deps)).rejects.toThrow('DATABASE_BRANCH_MISMATCH');
    expect(deps.grant).not.toHaveBeenCalled();
  });

  it('refuses a non-idempotent replay or any unexplained account mutation', async () => {
    vi.mocked(deps.grant).mockImplementation(async () => {
      stateA = {
        ...stateA,
        compatibilityBalance: 500,
        walletBalance: 500,
        lifetimeEarned: 500,
        transactionCount: 1,
        matchingTransactionCount: 1,
        ledgerCount: 1,
        matchingLedgerCount: 1,
        idempotencyCount: 1,
        idempotencyClaimed: true,
      };
      return { success: true, granted: 500, newBalance: 500, lifetimeEarned: 500 };
    });

    await expect(runPetalEconomyAcceptanceGrant(deps)).rejects.toThrow(
      'CANONICAL_GRANT_REPLAY_FAILED',
    );
  });

  it('recovers only the exact committed grant without invoking grantPetals again', async () => {
    stateA = {
      ...stateA,
      compatibilityBalance: 500,
      walletBalance: 500,
      lifetimeEarned: 500,
      transactionCount: 1,
      matchingTransactionCount: 1,
      ledgerCount: 1,
      matchingLedgerCount: 1,
      idempotencyCount: 1,
      idempotencyClaimed: true,
    };

    const evidence = await runPetalEconomyAcceptanceGrant(deps);

    expect(deps.grant).not.toHaveBeenCalled();
    expect(evidence).toMatchObject({
      status: 'RECOVERED',
      startingState: 'recoverable_committed_grant',
      grant: { amount: 500, balance: 500, replayGranted: null },
    });
  });

  it.each([
    ['partial wallet', { walletBalance: 500 }],
    ['missing transaction', { walletBalance: 500, lifetimeEarned: 500, compatibilityBalance: 500 }],
    [
      'duplicate transaction',
      {
        walletBalance: 500,
        lifetimeEarned: 500,
        compatibilityBalance: 500,
        transactionCount: 2,
        matchingTransactionCount: 2,
        ledgerCount: 1,
        matchingLedgerCount: 1,
        idempotencyCount: 1,
        idempotencyClaimed: true,
      },
    ],
    [
      'foreign ledger',
      {
        walletBalance: 500,
        lifetimeEarned: 500,
        compatibilityBalance: 500,
        transactionCount: 1,
        matchingTransactionCount: 1,
        ledgerCount: 1,
        matchingLedgerCount: 0,
        idempotencyCount: 1,
        idempotencyClaimed: true,
      },
    ],
    [
      'unexpected entitlement',
      {
        walletBalance: 500,
        lifetimeEarned: 500,
        compatibilityBalance: 500,
        inventoryCount: 1,
        transactionCount: 1,
        matchingTransactionCount: 1,
        ledgerCount: 1,
        matchingLedgerCount: 1,
        idempotencyCount: 1,
        idempotencyClaimed: true,
      },
    ],
    [
      'foreign idempotency claim',
      {
        walletBalance: 500,
        lifetimeEarned: 500,
        compatibilityBalance: 500,
        transactionCount: 1,
        matchingTransactionCount: 1,
        ledgerCount: 1,
        matchingLedgerCount: 1,
        idempotencyCount: 2,
        idempotencyClaimed: true,
      },
    ],
  ])('rejects an ambiguous recovery state: %s', async (_name, partial) => {
    stateA = { ...stateA, ...partial };

    await expect(runPetalEconomyAcceptanceGrant(deps)).rejects.toBeDefined();
    expect(deps.grant).not.toHaveBeenCalled();
  });

  it('remains pristine when interrupted immediately before the grant', async () => {
    vi.mocked(deps.grant).mockRejectedValueOnce(new Error('synthetic interruption'));

    await expect(runPetalEconomyAcceptanceGrant(deps)).rejects.toThrow('synthetic interruption');
    expect(stateA.walletBalance).toBe(0);
    expect(stateA.transactionCount).toBe(0);
    expect(stateB.walletBalance).toBe(0);
  });

  it('recovers after the grant commits and verification is interrupted', async () => {
    let reads = 0;
    vi.mocked(deps.readAccountEvidence).mockImplementation(async (clerkId: string) => {
      reads += 1;
      if (reads === 3) throw new Error('synthetic post-commit interruption');
      return structuredClone(clerkId === 'clerk-a' ? stateA : stateB);
    });

    await expect(runPetalEconomyAcceptanceGrant(deps)).rejects.toThrow(
      'synthetic post-commit interruption',
    );
    expect(stateA.walletBalance).toBe(500);

    vi.mocked(deps.readAccountEvidence).mockImplementation(async (clerkId: string) =>
      structuredClone(clerkId === 'clerk-a' ? stateA : stateB),
    );
    vi.mocked(deps.grant).mockClear();
    const recovered = await runPetalEconomyAcceptanceGrant(deps);
    expect(recovered.status).toBe('RECOVERED');
    expect(deps.grant).not.toHaveBeenCalled();
  });

  it('recovers after interruption during the replay call without another grant', async () => {
    vi.mocked(deps.grant)
      .mockImplementationOnce(async () => {
        stateA = {
          ...stateA,
          compatibilityBalance: 500,
          walletBalance: 500,
          lifetimeEarned: 500,
          transactionCount: 1,
          matchingTransactionCount: 1,
          ledgerCount: 1,
          matchingLedgerCount: 1,
          idempotencyCount: 1,
          idempotencyClaimed: true,
        };
        return { success: true, granted: 500, newBalance: 500, lifetimeEarned: 500 };
      })
      .mockRejectedValueOnce(new Error('synthetic replay interruption'));

    await expect(runPetalEconomyAcceptanceGrant(deps)).rejects.toThrow(
      'synthetic replay interruption',
    );
    vi.mocked(deps.grant).mockClear();
    const recovered = await runPetalEconomyAcceptanceGrant(deps);
    expect(recovered.status).toBe('RECOVERED');
    expect(deps.grant).not.toHaveBeenCalled();
  });
});
