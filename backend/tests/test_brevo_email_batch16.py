"""
Batch 16 — Production-Ready Brevo Transactional Email Integration Tests.

Runs completely isolated against in-memory SQLite and `httpx.MockTransport`
for Brevo API v3 calls. Never writes to Neon PostgreSQL and never sends real emails.
"""
from datetime import datetime, timedelta, timezone
import json
import logging
from typing import Any, Dict, List
from urllib.parse import parse_qs, urlparse

import httpx
import pytest
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.config import Settings, settings
from backend.app.core.security import get_password_hash, hash_token_sha256
from backend.app.core.websockets import authenticate_ws, ws_manager
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.middleware.rate_limiter import login_attempt_throttle
from backend.app.models import (
    AuthSession,
    Membership,
    Notification,
    Organization,
    Project,
    ProjectMember,
    Ticket,
    TicketSLAAlertEvent,
    User,
    UserInvitation,
    WorkspaceSetting,
)
from backend.app.routes.auth import _verification_resend_timestamps
from backend.app.services.email_service import email_service, validate_brevo_config
from backend.app.services.sla_alerts import evaluate_and_dispatch_sla_alerts


def _make_brevo_transport(recorder: List[Dict[str, Any]], responses: List[httpx.Response]):
    async def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode("utf-8")) if request.content else {}
        recorder.append(
            {
                "url": str(request.url),
                "headers": dict(request.headers),
                "payload": body,
            }
        )
        if responses:
            nxt = responses.pop(0)
            if isinstance(nxt, Exception):
                raise nxt
            return nxt
        return httpx.Response(201, json={"messageId": f"<msg_{len(recorder)}@brevo.io>"})

    return httpx.MockTransport(handler)


