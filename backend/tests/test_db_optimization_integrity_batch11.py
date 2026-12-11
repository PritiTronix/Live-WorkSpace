"""
Isolated Backend Tests: Batch 11 Database Optimization, Case-Insensitive Email Uniqueness,
Missing Indexes, Query Efficiency, Integrity Constraints, and Concurrency Guards.

Uses an in-memory SQLite database (sqlite+aiosqlite:///:memory:) and sync SQLite
connections for migration 028 upgrade/downgrade verification.
Never connects to or writes against the shared Neon PostgreSQL database.
"""
import importlib.util
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from alembic.operations import Operations
from alembic.runtime.migration import MigrationContext
from sqlalchemy import create_engine, event, inspect as sa_inspect, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.security import create_access_token, get_password_hash
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import (
    AuthSession,
    Discussion,
    DiscussionComment,
    Membership,
    Notification,
    Organization,
    OrganizationJoinCode,
    Project,
    ProjectMember,
    RCARecord,
    Task,
    Ticket,
    TicketComment,
    TicketHandoff,
    User,
)
from backend.app.routes import organizations as organizations_route
from backend.app.routes import projects as projects_route
from backend.app.routes import rca as rca_route
from backend.app.routes import tasks as tasks_route
from backend.app.utils.db_errors import is_unique_constraint_violation


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def b11_env():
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
    pw_hash = get_password_hash("StrongPass123!")

    async with session_factory() as db:
        org = Organization(id="org_11", name="Batch 11 Org", slug="batch-11-org", created_at=now, updated_at=now)
        db.add(org)
        await db.flush()

        u_owner = User(
            id="u11_owner",
            email="Owner11@Corp.IO",
            hashed_password=pw_hash,
            full_name="Owner Eleven",
            role="owner",
            is_active=True,
            email_verified=True,
            onboarding_completed=True,
            organization_id="org_11",
            created_at=now,
        )
        u_member = User(
            id="u11_member",
            email="member11@corp.io",
            hashed_password=pw_hash,
            full_name="Member Eleven",
            role="member",
            is_active=True,
            email_verified=True,
            onboarding_completed=True,
            organization_id="org_11",
            created_at=now,
        )
        u_outsider = User(
            id="u11_outsider",
            email="outsider11@corp.io",
            hashed_password=pw_hash,
            full_name="Outsider Eleven",
            role="member",
            is_active=True,
            email_verified=True,
            onboarding_completed=False,
            organization_id=None,
            created_at=now,
        )
        db.add_all([u_owner, u_member, u_outsider])
        await db.flush()

        db.add_all([
            Membership(id="mem11_o", user_id="u11_owner", organization_id="org_11", role="owner", status="active", joined_at=now),
            Membership(id="mem11_m", user_id="u11_member", organization_id="org_11", role="member", status="active", joined_at=now),
            AuthSession(id="sess_11_o", user_id="u11_owner", created_at=now, last_used_at=now, expires_at=now + timedelta(days=1)),
            AuthSession(id="sess_11_m", user_id="u11_member", created_at=now, last_used_at=now, expires_at=now + timedelta(days=1)),
            AuthSession(id="sess_11_x", user_id="u11_outsider", created_at=now, last_used_at=now, expires_at=now + timedelta(days=1)),
        ])

        p_open = Project(
            id="proj11_open",
            name="Open Alpha",
            key="OPA",
            organization_id="org_11",
            lead_id="u11_owner",
            visibility="organization",
            created_at=now,
            updated_at=now,
        )
        p_rest = Project(
            id="proj11_rest",
            name="Restricted Beta",
            key="RSB",
            organization_id="org_11",
            lead_id="u11_owner",
            visibility="restricted",
            created_at=now,
            updated_at=now,
        )
        db.add_all([p_open, p_rest])
        await db.flush()

        db.add(
            ProjectMember(
                id="pm11_o",
                project_id="proj11_open",
                user_id="u11_owner",
                role="owner",
                created_at=now,
            )
        )

        # Tasks & Tickets across projects
        db.add_all([
            Task(id="tsk11_1", task_number="OPA-101", title="Done Task", status="done", priority="high", project_id="proj11_open", assignee_id="u11_member", organization_id="org_11", due_date=now, created_at=now, updated_at=now),
            Task(id="tsk11_2", task_number="OPA-102", title="WIP Task", status="in_progress", priority="medium", project_id="proj11_open", assignee_id="u11_member", organization_id="org_11", created_at=now, updated_at=now),
            Task(id="tsk11_3", task_number="RSB-101", title="Restricted Task", status="todo", priority="low", project_id="proj11_rest", assignee_id="u11_owner", organization_id="org_11", created_at=now, updated_at=now),
        ])

        tkt1 = Ticket(
            id="tkt11_1",
            ticket_number="TKT-1001",
            title="Blocker Open",
            severity="blocker",
            status="open",
            project_id="proj11_open",
            reporter_id="u11_owner",
            assignee_id="u11_member",
            ack_status="accepted",
            deadline=now - timedelta(hours=2),
            created_at=now,
            updated_at=now,
        )
        tkt2 = Ticket(
            id="tkt11_2",
            ticket_number="TKT-1002",
            title="Resolved Minor",
            severity="minor",
            status="resolved",
            project_id="proj11_open",
            reporter_id="u11_owner",
            ack_status="accepted",
            resolved_at=now,
            created_at=now,
            updated_at=now,
        )
        tkt3 = Ticket(
            id="tkt11_3",
            ticket_number="TKT-1003",
            title="Restricted Critical",
            severity="critical",
            status="open",
            project_id="proj11_rest",
            reporter_id="u11_owner",
            ack_status="accepted",
            created_at=now,
            updated_at=now,
        )
        db.add_all([tkt1, tkt2, tkt3])
        await db.flush()

        db.add_all([
            TicketComment(id="tc11_1", ticket_id="tkt11_1", author_id="u11_owner", content="Comment 1", created_at=now),
            TicketHandoff(id="th11_1", ticket_id="tkt11_1", from_user_id="u11_owner", to_user_id="u11_member", message="Help", created_at=now),
        ])

        # Notifications (including one targeting restricted project)
        for idx in range(5):
            db.add(
                Notification(
                    id=f"n11_o_{idx}",
                    user_id="u11_owner",
                    organization_id="org_11",
                    type="system",
                    title=f"Owner Notif {idx}",
                    body="Body",
                    is_read=(idx % 2 == 0),
                    actor_id="u11_member",
                    target_id="tkt11_1",
                    target_type="ticket",
                    created_at=now + timedelta(seconds=idx),
                )
            )
        db.add_all([
            Notification(
                id="n11_m_open",
                user_id="u11_member",
                organization_id="org_11",
                type="ticket_assigned",
                title="Open Ticket Notif",
                body="Visible",
                is_read=False,
                actor_id="u11_owner",
                target_id="tkt11_1",
                target_type="ticket",
                created_at=now,
            ),
            Notification(
                id="n11_m_rest",
                user_id="u11_member",
                organization_id="org_11",
                type="ticket_assigned",
                title="Restricted Ticket Notif",
                body="Hidden",
                is_read=False,
                actor_id="u11_owner",
                target_id="tkt11_3",
                target_type="ticket",
                created_at=now + timedelta(seconds=10),
            ),
        ])

        # Discussions
        d1 = Discussion(
            id="disc11_1",
            project_id="proj11_open",
            author_id="u11_owner",
            title="Release Plan #infra",
            content="Discussing #release",
            category="announcement",
            is_pinned=True,
            created_at=now,
        )
        d2 = Discussion(
            id="disc11_2",
            project_id="proj11_open",
            author_id="u11_member",
            title="General Chat",
            content="No infra tag",
            category="general",
            is_pinned=False,
            created_at=now + timedelta(seconds=1),
        )
        d3 = Discussion(
            id="disc11_3",
            project_id="proj11_open",
            author_id="u11_member",
            title="API Notes #infra",
            content="More details",
            category="general",
            is_pinned=False,
            created_at=now + timedelta(seconds=2),
        )
        db.add_all([d1, d2, d3])
        await db.flush()
        db.add(DiscussionComment(id="dc11_1", discussion_id="disc11_1", author_id="u11_member", content="Reply 1", created_at=now))

        await db.commit()

    tokens = {
        "owner": create_access_token("u11_owner", role="owner", org_id="org_11", email="Owner11@Corp.IO", session_id="sess_11_o", token_version=0),
        "member": create_access_token("u11_member", role="member", org_id="org_11", email="member11@corp.io", session_id="sess_11_m", token_version=0),
        "outsider": create_access_token("u11_outsider", role="member", org_id=None, email="outsider11@corp.io", session_id="sess_11_x", token_version=0),
    }

    yield {"engine": engine, "session_factory": session_factory, "tokens": tokens}

    app.dependency_overrides.clear()
    await engine.dispose()


