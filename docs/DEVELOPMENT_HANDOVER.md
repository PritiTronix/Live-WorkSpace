# Link-Workspace — Development Handover & Synchronized Context

**Branch:** `feature/phase1-remaining-development` (synchronized from `main`)  
**Database:** Shared Neon PostgreSQL (`alembic` current on Neon: `027_membership_backfill`; local repo head: `028_db_optimization_and_integrity` pending lead approval)  
**Collaboration:** Preserve both Ashlesha's and Priti's existing implementations; Bhavesh manages `main`, production deployment, and Git operations.

---

## 1. Universal Production & Development Rules

### Real Data Only
- No mock, demo, synthetic, or hardcoded business data (no hardcoded organization, user, project IDs, or fallback identities).
- No fabricated dashboard metrics, analytics, notifications, users, tasks, or tickets.
- No fake success messages or silent fallbacks to empty collections/zero metrics on API failure.
- All business data must originate from authorized backend APIs and persisted database records.
- Implement honest loading, empty, error, and permission-denied states.
- Do not store authentication tokens in `localStorage`.
- Isolated automated test fixtures are permitted; never write development/test data into the shared Neon database.

### Database & Migration Safety
- **Current verified revision:** `027_membership_backfill` (preserves historical `022` branches, merge `023`, `024` RCA versioning, `025` SLA lifecycle structures, `026` auth sessions/refresh tokens/invitation hardening, and `027` legacy membership backfill).
- Do **not** modify historical migrations, create/apply migrations, or run reset/drop/truncate commands without explicit approval.
- Do **not** modify `.env` files, expose credentials/secrets, or silently change schema.
- Propose any required schema change and migration explicitly before implementation.

### Stitch Design Synchronization
- Authoritative Stitch Project ID: `4257352372154122372` (*Remix of Duplicate of Live Workspace SaaS Design System*; `15420643849176616123` is stale).
- Prefer local references (`STITCH_SCREEN_INVENTORY.md`, `DESIGN_SYSTEM.md`, `docs/stitch_screens/README.md`, and downloaded HTML/PNG assets) without re-fetching all screens.
- Preserve visual consistency without adding mock business data to match screenshots.

### Workflow & Testing Discipline
- Treat the latest merged repository as the source of truth; do not repeat completed batches.
- Run only relevant isolated automated tests after each batch.
- Do not automatically execute build, lint, `git commit`, `git push`, deployment, or migration commands.
- Do not claim browser, PostgreSQL concurrency, distributed WebSocket, or production integration testing has passed unless actually executed.

---

## 2. Current Implementation Status

### Existing Module Improvements (Merged)
- Unified Create Task flow across Dashboard and Project Board with project preselection.
- Dashboard metrics wired to backend data (synthetic zero fallbacks removed).
- Improved auth initialization, WebSocket reconnection, and real-time sync.
- Ticket details wired to project, SLA, and RCA data; Discussions wired to backend reactions, attachments, and notifications.
- Manager/Team Lead ticket verification/closure permissions, reporter-based creator governance, and manual ticket handover with context/history.

