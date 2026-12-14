# Live Workspace — Production Deployment & Operations Guide

> Batch 20 deployment readiness topology for **Neon Serverless PostgreSQL**, **Neon S3-Compatible Storage**, **Render Web Service**, and **Cloudflare Pages** (with optional Docker Compose).

---

## 1. Architecture Topology & Constraints

```
┌─────────────────────────────────┐
│        User Web Browser         │
└───────┬─────────────────┬───────┘
        │ (HTTPS)         │ (HTTPS / WSS)
        ▼                 ▼
┌─────────────────┐ ┌───────────────────────────────────────────────────┐
│ Cloudflare Pages│ │ Render Web Service (FastAPI / Uvicorn --workers 1)│
│  (React + Vite) │ │ Trusted Origins, HttpOnly Cookies, CSRF, Brevo    │
└─────────────────┘ └─────────┬──────────────────────────────┬──────────┘
                              │ SSL/TLS                      │ Path-Style SigV4 S3
                              ▼                              ▼
                   ┌──────────────────────┐       ┌─────────────────────────┐
                   │ Neon PostgreSQL      │       │ Neon S3 Object Storage  │
                   │ (aws-ap-southeast-1) │       │ Bucket: uploads (Private)│
                   └──────────────────────┘       └─────────────────────────┘
```

### Critical Topology Constraints Without Redis
1. **Single Backend Worker (`--workers 1`):** WebSocket connection registries (`WorkspaceWebSocketManager`) and brute-force/upload rate-limiters (`RateLimitMiddleware`, `LoginAttemptThrottle`) are **process-local in memory** because Redis is intentionally deferred. Running multiple workers (`--workers > 1`) splits WebSocket broadcasts and rate-limit counters. Both `Dockerfile` and `render.yaml` enforce `--workers 1 --proxy-headers`.
2. **Reverse Proxy & HTTPS (`TRUSTED_PROXY_IPS`):** Configure `TRUSTED_PROXY_IPS` with the reverse proxy CIDR/IPs so `X-Forwarded-Proto` enables HSTS (`Strict-Transport-Security`) and `X-Forwarded-For`/`CF-Connecting-IP` is honored safely without IP-spoofing bypasses. WebSocket proxies must forward `Upgrade`, `Connection: Upgrade`, `Host`, and `Origin` headers.
3. **Production API Docs & `DEBUG` Guard:** When `ENVIRONMENT=production`, `DEBUG=true` is rejected cleanly on startup (`ValueError`), and `/api/v1/openapi.json`, `/api/v1/docs`, and `/api/v1/redoc` remain disabled regardless of `DEBUG`.

---

## 2. Database & Alembic Migration Procedure

- **Current Target Revision:** `030_google_oauth_identity (head)` (verified single linear head via `029_add_teams_and_team_members -> 030_google_oauth_identity`; `alembic current` matches head on Neon).
- **Single URL Derivation:** Provide `DATABASE_URL=postgresql://<user>:<password>@<host>/<dbname>?sslmode=require`. `Settings` derives `asyncpg` (`ssl=require`), `psycopg2`, and pooled URLs automatically.
- **Controlled Deployment & Migration Order:**
  1. Take/verify a Neon branch or point-in-time snapshot before production cutover.
  2. Build the application artifact cleanly **without** mutating the live database during the build step (`buildCommand: "pip install -r requirements.txt"`).
  3. Execute schema migrations in a dedicated pre-deployment/release step (`preDeployCommand: "python -m alembic upgrade head"` in `render.yaml`) **only** after build succeeds and before new workers receive traffic:
     ```bash
     python -m alembic current
     python -m alembic heads
     python -m alembic upgrade head
     ```
  4. **Rollback Consideration:** Roll back schema revisions only after draining traffic to incompatible app code: `python -m alembic downgrade -1` (note `030` drops `oauth_login_states` and `users.google_sub`/`auth_provider`/`password_login_enabled` — do not downgrade if production Google-only users have already been created without restoring a snapshot).

---

## 3. Environment Configuration & Domain Topology Requirements

