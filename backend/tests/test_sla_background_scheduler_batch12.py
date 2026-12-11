"""
Isolated Backend Tests: Batch 12 Automatic SLA Background Processing.

Uses isolated SQLite databases (in-memory or pytest `tmp_path`) and mock PG lock
connection checks where needed; never reads/writes shared Neon PostgreSQL.
"""
from __future__ import annotations

import asyncio
import json
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.config import settings
from backend.app.core.security import get_password_hash
from backend.app.database import Base
from backend.app.models import (
    Membership,
    Notification,
    Organization,
    Project,
    ProjectMember,
    Ticket,
    TicketSLAAlertEvent,
    User,
    WorkspaceSetting,
)
from backend.app.services.sla_alerts import evaluate_and_dispatch_sla_alerts, run_bounded_sla_evaluation
from backend.app.services.sla_scheduler import (
    SLA_MONITOR_ADVISORY_LOCK_KEY,
    SLABackgroundScheduler,
    is_transaction_pooled_url,
)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc).replace(microsecond=0)


async def _create_isolated_db(db_url: str = "sqlite+aiosqlite:///:memory:"):
    kwargs = {"echo": False}
    if ":memory:" in db_url:
        kwargs["poolclass"] = StaticPool
        kwargs["connect_args"] = {"check_same_thread": False}
    else:
        kwargs["connect_args"] = {"timeout": 15}
    engine = create_async_engine(db_url, **kwargs)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)
    return engine, session_factory


