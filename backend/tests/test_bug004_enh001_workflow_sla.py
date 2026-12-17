"""
Isolated regression suite for BUG-004 and ENH-001:
- Dedicated assignment acknowledgment preserving workflow status
- Explicit Start Work gated behind acknowledgment + bypass rejection
- Independent Assignment Ack SLA (honest unconfigured state), First-Response SLA
  (qualifying reporter-visible public comments only), Work-Start tracking, and Resolution SLA preservation
- Decline Assignment with mandatory trimmed 3..300 char reason, unassigned state,
  history/handoff/audit logging, deduplicated tenant-isolated notifications + non-blocking BackgroundTasks emails
- Authorized Reassignment workflow, Awaiting Reassignment filter/stats, stale assignment_key rejection,
  and isolated SQLite Alembic 031 upgrade/downgrade verification.
"""
import importlib.util
import json
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import httpx
import pytest
import sqlalchemy as sa
from alembic.operations import Operations
from alembic.runtime.migration import MigrationContext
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
    Ticket,
    TicketActivity,
    TicketAssignmentHistory,
    TicketAttachment,
    TicketHandoff,
    User,
    WorkspaceSetting,
)
from backend.app.routes import tickets as tickets_routes
from backend.app.services import notification_emails


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(scope="function")
async def workflow_env():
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
    owner_id = f"test_owner_{uuid.uuid4().hex[:8]}"
    lead_id = f"test_lead_{uuid.uuid4().hex[:8]}"
    mgr_id = f"test_mgr_{uuid.uuid4().hex[:8]}"
    dev1_id = f"test_dev1_{uuid.uuid4().hex[:8]}"
    dev2_id = f"test_dev2_{uuid.uuid4().hex[:8]}"
    reporter_id = f"test_rep_{uuid.uuid4().hex[:8]}"
    org2_user_id = f"test_o2u_{uuid.uuid4().hex[:8]}"

    proj1_id = f"test_proj1_{uuid.uuid4().hex[:8]}"
    proj_no_mgr_id = f"test_proj_nomgr_{uuid.uuid4().hex[:8]}"
    proj2_id = f"test_proj2_{uuid.uuid4().hex[:8]}"

    now = _utc_now()
    async with session_factory() as session:
        session.add_all([
            Organization(id=org1_id, name="Test Org 1", slug=f"t-org1-{uuid.uuid4().hex[:4]}", created_at=now),
            Organization(id=org2_id, name="Test Org 2", slug=f"t-org2-{uuid.uuid4().hex[:4]}", created_at=now),
        ])
        session.add_all([
            User(id=owner_id, email=f"{owner_id}@example.com", hashed_password="h", full_name="Owner One", role="owner", organization_id=org1_id, is_active=True, email_verified=True),
            User(id=lead_id, email=f"{lead_id}@example.com", hashed_password="h", full_name="Lead One", role="lead", organization_id=org1_id, is_active=True, email_verified=True),
            User(id=mgr_id, email=f"{mgr_id}@example.com", hashed_password="h", full_name="Manager One", role="manager", organization_id=org1_id, is_active=True, email_verified=True),
            User(id=dev1_id, email=f"{dev1_id}@example.com", hashed_password="h", full_name="Dev One", role="developer", organization_id=org1_id, is_active=True, email_verified=True),
            User(id=dev2_id, email=f"{dev2_id}@example.com", hashed_password="h", full_name="Dev Two", role="developer", organization_id=org1_id, is_active=True, email_verified=True),
            User(id=reporter_id, email=f"{reporter_id}@example.com", hashed_password="h", full_name="Reporter User", role="member", organization_id=org1_id, is_active=True, email_verified=True),
            User(id=org2_user_id, email=f"{org2_user_id}@example.com", hashed_password="h", full_name="Org2 User", role="owner", organization_id=org2_id, is_active=True, email_verified=True),
        ])
        session.add_all([
            Membership(user_id=owner_id, organization_id=org1_id, role="owner", status="active", joined_at=now),
            Membership(user_id=lead_id, organization_id=org1_id, role="lead", status="active", joined_at=now),
            Membership(user_id=mgr_id, organization_id=org1_id, role="manager", status="active", joined_at=now),
            Membership(user_id=dev1_id, organization_id=org1_id, role="developer", status="active", joined_at=now),
            Membership(user_id=dev2_id, organization_id=org1_id, role="developer", status="active", joined_at=now),
            Membership(user_id=reporter_id, organization_id=org1_id, role="member", status="active", joined_at=now),
            Membership(user_id=org2_user_id, organization_id=org2_id, role="owner", status="active", joined_at=now),
        ])
        session.add_all([
            Project(
                id=proj1_id,
                organization_id=org1_id,
                name="Primary Managed Project",
                key="PRM",
                visibility="open",
                lead_id=lead_id,
                created_at=now,
            ),
            Project(
                id=proj_no_mgr_id,
                organization_id=org1_id,
                name="No Lead Project",
                key="NLP",
                visibility="restricted",
                lead_id=None,
                created_at=now,
            ),
            Project(
                id=proj2_id,
                organization_id=org2_id,
                name="Other Tenant Project",
                key="OTP",
                visibility="open",
                created_at=now,
            ),
        ])
        session.add_all([
            ProjectMember(project_id=proj1_id, user_id=mgr_id, role="manager"),
            ProjectMember(project_id=proj1_id, user_id=lead_id, role="lead"),
            ProjectMember(project_id=proj1_id, user_id=dev1_id, role="developer"),
            ProjectMember(project_id=proj1_id, user_id=dev2_id, role="developer"),
            ProjectMember(project_id=proj1_id, user_id=reporter_id, role="member"),
            # Restricted project without a project lead: only owner & dev1 & dev2 belong to it
            ProjectMember(project_id=proj_no_mgr_id, user_id=owner_id, role="owner"),
            ProjectMember(project_id=proj_no_mgr_id, user_id=dev1_id, role="developer"),
            ProjectMember(project_id=proj_no_mgr_id, user_id=dev2_id, role="developer"),
        ])
        await session.commit()

    def _tok(uid, role, oid):
        return create_access_token(uid, role=role, org_id=oid)

    yield {
        "session_factory": session_factory,
        "org1_id": org1_id,
        "org2_id": org2_id,
        "proj1_id": proj1_id,
        "proj_no_mgr_id": proj_no_mgr_id,
        "proj2_id": proj2_id,
        "ids": {
            "owner": owner_id,
            "lead": lead_id,
            "mgr": mgr_id,
            "dev1": dev1_id,
            "dev2": dev2_id,
            "reporter": reporter_id,
            "org2_user": org2_user_id,
        },
        "tokens": {
            "owner": _tok(owner_id, "owner", org1_id),
            "lead": _tok(lead_id, "lead", org1_id),
            "mgr": _tok(mgr_id, "manager", org1_id),
            "dev1": _tok(dev1_id, "developer", org1_id),
            "dev2": _tok(dev2_id, "developer", org1_id),
            "reporter": _tok(reporter_id, "member", org1_id),
            "org2_user": _tok(org2_user_id, "owner", org2_id),
        },
    }

    app.dependency_overrides.clear()
    await engine.dispose()


