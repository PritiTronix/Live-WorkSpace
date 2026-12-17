import json
import uuid
from datetime import datetime, timedelta, timezone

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
    RCARecord,
    Ticket,
    TicketActivity,
    TicketHandoff,
    User,
    WorkspaceSetting,
)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _parse_dt(val: str) -> datetime:
    dt = datetime.fromisoformat(val.replace("Z", "+00:00"))
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(scope="function")
async def modals_env():
    """Isolated in-memory SQLite DB for Prompts 42-45 modal endpoint tests."""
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
    proj_open_id = f"prj_{uuid.uuid4().hex[:8]}"
    proj_rest_id = f"prj_{uuid.uuid4().hex[:8]}"

    user_specs = {
        "owner": ("owner@modals.com", "owner", True),
        "manager": ("manager@modals.com", "manager", True),
        "lead": ("lead@modals.com", "lead", True),
        "member": ("member@modals.com", "member", True),
        "member2": ("member2@modals.com", "member", True),
        "viewer": ("viewer@modals.com", "viewer", True),
        "inactive": ("inactive@modals.com", "member", False),
    }

    ids = {k: f"usr_{uuid.uuid4().hex[:8]}" for k in user_specs}
    tokens = {}

    sla_cfg = json.dumps({
        "configured": True,
        "working_schedule": "24x7 Continuous Tier-1 Operations",
        "timezone": "UTC",
        "holidays_observed": 0,
        "pause_on_hold": True,
        "targets": {
            "blocker": {"response_value": 15, "response_unit": "minutes", "resolution_value": 2, "resolution_unit": "hours"},
            "critical": {"response_value": 30, "response_unit": "minutes", "resolution_value": 4, "resolution_unit": "hours"},
            "major": {"response_value": 60, "response_unit": "minutes", "resolution_value": 8, "resolution_unit": "hours"},
            "minor": {"response_value": 4, "response_unit": "hours", "resolution_value": 24, "resolution_unit": "hours"},
        },
    })

    async with session_factory() as session:
        session.add(Organization(id=org_id, name="Modals Org", slug="modals-org", created_at=_utc_now()))
        session.add(
            WorkspaceSetting(
                id=f"ws_{uuid.uuid4().hex[:8]}",
                organization_id=org_id,
                working_schedule="24x7 Continuous Tier-1 Operations",
                timezone="UTC",
                pause_on_hold=True,
                sla_config=sla_cfg,
            )
        )

        for key, (email, role, is_active) in user_specs.items():
            uid = ids[key]
            session.add(
                User(
                    id=uid,
                    email=email,
                    hashed_password="pw",
                    full_name=f"User {key.title()}",
                    role=role,
                    is_active=is_active,
                    email_verified=True,
                    organization_id=org_id,
                    created_at=_utc_now(),
                )
            )
            session.add(
                Membership(
                    id=f"mem_{uuid.uuid4().hex[:8]}",
                    user_id=uid,
                    organization_id=org_id,
                    role=role,
                    status="active" if is_active else "suspended",
                )
            )
            tokens[key] = create_access_token(uid, role=role, org_id=org_id)

        session.add_all([
            Project(
                id=proj_open_id,
                organization_id=org_id,
                name="Open Operations",
                key="OPS",
                visibility="organization",
                lead_id=ids["lead"],
                created_at=_utc_now(),
            ),
            Project(
                id=proj_rest_id,
                organization_id=org_id,
                name="Restricted Security",
                key="SEC",
                visibility="restricted",
                lead_id=ids["lead"],
                created_at=_utc_now(),
            ),
        ])

        for p_id in (proj_open_id, proj_rest_id):
            for k, p_role in (("owner", "owner"), ("lead", "lead"), ("member", "developer")):
                session.add(
                    ProjectMember(
                        id=f"pm_{uuid.uuid4().hex[:8]}",
                        project_id=p_id,
                        user_id=ids[k],
                        role=p_role,
                        access_scope="Full Control",
                        created_at=_utc_now(),
                    )
                )
        for k, p_role in (("manager", "manager"), ("member2", "developer"), ("viewer", "viewer"), ("inactive", "developer")):
            session.add(
                ProjectMember(
                    id=f"pm_{uuid.uuid4().hex[:8]}",
                    project_id=proj_open_id,
                    user_id=ids[k],
                    role=p_role,
                    access_scope="Member",
                    created_at=_utc_now(),
                )
            )

        await session.commit()

    yield {
        "session_factory": session_factory,
        "org_id": org_id,
        "proj_open_id": proj_open_id,
        "proj_rest_id": proj_rest_id,
        "ids": ids,
        "tokens": tokens,
    }

    app.dependency_overrides.clear()
    await engine.dispose()