@pytest.mark.anyio
async def test_scheduler_periodic_monitoring_idempotency_restart_preferences_and_security():
    """
    Verify:
    - Periodic background scheduler runs automatically without frontend/API requests
    - Emits warning, urgent, response breach, and resolution breach notifications accurately
    - Respects pause-on-hold, resolved/closed state, business-hours/holidays, and user/org prefs
    - Never alerts suspended/revoked/pending users (authoritative Membership)
    - Enforces restricted-project notification isolation
    - Prevents duplicates across repeated ticks and simulated restarts via TicketSLAAlertEvent
    - Resumes alerts cleanly when sla_cycle_version advances
    """
    engine, session_factory = await _create_isolated_db()
    try:
        # Monday 2026-06-15 12:00 UTC
        now = datetime(2026, 6, 15, 12, 0, tzinfo=timezone.utc)
        pw_hash = get_password_hash("StrongPass123!")

        async with session_factory() as db:
            org1 = Organization(id="org12_1", name="Org Twelve", slug="org-twelve")
            org2 = Organization(id="org12_2", name="Org Two", slug="org-two")
            db.add_all([org1, org2])
            await db.flush()

            u_owner = User(
                id="u12_owner",
                email="owner12@corp.io",
                hashed_password=pw_hash,
                full_name="Owner 12",
                role="owner",
                organization_id="org12_1",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
            )
            u_member = User(
                id="u12_member",
                email="member12@corp.io",
                hashed_password=pw_hash,
                full_name="Member 12",
                role="member",
                organization_id="org12_1",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
            )
            u_muted_breach = User(
                id="u12_muted",
                email="muted12@corp.io",
                hashed_password=pw_hash,
                full_name="Muted Member",
                role="member",
                organization_id="org12_1",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                notification_preferences=json.dumps({"sla_breached": False}),
            )
            u_suspended = User(
                id="u12_susp",
                email="susp12@corp.io",
                hashed_password=pw_hash,
                full_name="Suspended Lead",
                role="admin",
                organization_id="org12_1",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
            )
            u_org2 = User(
                id="u12_org2",
                email="org2_12@corp.io",
                hashed_password=pw_hash,
                full_name="Org2 Owner",
                role="owner",
                organization_id="org12_2",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
            )
            db.add_all([u_owner, u_member, u_muted_breach, u_suspended, u_org2])
            await db.flush()

            db.add_all([
                Membership(user_id="u12_owner", organization_id="org12_1", role="owner", status="active"),
                Membership(user_id="u12_member", organization_id="org12_1", role="member", status="active"),
                Membership(user_id="u12_muted", organization_id="org12_1", role="member", status="active"),
                Membership(user_id="u12_susp", organization_id="org12_1", role="admin", status="suspended"),
                Membership(user_id="u12_org2", organization_id="org12_2", role="owner", status="active"),
            ])

            p_open = Project(
                id="p12_open",
                name="Open 12",
                key="OPN",
                organization_id="org12_1",
                lead_id="u12_owner",
                visibility="organization",
            )
            p_rest = Project(
                id="p12_rest",
                name="Restricted 12",
                key="RST",
                organization_id="org12_1",
                lead_id="u12_owner",
                visibility="restricted",
            )
            p_org2 = Project(
                id="p12_org2",
                name="Org2 Project",
                key="OG2",
                organization_id="org12_2",
                lead_id="u12_org2",
                visibility="organization",
            )
            db.add_all([p_open, p_rest, p_org2])
            await db.flush()

            # Member is NOT on p12_rest; Suspended user is on p12_rest as a stale project member (still blocked by suspended org membership!)
            db.add_all([
                ProjectMember(project_id="p12_rest", user_id="u12_owner", role="owner"),
                ProjectMember(project_id="p12_rest", user_id="u12_susp", role="developer"),
            ])

            ws1 = WorkspaceSetting(
                organization_id="org12_1",
                working_schedule="24x7 Continuous Tier-1 Operations",
                timezone="UTC",
                pause_on_hold=True,
                sla_config=json.dumps({
                    "configured": True,
                    "timezone": "UTC",
                    "working_schedule": "24x7 Continuous Tier-1 Operations",
                    "pause_on_hold": True,
                    "thresholds": {"warning_consumed_pct": 75, "urgent_consumed_pct": 90},
                    "targets": {
                        "blocker": {"response_value": 15, "response_unit": "Minutes", "resolution_value": 240, "resolution_unit": "Minutes"},
                        "critical": {"response_value": 30, "response_unit": "Minutes", "resolution_value": 480, "resolution_unit": "Minutes"},
                    },
                }),
                notification_config=json.dumps({
                    "sla_approaching": {"in_app": True},
                    "sla_breached": {"in_app": True},
                }),
            )
            # Org 2 uses business hours (08:00-18:00 America/New_York) with holiday on 2026-06-15 -> NOT breached yet
            ws2 = WorkspaceSetting(
                organization_id="org12_2",
                working_schedule="Standard Business Hours (08:00 - 18:00, Mon - Fri)",
                timezone="America/New_York",
                pause_on_hold=True,
                sla_config=json.dumps({
                    "configured": True,
                    "timezone": "America/New_York",
                    "working_schedule": "Standard Business Hours (08:00 - 18:00, Mon - Fri)",
                    "holidays": ["2026-06-15"],
                    "pause_on_hold": True,
                    "thresholds": {"warning_consumed_pct": 75, "urgent_consumed_pct": 90},
                    "targets": {
                        "blocker": {"response_value": 60, "response_unit": "Minutes", "resolution_value": 480, "resolution_unit": "Minutes"},
                    },
                }),
                notification_config=json.dumps({
                    "sla_approaching": {"in_app": True},
                    "sla_breached": {"in_app": True},
                }),
            )
            db.add_all([ws1, ws2])

            # Ticket 1: Warning on resolution (80% elapsed)
            t_warn = Ticket(
                id="t12_warn",
                ticket_number="OPN-1",
                title="Warning Ticket",
                severity="blocker",
                status="wip",
                project_id="p12_open",
                assignee_id="u12_member",
                reporter_id="u12_owner",
                created_at=now - timedelta(minutes=192),
                deadline=now + timedelta(minutes=48),
                first_response_at=now - timedelta(minutes=185),
                sla_cycle_version=1,
            )
            # Ticket 2: Urgent on resolution (95% elapsed)
            t_urgent = Ticket(
                id="t12_urgent",
                ticket_number="OPN-2",
                title="Urgent Ticket",
                severity="blocker",
                status="wip",
                project_id="p12_open",
                assignee_id="u12_member",
                reporter_id="u12_owner",
                created_at=now - timedelta(minutes=228),
                deadline=now + timedelta(minutes=12),
                first_response_at=now - timedelta(minutes=220),
                sla_cycle_version=1,
            )
            # Ticket 3: Response AND Resolution breached; assignee u12_muted opted out of sla_breached!
            t_breach = Ticket(
                id="t12_breach",
                ticket_number="OPN-3",
                title="Breached Ticket",
                severity="blocker",
                status="open",
                project_id="p12_open",
                assignee_id="u12_muted",
                reporter_id="u12_owner",
                created_at=now - timedelta(hours=5),
                deadline=now - timedelta(minutes=30),
                response_deadline=now - timedelta(hours=4, minutes=45),
                first_response_at=None,
                sla_cycle_version=1,
            )
            # Ticket 4: Paused on hold -> must NOT emit resolution warning/breach
            t_paused = Ticket(
                id="t12_paused",
                ticket_number="OPN-4",
                title="Paused On Hold",
                severity="blocker",
                status="on_hold",
                project_id="p12_open",
                assignee_id="u12_member",
                reporter_id="u12_owner",
                created_at=now - timedelta(hours=5),
                deadline=now - timedelta(minutes=10),
                paused_at=now - timedelta(hours=4),
                first_response_at=now - timedelta(hours=4, minutes=55),
                sla_cycle_version=1,
            )
            # Ticket 5: Resolved -> must NEVER emit alerts
            t_closed = Ticket(
                id="t12_closed",
                ticket_number="OPN-5",
                title="Resolved Ticket",
                severity="blocker",
                status="resolved",
                project_id="p12_open",
                assignee_id="u12_member",
                reporter_id="u12_owner",
                created_at=now - timedelta(hours=6),
                deadline=now - timedelta(hours=1),
                resolved_at=now - timedelta(hours=2),
                first_response_at=now - timedelta(hours=5, minutes=55),
                sla_cycle_version=1,
            )
            # Ticket 6: Restricted project breach assigned to suspended admin -> u12_susp MUST NOT get alert; u12_owner gets it; u12_member does NOT
            t_restricted = Ticket(
                id="t12_rest",
                ticket_number="RST-1",
                title="Restricted Breach",
                severity="blocker",
                status="wip",
                project_id="p12_rest",
                assignee_id="u12_susp",
                reporter_id="u12_owner",
                created_at=now - timedelta(hours=5),
                deadline=now - timedelta(minutes=15),
                first_response_at=now - timedelta(hours=4, minutes=55),
                sla_cycle_version=1,
            )
            # Ticket 7: Org2 holiday (0 elapsed working seconds despite 2 hours since created) -> safe!
            t_holiday = Ticket(
                id="t12_hol",
                ticket_number="OG2-1",
                title="Holiday Protected",
                severity="blocker",
                status="open",
                project_id="p12_org2",
                assignee_id="u12_org2",
                reporter_id="u12_org2",
                created_at=now - timedelta(hours=2),
                deadline=now + timedelta(hours=6),
                response_deadline=now + timedelta(hours=4),
                first_response_at=None,
                sla_cycle_version=1,
            )
            db.add_all([t_warn, t_urgent, t_breach, t_paused, t_closed, t_restricted, t_holiday])
            await db.commit()

        # Run periodic background scheduler automatically across multiple ticks
        scheduler = SLABackgroundScheduler(
            session_factory=session_factory,
            db_engine=engine,
            interval_seconds=0.05,
            initial_delay_seconds=0.0,
            batch_size=100,
            max_batches=10,
            use_advisory_lock=False,
            now_provider=lambda: now,
        )
        # First verify periodic loop executes multiple ticks cleanly via start()/stop()
        scheduler.start()
        deadline_wait = asyncio.get_running_loop().time() + 2.0
        while scheduler.runs_completed < 2 and asyncio.get_running_loop().time() < deadline_wait:
            await asyncio.sleep(0.03)
        await scheduler.stop()

        assert scheduler.runs_completed >= 2
        assert scheduler.is_running is False
        assert scheduler.last_error is None

        # Verify persisted events & notifications
        async with session_factory() as db:
            evs = (await db.execute(select(TicketSLAAlertEvent))).scalars().all()
            ev_keys = {(e.ticket_id, e.sla_cycle_version, e.milestone, e.alert_level) for e in evs}
            assert ("t12_warn", 1, "resolution", "warning") in ev_keys
            assert ("t12_urgent", 1, "resolution", "urgent") in ev_keys
            assert ("t12_breach", 1, "response", "breach") in ev_keys
            assert ("t12_breach", 1, "resolution", "breach") in ev_keys
            assert ("t12_rest", 1, "resolution", "breach") in ev_keys
            assert all(e.ticket_id not in ("t12_paused", "t12_closed", "t12_hol") for e in evs)

            notifs = (await db.execute(select(Notification))).scalars().all()
            notif_count_initial = len(notifs)
            assert notif_count_initial > 0
            # Muted user opted out of sla_breached -> zero breach notifications
            assert all(n.user_id != "u12_muted" for n in notifs if n.target_id == "t12_breach")
            # Suspended user MUST NOT receive notifications even though assigned + ProjectMember
            assert all(n.user_id != "u12_susp" for n in notifs)
            # Restricted project notifications go strictly to authorized owner, not member
            rest_users = {n.user_id for n in notifs if n.target_id == "t12_rest"}
            assert rest_users == {"u12_owner"}

        # Simulate application restart with a fresh scheduler instance -> 0 duplicate notifications
        restarted_scheduler = SLABackgroundScheduler(
            session_factory=session_factory,
            db_engine=engine,
            interval_seconds=60.0,
            initial_delay_seconds=0.0,
            use_advisory_lock=False,
        )
        res_restart = await restarted_scheduler.run_once(now=now)
        assert res_restart["warnings_sent"] == 0
        assert res_restart["urgent_sent"] == 0
        assert res_restart["breaches_sent"] == 0

        async with session_factory() as db:
            notifs_after = (await db.execute(select(Notification))).scalars().all()
            assert len(notifs_after) == notif_count_initial

            # Simulate new SLA cycle (e.g., reopened ticket increments sla_cycle_version = 2)
            t_reopened = (await db.execute(select(Ticket).where(Ticket.id == "t12_breach"))).scalar_one()
            t_reopened.sla_cycle_version = 2
            await db.commit()

        res_cycle2 = await restarted_scheduler.run_once(now=now)
        assert res_cycle2["breaches_sent"] >= 1
        res_cycle2_dup = await restarted_scheduler.run_once(now=now)
        assert res_cycle2_dup["breaches_sent"] == 0
    finally:
        await engine.dispose()


