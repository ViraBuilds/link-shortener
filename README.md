# link-shortener

> A free, self-hosted link shortener on Cloudflare Workers + KV — a Bitly alternative you actually own.

![Link Shortener demo](https://api.microlink.io/?url=https%3A%2F%2Fvirabuilds.github.io%2Flink-shortener%2F&screenshot=true&meta=false&embed=screenshot.url&viewport.width=1280&viewport.height=800)

**Live demo:** https://virabuilds.github.io/link-shortener/ — a fully in-browser demo of the dashboard (clearly labelled demo mode; demo links do not redirect and nothing is stored server-side).

**Source & issues:** https://github.com/ViraBuilds/link-shortener

## What it does / who it's for

link-shortener gives you short links on **your own domain** (or a free `workers.dev` subdomain) with **click counts, destination editing and QR codes** — running entirely on **your own free Cloudflare account** using Workers and Workers KV.

It is for developers, makers, small businesses and anyone who just needs reliable short links without:

- a "5 links per month" free cap,
- an ad preview page before every redirect,
- paywalled click analytics,
- paying $10–29/month to edit a destination or use a branded domain.

If you can click through a Cloudflare signup, you can run this. One worker, one KV namespace, no other infrastructure.

## Features

- **Short links with auto or custom back-halves** — slug rules: 3–50 characters, `a-z A-Z 0-9 - _`; reserved slugs (`api`, `admin`, `health`, `favicon.ico`, …) are protected.
- **Click counting per link** — total clicks + last-click time (approximate; see limits).
- **Edit destinations any time** — `PUT`/`PATCH` the new URL; the short link stays the same.
- **Delete links** and **list all links** (newest first).
- **Built-in admin dashboard** served by the worker itself at `/` (also `/admin`): create, list, search, copy, per-link QR codes, edit, delete, dark/light theme, responsive down to small phones.
- **QR codes for every link** — generated client-side in the dashboard, no per-month cap.
- **Optional admin token protection** — set the `ADMIN_TOKEN` secret and every admin call requires `Authorization: Bearer <token>` or `X-Admin-Token: <token>`. Public redirects never need auth.
- **JSON API** with sensible errors (400/401/404/405/409), `/api/health` endpoint, and optional CORS via a `CORS_ORIGINS` variable.
- **Safety** — only `http://`/`https://` destinations (rejects `javascript:`, `data:` and other schemes), XSS-safe dashboard rendering (all user data is rendered with `textContent`, never string-interpolated).
- **Zero runtime dependencies** — one JS file, no npm packages needed at runtime.

## link-shortener vs Bitly

| | Bitly Free | link-shortener (self-hosted) |
| --- | --- | --- |
| Price | $0 | $0 — runs on Cloudflare's free tier |
| Short links | **5 per month** | No artificial quota (Workers free: 100,000 requests/day) |
| QR codes | **2 per month** | Unlimited, generated in the dashboard for every link |
| Click analytics | Not on free (click/scan data retention starts on Core) | Total clicks + last click per link |
| Edit destination after creation | No (paid tiers allow a few "redirects" per month) | Yes — any time, dashboard or API |
| Ad preview page before redirect | Yes (free plan is ad-supported) | None — direct 302 redirect |
| Your own domain | From Growth ($29/mo, billed annually) | Yes — free Workers Custom Domains; you buy the domain itself at any registrar |
| Cheaper paid tier | Core $10/mo, annual billing only | Workers Paid from $5/mo, monthly billing — only if you outgrow free |
| Where your data lives | Bitly's cloud | Your own Cloudflare account |

> Bitly figures reflect Bitly's published plans at the time of research (free: 5 short links, 2 QR codes and 3 custom back-halves per month; Core $10/mo annual-only; branded domains on Growth $29/mo). Bitly changes its plans frequently — verify current details at [bitly.com/pages/pricing](https://bitly.com/pages/pricing).

## Deploy — step by step

### Path A: with wrangler (recommended)

1. **Create a free Cloudflare account** at [dash.cloudflare.com/sign-up](https://dash.cloudflare.com/sign-up) — no credit card needed. Install Node.js 18+ locally.
2. **Get the code and install tools:**
   ```bash
   git clone https://github.com/ViraBuilds/link-shortener.git
   cd link-shortener
   npm install          # installs wrangler (dev tool only, zero runtime deps)
   npx wrangler login
   ```
3. **Create the KV namespace and bind it:**
   ```bash
   npx wrangler kv namespace create LINKS
   ```
   Copy the printed `id` into `wrangler.toml` (replace `REPLACE_WITH_YOUR_KV_NAMESPACE_ID`).
4. **Set the admin token secret** (choose a long random string, e.g. from a password manager):
   ```bash
   npx wrangler secret put ADMIN_TOKEN
   ```
5. **Deploy:**
   ```bash
   npm run deploy
   ```
   Open `https://link-shortener.<your-subdomain>.workers.dev`, enter your token in the dashboard, and create your first link.

**Optional: custom domain.** Buy a domain at any registrar, add it to your Cloudflare account (free plan is fine), then in the dashboard go to Workers & Pages → `link-shortener` → Settings → Domains & Routes → **Add Custom Domain**. The Custom Domains feature itself is free; the domain registration is paid to your registrar, not to this project.

### Path B: paste into the Cloudflare dashboard (no local tools)

1. Create a free Cloudflare account. Workers & Pages → **Create Worker** → name it `link-shortener` → Deploy → **Edit code**.
2. Paste the full contents of [`worker.js`](worker.js) into the editor and **Deploy**.
3. Storage & Databases → **KV** → **Create namespace** (any name). Back in your worker: Settings → Variables → **KV Namespace Bindings** → add binding name **`LINKS`** pointing at that namespace.
4. Settings → Variables → **Environment Variables** → add a **Secret** named **`ADMIN_TOKEN`** with a long random value.
5. Open your worker URL (`https://link-shortener.<your-subdomain>.workers.dev`), enter the token, done. Add a custom domain the same way as in Path A, if you want.

## API

All admin endpoints require the `ADMIN_TOKEN` secret via `Authorization: Bearer <token>` **or** `X-Admin-Token: <token>`. If `ADMIN_TOKEN` is **not** set, admin endpoints are open to anyone — the dashboard warns you. Redirects (`GET /:slug`) and `/api/health` are always public.

Base URL: `https://link-shortener.<your-subdomain>.workers.dev`

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/api/health` | none | Health check; reports `kv: configured/missing` and `auth: protected/open` |
| `POST` | `/api/links` | admin | Create a link: `{"url": "...", "slug": "optional"}` |
| `GET` | `/api/links` | admin | List all links (newest first) |
| `GET` | `/api/links/:slug` | admin | Stats for one link (clicks, created, last click) |
| `PUT` / `PATCH` | `/api/links/:slug` | admin | Edit destination: `{"url": "..."}` |
| `DELETE` | `/api/links/:slug` | admin | Delete a link |
| `GET` | `/:slug` | none | Redirect to destination (302) and count the click |

### curl examples

```bash
export BASE="https://link-shortener.YOUR-SUBDOMAIN.workers.dev"
export TOKEN="your-long-random-admin-token"

# Health check (public)
curl "$BASE/api/health"

# Create a link with an auto-generated back-half
curl -X POST "$BASE/api/links" \
  -H "Content-Type: application/json" \
  -H "X-Admin-Token: $TOKEN" \
  -d '{"url": "https://example.com/some/very/long/path?utm_source=newsletter"}'

# Create a link with a custom back-half
curl -X POST "$BASE/api/links" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"url": "https://example.com/launch", "slug": "launch"}'

# List all links
curl -H "Authorization: Bearer $TOKEN" "$BASE/api/links"

# Stats for one link
curl -H "X-Admin-Token: $TOKEN" "$BASE/api/links/launch"

# Edit the destination (PUT and PATCH are equivalent)
curl -X PUT "$BASE/api/links/launch" \
  -H "Content-Type: application/json" \
  -H "X-Admin-Token: $TOKEN" \
  -d '{"url": "https://example.com/the-new-destination"}'

# Delete a link
curl -X DELETE -H "X-Admin-Token: $TOKEN" "$BASE/api/links/launch"
```

Successful create response (`201`):

```json
{
  "ok": true,
  "link": {
    "slug": "launch",
    "url": "https://example.com/launch",
    "createdAt": "2026-12-13T10:00:00.000Z",
    "updatedAt": "2026-12-13T10:00:00.000Z",
    "clicks": 0,
    "lastClick": null
  }
}
```

Errors are `{"ok": false, "error": "..."}` with status `400` (invalid input / scheme / slug), `401` (missing or wrong token), `404` (unknown slug), `405` (wrong method), `409` (back-half already taken) or `500` (server/KV problem).

Slug rules: 3–50 characters, `a-z A-Z 0-9 - _` only, case-sensitive, cannot be a reserved name (`api`, `admin`, `health`, `dashboard`, `favicon.ico`, `robots.txt`, and other common paths). Destinations must be valid `http://` or `https://` URLs up to 2048 characters — `javascript:`, `data:` and every other scheme are rejected.

## Free-tier limits (honest)

- **Workers free plan: 100,000 requests/day** (Cloudflare's published figure). Every redirect, dashboard load and API call is one request.
- **Workers KV free plan** (Cloudflare's published figures at the time of writing — please check [Cloudflare's current KV limits](https://developers.cloudflare.com/kv/platform/pricing/)): **100,000 reads/day, 1,000 writes/day, 1,000 deletes/day, 1,000 list operations/day, 1 GB stored**.
- **What that means in practice:** each redirect costs 1 KV read (the lookup) + 1 KV write (the click increment). So the free plan comfortably tracks roughly **1,000 clicks per day**; beyond that, click increments start failing and counts stop updating — **redirects themselves keep working** (increment failures are caught and logged). If your links get popular, Workers Paid ($5/mo) raises these limits.
- The dashboard's list endpoint performs 1 read per link plus list operations — fine for hundreds to a few thousand links.
- Cloudflare occasionally adjusts free-tier numbers; verify against their docs before betting a launch on them.

## Honest limits of this project

- **You need your own (free) Cloudflare account.** The free `workers.dev` subdomain works out of the box; a branded domain is optional and costs whatever your registrar charges.
- **Click counts are approximate.** Cloudflare KV is eventually consistent (changes can take up to ~60 seconds to propagate globally) and has no atomic increment, so: counts can lag by up to a minute, and concurrent clicks on the same link can lose a few increments (read-modify-write). Good enough for "how much traffic did this get" — not a billing-grade meter.
- **No geo, device, referrer or bot analytics.** Only total clicks and last-click time. Keeping the worker tiny is a feature.
- **No link expiry, no password-protected links, no bulk import, no per-user accounts.** Fork and add them if you need them — the codebase is one file.
- **Single shared admin token.** Anyone with the token can manage everything. The dashboard keeps the token in the browser's localStorage — use a long random value and sign out on shared computers.
- **No server-side rate limiting** on the API. Cloudflare's platform protections still apply.
- **Deletion is permanent.** There is no trash/undo.
- **KV is eventually consistent for reads too** — right after creating a link, a redirect from a far-away region may 404 for up to ~60 seconds.

## Local development

```bash
npm install
npm run dev          # wrangler dev → http://localhost:8787 (KV simulated in-memory)
```

For a local admin token, create a `.dev.vars` file (gitignored):

```
ADMIN_TOKEN=dev-token-change-me
```

Then open http://localhost:8787 and enter that token. Note that wrangler is a devDependency — it is only a build/deploy tool; the worker itself has zero runtime dependencies.

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 ViraBuilds. Fork it, deploy it, sell services on top of it — attribution appreciated but the license only requires keeping the copyright notice.

## Donate

If this project saved you a Bitly subscription, donations are appreciated:

- **TON:** `UQAdlJHWw-2wkhmYEQDVb-bfsNdwKEFfF5T4MtuBSw5GJrdD`
- **EVM:** `0xf38cAF0757B611fD625cA2c392b24D79025D62c9`
