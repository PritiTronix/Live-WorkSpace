import json
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.security import create_access_token
from backend.app.core.websockets import ws_manager
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import (
    AuditLog,
    Membership,
    Notification,
    Organization,
    Project,
    ProjectMember,
    RCARecord,
    Ticket,
    TicketActivity,
    TicketAttachment,
    TicketComment,
    User,
    WorkspaceSetting,
)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(scope="function")
async def test_env():
    """Isolated in-memory database for Batch 8 mandatory ticket ack tests."""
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

    org1_id = f"test_org1_{uuid.uuid4().hex[:8]}"
    org2_id = f"test_org2_{uuid.uuid4().hex[:8]}"
    owner1_id = f"test_owner1_{uuid.uuid4().hex[:8]}"
    lead1_id = f"test_lead1_{uuid.uuid4().hex[:8]}"
    u1_id = f"test_u1_{uuid.uuid4().hex[:8]}"
    u2_id = f"test_u2_{uuid.uuid4().hex[:8]}"
    u3_id = f"test_u3_{uuid.uuid4().hex[:8]}"
    viewer_id = f"test_viewer_{uuid.uuid4().hex[:8]}"
    u_org2_id = f"test_uorg2_{uuid.uuid4().hex[:8]}"
    proj1_id = f"test_proj1_{uuid.uuid4().hex[:8]}"
    proj_restricted_id = f"test_proj_r_{uuid.uuid4().hex[:8]}"
    proj2_id = f"test_proj2_{uuid.uuid4().hex[:8]}"

    now = _utc_now()
    async with session_factory() as session:
        session.add_all([
            Organization(
                id=org1_id,
                name="Test Batch8 Org 1",
                slug=f"test-b8-org1-{uuid.uuid4().hex[:4]}",
                created_at=now,
            ),
            Organization(
                id=org2_id,
                name="Test Batch8 Org 2",
                slug=f"test-b8-org2-{uuid.uuid4().hex[:4]}",
                created_at=now,
            ),
            User(
                id=owner1_id,
                email="test_owner1@b8.example",
                hashed_password="pw",
                full_name="Test Owner One",
                role="owner",
                is_active=True,
                email_verified=True,
                organization_id=org1_id,
                created_at=now,
            ),
            User(
                id=lead1_id,
                email="test_lead1@b8.example",
                hashed_password="pw",
                full_name="Test Lead One",
                role="member",
                is_active=True,
                email_verified=True,
                organization_id=org1_id,
                created_at=now,
            ),
            User(
                id=u1_id,
                email="test_u1@b8.example",
                hashed_password="pw",
                full_name="Test Member One",
                role="member",
                is_active=True,
                email_verified=True,
                organization_id=org1_id,
                created_at=now,
            ),
            User(
                id=u2_id,
                email="test_u2@b8.example",
                hashed_password="pw",
                full_name="Test Member Two",
                role="member",
                is_active=True,
                email_verified=True,
                organization_id=org1_id,
                notification_preferences=json.dumps({
                    "muted_types": ["ticket_assigned", "ticket_ack_overdue", "sla_breach"],
                }),
                created_at=now,
            ),
            User(
                id=u3_id,
                email="test_u3@b8.example",
                hashed_password="pw",
                full_name="Test Member Three",
                role="member",
                is_active=True,
                email_verified=True,
                organization_id=org1_id,
                created_at=now,
            ),
            User(
                id=viewer_id,
                email="test_viewer@b8.example",
                hashed_password="pw",
                full_name="Test Viewer",
                role="viewer",
                is_active=True,
                email_verified=True,
                organization_id=org1_id,
                created_at=now,
            ),
            User(
                id=u_org2_id,
                email="test_uorg2@b8.example",
                hashed_password="pw",
                full_name="Test Org2 User",
                role="owner",
                is_active=True,
                email_verified=True,
                organization_id=org2_id,
                created_at=now,
            ),
            Membership(id=str(uuid.uuid4()), user_id=owner1_id, organization_id=org1_id, role="owner", status="active"),
            Membership(id=str(uuid.uuid4()), user_id=lead1_id, organization_id=org1_id, role="member", status="active"),
            Membership(id=str(uuid.uuid4()), user_id=u1_id, organization_id=org1_id, role="member", status="active"),
            Membership(id=str(uuid.uuid4()), user_id=u2_id, organization_id=org1_id, role="member", status="active"),
            Membership(id=str(uuid.uuid4()), user_id=u3_id, organization_id=org1_id, role="member", status="active"),
            Membership(id=str(uuid.uuid4()), user_id=viewer_id, organization_id=org1_id, role="viewer", status="active"),
            Membership(id=str(uuid.uuid4()), user_id=u_org2_id, organization_id=org2_id, role="owner", status="active"),
            # Multi-org membership for u1 in org2 as well
            Membership(id=str(uuid.uuid4()), user_id=u1_id, organization_id=org2_id, role="member", status="active"),
            WorkspaceSetting(
                id=str(uuid.uuid4()),
                organization_id=org1_id,
                sla_config=json.dumps({
                    "configured": True,
                    "targets": {
                        "critical": {"response_value": 15, "response_unit": "minutes", "resolution_value": 4, "resolution_unit": "hours"},
                        "major": {"response_value": 30, "response_unit": "minutes", "resolution_value": 8, "resolution_unit": "hours"},
                    },
                }),
            ),
            Project(
                id=proj1_id,
                name="Test Open Project",
                key="B8OP",
                visibility="organization",
                organization_id=org1_id,
                lead_id=lead1_id,
                created_at=now,
            ),
            Project(
                id=proj_restricted_id,
                name="Test Restricted Project",
                key="B8RS",
                visibility="restricted",
                organization_id=org1_id,
                lead_id=lead1_id,
                created_at=now,
            ),
            Project(
                id=proj2_id,
                name="Test Org2 Project",
                key="B8O2",
                visibility="organization",
                organization_id=org2_id,
                lead_id=u_org2_id,
                created_at=now,
            ),
            ProjectMember(id=str(uuid.uuid4()), project_id=proj1_id, user_id=owner1_id, role="owner", created_at=now),
            ProjectMember(id=str(uuid.uuid4()), project_id=proj1_id, user_id=lead1_id, role="lead", created_at=now),
            ProjectMember(id=str(uuid.uuid4()), project_id=proj1_id, user_id=u1_id, role="developer", created_at=now),
            ProjectMember(id=str(uuid.uuid4()), project_id=proj1_id, user_id=u2_id, role="developer", created_at=now),
            ProjectMember(id=str(uuid.uuid4()), project_id=proj1_id, user_id=u3_id, role="developer", created_at=now),
            ProjectMember(id=str(uuid.uuid4()), project_id=proj_restricted_id, user_id=owner1_id, role="owner", created_at=now),
            ProjectMember(id=str(uuid.uuid4()), project_id=proj_restricted_id, user_id=lead1_id, role="lead", created_at=now),
            ProjectMember(id=str(uuid.uuid4()), project_id=proj_restricted_id, user_id=u2_id, role="developer", created_at=now),
            ProjectMember(id=str(uuid.uuid4()), project_id=proj2_id, user_id=u_org2_id, role="owner", created_at=now),
            ProjectMember(id=str(uuid.uuid4()), project_id=proj2_id, user_id=u1_id, role="developer", created_at=now),
        ])
        await session.commit()

    tokens = {
        "owner1": create_access_token(owner1_id, role="owner", org_id=org1_id),
        "lead1": create_access_token(lead1_id, role="member", org_id=org1_id),
        "u1": create_access_token(u1_id, role="member", org_id=org1_id),
        "u1_org2": create_access_token(u1_id, role="member", org_id=org2_id),
        "u2": create_access_token(u2_id, role="member", org_id=org1_id),
        "u3": create_access_token(u3_id, role="member", org_id=org1_id),
        "viewer": create_access_token(viewer_id, role="viewer", org_id=org1_id),
        "org2": create_access_token(u_org2_id, role="owner", org_id=org2_id),
    }

    yield {
        "session_factory": session_factory,
        "org1_id": org1_id,
        "org2_id": org2_id,
        "owner1_id": owner1_id,
        "lead1_id": lead1_id,
        "u1_id": u1_id,
        "u2_id": u2_id,
        "u3_id": u3_id,
        "viewer_id": viewer_id,
        "u_org2_id": u_org2_id,
        "proj1_id": proj1_id,
        "proj_restricted_id": proj_restricted_id,
        "proj2_id": proj2_id,
        "tokens": tokens,
    }

    app.dependency_overrides.clear()
    await engine.dispose()


