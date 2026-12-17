import uuid
from datetime import datetime, timezone

import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.security import create_access_token
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import (
    AuditLog,
    Membership,
    Notification,
    Organization,
    Project,
    ProjectMember,
    Ticket,
    TicketActivity,
    TicketHandoff,
    User,
)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(scope="function")
async def governance_env():
    """Isolated in-memory SQLite DB for creator-level ticket governance tests."""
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

    org_id = f"org_{uuid.uuid4().hex[:8]}"
    other_org_id = f"org_{uuid.uuid4().hex[:8]}"
    proj_open_id = f"prj_{uuid.uuid4().hex[:8]}"
    proj_rest_id = f"prj_{uuid.uuid4().hex[:8]}"

    user_specs = {
        "owner": ("owner@org.com", "owner", org_id),
        "manager": ("manager@org.com", "manager", org_id),
        "other_manager": ("mgr2@org.com", "project_manager", org_id),
        "lead": ("lead@org.com", "lead", org_id),
        "proj_lead_member": ("projlead@org.com", "member", org_id),
        "member": ("member@org.com", "member", org_id),
        "employee": ("employee@org.com", "employee", org_id),
        "developer": ("dev@org.com", "developer", org_id),
        "viewer": ("viewer@org.com", "viewer", org_id),
        "admin": ("admin@org.com", "admin", org_id),
        "outsider_owner": ("outsider@other.com", "owner", other_org_id),
    }

    ids = {k: f"usr_{uuid.uuid4().hex[:8]}" for k in user_specs}
    tokens = {}

    async with session_factory() as session:
        session.add_all([
            Organization(id=org_id, name="Primary Org", slug="primary-org", created_at=_utc_now()),
            Organization(id=other_org_id, name="Other Org", slug="other-org", created_at=_utc_now()),
        ])

        for key, (email, role, u_org) in user_specs.items():
            uid = ids[key]
            session.add(
                User(
                    id=uid,
                    email=email,
                    hashed_password="pw",
                    full_name=f"Test {key.title()}",
                    role=role,
                    is_active=True,
                    email_verified=True,
                    organization_id=u_org,
                    created_at=_utc_now(),
                )
            )
            session.add(
                Membership(
                    id=f"mem_{uuid.uuid4().hex[:8]}",
                    user_id=uid,
                    organization_id=u_org,
                    role=role,
                    status="active",
                )
            )
            tokens[key] = create_access_token(uid, role=role, org_id=u_org)

        session.add_all([
            Project(
                id=proj_open_id,
                name="Open Engineering Project",
                key="OEP",
                organization_id=org_id,
                lead_id=ids["proj_lead_member"],
                visibility="organization",
                created_at=_utc_now(),
            ),
            Project(
                id=proj_rest_id,
                name="Restricted Security Project",
                key="RSP",
                organization_id=org_id,
                lead_id=ids["lead"],
                visibility="restricted",
                created_at=_utc_now(),
            ),
        ])

        # Members on Open Engineering Project
        for key in (
            "owner",
            "manager",
            "other_manager",
            "lead",
            "proj_lead_member",
            "member",
            "employee",
            "developer",
            "viewer",
            "admin",
        ):
            pm_role = "lead" if key == "proj_lead_member" else ("owner" if key == "owner" else "member")
            session.add(
                ProjectMember(
                    id=f"pm_{uuid.uuid4().hex[:8]}",
                    project_id=proj_open_id,
                    user_id=ids[key],
                    role=pm_role,
                )
            )

        # Members on Restricted Security Project (note: "manager" is NOT added)
        for key, pm_role in [("lead", "lead"), ("member", "member")]:
            session.add(
                ProjectMember(
                    id=f"pm_{uuid.uuid4().hex[:8]}",
                    project_id=proj_rest_id,
                    user_id=ids[key],
                    role=pm_role,
                )
            )

        await session.commit()

    yield {
        "session_factory": session_factory,
        "org_id": org_id,
        "other_org_id": other_org_id,
        "proj_open_id": proj_open_id,
        "proj_rest_id": proj_rest_id,
        "ids": ids,
        "tokens": tokens,
    }

    app.dependency_overrides.clear()
    await engine.dispose()