### Completed Batches (Phase 1, Batches 1–8)
- **Batch 1 — Workspace Settings, RBAC & Membership Security:** Org settings/branding/logo, timezones/schedules/holidays, Roles & Permissions Matrix (`Owner`, `Admin`, `Manager`, `Lead`, `Member`, `Viewer` separate from project roles), membership-based auth, session revalidation & org switching, restricted project enforcement, and audit logging. *(Known remaining gap: legacy membership fallback and invitation lifecycle deferred to Batch 10.)*
- **Batch 2 — RCA Management:** Eligible-ticket RCA creation, duplicate prevention, Five Whys & preventative actions, lifecycle `Draft -> Under Review -> Approved -> Closed`, mandatory feedback on return to Draft, immutable persistent version history, and ticket closure prerequisites.
- **Batch 3 — SLA Management:** Response/resolution SLA deadlines, severity-based & project/workspace policies with inheritance, business hours & 24x7 schedules, timezone/holiday awareness, pause-on-hold, policy snapshots & persistent lifecycle columns, warning/urgent/breached states, CSV export, deduplicated alerts, and manual/CLI SLA evaluation. Reassignment, severity changes, and passing preserve existing SLA cycles. *(Automatic background SLA evaluation deferred to Batch 12.)*
- **Batch 4 — Project Timeline & File Management:** Real timeline Gantt/List views (Day/Week/Month, filters, tasks/tickets/milestones, honest missing-date states), Project & Central Files, upload/download, external links, previews (image/PDF/text), metadata editing, pinning, real storage stats, restricted access, and authorized deletion. *(Local file storage remains active until cloud object storage is approved.)*
- **Batch 5 — Ticket Action Modals & Lifecycle:** Unified Edit Ticket, Change Status, Change Severity, Reassign Ticket, separate Pass Ticket workflow, eligible employee selection, mandatory reasons/handover messages, duplicate-submission prevention, activity/audit history, creator governance, and SLA preservation.
- **Batch 6 — Profile & Appearance:** Profile completion onboarding & calculation, profile photo management, identity fields, personal theme/sidebar/density/high-contrast preferences, and separate workspace appearance defaults.
- **Batch 7 — Shared UI States:** Centralized `ToastProvider`, queue/deduplication, shared empty/loading/error/permission-denied states, permission-aware actions, and removal of fake integration success messages.
- **Batch 8 — Global Mandatory Ticket Acknowledgment:**
  - Frontend: `MandatoryActionProvider` (`frontend/src/context/MandatoryActionContext.jsx`) mounted in `DashboardLayout.jsx`, enforcing blocking queued acknowledgment across workspace pages with Sign Out preserved, WebSocket + polling + cross-tab sync (`mandatory_ack_sync` / `mandatory-ack-revalidate`), and Blocking Verification Required fallback. No Decline/Raise Concern action in the mandatory popup.
  - Backend: `GET /api/v1/tickets/pending-acknowledgments` (`backend/app/routes/tickets.py`) and centralized enforcement in `backend/app/services/ticket_ack.py` (`ensure_ticket_acknowledged_for_mutation`, `compute_ticket_assignment_key`), returning HTTP `409` (`TICKET_ACKNOWLEDGMENT_REQUIRED`) for protected ticket and RCA mutations by pending assignees while preserving authorized governance over other users' tickets.

*Note: Comprehensive browser-level manual testing across merged batches remains pending until after Batch 14.*

- **Batch 9 — Email Validation & Authentication Security Audit (Completed):**
  - **Backend Email Validation & Normalization:** Added `backend/app/utils/email_validation.py` (`ValidatedEmailStr`, `OptionalValidatedEmailStr`, `TrimmedEmailStr`, `normalize_email_for_lookup`, `suggest_email_domain_typo`) using `email-validator` (`check_deliverability=False`, TLD >= 2 chars / valid punycode, leading/trailing whitespace trimming, lowercase normalization preserving `+tag` and local-part dots). Applied across `schemas.py`, `auth.py`, `users.py`, and `projects.py` with `func.lower(User.email)` lookups for legacy compatibility.
  - **Frontend Email Validation & Typo Suggestions:** Added `frontend/src/utils/emailValidation.js` and `EmailTypoSuggestion.jsx` across `RegisterPage.jsx`, `LoginPage.jsx`, `ForgotPasswordPage.jsx`, `InviteMemberModal.jsx` (replaced misleading `"Verified"` badge and `"Domain policy enforced"` copy), and `ManageMembersModal.jsx`. Suggestions are strictly non-blocking and require explicit user click.
  - **DNS & Email Ownership Decisions:** Live DNS lookups (`dnspython`) and email ownership verification (Brevo OTP/links) remain **deferred**. Syntax validity, domain mail-routing capability (MX / A / AAAA / Null MX), and verified email ownership are distinct levels; syntax or DNS checks must never be treated as ownership verification.
  - **Authentication Security Audit Summary:**
    - *Critical:* (1) `POST /auth/register` attaches new users as `owner` to an existing organization if `organization_name` slug matches (`auth.py:148-165`); (2) `resend-verification` encodes `email` in `sub` while `verify-email` queries `User.id == sub` (`auth.py:490-515`); (3) hardcoded fallback `SECRET_KEY` / `JWT_SECRET` in `config.py:18-19` with no production startup guard.
    - *High:* Stateless refresh/access tokens lack revocation/rotation state (`User.refresh_token_hash` unused; no `/auth/logout`; 24h access TTL); `forgot-password` returns `reset_token` when `ENVIRONMENT=="development"` (the default) or `DEBUG=True`; `users/invite` lacks global email check, hashes/acceptance endpoint, and creates legacy `User.organization_id` pre-provisioned rows; tokens stored in `localStorage`.
    - *Medium/Low:* Registration race condition (`IntegrityError` 500) and email enumeration; `RateLimitMiddleware` trusts spoofable `X-Forwarded-For`/`CF-Connecting-IP`, disables under `DEBUG`, and omits `/auth/refresh-token`/`verify-email`; `/users/{id}/avatar` accepts non-access JWTs; `resend-verification`/`forgot-password` claim email dispatch without Brevo.
  - **Proposed Batch 10 Scope:** Fix `register` org-slug takeover; fix `verify-email` / `resend-verification` token subject & claims; enforce non-default `JWT_SECRET`/`SECRET_KEY` in production; implement server-side refresh token rotation/revocation (`User.refresh_token_hash`), `/auth/logout`, password-change/reset session invalidation, and shorter access token TTL + HttpOnly cookie/CSRF migration; complete invitation acceptance/revocation & remove legacy membership fallback; harden `RateLimitMiddleware` proxy trust and `/users/{id}/avatar` token type checks.
  - **Batch 11 Database Integrity Concerns:** Add case-insensitive unique email index (`LOWER(email)`) after auditing legacy duplicates, `IntegrityError` handling on registration/invitations, `UserInvitation` token hashing/expiry enforcement, and cleanup of unused/unpopulated `User.refresh_token_hash` / `reset_token_hash` / `verification_token_hash` workflows.