@pytest.mark.anyio
async def test_acknowledge_preserves_open_and_passed_and_gates_start_work(workflow_env, monkeypatch):
    monkeypatch.setattr(ws_manager, "broadcast_to_users", AsyncMock())
    monkeypatch.setattr(tickets_routes, "dispatch_assignment_emails", AsyncMock())
    monkeypatch.setattr(tickets_routes, "dispatch_generic_notification_emails", AsyncMock())

    tokens = workflow_env["tokens"]
    ids = workflow_env["ids"]
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Create ticket assigned to dev1 -> Open / Pending, no first_response_at, no work_started_at
        r_create = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {tokens['mgr']}"},
            json={
                "title": "Latency spike in billing service",
                "description": "P99 > 4s",
                "severity": "critical",
                "project_id": workflow_env["proj1_id"],
                "assignee_id": ids["dev1"],
            },
        )
        assert r_create.status_code == 201
        tkt = r_create.json()
        tid = tkt["id"]
        assert tkt["status"] == "open"
        assert tkt["ack_status"] == "pending"
        assert tkt["work_started_at"] is None
        assert tkt["first_response_at"] is None
        assert tkt["sla_summary"]["ack_sla_configured"] is False
        assert tkt["sla_summary"]["ack_sla_state"] == "unconfigured"
        assert tkt["ack_limit_minutes"] is None

        # 2. Bypass attempts while pending must fail with 409
        assert (
            await client.post(
                f"/api/v1/tickets/{tid}/start-work",
                headers={"Authorization": f"Bearer {tokens['dev1']}"},
                json={"version": tkt["version"]},
            )
        ).status_code == 409
        assert (
            await client.patch(
                f"/api/v1/tickets/{tid}/status",
                headers={"Authorization": f"Bearer {tokens['dev1']}"},
                json={"status": "in_progress"},
            )
        ).status_code == 409
        assert (
            await client.post(
                f"/api/v1/tickets/{tid}/resume",
                headers={"Authorization": f"Bearer {tokens['dev1']}"},
                json={"version": tkt["version"]},
            )
        ).status_code == 409

        # Unauthorized user cannot accept or start-work
        assert (
            await client.post(
                f"/api/v1/tickets/{tid}/accept",
                headers={"Authorization": f"Bearer {tokens['dev2']}"},
                json={"version": tkt["version"]},
            )
        ).status_code == 403
        assert (
            await client.post(
                f"/api/v1/tickets/{tid}/start-work",
                headers={"Authorization": f"Bearer {tokens['dev2']}"},
                json={"version": tkt["version"]},
            )
        ).status_code == 403

        # 3. Acknowledge assignment -> preserves 'open', clears pending ack, does NOT start work or set first_response_at
        r_ack = await client.post(
            f"/api/v1/tickets/{tid}/accept",
            headers={"Authorization": f"Bearer {tokens['dev1']}"},
            json={"version": tkt["version"], "assignment_key": tkt["assignment_key"]},
        )
        assert r_ack.status_code == 200
        acked = r_ack.json()
        assert acked["status"] == "open"
        assert acked["ack_status"] == "accepted"
        assert acked["ack_at"] is not None
        assert acked["work_started_at"] is None
        assert acked["first_response_at"] is None

        # Pending queue for dev1 is cleared
        assert (
            await client.get(
                "/api/v1/tickets/pending-acknowledgments",
                headers={"Authorization": f"Bearer {tokens['dev1']}"},
            )
        ).json()["items"] == []

        # Decline after acceptance is rejected with 409
        assert (
            await client.post(
                f"/api/v1/tickets/{tid}/decline",
                headers={"Authorization": f"Bearer {tokens['dev1']}"},
                json={"reason": "Too late to decline", "version": acked["version"]},
            )
        ).status_code == 409

        # 4. Explicit Start Work moves Open -> In Progress and sets immutable work_started_at (still no first_response_at!)
        r_sw = await client.post(
            f"/api/v1/tickets/{tid}/start-work",
            headers={"Authorization": f"Bearer {tokens['dev1']}"},
            json={"version": acked["version"]},
        )
        assert r_sw.status_code == 200
        started = r_sw.json()
        assert started["status"] == "in_progress"
        assert started["work_started_at"] is not None
        assert started["first_response_at"] is None
        initial_work_start = started["work_started_at"]

        # 5. Pass to dev2 -> Passed/Pending; dev2 acks -> Passed/Accepted; dev2 start-work -> In Progress, original work_started_at preserved
        r_pass = await client.post(
            f"/api/v1/tickets/{tid}/pass",
            headers={"Authorization": f"Bearer {tokens['dev1']}"},
            json={"to_user_id": ids["dev2"], "message": "Handing over DB query analysis to dev2.", "version": started["version"]},
        )
        assert r_pass.status_code == 200
        passed = r_pass.json()
        assert passed["status"] == "passed"
        assert passed["ack_status"] == "pending"

        # dev2 cannot Start Work on Passed ticket until acknowledging
        assert (
            await client.post(
                f"/api/v1/tickets/{tid}/start-work",
                headers={"Authorization": f"Bearer {tokens['dev2']}"},
                json={"version": passed["version"]},
            )
        ).status_code == 409

        r_ack2 = await client.post(
            f"/api/v1/tickets/{tid}/accept",
            headers={"Authorization": f"Bearer {tokens['dev2']}"},
            json={"version": passed["version"], "assignment_key": passed["assignment_key"]},
        )
        assert r_ack2.status_code == 200
        assert r_ack2.json()["status"] == "passed"
        assert r_ack2.json()["ack_status"] == "accepted"

        # Cannot pass via /resume
        assert (
            await client.post(
                f"/api/v1/tickets/{tid}/resume",
                headers={"Authorization": f"Bearer {tokens['dev2']}"},
                json={"version": r_ack2.json()["version"]},
            )
        ).status_code == 409

        r_sw2 = await client.post(
            f"/api/v1/tickets/{tid}/start-work",
            headers={"Authorization": f"Bearer {tokens['dev2']}"},
            json={"version": r_ack2.json()["version"]},
        )
        assert r_sw2.status_code == 200
        assert r_sw2.json()["status"] == "in_progress"
        assert (r_sw2.json()["work_started_at"] or "").rstrip("Z") == (initial_work_start or "").rstrip("Z")


