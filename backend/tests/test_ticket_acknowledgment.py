import json
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.config import settings
from backend.app.core.security import create_access_token
from backend.app.core.websockets import ws_manager
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import (
    Membership,
    Notification,
    Organization,
    Project,
    ProjectMember,
    Ticket,
    TicketActivity,
    TicketHandoff,
    User,
    WorkspaceSetting,
)
from backend.app.routes import sla as sla_routes
from backend.app.services.sla import compute_ticket_ack_info


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(scope="function")
async def test_env():
    """Isolated in-memory database (test_ prefixed entities only; never touches main DB)."""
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
    outsider_proj_id = f"test_out_{uuid.uuid4().hex[:8]}"
    u_org2_id = f"test_uorg2_{uuid.uuid4().hex[:8]}"
    proj1_id = f"test_proj1_{uuid.uuid4().hex[:8]}"
    proj2_id = f"test_proj2_{uuid.uuid4().hex[:8]}"

    now = _utc_now()
    async with session_factory() as session:
        session.add_all([
            Organization(
                id=org1_id,
                name="Test Ack Org 1",
                slug=f"test-ack-org-1-{uuid.uuid4().hex[:4]}",
                created_at=now,
            ),
            Organization(
                id=org2_id,
                name="Test Ack Org 2",
                slug=f"test-ack-org-2-{uuid.uuid4().hex[:4]}",
                created_at=now,
            ),
            User(
                id=owner1_id,
                email="test_owner1@org1.example",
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
                email="test_lead1@org1.example",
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
                email="test_u1@org1.example",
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
                email="test_u2@org1.example",
                hashed_password="pw",
                full_name="Test Member Two",
                role="member",
                is_active=True,
                email_verified=True,
                organization_id=org1_id,
                created_at=now,
            ),
            User(
                id=outsider_proj_id,
                email="test_outsider@org1.example",
                hashed_password="pw",
                full_name="Test Org1 Non-Project Member",
                role="member",
                is_active=True,
                email_verified=True,
                organization_id=org1_id,
                created_at=now,
            ),
            User(
                id=u_org2_id,
                email="test_u@org2.example",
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
            Membership(id=str(uuid.uuid4()), user_id=outsider_proj_id, organization_id=org1_id, role="member", status="active"),
            Membership(id=str(uuid.uuid4()), user_id=u_org2_id, organization_id=org2_id, role="owner", status="active"),
            Project(
                id=proj1_id,
                name="Test Ack Project 1",
                key="ACKP",
                organization_id=org1_id,
                lead_id=lead1_id,
                created_at=now,
            ),
            Project(
                id=proj2_id,
                name="Test Ack Project 2",
                key="ACK2",
                organization_id=org2_id,
                lead_id=u_org2_id,
                created_at=now,
            ),
            ProjectMember(id=str(uuid.uuid4()), project_id=proj1_id, user_id=owner1_id, role="owner", created_at=now),
            ProjectMember(id=str(uuid.uuid4()), project_id=proj1_id, user_id=lead1_id, role="lead", created_at=now),
            ProjectMember(id=str(uuid.uuid4()), project_id=proj1_id, user_id=u1_id, role="developer", created_at=now),
            ProjectMember(id=str(uuid.uuid4()), project_id=proj1_id, user_id=u2_id, role="developer", created_at=now),
            ProjectMember(id=str(uuid.uuid4()), project_id=proj2_id, user_id=u_org2_id, role="owner", created_at=now),
        ])
        await session.commit()

    tokens = {
        "owner1": create_access_token(owner1_id, role="owner", org_id=org1_id),
        "lead1": create_access_token(lead1_id, role="member", org_id=org1_id),
        "u1": create_access_token(u1_id, role="member", org_id=org1_id),
        "u2": create_access_token(u2_id, role="member", org_id=org1_id),
        "outsider": create_access_token(outsider_proj_id, role="member", org_id=org1_id),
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
        "outsider_proj_id": outsider_proj_id,
        "u_org2_id": u_org2_id,
        "proj1_id": proj1_id,
        "proj2_id": proj2_id,
        "tokens": tokens,
    }

    app.dependency_overrides.clear()
    await engine.dispose()


@pytest.mark.anyio
async def test_existing_and_unassigned_tickets_default_to_accepted(test_env):
    sf = test_env["session_factory"]
    now = _utc_now()
    t_id = f"test_tkt_{uuid.uuid4().hex[:8]}"

    async with sf() as session:
        session.add(
            Ticket(
                id=t_id,
                ticket_number="TKT-DEF01",
                title="Pre-existing ticket without explicit ack fields",
                description="Test",
                severity="minor",
                status="open",
                project_id=test_env["proj1_id"],
                reporter_id=test_env["u1_id"],
                assignee_id=test_env["u2_id"],
                created_at=now - timedelta(days=5),
                updated_at=now - timedelta(days=5),
            )
        )
        await session.commit()

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        r = await client.get(
            f"/api/v1/tickets/{t_id}",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
        )
        assert r.status_code == 200
        body = r.json()
        assert body["ack_status"] == "accepted"
        assert body["is_overdue"] is False

        # Creating an unassigned ticket also stays accepted
        r_unassigned = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
            json={
                "title": "Unassigned intake issue",
                "description": "No assignee initially",
                "severity": "major",
                "project_id": test_env["proj1_id"],
            },
        )
        assert r_unassigned.status_code == 201
        assert r_unassigned.json()["ack_status"] == "accepted"


