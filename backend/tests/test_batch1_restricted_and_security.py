"""
Isolated Backend Regression Tests: Final Batch 1 Security, RBAC, Restricted Project Isolation & Audit Logging.
Uses an in-memory SQLite database (sqlite+aiosqlite:///:memory:) and temp upload directories.
Never connects to or writes against the shared Neon PostgreSQL database.
"""
import io
import json
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlparse

import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.config import settings
from backend.app.core.security import create_access_token, get_password_hash
from backend.app.core.websockets import revalidate_ws_membership, ws_manager
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import (
    AuditLog,
    Discussion,
    DiscussionComment,
    Membership,
    Notification,
    Organization,
    Project,
    ProjectActivity,
    ProjectFile,
    ProjectMember,
    RCARecord,
    Task,
    TaskActivity,
    TaskComment,
    Ticket,
    TicketActivity,
    TicketComment,
    User,
)
from backend.app.routes import files as files_route
from backend.app.routes import settings as settings_route
from backend.app.services.project_auth import broadcast_project_ws
from backend.app.utils.address_builder import (
    generate_org_logo_signed_url,
    verify_org_logo_signature,
)


class FakeWebSocket:
    def __init__(self):
        self.accepted = False
        self.closed = False
        self.close_code = None
        self.close_reason = None
        self.sent_messages = []

    async def accept(self):
        self.accepted = True

    async def close(self, code: int = 1000, reason: str = ""):
        self.closed = True
        self.close_code = code
        self.close_reason = reason

    async def send_text(self, text: str):
        if self.closed:
            raise RuntimeError("WebSocket already closed")
        self.sent_messages.append(text)


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def iso_env(tmp_path, monkeypatch):
    files_dir = str(tmp_path / "files")
    logos_dir = str(tmp_path / "org_logos")
    monkeypatch.setattr(settings, "UPLOAD_DIR", str(tmp_path))
    monkeypatch.setattr(files_route, "FILES_DIR", files_dir)
    monkeypatch.setattr(settings_route, "ORG_LOGOS_DIR", logos_dir)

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
        org_a = Organization(id="org_a", name="Alpha Corp", slug="alpha-corp", created_at=now, updated_at=now)
        org_b = Organization(id="org_b", name="Beta Corp", slug="beta-corp", created_at=now, updated_at=now)
        db.add_all([org_a, org_b])
        await db.flush()

        # Users:
        # u_owner: active owner in org_a AND active member in org_b (for multi-org X-Organization-Id test)
        # u_admin: active admin in org_a (NOT a member of proj_secret -> tests allow_org_admin=False)
        # u_lead_sec: active lead in org_a AND member of proj_secret
        # u_outsider: active member in org_a (NOT in proj_secret)
        # u_suspended: suspended membership in org_a (stale User.role='admin')
        users = [
            User(
                id="u_owner",
                email="owner@alpha.example.com",
                hashed_password=pw_hash,
                full_name="Owner Alpha",
                role="owner",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                department="Engineering",
                created_at=now,
            ),
            User(
                id="u_admin",
                email="admin@alpha.example.com",
                hashed_password=pw_hash,
                full_name="Admin NonSecret",
                role="admin",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                department="Operations",
                created_at=now,
            ),
            User(
                id="u_lead_sec",
                email="leadsec@alpha.example.com",
                hashed_password=pw_hash,
                full_name="Lead Secret",
                role="lead",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                department="Security",
                created_at=now,
            ),
            User(
                id="u_outsider",
                email="outsider@alpha.example.com",
                hashed_password=pw_hash,
                full_name="Outsider Member",
                role="member",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                department="Engineering",
                created_at=now,
            ),
            User(
                id="u_suspended",
                email="suspended@alpha.example.com",
                hashed_password=pw_hash,
                full_name="Suspended AuditBypass",
                role="admin",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                department="Operations",
                created_at=now,
            ),
        ]
        db.add_all(users)
        await db.flush()

        db.add_all([
            Membership(id="mem_owner_a", user_id="u_owner", organization_id="org_a", role="owner", status="active", joined_at=now),
            Membership(id="mem_owner_b", user_id="u_owner", organization_id="org_b", role="viewer", status="active", joined_at=now),
            Membership(id="mem_admin_a", user_id="u_admin", organization_id="org_a", role="admin", status="active", joined_at=now),
            Membership(id="mem_lead_a", user_id="u_lead_sec", organization_id="org_a", role="lead", status="active", joined_at=now),
            Membership(id="mem_out_a", user_id="u_outsider", organization_id="org_a", role="member", status="active", joined_at=now),
            Membership(id="mem_susp_a", user_id="u_suspended", organization_id="org_a", role="admin", status="suspended", joined_at=now),
        ])

        proj_public = Project(
            id="proj_public",
            name="Public Core",
            key="PUB",
            organization_id="org_a",
            lead_id="u_owner",
            status="active",
            visibility="organization",
            created_at=now,
            updated_at=now,
        )
        proj_secret = Project(
            id="proj_secret",
            name="TopSecret Vault",
            key="SEC",
            organization_id="org_a",
            lead_id="u_lead_sec",
            status="active",
            visibility="restricted",
            created_at=now,
            updated_at=now,
        )
        db.add_all([proj_public, proj_secret])
        await db.flush()

        db.add_all([
            ProjectMember(id="pm_pub_out", project_id="proj_public", user_id="u_outsider", role="developer", created_at=now),
            ProjectMember(id="pm_sec_lead", project_id="proj_secret", user_id="u_lead_sec", role="lead", created_at=now),
        ])

        # Tasks in public vs secret
        task_pub = Task(
            id="task_pub",
            task_number="TSK-PUB-1",
            title="Public UI Task",
            status="in_progress",
            priority="medium",
            project_id="proj_public",
            assignee_id="u_outsider",
            reporter_id="u_owner",
            organization_id="org_a",
            created_at=now,
        )
        task_sec = Task(
            id="task_sec",
            task_number="TSK-SEC-99",
            title="Classified Key Rotation",
            description="TopSecretPayload",
            status="todo",
            priority="urgent",
            project_id="proj_secret",
            assignee_id="u_lead_sec",
            reporter_id="u_lead_sec",
            organization_id="org_a",
            created_at=now,
        )
        db.add_all([task_pub, task_sec])
        await db.flush()

        # Tickets in public vs secret
        tkt_pub = Ticket(
            id="tkt_pub",
            ticket_number="TKT-PUB-1",
            title="Public Glitch",
            severity="major",
            status="open",
            project_id="proj_public",
            reporter_id="u_outsider",
            assignee_id="u_outsider",
            created_at=now,
        )
        tkt_sec = Ticket(
            id="tkt_sec",
            ticket_number="TKT-SEC-99",
            title="Classified Breach Incident",
            description="SecretZeroDay",
            severity="blocker",
            status="open",
            project_id="proj_secret",
            reporter_id="u_lead_sec",
            assignee_id="u_lead_sec",
            created_at=now,
        )
        db.add_all([tkt_pub, tkt_sec])
        await db.flush()

        # Ticket & Task & Project activities + comments + discussion + RCA + file + notification on secret project
        db.add_all([
            TicketActivity(
                id="tact_sec",
                ticket_id="tkt_sec",
                actor_id="u_lead_sec",
                action="status_changed",
                old_value="open",
                new_value="wip",
                created_at=now,
            ),
            TaskActivity(
                id="tkact_sec",
                task_id="task_sec",
                organization_id="org_a",
                actor_id="u_lead_sec",
                action="task_created",
                new_value="TSK-SEC-99",
                created_at=now,
            ),
            ProjectActivity(
                id="pact_sec",
                project_id="proj_secret",
                actor_id="u_lead_sec",
                action="secret_deploy",
                category="files",
                target_type="file",
                target_title="SecretBlueprint",
                details="SecretVault deployment",
                created_at=now,
            ),
            TicketComment(
                id="tc_sec",
                ticket_id="tkt_sec",
                author_id="u_lead_sec",
                content="SecretZeroDay comment leak check",
                created_at=now,
            ),
            TaskComment(
                id="tkc_sec",
                task_id="task_sec",
                author_id="u_lead_sec",
                body="SecretZeroDay task comment",
                created_at=now,
            ),
            Discussion(
                id="disc_sec",
                project_id="proj_secret",
                author_id="u_lead_sec",
                title="SecretZeroDay Architecture Thread",
                content="Hidden restricted thread",
                created_at=now,
            ),
            ProjectFile(
                id="file_sec",
                project_id="proj_secret",
                uploader_id="u_lead_sec",
                name="vault_secrets.pdf",
                file_type="document",
                size_bytes=2048,
                file_url="https://example.com/vault_secrets.pdf",
                created_at=now,
            ),
            RCARecord(
                id="rca_sec",
                ticket_id="tkt_sec",
                organization_id="org_a",
                author_id="u_lead_sec",
                title="SecretZeroDay Root Cause",
                severity="critical",
                root_cause="Restricted key compromise",
                immediate_mitigation="Rotated vault master key",
                status="draft",
                created_at=now,
                updated_at=now,
            ),
            Notification(
                id="notif_sec",
                user_id="u_outsider",
                organization_id="org_a",
                type="mention",
                title="Mentioned you",
                body="Check alert",
                target_id="tkt_sec",
                target_type="ticket",
                created_at=now,
            ),
        ])
        await db.flush()

        db.add(
            DiscussionComment(
                id="dc_sec",
                discussion_id="disc_sec",
                author_id="u_lead_sec",
                content="SecretZeroDay discussion reply",
                created_at=now,
            )
        )
        await db.commit()

    def make_headers(uid: str, role: str, org_id: str, email: str):
        tok = create_access_token(subject=uid, role=role, org_id=org_id, email=email)
        return {"Authorization": f"Bearer {tok}"}

    headers = {
        "owner": make_headers("u_owner", "owner", "org_a", "owner@alpha.example.com"),
        "admin": make_headers("u_admin", "admin", "org_a", "admin@alpha.example.com"),
        "lead_sec": make_headers("u_lead_sec", "lead", "org_a", "leadsec@alpha.example.com"),
        "outsider": make_headers("u_outsider", "member", "org_a", "outsider@alpha.example.com"),
        "suspended": make_headers("u_suspended", "admin", "org_a", "suspended@alpha.example.com"),
    }

    try:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            yield {"client": client, "headers": headers, "db_factory": session_factory}
    finally:
        app.dependency_overrides.clear()
        await engine.dispose()


