"""
Batch 17 — Secure Google Sign-In Integration Tests.

Runs completely isolated against in-memory SQLite and `httpx.MockTransport`
for Google Token & JWKS endpoints with dynamically signed RS256 ID tokens.
Never writes to Neon PostgreSQL and never makes live Google OAuth calls.
"""
from __future__ import annotations

import base64
from datetime import datetime, timedelta, timezone
import json
import time
from typing import Any, Dict, List, Optional
from urllib.parse import parse_qs, urlparse

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
import httpx
from jose import jwt
import pytest
import pytest_asyncio
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.config import settings
from backend.app.core.security import get_password_hash, hash_token_sha256, verify_password
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import (
    AuthSession,
    Membership,
    OAuthLoginState,
    Organization,
    User,
    UserInvitation,
)
from backend.app.services.google_oauth import google_oauth_service


def _b64uint(val: int) -> str:
    raw = val.to_bytes((val.bit_length() + 7) // 8, "big")
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _generate_rsa_keypair(kid: str = "google-test-key-1"):
    private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    private_pem = private_key.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("ascii")
    pub_nums = private_key.public_key().public_numbers()
    jwk_dict = {
        "kty": "RSA",
        "use": "sig",
        "alg": "RS256",
        "kid": kid,
        "n": _b64uint(pub_nums.n),
        "e": _b64uint(pub_nums.e),
    }
    return private_pem, jwk_dict


def _make_id_token(
    private_pem: str,
    *,
    kid: str = "google-test-key-1",
    sub: str = "google-sub-1001",
    email: str = "alice.google@example.com",
    email_verified: Any = True,
    name: str = "Alice Google",
    picture: str = "https://lh3.googleusercontent.com/a/avatar123",
    nonce: str,
    aud: str = "test-google-client-id.apps.googleusercontent.com",
    iss: str = "https://accounts.google.com",
    exp_offset_seconds: int = 300,
) -> str:
    now_ts = int(time.time())
    payload = {
        "iss": iss,
        "azp": aud,
        "aud": aud,
        "sub": sub,
        "email": email,
        "email_verified": email_verified,
        "name": name,
        "picture": picture,
        "nonce": nonce,
        "iat": now_ts,
        "exp": now_ts + exp_offset_seconds,
    }
    return jwt.encode(payload, private_pem, algorithm="RS256", headers={"kid": kid})


class MockGoogleProvider:
    def __init__(self):
        self.private_pem, self.jwk_dict = _generate_rsa_keypair()
        self.other_private_pem, _ = _generate_rsa_keypair("other-key")
        self.token_requests: List[Dict[str, str]] = []
        self.jwks_requests: int = 0
        self.next_id_token_factory = None
        self.token_error_response: Optional[httpx.Response] = None

    def transport(self) -> httpx.MockTransport:
        async def handler(request: httpx.Request) -> httpx.Response:
            url = str(request.url)
            if url.startswith(settings.GOOGLE_JWKS_URL):
                self.jwks_requests += 1
                return httpx.Response(
                    200,
                    json={"keys": [self.jwk_dict]},
                    headers={"Cache-Control": "public, max-age=300"},
                )
            if url.startswith(settings.GOOGLE_TOKEN_URL):
                body_str = request.content.decode("utf-8") if request.content else ""
                parsed = {k: v[0] for k, v in parse_qs(body_str, keep_blank_values=True).items()}
                self.token_requests.append(parsed)
                if self.token_error_response is not None:
                    resp = self.token_error_response
                    self.token_error_response = None
                    return resp
                id_token = self.next_id_token_factory(parsed)
                return httpx.Response(
                    200,
                    json={
                        "access_token": "ya29.mock-google-access-token",
                        "expires_in": 3599,
                        "token_type": "Bearer",
                        "scope": "openid email profile",
                        "id_token": id_token,
                    },
                )
            return httpx.Response(404, json={"error": "unexpected_url"})

        return httpx.MockTransport(handler)


@pytest_asyncio.fixture
async def g17_env(monkeypatch):
    monkeypatch.setattr(settings, "ENVIRONMENT", "testing")
    monkeypatch.setattr(settings, "REQUIRE_EMAIL_VERIFICATION", True)
    monkeypatch.setattr(settings, "FRONTEND_BASE_URL", "http://localhost:5173")
    monkeypatch.setattr(settings, "PUBLIC_API_BASE_URL", "http://localhost:8000")
    monkeypatch.setattr(settings, "GOOGLE_CLIENT_ID", "test-google-client-id.apps.googleusercontent.com")
    monkeypatch.setattr(settings, "GOOGLE_CLIENT_SECRET", "GOCSPX-test-secret-never-logged")
    monkeypatch.setattr(settings, "GOOGLE_REDIRECT_URI", None)

    provider = MockGoogleProvider()
    google_oauth_service.set_transport(provider.transport())

    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
    )
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)

    async def override_get_db():
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db

    now = datetime.now(timezone.utc)
    pw_hash = get_password_hash("StrongPass123!")

    async with session_factory() as db:
        existing_org = Organization(
            id="org_existing",
            name="Acme Corp",
            slug="acme-corp",
            plan="pro",
            created_at=now,
        )
        local_user = User(
            id="usr_local_1",
            email="local.user@example.com",
            hashed_password=pw_hash,
            auth_provider="local",
            full_name="Local Existing User",
            role="member",
            is_active=True,
            email_verified=False,
            onboarding_completed=False,
            organization_id=None,
            created_at=now,
        )
        suspended_google_user = User(
            id="usr_suspended_g",
            email="suspended.g@example.com",
            hashed_password=None,
            auth_provider="google",
            google_sub="google-sub-suspended",
            full_name="Suspended Google User",
            role="member",
            is_active=False,
            email_verified=True,
            onboarding_completed=False,
            organization_id=None,
            created_at=now,
        )
        other_google_user = User(
            id="usr_other_g",
            email="other.g@example.com",
            hashed_password=None,
            auth_provider="google",
            google_sub="google-sub-other-999",
            full_name="Other Google User",
            role="member",
            is_active=True,
            email_verified=True,
            onboarding_completed=False,
            organization_id=None,
            created_at=now,
        )
        db.add_all([existing_org, local_user, suspended_google_user, other_google_user])
        await db.commit()

    yield {
        "session_factory": session_factory,
        "provider": provider,
    }

    app.dependency_overrides.clear()
    google_oauth_service.set_transport(None)
    await engine.dispose()