@pytest.mark.anyio
async def test_assignment_states_self_assign_and_only_assignee_can_accept_or_decline(test_env, monkeypatch):
    ws_spy = AsyncMock()
    monkeypatch.setattr(ws_manager, "broadcast_to_user", ws_spy)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Self-assignment accepts immediately
        r_self = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
            json={
                "title": "Self-assigned work",
                "description": "Self assigned at creation",
                "severity": "major",
                "project_id": test_env["proj1_id"],
                "assignee_id": test_env["u1_id"],
            },
        )
        assert r_self.status_code == 201
        self_data = r_self.json()
        assert self_data["ack_status"] == "accepted"
        assert self_data["assigned_by"] == test_env["u1_id"]
        assert self_data["ack_at"] is not None

        # 2. Assigning to another project member sets pending & emits ticket_assigned
        r_other = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
            json={
                "title": "Assigned to teammate u2",
                "description": "Needs acknowledgment",
                "severity": "critical",
                "project_id": test_env["proj1_id"],
                "assignee_id": test_env["u2_id"],
            },
        )
        assert r_other.status_code == 201
        tkt = r_other.json()
        t_id = tkt["id"]
        assert tkt["ack_status"] == "pending"
        assert tkt["assigned_by"] == test_env["u1_id"]
        assert tkt["assigned_at"] is not None

        # Verify ticket_assigned in-app notification + WS push
        async with test_env["session_factory"]() as session:
            notif_rows = (
                await session.execute(
                    select(Notification).where(
                        Notification.target_id == t_id,
                        Notification.type == "ticket_assigned",
                    )
                )
            ).scalars().all()
            assert len(notif_rows) == 1
            assert notif_rows[0].user_id == test_env["u2_id"]
        assert any(
            call.kwargs.get("user_id") == test_env["u2_id"]
            or (len(call.args) > 0 and call.args[0] == test_env["u2_id"])
            for call in ws_spy.call_args_list
        )

        # 3. Non-assignee (u1 / owner1 / outsider) receives 403 on accept and decline
        for actor in ("u1", "owner1", "outsider"):
            r_forb_acc = await client.post(
                f"/api/v1/tickets/{t_id}/accept",
                headers={"Authorization": f"Bearer {test_env['tokens'][actor]}"},
                json={"version": tkt["version"]},
            )
            assert r_forb_acc.status_code == 403

            r_forb_dec = await client.post(
                f"/api/v1/tickets/{t_id}/decline",
                headers={"Authorization": f"Bearer {test_env['tokens'][actor]}"},
                json={"reason": "Not my ticket", "version": tkt["version"]},
            )
            assert r_forb_dec.status_code == 403

        # 4. Assignee cannot assign/reassign non-project-member
        r_bad_member = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
            json={
                "title": "Non-project member test",
                "description": "Should fail project member validation",
                "severity": "minor",
                "project_id": test_env["proj1_id"],
                "assignee_id": test_env["outsider_proj_id"],
            },
        )
        assert r_bad_member.status_code == 422

        # 5. Assignee acknowledges -> ack_status becomes accepted while status remains open until start-work
        r_acc = await client.post(
            f"/api/v1/tickets/{t_id}/accept",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"version": tkt["version"]},
        )
        assert r_acc.status_code == 200
        accepted = r_acc.json()
        assert accepted["ack_status"] == "accepted"
        assert accepted["status"] == "open"
        assert accepted["ack_at"] is not None

        async with test_env["session_factory"]() as session:
            acc_notifs = (
                await session.execute(
                    select(Notification).where(
                        Notification.target_id == t_id,
                        Notification.type == "ticket_accepted",
                    )
                )
            ).scalars().all()
            assert len(acc_notifs) == 1
            assert acc_notifs[0].user_id == test_env["u1_id"]

        # Cannot accept again -> 409
        r_acc_twice = await client.post(
            f"/api/v1/tickets/{t_id}/accept",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"version": accepted["version"]},
        )
        assert r_acc_twice.status_code == 409

        # Cannot decline after accepting -> 409
        r_dec_after = await client.post(
            f"/api/v1/tickets/{t_id}/decline",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"reason": "Too late to decline", "version": accepted["version"]},
        )
        assert r_dec_after.status_code == 409


