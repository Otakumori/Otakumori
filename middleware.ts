import { clerkMiddleware, createRouteMatcher } from '@clerk/nextjs/server';
import { NextResponse, type NextFetchEvent, type NextRequest } from 'next/server';
import { handleCorsPreflight, withCors } from '@/app/lib/http/cors';
import { hasAdminRole } from '@/app/lib/auth/adminRole';
import {
  ACCOUNTS_ORIGIN,
  buildCanonicalSignInUrl,
  resolveClerkRouting,
  safeReturnUrl,
} from '@/app/lib/auth/accountUrls';
import {
  hasBetaAccess,
  isBetaCheckoutBlocked,
  isBetaCheckoutPage,
  isBetaPublicPath,
} from '@/app/lib/auth/betaAccess';
import {
  VISUAL_QA_AUTH_STATE_COOKIE,
  VISUAL_QA_AUTH_STATE_HEADER,
  isVisualQaAuthEnabled,
  normalizeVisualQaAuthState,
  resolveVisualQaAuthStateFromCookieHeader,
} from '@/app/lib/visual-qa/mode';
import {
  PREVIEW_EXTERNAL_MUTATION_ERROR,
  isPreviewExternalMutationRequest,
} from '@/app/lib/security/previewIsolation';

const AGE_GATE_COOKIE = 'om_age_ok';
const MATURE_MINI_GAME_PATHS = new Set([
  '/mini-games/dungeon-of-desire',
  '/mini-games/thigh-coliseum',
]);

const isProtected = createRouteMatcher([
  '/account(.*)',
  '/profile(.*)',
  '/orders(.*)',
  '/wishlist(.*)',
  '/settings(.*)',
  '/prefs(.*)',
  '/data-deletion(.*)',
  '/cookies(.*)',
  '/trade(.*)',
  '/soapstone(.*)',
  '/character-editor(.*)',
  '/starter-pack(.*)',
  '/thank-you(.*)',
  '/admin(.*)',
  '/panel(.*)',
  '/api/account(.*)',
  '/api/acceptance(.*)',
  '/api/orders(.*)',
  '/api/wishlist(.*)',
  '/api/trade(.*)',
  '/api/soapstone(.*)',
  '/api/petals(.*)',
  '/api/user(.*)',
  '/api/profile(.*)',
  '/api/inventory(.*)',
  '/api/quests(.*)',
  '/api/leaderboard(.*)',
  '/api/me(.*)',
  '/api/storage(.*)',
  '/api/titles(.*)',
  '/api/equip(.*)',
  '/api/gamertag(.*)',
  '/api/rate-limit',
  '/api/log-client-error',
  '/api/metrics',
  '/api/system-check',
  '/api/stripe(.*)',
  '/api/webhooks(.*)',
  '/api/admin(.*)',
  '/api/coupons(.*)',
  '/api/digital(.*)',
  '/api/gacha(.*)',
  '/api/petal-gacha(.*)',
  '/api/petal-shop(.*)',
  '/api/reviews(.*)',
  '/api/runes(.*)',
  '/api/community(.*)',
  '/api/ds-messages(.*)',
  '/api/checkout(.*)',
  '/api/contact(.*)',
  '/api/notifications(.*)',
  '/api/parties(.*)',
  '/api/safety(.*)',
  '/api/sentiment(.*)',
  '/api/soapstone(.*)',
  '/api/soapstones(.*)',
  '/api/starter-pack(.*)',
  '/api/trade(.*)',
  '/api/v1/account(.*)',
  '/api/v1/achievements(.*)',
  '/api/v1/auth(.*)',
  '/api/v1/checkout(.*)',
  '/api/v1/community(.*)',
  '/api/v1/coupons(.*)',
  '/api/v1/games(.*)',
  '/api/v1/inventory(.*)',
  '/api/v1/leaderboard(.*)',
  '/api/v1/me(.*)',
  '/api/v1/notifications(.*)',
  '/api/v1/orders(.*)',
  '/api/v1/petals(.*)',
  '/api/v1/profile(.*)',
  '/api/v1/quests(.*)',
  '/api/v1/reviews(.*)',
  '/api/v1/runes(.*)',
  '/api/v1/shop(.*)',
  '/api/v1/storage(.*)',
  '/api/v1/titles(.*)',
  '/api/v1/trade(.*)',
  '/api/v1/user(.*)',
  '/api/v1/wishlist(.*)',
]);

const isAdmin = createRouteMatcher(['/admin(.*)', '/panel(.*)', '/api/admin(.*)']);

function buildUnauthorizedUrl(requestUrl: string) {
  const request = new URL(requestUrl);
  const routing = resolveClerkRouting(request.origin);

  if (routing.mode === 'blocked') {
    throw new Error('AUTH_ROUTING_UNAVAILABLE');
  }

  if (routing.mode === 'production-hosted') {
    const url = new URL('/unauthorized-sign-in', ACCOUNTS_ORIGIN);
    url.searchParams.set('redirect_url', safeReturnUrl(requestUrl, request.origin));
    return url;
  }

  const url = new URL('/beta-access', request.origin);
  url.searchParams.set('returnTo', `${request.pathname}${request.search}`);
  url.searchParams.set('state', 'admin-required');
  return url;
}