@pytest.mark.anyio
async def test_restricted_project_isolation_across_core_modules(iso_env):
    client = iso_env["client"]
    h = iso_env["headers"]

    # 1. Projects list / detail / overview / members / activity: outsider & non-member admin excluded; lead & owner allowed
    for caller in ("outsider", "admin"):
        r_list = await client.get("/api/v1/projects", headers=h[caller])
        assert r_list.status_code == 200
        assert [p["id"] for p in r_list.json()] == ["proj_public"]

        assert (await client.get("/api/v1/projects/proj_secret", headers=h[caller])).status_code == 404
        assert (await client.get("/api/v1/projects/proj_secret/overview", headers=h[caller])).status_code == 404
        assert (await client.get("/api/v1/projects/proj_secret/members", headers=h[caller])).status_code == 404
        assert (await client.get("/api/v1/projects/proj_secret/activity", headers=h[caller])).status_code == 404

    for caller in ("lead_sec", "owner"):
        r_list = await client.get("/api/v1/projects", headers=h[caller])
        assert r_list.status_code == 200
        assert {p["id"] for p in r_list.json()} == {"proj_public", "proj_secret"}
        assert (await client.get("/api/v1/projects/proj_secret/overview", headers=h[caller])).status_code == 200

    # 2. Tasks: outsider & non-member admin cannot see, read, or mutate restricted task_sec or move task_pub into proj_secret
    for caller in ("outsider", "admin"):
        r_tasks = await client.get("/api/v1/tasks", headers=h[caller])
        assert r_tasks.status_code == 200
        assert [t["id"] for t in r_tasks.json()["items"]] == ["task_pub"]
        assert (await client.get("/api/v1/tasks/task_sec", headers=h[caller])).status_code == 404
        assert (await client.get("/api/v1/tasks/task_sec/comments", headers=h[caller])).status_code == 404
        assert (await client.delete("/api/v1/tasks/task_sec", headers=h[caller])).status_code == 404

    # Assigning non-member to restricted project task fails 422
    r_bad_assign = await client.patch(
        "/api/v1/tasks/task_sec",
        json={"assignee_id": "u_outsider"},
        headers=h["lead_sec"],
    )
    assert r_bad_assign.status_code == 422

    # 3. Tickets: outsider & non-member admin cannot see tkt_sec in list, board, stats, critical, or detail
    for caller in ("outsider", "admin"):
        r_tkts = await client.get("/api/v1/tickets/", headers=h[caller])
        assert r_tkts.status_code == 200
        assert [t["id"] for t in r_tkts.json()] == ["tkt_pub"]

        r_stats = await client.get("/api/v1/tickets/stats", headers=h[caller])
        assert r_stats.status_code == 200
        assert r_stats.json()["total"] == 1

        r_crit = await client.get("/api/v1/tickets/critical", headers=h[caller])
        assert r_crit.status_code == 200
        assert r_crit.json()["blockers"] == []

        assert (await client.get("/api/v1/tickets/tkt_sec", headers=h[caller])).status_code == 404

    # 4. RCA: outsider & non-member admin cannot read/create/approve rca_sec
    for caller in ("outsider", "admin"):
        r_rca = await client.get("/api/v1/rca", headers=h[caller])
        assert r_rca.status_code == 200
        assert r_rca.json() == []
        assert (await client.get("/api/v1/rca/rca_sec", headers=h[caller])).status_code == 404
        assert (await client.get("/api/v1/rca/ticket/tkt_sec", headers=h[caller])).status_code == 404

    r_rca_lead = await client.get("/api/v1/rca", headers=h["lead_sec"])
    assert r_rca_lead.status_code == 200
    assert [r["id"] for r in r_rca_lead.json()] == ["rca_sec"]


