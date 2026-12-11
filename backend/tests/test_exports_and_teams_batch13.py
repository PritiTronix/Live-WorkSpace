"""
Isolated Backend Tests: Batch 13 (Excel/PDF/CSV Analytics Exports & Team/Squad Management).

Uses isolated in-memory/temp SQLite databases; never writes to shared Neon PostgreSQL.
"""
from __future__ import annotations

import importlib.util
import io
import sqlite3
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from openpyxl import load_workbook
from sqlalchemy import create_engine, inspect as sa_inspect, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.security import create_access_token, get_password_hash
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import (
    AuditLog,
    AuthSession,
    Membership,
    Organization,
    Project,
    ProjectMember,
    RCARecord,
    Team,
    TeamMember,
    Ticket,
    User,
)


def _hdr(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture()
async def b13_env():
    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
    )
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)

    async def _override_get_db():
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = _override_get_db
    now = datetime.now(timezone.utc)
    pw_hash = get_password_hash("StrongPass123!")

    async with session_factory() as db:
        o1 = Organization(id="org13_a", name="Org Thirteen Alpha", slug="org13-alpha")
        o2 = Organization(id="org13_b", name="Org Thirteen Beta", slug="org13-beta")
        db.add_all([o1, o2])
        await db.flush()

        users = [
            User(id="u13_owner", email="owner13@corp.io", hashed_password=pw_hash, full_name="Owner 13", role="owner", organization_id="org13_a", is_active=True, email_verified=True, onboarding_completed=True, created_at=now),
            User(id="u13_admin", email="admin13@corp.io", hashed_password=pw_hash, full_name="Admin 13", role="admin", organization_id="org13_a", is_active=True, email_verified=True, onboarding_completed=True, created_at=now),
            User(id="u13_member", email="member13@corp.io", hashed_password=pw_hash, full_name="Member 13", role="member", organization_id="org13_a", is_active=True, email_verified=True, onboarding_completed=True, created_at=now),
            User(id="u13_susp", email="susp13@corp.io", hashed_password=pw_hash, full_name="Suspended 13", role="member", organization_id="org13_a", is_active=True, email_verified=True, onboarding_completed=True, created_at=now),
            User(id="u13_b_owner", email="bowner13@corp.io", hashed_password=pw_hash, full_name="Beta Owner", role="owner", organization_id="org13_b", is_active=True, email_verified=True, onboarding_completed=True, created_at=now),
        ]
        db.add_all(users)
        await db.flush()

        db.add_all([
            Membership(user_id="u13_owner", organization_id="org13_a", role="owner", status="active", joined_at=now),
            Membership(user_id="u13_admin", organization_id="org13_a", role="admin", status="active", joined_at=now),
            Membership(user_id="u13_member", organization_id="org13_a", role="member", status="active", joined_at=now),
            Membership(user_id="u13_susp", organization_id="org13_a", role="member", status="suspended", joined_at=now),
            Membership(user_id="u13_b_owner", organization_id="org13_b", role="owner", status="active", joined_at=now),
            AuthSession(id="s13_o", user_id="u13_owner", created_at=now, last_used_at=now, expires_at=now + timedelta(days=1)),
            AuthSession(id="s13_a", user_id="u13_admin", created_at=now, last_used_at=now, expires_at=now + timedelta(days=1)),
            AuthSession(id="s13_m", user_id="u13_member", created_at=now, last_used_at=now, expires_at=now + timedelta(days=1)),
            AuthSession(id="s13_s", user_id="u13_susp", created_at=now, last_used_at=now, expires_at=now + timedelta(days=1)),
            AuthSession(id="s13_b", user_id="u13_b_owner", created_at=now, last_used_at=now, expires_at=now + timedelta(days=1)),
        ])

        p_open = Project(id="p13_open", name="Open Workspace", key="OPN13", organization_id="org13_a", lead_id="u13_owner", visibility="organization", created_at=now, updated_at=now)
        p_rest = Project(id="p13_rest", name="Secret Vault", key="SEC13", organization_id="org13_a", lead_id="u13_owner", visibility="restricted", created_at=now, updated_at=now)
        p_b = Project(id="p13_b", name="Beta Project", key="BET13", organization_id="org13_b", lead_id="u13_b_owner", visibility="organization", created_at=now, updated_at=now)
        db.add_all([p_open, p_rest, p_b])
        await db.flush()
        db.add(ProjectMember(project_id="p13_rest", user_id="u13_owner", role="owner"))

        # Tickets: recent blocker w/ formula payload, older minor open ticket, restricted ticket, foreign-org ticket
        t_formula = Ticket(
            id="tkt13_1",
            ticket_number="TKT-1301",
            title='=HYPERLINK("http://evil.example","Click")',
            description="Formula injection payload",
            severity="blocker",
            status="wip",
            project_id="p13_open",
            assignee_id="u13_member",
            reporter_id="u13_owner",
            rca_trigger=" +CMD|'/C calc'!A0",
            rca_mitigation="-SUM(1,2)",
            created_at=now - timedelta(hours=2),
            first_response_at=now - timedelta(hours=1, minutes=50),
            deadline=now + timedelta(hours=4),
        )
        t_old = Ticket(
            id="tkt13_2",
            ticket_number="TKT-1302",
            title="Legacy <Minor> Café — \x07 Note & Details",
            description="Older minor ticket",
            severity="minor",
            status="resolved",
            project_id="p13_open",
            assignee_id="u13_member",
            reporter_id="u13_owner",
            created_at=now - timedelta(days=10),
            resolved_at=now - timedelta(days=9),
        )
        t_sec = Ticket(
            id="tkt13_sec",
            ticket_number="TKT-SEC-13",
            title="Confidential Restricted Ticket",
            severity="critical",
            status="open",
            project_id="p13_rest",
            assignee_id="u13_owner",
            reporter_id="u13_owner",
            created_at=now - timedelta(hours=1),
        )
        t_b = Ticket(
            id="tkt13_b",
            ticket_number="TKT-BETA-13",
            title="Foreign Tenant Ticket",
            severity="blocker",
            status="open",
            project_id="p13_b",
            assignee_id="u13_b_owner",
            reporter_id="u13_b_owner",
            created_at=now - timedelta(hours=1),
        )
        db.add_all([t_formula, t_old, t_sec, t_b])
        await db.flush()

        db.add(
            RCARecord(
                id="rca13_1",
                ticket_id="tkt13_1",
                organization_id="org13_a",
                author_id="u13_owner",
                title="RCA for Formula Ticket",
                root_cause="DNS misconfiguration",
                immediate_mitigation="Reverted resolver config",
                impact_summary="Elevated latency",
                status="approved",
                created_at=now,
                updated_at=now,
            )
        )
        await db.commit()

    tokens = {
        "owner": create_access_token("u13_owner", role="owner", org_id="org13_a", email="owner13@corp.io", session_id="s13_o", token_version=0),
        "admin": create_access_token("u13_admin", role="admin", org_id="org13_a", email="admin13@corp.io", session_id="s13_a", token_version=0),
        "member": create_access_token("u13_member", role="member", org_id="org13_a", email="member13@corp.io", session_id="s13_m", token_version=0),
        "susp": create_access_token("u13_susp", role="member", org_id="org13_a", email="susp13@corp.io", session_id="s13_s", token_version=0),
        "b_owner": create_access_token("u13_b_owner", role="owner", org_id="org13_b", email="bowner13@corp.io", session_id="s13_b", token_version=0),
    }

    try:
        yield {"engine": engine, "session_factory": session_factory, "tokens": tokens}
    finally:
        app.dependency_overrides.clear()
        await engine.dispose()


