# zplex-stream 🚀

**zplex-stream** is a blazing-fast **Cloudflare Worker** that securely streams files from **Google Drive** straight to your client apps. With **JWT authentication** from [`zplex-api`](https://github.com/ZPlexLabs/zplex-api) 🔑 and full support for **video seeking** 🎬, it’s the perfect way to serve content without exposing your credentials.

---

## Features ✨

* Stream Google Drive files **securely** to clients, including Shared Drive files the service account can access 🛡️
* Authenticate users via JWT issued by [`zplex-api`](https://github.com/ZPlexLabs/zplex-api) 🔑 (Users must have 'Stream' capability)
* **Supports HTTP Range requests** for smooth video playback ⏯️
* Supports a separate download route with download-only grants and resumable range requests
* Lightweight, fast, and production-ready ⚡
* No sensitive credentials are ever exposed to the client 🔒
* Google access tokens are cached in Worker memory and KV until expiry. If Drive rejects
  a token, the worker refreshes it and retries once.

---

## Setup 🛠️

### Install dependencies

```bash
npm install
```

### Required secrets and vars

For local development and production, set these required Worker secrets:

```bash
wrangler secret put STREAM_GRANT_SECRET # Must match zplex-api, and differ from its SECRET_KEY
wrangler secret put GOOGLE_DRIVE_CLIENT_EMAIL
wrangler secret put GOOGLE_DRIVE_PRIVATE_KEY_PKCS8 # single line, replace newlines with \n
```

Required runtime keys right now:

| Key | Required | Notes |
|-----|----------|-------|
| `STREAM_GRANT_SECRET` | Yes | Dedicated HS256 key (at least 32 UTF-8 bytes), matching `zplex-api` and distinct from its `SECRET_KEY`. Missing or invalid keys fail closed. |
| `GOOGLE_DRIVE_CLIENT_EMAIL` | Yes | Service account email (`iss`). |
| `GOOGLE_DRIVE_PRIVATE_KEY_PKCS8` | Yes | PKCS8 private key, single-line escaped (`\\n`). |
| `ALLOWED_ORIGINS` | No | Comma-separated browser CORS allow-list. If missing/empty, browser CORS is denied. |

Google OAuth assertions omit the optional `kid` header. Neither `GOOGLE_DRIVE_CLIENT_ID`
nor `GOOGLE_DRIVE_PRIVATE_KEY_ID` is required.
Configure the dedicated key and deploy the matching API and Worker changes together;
there is no legacy-key fallback.

### Optional Drive account failover

Set the `GOOGLE_DRIVE_FALLBACK_ACCOUNTS` secret to a JSON array of objects with
`clientEmail` and `privateKey` fields. Use PKCS8 keys and grant each account access to
the same files. The worker tries each account in order only when Drive reports
`userRateLimitExceeded`. File-wide quotas, generic rate limits, and permission errors
do not trigger failover. With no fallback secret, the worker uses only the primary account.

### Browser origins

CORS is denied by default. To allow cross-origin browser clients, set `ALLOWED_ORIGINS`
(comma-separated origins) as a Worker var/secret; native clients are unaffected.

### Setup Workers KV

```bash
npx wrangler kv namespace create zplex
```

This Worker requires a KV namespace binding named `zplex` (see `wrangler.jsonc`).

### Run locally

```bash
npm run dev
```

### Deploy to Cloudflare

```bash
npm run deploy
```

---

## Usage 📡

```http
GET /api/stream/:fileId HTTP/1.1
Host: your-worker-domain
Authorization: Bearer <STREAM_GRANT>
Range: bytes=0-1023
```

* **Authorization**: short-lived stream grant from `GET /api/stream/grant/{fileId}` on
	[`zplex-api`](https://github.com/ZPlexLabs/zplex-api); the grant must contain the requested
	`fileId`, be issued by `zplex-api`, and expire after approximately two minutes 🔑
* **Range**: optional; allows partial content requests for video seeking ⏩
* Authenticated stream requests are limited to 120 per minute per user and 60 per minute
  per user/file pair. These limits are approximate and apply per Cloudflare location.
  If either limit is exceeded, the worker returns `429` before contacting Drive.
* Upstream failures return a short error message, not Google's response body. A `401`
  means the stream grant was rejected; a rejected service-account token is not a client auth error.

Downloads use `GET /api/download/:fileId` with a grant from
`GET /api/download/grant/{fileId}` on the API. Issuance requires both `STREAM` and
`DOWNLOAD` and access to that file. Playback grants are rejected on the download route,
and download grants are rejected on the playback route. Both routes forward ranges and
use the same per-user and per-file rate limits. Deploy the matching API and Worker together.

### Renewal and range transfers

The API returns `{url, grant, tokenType, expiresAt}`. Request `url` with
`Authorization: Bearer <grant>`; do not put grants in URLs. `expiresAt` is UTC and
applies when a request starts, not when it finishes. If a seek or retry needs a new
request after the two-minute expiry, ask the API for a new grant of the same type.
If the Worker rejects a fresh grant, check the route, file ID, and key configuration
rather than retrying indefinitely. Revoking a session blocks new grants, not an
already-issued grant before expiry or a transfer the Worker already accepted.

For offline downloads, keep the strong `ETag` from the saved bytes, the full file
length, and the number of bytes written. To resume, send `Range: bytes=<written>-`
with a valid download grant. Append only on `206` with a `Content-Range` that starts
at the saved byte count, matches the expected total length, and has the same strong
`ETag` and byte representation. A `200`, `416`, changed version or length, or missing
or unverifiable range/version metadata is not safe to append: discard the partial
file and restart. `Last-Modified` or file size alone does not establish version identity.
This controls access to the download route, not copying bytes from a stream; it is not DRM.

---

## Tech stack & dependencies 📦

Runtime: **Cloudflare Workers** (workerd). Framework: **Hono**. Language: **TypeScript**.

| Package | Version | Notes |
|---------|---------|-------|
| `hono` | ^4.13.2 | HTTP router/framework |
| `typescript` (dev) | ^7.0.2 | Native TypeScript compiler (v7); typechecks clean |
| `wrangler` (dev) | ^4.123.0 | Cloudflare Workers CLI / bundler |

Use Node.js 24 (as in CI). Run `npm run typecheck`, `npm test`, and
`npm run deploy -- --dry-run` before submitting changes.
Run `npm run cf-typegen` after editing Worker bindings, without local secret files present,
so the checked-in types reflect the shared configuration. `.github/workflows/ci.yml` runs these
checks on pull requests, including Renovate updates. The deployment workflow reuses those checks
before deploying from `main`; pull requests do not deploy.

`GET /health` checks that the worker is running; it does not contact Google.
Worker logs record response status, time to response headers, and reported content length
when known, not tokens, user identities, or bytes actually delivered.
