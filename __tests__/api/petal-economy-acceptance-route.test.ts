import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PETAL_ACCEPTANCE_TARGET } from '@/lib/acceptance/petal-economy-grant';
import {
  PETAL_ACCEPTANCE_CLAIM_PURPOSE,
  type PetalAcceptanceOperationDependencies,
} from '@/lib/acceptance/petal-economy-operation';
import {
  assertPetalAcceptancePreviewPlatform,
  createPetalAcceptanceRouteHandlers,
  type PetalAcceptanceRouteDependencies,
  type PetalAcceptanceRuntime,
} from '@/lib/acceptance/petal-economy-route';

const DEPLOYMENT_HOST = 'otaku-mori-acceptance-example.vercel.app';
const ROUTE_URL = `https://${DEPLOYMENT_HOST}/api/acceptance/petal-economy`;

function publishableKey() {
  return `pk_test_${Buffer.from(`${PETAL_ACCEPTANCE_TARGET.clerkFrontendHost}$`).toString('base64')}`;
}

function validEnvironment(): Record<string, string> {
  return {
    VERCEL: '1',
    VERCEL_ENV: 'preview',
    VERCEL_TARGET_ENV: 'preview',
    VERCEL_PROJECT_ID: PETAL_ACCEPTANCE_TARGET.projectId,
    VERCEL_PROJECT_PRODUCTION_URL: PETAL_ACCEPTANCE_TARGET.productionDomain,
    VERCEL_GIT_PROVIDER: 'github',
    VERCEL_GIT_REPO_OWNER: PETAL_ACCEPTANCE_TARGET.gitRepositoryOwner,
    VERCEL_GIT_REPO_SLUG: PETAL_ACCEPTANCE_TARGET.gitRepositorySlug,
    VERCEL_GIT_COMMIT_REF: PETAL_ACCEPTANCE_TARGET.gitBranch,
    VERCEL_GIT_COMMIT_SHA: 'a'.repeat(40),
    VERCEL_GIT_PULL_REQUEST_ID: PETAL_ACCEPTANCE_TARGET.pullRequestId,
    VERCEL_DEPLOYMENT_ID: 'dpl_AcceptanceFixture',
    VERCEL_URL: DEPLOYMENT_HOST,
    CLERK_SECRET_KEY: 'test-only-not-a-real-secret',
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY: publishableKey(),
    DATABASE_URL:
      'postgresql://fixture:fixture@ep-morning-glade-a54vdbz6-pooler.us-east-2.aws.neon.tech/neondb',
    DATABASE_URL_UNPOOLED:
      'postgresql://fixture:fixture@ep-morning-glade-a54vdbz6.us-east-2.aws.neon.tech/neondb',
  };
}

function operationDependencies(): PetalAcceptanceOperationDependencies {
  return {
    readSnapshot: vi.fn(async () => ({
      claimPurpose: PETAL_ACCEPTANCE_CLAIM_PURPOSE.claimed,
      userA: null,
      userB: null,
      finalAcceptanceVerified: false,
      baselineReconciled: false,
    })),
    createClaim: vi.fn(),
    markGrantCommitted: vi.fn(),
    executeCanonicalGrant: vi.fn(),
    reconcileTestRecords: vi.fn(),
    deleteFinalizedClaim: vi.fn(),
  };
}

function runtime(): PetalAcceptanceRuntime {
  return {
    operationDependencies: operationDependencies(),
    resolveIdentities: vi.fn(async () => ({
      userA: {
        id: 'clerk-a',
        username: 'acceptance-a',
        publicMetadata: { betaAccess: true, acceptanceRun: 'fixture' },
      },
      userB: {
        id: 'clerk-b',
        username: 'acceptance-b',
        publicMetadata: { betaAccess: true, acceptanceRun: 'fixture' },
      },
    })),
    getClerkInstance: vi.fn(async () => ({
      id: PETAL_ACCEPTANCE_TARGET.clerkInstanceId,
      environmentType: 'development',
    })),
    getDatabaseIdentity: vi.fn(async () => ({
      database: PETAL_ACCEPTANCE_TARGET.databaseName,
      branchId: PETAL_ACCEPTANCE_TARGET.neonBranchId,
    })),
    getMigrationState: vi.fn(async () => ({
      applied: PETAL_ACCEPTANCE_TARGET.migrationCount,
      unresolved: 0,
    })),
    disconnect: vi.fn(async () => undefined),
  };
}

function routeDependencies(
  overrides: Partial<PetalAcceptanceRouteDependencies> = {},
): PetalAcceptanceRouteDependencies {
  return {
    environment: validEnvironment(),
    authenticate: vi.fn(async () => ({ userId: 'clerk-a' })),
    createRuntime: vi.fn(async () => runtime()),
    now: () => new Date('2026-11-30T12:05:00.000Z'),
    ...overrides,
  };
}

function request(method = 'GET', overrides: RequestInit = {}) {
  const mutationHeaders =
    method === 'GET'
      ? {}
      : {
          origin: `https://${DEPLOYMENT_HOST}`,
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          'x-otm-acceptance-csrf': 'pr129-petal-economy-v1',
        };
  return new Request(ROUTE_URL, {
    method,
    ...overrides,
    headers: { ...mutationHeaders, ...overrides.headers },
  });
}