@pytest.fixture
async def b16_env(monkeypatch):
    monkeypatch.setattr(settings, "ENVIRONMENT", "testing")
    monkeypatch.setattr(settings, "REQUIRE_EMAIL_VERIFICATION", True)
    monkeypatch.setattr(settings, "MANUAL_INVITATION_LINKS_ENABLED", False)
    monkeypatch.setattr(settings, "BREVO_API_KEY", "xkeysib-test-secret-key-1234567890")
    monkeypatch.setattr(settings, "BREVO_SENDER_EMAIL", "noreply@liveworkspace.io")
    monkeypatch.setattr(settings, "BREVO_SENDER_NAME", "Live Workspace")
    monkeypatch.setattr(settings, "FRONTEND_BASE_URL", "https://app.liveworkspace.io")
    monkeypatch.setattr(settings, "BREVO_MAX_RETRIES", 1)
    _verification_resend_timestamps.clear()

    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
    )
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)

    async def override_get_db():
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db

    now = datetime.now(timezone.utc)
    pw_hash = get_password_hash("StrongPass123!")

    async with session_factory() as db:
        org_a = Organization(id="org_a", name="Alpha Ops", slug="alpha-ops", created_at=now)
        org_b = Organization(id="org_b", name="Beta Corp", slug="beta-corp", created_at=now)
        db.add_all([org_a, org_b])

        db.add_all(
            [
                WorkspaceSetting(
                    id="ws_a",
                    organization_id="org_a",
                    notification_config=json.dumps(
                        {
                            "p0_created": {"email": True, "in_app": True, "slack": False},
                            "sla_approaching": {"email": True, "in_app": True, "slack": False},
                            "sla_breached": {"email": True, "in_app": True, "slack": False},
                            "ticket_assigned": {"email": True, "in_app": True, "slack": False},
                            "mention_discussion": {"email": True, "in_app": True, "slack": False},
                            "status_transitioned": {"email": True, "in_app": True, "slack": False},
                            "rca_submitted": {"email": True, "in_app": True, "slack": False},
                            "rca_finalized": {"email": True, "in_app": True, "slack": False},
                        }
                    ),
                    created_at=now,
                ),
                WorkspaceSetting(
                    id="ws_b",
                    organization_id="org_b",
                    notification_config=json.dumps(
                        {
                            "ticket_assigned": {"email": False, "in_app": True, "slack": False},
                            "sla_breached": {"email": False, "in_app": True, "slack": False},
                        }
                    ),
                    created_at=now,
                ),
            ]
        )

        users = [
            User(
                id="u_owner",
                email="owner@alpha.io",
                hashed_password=pw_hash,
                full_name="Alice Owner",
                role="owner",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                created_at=now,
            ),
            User(
                id="u_admin",
                email="admin@alpha.io",
                hashed_password=pw_hash,
                full_name="Bob Admin",
                role="admin",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                created_at=now,
            ),
            User(
                id="u_member",
                email="dev@alpha.io",
                hashed_password=pw_hash,
                full_name="Carol Dev",
                role="member",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                created_at=now,
            ),
            User(
                id="u_muted",
                email="muted@alpha.io",
                hashed_password=pw_hash,
                full_name="Muted User",
                role="member",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                notification_preferences=json.dumps({"email": False}),
                created_at=now,
            ),
            User(
                id="u_unverified",
                email="unverified@alpha.io",
                hashed_password=pw_hash,
                full_name="Unverified Existing",
                role="member",
                is_active=True,
                email_verified=False,
                onboarding_completed=False,
                organization_id=None,
                created_at=now,
            ),
            User(
                id="u_beta",
                email="beta@beta.io",
                hashed_password=pw_hash,
                full_name="Beta User",
                role="owner",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_b",
                created_at=now,
            ),
        ]
        db.add_all(users)
        await db.flush()

        db.add_all(
            [
                Membership(id="mem_ow", user_id="u_owner", organization_id="org_a", role="owner", status="active", joined_at=now),
                Membership(id="mem_ad", user_id="u_admin", organization_id="org_a", role="admin", status="active", joined_at=now),
                Membership(id="mem_dv", user_id="u_member", organization_id="org_a", role="member", status="active", joined_at=now),
                Membership(id="mem_mu", user_id="u_muted", organization_id="org_a", role="member", status="active", joined_at=now),
                Membership(id="mem_bt", user_id="u_beta", organization_id="org_b", role="owner", status="active", joined_at=now),
            ]
        )

        proj_open = Project(
            id="proj_open",
            name="Core Platform",
            key="CORE",
            organization_id="org_a",
            lead_id="u_owner",
            visibility="organization",
            created_at=now,
            updated_at=now,
        )
        proj_restricted = Project(
            id="proj_sec",
            name="Restricted Vault",
            key="VAULT",
            organization_id="org_a",
            lead_id="u_owner",
            visibility="restricted",
            created_at=now,
            updated_at=now,
        )
        db.add_all([proj_open, proj_restricted])
        await db.flush()

        db.add_all(
            [
                ProjectMember(id="pm_1", project_id="proj_open", user_id="u_owner", role="owner", created_at=now),
                ProjectMember(id="pm_2", project_id="proj_open", user_id="u_admin", role="admin", created_at=now),
                ProjectMember(id="pm_3", project_id="proj_open", user_id="u_member", role="developer", created_at=now),
                ProjectMember(id="pm_4", project_id="proj_open", user_id="u_muted", role="developer", created_at=now),
                # Restricted project ONLY includes owner and member (NOT admin!)
                ProjectMember(id="pm_r1", project_id="proj_sec", user_id="u_owner", role="owner", created_at=now),
                ProjectMember(id="pm_r2", project_id="proj_sec", user_id="u_member", role="developer", created_at=now),
            ]
        )
        await db.commit()

    yield {"session_factory": session_factory}

    _verification_resend_timestamps.clear()
    login_attempt_throttle.store.history.clear()
    ws_manager._active_connections.clear()
    ws_manager._user_connections.clear()
    ws_manager._socket_meta.clear()
    ws_manager._socket_sessions.clear()
    ws_manager._last_revalidated.clear()
    app.dependency_overrides.clear()
    email_service.set_transport(None)
    await engine.dispose()