- **Batch 10A — Critical Authentication Security Corrections (Completed):**
  - **Registration Org Takeover & Rollback:** `POST /auth/register` (`auth.py`) rejects conflicting `organization_name` (`409`), prevents public org/Owner creation bypassing onboarding (`400`), checks ambiguous normalized emails, and rolls back `IntegrityError` cleanly without leaking DB exceptions.
  - **Fail-Safe Secrets & Headers:** `Settings` (`config.py`) defaults `ENVIRONMENT` to `"production"` and rejects empty/default/placeholder/`<32`-char `SECRET_KEY` and `JWT_SECRET` outside explicit dev/test environments without printing secret values. `SecurityHeadersMiddleware` emits HSTS only on production HTTPS (respecting `TRUSTED_PROXY_IPS`).
  - **Password Reset & Email Verification Hardening:** `forgot-password` and `resend-verification` never generate or return raw tokens in API responses and return honest `503` (`email_delivery_unavailable`) while Brevo is deferred. `create_email_verification_token` / `verify_email` bind both `sub` (`user.id`) and normalized `email`, rejecting wrong-purpose/expired/mismatched/inactive tokens (`400`). Updated `ForgotPasswordPage.jsx`, `VerifyEmailPage.jsx`, and `api.js` `503` handling.
  - **Ambiguous Email Protection:** `login`, `invite_member`, and `add_project_member` fail safely (`409`) instead of picking an arbitrary row if multiple legacy case-variant rows share a normalized email.
  - **Rate Limiting:** `RateLimitMiddleware` (`rate_limiter.py`) ignores spoofed `X-Forwarded-For`/`X-Real-IP`/`CF-Connecting-IP` unless peer is in `TRUSTED_PROXY_IPS`, covers all `/auth/*` routes, uses `BoundedSlidingWindowStore` (`max_buckets`), removes `DEBUG` bypass, and adds hashed-key `LoginAttemptThrottle` (`429` + `Retry-After`). Distributed multi-worker rate limiting remains dependent on future Redis integration.
  - **Avatar & WebSocket Auth:** `get_user_avatar_file` (`users.py`) removes `?token=` query JWTs, requires `type="access"` + active user + same-user/same-org scope for Bearer tokens, and validates expiring HMAC `sig` + `exp` (`address_builder.py`, refreshed on read via `refresh_avatar_url`). `authenticate_ws` (`websockets.py`) binds request-scoped `organization_id`/`role` via `set_committed_value`. Remaining WS query-string `?token=` and avatar `sig` dependency resolve in Batch 10B cookie migration.

