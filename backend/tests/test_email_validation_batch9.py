"""
Isolated Backend Tests: Batch 9 Email Validation, Normalization & Auth Compatibility.
Uses an in-memory SQLite database (sqlite+aiosqlite:///:memory:).
Never connects to or writes against the shared Neon PostgreSQL database.
Never performs live DNS lookups or sends emails.
"""
from datetime import datetime, timezone

import httpx
import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.config import settings
from backend.app.core.security import get_password_hash
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import Membership, Organization, Project, User
from backend.app.utils.email_validation import (
    normalize_email_for_lookup,
    suggest_email_domain_typo,
    validate_and_normalize_email,
)


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def email_env():
    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
        echo=False,
    )
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)

    async def override_get_db():
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db

    now = datetime.now(timezone.utc)
    pw_hash = get_password_hash("StrongPass123!")

    async with session_factory() as db:
        org = Organization(id="org_email", name="Email Test Org", slug="email-test-org", created_at=now, updated_at=now)
        db.add(org)
        await db.flush()

        owner = User(
            id="u_email_owner",
            email="owner@acme-corp.io",
            hashed_password=pw_hash,
            full_name="Org Owner",
            role="owner",
            is_active=True,
            email_verified=True,
            onboarding_completed=True,
            organization_id="org_email",
            created_at=now,
        )
        legacy_mixed = User(
            id="u_legacy_mixed",
            email="Legacy.User@Corp.IO",
            hashed_password=pw_hash,
            full_name="Legacy Mixed Case",
            role="member",
            is_active=True,
            email_verified=True,
            onboarding_completed=True,
            organization_id="org_email",
            created_at=now,
        )
        suspended_user = User(
            id="u_suspended_member",
            email="suspended@acme-corp.io",
            hashed_password=pw_hash,
            full_name="Suspended Member",
            role="member",
            is_active=True,
            email_verified=True,
            onboarding_completed=True,
            organization_id="org_email",
            created_at=now,
        )
        db.add_all([owner, legacy_mixed, suspended_user])
        await db.flush()

        db.add_all([
            Membership(id="mem_owner", user_id=owner.id, organization_id=org.id, role="owner", status="active", joined_at=now),
            Membership(id="mem_legacy", user_id=legacy_mixed.id, organization_id=org.id, role="member", status="active", joined_at=now),
            Membership(id="mem_susp", user_id=suspended_user.id, organization_id=org.id, role="member", status="suspended", joined_at=now),
        ])

        project = Project(
            id="proj_email",
            name="Core Platform",
            key="CORE",
            organization_id=org.id,
            visibility="organization",
            lead_id=owner.id,
            created_at=now,
            updated_at=now,
        )
        db.add(project)
        await db.commit()

    yield session_factory

    app.dependency_overrides.clear()
    await engine.dispose()


def test_email_validation_utility_supports_valid_formats_and_rejects_malformed():
    valid_cases = [
        ("user@gmail.com", "user@gmail.com"),
        ("user@outlook.com", "user@outlook.com"),
        ("corp.member@acme-enterprise.co.uk", "corp.member@acme-enterprise.co.uk"),
        ("admin@internal-custom.dev", "admin@internal-custom.dev"),
        ("alice+alerts@mail.sub.example.technology", "alice+alerts@mail.sub.example.technology"),
        ("  Bob.Smith+QA@Platform.CLOUD  ", "bob.smith+qa@platform.cloud"),
        ("lead@studio.ai", "lead@studio.ai"),
    ]
    for raw, expected in valid_cases:
        assert validate_and_normalize_email(raw) == expected

    invalid_cases = [
        "",
        "   ",
        "plainaddress",
        "@example.com",
        "user@",
        "user@domain",
        "user@domain..com",
        "user@-domain.com",
        "user@domain-.com",
        "user..dots@domain.com",
        "user name@domain.com",
        "user@127.0.0.1",
        "user@domain.123",
        "user@a.b",
        "user@example.com.",
    ]
    for bad in invalid_cases:
        with pytest.raises(ValueError):
            validate_and_normalize_email(bad)


def test_email_typo_suggestions_are_advisory_only_and_preserve_custom_domains():
    assert suggest_email_domain_typo("alice@gmial.com")["suggested_email"] == "alice@gmail.com"
    assert suggest_email_domain_typo("alice+tag@gmal.com")["suggested_email"] == "alice+tag@gmail.com"
    assert suggest_email_domain_typo("bob@hotmial.com")["suggested_email"] == "bob@hotmail.com"
    assert suggest_email_domain_typo("carol@outlok.com")["suggested_email"] == "carol@outlook.com"

    # Custom domains must never be blocked or flagged falsely
    assert suggest_email_domain_typo("alice@gmal-corp.com") is None
    assert suggest_email_domain_typo("dev@acme.technology") is None
    assert normalize_email_for_lookup("  Alice+Tag@Example.COM  ") == "alice+tag@example.com"