def _hdr(env, key: str) -> dict:
    return {"Authorization": f"Bearer {env['tokens'][key]}"}


@pytest.mark.anyio
async def test_prompt42_edit_ticket_preserves_unchanged_fields_and_blocks_bypasses(modals_env):
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # Creator Manager creates an open ticket assigned to member
        r_create = await client.post(
            "/api/v1/tickets",
            headers=_hdr(modals_env, "manager"),
            json={
                "title": "Initial Gateway Timeout",
                "description": "Original trace",
                "severity": "major",
                "project_id": modals_env["proj_open_id"],
                "assignee_id": modals_env["ids"]["member"],
            },
        )
        assert r_create.status_code == 201
        t = r_create.json()
        tid = t["id"]
        orig_deadline = t["deadline"]
        orig_cycle = t["sla_cycle_version"]
        async with modals_env["session_factory"]() as session:
            db_t0 = (await session.execute(select(Ticket).where(Ticket.id == tid))).scalar_one()
            orig_snapshot = db_t0.sla_policy_snapshot

        # Partial edit of title only preserves deadline, sla_cycle_version, snapshot, and assignee
        r_edit = await client.patch(
            f"/api/v1/tickets/{tid}",
            headers=_hdr(modals_env, "manager"),
            json={"title": "Updated Gateway Timeout"},
        )
        assert r_edit.status_code == 200
        edited = r_edit.json()
        assert edited["title"] == "Updated Gateway Timeout"
        assert edited["description"] == "Original trace"
        assert _parse_dt(edited["deadline"]) == _parse_dt(orig_deadline)
        assert edited["sla_cycle_version"] == orig_cycle
        assert edited["assignee_id"] == modals_env["ids"]["member"]
        async with modals_env["session_factory"]() as session:
            db_t1 = (await session.execute(select(Ticket).where(Ticket.id == tid))).scalar_one()
            assert db_t1.sla_policy_snapshot == orig_snapshot

        # Viewer cannot edit ticket (403)
        r_viewer = await client.patch(
            f"/api/v1/tickets/{tid}",
            headers=_hdr(modals_env, "viewer"),
            json={"title": "Viewer Hack"},
        )
        assert r_viewer.status_code == 403

        # Cannot assign open ticket to a read-only Viewer (403)
        r_assign_viewer = await client.patch(
            f"/api/v1/tickets/{tid}",
            headers=_hdr(modals_env, "owner"),
            json={"assignee_id": modals_env["ids"]["viewer"]},
        )
        assert r_assign_viewer.status_code == 403
        assert r_assign_viewer.json()["error"]["code"] == "target_user_viewer"

        # Direct status bypass via PATCH /tickets/{id} is rejected (409)
        r_status_bypass = await client.patch(
            f"/api/v1/tickets/{tid}",
            headers=_hdr(modals_env, "owner"),
            json={"status": "wip"},
        )
        assert r_status_bypass.status_code == 409
        assert r_status_bypass.json()["error"]["code"] == "direct_status_update_forbidden"

        # Restricted project isolation: non-member Manager cannot edit restricted ticket (403)
        r_rest = await client.post(
            "/api/v1/tickets",
            headers=_hdr(modals_env, "lead"),
            json={
                "title": "Restricted Secret Issue",
                "severity": "critical",
                "project_id": modals_env["proj_rest_id"],
            },
        )
        assert r_rest.status_code == 201
        rest_tid = r_rest.json()["id"]
        r_mgr_rest = await client.patch(
            f"/api/v1/tickets/{rest_tid}",
            headers=_hdr(modals_env, "manager"),
            json={"title": "Unauthorized Edit"},
        )
        assert r_mgr_rest.status_code == 403


