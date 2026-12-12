import uuid
from datetime import datetime, timezone

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.database import Base, get_db
from backend.app.main import create_application
from backend.app.models import Membership, Organization, Project, ProjectMember, Task, Ticket, User
from backend.app.core.security import (
    validate_password_strength,
    create_access_token,
    create_refresh_token,
    decode_jwt_token,
    verify_password,
    get_password_hash,
)
from backend.app.dependencies import ROLE_HIERARCHY


@pytest.fixture
def client():
    """Isolated TestClient backed by an in-memory SQLite database (no production/shared Neon access)."""
    import asyncio

    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
        echo=False,
    )
    session_factory = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)

    org_id = f"org_sec_{uuid.uuid4().hex[:8]}"
    user_id = f"usr_sec_{uuid.uuid4().hex[:8]}"
    proj_id = f"proj_sec_{uuid.uuid4().hex[:8]}"
    test_email = f"sec.owner.{uuid.uuid4().hex[:6]}@example.com"
    test_password = "SecureTest#2026Pass"

    async def _seed():
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        now = datetime.now(timezone.utc)
        async with session_factory() as session:
            session.add(Organization(id=org_id, name="Security Test Org", slug=f"sec-org-{org_id}", created_at=now))
            session.add(
                User(
                    id=user_id,
                    email=test_email,
                    hashed_password=get_password_hash(test_password),
                    full_name="Security Test Owner",
                    role="owner",
                    is_active=True,
                    email_verified=True,
                    organization_id=org_id,
                    created_at=now,
                )
            )
            session.add(
                Membership(
                    user_id=user_id,
                    organization_id=org_id,
                    role="owner",
                    status="active",
                )
            )
            session.add(
                Project(
                    id=proj_id,
                    name="Security Probe Project",
                    key="SEC",
                    organization_id=org_id,
                    visibility="organization",
                    created_at=now,
                )
            )
            session.add(ProjectMember(project_id=proj_id, user_id=user_id, role="owner"))
            session.add(
                Ticket(
                    id=f"tkt_sec_{uuid.uuid4().hex[:8]}",
                    ticket_number="SEC-101",
                    title="Parameterized search baseline",
                    severity="major",
                    status="open",
                    project_id=proj_id,
                    reporter_id=user_id,
                    created_at=now,
                )
            )
            session.add(
                Task(
                    id=f"tsk_sec_{uuid.uuid4().hex[:8]}",
                    task_number="SEC-1",
                    title="SQLi safety baseline task",
                    project_id=proj_id,
                    organization_id=org_id,
                    created_at=now,
                )
            )
            await session.commit()

    asyncio.run(_seed())

    application = create_application()

    async def override_get_db():
        async with session_factory() as session:
            yield session

    application.dependency_overrides[get_db] = override_get_db

    with TestClient(application) as c:
        c.test_email = test_email
        c.test_password = test_password
        yield c

    application.dependency_overrides.clear()
    asyncio.run(engine.dispose())


def test_password_policy_enforcement():
    """Verify industrial password validation rules."""
    # 1. Reject too short
    with pytest.raises(ValueError, match="at least 8 characters"):
        validate_password_strength("abc1")

    # 2. Reject no letters
    with pytest.raises(ValueError, match="at least one letter"):
        validate_password_strength("1234567890")

    # 3. Reject no digits
    with pytest.raises(ValueError, match="at least one numeric digit"):
        validate_password_strength("abcdefghijk")

    # 4. Reject common dictionary passwords
    with pytest.raises(ValueError, match="too common and easily guessable"):
        validate_password_strength("password123")

    with pytest.raises(ValueError, match="too common and easily guessable"):
        validate_password_strength("admin123")

    # 5. Accept valid strong passwords
    validate_password_strength("bhavesh729")
    validate_password_strength("Password123!")
    validate_password_strength("Enterprise#2026Secure")


def test_password_hashing_and_verification():
    """Verify bcrypt hash generation with 12 rounds and safe verification."""
    password = "MySecurePassword2026!"
    hashed = get_password_hash(password)
    assert hashed != password
    assert hashed.startswith("$2b$")  # bcrypt prefix
    assert verify_password(password, hashed) is True
    assert verify_password("WrongPassword!", hashed) is False


