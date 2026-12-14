# Live Workspace — Implementation Tracker

> Accurate Batch 20 implementation, verification, pending, and deferred status tracker across Live Workspace SaaS.
> Database Revision: `030_google_oauth_identity (head)` (applied on Neon PostgreSQL, verified read-only).

| Module / Capability | Implementation Status | Automated Verification (Isolated) | Live / Manual Verification Status |
| :--- | :--- | :--- | :--- |
| **Authentication, HttpOnly Cookies & Sessions** | Implemented (Batches 10A, 10B, 14, 15) | Passed (`test_auth_sessions_invitations_batch10b.py`, `test_security_perf_batch14.py`) | **10/10 Manual Tests Passed**; post-refresh console errors require inspection |
| **Email Validation & Brevo Verification / Reset** | Implemented (Batches 9, 16) | Passed (`test_brevo_email_batch16.py`) | **12/12 Manual Tests Passed** |
| **Google OAuth 2.0 / OIDC Sign-In & Account Linking** | Implemented (Batch 17) | Passed (7 tests, mocked Google provider) | **Blocked / Pending** (requires Google Cloud Console redirect URI configuration & live E2E check) |
| **Organizations, Onboarding, RBAC & Invitations** | Implemented (Batches 1, 10B, 13, 14, 16) | Passed (`test_membership_session_security.py`, `test_workspace_settings.py`, `test_brevo_email_batch16.py`) | **Partially Tested** (remaining onboarding, invite & tenant-isolation checks pending) |
| **Persistent Object Storage (Neon S3 & Local Dev)** | Implemented + Post-Commit Cleanup (Batch 18) | Passed (7 tests in `test_object_storage_batch18.py`, `MockS3Client`) | **Live Read/List Verified Only** (`HeadBucket`/`ListObjectsV2` 200); live upload/download/delete pending |
| **Projects, Tasks, Tickets & Discussions** | Implemented + BUG-007/BUG-008 + Redirect Sanitizer | Passed (`test_batch1`..`test_ticket_*`, `71/71` frontend) | **Batch 19 Paused** (remaining module-wise manual testing pending) |
| **SLA Engine, Background Scheduler & Alerts** | Implemented (Batches 3, 12) | Passed (`test_sla_batch3.py`, `test_sla_background_scheduler_batch12.py`, `test_sla_breach_consistency.py`) | Pending Batch 19 manual verification |
| **Root Cause Analysis (RCA) & Version History** | Implemented (Batch 2) | Passed (`test_rca_batch2.py`, `rcaPermissions.test.js`) | Pending Batch 19 manual verification |
| **Analytics Exports (CSV/XLSX/PDF) & Teams** | Implemented (Batch 13) | Passed (`test_exports_and_teams_batch13.py`, `test_team_members_route.py`) | Pending Batch 19 manual verification |
| **Mandatory Ticket Acknowledgment & WebSockets** | Implemented + BUG-007 Hardened (Batches 8, 15, BUG-007) | Passed (`test_db_connectivity_batch15.py`, `test_mandatory_ticket_ack_alerts.py`, `wsLifecycle.test.js`) | Pending full Batch 19 & post-refresh console check |
| **Production API Docs, Build & Deploy Config** | Updated (Batch 20: `DEBUG=true` & docs rejected in prod, `preDeployCommand`, `--workers 1`, `pillow`/`boto3` pinned) | Passed (`vite build`, `pip check`, `PROD_DOCS_DISABLED_EVEN_WITH_DEBUG_MUTATION_OK`) | **Pending** (deployment, secret rotation, prod DB cleanup & smoke test by lead) |

---

## Deferred & Explicit Pending Items

### Intentionally Deferred
- **Redis Pub/Sub & Distributed Rate Limiting:** Intentionally deferred by project lead. Backend must run as a **single Uvicorn worker (`--workers 1`)** so in-memory WebSocket rooms and process-local sliding-window rate limits operate consistently.
- **DNS MX Mail-Routing Checks (`dnspython`):** Deferred; syntax validation + Brevo verification confirm ownership.
- **Durable Background Email Queue:** Brevo email dispatch runs asynchronously inline without a persistent retry queue; delivery failures are logged/returned gracefully without rolling back business mutations.

### Explicit Pending Items Before Production Go-Live
1. Configure Google Cloud Console authorized redirect URIs (`https://<api-domain>/api/v1/auth/google/callback` and `http://localhost:8000/api/v1/auth/google/callback`) and run end-to-end Google Sign-In / account-linking tests.
2. Execute live Neon S3 upload, download, preview, replacement, and delete smoke tests to confirm `PutObject`/`GetObject`/`DeleteObject` bucket permissions.
3. Complete remaining organization onboarding, invitation, and cross-tenant isolation manual checks.
4. Resume and complete paused Batch 19 module-wise manual testing across Projects, Tasks, Tickets, SLA, RCA, Discussions, Files, Analytics, Audit Logs, Teams, and Settings.
5. Inspect browser console errors observed immediately after automatic token refresh.
6. Rotate production secrets/credentials, perform lead-managed production DB cleanup, deploy (`render.yaml` + Cloudflare Pages), and run post-deployment smoke tests.
7. Schedule breaking upgrade evaluation for `react-router-dom` (`v6` -> `v7`, `npm audit` reported 1 moderate / 1 high advisory; no breaking major upgrade applied in Batch 20).
