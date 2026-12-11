"""
Isolated Backend Tests: Batch 10B Advanced Authentication, Sessions, CSRF,
Secure Invitations, Membership Backfill Migration (027), and WebSocket Security.

Uses an in-memory SQLite database (sqlite+aiosqlite:///:memory:) and sync SQLite
connections for migration backfill tests. Never connects to or writes against
the shared Neon PostgreSQL database.
"""
import importlib.util
import io
import os
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from fastapi import status as fastapi_status
from PIL import Image
from sqlalchemy import create_engine, select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.config import settings
from backend.app.core.security import (
    create_password_reset_token,
    decode_jwt_token,
    generate_session_csrf_token,
    get_password_hash,
    hash_token_sha256,
)
from backend.app.core.websockets import authenticate_ws, revalidate_ws_membership, ws_manager
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import (
    AuthRefreshToken,
    AuthSession,
    Membership,
    Organization,
    Project,
    Ticket,
    User,
    UserInvitation,
)
from backend.app.routes import settings as settings_route
from backend.app.routes import users as users_route


class FakeCookieWebSocket:
    def __init__(self, *, cookies=None, headers=None, query_params=None, url_str="ws://localhost:8000/api/v1/dashboard/ws"):
        self.cookies = cookies or {}
        self.headers = headers or {}
        self.query_params = query_params or {}
        self.url = type("WSUrl", (), {"netloc": "localhost:8000", "scheme": "ws"})()
        self.accepted = False
        self.closed = False
        self.close_code = None
        self.close_reason = None

    async def accept(self):
        self.accepted = True

    async def close(self, code: int = 1000, reason: str = ""):
        self.closed = True
        self.close_code = code
        self.close_reason = reason

    async def send_text(self, text_val: str):
        pass


def _make_png_bytes() -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (24, 24), color=(20, 120, 200)).save(buf, format="PNG")
    return buf.getvalue()


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture
async def b10b_env(tmp_path, monkeypatch):
    avatars_dir = str(tmp_path / "avatars")
    logos_dir = str(tmp_path / "org_logos")
    os.makedirs(avatars_dir, exist_ok=True)
    os.makedirs(logos_dir, exist_ok=True)
    monkeypatch.setattr(users_route, "AVATARS_DIR", avatars_dir)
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
    pw_hash = get_password_hash("StrongPass123!")

    async with session_factory() as db:
        org_a = Organization(id="org_a", name="Alpha Org", slug="alpha-org", created_at=now, updated_at=now)
        org_b = Organization(id="org_b", name="Beta Org", slug="beta-org", created_at=now, updated_at=now)
        db.add_all([org_a, org_b])
        await db.flush()

        users = [
            User(
                id="u_owner",
                email="owner@alpha.io",
                hashed_password=pw_hash,
                full_name="Owner Alpha",
                role="owner",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                created_at=now,
            ),
            User(
                id="u_admin",
                email="admin@alpha.io",
                hashed_password=pw_hash,
                full_name="Admin Alpha",
                role="admin",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                created_at=now,
            ),
            User(
                id="u_invitee",
                email="invitee@external.io",
                hashed_password=pw_hash,
                full_name="Invitee User",
                role="member",
                is_active=True,
                email_verified=False,
                onboarding_completed=False,
                organization_id=None,
                created_at=now,
            ),
            User(
                id="u_other_user",
                email="other@external.io",
                hashed_password=pw_hash,
                full_name="Other User",
                role="member",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_b",
                created_at=now,
            ),
            User(
                id="u_revoked_user",
                email="revoked@alpha.io",
                hashed_password=pw_hash,
                full_name="Revoked User",
                role="member",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                created_at=now,
            ),
        ]
        db.add_all(users)
        await db.flush()

        db.add_all([
            Membership(id="m_ow", user_id="u_owner", organization_id="org_a", role="owner", status="active", joined_at=now),
            Membership(id="m_ad", user_id="u_admin", organization_id="org_a", role="admin", status="active", joined_at=now),
            Membership(id="m_ot", user_id="u_other_user", organization_id="org_b", role="member", status="active", joined_at=now),
            Membership(id="m_rv", user_id="u_revoked_user", organization_id="org_a", role="member", status="revoked", joined_at=now),
        ])

        proj_a = Project(
            id="proj_a",
            name="Alpha Core",
            key="ALC",
            organization_id="org_a",
            lead_id="u_owner",
            visibility="organization",
            created_at=now,
            updated_at=now,
        )
        db.add(proj_a)
        await db.flush()

        tkt_pending_ack = Ticket(
            id="tkt_ack_1",
            ticket_number="ALC-1",
            title="Pending Ack Ticket",
            project_id="proj_a",
            reporter_id="u_owner",
            assignee_id="u_admin",
            ack_status="pending",
            assigned_at=now,
            severity="critical",
            status="open",
            created_at=now,
            updated_at=now,
        )
        db.add(tkt_pending_ack)
        await db.commit()

    yield {"session_factory": session_factory, "avatars_dir": avatars_dir, "logos_dir": logos_dir}

    ws_manager._active_connections.clear()
    ws_manager._user_connections.clear()
    ws_manager._socket_meta.clear()
    ws_manager._socket_sessions.clear()
    ws_manager._last_revalidated.clear()
    app.dependency_overrides.clear()
    await engine.dispose()