@pytest.mark.anyio
async def test_prompt43_status_transitions_bypasses_and_rca_closure(modals_env):
    transport = httpx.ASGITransport(app=app)
    sf = modals_env["session_factory"]

    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        r_create = await client.post(
            "/api/v1/tickets",
            headers=_hdr(modals_env, "manager"),
            json={
                "title": "Status Lifecycle Test",
                "severity": "critical",
                "project_id": modals_env["proj_open_id"],
                "assignee_id": modals_env["ids"]["member"],
            },
        )
        assert r_create.status_code == 201
        t = r_create.json()
        tid = t["id"]

        # Acknowledge preserves open; explicit Start Work moves open -> in_progress
        r_acc = await client.post(f"/api/v1/tickets/{tid}/accept", headers=_hdr(modals_env, "member"), json={"version": t["version"]})
        assert r_acc.status_code == 200
        t = r_acc.json()
        assert t["status"] == "open"
        assert t["ack_status"] == "accepted"

        r_sw = await client.post(f"/api/v1/tickets/{tid}/start-work", headers=_hdr(modals_env, "member"), json={"version": t["version"]})
        assert r_sw.status_code == 200
        t = r_sw.json()
        assert t["status"] == "in_progress"

        # Invalid backward transition wip -> open via /status rejected (409)
        r_back = await client.patch(
            f"/api/v1/tickets/{tid}/status",
            headers=_hdr(modals_env, "owner"),
            json={"status": "open", "reason": "Try bypass"},
        )
        assert r_back.status_code == 409

        # Deprecated /status -> passed rejected (409)
        r_pass_bypass = await client.patch(
            f"/api/v1/tickets/{tid}/status",
            headers=_hdr(modals_env, "member"),
            json={"status": "passed"},
        )
        assert r_pass_bypass.status_code == 409

        # Hold without reason rejected (422); non-assignee hold rejected (403)
        r_hold_no_reason = await client.post(
            f"/api/v1/tickets/{tid}/hold",
            headers=_hdr(modals_env, "member"),
            json={"reason": "   ", "version": t["version"]},
        )
        assert r_hold_no_reason.status_code == 422
        r_hold_other = await client.post(
            f"/api/v1/tickets/{tid}/hold",
            headers=_hdr(modals_env, "manager"),
            json={"reason": "Not assignee", "version": t["version"]},
        )
        assert r_hold_other.status_code == 403

        # Valid hold & resume
        r_hold = await client.post(
            f"/api/v1/tickets/{tid}/hold",
            headers=_hdr(modals_env, "member"),
            json={"reason": "Awaiting vendor trace", "version": t["version"]},
        )
        assert r_hold.status_code == 200
        t = r_hold.json()
        assert t["status"] == "on_hold"

        r_res = await client.post(
            f"/api/v1/tickets/{tid}/resume",
            headers=_hdr(modals_env, "member"),
            json={"version": t["version"]},
        )
        assert r_res.status_code == 200
        t = r_res.json()
        assert t["status"] == "in_progress"

        # Pass to creator Manager for verification & close
        r_pass = await client.post(
            f"/api/v1/tickets/{tid}/pass",
            headers=_hdr(modals_env, "member"),
            json={
                "to_user_id": modals_env["ids"]["manager"],
                "message": "Root cause mitigated and ready for verification.",
                "version": t["version"],
            },
        )
        assert r_pass.status_code == 200
        t = r_pass.json()
        assert t["status"] == "passed"

        # Link an approved RCA record and verify & close
        async with sf() as session:
            session.add(
                RCARecord(
                    id=f"rca_{uuid.uuid4().hex[:8]}",
                    organization_id=modals_env["org_id"],
                    ticket_id=tid,
                    title="Gateway Timeout RCA",
                    severity="critical",
                    status="approved",
                    five_whys=json.dumps(["Why 1"]),
                    root_cause="Pool exhaustion",
                    immediate_mitigation="Increased pool",
                    preventative_actions=json.dumps(["Add monitor"]),
                    author_id=modals_env["ids"]["member"],
                    created_at=_utc_now(),
                    updated_at=_utc_now(),
                )
            )
            await session.commit()

        # Manager must explicitly acknowledge handed-over ticket before closing
        r_close_blocked = await client.post(
            f"/api/v1/tickets/{tid}/close",
            headers=_hdr(modals_env, "manager"),
            json={"resolution_summary": "Verified fix with approved RCA.", "version": t["version"]},
        )
        assert r_close_blocked.status_code == 409
        assert r_close_blocked.json()["error"]["code"] == "TICKET_ACKNOWLEDGMENT_REQUIRED"

        r_mgr_acc = await client.post(
            f"/api/v1/tickets/{tid}/accept",
            headers=_hdr(modals_env, "manager"),
            json={"version": t["version"]},
        )
        assert r_mgr_acc.status_code == 200
        t = r_mgr_acc.json()

        r_close = await client.post(
            f"/api/v1/tickets/{tid}/close",
            headers=_hdr(modals_env, "manager"),
            json={"resolution_summary": "Verified fix with approved RCA.", "version": t["version"]},
        )
        assert r_close.status_code == 200
        t = r_close.json()
        assert t["status"] == "closed"

        # Deprecated /status -> open reopen without mandatory reason fails (422)
        r_reopen_no_reason = await client.patch(
            f"/api/v1/tickets/{tid}/status",
            headers=_hdr(modals_env, "manager"),
            json={"status": "open", "reason": "  "},
        )
        assert r_reopen_no_reason.status_code == 422