def _hdr(tok: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {tok}"}


def test_migration_028_upgrade_downgrade_and_duplicate_guards():
    spec = importlib.util.spec_from_file_location(
        "mig_028",
        "backend/migrations/versions/028_db_optimization_and_integrity.py",
    )
    mig_028 = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mig_028)

    assert mig_028.revision == "028_db_optimization_and_integrity"
    assert mig_028.down_revision == "027_membership_backfill"

    # Build a pre-028 schema without the new indexes/constraints to verify 028 upgrade + downgrade
    sync_engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(sync_engine)
    with sync_engine.begin() as conn:
        ctx = MigrationContext.configure(conn)
        with Operations.context(ctx):
            mig_028.downgrade()
            insp_pre = sa_inspect(conn)
            user_idx_pre = {str(r[1]) for r in conn.execute(text('PRAGMA index_list("users")')).fetchall()}
            assert "uq_users_email_lower" not in user_idx_pre
            assert "ix_tickets_assignee_ack_status" not in {i["name"] for i in insp_pre.get_indexes("tickets")}

            mig_028.upgrade()
            insp_post = sa_inspect(conn)
            user_idx_post = {str(r[1]) for r in conn.execute(text('PRAGMA index_list("users")')).fetchall()}
            assert "uq_users_email_lower" in user_idx_post
            pm_idx_post = {str(r[1]) for r in conn.execute(text('PRAGMA index_list("project_members")')).fetchall()}
            pm_uniques_post = {c["name"] for c in insp_post.get_unique_constraints("project_members") if c.get("name")}
            assert "uq_project_members_project_user" in (pm_idx_post | pm_uniques_post)
            assert "ix_tickets_assignee_ack_status" in {i["name"] for i in insp_post.get_indexes("tickets")}
            assert "ix_notifications_user_org_read_created" in {i["name"] for i in insp_post.get_indexes("notifications")}

            # Fail-fast guard aborts when case-insensitive duplicate emails exist
            mig_028.downgrade()
            now = datetime.now(timezone.utc)
            conn.execute(
                text(
                    "INSERT INTO users (id, email, hashed_password, full_name, role, is_active, email_verified, onboarding_completed, token_version, created_at) "
                    "VALUES ('u_d1', 'dup@test.io', 'h', 'D1', 'member', 1, 1, 1, 0, :now), "
                    "('u_d2', 'DUP@TEST.IO', 'h', 'D2', 'member', 1, 1, 1, 0, :now)"
                ),
                {"now": now},
            )
            with pytest.raises(RuntimeError, match="duplicate email"):
                mig_028.upgrade()

    sync_engine.dispose()