@pytest.mark.anyio
async def test_files_security_validation_isolation_and_audit_log(iso_env):
    client = iso_env["client"]
    h = iso_env["headers"]
    db_factory = iso_env["db_factory"]

    # 1. Restricted file isolation for outsider & non-member admin
    r_files = await client.get("/api/v1/files", headers=h["outsider"])
    assert r_files.status_code == 200
    assert r_files.json() == []

    r_fstats = await client.get("/api/v1/files/stats", headers=h["outsider"])
    assert r_fstats.status_code == 200
    assert r_fstats.json()["total_files"] == 0

    assert (await client.get("/api/v1/files/file_sec/download", headers=h["outsider"])).status_code == 404
    assert (await client.delete("/api/v1/files/file_sec", headers=h["outsider"])).status_code == 404

    # 2. Multipart upload MUST reject missing project_id (no arbitrary first-project selection)
    r_no_proj = await client.post(
        "/api/v1/files/upload",
        files={"file": ("note.txt", io.BytesIO(b"hello"), "text/plain")},
        headers=h["outsider"],
    )
    assert r_no_proj.status_code == 400

    # Uploading to restricted project by unauthorized outsider -> 404
    r_unauth_proj = await client.post(
        "/api/v1/files/upload",
        data={"project_id": "proj_secret"},
        files={"file": ("note.txt", io.BytesIO(b"hello"), "text/plain")},
        headers=h["outsider"],
    )
    assert r_unauth_proj.status_code == 404

    # 3. POST /api/v1/files rejects unsafe external URLs and internal path spoofing
    for bad_url in ("javascript:alert(1)", "file:///etc/passwd", "https://evil.com/api/v1/files/x/download"):
        r_bad = await client.post(
            "/api/v1/files?project_id=proj_public",
            json={"name": "spec.pdf", "file_url": bad_url},
            headers=h["outsider"],
        )
        assert r_bad.status_code == 400

    # Valid metadata file creation & deletion records AuditLog
    r_ok = await client.post(
        "/api/v1/files?project_id=proj_public",
        json={"name": "spec.pdf", "file_url": "https://cdn.example.com/spec.pdf"},
        headers=h["outsider"],
    )
    assert r_ok.status_code == 201
    fid = r_ok.json()["id"]

    r_del = await client.delete(f"/api/v1/files/{fid}", headers=h["outsider"])
    assert r_del.status_code == 200

    async with db_factory() as db:
        aud = (await db.execute(select(AuditLog).where(AuditLog.action == "project_file_deleted"))).scalars().all()
        assert len(aud) == 1
        assert json.loads(aud[0].details)["file_id"] == fid


