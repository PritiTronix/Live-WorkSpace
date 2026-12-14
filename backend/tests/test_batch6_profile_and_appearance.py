"""
Isolated Backend Tests for Batch 6:
- Prompt 10 (Profile Completion: persistence including bio, upload security, personal authorization)
- Prompt 78 (Appearance Settings: personal persistence, cross-user isolation, workspace RBAC preservation)
Uses an in-memory SQLite database (sqlite+aiosqlite:///:memory:) and temp upload directories.
Never connects to or writes against the shared Neon PostgreSQL database.
"""
import io
import json
import os
from datetime import datetime, timezone

import httpx
import pytest
from PIL import Image
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.config import settings
from backend.app.core.security import create_access_token, get_password_hash
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import AuditLog, Membership, Organization, User, WorkspaceSetting
from backend.app.routes import users as users_route


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def iso_env(tmp_path, monkeypatch):
    legacy_avatars_dir = str(tmp_path / "avatars")
    os.makedirs(legacy_avatars_dir, exist_ok=True)
    monkeypatch.setattr(settings, "UPLOAD_DIR", str(tmp_path))
    monkeypatch.setattr(users_route, "AVATARS_DIR", legacy_avatars_dir)
    avatars_dir = str(tmp_path / "users" / "u_viewer" / "avatars")
    os.makedirs(avatars_dir, exist_ok=True)

    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
        echo=False,
    )
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(
        bind=engine,
        class_=AsyncSession,
        expire_on_commit=False,
        autoflush=False,
    )

    async def override_get_db():
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db

    now = datetime.now(timezone.utc)
    async with session_factory() as db:
        org = Organization(
            id="org_batch6",
            name="Batch 6 Org",
            slug="batch-6-org",
            created_at=now,
            updated_at=now,
        )
        db.add(org)
        await db.flush()

        ws_setting = WorkspaceSetting(
            organization_id="org_batch6",
            appearance_config=json.dumps({"theme": "light", "sidebar_mode": "expanded"}),
            created_at=now,
            updated_at=now,
        )
        db.add(ws_setting)

        users = [
            User(
                id="u_owner",
                email="owner@example.com",
                hashed_password=get_password_hash("StrongPass!123"),
                full_name="Olivia Owner",
                role="owner",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_batch6",
                created_at=now,
            ),
            User(
                id="u_viewer",
                email="viewer@example.com",
                hashed_password=get_password_hash("StrongPass!123"),
                full_name="Victor Viewer",
                role="viewer",
                is_active=True,
                email_verified=True,
                onboarding_completed=False,
                organization_id="org_batch6",
                notification_preferences=json.dumps({"in_app": True, "rca": False}),
                created_at=now,
            ),
            User(
                id="u_other",
                email="other@example.com",
                hashed_password=get_password_hash("StrongPass!123"),
                full_name="Other Member",
                role="member",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_batch6",
                created_at=now,
            ),
        ]
        db.add_all(users)
        await db.flush()

        memberships = [
            Membership(
                id="mem_owner",
                user_id="u_owner",
                organization_id="org_batch6",
                role="owner",
                status="active",
                joined_at=now,
            ),
            Membership(
                id="mem_viewer",
                user_id="u_viewer",
                organization_id="org_batch6",
                role="viewer",
                status="active",
                joined_at=now,
            ),
            Membership(
                id="mem_other",
                user_id="u_other",
                organization_id="org_batch6",
                role="member",
                status="active",
                joined_at=now,
            ),
        ]
        db.add_all(memberships)
        await db.commit()

    headers = {
        "owner": {"Authorization": f"Bearer {create_access_token('u_owner')}"},
        "viewer": {"Authorization": f"Bearer {create_access_token('u_viewer')}"},
        "other": {"Authorization": f"Bearer {create_access_token('u_other')}"},
    }

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        yield {
            "client": client,
            "headers": headers,
            "db_factory": session_factory,
            "avatars_dir": avatars_dir,
        }

    app.dependency_overrides.clear()
    await engine.dispose()


def _make_image_bytes(fmt: str = "PNG", size=(120, 120), color="indigo") -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, color=color).save(buf, format=fmt)
    return buf.getvalue()


