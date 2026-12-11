"""
Isolated Backend Tests: Batch 14 Final Security and Performance Hardening.

Uses isolated in-memory SQLite databases and temporary directories;
never connects to or writes against shared Neon PostgreSQL.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

import httpx
import pytest
import pytest_asyncio
from sqlalchemy import event, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.config import settings
from backend.app.core.security import create_access_token, get_password_hash
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import (
    AuthRefreshToken,
    AuthSession,
    Discussion,
    Membership,
    Organization,
    Project,
    ProjectActivity,
    Ticket,
    TicketAttachment,
    User,
)


def _hdr(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


@pytest_asyncio.fixture()
async def b14_env(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "UPLOAD_DIR", str(tmp_path / "uploads"))
    monkeypatch.setattr(settings, "ATTACHMENT_UPLOAD_DIR", str(tmp_path / "uploads" / "ticket_attachments"))
    monkeypatch.setattr(settings, "LEGACY_MEMBERSHIP_FALLBACK_ENABLED", False)

    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
    )
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)

    async def _override_get_db():
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = _override_get_db
    now = datetime.now(timezone.utc)
    pw_hash = get_password_hash("StrongPass123!")

    async with session_factory() as db:
        o1 = Organization(id="org14_a", name="Org Fourteen Alpha", slug="org14-alpha")
        db.add(o1)
        await db.flush()

        users = [
            User(
                id="u14_owner",
                email="owner14@corp.io",
                hashed_password=pw_hash,
                full_name="Owner 14",
                role="owner",
                organization_id="org14_a",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                created_at=now,
            ),
            User(
                id="u14_active",
                email="active14@corp.io",
                hashed_password=pw_hash,
                full_name="Active Member 14",
                role="member",
                organization_id="org14_a",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                created_at=now,
            ),
            # Legacy user with User.organization_id set but NO Membership row
            User(
                id="u14_legacy_nomem",
                email="legacy14@corp.io",
                hashed_password=pw_hash,
                full_name="Legacy No Membership",
                role="member",
                organization_id="org14_a",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                created_at=now,
            ),
            # Suspended user whose User.organization_id still points to org14_a
            User(
                id="u14_suspended",
                email="suspended14@corp.io",
                hashed_password=pw_hash,
                full_name="Suspended Member",
                role="member",
                organization_id="org14_a",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                created_at=now,
            ),
        ]
        db.add_all(users)
        await db.flush()

        db.add_all([
            Membership(user_id="u14_owner", organization_id="org14_a", role="owner", status="active", joined_at=now),
            Membership(user_id="u14_active", organization_id="org14_a", role="member", status="active", joined_at=now),
            Membership(user_id="u14_suspended", organization_id="org14_a", role="member", status="suspended", joined_at=now),
            AuthSession(id="s14_o", user_id="u14_owner", created_at=now, last_used_at=now, expires_at=now + timedelta(days=1)),
        ])

        p1 = Project(
            id="p14_open",
            name="Project 14",
            key="P14",
            organization_id="org14_a",
            lead_id="u14_owner",
            visibility="organization",
            created_at=now,
            updated_at=now,
        )
        db.add(p1)
        await db.flush()

        t_recent = Ticket(
            id="t14_recent",
            ticket_number="P14-1",
            title="Recent ticket",
            description="Inside reporting window",
            severity="major",
            status="open",
            project_id="p14_open",
            reporter_id="u14_owner",
            assignee_id="u14_active",
            created_at=now - timedelta(days=1),
            updated_at=now,
        )
        t_old = Ticket(
            id="t14_old",
            ticket_number="P14-2",
            title="Very old historical ticket",
            description="Outside week reporting window",
            severity="minor",
            status="closed",
            project_id="p14_open",
            reporter_id="u14_owner",
            assignee_id="u14_active",
            created_at=now - timedelta(days=90),
            updated_at=now - timedelta(days=89),
        )
        db.add_all([t_recent, t_old])
        await db.flush()

        # Project activities for /audit-logs/summary-legacy limit verification
        for i in range(4):
            db.add(
                ProjectActivity(
                    id=f"act14_{i}",
                    project_id="p14_open",
                    actor_id="u14_owner",
                    action="task_created",
                    category="tasks",
                    target_type="task",
                    target_id=f"task14_{i}",
                    target_title=f"Task {i}",
                    details=f"Created item {i}",
                    created_at=now - timedelta(minutes=i),
                )
            )

        disc = Discussion(
            id="d14_1",
            project_id="p14_open",
            author_id="u14_owner",
            title="Attachment Test Discussion",
            content="Body",
            category="general",
            created_at=now,
        )
        db.add(disc)
        await db.flush()

        att_dir = tmp_path / "uploads" / "ticket_attachments"
        att_dir.mkdir(parents=True, exist_ok=True)
        (att_dir / "t14_safe.txt").write_text("hello ticket", encoding="utf-8")
        (att_dir / "d14_safe.txt").write_text("hello discussion", encoding="utf-8")

        db.add_all([
            TicketAttachment(
                id="att14_t",
                ticket_id="t14_recent",
                uploader_id="u14_owner",
                filename="t14_safe.txt",
                original_name='evil"\r\nX-Injected: 1.txt',
                stored_name="t14_safe.txt",
                content_type="text/plain",
                size_bytes=12,
                created_at=now,
            ),
            TicketAttachment(
                id="att14_d",
                discussion_id="d14_1",
                uploader_id="u14_owner",
                filename="d14_safe.txt",
                original_name='sub/../../quote"bad\nline.txt',
                stored_name="d14_safe.txt",
                content_type="text/plain",
                size_bytes=16,
                created_at=now,
            ),
        ])
        await db.commit()

    yield {
        "engine": engine,
        "session_factory": session_factory,
        "owner_token": create_access_token(
            "u14_owner",
            role="owner",
            org_id="org14_a",
            email="owner14@corp.io",
            session_id="s14_o",
            token_version=0,
        ),
    }

    app.dependency_overrides.clear()
    await engine.dispose()


@pytest.mark.asyncio
async def test_refresh_only_csrf_mismatch_blocked_without_burning_refresh_token(b14_env):
    sf = b14_env["session_factory"]

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
        login_res = await client.post(
            "/api/v1/auth/login",
            json={"email": "owner14@corp.io", "password": "StrongPass123!"},
        )
        assert login_res.status_code == 200, login_res.text
        valid_csrf = client.cookies.get(settings.AUTH_COOKIE_CSRF_NAME)
        refresh_cookie = client.cookies.get(settings.AUTH_COOKIE_REFRESH_NAME)
        assert valid_csrf and refresh_cookie

    # Simulate browser state when lw_access_token cookie has expired/vanished, leaving only lw_refresh_token.
    # An attacker sends a forged/other-session CSRF cookie + matching X-CSRF-Token header.
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as attack_client:
        forged_csrf = "forged-cross-session-csrf-value"
        attack_client.cookies.set(settings.AUTH_COOKIE_REFRESH_NAME, refresh_cookie)
        attack_client.cookies.set(settings.AUTH_COOKIE_CSRF_NAME, forged_csrf)

        bad_refresh = await attack_client.post(
            "/api/v1/auth/refresh-token",
            headers={"Origin": "http://localhost:5173", "X-CSRF-Token": forged_csrf},
        )
        assert bad_refresh.status_code == 403, bad_refresh.text
        assert bad_refresh.json()["detail"]["code"] == "csrf_validation_failed"

    # Victim's refresh token must NOT have been consumed or session revoked by the blocked CSRF attempt.
    async with sf() as db:
        tokens = (await db.execute(select(AuthRefreshToken).where(AuthRefreshToken.consumed_at.is_(None)))).scalars().all()
        assert len(tokens) >= 1

    # Legitimate refresh with only lw_refresh_token + real session-bound CSRF must still succeed.
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as good_client:
        good_client.cookies.set(settings.AUTH_COOKIE_REFRESH_NAME, refresh_cookie)
        good_client.cookies.set(settings.AUTH_COOKIE_CSRF_NAME, valid_csrf)
        ok_refresh = await good_client.post(
            "/api/v1/auth/refresh-token",
            headers={"Origin": "http://localhost:5173", "X-CSRF-Token": valid_csrf},
        )
        assert ok_refresh.status_code == 200, ok_refresh.text
        assert ok_refresh.json().get("csrf_token")


@pytest.mark.asyncio
async def test_logout_csrf_mismatch_and_forged_access_cookie_rejected(b14_env):
    sf = b14_env["session_factory"]

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
        login_res = await client.post(
            "/api/v1/auth/login",
            json={"email": "owner14@corp.io", "password": "StrongPass123!"},
        )
        assert login_res.status_code == 200
        valid_csrf = client.cookies.get(settings.AUTH_COOKIE_CSRF_NAME)
        access_cookie = client.cookies.get(settings.AUTH_COOKIE_ACCESS_NAME)
        assert valid_csrf and access_cookie

    # Mismatched CSRF on /logout when auth cookies are present must fail with 403 and keep session active.
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as logout_attack:
        logout_attack.cookies.set(settings.AUTH_COOKIE_ACCESS_NAME, access_cookie)
        logout_attack.cookies.set(settings.AUTH_COOKIE_CSRF_NAME, "wrong-csrf")
        res = await logout_attack.post(
            "/api/v1/auth/logout",
            headers={"Origin": "http://localhost:5173", "X-CSRF-Token": "wrong-csrf"},
        )
        assert res.status_code == 403, res.text
        body = res.json()
        err_code = body["detail"].get("code") if isinstance(body.get("detail"), dict) else body.get("error", {}).get("code")
        assert err_code == "csrf_validation_failed" or "csrf" in str(body).lower(), res.text

    async with sf() as db:
        active_sessions = (
            await db.execute(select(AuthSession).where(AuthSession.user_id == "u14_owner", AuthSession.revoked_at.is_(None)))
        ).scalars().all()
        assert len(active_sessions) >= 2  # s14_o + logged-in session

    # Corrupted lw_access_token on any non-refresh unsafe request with cookies must return 403 csrf_validation_failed
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as forged_client:
        forged_client.cookies.set(settings.AUTH_COOKIE_ACCESS_NAME, "not.a.valid.jwt")
        forged_client.cookies.set(settings.AUTH_COOKIE_CSRF_NAME, "same")
        res_forged = await forged_client.patch(
            "/api/v1/users/me",
            json={"full_name": "Pwned"},
            headers={"Origin": "http://localhost:5173", "X-CSRF-Token": "same"},
        )
        assert res_forged.status_code == 403, res_forged.text
        forged_body = res_forged.json()
        forged_code = (
            forged_body["detail"].get("code")
            if isinstance(forged_body.get("detail"), dict)
            else forged_body.get("error", {}).get("code")
        )
        assert forged_code == "csrf_validation_failed", res_forged.text


@pytest.mark.asyncio
async def test_legacy_fallback_gated_in_workforce_audit_dashboard_and_users(b14_env):
    owner_hdr = _hdr(b14_env["owner_token"])

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
        actors_res = await client.get("/api/v1/audit-logs/actors", headers=owner_hdr)
        assert actors_res.status_code == 200, actors_res.text
        actor_ids = {a["id"] for a in actors_res.json()}
        assert {"u14_owner", "u14_active"}.issubset(actor_ids)
        assert "u14_legacy_nomem" not in actor_ids
        assert "u14_suspended" not in actor_ids

        users_res = await client.get("/api/v1/users", headers=owner_hdr)
        assert users_res.status_code == 200, users_res.text
        user_ids = {m["id"] for m in users_res.json()}
        assert {"u14_owner", "u14_active", "u14_suspended"}.issubset(user_ids)
        assert "u14_legacy_nomem" not in user_ids

        active_users_res = await client.get("/api/v1/users?status=active", headers=owner_hdr)
        assert active_users_res.status_code == 200, active_users_res.text
        active_user_ids = {m["id"] for m in active_users_res.json()}
        assert {"u14_owner", "u14_active"}.issubset(active_user_ids)
        assert "u14_suspended" not in active_user_ids
        assert "u14_legacy_nomem" not in active_user_ids

        summary_res = await client.get("/api/v1/users/summary", headers=owner_hdr)
        assert summary_res.status_code == 200, summary_res.text
        summary_data = summary_res.json()
        assert summary_data["total_members"] == 3
        assert summary_data["active_count"] == 2
        assert summary_data["inactive_count"] == 1

        export_res = await client.get("/api/v1/dashboard/export?format=csv", headers=owner_hdr)
        assert export_res.status_code == 200, export_res.text
        csv_text = export_res.text
        assert "Active Member 14" in csv_text
        assert "Legacy No Membership" not in csv_text
        assert "Suspended Member" not in csv_text


@pytest.mark.asyncio
async def test_query_bounds_on_summary_legacy_and_analytics_dashboard(b14_env):
    owner_hdr = _hdr(b14_env["owner_token"])
    engine = b14_env["engine"]

    captured_ticket_sql: list[str] = []

    def _capture_sql(conn, cursor, statement, parameters, context, executemany):
        if "FROM tickets" in statement and "tickets.created_at >=" in statement:
            captured_ticket_sql.append(statement)

    event.listen(engine.sync_engine, "before_cursor_execute", _capture_sql)
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
            legacy_res = await client.get("/api/v1/audit-logs/summary-legacy?limit=2", headers=owner_hdr)
            assert legacy_res.status_code == 200, legacy_res.text
            assert len(legacy_res.json()) == 2

            analytics_res = await client.get("/api/v1/analytics/dashboard?time_horizon=week", headers=owner_hdr)
            assert analytics_res.status_code == 200, analytics_res.text
            data = analytics_res.json()
            assert data["kpis"]["total_tickets"] == 1  # Only t14_recent; t14_old excluded at SQL level
            assert len(captured_ticket_sql) >= 1
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", _capture_sql)


@pytest.mark.asyncio
async def test_attachment_content_disposition_sanitized_on_ticket_and_discussion(b14_env):
    owner_hdr = _hdr(b14_env["owner_token"])

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
        res_t = await client.get("/api/v1/tickets/t14_recent/attachments/att14_t/download", headers=owner_hdr)
        assert res_t.status_code == 200, res_t.text
        cd_t = res_t.headers.get("content-disposition", "")
        assert "\r" not in cd_t and "\n" not in cd_t
        assert cd_t == 'attachment; filename="evilX-Injected: 1.txt"'
        assert "x-injected" not in {k.lower() for k in res_t.headers.keys()}
        assert res_t.headers.get("x-content-type-options") == "nosniff"

        res_d = await client.get("/api/v1/discussions/d14_1/attachments/att14_d/download", headers=owner_hdr)
        assert res_d.status_code == 200, res_d.text
        cd_d = res_d.headers.get("content-disposition", "")
        assert "\r" not in cd_d and "\n" not in cd_d
        assert ".." not in cd_d
        assert cd_d == 'attachment; filename="quotebadline.txt"'
        assert res_d.headers.get("x-content-type-options") == "nosniff"
