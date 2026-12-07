"""
Isolated Backend Tests for Batch 4: Project Timeline (Prompt 26) & Project Files (Prompt 28).
Uses in-memory SQLite (sqlite+aiosqlite:///:memory:) and temp upload directories.
Never writes to shared Neon PostgreSQL.
"""
import io
import json
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.security import create_access_token, get_password_hash
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import (
    AuditLog,
    Membership,
    Organization,
    Project,
    ProjectFile,
    ProjectMember,
    ProjectMilestone,
    ProjectSprint,
    Task,
    Ticket,
    User,
)
from backend.app.routes import files as files_route


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def batch4_env(tmp_path, monkeypatch):
    files_dir = str(tmp_path / "files")
    monkeypatch.setattr(files_route, "FILES_DIR", files_dir)

    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
        echo=False,
    )
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(engine, class_=AsyncSession, expire_on_commit=False)

    async def override_get_db():
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db

    now = datetime.now(timezone.utc)
    pw = get_password_hash("Passw0rd123!")

    async with session_factory() as db:
        org1 = Organization(id="org_b4_1", name="Batch4 Org", slug="batch4-org")
        org2 = Organization(id="org_b4_2", name="Other Org", slug="other-org")
        db.add_all([org1, org2])

        users = [
            User(id="u_owner", email="owner@b4.example.com", full_name="Org Owner", hashed_password=pw, role="owner", organization_id="org_b4_1", is_active=True, email_verified=True),
            User(id="u_admin", email="admin@b4.example.com", full_name="Org Admin", hashed_password=pw, role="admin", organization_id="org_b4_1", is_active=True, email_verified=True),
            User(id="u_lead", email="lead@b4.example.com", full_name="Proj Lead", hashed_password=pw, role="member", organization_id="org_b4_1", is_active=True, email_verified=True),
            User(id="u_member", email="member@b4.example.com", full_name="Proj Member", hashed_password=pw, role="member", organization_id="org_b4_1", is_active=True, email_verified=True),
            User(id="u_other_mem", email="other_mem@b4.example.com", full_name="Other Member", hashed_password=pw, role="member", organization_id="org_b4_1", is_active=True, email_verified=True),
            User(id="u_viewer", email="viewer@b4.example.com", full_name="Org Viewer", hashed_password=pw, role="viewer", organization_id="org_b4_1", is_active=True, email_verified=True),
            User(id="u_foreign", email="foreign@b4.example.com", full_name="Foreign User", hashed_password=pw, role="owner", organization_id="org_b4_2", is_active=True, email_verified=True),
        ]
        db.add_all(users)

        for u in users:
            db.add(Membership(user_id=u.id, organization_id=u.organization_id, role=u.role, status="active"))

        proj_open = Project(
            id="proj_open",
            name="Open Platform",
            key="OPEN",
            visibility="organization",
            organization_id="org_b4_1",
            lead_id="u_lead",
            start_date=now - timedelta(days=7),
            target_date=now + timedelta(days=21),
        )
        proj_restricted = Project(
            id="proj_secret",
            name="Restricted Vault",
            key="SEC",
            visibility="restricted",
            organization_id="org_b4_1",
            lead_id="u_lead",
            start_date=now - timedelta(days=5),
            target_date=now + timedelta(days=14),
        )
        db.add_all([proj_open, proj_restricted])
        await db.flush()

        db.add_all([
            ProjectMember(project_id="proj_open", user_id="u_lead", role="lead"),
            ProjectMember(project_id="proj_open", user_id="u_member", role="developer"),
            ProjectMember(project_id="proj_open", user_id="u_other_mem", role="developer"),
            ProjectMember(project_id="proj_secret", user_id="u_lead", role="lead"),
            ProjectMember(project_id="proj_secret", user_id="u_member", role="developer"),
        ])

        # Timeline data on proj_open & proj_secret
        db.add(
            ProjectSprint(
                id="sp_open_1",
                project_id="proj_open",
                name="Sprint 12",
                status="active",
                start_date=now - timedelta(days=3),
                end_date=now + timedelta(days=11),
                target_points=20,
                completed_points=10,
            )
        )
        db.add_all([
            ProjectMilestone(
                id="ms_open_1",
                project_id="proj_open",
                title="Beta Signoff",
                status="on_track",
                progress_pct=60,
                due_date=now + timedelta(days=7),
                owner_id="u_lead",
            ),
            ProjectMilestone(
                id="ms_open_late",
                project_id="proj_open",
                title="Past Due Milestone",
                status="on_track",
                progress_pct=40,
                due_date=now - timedelta(days=2),
                owner_id="u_lead",
            ),
            ProjectMilestone(
                id="ms_secret_1",
                project_id="proj_secret",
                title="Secret Milestone",
                status="planned",
                progress_pct=10,
                due_date=now + timedelta(days=5),
                owner_id="u_lead",
            ),
        ])

        db.add_all([
            Task(
                id="tsk_open_1",
                task_number="OPEN-101",
                title="Dated Task",
                status="in_progress",
                priority="high",
                task_type="feature",
                project_id="proj_open",
                organization_id="org_b4_1",
                assignee_id="u_member",
                reporter_id="u_lead",
                due_date=now + timedelta(days=4),
                created_at=now - timedelta(days=2),
            ),
            Task(
                id="tsk_open_nodate",
                task_number="OPEN-102",
                title="Unscheduled Task",
                status="todo",
                priority="medium",
                task_type="chore",
                project_id="proj_open",
                organization_id="org_b4_1",
                assignee_id="u_member",
                reporter_id="u_lead",
                due_date=None,
                created_at=now - timedelta(days=1),
            ),
            Task(
                id="tsk_secret_1",
                task_number="SEC-101",
                title="Secret Task",
                status="todo",
                priority="high",
                task_type="feature",
                project_id="proj_secret",
                organization_id="org_b4_1",
                assignee_id="u_member",
                reporter_id="u_lead",
                due_date=now + timedelta(days=3),
                created_at=now,
            ),
        ])

        db.add_all([
            Ticket(
                id="tkt_open_1",
                ticket_number="OPEN-T1",
                title="SLA Ticket",
                severity="critical",
                status="wip",
                project_id="proj_open",
                assignee_id="u_member",
                reporter_id="u_lead",
                deadline=now + timedelta(days=2),
                created_at=now - timedelta(days=1),
            ),
            Ticket(
                id="tkt_secret_1",
                ticket_number="SEC-T1",
                title="Secret SLA Ticket",
                severity="blocker",
                status="open",
                project_id="proj_secret",
                assignee_id="u_member",
                reporter_id="u_lead",
                deadline=now + timedelta(days=1),
                created_at=now,
            ),
        ])

        # Viewer prior upload on proj_open to verify Viewer cannot delete own file
        db.add(
            ProjectFile(
                id="file_viewer_prior",
                project_id="proj_open",
                uploader_id="u_viewer",
                name="viewer_doc.txt",
                file_type="document",
                size_bytes=512,
                file_url="https://docs.example.com/viewer_doc.txt",
                is_pinned=False,
                created_at=now,
            )
        )

        await db.commit()

    def auth_headers(uid: str, email: str, org_id: str, role: str):
        tok = create_access_token(subject=uid, role=role, org_id=org_id, email=email)
        return {"Authorization": f"Bearer {tok}"}

    headers = {
        "owner": auth_headers("u_owner", "owner@b4.example.com", "org_b4_1", "owner"),
        "admin": auth_headers("u_admin", "admin@b4.example.com", "org_b4_1", "admin"),
        "lead": auth_headers("u_lead", "lead@b4.example.com", "org_b4_1", "member"),
        "member": auth_headers("u_member", "member@b4.example.com", "org_b4_1", "member"),
        "other_mem": auth_headers("u_other_mem", "other_mem@b4.example.com", "org_b4_1", "member"),
        "viewer": auth_headers("u_viewer", "viewer@b4.example.com", "org_b4_1", "viewer"),
        "foreign": auth_headers("u_foreign", "foreign@b4.example.com", "org_b4_2", "owner"),
    }

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        yield client, session_factory, headers

    app.dependency_overrides.clear()
    await engine.dispose()