See [.env.example](file:///c:/Users/ADMIN/Desktop/Link-WorkSpace/.env.example) for the complete annotated variable list. **Fail-safe guards** reject production startup if `SECRET_KEY` / `JWT_SECRET` are `<32` characters or defaults, `DEBUG=true`, `REQUIRE_EMAIL_VERIFICATION=false`, `BACKEND_CORS_ORIGINS` contains `*`, or `AUTH_COOKIE_SAMESITE=none` without `AUTH_COOKIE_SECURE=true`.

### Preferred Same-Site Domain Topology vs. Cross-Site Cookie Limitations
- **Cross-site limitation (`*.pages.dev` + `*.onrender.com`):** Hosting the SPA and API on unrelated apex domains makes session cookies third-party (`SameSite=None; Secure`), which Safari ITP, Firefox Enhanced Tracking Protection, and strict privacy modes frequently block or partition—causing `/auth/me` or silent cookie refreshes to fail with `401`.
- **Strongly Preferred Same-Site Production Domains:** Serve frontend and API on subdomains of the same apex domain (e.g., `https://app.yourdomain.com` and `https://api.yourdomain.com`), use `AUTH_COOKIE_SAMESITE=lax` (with `AUTH_COOKIE_DOMAIN=.yourdomain.com` if needed and `AUTH_COOKIE_SECURE=true`), and route WebSockets/API over HTTPS on `api.yourdomain.com` so cookies remain first-party.

### Required Credential Rotation Before Cutover
- Rotate any credentials or secrets previously shared, committed in documentation, or exposed during local development/QA (specifically: any seeded/legacy demo account passwords previously referenced in older docs, `SECRET_KEY`, `JWT_SECRET`, `BREVO_API_KEY`, `GOOGLE_CLIENT_SECRET`, `AWS_SECRET_ACCESS_KEY`, `DATABASE_URL` password, and `NEON_REALTIME_SECRET`) immediately prior to production go-live.

| Category | Required in Production | Notes |
| :--- | :--- | :--- |
| **Core & URLs** | `ENVIRONMENT=production`, `DEBUG=false`, `PUBLIC_API_BASE_URL`, `FRONTEND_BASE_URL` | `FRONTEND_BASE_URL` is used strictly for Brevo email links & OAuth redirects (never `Host` headers). |
| **Security & Cookies** | `SECRET_KEY` (>=32 chars), `JWT_SECRET` (>=32 chars), `REQUIRE_EMAIL_VERIFICATION=true` | Prefer same-site subdomains with `AUTH_COOKIE_SAMESITE=lax`; use `none` + `AUTH_COOKIE_SECURE=true` only if cross-site domains are unavoidable. |
| **CORS & Proxy** | `BACKEND_CORS_ORIGINS` (exact JSON array), `TRUSTED_PROXY_IPS` | Wildcards like `*` or `https://*.pages.dev` are unsupported/rejected. |
| **Brevo Email** | `BREVO_API_KEY`, `BREVO_SENDER_EMAIL`, `BREVO_SENDER_NAME` | Async inline dispatch (timeout `10s`, max retry `1`); no Redis queue, so email outages log/fail safely without rolling back business mutations. |
| **Google OAuth** | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` | Prod callback **must** be HTTPS without `localhost`/`127.0.0.1` (`https://<api-host>/api/v1/auth/google/callback`). Register exact URIs in Google Cloud Console. |
| **S3 Storage** | `STORAGE_PROVIDER=s3`, `AWS_ENDPOINT_URL_S3`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`, `S3_BUCKET` | Path-style SigV4 enforced; objects stay private via authenticated streaming or expiring signed avatar/logo URLs; S3 failures return HTTP `503` without local fallback. |
| **SLA Scheduler** | `SLA_BACKGROUND_MONITOR_ENABLED=true`, `SLA_MONITOR_ADVISORY_LOCK_ENABLED=true` | Set `SLA_MONITOR_LOCK_DATABASE_URL` to a **direct unpooled** Neon PostgreSQL URI if `DATABASE_URL` uses PgBouncer (`-pooler.`); keep `false` on dev backends sharing production DB. |

---

## 4. Legacy Local-to-S3 Storage Migration Utility

If legacy local uploads exist under `UPLOAD_DIR` / `ATTACHMENT_UPLOAD_DIR` prior to Batch 18, migrate them **only after explicit lead approval**:
```bash
# 1. Inspect missing objects safely without modifying S3 or PostgreSQL (default):
python -m backend.scripts.migrate_local_storage_to_s3 --dry-run

# 2. Upload missing objects (Project files, Ticket/Discussion/Task attachments, Avatars, Org Logos):
python -m backend.scripts.migrate_local_storage_to_s3 --apply
```
- The utility is idempotent (`head` check skips existing keys) and does not delete local files automatically.

---

## 5. Build, Start & Health Check Commands

- **Render Blueprint (`render.yaml`):**
  - Build: `pip install -r requirements.txt`
  - Pre-Deploy Release Step: `python -m alembic upgrade head` (isolated from ordinary build phase)
  - Start: `uvicorn backend.app.main:app --host 0.0.0.0 --port $PORT --workers 1 --proxy-headers`
- **Cloudflare Pages Frontend (`frontend/`):**
  - Build: `npm ci && npm run build` -> output `dist/`
  - Build Env Vars: `VITE_API_BASE_URL=https://<api-domain>/api/v1`, optional `VITE_WS_URL=wss://<api-domain>`, `NODE_VERSION=20`.
  - Pre-configured SPA routing in `frontend/public/_redirects` and security headers in `frontend/public/_headers`.
- **Health Checks & Rollback:**
  - App liveness: `GET /health` -> `200 {"status":"healthy", ...}`
  - Database check: `GET /health/db` -> `200 {"database_status":"connected", ...}` (returns `503` on DB connectivity outage)
  - Rollback: Re-deploy previous Render / Cloudflare Pages build artifact; only run `alembic downgrade` if schema incompatibility requires it and snapshot safety is confirmed.