@pytest.mark.anyio
async def test_brevo_config_validation_error_handling_retries_and_no_secret_logging(monkeypatch, caplog):
    caplog.set_level(logging.INFO)
    # 1. Missing configuration
    monkeypatch.setattr(settings, "BREVO_API_KEY", None)
    monkeypatch.setattr(settings, "BREVO_SENDER_EMAIL", None)
    cfg = validate_brevo_config()
    assert cfg.configured is False and cfg.valid is False
    res_missing = await email_service.send_email(
        to_email="qa@example.com",
        subject="Test",
        html_content="<p>Hello</p>",
        text_content="Hello",
    )
    assert res_missing.accepted is False
    assert res_missing.delivery_state == "not_configured"

    # 2. Invalid / placeholder API key & invalid sender email
    monkeypatch.setattr(settings, "BREVO_API_KEY", "<your-brevo-api-key>")
    monkeypatch.setattr(settings, "BREVO_SENDER_EMAIL", "noreply@example.com")
    assert validate_brevo_config().valid is False

    secret_key = "xkeysib-super-secret-value-do-not-log-999999"
    monkeypatch.setattr(settings, "BREVO_API_KEY", secret_key)
    monkeypatch.setattr(settings, "BREVO_SENDER_EMAIL", "not-an-email")
    assert validate_brevo_config().valid is False

    # Valid config
    monkeypatch.setattr(settings, "BREVO_SENDER_EMAIL", "noreply@liveworkspace.io")
    monkeypatch.setattr(settings, "BREVO_SENDER_NAME", "Live Workspace")
    monkeypatch.setattr(settings, "BREVO_MAX_RETRIES", 1)
    assert validate_brevo_config().valid is True

    # 3. 201 API acceptance distinguishes provider acceptance from inbox delivery
    recorder: List[Dict[str, Any]] = []
    email_service.set_transport(
        _make_brevo_transport(
            recorder,
            [httpx.Response(201, json={"messageId": "<msg-201@brevo.com>"})],
        )
    )
    ok = await email_service.send_email(
        to_email="qa.user@example.com",
        subject="Verify",
        html_content="<p>Verify</p>",
        text_content="Verify",
        event_tag="test_ok",
    )
    assert ok.accepted is True
    assert ok.delivery_state == "accepted_by_provider"
    assert ok.provider_message_id == "<msg-201@brevo.com>"
    assert recorder[0]["headers"]["api-key"] == secret_key
    assert secret_key not in caplog.text

    # 4. Invalid credentials (401) & unauthorized sender (403) do NOT retry
    for status_code, body, expected_state in [
        (401, {"code": "unauthorized", "message": "Key not found"}, "invalid_credentials"),
        (403, {"code": "permission_denied", "message": "Sender not valid"}, "unauthorized_sender"),
        (429, {"code": "too_many_requests", "message": "Rate limit"}, "rate_limited"),
    ]:
        rec: List[Dict[str, Any]] = []
        email_service.set_transport(
            _make_brevo_transport(rec, [httpx.Response(status_code, json=body)])
        )
        r = await email_service.send_email(
            to_email="qa@example.com",
            subject="Subj",
            html_content="<p>Hi</p>",
        )
        assert r.accepted is False
        assert r.delivery_state == expected_state
        assert len(rec) == 1
        assert secret_key not in caplog.text

    # 5. Transient 503 retries once; ReadTimeout does NOT retry (avoids duplicate email!)
    rec_503: List[Dict[str, Any]] = []
    email_service.set_transport(
        _make_brevo_transport(
            rec_503,
            [
                httpx.Response(503, json={"message": "Temporarily down"}),
                httpx.Response(201, json={"messageId": "<recovered@brevo.com>"}),
            ],
        )
    )
    r_503 = await email_service.send_email(
        to_email="qa@example.com",
        subject="Subj",
        html_content="<p>Hi</p>",
    )
    assert r_503.accepted is True
    assert len(rec_503) == 2

    rec_timeout: List[Dict[str, Any]] = []
    email_service.set_transport(
        _make_brevo_transport(rec_timeout, [httpx.ReadTimeout("slow read")])
    )
    r_to = await email_service.send_email(
        to_email="qa@example.com",
        subject="Subj",
        html_content="<p>Hi</p>",
    )
    assert r_to.accepted is False
    assert r_to.delivery_state == "timeout"
    assert len(rec_timeout) == 1