def _headers(env, role_key: str) -> dict:
    return {"Authorization": f"Bearer {env['tokens'][role_key]}"}


@pytest.mark.anyio
@pytest.mark.parametrize("creator_key", ["manager", "lead", "proj_lead_member"])
async def test_creator_manager_and_team_lead_full_ticket_lifecycle_without_owner(governance_env, creator_key):
    """
    A Manager, org Team Lead, or project-level Team Lead who creates a ticket
    can manage its entire lifecycle (edit, assign/reassign, pass back, verify & close, reopen, audit history)
    without depending on the Organization Owner.
    """
    transport = httpx.ASGITransport(app=app)
    creator_id = governance_env["ids"][creator_key]
    member_id = governance_env["ids"]["member"]
    other_member_id = governance_env["ids"]["employee"]

    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Create unassigned ticket as Manager / Team Lead
        r_create = await client.post(
            "/api/v1/tickets",
            headers=_headers(governance_env, creator_key),
            json={
                "title": f"Lifecycle ticket by {creator_key}",
                "description": "Initial issue details",
                "severity": "critical",
                "project_id": governance_env["proj_open_id"],
            },
        )
        assert r_create.status_code == 201
        t = r_create.json()
        t_id = t["id"]
        assert t["reporter_id"] == creator_id
        assert t["can_manage_ticket"] is True
        assert t["can_verify_close"] is True

        # 2. Edit ticket details & assign to member via PATCH /{ticket_id}
        r_patch = await client.patch(
            f"/api/v1/tickets/{t_id}",
            headers=_headers(governance_env, creator_key),
            json={
                "title": f"Updated title by {creator_key}",
                "description": "Updated diagnostics",
                "assignee_id": member_id,
            },
        )
        assert r_patch.status_code == 200
        assert r_patch.json()["assignee_id"] == member_id
        assert r_patch.json()["can_manage_ticket"] is True

        # 3. Reassign directly to another member via POST /{ticket_id}/reassign
        r_reassign = await client.post(
            f"/api/v1/tickets/{t_id}/reassign",
            headers=_headers(governance_env, creator_key),
            json={
                "assignee_id": other_member_id,
                "message": "Reassigning directly to backend engineer for investigation.",
            },
        )
        assert r_reassign.status_code == 200
        reassigned = r_reassign.json()
        assert reassigned["status"] == "open"
        assert reassigned["ack_status"] == "pending"
        assert reassigned["assignee_id"] == other_member_id
        assert reassigned["can_manage_ticket"] is True

        # 4. Assignee acknowledges (status remains open), starts work (status -> in_progress), then passes back
        r_accept = await client.post(
            f"/api/v1/tickets/{t_id}/accept",
            headers=_headers(governance_env, "employee"),
            json={"version": reassigned["version"]},
        )
        assert r_accept.status_code == 200
        assert r_accept.json()["status"] == "open"

        r_start = await client.post(
            f"/api/v1/tickets/{t_id}/start-work",
            headers=_headers(governance_env, "employee"),
            json={"version": r_accept.json()["version"]},
        )
        assert r_start.status_code == 200
        assert r_start.json()["status"] == "in_progress"
        v_accepted = r_start.json()["version"]

        r_pass_back = await client.post(
            f"/api/v1/tickets/{t_id}/pass",
            headers=_headers(governance_env, "employee"),
            json={
                "to_user_id": creator_id,
                "message": "Root cause fixed and tested; passing back for verification.",
                "version": v_accepted,
            },
        )
        assert r_pass_back.status_code == 200
        passed_back = r_pass_back.json()
        assert passed_back["status"] == "passed"
        assert passed_back["assignee_id"] == creator_id
        assert passed_back["ack_status"] == "pending"
        v_passed = passed_back["version"]

        # Verify creator received handover Notification & TicketHandoff row
        async with governance_env["session_factory"]() as session:
            notifs = (
                await session.execute(
                    select(Notification).where(
                        Notification.user_id == creator_id,
                        Notification.target_id == t_id,
                    )
                )
            ).scalars().all()
            assert any(n.type == "ticket_assigned" and "Passed" in (n.title or "") for n in notifs)

            handoffs = (
                await session.execute(
                    select(TicketHandoff).where(
                        TicketHandoff.ticket_id == t_id,
                        TicketHandoff.kind == "pass",
                        TicketHandoff.to_user_id == creator_id,
                    )
                )
            ).scalars().all()
            assert len(handoffs) == 1
            assert handoffs[0].from_user_id == other_member_id

        # 5. Creator Manager / Team Lead explicitly acknowledges handover, then Verify & Closes the ticket
        r_creator_acc = await client.post(
            f"/api/v1/tickets/{t_id}/accept",
            headers=_headers(governance_env, creator_key),
            json={"version": v_passed},
        )
        assert r_creator_acc.status_code == 200
        v_passed = r_creator_acc.json()["version"]

        r_close = await client.post(
            f"/api/v1/tickets/{t_id}/close",
            headers=_headers(governance_env, creator_key),
            json={
                "resolution_summary": "Verified fix on staging environment and approved closure.",
                "verified_in_staging": True,
                "version": v_passed,
            },
        )
        assert r_close.status_code == 200
        closed_data = r_close.json()
        assert closed_data["status"] == "closed"
        assert closed_data["can_manage_ticket"] is True

        # 6. Creator Manager / Team Lead reopens the closed ticket via POST /{ticket_id}/reopen
        r_reopen = await client.post(
            f"/api/v1/tickets/{t_id}/reopen",
            headers=_headers(governance_env, creator_key),
            json={
                "message": "Regression observed in nightly run; reopening for follow-up.",
                "version": closed_data["version"],
            },
        )
        assert r_reopen.status_code == 200
        reopened = r_reopen.json()
        assert reopened["status"] == "open"
        assert reopened["can_manage_ticket"] is True

        # 7. View ticket details & verify activity/audit/handoffs record actual creator actor
        r_detail = await client.get(
            f"/api/v1/tickets/{t_id}",
            headers=_headers(governance_env, creator_key),
        )
        assert r_detail.status_code == 200
        detail = r_detail.json()
        assert detail["can_manage_ticket"] is True
        actions_by_creator = [a for a in detail["activities"] if a["actor_id"] == creator_id]
        assert any(a["action"] == "reopened" for a in actions_by_creator)
        assert any(a["action"] == "owner_reassigned" for a in actions_by_creator)

        r_handoffs = await client.get(
            f"/api/v1/tickets/{t_id}/handoffs",
            headers=_headers(governance_env, creator_key),
        )
        assert r_handoffs.status_code == 200
        assert any(h["kind"] == "reassign" and h["from_user_id"] == creator_id for h in r_handoffs.json())

    # Verify AuditLog records the real actor_id
    async with governance_env["session_factory"]() as session:
        logs = (
            await session.execute(select(AuditLog).where(AuditLog.organization_id == governance_env["org_id"]))
        ).scalars().all()
        assert any(l.action == "ticket_reopened" and l.actor_id == creator_id for l in logs)
        assert any(l.action == "ticket_reassigned" and l.actor_id == creator_id for l in logs)