@pytest.mark.anyio
async def test_profile_persistence_including_bio_and_sync(iso_env):
    client = iso_env["client"]
    h = iso_env["headers"]
    db_factory = iso_env["db_factory"]

    # Viewer updates their own profile including bio
    payload = {
        "full_name": "Victor Viewer Updated",
        "display_name": "Vic",
        "title": "Observability Analyst",
        "department": "Operations",
        "phone": "+14155550199",
        "bio": "Monitoring critical telemetry and incident response SLAs.",
    }
    res = await client.patch("/api/v1/users/me", json=payload, headers=h["viewer"])
    assert res.status_code == 200, res.text
    data = res.json()
    assert data["full_name"] == "Victor Viewer Updated"
    assert data["display_name"] == "Vic"
    assert data["title"] == "Observability Analyst"
    assert data["department"] == "Operations"
    assert data["phone"] == "+14155550199"
    assert data["bio"] == "Monitoring critical telemetry and incident response SLAs."

    # Verify /auth/me, /users/me, /users (team members), and /users/{id} all reflect updated name & bio
    me_auth = await client.get("/api/v1/auth/me", headers=h["viewer"])
    assert me_auth.status_code == 200
    assert me_auth.json()["full_name"] == "Victor Viewer Updated"
    assert me_auth.json()["bio"] == "Monitoring critical telemetry and incident response SLAs."

    team_res = await client.get("/api/v1/users", headers=h["owner"])
    assert team_res.status_code == 200
    viewer_entry = next(m for m in team_res.json() if m["id"] == "u_viewer")
    assert viewer_entry["full_name"] == "Victor Viewer Updated"
    assert viewer_entry["bio"] == "Monitoring critical telemetry and incident response SLAs."

    detail_res = await client.get("/api/v1/users/u_viewer", headers=h["owner"])
    assert detail_res.status_code == 200
    assert detail_res.json()["bio"] == "Monitoring critical telemetry and incident response SLAs."

    # Existing notification_preferences keys must remain intact
    async with db_factory() as db:
        u = await db.get(User, "u_viewer")
        prefs = json.loads(u.notification_preferences)
        assert prefs["in_app"] is True
        assert prefs["rca"] is False
        assert prefs["bio"] == "Monitoring critical telemetry and incident response SLAs."

    # Validation: bio > 500 chars and non-E.164 phone return 422
    bad_bio = await client.patch("/api/v1/users/me", json={"bio": "x" * 501}, headers=h["viewer"])
    assert bad_bio.status_code == 422
    bad_phone = await client.patch("/api/v1/users/me", json={"phone": "555-1234"}, headers=h["viewer"])
    assert bad_phone.status_code == 422

    # Clearing bio explicitly sets it back to None
    clear_res = await client.patch("/api/v1/users/me", json={"bio": ""}, headers=h["viewer"])
    assert clear_res.status_code == 200
    assert clear_res.json()["bio"] is None


@pytest.mark.anyio
async def test_avatar_upload_security_replacement_and_removal(iso_env):
    client = iso_env["client"]
    h = iso_env["headers"]
    avatars_dir = iso_env["avatars_dir"]

    # 1. Reject SVG even if labeled image/png
    svg_bytes = b"<svg xmlns='http://www.w3.org/2000/svg'><circle r='10'/></svg>"
    r_svg = await client.post(
        "/api/v1/users/me/avatar",
        files={"file": ("avatar.svg", svg_bytes, "image/svg+xml")},
        headers=h["viewer"],
    )
    assert r_svg.status_code == 400

    # 2. Reject disguised script file
    r_fake = await client.post(
        "/api/v1/users/me/avatar",
        files={"file": ("photo.png", b"<?php system('id'); ?>", "image/png")},
        headers=h["viewer"],
    )
    assert r_fake.status_code == 400

    # 3. Reject oversized (> 5MB) payload
    oversized = b"\xff\xd8\xff" + b"0" * (5 * 1024 * 1024 + 32)
    r_big = await client.post(
        "/api/v1/users/me/avatar",
        files={"file": ("big.jpg", oversized, "image/jpeg")},
        headers=h["viewer"],
    )
    assert r_big.status_code == 400
    assert "5MB" in r_big.json().get("detail", "")

    # 4. Upload valid PNG, verify file saved and served with nosniff
    png_bytes = _make_image_bytes("PNG")
    r_up1 = await client.post(
        "/api/v1/users/me/avatar",
        files={"file": ("pic.png", png_bytes, "image/png")},
        headers=h["viewer"],
    )
    assert r_up1.status_code == 200
    avatar_url_1 = r_up1.json()["avatar_url"]
    assert avatar_url_1 and "/api/v1/users/u_viewer/avatar" in avatar_url_1

    files_after_up1 = os.listdir(avatars_dir)
    assert len(files_after_up1) == 1

    r_get1 = await client.get(avatar_url_1, headers=h["viewer"])
    assert r_get1.status_code == 200
    assert r_get1.headers.get("x-content-type-options") == "nosniff"
    assert r_get1.headers.get("content-type", "").startswith("image/")

    # 5. Replace avatar with JPEG and verify old file is deleted
    jpg_bytes = _make_image_bytes("JPEG")
    r_up2 = await client.post(
        "/api/v1/users/me/avatar",
        files={"file": ("new.jpg", jpg_bytes, "image/jpeg")},
        headers=h["viewer"],
    )
    assert r_up2.status_code == 200
    files_after_up2 = os.listdir(avatars_dir)
    assert len(files_after_up2) == 1
    assert files_after_up2[0].endswith(".jpg")

    # 6. Delete avatar and verify file removed and avatar_url cleared
    r_del = await client.delete("/api/v1/users/me/avatar", headers=h["viewer"])
    assert r_del.status_code == 200
    assert r_del.json()["avatar_url"] is None
    assert os.listdir(avatars_dir) == []