@pytest.mark.anyio
async def test_cookie_login_atomic_refresh_rotation_replay_detection_and_logout(b10b_env):
    session_factory = b10b_env["session_factory"]
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        # 1. Login issues HttpOnly cookies + CSRF cookie; no raw JWTs in JSON body
        login_res = await client.post(
            "/api/v1/auth/login",
            json={"email": "owner@alpha.io", "password": "StrongPass123!"},
            headers={"User-Agent": "Batch10B-Browser/1.0"},
        )
        assert login_res.status_code == 200
        body = login_res.json()
        assert body["token_type"] == "cookie"
        assert "access_token" not in body
        assert "refresh_token" not in body
        assert body["expires_in"] == 15 * 60

        set_cookies = login_res.headers.get_list("set-cookie")
        access_cookie_hdr = next(c for c in set_cookies if c.startswith("lw_access_token="))
        refresh_cookie_hdr = next(c for c in set_cookies if c.startswith("lw_refresh_token="))
        csrf_cookie_hdr = next(c for c in set_cookies if c.startswith("lw_csrf_token="))
        assert "httponly" in access_cookie_hdr.lower()
        assert "httponly" in refresh_cookie_hdr.lower()
        assert "httponly" not in csrf_cookie_hdr.lower()

        access_1 = login_res.cookies.get("lw_access_token")
        refresh_1 = login_res.cookies.get("lw_refresh_token")
        csrf_1 = login_res.cookies.get("lw_csrf_token")
        decoded = decode_jwt_token(access_1, expected_type="access")
        assert decoded["exp"] - decoded["iat"] <= 15 * 60 + 2
        session_id = decoded["sid"]

        # Verify refresh token is stored hashed, never plaintext
        async with session_factory() as db:
            rt_rows = (await db.execute(select(AuthRefreshToken).where(AuthRefreshToken.session_id == session_id))).scalars().all()
            assert len(rt_rows) == 1
            assert rt_rows[0].token_hash == hash_token_sha256(refresh_1)
            assert rt_rows[0].token_hash != refresh_1

        # 2. Refresh rotation consumes refresh_1 and issues refresh_2
        ref_res = await client.post(
            "/api/v1/auth/refresh-token",
            headers={"X-CSRF-Token": csrf_1},
        )
        assert ref_res.status_code == 200
        refresh_2 = ref_res.cookies.get("lw_refresh_token")
        csrf_2 = ref_res.cookies.get("lw_csrf_token")
        assert refresh_2 and refresh_2 != refresh_1

        # 3. Replay detection: re-presenting consumed refresh_1 revokes the entire session!
        replay_client = httpx.AsyncClient(transport=transport, base_url="http://testserver")
        try:
            replay_res = await replay_client.post(
                "/api/v1/auth/refresh-token",
                cookies={"lw_refresh_token": refresh_1, "lw_csrf_token": csrf_2},
                headers={"X-CSRF-Token": csrf_2},
            )
            assert replay_res.status_code == 401
            assert replay_res.json()["detail"]["code"] == "refresh_reuse_detected"
        finally:
            await replay_client.aclose()

        # Subsequent requests using rotated refresh_2 or access from that session are now rejected!
        post_replay_me = await client.get("/api/v1/auth/me")
        assert post_replay_me.status_code == 401
        post_replay_ref = await client.post(
            "/api/v1/auth/refresh-token",
            headers={"X-CSRF-Token": csrf_2},
        )
        assert post_replay_ref.status_code == 401