@pytest.mark.anyio
async def test_assignment_reassignment_and_targeted_ws_sync(test_env, monkeypatch):
    ws_users_spy = AsyncMock()
    monkeypatch.setattr(ws_manager, "broadcast_to_users", ws_users_spy)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # Unauthenticated rejected
        r_unauth = await client.get("/api/v1/tickets/pending-acknowledgments")
        assert r_unauth.status_code == 401

        # Self-assignment does NOT trigger pending acknowledgment
        r_self = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
            json={
                "title": "Self-assigned ticket",
                "description": "No modal needed",
                "severity": "major",
                "project_id": test_env["proj1_id"],
                "assignee_id": test_env["u1_id"],
            },
        )
        assert r_self.status_code == 201
        r_u1_pending = await client.get(
            "/api/v1/tickets/pending-acknowledgments",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
        )
        assert r_u1_pending.status_code == 200
        assert r_u1_pending.json()["items"] == []

        # Assignment to u2 (even with muted informational notification preferences!) creates pending action
        ws_users_spy.reset_mock()
        r_assign = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {test_env['tokens']['owner1']}"},
            json={
                "title": "Production ingress outage",
                "description": "Edge gateway returning 502",
                "severity": "critical",
                "project_id": test_env["proj1_id"],
                "assignee_id": test_env["u2_id"],
            },
        )
        assert r_assign.status_code == 201
        tkt = r_assign.json()

        # Verify targeted WS sync emitted to u2 in org1
        assert any(
            call.args[0] == test_env["org1_id"]
            and test_env["u2_id"] in call.args[1]
            and call.args[2] == "mandatory_ack_sync"
            for call in ws_users_spy.call_args_list
        )

        # u2 sees the pending acknowledgment with full context
        r_u2_pending = await client.get(
            "/api/v1/tickets/pending-acknowledgments",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
        )
        assert r_u2_pending.status_code == 200
        u2_data = r_u2_pending.json()
        assert u2_data["total"] == 1
        item = u2_data["items"][0]
        assert item["ticket_id"] == tkt["id"]
        assert item["ticket_number"] == tkt["ticket_number"]
        assert item["title"] == "Production ingress outage"
        assert item["severity"] == "critical"
        assert item["project_name"] == "Test Open Project"
        assert item["assigned_by"] == test_env["owner1_id"]
        assert item["assigned_by_name"] == "Test Owner One"
        assert item["assigned_at"] is not None
        assert item["deadline"] is not None
        assert item["ack_limit_minutes"] == 15
        assert item["assignment_kind"] == "assign"
        first_key = item["assignment_key"]

        # Owner reassigns ticket from u2 -> u3 with required handoff note
        ws_users_spy.reset_mock()
        r_reassign = await client.post(
            f"/api/v1/tickets/{tkt['id']}/reassign",
            headers={"Authorization": f"Bearer {test_env['tokens']['owner1']}"},
            json={
                "assignee_id": test_env["u3_id"],
                "message": "Reassigning to on-call specialist for faster mitigation.",
                "version": tkt["version"],
            },
        )
        assert r_reassign.status_code == 200

        # Both previous holder u2 and new assignee u3 get targeted mandatory_ack_sync
        assert any(
            call.args[0] == test_env["org1_id"]
            and test_env["u2_id"] in call.args[1]
            and test_env["u3_id"] in call.args[1]
            and call.args[2] == "mandatory_ack_sync"
            for call in ws_users_spy.call_args_list
        )

        # u2 no longer has the stale pending action
        r_u2_after = await client.get(
            "/api/v1/tickets/pending-acknowledgments",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
        )
        assert r_u2_after.status_code == 200
        assert r_u2_after.json()["items"] == []

        # u3 sees the reassigned pending action with handoff context and new assignment_key
        r_u3_pending = await client.get(
            "/api/v1/tickets/pending-acknowledgments",
            headers={"Authorization": f"Bearer {test_env['tokens']['u3']}"},
        )
        assert r_u3_pending.status_code == 200
        u3_items = r_u3_pending.json()["items"]
        assert len(u3_items) == 1
        assert u3_items[0]["ticket_id"] == tkt["id"]
        assert u3_items[0]["assignment_kind"] == "reassign"
        assert "on-call specialist" in (u3_items[0]["assignment_context"] or "")
        assert u3_items[0]["assignment_key"] != first_key


