import uuid
import pytest
import httpx
from datetime import datetime, timezone
from sqlalchemy import select
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker, AsyncSession
from sqlalchemy.pool import StaticPool

from backend.app.main import app
from backend.app.database import Base, get_db
from backend.app.models import (
    User,
    Organization,
    Project,
    ProjectMember,
    Ticket,
    TicketActivity,
    AuditLog,
    Membership,
    Notification,
)
from backend.app.core.security import create_access_token


def _utc_now():
    return datetime.now(timezone.utc)


@pytest.fixture(scope="function")
async def verify_close_env():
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

    org1_id = f"org_{uuid.uuid4().hex[:8]}"
    org2_id = f"org_{uuid.uuid4().hex[:8]}"

    u_owner_id = f"usr_owner_{uuid.uuid4().hex[:6]}"
    u_manager_id = f"usr_mgr_{uuid.uuid4().hex[:6]}"
    u_pm_id = f"usr_pm_{uuid.uuid4().hex[:6]}"
    u_lead_id = f"usr_lead_{uuid.uuid4().hex[:6]}"
    u_proj_lead_member_id = f"usr_plm_{uuid.uuid4().hex[:6]}"
    u_admin_id = f"usr_adm_{uuid.uuid4().hex[:6]}"
    u_member_id = f"usr_mem_{uuid.uuid4().hex[:6]}"
    u_viewer_id = f"usr_vwr_{uuid.uuid4().hex[:6]}"
    u_org2_owner_id = f"usr_o2_{uuid.uuid4().hex[:6]}"

    proj_pub_id = f"proj_pub_{uuid.uuid4().hex[:6]}"
    proj_other_pub_id = f"proj_pub2_{uuid.uuid4().hex[:6]}"
    proj_rest_id = f"proj_rest_{uuid.uuid4().hex[:6]}"

    async with session_factory() as session:
        session.add_all([
            Organization(id=org1_id, name="Automax", slug="automax", created_at=_utc_now()),
            Organization(id=org2_id, name="OtherOrg", slug="otherorg", created_at=_utc_now()),
        ])

        users = [
            User(id=u_owner_id, email="owner@org1.com", hashed_password="pw", full_name="Org Owner", role="owner", is_active=True, email_verified=True, organization_id=org1_id, created_at=_utc_now()),
            User(id=u_manager_id, email="manager@org1.com", hashed_password="pw", full_name="Org Manager", role="manager", is_active=True, email_verified=True, organization_id=org1_id, created_at=_utc_now()),
            User(id=u_pm_id, email="pm@org1.com", hashed_password="pw", full_name="Project Manager", role="project_manager", is_active=True, email_verified=True, organization_id=org1_id, created_at=_utc_now()),
            User(id=u_lead_id, email="lead@org1.com", hashed_password="pw", full_name="Team Lead", role="lead", is_active=True, email_verified=True, organization_id=org1_id, created_at=_utc_now()),
            User(id=u_proj_lead_member_id, email="projlead@org1.com", hashed_password="pw", full_name="Project Lead Member", role="member", is_active=True, email_verified=True, organization_id=org1_id, created_at=_utc_now()),
            User(id=u_admin_id, email="admin@org1.com", hashed_password="pw", full_name="Org Admin", role="admin", is_active=True, email_verified=True, organization_id=org1_id, created_at=_utc_now()),
            User(id=u_member_id, email="member@org1.com", hashed_password="pw", full_name="Regular Member", role="member", is_active=True, email_verified=True, organization_id=org1_id, created_at=_utc_now()),
            User(id=u_viewer_id, email="viewer@org1.com", hashed_password="pw", full_name="Org Viewer", role="viewer", is_active=True, email_verified=True, organization_id=org1_id, created_at=_utc_now()),
            User(id=u_org2_owner_id, email="owner@org2.com", hashed_password="pw", full_name="Other Org Owner", role="owner", is_active=True, email_verified=True, organization_id=org2_id, created_at=_utc_now()),
        ]
        session.add_all(users)

        memberships = [
            Membership(id=str(uuid.uuid4()), user_id=u_owner_id, organization_id=org1_id, role="owner", status="active"),
            Membership(id=str(uuid.uuid4()), user_id=u_manager_id, organization_id=org1_id, role="manager", status="active"),
            Membership(id=str(uuid.uuid4()), user_id=u_pm_id, organization_id=org1_id, role="project_manager", status="active"),
            Membership(id=str(uuid.uuid4()), user_id=u_lead_id, organization_id=org1_id, role="lead", status="active"),
            Membership(id=str(uuid.uuid4()), user_id=u_proj_lead_member_id, organization_id=org1_id, role="member", status="active"),
            Membership(id=str(uuid.uuid4()), user_id=u_admin_id, organization_id=org1_id, role="admin", status="active"),
            Membership(id=str(uuid.uuid4()), user_id=u_member_id, organization_id=org1_id, role="member", status="active"),
            Membership(id=str(uuid.uuid4()), user_id=u_viewer_id, organization_id=org1_id, role="viewer", status="active"),
            Membership(id=str(uuid.uuid4()), user_id=u_org2_owner_id, organization_id=org2_id, role="owner", status="active"),
        ]
        session.add_all(memberships)

        session.add_all([
            Project(id=proj_pub_id, name="Public Core", key="PUB", visibility="organization", organization_id=org1_id, lead_id=u_proj_lead_member_id, created_at=_utc_now()),
            Project(id=proj_other_pub_id, name="Other Public", key="OPUB", visibility="organization", organization_id=org1_id, lead_id=u_owner_id, created_at=_utc_now()),
            Project(id=proj_rest_id, name="Restricted Vault", key="REST", visibility="restricted", organization_id=org1_id, lead_id=u_owner_id, created_at=_utc_now()),
        ])
        # Only u_lead_id (and owner) is a member of the restricted project; u_manager_id is NOT a member
        session.add(ProjectMember(id=str(uuid.uuid4()), project_id=proj_rest_id, user_id=u_lead_id, role="lead"))
        await session.commit()

    yield {
        "session_factory": session_factory,
        "org1_id": org1_id,
        "proj_pub_id": proj_pub_id,
        "proj_other_pub_id": proj_other_pub_id,
        "proj_rest_id": proj_rest_id,
        "users": {
            "owner": u_owner_id,
            "manager": u_manager_id,
            "pm": u_pm_id,
            "lead": u_lead_id,
            "proj_lead_member": u_proj_lead_member_id,
            "admin": u_admin_id,
            "member": u_member_id,
            "viewer": u_viewer_id,
            "org2_owner": u_org2_owner_id,
        },
        "tokens": {
            "owner": create_access_token(u_owner_id, role="owner", org_id=org1_id),
            "manager": create_access_token(u_manager_id, role="manager", org_id=org1_id),
            "pm": create_access_token(u_pm_id, role="project_manager", org_id=org1_id),
            "lead": create_access_token(u_lead_id, role="lead", org_id=org1_id),
            "proj_lead_member": create_access_token(u_proj_lead_member_id, role="member", org_id=org1_id),
            "admin": create_access_token(u_admin_id, role="admin", org_id=org1_id),
            "member": create_access_token(u_member_id, role="member", org_id=org1_id),
            "viewer": create_access_token(u_viewer_id, role="viewer", org_id=org1_id),
            "org2_owner": create_access_token(u_org2_owner_id, role="owner", org_id=org2_id),
        },
    }

    app.dependency_overrides.clear()
    await engine.dispose()