def test_migration_029_upgrade_downgrade_isolated_sqlite(tmp_path):
    """Verify migration 029 upgrades cleanly from 028, enforces unique constraints, and downgrades cleanly."""
    spec = importlib.util.spec_from_file_location(
        "mig_029",
        "backend/migrations/versions/029_add_teams_and_team_members.py",
    )
    mig_029 = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mig_029)

    from alembic.operations import Operations
    from alembic.runtime.migration import MigrationContext

    db_file = tmp_path / "mig029.db"
    sync_engine = create_engine(f"sqlite:///{db_file.as_posix()}")
    try:
        with sync_engine.begin() as conn:
            conn.execute(text("CREATE TABLE organizations (id VARCHAR(36) PRIMARY KEY)"))
            conn.execute(text("CREATE TABLE users (id VARCHAR(36) PRIMARY KEY)"))
            conn.execute(text("INSERT INTO organizations (id) VALUES ('org_1'), ('org_2')"))
            conn.execute(text("INSERT INTO users (id) VALUES ('u_1'), ('u_2')"))

            ctx = MigrationContext.configure(conn)
            with Operations.context(ctx):
                mig_029.upgrade()

            insp = sa_inspect(conn)
            assert insp.has_table("teams")
            assert insp.has_table("team_members")

            now = datetime.now(timezone.utc)
            conn.execute(
                text("INSERT INTO teams (id, organization_id, name, created_at) VALUES ('t1', 'org_1', 'Platform', :now)"),
                {"now": now},
            )
            # Duplicate case-insensitive name in same org blocked
            with pytest.raises(IntegrityError):
                conn.execute(
                    text("INSERT INTO teams (id, organization_id, name, created_at) VALUES ('t2', 'org_1', 'platform', :now)"),
                    {"now": now},
                )

            # Same name in different org allowed
            conn.execute(
                text("INSERT INTO teams (id, organization_id, name, created_at) VALUES ('t3', 'org_2', 'platform', :now)"),
                {"now": now},
            )
            conn.execute(
                text("INSERT INTO team_members (id, team_id, user_id, organization_id, created_at) VALUES ('tm1', 't1', 'u_1', 'org_1', :now)"),
                {"now": now},
            )
            # Duplicate team membership blocked
            with pytest.raises(IntegrityError):
                conn.execute(
                    text("INSERT INTO team_members (id, team_id, user_id, organization_id, created_at) VALUES ('tm2', 't1', 'u_1', 'org_1', :now)"),
                    {"now": now},
                )

            with Operations.context(ctx):
                mig_029.downgrade()
            insp_after = sa_inspect(conn)
            assert not insp_after.has_table("team_members")
            assert not insp_after.has_table("teams")
    finally:
        sync_engine.dispose()