@pytest.mark.anyio
async def test_decline_requires_reason_escapes_html_returns_to_assigner_and_logs_history(test_env):
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # Owner assigns ticket to u2
        r_create = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {test_env['tokens']['owner1']}"},
            json={
                "title": "Handoff decline test",
                "description": "Will be declined by u2",
                "severity": "major",
                "project_id": test_env["proj1_id"],
                "assignee_id": test_env["u2_id"],
            },
        )
        assert r_create.status_code == 201
        tkt = r_create.json()
        t_id = tkt["id"]

        # Short (<3 chars) and missing reason rejected (422)
        r_missing = await client.post(
            f"/api/v1/tickets/{t_id}/decline",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"version": tkt["version"]},
        )
        assert r_missing.status_code == 422

        r_short = await client.post(
            f"/api/v1/tickets/{t_id}/decline",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"reason": "no", "version": tkt["version"]},
        )
        assert r_short.status_code == 422

        r_long = await client.post(
            f"/api/v1/tickets/{t_id}/decline",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"reason": "x" * 301, "version": tkt["version"]},
        )
        assert r_long.status_code == 422

        # Valid decline reason with HTML characters
        raw_reason = "<script>alert('xss')</script> Lacking DB credentials"
        r_dec = await client.post(
            f"/api/v1/tickets/{t_id}/decline",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"reason": raw_reason, "version": tkt["version"]},
        )
        assert r_dec.status_code == 200
        dec_body = r_dec.json()
        assert dec_body["ack_status"] == "declined"
        assert dec_body["assignee_id"] is None
        assert dec_body["declined_by_id"] == test_env["u2_id"]
        assert dec_body["awaiting_reassignment"] is True
        assert "<script>" not in (dec_body["decline_reason"] or "")
        assert "&lt;script&gt;" in (dec_body["decline_reason"] or "")

        # Verify history activity, decline handoff, and ticket_declined notification
        async with test_env["session_factory"]() as session:
            acts = (
                await session.execute(
                    select(TicketActivity).where(
                        TicketActivity.ticket_id == t_id,
                        TicketActivity.action == "declined",
                    )
                )
            ).scalars().all()
            assert len(acts) == 1
            assert acts[0].actor_id == test_env["u2_id"]
            assert "&lt;script&gt;" in (acts[0].new_value or "")

            handoffs = (
                await session.execute(
                    select(TicketHandoff).where(
                        TicketHandoff.ticket_id == t_id,
                        TicketHandoff.kind == "decline",
                    )
                )
            ).scalars().all()
            assert len(handoffs) == 1
            assert handoffs[0].from_user_id == test_env["u2_id"]
            assert handoffs[0].to_user_id == test_env["owner1_id"]

            dec_notifs = (
                await session.execute(
                    select(Notification).where(
                        Notification.target_id == t_id,
                        Notification.type == "ticket_declined",
                    )
                )
            ).scalars().all()
            dec_user_ids = {n.user_id for n in dec_notifs}
            assert test_env["owner1_id"] in dec_user_ids
            assert test_env["u2_id"] not in dec_user_ids

        # Seed a pending ticket with no previous assigner (assigned_by=None) -> returns unassigned
        t_no_assigner = f"test_tkt_{uuid.uuid4().hex[:8]}"
        now = _utc_now()
        async with test_env["session_factory"]() as session:
            session.add(
                Ticket(
                    id=t_no_assigner,
                    ticket_number="TKT-NOAS1",
                    title="No assigner pending ticket",
                    description="Returns to unassigned on decline",
                    severity="minor",
                    status="open",
                    project_id=test_env["proj1_id"],
                    reporter_id=test_env["u1_id"],
                    assignee_id=test_env["u2_id"],
                    ack_status="pending",
                    assigned_at=now - timedelta(minutes=2),
                    assigned_by=None,
                    created_at=now,
                    updated_at=now,
                )
            )
            await session.commit()

        r_dec_unassigned = await client.post(
            f"/api/v1/tickets/{t_no_assigner}/decline",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"reason": "No capacity for this right now", "version": 0},
        )
        assert r_dec_unassigned.status_code == 200
        assert r_dec_unassigned.json()["assignee_id"] is None
        assert r_dec_unassigned.json()["ack_status"] == "declined"