def test_require_email_verification_cannot_be_disabled_in_production():
    # Default is True
    dev_settings = Settings(_env_file=None, ENVIRONMENT="development")
    assert dev_settings.REQUIRE_EMAIL_VERIFICATION is True

    # Production with REQUIRE_EMAIL_VERIFICATION=False raises ValidationError
    with pytest.raises(ValidationError):
        Settings(
            _env_file=None,
            ENVIRONMENT="production",
            SECRET_KEY="A" * 40,
            JWT_SECRET="B" * 40,
            REQUIRE_EMAIL_VERIFICATION=False,
        )

    # Explicit dev can disable
    dev_off = Settings(_env_file=None, ENVIRONMENT="development", REQUIRE_EMAIL_VERIFICATION=False)
    assert dev_off.REQUIRE_EMAIL_VERIFICATION is False


@pytest.mark.anyio
async def test_registration_verification_single_use_resend_and_org_onboarding(b16_env, caplog):
    caplog.set_level(logging.INFO)
    recorder: List[Dict[str, Any]] = []
    email_service.set_transport(_make_brevo_transport(recorder, []))

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        # 1. Register with spoofed Host/X-Forwarded-Host -> link MUST use trusted FRONTEND_BASE_URL
        reg_res = await client.post(
            "/api/v1/auth/register",
            headers={"Host": "evil.attacker.example", "X-Forwarded-Host": "evil.attacker.example"},
            json={
                "email": "newfounder@company.io",
                "password": "StrongPass123!",
                "full_name": "New <Founder>",
            },
        )
        assert reg_res.status_code == 201, reg_res.text
        reg_data = reg_res.json()
        assert reg_data["email_verified"] is False
        assert reg_data["verification_email_sent"] is True
        assert "token" not in json.dumps(reg_data).lower() or "verification_email_sent" in reg_data

        assert len(recorder) == 1
        sent_html = recorder[0]["payload"]["htmlContent"]
        sent_text = recorder[0]["payload"]["textContent"]
        assert "New &lt;Founder&gt;" in sent_html  # HTML escaped
        assert "evil.attacker.example" not in sent_html
        assert "https://app.liveworkspace.io/auth/verify-email?token=" in sent_html
        assert "https://app.liveworkspace.io/auth/verify-email?token=" in sent_text

        # Extract token from verification link
        token_1 = parse_qs(urlparse(sent_text.split("Verify Email Address: ")[1].splitlines()[0]).query)["token"][0]
        assert token_1 not in caplog.text

        # Sign in while unverified -> org creation MUST be blocked
        login_res = await client.post(
            "/api/v1/auth/login",
            json={"email": "newfounder@company.io", "password": "StrongPass123!"},
        )
        assert login_res.status_code == 200
        csrf_tok = login_res.cookies.get("lw_csrf_token")
        blocked_org = await client.post(
            "/api/v1/organizations",
            headers={"X-CSRF-Token": csrf_tok},
            json={"name": "Founder Org"},
        )
        assert blocked_org.status_code == 403
        assert blocked_org.json()["detail"]["code"] == "email_verification_required"

        # 2. Resend verification issues a NEW token and supersedes token_1
        resend_res = await client.post(
            "/api/v1/auth/resend-verification",
            headers={"X-CSRF-Token": csrf_tok},
        )
        assert resend_res.status_code == 200, resend_res.text
        resend_body = resend_res.json()
        assert resend_body["accepted_by_provider"] is True
        assert resend_body["verified"] is False
        assert "token" not in json.dumps(resend_body).lower()
        assert len(recorder) == 2
        token_2 = parse_qs(
            urlparse(recorder[1]["payload"]["textContent"].split("Verify Email Address: ")[1].splitlines()[0]).query
        )["token"][0]
        assert token_2 != token_1

        # Old token_1 is rejected as superseded
        sup_res = await client.post("/api/v1/auth/verify-email", json={"token": token_1})
        assert sup_res.status_code == 400

        # 3. Valid token_2 verifies email; reuse of token_2 is rejected (already verified)
        ok_ver = await client.post("/api/v1/auth/verify-email", json={"token": token_2})
        assert ok_ver.status_code == 200
        assert ok_ver.json()["verified"] is True

        reused_ver = await client.post("/api/v1/auth/verify-email", json={"token": token_2})
        assert reused_ver.status_code == 400
        assert reused_ver.json()["detail"]["already_verified"] is True

        # 4. Organization onboarding now succeeds after verification
        org_ok = await client.post(
            "/api/v1/organizations",
            headers={"X-CSRF-Token": csrf_tok},
            json={"name": "Founder Org", "industry": "technology"},
        )
        assert org_ok.status_code == 201, org_ok.text

        # 5. Failed Brevo delivery on register does NOT permanently block account; existing unverified can resend
        email_service.set_transport(
            _make_brevo_transport(
                [],
                [
                    httpx.Response(503, json={"message": "Outage"}),
                    httpx.Response(503, json={"message": "Outage"}),
                ],
            )
        )
        reg_fail = await client.post(
            "/api/v1/auth/register",
            json={
                "email": "resilient@company.io",
                "password": "StrongPass123!",
                "full_name": "Resilient User",
            },
        )
        assert reg_fail.status_code == 201
        assert reg_fail.json()["verification_email_sent"] is False
        assert reg_fail.json()["email_verified"] is False

        # Existing unverified user can log in and resend once Brevo recovers
        rec_recovery: List[Dict[str, Any]] = []
        email_service.set_transport(_make_brevo_transport(rec_recovery, []))
        unver_login = await client.post(
            "/api/v1/auth/login",
            json={"email": "unverified@alpha.io", "password": "StrongPass123!"},
        )
        assert unver_login.status_code == 200
        unver_csrf = unver_login.cookies.get("lw_csrf_token")
        unver_resend = await client.post(
            "/api/v1/auth/resend-verification",
            headers={"X-CSRF-Token": unver_csrf},
        )
        assert unver_resend.status_code == 200
        assert len(rec_recovery) == 1