@pytest.mark.anyio
async def test_case_insensitive_email_uniqueness_and_project_member_integrity(b11_env):
    session_factory = b11_env["session_factory"]

    # 1. DB-level uq_users_email_lower rejects mixed-case duplicate directly
    async with session_factory() as db:
        db.add(
            User(
                id="u11_dup_case",
                email="owner11@corp.io",  # differs only in casing from Owner11@Corp.IO
                hashed_password="h",
                full_name="Dup Case",
                role="member",
            )
        )
        with pytest.raises(IntegrityError):
            await db.commit()
        await db.rollback()

    # 2. DB-level uq_project_members_project_user rejects duplicate membership directly
    async with session_factory() as db:
        db.add(
            ProjectMember(
                id="pm11_dup",
                project_id="proj11_open",
                user_id="u11_owner",
                role="owner",
            )
        )
        with pytest.raises(IntegrityError):
            await db.commit()
        await db.rollback()

    # 3. API registration rejects case-variant duplicate cleanly
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        dup_reg = await client.post(
            "/api/v1/auth/register",
            json={"email": "OWNER11@CORP.IO", "password": "StrongPass123!", "full_name": "Dup Reg"},
        )
        assert dup_reg.status_code == 400


@pytest.mark.anyio
async def test_concurrency_integrity_guards_tasks_rca_project_members_and_join_requests(b11_env, monkeypatch):
    tokens = b11_env["tokens"]
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        # 1. Task creation succeeds even when task count < highest existing task number (after deletion)
        t_create = await client.post(
            "/api/v1/tasks",
            headers=_hdr(tokens["owner"]),
            json={"title": "Concurrent Safe Task", "project_id": "proj11_open"},
        )
        assert t_create.status_code == 201
        assert t_create.json()["task_number"] == "OPA-103"

        # Simulated unique collision on first flush triggers retry loop cleanly
        orig_flush = AsyncSession.flush
        flush_calls = {"count": 0}

        async def flaky_task_flush(self, *args, **kwargs):
            flush_calls["count"] += 1
            if flush_calls["count"] == 1:
                raise IntegrityError("INSERT INTO tasks ...", {}, Exception("UNIQUE constraint failed: tasks.task_number"))
            return await orig_flush(self, *args, **kwargs)

        monkeypatch.setattr(AsyncSession, "flush", flaky_task_flush)
        t_retry = await client.post(
            "/api/v1/tasks",
            headers=_hdr(tokens["owner"]),
            json={"title": "Retried Task", "project_id": "proj11_open"},
        )
        monkeypatch.undo()
        assert t_retry.status_code == 201
        assert t_retry.json()["task_number"] == "OPA-105"

        # 2. RCA concurrent IntegrityError returns controlled 409 instead of 500
        orig_rca_flush = AsyncSession.flush

        async def dup_rca_flush(self, *args, **kwargs):
            raise IntegrityError("INSERT INTO rca_records ...", {}, Exception("UNIQUE constraint failed: rca_records.ticket_id"))

        monkeypatch.setattr(AsyncSession, "flush", dup_rca_flush)
        rca_res = await client.post(
            "/api/v1/rca",
            headers=_hdr(tokens["owner"]),
            json={
                "ticket_id": "tkt11_1",
                "title": "Outage RCA",
                "root_cause": "DB lock",
                "immediate_mitigation": "Restarted pool",
                "severity": "blocker",
            },
        )
        monkeypatch.undo()
        assert rca_res.status_code == 409

        # 3. Project member concurrent IntegrityError returns controlled 409 instead of 500
        orig_commit = AsyncSession.commit

        async def dup_pm_commit(self, *args, **kwargs):
            raise IntegrityError("INSERT INTO project_members ...", {}, Exception("UNIQUE constraint failed: uq_project_members_project_user"))

        monkeypatch.setattr(AsyncSession, "commit", dup_pm_commit)
        pm_res = await client.post(
            "/api/v1/projects/proj11_open/members",
            headers=_hdr(tokens["owner"]),
            json={"user_id": "u11_member", "role": "developer"},
        )
        monkeypatch.undo()
        assert pm_res.status_code == 409


