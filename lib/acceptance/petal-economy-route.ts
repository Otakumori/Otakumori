import {
  PETAL_ACCEPTANCE_EXECUTION_WINDOW,
  PETAL_ACCEPTANCE_TARGET,
  PetalAcceptanceError,
  validateAcceptanceEnvironment,
  type AcceptanceEnvironment,
  type BoundAcceptanceIdentities,
} from '@/lib/acceptance/petal-economy-grant';
import {
  classifyPetalAcceptanceOperation,
  deleteFinalizedPetalAcceptanceClaim,
  executeOneTimePetalAcceptanceGrant,
  reconcilePetalAcceptanceOperation,
  type PetalAcceptanceOperationDependencies,
} from '@/lib/acceptance/petal-economy-operation';

const ACCEPTANCE_CSRF_VALUE = 'pr129-petal-economy-v1';
const MUTATION_METHODS = new Set(['POST', 'PUT', 'DELETE']);

export interface PetalAcceptanceRuntime {
  operationDependencies: PetalAcceptanceOperationDependencies;
  resolveIdentities(): Promise<BoundAcceptanceIdentities>;
  getClerkInstance(): Promise<{ id: string; environmentType: string }>;
  getDatabaseIdentity(): Promise<{ database: string; branchId: string | null }>;
  getMigrationState(): Promise<{ applied: number; unresolved: number }>;
  disconnect(): Promise<void>;
}

export interface PetalAcceptanceRouteDependencies {
  environment: Readonly<Record<string, string | undefined>>;
  authenticate(): Promise<{ userId: string | null }>;
  createRuntime(): Promise<PetalAcceptanceRuntime>;
  now(): Date;
}

function invariant(condition: unknown, code: string): asserts condition {
  if (!condition) throw new PetalAcceptanceError(code);
}