@pytest.mark.anyio
async def test_ack_success_duplicate_concurrency_and_sla_preservation(test_env):
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        r_create = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
            json={
                "title": "Database connection pool spike",
                "description": "Investigate pgbouncer queue depth",
                "severity": "major",
                "project_id": test_env["proj1_id"],
                "assignee_id": test_env["u2_id"],
            },
        )
        assert r_create.status_code == 201
        created = r_create.json()
        t_id = created["id"]
        orig_deadline = created["deadline"]

        # Stale version fails with 409 and ticket stays pending
        r_bad_ver = await client.post(
            f"/api/v1/tickets/{t_id}/accept",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"version": 999},
        )
        assert r_bad_ver.status_code == 409

        r_still_pending = await client.get(
            "/api/v1/tickets/pending-acknowledgments",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
        )
        assert r_still_pending.json()["total"] == 1

        # Non-assignee cannot acknowledge
        r_forb = await client.post(
            f"/api/v1/tickets/{t_id}/accept",
            headers={"Authorization": f"Bearer {test_env['tokens']['u3']}"},
            json={"version": created["version"]},
        )
        assert r_forb.status_code == 403

        # Valid acknowledgment succeeds, preserves SLA deadline, clears pending queue
        r_ok = await client.post(
            f"/api/v1/tickets/{t_id}/accept",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"version": created["version"]},
        )
        assert r_ok.status_code == 200
        accepted = r_ok.json()
        assert accepted["ack_status"] == "accepted"
        assert accepted["status"] == "in_progress"
        assert accepted["deadline"].rstrip("Z") == orig_deadline.rstrip("Z")

        r_after = await client.get(
            "/api/v1/tickets/pending-acknowledgments",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
        )
        assert r_after.status_code == 200
        assert r_after.json()["items"] == []

        # Duplicate acknowledgment returns 409 and does not create any pending item
        r_dup = await client.post(
            f"/api/v1/tickets/{t_id}/accept",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"version": created["version"]},
        )
        assert r_dup.status_code == 409