@pytest.mark.anyio
async def test_bounded_cursor_continuation_error_recovery_and_advisory_lock_coordination(tmp_path):
    """
    Verify:
    - Truncated bounded evaluation continues across ticks via `_pending_cursors` cleanly
    - Multi-worker PG advisory lock skips secondary workers when locked & always unlocks in `finally`
    - Concurrent dual workers against shared DB produce 0 duplicate alerts
    - Transient evaluation failure recovers cleanly on next sweep without killing scheduler loop
    """
    db_file = tmp_path / "batch12_multiworker.db"
    db_url = f"sqlite+aiosqlite:///{db_file.as_posix()}"
    engine, session_factory = await _create_isolated_db(db_url)
    try:
        now = datetime(2026, 6, 15, 12, 0, tzinfo=timezone.utc)
        pw_hash = get_password_hash("StrongPass123!")

        async with session_factory() as db:
            o1 = Organization(id="mw_org1", name="MW Org 1", slug="mw-org-1")
            o2 = Organization(id="mw_org2", name="MW Org 2", slug="mw-org-2")
            u1 = User(id="mw_u1", email="mw1@corp.io", hashed_password=pw_hash, full_name="MW1", role="owner", organization_id="mw_org1", is_active=True)
            u2 = User(id="mw_u2", email="mw2@corp.io", hashed_password=pw_hash, full_name="MW2", role="owner", organization_id="mw_org2", is_active=True)
            db.add_all([o1, o2, u1, u2])
            await db.flush()
            db.add_all([
                Membership(user_id="mw_u1", organization_id="mw_org1", role="owner", status="active"),
                Membership(user_id="mw_u2", organization_id="mw_org2", role="owner", status="active"),
            ])
            p1 = Project(id="mw_p1", name="MW P1", key="MW1", organization_id="mw_org1", lead_id="mw_u1")
            p2 = Project(id="mw_p2", name="MW P2", key="MW2", organization_id="mw_org2", lead_id="mw_u2")
            db.add_all([p1, p2])
            await db.flush()

            # 4 breached tickets (2 per org) with distinct created_at for deterministic cursor pagination
            for idx in range(4):
                is_org1 = idx < 2
                db.add(
                    Ticket(
                        id=f"mw_t_{idx}",
                        ticket_number=f"MW-{idx}",
                        title=f"Breach {idx}",
                        severity="blocker",
                        status="wip",
                        project_id="mw_p1" if is_org1 else "mw_p2",
                        assignee_id="mw_u1" if is_org1 else "mw_u2",
                        reporter_id="mw_u1" if is_org1 else "mw_u2",
                        created_at=now - timedelta(hours=10 - idx),
                        deadline=now - timedelta(minutes=10),
                        first_response_at=now - timedelta(hours=9 - idx),
                        sla_cycle_version=1,
                    )
                )
            await db.commit()

        # 1. Dual concurrent schedulers racing on shared DB produce exactly 1 alert event per ticket
        worker_a = SLABackgroundScheduler(
            session_factory=session_factory,
            db_engine=engine,
            batch_size=10,
            max_batches=10,
            use_advisory_lock=False,
        )
        worker_b = SLABackgroundScheduler(
            session_factory=session_factory,
            db_engine=engine,
            batch_size=10,
            max_batches=10,
            use_advisory_lock=False,
        )
        res_a, res_b = await asyncio.gather(worker_a.run_once(now=now), worker_b.run_once(now=now))
        assert res_a["breaches_sent"] + res_b["breaches_sent"] == 4
        async with session_factory() as db:
            ev_count = len((await db.execute(select(TicketSLAAlertEvent))).scalars().all())
            notif_count = len((await db.execute(select(Notification))).scalars().all())
            assert ev_count == 4
            assert notif_count == 4

        # 2. PostgreSQL advisory lock guard skips secondary workers & unlocks on completion/error
        sql_calls = []

        class _FakeLockConn:
            def __init__(self, acquire_result: bool):
                self._acq = acquire_result
                self.closed = False

            async def execution_options(self, **kwargs):
                return self

            async def execute(self, stmt, params=None):
                sql_calls.append((str(stmt), params))
                if "pg_try_advisory_lock" in str(stmt):
                    return SimpleNamespace(scalar=lambda: self._acq)
                return SimpleNamespace(scalar=lambda: True)

            async def close(self):
                self.closed = True

        class _FakePGEngine:
            dialect = SimpleNamespace(name="postgresql")

            def __init__(self, acquire_result: bool):
                self.acquire_result = acquire_result

            async def connect(self):
                return _FakeLockConn(self.acquire_result)

        pg_locked_worker = SLABackgroundScheduler(
            session_factory=session_factory,
            db_engine=_FakePGEngine(False),
            use_advisory_lock=True,
        )
        skip_res = await pg_locked_worker.run_once(now=now)
        assert skip_res["skipped_locked"] is True
        assert skip_res["tickets_scanned"] == 0
        assert any(p and p.get("lock_key") == SLA_MONITOR_ADVISORY_LOCK_KEY for _, p in sql_calls)

        sql_calls.clear()
        pg_leader_worker = SLABackgroundScheduler(
            session_factory=session_factory,
            db_engine=_FakePGEngine(True),
            use_advisory_lock=True,
        )
        lead_res = await pg_leader_worker.run_once(now=now)
        assert lead_res["skipped_locked"] is False
        assert any("pg_try_advisory_lock" in s for s, _ in sql_calls)
        assert any("pg_advisory_unlock" in s for s, _ in sql_calls)

        # 3. Error recovery: transient failure records consecutive_errors then recovers cleanly on next run
        class _BrokenSessionCtx:
            async def __aenter__(self):
                raise RuntimeError("Transient Neon disconnect")

            async def __aexit__(self, exc_type, exc, tb):
                return False

        def _broken_factory():
            return _BrokenSessionCtx()

        broken_sched = SLABackgroundScheduler(
            session_factory=_broken_factory,
            db_engine=engine,
            interval_seconds=0.05,
            initial_delay_seconds=0.0,
            use_advisory_lock=False,
        )
        err_res = await broken_sched.run_once(now=now)
        assert err_res["errors"] == 1
        assert broken_sched.consecutive_errors == 1
        assert "Transient Neon disconnect" in (broken_sched.last_error or "")

        broken_sched.session_factory = session_factory
        ok_after_err = await broken_sched.run_once(now=now)
        assert ok_after_err["errors"] == 0
        assert broken_sched.consecutive_errors == 0
        assert broken_sched.last_error is None

        # 4. Cursor continuation across truncated sweeps (batch_size=1, max_batches=1 -> budget=1)
        async with session_factory() as db:
            await db.execute(TicketSLAAlertEvent.__table__.delete())
            await db.execute(Notification.__table__.delete())
            await db.commit()

        paged_sched = SLABackgroundScheduler(
            session_factory=session_factory,
            db_engine=engine,
            batch_size=1,
            max_batches=1,
            use_advisory_lock=False,
        )
        s1 = await paged_sched.run_once(now=now)
        assert s1["truncated"] is True
        assert s1["tickets_scanned"] == 1
        assert paged_sched._pending_cursors is not None

        # Drain remaining truncated slices
        total_scanned = s1["tickets_scanned"]
        for _ in range(5):
            nxt = await paged_sched.run_once(now=now)
            total_scanned += nxt["tickets_scanned"]
            if not nxt["truncated"]:
                break
        assert paged_sched._pending_cursors is None
        assert total_scanned >= 4
        async with session_factory() as db:
            final_evs = (await db.execute(select(TicketSLAAlertEvent))).scalars().all()
            assert len(final_evs) == 4
    finally:
        await engine.dispose()