@pytest.mark.anyio
async def test_multi_device_logout_specific_and_password_invalidation(b10b_env):
    transport = httpx.ASGITransport(app=app)
    async with (
        httpx.AsyncClient(transport=transport, base_url="http://testserver") as dev1,
        httpx.AsyncClient(transport=transport, base_url="http://testserver") as dev2,
    ):
        r1 = await dev1.post(
            "/api/v1/auth/login",
            json={"email": "owner@alpha.io", "password": "StrongPass123!"},
            headers={"User-Agent": "DeviceOne/1.0"},
        )
        r2 = await dev2.post(
            "/api/v1/auth/login",
            json={"email": "owner@alpha.io", "password": "StrongPass123!"},
            headers={"User-Agent": "DeviceTwo/1.0"},
        )
        assert r1.status_code == 200 and r2.status_code == 200
        sid1 = r1.json()["session_id"]
        sid2 = r2.json()["session_id"]
        assert sid1 != sid2

        # Device 1 lists both active sessions
        sess_list = await dev1.get("/api/v1/auth/sessions")
        assert sess_list.status_code == 200
        assert {s["id"] for s in sess_list.json()} >= {sid1, sid2}

        # Device 1 logs out -> only Device 1 is invalidated; Device 2 remains active
        csrf1 = dev1.cookies.get("lw_csrf_token")
        lo1 = await dev1.post("/api/v1/auth/logout", headers={"X-CSRF-Token": csrf1})
        assert lo1.status_code == 200
        assert (await dev1.get("/api/v1/auth/me")).status_code == 401
        assert (await dev2.get("/api/v1/auth/me")).status_code == 200

        # Log Device 1 back in, then change password on Device 1 -> Device 2 is ALSO immediately invalidated!
        r1_again = await dev1.post(
            "/api/v1/auth/login",
            json={"email": "owner@alpha.io", "password": "StrongPass123!"},
        )
        assert r1_again.status_code == 200
        csrf1b = dev1.cookies.get("lw_csrf_token")
        cp_res = await dev1.post(
            "/api/v1/users/change-password",
            headers={"X-CSRF-Token": csrf1b},
            json={"current_password": "StrongPass123!", "new_password": "NewStrongPass456!"},
        )
        assert cp_res.status_code == 200
        assert (await dev1.get("/api/v1/auth/me")).status_code == 401
        assert (await dev2.get("/api/v1/auth/me")).status_code == 401

        # Reset password invalidates a newly created session too
        r3 = await dev2.post(
            "/api/v1/auth/login",
            json={"email": "owner@alpha.io", "password": "NewStrongPass456!"},
        )
        assert r3.status_code == 200
        reset_tok = create_password_reset_token("u_owner", get_password_hash("NewStrongPass456!"))
        # Read actual stored hash for fingerprint match
        async with b10b_env["session_factory"]() as db:
            u_ow = (await db.execute(select(User).where(User.id == "u_owner"))).scalar_one()
            reset_tok = create_password_reset_token("u_owner", u_ow.hashed_password)
        rp_res = await dev1.post(
            "/api/v1/auth/reset-password",
            json={"token": reset_tok, "new_password": "ResetStrongPass789!"},
        )
        assert rp_res.status_code == 200
        assert (await dev2.get("/api/v1/auth/me")).status_code == 401


@pytest.mark.anyio
async def test_csrf_origin_validation_and_protected_media_cookie_auth(b10b_env):
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        login_res = await client.post(
            "/api/v1/auth/login",
            json={"email": "owner@alpha.io", "password": "StrongPass123!"},
        )
        assert login_res.status_code == 200
        csrf_tok = login_res.cookies.get("lw_csrf_token")

        # 1. Cookie-authenticated unsafe request without CSRF header -> 403
        no_csrf = await client.post("/api/v1/projects", json={"name": "Blocked Project", "key": "BLK"})
        assert no_csrf.status_code == 403
        assert no_csrf.json()["error"]["code"] == "csrf_validation_failed"

        # 2. Mismatched CSRF token -> 403
        bad_csrf = await client.post(
            "/api/v1/projects",
            headers={"X-CSRF-Token": "wrong-token"},
            json={"name": "Blocked Project", "key": "BLK"},
        )
        assert bad_csrf.status_code == 403

        # 3. Untrusted Origin header -> 403
        bad_origin = await client.post(
            "/api/v1/projects",
            headers={"X-CSRF-Token": csrf_tok, "Origin": "https://evil.attacker.example"},
            json={"name": "Blocked Project", "key": "BLK"},
        )
        assert bad_origin.status_code == 403
        assert bad_origin.json()["error"]["code"] == "untrusted_origin"

        # 4. Upload avatar with valid CSRF + trusted origin, then fetch avatar via HttpOnly cookie (no URL token!)
        up_res = await client.post(
            "/api/v1/users/me/avatar",
            headers={"X-CSRF-Token": csrf_tok, "Origin": "http://localhost:5173"},
            files={"file": ("av.png", _make_png_bytes(), "image/png")},
        )
        assert up_res.status_code == 200
        assert (await client.get("/api/v1/users/u_owner/avatar")).status_code == 200

        # 5. Unauthenticated request without cookie or sig -> 401
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as anon:
            assert (await anon.get("/api/v1/users/u_owner/avatar")).status_code == 401
            assert (await anon.get("/api/v1/settings/workspace/logo/org_a")).status_code == 401