@pytest.mark.anyio
async def test_multiple_pending_queue_order_refresh_and_deletion_cleanup(test_env):
    sf = test_env["session_factory"]
    now = _utc_now()
    t_old_id = f"test_tkt_{uuid.uuid4().hex[:8]}"
    t_new_id = f"test_tkt_{uuid.uuid4().hex[:8]}"
    t_closed_id = f"test_tkt_{uuid.uuid4().hex[:8]}"

    async with sf() as session:
        session.add_all([
            Ticket(
                id=t_new_id,
                ticket_number="TKT-B8NEW",
                title="Newer pending assignment",
                severity="minor",
                status="open",
                project_id=test_env["proj1_id"],
                reporter_id=test_env["u1_id"],
                assignee_id=test_env["u2_id"],
                ack_status="pending",
                assigned_at=now - timedelta(minutes=2),
                assigned_by=test_env["u1_id"],
                created_at=now - timedelta(minutes=2),
                updated_at=now - timedelta(minutes=2),
            ),
            Ticket(
                id=t_old_id,
                ticket_number="TKT-B8OLD",
                title="Older pending assignment",
                severity="blocker",
                status="passed",
                project_id=test_env["proj1_id"],
                reporter_id=test_env["u1_id"],
                assignee_id=test_env["u2_id"],
                ack_status="pending",
                assigned_at=now - timedelta(minutes=20),
                assigned_by=test_env["owner1_id"],
                created_at=now - timedelta(minutes=20),
                updated_at=now - timedelta(minutes=20),
            ),
            # Closed ticket with pending ack_status must NEVER block
            Ticket(
                id=t_closed_id,
                ticket_number="TKT-B8CLS",
                title="Already closed ticket",
                severity="major",
                status="closed",
                project_id=test_env["proj1_id"],
                reporter_id=test_env["u1_id"],
                assignee_id=test_env["u2_id"],
                ack_status="pending",
                assigned_at=now - timedelta(minutes=30),
                assigned_by=test_env["u1_id"],
                created_at=now - timedelta(minutes=30),
                updated_at=now - timedelta(minutes=30),
            ),
        ])
        await session.commit()

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # Deterministic FIFO order across repeated calls (refresh / reconnect)
        for _ in range(2):
            r = await client.get(
                "/api/v1/tickets/pending-acknowledgments",
                headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            )
            assert r.status_code == 200
            items = r.json()["items"]
            assert [i["ticket_id"] for i in items] == [t_old_id, t_new_id]
            assert len({i["assignment_key"] for i in items}) == 2

        # Deleting the older ticket removes it cleanly from queue
        r_del = await client.delete(
            f"/api/v1/tickets/{t_old_id}",
            headers={"Authorization": f"Bearer {test_env['tokens']['owner1']}"},
        )
        assert r_del.status_code == 200

        r_after_del = await client.get(
            "/api/v1/tickets/pending-acknowledgments",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
        )
        assert r_after_del.status_code == 200
        assert [i["ticket_id"] for i in r_after_del.json()["items"]] == [t_new_id]


