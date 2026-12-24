// Reverse-proxy /v1/* to the Cloudflare Worker backend with edge caching (stale-while-revalidate)
// for public, cookie-independent GET endpoints so market data, candles, and trades answer from the nearest PoP.
// The Worker is called through the API service binding (app/wrangler.jsonc): no public hop, and it sees each visitor's
// own CF-Connecting-IP. A fetch to workers.dev reaches it as one address shared by every visitor (2a06:98c0:3600::103),
// which put the whole site on one rate-limit bucket and one 10-stream cap.
const UPSTREAM_ORIGIN = 'https://propstrade-api.penguinpecker1.workers.dev';

/**
 * Returns edge cache policy { fresh, swr, browserMaxAge, respectUpstream } for purely public GET endpoints,
 * or null for private/user-scoped/real-time endpoints that must always bypass cache.
 */
function cachePolicyFor(pathname) {
  if (pathname === '/v1/candles') return { fresh: 5, swr: 55, browserMaxAge: 5, respectUpstream: true };
  if (pathname === '/v1/markets') return { fresh: 5, swr: 60, browserMaxAge: 3, respectUpstream: false };
  if (/^\/v1\/markets\/[^/]+$/.test(pathname)) return { fresh: 5, swr: 60, browserMaxAge: 3, respectUpstream: false };
  if (/^\/v1\/markets\/[^/]+\/trades$/.test(pathname)) return { fresh: 5, swr: 30, browserMaxAge: 3, respectUpstream: false };
  if (pathname === '/v1/order-fee') return { fresh: 60, swr: 300, browserMaxAge: 60, respectUpstream: false };
  if (pathname === '/v1/referrals') return { fresh: 300, swr: 600, browserMaxAge: 300, respectUpstream: false };
  if (pathname === '/v1/config') return { fresh: 30, swr: 120, browserMaxAge: 15, respectUpstream: false };
  if (pathname === '/v1/vault') return { fresh: 15, swr: 60, browserMaxAge: 10, respectUpstream: false };
  if (/^\/v1\/traders\/[^/]+$/.test(pathname)) return { fresh: 5, swr: 30, browserMaxAge: 5, respectUpstream: false };
  return null;
}

function parseMaxAge(cc) {
  if (!cc) return null;
  const sMax = /s-maxage=(\d+)/i.exec(cc);
  if (sMax) return Number(sMax[1]);
  const max = /max-age=(\d+)/i.exec(cc);
  return max ? Number(max[1]) : null;
}

function parseSwr(cc) {
  if (!cc) return null;
  const m = /stale-while-revalidate=(\d+)/i.exec(cc);
  return m ? Number(m[1]) : null;
}

function buildEdgeCopy(upstreamResponse, policy) {
  const upstreamCc = upstreamResponse.headers.get('cache-control') || '';
  if (upstreamResponse.status !== 200) return null;
  if (policy.respectUpstream && /no-store|private/i.test(upstreamCc)) return null;

  const fresh = (policy.respectUpstream ? parseMaxAge(upstreamCc) : null) ?? policy.fresh;
  const swr = (policy.respectUpstream ? parseSwr(upstreamCc) : null) ?? policy.swr;
  const totalTtl = fresh + swr;

  const cacheHeaders = new Headers(upstreamResponse.headers);
  // Cloudflare caches.default skips or fragments entries with Vary: Origin or Set-Cookie.
  cacheHeaders.delete('vary');
  cacheHeaders.delete('set-cookie');
  cacheHeaders.delete('access-control-allow-origin');
  cacheHeaders.delete('access-control-allow-credentials');
  cacheHeaders.set('cache-control', `public, max-age=${totalTtl}`);
  cacheHeaders.set('x-cf-cached-at', String(Date.now()));
  cacheHeaders.set('x-cf-fresh-sec', String(fresh));
  cacheHeaders.set('x-cf-browser-cc', `public, max-age=${Math.min(policy.browserMaxAge, fresh)}, stale-while-revalidate=${swr}`);

  return {
    cacheHeaders,
    browserCc: cacheHeaders.get('x-cf-browser-cc'),
  };
}