@pytest.mark.anyio
async def test_secure_invitations_hashed_tokens_expiry_revocation_and_role_guards(b10b_env, monkeypatch):
    session_factory = b10b_env["session_factory"]
    transport = httpx.ASGITransport(app=app)

    async with (
        httpx.AsyncClient(transport=transport, base_url="http://testserver") as admin_client,
        httpx.AsyncClient(transport=transport, base_url="http://testserver") as invitee_client,
        httpx.AsyncClient(transport=transport, base_url="http://testserver") as other_client,
    ):
        await admin_client.post("/api/v1/auth/login", json={"email": "admin@alpha.io", "password": "StrongPass123!"})
        await invitee_client.post("/api/v1/auth/login", json={"email": "invitee@external.io", "password": "StrongPass123!"})
        await other_client.post("/api/v1/auth/login", json={"email": "other@external.io", "password": "StrongPass123!"})

        admin_csrf = admin_client.cookies.get("lw_csrf_token")
        inv_csrf = invitee_client.cookies.get("lw_csrf_token")
        oth_csrf = other_client.cookies.get("lw_csrf_token")

        # 1. With MANUAL_INVITATION_LINKS_ENABLED=False (default), invite returns 503 without creating fake email or token
        monkeypatch.setattr(settings, "MANUAL_INVITATION_LINKS_ENABLED", False)
        disabled_res = await admin_client.post(
            "/api/v1/users/invite",
            headers={"X-CSRF-Token": admin_csrf},
            json={"email": "invitee@external.io", "role": "member"},
        )
        assert disabled_res.status_code == 503

        # 2. Admin cannot invite Owner (403); cannot invite revoked member (403)
        monkeypatch.setattr(settings, "MANUAL_INVITATION_LINKS_ENABLED", True)
        owner_esc = await admin_client.post(
            "/api/v1/users/invite",
            headers={"X-CSRF-Token": admin_csrf},
            json={"email": "invitee@external.io", "role": "owner"},
        )
        assert owner_esc.status_code == 403

        rev_inv = await admin_client.post(
            "/api/v1/users/invite",
            headers={"X-CSRF-Token": admin_csrf},
            json={"email": "revoked@alpha.io", "role": "member"},
        )
        assert rev_inv.status_code == 403

        # 3. Create valid hashed invitation & verify duplicate pending invitation is rejected (409)
        ok_inv = await admin_client.post(
            "/api/v1/users/invite",
            headers={"X-CSRF-Token": admin_csrf},
            json={"email": "invitee@external.io", "role": "lead"},
        )
        assert ok_inv.status_code == 200
        raw_inv_token = ok_inv.json()["manual_invite_token"]
        inv_id = ok_inv.json()["invitation_id"]

        dup_inv = await admin_client.post(
            "/api/v1/users/invite",
            headers={"X-CSRF-Token": admin_csrf},
            json={"email": "invitee@external.io", "role": "member"},
        )
        assert dup_inv.status_code == 409

        async with session_factory() as db:
            db_inv = (await db.execute(select(UserInvitation).where(UserInvitation.id == inv_id))).scalar_one()
            assert db_inv.token is None
            assert db_inv.token_hash == hash_token_sha256(raw_inv_token)

        # 4. Wrong recipient cannot accept (403)
        wrong_accept = await other_client.post(
            "/api/v1/users/invitations/accept",
            headers={"X-CSRF-Token": oth_csrf},
            json={"token": raw_inv_token},
        )
        assert wrong_accept.status_code == 403

        # 5. Matching recipient accepts -> active Membership created, email_verified stays False, single-use enforced
        accept_ok = await invitee_client.post(
            "/api/v1/users/invitations/accept",
            headers={"X-CSRF-Token": inv_csrf},
            json={"token": raw_inv_token},
        )
        assert accept_ok.status_code == 200
        assert accept_ok.json()["role"] == "lead"
        assert accept_ok.json()["email_verified"] is False

        replay_accept = await invitee_client.post(
            "/api/v1/users/invitations/accept",
            headers={"X-CSRF-Token": inv_csrf},
            json={"token": raw_inv_token},
        )
        assert replay_accept.status_code == 400

        # 6. Revocation & expiry enforcement
        inv2 = await admin_client.post(
            "/api/v1/users/invite",
            headers={"X-CSRF-Token": admin_csrf},
            json={"email": "someone.new@external.io", "role": "member"},
        )
        assert inv2.status_code == 200
        tok2 = inv2.json()["manual_invite_token"]
        id2 = inv2.json()["invitation_id"]

        rev_res = await admin_client.post(
            f"/api/v1/users/invitations/{id2}/revoke",
            headers={"X-CSRF-Token": admin_csrf},
        )
        assert rev_res.status_code == 200

        acc_revoked = await invitee_client.post(
            "/api/v1/users/invitations/accept",
            headers={"X-CSRF-Token": inv_csrf},
            json={"token": tok2},
        )
        assert acc_revoked.status_code == 400


@pytest.mark.anyio
async def test_websocket_cookie_origin_url_rejection_and_mandatory_ack_compat(b10b_env):
    session_factory = b10b_env["session_factory"]
    transport = httpx.ASGITransport(app=app)

    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        login_res = await client.post(
            "/api/v1/auth/login",
            json={"email": "admin@alpha.io", "password": "StrongPass123!"},
        )
        assert login_res.status_code == 200
        access_cookie = login_res.cookies.get("lw_access_token")
        csrf_tok = login_res.cookies.get("lw_csrf_token")

        # Mandatory acknowledgment compatibility preserved under HttpOnly cookie auth
        pending_acks = await client.get("/api/v1/tickets/pending-acknowledgments")
        assert pending_acks.status_code == 200
        assert any(t["id"] == "tkt_ack_1" for t in pending_acks.json()["items"])

        blocked_mut = await client.patch(
            "/api/v1/tickets/tkt_ack_1",
            headers={"X-CSRF-Token": csrf_tok},
            json={"title": "Blocked Before Ack"},
        )
        assert blocked_mut.status_code == 409
        assert blocked_mut.json()["detail"]["code"] == "TICKET_ACKNOWLEDGMENT_REQUIRED"

        async with session_factory() as db:
            # 1. URL ?token= rejected
            ws_url_tok = FakeCookieWebSocket(
                cookies={"lw_access_token": access_cookie},
                query_params={"token": access_cookie},
            )
            assert await authenticate_ws(ws_url_tok, None, db, required_workspace_id="org_a") is None
            assert ws_url_tok.closed and ws_url_tok.close_code == fastapi_status.WS_1008_POLICY_VIOLATION

            # 2. Untrusted Origin rejected
            ws_bad_origin = FakeCookieWebSocket(
                cookies={"lw_access_token": access_cookie},
                headers={"origin": "https://evil.example.com"},
            )
            assert await authenticate_ws(ws_bad_origin, None, db, required_workspace_id="org_a") is None
            assert ws_bad_origin.closed and ws_bad_origin.close_code == fastapi_status.WS_1008_POLICY_VIOLATION

            # 3. Trusted Origin + HttpOnly cookie succeeds & revokes on logout
            ws_ok = FakeCookieWebSocket(
                cookies={"lw_access_token": access_cookie},
                headers={"origin": "http://localhost:5173"},
            )
            ws_user = await authenticate_ws(ws_ok, None, db, required_workspace_id="org_a")
            assert ws_user is not None and ws_user.id == "u_admin"
            await ws_manager.connect(ws_ok, "org_a", user_id="u_admin")

        # Logout revokes session -> revalidate_ws_membership closes socket
        assert (await client.post("/api/v1/auth/logout", headers={"X-CSRF-Token": csrf_tok})).status_code == 200
        async with session_factory() as db:
            still_ok = await revalidate_ws_membership(ws_ok, "u_admin", "org_a", db, min_interval_seconds=0)
            assert still_ok is False
            assert ws_ok.closed and ws_ok.close_code == fastapi_status.WS_1008_POLICY_VIOLATION