@pytest.mark.anyio
async def test_pending_assignee_actions_blocked_until_explicit_accept(test_env):
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # Ticket 1: assigned to u2 -> pending acknowledgment
        r1 = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
            json={
                "title": "Comment blocked until explicit accept",
                "description": "Pending ticket cannot be mutated before accept",
                "severity": "major",
                "project_id": test_env["proj1_id"],
                "assignee_id": test_env["u2_id"],
            },
        )
        assert r1.status_code == 201
        t1_id = r1.json()["id"]
        t1_ver = r1.json()["version"]

        # Comment by another user (owner1) does NOT auto-accept u2's pending ack
        r_owner_comment = await client.post(
            f"/api/v1/tickets/{t1_id}/comments",
            headers={"Authorization": f"Bearer {test_env['tokens']['owner1']}"},
            json={"content": "Owner internal triage note before assignee replies", "is_internal": True},
        )
        assert r_owner_comment.status_code == 201
        t1_check = (
            await client.get(
                f"/api/v1/tickets/{t1_id}",
                headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
            )
        ).json()
        assert t1_check["ack_status"] == "pending"

        # Comment by pending assignee u2 is rejected with 409 TICKET_ACKNOWLEDGMENT_REQUIRED
        r_asg_comment_blocked = await client.post(
            f"/api/v1/tickets/{t1_id}/comments",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"content": "Trying to comment before acknowledging"},
        )
        assert r_asg_comment_blocked.status_code == 409
        assert r_asg_comment_blocked.json()["error"]["code"] == "TICKET_ACKNOWLEDGMENT_REQUIRED"

        # Verify ticket remains pending with no first_response_at or accepted activity
        t1_still_pending = (
            await client.get(
                f"/api/v1/tickets/{t1_id}",
                headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            )
        ).json()
        assert t1_still_pending["ack_status"] == "pending"
        assert t1_still_pending["first_response_at"] is None

        # Explicit accept transitions to accepted, then comment succeeds
        r_acc1 = await client.post(
            f"/api/v1/tickets/{t1_id}/accept",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"version": t1_ver},
        )
        assert r_acc1.status_code == 200
        assert r_acc1.json()["ack_status"] == "accepted"

        r_asg_comment_ok = await client.post(
            f"/api/v1/tickets/{t1_id}/comments",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"content": "Investigating logs now"},
        )
        assert r_asg_comment_ok.status_code == 201

        async with test_env["session_factory"]() as session:
            acts = (
                await session.execute(
                    select(TicketActivity).where(
                        TicketActivity.ticket_id == t1_id,
                        TicketActivity.action == "accepted",
                    )
                )
            ).scalars().all()
            assert len(acts) == 1
            assert acts[0].actor_id == test_env["u2_id"]

        # Ticket 2: assignee edit blocked before accept, allowed after explicit accept
        r2 = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
            json={
                "title": "Edit blocked until explicit accept",
                "description": "Pending ticket edit test",
                "severity": "minor",
                "project_id": test_env["proj1_id"],
                "assignee_id": test_env["u2_id"],
            },
        )
        assert r2.status_code == 201
        t2_id = r2.json()["id"]
        t2_ver = r2.json()["version"]

        r_patch_blocked = await client.patch(
            f"/api/v1/tickets/{t2_id}",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"description": "Blocked edit before ack"},
        )
        assert r_patch_blocked.status_code == 409
        assert r_patch_blocked.json()["error"]["code"] == "TICKET_ACKNOWLEDGMENT_REQUIRED"

        r_acc2 = await client.post(
            f"/api/v1/tickets/{t2_id}/accept",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"version": t2_ver},
        )
        assert r_acc2.status_code == 200

        r_patch_ok = await client.patch(
            f"/api/v1/tickets/{t2_id}",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
            json={"description": "Updated root cause notes by assignee"},
        )
        assert r_patch_ok.status_code == 200
        assert r_patch_ok.json()["ack_status"] == "accepted"


