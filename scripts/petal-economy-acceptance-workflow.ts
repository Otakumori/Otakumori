import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import {
  PETAL_ACCEPTANCE_TARGET,
  PetalAcceptanceError,
  resolveBoundAcceptanceIdentities,
  validateAcceptanceEnvironment,
  type ClerkAcceptanceIdentity,
} from '@/lib/acceptance/petal-economy-grant';
import { attestCurrentPetalAcceptanceSource } from '@/lib/acceptance/petal-economy-source-attestation';
import { executePetalEconomyAcceptanceGrant } from '@/scripts/petal-economy-acceptance-runner';

const PURCHASE_KEY = 'otm-pr129-accept-20261119-a-glasses-v1';
const CONCURRENT_KEY = 'otm-pr129-accept-20261119-a-glasses-concurrent-v1';
const INSUFFICIENT_KEY = 'otm-pr129-accept-20261119-a-insufficient-v1';

type JsonRecord = Record<string, unknown>;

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

function purchaseClaimKey(localUserId: string, key: string) {
  return `petal-shop:${localUserId}:${key}`;
}

function validatePreviewOrigin(value: string | undefined) {
  invariant(value, 'PREVIEW_ORIGIN_MISSING');
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new PetalAcceptanceError('PREVIEW_ORIGIN_INVALID');
  }
  invariant(parsed.protocol === 'https:', 'PREVIEW_ORIGIN_NOT_HTTPS');
  invariant(
    parsed.hostname.startsWith('otaku-mori-') && parsed.hostname.endsWith('.vercel.app'),
    'PREVIEW_ORIGIN_NOT_OTAKUMORI',
  );
  invariant(
    parsed.pathname === '/' && !parsed.search && !parsed.hash,
    'PREVIEW_ORIGIN_NOT_CANONICAL',
  );
  return parsed.origin;
}