@pytest.mark.anyio
async def test_prompt44_severity_change_reason_audit_and_sla_preservation(modals_env):
    transport = httpx.ASGITransport(app=app)
    sf = modals_env["session_factory"]

    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        r_create = await client.post(
            "/api/v1/tickets",
            headers=_hdr(modals_env, "manager"),
            json={
                "title": "Severity Escalation SLA Test",
                "severity": "major",
                "project_id": modals_env["proj_open_id"],
                "assignee_id": modals_env["ids"]["member"],
            },
        )
        assert r_create.status_code == 201
        t = r_create.json()
        tid = t["id"]
        orig_deadline = t["deadline"]
        orig_resp_dl = t["response_deadline"]
        orig_cycle = t["sla_cycle_version"]
        async with sf() as session:
            db_t0 = (await session.execute(select(Ticket).where(Ticket.id == tid))).scalar_one()
            orig_snapshot = db_t0.sla_policy_snapshot

        # Blank reason rejected (400)
        r_no_reason = await client.patch(
            f"/api/v1/tickets/{tid}/severity",
            headers=_hdr(modals_env, "manager"),
            json={"severity": "blocker", "reason": "   "},
        )
        assert r_no_reason.status_code == 400

        # Duplicate same severity rejected (409)
        r_dup = await client.patch(
            f"/api/v1/tickets/{tid}/severity",
            headers=_hdr(modals_env, "manager"),
            json={"severity": "major", "reason": "No actual change"},
        )
        assert r_dup.status_code == 409
        assert r_dup.json()["error"]["code"] == "duplicate_severity"

        # Viewer rejected (403)
        r_viewer = await client.patch(
            f"/api/v1/tickets/{tid}/severity",
            headers=_hdr(modals_env, "viewer"),
            json={"severity": "blocker", "reason": "Viewer cannot escalate"},
        )
        assert r_viewer.status_code == 403

        # Valid severity change preserves deadlines, snapshot, and cycle version, and writes AuditLog
        r_sev = await client.patch(
            f"/api/v1/tickets/{tid}/severity",
            headers=_hdr(modals_env, "manager"),
            json={
                "severity": "blocker",
                "reason": "Multi-region customer traffic impacted",
                "operational_notes": "Escalating to P0 response rota.",
            },
        )
        assert r_sev.status_code == 200
        updated = r_sev.json()
        assert updated["severity"] == "blocker"
        assert _parse_dt(updated["deadline"]) == _parse_dt(orig_deadline)
        assert _parse_dt(updated["response_deadline"]) == _parse_dt(orig_resp_dl)
        assert updated["sla_cycle_version"] == orig_cycle

    async with sf() as session:
        db_t1 = (await session.execute(select(Ticket).where(Ticket.id == tid))).scalar_one()
        assert db_t1.sla_policy_snapshot == orig_snapshot
        acts = (
            await session.execute(
                select(TicketActivity).where(
                    TicketActivity.ticket_id == tid,
                    TicketActivity.action == "severity_changed",
                )
            )
        ).scalars().all()
        assert len(acts) == 1
        assert "Multi-region customer traffic impacted" in acts[0].new_value

        logs = (
            await session.execute(
                select(AuditLog).where(
                    AuditLog.organization_id == modals_env["org_id"],
                    AuditLog.action == "ticket_severity_changed",
                )
            )
        ).scalars().all()
        assert len(logs) == 1
        details = json.loads(logs[0].details)
        assert details["old_severity"] == "major"
        assert details["new_severity"] == "blocker"
        assert details["reason"] == "Multi-region customer traffic impacted"