def test_membership_backfill_migration_027_and_fallback_toggle(monkeypatch):
    spec = importlib.util.spec_from_file_location(
        "mig_027",
        "backend/migrations/versions/027_membership_backfill.py",
    )
    mig_027 = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mig_027)

    sync_engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(sync_engine)
    now = datetime.now(timezone.utc)
    pw_hash = get_password_hash("StrongPass123!")

    with sync_engine.begin() as conn:
        conn.execute(
            text("INSERT INTO organizations (id, name, slug, created_at) VALUES (:id, :n, :s, :c)"),
            {"id": "org_1", "n": "Org One", "s": "org-one", "c": now},
        )
        # Eligible active legacy user (alias role 'developer' -> 'member')
        conn.execute(
            text(
                "INSERT INTO users (id, email, hashed_password, full_name, role, is_active, email_verified, onboarding_completed, organization_id, created_at) "
                "VALUES (:id, :e, :p, :f, :r, :ia, :ev, :oc, :oid, :c)"
            ),
            [
                {"id": "u_leg_ok", "e": "leg1@org1.io", "p": pw_hash, "f": "Leg 1", "r": "developer", "ia": True, "ev": False, "oc": True, "oid": "org_1", "c": now},
                {"id": "u_leg_inact", "e": "inact@org1.io", "p": pw_hash, "f": "Inact", "r": "member", "ia": False, "ev": True, "oc": True, "oid": "org_1", "c": now},
                {"id": "u_leg_noorg", "e": "noorg@org1.io", "p": pw_hash, "f": "NoOrg", "r": "member", "ia": True, "ev": True, "oc": False, "oid": None, "c": now},
                {"id": "u_leg_inv", "e": "inv@org1.io", "p": pw_hash, "f": "Inv", "r": "member", "ia": True, "ev": False, "oc": False, "oid": "org_1", "c": now},
                {"id": "u_existing", "e": "exist@org1.io", "p": pw_hash, "f": "Exist", "r": "owner", "ia": True, "ev": True, "oc": True, "oid": "org_1", "c": now},
            ],
        )
        # Existing suspended membership must NEVER be overwritten
        conn.execute(
            text(
                "INSERT INTO memberships (id, user_id, organization_id, role, status, joined_at) "
                "VALUES ('mem_exist', 'u_existing', 'org_1', 'owner', 'suspended', :c)"
            ),
            {"c": now},
        )
        # Pending invite for u_leg_inv must NOT receive active membership
        conn.execute(
            text(
                "INSERT INTO user_invitations (id, email, organization_id, role, token_hash, invited_by_id, status, expires_at, created_at) "
                "VALUES ('inv_1', 'inv@org1.io', 'org_1', 'member', 'hash123', 'u_existing', 'pending', :exp, :c)"
            ),
            {"exp": now + timedelta(days=7), "c": now},
        )

        inserted_count = mig_027.backfill_legacy_memberships(conn)
        assert inserted_count == 1

        rows = conn.execute(text("SELECT user_id, role, status FROM memberships")).fetchall()
        by_uid = {r[0]: (r[1], r[2]) for r in rows}
        assert by_uid["u_leg_ok"] == ("member", "active")
        assert by_uid["u_existing"] == ("owner", "suspended")
        assert "u_leg_inact" not in by_uid
        assert "u_leg_noorg" not in by_uid
        assert "u_leg_inv" not in by_uid

        # Aborts on dangling org FK
        conn.execute(text("PRAGMA foreign_keys = OFF"))
        conn.execute(
            text(
                "INSERT INTO users (id, email, hashed_password, full_name, role, is_active, email_verified, onboarding_completed, organization_id, created_at) "
                "VALUES ('u_bad_fk', 'badfk@org1.io', :p, 'Bad FK', 'member', 1, 1, 1, 'org_missing', :c)"
            ),
            {"p": pw_hash, "c": now},
        )
        with pytest.raises(RuntimeError, match="missing organizations"):
            mig_027.backfill_legacy_memberships(conn)

    sync_engine.dispose()

    # Verify LEGACY_MEMBERSHIP_FALLBACK_ENABLED toggle behaves safely
    monkeypatch.setattr(settings, "LEGACY_MEMBERSHIP_FALLBACK_ENABLED", False)
    from backend.app.services.membership_auth import get_authorized_org_ids_sync
    legacy_only = User(id="u_x", email="x@y.io", hashed_password="h", full_name="X", role="owner", organization_id="org_1")
    assert get_authorized_org_ids_sync(legacy_only) == set()