async def _make_ticket(sf, project_id, reporter_id, assignee_id, status, version=0):
    tkt_id = f"tkt_{uuid.uuid4().hex[:8]}"
    now = _utc_now()
    async with sf() as session:
        session.add(
            Ticket(
                id=tkt_id,
                ticket_number=f"TKT-{uuid.uuid4().hex[:4].upper()}",
                title=f"Ticket {status}",
                description="Lifecycle verification test",
                severity="major",
                status=status,
                project_id=project_id,
                reporter_id=reporter_id,
                assignee_id=assignee_id,
                version=version,
                created_at=now,
                updated_at=now,
            )
        )
        await session.commit()
    return tkt_id


@pytest.mark.anyio
async def test_owner_manager_and_lead_can_verify_and_close_tickets(verify_close_env):
    """Owner, Manager, Project Manager, and Team Lead can verify & close and close eligible tickets."""
    sf = verify_close_env["session_factory"]
    users = verify_close_env["users"]
    tokens = verify_close_env["tokens"]
    pub_proj = verify_close_env["proj_pub_id"]
    other_pub_proj = verify_close_env["proj_other_pub_id"]

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Owner: verify & close (passed -> closed)
        t_owner = await _make_ticket(sf, pub_proj, users["member"], users["owner"], "passed")
        r_owner = await client.post(
            f"/api/v1/tickets/{t_owner}/close",
            headers={"Authorization": f"Bearer {tokens['owner']}"},
            json={"message": "Verified and closed by owner"},
        )
        assert r_owner.status_code == 200
        assert r_owner.json()["status"] == "closed"

        # 2. Manager: verify & close (passed -> closed) and in_progress -> closed
        t_mgr_passed = await _make_ticket(sf, pub_proj, users["member"], users["manager"], "passed")
        g_mgr = await client.get(f"/api/v1/tickets/{t_mgr_passed}", headers={"Authorization": f"Bearer {tokens['manager']}"})
        assert g_mgr.status_code == 200
        assert g_mgr.json()["can_verify_close"] is True

        r_mgr = await client.post(
            f"/api/v1/tickets/{t_mgr_passed}/close",
            headers={"Authorization": f"Bearer {tokens['manager']}"},
            json={"message": "Verified and closed by manager"},
        )
        assert r_mgr.status_code == 200
        assert r_mgr.json()["status"] == "closed"

        t_mgr_inp = await _make_ticket(sf, pub_proj, users["member"], users["manager"], "in_progress")
        r_mgr_inp = await client.post(
            f"/api/v1/tickets/{t_mgr_inp}/close",
            headers={"Authorization": f"Bearer {tokens['manager']}"},
            json={},
        )
        assert r_mgr_inp.status_code == 200
        assert r_mgr_inp.json()["status"] == "closed"

        # 3. Project Manager role: close resolved ticket
        t_pm_res = await _make_ticket(sf, pub_proj, users["member"], users["member"], "resolved")
        r_pm = await client.post(
            f"/api/v1/tickets/{t_pm_res}/close",
            headers={"Authorization": f"Bearer {tokens['pm']}"},
            json={"message": "Closed by project manager"},
        )
        assert r_pm.status_code == 200
        assert r_pm.json()["status"] == "closed"

        # 4. Team Lead ('lead'): verify & close (passed -> closed)
        t_lead = await _make_ticket(sf, pub_proj, users["member"], users["lead"], "passed")
        g_lead = await client.get(f"/api/v1/tickets/{t_lead}", headers={"Authorization": f"Bearer {tokens['lead']}"})
        assert g_lead.status_code == 200
        assert g_lead.json()["can_verify_close"] is True

        r_lead = await client.post(
            f"/api/v1/tickets/{t_lead}/close",
            headers={"Authorization": f"Bearer {tokens['lead']}"},
            json={"message": "Verified and closed by team lead"},
        )
        assert r_lead.status_code == 200
        assert r_lead.json()["status"] == "closed"

        # 5. Project-level Team Lead (org member who is project.lead_id on pub_proj, not on other_pub_proj)
        t_pl_ok = await _make_ticket(sf, pub_proj, users["member"], users["proj_lead_member"], "passed")
        r_pl_ok = await client.post(
            f"/api/v1/tickets/{t_pl_ok}/close",
            headers={"Authorization": f"Bearer {tokens['proj_lead_member']}"},
            json={"message": "Verified by project lead"},
        )
        assert r_pl_ok.status_code == 200

        t_pl_denied = await _make_ticket(sf, other_pub_proj, users["member"], users["proj_lead_member"], "passed")
        r_pl_denied = await client.post(
            f"/api/v1/tickets/{t_pl_denied}/close",
            headers={"Authorization": f"Bearer {tokens['proj_lead_member']}"},
            json={"message": "Should be denied on non-led project"},
        )
        assert r_pl_denied.status_code == 403

    # Verify activity, audit log, and notification recorded actual Manager & Team Lead actors
    async with sf() as session:
        act_mgr = (await session.execute(select(TicketActivity).where(TicketActivity.ticket_id == t_mgr_passed, TicketActivity.action == "closed"))).scalars().first()
        assert act_mgr is not None
        assert act_mgr.actor_id == users["manager"]

        act_lead = (await session.execute(select(TicketActivity).where(TicketActivity.ticket_id == t_lead, TicketActivity.action == "closed"))).scalars().first()
        assert act_lead is not None
        assert act_lead.actor_id == users["lead"]

        audit_lead = (await session.execute(select(AuditLog).where(AuditLog.actor_id == users["lead"], AuditLog.action == "ticket_closed"))).scalars().first()
        assert audit_lead is not None

        notifs = (await session.execute(select(Notification).where(Notification.target_id == t_lead, Notification.title == "Ticket Closed"))).scalars().all()
        assert len(notifs) == 1
        assert notifs[0].user_id == users["member"]
        assert notifs[0].actor_id == users["lead"]


