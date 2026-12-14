"""
Isolated Backend Tests: Batch 1C Role Identifier Consistency, Role Editor,
Authorization Enforcement, Audit Logging, and RBAC Count Synchronization.
Uses an in-memory SQLite database (sqlite+aiosqlite:///:memory:).
Never connects to or writes against the shared Neon PostgreSQL database.
"""
from datetime import datetime, timezone

import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.config import settings
from backend.app.core.security import create_access_token, get_password_hash
from backend.app.database import Base, get_db
from backend.app.services.email_service import email_service
from backend.app.main import app
from backend.app.models import (
    AuditLog,
    Membership,
    Organization,
    Project,
    ProjectMember,
    User,
)


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def role_mgmt_env():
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

        users = [
            User(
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
            ),
            User(
                id="u_admin_a",
                email="admin@alpha.example.com",
                hashed_password=pw_hash,
                full_name="Admin A",
                role="admin",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                created_at=now,
            ),
            User(
                id="u_mgr_a",
                email="mgr@alpha.example.com",
                hashed_password=pw_hash,
                full_name="Manager A",
                role="manager",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                created_at=now,
            ),
            User(
                id="u_mem_a",
                email="mem@alpha.example.com",
                hashed_password=pw_hash,
                full_name="Member A",
                role="member",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                created_at=now,
            ),
            User(
                id="u_legacy_pm_a",
                email="pm@alpha.example.com",
                hashed_password=pw_hash,
                full_name="Legacy PM A",
                role="project_manager",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                created_at=now,
            ),
            User(
                id="u_susp_target_a",
                email="susptarget@alpha.example.com",
                hashed_password=pw_hash,
                full_name="Suspended Target A",
                role="member",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                created_at=now,
            ),
            User(
                id="u_susp_admin_a",
                email="suspadmin@alpha.example.com",
                hashed_password=pw_hash,
                full_name="Suspended Admin A",
                role="admin",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                created_at=now,
            ),
            User(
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
            ),
        ]
        db.add_all(users)
        await db.flush()

        memberships = [
            Membership(id="m1", user_id="u_owner_a", organization_id="org_a", role="owner", status="active", joined_at=now),
            Membership(id="m2", user_id="u_admin_a", organization_id="org_a", role="admin", status="active", joined_at=now),
            Membership(id="m3", user_id="u_mgr_a", organization_id="org_a", role="manager", status="active", joined_at=now),
            Membership(id="m4", user_id="u_mem_a", organization_id="org_a", role="member", status="active", joined_at=now),
            Membership(id="m5", user_id="u_legacy_pm_a", organization_id="org_a", role="project_manager", status="active", joined_at=now),
            Membership(id="m6", user_id="u_susp_target_a", organization_id="org_a", role="member", status="suspended", joined_at=now),
            Membership(id="m7", user_id="u_susp_admin_a", organization_id="org_a", role="admin", status="suspended", joined_at=now),
            Membership(id="m8", user_id="u_owner_b", organization_id="org_b", role="owner", status="active", joined_at=now),
        ]
        db.add_all(memberships)

        proj_a = Project(
            id="proj_a",
            name="Alpha Core",
            key="ALP",
            organization_id="org_a",
            lead_id="u_owner_a",
            status="active",
            visibility="organization",
            created_at=now,
            updated_at=now,
        )
        db.add(proj_a)
        await db.flush()

        db.add_all([
            ProjectMember(id="pm_1", project_id="proj_a", user_id="u_owner_a", role="owner", created_at=now),
            ProjectMember(id="pm_2", project_id="proj_a", user_id="u_mgr_a", role="developer", created_at=now),
            ProjectMember(id="pm_3", project_id="proj_a", user_id="u_mem_a", role="developer", created_at=now),
        ])
        await db.commit()

    def make_headers(uid: str, role: str, org_id: str, email: str):
        tok = create_access_token(subject=uid, role=role, org_id=org_id, email=email)
        return {"Authorization": f"Bearer {tok}"}

    headers = {
        "owner_a": make_headers("u_owner_a", "owner", "org_a", "owner@alpha.example.com"),
        "admin_a": make_headers("u_admin_a", "admin", "org_a", "admin@alpha.example.com"),
        "mgr_a": make_headers("u_mgr_a", "manager", "org_a", "mgr@alpha.example.com"),
        "mem_a": make_headers("u_mem_a", "member", "org_a", "mem@alpha.example.com"),
        "susp_admin_a": make_headers("u_susp_admin_a", "admin", "org_a", "suspadmin@alpha.example.com"),
        "owner_b": make_headers("u_owner_b", "owner", "org_b", "owner@beta.example.com"),
    }

    try:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            yield {"client": client, "headers": headers, "session_factory": session_factory}
    finally:
        app.dependency_overrides.clear()
        await engine.dispose()