@pytest.mark.anyio
async def test_first_response_sla_rules_and_independent_ack_cycles(workflow_env, monkeypatch):
    monkeypatch.setattr(ws_manager, "broadcast_to_users", AsyncMock())
    monkeypatch.setattr(tickets_routes, "dispatch_assignment_emails", AsyncMock())
    monkeypatch.setattr(tickets_routes, "dispatch_generic_notification_emails", AsyncMock())

    sf = workflow_env["session_factory"]
    async with sf() as session:
        session.add(
            WorkspaceSetting(
                id=str(uuid.uuid4()),
                organization_id=workflow_env["org1_id"],
                sla_config=json.dumps({
                    "configured": True,
                    "targets": {
                        "critical": {
                            "ack_value": 10,
                            "ack_unit": "minutes",
                            "response_value": 30,
                            "response_unit": "minutes",
                            "resolution_value": 4,
                            "resolution_unit": "hours",
                        }
                    },
                }),
            )
        )
        await session.commit()

    tokens = workflow_env["tokens"]
    ids = workflow_env["ids"]
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # Reporter creates ticket assigned to dev1
        r_create = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {tokens['reporter']}"},
            json={
                "title": "Checkout 500 error",
                "description": "Payment webhook fails",
                "severity": "critical",
                "project_id": workflow_env["proj1_id"],
                "assignee_id": ids["dev1"],
            },
        )
        assert r_create.status_code == 201
        tkt = r_create.json()
        tid = tkt["id"]
        orig_deadline = tkt["deadline"]
        orig_resp_deadline = tkt["response_deadline"]
        assert tkt["ack_limit_minutes"] == 10
        assert tkt["sla_summary"]["ack_sla_configured"] is True
        assert len(tkt["assignment_histories"]) == 1
        assert tkt["assignment_histories"][0]["outcome"] == "pending"

        # 1. Acknowledge & Start Work do NOT set first_response_at
        r_ack = await client.post(
            f"/api/v1/tickets/{tid}/accept",
            headers={"Authorization": f"Bearer {tokens['dev1']}"},
            json={"version": tkt["version"]},
        )
        assert r_ack.status_code == 200
        assert r_ack.json()["first_response_at"] is None
        r_sw = await client.post(
            f"/api/v1/tickets/{tid}/start-work",
            headers={"Authorization": f"Bearer {tokens['dev1']}"},
            json={"version": r_ack.json()["version"]},
        )
        assert r_sw.status_code == 200
        assert r_sw.json()["first_response_at"] is None

        # 2. Internal note (is_internal=True) does NOT satisfy first_response_at
        r_internal = await client.post(
            f"/api/v1/tickets/{tid}/comments",
            headers={"Authorization": f"Bearer {tokens['dev1']}"},
            json={"content": "Internal trace note visible to team only", "is_internal": True},
        )
        assert r_internal.status_code == 201
        assert r_internal.json()["is_internal"] is True
        t_chk1 = (await client.get(f"/api/v1/tickets/{tid}", headers={"Authorization": f"Bearer {tokens['dev1']}"})).json()
        assert t_chk1["first_response_at"] is None

        # 3. Non-assignee reporter follow-up comment does NOT satisfy responder first_response_at
        r_rep_comment = await client.post(
            f"/api/v1/tickets/{tid}/comments",
            headers={"Authorization": f"Bearer {tokens['reporter']}"},
            json={"content": "Customer adding extra reproduction details", "is_internal": False},
        )
        assert r_rep_comment.status_code == 201
        t_chk2 = (await client.get(f"/api/v1/tickets/{tid}", headers={"Authorization": f"Bearer {tokens['dev1']}"})).json()
        assert t_chk2["first_response_at"] is None

        # 4. Qualifying public responder comment DOES set first_response_at and completes response SLA
        r_pub = await client.post(
            f"/api/v1/tickets/{tid}/comments",
            headers={"Authorization": f"Bearer {tokens['dev1']}"},
            json={"content": "We identified the webhook retry bug and are deploying a fix.", "is_internal": False},
        )
        assert r_pub.status_code == 201
        t_chk3 = (await client.get(f"/api/v1/tickets/{tid}", headers={"Authorization": f"Bearer {tokens['dev1']}"})).json()
        recorded_fr = t_chk3["first_response_at"]
        assert recorded_fr is not None
        assert t_chk3["sla_summary"]["response_completed"] is True

        # 5. Reassign / second comment never overwrites first_response_at or resets SLA deadlines
        r_pub2 = await client.post(
            f"/api/v1/tickets/{tid}/comments",
            headers={"Authorization": f"Bearer {tokens['mgr']}"},
            json={"content": "Manager adding status update"},
        )
        assert r_pub2.status_code == 201
        r_reas = await client.post(
            f"/api/v1/tickets/{tid}/reassign",
            headers={"Authorization": f"Bearer {tokens['owner']}"},
            json={
                "assignee_id": ids["dev2"],
                "message": "Reassigning for release verification.",
                "version": t_chk3["version"],
            },
        )
        assert r_reas.status_code == 200
        reas_t = r_reas.json()
        assert reas_t["first_response_at"] == recorded_fr
        assert (reas_t["deadline"] or "").rstrip("Z") == (orig_deadline or "").rstrip("Z")
        assert (reas_t["response_deadline"] or "").rstrip("Z") == (orig_resp_deadline or "").rstrip("Z")
        assert len(reas_t["assignment_histories"]) == 2