@pytest.mark.anyio
async def test_analytics_csv_xlsx_pdf_exports_security_filters_and_formula_safety(b13_env):
    tokens = b13_env["tokens"]
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        # 1. XLSX export as Admin (excludes restricted TKT-SEC-13 & foreign TKT-BETA-13; sanitizes formulas)
        r_xlsx = await client.post(
            "/api/v1/analytics/export",
            headers=_hdr(tokens["admin"]),
            json={
                "format": "xlsx",
                "report_type": "full",
                "time_horizon": "30d",
                "include_sla_audit": True,
                "include_rca_breakdown": True,
                "include_workload_charts": True,
            },
        )
        assert r_xlsx.status_code == 200
        assert "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" in r_xlsx.headers["content-type"]
        assert r_xlsx.content.startswith(b"PK\x03\x04")

        wb = load_workbook(io.BytesIO(r_xlsx.content))
        assert "Executive Summary" in wb.sheetnames
        assert "Ticket Register" in wb.sheetnames
        assert "Team Workload" in wb.sheetnames

        reg_ws = wb["Ticket Register"]
        all_reg_vals = [
            str(c.value)
            for row in reg_ws.iter_rows(min_row=4)
            for c in row
            if c.value is not None
        ]
        assert "TKT-1301" in all_reg_vals
        assert "TKT-1302" in all_reg_vals
        assert "TKT-SEC-13" not in all_reg_vals
        assert "TKT-BETA-13" not in all_reg_vals

        # Verify formula injection neutralization & explicit string type
        formula_cells = [c for row in reg_ws.iter_rows(min_row=5) for c in row if c.value and "HYPERLINK" in str(c.value)]
        assert len(formula_cells) == 1
        assert str(formula_cells[0].value).startswith("'=")
        assert formula_cells[0].data_type == "s"

        cmd_cells = [c for row in reg_ws.iter_rows(min_row=5) for c in row if c.value and "CMD|" in str(c.value)]
        assert len(cmd_cells) == 1
        assert str(cmd_cells[0].value).startswith("' +CMD")

        # 2. Time horizon + severity filtering actually restricts exported rows
        r_today = await client.post(
            "/api/v1/analytics/export",
            headers=_hdr(tokens["admin"]),
            json={"format": "xlsx", "report_type": "tickets", "time_horizon": "today"},
        )
        assert r_today.status_code == 200
        wb_today = load_workbook(io.BytesIO(r_today.content))
        today_vals = [str(c.value) for row in wb_today["Ticket Register"].iter_rows() for c in row if c.value]
        assert "TKT-1301" in today_vals
        assert "TKT-1302" not in today_vals  # 10 days old excluded from "today"

        # 3. Empty data export returns valid XLSX/PDF without error
        r_empty_xlsx = await client.post(
            "/api/v1/analytics/export",
            headers=_hdr(tokens["admin"]),
            json={"format": "xlsx", "time_horizon": "today", "severity": "minor"},
        )
        assert r_empty_xlsx.status_code == 200
        wb_empty = load_workbook(io.BytesIO(r_empty_xlsx.content))
        empty_text = " ".join(str(c.value) for row in wb_empty["Ticket Register"].iter_rows() for c in row if c.value)
        assert "No matching records found" in empty_text

        # 4. PDF export (as Owner includes restricted TKT-SEC-13; contains real %PDF bytes)
        r_pdf = await client.post(
            "/api/v1/analytics/export",
            headers=_hdr(tokens["owner"]),
            json={"format": "pdf", "report_type": "sla_rca", "time_horizon": "30d"},
        )
        assert r_pdf.status_code == 200
        assert r_pdf.headers["content-type"] == "application/pdf"
        assert r_pdf.content.startswith(b"%PDF-")

        # 5. CSV export preserved + sanitized + UTF-8 BOM + workload report_type supported
        r_csv = await client.post(
            "/api/v1/analytics/export",
            headers=_hdr(tokens["admin"]),
            json={"format": "csv", "report_type": "full", "time_horizon": "30d"},
        )
        assert r_csv.status_code == 200
        assert r_csv.content.startswith(b"\xef\xbb\xbf")
        assert "TKT-1301" in r_csv.text
        assert "Café" in r_csv.text
        assert "'=HYPERLINK" in r_csv.text
        assert "TKT-SEC-13" not in r_csv.text

        r_wl_xlsx = await client.post(
            "/api/v1/analytics/export",
            headers=_hdr(tokens["admin"]),
            json={"format": "xlsx", "report_type": "workload", "time_horizon": "30d"},
        )
        assert r_wl_xlsx.status_code == 200
        wb_wl = load_workbook(io.BytesIO(r_wl_xlsx.content))
        assert "Team Workload" in wb_wl.sheetnames
        assert "Ticket Register" not in wb_wl.sheetnames

        # 6. Admin cannot export restricted project directly (404); suspended user blocked (403)
        r_probe = await client.post(
            "/api/v1/analytics/export",
            headers=_hdr(tokens["admin"]),
            json={"format": "pdf", "project_id": "p13_rest"},
        )
        assert r_probe.status_code == 404

        r_susp = await client.post(
            "/api/v1/analytics/export",
            headers=_hdr(tokens["susp"]),
            json={"format": "xlsx"},
        )
        assert r_susp.status_code == 403