@pytest.mark.anyio
async def test_search_dashboard_analytics_audit_notifications_isolation(iso_env):
    client = iso_env["client"]
    h = iso_env["headers"]
    db_factory = iso_env["db_factory"]

    # 1. Spotlight Search: SecretZeroDay must NOT appear for outsider
    r_search_out = await client.get("/api/v1/search?q=SecretZeroDay", headers=h["outsider"])
    assert r_search_out.status_code == 200
    assert r_search_out.json()["total_matches"] == 0

    # Suspended user ("AuditBypass") excluded from employee search
    r_search_susp = await client.get("/api/v1/search?q=AuditBypass", headers=h["outsider"])
    assert r_search_susp.status_code == 200
    assert r_search_susp.json()["employees"] == []

    # Secret project lead sees restricted matches in search
    r_search_lead = await client.get("/api/v1/search?q=SecretZeroDay", headers=h["lead_sec"])
    assert r_search_lead.status_code == 200
    assert r_search_lead.json()["total_matches"] >= 3

    # 2. Dashboard: outsider sees only 1 project, 1 task, 1 ticket; filters omit proj_secret; export masks unauthorized project
    r_filters = await client.get("/api/v1/dashboard/filters", headers=h["outsider"])
    assert r_filters.status_code == 200
    assert [p["id"] for p in r_filters.json()["projects"]] == ["proj_public"]

    r_metrics = await client.get("/api/v1/dashboard/metrics", headers=h["outsider"])
    assert r_metrics.status_code == 200
    m = r_metrics.json()
    assert m["total_projects"] == 1
    assert m["total_tasks"] == 1
    assert m["open_tickets"] == 1

    r_export = await client.get("/api/v1/dashboard/export?format=csv&project_id=proj_secret", headers=h["outsider"])
    assert r_export.status_code == 200
    assert "TopSecret Vault" not in r_export.text

    # 3. Analytics: summary & dashboard & export exclude restricted tkt_sec for outsider
    r_an_sum = await client.get("/api/v1/analytics/summary", headers=h["outsider"])
    assert r_an_sum.status_code == 200
    assert r_an_sum.json()["total_projects"] == 1
    assert r_an_sum.json()["total_tickets"] == 1

    r_an_dash = await client.get("/api/v1/analytics/dashboard?time_horizon=30d", headers=h["outsider"])
    assert r_an_dash.status_code == 200
    assert r_an_dash.json()["kpis"]["total_tickets"] == 1

    r_an_exp = await client.post(
        "/api/v1/analytics/export",
        json={"format": "csv", "time_horizon": "30d"},
        headers=h["outsider"],
    )
    assert r_an_exp.status_code == 200
    assert "TKT-SEC-99" not in r_an_exp.text

    # 4. Audit Logs: suspended/member/lead get 403; non-member admin gets 200 with restricted logs excluded
    assert (await client.get("/api/v1/audit-logs/", headers=h["suspended"])).status_code == 403
    assert (await client.get("/api/v1/audit-logs/summary-legacy", headers=h["suspended"])).status_code == 403
    assert (await client.get("/api/v1/audit-logs/tact_sec", headers=h["suspended"])).status_code == 403

    assert (await client.get("/api/v1/audit-logs/?time_horizon=30d", headers=h["outsider"])).status_code == 403
    assert (await client.get("/api/v1/audit-logs/actors", headers=h["outsider"])).status_code == 403
    assert (await client.get("/api/v1/audit-logs/summary-legacy", headers=h["outsider"])).status_code == 403
    assert (await client.get("/api/v1/audit-logs/tact_sec", headers=h["outsider"])).status_code == 403
    assert (await client.get("/api/v1/audit-logs/", headers=h["lead_sec"])).status_code == 403

    r_aud_adm = await client.get("/api/v1/audit-logs/?time_horizon=30d", headers=h["admin"])
    assert r_aud_adm.status_code == 200
    assert r_aud_adm.json()["total"] == 0
    assert (await client.get("/api/v1/audit-logs/tact_sec", headers=h["admin"])).status_code == 404
    assert (await client.get("/api/v1/audit-logs/tkact_sec", headers=h["admin"])).status_code == 404
    r_leg_adm = await client.get("/api/v1/audit-logs/summary-legacy", headers=h["admin"])
    assert r_leg_adm.status_code == 200
    assert r_leg_adm.json() == []

    # Ticket delete: ordinary member is denied (403); authorized Admin deletes public ticket & records AuditLog
    assert (await client.delete("/api/v1/tickets/tkt_pub", headers=h["outsider"])).status_code == 403
    r_del_tkt = await client.delete("/api/v1/tickets/tkt_pub", headers=h["admin"])
    assert r_del_tkt.status_code == 200
    async with db_factory() as db:
        t_aud = (await db.execute(select(AuditLog).where(AuditLog.action == "ticket_deleted"))).scalars().all()
        assert len(t_aud) == 1
        assert json.loads(t_aud[0].details)["ticket_id"] == "tkt_pub"

    # 5. Notifications: restricted notification referencing tkt_sec is completely excluded for outsider
    r_notif = await client.get("/api/v1/notifications/", headers=h["outsider"])
    assert r_notif.status_code == 200
    assert r_notif.json()["items"] == []
    assert r_notif.json()["total"] == 0
    assert r_notif.json()["unread_count"] == 0
    r_unread = await client.get("/api/v1/notifications/unread-count", headers=h["outsider"])
    assert r_unread.status_code == 200
    assert r_unread.json()["unread_count"] == 0


