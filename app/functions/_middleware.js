// Cloudflare Pages middleware: geo-block, then the Content-Security-Policy and security headers on the app's pages.
// First filter only: the binding gate is the country on the KYC record.
const BLOCKED_COUNTRIES = new Set(['US', 'PR', 'GU', 'VI', 'AS', 'MP', 'UM', 'CU', 'IR', 'KP', 'SY']);
const BLOCKED_REGIONS = new Set(['UA-43', 'UA-40', 'UA-14', 'UA-09']);

function isBlocked(country, region) {
  return BLOCKED_COUNTRIES.has(country) || BLOCKED_REGIONS.has(`${country}-${region}`);
}

const BLOCKED_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Props.trade is not available in your region</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#131217;color:#e9e5ee;font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}main{max-width:460px;padding:24px}h1{font-size:22px;letter-spacing:-.02em;margin:0 0 12px}p{color:#afa6bc;margin:0 0 10px}</style>
</head><body><main><h1>Props.trade is not available in your region.</h1>
<p>Props.trade does not serve US persons or people in comprehensively sanctioned countries and regions.</p>
<p>Using a VPN or proxy to get around this restriction breaks the terms of use.</p></main></body></html>`;

const THEME_SCRIPT = "'sha256-cIq7amUUoAf38oOWuEps9aITCcu+zh9DNaxAgtUDGbw='";
const PRIMARY_ORIGIN = 'https://propstrade.pages.dev';
const PRIMARY_WS = 'wss://propstrade.pages.dev';

function buildCsp(url) {
  const connectSources = new Set([
    PRIMARY_ORIGIN,
    PRIMARY_WS,
    url.origin,
    `${url.protocol === 'https:' ? 'wss:' : 'ws:'}//${url.host}`,
    'https://auth.privy.io',
  ]);
  return [
    "default-src 'none'",
    `script-src 'self' ${THEME_SCRIPT}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    `connect-src ${[...connectSources].join(' ')} ws://localhost:* http://localhost`,
    'frame-src https://auth.privy.io',
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export async function onRequest(context) {
  const cf = context.request.cf || {};
  const country = cf.country || '';
  const region = cf.regionCode || '';
  if (isBlocked(country, region)) {
    return new Response(BLOCKED_PAGE, {
      status: 451,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      },
    });
  }

  const url = new URL(context.request.url);
  if (url.pathname.startsWith('/v1/')) {
    return context.next();
  }

  const response = await context.next();
  const headers = new Headers(response.headers);
  headers.set('content-security-policy', buildCsp(url));
  headers.set('x-frame-options', 'DENY');
  headers.set('x-content-type-options', 'nosniff');
  headers.set('referrer-policy', 'strict-origin-when-cross-origin');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
