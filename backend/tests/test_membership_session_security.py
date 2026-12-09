"""
Isolated Backend Tests: Batch 1D.2A Active Membership, Authentication & WebSocket Security.
Uses an in-memory SQLite database (sqlite+aiosqlite:///:memory:).
Never connects to or writes against the shared Neon PostgreSQL database.
"""
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from fastapi import status as fastapi_status
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.config import settings
from backend.app.core.security import create_access_token, create_refresh_token, decode_jwt_token, get_password_hash
from backend.app.core.websockets import authenticate_ws, revalidate_ws_membership, ws_manager
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import AuthSession, Membership, Organization, Project, Ticket, User, UserInvitation
from backend.app.routes.tickets import get_user_org_role, is_org_owner


class FakeWebSocket:
    """In-memory WebSocket double for testing real authenticate_ws & ws_manager lifecycle."""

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
async def sec_env():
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
        org_a = Organization(id="org_a", name="Alpha Ops", slug="alpha-ops", created_at=now, updated_at=now)
        org_b = Organization(id="org_b", name="Beta Labs", slug="beta-labs", created_at=now, updated_at=now)
        db.add_all([org_a, org_b])
        await db.flush()

        users = [
            User(
                id="u_active_member",
                email="member@alpha.example.com",
                hashed_password=pw_hash,
                full_name="Active Member",
                role="member",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                created_at=now,
            ),
            User(
                id="u_owner_downgraded",
                email="downgraded@alpha.example.com",
                hashed_password=pw_hash,
                full_name="Downgraded Owner",
                role="owner",  # stale User.role
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                created_at=now,
            ),
            User(
                id="u_susp_owner",
                email="suspowner@alpha.example.com",
                hashed_password=pw_hash,
                full_name="Suspended Owner",
                role="owner",  # stale User.role
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                created_at=now,
            ),
            User(
                id="u_revoked",
                email="revoked@alpha.example.com",
                hashed_password=pw_hash,
                full_name="Revoked Member",
                role="admin",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                created_at=now,
            ),
            User(
                id="u_pending",
                email="pending@alpha.example.com",
                hashed_password=pw_hash,
                full_name="Pending Member",
                role="member",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                created_at=now,
            ),
            User(
                id="u_inactive_acct",
                email="inactive@alpha.example.com",
                hashed_password=pw_hash,
                full_name="Inactive Account",
                role="owner",
                is_active=False,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                created_at=now,
            ),
            User(
                id="u_multi_org",
                email="multi@example.com",
                hashed_password=pw_hash,
                full_name="Multi Org User",
                role="admin",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",  # currently pointed to org_a which is suspended
                created_at=now,
            ),
            User(
                id="u_noorg",
                email="noorg@example.com",
                hashed_password=pw_hash,
                full_name="Fresh Signup",
                role="member",
                is_active=True,
                email_verified=True,
                onboarding_completed=False,
                organization_id=None,
                created_at=now,
            ),
            User(
                id="u_legacy",
                email="legacy@alpha.example.com",
                hashed_password=pw_hash,
                full_name="Legacy User",
                role="manager",
                is_active=True,
                email_verified=True,
                onboarding_completed=True,
                organization_id="org_a",
                created_at=now,
            ),
            User(
                id="u_invited_pending",
                email="invited@alpha.example.com",
                hashed_password=pw_hash,
                full_name="Preprovisioned Invite",
                role="member",
                is_active=True,
                email_verified=False,
                onboarding_completed=False,
                organization_id="org_a",
                created_at=now,
            ),
        ]
        db.add_all(users)
        await db.flush()

        memberships = [
            Membership(id="mem_1", user_id="u_active_member", organization_id="org_a", role="member", status="active", joined_at=now),
            Membership(id="mem_2", user_id="u_owner_downgraded", organization_id="org_a", role="member", status="active", joined_at=now),
            Membership(id="mem_3", user_id="u_susp_owner", organization_id="org_a", role="owner", status="suspended", joined_at=now),
            Membership(id="mem_4", user_id="u_revoked", organization_id="org_a", role="admin", status="revoked", joined_at=now),
            Membership(id="mem_5", user_id="u_pending", organization_id="org_a", role="member", status="pending", joined_at=now),
            Membership(id="mem_6", user_id="u_inactive_acct", organization_id="org_a", role="owner", status="active", joined_at=now),
            Membership(id="mem_7", user_id="u_multi_org", organization_id="org_a", role="owner", status="suspended", joined_at=now),
            Membership(id="mem_8", user_id="u_multi_org", organization_id="org_b", role="member", status="active", joined_at=now),
        ]
        db.add_all(memberships)

        inv = UserInvitation(
            id="inv_pending_1",
            email="invited@alpha.example.com",
            organization_id="org_a",
            role="member",
            token="tok_inv_1",
            invited_by_id="u_active_member",
            status="pending",
            expires_at=now + timedelta(days=7),
            created_at=now,
        )
        db.add(inv)

        proj_a = Project(
            id="proj_a",
            name="Alpha Core",
            key="ALP",
            organization_id="org_a",
            lead_id="u_susp_owner",
            status="active",
            visibility="organization",
            created_at=now,
            updated_at=now,
        )
        proj_b = Project(
            id="proj_b",
            name="Beta Core",
            key="BET",
            organization_id="org_b",
            lead_id="u_multi_org",
            status="active",
            visibility="organization",
            created_at=now,
            updated_at=now,
        )
        db.add_all([proj_a, proj_b])
        await db.flush()

        ticket_a = Ticket(
            id="tkt_a_1",
            ticket_number="ALP-101",
            project_id="proj_a",
            reporter_id="u_active_member",
            title="Alpha Ticket",
            description="Test ticket",
            severity="critical",
            status="open",
            created_at=now,
            updated_at=now,
        )
        db.add(ticket_a)
        for u_obj in users:
            db.add(
                AuthSession(
                    id=f"sess_{u_obj.id}",
                    user_id=u_obj.id,
                    created_at=now,
                    last_used_at=now,
                    expires_at=now + timedelta(days=1),
                )
            )
        await db.commit()

    def tok_for(uid: str, role: str, org_id: str | None, email: str) -> str:
        return create_access_token(
            subject=uid,
            role=role,
            org_id=org_id,
            email=email,
            session_id=f"sess_{uid}",
            token_version=0,
        )

    tokens = {
        "active_member": tok_for("u_active_member", "member", "org_a", "member@alpha.example.com"),
        "downgraded_stale_jwt": tok_for("u_owner_downgraded", "owner", "org_a", "downgraded@alpha.example.com"),
        "susp_owner": tok_for("u_susp_owner", "owner", "org_a", "suspowner@alpha.example.com"),
        "revoked": tok_for("u_revoked", "admin", "org_a", "revoked@alpha.example.com"),
        "pending": tok_for("u_pending", "member", "org_a", "pending@alpha.example.com"),
        "inactive_acct": tok_for("u_inactive_acct", "owner", "org_a", "inactive@alpha.example.com"),
        "multi_org": tok_for("u_multi_org", "owner", "org_a", "multi@example.com"),
        "noorg": tok_for("u_noorg", "member", None, "noorg@example.com"),
        "legacy": tok_for("u_legacy", "manager", "org_a", "legacy@alpha.example.com"),
        "invited_pending": tok_for("u_invited_pending", "member", "org_a", "invited@alpha.example.com"),
    }

    try:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
            yield {
                "client": client,
                "tokens": tokens,
                "session_factory": session_factory,
            }
    finally:
        ws_manager._active_connections.clear()
        ws_manager._user_connections.clear()
        ws_manager._socket_meta.clear()
        ws_manager._last_revalidated.clear()
        app.dependency_overrides.clear()
        await engine.dispose()