@pytest.mark.anyio
async def test_overdue_computation_sla_policy_and_env_default_fallback(test_env, monkeypatch):
    # 1. SLA policy acknowledgment target takes precedence when present in org WorkspaceSetting
    now = _utc_now()
    sla_cfg = {
        "targets": {
            "critical": {
                "ack_value": 10,
                "ack_unit": "minutes",
                "response_value": 25,
                "response_unit": "minutes",
                "resolution_value": 4,
                "resolution_unit": "hours",
            }
        }
    }
    async with test_env["session_factory"]() as session:
        session.add(
            WorkspaceSetting(
                id=str(uuid.uuid4()),
                organization_id=test_env["org1_id"],
                sla_config=json.dumps(sla_cfg),
            )
        )
        t_overdue_id = f"test_tkt_{uuid.uuid4().hex[:8]}"
        t_fresh_id = f"test_tkt_{uuid.uuid4().hex[:8]}"
        session.add_all([
            Ticket(
                id=t_overdue_id,
                ticket_number="TKT-OVD01",
                title="Critical overdue ack",
                description="Assigned 15m ago with 10m response SLA",
                severity="critical",
                status="open",
                project_id=test_env["proj1_id"],
                reporter_id=test_env["u1_id"],
                assignee_id=test_env["u2_id"],
                ack_status="pending",
                assigned_at=now - timedelta(minutes=15),
                assigned_by=test_env["u1_id"],
                created_at=now - timedelta(minutes=15),
                updated_at=now - timedelta(minutes=15),
            ),
            Ticket(
                id=t_fresh_id,
                ticket_number="TKT-FRS01",
                title="Critical within limit",
                description="Assigned 3m ago with 10m response SLA",
                severity="critical",
                status="open",
                project_id=test_env["proj1_id"],
                reporter_id=test_env["u1_id"],
                assignee_id=test_env["u2_id"],
                ack_status="pending",
                assigned_at=now - timedelta(minutes=3),
                assigned_by=test_env["u1_id"],
                created_at=now - timedelta(minutes=3),
                updated_at=now - timedelta(minutes=3),
            ),
        ])
        await session.commit()

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        r_over = await client.get(
            f"/api/v1/tickets/{t_overdue_id}",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
        )
        assert r_over.status_code == 200
        d_over = r_over.json()
        assert d_over["ack_limit_minutes"] == 10
        assert d_over["is_overdue"] is True
        assert d_over["awaiting_seconds"] >= 15 * 60 - 5

        r_fresh = await client.get(
            f"/api/v1/tickets/{t_fresh_id}",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
        )
        assert r_fresh.status_code == 200
        d_fresh = r_fresh.json()
        assert d_fresh["ack_limit_minutes"] == 10
        assert d_fresh["is_overdue"] is False

    # 2. When no SLA policy target exists for severity, falls back to settings.TICKET_ACK_DEFAULT_MINUTES
    monkeypatch.setattr(sla_routes, "DEFAULT_POLICIES", {}, raising=False)
    monkeypatch.setattr(settings, "TICKET_ACK_DEFAULT_MINUTES", 7, raising=False)
    fake_tkt = SimpleNamespace(
        ack_status="pending",
        assigned_at=now - timedelta(minutes=9),
        severity="unknown_sev",
        status="open",
        assignee_id=test_env["u2_id"],
    )
    info = compute_ticket_ack_info(
        fake_tkt,
        sla_config={},
        now=now,
    )
    assert info.limit_minutes == 7
    assert info.is_overdue is True
    assert info.awaiting_seconds == 540