function clientResponseFromCached(cached, cacheState) {
  const headers = new Headers(cached.headers);
  const browserCc = headers.get('x-cf-browser-cc') || 'public, max-age=5';
  headers.set('cache-control', browserCc);
  headers.delete('x-cf-cached-at');
  headers.delete('x-cf-fresh-sec');
  headers.delete('x-cf-browser-cc');
  headers.set('x-edge-cache', cacheState);
  return new Response(cached.body, {
    status: cached.status,
    statusText: cached.statusText,
    headers,
  });
}

async function fetchUpstream(env, request, upstreamUrl, stripCookies) {
  const headers = new Headers(request.headers);
  headers.delete('host');
  if (stripCookies) headers.delete('cookie');

  const init = {
    method: request.method,
    headers,
    redirect: 'manual',
  };
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
  }
  return env.API ? env.API.fetch(upstreamUrl, init) : fetch(upstreamUrl, init);
}

export async function onRequest(context) {
  const { request, env } = context;
  const incoming = new URL(request.url);
  const upstreamUrl = new URL(incoming.pathname + incoming.search, UPSTREAM_ORIGIN).toString();

  const policy = request.method === 'GET' ? cachePolicyFor(incoming.pathname) : null;

  if (policy && typeof caches !== 'undefined' && caches.default) {
    const cache = caches.default;
    const cacheKey = new Request(`https://propstrade.pages.dev${incoming.pathname}${incoming.search}`, { method: 'GET' });
    const cached = await cache.match(cacheKey);

    if (cached) {
      const cachedAt = Number(cached.headers.get('x-cf-cached-at') || 0);
      const freshSec = Number(cached.headers.get('x-cf-fresh-sec') || policy.fresh);
      const ageSec = (Date.now() - cachedAt) / 1000;

      if (ageSec <= freshSec) {
        return clientResponseFromCached(cached, 'HIT');
      }

      // Stale-while-revalidate: serve immediately and refresh edge cache in the background.
      context.waitUntil((async () => {
        try {
          const freshRes = await fetchUpstream(env, request, upstreamUrl, true);
          const built = buildEdgeCopy(freshRes, policy);
          if (built) {
            await cache.put(cacheKey, new Response(freshRes.body, {
              status: freshRes.status,
              statusText: freshRes.statusText,
              headers: built.cacheHeaders,
            }));
          }
        } catch {
          // Keep serving stale until next request succeeds.
        }
      })());

      return clientResponseFromCached(cached, 'STALE');
    }

    const upstreamRes = await fetchUpstream(env, request, upstreamUrl, true);
    const built = buildEdgeCopy(upstreamRes, policy);
    if (built) {
      const [clientBody, cacheBody] = upstreamRes.body ? upstreamRes.body.tee() : [null, null];
      context.waitUntil(
        cache.put(cacheKey, new Response(cacheBody, {
          status: upstreamRes.status,
          statusText: upstreamRes.statusText,
          headers: built.cacheHeaders,
        })).catch(() => {}),
      );

      const responseHeaders = new Headers(upstreamRes.headers);
      responseHeaders.set('cache-control', built.browserCc);
      responseHeaders.set('x-edge-cache', 'MISS');
      return new Response(clientBody, {
        status: upstreamRes.status,
        statusText: upstreamRes.statusText,
        headers: responseHeaders,
      });
    }

    const bypassHeaders = new Headers(upstreamRes.headers);
    if (!bypassHeaders.has('cache-control')) bypassHeaders.set('cache-control', 'no-store');
    bypassHeaders.set('x-edge-cache', 'BYPASS');
    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: bypassHeaders,
    });
  }

  const upstreamResponse = await fetchUpstream(env, request, upstreamUrl, false);
  const responseHeaders = new Headers(upstreamResponse.headers);
  if (incoming.pathname !== '/v1/candles' && !responseHeaders.has('cache-control')) {
    responseHeaders.set('cache-control', 'no-store');
  }
  responseHeaders.set('x-edge-cache', 'BYPASS');

  return new Response(upstreamResponse.body, {
    status: upstreamResponse.status,
    statusText: upstreamResponse.statusText,
    headers: responseHeaders,
  });
}
