"""
PostgreSQL-Backed Multi-Device Session & Atomic Refresh Token Rotation Service.

Guarantees:
- Short-lived (15-minute) access JWTs bound to `sid` (AuthSession.id) and `tv` (User.token_version).
- Maximum 7-day device-specific sessions with hashed opaque refresh tokens (SHA-256).
- Atomic single-use refresh token consumption via conditional UPDATE ... RETURNING.
- Replay / reuse detection: presenting an already-consumed refresh token immediately revokes
  the entire AuthSession and all outstanding refresh tokens for that session.
- Session-specific logout and global invalidation (incrementing User.token_version + revoking all sessions).
- HttpOnly, SameSite, Secure cookie issuance and cleanup without exposing tokens in response JSON.
"""
from __future__ import annotations

import hashlib
import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional, Tuple

from fastapi import HTTPException, Request, Response, status
from fastapi.responses import JSONResponse
from sqlalchemy import select, update as sa_update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import joinedload

from backend.app.core.config import settings
from backend.app.core.security import (
    create_access_token,
    decode_jwt_token,
    generate_opaque_token,
    generate_session_csrf_token,
    hash_token_sha256,
    verify_session_csrf_token,
)
from backend.app.middleware.rate_limiter import get_trusted_client_ip
from backend.app.models import AuthRefreshToken, AuthSession, Membership, User
from backend.app.services.membership_auth import resolve_user_membership_context


def _as_utc(dt: Optional[datetime]) -> Optional[datetime]:
    if dt is None:
        return None
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


def derive_device_label(request: Optional[Request]) -> str:
    if request is None:
        return "Unknown client"
    ua = (request.headers.get("user-agent") or "").strip()
    if not ua:
        return "Browser / API Client"
    return ua[:120]


def hash_client_ip(request: Optional[Request]) -> Optional[str]:
    if request is None:
        return None
    ip = get_trusted_client_ip(request)
    if not ip:
        return None
    return hashlib.sha256(ip.encode("utf-8")).hexdigest()


def set_access_cookie(response: Response, access_jwt: str) -> None:
    secure = settings.cookie_secure
    samesite = settings.AUTH_COOKIE_SAMESITE
    domain = settings.AUTH_COOKIE_DOMAIN or None
    access_max_age = settings.ACCESS_TOKEN_EXPIRE_MINUTES * 60
    response.set_cookie(
        key=settings.AUTH_COOKIE_ACCESS_NAME,
        value=access_jwt,
        max_age=access_max_age,
        path="/",
        domain=domain,
        secure=secure,
        httponly=True,
        samesite=samesite,
    )


def set_csrf_cookie(response: Response, csrf_token: str) -> None:
    secure = settings.cookie_secure
    samesite = settings.AUTH_COOKIE_SAMESITE
    domain = settings.AUTH_COOKIE_DOMAIN or None
    refresh_max_age = min(7, settings.REFRESH_TOKEN_EXPIRE_DAYS) * 86400
    response.set_cookie(
        key=settings.AUTH_COOKIE_CSRF_NAME,
        value=csrf_token,
        max_age=refresh_max_age,
        path="/",
        domain=domain,
        secure=secure,
        httponly=False,
        samesite=samesite,
    )


def set_csrf_response_header(response: Response, csrf_token: str) -> None:
    response.headers["X-CSRF-Token"] = csrf_token
    response.headers["Cache-Control"] = "no-store"


def build_http_exception_response(exc: HTTPException) -> JSONResponse:
    if isinstance(exc.detail, dict):
        code = exc.detail.get("code", "error")
        message = exc.detail.get("message", str(exc.detail))
    else:
        code = "organization_required" if exc.status_code == 403 and "organization" in str(exc.detail).lower() else "error"
        message = str(exc.detail)
    return JSONResponse(
        status_code=exc.status_code,
        content={
            "error": {
                "code": code,
                "message": message,
            },
            "detail": exc.detail,
        },
        headers=exc.headers,
    )