@pytest.mark.anyio
async def test_fastapi_lifespan_starts_and_stops_scheduler_cleanly(monkeypatch):
    """Verify FastAPI lifespan starts scheduler when enabled (non-test env) and stops it before engine disposal."""
    from backend.app import main as main_mod

    calls = []

    class _DummyScheduler:
        def configure_from_settings(self):
            calls.append("configure")

        def start(self):
            calls.append("start")

        async def stop(self):
            calls.append("stop")

    class _DummyEngine:
        async def dispose(self):
            calls.append("dispose")

    monkeypatch.setattr(main_mod, "sla_scheduler", _DummyScheduler())
    monkeypatch.setattr(main_mod, "engine", _DummyEngine())
    monkeypatch.setattr(settings, "SLA_BACKGROUND_MONITOR_ENABLED", True)
    monkeypatch.setattr(settings, "ENVIRONMENT", "production")

    async with main_mod.lifespan(main_mod.app):
        assert calls == ["configure", "start"]

    assert calls == ["configure", "start", "stop", "dispose"]

    # Disabled by default in Settings -> lifespan must NOT auto-start scheduler even in production
    calls.clear()
    monkeypatch.setattr(settings, "SLA_BACKGROUND_MONITOR_ENABLED", False)
    async with main_mod.lifespan(main_mod.app):
        assert calls == ["configure"]
    assert calls == ["configure", "stop", "dispose"]