@pytest.mark.anyio
async def test_prompt45_reassignment_validation_ack_reset_and_sla_preservation(modals_env):
    transport = httpx.ASGITransport(app=app)
    sf = modals_env["session_factory"]

    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        r_create = await client.post(
            "/api/v1/tickets",
            headers=_hdr(modals_env, "manager"),
            json={
                "title": "Reassignment Ownership Test",
                "severity": "critical",
                "project_id": modals_env["proj_open_id"],
                "assignee_id": modals_env["ids"]["member"],
            },
        )
        assert r_create.status_code == 201
        t = r_create.json()
        tid = t["id"]
        orig_deadline = t["deadline"]
        orig_cycle = t["sla_cycle_version"]
        async with sf() as session:
            db_t0 = (await session.execute(select(Ticket).where(Ticket.id == tid))).scalar_one()
            orig_snapshot = db_t0.sla_policy_snapshot

        # Member accepts -> in_progress, ack_status accepted
        r_acc = await client.post(
            f"/api/v1/tickets/{tid}/accept",
            headers=_hdr(modals_env, "member"),
            json={"version": t["version"]},
        )
        assert r_acc.status_code == 200
        t = r_acc.json()
        assert t["ack_status"] == "accepted"

        # Duplicate reassignment to current assignee rejected (409)
        r_dup = await client.post(
            f"/api/v1/tickets/{tid}/reassign",
            headers=_hdr(modals_env, "manager"),
            json={
                "assignee_id": modals_env["ids"]["member"],
                "reason": "Reassigning to same user should fail cleanly.",
                "version": t["version"],
            },
        )
        assert r_dup.status_code == 409
        assert r_dup.json()["error"]["code"] == "duplicate_reassignment"

        # Reassignment to Viewer rejected (403)
        r_viewer = await client.post(
            f"/api/v1/tickets/{tid}/reassign",
            headers=_hdr(modals_env, "owner"),
            json={
                "assignee_id": modals_env["ids"]["viewer"],
                "reason": "Cannot assign ticket to read-only viewer.",
                "version": t["version"],
            },
        )
        assert r_viewer.status_code == 403
        assert r_viewer.json()["error"]["code"] == "target_user_viewer"

        # Reassignment to inactive/suspended user rejected (403)
        r_inact = await client.post(
            f"/api/v1/tickets/{tid}/reassign",
            headers=_hdr(modals_env, "owner"),
            json={
                "assignee_id": modals_env["ids"]["inactive"],
                "reason": "Cannot assign ticket to suspended member.",
                "version": t["version"],
            },
        )
        assert r_inact.status_code == 403

        # Creator Manager reassigns to member2 using `reason` -> resets ack_status to pending & preserves SLA
        r_re = await client.post(
            f"/api/v1/tickets/{tid}/reassign",
            headers=_hdr(modals_env, "manager"),
            json={
                "assignee_id": modals_env["ids"]["member2"],
                "reason": "Transferring ownership to secondary on-call engineer.",
                "version": t["version"],
            },
        )
        assert r_re.status_code == 200
        reassigned = r_re.json()
        assert reassigned["assignee_id"] == modals_env["ids"]["member2"]
        assert reassigned["status"] == "open"
        assert reassigned["ack_status"] == "pending"
        assert _parse_dt(reassigned["deadline"]) == _parse_dt(orig_deadline)
        assert reassigned["sla_cycle_version"] == orig_cycle

    async with sf() as session:
        db_t1 = (await session.execute(select(Ticket).where(Ticket.id == tid))).scalar_one()
        assert db_t1.sla_policy_snapshot == orig_snapshot
        handoff = (
            await session.execute(select(TicketHandoff).where(TicketHandoff.ticket_id == tid))
        ).scalars().first()
        assert handoff is not None
        assert handoff.kind == "reassign"
        assert handoff.status_after == "open"
        assert handoff.to_user_id == modals_env["ids"]["member2"]

        notifs = (
            await session.execute(
                select(Notification).where(
                    Notification.target_id == tid,
                    Notification.user_id.in_([modals_env["ids"]["member"], modals_env["ids"]["member2"]]),
                )
            )
        ).scalars().all()
        notified_users = {n.user_id for n in notifs}
        assert modals_env["ids"]["member2"] in notified_users
        assert modals_env["ids"]["member"] in notified_users