def _hdr(tok: str) -> dict:
    return {"Authorization": f"Bearer {tok}"}


@pytest.mark.anyio
async def test_active_vs_suspended_revoked_pending_and_inactive_api_access(sec_env):
    client = sec_env["client"]
    tokens = sec_env["tokens"]

    # 1. Active member retains authorized API access
    ok_res = await client.get("/api/v1/projects", headers=_hdr(tokens["active_member"]))
    assert ok_res.status_code == 200
    assert any(p["id"] == "proj_a" for p in ok_res.json())

    # 2. Suspended Owner (stale User.role='owner', Membership.status='suspended') is denied on org routes
    susp_proj = await client.get("/api/v1/projects", headers=_hdr(tokens["susp_owner"]))
    assert susp_proj.status_code == 403
    assert susp_proj.json()["error"]["code"] == "membership_suspended"

    susp_ws = await client.patch(
        "/api/v1/settings/workspace",
        headers=_hdr(tokens["susp_owner"]),
        json={"name": "Hijacked"},
    )
    assert susp_ws.status_code == 403
    assert susp_ws.json()["error"]["code"] == "membership_suspended"

    # 3. Revoked and pending memberships cannot access workspace APIs
    rev_res = await client.get("/api/v1/projects", headers=_hdr(tokens["revoked"]))
    assert rev_res.status_code == 403
    assert rev_res.json()["error"]["code"] == "membership_revoked"

    pend_res = await client.get("/api/v1/projects", headers=_hdr(tokens["pending"]))
    assert pend_res.status_code == 403
    assert pend_res.json()["error"]["code"] == "membership_pending"

    # 4. Inactive user account is rejected
    inact_res = await client.get("/api/v1/projects", headers=_hdr(tokens["inactive_acct"]))
    assert inact_res.status_code == 403