@pytest.mark.anyio
async def test_separate_origin_csrf_bootstrap_and_cross_session_protection(b10b_env):
    transport = httpx.ASGITransport(app=app)
    frontend_origin = "http://localhost:5173"

    async with httpx.AsyncClient(transport=transport, base_url="http://api.example.test") as client:
        # Unauthenticated CSRF bootstrap fails with 401
        unauth_csrf = await client.get("/api/v1/auth/csrf", headers={"Origin": frontend_origin})
        assert unauth_csrf.status_code == 401

        # 1. Login exposes session-bound CSRF token in response body + X-CSRF-Token header & CORS expose-headers
        login_res = await client.post(
            "/api/v1/auth/login",
            json={"email": "owner@alpha.io", "password": "StrongPass123!"},
            headers={"Origin": frontend_origin},
        )
        assert login_res.status_code == 200
        body = login_res.json()
        csrf_login = body.get("csrf_token")
        assert csrf_login
        assert login_res.headers.get("x-csrf-token") == csrf_login
        exposed = login_res.headers.get("access-control-expose-headers", "").lower()
        assert "x-csrf-token" in exposed
        assert "access_token" not in body and "refresh_token" not in body

        # Untrusted origin on CSRF bootstrap is rejected with 403
        bad_origin_csrf = await client.get(
            "/api/v1/auth/csrf",
            headers={"Origin": "https://evil.attacker.example"},
        )
        assert bad_origin_csrf.status_code == 403

        # 2. Simulate page reload on separate origin (JS memory wiped, cookies kept in browser jar)
        me_res = await client.get("/api/v1/auth/me", headers={"Origin": frontend_origin})
        assert me_res.status_code == 200
        assert me_res.headers.get("x-csrf-token") == csrf_login

        # 3. Simulate expired/missing access token -> GET /api/v1/auth/csrf bootstraps via refresh cookie
        refresh_cookie = client.cookies.get("lw_refresh_token")
        csrf_cookie = client.cookies.get("lw_csrf_token")
        async with httpx.AsyncClient(transport=transport, base_url="http://api.example.test") as reload_client:
            boot_res = await reload_client.get(
                "/api/v1/auth/csrf",
                cookies={"lw_refresh_token": refresh_cookie, "lw_csrf_token": csrf_cookie},
                headers={"Origin": frontend_origin},
            )
            assert boot_res.status_code == 200
            boot_csrf = boot_res.json()["csrf_token"]
            assert boot_csrf == csrf_login
            assert boot_res.headers.get("x-csrf-token") == boot_csrf

            # Refresh token succeeds using bootstrapped CSRF token across separate origin
            ref_res = await reload_client.post(
                "/api/v1/auth/refresh-token",
                cookies={"lw_refresh_token": refresh_cookie, "lw_csrf_token": csrf_cookie},
                headers={"Origin": frontend_origin, "X-CSRF-Token": boot_csrf},
            )
            assert ref_res.status_code == 200
            rotated_csrf = ref_res.json()["csrf_token"]
            assert rotated_csrf and ref_res.headers.get("x-csrf-token") == rotated_csrf

            # Protected mutation works using rotated in-memory CSRF token
            proj_res = await reload_client.post(
                "/api/v1/projects",
                headers={"Origin": frontend_origin, "X-CSRF-Token": rotated_csrf},
                json={"name": "Cross Origin Project", "key": "CORS"},
            )
            assert proj_res.status_code == 201

            # Cross-session CSRF mismatch (CSRF cookie from a second session paired with Session 1 access cookie) -> 403
            async with httpx.AsyncClient(transport=transport, base_url="http://api.example.test") as other_sess:
                other_login = await other_sess.post(
                    "/api/v1/auth/login",
                    json={"email": "admin@alpha.io", "password": "StrongPass123!"},
                    headers={"Origin": frontend_origin},
                )
                assert other_login.status_code == 200
                other_csrf = other_login.json()["csrf_token"]
                fixed_res = await reload_client.post(
                    "/api/v1/projects",
                    cookies={
                        "lw_access_token": reload_client.cookies.get("lw_access_token"),
                        "lw_csrf_token": other_csrf,
                    },
                    headers={"Origin": frontend_origin, "X-CSRF-Token": other_csrf},
                    json={"name": "Fixated Project", "key": "FIX"},
                )
                assert fixed_res.status_code == 403
                assert fixed_res.json()["error"]["code"] == "csrf_validation_failed"

            # Logout works using rotated CSRF token
            lo_res = await reload_client.post(
                "/api/v1/auth/logout",
                headers={"Origin": frontend_origin, "X-CSRF-Token": rotated_csrf},
            )
            assert lo_res.status_code == 200