@pytest.mark.anyio
async def test_decline_unassigns_notifies_authorities_filters_and_reassigns_with_stale_key_guards(workflow_env, monkeypatch):
    from types import SimpleNamespace
    monkeypatch.setattr(ws_manager, "broadcast_to_users", AsyncMock())
    monkeypatch.setattr(notification_emails, "validate_brevo_config", lambda: SimpleNamespace(valid=True, missing=(), issues=()))
    monkeypatch.setattr(type(notification_emails.settings), "resolve_frontend_base_url", lambda _self: "http://localhost:3000")
    email_decline_spy = AsyncMock()
    email_reassign_spy = AsyncMock()
    monkeypatch.setattr(tickets_routes, "dispatch_generic_notification_emails", email_decline_spy)
    monkeypatch.setattr(tickets_routes, "dispatch_assignment_emails", email_reassign_spy)

    tokens = workflow_env["tokens"]
    ids = workflow_env["ids"]
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Manager creates Open ticket assigned to dev1
        r_create = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {tokens['mgr']}"},
            json={
                "title": "SSO SAML clock skew",
                "description": "IdP assertions failing",
                "severity": "critical",
                "project_id": workflow_env["proj1_id"],
                "assignee_id": ids["dev1"],
            },
        )
        assert r_create.status_code == 201
        tkt = r_create.json()
        tid = tkt["id"]
        old_key = tkt["assignment_key"]

        # Validation: whitespace-only, <3, >300 chars rejected (422)
        for bad_reason in ("   ", "no", "x" * 301):
            assert (
                await client.post(
                    f"/api/v1/tickets/{tid}/decline",
                    headers={"Authorization": f"Bearer {tokens['dev1']}"},
                    json={"reason": bad_reason, "version": tkt["version"], "assignment_key": old_key},
                )
            ).status_code == 422

        # Cross-tenant & non-assignee decline rejected
        assert (
            await client.post(
                f"/api/v1/tickets/{tid}/decline",
                headers={"Authorization": f"Bearer {tokens['org2_user']}"},
                json={"reason": "Wrong org", "version": tkt["version"], "assignment_key": old_key},
            )
        ).status_code == 404
        assert (
            await client.post(
                f"/api/v1/tickets/{tid}/decline",
                headers={"Authorization": f"Bearer {tokens['dev2']}"},
                json={"reason": "Not mine", "version": tkt["version"], "assignment_key": old_key},
            )
        ).status_code == 403

        # Stale version or stale assignment_key rejected (409)
        assert (
            await client.post(
                f"/api/v1/tickets/{tid}/decline",
                headers={"Authorization": f"Bearer {tokens['dev1']}"},
                json={"reason": "Valid reason", "version": 999, "assignment_key": old_key},
            )
        ).status_code == 409
        assert (
            await client.post(
                f"/api/v1/tickets/{tid}/decline",
                headers={"Authorization": f"Bearer {tokens['dev1']}"},
                json={"reason": "Valid reason", "version": tkt["version"], "assignment_key": "stale:key:1"},
            )
        ).status_code == 409

        # 2. Valid decline succeeds -> unassigned, preserves 'open', flagged Awaiting Reassignment
        r_dec = await client.post(
            f"/api/v1/tickets/{tid}/decline",
            headers={"Authorization": f"Bearer {tokens['dev1']}"},
            json={"reason": "  Assigned to wrong component team; requires Auth team  ", "version": tkt["version"], "assignment_key": old_key},
        )
        assert r_dec.status_code == 200
        dec = r_dec.json()
        assert dec["status"] == "open"
        assert dec["ack_status"] == "declined"
        assert dec["assignee_id"] is None
        assert dec["declined_by_id"] == ids["dev1"]
        assert dec["awaiting_reassignment"] is True
        assert dec["can_manage_ticket"] is False  # dev1 cannot self-manage

        # Duplicate / concurrent decline on already declined ticket rejected cleanly (409)
        assert (
            await client.post(
                f"/api/v1/tickets/{tid}/decline",
                headers={"Authorization": f"Bearer {tokens['dev1']}"},
                json={"reason": "Retry decline", "version": dec["version"]},
            )
        ).status_code == 409

        # Background decline email queued & notifications sent deduplicated to assigner (mgr) + project lead (lead), not dev1 or org2
        assert email_decline_spy.await_count >= 1
        async with workflow_env["session_factory"]() as session:
            notifs = (
                await session.execute(
                    select(Notification).where(
                        Notification.target_id == tid,
                        Notification.type == "ticket_declined",
                    )
                )
            ).scalars().all()
            recipient_ids = {n.user_id for n in notifs}
            assert ids["mgr"] in recipient_ids
            assert ids["lead"] in recipient_ids
            assert ids["dev1"] not in recipient_ids
            assert ids["org2_user"] not in recipient_ids

        # 3. Appears in Awaiting Reassignment filter & stats; lead/manager sees can_manage_ticket=True
        r_stats = await client.get("/api/v1/tickets/stats", headers={"Authorization": f"Bearer {tokens['lead']}"})
        assert r_stats.status_code == 200
        assert r_stats.json()["awaiting_reassignment"] >= 1

        r_queue = await client.get(
            "/api/v1/tickets?ack=awaiting_reassignment",
            headers={"Authorization": f"Bearer {tokens['lead']}"},
        )
        assert r_queue.status_code == 200
        assert any(row["id"] == tid and row["awaiting_reassignment"] is True for row in r_queue.json())

        # Non-creator project lead CAN view and reassign declined ticket!
        r_lead_det = await client.get(f"/api/v1/tickets/{tid}", headers={"Authorization": f"Bearer {tokens['lead']}"})
        assert r_lead_det.status_code == 200
        assert r_lead_det.json()["can_manage_ticket"] is True

        r_reas = await client.post(
            f"/api/v1/tickets/{tid}/reassign",
            headers={"Authorization": f"Bearer {tokens['lead']}"},
            json={
                "assignee_id": ids["dev2"],
                "message": "Reassigning SSO issue to Auth engineer dev2.",
                "version": dec["version"],
            },
        )
        assert r_reas.status_code == 200
        reas = r_reas.json()
        assert reas["status"] == "open"
        assert reas["ack_status"] == "pending"
        assert reas["assignee_id"] == ids["dev2"]
        assert reas["declined_by_id"] is None
        assert reas["awaiting_reassignment"] is False
        assert reas["assignment_key"] != old_key
        assert len(reas["assignment_histories"]) == 2
        assert reas["assignment_histories"][0]["outcome"] == "declined"
        assert reas["assignment_histories"][1]["outcome"] == "pending"

        # Previous assignee (dev1) cannot act on stale assignment_key or accept dev2's ticket
        assert (
            await client.post(
                f"/api/v1/tickets/{tid}/accept",
                headers={"Authorization": f"Bearer {tokens['dev1']}"},
                json={"version": reas["version"], "assignment_key": old_key},
            )
        ).status_code == 403

        # Dev2 sees new mandatory pending alert
        r_dev2_pending = await client.get(
            "/api/v1/tickets/pending-acknowledgments",
            headers={"Authorization": f"Bearer {tokens['dev2']}"},
        )
        assert len(r_dev2_pending.json()["items"]) == 1
        assert r_dev2_pending.json()["items"][0]["assignment_key"] == reas["assignment_key"]

        # 4. Restricted project with NO lead falls back to Owner when dev1 declines an assignment assigned by dev2 (wait: dev1 declined owner-assigned or member-assigned)
        r_nol_tkt = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {tokens['dev2']}"},
            json={
                "title": "Restricted incident without project lead",
                "description": "Tests fallback notification to owner",
                "severity": "critical",
                "project_id": workflow_env["proj_no_mgr_id"],
                "assignee_id": ids["dev1"],
            },
        )
        # Verify dev2 can't assign if role restricts? Wait: dev2 is developer on proj_no_mgr, assigner is dev2 -> dev1 declines -> notifies dev2 + owner? Let's test!
        if r_nol_tkt.status_code == 201:
            nol_id = r_nol_tkt.json()["id"]
            r_nol_dec = await client.post(
                f"/api/v1/tickets/{nol_id}/decline",
                headers={"Authorization": f"Bearer {tokens['dev1']}"},
                json={"reason": "Restricted team coverage needed", "version": r_nol_tkt.json()["version"]},
            )
            assert r_nol_dec.status_code == 200
            async with workflow_env["session_factory"]() as session:
                nol_notifs = (
                    await session.execute(
                        select(Notification).where(
                            Notification.target_id == nol_id,
                            Notification.type == "ticket_declined",
                        )
                    )
                ).scalars().all()
                assert ids["dev2"] in {n.user_id for n in nol_notifs}
                assert ids["lead"] not in {n.user_id for n in nol_notifs}