async def _start_google_and_extract(client: httpx.AsyncClient, *, intent: str = "login", redirect: Optional[str] = None):
    payload: Dict[str, Any] = {"intent": intent}
    if redirect is not None:
        payload["redirect"] = redirect
    start_resp = await client.post("/api/v1/auth/google/start", json=payload)
    assert start_resp.status_code == 200
    auth_url = start_resp.json()["authorization_url"]
    parsed = urlparse(auth_url)
    qs = parse_qs(parsed.query)
    return {
        "auth_url": auth_url,
        "state": qs["state"][0],
        "nonce": qs["nonce"][0],
        "code_challenge": qs["code_challenge"][0],
        "code_challenge_method": qs["code_challenge_method"][0],
        "redirect_uri": qs["redirect_uri"][0],
    }


@pytest.mark.asyncio
async def test_google_unconfigured_and_open_redirect_protection(g17_env, monkeypatch):
    monkeypatch.setattr(settings, "GOOGLE_CLIENT_ID", None)
    monkeypatch.setattr(settings, "GOOGLE_CLIENT_SECRET", None)

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://localhost:8000") as client:
        prov = await client.get("/api/v1/auth/providers")
        assert prov.status_code == 200
        assert prov.json() == {"google": {"enabled": False, "error_code": "google_oauth_unconfigured"}}

        start = await client.post("/api/v1/auth/google/start", json={"intent": "login"})
        assert start.status_code == 503
        assert start.json()["detail"]["code"] == "google_oauth_unconfigured"
        assert "GOCSPX" not in start.text