- **Batch 10B — Advanced Authentication & Membership Security (Completed):**
  - **HttpOnly Cookies, Separate-Origin CSRF & Cookie Clearing:** Replaced `localStorage` JWT/user storage and URL `?token=` auth with `HttpOnly` `lw_access_token` (15m TTL) and `lw_refresh_token` (<=7d TTL, `/api/v1/auth` path). Session-bound CSRF tokens (`nonce.hmac` keyed by `SECRET_KEY` + `AuthSession.id`) are delivered via `lw_csrf_token`, `LoginResponse.csrf_token`, exposed `X-CSRF-Token` response headers (`CORSMiddleware` `expose_headers`), `/auth/me`, and `GET /api/v1/auth/csrf` (bootstrapping after page reload or access-token expiry for trusted origins with an active session) and stored in frontend memory in `frontend/src/services/api.js`. Refresh failure `401` responses in `auth.py` return `JSONResponse` with `clear_auth_cookies(...)` (`Set-Cookie` deletions matching cookie paths/domains) while preserving committed replay revocation; frontend clears stale auth state without refresh loops. Coordinated cross-tab refresh uses `navigator.locks` + `BroadcastChannel('lw_auth_sync')`.
  - **PostgreSQL Multi-Device Sessions & Atomic Rotation:** Added `AuthSession`, `AuthRefreshToken`, and `User.token_version` (`auth_sessions.py`). Atomic `UPDATE ... RETURNING` consumes refresh tokens single-use; replay of a consumed token commits revocation of the entire `AuthSession` before returning `401`. Implemented `/auth/logout`, `/auth/logout-all`, `/auth/sessions`, `DELETE /auth/sessions/{id}`, and global session invalidation on password change/reset.
  - **WebSockets & Protected Media:** Removed `?token=` query params from all 4 WS endpoints (`dashboard`, `notifications`, `tasks`, `tickets`) and `settings.py` logo endpoint. `authenticate_ws` validates `Origin`, rejects URL `?token=`, reads `lw_access_token` cookie, requires `sid`, `tv`, and `exp` claims, and validates active user, `token_version`, `AuthSession`, and authoritative membership. `revalidate_ws_membership` enforces access JWT `exp` on established connections alongside server-driven 45s periodic revalidation across `dashboard`, `notifications`, `tasks`, and `tickets` WS routes; frontend WS helpers perform single deduplicated refresh-and-reconnect on expired tokens without loops or duplicate sockets, preserving `MandatoryActionProvider` sync.
  - **Secure Organization Invitations:** `users.py` stores SHA-256 `token_hash` (never plaintext), enforces single-use acceptance (`POST /users/invitations/accept`), recipient email match, expiry, revocation (`POST /users/invitations/{id}/revoke`), duplicate-pending prevention, no auto-verification, and no reactivation of revoked memberships (also blocked on join codes in `organizations.py`). `MANUAL_INVITATION_LINKS_ENABLED` defaults `False` pending lead approval (returns `503` while Brevo is deferred).
  - **Migrations Applied & Verified on Neon:** `026_auth_sessions_and_invitation_hardening` and `027_membership_backfill` applied (`alembic current`/`heads`: `027_membership_backfill`). Post-migration verification counts: `268` users (`268` active), `272` active memberships (`0` duplicates, `0` dangling references, `0` unexpected privilege escalations), `0` invitations, `0` remaining legacy users without memberships, `10` organizationless users unaffected by `027`.
  - **Authoritative Membership Enforcement:** `LEGACY_MEMBERSHIP_FALLBACK_ENABLED` is now `False` by default in `config.py` and `membership_auth.py`. All workspace authorization resolves strictly from persisted `Membership` records while preserving organizationless onboarding (`is_onboarding_or_profile_path`), multi-organization switching, and legacy role alias normalization.