@pytest.mark.anyio
async def test_query_optimizations_eliminate_unnecessary_loads_and_preserve_isolation(b11_env):
    engine = b11_env["engine"]
    tokens = b11_env["tokens"]
    executed_sql: list[str] = []

    def _capture_sql(conn, cursor, statement, parameters, context, executemany):
        executed_sql.append(statement.lower())

    event.listen(engine.sync_engine, "before_cursor_execute", _capture_sql)
    try:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            # 1. Projects list computes metrics via SQL GROUP BY without firing Ticket selectin queries
            executed_sql.clear()
            proj_res = await client.get("/api/v1/projects", headers=_hdr(tokens["owner"]))
            assert proj_res.status_code == 200
            by_id = {p["id"]: p for p in proj_res.json()}
            assert by_id["proj11_open"]["metrics"]["total_tasks"] == 2
            assert by_id["proj11_open"]["metrics"]["completed_tasks"] == 1
            assert by_id["proj11_open"]["metrics"]["open_tickets"] == 1
            assert by_id["proj11_open"]["metrics"]["blocker_tickets"] == 1
            assert not any("from ticket_comments" in s or "from ticket_handoffs" in s for s in executed_sql)

            # 2. Analytics summary uses SQL COUNT/SUM aggregates (no full Task/Ticket ORM hydration)
            executed_sql.clear()
            ana_res = await client.get("/api/v1/analytics/summary", headers=_hdr(tokens["owner"]))
            assert ana_res.status_code == 200
            ana_data = ana_res.json()
            assert ana_data["total_tasks"] == 3
            assert ana_data["tasks_completed"] == 1
            assert ana_data["total_tickets"] == 3
            assert ana_data["tickets_resolved"] == 1
            assert not any("from ticket_comments" in s or "from ticket_handoffs" in s for s in executed_sql)

            # 3. Dashboard metrics avoids Task ORM hydration and unused Ticket selectin loads
            executed_sql.clear()
            dash_res = await client.get("/api/v1/dashboard/metrics", headers=_hdr(tokens["owner"]))
            assert dash_res.status_code == 200
            dash_data = dash_res.json()
            assert dash_data["total_tasks"] == 3
            assert dash_data["open_tickets"] == 2
            assert dash_data["sla_breached"] == 1
            assert not any("from ticket_comments" in s or "from ticket_handoffs" in s or "from ticket_attachments" in s for s in executed_sql)

            # 4. Ticket stats skips unused assigner/task/comments/handoffs loads
            executed_sql.clear()
            stats_res = await client.get("/api/v1/tickets/stats", headers=_hdr(tokens["owner"]))
            assert stats_res.status_code == 200
            assert stats_res.json()["total"] == 3
            assert not any("from ticket_comments" in s or "from ticket_handoffs" in s for s in executed_sql)

            # 5. Notifications SQL pagination for unrestricted user + restricted project filtering for member
            executed_sql.clear()
            notif_owner = await client.get("/api/v1/notifications?page=1&page_size=2", headers=_hdr(tokens["owner"]))
            assert notif_owner.status_code == 200
            assert notif_owner.json()["total"] == 5
            assert len(notif_owner.json()["items"]) == 2
            assert any(" limit " in s for s in executed_sql)

            notif_member = await client.get("/api/v1/notifications?page=1&page_size=10", headers=_hdr(tokens["member"]))
            assert notif_member.status_code == 200
            assert notif_member.json()["total"] == 1
            assert notif_member.json()["items"][0]["id"] == "n11_m_open"

            # 6. Discussions list pushes LIMIT/OFFSET to SQL and preserves #topic filtering
            executed_sql.clear()
            disc_paged = await client.get("/api/v1/discussions?limit=1&offset=0", headers=_hdr(tokens["owner"]))
            assert disc_paged.status_code == 200
            assert len(disc_paged.json()) == 1
            assert any(" limit " in s for s in executed_sql)

            disc_topic = await client.get("/api/v1/discussions?topic=infra", headers=_hdr(tokens["owner"]))
            assert disc_topic.status_code == 200
            assert {d["id"] for d in disc_topic.json()} == {"disc11_1", "disc11_3"}
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", _capture_sql)