@pytest.mark.anyio
async def test_registration_login_and_duplicate_normalization(email_env):
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        # 1. Public, corporate, subdomain + plus-addressing, modern TLD, and whitespace trimming
        for idx, raw_email in enumerate([
            "  Jane.Doe@gmail.com  ",
            "cto@custom-domain.technology",
            "alice+work@sub.company.io",
            "alice@sub.company.io",  # Must NOT collide with +work
        ]):
            resp = await client.post(
                "/api/v1/auth/register",
                json={
                    "email": raw_email,
                    "password": "StrongPass123!",
                    "full_name": f"Test User {idx}",
                },
            )
            assert resp.status_code == 201, resp.text
            assert resp.json()["email"] == raw_email.strip().lower()

        # 2. Duplicate registration rejected consistently across casing and whitespace
        dup_resp = await client.post(
            "/api/v1/auth/register",
            json={
                "email": "  JANE.DOE@GMAIL.COM ",
                "password": "StrongPass123!",
                "full_name": "Duplicate User",
            },
        )
        assert dup_resp.status_code == 400
        assert "already exists" in dup_resp.json()["detail"].lower()

        # 3. Malformed emails rejected authoritatively with 422
        for bad_email in ["not-an-email", "user@domain", "user@domain..com", "user@a.b", "user@domain.123"]:
            bad_resp = await client.post(
                "/api/v1/auth/register",
                json={
                    "email": bad_email,
                    "password": "StrongPass123!",
                    "full_name": "Bad Email",
                },
            )
            assert bad_resp.status_code == 422, f"Expected 422 for {bad_email}, got {bad_resp.status_code}"

        # 4. Login works with trimmed/case-normalized email for legacy mixed-case DB record
        login_legacy = await client.post(
            "/api/v1/auth/login",
            json={"email": "  legacy.user@corp.io ", "password": "StrongPass123!"},
        )
        assert login_legacy.status_code == 200, login_legacy.text
        assert login_legacy.json()["user"]["organization_id"] == "org_email"

        # 5. Duplicate registration against legacy mixed-case account is blocked
        dup_legacy = await client.post(
            "/api/v1/auth/register",
            json={
                "email": "legacy.user@corp.io",
                "password": "StrongPass123!",
                "full_name": "Should Fail",
            },
        )
        assert dup_legacy.status_code == 400

        # 6. Suspended membership login still yields unauthorized workspace context
        susp_login = await client.post(
            "/api/v1/auth/login",
            json={"email": "suspended@acme-corp.io", "password": "StrongPass123!"},
        )
        assert susp_login.status_code == 200
        assert susp_login.json()["user"]["organization_required"] is True
        assert susp_login.json()["user"]["access_revoked_reason"] == "membership_suspended"


@pytest.mark.anyio
async def test_workspace_and_project_invitations_enforce_email_validation(email_env, monkeypatch):
    monkeypatch.setattr(settings, "MANUAL_INVITATION_LINKS_ENABLED", True)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        login_res = await client.post(
            "/api/v1/auth/login",
            json={"email": "owner@acme-corp.io", "password": "StrongPass123!"},
        )
        assert login_res.status_code == 200
        csrf_tok = login_res.cookies.get("lw_csrf_token")
        headers = {"X-CSRF-Token": csrf_tok}

        # Workspace invite accepts trimmed custom + plus-addressed email
        ok_invite = await client.post(
            "/api/v1/users/invite",
            headers=headers,
            json={"email": "  Partner+Team@Sub.PartnerOrg.AI  ", "role": "member"},
        )
        assert ok_invite.status_code == 200, ok_invite.text
        assert ok_invite.json()["email"] == "partner+team@sub.partnerorg.ai"

        # Workspace invite rejects malformed email
        bad_invite = await client.post(
            "/api/v1/users/invite",
            headers=headers,
            json={"email": "invalid@@domain", "role": "member"},
        )
        assert bad_invite.status_code == 422

        # Project invite accepts trimmed custom domain & normalizes
        proj_ok = await client.post(
            "/api/v1/projects/proj_email/members",
            headers=headers,
            json={"email": "  Contractor@Design.Cloud  ", "role": "viewer"},
        )
        assert proj_ok.status_code == 201, proj_ok.text
        assert proj_ok.json()["email"] == "contractor@design.cloud"

        # Project invite rejects malformed email
        proj_bad = await client.post(
            "/api/v1/projects/proj_email/members",
            headers=headers,
            json={"email": "bad@domain-.com", "role": "viewer"},
        )
        assert proj_bad.status_code == 422