@pytest.mark.anyio
async def test_unauthorized_roles_restricted_projects_and_cross_org_rejected(verify_close_env):
    """Unauthorized roles, cross-org users, and out-of-scope restricted project managers are rejected."""
    sf = verify_close_env["session_factory"]
    users = verify_close_env["users"]
    tokens = verify_close_env["tokens"]
    pub_proj = verify_close_env["proj_pub_id"]
    rest_proj = verify_close_env["proj_rest_id"]

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Unauthorized roles (member, viewer, admin) cannot close even when ticket is passed to them
        for role_key in ("member", "viewer", "admin"):
            t_id = await _make_ticket(sf, pub_proj, users["owner"], users[role_key], "passed")
            g_res = await client.get(f"/api/v1/tickets/{t_id}", headers={"Authorization": f"Bearer {tokens[role_key]}"})
            assert g_res.status_code == 200
            assert g_res.json()["can_verify_close"] is False

            c_res = await client.post(
                f"/api/v1/tickets/{t_id}/close",
                headers={"Authorization": f"Bearer {tokens[role_key]}"},
                json={"message": "Unauthorized attempt"},
            )
            assert c_res.status_code == 403
            assert c_res.json()["error"]["code"] == "owner_required"

            # Deprecated PATCH /status -> closed on resolved ticket also enforces same RBAC
            t_res_id = await _make_ticket(sf, pub_proj, users["owner"], users[role_key], "resolved")
            p_res = await client.patch(
                f"/api/v1/tickets/{t_res_id}/status",
                headers={"Authorization": f"Bearer {tokens[role_key]}"},
                json={"status": "closed"},
            )
            assert p_res.status_code == 403

        # 2. Restricted project: Manager (NOT a member of proj_rest) is rejected (403)
        t_rest_mgr = await _make_ticket(sf, rest_proj, users["owner"], users["manager"], "passed")
        g_rest_mgr = await client.get(f"/api/v1/tickets/{t_rest_mgr}", headers={"Authorization": f"Bearer {tokens['manager']}"})
        assert g_rest_mgr.json()["can_verify_close"] is False

        c_rest_mgr = await client.post(
            f"/api/v1/tickets/{t_rest_mgr}/close",
            headers={"Authorization": f"Bearer {tokens['manager']}"},
            json={"message": "Out-of-scope restricted project"},
        )
        assert c_rest_mgr.status_code == 403
        assert c_rest_mgr.json()["error"]["code"] == "restricted_project_access_denied"

        # 3. Restricted project: Team Lead (IS a ProjectMember on proj_rest) succeeds (200)
        t_rest_lead = await _make_ticket(sf, rest_proj, users["owner"], users["lead"], "passed")
        c_rest_lead = await client.post(
            f"/api/v1/tickets/{t_rest_lead}/close",
            headers={"Authorization": f"Bearer {tokens['lead']}"},
            json={"message": "Authorized restricted project lead"},
        )
        assert c_rest_lead.status_code == 200
        assert c_rest_lead.json()["status"] == "closed"

        # 4. Cross-organization Owner gets 404
        r_cross = await client.post(
            f"/api/v1/tickets/{t_rest_mgr}/close",
            headers={"Authorization": f"Bearer {tokens['org2_owner']}"},
            json={"message": "Cross-org attack"},
        )
        assert r_cross.status_code == 404