def test_alembic_031_upgrade_and_downgrade_isolated_sqlite(monkeypatch):
    spec = importlib.util.spec_from_file_location(
        "mig_031",
        "backend/migrations/versions/031_ticket_ack_work_start_and_history.py",
    )
    mig_031 = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mig_031)
    assert mig_031.revision == "031_ticket_ack_work_start_and_history"
    assert mig_031.down_revision == "030_google_oauth_identity"

    eng = sa.create_engine("sqlite:///:memory:")
    try:
        with eng.begin() as conn:
            conn.execute(sa.text("CREATE TABLE organizations (id VARCHAR(36) PRIMARY KEY)"))
            conn.execute(sa.text("CREATE TABLE users (id VARCHAR(36) PRIMARY KEY)"))
            conn.execute(
                sa.text(
                    "CREATE TABLE tickets ("
                    "id VARCHAR(36) PRIMARY KEY, "
                    "status VARCHAR(50), "
                    "assignee_id VARCHAR(36)"
                    ")"
                )
            )
            conn.execute(
                sa.text(
                    "CREATE TABLE ticket_comments ("
                    "id VARCHAR(36) PRIMARY KEY, "
                    "ticket_id VARCHAR(36) NOT NULL, "
                    "content TEXT NOT NULL"
                    ")"
                )
            )
            mc = MigrationContext.configure(conn)
            with Operations.context(mc):
                mig_031.upgrade()

        insp = sa.inspect(eng)
        t_cols = {c["name"] for c in insp.get_columns("tickets")}
        c_cols = {c["name"] for c in insp.get_columns("ticket_comments")}
        assert "work_started_at" in t_cols
        assert "declined_by_id" in t_cols
        assert "is_internal" in c_cols
        assert insp.has_table("ticket_assignment_histories")

        with eng.begin() as conn:
            mc = MigrationContext.configure(conn)
            with Operations.context(mc):
                mig_031.downgrade()

        insp_after = sa.inspect(eng)
        assert "work_started_at" not in {c["name"] for c in insp_after.get_columns("tickets")}
        assert "declined_by_id" not in {c["name"] for c in insp_after.get_columns("tickets")}
        assert "is_internal" not in {c["name"] for c in insp_after.get_columns("ticket_comments")}
        assert not insp_after.has_table("ticket_assignment_histories")
    finally:
        eng.dispose()