@pytest.mark.anyio
async def test_batch11_review_project_key_duplicates_task_prefix_and_integrity_classification(b11_env):
    session_factory = b11_env["session_factory"]
    tokens = b11_env["tokens"]

    # 1. Targeted IntegrityError classifier rejects unrelated PG/SQLite constraint errors
    class _FakePGOrig:
        def __init__(self, pgcode, constraint_name, message=""):
            self.pgcode = pgcode
            self.constraint_name = constraint_name
            self._msg = message

        def __str__(self):
            return self._msg or self.constraint_name

    fk_exc = IntegrityError("INSERT", {}, _FakePGOrig("23503", "fk_project_members_user_id"))
    notnull_exc = IntegrityError("INSERT", {}, _FakePGOrig("23502", "users_email_not_null"))
    unrelated_unique_exc = IntegrityError("INSERT", {}, _FakePGOrig("23505", "uq_unrelated_col"))
    target_unique_exc = IntegrityError("INSERT", {}, _FakePGOrig("23505", "uq_project_members_project_user"))
    sqlite_fk_exc = IntegrityError("INSERT", {}, Exception("FOREIGN KEY constraint failed"))
    sqlite_other_unique = IntegrityError("INSERT", {}, Exception("UNIQUE constraint failed: users.id"))
    sqlite_task_unique = IntegrityError("INSERT", {}, Exception("UNIQUE constraint failed: tasks.task_number"))

    assert is_unique_constraint_violation(fk_exc, ("uq_project_members_project_user",)) is False
    assert is_unique_constraint_violation(notnull_exc, ("uq_users_email_lower",)) is False
    assert is_unique_constraint_violation(unrelated_unique_exc, ("uq_project_members_project_user",)) is False
    assert is_unique_constraint_violation(target_unique_exc, ("uq_project_members_project_user",)) is True
    assert is_unique_constraint_violation(sqlite_fk_exc, ("uq_project_members_project_user",), ("project_members.project_id",)) is False
    assert is_unique_constraint_violation(sqlite_other_unique, ("uq_users_email_lower",), ("users.email",)) is False
    assert is_unique_constraint_violation(sqlite_task_unique, ("tasks_task_number_key",), ("tasks.task_number", "task_number")) is True

    # Seed another project in org B with task sharing prefix "OPN11" so global sequence skip is exercised,
    # and seed a legacy duplicate-key pair in org B to verify existing rows remain editable on non-key fields.
    async with session_factory() as db:
        org_b = Organization(id="org11_b", name="Org Eleven B", slug="org11-b")
        u_b_owner = User(
            id="u11_b_owner",
            email="bowner@corp.io",
            hashed_password=get_password_hash("StrongPass123!"),
            full_name="B Owner",
            role="owner",
            organization_id="org11_b",
            is_active=True,
            email_verified=True,
            onboarding_completed=True,
        )
        m_b_owner = Membership(user_id="u11_b_owner", organization_id="org11_b", role="owner", status="active")
        sess_b = AuthSession(
            id="sess_11_b",
            user_id="u11_b_owner",
            created_at=datetime.now(timezone.utc),
            last_used_at=datetime.now(timezone.utc),
            expires_at=datetime.now(timezone.utc) + timedelta(days=1),
        )
        proj_b_shared_prefix = Project(
            id="proj11_b_shared",
            name="Shared Prefix Project",
            key="OPA",
            organization_id="org11_b",
            lead_id="u11_b_owner",
        )
        proj_b_legacy_dup = Project(
            id="proj11_b_dup",
            name="Legacy Dup Key Project",
            key="opa",
            organization_id="org11_b",
            lead_id="u11_b_owner",
        )
        shared_prefix_task = Task(
            id="tsk11_b_900",
            task_number="OPA-900",
            title="Foreign Org Prefix Task",
            project_id="proj11_b_shared",
            reporter_id="u11_b_owner",
            organization_id="org11_b",
        )
        db.add_all([org_b, u_b_owner, m_b_owner, sess_b, proj_b_shared_prefix, proj_b_legacy_dup, shared_prefix_task])
        await db.commit()

    b_owner_tok = create_access_token("u11_b_owner", role="owner", org_id="org11_b", email="bowner@corp.io", session_id="sess_11_b", token_version=0)
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        # 2. Explicit case-insensitive duplicate key within same org returns 409
        dup_proj = await client.post(
            "/api/v1/projects",
            headers=_hdr(tokens["owner"]),
            json={
                "name": "Conflicting Project",
                "key": "opa",
                "visibility": "organization",
            },
        )
        assert dup_proj.status_code == 409
        assert dup_proj.json()["error"]["code"] == "duplicate_project_key"

        # 3. Same key in different orgs succeeds; duplicate contributor_ids are deduplicated safely
        org_a_proj = await client.post(
            "/api/v1/projects",
            headers=_hdr(tokens["owner"]),
            json={
                "name": "Alpha Widget",
                "key": "ALPH",
                "contributor_ids": ["u11_member", "u11_member", "u11_owner"],
            },
        )
        assert org_a_proj.status_code == 201
        assert org_a_proj.json()["key"] == "ALPH"

        org_b_proj = await client.post(
            "/api/v1/projects",
            headers=_hdr(b_owner_tok),
            json={
                "name": "Org B Alpha Widget",
                "key": "alph",
            },
        )
        assert org_b_proj.status_code == 201
        assert org_b_proj.json()["key"] == "ALPH"

        # 4. Omitted key auto-generates a non-conflicting key when generated prefix already exists
        auto_first = await client.post(
            "/api/v1/projects",
            headers=_hdr(tokens["owner"]),
            json={"name": "Widget Engine"},
        )
        assert auto_first.status_code == 201
        first_key = auto_first.json()["key"]

        auto_second = await client.post(
            "/api/v1/projects",
            headers=_hdr(tokens["owner"]),
            json={"name": "Widget Engine"},
        )
        assert auto_second.status_code == 201
        second_key = auto_second.json()["key"]
        assert second_key != first_key
        assert second_key.startswith(first_key)

        # 5. Existing legacy duplicate-key records remain editable on unrelated fields
        patch_legacy = await client.patch(
            "/api/v1/projects/proj11_b_dup",
            headers=_hdr(b_owner_tok),
            json={"description": "Preserved legacy duplicate key record"},
        )
        assert patch_legacy.status_code == 200
        assert patch_legacy.json()["key"] == "opa"

        # 6. Task number skips global max (OPA-900) and remains unique after deletions
        t_after_prefix = await client.post(
            "/api/v1/tasks",
            headers=_hdr(tokens["owner"]),
            json={"title": "Skips Global Max", "project_id": "proj11_open"},
        )
        assert t_after_prefix.status_code == 201
        assert t_after_prefix.json()["task_number"] == "OPA-901"

        t_to_delete = await client.post(
            "/api/v1/tasks",
            headers=_hdr(tokens["owner"]),
            json={"title": "Will Be Deleted", "project_id": "proj11_open"},
        )
        assert t_to_delete.status_code == 201
        assert t_to_delete.json()["task_number"] == "OPA-902"

        del_res = await client.delete(
            f"/api/v1/tasks/{t_to_delete.json()['id']}",
            headers=_hdr(tokens["owner"]),
        )
        assert del_res.status_code in (200, 204)

        t_after_delete = await client.post(
            "/api/v1/tasks",
            headers=_hdr(tokens["owner"]),
            json={"title": "Post Delete Safe", "project_id": "proj11_open"},
        )
        assert t_after_delete.status_code == 201
        assert t_after_delete.json()["task_number"] == "OPA-902"
