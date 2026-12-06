"""
Isolated Backend Tests: Batch 1A Workspace Settings.
Uses an in-memory SQLite database (sqlite+aiosqlite:///:memory:) and temporary directory for logos.
Never connects to or writes against the shared Neon PostgreSQL database.
"""
import io
import uuid
from datetime import datetime, timezone

import httpx
import pytest
from PIL import Image
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from backend.app.core.security import create_access_token, get_password_hash
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import AuditLog, Membership, Organization, User, WorkspaceSetting
from backend.app.routes import settings as settings_route


def _make_png_bytes(color=(96, 64, 240)) -> bytes:
    buf = io.BytesIO()
    img = Image.new("RGB", (64, 64), color=color)
    img.save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def isolated_env(tmp_path, monkeypatch):
    logo_dir = tmp_path / "org_logos"
    logo_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(settings_route, "ORG_LOGOS_DIR", str(logo_dir))

    engine = create_async_engine("sqlite+aiosqlite:///:memory:", echo=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)

    async def override_get_db():
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db

    now = datetime.now(timezone.utc)
    async with session_factory() as db:
        org_a = Organization(
            id="org_alpha",
            name="Alpha Operations",
            slug="alpha-ops",
            industry="technology",
            size_range="11-50",
            plan="enterprise",
            created_at=now,
            updated_at=now,
        )
        org_b = Organization(
            id="org_beta",
            name="Beta Systems",
            slug="beta-systems",
            industry="finance",
            size_range="51-200",
            plan=None,
            created_at=now,
            updated_at=now,
        )
        db.add_all([org_a, org_b])
        await db.flush()

        pw_hash = get_password_hash("TestPass123!")
        owner_a = User(
            id="usr_owner_a",
            email="owner@alpha.example.com",
            hashed_password=pw_hash,
            full_name="Alpha Owner",
            role="owner",
            is_active=True,
            email_verified=True,
            onboarding_completed=True,
            organization_id="org_alpha",
            created_at=now,
        )
        admin_a = User(
            id="usr_admin_a",
            email="admin@alpha.example.com",
            hashed_password=pw_hash,
            full_name="Alpha Admin",
            role="admin",
            is_active=True,
            email_verified=True,
            onboarding_completed=True,
            organization_id="org_alpha",
            created_at=now,
        )
        member_a = User(
            id="usr_member_a",
            email="member@alpha.example.com",
            hashed_password=pw_hash,
            full_name="Alpha Member",
            role="member",
            is_active=True,
            email_verified=True,
            onboarding_completed=True,
            organization_id="org_alpha",
            created_at=now,
        )
        owner_b = User(
            id="usr_owner_b",
            email="owner@beta.example.com",
            hashed_password=pw_hash,
            full_name="Beta Owner",
            role="owner",
            is_active=True,
            email_verified=True,
            onboarding_completed=True,
            organization_id="org_beta",
            created_at=now,
        )
        no_org_user = User(
            id="usr_noorg",
            email="noorg@pending.example.com",
            hashed_password=pw_hash,
            full_name="Pending Onboarding",
            role="member",
            is_active=True,
            email_verified=True,
            onboarding_completed=False,
            organization_id=None,
            created_at=now,
        )
        db.add_all([owner_a, admin_a, member_a, owner_b, no_org_user])
        await db.flush()

        db.add_all([
            Membership(id="mem_1", user_id="usr_owner_a", organization_id="org_alpha", role="owner", status="active", joined_at=now),
            Membership(id="mem_2", user_id="usr_admin_a", organization_id="org_alpha", role="admin", status="active", joined_at=now),
            Membership(id="mem_3", user_id="usr_member_a", organization_id="org_alpha", role="member", status="active", joined_at=now),
            Membership(id="mem_4", user_id="usr_owner_b", organization_id="org_beta", role="owner", status="active", joined_at=now),
        ])

        db.add(
            WorkspaceSetting(
                id=str(uuid.uuid4()),
                organization_id="org_alpha",
                working_schedule="24x7 Continuous Tier-1 Operations",
                timezone="America/New_York",
                holidays_observed=4,
                pause_on_hold=True,
                sla_config='{"configured": true, "timezone": "America/New_York"}',
            )
        )
        await db.commit()

    def auth_header(user_id: str, role: str, org_id: str | None, email: str):
        token = create_access_token(subject=user_id, role=role, org_id=org_id, email=email)
        return {"Authorization": f"Bearer {token}"}

    tokens = {
        "owner_a": auth_header("usr_owner_a", "owner", "org_alpha", "owner@alpha.example.com"),
        "admin_a": auth_header("usr_admin_a", "admin", "org_alpha", "admin@alpha.example.com"),
        "member_a": auth_header("usr_member_a", "member", "org_alpha", "member@alpha.example.com"),
        "owner_b": auth_header("usr_owner_b", "owner", "org_beta", "owner@beta.example.com"),
        "no_org": auth_header("usr_noorg", "member", None, "noorg@pending.example.com"),
    }

    try:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            yield {"client": client, "tokens": tokens, "session_factory": session_factory}
    finally:
        app.dependency_overrides.clear()
        await engine.dispose()