@pytest.mark.anyio
async def test_tenant_isolation_restricted_projects_viewer_and_revoked_membership(test_env):
    sf = test_env["session_factory"]
    now = _utc_now()
    t_org2_id = f"test_tkt_{uuid.uuid4().hex[:8]}"
    t_viewer_id = f"test_tkt_{uuid.uuid4().hex[:8]}"

    async with sf() as session:
        session.add_all([
            Ticket(
                id=t_org2_id,
                ticket_number="TKT-B8O2",
                title="Org2 pending ticket for multi-org user u1",
                severity="major",
                status="open",
                project_id=test_env["proj2_id"],
                reporter_id=test_env["u_org2_id"],
                assignee_id=test_env["u1_id"],
                ack_status="pending",
                assigned_at=now - timedelta(minutes=5),
                assigned_by=test_env["u_org2_id"],
                created_at=now - timedelta(minutes=5),
                updated_at=now - timedelta(minutes=5),
            ),
            Ticket(
                id=t_viewer_id,
                ticket_number="TKT-B8VW",
                title="Viewer should not receive un-actionable lock",
                severity="minor",
                status="open",
                project_id=test_env["proj1_id"],
                reporter_id=test_env["owner1_id"],
                assignee_id=test_env["viewer_id"],
                ack_status="pending",
                assigned_at=now - timedelta(minutes=5),
                assigned_by=test_env["owner1_id"],
                created_at=now - timedelta(minutes=5),
                updated_at=now - timedelta(minutes=5),
            ),
        ])
        await session.commit()

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Tenant isolation & organization switch: u1 in Org1 does NOT see Org2 pending ticket;
        # after switching organization to Org2, u1 DOES see Org2 pending ticket.
        r_u1_org1 = await client.get(
            "/api/v1/tickets/pending-acknowledgments",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
        )
        assert r_u1_org1.status_code == 200
        assert r_u1_org1.json()["items"] == []

        r_switch = await client.post(
            "/api/v1/auth/switch-organization",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
            json={"organization_id": test_env["org2_id"]},
        )
        assert r_switch.status_code == 200
        org2_token = r_switch.cookies.get("lw_access_token") or r_switch.json().get("access_token")
        assert org2_token
        client.cookies.clear()

        r_u1_org2 = await client.get(
            "/api/v1/tickets/pending-acknowledgments",
            headers={"Authorization": f"Bearer {org2_token}"},
        )
        assert r_u1_org2.status_code == 200
        assert [i["ticket_id"] for i in r_u1_org2.json()["items"]] == [t_org2_id]

        # 2. Read-only viewer cannot acknowledge -> excluded from pending-acknowledgments
        r_viewer = await client.get(
            "/api/v1/tickets/pending-acknowledgments",
            headers={"Authorization": f"Bearer {test_env['tokens']['viewer']}"},
        )
        assert r_viewer.status_code == 200
        assert r_viewer.json()["items"] == []

        # 3. Restricted project access: assign ticket in restricted project to u2
        r_res_tkt = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {test_env['tokens']['owner1']}"},
            json={
                "title": "Restricted security incident",
                "description": "Confidential triage",
                "severity": "blocker",
                "project_id": test_env["proj_restricted_id"],
                "assignee_id": test_env["u2_id"],
            },
        )
        assert r_res_tkt.status_code == 201
        res_tkt_id = r_res_tkt.json()["id"]

        r_u2_res = await client.get(
            "/api/v1/tickets/pending-acknowledgments",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
        )
        assert [i["ticket_id"] for i in r_u2_res.json()["items"]] == [res_tkt_id]

        # Remove u2 from the restricted project -> pending item disappears immediately
        async with sf() as session:
            pm_row = (
                await session.execute(
                    select(ProjectMember).where(
                        ProjectMember.project_id == test_env["proj_restricted_id"],
                        ProjectMember.user_id == test_env["u2_id"],
                    )
                )
            ).scalars().first()
            assert pm_row is not None
            pm_id = pm_row.id

        r_remove_pm = await client.delete(
            f"/api/v1/projects/{test_env['proj_restricted_id']}/members/{pm_id}",
            headers={"Authorization": f"Bearer {test_env['tokens']['owner1']}"},
        )
        assert r_remove_pm.status_code == 200

        r_u2_after_remove = await client.get(
            "/api/v1/tickets/pending-acknowledgments",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
        )
        assert r_u2_after_remove.status_code == 200
        assert r_u2_after_remove.json()["items"] == []

        # 4. Revoked org membership blocks access cleanly
        async with sf() as session:
            mem = (
                await session.execute(
                    select(Membership).where(
                        Membership.user_id == test_env["u2_id"],
                        Membership.organization_id == test_env["org1_id"],
                    )
                )
            ).scalars().first()
            mem.status = "suspended"
            await session.commit()

        r_suspended = await client.get(
            "/api/v1/tickets/pending-acknowledgments",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
        )
        assert r_suspended.status_code in (401, 403)