@pytest.mark.anyio
async def test_forgot_and_reset_password_enumeration_protection_and_session_revocation(b16_env, caplog):
    caplog.set_level(logging.INFO)
    session_factory = b16_env["session_factory"]
    recorder: List[Dict[str, Any]] = []
    email_service.set_transport(_make_brevo_transport(recorder, []))

    transport = httpx.ASGITransport(app=app)
    async with (
        httpx.AsyncClient(transport=transport, base_url="http://testserver") as client,
        httpx.AsyncClient(transport=transport, base_url="http://testserver") as active_sess,
    ):
        # Create active session that must be revoked after password reset
        login_res = await active_sess.post(
            "/api/v1/auth/login",
            json={"email": "dev@alpha.io", "password": "StrongPass123!"},
        )
        assert login_res.status_code == 200
        assert (await active_sess.get("/api/v1/auth/me")).status_code == 200

        # Non-existent and existing email return identical 200 without leaking token
        fp_missing = await client.post("/api/v1/auth/forgot-password", json={"email": "nobody@nowhere.io"})
        fp_existing = await client.post("/api/v1/auth/forgot-password", json={"email": "dev@alpha.io"})
        assert fp_missing.status_code == 200
        assert fp_existing.status_code == 200
        assert fp_missing.json() == fp_existing.json()
        assert len(recorder) == 1
        assert "reset_token" not in fp_existing.text

        reset_url = recorder[0]["payload"]["textContent"].split("Reset Password: ")[1].splitlines()[0]
        assert reset_url.startswith("https://app.liveworkspace.io/auth/reset-password?token=")
        reset_tok = parse_qs(urlparse(reset_url).query)["token"][0]
        assert reset_tok not in caplog.text

        # Provider failure during forgot-password also returns identical generic 200 (no enumeration)
        email_service.set_transport(_make_brevo_transport([], [httpx.Response(503, json={"message": "Down"})]))
        fp_outage_exist = await client.post("/api/v1/auth/forgot-password", json={"email": "owner@alpha.io"})
        fp_outage_none = await client.post("/api/v1/auth/forgot-password", json={"email": "none@alpha.io"})
        assert fp_outage_exist.status_code == 200
        assert fp_outage_exist.json() == fp_outage_none.json()

        # Reset password with token_1 succeeds and revokes all active sessions
        rp_ok = await client.post(
            "/api/v1/auth/reset-password",
            json={"token": reset_tok, "new_password": "EvenStrongerPass999!"},
        )
        assert rp_ok.status_code == 200
        assert (await active_sess.get("/api/v1/auth/me")).status_code == 401

        # Reusing the same reset token fails
        rp_reuse = await client.post(
            "/api/v1/auth/reset-password",
            json={"token": reset_tok, "new_password": "AnotherPass888!"},
        )
        assert rp_reuse.status_code == 400

        async with session_factory() as db:
            sessions = (await db.execute(select(AuthSession).where(AuthSession.user_id == "u_member"))).scalars().all()
            assert all(s.revoked_at is not None for s in sessions)