@pytest.mark.anyio
async def test_get_workspace_settings_real_data_and_isolation(isolated_env):
    client = isolated_env["client"]
    tokens = isolated_env["tokens"]

    res_a = await client.get("/api/v1/settings/workspace", headers=tokens["member_a"])
    assert res_a.status_code == 200
    data_a = res_a.json()
    assert data_a["organization_id"] == "org_alpha"
    assert data_a["name"] == "Alpha Operations"
    assert data_a["slug"] == "alpha-ops"
    assert data_a["industry"] == "technology"
    assert data_a["size_range"] == "11-50"
    assert data_a["plan"] == "enterprise"
    assert data_a["active_members_count"] == 3
    assert data_a["timezone"] == "America/New_York"
    assert data_a["working_schedule"] == "24x7 Continuous Tier-1 Operations"
    assert "date_format" not in data_a
    assert "retention_days" not in data_a

    res_b = await client.get("/api/v1/settings/workspace", headers=tokens["owner_b"])
    assert res_b.status_code == 200
    data_b = res_b.json()
    assert data_b["organization_id"] == "org_beta"
    assert data_b["name"] == "Beta Systems"
    assert data_b["slug"] == "beta-systems"
    assert data_b["active_members_count"] == 1
    assert data_b["plan"] is None

    res_no_org = await client.get("/api/v1/settings/workspace", headers=tokens["no_org"])
    assert res_no_org.status_code == 403


@pytest.mark.anyio
async def test_update_workspace_settings_rbac_persistence_and_sla_sync(isolated_env):
    client = isolated_env["client"]
    tokens = isolated_env["tokens"]
    session_factory = isolated_env["session_factory"]

    # Member cannot edit
    forbidden = await client.patch(
        "/api/v1/settings/workspace",
        json={"name": "Unauthorized Rename"},
        headers=tokens["member_a"],
    )
    assert forbidden.status_code == 403

    # Admin can update settings and changes persist across GET + sync SLA timezone
    patch_res = await client.patch(
        "/api/v1/settings/workspace",
        json={
            "name": "Alpha Cloud Core",
            "slug": "alpha-cloud-core",
            "industry": "other",
            "industry_other": "Cloud & SRE",
            "size_range": "201-500",
            "timezone": "Europe/London",
            "working_schedule": "Standard Business Hours",
        },
        headers=tokens["admin_a"],
    )
    assert patch_res.status_code == 200
    updated = patch_res.json()
    assert updated["status"] == "updated"
    assert updated["name"] == "Alpha Cloud Core"
    assert updated["slug"] == "alpha-cloud-core"
    assert updated["industry"] == "other"
    assert updated["industry_other"] == "Cloud & SRE"
    assert updated["size_range"] == "201-500"
    assert updated["timezone"] == "Europe/London"
    assert updated["working_schedule"] == "Standard Business Hours"

    # Re-fetch simulates refresh
    get_res = await client.get("/api/v1/settings/workspace", headers=tokens["owner_a"])
    assert get_res.status_code == 200
    assert get_res.json()["name"] == "Alpha Cloud Core"
    assert get_res.json()["timezone"] == "Europe/London"

    # SLA config stays synchronized
    sla_res = await client.get("/api/v1/settings/sla", headers=tokens["owner_a"])
    assert sla_res.status_code == 200
    assert sla_res.json()["timezone"] == "Europe/London"
    assert sla_res.json()["working_schedule"] == "Standard Business Hours"

    # Org Beta remained untouched
    beta_res = await client.get("/api/v1/settings/workspace", headers=tokens["owner_b"])
    assert beta_res.status_code == 200
    assert beta_res.json()["name"] == "Beta Systems"

    # Audit log recorded
    async with session_factory() as db:
        aud = await db.execute(
            select(AuditLog).where(
                AuditLog.organization_id == "org_alpha",
                AuditLog.action == "workspace_settings_updated",
            )
        )
        assert aud.scalars().first() is not None