@pytest.mark.anyio
async def test_assignment_key_stability_reassignment_back_and_stale_assignment_rejection(test_env):
    sf = test_env["session_factory"]
    now = _utc_now()
    t_legacy_id = f"test_tkt_{uuid.uuid4().hex[:8]}"

    async with sf() as session:
        session.add(
            Ticket(
                id=t_legacy_id,
                ticket_number="TKT-B8LEG",
                title="Legacy pending ticket without assigned_at",
                severity="minor",
                status="open",
                project_id=test_env["proj1_id"],
                reporter_id=test_env["owner1_id"],
                assignee_id=test_env["u2_id"],
                ack_status="pending",
                assigned_at=None,
                assigned_by=test_env["owner1_id"],
                created_at=now - timedelta(minutes=10),
                updated_at=now - timedelta(minutes=10),
            )
        )
        await session.commit()

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Legacy ticket without assigned_at keeps stable assignment_key across unrelated edits by owner
        r_leg_1 = await client.get(
            "/api/v1/tickets/pending-acknowledgments",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
        )
        assert r_leg_1.status_code == 200
        leg_key_1 = r_leg_1.json()["items"][0]["assignment_key"]

        r_edit_leg = await client.patch(
            f"/api/v1/tickets/{t_legacy_id}",
            headers={"Authorization": f"Bearer {test_env['tokens']['owner1']}"},
            json={"title": "Updated legacy title without changing assignee"},
        )
        assert r_edit_leg.status_code == 200

        r_leg_2 = await client.get(
            "/api/v1/tickets/pending-acknowledgments",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
        )
        assert r_leg_2.json()["items"][0]["assignment_key"] == leg_key_1

        # 2. Normal ticket: assignment_key stays stable across unrelated edits (title/severity/deadline),
        #    changes on reassignment back to u2, and rejects stale assignment_key/version on /accept
        r_create = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {test_env['tokens']['owner1']}"},
            json={
                "title": "Reassignment stability test",
                "description": "Original description",
                "severity": "major",
                "project_id": test_env["proj1_id"],
                "assignee_id": test_env["u2_id"],
            },
        )
        assert r_create.status_code == 201
        t_id = r_create.json()["id"]

        r_p1 = await client.get(
            "/api/v1/tickets/pending-acknowledgments",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
        )
        p1_item = next(i for i in r_p1.json()["items"] if i["ticket_id"] == t_id)
        old_assignment_key = p1_item["assignment_key"]
        old_version = p1_item["version"]

        # Unrelated owner edits (title & severity) preserve assignment_key
        r_patch_meta = await client.patch(
            f"/api/v1/tickets/{t_id}",
            headers={"Authorization": f"Bearer {test_env['tokens']['owner1']}"},
            json={"title": "Edited title", "severity": "critical"},
        )
        assert r_patch_meta.status_code == 200

        r_p2 = await client.get(
            "/api/v1/tickets/pending-acknowledgments",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
        )
        p2_item = next(i for i in r_p2.json()["items"] if i["ticket_id"] == t_id)
        assert p2_item["assignment_key"] == old_assignment_key
        assert p2_item["title"] == "Edited title"
        assert p2_item["severity"] == "critical"

        # Reassign open ticket via PATCH u2 -> u3, then u3 -> u2 (back to previous assignee)
        r_to_u3 = await client.patch(
            f"/api/v1/tickets/{t_id}",
            headers={"Authorization": f"Bearer {test_env['tokens']['owner1']}"},
            json={"assignee_id": test_env["u3_id"]},
        )
        assert r_to_u3.status_code == 200

        r_back_to_u2 = await client.patch(
            f"/api/v1/tickets/{t_id}",
            headers={"Authorization": f"Bearer {test_env['tokens']['owner1']}"},
            json={"assignee_id": test_env["u2_id"]},
        )
        assert r_back_to_u2.status_code == 200

        r_p3 = await client.get(
            "/api/v1/tickets/pending-acknowledgments",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
        )
        p3_item = next(i for i in r_p3.json()["items"] if i["ticket_id"] == t_id)
        assert p3_item["assignment_key"] != old_assignment_key
        assert p3_item["version"] > old_version

        # Stale /accept using old version or old assignment_key MUST be rejected with 409
        r_stale_ver = await client.post(
            f"/api/v1/tickets/{t_id}/accept",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"version": old_version, "assignment_key": p3_item["assignment_key"]},
        )
        assert r_stale_ver.status_code == 409

        r_stale_key = await client.post(
            f"/api/v1/tickets/{t_id}/accept",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"version": p3_item["version"], "assignment_key": old_assignment_key},
        )
        assert r_stale_key.status_code == 409

        # Fresh version + assignment_key succeeds
        r_fresh_ok = await client.post(
            f"/api/v1/tickets/{t_id}/accept",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"version": p3_item["version"], "assignment_key": p3_item["assignment_key"]},
        )
        assert r_fresh_ok.status_code == 200
        assert r_fresh_ok.json()["ack_status"] == "accepted"


