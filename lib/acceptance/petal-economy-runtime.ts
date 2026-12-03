import { createHash } from 'node:crypto';

import { readRuntimeEnvironment } from '@/app/lib/runtime-env';

import {
  PETAL_ACCEPTANCE_TARGET,
  PetalAcceptanceError,
  resolveBoundAcceptanceIdentities,
  runPetalEconomyAcceptanceGrant,
  type AccountEvidence,
  type BoundAcceptanceIdentities,
  type ClerkAcceptanceIdentity,
  type PetalAcceptanceDependencies,
} from '@/lib/acceptance/petal-economy-grant';
import {
  PETAL_ACCEPTANCE_CLAIM_PURPOSE,
  type PetalAcceptanceOperationDependencies,
  type PetalAcceptanceOperationSnapshot,
} from '@/lib/acceptance/petal-economy-operation';

function invariant(condition: unknown, code: string): asserts condition {
  if (!condition) throw new PetalAcceptanceError(code);
}

function grantClaimKey(localUserId: string) {
  const digest = createHash('sha256')
    .update(
      `${localUserId}:${PETAL_ACCEPTANCE_TARGET.grantSource}:${PETAL_ACCEPTANCE_TARGET.grantIdempotencyKey}`,
    )
    .digest('hex');
  return `petal_grant:${digest}`;
}

function purchaseClaimKeys(localUserId: string) {
  return PETAL_ACCEPTANCE_TARGET.purchaseIdempotencyKeys.map(
    (key) => `petal-shop:${localUserId}:${key}`,
  );
}