describe('temporary Preview Petal acceptance route', () => {
  beforeEach(() => vi.clearAllMocks());

  it('accepts only the exact protected Preview platform identity', () => {
    expect(assertPetalAcceptancePreviewPlatform(request(), validEnvironment())).toEqual({
      deploymentId: 'dpl_AcceptanceFixture',
      gitSha: 'a'.repeat(40),
    });
    expect(() =>
      assertPetalAcceptancePreviewPlatform(request(), {
        ...validEnvironment(),
        VERCEL_ENV: 'production',
      }),
    ).toThrow('PLATFORM_NOT_PREVIEW');
    expect(() =>
      assertPetalAcceptancePreviewPlatform(request(), {
        ...validEnvironment(),
        VERCEL_PROJECT_ID: 'prj_wrong',
      }),
    ).toThrow('PROJECT_MISMATCH');
    expect(() =>
      assertPetalAcceptancePreviewPlatform(
        new Request('https://otaku-mori.com/api/acceptance/petal-economy'),
        validEnvironment(),
      ),
    ).toThrow('REQUEST_DEPLOYMENT_MISMATCH');
  });

  it('rejects unauthenticated callers before importing database or grant services', async () => {
    const deps = routeDependencies({
      authenticate: vi.fn(async () => ({ userId: null })),
    });
    const response = await createPetalAcceptanceRouteHandlers(deps).GET(request());
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ ok: false, error: 'AUTHENTICATION_REQUIRED' });
    expect(deps.createRuntime).not.toHaveBeenCalled();
  });

  it('allows only the exact bound identity A after independent runtime checks', async () => {
    const deps = routeDependencies({
      authenticate: vi.fn(async () => ({ userId: 'clerk-b' })),
    });
    const response = await createPetalAcceptanceRouteHandlers(deps).GET(request());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, error: 'ACCEPTANCE_USER_NOT_AUTHORIZED' });
  });

  it('returns only sanitized, non-cacheable status evidence', async () => {
    const response = await createPetalAcceptanceRouteHandlers(routeDependencies()).GET(request());
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.json()).toEqual({
      ok: true,
      state: 'ambiguous',
      deployment: 'dpl_AcceptanceFixture',
      gitSha: 'a'.repeat(40),
      windowEnabled: false,
    });
  });

  it('requires same-origin, custom-header CSRF protection for every mutation', async () => {
    const deps = routeDependencies();
    const response = await createPetalAcceptanceRouteHandlers(deps).POST(
      request('POST', {
        headers: {
          origin: 'https://attacker.example',
          'sec-fetch-site': 'cross-site',
          'content-type': 'application/json',
          'x-otm-acceptance-csrf': 'pr129-petal-economy-v1',
        },
      }),
    );
    expect(response.status).toBe(403);
    expect(deps.authenticate).not.toHaveBeenCalled();
    expect(deps.createRuntime).not.toHaveBeenCalled();
  });

  it('rejects Vercel protection bypasses and caller-controlled bodies', async () => {
    const handlers = createPetalAcceptanceRouteHandlers(routeDependencies());
    const bypass = await handlers.POST(
      request('POST', { headers: { 'x-vercel-protection-bypass': 'fixture' } }),
    );
    expect(bypass.status).toBe(403);

    const automationBypass = await handlers.POST(
      request('POST', { headers: { 'x-vercel-trusted-oidc-idp-token': 'fixture' } }),
    );
    expect(automationBypass.status).toBe(403);

    const body = await handlers.POST(request('POST', { body: '{}' }));
    expect(body.status).toBe(400);
    expect(await body.json()).toEqual({ ok: false, error: 'REQUEST_BODY_NOT_ALLOWED' });
  });

  it('keeps the privileged grant permanently unavailable in the review deployment', async () => {
    const deps = routeDependencies();
    const response = await createPetalAcceptanceRouteHandlers(deps).POST(request('POST'));
    expect(response.status).toBe(410);
    expect(await response.json()).toEqual({ ok: false, error: 'EXECUTION_WINDOW_DISABLED' });
    const createdRuntime = await vi.mocked(deps.createRuntime).mock.results[0].value;
    expect(createdRuntime.operationDependencies.createClaim).not.toHaveBeenCalled();
    expect(createdRuntime.operationDependencies.executeCanonicalGrant).not.toHaveBeenCalled();
  });

  it('fails closed on a Clerk instance or Neon branch mismatch', async () => {
    const badRuntime = runtime();
    vi.mocked(badRuntime.getClerkInstance).mockResolvedValue({
      id: 'ins_wrong',
      environmentType: 'development',
    });
    const clerkResponse = await createPetalAcceptanceRouteHandlers(
      routeDependencies({ createRuntime: vi.fn(async () => badRuntime) }),
    ).GET(request());
    expect(clerkResponse.status).toBe(503);
    expect(await clerkResponse.json()).toEqual({ ok: false, error: 'CLERK_INSTANCE_MISMATCH' });

    const wrongDatabaseRuntime = runtime();
    vi.mocked(wrongDatabaseRuntime.getDatabaseIdentity).mockResolvedValue({
      database: 'neondb',
      branchId: 'br-production',
    });
    const databaseResponse = await createPetalAcceptanceRouteHandlers(
      routeDependencies({ createRuntime: vi.fn(async () => wrongDatabaseRuntime) }),
    ).GET(request());
    expect(databaseResponse.status).toBe(503);
    expect(await databaseResponse.json()).toEqual({ ok: false, error: 'DATABASE_BRANCH_MISMATCH' });
  });
});