@pytest.mark.anyio
async def test_non_creator_manager_and_lead_keep_verify_close_but_cannot_reopen_or_reassign(governance_env):
    """
    Managers and Team Leads who did NOT create a ticket retain Verify & Close
    within their authorized scope, but MUST NOT receive creator-specific governance
    permissions (reopen, reassign) for tickets created by other users.
    """
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # Ticket created by an ordinary member
        r_create = await client.post(
            "/api/v1/tickets",
            headers=_headers(governance_env, "member"),
            json={
                "title": "Ticket created by ordinary member",
                "description": "Need help",
                "severity": "major",
                "project_id": governance_env["proj_open_id"],
                "assignee_id": governance_env["ids"]["member"],
            },
        )
        assert r_create.status_code == 201
        t_id = r_create.json()["id"]

        # Non-creator Manager & Lead get can_verify_close=True, can_manage_ticket=False
        for role_key in ("manager", "other_manager", "lead"):
            r_get = await client.get(f"/api/v1/tickets/{t_id}", headers=_headers(governance_env, role_key))
            assert r_get.status_code == 200
            assert r_get.json()["can_verify_close"] is True
            assert r_get.json()["can_manage_ticket"] is False

            # Cannot reassign via POST /reassign
            r_reas = await client.post(
                f"/api/v1/tickets/{t_id}/reassign",
                headers=_headers(governance_env, role_key),
                json={
                    "assignee_id": governance_env["ids"]["employee"],
                    "message": "Attempting unauthorized reassign on another user ticket.",
                },
            )
            assert r_reas.status_code == 403
            assert r_reas.json()["error"]["code"] == "owner_required"

            # Cannot reassign via PATCH /{ticket_id}
            r_patch_assign = await client.patch(
                f"/api/v1/tickets/{t_id}",
                headers=_headers(governance_env, role_key),
                json={"assignee_id": governance_env["ids"]["employee"]},
            )
            assert r_patch_assign.status_code == 403

        # Member starts work on self-assigned ticket, then passes ticket to non-creator Manager -> Manager CAN still Verify & Close
        r_mem_sw = await client.post(
            f"/api/v1/tickets/{t_id}/start-work",
            headers=_headers(governance_env, "member"),
            json={},
        )
        assert r_mem_sw.status_code == 200
        r_pass = await client.post(
            f"/api/v1/tickets/{t_id}/pass",
            headers=_headers(governance_env, "member"),
            json={
                "to_user_id": governance_env["ids"]["manager"],
                "message": "Passing member ticket to manager for verification.",
            },
        )
        assert r_pass.status_code == 200

        r_mgr_acc = await client.post(
            f"/api/v1/tickets/{t_id}/accept",
            headers=_headers(governance_env, "manager"),
            json={"version": r_pass.json()["version"]},
        )
        assert r_mgr_acc.status_code == 200

        r_close = await client.post(
            f"/api/v1/tickets/{t_id}/close",
            headers=_headers(governance_env, "manager"),
            json={"resolution_summary": "Verified and closed by non-creator manager."},
        )
        assert r_close.status_code == 200
        assert r_close.json()["status"] == "closed"

        # Non-creator Manager & Lead CANNOT reopen closed ticket (both /reopen and PATCH /status)
        for role_key in ("manager", "other_manager", "lead"):
            r_reopen = await client.post(
                f"/api/v1/tickets/{t_id}/reopen",
                headers=_headers(governance_env, role_key),
                json={"message": "Non-creator trying to reopen."},
            )
            assert r_reopen.status_code == 403
            assert r_reopen.json()["error"]["code"] == "owner_required"

            r_status_open = await client.patch(
                f"/api/v1/tickets/{t_id}/status",
                headers=_headers(governance_env, role_key),
                json={"status": "open", "reason": "Trying deprecated reopen."},
            )
            assert r_status_open.status_code == 403

        # Organization Owner CAN still reopen and reassign tickets created by others
        r_owner_reopen = await client.post(
            f"/api/v1/tickets/{t_id}/reopen",
            headers=_headers(governance_env, "owner"),
            json={"message": "Owner reopening member-created ticket."},
        )
        assert r_owner_reopen.status_code == 200
        assert r_owner_reopen.json()["status"] == "open"


