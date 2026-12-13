/**
 * link-shortener — a free, self-hosted link shortener for Cloudflare Workers + KV.
 * By ViraBuilds — https://github.com/ViraBuilds/link-shortener — MIT licensed.
 *
 * Routes
 * ─────────────────────────────────────────────────────────────────────────────
 *  GET    /                    Admin dashboard (HTML, served by this Worker)
 *  GET    /admin               Same dashboard
 *  GET    /favicon.ico         Inline SVG favicon
 *  GET    /robots.txt          robots.txt (keeps crawlers out of /api/)
 *  GET    /api/health          Health check (public, no auth)
 *  POST   /api/links           Create a short link              (admin)
 *  GET    /api/links           List all links                   (admin)
 *  GET    /api/links/:slug     Stats for one link               (admin)
 *  PUT    /api/links/:slug     Edit destination                 (admin)
 *  PATCH  /api/links/:slug     Edit destination (alias of PUT)  (admin)
 *  DELETE /api/links/:slug     Delete a link                    (admin)
 *  GET    /:slug               Redirect + click count           (public)
 *
 * Admin endpoints are protected only if you set the ADMIN_TOKEN secret.
 * Send it as "Authorization: Bearer <token>" or "X-Admin-Token: <token>".
 * If ADMIN_TOKEN is not set the admin API is OPEN — the dashboard shows a
 * warning banner, and the README strongly recommends setting the secret.
 *
 * KV layout (binding name: LINKS)
 *   key:   "link:<slug>"
 *   value: JSON { slug, url, createdAt, updatedAt, clicks, lastClick }
 *
 * Click counting is a KV read-modify-write. Cloudflare KV is eventually
 * consistent (changes can take up to ~60s to propagate) and has no atomic
 * increment, so click totals are approximate: concurrent clicks can lose a
 * few increments and counts can lag by up to a minute. Redirects themselves
 * never fail because of this.
 */

'use strict';

/* ── Configuration ─────────────────────────────────────────────────────────── */

const SLUG_MIN = 3;
const SLUG_MAX = 50;
const SLUG_RE = /^[A-Za-z0-9_-]{3,50}$/;
const URL_MAX_LENGTH = 2048;
const KEY_PREFIX = 'link:';

// Back-halves that can never be claimed, so API routes and well-known paths
// stay free. Extend freely for your own needs.
const RESERVED_SLUGS = new Set([
  'api', 'admin', 'health', 'dashboard', 'login', 'logout', 'signin', 'signup',
  'register', 'account', 'settings', 'docs', 'help', 'support', 'about',
  'contact', 'terms', 'privacy', 'blog', 'status', 'assets', 'static',
  'public', 'images', 'favicon.ico', 'robots.txt', 'sitemap.xml',
  'manifest.json', 'sw.js', 'service-worker.js', 'apple-touch-icon.png',
  '.well-known', '404', '500',
]);

/* ── Small helpers ─────────────────────────────────────────────────────────── */

function keyFor(slug) {
  return KEY_PREFIX + slug;
}

function isValidSlug(slug) {
  return typeof slug === 'string' && SLUG_RE.test(slug);
}

function isReservedSlug(slug) {
  return RESERVED_SLUGS.has(String(slug).toLowerCase());
}

function isValidDestination(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > URL_MAX_LENGTH) {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch (e) {
    return false;
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:';
}

// Not cryptographically constant-time, but close enough to blunt naive timing
// attacks on a rate-limited endpoint. Use a long random token regardless.
function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) {
    return false;
  }
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

function isAuthorized(request, env) {
  const expected = env && env.ADMIN_TOKEN;
  if (!expected) {
    return true; // open mode (dashboard warns); README recommends setting ADMIN_TOKEN
  }
  const auth = request.headers.get('Authorization') || '';
  const bearer = auth.slice(0, 7).toLowerCase() === 'bearer ' ? auth.slice(7).trim() : null;
  const header = request.headers.get('X-Admin-Token');
  return tokensEqual(bearer || '', expected) || tokensEqual(header || '', expected);
}

function randomSlug(length) {
  const n = length || 7;
  // Unambiguous alphabet: no 0/O and no 1/l/I.
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(n);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < n; i++) {
    out += alphabet[bytes[i] % alphabet.length];
  }
  return out;
}

function nowIso() {
  return new Date().toISOString();
}

function sanitizeRecord(rec) {
  return {
    slug: String(rec.slug || ''),
    url: String(rec.url || ''),
    createdAt: rec.createdAt || null,
    updatedAt: rec.updatedAt || null,
    clicks: Number(rec.clicks) || 0,
    lastClick: rec.lastClick || null,
  };
}

function safeDecode(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch (e) {
    return pathname;
  }
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* ── Response helpers ──────────────────────────────────────────────────────── */

function jsonResponse(data, status, extraHeaders) {
  const headers = Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  }, extraHeaders || {});
  return new Response(JSON.stringify(data), { status: status || 200, headers });
}

function htmlResponse(html, status, extraHeaders) {
  const headers = Object.assign({
    'Content-Type': 'text/html; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Cache-Control': 'no-store',
  }, extraHeaders || {});
  return new Response(html, { status: status || 200, headers });
}