- **Batch 11 — Database Optimization & Integrity (Applied & Verified on Neon):**
  - **Case-Insensitive Email Uniqueness & Integrity Constraints (`028_db_optimization_and_integrity`):** Verified `0` `LOWER(email)` duplicates and `0` duplicate `(project_id, user_id)` `project_members` rows on Neon before preparing migration `028`. Added `uq_users_email_lower` (`UNIQUE INDEX ON users (LOWER(email))`) and `uq_project_members_project_user` (`UniqueConstraint` on `project_members(project_id, user_id)`), with fail-fast duplicate guards and clean downgrade.
  - **Non-Redundant Query Indexes (`028` + `models.py`):** Added 17 missing indexes across `memberships`, `projects`, `project_members`, `tasks`, `tickets`, `ticket_comments`, `ticket_activities`, `task_comments`, `task_attachments`, `notifications`, `discussions`, and `discussion_comments`.
  - **Query Optimizations:** Converted `projects.py:list_projects`, `analytics.py:get_analytics_summary`, and `dashboard.py:get_dashboard_metrics` task/ticket counters from full ORM loading to SQL `COUNT`/`SUM`/`GROUP BY` aggregates; added `noload(...)` for unused `Ticket` `lazy="selectin"` relationships in `dashboard.py`, `tickets.py:get_ticket_stats`, and `sla.py`; removed legacy fallback queries when `LEGACY_MEMBERSHIP_FALLBACK_ENABLED=False` in `analytics.py` and `sla.py`; added SQL pagination (`COUNT` + `LIMIT/OFFSET`) in `notifications.py:list_notifications` (when user has no restricted-project exclusions) and `discussions.py:list_discussions`.
  - **Concurrency, Integrity & Pre-Migration Review Fixes:** Added `is_unique_constraint_violation` (`backend/app/utils/db_errors.py`) so `IntegrityError` handlers across `auth.py`, `organizations.py`, `projects.py`, `rca.py`, `tasks.py`, `tickets.py`, and `users.py` only map matching unique constraints to `400`/`409` duplicate responses and re-raise unrelated FK/NOT-NULL/constraint failures. Fixed `projects.py:create_project` and `update_project` to prevent new case-insensitive `(organization_id, LOWER(key))` duplicates (`409 duplicate_project_key` for explicit keys, suffix disambiguation for omitted keys, deduplicated `contributor_ids`) while preserving existing projects. Updated `tasks.py:create_task` to scan `Task.task_number` globally per prefix before nested-transaction retries.
  - **Deferred DB Uniqueness Constraint (`projects`):** Neon read-only verification confirmed `18` duplicate `(organization_id, LOWER(key))` groups affecting `36` of `125` project rows. All existing records are preserved; adding a DB-level `UNIQUE INDEX ON projects (organization_id, LOWER(key))` is deferred pending lead-approved data cleanup.
  - **Migration `028` Applied & Verified:** `028_db_optimization_and_integrity` executed cleanly on Neon (`alembic_version: 028_db_optimization_and_integrity`), with all `19/19` targeted indexes/unique constraints present (`uq_users_email_lower`, `uq_project_members_project_user`, and `17` query indexes) and `0` email/`project_members` duplicates.

- **Batch 12 — Automatic SLA Background Processing (Completed & Safety-Hardened):**
  - **Explicit Opt-In Scheduler (`backend/app/core/config.py`, `backend/app/main.py`, `backend/app/services/sla_scheduler.py`):** `SLA_BACKGROUND_MONITOR_ENABLED` defaults to `False` so development backends sharing Neon never write unintended background SLA notifications. Production deployments must explicitly set `SLA_BACKGROUND_MONITOR_ENABLED=True` (ideally on one dedicated scheduler worker, or with a direct non-pooled PostgreSQL URL). Configurable bounds: `SLA_MONITOR_INTERVAL_SECONDS` (`60s`), `SLA_MONITOR_INITIAL_DELAY_SECONDS` (`5.0s`), `SLA_MONITOR_BATCH_SIZE` (`200`), `SLA_MONITOR_MAX_BATCHES` (`50`), `SLA_MONITOR_ADVISORY_LOCK_ENABLED` (`True`), `SLA_MONITOR_LOCK_DATABASE_URL` (optional direct unpooled URL), and `SLA_MONITOR_LOCK_TIMEOUT_SECONDS` (`5.0s`).
  - **Neon Direct vs. Transaction-Pooled Safety Without Redis:** `SLABackgroundScheduler` detects transaction-pooled endpoints (`-pooler.` / `pgbouncer` / `pool_mode=transaction`) via `is_transaction_pooled_url` and **never** runs session-level `pg_try_advisory_lock` over PgBouncer/pooled connections. When a direct unpooled PostgreSQL URL (`SLA_MONITOR_LOCK_DATABASE_URL` or non-pooled `DATABASE_URL`) is present, it uses an isolated `NullPool` `AUTOCOMMIT` connection for `pg_try_advisory_lock`/`pg_advisory_unlock` with shielded unlock + connection invalidation on cancellation/timeout and engine disposal on shutdown. Otherwise it skips session advisory locks safely and relies on single-scheduler deployment, in-process `asyncio.Lock`, and atomic persistent `ticket_sla_alert_events` idempotency (`ON CONFLICT DO NOTHING`).
  - **Alert & Security Fixes (`backend/app/services/sla_alerts.py`):** Fixed `_resolve_org_sla_recipients` to respect authoritative active `Membership` records and block suspended/revoked/pending users when `LEGACY_MEMBERSHIP_FALLBACK_ENABLED=False`; gated cycle-1 legacy `Notification` deduplication strictly to `sla_cycle_version == 1`; ensured cursors advance only after clean dispatch and rollback occurs on cancellation/errors.

