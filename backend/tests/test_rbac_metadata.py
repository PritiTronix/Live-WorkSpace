"""
Isolated Backend Tests: Batch 1B Roles & Permissions / RBAC Metadata Endpoint.
Uses an in-memory SQLite database (sqlite+aiosqlite:///:memory:).
Never connects to or writes against the shared Neon PostgreSQL database.
"""
from datetime import datetime, timezone

import httpx
import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.security import create_access_token, get_password_hash
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import Membership, Organization, Project, ProjectMember, User


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def rbac_env():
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
    pw_hash = get_password_hash("TestPass123!")

    async with session_factory() as db:
        org_a = Organization(
            id="org_a",
            name="Alpha Ops",
            slug="alpha-ops",
            created_at=now,
            updated_at=now,
        )
        org_b = Organization(
            id="org_b",
            name="Beta Corp",
            slug="beta-corp",
            created_at=now,
            updated_at=now,
        )
        db.add_all([org_a, org_b])
        await db.flush()

        # Users in Org A (stale User.role on u_lead_a verifies Membership.role precedence)
        u_owner_a = User(
            id="u_owner_a",
            email="owner@alpha.example.com",
            hashed_password=pw_hash,
            full_name="Owner A",
            role="owner",
            is_active=True,
            email_verified=True,
            onboarding_completed=True,
            organization_id="org_a",
            created_at=now,
        )
        u_lead_a = User(
            id="u_lead_a",
            email="lead@alpha.example.com",
            hashed_password=pw_hash,
            full_name="Lead A",
            role="member",
            is_active=True,
            email_verified=True,
            onboarding_completed=True,
            organization_id="org_a",
            created_at=now,
        )
        u_pm_a = User(
            id="u_pm_a",
            email="pm@alpha.example.com",
            hashed_password=pw_hash,
            full_name="PM A",
            role="project_manager",
            is_active=True,
            email_verified=True,
            onboarding_completed=True,
            organization_id="org_a",
            created_at=now,
        )
        u_suspended_a = User(
            id="u_suspended_a",
            email="suspended@alpha.example.com",
            hashed_password=pw_hash,
            full_name="Suspended A",
            role="owner",
            is_active=True,
            email_verified=True,
            onboarding_completed=True,
            organization_id="org_a",
            created_at=now,
        )
        u_inactive_a = User(
            id="u_inactive_a",
            email="inactive@alpha.example.com",
            hashed_password=pw_hash,
            full_name="Inactive A",
            role="admin",
            is_active=False,
            email_verified=True,
            onboarding_completed=True,
            organization_id="org_a",
            created_at=now,
        )
        u_owner_b = User(
            id="u_owner_b",
            email="owner@beta.example.com",
            hashed_password=pw_hash,
            full_name="Owner B",
            role="owner",
            is_active=True,
            email_verified=True,
            onboarding_completed=True,
            organization_id="org_b",
            created_at=now,
        )
        u_noorg = User(
            id="u_noorg",
            email="noorg@example.com",
            hashed_password=pw_hash,
            full_name="No Org",
            role="member",
            is_active=True,
            email_verified=True,
            onboarding_completed=False,
            organization_id=None,
            created_at=now,
        )
        db.add_all([u_owner_a, u_lead_a, u_pm_a, u_suspended_a, u_inactive_a, u_owner_b, u_noorg])
        await db.flush()

        db.add_all([
            Membership(id="m1", user_id="u_owner_a", organization_id="org_a", role="owner", status="active", joined_at=now),
            Membership(id="m2", user_id="u_lead_a", organization_id="org_a", role="lead", status="active", joined_at=now),
            Membership(id="m3", user_id="u_pm_a", organization_id="org_a", role="project_manager", status="active", joined_at=now),
            Membership(id="m4", user_id="u_suspended_a", organization_id="org_a", role="owner", status="suspended", joined_at=now),
            Membership(id="m5", user_id="u_inactive_a", organization_id="org_a", role="admin", status="active", joined_at=now),
            Membership(id="m6", user_id="u_owner_b", organization_id="org_b", role="owner", status="active", joined_at=now),
        ])

        proj_a = Project(
            id="proj_a",
            name="Alpha Core",
            key="ALP",
            organization_id="org_a",
            lead_id="u_lead_a",
            status="active",
            visibility="organization",
            created_at=now,
            updated_at=now,
        )
        proj_b = Project(
            id="proj_b",
            name="Beta Secret",
            key="BET",
            organization_id="org_b",
            lead_id="u_owner_b",
            status="active",
            visibility="restricted",
            created_at=now,
            updated_at=now,
        )
        db.add_all([proj_a, proj_b])
        await db.flush()

        db.add_all([
            ProjectMember(id="pm1", project_id="proj_a", user_id="u_lead_a", role="lead", created_at=now),
            ProjectMember(id="pm2", project_id="proj_a", user_id="u_pm_a", role="developer", created_at=now),
            ProjectMember(id="pm3", project_id="proj_b", user_id="u_owner_b", role="owner", created_at=now),
        ])
        await db.commit()

    def make_headers(uid: str, role: str, org_id: str | None, email: str):
        tok = create_access_token(subject=uid, role=role, org_id=org_id, email=email)
        return {"Authorization": f"Bearer {tok}"}

    headers = {
        "owner_a": make_headers("u_owner_a", "owner", "org_a", "owner@alpha.example.com"),
        "lead_a": make_headers("u_lead_a", "member", "org_a", "lead@alpha.example.com"),
        "suspended_a": make_headers("u_suspended_a", "owner", "org_a", "suspended@alpha.example.com"),
        "owner_b": make_headers("u_owner_b", "owner", "org_b", "owner@beta.example.com"),
        "no_org": make_headers("u_noorg", "member", None, "noorg@example.com"),
    }

    try:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            yield {"client": client, "headers": headers}
    finally:
        app.dependency_overrides.clear()
        await engine.dispose()