@pytest.mark.asyncio
async def test_google_new_user_registration_pkce_cookies_onboarding_and_no_dummy_password(g17_env):
    provider: MockGoogleProvider = g17_env["provider"]
    session_factory = g17_env["session_factory"]

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://localhost:8000", follow_redirects=False) as client:
        prov = await client.get("/api/v1/auth/providers")
        assert prov.status_code == 200
        assert prov.json()["google"]["enabled"] is True

        # Untrusted external redirect must be stripped cleanly
        oauth_params = await _start_google_and_extract(client, intent="register", redirect="https://evil.example/steal")
        assert oauth_params["code_challenge_method"] == "S256"
        assert oauth_params["redirect_uri"] == "http://localhost:8000/api/v1/auth/google/callback"
        assert "GOCSPX" not in oauth_params["auth_url"]

        provider.next_id_token_factory = lambda _req: _make_id_token(
            provider.private_pem,
            sub="google-new-sub-777",
            email="NewGoogleUser@example.com",
            email_verified=True,
            name="Nina Google",
            nonce=oauth_params["nonce"],
        )

        cb = await client.get(
            "/api/v1/auth/google/callback",
            params={"code": "auth-code-777", "state": oauth_params["state"]},
        )
        assert cb.status_code == 302
        loc = urlparse(cb.headers["location"])
        assert f"{loc.scheme}://{loc.netloc}{loc.path}" == "http://localhost:5173/auth/google/callback"
        assert parse_qs(loc.query)["status"] == ["success"]
        assert "redirect" not in parse_qs(loc.query)

        # Verify backend exchanged code with client_secret & PKCE code_verifier
        assert len(provider.token_requests) == 1
        assert provider.token_requests[0]["code"] == "auth-code-777"
        assert provider.token_requests[0]["client_secret"] == "GOCSPX-test-secret-never-logged"
        assert len(provider.token_requests[0]["code_verifier"]) >= 43

        # Standard HttpOnly cookie session + CSRF established (no Google tokens leaked)
        assert client.cookies.get(settings.AUTH_COOKIE_ACCESS_NAME)
        assert client.cookies.get(settings.AUTH_COOKIE_REFRESH_NAME)
        csrf_cookie = client.cookies.get(settings.AUTH_COOKIE_CSRF_NAME)
        assert csrf_cookie

        me_resp = await client.get("/api/v1/auth/me")
        assert me_resp.status_code == 200
        me = me_resp.json()
        assert me["email"] == "newgoogleuser@example.com"
        assert me["email_verified"] is True
        assert me["organization_required"] is True
        assert me["organization_id"] is None

        # Must NEVER grant org access automatically, but verified Google user can onboard an organization
        org_resp = await client.post(
            "/api/v1/organizations",
            json={"name": "Nina Labs", "industry": "Technology"},
            headers={"X-CSRF-Token": csrf_cookie, "Origin": "http://localhost:5173"},
        )
        assert org_resp.status_code == 201
        assert org_resp.json()["name"] == "Nina Labs"

        # Logout revokes session cleanly
        csrf_after = client.cookies.get(settings.AUTH_COOKIE_CSRF_NAME) or csrf_cookie
        logout_resp = await client.post(
            "/api/v1/auth/logout",
            headers={"X-CSRF-Token": csrf_after, "Origin": "http://localhost:5173"},
        )
        assert logout_resp.status_code == 200
        assert (await client.get("/api/v1/auth/me")).status_code == 401

        # Password login & forgot-password must safely reject/ignore passwordless Google-only account without crashing
        pw_login = await client.post(
            "/api/v1/auth/login",
            json={"email": "newgoogleuser@example.com", "password": "AnyPassword123!"},
        )
        assert pw_login.status_code == 401

    async with session_factory() as db:
        u = (await db.execute(select(User).where(User.google_sub == "google-new-sub-777"))).scalars().first()
        assert u is not None
        assert u.hashed_password is None
        assert u.auth_provider == "google"
        assert u.email_verified is True


@pytest.mark.asyncio
async def test_google_only_forgot_password_safe_noop_with_brevo_configured(g17_env, monkeypatch):
    provider: MockGoogleProvider = g17_env["provider"]
    monkeypatch.setattr(settings, "BREVO_API_KEY", "xkeysib-test-secret-1234567890")
    monkeypatch.setattr(settings, "BREVO_SENDER_EMAIL", "noreply@liveworkspace.io")
    sent_calls = []
    from backend.app.services.email_service import email_service
    email_service.set_transport(httpx.MockTransport(lambda req: sent_calls.append(str(req.url)) or httpx.Response(201, json={"messageId": "<1>"})))

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://localhost:8000", follow_redirects=False) as client:
        st = await _start_google_and_extract(client, intent="register")
        provider.next_id_token_factory = lambda _req: _make_id_token(
            provider.private_pem,
            sub="google-sub-forgot-safe",
            email="forgot.google@example.com",
            nonce=st["nonce"],
        )
        await client.get("/api/v1/auth/google/callback", params={"code": "c-fp", "state": st["state"]})
        forgot_resp = await client.post(
            "/api/v1/auth/forgot-password",
            json={"email": "forgot.google@example.com"},
        )
        assert forgot_resp.status_code == 200
        assert len(sent_calls) == 0