@pytest.mark.anyio
async def test_ws_restricted_broadcast_and_receive_revalidation(iso_env):
    db_factory = iso_env["db_factory"]
    ws_out = FakeWebSocket()
    ws_lead = FakeWebSocket()

    await ws_manager.connect(ws_out, "org_a", user_id="u_outsider")
    await ws_manager.connect(ws_lead, "org_a", user_id="u_lead_sec")
    ws_out.sent_messages.clear()
    ws_lead.sent_messages.clear()

    async with db_factory() as db:
        proj_sec = await db.get(Project, "proj_secret")
        await broadcast_project_ws(
            db,
            proj_sec,
            "org_a",
            event_type="ticket_updated",
            data={"ticket_id": "tkt_sec"},
        )

    assert ws_out.sent_messages == []
    assert len(ws_lead.sent_messages) == 1
    assert "tkt_sec" in ws_lead.sent_messages[0]

    # Receive-only revalidation disconnects suspended user even without client messages
    async with db_factory() as db:
        mem = (
            await db.execute(select(Membership).where(Membership.id == "mem_lead_a"))
        ).scalars().first()
        mem.status = "suspended"
        await db.commit()

    async with db_factory() as db:
        still_ok = await revalidate_ws_membership(
            ws_lead,
            "u_lead_sec",
            "org_a",
            db,
            min_interval_seconds=0,
        )
    assert still_ok is False
    assert ws_lead.closed is True

    ws_manager.disconnect(ws_out, "org_a", user_id="u_outsider")
    ws_manager.disconnect(ws_lead, "org_a", user_id="u_lead_sec")


@pytest.mark.anyio
async def test_logo_signed_url_expiry_appearance_rbac_last_owner_and_transient_org(iso_env, tmp_path):
    client = iso_env["client"]
    h = iso_env["headers"]
    db_factory = iso_env["db_factory"]

    # 1. Expiring signed logo URL verification
    url = generate_org_logo_signed_url("org_a", ttl_seconds=60)
    qs = parse_qs(urlparse(url).query)
    sig = qs["sig"][0]
    exp = int(qs["exp"][0])
    assert verify_org_logo_signature("org_a", sig, exp=exp) is True
    assert verify_org_logo_signature("org_a", sig, exp=1) is False
    assert verify_org_logo_signature("org_a", sig, exp=None) is False

    # Create dummy logo file in patched ORG_LOGOS_DIR and set DB logo_path (matching active legacy org state)
    import os
    os.makedirs(settings_route.ORG_LOGOS_DIR, exist_ok=True)
    with open(os.path.join(settings_route.ORG_LOGOS_DIR, "logo_org_a_test.png"), "wb") as f:
        f.write(b"\x89PNG\r\n\x1a\n")
    async with db_factory() as db:
        org_a_obj = (await db.execute(select(Organization).where(Organization.id == "org_a"))).scalar_one()
        org_a_obj.logo_path = url
        await db.commit()

    assert (await client.get(f"/api/v1/settings/workspace/logo/org_a?sig={sig}&exp={exp}")).status_code == 200
    assert (await client.get(f"/api/v1/settings/workspace/logo/org_a?sig={sig}&exp=100")).status_code == 401
    assert (await client.get("/api/v1/settings/workspace/logo/org_a", headers=h["suspended"])).status_code == 401

    # 2. Appearance RBAC + AuditLog
    assert (
        await client.patch(
            "/api/v1/settings/appearance",
            json={"theme": "dark"},
            headers=h["outsider"],
        )
    ).status_code == 403

    r_app_ok = await client.patch(
        "/api/v1/settings/appearance",
        json={"theme": "dark"},
        headers=h["admin"],
    )
    assert r_app_ok.status_code == 200
    async with db_factory() as db:
        app_aud = (
            await db.execute(select(AuditLog).where(AuditLog.action == "workspace_appearance_updated"))
        ).scalars().all()
        assert len(app_aud) == 1

    # 3. Last-owner protection cannot demote sole active owner of org_a
    r_demote = await client.patch(
        "/api/v1/users/u_owner/role",
        json={"role": "member"},
        headers=h["owner"],
    )
    assert r_demote.status_code == 400
    assert "last organization owner" in str(r_demote.json().get("detail", "")).lower()

    # 4. Transient X-Organization-Id override does NOT persist to User table in DB
    r_switch = await client.get(
        "/api/v1/projects",
        headers={**h["owner"], "X-Organization-Id": "org_b"},
    )
    assert r_switch.status_code == 200

    async with db_factory() as db:
        u_db = await db.get(User, "u_owner")
        assert u_db.organization_id == "org_a"
        assert u_db.role == "owner"

    # 5. RBAC metadata reflects enforced state (files, tickets, audit logs, viewer conditionals)
    r_rbac = await client.get("/api/v1/settings/rbac", headers=h["owner"])
    assert r_rbac.status_code == 200
    cats = {c["id"]: {cap["id"]: cap for cap in c["capabilities"]} for c in r_rbac.json()["permission_categories"]}
    assert cats["files"]["files_read_upload"]["roles"]["member"]["status"] == "conditional"
    assert cats["files"]["files_read_upload"]["roles"]["viewer"]["status"] == "conditional"
    assert cats["files"]["files_delete"]["roles"]["admin"]["status"] == "conditional"
    assert cats["files"]["files_delete"]["roles"]["member"]["status"] == "conditional"
    assert cats["files"]["files_delete"]["roles"]["viewer"]["status"] == "not_allowed"
    assert cats["tickets"]["tickets_delete"]["roles"]["owner"]["status"] == "allowed"
    assert cats["tickets"]["tickets_delete"]["roles"]["admin"]["status"] == "conditional"
    assert cats["tickets"]["tickets_delete"]["roles"]["manager"]["status"] == "not_allowed"
    assert cats["tickets"]["tickets_delete"]["roles"]["lead"]["status"] == "not_allowed"
    assert cats["tickets"]["tickets_delete"]["roles"]["member"]["status"] == "not_allowed"
    assert cats["tickets"]["tickets_delete"]["roles"]["viewer"]["status"] == "not_allowed"
    assert cats["audit_logs"]["audit_view_export"]["roles"]["owner"]["status"] == "allowed"
    assert cats["audit_logs"]["audit_view_export"]["roles"]["admin"]["status"] == "conditional"
    assert cats["audit_logs"]["audit_view_export"]["roles"]["manager"]["status"] == "not_allowed"
    assert cats["audit_logs"]["audit_view_export"]["roles"]["lead"]["status"] == "not_allowed"
    assert cats["audit_logs"]["audit_view_export"]["roles"]["member"]["status"] == "not_allowed"
    assert cats["audit_logs"]["audit_view_export"]["roles"]["viewer"]["status"] == "not_allowed"
    assert cats["rca"]["rca_approve"]["roles"]["lead"]["status"] == "conditional"