@pytest.mark.anyio
async def test_rbac_endpoint_auth_and_suspended_membership(rbac_env):
    client = rbac_env["client"]
    headers = rbac_env["headers"]

    # Unauthenticated -> 401
    unauth = await client.get("/api/v1/settings/rbac")
    assert unauth.status_code == 401

    # No organization -> 403 organization_required
    no_org = await client.get("/api/v1/settings/rbac", headers=headers["no_org"])
    assert no_org.status_code == 403

    # Suspended membership -> 403 membership_suspended (stale User.role='owner' does NOT grant access)
    suspended = await client.get("/api/v1/settings/rbac", headers=headers["suspended_a"])
    assert suspended.status_code == 403
    assert suspended.json()["error"]["code"] == "membership_suspended"


@pytest.mark.anyio
async def test_rbac_metadata_roles_matrix_and_org_isolation(rbac_env):
    client = rbac_env["client"]
    headers = rbac_env["headers"]

    # Lead in Org A fetches RBAC metadata: caller_role must reflect Membership.role ('lead'), not stale User.role ('member')
    res_a = await client.get("/api/v1/settings/rbac", headers=headers["lead_a"])
    assert res_a.status_code == 200
    data_a = res_a.json()

    assert data_a["organization_id"] == "org_a"
    assert data_a["organization_name"] == "Alpha Ops"
    assert data_a["caller_role"] == "lead"
    assert data_a["read_only"] is True

    # Real active member counts in Org A: 1 owner, 1 lead, 1 project_manager (bucketed under manager); suspended & inactive excluded
    assert data_a["total_active_members"] == 3
    org_roles_by_id = {r["id"]: r for r in data_a["organization_roles"]}
    assert set(org_roles_by_id.keys()) == {"owner", "admin", "manager", "lead", "member", "viewer"}
    assert org_roles_by_id["owner"]["member_count"] == 1
    assert org_roles_by_id["lead"]["member_count"] == 1
    assert org_roles_by_id["manager"]["member_count"] == 1
    assert org_roles_by_id["admin"]["member_count"] == 0
    assert org_roles_by_id["member"]["member_count"] == 0
    assert org_roles_by_id["viewer"]["member_count"] == 0

    # Project role counts scoped strictly to Org A
    proj_roles_by_id = {r["id"]: r for r in data_a["project_roles"]}
    assert proj_roles_by_id["lead"]["assignment_count"] == 1
    assert proj_roles_by_id["developer"]["assignment_count"] == 1
    assert proj_roles_by_id["owner"]["assignment_count"] == 0  # Org B's owner seat must not leak

    # All 11 required categories present
    cat_ids = [c["id"] for c in data_a["permission_categories"]]
    assert cat_ids == [
        "workspace_settings",
        "member_management",
        "projects",
        "tasks",
        "tickets",
        "discussions",
        "files",
        "sla",
        "rca",
        "reports_analytics",
        "audit_logs",
    ]

    # Verify Ticket Governance conditional representation
    tickets_cat = next(c for c in data_a["permission_categories"] if c["id"] == "tickets")
    caps_by_id = {c["id"]: c for c in tickets_cat["capabilities"]}

    verify_close = caps_by_id["tickets_verify_close"]
    assert verify_close["roles"]["manager"]["status"] == "conditional"
    assert verify_close["roles"]["lead"]["status"] == "conditional"
    assert "restricted" in verify_close["roles"]["manager"]["condition"].lower()

    creator_gov = caps_by_id["tickets_creator_governance"]
    assert creator_gov["roles"]["owner"]["status"] == "allowed"
    assert creator_gov["roles"]["manager"]["status"] == "conditional"
    assert "originally created" in creator_gov["roles"]["manager"]["condition"].lower()
    assert creator_gov["roles"]["lead"]["status"] == "conditional"
    assert creator_gov["roles"]["member"]["status"] == "not_allowed"

    # Lead cannot assign roles and customer payload omits internal diagnostic notes
    assert data_a["assignable_roles"] == []
    assert "role_identifier_notes" not in data_a

    # Owner receives all 6 canonical assignable roles
    res_owner_a = await client.get("/api/v1/settings/rbac", headers=headers["owner_a"])
    assert res_owner_a.status_code == 200
    owner_assignable_ids = [r["id"] for r in res_owner_a.json()["assignable_roles"]]
    assert owner_assignable_ids == ["owner", "admin", "manager", "lead", "member", "viewer"]

    # Org B sees only Org B data (strict tenant isolation)
    res_b = await client.get("/api/v1/settings/rbac", headers=headers["owner_b"])
    assert res_b.status_code == 200
    data_b = res_b.json()
    assert data_b["organization_id"] == "org_b"
    assert data_b["organization_name"] == "Beta Corp"
    assert data_b["total_active_members"] == 1
    proj_b_roles = {r["id"]: r for r in data_b["project_roles"]}
    assert proj_b_roles["owner"]["assignment_count"] == 1
    assert proj_b_roles["lead"]["assignment_count"] == 0