@pytest.mark.asyncio
async def test_google_returning_user_login_and_invitation_redirect(g17_env):
    provider: MockGoogleProvider = g17_env["provider"]
    session_factory = g17_env["session_factory"]

    now = datetime.now(timezone.utc)
    raw_invite = "inv-token-google-123"
    async with session_factory() as db:
        inv = UserInvitation(
            id="inv_g_1",
            email="invitee.google@example.com",
            role="member",
            organization_id="org_existing",
            invited_by_id="usr_local_1",
            token_hash=hash_token_sha256(raw_invite),
            status="pending",
            expires_at=now + timedelta(days=2),
            created_at=now,
        )
        db.add(inv)
        await db.commit()

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://localhost:8000", follow_redirects=False) as client:
        oauth_1 = await _start_google_and_extract(
            client,
            intent="register",
            redirect=f"/auth/accept-invitation?token={raw_invite}",
        )
        provider.next_id_token_factory = lambda _req: _make_id_token(
            provider.private_pem,
            sub="google-sub-invitee-55",
            email="invitee.google@example.com",
            email_verified=True,
            nonce=oauth_1["nonce"],
        )
        cb_1 = await client.get(
            "/api/v1/auth/google/callback",
            params={"code": "code-inv-1", "state": oauth_1["state"]},
        )
        assert cb_1.status_code == 302
        qs_1 = parse_qs(urlparse(cb_1.headers["location"]).query)
        assert qs_1["status"] == ["success"]
        assert qs_1["redirect"] == [f"/auth/accept-invitation?token={raw_invite}"]

        # Accept organization invitation with Google-authenticated session + CSRF
        csrf = client.cookies.get(settings.AUTH_COOKIE_CSRF_NAME)
        acc = await client.post(
            "/api/v1/users/invitations/accept",
            json={"token": raw_invite},
            headers={"X-CSRF-Token": csrf, "Origin": "http://localhost:5173"},
        )
        assert acc.status_code == 200
        assert acc.json()["organization_id"] == "org_existing"

        # Returning login with same Google sub must reuse existing user & membership cleanly
        oauth_2 = await _start_google_and_extract(client, intent="login")
        provider.next_id_token_factory = lambda _req: _make_id_token(
            provider.private_pem,
            sub="google-sub-invitee-55",
            email="invitee.google@example.com",
            email_verified=True,
            nonce=oauth_2["nonce"],
        )
        cb_2 = await client.get(
            "/api/v1/auth/google/callback",
            params={"code": "code-inv-2", "state": oauth_2["state"]},
        )
        assert cb_2.status_code == 302
        me = (await client.get("/api/v1/auth/me")).json()
        assert me["organization_id"] == "org_existing"
        assert me["organization_required"] is False


@pytest.mark.asyncio
async def test_existing_password_account_requires_verified_linking_never_silent(g17_env):
    provider: MockGoogleProvider = g17_env["provider"]
    session_factory = g17_env["session_factory"]

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://localhost:8000", follow_redirects=False) as client:
        oauth_params = await _start_google_and_extract(client, intent="login")
        provider.next_id_token_factory = lambda _req: _make_id_token(
            provider.private_pem,
            sub="google-sub-for-local-1",
            email="local.user@example.com",
            email_verified=True,
            nonce=oauth_params["nonce"],
        )
        cb = await client.get(
            "/api/v1/auth/google/callback",
            params={"code": "code-link-1", "state": oauth_params["state"]},
        )
        assert cb.status_code == 302
        qs = parse_qs(urlparse(cb.headers["location"]).query)
        assert qs["status"] == ["link_required"]
        challenge = qs["challenge"][0]

        # MUST NOT log user in or link google_sub before existing password authentication
        assert not client.cookies.get(settings.AUTH_COOKIE_ACCESS_NAME)
        assert (await client.get("/api/v1/auth/me")).status_code == 401

        # Wrong password rejected (401)
        bad_confirm = await client.post(
            "/api/v1/auth/google/link/confirm",
            json={"challenge": challenge, "password": "WrongPassword!99"},
            headers={"Origin": "http://localhost:5173"},
        )
        assert bad_confirm.status_code == 401
        assert not client.cookies.get(settings.AUTH_COOKIE_ACCESS_NAME)

        # Correct password completes verified linking & signs user in
        ok_confirm = await client.post(
            "/api/v1/auth/google/link/confirm",
            json={"challenge": challenge, "password": "StrongPass123!"},
            headers={"Origin": "http://localhost:5173"},
        )
        assert ok_confirm.status_code == 200
        assert ok_confirm.json()["user"]["email"] == "local.user@example.com"
        assert ok_confirm.json()["user"]["email_verified"] is True
        assert client.cookies.get(settings.AUTH_COOKIE_ACCESS_NAME)

        # Replay of link challenge must fail
        replay = await client.post(
            "/api/v1/auth/google/link/confirm",
            json={"challenge": challenge, "password": "StrongPass123!"},
            headers={"Origin": "http://localhost:5173"},
        )
        assert replay.status_code == 400

    async with session_factory() as db:
        u = (await db.execute(select(User).where(User.id == "usr_local_1"))).scalars().first()
        assert u.google_sub == "google-sub-for-local-1"
        assert u.auth_provider == "linked"
        assert u.email_verified is True