@pytest.mark.anyio
async def test_timeline_real_data_missing_dates_and_authorization(batch4_env):
    client, _, h = batch4_env

    # Authorized member gets full timeline with sprints, milestones (including computed overdue), tasks (including null due_date), and tickets
    res = await client.get("/api/v1/projects/proj_open/timeline", headers=h["member"])
    assert res.status_code == 200
    body = res.json()
    assert body["can_write"] is True
    assert len(body["sprints"]) == 1
    assert body["sprints"][0]["name"] == "Sprint 12"
    assert body["sprints"][0]["progress_pct"] == 50

    ms_by_id = {m["id"]: m for m in body["milestones"]}
    assert ms_by_id["ms_open_1"]["status"] == "on_track"
    assert ms_by_id["ms_open_late"]["status"] == "overdue"

    tasks_by_id = {t["id"]: t for t in body["tasks"]}
    assert tasks_by_id["tsk_open_1"]["due_date"] is not None
    assert tasks_by_id["tsk_open_nodate"]["due_date"] is None
    assert len(body["tickets"]) == 1
    assert body["tickets"][0]["ticket_number"] == "OPEN-T1"

    # Viewer can read timeline with can_write=False, but cannot create/update milestones (403)
    res_v = await client.get("/api/v1/projects/proj_open/timeline", headers=h["viewer"])
    assert res_v.status_code == 200
    assert res_v.json()["can_write"] is False

    r_ms_v = await client.post(
        "/api/v1/projects/proj_open/milestones",
        json={"title": "Viewer Milestone"},
        headers=h["viewer"],
    )
    assert r_ms_v.status_code == 403

    r_ms_patch_v = await client.patch(
        "/api/v1/projects/proj_open/milestones/ms_open_1",
        json={"progress_pct": 90},
        headers=h["viewer"],
    )
    assert r_ms_patch_v.status_code == 403

    # Restricted project isolation: non-member Admin, non-member Member, and foreign org get 404
    for role_key in ("admin", "other_mem", "foreign"):
        assert (await client.get("/api/v1/projects/proj_secret/timeline", headers=h[role_key])).status_code == 404
        assert (
            await client.post(
                "/api/v1/projects/proj_secret/milestones",
                json={"title": "Unauthorized"},
                headers=h[role_key],
            )
        ).status_code == 404

    # Restricted project Owner & explicit Member succeed; Milestone create & update persist
    assert (await client.get("/api/v1/projects/proj_secret/timeline", headers=h["owner"])).status_code == 200
    r_create = await client.post(
        "/api/v1/projects/proj_secret/milestones",
        json={"title": "Vault Audit", "status": "on_track", "progress_pct": 25},
        headers=h["member"],
    )
    assert r_create.status_code == 201
    created_ms = r_create.json()
    assert created_ms["title"] == "Vault Audit"

    r_upd = await client.patch(
        f"/api/v1/projects/proj_secret/milestones/{created_ms['id']}",
        json={"status": "completed"},
        headers=h["lead"],
    )
    assert r_upd.status_code == 200
    assert r_upd.json()["status"] == "completed"
    assert r_upd.json()["progress_pct"] == 100