@pytest.mark.anyio
async def test_stale_jwt_and_refresh_role_enforcement_and_ticket_owner_fallback(sec_env):
    client = sec_env["client"]
    tokens = sec_env["tokens"]
    session_factory = sec_env["session_factory"]

    # Stale JWT has role='owner', stale User.role='owner', but Membership.role='member'
    # Cannot mutate workspace settings or access Owner ticket governance
    ws_deny = await client.patch(
        "/api/v1/settings/workspace",
        headers=_hdr(tokens["downgraded_stale_jwt"]),
        json={"name": "Bypass Attempt"},
    )
    assert ws_deny.status_code == 403

    rbac_res = await client.get("/api/v1/settings/rbac", headers=_hdr(tokens["downgraded_stale_jwt"]))
    assert rbac_res.status_code == 200
    assert rbac_res.json()["caller_role"] == "member"

    # Ticket governance denies downgraded owner and suspended owner (no User.role fallback!)
    patch_tkt_downgraded = await client.patch(
        "/api/v1/tickets/tkt_a_1",
        headers=_hdr(tokens["downgraded_stale_jwt"]),
        json={"assignee_id": "u_active_member"},
    )
    assert patch_tkt_downgraded.status_code == 403

    patch_tkt_susp = await client.patch(
        "/api/v1/tickets/tkt_a_1",
        headers=_hdr(tokens["susp_owner"]),
        json={"assignee_id": "u_active_member"},
    )
    assert patch_tkt_susp.status_code == 403
    assert patch_tkt_susp.json()["error"]["code"] == "membership_suspended"

    # Verify sync ticket helpers directly: suspended owner never evaluates as owner
    async with session_factory() as db:
        from sqlalchemy import select
        from sqlalchemy.orm import joinedload

        u_susp = (
            await db.execute(
                select(User).options(joinedload(User.memberships)).where(User.id == "u_susp_owner")
            )
        ).unique().scalar_one()
        assert is_org_owner(u_susp, "org_a") is False
        assert get_user_org_role(u_susp, "org_a") == ""

    # Token refresh mints authoritative role ('member') rather than stale User.role ('owner')
    login_downgraded = await client.post(
        "/api/v1/auth/login",
        json={"email": "downgraded@alpha.example.com", "password": "TestPass123!"},
    )
    assert login_downgraded.status_code == 200
    csrf_downgraded = login_downgraded.cookies.get("lw_csrf_token")
    ref_res = await client.post(
        "/api/v1/auth/refresh-token",
        headers={"X-CSRF-Token": csrf_downgraded},
    )
    assert ref_res.status_code == 200
    ref_data = ref_res.json()
    assert ref_data["user"]["role"] == "member"
    decoded_access = decode_jwt_token(ref_res.cookies.get("lw_access_token"), expected_type="access")
    assert decoded_access["role"] == "member"

    # Login for suspended owner returns null org context & does not leak stale 'owner' role
    login_susp = await client.post(
        "/api/v1/auth/login",
        json={"email": "suspowner@alpha.example.com", "password": "TestPass123!"},
    )
    assert login_susp.status_code == 200
    susp_login_data = login_susp.json()
    assert susp_login_data["user"]["role"] == "member"
    assert susp_login_data["user"]["organization_id"] is None
    assert susp_login_data["user"]["organization_required"] is True
    assert susp_login_data["user"]["access_revoked_reason"] == "membership_suspended"
    decoded_susp = decode_jwt_token(login_susp.cookies.get("lw_access_token"), expected_type="access")
    assert decoded_susp.get("role") is None
    assert decoded_susp.get("org_id") is None
    client.cookies.clear()