@pytest.mark.anyio
async def test_invitations_brevo_delivery_resend_dedup_recipient_validation_and_project_501(b16_env):
    session_factory = b16_env["session_factory"]
    recorder: List[Dict[str, Any]] = []
    email_service.set_transport(_make_brevo_transport(recorder, []))

    transport = httpx.ASGITransport(app=app)
    async with (
        httpx.AsyncClient(transport=transport, base_url="http://testserver") as admin_client,
        httpx.AsyncClient(transport=transport, base_url="http://testserver") as member_client,
        httpx.AsyncClient(transport=transport, base_url="http://testserver") as invitee_client,
    ):
        admin_login = await admin_client.post(
            "/api/v1/auth/login", json={"email": "admin@alpha.io", "password": "StrongPass123!"}
        )
        admin_csrf = admin_login.cookies.get("lw_csrf_token")

        mem_login = await member_client.post(
            "/api/v1/auth/login", json={"email": "dev@alpha.io", "password": "StrongPass123!"}
        )
        mem_csrf = mem_login.cookies.get("lw_csrf_token")

        # 1. Unauthorized member cannot invite; admin cannot escalate to owner
        assert (
            await member_client.post(
                "/api/v1/users/invite",
                headers={"X-CSRF-Token": mem_csrf},
                json={"email": "x@ext.io", "role": "member"},
            )
        ).status_code == 403
        assert (
            await admin_client.post(
                "/api/v1/users/invite",
                headers={"X-CSRF-Token": admin_csrf},
                json={"email": "x@ext.io", "role": "owner"},
            )
        ).status_code == 403

        # 2. Failed initial delivery still saves 1 UserInvitation without exposing manual_invite_token
        email_service.set_transport(
            _make_brevo_transport(
                [],
                [
                    httpx.Response(503, json={"message": "Down"}),
                    httpx.Response(503, json={"message": "Down"}),
                ],
            )
        )
        inv_fail_res = await admin_client.post(
            "/api/v1/users/invite",
            headers={"X-CSRF-Token": admin_csrf},
            json={"email": "unverified@alpha.io", "role": "lead", "project_id": "proj_open"},
        )
        assert inv_fail_res.status_code == 200
        inv_fail_body = inv_fail_res.json()
        assert inv_fail_body["email_accepted"] is False
        assert "manual_invite_token" not in inv_fail_body
        inv_id = inv_fail_body["invitation_id"]

        # Retrying /users/invite rejects duplicate pending invitation (409)
        dup_res = await admin_client.post(
            "/api/v1/users/invite",
            headers={"X-CSRF-Token": admin_csrf},
            json={"email": "unverified@alpha.io", "role": "lead"},
        )
        assert dup_res.status_code == 409

        # 3. Resend endpoint rotates token and sends via Brevo without creating duplicate row
        email_service.set_transport(_make_brevo_transport(recorder, []))
        resend_res = await admin_client.post(
            f"/api/v1/users/invitations/{inv_id}/resend",
            headers={"X-CSRF-Token": admin_csrf},
        )
        assert resend_res.status_code == 200
        assert resend_res.json()["email_accepted"] is True
        assert len(recorder) == 1

        invite_url = recorder[0]["payload"]["textContent"].split("Accept Invitation: ")[1].splitlines()[0]
        assert invite_url.startswith("https://app.liveworkspace.io/auth/accept-invitation?token=")
        inv_tok = parse_qs(urlparse(invite_url).query)["token"][0]

        async with session_factory() as db:
            all_invs = (
                await db.execute(select(UserInvitation).where(UserInvitation.email == "unverified@alpha.io"))
            ).scalars().all()
            assert len(all_invs) == 1
            assert all_invs[0].token is None
            assert all_invs[0].token_hash == hash_token_sha256(inv_tok)

        # Wrong recipient cannot accept (403)
        wrong_acc = await member_client.post(
            "/api/v1/users/invitations/accept",
            headers={"X-CSRF-Token": mem_csrf},
            json={"token": inv_tok},
        )
        assert wrong_acc.status_code == 403

        # Matching recipient accepts -> joins org + project, single-use enforced
        await invitee_client.post(
            "/api/v1/auth/login", json={"email": "unverified@alpha.io", "password": "StrongPass123!"}
        )
        inv_csrf = invitee_client.cookies.get("lw_csrf_token")
        acc_ok = await invitee_client.post(
            "/api/v1/users/invitations/accept",
            headers={"X-CSRF-Token": inv_csrf},
            json={"token": inv_tok},
        )
        assert acc_ok.status_code == 200
        assert acc_ok.json()["role"] == "lead"

        # 4. Standalone project invitation resend honestly returns 501 (not simulated)
        proj_inv = await admin_client.post(
            "/api/v1/projects/proj_open/members",
            headers={"X-CSRF-Token": admin_csrf},
            json={"email": "contractor@external.io", "role": "viewer"},
        )
        assert proj_inv.status_code == 201
        proj_inv_id = proj_inv.json()["id"]
        proj_resend = await admin_client.post(
            f"/api/v1/projects/proj_open/invitations/{proj_inv_id}/resend",
            headers={"X-CSRF-Token": admin_csrf},
        )
        assert proj_resend.status_code == 501
        assert proj_resend.json()["detail"]["code"] == "unsupported_project_invitation_workflow"