@pytest.mark.anyio
async def test_update_workspace_settings_validation(isolated_env):
    client = isolated_env["client"]
    tokens = isolated_env["tokens"]

    # Duplicate slug from another org -> 409
    dup = await client.patch(
        "/api/v1/settings/workspace",
        json={"slug": "beta-systems"},
        headers=tokens["owner_a"],
    )
    assert dup.status_code == 409

    # Invalid slug -> 422
    bad_slug = await client.patch(
        "/api/v1/settings/workspace",
        json={"slug": "Invalid Slug!"},
        headers=tokens["owner_a"],
    )
    assert bad_slug.status_code == 422

    # Invalid timezone -> 422
    bad_tz = await client.patch(
        "/api/v1/settings/workspace",
        json={"timezone": "Mars/Olympus_Mons"},
        headers=tokens["owner_a"],
    )
    assert bad_tz.status_code == 422

    # Industry 'other' without industry_other -> 422
    bad_other = await client.patch(
        "/api/v1/settings/workspace",
        json={"industry": "other", "industry_other": ""},
        headers=tokens["owner_a"],
    )
    assert bad_other.status_code == 422

    # Switching away from 'other' clears industry_other
    await client.patch(
        "/api/v1/settings/workspace",
        json={"industry": "other", "industry_other": "Aerospace"},
        headers=tokens["owner_a"],
    )
    switch_back = await client.patch(
        "/api/v1/settings/workspace",
        json={"industry": "healthcare"},
        headers=tokens["owner_a"],
    )
    assert switch_back.status_code == 200
    assert switch_back.json()["industry"] == "healthcare"
    assert switch_back.json()["industry_other"] is None


@pytest.mark.anyio
async def test_workspace_logo_upload_serve_and_delete(isolated_env):
    client = isolated_env["client"]
    tokens = isolated_env["tokens"]

    png_bytes = _make_png_bytes()

    # Member cannot upload logo
    member_up = await client.post(
        "/api/v1/settings/workspace/logo",
        files={"file": ("logo.png", png_bytes, "image/png")},
        headers=tokens["member_a"],
    )
    assert member_up.status_code == 403

    # SVG rejected
    svg_up = await client.post(
        "/api/v1/settings/workspace/logo",
        files={"file": ("logo.svg", b"<svg xmlns='http://www.w3.org/2000/svg'></svg>", "image/svg+xml")},
        headers=tokens["owner_a"],
    )
    assert svg_up.status_code == 400

    # Owner uploads valid PNG
    up_res = await client.post(
        "/api/v1/settings/workspace/logo",
        files={"file": ("logo.png", png_bytes, "image/png")},
        headers=tokens["owner_a"],
    )
    assert up_res.status_code == 200
    logo_path = up_res.json()["logo_path"]
    assert logo_path and "/api/v1/settings/workspace/logo/org_alpha" in logo_path

    # Signed URL serves image
    serve_res = await client.get(logo_path)
    assert serve_res.status_code == 200
    assert serve_res.headers["content-type"] == "image/png"

    # Cross-org bearer access without signature is denied
    cross_res = await client.get("/api/v1/settings/workspace/logo/org_alpha", headers=tokens["owner_b"])
    assert cross_res.status_code == 401

    # /auth/me reflects valid signed logo_path and name
    me_res = await client.get("/api/v1/auth/me", headers=tokens["owner_a"])
    assert me_res.status_code == 200
    me_logo_path = me_res.json()["organization"]["logo_path"]
    assert me_logo_path.split("?")[0] == logo_path.split("?")[0]
    assert "sig=" in me_logo_path and "exp=" in me_logo_path
    assert (await client.get(me_logo_path)).status_code == 200

    # Delete logo
    del_res = await client.delete("/api/v1/settings/workspace/logo", headers=tokens["owner_a"])
    assert del_res.status_code == 200
    assert del_res.json()["logo_path"] is None