@pytest.mark.asyncio
async def test_google_conflicts_replays_tampered_tokens_and_suspended_accounts(g17_env):
    provider: MockGoogleProvider = g17_env["provider"]
    session_factory = g17_env["session_factory"]

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://localhost:8000", follow_redirects=False) as client:
        # 1. User cancels consent
        cancel_cb = await client.get("/api/v1/auth/google/callback", params={"error": "access_denied"})
        assert cancel_cb.status_code == 302
        assert parse_qs(urlparse(cancel_cb.headers["location"]).query)["oauth_error"] == ["cancelled"]

        # 2. Missing lw_oauth_state browser-binding cookie rejected without calling Google
        no_cookie_client = httpx.AsyncClient(transport=transport, base_url="http://localhost:8000", follow_redirects=False)
        try:
            oauth_1 = await _start_google_and_extract(client, intent="login")
            saved_binding_cookie = client.cookies.get("lw_oauth_state")
            bad_cb = await no_cookie_client.get(
                "/api/v1/auth/google/callback",
                params={"code": "stolen-code", "state": oauth_1["state"]},
            )
            assert parse_qs(urlparse(bad_cb.headers["location"]).query)["oauth_error"] == ["oauth_state_mismatch"]
            assert len(provider.token_requests) == 0

            # 3. Single-use state replay rejected after valid consumption
            provider.next_id_token_factory = lambda _req: _make_id_token(
                provider.private_pem,
                sub="google-sub-replay-ok",
                email="replay.ok@example.com",
                email_verified=False,  # unverified email rejected cleanly
                nonce=oauth_1["nonce"],
            )
            unverified_cb = await client.get(
                "/api/v1/auth/google/callback",
                params={"code": "code-unverified", "state": oauth_1["state"]},
            )
            assert parse_qs(urlparse(unverified_cb.headers["location"]).query)["oauth_error"] == ["google_email_unverified"]
            assert len(provider.token_requests) == 1

            replay_cb = await client.get(
                "/api/v1/auth/google/callback",
                params={"code": "code-unverified", "state": oauth_1["state"]},
                cookies={"lw_oauth_state": saved_binding_cookie},
            )
            assert parse_qs(urlparse(replay_cb.headers["location"]).query)["oauth_error"] == ["invalid_or_expired_state"]
            assert len(provider.token_requests) == 1
        finally:
            await no_cookie_client.aclose()

        # 4. Wrong nonce, tampered signature, wrong aud, expired ID token, and wrong issuer all rejected
        for label, overrides in [
            ("bad_nonce", {"nonce": "wrong-nonce-value", "err": "google_nonce_invalid"}),
            ("bad_sig", {"use_other_key": True, "err": "google_id_token_invalid"}),
            ("bad_aud", {"aud": "wrong-client-id", "err": "google_id_token_invalid"}),
            ("expired", {"exp_offset_seconds": -60, "err": "google_id_token_invalid"}),
            ("bad_iss", {"iss": "https://evil-issuer.example.com", "err": "google_id_token_invalid"}),
        ]:
            st = await _start_google_and_extract(client, intent="login")
            expected_err = overrides.pop("err")
            use_other = overrides.pop("use_other_key", False)
            pem = provider.other_private_pem if use_other else provider.private_pem
            token_kwargs = {"nonce": st["nonce"], "email": f"{label}@example.com", **overrides}
            provider.next_id_token_factory = lambda _req, p=pem, kw=token_kwargs: _make_id_token(p, **kw)
            cb = await client.get("/api/v1/auth/google/callback", params={"code": f"c-{label}", "state": st["state"]})
            assert parse_qs(urlparse(cb.headers["location"]).query)["oauth_error"] == [expected_err]
            assert not client.cookies.get(settings.AUTH_COOKIE_ACCESS_NAME)

        # 5. Suspended Google user rejected cleanly without session
        st_susp = await _start_google_and_extract(client, intent="login")
        provider.next_id_token_factory = lambda _req: _make_id_token(
            provider.private_pem,
            sub="google-sub-suspended",
            email="suspended.g@example.com",
            nonce=st_susp["nonce"],
        )
        cb_susp = await client.get("/api/v1/auth/google/callback", params={"code": "c-susp", "state": st_susp["state"]})
        assert parse_qs(urlparse(cb_susp.headers["location"]).query)["oauth_error"] == ["oauth_account_inactive"]
        assert not client.cookies.get(settings.AUTH_COOKIE_ACCESS_NAME)

        # 6. Conflict: Google sub belongs to usr_other_g while email belongs to local.user
        st_conf = await _start_google_and_extract(client, intent="login")
        provider.next_id_token_factory = lambda _req: _make_id_token(
            provider.private_pem,
            sub="google-sub-other-999",
            email="local.user@example.com",
            nonce=st_conf["nonce"],
        )
        cb_conf = await client.get("/api/v1/auth/google/callback", params={"code": "c-conf", "state": st_conf["state"]})
        assert parse_qs(urlparse(cb_conf.headers["location"]).query)["oauth_error"] == ["oauth_account_conflict"]

        # 7. Authenticated link flow requires active session & matching email (CSRF-protected)
        login_res = await client.post(
            "/api/v1/auth/login",
            json={"email": "local.user@example.com", "password": "StrongPass123!"},
        )
        assert login_res.status_code == 200
        csrf = client.cookies.get(settings.AUTH_COOKIE_CSRF_NAME)
        assert (await client.post("/api/v1/auth/google/link/start", headers={"Origin": "http://localhost:5173"})).status_code == 403

        link_start = await client.post(
            "/api/v1/auth/google/link/start",
            headers={"X-CSRF-Token": csrf, "Origin": "http://localhost:5173"},
        )
        assert link_start.status_code == 200
        link_qs = parse_qs(urlparse(link_start.json()["authorization_url"]).query)
        provider.next_id_token_factory = lambda _req: _make_id_token(
            provider.private_pem,
            sub="google-sub-mismatch-attempt",
            email="different.person@example.com",
            nonce=link_qs["nonce"][0],
        )
        cb_mismatch = await client.get(
            "/api/v1/auth/google/callback",
            params={"code": "c-mismatch", "state": link_qs["state"][0]},
        )
        assert parse_qs(urlparse(cb_mismatch.headers["location"]).query)["oauth_error"] == ["oauth_email_mismatch"]