def test_jwt_token_lifecycle():
    """Verify JWT access and refresh token generation, claims, and verification."""
    user_id = "usr_test_99"
    access_token = create_access_token(
        subject=user_id,
        role="owner",
        org_id="org_test_99",
        email="test@enterprise.io",
    )
    assert access_token

    payload = decode_jwt_token(access_token, expected_type="access")
    assert payload["sub"] == user_id
    assert payload["role"] == "owner"
    assert payload["org_id"] == "org_test_99"
    assert payload["type"] == "access"
    assert "jti" in payload
    assert "iat" in payload
    assert "exp" in payload

    # Refresh token lifecycle
    refresh_token = create_refresh_token(subject=user_id)
    r_payload = decode_jwt_token(refresh_token, expected_type="refresh")
    assert r_payload["sub"] == user_id
    assert r_payload["type"] == "refresh"

    # Enforcing type constraints: using access token as refresh must raise ValueError
    with pytest.raises(ValueError, match="Invalid token type"):
        decode_jwt_token(access_token, expected_type="refresh")


def test_jwt_refresh_endpoint(client):
    """Verify cookie-backed session refresh token rotation via API using isolated fixture credentials."""
    # 1. Login with valid isolated credentials to establish cookie session & CSRF token
    login_res = client.post(
        "/api/v1/auth/login",
        json={"email": client.test_email, "password": client.test_password},
    )
    assert login_res.status_code == 200
    data = login_res.json()
    assert data["token_type"] == "cookie"
    assert data.get("csrf_token")
    assert data.get("session_id")
    csrf_token = data["csrf_token"]

    # Wrong password must still fail with 401
    bad_login = client.post(
        "/api/v1/auth/login",
        json={"email": client.test_email, "password": "WrongPassword!999"},
    )
    assert bad_login.status_code == 401

    # 2. Use refresh cookie + CSRF header to rotate session tokens
    refresh_res = client.post(
        "/api/v1/auth/refresh-token",
        headers={"X-CSRF-Token": csrf_token},
    )
    assert refresh_res.status_code == 200
    refreshed_data = refresh_res.json()
    assert refreshed_data["token_type"] == "cookie"
    assert refreshed_data.get("session_id") == data["session_id"]
    assert refreshed_data.get("csrf_token")

    # 3. Reject invalid or forged refresh tokens (without valid session cookies)
    client.cookies.clear()
    bad_res = client.post(
        "/api/v1/auth/refresh-token",
        json={"refresh_token": "forged.or.invalid.token"},
    )
    assert bad_res.status_code == 401


def test_rbac_hierarchy_matrix():
    """Verify role privilege hierarchy relationships."""
    assert ROLE_HIERARCHY["owner"] > ROLE_HIERARCHY["admin"]
    assert ROLE_HIERARCHY["admin"] > ROLE_HIERARCHY["manager"]
    assert ROLE_HIERARCHY["manager"] > ROLE_HIERARCHY["member"]
    assert ROLE_HIERARCHY["member"] > ROLE_HIERARCHY["viewer"]


def test_sql_injection_resilience(client):
    """Verify endpoints resist SQL injection payloads and special characters."""
    login_res = client.post(
        "/api/v1/auth/login",
        json={"email": client.test_email, "password": client.test_password},
    )
    assert login_res.status_code == 200
    assert login_res.json()["token_type"] == "cookie"

    malicious_searches = [
        "' OR '1'='1",
        "'; DROP TABLE users; --",
        "UNION SELECT * FROM users--",
        "\" OR \"\"=\"",
        "%_%",
    ]
    for term in malicious_searches:
        # Spotlight search must handle all inputs cleanly without 500 error or syntax failure
        res = client.get("/api/v1/search", params={"q": term})
        assert res.status_code == 200, f"Failed on SQL payload: {term}"
        data = res.json()
        assert "tickets" in data
        assert "projects" in data
        assert "tasks" in data

    # Verify baseline parameterized search still finds real seeded data cleanly
    ok_res = client.get("/api/v1/search", params={"q": "Parameterized"})
    assert ok_res.status_code == 200
    assert any(t["ticket_number"] == "SEC-101" for t in ok_res.json()["tickets"])