@pytest.mark.anyio
@pytest.mark.parametrize("role_key", ["member", "employee", "developer", "viewer", "admin"])
async def test_ordinary_roles_and_admin_receive_no_creator_governance_permissions(governance_env, role_key):
    """
    Ordinary members, employees, developers, viewers (and admins) must NOT receive
    creator governance permissions simply because they created a ticket.
    """
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        r_create = await client.post(
            "/api/v1/tickets",
            headers=_headers(governance_env, role_key),
            json={
                "title": f"Ticket by {role_key}",
                "description": "Self-created ticket",
                "severity": "minor",
                "project_id": governance_env["proj_open_id"],
            },
        )
        assert r_create.status_code == 201
        t = r_create.json()
        t_id = t["id"]
        assert t["reporter_id"] == governance_env["ids"][role_key]
        assert t["can_manage_ticket"] is False
        assert t["can_verify_close"] is False

        # Cannot reassign own ticket
        r_reas = await client.post(
            f"/api/v1/tickets/{t_id}/reassign",
            headers=_headers(governance_env, role_key),
            json={
                "assignee_id": governance_env["ids"]["member"],
                "message": "Ordinary creator trying to reassign own ticket.",
            },
        )
        assert r_reas.status_code == 403

        # Cannot assign via PATCH /{ticket_id}
        r_patch_assign = await client.patch(
            f"/api/v1/tickets/{t_id}",
            headers=_headers(governance_env, role_key),
            json={"assignee_id": governance_env["ids"]["member"]},
        )
        assert r_patch_assign.status_code == 403

        # Close ticket via Owner, then verify creator still cannot reopen
        await client.post(
            f"/api/v1/tickets/{t_id}/reassign",
            headers=_headers(governance_env, "owner"),
            json={
                "assignee_id": governance_env["ids"]["owner"],
                "message": "Owner taking ticket to close it.",
            },
        )
        await client.post(
            f"/api/v1/tickets/{t_id}/start-work",
            headers=_headers(governance_env, "owner"),
            json={},
        )
        r_close = await client.post(
            f"/api/v1/tickets/{t_id}/close",
            headers=_headers(governance_env, "owner"),
            json={"resolution_summary": "Closed by owner."},
        )
        assert r_close.status_code == 200

        r_reopen = await client.post(
            f"/api/v1/tickets/{t_id}/reopen",
            headers=_headers(governance_env, role_key),
            json={"message": "Ordinary creator trying to reopen own ticket."},
        )
        assert r_reopen.status_code == 403


