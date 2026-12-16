"""
Isolated Backend Tests: BUG-005 (create_ticket reliability/idempotency/latency)
and ISSUE-003/ISSUE-006 (DEV-PERF query instrumentation, sanitized DB 503 diagnostics,
last_active_at session efficiency, and batch pending-acknowledgment queries).

Uses isolated in-memory SQLite + mocked Brevo transport only. Never writes to Neon.
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import json
import logging
import socket
import uuid

import httpx
import pytest
import fastapi
from fastapi import FastAPI
from sqlalchemy import event, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.config import settings
from backend.app.core.security import create_access_token, generate_session_csrf_token, get_password_hash
from backend.app.database import Base, engine as app_engine, get_db
from backend.app.main import app
from backend.app.middleware.query_counter import DevQueryLoggingMiddleware
from backend.app.models import (
    AuthSession,
    Membership,
    Organization,
    Project,
    ProjectMember,
    ProjectSLAPolicy,
    RCARecord,
    Task,
    TaskAttachment,
    TaskComment,
    Ticket,
    TicketActivity,
    TicketAttachment,
    TicketComment,
    TicketHandoff,
    User,
)
from backend.app.services.email_service import email_service
from backend.app.utils.address_builder import generate_avatar_signed_url, refresh_avatar_url


async def _make_isolated_session_factory():
    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(
        bind=engine,
        class_=AsyncSession,
        autocommit=False,
        autoflush=False,
        expire_on_commit=False,
    )
    return engine, session_factory


async def _seed_org_and_users(session_factory):
    now = datetime.now(timezone.utc)
    async with session_factory() as db:
        org = Organization(
            id="org_perf_1",
            name="Perf Test Org",
            slug=f"perf-test-{uuid.uuid4().hex[:6]}",
            plan="pro",
        )
        owner = User(
            id="u_perf_owner",
            email="owner@perftest.io",
            hashed_password=get_password_hash("StrongPassword@123"),
            full_name="Owner Perf",
            role="owner",
            organization_id=org.id,
            is_active=True,
            email_verified=True,
            last_active_at=now - timedelta(minutes=10),
        )
        member = User(
            id="u_perf_member",
            email="member@perftest.io",
            hashed_password=get_password_hash("StrongPassword@123"),
            full_name="Member Perf",
            role="member",
            organization_id=org.id,
            is_active=True,
            email_verified=True,
            last_active_at=now - timedelta(minutes=10),
        )
        db.add_all([org, owner, member])
        await db.flush()
        db.add_all([
            Membership(organization_id=org.id, user_id=owner.id, role="owner", status="active"),
            Membership(organization_id=org.id, user_id=member.id, role="member", status="active"),
        ])
        proj = Project(
            id="proj_perf_1",
            name="Latency Test Project",
            key="LTP",
            organization_id=org.id,
            visibility="organization",
            lead_id=owner.id,
        )
        db.add(proj)
        await db.flush()
        db.add_all([
            ProjectMember(project_id=proj.id, user_id=owner.id, role="lead"),
            ProjectMember(project_id=proj.id, user_id=member.id, role="developer"),
        ])
        owner_sid = f"sid_owner_{uuid.uuid4().hex[:8]}"
        member_sid = f"sid_member_{uuid.uuid4().hex[:8]}"
        db.add_all([
            AuthSession(
                id=owner_sid,
                user_id=owner.id,
                expires_at=now + timedelta(days=7),
                last_used_at=now,
            ),
            AuthSession(
                id=member_sid,
                user_id=member.id,
                expires_at=now + timedelta(days=7),
                last_used_at=now,
            ),
        ])
        await db.commit()
    return org, owner, member, proj, owner_sid, member_sid


def _auth_cookies_and_headers(user: User, sid: str, org_id: str):
    jwt_tok = create_access_token(
        subject=user.id,
        role=user.role,
        org_id=org_id,
        email=user.email,
        session_id=sid,
        token_version=0,
    )
    csrf_tok = generate_session_csrf_token(sid)
    cookies = {
        settings.AUTH_COOKIE_ACCESS_NAME: jwt_tok,
        settings.AUTH_COOKIE_CSRF_NAME: csrf_tok,
    }
    headers = {"X-CSRF-Token": csrf_tok}
    return cookies, headers


@pytest.mark.asyncio
async def test_dev_perf_middleware_counts_queries_accurately_across_app_stack(caplog):
    from sqlalchemy import text
    from starlette.middleware.base import BaseHTTPMiddleware
    from backend.app.middleware.query_counter import attach_query_counter

    iso_engine, session_factory = await _make_isolated_session_factory()
    attach_query_counter(iso_engine.sync_engine)

    class _DummyBaseMiddleware(BaseHTTPMiddleware):
        async def dispatch(self, request, call_next):
            return await call_next(request)

    mini_app = FastAPI()
    mini_app.add_middleware(_DummyBaseMiddleware)
    mini_app.add_middleware(DevQueryLoggingMiddleware)

    @mini_app.get("/probe-sql")
    async def _probe_sql():
        async with session_factory() as s:
            await s.execute(text("SELECT 1"))
            await s.execute(text("SELECT 2"))
        return {"ok": True}

    prev_env = settings.ENVIRONMENT
    settings.ENVIRONMENT = "development"
    try:
        with caplog.at_level(logging.INFO, logger="api.performance"):
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=mini_app),
                base_url="http://localhost",
            ) as client:
                res = await client.get("/probe-sql")
            assert res.status_code == 200
    finally:
        settings.ENVIRONMENT = prev_env
        await iso_engine.dispose()

    perf_msgs = [r.getMessage() for r in caplog.records if "[DEV-PERF]" in r.getMessage()]
    assert perf_msgs, "Expected [DEV-PERF] log entry"
    assert "2 DB queries)" in perf_msgs[-1], f"Expected exact 2 DB queries, got: {perf_msgs[-1]}"
    assert "sql=" in perf_msgs[-1]
    assert "http=" in perf_msgs[-1] and "bg=" in perf_msgs[-1]


@pytest.mark.asyncio
async def test_dev_perf_separates_http_response_time_from_background_tasks(caplog):
    mini_app = FastAPI()
    mini_app.add_middleware(DevQueryLoggingMiddleware)

    async def _slow_bg():
        await asyncio.sleep(0.08)

    @mini_app.post("/probe-bg")
    async def _probe_bg(bt: fastapi.BackgroundTasks):
        bt.add_task(_slow_bg)
        return {"ok": True}

    prev_env = settings.ENVIRONMENT
    settings.ENVIRONMENT = "development"
    try:
        with caplog.at_level(logging.INFO, logger="api.performance"):
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=mini_app),
                base_url="http://localhost",
            ) as client:
                res = await client.post("/probe-bg")
            assert res.status_code == 200
    finally:
        settings.ENVIRONMENT = prev_env

    perf_msgs = [r.getMessage() for r in caplog.records if "[DEV-PERF]" in r.getMessage()]
    assert perf_msgs
    msg = perf_msgs[-1]
    # Extract http= and bg= timings
    import re
    m_http = re.search(r"http=([0-9.]+)ms", msg)
    m_bg = re.search(r"bg=([0-9.]+)ms", msg)
    assert m_http and m_bg, f"Expected http= and bg= in log: {msg}"
    assert float(m_http.group(1)) < 50.0, f"HTTP response should finish fast, got {msg}"
    assert float(m_bg.group(1)) >= 60.0, f"Background task duration should be isolated in bg=, got {msg}"


@pytest.mark.asyncio
async def test_optimized_query_counts_across_notifications_dashboard_and_ticket_priority():
    from backend.app.models import Notification

    iso_engine, session_factory = await _make_isolated_session_factory()
    org, owner, member, proj, owner_sid, _ = await _seed_org_and_users(session_factory)
    now = datetime.now(timezone.utc)

    async with session_factory() as db:
        db.add_all([
            Notification(
                id="notif_opt_1",
                user_id=owner.id,
                organization_id=org.id,
                type="ticket_assigned",
                title="Assigned",
                body="You were assigned",
                target_type="ticket",
                target_id="tkt_opt_1",
                is_read=False,
                created_at=now,
            ),
            Notification(
                id="notif_opt_2",
                user_id=owner.id,
                organization_id=org.id,
                type="sla_breach",
                title="Breach",
                body="SLA breached",
                target_type="ticket",
                target_id="tkt_opt_1",
                is_read=False,
                created_at=now,
            ),
            Ticket(
                id="tkt_opt_1",
                ticket_number="TKT-801",
                title="High priority test ticket",
                severity="blocker",
                status="open",
                project_id=proj.id,
                assignee_id=member.id,
                reporter_id=owner.id,
                ack_status="pending",
                created_at=now,
                updated_at=now,
            ),
        ])
        await db.commit()

    q_count = 0

    @event.listens_for(iso_engine.sync_engine, "before_cursor_execute")
    def _track(conn, cursor, statement, parameters, context, executemany):
        nonlocal q_count
        q_count += 1

    async def _override_get_db():
        async with session_factory() as session:
            try:
                yield session
                await session.commit()
            except Exception:
                await session.rollback()
                raise

    cookies, _ = _auth_cookies_and_headers(owner, owner_sid, org.id)
    app.dependency_overrides[get_db] = _override_get_db

    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://localhost",
            cookies=cookies,
        ) as client:
            # 1. Notification unread-count includes inbox_count & uses merged auth + fast owner path
            q_count = 0
            r_un = await client.get("/api/v1/notifications/unread-count")
            assert r_un.status_code == 200, r_un.text
            un_body = r_un.json()
            assert un_body["unread_count"] == 2
            assert un_body["sla_breach_count"] == 1
            assert un_body["inbox_count"] == 1
            assert q_count <= 5, f"Expected <= 5 queries for /notifications/unread-count, got {q_count}"

            # 2. Dashboard /metrics executes grouped task query + noload ticket query
            q_count = 0
            r_met = await client.get("/api/v1/dashboard/metrics")
            assert r_met.status_code == 200, r_met.text
            assert r_met.json()["open_tickets"] == 1
            assert q_count <= 9, f"Expected <= 9 queries for /dashboard/metrics, got {q_count}"

            # 3. Tickets /priority skips heavy comment/attachment/handoff selectinloads
            q_count = 0
            r_pri = await client.get("/api/v1/tickets/priority")
            assert r_pri.status_code == 200, r_pri.text
            assert len(r_pri.json()["blocker"]) == 1
            assert q_count <= 10, f"Expected <= 10 queries for /tickets/priority, got {q_count}"
    finally:
        app.dependency_overrides.clear()
        await iso_engine.dispose()


@pytest.mark.asyncio
async def test_create_ticket_idempotency_and_post_commit_email_failure_resilience(caplog):
    iso_engine, session_factory = await _make_isolated_session_factory()
    org, owner, member, proj, owner_sid, _ = await _seed_org_and_users(session_factory)
    cookies, headers = _auth_cookies_and_headers(owner, owner_sid, org.id)

    async def _override_get_db():
        async with session_factory() as session:
            try:
                yield session
                await session.commit()
            except Exception:
                await session.rollback()
                raise

    prev_brevo_key = settings.BREVO_API_KEY
    prev_brevo_email = settings.BREVO_SENDER_EMAIL
    settings.BREVO_API_KEY = "xkeysib-test-placeholder-only"
    settings.BREVO_SENDER_EMAIL = "noreply@perftest.io"

    recorded_emails = []

    def _slow_failing_handler(request: httpx.Request) -> httpx.Response:
        recorded_emails.append(json.loads(request.content.decode("utf-8")))
        return httpx.Response(503, json={"message": "brevo unavailable"})

    email_service.set_transport(httpx.MockTransport(_slow_failing_handler))
    app.dependency_overrides[get_db] = _override_get_db

    try:
        idem_key = f"idem-{uuid.uuid4().hex}"
        payload = {
            "title": "API gateway intermittent 503",
            "description": "Production traffic spike handling",
            "severity": "blocker",
            "project_id": proj.id,
            "assignee_id": member.id,
        }

        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://localhost",
            cookies=cookies,
        ) as client:
            with caplog.at_level(logging.WARNING, logger="api.notifications.email"):
                res1 = await client.post(
                    "/api/v1/tickets",
                    json=payload,
                    headers={**headers, "X-Idempotency-Key": idem_key},
                )
            assert res1.status_code == 201, res1.text
            t1 = res1.json()
            assert t1["ack_status"] == "pending"
            assert t1["assignee_id"] == member.id
            assert t1["sla_summary"]["state"] in ("within_sla", "active", "sla_not_configured", "on_track", "approaching", "breached")
            assert len(recorded_emails) >= 1, "Post-commit email background task should have executed"

            # Retry with the SAME X-Idempotency-Key (simulates retry after ambiguous client timeout)
            email_count_before = len(recorded_emails)
            res_retry = await client.post(
                "/api/v1/tickets",
                json=payload,
                headers={**headers, "X-Idempotency-Key": idem_key},
            )
            assert res_retry.status_code == 201, res_retry.text
            assert res_retry.json()["id"] == t1["id"]
            assert res_retry.json()["ticket_number"] == t1["ticket_number"]
            assert len(recorded_emails) == email_count_before, "Idempotent replay must not resend notification emails"

            # Different X-Idempotency-Key creates a distinct ticket
            res2 = await client.post(
                "/api/v1/tickets",
                json=payload,
                headers={**headers, "X-Idempotency-Key": f"{idem_key}-new"},
            )
            assert res2.status_code == 201, res2.text
            assert res2.json()["id"] != t1["id"]

        async with session_factory() as check_db:
            rows = (await check_db.execute(select(Ticket).where(Ticket.project_id == proj.id))).scalars().all()
            assert len(rows) == 2

        warn_logs = [r.getMessage() for r in caplog.records if "failed" in r.getMessage().lower()]
        assert warn_logs, "Post-commit Brevo failure must be logged observably"
    finally:
        app.dependency_overrides.clear()
        email_service.set_transport(None)
        settings.BREVO_API_KEY = prev_brevo_key
        settings.BREVO_SENDER_EMAIL = prev_brevo_email
        await iso_engine.dispose()


@pytest.mark.asyncio
async def test_pending_acknowledgments_avoids_n_plus_1_queries_and_preserves_viewer_filtering():
    iso_engine, session_factory = await _make_isolated_session_factory()
    org, owner, member, proj1, _, member_sid = await _seed_org_and_users(session_factory)
    now = datetime.now(timezone.utc)

    async with session_factory() as db:
        proj_viewer = Project(
            id="proj_perf_viewer",
            name="Viewer Restricted Project",
            key="VRP",
            organization_id=org.id,
            visibility="organization",
            lead_id=owner.id,
        )
        db.add(proj_viewer)
        await db.flush()
        db.add(ProjectMember(project_id=proj_viewer.id, user_id=member.id, role="viewer"))

        # Create 6 pending tickets in proj1 and 1 in proj_viewer
        for i in range(6):
            db.add(
                Ticket(
                    id=f"tkt_batch_{i}",
                    ticket_number=f"TKT-90{i}",
                    title=f"Pending item {i}",
                    severity="major",
                    status="open",
                    project_id=proj1.id,
                    assignee_id=member.id,
                    reporter_id=owner.id,
                    assigned_by=owner.id,
                    assigned_at=now,
                    ack_status="pending",
                    created_at=now,
                    updated_at=now,
                )
            )
        db.add(
            Ticket(
                id="tkt_batch_viewer",
                ticket_number="TKT-999",
                title="Should be filtered for viewer",
                severity="major",
                status="open",
                project_id=proj_viewer.id,
                assignee_id=member.id,
                reporter_id=owner.id,
                assigned_by=owner.id,
                assigned_at=now,
                ack_status="pending",
                created_at=now,
                updated_at=now,
            )
        )
        await db.commit()

    query_count = 0

    pm_queries = 0

    @event.listens_for(iso_engine.sync_engine, "before_cursor_execute")
    def _count_queries(conn, cursor, statement, parameters, context, executemany):
        nonlocal query_count, pm_queries
        query_count += 1
        if "project_members" in (statement or "").lower():
            pm_queries += 1

    async def _override_get_db():
        async with session_factory() as session:
            try:
                yield session
                await session.commit()
            except Exception:
                await session.rollback()
                raise

    cookies, _ = _auth_cookies_and_headers(member, member_sid, org.id)
    app.dependency_overrides[get_db] = _override_get_db

    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://localhost",
            cookies=cookies,
        ) as client:
            # First call also tests last_active_at update without redundant User refetch
            query_count = 0
            pm_queries = 0
            res = await client.get("/api/v1/tickets/pending-acknowledgments")
            assert res.status_code == 200, res.text
            body = res.json()
            assert body["total"] == 6
            returned_ids = {item["ticket_id"] for item in body["items"]}
            assert "tkt_batch_viewer" not in returned_ids
            # Constant project_members queries (1 in accessible_project_filter + 1 batch lookup), not O(N=7)
            assert pm_queries <= 2, f"Expected constant <= 2 project_members queries for 7 tickets, got {pm_queries}"
            assert query_count <= 16, f"Expected constant batched query count <= 16, got {query_count}"
    finally:
        app.dependency_overrides.clear()
        await iso_engine.dispose()


@pytest.mark.asyncio
async def test_db_503_diagnostics_logs_sanitized_chain_and_health_db_includes_latency(caplog):
    async def _failing_get_db():
        raise socket.gaierror(11001, "getaddrinfo failed for secret-user:secret-pass@neon.internal")
        yield  # pragma: no cover

    app.dependency_overrides[get_db] = _failing_get_db
    try:
        with caplog.at_level(logging.ERROR, logger="tronix.error_handler"):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
                res = await client.get("/health/db")
        assert res.status_code == 503
        err_logs = [r.getMessage() for r in caplog.records if "Database connectivity error" in r.getMessage()]
        assert err_logs
        assert "root=gaierror" in err_logs[-1]
        assert "errno=11001" in err_logs[-1]
        assert "pool=" in err_logs[-1]
        assert "secret-pass" not in err_logs[-1]
        assert "neon.internal" not in err_logs[-1]
    finally:
        app.dependency_overrides.clear()

    # Verify /health/db happy path returns latency_ms
    iso_engine, session_factory = await _make_isolated_session_factory()

    async def _ok_db():
        async with session_factory() as s:
            yield s

    app.dependency_overrides[get_db] = _ok_db
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://localhost") as client:
            ok_res = await client.get("/health/db")
        assert ok_res.status_code == 200
        ok_body = ok_res.json()
        assert ok_body["database_status"] == "connected"
        assert ok_body["check"] == 1
        assert isinstance(ok_body["latency_ms"], float)
    finally:
        app.dependency_overrides.clear()
        await iso_engine.dispose()


@pytest.mark.asyncio
async def test_high_traffic_endpoints_query_counts_and_noload_serialization():
    """
    Verify targeted query-count bounds, empty-list noload serialization, SQL closed-status filtering,
    and stable signed avatar URLs across all 7 hotspot endpoints + /tasks/{id}/tickets.
    """
    iso_engine, session_factory = await _make_isolated_session_factory()
    org, owner, member, proj, owner_sid, member_sid = await _seed_org_and_users(session_factory)
    now = datetime.now(timezone.utc)

    # Set stable signed avatar URL on owner/member
    signed_member_avatar = generate_avatar_signed_url(member.id)

    async with session_factory() as db:
        owner_row = (await db.execute(select(User).where(User.id == owner.id))).scalar_one()
        member_row = (await db.execute(select(User).where(User.id == member.id))).scalar_one()
        owner_row.last_active_at = now
        member_row.last_active_at = now
        member_row.avatar_url = signed_member_avatar

        sla_pol = ProjectSLAPolicy(
            id="psla_perf_1",
            project_id=proj.id,
            organization_id=org.id,
            sla_config=json.dumps({"blocker": {"first_response_minutes": 15, "resolution_minutes": 60}}),
        )
        db.add(sla_pol)

        t1 = Task(
            id="task_perf_1",
            task_number="TSK-101",
            title="Primary perf task",
            status="in_progress",
            priority="high",
            project_id=proj.id,
            organization_id=org.id,
            assignee_id=member.id,
            reporter_id=owner.id,
            created_at=now - timedelta(hours=2),
            updated_at=now - timedelta(minutes=30),
        )
        t2 = Task(
            id="task_perf_2",
            task_number="TSK-102",
            title="Secondary perf task",
            status="todo",
            priority="medium",
            project_id=proj.id,
            organization_id=org.id,
            assignee_id=owner.id,
            reporter_id=owner.id,
            created_at=now - timedelta(hours=1),
            updated_at=now - timedelta(minutes=15),
        )
        db.add_all([t1, t2])
        await db.flush()

        db.add_all([
            TaskComment(id="tc_perf_1", task_id=t1.id, author_id=owner.id, body="First comment"),
            TaskComment(id="tc_perf_2", task_id=t1.id, author_id=member.id, body="Second comment"),
            TaskAttachment(
                id="ta_perf_1",
                task_id=t1.id,
                uploader_id=owner.id,
                filename="spec.pdf",
                file_size=128,
                mime_type="application/pdf",
                storage_key="tasks/task_perf_1/spec.pdf",
            ),
        ])

        tkt_open = Ticket(
            id="tkt_perf_open",
            ticket_number="TKT-501",
            title="Open urgent hotspot ticket",
            description="Investigate latency",
            severity="blocker",
            status="open",
            project_id=proj.id,
            task_id=t1.id,
            assignee_id=member.id,
            reporter_id=owner.id,
            assigned_by=owner.id,
            assigned_at=now - timedelta(hours=3),
            ack_status="accepted",
            ack_at=now - timedelta(hours=2, minutes=50),
            deadline=now - timedelta(minutes=10),
            response_deadline=now - timedelta(hours=2),
            first_response_at=now - timedelta(hours=2, minutes=45),
            created_at=now - timedelta(hours=3),
            updated_at=now - timedelta(minutes=10),
        )
        tkt_closed = Ticket(
            id="tkt_perf_closed",
            ticket_number="TKT-502",
            title="Resolved historical ticket",
            description="Already fixed",
            severity="major",
            status="resolved",
            project_id=proj.id,
            task_id=t1.id,
            assignee_id=member.id,
            reporter_id=owner.id,
            assigned_by=owner.id,
            assigned_at=now - timedelta(days=5),
            ack_status="accepted",
            ack_at=now - timedelta(days=5),
            resolved_at=now - timedelta(days=4),
            deadline=now - timedelta(days=4),
            created_at=now - timedelta(days=5),
            updated_at=now - timedelta(days=4),
        )
        db.add_all([tkt_open, tkt_closed])
        await db.flush()

        c_handoff = TicketComment(
            id="tcm_handoff_1",
            ticket_id=tkt_open.id,
            author_id=owner.id,
            content="Passing with trace attachment",
        )
        db.add(c_handoff)
        await db.flush()

        att_handoff = TicketAttachment(
            id="tatt_handoff_1",
            ticket_id=tkt_open.id,
            comment_id=c_handoff.id,
            uploader_id=owner.id,
            filename="trace.log",
            original_name="trace.log",
            file_url="/api/v1/tickets/tkt_perf_open/attachments/tatt_handoff_1/download",
            size_bytes=256,
            content_type="text/plain",
        )
        att_direct = TicketAttachment(
            id="tatt_direct_1",
            ticket_id=tkt_open.id,
            comment_id=None,
            uploader_id=member.id,
            filename="screen.png",
            original_name="screen.png",
            file_url="/api/v1/tickets/tkt_perf_open/attachments/tatt_direct_1/download",
            size_bytes=512,
            content_type="image/png",
        )
        handoff_row = TicketHandoff(
            id="th_perf_1",
            ticket_id=tkt_open.id,
            from_user_id=owner.id,
            to_user_id=member.id,
            message="Passing with trace attachment",
            status_before="open",
            status_after="open",
            kind="reassign",
        )
        act_open = TicketActivity(
            id="tact_perf_1",
            ticket_id=tkt_open.id,
            actor_id=owner.id,
            action="created",
            new_value="open",
        )
        act_closed = TicketActivity(
            id="tact_perf_2",
            ticket_id=tkt_closed.id,
            actor_id=member.id,
            action="status_changed",
            old_value="wip",
            new_value="resolved",
        )
        rca_row = RCARecord(
            id="rca_perf_1",
            ticket_id=tkt_open.id,
            organization_id=org.id,
            author_id=member.id,
            title="Gateway timeout RCA",
            severity="blocker",
            status="draft",
            five_whys='["Why 1"]',
            root_cause="Ingress pool saturation",
            immediate_mitigation="Restart ingress pod",
            preventative_actions='["Action 1"]',
        )
        db.add_all([att_handoff, att_direct, handoff_row, act_open, act_closed, rca_row])
        await db.commit()

    query_count = 0
    statements: list[str] = []

    @event.listens_for(iso_engine.sync_engine, "before_cursor_execute")
    def _count_sql(conn, cursor, statement, parameters, context, executemany):
        nonlocal query_count
        query_count += 1
        statements.append(statement or "")

    async def _override_get_db():
        async with session_factory() as session:
            try:
                yield session
                await session.commit()
            except Exception:
                await session.rollback()
                raise

    owner_cookies, _ = _auth_cookies_and_headers(owner, owner_sid, org.id)
    member_cookies, _ = _auth_cookies_and_headers(member, member_sid, org.id)
    app.dependency_overrides[get_db] = _override_get_db

    try:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://localhost",
            cookies=owner_cookies,
        ) as client:
            # 1. GET /tasks?page_size=100 (baseline 18)
            query_count = 0
            statements.clear()
            tasks_res = await client.get("/api/v1/tasks?page_size=100")
            assert tasks_res.status_code == 200, tasks_res.text
            tasks_body = tasks_res.json()
            assert tasks_body["total"] == 2
            t1_item = next(it for it in tasks_body["items"] if it["id"] == "task_perf_1")
            assert t1_item["comment_count"] == 2
            assert t1_item["attachment_count"] == 1
            assert t1_item["tickets_count"] == 2
            assert t1_item["open_tickets_count"] == 1
            print(f"[ISOLATED-QUERY-COUNT] GET /tasks?page_size=100 (owner) = {query_count}")
            assert query_count <= 9, f"Expected <=9 queries for GET /tasks (owner), got {query_count}: {statements}"

            # 2. GET /tasks/{task_id}/tickets (linked tickets list)
            query_count = 0
            statements.clear()
            lt_res = await client.get("/api/v1/tasks/task_perf_1/tickets")
            assert lt_res.status_code == 200, lt_res.text
            lt_body = lt_res.json()
            assert lt_body["total"] == 2
            for tk_item in lt_body["items"]:
                assert tk_item["comments"] == []
                assert tk_item["attachments"] == []
                assert tk_item["activities"] == []
                assert tk_item["handoffs"] == []
            print(f"[ISOLATED-QUERY-COUNT] GET /tasks/{{id}}/tickets = {query_count}")
            assert query_count <= 7, f"Expected <=7 queries for GET /tasks/{{id}}/tickets, got {query_count}: {statements}"

            # 3. GET /tickets/{id} (baseline 17)
            query_count = 0
            statements.clear()
            detail_res = await client.get("/api/v1/tickets/tkt_perf_open")
            assert detail_res.status_code == 200, detail_res.text
            detail_body = detail_res.json()
            assert len(detail_body["comments"]) == 1
            assert len(detail_body["attachments"]) == 2
            assert len(detail_body["handoffs"]) == 1
            assert len(detail_body["handoffs"][0]["attachments"]) == 1, "Handoff attachment must be correlated in GET /tickets/{id}"
            assert detail_body["rca_record"]["id"] == "rca_perf_1"
            print(f"[ISOLATED-QUERY-COUNT] GET /tickets/{{id}} (owner, full detail+RCA) = {query_count}")
            assert query_count <= 13, f"Expected <=13 queries for GET /tickets/{{id}}, got {query_count}: {statements}"

            # 4. GET /sla/alerts (baseline 7; resolved ticket filtered in SQL)
            query_count = 0
            statements.clear()
            alerts_res = await client.get("/api/v1/sla/alerts")
            assert alerts_res.status_code == 200, alerts_res.text
            alerts_body = alerts_res.json()
            assert all(a["ticket_id"] != "tkt_perf_closed" for a in alerts_body["alerts"])
            assert any("resolved" in s.lower() for s in statements), "Resolved/closed filter must execute in SQL"
            print(f"[ISOLATED-QUERY-COUNT] GET /sla/alerts (owner) = {query_count}")
            assert query_count <= 7, f"Expected <=7 queries for GET /sla/alerts, got {query_count}: {statements}"

            # 5. GET /dashboard/priority-tickets (baseline 12)
            query_count = 0
            statements.clear()
            prio_res = await client.get("/api/v1/dashboard/priority-tickets")
            assert prio_res.status_code == 200, prio_res.text
            prio_body = prio_res.json()
            assert len(prio_body) == 1
            assert prio_body[0]["id"] == "TKT-501"
            assert prio_body[0]["assignee_name"] == "Member Perf"
            assert prio_body[0]["assignee_avatar"] == signed_member_avatar
            print(f"[ISOLATED-QUERY-COUNT] GET /dashboard/priority-tickets (owner) = {query_count}")
            assert query_count <= 5, f"Expected <=5 queries for GET /dashboard/priority-tickets, got {query_count}: {statements}"

            # 6. GET /tickets (baseline 11; verify noload list fields serialize as [] not None)
            query_count = 0
            statements.clear()
            list_res = await client.get("/api/v1/tickets")
            assert list_res.status_code == 200, list_res.text
            list_body = list_res.json()
            assert len(list_body) == 2
            for tk_row in list_body:
                assert tk_row["comments"] == []
                assert tk_row["attachments"] == []
                assert tk_row["activities"] == []
                assert tk_row["handoffs"] == []
                assert tk_row["project"]["id"] == proj.id
            print(f"[ISOLATED-QUERY-COUNT] GET /tickets (owner) = {query_count}")
            assert query_count <= 6, f"Expected <=6 queries for GET /tickets, got {query_count}: {statements}"

            # 7. GET /tickets/{id}/handoffs (baseline 10)
            query_count = 0
            statements.clear()
            ho_res = await client.get("/api/v1/tickets/tkt_perf_open/handoffs")
            assert ho_res.status_code == 200, ho_res.text
            ho_body = ho_res.json()
            assert len(ho_body) == 1
            assert len(ho_body[0]["attachments"]) == 1
            print(f"[ISOLATED-QUERY-COUNT] GET /tickets/{{id}}/handoffs = {query_count}")
            assert query_count <= 7, f"Expected <=7 queries for GET /tickets/{{id}}/handoffs, got {query_count}: {statements}"

            # 8. GET /tickets/{id}/attachments (baseline 9)
            query_count = 0
            statements.clear()
            att_res = await client.get("/api/v1/tickets/tkt_perf_open/attachments")
            assert att_res.status_code == 200, att_res.text
            att_body = att_res.json()
            assert len(att_body) == 2
            print(f"[ISOLATED-QUERY-COUNT] GET /tickets/{{id}}/attachments = {query_count}")
            assert query_count <= 6, f"Expected <=6 queries for GET /tickets/{{id}}/attachments, got {query_count}: {statements}"

        # Also test non-owner governance query deduplication on GET /tickets/{id}
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://localhost",
            cookies=member_cookies,
        ) as member_client:
            query_count = 0
            statements.clear()
            m_detail = await member_client.get("/api/v1/tickets/tkt_perf_open")
            assert m_detail.status_code == 200
            pm_queries = [s for s in statements if "project_members" in s.lower()]
            assert len(pm_queries) <= 2, f"Expected <=2 project_members queries (accessible_project + 1 gov check), got {len(pm_queries)}"

        # 9. Verify refresh_avatar_url preserves valid URL across calls until near expiry
        assert refresh_avatar_url(signed_member_avatar) == signed_member_avatar
    finally:
        app.dependency_overrides.clear()
        await iso_engine.dispose()