def test_migration_030_upgrade_isolated_sqlite(monkeypatch):
    import importlib.util
    from alembic.operations import Operations
    from alembic.runtime.migration import MigrationContext
    import sqlalchemy as sa

    monkeypatch.setattr(settings, "DATABASE_URL", "sqlite+aiosqlite:///:memory:")

    spec = importlib.util.spec_from_file_location(
        "mig_030",
        "backend/migrations/versions/030_google_oauth_identity.py",
    )
    mig_030 = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mig_030)

    eng = sa.create_engine("sqlite:///:memory:")
    try:
        # Simulate pre-030 users table schema
        with eng.begin() as conn:
            conn.execute(
                sa.text(
                    "CREATE TABLE users ("
                    "id VARCHAR(36) PRIMARY KEY, "
                    "email VARCHAR(255) NOT NULL UNIQUE, "
                    "hashed_password VARCHAR(255) NOT NULL, "
                    "full_name VARCHAR(255) NOT NULL"
                    ")"
                )
            )
            mc = MigrationContext.configure(conn)
            with Operations.context(mc):
                mig_030.upgrade()

        insp = sa.inspect(eng)
        cols = {c["name"]: c for c in insp.get_columns("users")}
        assert cols["hashed_password"]["nullable"] is True
        assert "auth_provider" in cols
        assert "google_sub" in cols
        assert "google_linked_at" in cols
        assert insp.has_table("oauth_login_states")

        # Verify downgrade runs cleanly without error in isolation too
        with eng.begin() as conn:
            mc = MigrationContext.configure(conn)
            with Operations.context(mc):
                mig_030.downgrade()
        assert sa.inspect(eng).has_table("oauth_login_states") is False
    finally:
        eng.dispose()