@pytest.mark.anyio
async def test_unclaimed_open_ticket_requires_claim_ack_before_start_work_and_blocks_declined(workflow_env, monkeypatch):
    monkeypatch.setattr(ws_manager, "broadcast_to_users", AsyncMock())
    monkeypatch.setattr(tickets_routes, "dispatch_assignment_emails", AsyncMock())
    monkeypatch.setattr(tickets_routes, "dispatch_generic_notification_emails", AsyncMock())

    tokens = workflow_env["tokens"]
    ids = workflow_env["ids"]
    viewer_id = f"test_vw_{uuid.uuid4().hex[:8]}"
    async with workflow_env["session_factory"]() as session:
        session.add(
            User(
                id=viewer_id,
                email=f"{viewer_id}@example.com",
                hashed_password="h",
                full_name="Project Viewer",
                role="member",
                organization_id=workflow_env["org1_id"],
                is_active=True,
                email_verified=True,
            )
        )
        session.add(Membership(user_id=viewer_id, organization_id=workflow_env["org1_id"], role="member", status="active", joined_at=_utc_now()))
        session.add(ProjectMember(project_id=workflow_env["proj1_id"], user_id=viewer_id, role="viewer"))
        await session.commit()
    viewer_tok = create_access_token(viewer_id, role="member", org_id=workflow_env["org1_id"])

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        r_create = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {tokens['mgr']}"},
            json={
                "title": "Unclaimed queue ticket",
                "description": "Needs explicit claim first",
                "severity": "major",
                "project_id": workflow_env["proj1_id"],
            },
        )
        assert r_create.status_code == 201
        tkt = r_create.json()
        tid = tkt["id"]
        assert tkt["assignee_id"] is None
        assert tkt["status"] == "open"

        # Unclaimed Open ticket must NOT enter in_progress via direct start-work
        r_sw_unclaimed = await client.post(
            f"/api/v1/tickets/{tid}/start-work",
            headers={"Authorization": f"Bearer {tokens['dev1']}"},
            json={"version": tkt["version"]},
        )
        assert r_sw_unclaimed.status_code == 409

        # Project viewer cannot claim via accept
        r_vw_claim = await client.post(
            f"/api/v1/tickets/{tid}/accept",
            headers={"Authorization": f"Bearer {viewer_tok}"},
            json={"version": tkt["version"]},
        )
        assert r_vw_claim.status_code == 403

        # Contributor claims & acknowledges -> preserves Open + ack_status='accepted'
        r_claim = await client.post(
            f"/api/v1/tickets/{tid}/accept",
            headers={"Authorization": f"Bearer {tokens['dev1']}"},
            json={"version": tkt["version"]},
        )
        assert r_claim.status_code == 200
        claimed = r_claim.json()
        assert claimed["assignee_id"] == ids["dev1"]
        assert claimed["status"] == "open"
        assert claimed["ack_status"] == "accepted"

        # Now explicit Start Work succeeds
        r_sw = await client.post(
            f"/api/v1/tickets/{tid}/start-work",
            headers={"Authorization": f"Bearer {tokens['dev1']}"},
            json={"version": claimed["version"]},
        )
        assert r_sw.status_code == 200
        assert r_sw.json()["status"] == "in_progress"

        # Declined & unassigned ticket cannot be claimed or started directly
        r_dec_tkt = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {tokens['mgr']}"},
            json={
                "title": "Declined ticket awaiting reassignment",
                "description": "Must not be bypassed",
                "severity": "major",
                "project_id": workflow_env["proj1_id"],
                "assignee_id": ids["dev1"],
            },
        )
        assert r_dec_tkt.status_code == 201
        dec_id = r_dec_tkt.json()["id"]
        r_decline = await client.post(
            f"/api/v1/tickets/{dec_id}/decline",
            headers={"Authorization": f"Bearer {tokens['dev1']}"},
            json={"reason": "Out of scope for backend queue", "version": r_dec_tkt.json()["version"]},
        )
        assert r_decline.status_code == 200
        dec_v = r_decline.json()["version"]

        assert (
            await client.post(
                f"/api/v1/tickets/{dec_id}/accept",
                headers={"Authorization": f"Bearer {tokens['dev2']}"},
                json={"version": dec_v},
            )
        ).status_code == 409
        assert (
            await client.post(
                f"/api/v1/tickets/{dec_id}/start-work",
                headers={"Authorization": f"Bearer {tokens['dev2']}"},
                json={"version": dec_v},
            )
        ).status_code == 409