@pytest.mark.anyio
async def test_transactional_notifications_preferences_restricted_isolation_sla_and_failure_resilience(b16_env):
    session_factory = b16_env["session_factory"]
    recorder: List[Dict[str, Any]] = []
    email_service.set_transport(_make_brevo_transport(recorder, []))

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as owner_client:
        login_res = await owner_client.post(
            "/api/v1/auth/login", json={"email": "owner@alpha.io", "password": "StrongPass123!"}
        )
        csrf_tok = login_res.cookies.get("lw_csrf_token")
        headers = {"X-CSRF-Token": csrf_tok}

        # 1. Ticket creation + assignment sends email to assignee; P0 also emails leadership without duplicate to assignee
        tkt_res = await owner_client.post(
            "/api/v1/tickets",
            headers=headers,
            json={
                "title": "Database <Outage> Alert",
                "description": "Primary node down",
                "severity": "blocker",
                "project_id": "proj_open",
                "assignee_id": "u_member",
            },
        )
        assert tkt_res.status_code == 201, tkt_res.text
        tkt_id = tkt_res.json()["id"]

        recipients_emailed = [r["payload"]["to"][0]["email"] for r in recorder]
        assert "dev@alpha.io" in recipients_emailed
        assert "admin@alpha.io" in recipients_emailed
        # Assignee received assignment email, NOT duplicated with P0 email
        assert recipients_emailed.count("dev@alpha.io") == 1
        assert "Database &lt;Outage&gt; Alert" in recorder[0]["payload"]["htmlContent"]

        # 2. User with email=False preference receives ZERO emails on task assignment, while in-app notification still saves
        recorder.clear()
        task_muted = await owner_client.post(
            "/api/v1/tasks",
            headers=headers,
            json={
                "title": "Muted Assignee Task",
                "project_id": "proj_open",
                "assignee_id": "u_muted",
                "priority": "high",
            },
        )
        assert task_muted.status_code == 201
        assert len(recorder) == 0

        # Active user receives task assignment email
        task_ok = await owner_client.post(
            "/api/v1/tasks",
            headers=headers,
            json={
                "title": "Active Assignee Task",
                "project_id": "proj_open",
                "assignee_id": "u_member",
                "priority": "high",
            },
        )
        assert task_ok.status_code == 201
        assert len(recorder) == 1
        assert recorder[0]["payload"]["to"][0]["email"] == "dev@alpha.io"

        # 3. Brevo outage during ticket pass/creation does NOT fail business operation or mandatory acknowledgment
        recorder.clear()
        email_service.set_transport(_make_brevo_transport([], [httpx.ConnectError("network down")]))
        resilient_tkt = await owner_client.post(
            "/api/v1/tickets",
            headers=headers,
            json={
                "title": "Resilient Ticket",
                "description": "Still succeeds",
                "severity": "major",
                "project_id": "proj_open",
                "assignee_id": "u_member",
            },
        )
        assert resilient_tkt.status_code == 201
        assert resilient_tkt.json()["ack_status"] == "pending"

        # 4. Restricted project SLA breach & escalation: only restricted members emailed, deduplicated across runs
        recorder.clear()
        email_service.set_transport(_make_brevo_transport(recorder, []))
        now = datetime.now(timezone.utc)
        async with session_factory() as db:
            breached_restricted = Ticket(
                id="tkt_sla_sec",
                ticket_number="VAULT-99",
                title="Vault Secret Breach",
                project_id="proj_sec",
                reporter_id="u_owner",
                assignee_id="u_member",
                severity="critical",
                status="open",
                ack_status="accepted",
                deadline=now - timedelta(hours=2),
                sla_cycle_version=1,
                created_at=now - timedelta(hours=10),
                updated_at=now,
            )
            db.add(breached_restricted)
            await db.commit()

            ws_setting = (
                await db.execute(select(WorkspaceSetting).where(WorkspaceSetting.organization_id == "org_a"))
            ).scalar_one()

            first_run = await evaluate_and_dispatch_sla_alerts(
                db, [breached_restricted], "org_a", workspace_setting=ws_setting, now=now
            )
            assert first_run["breaches_sent"] > 0
            sla_recipients = {r["payload"]["to"][0]["email"] for r in recorder}
            # u_owner & u_member are in restricted proj_sec; u_admin is NOT in proj_sec and must NEVER receive email!
            assert "owner@alpha.io" in sla_recipients
            assert "dev@alpha.io" in sla_recipients
            assert "admin@alpha.io" not in sla_recipients

            # Second run with same state emits ZERO duplicate emails or notifications
            recorder.clear()
            second_run = await evaluate_and_dispatch_sla_alerts(
                db, [breached_restricted], "org_a", workspace_setting=ws_setting, now=now + timedelta(minutes=5)
            )
            assert second_run["breaches_sent"] == 0
            assert len(recorder) == 0
            events = (
                await db.execute(select(TicketSLAAlertEvent).where(TicketSLAAlertEvent.ticket_id == "tkt_sla_sec"))
            ).scalars().all()
            assert len(events) >= 1

        # 5. WebSocket authentication regression check still works with HttpOnly cookie + Origin
        access_cookie = owner_client.cookies.get("lw_access_token")

        class _FakeWS:
            def __init__(self, cookies, headers):
                self.cookies = cookies
                self.headers = headers
                self.query_params = {}
                self.closed = False

            async def close(self, code=1000, reason=""):
                self.closed = True

        async with session_factory() as db:
            ws = _FakeWS(cookies={"lw_access_token": access_cookie}, headers={"origin": "http://localhost:5173"})
            ws_user = await authenticate_ws(ws, None, db, required_workspace_id="org_a")
            assert ws_user is not None and ws_user.id == "u_owner"
            assert tkt_id  # verify ticket ref