@pytest.mark.anyio
async def test_multi_organization_isolation_and_explicit_switching(sec_env):
    client = sec_env["client"]
    tokens = sec_env["tokens"]

    # u_multi_org currently points to org_a (suspended), while holding active membership in org_b.
    # Requests without switching MUST NOT silently fall back to org_b!
    res_org_a = await client.get("/api/v1/projects", headers=_hdr(tokens["multi_org"]))
    assert res_org_a.status_code == 403
    err_body = res_org_a.json()["detail"]
    assert err_body["code"] == "membership_suspended"
    assert any(o["id"] == "org_b" for o in err_body["active_organizations"])

    # Switching back to suspended org_a is blocked -> 403
    sw_bad = await client.post(
        "/api/v1/auth/switch-organization",
        headers=_hdr(tokens["multi_org"]),
        json={"organization_id": "org_a"},
    )
    assert sw_bad.status_code == 403

    # Switching to authorized org_b succeeds and returns fresh tokens scoped to org_b
    sw_ok = await client.post(
        "/api/v1/auth/switch-organization",
        headers=_hdr(tokens["multi_org"]),
        json={"organization_id": "org_b"},
    )
    assert sw_ok.status_code == 200
    sw_data = sw_ok.json()
    assert sw_data["user"]["organization_id"] == "org_b"
    assert sw_data["user"]["role"] == "member"

    # With switched org_b token, u_multi_org sees only org_b projects (never org_a)
    switched_access = sw_ok.cookies.get("lw_access_token")
    res_org_b = await client.get("/api/v1/projects", headers=_hdr(switched_access))
    assert res_org_b.status_code == 200
    proj_ids = [p["id"] for p in res_org_b.json()]
    assert "proj_b" in proj_ids
    assert "proj_a" not in proj_ids


@pytest.mark.anyio
async def test_onboarding_and_legacy_vs_pending_invite_compatibility(sec_env):
    client = sec_env["client"]
    tokens = sec_env["tokens"]

    # 1. Pre-provisioned pending invitation without Membership row cannot access workspace prematurely
    inv_res = await client.get("/api/v1/projects", headers=_hdr(tokens["invited_pending"]))
    assert inv_res.status_code == 403
    assert inv_res.json()["error"]["code"] == "invitation_pending"

    # 2. Legacy user without authoritative Membership row is denied once fallback is disabled (default=False)
    assert settings.LEGACY_MEMBERSHIP_FALLBACK_ENABLED is False
    leg_res = await client.get("/api/v1/projects", headers=_hdr(tokens["legacy"]))
    assert leg_res.status_code == 403
    assert leg_res.json()["error"]["code"] == "organization_required"

    # Legacy alias roles on authoritative Membership rows still normalize cleanly
    from backend.app.services.membership_auth import get_user_org_role_sync
    alias_user = User(id="u_alias", email="alias@alpha.example.com", hashed_password="h", full_name="Alias", role="owner", organization_id="org_a")
    alias_user.memberships = [
        Membership(id="mem_al_1", user_id="u_alias", organization_id="org_a", role="developer", status="active")
    ]
    assert get_user_org_role_sync(alias_user, "org_a") == "member"
    alias_user.memberships[0].role = "project_manager"
    assert get_user_org_role_sync(alias_user, "org_a") == "manager"

    # 3. User without organization can check /auth/me and create a new organization
    me_res = await client.get("/api/v1/auth/me", headers=_hdr(tokens["noorg"]))
    assert me_res.status_code == 200
    assert me_res.json()["organization_required"] is True

    create_org = await client.post(
        "/api/v1/organizations",
        headers=_hdr(tokens["noorg"]),
        json={"name": "Gamma Onboarding Org"},
    )
    assert create_org.status_code == 201