@pytest.mark.anyio
async def test_overdue_notification_sent_once_dashboard_filters_and_tenant_scoping(test_env, monkeypatch):
    ws_spy = AsyncMock()
    monkeypatch.setattr(ws_manager, "broadcast_to_user", ws_spy)

    sf = test_env["session_factory"]
    now = _utc_now()
    t_over_id = f"test_tkt_{uuid.uuid4().hex[:8]}"
    t_org2_over_id = f"test_tkt_{uuid.uuid4().hex[:8]}"

    # Configure strict 5m critical acknowledgment target in org1 and seed pending overdue tickets
    async with sf() as session:
        session.add(
            WorkspaceSetting(
                id=str(uuid.uuid4()),
                organization_id=test_env["org1_id"],
                sla_config=json.dumps({
                    "targets": {
                        "critical": {
                            "ack_value": 5,
                            "ack_unit": "minutes",
                            "response_value": 15,
                            "response_unit": "minutes",
                        }
                    }
                }),
            )
        )
        session.add_all([
            Ticket(
                id=t_over_id,
                ticket_number="TKT-NOTIF1",
                title="Overdue critical pending ticket",
                description="Must notify assigner and project lead once",
                severity="critical",
                status="open",
                project_id=test_env["proj1_id"],
                reporter_id=test_env["owner1_id"],
                assignee_id=test_env["u2_id"],
                ack_status="pending",
                assigned_at=now - timedelta(minutes=20),
                assigned_by=test_env["u1_id"],
                created_at=now - timedelta(minutes=20),
                updated_at=now - timedelta(minutes=20),
            ),
            Ticket(
                id=t_org2_over_id,
                ticket_number="TKT-ORG2",
                title="Other tenant pending overdue ticket",
                description="Must remain isolated to org2",
                severity="critical",
                status="open",
                project_id=test_env["proj2_id"],
                reporter_id=test_env["u_org2_id"],
                assignee_id=test_env["u_org2_id"],
                ack_status="pending",
                assigned_at=now - timedelta(minutes=90),
                assigned_by=test_env["u_org2_id"],
                created_at=now - timedelta(minutes=90),
                updated_at=now - timedelta(minutes=90),
            ),
        ])
        await session.commit()

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # First list request finds overdue ticket for the first time -> sends once to assigner (u1) and lead (lead1)
        r_list1 = await client.get(
            "/api/v1/tickets?ack=pending",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
        )
        assert r_list1.status_code == 200
        rows = r_list1.json()
        assert len(rows) == 1
        assert rows[0]["id"] == t_over_id
        assert rows[0]["is_overdue"] is True
        assert rows[0]["ack_overdue_notified_at"] is not None

        async with sf() as session:
            ov_notifs = (
                await session.execute(
                    select(Notification).where(
                        Notification.target_id == t_over_id,
                        Notification.type == "ticket_ack_overdue",
                    )
                )
            ).scalars().all()
            recipients = {n.user_id for n in ov_notifs}
            assert recipients == {test_env["u1_id"], test_env["lead1_id"]}

        # Subsequent page loads / detail / critical calls must NOT create duplicate notifications
        r_det = await client.get(
            f"/api/v1/tickets/{t_over_id}",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
        )
        assert r_det.status_code == 200

        r_crit = await client.get(
            "/api/v1/tickets/critical",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
        )
        assert r_crit.status_code == 200
        crit_items = r_crit.json()["critical"]
        assert any(i["id"] == t_over_id and i["is_overdue"] is True and i["ack_status"] == "pending" for i in crit_items)

        async with sf() as session:
            ov_notifs_after = (
                await session.execute(
                    select(Notification).where(
                        Notification.target_id == t_over_id,
                        Notification.type == "ticket_ack_overdue",
                    )
                )
            ).scalars().all()
            assert len(ov_notifs_after) == 2

        # Dashboard metrics includes my_tickets_pending_ack scoped to caller & org
        r_dash_u2 = await client.get(
            "/api/v1/dashboard/metrics",
            headers={"Authorization": f"Bearer {test_env['tokens']['u2']}"},
        )
        assert r_dash_u2.status_code == 200
        assert r_dash_u2.json()["my_tickets"] == 1
        assert r_dash_u2.json()["my_tickets_pending_ack"] == 1

        # Cross-tenant isolation: org2 user cannot accept/decline/view org1 ticket
        r_cross_get = await client.get(
            f"/api/v1/tickets/{t_over_id}",
            headers={"Authorization": f"Bearer {test_env['tokens']['org2']}"},
        )
        assert r_cross_get.status_code == 404

        r_cross_acc = await client.post(
            f"/api/v1/tickets/{t_over_id}/accept",
            headers={"Authorization": f"Bearer {test_env['tokens']['org2']}"},
            json={"version": 0},
        )
        assert r_cross_acc.status_code == 404

        r_cross_dec = await client.post(
            f"/api/v1/tickets/{t_over_id}/decline",
            headers={"Authorization": f"Bearer {test_env['tokens']['org2']}"},
            json={"reason": "Cross org attempt", "version": 0},
        )
        assert r_cross_dec.status_code == 404