def set_auth_cookies(
    response: Response,
    *,
    access_jwt: str,
    raw_refresh_token: str,
    csrf_token: str,
) -> None:
    secure = settings.cookie_secure
    samesite = settings.AUTH_COOKIE_SAMESITE
    domain = settings.AUTH_COOKIE_DOMAIN or None
    api_prefix = (settings.API_V1_PREFIX or "/api/v1").rstrip("/")
    refresh_max_age = min(7, settings.REFRESH_TOKEN_EXPIRE_DAYS) * 86400

    set_access_cookie(response, access_jwt)
    response.set_cookie(
        key=settings.AUTH_COOKIE_REFRESH_NAME,
        value=raw_refresh_token,
        max_age=refresh_max_age,
        path=f"{api_prefix}/auth",
        domain=domain,
        secure=secure,
        httponly=True,
        samesite=samesite,
    )
    set_csrf_cookie(response, csrf_token)
    set_csrf_response_header(response, csrf_token)


def clear_auth_cookies(response: Response) -> None:
    domain = settings.AUTH_COOKIE_DOMAIN or None
    api_prefix = (settings.API_V1_PREFIX or "/api/v1").rstrip("/")
    secure = settings.cookie_secure
    samesite = settings.AUTH_COOKIE_SAMESITE

    response.delete_cookie(
        key=settings.AUTH_COOKIE_ACCESS_NAME,
        path="/",
        domain=domain,
        secure=secure,
        httponly=True,
        samesite=samesite,
    )
    response.delete_cookie(
        key=settings.AUTH_COOKIE_REFRESH_NAME,
        path=f"{api_prefix}/auth",
        domain=domain,
        secure=secure,
        httponly=True,
        samesite=samesite,
    )
    response.delete_cookie(
        key=settings.AUTH_COOKIE_CSRF_NAME,
        path="/",
        domain=domain,
        secure=secure,
        httponly=False,
        samesite=samesite,
    )


async def create_auth_session_and_tokens(
    db: AsyncSession,
    user: User,
    request: Optional[Request],
    *,
    role: Optional[str],
    org_id: Optional[str],
) -> Tuple[AuthSession, str, str, str]:
    now = datetime.now(timezone.utc)
    session_ttl = timedelta(days=min(7, settings.REFRESH_TOKEN_EXPIRE_DAYS))
    expires_at = now + session_ttl

    session = AuthSession(
        id=str(uuid.uuid4()),
        user_id=user.id,
        device_label=derive_device_label(request),
        ip_hash=hash_client_ip(request),
        created_at=now,
        last_used_at=now,
        expires_at=expires_at,
    )
    db.add(session)
    await db.flush()

    raw_refresh = generate_opaque_token(32)
    refresh_row = AuthRefreshToken(
        id=str(uuid.uuid4()),
        session_id=session.id,
        user_id=user.id,
        token_hash=hash_token_sha256(raw_refresh),
        expires_at=expires_at,
        created_at=now,
    )
    db.add(refresh_row)
    await db.commit()

    access_jwt = create_access_token(
        subject=user.id,
        role=role,
        org_id=org_id,
        email=user.email,
        session_id=session.id,
        token_version=int(getattr(user, "token_version", 0) or 0),
    )
    csrf_token = generate_session_csrf_token(session.id)
    return session, access_jwt, raw_refresh, csrf_token