@pytest.mark.anyio
async def test_websocket_auth_cross_org_rejection_and_live_session_revocation(sec_env):
    tokens = sec_env["tokens"]
    session_factory = sec_env["session_factory"]

    async with session_factory() as db:
        # 1. Suspended, revoked, pending, inactive, and pre-provisioned invited users are rejected at WS handshake
        for key in ("susp_owner", "revoked", "pending", "inactive_acct", "invited_pending"):
            ws_bad = FakeWebSocket()
            auth_user = await authenticate_ws(ws_bad, tokens[key], db, required_workspace_id="org_a")
            assert auth_user is None
            assert ws_bad.closed is True
            assert ws_bad.close_code == fastapi_status.WS_1008_POLICY_VIOLATION

        # 2. Cross-organization WS subscription is rejected (active org_a member requesting org_b)
        ws_cross = FakeWebSocket()
        cross_user = await authenticate_ws(ws_cross, tokens["active_member"], db, required_workspace_id="org_b")
        assert cross_user is None
        assert ws_cross.closed is True
        assert ws_cross.close_code == fastapi_status.WS_1008_POLICY_VIOLATION

        # 3. Active member connects across two browser tabs -> both receive broadcasts initially
        tab1 = FakeWebSocket()
        tab2 = FakeWebSocket()
        u1 = await authenticate_ws(tab1, tokens["active_member"], db, required_workspace_id="org_a")
        u2 = await authenticate_ws(tab2, tokens["active_member"], db, required_workspace_id="org_a")
        assert u1 is not None and u2 is not None
        await ws_manager.connect(tab1, "org_a", user_id="u_active_member")
        await ws_manager.connect(tab2, "org_a", user_id="u_active_member")

        await ws_manager.broadcast("org_a", "ticket_updated", {"id": "tkt_a_1"})
        assert any("ticket_updated" in msg for msg in tab1.sent_messages)
        assert any("ticket_updated" in msg for msg in tab2.sent_messages)

        msg_count_tab1_before = len(tab1.sent_messages)
        msg_count_tab2_before = len(tab2.sent_messages)

        # 4. Revoke active sessions on suspension -> both tabs receive workspace_access_revoked + 1008 close
        revoked_tabs = await ws_manager.revoke_user_workspace_sessions(
            user_id="u_active_member",
            workspace_id="org_a",
            reason="membership_suspended",
        )
        assert revoked_tabs == 2
        assert tab1.closed is True and tab1.close_code == fastapi_status.WS_1008_POLICY_VIOLATION
        assert tab2.closed is True and tab2.close_code == fastapi_status.WS_1008_POLICY_VIOLATION
        assert any("workspace_access_revoked" in msg for msg in tab1.sent_messages)
        assert any("workspace_access_revoked" in msg for msg in tab2.sent_messages)

        # Future org broadcasts do not reach revoked tabs
        msg_count_tab1_after_revoke = len(tab1.sent_messages)
        msg_count_tab2_after_revoke = len(tab2.sent_messages)
        assert msg_count_tab1_after_revoke == msg_count_tab1_before + 1
        assert msg_count_tab2_after_revoke == msg_count_tab2_before + 1
        await ws_manager.broadcast("org_a", "ticket_updated", {"id": "tkt_secret_after_revoke"})
        assert len(tab1.sent_messages) == msg_count_tab1_after_revoke
        assert len(tab2.sent_messages) == msg_count_tab2_after_revoke

        # 5. Revalidation helper terminates an open socket when DB membership flips to suspended
        tab3 = FakeWebSocket()
        u3 = await authenticate_ws(tab3, tokens["active_member"], db, required_workspace_id="org_a")
        assert u3 is not None
        await ws_manager.connect(tab3, "org_a", user_id="u_active_member")

        from sqlalchemy import select
        mem_row = (
            await db.execute(
                select(Membership).where(
                    Membership.user_id == "u_active_member",
                    Membership.organization_id == "org_a",
                )
            )
        ).scalar_one()
        mem_row.status = "suspended"
        await db.commit()

        still_valid = await revalidate_ws_membership(
            tab3,
            "u_active_member",
            "org_a",
            db,
            min_interval_seconds=0,
        )
        assert still_valid is False
        assert tab3.closed is True
        assert tab3.close_code == fastapi_status.WS_1008_POLICY_VIOLATION
