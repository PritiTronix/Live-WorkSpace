"""
Isolated Backend Tests: Batch 15 Database URL Parsing & Connectivity Error Handling.

Never connects to or writes against shared Neon PostgreSQL.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import socket
import httpx
import pytest
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.config import Settings
from backend.app.core.security import create_access_token, generate_session_csrf_token, get_password_hash
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import AuthSession, Membership, Organization, User


def test_async_db_url_strips_leading_channel_binding_and_normalizes_ssl():
    s = Settings(
        ENVIRONMENT="testing",
        DATABASE_URL="postgresql://user:secret@ep-demo-pooler.ap-southeast-1.aws.neon.tech/neondb?channel_binding=require&sslmode=require",
        DATABASE_URL_POOLED="",
    )
    assert s.DATABASE_URL == (
        "postgresql+asyncpg://user:secret@ep-demo-pooler.ap-southeast-1.aws.neon.tech/neondb?ssl=require"
    )
    assert s.DATABASE_URL_POOLED == s.DATABASE_URL


@pytest.mark.asyncio
async def test_register_returns_sanitized_503_on_gaierror_with_cors_preserved():
    async def _failing_get_db():
        raise socket.gaierror(11001, "getaddrinfo failed for secret-host.internal")
        yield  # pragma: no cover

    app.dependency_overrides[get_db] = _failing_get_db
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
            res = await client.post(
                "/api/v1/auth/register",
                json={
                    "full_name": "Rutuja Test",
                    "email": "rutuja@example.com",
                    "password": "StrongPassword@123",
                },
                headers={"Origin": "http://localhost:3000"},
            )
        assert res.status_code == 503, res.text
        body = res.json()
        assert body["error"]["code"] == "service_unavailable"
        assert "getaddrinfo" not in res.text
        assert "secret-host" not in res.text
        assert res.headers.get("access-control-allow-origin") == "http://localhost:3000"
    finally:
        app.dependency_overrides.clear()


@pytest.mark.asyncio
async def test_resend_verification_returns_503_on_asyncpg_connect_timeout():
    asyncpg_timeout_code = compile("raise TimeoutError()", "site-packages/asyncpg/connection.py", "exec")

    async def _timeout_get_db():
        exec(asyncpg_timeout_code, {})
        yield  # pragma: no cover

    app.dependency_overrides[get_db] = _timeout_get_db
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
            res = await client.post(
                "/api/v1/auth/resend-verification",
                headers={"Origin": "http://localhost:3000"},
            )
        assert res.status_code == 503, res.text
        body = res.json()
        assert body["error"]["code"] == "service_unavailable"
        assert "temporarily unavailable" in body["detail"].lower()
        assert res.headers.get("access-control-allow-origin") == "http://localhost:3000"
    finally:
        app.dependency_overrides.clear()


@pytest.mark.asyncio
async def test_non_db_timeout_error_still_returns_500():
    async def _app_timeout_get_db():
        raise TimeoutError("non-db operation timed out")
        yield  # pragma: no cover

    app.dependency_overrides[get_db] = _app_timeout_get_db
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
            res = await client.get("/health/db")
        assert res.status_code == 500, res.text
        assert res.json()["error"]["code"] == "internal_error"
    finally:
        app.dependency_overrides.clear()


@pytest.mark.asyncio
async def test_resend_verification_honestly_returns_503_without_token_when_brevo_deferred():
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
    try:
        async with session_factory() as db:
            db.add(
                User(
                    id="u15_unverified",
                    email="unverified15@example.com",
                    hashed_password=get_password_hash("StrongPass123!"),
                    full_name="Unverified User",
                    role="member",
                    is_active=True,
                    email_verified=False,
                    onboarding_completed=False,
                    created_at=now,
                )
            )
            db.add(
                AuthSession(
                    id="s15_unverified",
                    user_id="u15_unverified",
                    created_at=now,
                    last_used_at=now,
                    expires_at=now + timedelta(days=1),
                )
            )
            await db.commit()

        token = create_access_token(
            "u15_unverified",
            role="member",
            email="unverified15@example.com",
            session_id="s15_unverified",
            token_version=0,
        )
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
            res = await client.post(
                "/api/v1/auth/resend-verification",
                headers={"Authorization": f"Bearer {token}", "Origin": "http://localhost:3000"},
            )
        assert res.status_code == 503, res.text
        body = res.json()
        assert body["error"]["code"] == "email_delivery_unavailable"
        assert "token" not in res.text.lower()
        assert "unavailable" in body["detail"]["message"].lower()
    finally:
        app.dependency_overrides.clear()
        await engine.dispose()


@pytest.mark.asyncio
async def test_bug006_refresh_token_cookie_accepts_empty_json_body_and_handles_missing_expired():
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
    try:
        async with session_factory() as db:
            db.add(Organization(id="org15_rf", name="Org 15", slug="org15"))
            db.add(
                User(
                    id="u15_rf",
                    email="refresh15@example.com",
                    hashed_password=get_password_hash("StrongPass123!"),
                    full_name="Refresh User",
                    role="owner",
                    organization_id="org15_rf",
                    is_active=True,
                    email_verified=True,
                    onboarding_completed=True,
                    created_at=now,
                )
            )
            await db.flush()
            db.add(
                Membership(
                    user_id="u15_rf",
                    organization_id="org15_rf",
                    role="owner",
                    status="active",
                    joined_at=now,
                )
            )
            await db.commit()

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
            # 1. Missing refresh cookie with empty {} body must return 401, not 422
            missing_res = await client.post(
                "/api/v1/auth/refresh-token",
                json={},
                headers={"Origin": "http://localhost:3000"},
            )
            assert missing_res.status_code == 401, missing_res.text

            # 2. Valid login -> drop lw_access_token -> refresh with {} JSON body succeeds (200, not 422)
            login_res = await client.post(
                "/api/v1/auth/login",
                json={"email": "refresh15@example.com", "password": "StrongPass123!"},
                headers={"Origin": "http://localhost:3000"},
            )
            assert login_res.status_code == 200, login_res.text
            csrf_tok = login_res.json()["csrf_token"]
            refresh_cookie = client.cookies.get("lw_refresh_token")
            assert csrf_tok and refresh_cookie

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as refresh_client:
            refresh_client.cookies.set("lw_refresh_token", refresh_cookie)
            refresh_client.cookies.set("lw_csrf_token", csrf_tok)
            ok_res = await refresh_client.post(
                "/api/v1/auth/refresh-token",
                json={},
                headers={"Origin": "http://localhost:3000", "X-CSRF-Token": csrf_tok},
            )
            assert ok_res.status_code == 200, ok_res.text
            assert ok_res.json()["token_type"] == "cookie"
            new_sess_id = ok_res.json()["session_id"]

        # 3. Revoke session -> subsequent refresh with {} returns 401 cleanly
        async with session_factory() as db:
            from sqlalchemy import select
            sess = (await db.execute(select(AuthSession).where(AuthSession.id == new_sess_id))).scalar_one()
            sess.revoked_at = datetime.now(timezone.utc)
            sess.revoked_reason = "manual_revoke"
            await db.commit()

        rotated_refresh = ok_res.cookies.get("lw_refresh_token")
        rotated_csrf = ok_res.cookies.get("lw_csrf_token") or csrf_tok
        assert rotated_refresh
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as rev_client:
            rev_client.cookies.set("lw_refresh_token", rotated_refresh)
            rev_client.cookies.set("lw_csrf_token", rotated_csrf)
            rev_res = await rev_client.post(
                "/api/v1/auth/refresh-token",
                json={},
                headers={"Origin": "http://localhost:3000", "X-CSRF-Token": rotated_csrf},
            )
            assert rev_res.status_code == 401, rev_res.text
    finally:
        app.dependency_overrides.clear()
        await engine.dispose()


@pytest.mark.asyncio
async def test_websocket_endpoints_release_db_sessions_before_waiting_idle():
    from backend.app.core.websockets import ws_manager
    from backend.app.routes import dashboard as dashboard_route
    from backend.app.routes import notifications as notifications_route

    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
    )
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)
    active_sessions = 0
    total_acquired = 0

    async def _tracked_get_db():
        nonlocal active_sessions, total_acquired
        active_sessions += 1
        total_acquired += 1
        async with session_factory() as session:
            try:
                yield session
            finally:
                active_sessions -= 1

    app.dependency_overrides[get_db] = _tracked_get_db
    now = datetime.now(timezone.utc)
    try:
        async with session_factory() as db:
            db.add(Organization(id="org15_ws", name="WS Org", slug="org15-ws"))
            db.add(
                User(
                    id="u15_ws",
                    email="ws15@example.com",
                    hashed_password=get_password_hash("StrongPass123!"),
                    full_name="WS User",
                    role="owner",
                    organization_id="org15_ws",
                    is_active=True,
                    email_verified=True,
                    onboarding_completed=True,
                    created_at=now,
                )
            )
            await db.flush()
            db.add(Membership(user_id="u15_ws", organization_id="org15_ws", role="owner", status="active", joined_at=now))
            db.add(AuthSession(id="s15_ws", user_id="u15_ws", created_at=now, last_used_at=now, expires_at=now + timedelta(days=1)))
            await db.commit()

        tok = create_access_token(
            "u15_ws",
            role="owner",
            org_id="org15_ws",
            email="ws15@example.com",
            session_id="s15_ws",
            token_version=0,
        )

        class _CheckIdleSocket:
            def __init__(self):
                self.cookies = {"lw_access_token": tok}
                self.headers = {"origin": "http://localhost:3000"}
                self.query_params = {}
                self.url = type("U", (), {"netloc": "localhost:8000", "scheme": "ws"})()
                self.app = app
                self.observed_active_while_waiting = None

            async def accept(self):
                pass

            async def send_text(self, _data):
                pass

            async def receive_text(self):
                # Crucially, while idle waiting for WebSocket frames, 0 DB sessions may be held open!
                self.observed_active_while_waiting = active_sessions
                from fastapi import WebSocketDisconnect
                raise WebSocketDisconnect()

            async def close(self, code=1000, reason=""):
                pass

        ws_dash = _CheckIdleSocket()
        await dashboard_route.dashboard_websocket_endpoint(ws_dash, workspace_id="org15_ws")
        assert ws_dash.observed_active_while_waiting == 0
        assert active_sessions == 0

        ws_notif = _CheckIdleSocket()
        await notifications_route.notifications_ws(ws_notif, workspace_id="org15_ws")
        assert ws_notif.observed_active_while_waiting == 0
        assert active_sessions == 0
        assert total_acquired == 2
        ws_manager.disconnect(ws_dash, "org15_ws", user_id="u15_ws")
        ws_manager.disconnect(ws_notif, "org15_ws", user_id="u15_ws")
    finally:
        app.dependency_overrides.clear()
        await engine.dispose()


@pytest.mark.asyncio
async def test_db_health_returns_sanitized_503_on_sqlalchemy_operational_error():
    class _BrokenSession:
        async def execute(self, *_args, **_kwargs):
            raise OperationalError(
                "SELECT 1",
                {},
                socket.gaierror(11001, "getaddrinfo failed for postgresql+asyncpg://u:pw@bad-host/db"),
            )

    async def _broken_get_db():
        yield _BrokenSession()

    app.dependency_overrides[get_db] = _broken_get_db
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
            res = await client.get("/health/db")
        assert res.status_code == 503, res.text
        body = res.json()
        assert body["error"]["code"] == "service_unavailable"
        assert "bad-host" not in res.text
        assert "pw" not in res.text
    finally:
        app.dependency_overrides.clear()


@pytest.mark.asyncio
async def test_resend_verification_returns_503_on_asyncpg_connect_timeout():
    asyncpg_timeout_code = compile("raise TimeoutError()", "site-packages/asyncpg/connection.py", "exec")

    async def _timeout_get_db():
        exec(asyncpg_timeout_code, {})
        yield  # pragma: no cover

    app.dependency_overrides[get_db] = _timeout_get_db
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
            res = await client.post(
                "/api/v1/auth/resend-verification",
                headers={"Origin": "http://localhost:3000"},
            )
        assert res.status_code == 503, res.text
        body = res.json()
        assert body["error"]["code"] == "service_unavailable"
        assert "temporarily unavailable" in body["detail"].lower()
        assert res.headers.get("access-control-allow-origin") == "http://localhost:3000"
    finally:
        app.dependency_overrides.clear()


@pytest.mark.asyncio
async def test_non_db_timeout_error_still_returns_500():
    async def _app_timeout_get_db():
        raise TimeoutError("non-db operation timed out")
        yield  # pragma: no cover

    app.dependency_overrides[get_db] = _app_timeout_get_db
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
            res = await client.get("/health/db")
        assert res.status_code == 500, res.text
        assert res.json()["error"]["code"] == "internal_error"
    finally:
        app.dependency_overrides.clear()


@pytest.mark.asyncio
async def test_resend_verification_honestly_returns_503_without_token_when_brevo_deferred():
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
    try:
        async with session_factory() as db:
            db.add(
                User(
                    id="u15_unverified",
                    email="unverified15@example.com",
                    hashed_password=get_password_hash("StrongPass123!"),
                    full_name="Unverified User",
                    role="member",
                    is_active=True,
                    email_verified=False,
                    onboarding_completed=False,
                    created_at=now,
                )
            )
            db.add(
                AuthSession(
                    id="s15_unverified",
                    user_id="u15_unverified",
                    created_at=now,
                    last_used_at=now,
                    expires_at=now + timedelta(days=1),
                )
            )
            await db.commit()

        token = create_access_token(
            "u15_unverified",
            role="member",
            email="unverified15@example.com",
            session_id="s15_unverified",
            token_version=0,
        )
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
            res = await client.post(
                "/api/v1/auth/resend-verification",
                headers={"Authorization": f"Bearer {token}", "Origin": "http://localhost:3000"},
            )
        assert res.status_code == 503, res.text
        body = res.json()
        assert body["error"]["code"] == "email_delivery_unavailable"
        assert "token" not in res.text.lower()
        assert "unavailable" in body["detail"]["message"].lower()
    finally:
        app.dependency_overrides.clear()
        await engine.dispose()


@pytest.mark.asyncio
async def test_bug006_refresh_token_cookie_accepts_empty_json_body_and_handles_missing_expired():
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
    try:
        async with session_factory() as db:
            db.add(Organization(id="org15_rf", name="Org 15", slug="org15"))
            db.add(
                User(
                    id="u15_rf",
                    email="refresh15@example.com",
                    hashed_password=get_password_hash("StrongPass123!"),
                    full_name="Refresh User",
                    role="owner",
                    organization_id="org15_rf",
                    is_active=True,
                    email_verified=True,
                    onboarding_completed=True,
                    created_at=now,
                )
            )
            await db.flush()
            db.add(
                Membership(
                    user_id="u15_rf",
                    organization_id="org15_rf",
                    role="owner",
                    status="active",
                    joined_at=now,
                )
            )
            await db.commit()

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
            # 1. Missing refresh cookie with empty {} body must return 401, not 422
            missing_res = await client.post(
                "/api/v1/auth/refresh-token",
                json={},
                headers={"Origin": "http://localhost:3000"},
            )
            assert missing_res.status_code == 401, missing_res.text

            # 2. Valid login -> drop lw_access_token -> refresh with {} JSON body succeeds (200, not 422)
            login_res = await client.post(
                "/api/v1/auth/login",
                json={"email": "refresh15@example.com", "password": "StrongPass123!"},
                headers={"Origin": "http://localhost:3000"},
            )
            assert login_res.status_code == 200, login_res.text
            csrf_tok = login_res.json()["csrf_token"]
            refresh_cookie = client.cookies.get("lw_refresh_token")
            assert csrf_tok and refresh_cookie

        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as refresh_client:
            refresh_client.cookies.set("lw_refresh_token", refresh_cookie)
            refresh_client.cookies.set("lw_csrf_token", csrf_tok)
            ok_res = await refresh_client.post(
                "/api/v1/auth/refresh-token",
                json={},
                headers={"Origin": "http://localhost:3000", "X-CSRF-Token": csrf_tok},
            )
            assert ok_res.status_code == 200, ok_res.text
            assert ok_res.json()["token_type"] == "cookie"
            new_sess_id = ok_res.json()["session_id"]

        # 3. Revoke session -> subsequent refresh with {} returns 401 cleanly
        async with session_factory() as db:
            from sqlalchemy import select
            sess = (await db.execute(select(AuthSession).where(AuthSession.id == new_sess_id))).scalar_one()
            sess.revoked_at = datetime.now(timezone.utc)
            sess.revoked_reason = "manual_revoke"
            await db.commit()

        rotated_refresh = ok_res.cookies.get("lw_refresh_token")
        rotated_csrf = ok_res.cookies.get("lw_csrf_token") or csrf_tok
        assert rotated_refresh
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as rev_client:
            rev_client.cookies.set("lw_refresh_token", rotated_refresh)
            rev_client.cookies.set("lw_csrf_token", rotated_csrf)
            rev_res = await rev_client.post(
                "/api/v1/auth/refresh-token",
                json={},
                headers={"Origin": "http://localhost:3000", "X-CSRF-Token": rotated_csrf},
            )
            assert rev_res.status_code == 401, rev_res.text
    finally:
        app.dependency_overrides.clear()
        await engine.dispose()


@pytest.mark.asyncio
async def test_websocket_endpoints_release_db_sessions_before_waiting_idle():
    from backend.app.core.websockets import ws_manager
    from backend.app.routes import dashboard as dashboard_route
    from backend.app.routes import notifications as notifications_route

    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
    )
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)
    active_sessions = 0
    total_acquired = 0

    async def _tracked_get_db():
        nonlocal active_sessions, total_acquired
        active_sessions += 1
        total_acquired += 1
        async with session_factory() as session:
            try:
                yield session
            finally:
                active_sessions -= 1

    app.dependency_overrides[get_db] = _tracked_get_db
    now = datetime.now(timezone.utc)
    try:
        async with session_factory() as db:
            db.add(Organization(id="org15_ws", name="WS Org", slug="org15-ws"))
            db.add(
                User(
                    id="u15_ws",
                    email="ws15@example.com",
                    hashed_password=get_password_hash("StrongPass123!"),
                    full_name="WS User",
                    role="owner",
                    organization_id="org15_ws",
                    is_active=True,
                    email_verified=True,
                    onboarding_completed=True,
                    created_at=now,
                )
            )
            await db.flush()
            db.add(Membership(user_id="u15_ws", organization_id="org15_ws", role="owner", status="active", joined_at=now))
            db.add(AuthSession(id="s15_ws", user_id="u15_ws", created_at=now, last_used_at=now, expires_at=now + timedelta(days=1)))
            await db.commit()

        tok = create_access_token(
            "u15_ws",
            role="owner",
            org_id="org15_ws",
            email="ws15@example.com",
            session_id="s15_ws",
            token_version=0,
        )

        class _CheckIdleSocket:
            def __init__(self):
                self.cookies = {"lw_access_token": tok}
                self.headers = {"origin": "http://localhost:3000"}
                self.query_params = {}
                self.url = type("U", (), {"netloc": "localhost:8000", "scheme": "ws"})()
                self.app = app
                self.observed_active_while_waiting = None

            async def accept(self):
                pass

            async def send_text(self, _data):
                pass

            async def receive_text(self):
                # Crucially, while idle waiting for WebSocket frames, 0 DB sessions may be held open!
                self.observed_active_while_waiting = active_sessions
                from fastapi import WebSocketDisconnect
                raise WebSocketDisconnect()

            async def close(self, code=1000, reason=""):
                pass

        ws_dash = _CheckIdleSocket()
        await dashboard_route.dashboard_websocket_endpoint(ws_dash, workspace_id="org15_ws")
        assert ws_dash.observed_active_while_waiting == 0
        assert active_sessions == 0

        ws_notif = _CheckIdleSocket()
        await notifications_route.notifications_ws(ws_notif, workspace_id="org15_ws")
        assert ws_notif.observed_active_while_waiting == 0
        assert active_sessions == 0
        assert total_acquired == 2
        ws_manager.disconnect(ws_dash, "org15_ws", user_id="u15_ws")
        ws_manager.disconnect(ws_notif, "org15_ws", user_id="u15_ws")
    finally:
        app.dependency_overrides.clear()
        await engine.dispose()