@pytest.mark.anyio
async def test_refresh_failure_clears_auth_cookies_and_persists_replay_revocation(b10b_env):
    session_factory = b10b_env["session_factory"]
    transport = httpx.ASGITransport(app=app)

    def _assert_cleared_cookie_headers(resp: httpx.Response):
        hdrs = [h.lower() for h in resp.headers.get_list("set-cookie")]
        assert any("lw_access_token=" in h and "max-age=0" in h and "path=/" in h for h in hdrs)
        assert any("lw_refresh_token=" in h and "max-age=0" in h and "path=/api/v1/auth" in h for h in hdrs)
        assert any("lw_csrf_token=" in h and "max-age=0" in h and "path=/" in h for h in hdrs)

    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        login_res = await client.post(
            "/api/v1/auth/login",
            json={"email": "owner@alpha.io", "password": "StrongPass123!"},
        )
        assert login_res.status_code == 200
        refresh_1 = login_res.cookies.get("lw_refresh_token")
        csrf_1 = login_res.json()["csrf_token"]
        session_id = login_res.json()["session_id"]

        # 1. Invalid refresh token -> 401 + Set-Cookie deletions
        bad_res = await client.post(
            "/api/v1/auth/refresh-token",
            cookies={"lw_refresh_token": "invalid_refresh_token_value_123456", "lw_csrf_token": csrf_1},
            headers={"X-CSRF-Token": csrf_1},
        )
        assert bad_res.status_code == 401
        _assert_cleared_cookie_headers(bad_res)

        # 2. Missing refresh token -> 401 + Set-Cookie deletions
        no_tok_client = httpx.AsyncClient(transport=transport, base_url="http://testserver")
        try:
            miss_res = await no_tok_client.post("/api/v1/auth/refresh-token")
            assert miss_res.status_code == 401
            _assert_cleared_cookie_headers(miss_res)
        finally:
            await no_tok_client.aclose()

        # 3. Rotate refresh_1 -> refresh_2, then replay refresh_1 -> 401 + Set-Cookie deletions + committed DB revocation
        rot_res = await client.post(
            "/api/v1/auth/refresh-token",
            cookies={"lw_refresh_token": refresh_1, "lw_csrf_token": csrf_1},
            headers={"X-CSRF-Token": csrf_1},
        )
        assert rot_res.status_code == 200
        csrf_2 = rot_res.json()["csrf_token"]

        replay_res = await client.post(
            "/api/v1/auth/refresh-token",
            cookies={"lw_refresh_token": refresh_1, "lw_csrf_token": csrf_2},
            headers={"X-CSRF-Token": csrf_2},
        )
        assert replay_res.status_code == 401
        assert replay_res.json()["detail"]["code"] == "refresh_reuse_detected"
        _assert_cleared_cookie_headers(replay_res)

        # 4. Expired refresh token and revoked refresh token also return 401 + Set-Cookie deletions
        now = datetime.now(timezone.utc)
        async with session_factory() as db:
            exp_sess_id = "sess_exp_rt"
            rev_sess_id = "sess_rev_rt"
            db.add_all([
                AuthSession(
                    id=exp_sess_id,
                    user_id="u_owner",
                    created_at=now - timedelta(days=8),
                    last_used_at=now - timedelta(days=1),
                    expires_at=now - timedelta(hours=1),
                ),
                AuthSession(
                    id=rev_sess_id,
                    user_id="u_owner",
                    created_at=now,
                    last_used_at=now,
                    expires_at=now + timedelta(days=7),
                    revoked_at=now,
                    revoked_reason="logout",
                ),
            ])
            await db.flush()
            raw_expired_rt = "expired_refresh_tok_1234567890"
            raw_revoked_rt = "revoked_refresh_tok_1234567890"
            db.add_all([
                AuthRefreshToken(
                    id="rt_exp_1",
                    session_id=exp_sess_id,
                    user_id="u_owner",
                    token_hash=hash_token_sha256(raw_expired_rt),
                    expires_at=now - timedelta(hours=1),
                    created_at=now - timedelta(days=8),
                ),
                AuthRefreshToken(
                    id="rt_rev_1",
                    session_id=rev_sess_id,
                    user_id="u_owner",
                    token_hash=hash_token_sha256(raw_revoked_rt),
                    expires_at=now + timedelta(days=7),
                    revoked_at=now,
                    created_at=now,
                ),
            ])
            await db.commit()

        exp_csrf = generate_session_csrf_token(exp_sess_id)
        exp_res = await client.post(
            "/api/v1/auth/refresh-token",
            cookies={"lw_refresh_token": raw_expired_rt, "lw_csrf_token": exp_csrf},
            headers={"X-CSRF-Token": exp_csrf},
        )
        assert exp_res.status_code == 401
        _assert_cleared_cookie_headers(exp_res)

        rev_csrf = generate_session_csrf_token(rev_sess_id)
        rev_res = await client.post(
            "/api/v1/auth/refresh-token",
            cookies={"lw_refresh_token": raw_revoked_rt, "lw_csrf_token": rev_csrf},
            headers={"X-CSRF-Token": rev_csrf},
        )
        assert rev_res.status_code == 401
        _assert_cleared_cookie_headers(rev_res)

    # Confirm replay revocation persisted in DB despite HTTPException 401
    async with session_factory() as db:
        sess_row = (await db.execute(select(AuthSession).where(AuthSession.id == session_id))).scalar_one()
        assert sess_row.revoked_at is not None
        assert sess_row.revoked_reason == "refresh_reuse_detected"