@pytest.mark.anyio
async def test_personal_authorization_cross_user_blocked(iso_env):
    client = iso_env["client"]
    h = iso_env["headers"]
    png_bytes = _make_image_bytes("PNG")

    assert (
        await client.patch("/api/v1/users/u_other", json={"full_name": "Tampered"}, headers=h["viewer"])
    ).status_code == 403
    assert (
        await client.post(
            "/api/v1/users/u_other/avatar",
            files={"file": ("pic.png", png_bytes, "image/png")},
            headers=h["viewer"],
        )
    ).status_code == 403
    assert (
        await client.delete("/api/v1/users/u_other/avatar", headers=h["viewer"])
    ).status_code == 403
    assert (
        await client.get("/api/v1/users/u_other/appearance", headers=h["viewer"])
    ).status_code == 403
    assert (
        await client.patch("/api/v1/users/u_other/appearance", json={"theme": "dark"}, headers=h["viewer"])
    ).status_code == 403

    # Even owner cannot mutate another user's personal profile or personal appearance
    assert (
        await client.patch("/api/v1/users/u_viewer", json={"full_name": "OwnerOverride"}, headers=h["owner"])
    ).status_code == 403
    assert (
        await client.patch("/api/v1/users/u_viewer/appearance", json={"theme": "dark"}, headers=h["owner"])
    ).status_code == 403


@pytest.mark.anyio
async def test_personal_appearance_persistence_isolation_and_workspace_rbac(iso_env):
    client = iso_env["client"]
    h = iso_env["headers"]
    db_factory = iso_env["db_factory"]

    # 1. Viewer saves personal appearance (dark + collapsed sidebar + compact tables)
    r_save = await client.patch(
        "/api/v1/users/me/appearance",
        json={
            "theme": "dark",
            "sidebar_mode": "collapsed",
            "high_contrast": True,
            "compact_tables": True,
        },
        headers=h["viewer"],
    )
    assert r_save.status_code == 200, r_save.text
    saved = r_save.json()
    assert saved["theme"] == "dark"
    assert saved["sidebar_mode"] == "collapsed"
    assert saved["high_contrast"] is True
    assert saved["compact_tables"] is True
    assert saved["source"] == "personal"

    # 2. Restores across GET /users/me/appearance and GET /auth/me
    r_get = await client.get("/api/v1/users/me/appearance", headers=h["viewer"])
    assert r_get.status_code == 200
    assert r_get.json()["theme"] == "dark"
    assert r_get.json()["sidebar_mode"] == "collapsed"

    r_auth_me = await client.get("/api/v1/auth/me", headers=h["viewer"])
    assert r_auth_me.status_code == 200
    assert r_auth_me.json()["appearance_preferences"]["theme"] == "dark"
    assert r_auth_me.json()["appearance_preferences"]["sidebar_mode"] == "collapsed"

    # 3. Does NOT modify other users' settings or WorkspaceSetting.appearance_config
    r_other = await client.get("/api/v1/users/me/appearance", headers=h["other"])
    assert r_other.status_code == 200
    assert r_other.json()["theme"] == "light"
    assert r_other.json()["sidebar_mode"] == "expanded"

    async with db_factory() as db:
        ws = (
            await db.execute(select(WorkspaceSetting).where(WorkspaceSetting.organization_id == "org_batch6"))
        ).scalar_one()
        ws_cfg = json.loads(ws.appearance_config)
        assert ws_cfg["theme"] == "light"

    # 4. System theme preference persists cleanly; invalid values return 422
    r_sys = await client.patch(
        "/api/v1/users/me/appearance",
        json={"theme": "system"},
        headers=h["viewer"],
    )
    assert r_sys.status_code == 200
    assert r_sys.json()["theme"] == "system"
    assert r_sys.json()["sidebar_mode"] == "collapsed"

    r_bad = await client.patch(
        "/api/v1/users/me/appearance",
        json={"theme": "neon-purple"},
        headers=h["viewer"],
    )
    assert r_bad.status_code == 422

    # 5. Workspace-level appearance RBAC preserved: Viewer gets 403, Owner succeeds with AuditLog
    r_ws_viewer = await client.patch(
        "/api/v1/settings/appearance",
        json={"theme": "dark"},
        headers=h["viewer"],
    )
    assert r_ws_viewer.status_code == 403

    r_ws_owner = await client.patch(
        "/api/v1/settings/appearance",
        json={"theme": "system"},
        headers=h["owner"],
    )
    assert r_ws_owner.status_code == 200
    async with db_factory() as db:
        auds = (
            await db.execute(select(AuditLog).where(AuditLog.action == "workspace_appearance_updated"))
        ).scalars().all()
        assert len(auds) == 1