@pytest.mark.anyio
async def test_update_member_role_canonical_legacy_and_audit_log(role_mgmt_env):
    client = role_mgmt_env["client"]
    headers = role_mgmt_env["headers"]
    session_factory = role_mgmt_env["session_factory"]

    # Owner promotes Member A to canonical 'lead'
    res = await client.patch(
        "/api/v1/users/u_mem_a/role",
        headers=headers["owner_a"],
        json={"role": "lead"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["previous_role"] == "member"
    assert body["updated_role"] == "lead"

    # Verify DB state + AuditLog entry
    async with session_factory() as db:
        u = (await db.execute(select(User).where(User.id == "u_mem_a"))).scalar_one()
        m = (
            await db.execute(
                select(Membership).where(
                    Membership.user_id == "u_mem_a",
                    Membership.organization_id == "org_a",
                )
            )
        ).scalar_one()
        assert u.role == "lead"
        assert m.role == "lead"

        audit = (
            await db.execute(
                select(AuditLog).where(
                    AuditLog.organization_id == "org_a",
                    AuditLog.action == "member_role_updated",
                )
            )
        ).scalar_one()
        assert audit.actor_id == "u_owner_a"
        assert "mem@alpha.example.com" in audit.details
        assert "from 'member' to 'lead'" in audit.details

    # Owner changes to canonical 'viewer'
    res_viewer = await client.patch(
        "/api/v1/users/u_mem_a/role",
        headers=headers["owner_a"],
        json={"role": "viewer"},
    )
    assert res_viewer.status_code == 200
    assert res_viewer.json()["updated_role"] == "viewer"

    # Backwards compatibility for legacy 'developer' & 'project_manager' remains supported
    res_dev = await client.patch(
        "/api/v1/users/u_legacy_pm_a/role",
        headers=headers["owner_a"],
        json={"role": "developer"},
    )
    assert res_dev.status_code == 200
    assert res_dev.json()["updated_role"] == "developer"

    # Invalid role rejected -> 400
    res_invalid = await client.patch(
        "/api/v1/users/u_mem_a/role",
        headers=headers["owner_a"],
        json={"role": "super_wizard"},
    )
    assert res_invalid.status_code == 400


@pytest.mark.anyio
async def test_update_member_role_authorization_and_safety_boundaries(role_mgmt_env):
    client = role_mgmt_env["client"]
    headers = role_mgmt_env["headers"]

    # Non-admin callers rejected (Manager / Member -> 403)
    res_mgr = await client.patch(
        "/api/v1/users/u_mem_a/role",
        headers=headers["mgr_a"],
        json={"role": "admin"},
    )
    assert res_mgr.status_code == 403

    res_mem = await client.patch(
        "/api/v1/users/u_mgr_a/role",
        headers=headers["mem_a"],
        json={"role": "viewer"},
    )
    assert res_mem.status_code == 403

    # Suspended admin caller rejected -> 403 membership_suspended
    res_susp_caller = await client.patch(
        "/api/v1/users/u_mem_a/role",
        headers=headers["susp_admin_a"],
        json={"role": "lead"},
    )
    assert res_susp_caller.status_code == 403

    # Cross-organization target rejected -> 404
    res_cross = await client.patch(
        "/api/v1/users/u_mem_a/role",
        headers=headers["owner_b"],
        json={"role": "admin"},
    )
    assert res_cross.status_code == 404

    # Admin cannot modify self -> 403
    res_admin_self = await client.patch(
        "/api/v1/users/u_admin_a/role",
        headers=headers["admin_a"],
        json={"role": "owner"},
    )
    assert res_admin_self.status_code == 403

    # Admin cannot promote anyone to Owner -> 403
    res_admin_promote_owner = await client.patch(
        "/api/v1/users/u_mem_a/role",
        headers=headers["admin_a"],
        json={"role": "owner"},
    )
    assert res_admin_promote_owner.status_code == 403

    # Admin cannot modify an existing Owner -> 403
    res_admin_mod_owner = await client.patch(
        "/api/v1/users/u_owner_a/role",
        headers=headers["admin_a"],
        json={"role": "member"},
    )
    assert res_admin_mod_owner.status_code == 403

    # Suspended target membership cannot have role updated -> 400
    res_susp_target = await client.patch(
        "/api/v1/users/u_susp_target_a/role",
        headers=headers["owner_a"],
        json={"role": "admin"},
    )
    assert res_susp_target.status_code == 400

    # Last organization owner cannot demote self -> 400
    res_last_owner = await client.patch(
        "/api/v1/users/u_owner_a/role",
        headers=headers["owner_a"],
        json={"role": "admin"},
    )
    assert res_last_owner.status_code == 400
    assert "last organization owner" in res_last_owner.json()["error"]["message"].lower()


@pytest.mark.anyio
async def test_invite_member_role_validation(role_mgmt_env, monkeypatch):
    client = role_mgmt_env["client"]
    headers = role_mgmt_env["headers"]
    monkeypatch.setattr(settings, "BREVO_API_KEY", "test-brevo-key")
    monkeypatch.setattr(settings, "BREVO_SENDER_EMAIL", "no-reply@alpha.example.com")
    email_service.set_transport(
        httpx.MockTransport(lambda req: httpx.Response(201, json={"messageId": "<invite-role-test@brevo>"}))
    )

    # Admin cannot invite owner -> 403
    res_owner_inv = await client.post(
        "/api/v1/users/invite",
        headers=headers["admin_a"],
        json={"email": "newowner@alpha.example.com", "role": "owner"},
    )
    assert res_owner_inv.status_code == 403

    # Invalid role -> 400
    res_bad_inv = await client.post(
        "/api/v1/users/invite",
        headers=headers["admin_a"],
        json={"email": "badrole@alpha.example.com", "role": "supreme_ruler"},
    )
    assert res_bad_inv.status_code == 400

    # Canonical 'lead' or 'viewer' invite succeeds
    res_ok = await client.post(
        "/api/v1/users/invite",
        headers=headers["admin_a"],
        json={"email": "newviewer@alpha.example.com", "role": "viewer"},
    )
    assert res_ok.status_code == 200


@pytest.mark.anyio
async def test_role_downgrade_revokes_ticket_governance_and_syncs_rbac_counts(role_mgmt_env):
    client = role_mgmt_env["client"]
    headers = role_mgmt_env["headers"]

    # Before downgrade: Manager A (plus Legacy PM A) counted under manager = 2, viewer = 0
    rbac_before = await client.get("/api/v1/settings/rbac", headers=headers["owner_a"])
    assert rbac_before.status_code == 200
    roles_before = {r["id"]: r for r in rbac_before.json()["organization_roles"]}
    assert roles_before["manager"]["member_count"] == 2
    assert roles_before["viewer"]["member_count"] == 0

    # Manager A creates a ticket and governs it (assign via PATCH)
    create_t = await client.post(
        "/api/v1/tickets",
        headers=headers["mgr_a"],
        json={
            "title": "Creator ticket",
            "description": "Initial description",
            "severity": "critical",
            "project_id": "proj_a",
        },
    )
    assert create_t.status_code == 201
    t_id = create_t.json()["id"]

    patch_ok = await client.patch(
        f"/api/v1/tickets/{t_id}",
        headers=headers["mgr_a"],
        json={"assignee_id": "u_mem_a"},
    )
    assert patch_ok.status_code == 200
    assert patch_ok.json()["can_manage_ticket"] is True

    # Owner downgrades Manager A to Viewer
    downgrade = await client.patch(
        "/api/v1/users/u_mgr_a/role",
        headers=headers["owner_a"],
        json={"role": "viewer"},
    )
    assert downgrade.status_code == 200
    assert downgrade.json()["updated_role"] == "viewer"

    # RBAC metadata member counts synchronize immediately
    rbac_after = await client.get("/api/v1/settings/rbac", headers=headers["owner_a"])
    assert rbac_after.status_code == 200
    roles_after = {r["id"]: r for r in rbac_after.json()["organization_roles"]}
    assert roles_after["manager"]["member_count"] == 1
    assert roles_after["viewer"]["member_count"] == 1

    # Post-downgrade regression: Manager A (now Viewer) can no longer govern/reassign their ticket
    patch_denied = await client.patch(
        f"/api/v1/tickets/{t_id}",
        headers=headers["mgr_a"],
        json={"assignee_id": "u_owner_a"},
    )
    assert patch_denied.status_code == 403
