import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { onRequest } from '../functions/_middleware.js';

const directives = csp => Object.fromEntries(csp.split('; ').map(d => { const [name, ...values] = d.split(' '); return [name, values]; }));
// The Pages middleware reads only request.url and Cloudflare's request.cf (country, regionCode).
const visit = (url, country, regionCode) => onRequest({
  request: { url, cf: { ...(country && { country }), ...(regionCode && { regionCode }) } },
  next: async () => new Response('app', { headers: { 'x-from': 'next' } }),
});
const policy = async url => (await visit(url, 'DE')).headers.get('content-security-policy');

describe('geo middleware', () => {
  it.each([['US'], ['PR'], ['IR'], ['KP'], ['CU'], ['SY'], ['UA', '43'], ['UA', '40'], ['UA', '14'], ['UA', '09']])(
    'returns 451 for %s %s', async (country, region) => {
      const response = await visit('https://propstrade.pages.dev/', country, region);
      expect(response.status).toBe(451);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.text()).toContain('not available in your region');
    });

  it('blocks the API path too', async () => {
    expect((await visit('https://propstrade.pages.dev/v1/markets', 'US')).status).toBe(451);
  });

  it.each([['DE'], ['GB'], ['UA', '30'], [undefined]])('lets %s %s through with the security headers', async (country, region) => {
    const response = await visit('https://propstrade.pages.dev/', country, region);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('app');
    expect(response.headers.get('content-security-policy')).toBe(await policy('https://propstrade.pages.dev/'));
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  });

  it('passes the API through untouched', async () => {
    const response = await visit('https://propstrade.pages.dev/v1/markets', 'DE');
    expect(response.headers.get('x-from')).toBe('next');
    expect(response.headers.get('content-security-policy')).toBeNull();
  });
});

describe('content security policy', () => {
  it('allows exactly the app origin (API and RPC relay), Privy, the mobile wallet loopback, and the app itself', async () => {
    expect(directives(await policy('https://propstrade.pages.dev/'))).toEqual({
      'default-src': ["'none'"],
      'script-src': ["'self'", expect.stringMatching(/^'sha256-/)],
      'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      'font-src': ["'self'", 'https://fonts.gstatic.com'],
      'img-src': ["'self'", 'data:'],
      'connect-src': ['https://propstrade.pages.dev', 'wss://propstrade.pages.dev', 'https://auth.privy.io', 'ws://localhost:*', 'http://localhost'],
      'frame-src': ['https://auth.privy.io'],
      'base-uri': ["'none'"],
      'form-action': ["'none'"],
      'frame-ancestors': ["'none'"],
    });
  });

  it('also allows the origin a preview deployment is served from', async () => {
    expect(directives(await policy('https://abc123.propstrade.pages.dev/trade'))['connect-src'])
      .toEqual(expect.arrayContaining(['https://abc123.propstrade.pages.dev', 'wss://abc123.propstrade.pages.dev']));
  });

  it('allows the inline scripts of index.html by hash, and no others', async () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(([, code]) => `'sha256-${createHash('sha256').update(code).digest('base64')}'`);
    expect(inline).toHaveLength(1);
    expect(directives(await policy('https://propstrade.pages.dev/'))['script-src']).toEqual(["'self'", ...inline]);
  });
});