@pytest.mark.anyio
async def test_restricted_project_cross_org_isolation_and_delete_preserved(governance_env):
    """
    Restricted project boundaries and cross-org isolation are enforced for creator governance,
    and existing ticket deletion permissions remain unchanged.
    """
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # Lead creates a ticket in restricted project (where Lead IS project lead)
        r_create = await client.post(
            "/api/v1/tickets",
            headers=_headers(governance_env, "lead"),
            json={
                "title": "Restricted incident",
                "description": "Security audit issue",
                "severity": "blocker",
                "project_id": governance_env["proj_rest_id"],
            },
        )
        assert r_create.status_code == 201
        t_id = r_create.json()["id"]

        # Lead (creator & project member) CAN reassign inside restricted project
        r_lead_reas = await client.post(
            f"/api/v1/tickets/{t_id}/reassign",
            headers=_headers(governance_env, "lead"),
            json={
                "assignee_id": governance_env["ids"]["member"],
                "message": "Assigning restricted incident to security member.",
            },
        )
        assert r_lead_reas.status_code == 200

        # Non-member Manager gets restricted_project_access_denied even on edit
        r_mgr_edit = await client.patch(
            f"/api/v1/tickets/{t_id}",
            headers=_headers(governance_env, "manager"),
            json={"title": "Hacked title"},
        )
        assert r_mgr_edit.status_code == 403

        # Cross-org Owner gets 404
        r_cross_org = await client.post(
            f"/api/v1/tickets/{t_id}/reassign",
            headers=_headers(governance_env, "outsider_owner"),
            json={
                "assignee_id": governance_env["ids"]["member"],
                "message": "Cross-org escalation attempt.",
            },
        )
        assert r_cross_org.status_code == 404

        # Final ticket deletion policy: ordinary member (even ticket creator) is denied 403; Owner succeeds 200
        r_del_tkt = await client.post(
            "/api/v1/tickets",
            headers=_headers(governance_env, "member"),
            json={
                "title": "Deletable ticket",
                "description": "Preserve delete behavior",
                "severity": "minor",
                "project_id": governance_env["proj_open_id"],
            },
        )
        assert r_del_tkt.status_code == 201
        del_id = r_del_tkt.json()["id"]
        r_del_member = await client.delete(f"/api/v1/tickets/{del_id}", headers=_headers(governance_env, "member"))
        assert r_del_member.status_code == 403
        r_del_owner = await client.delete(f"/api/v1/tickets/{del_id}", headers=_headers(governance_env, "owner"))
        assert r_del_owner.status_code == 200
        assert r_del_owner.json()["success"] is True


