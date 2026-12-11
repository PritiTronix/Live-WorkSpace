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
from backend.app.core.security import create_access_token, get_password_hash
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import AuthSession, User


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