async def rotate_refresh_token(
    db: AsyncSession,
    raw_refresh_token: str,
    request: Optional[Request],
    *,
    expected_csrf_token: Optional[str] = None,
) -> Tuple[User, AuthSession, str, str, str]:
    """
    Atomically consume an active refresh token and issue a rotated replacement.
    If the presented token was already consumed, immediately revokes the entire session
    (replay detection) and rejects with HTTP 401.
    """
    if not raw_refresh_token or len(raw_refresh_token) < 16:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid refresh token.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    now = datetime.now(timezone.utc)
    token_hash = hash_token_sha256(raw_refresh_token)

    # For cookie-authenticated refresh-only requests (when access cookie is absent/expired),
    # verify CSRF session binding BEFORE atomically consuming the refresh token.
    if expected_csrf_token is not None:
        peek_res = await db.execute(
            select(AuthRefreshToken.session_id).where(AuthRefreshToken.token_hash == token_hash)
        )
        peek_sid = peek_res.scalar_one_or_none()
        if peek_sid and not verify_session_csrf_token(expected_csrf_token, str(peek_sid)):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail={
                    "code": "csrf_validation_failed",
                    "message": "CSRF token is not bound to the active refresh session.",
                },
            )

    # Atomic single-use consumption
    consume_res = await db.execute(
        sa_update(AuthRefreshToken)
        .where(
            AuthRefreshToken.token_hash == token_hash,
            AuthRefreshToken.consumed_at.is_(None),
            AuthRefreshToken.revoked_at.is_(None),
            AuthRefreshToken.expires_at > now,
        )
        .values(consumed_at=now)
        .returning(AuthRefreshToken.id, AuthRefreshToken.session_id, AuthRefreshToken.user_id)
    )
    consumed_row = consume_res.first()

    if consumed_row is None:
        # Check if this token was previously consumed (replay / reuse attack)
        existing_res = await db.execute(
            select(AuthRefreshToken).where(AuthRefreshToken.token_hash == token_hash)
        )
        existing_tok = existing_res.scalars().first()
        if existing_tok is not None and existing_tok.consumed_at is not None:
            # Replay detected: revoke the entire session and all its refresh tokens
            await db.execute(
                sa_update(AuthSession)
                .where(
                    AuthSession.id == existing_tok.session_id,
                    AuthSession.revoked_at.is_(None),
                )
                .values(revoked_at=now, revoked_reason="refresh_reuse_detected")
            )
            await db.execute(
                sa_update(AuthRefreshToken)
                .where(
                    AuthRefreshToken.session_id == existing_tok.session_id,
                    AuthRefreshToken.revoked_at.is_(None),
                )
                .values(revoked_at=now)
            )
            await db.commit()
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail={
                    "code": "refresh_reuse_detected",
                    "message": "Refresh token reuse detected. Session has been revoked.",
                },
                headers={"WWW-Authenticate": "Bearer"},
            )

        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Refresh token is invalid, expired, or revoked.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    _, session_id, user_id = consumed_row

    sess_res = await db.execute(select(AuthSession).where(AuthSession.id == session_id))
    session = sess_res.scalars().first()
    sess_exp = _as_utc(session.expires_at) if session else None
    if not session or session.revoked_at is not None or not sess_exp or sess_exp <= now:
        await db.commit()
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Session is expired or has been revoked.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    user_res = await db.execute(
        select(User)
        .options(joinedload(User.organization), joinedload(User.memberships).joinedload(Membership.organization))
        .where(User.id == user_id)
    )
    user = user_res.unique().scalars().first()
    if not user or not user.is_active:
        session.revoked_at = now
        session.revoked_reason = "account_inactive"
        await db.commit()
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="User account is inactive or not found.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    session.last_used_at = now
    if request is not None:
        session.ip_hash = hash_client_ip(request)

    new_raw_refresh = generate_opaque_token(32)
    new_refresh_row = AuthRefreshToken(
        id=str(uuid.uuid4()),
        session_id=session.id,
        user_id=user.id,
        token_hash=hash_token_sha256(new_raw_refresh),
        expires_at=sess_exp,  # Bounded by the 7-day maximum session lifetime
        created_at=now,
    )
    db.add(new_refresh_row)
    await db.commit()

    auth_ctx = await resolve_user_membership_context(user, db=db, check_pending_invite=True)
    token_role = auth_ctx.role if auth_ctx.authorized else None
    token_org_id = auth_ctx.organization_id if auth_ctx.authorized else None

    access_jwt = create_access_token(
        subject=user.id,
        role=token_role,
        org_id=token_org_id,
        email=user.email,
        session_id=session.id,
        token_version=int(getattr(user, "token_version", 0) or 0),
    )
    csrf_token = generate_session_csrf_token(session.id)
    return user, session, access_jwt, new_raw_refresh, csrf_token


async def revoke_session(
    db: AsyncSession,
    session_id: str,
    *,
    user_id: Optional[str] = None,
    reason: str = "logout",
) -> bool:
    if not session_id:
        return False
    now = datetime.now(timezone.utc)
    stmt = (
        sa_update(AuthSession)
        .where(AuthSession.id == session_id, AuthSession.revoked_at.is_(None))
        .values(revoked_at=now, revoked_reason=reason)
    )
    if user_id:
        stmt = stmt.where(AuthSession.user_id == user_id)
    res = await db.execute(stmt)
    await db.execute(
        sa_update(AuthRefreshToken)
        .where(AuthRefreshToken.session_id == session_id, AuthRefreshToken.revoked_at.is_(None))
        .values(revoked_at=now)
    )
    await db.commit()
    return (res.rowcount or 0) > 0