function textResponse(text) {
  return new Response(text, {
    status: 200,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

function faviconResponse() {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
    '<rect width="64" height="64" rx="14" fill="#4f46e5"/>' +
    '<path d="M26 38 38 26M30 20l4-4a8 8 0 0 1 11 11l-4 4M34 44l-4 4a8 8 0 0 1-11-11l4-4" ' +
    'fill="none" stroke="#ffffff" stroke-width="4" stroke-linecap="round"/></svg>';
  return new Response(svg, {
    status: 200,
    headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=86400' },
  });
}

/* ── CORS (optional) ──────────────────────────────────────────────────────────
 * The built-in dashboard is served by this same Worker, so it needs no CORS.
 * Set the CORS_ORIGINS variable (comma-separated origins, or "*") only if you
 * want other websites to call your /api/* endpoints from the browser.       */

function corsHeaders(env, request) {
  const cfg = String((env && env.CORS_ORIGINS) || '').trim();
  if (!cfg) {
    return null; // default: same-origin only
  }
  const origin = request.headers.get('Origin') || '';
  let allow = null;
  if (cfg === '*') {
    allow = '*';
  } else {
    const list = cfg.split(',').map(function (s) { return s.trim(); }).filter(Boolean);
    if (origin && list.indexOf(origin) !== -1) {
      allow = origin;
    }
  }
  if (!allow) {
    return null;
  }
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Token',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

/* ── KV operations ─────────────────────────────────────────────────────────── */

function assertKv(env) {
  if (!env || !env.LINKS) {
    throw new Error('KV binding "LINKS" is not configured. See README → Deploy.');
  }
}

async function getLinkRecord(env, slug) {
  assertKv(env);
  const rec = await env.LINKS.get(keyFor(slug), 'json');
  return rec && rec.url ? rec : null;
}

async function uniqueRandomSlug(env) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const candidate = randomSlug(attempt > 7 ? 10 : 7);
    const existing = await env.LINKS.get(keyFor(candidate));
    if (existing === null) {
      return candidate;
    }
  }
  return randomSlug(16); // astronomically unlikely to be needed
}

async function createLink(env, body) {
  const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
  if (!rawUrl) {
    return { ok: false, status: 400, error: 'Missing "url" (destination http/https URL).' };
  }
  if (!isValidDestination(rawUrl)) {
    return {
      ok: false,
      status: 400,
      error: 'Destination must be a valid http:// or https:// URL. javascript:, data: and other schemes are rejected.',
    };
  }

  let slug = typeof body.slug === 'string' ? body.slug.trim() : '';
  if (slug) {
    if (!isValidSlug(slug)) {
      return {
        ok: false,
        status: 400,
        error: 'Custom back-half must be ' + SLUG_MIN + '-' + SLUG_MAX + ' characters using only a-z, A-Z, 0-9, "-" and "_".',
      };
    }
    if (isReservedSlug(slug)) {
      return { ok: false, status: 400, error: '"' + slug + '" is a reserved back-half and cannot be used.' };
    }
  } else {
    slug = await uniqueRandomSlug(env);
  }

  const key = keyFor(slug);
  const existing = await env.LINKS.get(key);
  if (existing !== null) {
    return { ok: false, status: 409, error: 'Back-half "' + slug + '" is already taken.' };
  }

  const now = nowIso();
  const record = { slug: slug, url: rawUrl, createdAt: now, updatedAt: now, clicks: 0, lastClick: null };
  await env.LINKS.put(key, JSON.stringify(record));
  return { ok: true, status: 201, link: sanitizeRecord(record) };
}

async function listLinks(env) {
  assertKv(env);
  const out = [];
  let cursor;
  do {
    const page = await env.LINKS.list({ prefix: KEY_PREFIX, cursor: cursor, limit: 500 });
    for (const key of page.keys) {
      const rec = await env.LINKS.get(key.name, 'json');
      if (rec && rec.url) {
        out.push(sanitizeRecord(rec));
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  out.sort(function (a, b) {
    return String(b.createdAt || '').localeCompare(String(a.createdAt || ''));
  });
  return out;
}

async function editLink(env, slug, body) {
  if (!isValidSlug(slug)) {
    return { ok: false, status: 400, error: 'Invalid back-half.' };
  }
  const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
  if (!isValidDestination(rawUrl)) {
    return { ok: false, status: 400, error: 'Destination must be a valid http:// or https:// URL.' };
  }
  assertKv(env);
  const key = keyFor(slug);
  const rec = await env.LINKS.get(key, 'json');
  if (!rec || !rec.url) {
    return { ok: false, status: 404, error: 'Link not found.' };
  }
  rec.url = rawUrl;
  rec.updatedAt = nowIso();
  await env.LINKS.put(key, JSON.stringify(rec));
  return { ok: true, status: 200, link: sanitizeRecord(rec) };
}

async function deleteLink(env, slug) {
  if (!isValidSlug(slug)) {
    return { ok: false, status: 400, error: 'Invalid back-half.' };
  }
  assertKv(env);
  const key = keyFor(slug);
  const rec = await env.LINKS.get(key, 'json');
  if (!rec) {
    return { ok: false, status: 404, error: 'Link not found.' };
  }
  await env.LINKS.delete(key);
  return { ok: true, status: 200, deleted: slug };
}

/**
 * Read-modify-write increment. Approximate by design: KV is eventually
 * consistent and has no atomic counter, so heavy concurrent traffic can lose
 * a few increments. Failures (e.g. free-plan KV write limits) never break
 * the redirect — the click is simply not counted.
 */
async function incrementClicks(env, slug, attempts) {
  const max = attempts || 3;
  for (let i = 0; i < max; i++) {
    try {
      const key = keyFor(slug);
      const rec = await env.LINKS.get(key, 'json');
      if (!rec) {
        return; // link deleted mid-flight
      }
      rec.clicks = (Number(rec.clicks) || 0) + 1;
      rec.lastClick = nowIso();
      await env.LINKS.put(key, JSON.stringify(rec));
      return;
    } catch (err) {
      console.error('link-shortener: click count update failed:', (err && err.message) || err);
    }
  }
}

/* ── API handlers ──────────────────────────────────────────────────────────── */

async function readJsonBody(request) {
  let text = '';
  try {
    text = await request.text();
  } catch (e) {
    return null;
  }
  if (!text) {
    return {};
  }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (e) {
    return null;
  }
}

function healthHandler(env, cors) {
  return jsonResponse({
    ok: true,
    service: 'link-shortener',
    time: nowIso(),
    kv: env && env.LINKS ? 'configured' : 'missing',
    auth: env && env.ADMIN_TOKEN ? 'protected' : 'open',
  }, 200, cors || {});
}

async function createHandler(request, env) {
  const body = await readJsonBody(request);
  if (body === null) {
    return jsonResponse({ ok: false, error: 'Invalid JSON body.' }, 400);
  }
  const result = await createLink(env, body);
  if (!result.ok) {
    return jsonResponse({ ok: false, error: result.error }, result.status);
  }
  return jsonResponse(result, result.status);
}

async function listHandler(env) {
  const links = await listLinks(env);
  return jsonResponse({ ok: true, count: links.length, links: links });
}

async function statsHandler(env, slug) {
  const rec = await getLinkRecord(env, slug);
  if (!rec) {
    return jsonResponse({ ok: false, error: 'Link not found.' }, 404);
  }
  return jsonResponse({ ok: true, link: sanitizeRecord(rec) });
}

async function editHandler(request, env, slug) {
  const body = await readJsonBody(request);
  if (body === null) {
    return jsonResponse({ ok: false, error: 'Invalid JSON body.' }, 400);
  }
  const result = await editLink(env, slug, body);
  if (!result.ok) {
    return jsonResponse({ ok: false, error: result.error }, result.status);
  }
  return jsonResponse(result, result.status);
}

async function deleteHandler(env, slug) {
  const result = await deleteLink(env, slug);
  if (!result.ok) {
    return jsonResponse({ ok: false, error: result.error }, result.status);
  }
  return jsonResponse(result, result.status);
}

async function handleApi(request, env, path) {
  const method = request.method;
  const cors = corsHeaders(env, request) || {};

  if (method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: Object.assign({
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Admin-Token',
        'Access-Control-Max-Age': '86400',
      }, cors),
    });
  }

  const segments = path.split('/').filter(Boolean); // ['api', 'links'(, slug)]
  if (segments[1] !== 'links' || segments.length > 3) {
    return jsonResponse({ ok: false, error: 'Not found.' }, 404, cors);
  }
  const slug = segments[2] || '';

  const unauthorized = jsonResponse(
    {
      ok: false,
      error: 'Unauthorized. Set the ADMIN_TOKEN secret, then send it as "Authorization: Bearer <token>" or "X-Admin-Token: <token>".',
    },
    401,
    cors
  );

  try {
    if (!slug) {
      if (method === 'GET') {
        if (!isAuthorized(request, env)) return unauthorized;
        return await listHandler(env);
      }
      if (method === 'POST') {
        if (!isAuthorized(request, env)) return unauthorized;
        return await createHandler(request, env);
      }
      return jsonResponse(
        { ok: false, error: 'Method not allowed. Use GET to list links or POST to create one.' },
        405,
        cors
      );
    }

    if (method === 'GET') {
      if (!isAuthorized(request, env)) return unauthorized;
      return await statsHandler(env, slug);
    }
    if (method === 'PUT' || method === 'PATCH') {
      if (!isAuthorized(request, env)) return unauthorized;
      return await editHandler(request, env, slug);
    }
    if (method === 'DELETE') {
      if (!isAuthorized(request, env)) return unauthorized;
      return await deleteHandler(env, slug);
    }
    return jsonResponse({ ok: false, error: 'Method not allowed.' }, 405, cors);
  } catch (err) {
    return jsonResponse(
      { ok: false, error: 'Internal error.', detail: String((err && err.message) || err) },
      500,
      cors
    );
  }
}

/* ── Redirect ──────────────────────────────────────────────────────────────── */

async function handleRedirect(request, env, ctx, slug) {
  let record = null;
  try {
    assertKv(env);
    record = await env.LINKS.get(keyFor(slug), 'json');
  } catch (err) {
    return htmlResponse(misconfiguredHtml(String((err && err.message) || err)), 500);
  }
  if (!record || !record.url || !isValidDestination(record.url)) {
    return htmlResponse(notFoundHtml(slug), 404);
  }
  if (ctx && typeof ctx.waitUntil === 'function') {
    ctx.waitUntil(incrementClicks(env, slug));
  }
  return new Response(null, {
    status: 302,
    headers: { Location: record.url, 'Cache-Control': 'no-store' },
  });
}

/* ── Router ────────────────────────────────────────────────────────────────── */

async function handleRequest(request, env, ctx) {
  const url = new URL(request.url);
  const rawPath = safeDecode(url.pathname);
  let path = rawPath;
  if (path.length > 1) {
    path = path.replace(/\/+$/, '') || '/';
  }
  const method = request.method;

  if (path === '/' || path === '/admin') {
    return htmlResponse(DASHBOARD_HTML);
  }
  if (path === '/favicon.ico') {
    return faviconResponse();
  }
  if (path === '/robots.txt') {
    return textResponse('User-agent: *\nDisallow: /api/\nAllow: /\n');
  }
  if (path === '/api/health') {
    return healthHandler(env, corsHeaders(env, request));
  }
  if (path.indexOf('/api/') === 0) {
    return handleApi(request, env, path);
  }

  if (method === 'GET' || method === 'HEAD') {
    const slug = path.slice(1);
    if (!slug) {
      return htmlResponse(DASHBOARD_HTML);
    }
    return handleRedirect(request, env, ctx, slug);
  }

  return jsonResponse({ ok: false, error: 'Method not allowed.' }, 405);
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await handleRequest(request, env, ctx);
    } catch (err) {
      return jsonResponse(
        { ok: false, error: 'Internal error.', detail: String((err && err.message) || err) },
        500
      );
    }
  },
};

// Exported for tests and tinkering; Cloudflare ignores extra exports.
export const _internal = {
  SLUG_MIN,
  SLUG_MAX,
  SLUG_RE,
  RESERVED_SLUGS,
  isValidSlug,
  isReservedSlug,
  isValidDestination,
  tokensEqual,
  randomSlug,
  escapeHtml,
};

/* ────────────────────────────────────────────────────────────────────────────
 *  Dashboard CSS (shared by the admin dashboard and the error pages)
 * ──────────────────────────────────────────────────────────────────────────── */

const DASH_CSS = `
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
:root {
  color-scheme: light;
  --bg: #f4f6fb;
  --accent-1: rgba(99, 102, 241, 0.10);
  --accent-2: rgba(139, 92, 246, 0.10);
  --card: #ffffff;
  --card-soft: #f8fafd;
  --text: #101828;
  --muted: #5b6577;
  --border: #e3e8f2;
  --border-strong: #cfd7e6;
  --primary: #4f46e5;
  --primary-2: #7c3aed;
  --primary-soft: #eceefe;
  --on-primary: #ffffff;
  --ok: #0a7d4f;
  --ok-soft: #e4f5ec;
  --danger: #d92d20;
  --danger-soft: #fdecec;
  --warn-text: #92400e;
  --warn-bg: #fef7e8;
  --warn-border: #f0d9a6;
  --shadow: 0 1px 2px rgba(16, 24, 40, 0.05), 0 10px 30px rgba(16, 24, 40, 0.07);
  --radius: 16px;
  --radius-sm: 10px;
  --font: ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif;
  --mono: ui-monospace, 'SF Mono', SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace;
}
[data-theme='dark'] {
  color-scheme: dark;
  --bg: #0a0e17;
  --accent-1: rgba(99, 102, 241, 0.17);
  --accent-2: rgba(139, 92, 246, 0.15);
  --card: #121826;
  --card-soft: #0e1420;
  --text: #e7eaf3;
  --muted: #98a2b8;
  --border: #232c40;
  --border-strong: #34405c;
  --primary: #6366f1;
  --primary-2: #8b5cf6;
  --primary-soft: #1d2140;
  --on-primary: #ffffff;
  --ok: #34d399;
  --ok-soft: rgba(52, 211, 153, 0.12);
  --danger: #f97066;
  --danger-soft: rgba(249, 112, 102, 0.12);
  --warn-text: #fbbf24;
  --warn-bg: rgba(251, 191, 36, 0.08);
  --warn-border: rgba(251, 191, 36, 0.35);
  --shadow: 0 1px 2px rgba(0, 0, 0, 0.4), 0 10px 30px rgba(0, 0, 0, 0.45);
}
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0;
  font-family: var(--font);
  color: var(--text);
  background:
    radial-gradient(720px 360px at 88% -8%, var(--accent-1), transparent 65%),
    radial-gradient(640px 340px at -6% 12%, var(--accent-2), transparent 62%),
    var(--bg);
  min-height: 100vh;
  -webkit-font-smoothing: antialiased;
}
.sr-only {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0;
}
:focus-visible { outline: 2px solid var(--primary); outline-offset: 2px; border-radius: 6px; }
a { color: var(--primary); }
code { font-family: var(--mono); font-size: 0.9em; background: var(--card-soft); border: 1px solid var(--border); border-radius: 6px; padding: 0.1em 0.35em; word-break: break-all; }
.topbar {
  position: sticky; top: 0; z-index: 20;
  display: flex; align-items: center; justify-content: space-between; gap: 0.75rem;
  padding: 0.7rem clamp(1rem, 3vw, 1.5rem);
  background: color-mix(in srgb, var(--bg) 82%, transparent);
  backdrop-filter: blur(10px); -webkit-backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--border);
}
.brand { display: flex; align-items: center; gap: 0.6rem; min-width: 0; }
.logo {
  display: inline-flex; align-items: center; justify-content: center;
  width: 30px; height: 30px; border-radius: 9px; flex-shrink: 0;
  background: linear-gradient(135deg, var(--primary), var(--primary-2)); color: #fff;
}
.logo svg { width: 16px; height: 16px; }
.brand-name { font-weight: 700; font-size: 1.02rem; letter-spacing: -0.01em; white-space: nowrap; }
.topbar-actions { display: flex; align-items: center; gap: 0.5rem; }
.page { max-width: 940px; margin: 0 auto; padding: 1.5rem clamp(1rem, 3vw, 1.5rem) 3rem; }
.page > section { margin-bottom: 1rem; }
.card {
  background: var(--card); border: 1px solid var(--border);
  border-radius: var(--radius); box-shadow: var(--shadow); padding: 1.25rem;
}
h1 { font-size: 1.5rem; letter-spacing: -0.02em; margin: 0 0 0.35rem; }
h2 { font-size: 1.12rem; letter-spacing: -0.01em; margin: 0 0 0.9rem; }
h3 { margin: 0; font-size: 1.05rem; letter-spacing: -0.01em; }
p { line-height: 1.55; }
.muted { color: var(--muted); }
.hint { color: var(--muted); font-size: 0.82rem; line-height: 1.45; margin: 0.4rem 0 0; }
.error { color: var(--danger); font-size: 0.88rem; font-weight: 600; margin: 0.6rem 0 0; }
.chip {
  display: inline-flex; align-items: center; gap: 0.3rem;
  padding: 0.16rem 0.55rem; border-radius: 999px;
  font-size: 0.74rem; font-weight: 600; line-height: 1.5;
  background: var(--primary-soft); color: var(--primary);
  border: 1px solid transparent; white-space: nowrap;
}
.chip.subtle { background: var(--card-soft); color: var(--muted); border-color: var(--border); }
.banner {
  display: flex; gap: 0.7rem; align-items: flex-start;
  padding: 0.85rem 1rem; border-radius: var(--radius-sm);
  border: 1px solid var(--warn-border); background: var(--warn-bg); color: var(--warn-text);
  font-size: 0.9rem; line-height: 1.5;
}
.banner svg { flex-shrink: 0; margin-top: 0.12rem; }
.banner strong { display: block; margin-bottom: 0.15rem; }
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 0.5rem;
  border: 1px solid transparent; border-radius: 999px;
  padding: 0.62rem 1.2rem; font: 600 0.92rem/1 var(--font); white-space: nowrap;
  cursor: pointer; text-decoration: none;
  transition: transform 0.15s ease, box-shadow 0.15s ease, background 0.15s ease, border-color 0.15s ease;
}
.btn.primary { background: linear-gradient(135deg, var(--primary), var(--primary-2)); color: var(--on-primary); box-shadow: 0 6px 18px rgba(79, 70, 229, 0.28); }
.btn.primary:hover { transform: translateY(-1px); box-shadow: 0 10px 24px rgba(79, 70, 229, 0.36); }
.btn.ghost { background: transparent; color: var(--text); border-color: var(--border-strong); }
.btn.ghost:hover { background: var(--card-soft); }
.btn.danger { background: var(--danger); color: #fff; }
.btn.small { padding: 0.42rem 0.85rem; font-size: 0.82rem; }
.btn:disabled { opacity: 0.55; cursor: not-allowed; transform: none; box-shadow: none; }
.icon-btn {
  display: inline-flex; align-items: center; justify-content: center;
  width: 34px; height: 34px; border-radius: 10px; flex-shrink: 0;
  border: 1px solid var(--border); background: var(--card); color: var(--muted); cursor: pointer;
  transition: color 0.15s ease, border-color 0.15s ease, background 0.15s ease;
}
.icon-btn:hover { color: var(--primary); border-color: var(--primary); background: var(--primary-soft); }
.icon-btn svg { width: 17px; height: 17px; }
input[type='text'], input[type='url'], input[type='search'], input[type='password'] {
  width: 100%; padding: 0.66rem 0.85rem;
  border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
  background: var(--card); color: var(--text);
  font: 400 0.95rem/1.4 var(--font);
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
input:focus { outline: none; border-color: var(--primary); box-shadow: 0 0 0 3px var(--primary-soft); }
label { display: block; font-size: 0.85rem; font-weight: 600; margin-bottom: 0.35rem; }
.field { margin-bottom: 0.95rem; }
.slug-row { display: flex; align-items: stretch; border-radius: var(--radius-sm); }
.slug-origin {
  display: inline-flex; align-items: center; padding: 0 0.6rem;
  background: var(--card-soft); border: 1px solid var(--border-strong); border-right: none;
  border-radius: var(--radius-sm) 0 0 var(--radius-sm);
  color: var(--muted); font: 400 0.85rem/1.4 var(--mono);
  max-width: 45%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.slug-row input { border-radius: 0 var(--radius-sm) var(--radius-sm) 0; }
.form-actions { display: flex; justify-content: flex-end; margin-top: 0.4rem; }
.stats-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 0.8rem; }
.stat { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-sm); padding: 0.85rem 1rem; }
.stat b { display: block; font-size: 1.35rem; letter-spacing: -0.02em; }
.stat span { color: var(--muted); font-size: 0.8rem; }
.list-head { display: flex; align-items: center; justify-content: space-between; gap: 0.9rem; flex-wrap: wrap; margin-bottom: 0.9rem; }
.list-head h2 { margin: 0; display: flex; align-items: center; gap: 0.5rem; }
.search-box { min-width: 200px; flex: 1 1 220px; max-width: 320px; }
.link-list { display: flex; flex-direction: column; gap: 0.7rem; }
.link-row {
  display: flex; gap: 0.9rem; align-items: flex-start; justify-content: space-between;
  padding: 0.95rem 1.05rem; border: 1px solid var(--border);
  border-radius: var(--radius-sm); background: var(--card);
  min-width: 0; max-width: 100%;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.link-row:hover { border-color: var(--border-strong); box-shadow: var(--shadow); }
.link-main { min-width: 0; display: flex; flex-direction: column; gap: 0.3rem; flex: 1 1 auto; }
.short-url { font: 700 1rem/1.3 var(--mono); color: var(--primary); text-decoration: none; word-break: break-all; }
.short-url:hover { text-decoration: underline; }
.dest-url {
  color: var(--muted); font-size: 0.85rem; text-decoration: none;
  min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.dest-url:hover { color: var(--text); text-decoration: underline; }
.link-meta { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-top: 0.3rem; min-width: 0; max-width: 100%; }
.link-actions { display: flex; gap: 0.45rem; flex-shrink: 0; }
.empty { color: var(--muted); text-align: center; padding: 1.6rem 0.5rem; margin: 0; }
.auth-card { max-width: 460px; margin: 2.2rem auto 0; }
.auth-card form { margin-top: 1rem; }
.auth-card .btn { width: 100%; margin-top: 0.4rem; }
.toast {
  position: fixed; left: 50%; bottom: 1.4rem; transform: translate(-50%, 16px);
  background: var(--text); color: var(--bg);
  padding: 0.62rem 1.1rem; border-radius: 999px;
  font-size: 0.88rem; font-weight: 600; max-width: min(92vw, 480px); text-align: center;
  opacity: 0; pointer-events: none; z-index: 60;
  transition: opacity 0.22s ease, transform 0.22s ease;
}
.toast.show { opacity: 1; transform: translate(-50%, 0); }
.toast.error { background: var(--danger); color: #fff; }
.modal-overlay {
  position: fixed; inset: 0; z-index: 50;
  background: rgba(8, 12, 22, 0.55); backdrop-filter: blur(3px); -webkit-backdrop-filter: blur(3px);
  display: flex; align-items: center; justify-content: center; padding: 1rem;
}
.modal {
  background: var(--card); border: 1px solid var(--border);
  border-radius: var(--radius); box-shadow: var(--shadow);
  width: min(440px, 100%); max-height: 90vh; overflow: auto;
}
.modal-head { display: flex; align-items: center; justify-content: space-between; gap: 0.8rem; padding: 1rem 1.15rem 0.35rem; }
.modal-body { padding: 0.45rem 1.15rem 1rem; font-size: 0.94rem; line-height: 1.55; }
.modal-foot { display: flex; justify-content: flex-end; gap: 0.6rem; padding: 0 1.15rem 1.15rem; }
.modal-body input { margin-top: 0.15rem; }
.qr-wrap { display: flex; flex-direction: column; align-items: center; gap: 0.7rem; padding: 0.5rem 0 0.2rem; }
.qr-wrap canvas { background: #fff; border: 1px solid var(--border); border-radius: 12px; padding: 10px; max-width: 100%; }
.nf-card { max-width: 480px; margin: 8vh auto 0; text-align: center; }
.nf-code { font: 800 3rem/1 var(--mono); margin: 0.4rem 0 0.6rem; background: linear-gradient(135deg, var(--primary), var(--primary-2)); -webkit-background-clip: text; background-clip: text; color: transparent; }
.nf-actions { display: flex; justify-content: center; gap: 0.6rem; margin-top: 1.2rem; }
.dashboard-foot { text-align: center; color: var(--muted); font-size: 0.82rem; padding-top: 1rem; }
.dashboard-foot a { color: var(--muted); }
@media (max-width: 640px) {
  .page { padding-top: 1.1rem; }
  .card { padding: 1rem; }
  .topbar .chip.subtle { display: none; }
  .link-row { flex-direction: column; align-items: stretch; }
  .link-actions { width: 100%; justify-content: flex-end; margin-top: 0.55rem; padding-top: 0.65rem; border-top: 1px dashed var(--border); }
  .list-head { flex-direction: column; align-items: stretch; }
  .search-box { max-width: none; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { transition: none !important; animation: none !important; }
}
`;

/* ────────────────────────────────────────────────────────────────────────────
 *  Dashboard HTML (served at / and /admin).
 *  All dynamic values are rendered with textContent / element properties on
 *  the client — never string interpolation — so user data cannot inject HTML.
 * ──────────────────────────────────────────────────────────────────────────── */

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>link-shortener · dashboard</title>
<link rel="icon" href="/favicon.ico" type="image/svg+xml">
<script>
try {
  var t = localStorage.getItem('link-shortener.theme');
  if (!t) { t = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'; }
  document.documentElement.setAttribute('data-theme', t);
} catch (e) {}
</script>
<style>${DASH_CSS}</style>
</head>
<body>
<header class="topbar">
  <div class="brand">
    <span class="logo" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"></path><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"></path></svg></span>
    <span class="brand-name">link-shortener</span>
    <span class="chip subtle">dashboard</span>
  </div>
  <div class="topbar-actions">
    <button id="signout-btn" class="btn ghost small" type="button" hidden>Sign out</button>
    <button id="theme-toggle" class="icon-btn" type="button" aria-label="Toggle dark or light theme"></button>
  </div>
</header>

<main class="page">
  <section id="auth-screen" class="card auth-card" hidden>
    <h1>Admin dashboard</h1>
    <p class="muted">Enter the admin token you set as the <code>ADMIN_TOKEN</code> secret. If you deployed without one, leave the field empty and press Unlock.</p>
    <form id="token-form">
      <div class="field">
        <label for="token-input">Admin token</label>
        <input id="token-input" type="password" autocomplete="current-password" spellcheck="false" placeholder="ADMIN_TOKEN value">
      </div>
      <button class="btn primary" type="submit">Unlock dashboard</button>
    </form>
    <p class="hint">The token stays in this browser (localStorage) until you sign out. Use a long random value and only on devices you trust.</p>
    <p id="auth-error" class="error" role="alert" hidden></p>
  </section>

  <section id="app" hidden>
    <div id="auth-open-warning" class="banner" hidden>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"></path><path d="M12 9v4M12 17h.01"></path></svg>
      <div>
        <strong>No ADMIN_TOKEN is set on this worker</strong>
        <span>Anyone can create, edit, list or delete your links. Set it as a secret with <code>npx wrangler secret put ADMIN_TOKEN</code>, or in the Cloudflare dashboard under Settings → Variables → Secrets.</span>
      </div>
    </div>

    <div class="stats-row">
      <div class="stat"><b id="stat-links">0</b><span>short links</span></div>
      <div class="stat"><b id="stat-clicks">0</b><span>tracked clicks (approximate)</span></div>
    </div>

    <section class="card">
      <h2>Create a short link</h2>
      <form id="create-form">
        <div class="field">
          <label for="dest-input">Destination URL</label>
          <input id="dest-input" name="url" type="url" inputmode="url" placeholder="https://example.com/very/long/path" autocomplete="off" spellcheck="false" required>
        </div>
        <div class="field">
          <label for="slug-input">Custom back-half <span class="muted">(optional)</span></label>
          <div class="slug-row">
            <span class="slug-origin" id="slug-origin">/</span>
            <input id="slug-input" name="slug" type="text" placeholder="my-link" maxlength="50" autocomplete="off" spellcheck="false">
          </div>
          <p class="hint">3-50 characters: a-z, A-Z, 0-9, "-" and "_". Left empty, a random one is generated.</p>
        </div>
        <div class="form-actions">
          <button id="create-btn" class="btn primary" type="submit">Shorten link</button>
        </div>
      </form>
    </section>

    <section class="card">
      <div class="list-head">
        <h2>Your links <span id="link-count" class="chip subtle">0</span></h2>
        <div class="search-box">
          <label class="sr-only" for="search-input">Search links</label>
          <input id="search-input" type="search" placeholder="Search by slug or URL" autocomplete="off">
        </div>
      </div>
      <div id="link-list" class="link-list" aria-live="polite"></div>
      <p id="empty-state" class="empty" hidden></p>
    </section>

    <p class="dashboard-foot">Self-hosted <a href="https://github.com/ViraBuilds/link-shortener" target="_blank" rel="noopener noreferrer">link-shortener</a> · MIT · runs on Cloudflare Workers + KV</p>
  </section>
</main>

<div id="toast" class="toast" role="status" aria-live="polite"></div>
<div id="modal-root"></div>
<script>
(function () {
  'use strict';

  var TOKEN_KEY = 'link-shortener.adminToken';
  var THEME_KEY = 'link-shortener.theme';

  var state = { links: [], loaded: false };

  var els = {};
  var ids = ['auth-screen', 'token-form', 'token-input', 'auth-error', 'app', 'auth-open-warning',
    'create-form', 'dest-input', 'slug-input', 'slug-origin', 'create-btn', 'search-input',
    'link-count', 'link-list', 'empty-state', 'toast', 'modal-root', 'theme-toggle', 'signout-btn',
    'stat-links', 'stat-clicks'];
  for (var i = 0; i < ids.length; i++) {
    els[ids[i]] = document.getElementById(ids[i]);
  }

  var token = '';
  try { token = localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { token = ''; }

  var SLUG_RE = /^[A-Za-z0-9_-]{3,50}$/;

  var ICONS = {
    copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>',
    qr: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1"></rect><rect x="14" y="3" width="7" height="7" rx="1"></rect><rect x="3" y="14" width="7" height="7" rx="1"></rect><path d="M14 14h3v3h-3z"></path><path d="M14 21v-3h3"></path><path d="M21 14h-3"></path><path d="M21 18v3h-3"></path></svg>',
    edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.83 2.83 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5Z"></path></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"></path><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"></path><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"></path></svg>',
    moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"></path></svg>',
    sun: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"></path></svg>'
  };

  function storeToken(t) {
    try {
      if (t) { localStorage.setItem(TOKEN_KEY, t); } else { localStorage.removeItem(TOKEN_KEY); }
    } catch (e) {}
  }

  function authHeaders(extra) {
    var h = extra || {};
    if (token) { h['X-Admin-Token'] = token; }
    return h;
  }

  function api(path, options) {
    options = options || {};
    var init = { method: options.method || 'GET', headers: authHeaders({ 'Content-Type': 'application/json' }) };
    if (options.body !== undefined) { init.body = JSON.stringify(options.body); }
    return fetch(path, init).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        if (text) { try { data = JSON.parse(text); } catch (e) { data = null; } }
        if (!res.ok) {
          var message = (data && data.error) ? data.error : ('Request failed with status ' + res.status);
          var err = new Error(message);
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }

  function validDestination(u) {
    if (!u || u.length > 2048) { return false; }
    try {
      var parsed = new URL(u);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (e) { return false; }
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) { node.className = className; }
    if (text !== undefined && text !== null) { node.textContent = text; }
    return node;
  }

  function iconButton(name, label, handler) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'icon-btn';
    btn.setAttribute('aria-label', label);
    btn.title = label;
    btn.innerHTML = ICONS[name]; // developer-controlled constant markup only
    btn.addEventListener('click', handler);
    return btn;
  }

  function shortUrlFor(slug) { return location.origin + '/' + slug; }

  function formatDate(iso) {
    if (!iso) { return 'never'; }
    var d = new Date(iso);
    if (isNaN(d.getTime())) { return 'unknown'; }
    return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  var toastTimer = null;
  function toast(message, kind) {
    els.toast.textContent = message;
    els.toast.className = 'toast show' + (kind === 'error' ? ' error' : '');
    if (toastTimer) { clearTimeout(toastTimer); }
    toastTimer = setTimeout(function () { els.toast.className = 'toast'; }, 2800);
  }

  function showApp() {
    els['auth-screen'].hidden = true;
    els.app.hidden = false;
    els['signout-btn'].hidden = !token;
    updateStats();
  }

  function showAuthScreen(message) {
    els.app.hidden = true;
    els['auth-screen'].hidden = false;
    els['signout-btn'].hidden = true;
    if (message) {
      els['auth-error'].textContent = message;
      els['auth-error'].hidden = false;
    } else {
      els['auth-error'].hidden = true;
    }
    els['token-input'].value = token;
    setTimeout(function () { els['token-input'].focus(); }, 30);
  }

  function handleApiError(err) {
    if (err && err.status === 401) {
      showAuthScreen(err.message || 'Unauthorized.');
    } else {
      toast((err && err.message) || 'Something went wrong.', 'error');
    }
  }

  function refresh() {
    return api('/api/links').then(function (data) {
      state.links = (data && data.links) ? data.links : [];
      state.loaded = true;
      render();
      showApp();
      return true;
    }).catch(function (err) {
      if (err && err.status === 401) {
        showAuthScreen(err.message);
      } else {
        toast((err && err.message) || 'Could not load links.', 'error');
      }
      return false;
    });
  }

  function checkHealth() {
    api('/api/health').then(function (h) {
      if (h && h.auth === 'open') { els['auth-open-warning'].hidden = false; }
    }).catch(function () {});
  }

  function updateStats() {
    var total = 0;
    for (var i = 0; i < state.links.length; i++) { total += state.links[i].clicks || 0; }
    els['stat-links'].textContent = String(state.links.length);
    els['stat-clicks'].textContent = String(total);
  }

  function render() {
    var query = els['search-input'].value.trim().toLowerCase();
    var visible = state.links.filter(function (link) {
      if (!query) { return true; }
      return (link.slug || '').toLowerCase().indexOf(query) !== -1 ||
        (link.url || '').toLowerCase().indexOf(query) !== -1;
    });
    els['link-count'].textContent = String(state.links.length);
    els['empty-state'].hidden = visible.length !== 0;
    els['empty-state'].textContent = state.links.length
      ? 'No links match your search.'
      : 'No links yet. Create your first short link above.';
    els['link-list'].textContent = '';
    visible.forEach(function (link) { els['link-list'].appendChild(buildRow(link)); });
    updateStats();
  }

  function buildRow(link) {
    var row = el('article', 'link-row');
    row.setAttribute('data-slug', link.slug);

    var main = el('div', 'link-main');

    var short = document.createElement('a');
    short.className = 'short-url';
    short.href = '/' + link.slug;
    short.textContent = '/' + link.slug;
    short.target = '_blank';
    short.rel = 'noopener noreferrer';
    main.appendChild(short);

    var dest = document.createElement('a');
    dest.className = 'dest-url';
    dest.href = link.url;
    dest.textContent = link.url;
    dest.target = '_blank';
    dest.rel = 'noopener noreferrer';
    dest.title = link.url;
    main.appendChild(dest);

    var meta = el('div', 'link-meta');
    var clicksChip = el('span', 'chip', (link.clicks || 0) + ' clicks');
    clicksChip.title = 'Approximate: Cloudflare KV is eventually consistent, so counts can lag and rare concurrent clicks may not be counted.';
    meta.appendChild(clicksChip);
    meta.appendChild(el('span', 'chip subtle', 'created ' + formatDate(link.createdAt)));
    if (link.lastClick) {
      meta.appendChild(el('span', 'chip subtle', 'last click ' + formatDate(link.lastClick)));
    }
    main.appendChild(meta);
    row.appendChild(main);

    var actions = el('div', 'link-actions');
    actions.appendChild(iconButton('copy', 'Copy short URL for /' + link.slug, function () {
      copyText(shortUrlFor(link.slug));
    }));
    actions.appendChild(iconButton('qr', 'Show QR code for /' + link.slug, function () {
      openQrModal(link);
    }));
    actions.appendChild(iconButton('edit', 'Edit destination of /' + link.slug, function () {
      openEditModal(link);
    }));
    actions.appendChild(iconButton('trash', 'Delete /' + link.slug, function () {
      openDeleteModal(link);
    }));
    row.appendChild(actions);
    return row;
  }

  /* ── modals ─────────────────────────────────────────────────────────────── */

  function escListener(e) {
    if (e.key === 'Escape') { closeModal(); }
  }

  function closeModal() {
    var overlay = document.getElementById('active-modal-overlay');
    if (overlay) { overlay.remove(); }
    document.removeEventListener('keydown', escListener);
  }

  function openModal(title, ariaLabel, build) {
    closeModal();
    var overlay = el('div', 'modal-overlay');
    overlay.id = 'active-modal-overlay';
    var dialog = el('div', 'modal');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', ariaLabel || 'Dialog');

    var head = el('div', 'modal-head');
    head.appendChild(el('h3', '', title));
    var closeBtn = el('button', 'icon-btn');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close dialog');
    closeBtn.innerHTML = ICONS.close;
    closeBtn.addEventListener('click', closeModal);
    head.appendChild(closeBtn);
    dialog.appendChild(head);

    var body = el('div', 'modal-body');
    dialog.appendChild(body);
    var foot = el('div', 'modal-foot');
    dialog.appendChild(foot);

    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) { closeModal(); }
    });
    document.addEventListener('keydown', escListener);
    overlay.appendChild(dialog);
    els['modal-root'].appendChild(overlay);
    build(body, foot);
    var focusTarget = dialog.querySelector('input, textarea, .btn');
    if (focusTarget) { focusTarget.focus(); }
  }

        /*__QR_LIB_START__*/
  /* ── Self-contained QR code generator ────────────────────────────────────
     Byte mode, versions 1-10, ECC level M (falls back to L for long URLs).
     No external scripts and no CDN: the dashboard works fully offline.
     Algorithm follows ISO/IEC 18004, with reference to Project Nayuki's
     MIT-licensed QR Code generator library and Kazuhiko Arase's MIT-licensed
     qrcode-generator. "QR Code" is a registered trademark of
     DENSO WAVE INCORPORATED. */
  var QRDraw = (function () {
    'use strict';

    var VERSION_MAX = 10;
    var ECL = { L: 0, M: 1 };

    /* ECC codewords per block, rows L and M, versions 1..10. */
    var ECC_PER_BLOCK = [
      [7, 10, 15, 20, 26, 18, 20, 24, 30, 18],
      [10, 16, 26, 18, 24, 16, 18, 22, 22, 26]
    ];
    /* Number of Reed-Solomon blocks, rows L and M, versions 1..10. */
    var NUM_BLOCKS = [
      [1, 1, 1, 1, 1, 2, 2, 2, 2, 4],
      [1, 1, 1, 2, 2, 4, 4, 4, 5, 5]
    ];
    /* Alignment pattern centres (ascending, incl. 6), versions 2..10. */
    var ALIGN_POS = [
      [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
      [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]
    ];

    /* ── Reed-Solomon over GF(256), primitive polynomial 0x11D ───────────── */
    var EXP = new Array(256);
    var LOG = new Array(256);
    (function () {
      var x = 1;
      for (var i = 0; i < 255; i++) {
        EXP[i] = x;
        LOG[x] = i;
        x <<= 1;
        if (x & 0x100) { x ^= 0x11D; }
      }
    }());

    function gmul(a, b) {
      return (a === 0 || b === 0) ? 0 : EXP[(LOG[a] + LOG[b]) % 255];
    }

    /* Generator-polynomial coefficients for a given number of ECC symbols. */
    function rsGenPoly(degree) {
      var g = [1];
      for (var i = 0; i < degree; i++) {
        var next = [];
        for (var z = 0; z <= g.length; z++) { next.push(0); }
        for (var j = 0; j < g.length; j++) {
          next[j] ^= g[j];                        /* multiply by x        */
          next[j + 1] ^= gmul(g[j], EXP[i]);      /* multiply by a^i      */
        }
        g = next;
      }
      return g;
    }

    /* RS remainder (the ECC codewords) for one block of data bytes. */
    function rsRemainder(data, degree) {
      var gen = rsGenPoly(degree);
      var res = [];
      for (var i = 0; i < degree; i++) { res.push(0); }
      for (var d = 0; d < data.length; d++) {
        var factor = data[d] ^ res.shift();
        res.push(0);
        for (var j = 0; j < degree; j++) { res[j] ^= gmul(gen[j + 1], factor); }
      }
      return res;
    }

    /* ── Version capacities (computed from structure, no giant tables) ───── */
    function numRawDataModules(ver) {
      var result = (16 * ver + 128) * ver + 64;
      if (ver >= 2) {
        var numAlign = Math.floor(ver / 7) + 2;
        result -= (25 * numAlign - 10) * numAlign - 55;
        if (ver >= 7) { result -= 36; }
      }
      return result;
    }

    function numDataCodewords(ver, ecl) {
      return Math.floor(numRawDataModules(ver) / 8) -
        ECC_PER_BLOCK[ecl][ver - 1] * NUM_BLOCKS[ecl][ver - 1];
    }

    function utf8Bytes(str) {
      var escaped = encodeURIComponent(str).replace(/%[0-9A-Fa-f]{2}/g, function (h) {
        return String.fromCharCode(parseInt(h.substring(1), 16));
      });
      var out = [];
      for (var i = 0; i < escaped.length; i++) { out.push(escaped.charCodeAt(i) & 0xFF); }
      return out;
    }

    function bit(val, pos) {
      return ((val >>> pos) & 1) !== 0;
    }

    /* ── Encode: text → module matrix (or null when too large) ───────────── */
    function encode(text) {
      if (typeof text !== 'string') { text = String(text == null ? '' : text); }
      var bytes = utf8Bytes(text);
      var levels = [ECL.M, ECL.L];
      var chosen = null;
      for (var li = 0; li < levels.length && !chosen; li++) {
        for (var v = 1; v <= VERSION_MAX; v++) {
          var overhead = 4 + (v <= 9 ? 8 : 16); /* mode indicator + count */
          if (overhead + bytes.length * 8 <= numDataCodewords(v, levels[li]) * 8) {
            chosen = { version: v, ecl: levels[li] };
            break;
          }
        }
      }
      if (!chosen) { return null; }

      /* Data bit stream: mode, count, payload, terminator, pads. */
      var bits = [];
      function appendBits(val, len) {
        for (var i = len - 1; i >= 0; i--) { bits.push(bit(val, i) ? 1 : 0); }
      }
      appendBits(0x4, 4); /* byte mode */
      appendBits(bytes.length, chosen.version <= 9 ? 8 : 16);
      for (var b = 0; b < bytes.length; b++) { appendBits(bytes[b], 8); }
      var dataCw = numDataCodewords(chosen.version, chosen.ecl);
      appendBits(0, Math.min(4, dataCw * 8 - bits.length)); /* terminator */
      while (bits.length % 8 !== 0) { bits.push(0); }
      var padByte = 0xEC;
      while (bits.length < dataCw * 8) {
        appendBits(padByte, 8);
        padByte = padByte === 0xEC ? 0x11 : 0xEC;
      }

      /* Split into blocks, add RS error correction, interleave. */
      var numBlocks = NUM_BLOCKS[chosen.ecl][chosen.version - 1];
      var eccLen = ECC_PER_BLOCK[chosen.ecl][chosen.version - 1];
      var rawCw = Math.floor(numRawDataModules(chosen.version) / 8);
      var shortBlocks = numBlocks - (rawCw % numBlocks);
      var blockLen = Math.floor(rawCw / numBlocks);
      var pos = 0;
      var blocks = [];
      for (var bi = 0; bi < numBlocks; bi++) {
        var dataLen = blockLen - eccLen + (bi < shortBlocks ? 0 : 1);
        var data = [];
        for (var d2 = 0; d2 < dataLen; d2++) {
          var val = 0;
          for (var k = 0; k < 8; k++) { val = (val << 1) | bits[pos++]; }
          data.push(val);
        }
        blocks.push({ data: data, ecc: rsRemainder(data, eccLen) });
      }
      var codewords = [];
      var maxData = blockLen - eccLen + 1;
      for (var i2 = 0; i2 < maxData; i2++) {
        for (var b2 = 0; b2 < numBlocks; b2++) {
          if (i2 < blocks[b2].data.length) { codewords.push(blocks[b2].data[i2]); }
        }
      }
      for (var e3 = 0; e3 < eccLen; e3++) { /* ECC is interleaved column-wise too */
        for (var b4 = 0; b4 < numBlocks; b4++) { codewords.push(blocks[b4].ecc[e3]); }
      }

      /* ── Module matrix ─────────────────────────────────────────────────── */
      var size = chosen.version * 4 + 17;
      var modules = [];
      var isFunc = [];
      for (var r = 0; r < size; r++) { modules.push([]); isFunc.push([]); }
      function setFn(x, y, dark) { modules[y][x] = dark; isFunc[y][x] = true; }

      var i3;
      for (i3 = 0; i3 < size; i3++) { /* timing patterns */
        setFn(6, i3, i3 % 2 === 0);
        setFn(i3, 6, i3 % 2 === 0);
      }
      function drawFinder(cx, cy) {
        for (var dy = -4; dy <= 4; dy++) {
          for (var dx = -4; dx <= 4; dx++) {
            var dist = Math.max(Math.abs(dx), Math.abs(dy));
            var x = cx + dx;
            var y = cy + dy;
            if (x >= 0 && x < size && y >= 0 && y < size) {
              setFn(x, y, dist !== 2 && dist !== 4);
            }
          }
        }
      }
      drawFinder(3, 3);
      drawFinder(size - 4, 3);
      drawFinder(3, size - 4);
      function drawAlign(cx, cy) {
        for (var dy = -2; dy <= 2; dy++) {
          for (var dx = -2; dx <= 2; dx++) {
            setFn(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
          }
        }
      }
      if (chosen.version >= 2) {
        var centers = ALIGN_POS[chosen.version - 2];
        var last = centers.length - 1;
        for (var ai = 0; ai <= last; ai++) {
          for (var aj = 0; aj <= last; aj++) {
            if (!((ai === 0 && aj === 0) || (ai === 0 && aj === last) || (ai === last && aj === 0))) {
              drawAlign(centers[ai], centers[aj]);
            }
          }
        }
      }

      /* Format information (BCH(15,5)); format bits: L=01, M=00. */
      function drawFormatBits(mask) {
        var data = ((chosen.ecl === ECL.L ? 1 : 0) << 3) | mask;
        var rem = data;
        for (var i = 0; i < 10; i++) { rem = (rem << 1) ^ ((rem >>> 9) * 0x537); }
        var bits15 = ((data << 10) | rem) ^ 0x5412;
        var i4;
        for (i4 = 0; i4 <= 5; i4++) { setFn(8, i4, bit(bits15, i4)); }
        setFn(8, 7, bit(bits15, 6));
        setFn(8, 8, bit(bits15, 7));
        setFn(7, 8, bit(bits15, 8));
        for (i4 = 9; i4 < 15; i4++) { setFn(14 - i4, 8, bit(bits15, i4)); }
        for (i4 = 0; i4 < 8; i4++) { setFn(size - 1 - i4, 8, bit(bits15, i4)); }
        for (i4 = 8; i4 < 15; i4++) { setFn(8, size - 15 + i4, bit(bits15, i4)); }
        setFn(8, size - 8, true); /* the always-dark module */
      }
      drawFormatBits(0); /* reserve format cells before data placement */

      /* Version information (versions 7+). */
      if (chosen.version >= 7) {
        var remV = chosen.version;
        for (var vi = 0; vi < 12; vi++) { remV = (remV << 1) ^ ((remV >>> 11) * 0x1F25); }
        var bits18 = (chosen.version << 12) | remV;
        for (var vi2 = 0; vi2 < 18; vi2++) {
          var vb = bit(bits18, vi2);
          var a = size - 11 + vi2 % 3;
          var bc = Math.floor(vi2 / 3);
          setFn(a, bc, vb);
          setFn(bc, a, vb);
        }
      }

      /* Codeword bits into non-function modules (zigzag, bottom-right up). */
      var totalBits = codewords.length * 8;
      var bitIdx = 0;
      for (var right = size - 1; right >= 1; right -= 2) {
        if (right === 6) { right = 5; }
        for (var vert = 0; vert < size; vert++) {
          for (var jj = 0; jj < 2; jj++) {
            var x = right - jj;
            var upward = ((right + 1) & 2) === 0;
            var y = upward ? size - 1 - vert : vert;
            if (!isFunc[y][x]) {
              modules[y][x] = bitIdx < totalBits
                ? bit(codewords[bitIdx >>> 3], 7 - (bitIdx & 7))
                : false; /* remainder bits stay light */
              if (bitIdx < totalBits) { bitIdx += 1; }
            }
          }
        }
      }

      /* ── Mask selection: try all 8, keep the lowest penalty ────────────── */
      function applyMask(mask) {
        for (var y = 0; y < size; y++) {
          for (var x = 0; x < size; x++) {
            if (!isFunc[y][x]) {
              var dark;
              if (mask === 0) { dark = (x + y) % 2 === 0; }
              else if (mask === 1) { dark = y % 2 === 0; }
              else if (mask === 2) { dark = x % 3 === 0; }
              else if (mask === 3) { dark = (x + y) % 3 === 0; }
              else if (mask === 4) { dark = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; }
              else if (mask === 5) { dark = (x * y) % 2 + (x * y) % 3 === 0; }
              else if (mask === 6) { dark = ((x * y) % 2 + (x * y) % 3) % 2 === 0; }
              else { dark = ((x + y) % 2 + (x * y) % 3) % 2 === 0; }
              modules[y][x] = modules[y][x] !== dark;
            }
          }
        }
      }

      /* Spec rule N3: finder-like 1:1:3:1:1 patterns with light margins. */
      function n3Line(getCell) {
        var score = 0;
        var runColor = false;
        var runLen = 0;
        var history = [0, 0, 0, 0, 0, 0, 0];
        function addHistory(len) {
          if (history[0] === 0) { len += size; }
          history.pop();
          history.unshift(len);
        }
        function countPatterns() {
          var n = history[1];
          var core = n > 0 && history[2] === n && history[3] === n * 3 &&
            history[4] === n && history[5] === n;
          return (core && history[0] >= n * 4 && history[6] >= n ? 1 : 0) +
            (core && history[6] >= n * 4 && history[0] >= n ? 1 : 0);
        }
        for (var idx = 0; idx < size; idx++) {
          var cell = getCell(idx);
          if (cell === runColor) {
            runLen += 1;
          } else {
            addHistory(runLen);
            if (!runColor) { score += countPatterns() * 40; }
            runColor = cell;
            runLen = 1;
          }
        }
        if (runColor) { addHistory(runLen); runLen = 0; }
        runLen += size;
        addHistory(runLen);
        score += countPatterns() * 40;
        return score;
      }

      function penaltyScore() {
        var result = 0;
        var x, y;
        for (y = 0; y < size; y++) { /* N1: long same-color runs per row */
          var rc = modules[y][0];
          var rl = 1;
          for (x = 1; x < size; x++) {
            if (modules[y][x] === rc) {
              rl += 1;
              if (rl === 5) { result += 3; } else if (rl > 5) { result += 1; }
            } else { rc = modules[y][x]; rl = 1; }
          }
        }
        for (x = 0; x < size; x++) { /* N1: long same-color runs per column */
          var cc = modules[0][x];
          var cl = 1;
          for (y = 1; y < size; y++) {
            if (modules[y][x] === cc) {
              cl += 1;
              if (cl === 5) { result += 3; } else if (cl > 5) { result += 1; }
            } else { cc = modules[y][x]; cl = 1; }
          }
        }
        for (y = 0; y < size; y++) { /* N3 per row */
          result += n3Line(function (idx) { return modules[y][idx]; });
        }
        for (x = 0; x < size; x++) { /* N3 per column */
          result += n3Line(function (idx) { return modules[idx][x]; });
        }
        for (y = 0; y < size - 1; y++) { /* N2: 2x2 same-color blocks */
          for (x = 0; x < size - 1; x++) {
            var c = modules[y][x];
            if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) {
              result += 3;
            }
          }
        }
        var dark = 0; /* N4: balance of dark/light */
        for (y = 0; y < size; y++) {
          for (x = 0; x < size; x++) { if (modules[y][x]) { dark += 1; } }
        }
        var total = size * size;
        var k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
        result += k * 10;
        return result;
      }

      function snapshot() {
        var copy = [];
        for (var y = 0; y < size; y++) { copy.push(modules[y].slice()); }
        return copy;
      }

      var bestMask = 0;
      var bestPenalty = Infinity;
      var bestMatrix = null;
      for (var m = 0; m < 8; m++) {
        applyMask(m);
        drawFormatBits(m);
        var p = penaltyScore();
        if (p < bestPenalty) {
          bestPenalty = p;
          bestMask = m;
          bestMatrix = snapshot();
        }
        applyMask(m); /* XOR twice restores the unmasked data */
      }

      return { size: size, modules: bestMatrix, version: chosen.version, mask: bestMask };
    }

    /* ── Render a matrix onto a <canvas> (white background, black modules) ── */
    function drawCanvas(canvas, text, opts) {
      if (!canvas || typeof canvas.getContext !== 'function') { return false; }
      var qr = encode(text);
      if (!qr) { return false; }
      var settings = opts || {};
      var scale = settings.scale || 8;
      var quiet = settings.quiet === undefined ? 4 : settings.quiet;
      var count = qr.size + quiet * 2;
      canvas.width = count * scale;
      canvas.height = count * scale;
      var ctx = canvas.getContext('2d');
      if (!ctx) { return false; }
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#000000';
      for (var y = 0; y < qr.size; y++) {
        for (var x = 0; x < qr.size; x++) {
          if (qr.modules[y][x]) {
            ctx.fillRect((quiet + x) * scale, (quiet + y) * scale, scale, scale);
          }
        }
      }
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', 'QR code encoding ' + text);
      return true;
    }

    return {
      encode: encode,
      drawCanvas: drawCanvas,
      _internal: {
        numRawDataModules: numRawDataModules,
        numDataCodewords: numDataCodewords,
        ECC_PER_BLOCK: ECC_PER_BLOCK,
        NUM_BLOCKS: NUM_BLOCKS,
        ALIGN_POS: ALIGN_POS,
        utf8Bytes: utf8Bytes
      }
    };
  }());
  /*__QR_LIB_END__*/

  function openQrModal(link) {
    var url = shortUrlFor(link.slug);
    openModal('QR code for /' + link.slug, 'QR code for ' + link.slug, function (body) {
      var wrap = el('div', 'qr-wrap');
      var canvas = document.createElement('canvas');
      wrap.appendChild(canvas);
      var caption = el('p', 'hint', url);
      wrap.appendChild(caption);
      body.appendChild(wrap);
      if (!QRDraw.drawCanvas(canvas, url)) {
        wrap.textContent = 'This URL is too long to encode as a QR code. Short URL: ' + url;
      }
      body.appendChild(el('p', 'hint', 'Right-click the code and choose "Save image as" to download it.'));
    });
  }

  function openEditModal(link) {
    openModal('Edit /' + link.slug, 'Edit destination of ' + link.slug, function (body, foot) {
      var label = el('label', '', 'New destination URL');
      label.setAttribute('for', 'edit-input');
      var input = document.createElement('input');
      input.id = 'edit-input';
      input.type = 'url';
      input.value = link.url;
      input.autocomplete = 'off';
      input.spellcheck = false;
      var err = el('p', 'error');
      err.hidden = true;
      body.appendChild(label);
      body.appendChild(input);
      body.appendChild(err);

      var cancel = el('button', 'btn ghost', 'Cancel');
      cancel.type = 'button';
      cancel.addEventListener('click', closeModal);

      var save = el('button', 'btn primary', 'Save changes');
      save.type = 'button';
      save.addEventListener('click', function () {
        var url = input.value.trim();
        if (!validDestination(url)) {
          err.textContent = 'Enter a valid http:// or https:// URL.';
          err.hidden = false;
          return;
        }
        save.disabled = true;
        api('/api/links/' + encodeURIComponent(link.slug), { method: 'PUT', body: { url: url } })
          .then(function (data) {
            if (data && data.link) {
              state.links = state.links.map(function (l) {
                return l.slug === data.link.slug ? data.link : l;
              });
              render();
            }
            closeModal();
            toast('Destination updated for /' + link.slug + '.');
          })
          .catch(handleApiError)
          .finally(function () { save.disabled = false; });
      });
      foot.appendChild(cancel);
      foot.appendChild(save);
    });
  }

  function openDeleteModal(link) {
    openModal('Delete /' + link.slug + '?', 'Delete link ' + link.slug, function (body, foot) {
      body.appendChild(el('p', '', 'This permanently removes the short link. Anyone opening it afterwards will see a 404 page. This cannot be undone.'));
      var cancel = el('button', 'btn ghost', 'Cancel');
      cancel.type = 'button';
      cancel.addEventListener('click', closeModal);

      var del = el('button', 'btn danger', 'Delete link');
      del.type = 'button';
      del.addEventListener('click', function () {
        del.disabled = true;
        api('/api/links/' + encodeURIComponent(link.slug), { method: 'DELETE' })
          .then(function () {
            state.links = state.links.filter(function (l) { return l.slug !== link.slug; });
            render();
            closeModal();
            toast('Link /' + link.slug + ' deleted.');
          })
          .catch(handleApiError)
          .finally(function () { del.disabled = false; });
      });
      foot.appendChild(cancel);
      foot.appendChild(del);
    });
  }

  /* ── clipboard ──────────────────────────────────────────────────────────── */

  function legacyCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    toast(ok ? 'Copied to clipboard.' : 'Copy failed. Select the link and copy manually.', ok ? 'ok' : 'error');
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        toast('Copied to clipboard.');
      }, function () {
        legacyCopy(text);
      });
    } else {
      legacyCopy(text);
    }
  }

  /* ── wiring ─────────────────────────────────────────────────────────────── */

  els['create-form'].addEventListener('submit', function (event) {
    event.preventDefault();
    var url = els['dest-input'].value.trim();
    var slug = els['slug-input'].value.trim();
    if (!validDestination(url)) {
      toast('Enter a valid http:// or https:// destination URL.', 'error');
      return;
    }
    if (slug && !SLUG_RE.test(slug)) {
      toast('Custom back-half must be 3-50 characters: a-z, A-Z, 0-9, "-" and "_".', 'error');
      return;
    }
    els['create-btn'].disabled = true;
    api('/api/links', { method: 'POST', body: { url: url, slug: slug } })
      .then(function (data) {
        els['dest-input'].value = '';
        els['slug-input'].value = '';
        if (data && data.link) {
          state.links.unshift(data.link);
          render();
          toast('Short link created: ' + shortUrlFor(data.link.slug));
        } else {
          return refresh();
        }
      })
      .catch(handleApiError)
      .finally(function () { els['create-btn'].disabled = false; });
  });

  els['token-form'].addEventListener('submit', function (event) {
    event.preventDefault();
    token = els['token-input'].value.trim();
    els['auth-error'].hidden = true;
    refresh().then(function (ok) {
      if (ok) {
        storeToken(token);
        toast('Dashboard unlocked.');
      }
    });
  });

  els['signout-btn'].addEventListener('click', function () {
    token = '';
    storeToken('');
    closeModal();
    showAuthScreen();
  });

  els['search-input'].addEventListener('input', render);

  function applyThemeIcon() {
    var dark = document.documentElement.getAttribute('data-theme') === 'dark';
    els['theme-toggle'].innerHTML = dark ? ICONS.sun : ICONS.moon;
    els['theme-toggle'].setAttribute('aria-pressed', String(dark));
    els['theme-toggle'].setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
  }

  els['theme-toggle'].addEventListener('click', function () {
    var dark = document.documentElement.getAttribute('data-theme') === 'dark';
    var next = dark ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem(THEME_KEY, next); } catch (e) {}
    applyThemeIcon();
  });

  /* ── boot ───────────────────────────────────────────────────────────────── */

  els['slug-origin'].textContent = location.origin + '/';
  applyThemeIcon();
  checkHealth();
  refresh();
})();
</script>
</body>
</html>
`;

/* ────────────────────────────────────────────────────────────────────────────
 *  Error pages (theme-matched with the dashboard)
 * ──────────────────────────────────────────────────────────────────────────── */

function notFoundHtml(slug) {
  const safe = escapeHtml(slug).slice(0, 120);
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>404 · link-shortener</title>',
    '<link rel="icon" href="/favicon.ico" type="image/svg+xml">',
    '<script>try{var t=localStorage.getItem("link-shortener.theme");if(!t){t=window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"}document.documentElement.setAttribute("data-theme",t)}catch(e){}</script>',
    '<style>', DASH_CSS, '</style></head><body>',
    '<main class="page"><section class="card nf-card">',
    '<p class="nf-code">404</p>',
    '<h1>Link not found</h1>',
    '<p class="muted">No short link exists for <code>/', safe, '</code>. It may have been deleted, or the back-half may be mistyped.</p>',
    '<div class="nf-actions"><a class="btn primary" href="/">Open dashboard</a></div>',
    '</section></main></body></html>',
  ].join('');
}

function misconfiguredHtml(detail) {
  const safe = escapeHtml(detail).slice(0, 200);
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>Setup required · link-shortener</title>',
    '<style>', DASH_CSS, '</style></head><body>',
    '<main class="page"><section class="card nf-card">',
    '<p class="nf-code">Setup</p>',
    '<h1>KV binding missing</h1>',
    '<p class="muted">', safe, '</p>',
    '<p class="muted">Create a KV namespace, bind it under the name <code>LINKS</code> (wrangler.toml or Worker Settings → Variables), then redeploy. Full steps are in the README.</p>',
    '<div class="nf-actions"><a class="btn primary" href="https://github.com/ViraBuilds/link-shortener#deploy" target="_blank" rel="noopener noreferrer">Deploy guide</a></div>',
    '</section></main></body></html>',
  ].join('');
}