@pytest.mark.anyio
async def test_internal_comments_and_attachments_protected_across_apis_and_websockets(workflow_env, monkeypatch):
    ws_users_mock = AsyncMock()
    ws_org_mock = AsyncMock()
    monkeypatch.setattr(ws_manager, "broadcast_to_users", ws_users_mock)
    monkeypatch.setattr(ws_manager, "broadcast", ws_org_mock)
    monkeypatch.setattr(tickets_routes, "dispatch_assignment_emails", AsyncMock())
    monkeypatch.setattr(tickets_routes, "dispatch_generic_notification_emails", AsyncMock())
    monkeypatch.setattr(tickets_routes, "validate_storage_configuration", lambda: None)

    tokens = workflow_env["tokens"]
    ids = workflow_env["ids"]

    # Downgrade dev2 on proj1 to project viewer so we test viewer visibility alongside reporter visibility
    async with workflow_env["session_factory"]() as session:
        pm_dev2 = (
            await session.execute(
                select(ProjectMember).where(
                    ProjectMember.project_id == workflow_env["proj1_id"],
                    ProjectMember.user_id == ids["dev2"],
                )
            )
        ).scalars().first()
        pm_dev2.role = "viewer"
        await session.commit()

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # Reporter creates critical ticket assigned to dev1
        r_create = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {tokens['reporter']}"},
            json={
                "title": "Internal security triage",
                "description": "Investigating token issue",
                "severity": "critical",
                "project_id": workflow_env["proj1_id"],
                "assignee_id": ids["dev1"],
            },
        )
        assert r_create.status_code == 201
        tid = r_create.json()["id"]

        r_ack = await client.post(
            f"/api/v1/tickets/{tid}/accept",
            headers={"Authorization": f"Bearer {tokens['dev1']}"},
            json={"version": r_create.json()["version"]},
        )
        assert r_ack.status_code == 200

        # Non-assignee reporter & project viewer cannot post internal notes (403)
        assert (
            await client.post(
                f"/api/v1/tickets/{tid}/comments",
                headers={"Authorization": f"Bearer {tokens['reporter']}"},
                json={"content": "Trying to spoof internal", "is_internal": True},
            )
        ).status_code == 403
        assert (
            await client.post(
                f"/api/v1/tickets/{tid}/comments",
                headers={"Authorization": f"Bearer {tokens['dev2']}"},
                json={"content": "Viewer internal", "is_internal": True},
            )
        ).status_code == 403

        # Seed a png attachment owned by dev1 for the internal comment
        att_id = f"att_int_{uuid.uuid4().hex[:8]}"
        async with workflow_env["session_factory"]() as session:
            session.add(
                TicketAttachment(
                    id=att_id,
                    ticket_id=tid,
                    uploader_id=ids["dev1"],
                    filename="secret_trace.png",
                    original_name="secret_trace.png",
                    file_url=f"/uploads/{att_id}.png",
                    content_type="image/png",
                    size_bytes=128,
                    created_at=_utc_now(),
                )
            )
            await session.commit()

        ws_users_mock.reset_mock()
        ws_org_mock.reset_mock()
        r_int = await client.post(
            f"/api/v1/tickets/{tid}/comments",
            headers={"Authorization": f"Bearer {tokens['dev1']}"},
            json={
                "content": "SECRET_RESPONDER_ONLY note",
                "is_internal": True,
                "attachment_ids": [att_id],
            },
        )
        assert r_int.status_code == 201

        # WS broadcasts for internal comment/attachment MUST use broadcast_to_users and exclude reporter & project viewer dev2
        assert ws_org_mock.await_count == 0
        comment_ws_calls = [
            call.args for call in ws_users_mock.await_args_list
            if call.args[2] in ("comment_added", "ticket_attachment_changed")
        ]
        assert len(comment_ws_calls) == 2
        for _ws_id, recipient_uids, _ev_type, _data in comment_ws_calls:
            assert ids["reporter"] not in recipient_uids
            assert ids["dev2"] not in recipient_uids
            assert ids["dev1"] in recipient_uids
            assert ids["mgr"] in recipient_uids

        # Also add public comment so we prove public comments still appear
        r_pub = await client.post(
            f"/api/v1/tickets/{tid}/comments",
            headers={"Authorization": f"Bearer {tokens['dev1']}"},
            json={"content": "PUBLIC_REPORTER_VISIBLE update", "is_internal": False},
        )
        assert r_pub.status_code == 201

        # Reporter & project viewer must NOT see internal comment, internal attachment, or internal_note_added activity
        for restricted_tok in (tokens["reporter"], tokens["dev2"]):
            r_det = await client.get(f"/api/v1/tickets/{tid}", headers={"Authorization": f"Bearer {restricted_tok}"})
            assert r_det.status_code == 200
            det = r_det.json()
            assert [c["content"] for c in det["comments"]] == ["PUBLIC_REPORTER_VISIBLE update"]
            assert det["attachments"] == []
            assert not any(a["action"] == "internal_note_added" for a in det["activities"])

            r_crit = await client.get("/api/v1/tickets/critical", headers={"Authorization": f"Bearer {restricted_tok}"})
            assert r_crit.status_code == 200
            crit_items = [t for t in r_crit.json()["critical"] if t["id"] == tid]
            assert len(crit_items) == 1
            assert all(not c.get("is_internal") for c in crit_items[0]["comments"])
            assert crit_items[0]["attachments"] == []

            r_atts = await client.get(f"/api/v1/tickets/{tid}/attachments", headers={"Authorization": f"Bearer {restricted_tok}"})
            assert r_atts.status_code == 200
            assert r_atts.json() == []

            assert (await client.get(f"/api/v1/tickets/{tid}/attachments/{att_id}/download", headers={"Authorization": f"Bearer {restricted_tok}"})).status_code == 404
            assert (await client.get(f"/api/v1/tickets/{tid}/attachments/{att_id}/preview", headers={"Authorization": f"Bearer {restricted_tok}"})).status_code == 404
            expected_del_status = 403 if restricted_tok == tokens["dev2"] else 404
            assert (await client.delete(f"/api/v1/tickets/{tid}/attachments/{att_id}", headers={"Authorization": f"Bearer {restricted_tok}"})).status_code == expected_del_status

        # Authorized responder/manager sees internal comment, attachment, and activity + shared ticket_updated WS stays redacted
        r_mgr_det = await client.get(f"/api/v1/tickets/{tid}", headers={"Authorization": f"Bearer {tokens['mgr']}"})
        assert r_mgr_det.status_code == 200
        mgr_det = r_mgr_det.json()
        assert any(c["is_internal"] and "SECRET_RESPONDER_ONLY" in c["content"] for c in mgr_det["comments"])
        assert [a["id"] for a in mgr_det["attachments"]] == [att_id]
        assert any(a["action"] == "internal_note_added" for a in mgr_det["activities"])

        ws_users_mock.reset_mock()
        ws_org_mock.reset_mock()
        r_sw = await client.post(
            f"/api/v1/tickets/{tid}/start-work",
            headers={"Authorization": f"Bearer {tokens['dev1']}"},
            json={"version": r_ack.json()["version"]},
        )
        assert r_sw.status_code == 200
        # Direct HTTP response to dev1 includes internal notes
        assert any(c["is_internal"] for c in r_sw.json()["comments"])
        # Shared ticket_updated WS broadcast MUST NOT include internal notes/attachments/activities
        tkt_upd_payloads = [
            call.args[2]["ticket"]
            for call in ws_org_mock.await_args_list
            if call.args[1] == "ticket_updated"
        ]
        assert len(tkt_upd_payloads) == 1
        ws_tkt = tkt_upd_payloads[0]
        assert all(not c.get("is_internal") for c in ws_tkt["comments"])
        assert ws_tkt["attachments"] == []
        assert not any(a["action"] == "internal_note_added" for a in ws_tkt["activities"])