@pytest.mark.anyio
async def test_final_batch1_policies_viewer_legacy_roles_and_notifications(iso_env):
    """
    Comprehensive integration check for final Batch 1 security policies:
    1. Ticket deletion (Owner + authorized Admin only; non-member restricted Admin 404; Manager/Lead/Member/Creator/Assignee/Viewer 403).
    2. Project file deletion (Owner, authorized Admin, Project Lead, non-viewer uploader; blocks other Members and Viewers even if uploader).
    3. Audit logs (Owner + Admin with restricted scoping; Manager/Lead/Member/Viewer 403; project activity preserved).
    4. Viewer permissions (read-only across workspace; project-level contributor override; project-level viewer restriction).
    5. Non-member Admin restricted project blocking across projects/discussions/tasks/files/RCA.
    6. Legacy org role normalization (project_manager -> manager, employee -> member, developer -> member) without DB mutation.
    7. Restricted notification exclusion, revocation, and WS isolation.
    """
    client = iso_env["client"]
    h = iso_env["headers"]
    db_factory = iso_env["db_factory"]
    now = datetime.now(timezone.utc)
    pw_hash = get_password_hash("TestPass123!")

    def make_tok(uid, role, org_id, email):
        return {"Authorization": f"Bearer {create_access_token(subject=uid, role=role, org_id=org_id, email=email)}"}

    async with db_factory() as db:
        extra_users = [
            User(id="u_mgr", email="mgr@alpha.example.com", hashed_password=pw_hash, full_name="Manager A", role="manager", is_active=True, organization_id="org_a", created_at=now),
            User(id="u_pm_legacy", email="pmleg@alpha.example.com", hashed_password=pw_hash, full_name="PM Legacy", role="project_manager", is_active=True, organization_id="org_a", created_at=now),
            User(id="u_emp_legacy", email="empleg@alpha.example.com", hashed_password=pw_hash, full_name="Emp Legacy", role="employee", is_active=True, organization_id="org_a", created_at=now),
            User(id="u_dev_legacy", email="devleg@alpha.example.com", hashed_password=pw_hash, full_name="Dev Legacy", role="developer", is_active=True, organization_id="org_a", created_at=now),
            User(id="u_viewer", email="viewer@alpha.example.com", hashed_password=pw_hash, full_name="Viewer A", role="viewer", is_active=True, organization_id="org_a", created_at=now),
            User(id="u_viewer_dev", email="vdev@alpha.example.com", hashed_password=pw_hash, full_name="Viewer Dev", role="viewer", is_active=True, organization_id="org_a", created_at=now),
        ]
        db.add_all(extra_users)
        await db.flush()
        db.add_all([
            Membership(id="mem_mgr", user_id="u_mgr", organization_id="org_a", role="manager", status="active", joined_at=now),
            Membership(id="mem_pm_leg", user_id="u_pm_legacy", organization_id="org_a", role="project_manager", status="active", joined_at=now),
            Membership(id="mem_emp_leg", user_id="u_emp_legacy", organization_id="org_a", role="employee", status="active", joined_at=now),
            Membership(id="mem_dev_leg", user_id="u_dev_legacy", organization_id="org_a", role="developer", status="active", joined_at=now),
            Membership(id="mem_viewer", user_id="u_viewer", organization_id="org_a", role="viewer", status="active", joined_at=now),
            Membership(id="mem_viewer_dev", user_id="u_viewer_dev", organization_id="org_a", role="viewer", status="active", joined_at=now),
        ])
        proj_collab = Project(
            id="proj_collab",
            name="Collab Open Project",
            key="COL",
            organization_id="org_a",
            lead_id="u_mgr",
            status="active",
            visibility="organization",
            created_at=now,
            updated_at=now,
        )
        proj_admin_view = Project(
            id="proj_adm_view",
            name="Admin Viewer Scope Project",
            key="AVW",
            organization_id="org_a",
            lead_id="u_owner",
            status="active",
            visibility="organization",
            created_at=now,
            updated_at=now,
        )
        db.add_all([proj_collab, proj_admin_view])
        await db.flush()
        db.add_all([
            ProjectMember(id="pm_col_vdev", project_id="proj_collab", user_id="u_viewer_dev", role="developer", created_at=now),
            ProjectMember(id="pm_pub_mgr_vw", project_id="proj_public", user_id="u_mgr", role="viewer", created_at=now),
            ProjectMember(id="pm_avw_adm", project_id="proj_adm_view", user_id="u_admin", role="viewer", created_at=now),
        ])
        tkt_col = Ticket(
            id="tkt_col",
            ticket_number="TKT-COL-1",
            title="Collab ticket",
            description="Created by outsider assigned to mgr",
            severity="major",
            status="open",
            project_id="proj_collab",
            reporter_id="u_outsider",
            assignee_id="u_mgr",
            created_at=now,
            updated_at=now,
        )
        tkt_pub2 = Ticket(
            id="tkt_pub2",
            ticket_number="TKT-PUB-2",
            title="Public ticket 2",
            description="In proj_public",
            severity="minor",
            status="open",
            project_id="proj_public",
            reporter_id="u_outsider",
            assignee_id="u_outsider",
            created_at=now,
            updated_at=now,
        )
        file_by_emp = ProjectFile(
            id="file_by_emp",
            name="emp_upload.txt",
            file_type="document",
            size_bytes=20,
            file_url="https://cdn.example.com/emp_upload.txt",
            project_id="proj_collab",
            uploader_id="u_emp_legacy",
            created_at=now,
        )
        file_by_viewer_prior = ProjectFile(
            id="file_by_viewer_prior",
            name="viewer_prior_upload.txt",
            file_type="document",
            size_bytes=20,
            file_url="https://cdn.example.com/viewer_prior.txt",
            project_id="proj_collab",
            uploader_id="u_viewer",
            created_at=now,
        )
        file_by_vdev = ProjectFile(
            id="file_by_vdev",
            name="vdev_upload.txt",
            file_type="document",
            size_bytes=20,
            file_url="https://cdn.example.com/vdev.txt",
            project_id="proj_collab",
            uploader_id="u_viewer_dev",
            created_at=now,
        )
        tkt_sec_notif = Ticket(
            id="tkt_sec_notif",
            ticket_number="TKT-SEC-100",
            title="Secret Vault Watch Ticket",
            description="In proj_secret",
            severity="major",
            status="open",
            project_id="proj_secret",
            reporter_id="u_owner",
            assignee_id="u_lead_sec",
            created_at=now,
            updated_at=now,
        )
        notif_revoked = Notification(
            id="notif_sec_lead_revoked",
            user_id="u_lead_sec",
            organization_id="org_a",
            type="ticket_assigned",
            title="Secret Vault Update",
            body="Update on TKT-SEC-100 in TopSecret Vault",
            target_id="tkt_sec_notif",
            target_type="ticket",
            target_route="/workspace/tickets/tkt_sec_notif",
            is_read=False,
            created_at=now,
        )
        db.add_all([tkt_col, tkt_pub2, tkt_sec_notif, file_by_emp, file_by_viewer_prior, file_by_vdev, notif_revoked])
        await db.commit()

    hdr = {
        **h,
        "mgr": make_tok("u_mgr", "manager", "org_a", "mgr@alpha.example.com"),
        "pm_leg": make_tok("u_pm_legacy", "project_manager", "org_a", "pmleg@alpha.example.com"),
        "emp_leg": make_tok("u_emp_legacy", "employee", "org_a", "empleg@alpha.example.com"),
        "dev_leg": make_tok("u_dev_legacy", "developer", "org_a", "devleg@alpha.example.com"),
        "viewer": make_tok("u_viewer", "viewer", "org_a", "viewer@alpha.example.com"),
        "viewer_dev": make_tok("u_viewer_dev", "viewer", "org_a", "vdev@alpha.example.com"),
    }

    # --- 1. Ticket Deletion Policy ---
    # Creator (u_outsider), Assignee (u_mgr), Manager, Team Lead, Viewer -> 403
    for denied in ("outsider", "mgr", "lead_sec", "viewer", "pm_leg"):
        assert (await client.delete("/api/v1/tickets/tkt_col", headers=hdr[denied])).status_code == 403
    # Non-member Admin on restricted tkt_sec -> 404
    assert (await client.delete("/api/v1/tickets/tkt_sec", headers=hdr["admin"])).status_code == 404
    # Authorized Admin deletes open-project ticket -> 200
    assert (await client.delete("/api/v1/tickets/tkt_col", headers=hdr["admin"])).status_code == 200
    # Owner deletes restricted ticket in own org -> 200
    assert (await client.delete("/api/v1/tickets/tkt_sec", headers=hdr["owner"])).status_code == 200

    # --- 2. Project File Deletion Policy ---
    # Non-uploader regular member cannot delete another's file -> 403
    assert (await client.delete("/api/v1/files/file_by_emp", headers=hdr["outsider"])).status_code == 403
    # Read-only org Viewer CANNOT delete even a file they uploaded earlier -> 403
    assert (await client.delete("/api/v1/files/file_by_viewer_prior", headers=hdr["viewer"])).status_code == 403
    # Non-viewer original uploader (u_emp_legacy) CAN delete own file -> 200
    assert (await client.delete("/api/v1/files/file_by_emp", headers=hdr["emp_leg"])).status_code == 200
    # Org Viewer with contributor ProjectMember(role="developer") on proj_collab CAN delete own uploaded file -> 200
    assert (await client.delete("/api/v1/files/file_by_vdev", headers=hdr["viewer_dev"])).status_code == 200
    # Designated Project Lead (u_mgr on proj_collab) CAN delete file -> 200
    assert (await client.delete("/api/v1/files/file_by_viewer_prior", headers=hdr["mgr"])).status_code == 200

    # --- 3. Audit Log Access + Project Activity Preservation ---
    for non_admin in ("mgr", "lead_sec", "outsider", "viewer", "pm_leg", "emp_leg"):
        assert (await client.get("/api/v1/audit-logs/", headers=hdr[non_admin])).status_code == 403
        assert (await client.get("/api/v1/audit-logs/actors", headers=hdr[non_admin])).status_code == 403
        assert (await client.get("/api/v1/audit-logs/summary-legacy", headers=hdr[non_admin])).status_code == 403
        assert (await client.post("/api/v1/audit-logs/export", json={"format": "json"}, headers=hdr[non_admin])).status_code == 403
    assert (await client.get("/api/v1/audit-logs/", headers=hdr["owner"])).status_code == 200
    assert (await client.get("/api/v1/audit-logs/", headers=hdr["admin"])).status_code == 200
    assert (await client.get("/api/v1/projects/proj_public/activity", headers=hdr["outsider"])).status_code == 200

    # --- 4. Viewer Read-Only & Project-Level Role Override ---
    assert (await client.get("/api/v1/projects", headers=hdr["viewer"])).status_code == 200
    assert (await client.get("/api/v1/tickets/tkt_pub2", headers=hdr["viewer"])).status_code == 200
    assert (await client.post("/api/v1/tickets", json={"title": "Viewer block", "description": "no", "severity": "minor", "project_id": "proj_public"}, headers=hdr["viewer"])).status_code == 403
    assert (await client.post("/api/v1/tickets/tkt_pub2/comments", json={"content": "Viewer comment"}, headers=hdr["viewer"])).status_code == 403
    assert (await client.post("/api/v1/discussions?project_id=proj_public", json={"title": "Viewer disc", "content": "No", "category": "general"}, headers=hdr["viewer"])).status_code == 403
    assert (await client.post("/api/v1/tasks", json={"title": "Viewer task", "project_id": "proj_public"}, headers=hdr["viewer"])).status_code == 403
    assert (await client.post("/api/v1/files?project_id=proj_public", json={"name": "v.pdf", "file_url": "https://cdn.example.com/v.pdf"}, headers=hdr["viewer"])).status_code == 403

    # Org Viewer with ProjectMember(role="developer") on proj_collab writes cleanly inside proj_collab ONLY
    r_vdev_tkt = await client.post("/api/v1/tickets", json={"title": "VDev ok", "description": "allowed", "severity": "minor", "project_id": "proj_collab"}, headers=hdr["viewer_dev"])
    assert r_vdev_tkt.status_code == 201
    # Still denied in proj_public where viewer_dev has NO contributor role
    assert (await client.post("/api/v1/tickets", json={"title": "VDev denied", "description": "no", "severity": "minor", "project_id": "proj_public"}, headers=hdr["viewer_dev"])).status_code == 403

    # Manager with explicit ProjectMember(role="viewer") on proj_public is read-only inside proj_public
    assert (await client.post("/api/v1/tickets/tkt_pub2/comments", json={"content": "Blocked proj viewer"}, headers=hdr["mgr"])).status_code == 403
    # Admin with explicit ProjectMember(role="viewer") on proj_adm_view cannot upload file
    assert (await client.post("/api/v1/files?project_id=proj_adm_view", json={"name": "a.pdf", "file_url": "https://cdn.example.com/a.pdf"}, headers=hdr["admin"])).status_code == 403

    # --- 5. Non-member Admin restricted project blocking ---
    assert (await client.patch("/api/v1/projects/proj_secret", json={"name": "Hack"}, headers=hdr["admin"])).status_code == 404
    assert (await client.post("/api/v1/projects/proj_secret/archive", headers=hdr["admin"])).status_code == 404
    assert (await client.delete("/api/v1/projects/proj_secret", headers=hdr["admin"])).status_code == 404
    assert (await client.post("/api/v1/discussions?project_id=proj_secret", json={"title": "Sec", "content": "No", "category": "general"}, headers=hdr["admin"])).status_code == 404

    # --- 6. Legacy Org Role Alignment (Normalized Runtime Parity, Unchanged Persisted DB) ---
    r_pm_me = await client.get("/api/v1/auth/me", headers=hdr["pm_leg"])
    assert r_pm_me.status_code == 200
    assert r_pm_me.json()["role"] == "manager"
    assert (await client.get("/api/v1/auth/me", headers=hdr["emp_leg"])).json()["role"] == "member"
    assert (await client.get("/api/v1/auth/me", headers=hdr["dev_leg"])).json()["role"] == "member"

    # Legacy project_manager can create/archive project just like Manager
    r_pm_proj = await client.post("/api/v1/projects", json={"name": "PM Project", "key": "PMP"}, headers=hdr["pm_leg"])
    assert r_pm_proj.status_code == 201

    # Persisted DB values remain legacy until explicit role update
    async with db_factory() as db:
        assert (await db.get(User, "u_pm_legacy")).role == "project_manager"
        assert (await db.get(User, "u_emp_legacy")).role == "employee"
        assert (await db.get(User, "u_dev_legacy")).role == "developer"

    # --- 7. Restricted Notification Revocation ---
    # Initially u_lead_sec is in proj_secret so notif_sec_lead_revoked is visible
    r_n1 = await client.get("/api/v1/notifications/", headers=hdr["lead_sec"])
    assert any(n["id"] == "notif_sec_lead_revoked" for n in r_n1.json()["items"])

    # Owner revokes u_lead_sec from proj_secret -> cached notification disappears completely + mark-read -> 404
    async with db_factory() as db:
        proj_s = await db.get(Project, "proj_secret")
        proj_s.lead_id = "u_owner"
        pm_s = await db.get(ProjectMember, "pm_sec_lead")
        await db.delete(pm_s)
        await db.commit()

    r_n2 = await client.get("/api/v1/notifications/", headers=hdr["lead_sec"])
    assert not any(n["id"] == "notif_sec_lead_revoked" for n in r_n2.json()["items"])
    assert (await client.patch("/api/v1/notifications/notif_sec_lead_revoked/read", headers=hdr["lead_sec"])).status_code == 404