@pytest.mark.anyio
async def test_neon_pooling_safety_default_disabled_cancellation_and_lock_release(monkeypatch):
    """
    Verify Batch 12 safety corrections:
    - SLA_BACKGROUND_MONITOR_ENABLED defaults to False
    - Transaction-pooled Neon/PgBouncer URLs skip session advisory locks safely
    - Direct unpooled PG URLs use a dedicated NullPool lock engine and dispose it on stop()
    - Cancellation during an in-flight sweep unlocks/invalidates lock connection, rolls back DB session, and stops cleanly
    """
    from backend.app.core.config import Settings
    from backend.app.services import sla_scheduler as sched_mod

    assert Settings.model_fields["SLA_BACKGROUND_MONITOR_ENABLED"].default is False

    # Pooler detection checks
    assert is_transaction_pooled_url("postgresql+asyncpg://u:p@ep-abc-pooler.ap-southeast-1.aws.neon.tech/neondb?ssl=require") is True
    assert is_transaction_pooled_url("postgresql+asyncpg://u:p@pooler.db.internal/app") is True
    assert is_transaction_pooled_url("postgresql+asyncpg://u:p@db.internal/app?pgbouncer=true") is True
    assert is_transaction_pooled_url("postgresql+asyncpg://u:p@db.internal/app?pool_mode=transaction") is True
    assert is_transaction_pooled_url("postgresql+asyncpg://u:p@ep-abc.ap-southeast-1.aws.neon.tech/neondb?ssl=require") is False

    engine, session_factory = await _create_isolated_db()
    try:
        # 1. Pooled engine never executes pg_try_advisory_lock
        pooled_calls = []

        class _PooledEngine:
            dialect = SimpleNamespace(name="postgresql")
            url = "postgresql+asyncpg://u:p@ep-abc-pooler.ap-southeast-1.aws.neon.tech/neondb"

            async def connect(self):
                pooled_calls.append("connect")
                raise AssertionError("Must not open advisory lock connection on transaction-pooled URL")

        pooled_sched = SLABackgroundScheduler(
            session_factory=session_factory,
            db_engine=_PooledEngine(),
            use_advisory_lock=True,
            lock_database_url="",
        )
        res_pooled = await pooled_sched.run_once(now=datetime(2026, 6, 15, 12, 0, tzinfo=timezone.utc))
        assert res_pooled["skipped_locked"] is False
        assert pooled_calls == []

        # 2. Direct unpooled URL creates a dedicated NullPool engine and disposes on stop()
        direct_url = "postgresql+asyncpg://u:p@ep-direct.ap-southeast-1.aws.neon.tech/neondb"
        disposed = {"count": 0}

        class _FakeDirectConn:
            def __init__(self, state):
                self.state = state

            async def execution_options(self, **kwargs):
                return self

            async def execute(self, stmt, params=None):
                self.state["sql"].append(str(stmt))
                if "pg_try_advisory_lock" in str(stmt):
                    return SimpleNamespace(scalar=lambda: True)
                if "pg_advisory_unlock" in str(stmt):
                    if self.state.get("hang_unlock"):
                        await asyncio.sleep(5.0)
                    self.state["unlocked"] = True
                return SimpleNamespace(scalar=lambda: True)

            async def invalidate(self):
                self.state["invalidated"] = True

            async def close(self):
                self.state["closed"] = True

        conn_state = {"sql": [], "unlocked": False, "invalidated": False, "closed": False, "hang_unlock": False}

        class _FakeDirectEngine:
            dialect = SimpleNamespace(name="postgresql")
            url = direct_url

            async def connect(self):
                return _FakeDirectConn(conn_state)

            async def dispose(self):
                disposed["count"] += 1

        monkeypatch.setattr(sched_mod, "create_async_engine", lambda url, **kw: _FakeDirectEngine())

        direct_sched = SLABackgroundScheduler(
            session_factory=session_factory,
            db_engine=engine,
            use_advisory_lock=True,
            lock_database_url=direct_url,
            lock_timeout_seconds=0.1,
        )
        res_direct = await direct_sched.run_once(now=datetime(2026, 6, 15, 12, 0, tzinfo=timezone.utc))
        assert res_direct["skipped_locked"] is False
        assert conn_state["unlocked"] is True
        assert conn_state["closed"] is True
        await direct_sched.stop()
        assert disposed["count"] == 1

        # 3. Cancellation while sweep is blocked invalidates/closes lock conn if unlock stalls and rolls back DB session
        conn_state_cancel = {"sql": [], "unlocked": False, "invalidated": False, "closed": False, "hang_unlock": True}
        cancel_events = {"rolled_back": False, "sweep_started": asyncio.Event()}

        class _SlowSession:
            async def execute(self, *args, **kwargs):
                cancel_events["sweep_started"].set()
                await asyncio.sleep(5.0)

            async def rollback(self):
                cancel_events["rolled_back"] = True

        class _SlowSessionCtx:
            async def __aenter__(self):
                return _SlowSession()

            async def __aexit__(self, exc_type, exc, tb):
                return False

        class _CancelDirectEngine:
            dialect = SimpleNamespace(name="postgresql")
            url = direct_url

            async def connect(self):
                return _FakeDirectConn(conn_state_cancel)

            async def dispose(self):
                disposed["count"] += 1

        monkeypatch.setattr(sched_mod, "create_async_engine", lambda url, **kw: _CancelDirectEngine())

        cancel_sched = SLABackgroundScheduler(
            session_factory=lambda: _SlowSessionCtx(),
            db_engine=engine,
            interval_seconds=60.0,
            initial_delay_seconds=0.0,
            use_advisory_lock=True,
            lock_database_url=direct_url,
            lock_timeout_seconds=0.1,
        )
        cancel_sched.start()
        await asyncio.wait_for(cancel_events["sweep_started"].wait(), timeout=1.0)
        await cancel_sched.stop(timeout=0.05)

        assert cancel_sched.is_running is False
        assert cancel_events["rolled_back"] is True
        assert conn_state_cancel["invalidated"] is True
        assert conn_state_cancel["closed"] is True
    finally:
        await engine.dispose()