@pytest.mark.anyio
async def test_creator_role_revocation_enforced_by_backend(governance_env):
    """
    When a Manager, Team Lead, or project-level Lead has their qualifying role
    downgraded or revoked (even if User.role still holds a stale value), backend
    immediately revokes creator-specific governance and Verify & Close permissions.
    """
    transport = httpx.ASGITransport(app=app)
    sf = governance_env["session_factory"]

    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Manager creates a ticket, assigns & verifies initial governance = True
        r_mgr_create = await client.post(
            "/api/v1/tickets",
            headers=_headers(governance_env, "manager"),
            json={
                "title": "Manager revocation test ticket",
                "description": "Will test membership downgrade",
                "severity": "major",
                "project_id": governance_env["proj_open_id"],
                "assignee_id": governance_env["ids"]["member"],
            },
        )
        assert r_mgr_create.status_code == 201
        t_mgr_id = r_mgr_create.json()["id"]
        assert r_mgr_create.json()["can_manage_ticket"] is True

        # Downgrade Manager's Membership.role to "member" while leaving User.role="manager"
        async with sf() as session:
            m_res = await session.execute(
                select(Membership).where(
                    Membership.user_id == governance_env["ids"]["manager"],
                    Membership.organization_id == governance_env["org_id"],
                )
            )
            m_obj = m_res.scalars().first()
            m_obj.role = "member"
            await session.commit()

        # Verify permission flags & backend endpoints reject downgraded Manager
        r_get_downgraded = await client.get(
            f"/api/v1/tickets/{t_mgr_id}",
            headers=_headers(governance_env, "manager"),
        )
        assert r_get_downgraded.status_code == 200
        assert r_get_downgraded.json()["can_manage_ticket"] is False
        assert r_get_downgraded.json()["can_verify_close"] is False

        r_reas_revoked = await client.post(
            f"/api/v1/tickets/{t_mgr_id}/reassign",
            headers=_headers(governance_env, "manager"),
            json={
                "assignee_id": governance_env["ids"]["employee"],
                "message": "Should fail after manager role revocation.",
            },
        )
        assert r_reas_revoked.status_code == 403

        # Close ticket via Owner, then downgraded creator Manager cannot reopen or verify & close
        await client.post(
            f"/api/v1/tickets/{t_mgr_id}/reassign",
            headers=_headers(governance_env, "owner"),
            json={
                "assignee_id": governance_env["ids"]["manager"],
                "message": "Passing back to downgraded manager to check Verify & Close fails.",
            },
        )
        r_close_revoked = await client.post(
            f"/api/v1/tickets/{t_mgr_id}/close",
            headers=_headers(governance_env, "manager"),
            json={"resolution_summary": "Should be denied after role revocation."},
        )
        assert r_close_revoked.status_code == 403

        # Fallback: Organization Owner takes and closes, and downgraded Manager cannot reopen
        await client.post(
            f"/api/v1/tickets/{t_mgr_id}/reassign",
            headers=_headers(governance_env, "owner"),
            json={
                "assignee_id": governance_env["ids"]["owner"],
                "message": "Owner fallback takes verification when creator lost eligibility.",
            },
        )
        await client.post(
            f"/api/v1/tickets/{t_mgr_id}/start-work",
            headers=_headers(governance_env, "owner"),
            json={},
        )
        r_owner_close = await client.post(
            f"/api/v1/tickets/{t_mgr_id}/close",
            headers=_headers(governance_env, "owner"),
            json={"resolution_summary": "Closed by Owner fallback."},
        )
        assert r_owner_close.status_code == 200

        r_reopen_revoked = await client.post(
            f"/api/v1/tickets/{t_mgr_id}/reopen",
            headers=_headers(governance_env, "manager"),
            json={"message": "Should fail after role downgrade."},
        )
        assert r_reopen_revoked.status_code == 403

        # 2. Project-level Team Lead creates a ticket, then loses Project.lead_id & ProjectMember lead role
        r_pl_create = await client.post(
            "/api/v1/tickets",
            headers=_headers(governance_env, "proj_lead_member"),
            json={
                "title": "Project lead revocation test",
                "description": "Will revoke project lead role",
                "severity": "critical",
                "project_id": governance_env["proj_open_id"],
            },
        )
        assert r_pl_create.status_code == 201
        t_pl_id = r_pl_create.json()["id"]
        assert r_pl_create.json()["can_manage_ticket"] is True

        async with sf() as session:
            proj_obj = (
                await session.execute(select(Project).where(Project.id == governance_env["proj_open_id"]))
            ).scalars().first()
            proj_obj.lead_id = None
            pm_obj = (
                await session.execute(
                    select(ProjectMember).where(
                        ProjectMember.project_id == governance_env["proj_open_id"],
                        ProjectMember.user_id == governance_env["ids"]["proj_lead_member"],
                    )
                )
            ).scalars().first()
            pm_obj.role = "member"
            await session.commit()

        r_pl_after = await client.get(
            f"/api/v1/tickets/{t_pl_id}",
            headers=_headers(governance_env, "proj_lead_member"),
        )
        assert r_pl_after.status_code == 200
        assert r_pl_after.json()["can_manage_ticket"] is False
        assert r_pl_after.json()["can_verify_close"] is False

        r_pl_reas_denied = await client.post(
            f"/api/v1/tickets/{t_pl_id}/reassign",
            headers=_headers(governance_env, "proj_lead_member"),
            json={
                "assignee_id": governance_env["ids"]["member"],
                "message": "Should fail after project lead revocation.",
            },
        )
        assert r_pl_reas_denied.status_code == 403

        # 3. Suspended membership revokes Manager permissions even with stale User.role
        async with sf() as session:
            m_lead = (
                await session.execute(
                    select(Membership).where(
                        Membership.user_id == governance_env["ids"]["lead"],
                        Membership.organization_id == governance_env["org_id"],
                    )
                )
            ).scalars().first()
            m_lead.status = "suspended"
            await session.commit()

        r_susp = await client.post(
            f"/api/v1/tickets/{t_pl_id}/reopen",
            headers=_headers(governance_env, "lead"),
            json={"message": "Suspended lead cannot govern."},
        )
        assert r_susp.status_code in (403, 404)