@pytest.mark.anyio
async def test_pre_031_pending_assignment_history_without_fabricated_timestamps(workflow_env, monkeypatch):
    monkeypatch.setattr(ws_manager, "broadcast_to_users", AsyncMock())
    monkeypatch.setattr(tickets_routes, "dispatch_assignment_emails", AsyncMock())
    monkeypatch.setattr(tickets_routes, "dispatch_generic_notification_emails", AsyncMock())

    ids = workflow_env["ids"]
    tokens = workflow_env["tokens"]
    real_assigned_at = datetime(2026, 4, 1, 9, 30, 0, tzinfo=timezone.utc)
    t_with_ts_id = f"t_pre031_ts_{uuid.uuid4().hex[:8]}"
    t_no_ts_id = f"t_pre031_nots_{uuid.uuid4().hex[:8]}"

    async with workflow_env["session_factory"]() as session:
        session.add_all([
            Ticket(
                id=t_with_ts_id,
                ticket_number="TCK-9901",
                project_id=workflow_env["proj1_id"],
                title="Pre-031 with assigned_at",
                description="Legacy pending ticket",
                severity="major",
                status="open",
                reporter_id=ids["mgr"],
                assignee_id=ids["dev1"],
                assigned_by=ids["mgr"],
                assigned_at=real_assigned_at,
                ack_status="pending",
                version=1,
                created_at=real_assigned_at,
                updated_at=real_assigned_at,
            ),
            Ticket(
                id=t_no_ts_id,
                ticket_number="TCK-9902",
                project_id=workflow_env["proj1_id"],
                title="Pre-031 without assigned_at",
                description="Legacy ticket missing assigned_at",
                severity="major",
                status="open",
                reporter_id=ids["mgr"],
                assignee_id=ids["dev1"],
                assigned_by=ids["mgr"],
                assigned_at=None,
                ack_status="pending",
                version=1,
                created_at=real_assigned_at,
                updated_at=real_assigned_at,
            ),
        ])
        await session.commit()

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        r_dec = await client.post(
            f"/api/v1/tickets/{t_with_ts_id}/decline",
            headers={"Authorization": f"Bearer {tokens['dev1']}"},
            json={"reason": "Declining legacy pending ticket", "version": 1},
        )
        assert r_dec.status_code == 200
        hist = r_dec.json()["assignment_histories"]
        assert len(hist) == 1
        assert hist[0]["outcome"] == "declined"
        parsed_assigned = datetime.fromisoformat(hist[0]["assigned_at"].replace("Z", "+00:00"))
        if parsed_assigned.tzinfo is None:
            parsed_assigned = parsed_assigned.replace(tzinfo=timezone.utc)
        assert parsed_assigned == real_assigned_at
        assert hist[0]["ack_target_minutes"] is None
        assert hist[0]["ack_deadline"] is None

        # Pre-031 ticket with missing assigned_at must complete cleanly without fabricating a fake assigned_at
        r_acc = await client.post(
            f"/api/v1/tickets/{t_no_ts_id}/accept",
            headers={"Authorization": f"Bearer {tokens['dev1']}"},
            json={"version": 1},
        )
        assert r_acc.status_code == 200
        assert r_acc.json()["assignment_histories"] == []


@pytest.mark.anyio
async def test_decline_notification_excludes_project_viewers_and_enforces_restricted_project(workflow_env, monkeypatch):
    monkeypatch.setattr(ws_manager, "broadcast_to_users", AsyncMock())
    monkeypatch.setattr(tickets_routes, "dispatch_assignment_emails", AsyncMock())
    monkeypatch.setattr(tickets_routes, "dispatch_generic_notification_emails", AsyncMock())

    ids = workflow_env["ids"]
    tokens = workflow_env["tokens"]
    # Add org manager (mgr) as explicit Project Viewer on restricted proj_no_mgr_id
    async with workflow_env["session_factory"]() as session:
        session.add(ProjectMember(project_id=workflow_env["proj_no_mgr_id"], user_id=ids["mgr"], role="viewer"))
        await session.commit()

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        r_create = await client.post(
            "/api/v1/tickets",
            headers={"Authorization": f"Bearer {tokens['dev2']}"},
            json={
                "title": "Restricted project viewer test",
                "description": "Viewer must not get decline alert",
                "severity": "critical",
                "project_id": workflow_env["proj_no_mgr_id"],
                "assignee_id": ids["dev1"],
            },
        )
        assert r_create.status_code == 201
        tid = r_create.json()["id"]
        r_dec = await client.post(
            f"/api/v1/tickets/{tid}/decline",
            headers={"Authorization": f"Bearer {tokens['dev1']}"},
            json={"reason": "Cannot cover this shift", "version": r_create.json()["version"]},
        )
        assert r_dec.status_code == 200

        async with workflow_env["session_factory"]() as session:
            notifs = (
                await session.execute(
                    select(Notification).where(
                        Notification.target_id == tid,
                        Notification.type == "ticket_declined",
                    )
                )
            ).scalars().all()
            notif_uids = {n.user_id for n in notifs}
            assert ids["dev2"] in notif_uids
            assert ids["mgr"] not in notif_uids
            assert ids["lead"] not in notif_uids