function isAgeGatedRoute(pathname: string) {
  return MATURE_MINI_GAME_PATHS.has(pathname);
}

function buildAgeCheckUrl(reqUrl: string, returnTo: string) {
  const url = new URL('/age-check', reqUrl);
  url.searchParams.set('returnTo', returnTo);
  return url;
}

function buildBetaAccessUrl(reqUrl: string, returnTo: string, state?: string) {
  const url = new URL('/beta-access', reqUrl);
  url.searchParams.set('returnTo', returnTo);
  if (state) url.searchParams.set('state', state);
  return url;
}

function createRequestId(req: NextRequest) {
  return (
    req.headers.get('x-request-id') ||
    req.headers.get('x-correlation-id') ||
    `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  );
}

function addPublicSecurityHeaders(res: NextResponse, reqId: string) {
  res.headers.set('X-Request-ID', reqId);
  res.headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  res.headers.set('X-Content-Type-Options', 'nosniff');
  res.headers.set('X-Frame-Options', 'SAMEORIGIN');
  res.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  return res;
}

function handleLocalVisualQaRequest(req: NextRequest) {
  const host = req.headers.get('host');
  if (!isVisualQaAuthEnabled(undefined, host)) return null;

  // The local Clerk substitute never substitutes for mature-content consent.
  if (isAgeGatedRoute(req.nextUrl.pathname) && req.cookies.get(AGE_GATE_COOKIE)?.value !== '1') {
    return NextResponse.redirect(
      buildAgeCheckUrl(req.url, `${req.nextUrl.pathname}${req.nextUrl.search}`),
    );
  }

  const queryState = normalizeVisualQaAuthState(req.nextUrl.searchParams.get('visualAuth'));
  const cookieState = resolveVisualQaAuthStateFromCookieHeader(req.headers.get('cookie'));
  const state = queryState ?? cookieState ?? 'signed-out';
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set(VISUAL_QA_AUTH_STATE_HEADER, state);

  const response = addPublicSecurityHeaders(
    NextResponse.next({
      request: {
        headers: requestHeaders,
      },
    }),
    createRequestId(req),
  );

  if (queryState) {
    response.cookies.set(VISUAL_QA_AUTH_STATE_COOKIE, queryState, {
      httpOnly: false,
      sameSite: 'lax',
      path: '/',
    });
  }

  return response;
}

function apiAuthError(status: 401 | 403, message: string, reqId: string) {
  return addPublicSecurityHeaders(
    NextResponse.json({ ok: false, error: message }, { status }),
    reqId,
  );
}

function isLighthousePublicRoute(req: NextRequest) {
  const hostname = (req.headers.get('host') || '').split(':')[0]?.toLowerCase();
  return (
    (hostname === 'localhost' || hostname === '127.0.0.1') &&
    req.headers.get('x-otakumori-lighthouse-ci') === '1' &&
    !req.nextUrl.pathname.startsWith('/api/') &&
    !req.nextUrl.pathname.startsWith('/ingest') &&
    !isAgeGatedRoute(req.nextUrl.pathname) &&
    !isAdmin(req) &&
    !isProtected(req)
  );
}

function handleLighthousePublicRoute(req: NextRequest) {
  const url = req.nextUrl.clone();
  const host = req.headers.get('host') || '';
  const proto = req.headers.get('x-forwarded-proto') || url.protocol.replace(':', '');

  const isApex = host === 'otaku-mori.com';
  const isAccounts = host.startsWith('accounts.');
  if (!isAccounts && isApex) {
    url.host = 'www.otaku-mori.com';
    return NextResponse.redirect(url, 308);
  }

  const isPrimary = host.endsWith('otaku-mori.com');
  if (isPrimary && proto !== 'https') {
    url.protocol = 'https:';
    return NextResponse.redirect(url, 308);
  }

  return addPublicSecurityHeaders(NextResponse.next(), createRequestId(req));
}

const clerkAuthMiddleware = clerkMiddleware(async (auth, req) => {
  try {
    const url = req.nextUrl.clone();
    const host = req.headers.get('host') || '';
    const proto = req.headers.get('x-forwarded-proto') || url.protocol.replace(':', '');
    const isApi = url.pathname.startsWith('/api/');
    const isIngest = url.pathname.startsWith('/ingest');
    const isMerchizeAdminProbe = url.pathname === '/admin/merchize';
    const requiresAdminAuth = isAdmin(req) && !isMerchizeAdminProbe;

    const reqId = createRequestId(req);
    let userId: string | null = null;
    let sessionClaims: Awaited<ReturnType<typeof auth>>['sessionClaims'] | null = null;

    if (req.method === 'OPTIONS' && (isApi || isIngest)) {
      return handleCorsPreflight(req);
    }

    const isApex = host === 'otaku-mori.com';
    const isAccounts = host.startsWith('accounts.');
    if (!isAccounts && isApex) {
      url.host = 'www.otaku-mori.com';
      return NextResponse.redirect(url, 308);
    }

    const isPrimary = host.endsWith('otaku-mori.com');
    if (isPrimary && proto !== 'https') {
      url.protocol = 'https:';
      return NextResponse.redirect(url, 308);
    }

    const betaPublicPath = isBetaPublicPath(url.pathname);
    if (!betaPublicPath && !userId) {
      const authResult = await auth();
      userId = authResult.userId;
      sessionClaims = authResult.sessionClaims;
    }

    if (!betaPublicPath && !userId) {
      if (isApi || isIngest) return apiAuthError(401, 'BETA_INVITE_REQUIRED', reqId);
      return NextResponse.redirect(
        buildBetaAccessUrl(req.url, `${url.pathname}${url.search}`, 'sign-in-required'),
      );
    }

    if (!betaPublicPath && !hasBetaAccess(sessionClaims)) {
      if (isApi || isIngest) return apiAuthError(403, 'BETA_INVITE_REQUIRED', reqId);
      return NextResponse.redirect(
        buildBetaAccessUrl(req.url, `${url.pathname}${url.search}`, 'not-invited'),
      );
    }

    if (isBetaCheckoutBlocked(url.pathname, req.method)) {
      return addPublicSecurityHeaders(
        NextResponse.json(
          {
            ok: false,
            error: 'BETA_PURCHASES_DISABLED',
            message: 'Purchases are unavailable during the closed beta.',
          },
          { status: 503 },
        ),
        reqId,
      );
    }

    if (isBetaCheckoutPage(url.pathname)) {
      const shopUrl = new URL('/shop', req.url);
      shopUrl.searchParams.set('beta', 'purchases-disabled');
      return NextResponse.redirect(shopUrl);
    }

    if (isPreviewExternalMutationRequest(url.pathname, req.method)) {
      return addPublicSecurityHeaders(
        NextResponse.json(
          {
            ok: false,
            error: PREVIEW_EXTERNAL_MUTATION_ERROR,
            message: 'External provider mutations are disabled in Preview.',
          },
          { status: 503 },
        ),
        reqId,
      );
    }

    if (isAgeGatedRoute(url.pathname) && req.cookies.get(AGE_GATE_COOKIE)?.value !== '1') {
      return NextResponse.redirect(buildAgeCheckUrl(req.url, `${url.pathname}${url.search}`));
    }

    if (requiresAdminAuth) {
      if (!userId) {
        const authResult = await auth();
        userId = authResult.userId;
        sessionClaims = authResult.sessionClaims;
      }

      if (!userId) {
        if (isApi) return apiAuthError(401, 'Unauthorized', reqId);
        return NextResponse.redirect(buildCanonicalSignInUrl(req.url, req.nextUrl.origin));
      }

      if (!hasAdminRole(sessionClaims)) {
        if (isApi) return apiAuthError(403, 'Forbidden', reqId);
        return NextResponse.redirect(buildUnauthorizedUrl(req.url));
      }
    }

    if (isApi || isIngest) {
      const res = addPublicSecurityHeaders(NextResponse.next(), reqId);
      return withCors(res, req.headers.get('origin'), {
        'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
      });
    }

    const requiresProtectedAuth = isProtected(req) && !isMerchizeAdminProbe;
    if (requiresProtectedAuth && !userId) {
      const authResult = await auth();
      userId = authResult.userId;
    }

    if (requiresProtectedAuth && !userId) {
      return NextResponse.redirect(buildCanonicalSignInUrl(req.url, req.nextUrl.origin));
    }

    return addPublicSecurityHeaders(NextResponse.next(), reqId);
  } catch {
    const reqId = createRequestId(req);
    const isSensitiveRoute =
      !isBetaPublicPath(req.nextUrl.pathname) ||
      req.nextUrl.pathname.startsWith('/api/') ||
      isAdmin(req) ||
      isProtected(req);

    if (isSensitiveRoute) {
      return addPublicSecurityHeaders(
        new NextResponse('Service unavailable', { status: 503 }),
        reqId,
      );
    }

    return addPublicSecurityHeaders(NextResponse.next(), reqId);
  }
});

export default function middleware(req: NextRequest, event: NextFetchEvent) {
  // A public, read-only readiness probe must not depend on Clerk initialization.
  // Exact-path GET only; all protected APIs still use normal auth middleware.
  if (req.method === 'GET' && req.nextUrl.pathname === '/api/health') {
    const response = addPublicSecurityHeaders(NextResponse.next(), createRequestId(req));
    response.headers.set('Cache-Control', 'no-store');
    return response;
  }

  const localVisualQaResponse = handleLocalVisualQaRequest(req);
  if (localVisualQaResponse) {
    return localVisualQaResponse;
  }

  if (isLighthousePublicRoute(req)) {
    return handleLighthousePublicRoute(req);
  }

  return clerkAuthMiddleware(req, event);
}

export const config = {
  matcher: [
    '/((?!_next|_vercel|favicon.ico|robots.txt|sitemap.xml|public/|assets/|.*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)',
  ],
};