@pytest.mark.anyio
async def test_handover_owner_workflow_and_fallback_when_creator_ineligible(governance_env):
    """
    - Existing Owner-created ticket handover and Owner verification continue working.
    - When a ticket's Manager/Lead creator becomes suspended or loses restricted project access,
      direct pass to them is blocked and Developer falls back to passing to the Organization Owner.
    """
    transport = httpx.ASGITransport(app=app)
    sf = governance_env["session_factory"]

    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Existing Owner-created ticket -> Developer works & passes to Owner -> Owner verifies & closes
        r_own_tkt = await client.post(
            "/api/v1/tickets",
            headers=_headers(governance_env, "owner"),
            json={
                "title": "Owner-created verification ticket",
                "description": "Preserve existing owner verification",
                "severity": "major",
                "project_id": governance_env["proj_open_id"],
                "assignee_id": governance_env["ids"]["member"],
            },
        )
        assert r_own_tkt.status_code == 201
        own_tkt_id = r_own_tkt.json()["id"]

        r_acc = await client.post(
            f"/api/v1/tickets/{own_tkt_id}/accept",
            headers=_headers(governance_env, "member"),
            json={},
        )
        assert r_acc.status_code == 200
        r_own_start = await client.post(
            f"/api/v1/tickets/{own_tkt_id}/start-work",
            headers=_headers(governance_env, "member"),
            json={},
        )
        assert r_own_start.status_code == 200

        r_pass_owner = await client.post(
            f"/api/v1/tickets/{own_tkt_id}/pass",
            headers=_headers(governance_env, "member"),
            json={
                "to_user_id": governance_env["ids"]["owner"],
                "message": "Passing Owner-created ticket to Owner for verification.",
            },
        )
        assert r_pass_owner.status_code == 200
        assert r_pass_owner.json()["status"] == "passed"
        assert r_pass_owner.json()["assignee_id"] == governance_env["ids"]["owner"]

        r_owner_acc = await client.post(
            f"/api/v1/tickets/{own_tkt_id}/accept",
            headers=_headers(governance_env, "owner"),
            json={"version": r_pass_owner.json()["version"]},
        )
        assert r_owner_acc.status_code == 200

        r_close_owner = await client.post(
            f"/api/v1/tickets/{own_tkt_id}/close",
            headers=_headers(governance_env, "owner"),
            json={"resolution_summary": "Verified by Organization Owner."},
        )
        assert r_close_owner.status_code == 200
        assert r_close_owner.json()["status"] == "closed"

        # 2. Manager-created ticket where Manager later becomes suspended -> Developer falls back to Owner
        r_mgr_tkt = await client.post(
            "/api/v1/tickets",
            headers=_headers(governance_env, "manager"),
            json={
                "title": "Manager creator suspended before passback",
                "description": "Tests fallback to Owner",
                "severity": "critical",
                "project_id": governance_env["proj_open_id"],
                "assignee_id": governance_env["ids"]["member"],
            },
        )
        assert r_mgr_tkt.status_code == 201
        mgr_tkt_id = r_mgr_tkt.json()["id"]

        await client.post(
            f"/api/v1/tickets/{mgr_tkt_id}/accept",
            headers=_headers(governance_env, "member"),
            json={},
        )
        await client.post(
            f"/api/v1/tickets/{mgr_tkt_id}/start-work",
            headers=_headers(governance_env, "member"),
            json={},
        )

        # Suspend creator Manager
        async with sf() as session:
            m_mgr = (
                await session.execute(
                    select(Membership).where(
                        Membership.user_id == governance_env["ids"]["manager"],
                        Membership.organization_id == governance_env["org_id"],
                    )
                )
            ).scalars().first()
            m_mgr.status = "suspended"
            await session.commit()

        # Developer cannot pass back to suspended creator -> 403 target_user_suspended
        r_pass_susp = await client.post(
            f"/api/v1/tickets/{mgr_tkt_id}/pass",
            headers=_headers(governance_env, "member"),
            json={
                "to_user_id": governance_env["ids"]["manager"],
                "message": "Trying to pass back to suspended manager.",
            },
        )
        assert r_pass_susp.status_code == 403
        assert r_pass_susp.json()["error"]["code"] == "target_user_suspended"

        # Fallback: Developer passes to Organization Owner -> Owner receives notification & verifies/closes
        r_pass_fb = await client.post(
            f"/api/v1/tickets/{mgr_tkt_id}/pass",
            headers=_headers(governance_env, "member"),
            json={
                "to_user_id": governance_env["ids"]["owner"],
                "message": "Creator inactive/suspended; passing to Owner for verification.",
            },
        )
        assert r_pass_fb.status_code == 200
        assert r_pass_fb.json()["status"] == "passed"
        assert r_pass_fb.json()["assignee_id"] == governance_env["ids"]["owner"]

        r_fb_acc = await client.post(
            f"/api/v1/tickets/{mgr_tkt_id}/accept",
            headers=_headers(governance_env, "owner"),
            json={"version": r_pass_fb.json()["version"]},
        )
        assert r_fb_acc.status_code == 200

        r_fb_close = await client.post(
            f"/api/v1/tickets/{mgr_tkt_id}/close",
            headers=_headers(governance_env, "owner"),
            json={"resolution_summary": "Closed via Owner fallback workflow."},
        )
        assert r_fb_close.status_code == 200
        assert r_fb_close.json()["status"] == "closed"

        async with sf() as session:
            owner_notifs = (
                await session.execute(
                    select(Notification).where(
                        Notification.user_id == governance_env["ids"]["owner"],
                        Notification.target_id == mgr_tkt_id,
                        Notification.type == "ticket_assigned",
                    )
                )
            ).scalars().all()
            assert len(owner_notifs) >= 1