export async function executePetalEconomyAcceptanceWorkflow() {
  invariant(process.argv.length === 2, 'ARGUMENTS_NOT_ALLOWED');
  const source = attestCurrentPetalAcceptanceSource(process.env);
  validateAcceptanceEnvironment(process.env);
  const previewOrigin = validatePreviewOrigin(process.env.OTM_ACCEPTANCE_PREVIEW_ORIGIN);
  const oidcToken = process.env.VERCEL_OIDC_TOKEN;
  invariant(oidcToken, 'VERCEL_OIDC_TOKEN_MISSING');

  const [{ createClerkClient }, { db }] = await Promise.all([
    import('@clerk/nextjs/server'),
    import('@/lib/db'),
  ]);
  const secretKey = process.env.CLERK_SECRET_KEY;
  invariant(secretKey, 'CLERK_SECRET_KEY_MISSING');
  const clerk = createClerkClient({ secretKey });
  const sessionIds: string[] = [];
  let acceptanceClerkIds: string[] = [];
  let localUserIds: string[] = [];
  let baselineCounts: Record<string, number> | null = null;
  let cleanupStatus: 'not_started' | 'verified' | 'failed' = 'not_started';

  async function tableCounts() {
    const [users, wallets, petalWallets, transactions, ledger, inventory, idempotency] =
      await Promise.all([
        db.user.count(),
        db.wallet.count(),
        db.petalWallet.count(),
        db.petalTransaction.count(),
        db.petalLedger.count(),
        db.inventoryItem.count(),
        db.idempotencyKey.count(),
      ]);
    return { users, wallets, petalWallets, transactions, ledger, inventory, idempotency };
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

  async function createSessionToken(userId: string) {
    const session = await clerk.sessions.createSession({ userId });
    sessionIds.push(session.id);
    const token = await clerk.sessions.getToken(session.id, undefined, 600);
    return token.jwt;
  }

  async function api(
    path: string,
    options: {
      token?: string;
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
    } = {},
  ) {
    const target = new URL(path, previewOrigin);
    invariant(target.origin === previewOrigin, 'CROSS_ORIGIN_REQUEST_BLOCKED');
    const response = await fetch(target, {
      method: options.method ?? 'GET',
      redirect: 'manual',
      headers: {
        'x-vercel-trusted-oidc-idp-token': oidcToken,
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...options.headers,
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(20_000),
    });
    const contentType = response.headers.get('content-type') ?? '';
    const json = contentType.includes('application/json')
      ? ((await response.json()) as JsonRecord)
      : null;
    return { status: response.status, json };
  }

  async function cleanupAcceptanceRecords() {
    for (const sessionId of sessionIds) {
      await clerk.sessions.revokeSession(sessionId).catch(() => undefined);
    }

    if (acceptanceClerkIds.length) {
      const rows = await db.user.findMany({
        where: { clerkId: { in: acceptanceClerkIds } },
        select: { id: true },
      });
      localUserIds = Array.from(new Set([...localUserIds, ...rows.map((row) => row.id)]));
    }

    if (localUserIds.length) {
      const exactKeys = localUserIds.flatMap((userId) => [
        grantClaimKey(userId),
        purchaseClaimKey(userId, PURCHASE_KEY),
        purchaseClaimKey(userId, CONCURRENT_KEY),
        purchaseClaimKey(userId, INSUFFICIENT_KEY),
      ]);
      await db.$transaction(async (tx) => {
        await tx.idempotencyKey.deleteMany({ where: { key: { in: exactKeys } } });
        await tx.wallet.deleteMany({ where: { userId: { in: localUserIds } } });
        await tx.user.deleteMany({ where: { id: { in: localUserIds } } });
      });
    }

    invariant(
      (await db.user.count({ where: { clerkId: { in: acceptanceClerkIds } } })) === 0,
      'ACCEPTANCE_LOCAL_USERS_REMAIN',
    );
    invariant(baselineCounts, 'BASELINE_NOT_CAPTURED');
    invariant(
      JSON.stringify(await tableCounts()) === JSON.stringify(baselineCounts),
      'CLEANUP_BASELINE_RECONCILIATION_FAILED',
    );
    cleanupStatus = 'verified';
  }

  const evidence: JsonRecord = {
    status: 'RUNNING',
    source: { head: source.head, verifiedFiles: source.verifiedFiles },
    grant: null,
    purchase: null,
    equipment: null,
    isolation: null,
    cleanup: null,
  };

  try {
    const instanceResponse = await fetch('https://api.clerk.com/v1/instance', {
      headers: { authorization: `Bearer ${secretKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    invariant(instanceResponse.ok, 'CLERK_INSTANCE_LOOKUP_FAILED');
    const instance = (await instanceResponse.json()) as JsonRecord;
    invariant(instance.id === PETAL_ACCEPTANCE_TARGET.clerkInstanceId, 'CLERK_INSTANCE_MISMATCH');
    invariant(
      (instance.environment_type ?? instance.environmentType) === 'development',
      'CLERK_ENVIRONMENT_MISMATCH',
    );

    const [databaseIdentity] = await db.$queryRaw<
      Array<{ database: string; branch_id: string | null }>
    >`SELECT current_database() AS database, current_setting('neon.branch_id', true) AS branch_id`;
    invariant(
      databaseIdentity?.database === PETAL_ACCEPTANCE_TARGET.databaseName,
      'DATABASE_NAME_MISMATCH',
    );
    invariant(
      databaseIdentity.branch_id === PETAL_ACCEPTANCE_TARGET.neonBranchId,
      'DATABASE_BRANCH_MISMATCH',
    );
    const [migrationState] = await db.$queryRaw<Array<{ applied: bigint; unresolved: bigint }>>`
      SELECT
        COUNT(*) FILTER (WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL)::bigint AS applied,
        COUNT(*) FILTER (WHERE finished_at IS NULL AND rolled_back_at IS NULL)::bigint AS unresolved
      FROM "_prisma_migrations"
    `;
    invariant(
      Number(migrationState?.applied) === PETAL_ACCEPTANCE_TARGET.migrationCount &&
        Number(migrationState?.unresolved) === 0,
      'MIGRATION_LEDGER_MISMATCH',
    );

    const identities = await resolveIdentities();
    acceptanceClerkIds = [identities.userA.id, identities.userB.id];
    const existingUsers = await db.user.findMany({
      where: { clerkId: { in: acceptanceClerkIds } },
      select: { id: true },
    });
    localUserIds = existingUsers.map((user) => user.id);

    const countsBefore = await tableCounts();
    const ownedCounts = localUserIds.length
      ? {
          users: await db.user.count({ where: { id: { in: localUserIds } } }),
          wallets: await db.wallet.count({ where: { userId: { in: localUserIds } } }),
          petalWallets: await db.petalWallet.count({ where: { userId: { in: localUserIds } } }),
          transactions: await db.petalTransaction.count({
            where: { userId: { in: localUserIds } },
          }),
          ledger: await db.petalLedger.count({ where: { userId: { in: localUserIds } } }),
          inventory: await db.inventoryItem.count({ where: { userId: { in: localUserIds } } }),
          idempotency: await db.idempotencyKey.count({
            where: {
              key: {
                in: localUserIds.flatMap((userId) => [
                  grantClaimKey(userId),
                  purchaseClaimKey(userId, PURCHASE_KEY),
                  purchaseClaimKey(userId, CONCURRENT_KEY),
                  purchaseClaimKey(userId, INSUFFICIENT_KEY),
                ]),
              },
            },
          }),
        }
      : Object.fromEntries(Object.keys(countsBefore).map((key) => [key, 0]));
    baselineCounts = Object.fromEntries(
      Object.entries(countsBefore).map(([key, value]) => [
        key,
        value - Number((ownedCounts as Record<string, number>)[key] ?? 0),
      ]),
    );

    const [tokenA, tokenB] = await Promise.all([
      createSessionToken(identities.userA.id),
      createSessionToken(identities.userB.id),
    ]);
    const [walletA, walletB] = await Promise.all([
      api('/api/v1/petals/wallet', { token: tokenA }),
      api('/api/v1/petals/wallet', { token: tokenB }),
    ]);
    invariant(walletA.status === 200 && walletB.status === 200, 'WALLET_REPROVISION_FAILED');

    const provisioned = await db.user.findMany({
      where: { clerkId: { in: acceptanceClerkIds } },
      select: { id: true, clerkId: true },
    });
    invariant(provisioned.length === 2, 'LOCAL_USER_MISSING_OR_DUPLICATED');
    localUserIds = provisioned.map((user) => user.id);
    const localA = provisioned.find((user) => user.clerkId === identities.userA.id);
    const localB = provisioned.find((user) => user.clerkId === identities.userB.id);
    invariant(localA && localB, 'LOCAL_USER_BINDING_MISMATCH');

    const grant = await executePetalEconomyAcceptanceGrant({ disconnect: false });
    evidence.grant = {
      status: grant.status,
      startingState: grant.startingState,
      amount: grant.grant.amount,
      balance: grant.grant.balance,
      replayDuplicate: grant.grant.replayDuplicate,
    };

    const purchaseBody = { itemId: 'accessory-glasses-round' };
    const firstPurchase = api('/api/v1/petals/shop/purchase', {
      token: tokenA,
      method: 'POST',
      body: purchaseBody,
      headers: { 'x-idempotency-key': PURCHASE_KEY },
    });
    const concurrentPurchase = api('/api/v1/petals/shop/purchase', {
      token: tokenA,
      method: 'POST',
      body: purchaseBody,
      headers: { 'x-idempotency-key': CONCURRENT_KEY },
    });
    const purchases = await Promise.all([firstPurchase, concurrentPurchase]);
    invariant(
      purchases.filter(
        (result) =>
          result.status === 200 &&
          result.json?.data &&
          (result.json.data as JsonRecord).alreadyOwned === false,
      ).length === 1,
      'CONCURRENT_PURCHASE_MUTATION_COUNT_MISMATCH',
    );

    const replay = await api('/api/v1/petals/shop/purchase', {
      token: tokenA,
      method: 'POST',
      body: purchaseBody,
      headers: { 'x-idempotency-key': PURCHASE_KEY },
    });
    invariant(
      (replay.status === 200 &&
        replay.json?.data &&
        (replay.json.data as JsonRecord).alreadyOwned === true) ||
        (replay.status === 409 && replay.json?.error === 'DUPLICATE_REQUEST'),
      'PURCHASE_REPLAY_RESPONSE_UNEXPECTED',
    );
    const insufficient = await api('/api/v1/petals/shop/purchase', {
      token: tokenA,
      method: 'POST',
      body: { itemId: 'outfit-casual-pink' },
      headers: { 'x-idempotency-key': INSUFFICIENT_KEY },
    });
    invariant(
      insufficient.status === 400 && insufficient.json?.error === 'INSUFFICIENT_FUNDS',
      'INSUFFICIENT_FUNDS_NOT_REJECTED',
    );

    const equipA = await api('/api/v1/cosmetics/equip', {
      token: tokenA,
      method: 'POST',
      body: { cosmeticId: 'accessory-glasses-round', cosmetic: 'accessory-glasses-round' },
    });
    const equipB = await api('/api/v1/cosmetics/equip', {
      token: tokenB,
      method: 'POST',
      body: { cosmeticId: 'accessory-glasses-round', cosmetic: 'accessory-glasses-round' },
    });
    invariant(equipA.status === 200, 'COSMETIC_EQUIP_FAILED');
    invariant(
      equipB.status === 403 && equipB.json?.error === 'ITEM_NOT_OWNED',
      'CROSS_ACCOUNT_EQUIP_NOT_DENIED',
    );
    const equipped = await api('/api/v1/cosmetics', { token: tokenA });
    invariant(
      equipped.status === 200 &&
        equipped.json?.data &&
        ((equipped.json.data as JsonRecord).equipped as JsonRecord | undefined)?.cosmetic ===
          'accessory-glasses-round',
      'COSMETIC_EQUIPMENT_NOT_PERSISTED',
    );

    const countsBeforeUnauthenticated = await tableCounts();
    const unauthenticated = await api('/api/v1/petals/shop/purchase', {
      method: 'POST',
      body: purchaseBody,
      headers: { 'x-idempotency-key': 'otm-pr129-accept-unauthenticated-v1' },
    });
    invariant(unauthenticated.status === 401, 'UNAUTHENTICATED_PURCHASE_NOT_REJECTED');
    invariant(
      JSON.stringify(await tableCounts()) === JSON.stringify(countsBeforeUnauthenticated),
      'UNAUTHENTICATED_PURCHASE_MUTATED_DATA',
    );

    const [finalA, finalB, inventoryA, inventoryB, transactionA, ledgerA] = await Promise.all([
      db.petalWallet.findUniqueOrThrow({ where: { userId: localA.id } }),
      db.petalWallet.findUniqueOrThrow({ where: { userId: localB.id } }),
      db.inventoryItem.count({ where: { userId: localA.id, sku: 'accessory-glasses-round' } }),
      db.inventoryItem.count({ where: { userId: localB.id } }),
      db.petalTransaction.count({ where: { userId: localA.id } }),
      db.petalLedger.count({ where: { userId: localA.id } }),
    ]);
    invariant(finalA.balance === 150 && finalA.lifetimeEarned === 500, 'FINAL_WALLET_MISMATCH');
    invariant(finalB.balance === 0 && finalB.lifetimeEarned === 0, 'USER_B_WALLET_CHANGED');
    invariant(inventoryA === 1 && inventoryB === 0, 'INVENTORY_ISOLATION_MISMATCH');

    evidence.purchase = {
      balance: finalA.balance,
      lifetimeEarned: finalA.lifetimeEarned,
      transactionCount: transactionA,
      ledgerCount: ledgerA,
      entitlementCount: inventoryA,
      replayStatus: replay.status,
      insufficientStatus: insufficient.status,
    };
    evidence.equipment = {
      ownerStatus: equipA.status,
      persisted: true,
      nonOwnerStatus: equipB.status,
    };
    evidence.isolation = { userBBalance: finalB.balance, userBInventoryCount: inventoryB };

    await cleanupAcceptanceRecords();
    evidence.cleanup = {
      status: cleanupStatus,
      baselineRestored: true,
      clerkIdentitiesPreserved: 2,
    };
    evidence.status = 'PASS';
    return evidence;
  } catch (error) {
    try {
      await cleanupAcceptanceRecords();
    } catch {
      cleanupStatus = 'failed';
    }
    throw new PetalAcceptanceError(
      cleanupStatus === 'failed'
        ? 'ACCEPTANCE_FAILED_AND_CLEANUP_INCOMPLETE'
        : error instanceof PetalAcceptanceError
          ? error.code
          : 'ACCEPTANCE_WORKFLOW_FAILED',
    );
  } finally {
    await db.$disconnect().catch(() => undefined);
  }
}

async function main() {
  const evidence = await executePetalEconomyAcceptanceWorkflow();
  console.log(`OTM_PETAL_ACCEPTANCE=${JSON.stringify(evidence)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    const code = error instanceof PetalAcceptanceError ? error.code : 'UNEXPECTED_FAILURE';
    console.error(`OTM_PETAL_ACCEPTANCE_FAILED=${code}`);
    process.exitCode = 1;
  });
}