async def revoke_all_user_sessions(
    db: AsyncSession,
    user: User,
    *,
    reason: str = "global_logout",
) -> None:
    now = datetime.now(timezone.utc)
    user.token_version = int(getattr(user, "token_version", 0) or 0) + 1
    await db.execute(
        sa_update(AuthSession)
        .where(AuthSession.user_id == user.id, AuthSession.revoked_at.is_(None))
        .values(revoked_at=now, revoked_reason=reason)
    )
    await db.execute(
        sa_update(AuthRefreshToken)
        .where(AuthRefreshToken.user_id == user.id, AuthRefreshToken.revoked_at.is_(None))
        .values(revoked_at=now)
    )
    await db.commit()


async def is_auth_session_active(
    db: AsyncSession,
    session_id: str,
    user_id: str,
) -> bool:
    now = datetime.now(timezone.utc)
    res = await db.execute(
        select(AuthSession.id, AuthSession.revoked_at, AuthSession.expires_at).where(
            AuthSession.id == session_id,
            AuthSession.user_id == user_id,
        )
    )
    row = res.first()
    if not row:
        return False
    _, revoked_at, expires_at = row
    exp_utc = _as_utc(expires_at)
    return revoked_at is None and exp_utc is not None and exp_utc > now


async def resolve_active_session_id_for_csrf(
    db: AsyncSession,
    request: Request,
) -> Optional[str]:
    """
    Resolve an active AuthSession ID from HttpOnly auth cookies (access JWT or unconsumed
    refresh token) without consuming refresh tokens, for session-bound CSRF bootstrapping.
    """
    now = datetime.now(timezone.utc)
    access_cookie = (request.cookies.get(settings.AUTH_COOKIE_ACCESS_NAME) or "").strip()
    if access_cookie and access_cookie not in ("null", "undefined"):
        try:
            payload = decode_jwt_token(access_cookie, expected_type="access")
            uid = payload.get("sub")
            sid = payload.get("sid")
            tv = payload.get("tv")
            if uid and sid and tv is not None:
                u_res = await db.execute(
                    select(User.id, User.is_active, User.token_version).where(User.id == str(uid))
                )
                u_row = u_res.first()
                if u_row and u_row[1] and int(u_row[2] or 0) == int(tv):
                    if await is_auth_session_active(db, str(sid), str(uid)):
                        return str(sid)
        except Exception:
            pass

    refresh_cookie = (request.cookies.get(settings.AUTH_COOKIE_REFRESH_NAME) or "").strip()
    if refresh_cookie and len(refresh_cookie) >= 16:
        tok_hash = hash_token_sha256(refresh_cookie)
        res = await db.execute(
            select(AuthRefreshToken, AuthSession, User.is_active)
            .join(AuthSession, AuthRefreshToken.session_id == AuthSession.id)
            .join(User, AuthRefreshToken.user_id == User.id)
            .where(
                AuthRefreshToken.token_hash == tok_hash,
                AuthRefreshToken.consumed_at.is_(None),
                AuthRefreshToken.revoked_at.is_(None),
                AuthSession.revoked_at.is_(None),
            )
        )
        row = res.first()
        if row:
            rt_row, sess_row, user_active = row
            rt_exp = _as_utc(rt_row.expires_at)
            sess_exp = _as_utc(sess_row.expires_at)
            if (
                user_active
                and rt_exp is not None
                and rt_exp > now
                and sess_exp is not None
                and sess_exp > now
            ):
                return str(sess_row.id)

    return None


def ensure_session_csrf_cookie_and_header(
    request: Request,
    response: Response,
    session_id: str,
) -> str:
    """
    Return the session-bound CSRF token (reusing a valid existing cookie bound to `session_id`
    or minting a fresh cookie if missing/unbound) and attach it via X-CSRF-Token header.
    """
    existing = (request.cookies.get(settings.AUTH_COOKIE_CSRF_NAME) or "").strip()
    if verify_session_csrf_token(existing, session_id):
        csrf_token = existing
    else:
        csrf_token = generate_session_csrf_token(session_id)
        set_csrf_cookie(response, csrf_token)
    set_csrf_response_header(response, csrf_token)
    return csrf_token
