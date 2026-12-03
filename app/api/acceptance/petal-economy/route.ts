import { createPetalAcceptanceRouteHandlers } from '@/lib/acceptance/petal-economy-route';
import { readRuntimeEnvironment } from '@/app/lib/runtime-env';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const handlers = createPetalAcceptanceRouteHandlers({
  environment: readRuntimeEnvironment(),
  async authenticate() {
    const { auth } = await import('@clerk/nextjs/server');
    const { userId } = await auth();
    return { userId };
  },
  async createRuntime() {
    const { createPetalAcceptanceRuntime } = await import('@/lib/acceptance/petal-economy-runtime');
    return createPetalAcceptanceRuntime();
  },
  now: () => new Date(),
});

export const GET = handlers.GET;
export const POST = handlers.POST;
export const PUT = handlers.PUT;
export const DELETE = handlers.DELETE;