- **Batch 13 — Remaining V1 Functionalities (Implemented; Migration 029 Pending Approval):**
  - **Analytics CSV / XLSX / PDF Exports (`analytics_export.py`, `routes/analytics.py`, `AnalyticsExportModal.jsx`, `analyticsService.js`):** Added `openpyxl>=3.1.2` to both root `requirements.txt` and `backend/requirements.txt` for Excel `.xlsx` reports alongside ReportLab `.pdf` and UTF-8 BOM `.csv` exports. Enforces active `Membership`, `get_accessible_project_ids(..., allow_org_admin=False)`, SQL-pushed date-range filtering + `EXPORT_MAX_TICKETS=5000` resource bound, `report_type` (`full`, `tickets`, `sla_rca`, `workload`), formula-injection sanitization (`sanitize_spreadsheet_cell`), illegal XML control-char stripping for XLSX/PDF Unicode safety, HTML-escaped ReportLab Paragraphs, and honest empty-data/error states.
  - **Team / Squad Management (`models.py`, `029_add_teams_and_team_members.py`, `routes/teams.py`, `teamsService.js`, `GlobalPlusMenu.jsx`, `TeamMembersPage.jsx`, `CreateEditTeamModal.jsx`, `ManageTeamMembersModal.jsx`, `SquadsTabSection.jsx`):** Added persistent `Team` (`uq_teams_org_name_lower`) and `TeamMember` (`uq_team_members_team_user`) tables (migration `029` revising `028`, pre-migration Neon check passed, not yet applied to Neon), Owner/Admin CRUD & member management APIs (`populate_existing=True` + concurrent lead/member conflict handling) + active-member read access, `AuditLog` entries, strict tenant/active-membership enforcement without automatic restricted-project access or role elevation, and Stitch-aligned UI (`GlobalPlusMenu`, `TeamMembersPage`, `SquadsTabSection` reacting live to `'auth-user-updated'` org switching). Team deletion/archival and Manager/Lead write rules remain deferred pending lead approval.

---

## 3. Deferred Integrations

Do **not** implement fake workarounds, request credentials, or start these integrations unless explicitly approved:
- **AWS / Neon S3-Compatible Object Storage:** Storage adapter/connectivity and task attachment binary upload/download are deferred; local file storage remains in use.
- **Brevo Email Delivery:** Email sending, OTP/verification-link ownership confirmation, and email notifications are deferred; never fake email delivery.
- **Redis:** Distributed WebSocket, multi-worker pub/sub, and distributed rate limiting are deferred; preserve single-process real-time sync, process-local rate limiting, and polling fallbacks.
- **DNS Mail-Routing Checks:** Deferred (`dnspython` not installed; non-blocking cached MX/A/AAAA check with Null MX rejection and transient DNS failure tolerance recommended only when approved).

---

## 4. Remaining Development Roadmap

### Phase 1 (Pending Batches — Do Not Start Until Prompted)
- **Batch 13 Post-Completion Action:** Lead review & application of migration `029_add_teams_and_team_members` on Neon.
- **Batch 14 — Application Security & Performance Improvements**
- **Post-Batch 14:** Combined comprehensive manual testing, consolidated bug reporting, and targeted bug fixes.
- **Batch 15 — Complete Functional & Regression Testing**

### Phase 2 & Phase 3
- **Phase 2:** Deferred external integrations (S3-compatible object storage, Brevo, Redis), subject to approval and availability.
- **Phase 3:** Final integration testing, documentation, and development handover.