function noStoreJson(body: object, status = 200) {
  return Response.json(body, {
    status,
    headers: {
      'Cache-Control': 'private, no-store, max-age=0',
      'Content-Type': 'application/json',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function isValidDeploymentHost(hostname: string) {
  return (
    hostname.endsWith('.vercel.app') &&
    hostname.startsWith('otaku-mori-') &&
    !hostname.includes('@')
  );
}

export function assertPetalAcceptancePreviewPlatform(
  request: Request,
  env: Readonly<Record<string, string | undefined>>,
) {
  invariant(env.VERCEL === '1', 'PLATFORM_NOT_VERCEL');
  invariant(env.VERCEL_ENV === 'preview', 'PLATFORM_NOT_PREVIEW');
  invariant(!env.VERCEL_TARGET_ENV || env.VERCEL_TARGET_ENV === 'preview', 'TARGET_NOT_PREVIEW');
  invariant(env.VERCEL_PROJECT_ID === PETAL_ACCEPTANCE_TARGET.projectId, 'PROJECT_MISMATCH');
  invariant(
    env.VERCEL_PROJECT_PRODUCTION_URL === PETAL_ACCEPTANCE_TARGET.productionDomain,
    'PROJECT_DOMAIN_MISMATCH',
  );
  invariant(env.VERCEL_GIT_PROVIDER === 'github', 'GIT_PROVIDER_MISMATCH');
  invariant(
    env.VERCEL_GIT_REPO_OWNER === PETAL_ACCEPTANCE_TARGET.gitRepositoryOwner,
    'GIT_OWNER_MISMATCH',
  );
  invariant(
    env.VERCEL_GIT_REPO_SLUG === PETAL_ACCEPTANCE_TARGET.gitRepositorySlug,
    'GIT_REPOSITORY_MISMATCH',
  );
  invariant(env.VERCEL_GIT_COMMIT_REF === PETAL_ACCEPTANCE_TARGET.gitBranch, 'GIT_BRANCH_MISMATCH');
  invariant(/^[a-f0-9]{40}$/.test(env.VERCEL_GIT_COMMIT_SHA ?? ''), 'GIT_SHA_MISSING');
  invariant(
    env.VERCEL_GIT_PULL_REQUEST_ID === PETAL_ACCEPTANCE_TARGET.pullRequestId,
    'PULL_REQUEST_MISMATCH',
  );
  invariant(/^dpl_[A-Za-z0-9]+$/.test(env.VERCEL_DEPLOYMENT_ID ?? ''), 'DEPLOYMENT_ID_MISSING');

  const deploymentHost = (env.VERCEL_URL ?? '').toLowerCase();
  invariant(isValidDeploymentHost(deploymentHost), 'DEPLOYMENT_HOST_INVALID');
  const requestUrl = new URL(request.url);
  invariant(requestUrl.protocol === 'https:', 'REQUEST_PROTOCOL_INVALID');
  invariant(requestUrl.hostname.toLowerCase() === deploymentHost, 'REQUEST_DEPLOYMENT_MISMATCH');
  invariant(requestUrl.pathname === '/api/acceptance/petal-economy', 'REQUEST_PATH_MISMATCH');

  return {
    deploymentId: env.VERCEL_DEPLOYMENT_ID!,
    gitSha: env.VERCEL_GIT_COMMIT_SHA!,
  };
}

async function assertMutationRequest(request: Request) {
  if (!MUTATION_METHODS.has(request.method)) return;

  const requestUrl = new URL(request.url);
  invariant(request.headers.get('origin') === requestUrl.origin, 'ORIGIN_MISMATCH');
  invariant(request.headers.get('sec-fetch-site') === 'same-origin', 'FETCH_SITE_MISMATCH');
  invariant(
    request.headers.get('x-otm-acceptance-csrf') === ACCEPTANCE_CSRF_VALUE,
    'CSRF_HEADER_MISSING',
  );
  invariant(
    request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ===
      'application/json',
    'CONTENT_TYPE_INVALID',
  );
  invariant(!request.headers.has('x-vercel-protection-bypass'), 'PROTECTION_BYPASS_REJECTED');
  invariant(!request.headers.has('x-vercel-set-bypass-cookie'), 'PROTECTION_BYPASS_REJECTED');
  invariant(!request.headers.has('x-vercel-trusted-oidc-idp-token'), 'PROTECTION_BYPASS_REJECTED');
  invariant(
    !request.headers.get('cookie')?.includes('x-vercel-protection-bypass='),
    'PROTECTION_BYPASS_REJECTED',
  );
  invariant(
    !requestUrl.searchParams.has('x-vercel-protection-bypass'),
    'PROTECTION_BYPASS_REJECTED',
  );
  invariant(
    !requestUrl.searchParams.has('x-vercel-set-bypass-cookie'),
    'PROTECTION_BYPASS_REJECTED',
  );
  invariant((await request.text()) === '', 'REQUEST_BODY_NOT_ALLOWED');
}

async function assertRuntimeIdentity(runtime: PetalAcceptanceRuntime, sessionUserId: string) {
  const clerk = await runtime.getClerkInstance();
  invariant(clerk.id === PETAL_ACCEPTANCE_TARGET.clerkInstanceId, 'CLERK_INSTANCE_MISMATCH');
  invariant(clerk.environmentType === 'development', 'CLERK_ENVIRONMENT_MISMATCH');

  const identities = await runtime.resolveIdentities();
  invariant(sessionUserId === identities.userA.id, 'ACCEPTANCE_USER_NOT_AUTHORIZED');

  const database = await runtime.getDatabaseIdentity();
  invariant(database.database === PETAL_ACCEPTANCE_TARGET.databaseName, 'DATABASE_NAME_MISMATCH');
  invariant(database.branchId === PETAL_ACCEPTANCE_TARGET.neonBranchId, 'DATABASE_BRANCH_MISMATCH');

  const migrations = await runtime.getMigrationState();
  invariant(
    migrations.applied === PETAL_ACCEPTANCE_TARGET.migrationCount && migrations.unresolved === 0,
    'MIGRATION_LEDGER_MISMATCH',
  );
}

function errorStatus(code: string) {
  if (code === 'AUTHENTICATION_REQUIRED') return 401;
  if (
    code === 'ACCEPTANCE_USER_NOT_AUTHORIZED' ||
    code === 'ORIGIN_MISMATCH' ||
    code === 'FETCH_SITE_MISMATCH' ||
    code === 'CSRF_HEADER_MISSING' ||
    code === 'PROTECTION_BYPASS_REJECTED'
  ) {
    return 403;
  }
  if (
    code === 'EXECUTION_WINDOW_DISABLED' ||
    code === 'EXECUTION_WINDOW_NOT_OPEN' ||
    code === 'EXECUTION_WINDOW_CLOSED'
  ) {
    return 410;
  }
  if (
    code === 'OPERATION_NOT_PRISTINE' ||
    code === 'OPERATION_ALREADY_CLAIMED' ||
    code === 'OPERATION_NOT_RECONCILABLE' ||
    code === 'OPERATION_CLAIM_NOT_FINALIZED'
  ) {
    return 409;
  }
  if (code.startsWith('REQUEST_') || code === 'CONTENT_TYPE_INVALID') return 400;
  return 503;
}

function sanitizedError(error: unknown) {
  const code = error instanceof PetalAcceptanceError ? error.code : 'ACCEPTANCE_OPERATION_FAILED';
  return noStoreJson({ ok: false, error: code }, errorStatus(code));
}

export function createPetalAcceptanceRouteHandlers(deps: PetalAcceptanceRouteDependencies) {
  async function handle(request: Request) {
    let runtime: PetalAcceptanceRuntime | null = null;
    try {
      const deployment = assertPetalAcceptancePreviewPlatform(request, deps.environment);
      await assertMutationRequest(request);

      const session = await deps.authenticate();
      invariant(session.userId, 'AUTHENTICATION_REQUIRED');

      // Secret-bearing services are not imported until platform, request, and Clerk
      // session checks have all succeeded.
      validateAcceptanceEnvironment(deps.environment as AcceptanceEnvironment);
      runtime = await deps.createRuntime();
      await assertRuntimeIdentity(runtime, session.userId);

      if (request.method === 'GET') {
        const state = classifyPetalAcceptanceOperation(
          await runtime.operationDependencies.readSnapshot(),
        );
        return noStoreJson({
          ok: true,
          state,
          deployment: deployment.deploymentId,
          gitSha: deployment.gitSha,
          windowEnabled: PETAL_ACCEPTANCE_EXECUTION_WINDOW.enabled,
        });
      }

      if (request.method === 'POST') {
        const result = await executeOneTimePetalAcceptanceGrant(runtime.operationDependencies, {
          now: deps.now(),
        });
        return noStoreJson({ ok: true, ...result });
      }

      if (request.method === 'PUT') {
        const result = await reconcilePetalAcceptanceOperation(runtime.operationDependencies, {
          now: deps.now(),
        });
        return noStoreJson({ ok: true, ...result });
      }

      if (request.method === 'DELETE') {
        const result = await deleteFinalizedPetalAcceptanceClaim(runtime.operationDependencies, {
          now: deps.now(),
        });
        return noStoreJson({ ok: true, ...result });
      }

      return noStoreJson({ ok: false, error: 'METHOD_NOT_ALLOWED' }, 405);
    } catch (error) {
      return sanitizedError(error);
    } finally {
      await runtime?.disconnect().catch(() => undefined);
    }
  }

  return {
    GET: handle,
    POST: handle,
    PUT: handle,
    DELETE: handle,
  };
}