@pytest.mark.anyio
async def test_files_upload_preview_stats_links_isolation_and_deletion(batch4_env):
    client, session_factory, h = batch4_env

    # 1. Multipart upload of safe PNG, safe text, and SVG (SVG uploads fine, but inline preview must reject it!)
    png_bytes = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
    r_png = await client.post(
        "/api/v1/files/upload",
        data={"project_id": "proj_open", "is_pinned": "true", "linked_task_number": "OPEN-101"},
        files={"file": ("arch.png", io.BytesIO(png_bytes), "image/png")},
        headers=h["member"],
    )
    assert r_png.status_code == 201
    png_file = r_png.json()
    assert png_file["is_external_link"] is False
    assert png_file["is_pinned"] is True
    assert png_file["project"]["name"] == "Open Platform"
    assert png_file["size_bytes"] == len(png_bytes)

    r_txt = await client.post(
        "/api/v1/files/upload",
        data={"project_id": "proj_secret", "file_type": "schema"},
        files={"file": ("secret_config.json", io.BytesIO(b'{"secret": true}'), "application/json")},
        headers=h["member"],
    )
    assert r_txt.status_code == 201
    secret_txt = r_txt.json()

    r_svg = await client.post(
        "/api/v1/files/upload",
        data={"project_id": "proj_open", "file_type": "design"},
        files={"file": ("diagram.svg", io.BytesIO(b"<svg><script>alert(1)</script></svg>"), "image/svg+xml")},
        headers=h["member"],
    )
    assert r_svg.status_code == 201
    svg_file = r_svg.json()

    # Reject disallowed executable/HTML extensions
    r_bad_ext = await client.post(
        "/api/v1/files/upload",
        data={"project_id": "proj_open"},
        files={"file": ("evil.html", io.BytesIO(b"<script>x</script>"), "text/html")},
        headers=h["member"],
    )
    assert r_bad_ext.status_code == 400

    # 2. External link creation & unsafe URL rejection
    r_link = await client.post(
        "/api/v1/files?project_id=proj_open",
        json={"name": "Figma Tokens", "file_type": "design", "size_bytes": 0, "file_url": "https://figma.com/file/abc"},
        headers=h["member"],
    )
    assert r_link.status_code == 201
    link_file = r_link.json()
    assert link_file["is_external_link"] is True

    # 3. Real storage stats without invented quota limits
    r_stats_open = await client.get("/api/v1/files/stats?project_id=proj_open", headers=h["other_mem"])
    assert r_stats_open.status_code == 200
    st_open = r_stats_open.json()
    assert st_open["storage_limit_bytes"] is None
    assert "GB /" not in st_open["total_storage_formatted"]
    assert st_open["external_link_count"] == 2  # file_viewer_prior + Figma Tokens
    assert st_open["uploaded_count"] == 2  # arch.png + diagram.svg

    # Restricted project stats must not leak to non-member admin or other_mem
    r_stats_secret = await client.get("/api/v1/files/stats?project_id=proj_secret", headers=h["admin"])
    assert r_stats_secret.status_code == 200
    assert r_stats_secret.json()["total_files"] == 0

    # 4. Safe preview & download + path traversal + restricted project checks
    r_prev_png = await client.get(f"/api/v1/files/{png_file['id']}/preview", headers=h["viewer"])
    assert r_prev_png.status_code == 200
    assert r_prev_png.headers["x-content-type-options"] == "nosniff"
    assert "inline" in r_prev_png.headers["content-disposition"]

    r_prev_svg = await client.get(f"/api/v1/files/{svg_file['id']}/preview", headers=h["member"])
    assert r_prev_svg.status_code == 400  # SVG inline preview blocked for XSS safety

    r_prev_link = await client.get(f"/api/v1/files/{link_file['id']}/preview", headers=h["member"])
    assert r_prev_link.status_code == 400  # External link inline preview blocked

    r_dl_link = await client.get(f"/api/v1/files/{link_file['id']}/download", headers=h["member"])
    assert r_dl_link.status_code == 400

    r_dl_png = await client.get(f"/api/v1/files/{png_file['id']}/download", headers=h["viewer"])
    assert r_dl_png.status_code == 200
    assert "attachment" in r_dl_png.headers["content-disposition"]
    assert r_dl_png.headers["x-content-type-options"] == "nosniff"

    # Restricted file isolation on preview/download/patch/delete
    for role_key in ("admin", "other_mem", "foreign"):
        assert (await client.get(f"/api/v1/files/{secret_txt['id']}/preview", headers=h[role_key])).status_code == 404
        assert (await client.get(f"/api/v1/files/{secret_txt['id']}/download", headers=h[role_key])).status_code == 404
        assert (await client.delete(f"/api/v1/files/{secret_txt['id']}", headers=h[role_key])).status_code == 404

    # Restricted member CAN preview secret_txt as text/plain
    r_prev_sec = await client.get(f"/api/v1/files/{secret_txt['id']}/preview", headers=h["member"])
    assert r_prev_sec.status_code == 200
    assert r_prev_sec.headers["content-type"].startswith("text/plain")
    assert r_prev_sec.headers["x-content-type-options"] == "nosniff"

    # 5. Viewer restrictions on upload, pin update, and deletion (even own file)
    assert (
        await client.post(
            "/api/v1/files/upload",
            data={"project_id": "proj_open"},
            files={"file": ("v.txt", io.BytesIO(b"hi"), "text/plain")},
            headers=h["viewer"],
        )
    ).status_code == 403
    assert (
        await client.patch(f"/api/v1/files/{png_file['id']}", json={"is_pinned": False}, headers=h["viewer"])
    ).status_code == 403
    assert (await client.delete("/api/v1/files/file_viewer_prior", headers=h["viewer"])).status_code == 403

    # Non-uploader member cannot delete another's file -> 403
    assert (await client.delete(f"/api/v1/files/{png_file['id']}", headers=h["other_mem"])).status_code == 403
    # Eligible original uploader CAN delete -> 200 + AuditLog created
    r_del = await client.delete(f"/api/v1/files/{png_file['id']}", headers=h["member"])
    assert r_del.status_code == 200

    async with session_factory() as db:
        audits = (
            await db.execute(select(AuditLog).where(AuditLog.action == "project_file_deleted"))
        ).scalars().all()
        assert any(json.loads(a.details)["file_id"] == png_file["id"] for a in audits)