@pytest.mark.anyio
async def test_invalid_transitions_and_reopen_remain_unchanged(verify_close_env):
    """Invalid states remain 409, version conflicts remain 409, and reopen remains Owner-only."""
    sf = verify_close_env["session_factory"]
    users = verify_close_env["users"]
    tokens = verify_close_env["tokens"]
    pub_proj = verify_close_env["proj_pub_id"]

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # Open ticket -> Manager cannot close (409)
        t_open = await _make_ticket(sf, pub_proj, users["member"], users["manager"], "open")
        r_open = await client.post(
            f"/api/v1/tickets/{t_open}/close",
            headers={"Authorization": f"Bearer {tokens['manager']}"},
            json={"message": "Cannot close open"},
        )
        assert r_open.status_code == 409
        assert r_open.json()["error"]["code"] == "invalid_closing_state"

        # In-progress ticket assigned to member -> Team Lead cannot close (409)
        t_inp_other = await _make_ticket(sf, pub_proj, users["member"], users["member"], "in_progress")
        r_inp_other = await client.post(
            f"/api/v1/tickets/{t_inp_other}/close",
            headers={"Authorization": f"Bearer {tokens['lead']}"},
            json={"message": "Not assigned to lead"},
        )
        assert r_inp_other.status_code == 409
        assert r_inp_other.json()["error"]["code"] == "owner_not_assignee"

        # Version conflict -> 409
        t_ver = await _make_ticket(sf, pub_proj, users["member"], users["manager"], "passed", version=3)
        r_ver = await client.post(
            f"/api/v1/tickets/{t_ver}/close",
            headers={"Authorization": f"Bearer {tokens['manager']}"},
            json={"message": "Stale version", "version": 1},
        )
        assert r_ver.status_code == 409
        assert r_ver.json()["error"]["code"] == "concurrency_conflict"

        # Valid close by Manager, then Manager & Lead cannot reopen (reopen stays Owner-only)
        r_ok = await client.post(
            f"/api/v1/tickets/{t_ver}/close",
            headers={"Authorization": f"Bearer {tokens['manager']}"},
            json={"message": "Closed cleanly", "version": 3},
        )
        assert r_ok.status_code == 200

        r_reopen_mgr = await client.post(
            f"/api/v1/tickets/{t_ver}/reopen",
            headers={"Authorization": f"Bearer {tokens['manager']}"},
            json={"message": "Trying to reopen as manager"},
        )
        assert r_reopen_mgr.status_code == 403

        r_reopen_lead = await client.post(
            f"/api/v1/tickets/{t_ver}/reopen",
            headers={"Authorization": f"Bearer {tokens['lead']}"},
            json={"message": "Trying to reopen as lead"},
        )
        assert r_reopen_lead.status_code == 403