export async function createPetalAcceptanceRuntime() {
  const [{ createClerkClient }, { db }, grantModule] = await Promise.all([
    import('@clerk/nextjs/server'),
    import('@/lib/db'),
    import('@/app/lib/petals/grant'),
  ]);
  const secretKey = readRuntimeEnvironment().CLERK_SECRET_KEY;
  invariant(secretKey, 'CLERK_SECRET_KEY_MISSING');
  const clerk = createClerkClient({ secretKey });

  async function getClerkInstance() {
    const response = await fetch('https://api.clerk.com/v1/instance', {
      headers: { authorization: `Bearer ${secretKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    invariant(response.ok, 'CLERK_INSTANCE_LOOKUP_FAILED');
    const instance = (await response.json()) as Record<string, unknown>;
    const environmentType = instance.environment_type ?? instance.environmentType;
    invariant(typeof instance.id === 'string', 'CLERK_INSTANCE_RESPONSE_INVALID');
    invariant(typeof environmentType === 'string', 'CLERK_INSTANCE_RESPONSE_INVALID');
    return { id: instance.id, environmentType };
  }

  async function resolveIdentities(): Promise<BoundAcceptanceIdentities> {
    const result = await clerk.users.getUserList({ limit: 500, offset: 0 });
    invariant(result.totalCount <= 500, 'CLERK_IDENTITY_SCAN_INCOMPLETE');
    const identities: ClerkAcceptanceIdentity[] = result.data.map((user) => ({
      id: user.id,
      username: user.username,
      publicMetadata: user.publicMetadata,
      privateMetadata: user.privateMetadata,
      unsafeMetadata: user.unsafeMetadata,
      banned: user.banned,
      locked: user.locked,
    }));
    return resolveBoundAcceptanceIdentities(identities);
  }

  async function getDatabaseIdentity() {
    const rows = await db.$queryRaw<Array<{ database: string; branch_id: string | null }>>`
      SELECT current_database() AS database, current_setting('neon.branch_id', true) AS branch_id
    `;
    invariant(rows.length === 1, 'DATABASE_IDENTITY_RESPONSE_INVALID');
    return { database: rows[0].database, branchId: rows[0].branch_id };
  }

  async function getMigrationState() {
    const rows = await db.$queryRaw<Array<{ applied: bigint; unresolved: bigint }>>`
      SELECT
        COUNT(*) FILTER (WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL)::bigint AS applied,
        COUNT(*) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL)::bigint AS unresolved
      FROM "_prisma_migrations"
    `;
    invariant(rows.length === 1, 'MIGRATION_LEDGER_RESPONSE_INVALID');
    return { applied: Number(rows[0].applied), unresolved: Number(rows[0].unresolved) };
  }

  async function readAccountEvidence(clerkId: string): Promise<AccountEvidence> {
    const users = await db.user.findMany({
      where: { clerkId },
      select: {
        id: true,
        clerkId: true,
        petalBalance: true,
        PetalWallet: { select: { balance: true, lifetimeEarned: true } },
      },
      take: 2,
    });
    invariant(users.length === 1, 'LOCAL_USER_MISSING_OR_DUPLICATED');
    const user = users[0];
    const idempotencyKey = grantClaimKey(user.id);
    const [
      inventoryCount,
      transactionCount,
      matchingTransactionCount,
      ledgerCount,
      matchingLedgerCount,
      idempotencyCount,
      idempotency,
    ] = await Promise.all([
      db.inventoryItem.count({ where: { userId: user.id } }),
      db.petalTransaction.count({ where: { userId: user.id } }),
      db.petalTransaction.count({
        where: {
          userId: user.id,
          amount: PETAL_ACCEPTANCE_TARGET.grantAmount,
          source: PETAL_ACCEPTANCE_TARGET.grantSource,
          description: PETAL_ACCEPTANCE_TARGET.grantDescription,
        },
      }),
      db.petalLedger.count({ where: { userId: user.id } }),
      db.petalLedger.count({
        where: {
          userId: user.id,
          type: 'earn',
          amount: PETAL_ACCEPTANCE_TARGET.grantAmount,
          reason: PETAL_ACCEPTANCE_TARGET.grantDescription,
        },
      }),
      db.idempotencyKey.count({
        where: { OR: [{ key: idempotencyKey }, { key: { startsWith: `petal-shop:${user.id}:` } }] },
      }),
      db.idempotencyKey.findUnique({ where: { key: idempotencyKey }, select: { purpose: true } }),
    ]);
    if (idempotency) {
      invariant(
        idempotency.purpose === `petal_grant:${PETAL_ACCEPTANCE_TARGET.grantSource}`,
        'IDEMPOTENCY_PURPOSE_MISMATCH',
      );
    }
    return {
      localUserId: user.id,
      clerkId: user.clerkId,
      compatibilityBalance: user.petalBalance,
      walletBalance: user.PetalWallet?.balance ?? null,
      lifetimeEarned: user.PetalWallet?.lifetimeEarned ?? null,
      inventoryCount,
      transactionCount,
      matchingTransactionCount,
      ledgerCount,
      matchingLedgerCount,
      idempotencyCount,
      idempotencyClaimed: Boolean(idempotency),
    };
  }

  const grantDependencies: PetalAcceptanceDependencies = {
    getClerkInstance,
    resolveIdentities,
    getDatabaseIdentity,
    getMigrationState,
    readAccountEvidence,
    grant: grantModule.grantPetals,
  };

  async function readOptionalAccount(clerkId: string) {
    const count = await db.user.count({ where: { clerkId } });
    invariant(count <= 1, 'LOCAL_USER_DUPLICATED');
    return count === 1 ? readAccountEvidence(clerkId) : null;
  }

  async function baselineReconciled() {
    const [
      users,
      wallets,
      petalWallets,
      transactions,
      ledger,
      inventory,
      idempotency,
      saves,
      sessions,
    ] = await Promise.all([
      db.user.count(),
      db.wallet.count(),
      db.petalWallet.count(),
      db.petalTransaction.count(),
      db.petalLedger.count(),
      db.inventoryItem.count(),
      db.idempotencyKey.count(),
      db.gameSave.count(),
      db.gameSession.count(),
    ]);
    const claim = await db.idempotencyKey.count({
      where: { key: PETAL_ACCEPTANCE_TARGET.operationClaimKey },
    });
    return (
      users === 1 &&
      wallets === 1 &&
      petalWallets === 1 &&
      transactions === 0 &&
      ledger === 0 &&
      inventory === 0 &&
      idempotency === claim &&
      saves === 0 &&
      sessions === 0
    );
  }

  async function finalAcceptanceVerified(identities: BoundAcceptanceIdentities) {
    const users = await db.user.findMany({
      where: { clerkId: { in: [identities.userA.id, identities.userB.id] } },
      select: {
        id: true,
        clerkId: true,
        petalBalance: true,
        activeCosmetic: true,
        PetalWallet: { select: { balance: true, lifetimeEarned: true } },
      },
    });
    if (users.length !== 2) return false;
    const userA = users.find((user) => user.clerkId === identities.userA.id);
    const userB = users.find((user) => user.clerkId === identities.userB.id);
    if (!userA || !userB) return false;

    const grantKey = grantClaimKey(userA.id);
    const purchaseKeys = purchaseClaimKeys(userA.id);
    const [
      inventoryA,
      inventoryATotal,
      inventoryB,
      transactionA,
      transactionB,
      grantTransaction,
      purchaseTransaction,
      ledgerA,
      ledgerB,
      grantLedger,
      purchaseLedger,
      grantClaim,
      purchaseClaimCount,
      unexpectedPurchaseClaims,
    ] = await Promise.all([
      db.inventoryItem.count({
        where: { userId: userA.id, sku: 'accessory-glasses-round', kind: 'COSMETIC' },
      }),
      db.inventoryItem.count({ where: { userId: userA.id } }),
      db.inventoryItem.count({ where: { userId: userB.id } }),
      db.petalTransaction.count({ where: { userId: userA.id } }),
      db.petalTransaction.count({ where: { userId: userB.id } }),
      db.petalTransaction.count({
        where: {
          userId: userA.id,
          amount: 500,
          source: 'admin_grant',
          description: PETAL_ACCEPTANCE_TARGET.grantDescription,
        },
      }),
      db.petalTransaction.count({
        where: {
          userId: userA.id,
          amount: -350,
          source: 'petal_shop_cosmetic',
          description: 'Purchased cosmetic: Round Glasses',
        },
      }),
      db.petalLedger.count({ where: { userId: userA.id } }),
      db.petalLedger.count({ where: { userId: userB.id } }),
      db.petalLedger.count({
        where: {
          userId: userA.id,
          type: 'earn',
          amount: 500,
          reason: PETAL_ACCEPTANCE_TARGET.grantDescription,
        },
      }),
      db.petalLedger.count({
        where: {
          userId: userA.id,
          type: 'spend',
          amount: -350,
          reason: 'Purchased cosmetic: Round Glasses',
        },
      }),
      db.idempotencyKey.count({ where: { key: grantKey } }),
      db.idempotencyKey.count({ where: { key: { in: purchaseKeys.slice(0, 2) } } }),
      db.idempotencyKey.count({ where: { key: purchaseKeys[2] } }),
    ]);

    return (
      userA.petalBalance === 150 &&
      userA.PetalWallet?.balance === 150 &&
      userA.PetalWallet.lifetimeEarned === 500 &&
      userA.activeCosmetic === 'accessory-glasses-round' &&
      userB.petalBalance === 0 &&
      userB.PetalWallet?.balance === 0 &&
      userB.PetalWallet.lifetimeEarned === 0 &&
      inventoryA === 1 &&
      inventoryATotal === 1 &&
      inventoryB === 0 &&
      transactionA === 2 &&
      transactionB === 0 &&
      grantTransaction === 1 &&
      purchaseTransaction === 1 &&
      ledgerA === 2 &&
      ledgerB === 0 &&
      grantLedger === 1 &&
      purchaseLedger === 1 &&
      grantClaim === 1 &&
      purchaseClaimCount === 1 &&
      unexpectedPurchaseClaims === 0
    );
  }

  async function readSnapshot(): Promise<PetalAcceptanceOperationSnapshot> {
    const identities = await resolveIdentities();
    const [claim, userA, userB] = await Promise.all([
      db.idempotencyKey.findUnique({
        where: { key: PETAL_ACCEPTANCE_TARGET.operationClaimKey },
        select: { purpose: true },
      }),
      readOptionalAccount(identities.userA.id),
      readOptionalAccount(identities.userB.id),
    ]);
    return {
      claimPurpose: claim?.purpose ?? null,
      userA,
      userB,
      finalAcceptanceVerified: await finalAcceptanceVerified(identities),
      baselineReconciled: await baselineReconciled(),
    };
  }

  async function reconcileTestRecords(outcome: 'completed' | 'aborted') {
    const identities = await resolveIdentities();
    const users = await db.user.findMany({
      where: { clerkId: { in: [identities.userA.id, identities.userB.id] } },
      select: { id: true },
    });
    invariant(users.length === 2, 'RECONCILIATION_USER_COUNT_MISMATCH');
    const userIds = users.map((user) => user.id);
    const exactKeys = userIds.flatMap((userId) => [
      grantClaimKey(userId),
      ...purchaseClaimKeys(userId),
    ]);
    const purpose =
      outcome === 'completed'
        ? PETAL_ACCEPTANCE_CLAIM_PURPOSE.completed
        : PETAL_ACCEPTANCE_CLAIM_PURPOSE.aborted;

    await db.$transaction(async (tx) => {
      await tx.idempotencyKey.deleteMany({ where: { key: { in: exactKeys } } });
      await tx.wallet.deleteMany({ where: { userId: { in: userIds } } });
      await tx.user.deleteMany({ where: { id: { in: userIds } } });
      const updated = await tx.idempotencyKey.updateMany({
        where: {
          key: PETAL_ACCEPTANCE_TARGET.operationClaimKey,
          purpose: {
            in: [
              PETAL_ACCEPTANCE_CLAIM_PURPOSE.claimed,
              PETAL_ACCEPTANCE_CLAIM_PURPOSE.grantCommitted,
            ],
          },
        },
        data: { purpose },
      });
      invariant(updated.count === 1, 'OPERATION_CLAIM_TRANSITION_FAILED');
    });
    invariant(await baselineReconciled(), 'CLEANUP_BASELINE_RECONCILIATION_FAILED');
  }

  const operationDependencies: PetalAcceptanceOperationDependencies = {
    readSnapshot,
    async createClaim() {
      try {
        await db.idempotencyKey.create({
          data: {
            key: PETAL_ACCEPTANCE_TARGET.operationClaimKey,
            purpose: PETAL_ACCEPTANCE_CLAIM_PURPOSE.claimed,
          },
        });
      } catch (error) {
        const code =
          error && typeof error === 'object' && 'code' in error
            ? String((error as { code?: unknown }).code)
            : null;
        throw new PetalAcceptanceError(
          code === 'P2002' ? 'OPERATION_ALREADY_CLAIMED' : 'CLAIM_FAILED',
        );
      }
    },
    async markGrantCommitted() {
      const updated = await db.idempotencyKey.updateMany({
        where: {
          key: PETAL_ACCEPTANCE_TARGET.operationClaimKey,
          purpose: PETAL_ACCEPTANCE_CLAIM_PURPOSE.claimed,
        },
        data: { purpose: PETAL_ACCEPTANCE_CLAIM_PURPOSE.grantCommitted },
      });
      invariant(updated.count === 1, 'OPERATION_CLAIM_TRANSITION_FAILED');
    },
    executeCanonicalGrant: () => runPetalEconomyAcceptanceGrant(grantDependencies),
    reconcileTestRecords,
    async deleteFinalizedClaim() {
      const deleted = await db.idempotencyKey.deleteMany({
        where: {
          key: PETAL_ACCEPTANCE_TARGET.operationClaimKey,
          purpose: {
            in: [PETAL_ACCEPTANCE_CLAIM_PURPOSE.completed, PETAL_ACCEPTANCE_CLAIM_PURPOSE.aborted],
          },
        },
      });
      invariant(deleted.count === 1, 'OPERATION_CLAIM_DELETE_FAILED');
    },
  };

  return {
    grantDependencies,
    operationDependencies,
    resolveIdentities,
    getClerkInstance,
    getDatabaseIdentity,
    getMigrationState,
    disconnect: () => db.$disconnect(),
  };
}
