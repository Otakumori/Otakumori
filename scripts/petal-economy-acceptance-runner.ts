import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import {
  PETAL_ACCEPTANCE_TARGET,
  PetalAcceptanceError,
  resolveBoundAcceptanceIdentities,
  runPetalEconomyAcceptanceGrant,
  validateAcceptanceEnvironment,
  type AccountEvidence,
  type ClerkAcceptanceIdentity,
  type PetalAcceptanceDependencies,
} from '@/lib/acceptance/petal-economy-grant';
import { attestCurrentPetalAcceptanceSource } from '@/lib/acceptance/petal-economy-source-attestation';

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

async function createDependencies(): Promise<
  PetalAcceptanceDependencies & { disconnect(): Promise<void> }
> {
  const [{ createClerkClient }, { db }, grantModule] = await Promise.all([
    import('@clerk/nextjs/server'),
    import('@/lib/db'),
    import('@/app/lib/petals/grant'),
  ]);
  const secretKey = process.env.CLERK_SECRET_KEY;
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

  async function resolveIdentities() {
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
        where: {
          OR: [{ key: idempotencyKey }, { key: { startsWith: `petal-shop:${user.id}:` } }],
        },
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

  return {
    getClerkInstance,
    resolveIdentities,
    getDatabaseIdentity,
    getMigrationState,
    readAccountEvidence,
    grant: grantModule.grantPetals,
    disconnect: () => db.$disconnect(),
  };
}

export async function executePetalEconomyAcceptanceGrant(options: { disconnect?: boolean } = {}) {
  invariant(process.argv.length === 2, 'ARGUMENTS_NOT_ALLOWED');
  const source = attestCurrentPetalAcceptanceSource(process.env);
  validateAcceptanceEnvironment(process.env);
  const dependencies = await createDependencies();
  try {
    const evidence = await runPetalEconomyAcceptanceGrant(dependencies);
    return { ...evidence, source: { head: source.head, verifiedFiles: source.verifiedFiles } };
  } finally {
    if (options.disconnect !== false) await dependencies.disconnect();
  }
}

export async function main() {
  const evidence = await executePetalEconomyAcceptanceGrant();
  console.log(`PETAL_ACCEPTANCE_GRANT=${JSON.stringify(evidence)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const code = error instanceof PetalAcceptanceError ? error.code : 'UNEXPECTED_FAILURE';
    console.error(`PETAL_ACCEPTANCE_GRANT_FAILED=${code}`);
    process.exitCode = 1;
  });
}