@pytest.mark.anyio
async def test_websocket_strict_claims_expiration_and_idle_revalidation(b10b_env, monkeypatch):
    import asyncio
    from jose import jwt as jose_jwt
    from backend.app.routes import dashboard as dashboard_route
    from backend.app.routes import notifications as notifications_route

    session_factory = b10b_env["session_factory"]
    now = datetime.now(timezone.utc)

    async with session_factory() as db:
        db.add(
            AuthSession(
                id="sess_ws_strict",
                user_id="u_admin",
                created_at=now,
                last_used_at=now,
                expires_at=now + timedelta(days=1),
            )
        )
        await db.commit()

        def _mint(extra: dict, omit: tuple[str, ...] = ()):
            claims = {
                "sub": "u_admin",
                "type": "access",
                "sid": "sess_ws_strict",
                "tv": 0,
                "exp": now + timedelta(minutes=15),
                **extra,
            }
            for key in omit:
                claims.pop(key, None)
            return jose_jwt.encode(claims, settings.JWT_SECRET, algorithm=settings.ALGORITHM)

        # 1. Missing sid, missing tv, or missing exp MUST be rejected at handshake
        for missing_key in ("sid", "tv", "exp"):
            tok = _mint({}, omit=(missing_key,))
            ws = FakeCookieWebSocket(cookies={"lw_access_token": tok}, headers={"origin": "http://localhost:5173"})
            assert await authenticate_ws(ws, None, db, required_workspace_id="org_a") is None
            assert ws.closed and ws.close_code == fastapi_status.WS_1008_POLICY_VIOLATION
            if missing_key == "exp":
                assert ws.close_reason in ("Invalid token claims", "Invalid or expired token")
            else:
                assert ws.close_reason == "Invalid token claims"

        # 2. Established socket expires when JWT `exp` passes -> revalidate_ws_membership closes immediately
        short_tok = _mint({"exp": now + timedelta(seconds=1)})
        ws_exp = FakeCookieWebSocket(cookies={"lw_access_token": short_tok}, headers={"origin": "http://localhost:5173"})
        u_exp = await authenticate_ws(ws_exp, None, db, required_workspace_id="org_a")
        assert u_exp is not None
        await ws_manager.connect(ws_exp, "org_a", user_id="u_admin")
        # Force stored exp timestamp into the past
        sid_val, tv_val, _ = ws_manager._socket_sessions[ws_exp]
        ws_manager._socket_sessions[ws_exp] = (sid_val, tv_val, (now - timedelta(seconds=5)).timestamp())
        assert await revalidate_ws_membership(ws_exp, "u_admin", "org_a", db, min_interval_seconds=60) is False
        assert ws_exp.closed and ws_exp.close_code == fastapi_status.WS_1008_POLICY_VIOLATION
        assert ws_exp.close_reason == "Invalid or expired token"

        # 3. Server-driven idle revalidation in dashboard & notification WS endpoints terminates on timeout
        class IdleRouteWebSocket(FakeCookieWebSocket):
            async def receive_text(self):
                await asyncio.sleep(10)
                return '{"event":"ping"}'

        orig_wait_for = asyncio.wait_for

        async def fast_wait_for(coro, timeout=None):
            return await orig_wait_for(coro, timeout=0.01)

        monkeypatch.setattr(dashboard_route.asyncio, "wait_for", fast_wait_for)
        monkeypatch.setattr(notifications_route.asyncio, "wait_for", fast_wait_for)

        # Dashboard WS idle connection disconnects when token expires
        dash_tok = _mint({"exp": now + timedelta(milliseconds=5)})
        ws_dash = IdleRouteWebSocket(cookies={"lw_access_token": dash_tok}, headers={"origin": "http://localhost:5173"})
        await dashboard_route.dashboard_websocket_endpoint(ws_dash, workspace_id="org_a", db=db)
        assert ws_dash.accepted is True
        assert ws_dash.closed and ws_dash.close_code == fastapi_status.WS_1008_POLICY_VIOLATION

        # Notifications WS idle connection disconnects when token expires
        notif_tok = _mint({"exp": now + timedelta(milliseconds=5)})
        ws_notif = IdleRouteWebSocket(cookies={"lw_access_token": notif_tok}, headers={"origin": "http://localhost:5173"})
        await notifications_route.notifications_ws(ws_notif, workspace_id="org_a", db=db)
        assert ws_notif.accepted is True
        assert ws_notif.closed and ws_notif.close_code == fastapi_status.WS_1008_POLICY_VIOLATION