@pytest.mark.anyio
async def test_strict_ack_blocks_all_mutations_without_side_effects_and_enforces_leadership_roles(test_env):
    sf = test_env["session_factory"]
    now = _utc_now()
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Create ticket assigned to u2; attach a file as owner1 before u2 acknowledges
        r_create = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {test_env['tokens']['owner1']}"},
            json={
                "title": "Strict ack enforcement ticket",
                "description": "Original body",
                "severity": "major",
                "project_id": test_env["proj1_id"],
                "assignee_id": test_env["u2_id"],
            },
        )
        assert r_create.status_code == 201
        created = r_create.json()
        t_id = created["id"]
        orig_deadline = created["deadline"]

        # Seed an attachment and a pending in_progress/on_hold snapshot check
        att_id = f"test_att_{uuid.uuid4().hex[:8]}"
        async with sf() as session:
            session.add(
                TicketAttachment(
                    id=att_id,
                    ticket_id=t_id,
                    uploader_id=test_env["u2_id"],
                    filename="trace.log",
                    original_name="trace.log",
                    file_url="/uploads/trace.log",
                    content_type="text/plain",
                    size_bytes=128,
                    created_at=now,
                )
            )
            await session.commit()

            base_act_count = len((await session.execute(select(TicketActivity).where(TicketActivity.ticket_id == t_id))).scalars().all())
            base_audit_count = len((await session.execute(select(AuditLog).where(AuditLog.organization_id == test_env["org1_id"]))).scalars().all())
            base_notif_count = len((await session.execute(select(Notification).where(Notification.target_id == t_id))).scalars().all())
            base_comm_count = len((await session.execute(select(TicketComment).where(TicketComment.ticket_id == t_id))).scalars().all())

        # Every mutation by pending assignee u2 MUST return 409 TICKET_ACKNOWLEDGMENT_REQUIRED
        blocked_requests = [
            ("PATCH", f"/api/v1/tickets/{t_id}", {"json": {"title": "Hijacked title"}}),
            ("POST", f"/api/v1/tickets/{t_id}/comments", {"json": {"content": "Comment without ack"}}),
            ("POST", f"/api/v1/tickets/{t_id}/attachments", {"files": {"file": ("note.txt", b"hello", "text/plain")}}),
            ("DELETE", f"/api/v1/tickets/{t_id}/attachments/{att_id}", {}),
            ("PATCH", f"/api/v1/tickets/{t_id}/severity", {"json": {"severity": "critical", "reason": "Escalating without ack"}}),
            ("PATCH", f"/api/v1/tickets/{t_id}/deadline", {"json": {"deadline": (now + timedelta(hours=12)).isoformat(), "reason": "Moving deadline without ack"}}),
            ("PATCH", f"/api/v1/tickets/{t_id}/status", {"json": {"status": "in_progress"}}),
            ("POST", f"/api/v1/tickets/{t_id}/pass", {"json": {"to_user_id": test_env["u3_id"], "message": "Trying to pass without acknowledging"}}),
            ("POST", f"/api/v1/tickets/{t_id}/hold", {"json": {"reason": "Putting on hold without ack"}}),
            ("POST", f"/api/v1/tickets/{t_id}/resume", {"json": {}}),
            ("POST", f"/api/v1/rca/ticket/{t_id}", {"json": {"rca_trigger": "Trigger", "rca_mitigation": "Mitigation"}}),
            ("POST", "/api/v1/rca", {"json": {"ticket_id": t_id, "title": "RCA", "root_cause": "Root", "immediate_mitigation": "Fix", "severity": "major"}}),
        ]

        for method, url, kwargs in blocked_requests:
            resp = await client.request(
                method,
                url,
                headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
                **kwargs,
            )
            assert resp.status_code == 409, f"Expected 409 for {method} {url}, got {resp.status_code}: {resp.text}"
            body = resp.json()
            assert body["error"]["code"] == "TICKET_ACKNOWLEDGMENT_REQUIRED"

        # Verify ZERO side effects (data, ack fields, SLA first_response_at, activities, audit, notifications, attachments)
        async with sf() as session:
            t_db = (await session.execute(select(Ticket).where(Ticket.id == t_id))).scalar_one()
            assert t_db.title == "Strict ack enforcement ticket"
            assert t_db.severity == "major"
            assert t_db.ack_status == "pending"
            assert t_db.ack_at is None
            assert t_db.first_response_at is None
            assert t_db.deadline.replace(tzinfo=None) == datetime.fromisoformat(orig_deadline.replace("Z", "+00:00")).replace(tzinfo=None)

            assert len((await session.execute(select(TicketActivity).where(TicketActivity.ticket_id == t_id))).scalars().all()) == base_act_count
            assert len((await session.execute(select(AuditLog).where(AuditLog.organization_id == test_env["org1_id"]))).scalars().all()) == base_audit_count
            assert len((await session.execute(select(Notification).where(Notification.target_id == t_id))).scalars().all()) == base_notif_count
            assert len((await session.execute(select(TicketComment).where(TicketComment.ticket_id == t_id))).scalars().all()) == base_comm_count
            assert (await session.execute(select(TicketAttachment).where(TicketAttachment.id == att_id))).scalars().first() is not None
            assert (await session.execute(select(RCARecord).where(RCARecord.ticket_id == t_id))).scalars().first() is None

        # Explicit accept enables authorized mutations
        r_acc = await client.post(
            f"/api/v1/tickets/{t_id}/accept",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"version": created["version"]},
        )
        assert r_acc.status_code == 200
        assert r_acc.json()["ack_status"] == "accepted"

        r_comment_ok = await client.post(
            f"/api/v1/tickets/{t_id}/comments",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"content": "Now acknowledged and investigating."},
        )
        assert r_comment_ok.status_code == 201

        # 2. Leadership role (Owner) CANNOT bypass mandatory acknowledgment when they are the pending assignee
        r_for_owner = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {test_env['tokens']['lead1']}"},
            json={
                "title": "Pending ticket assigned to Owner",
                "description": "Owner must acknowledge too",
                "severity": "critical",
                "project_id": test_env["proj1_id"],
                "assignee_id": test_env["owner1_id"],
            },
        )
        assert r_for_owner.status_code == 201
        t_owner_id = r_for_owner.json()["id"]

        for method, url, kwargs in [
            ("PATCH", f"/api/v1/tickets/{t_owner_id}", {"json": {"title": "Owner bypass attempt"}}),
            ("POST", f"/api/v1/tickets/{t_owner_id}/comments", {"json": {"content": "Owner comment bypass"}}),
            ("POST", f"/api/v1/tickets/{t_owner_id}/close", {"json": {"resolution_summary": "Owner close bypass"}}),
            ("POST", f"/api/v1/tickets/{t_owner_id}/reassign", {"json": {"assignee_id": test_env["u3_id"], "message": "Owner reassign bypass without ack"}}),
            ("DELETE", f"/api/v1/tickets/{t_owner_id}", {}),
        ]:
            resp_own = await client.request(
                method,
                url,
                headers={"Authorization": f"Bearer {test_env['tokens']['owner1']}"},
                **kwargs,
            )
            assert resp_own.status_code == 409
            assert resp_own.json()["error"]["code"] == "TICKET_ACKNOWLEDGMENT_REQUIRED"