@pytest.mark.anyio
async def test_team_squad_crud_members_rbac_isolation_and_no_privilege_escalation(b13_env):
    tokens = b13_env["tokens"]
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        # 1. Member/Suspended cannot create squads (403); Owner & Admin can
        assert (
            await client.post("/api/v1/teams", headers=_hdr(tokens["member"]), json={"name": "Unauthorized Squad"})
        ).status_code == 403
        assert (
            await client.post("/api/v1/teams", headers=_hdr(tokens["susp"]), json={"name": "Susp Squad"})
        ).status_code == 403

        # 2. Admin creates persistent squad with designated lead + duplicate member IDs deduplicated
        r_create = await client.post(
            "/api/v1/teams",
            headers=_hdr(tokens["admin"]),
            json={
                "name": "Core Infrastructure",
                "description": "Cloud platform & SRE reliability",
                "lead_id": "u13_owner",
                "member_ids": ["u13_member", "u13_member", "u13_owner"],
            },
        )
        assert r_create.status_code == 201
        squad = r_create.json()
        team_id = squad["id"]
        assert squad["name"] == "Core Infrastructure"
        assert squad["lead_id"] == "u13_owner"
        assert squad["member_count"] == 2
        assert {m["user_id"] for m in squad["members"]} == {"u13_owner", "u13_member"}

        # 3. Duplicate team name in same org (case-insensitive) -> 409; same name in Org B -> 201
        r_dup_name = await client.post(
            "/api/v1/teams",
            headers=_hdr(tokens["owner"]),
            json={"name": "core infrastructure"},
        )
        assert r_dup_name.status_code == 409
        assert r_dup_name.json()["error"]["code"] == "duplicate_team_name"

        r_other_org = await client.post(
            "/api/v1/teams",
            headers=_hdr(tokens["b_owner"]),
            json={"name": "Core Infrastructure"},
        )
        assert r_other_org.status_code == 201

        # 4. Cannot add suspended or cross-org users to team -> 400
        assert (
            await client.post(
                f"/api/v1/teams/{team_id}/members",
                headers=_hdr(tokens["admin"]),
                json={"user_ids": ["u13_susp"]},
            )
        ).status_code == 400
        assert (
            await client.post(
                f"/api/v1/teams/{team_id}/members",
                headers=_hdr(tokens["admin"]),
                json={"user_ids": ["u13_b_owner"]},
            )
        ).status_code == 400

        # 5. Duplicate membership rejected cleanly -> 409
        r_dup_mem = await client.post(
            f"/api/v1/teams/{team_id}/members",
            headers=_hdr(tokens["admin"]),
            json={"user_ids": ["u13_member"]},
        )
        assert r_dup_mem.status_code == 409
        assert r_dup_mem.json()["error"]["code"] == "duplicate_team_member"

        # Add admin to team, then edit team lead & description
        r_add = await client.post(
            f"/api/v1/teams/{team_id}/members",
            headers=_hdr(tokens["admin"]),
            json={"user_ids": ["u13_admin"]},
        )
        assert r_add.status_code == 200
        assert r_add.json()["member_count"] == 3

        # Designated lead cannot be removed before reassigning lead -> 400
        assert (
            await client.delete(f"/api/v1/teams/{team_id}/members/u13_owner", headers=_hdr(tokens["admin"]))
        ).status_code == 400

        # Reassign lead to admin, then remove previous owner cleanly without deleting User/Membership
        r_upd = await client.patch(
            f"/api/v1/teams/{team_id}",
            headers=_hdr(tokens["admin"]),
            json={"lead_id": "u13_admin", "description": "Updated Cloud & Reliability"},
        )
        assert r_upd.status_code == 200
        assert r_upd.json()["lead_id"] == "u13_admin"

        r_rem = await client.delete(f"/api/v1/teams/{team_id}/members/u13_owner", headers=_hdr(tokens["admin"]))
        assert r_rem.status_code == 200
        assert {m["user_id"] for m in r_rem.json()["members"]} == {"u13_admin", "u13_member"}

        # 6. Member can list/view squads in own org (200), cross-org returns 404, member cannot edit
        r_list = await client.get("/api/v1/teams", headers=_hdr(tokens["member"]))
        assert r_list.status_code == 200
        assert len(r_list.json()) == 1
        assert (await client.get(f"/api/v1/teams/{team_id}", headers=_hdr(tokens["b_owner"]))).status_code == 404
        assert (
            await client.patch(f"/api/v1/teams/{team_id}", headers=_hdr(tokens["member"]), json={"name": "Hijack"})
        ).status_code == 403

        # 7. Critical security check: Team membership NEVER grants restricted project access or elevates role
        assert (await client.get("/api/v1/projects/p13_rest", headers=_hdr(tokens["member"]))).status_code == 404
        me_res = await client.get("/api/v1/auth/me", headers=_hdr(tokens["member"]))
        assert me_res.status_code == 200
        assert me_res.json()["role"] == "member"