@pytest.mark.anyio
async def test_strict_ack_preserves_governance_over_other_employees_pending_assignments(test_env):
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # Lead creates ticket assigned to u2 (u2 has NOT acknowledged)
        r_create = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {test_env['tokens']['lead1']}"},
            json={
                "title": "Governance over unavailable employee",
                "description": "Needs reassignment if u2 is away",
                "severity": "major",
                "project_id": test_env["proj1_id"],
                "assignee_id": test_env["u2_id"],
            },
        )
        assert r_create.status_code == 201
        tkt = r_create.json()
        t_id = tkt["id"]

        # Owner/Creator Lead can still edit, comment, and reassign another employee's pending ticket
        r_lead_edit = await client.patch(
            f"/api/v1/tickets/{t_id}",
            headers={"Authorization": f"Bearer {test_env['tokens']['lead1']}"},
            json={"title": "Updated context by creator lead"},
        )
        assert r_lead_edit.status_code == 200
        assert r_lead_edit.json()["ack_status"] == "pending"

        r_lead_reassign = await client.post(
            f"/api/v1/tickets/{t_id}/reassign",
            headers={"Authorization": f"Bearer {test_env['tokens']['lead1']}"},
            json={
                "assignee_id": test_env["u3_id"],
                "message": "u2 is unavailable; reassigning to u3 immediately.",
                "version": r_lead_edit.json()["version"],
            },
        )
        assert r_lead_reassign.status_code == 200
        assert r_lead_reassign.json()["assignee_id"] == test_env["u3_id"]
        assert r_lead_reassign.json()["ack_status"] == "pending"

        # Owner can delete another employee's pending ticket without blockage
        r_owner_del = await client.delete(
            f"/api/v1/tickets/{t_id}",
            headers={"Authorization": f"Bearer {test_env['tokens']['owner1']}"},
        )
        assert r_owner_del.status_code == 200
