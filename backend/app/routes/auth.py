import re
import uuid
import time
import logging
from datetime import datetime, timezone
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException, status, Request, Response
from pydantic import BaseModel, EmailStr, Field, field_validator
from sqlalchemy import func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from jose import jwt, JWTError

from backend.app.core.config import settings
from backend.app.core.security import verify_session_csrf_token
from backend.app.utils.db_errors import is_unique_constraint_violation
from backend.app.database import get_db
from backend.app.dependencies import get_current_active_user
from backend.app.models import AuthRefreshToken, AuthSession, User, Organization, Membership
from backend.app.schemas import (
    UserCreate, UserRead, Token, TokenRefreshRequest,
    OnboardingCompleteResponse, UserMembershipRead, OrganizationSummary,
    SwitchOrganizationRequest,
)
from backend.app.services.auth_sessions import (
    build_http_exception_response,
    clear_auth_cookies,
    create_auth_session_and_tokens,
    ensure_session_csrf_cookie_and_header,
    resolve_active_session_id_for_csrf,
    revoke_all_user_sessions,
    revoke_session,
    rotate_refresh_token,
    set_access_cookie,
    set_auth_cookies,
)
from backend.app.middleware.csrf import is_trusted_origin
from backend.app.services.membership_auth import resolve_user_membership_context
from backend.app.utils.address_builder import generate_org_logo_signed_url
from backend.app.utils.email_validation import TrimmedEmailStr, normalize_email_for_lookup
from backend.app.utils.user_prefs import extract_user_bio, extract_user_appearance
from sqlalchemy import inspect as sa_inspect
from sqlalchemy.orm import selectinload, joinedload 
from backend.app.middleware.query_counter import get_current_query_count
from backend.app.middleware.rate_limiter import login_attempt_throttle

logger = logging.getLogger("api.auth")
from backend.app.core.security import (
    get_password_hash,
    verify_password,
    create_access_token,
    create_refresh_token,
    decode_jwt_token,
    create_password_reset_token,
    create_email_verification_token,
    generate_opaque_token,
    hash_token_sha256,
    verify_password_fingerprint,
    validate_password_strength,
)

router = APIRouter()


class LoginRequest(BaseModel):
    email: TrimmedEmailStr
    password: str


class LoginResponse(BaseModel):
    token_type: str = "cookie"
    session_id: Optional[str] = None
    expires_in: Optional[int] = None
    csrf_token: Optional[str] = None
    user: UserRead


async def build_user_auth_response(user: User, db: AsyncSession) -> UserRead:
    """
    Build standardized user auth response using authoritative Membership resolution.
    Ensures suspended/revoked memberships never surface stale User.role or unauthorized org context.
    """
    insp = sa_inspect(user)
    auth_ctx = await resolve_user_membership_context(user, db=db, check_pending_invite=True)

    user_memberships = [
        UserMembershipRead(
            id=org_item["id"],
            name=org_item["name"],
            role=org_item["role"],
            plan=org_item.get("plan"),
        )
        for org_item in auth_ctx.active_organizations
    ]

    effective_org_id = auth_ctx.organization_id if auth_ctx.authorized else None
    effective_role = auth_ctx.role if auth_ctx.authorized else "member"
    org_required = not auth_ctx.authorized

    org_summary = None
    if effective_org_id:
        org = None
        if "organization" not in insp.unloaded and user.organization is not None and user.organization.id == effective_org_id:
            org = user.organization
        elif auth_ctx.active_memberships:
            for m in auth_ctx.active_memberships:
                if m.organization_id == effective_org_id and m.organization:
                    org = m.organization
                    break

        if not org:
            org_res = await db.execute(select(Organization).where(Organization.id == effective_org_id))
            org = org_res.scalars().first()

        if org:
            org_summary = OrganizationSummary(
                id=org.id,
                name=org.name,
                slug=getattr(org, "slug", None),
                logo_path=generate_org_logo_signed_url(org.id) if getattr(org, "logo_path", None) else None,
                plan=org.plan,
                industry=getattr(org, "industry", None),
                industry_other=getattr(org, "industry_other", None),
            )

    return UserRead(
        id=user.id,
        email=user.email,
        full_name=user.full_name,
        display_name=user.display_name,
        role=effective_role,
        title=user.title,
        avatar_url=user.avatar_url,
        department=user.department,
        phone=user.phone,
        slack_handle=user.slack_handle,
        is_active=user.is_active,
        email_verified=user.email_verified,
        onboarding_completed=user.onboarding_completed,
        timezone=user.timezone,
        last_active_at=user.last_active_at,
        on_call_role=user.on_call_role,
        bio=extract_user_bio(user),
        appearance_preferences=extract_user_appearance(user),
        organization_id=effective_org_id,
        organization_required=org_required,
        membership_status=auth_ctx.membership_status,
        access_revoked_reason=None if auth_ctx.authorized else auth_ctx.reason_code,
        memberships=user_memberships,
        created_at=user.created_at,
        organization_summary=org_summary,
    )


@router.post("/register", response_model=UserRead, status_code=status.HTTP_201_CREATED)
async def register(user_in: UserCreate, db: AsyncSession = Depends(get_db)):
    """Register a new user account with hashed password. User has organization_required until onboarding."""
    normalized_email = normalize_email_for_lookup(user_in.email)
    existing_user_res = await db.execute(
        select(User).where(func.lower(User.email) == normalized_email)
    )
    if existing_user_res.scalars().all():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="A user with this email address already exists.",
        )

    if user_in.organization_name and user_in.organization_name.strip():
        org_name = user_in.organization_name.strip()
        legacy_slug = org_name.lower().replace(" ", "-")
        canonical_slug = re.sub(r"[^a-z0-9]+", "-", org_name.lower()).strip("-") or legacy_slug
        org_conflict_res = await db.execute(
            select(Organization.id).where(
                or_(
                    Organization.slug.in_([legacy_slug, canonical_slug]),
                    func.lower(Organization.name) == org_name.lower(),
                )
            )
        )
        if org_conflict_res.scalars().first():
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={
                    "code": "organization_conflict",
                    "message": "An organization with this name already exists. Existing organizations can only be joined through an authorized invitation or join request.",
                },
            )
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "code": "onboarding_required_for_organization",
                "message": "Organizations must be created through the authenticated onboarding flow after registration.",
            },
        )

    now = datetime.now(timezone.utc)
    new_user = User(
        id=f"usr_{uuid.uuid4().hex[:8]}",
        email=normalized_email,
        hashed_password=get_password_hash(user_in.password),
        full_name=user_in.full_name.strip(),
        role="member",
        title=user_in.title or "Software Engineer",
        department=user_in.department or "Engineering",
        avatar_url=user_in.avatar_url,
        is_active=True,
        email_verified=False,
        onboarding_completed=False,
        organization_id=None,
        created_at=now,
    )
    try:
        db.add(new_user)
        await db.commit()
        await db.refresh(new_user)
    except IntegrityError as exc:
        await db.rollback()
        if is_unique_constraint_violation(
            exc,
            constraint_names=("uq_users_email_lower", "users_email_key", "ix_users_email"),
            column_tokens=("users.email", "lower(email)"),
        ):
            logger.warning("Registration IntegrityError rolled back safely.")
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="A user with this email address already exists.",
            )
        raise
    return await build_user_auth_response(new_user, db)


@router.post("/login", response_model=LoginResponse)
async def login(request: Request, response: Response, login_data: LoginRequest, db: AsyncSession = Depends(get_db)):
    """Authenticate with email and password to retrieve a secure JWT access token."""
    normalized_email = normalize_email_for_lookup(str(login_data.email))
    await login_attempt_throttle.ensure_allowed(request, normalized_email)

    res = await db.execute(
        select(User)
        .options(joinedload(User.organization), joinedload(User.memberships).joinedload(Membership.organization))
        .where(func.lower(User.email) == normalized_email)
    )
    matched_users = res.unique().scalars().all()
    if len(matched_users) > 1:
        logger.error(
            "Ambiguous legacy email lookup blocked during login (matched_count=%d).",
            len(matched_users),
        )
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "ambiguous_account_email",
                "message": "Authentication cannot proceed because multiple legacy records share this normalized email. Contact your workspace administrator for account remediation.",
            },
        )

    user = matched_users[0] if matched_users else None
    if not user or not verify_password(login_data.password, user.hashed_password):
        await login_attempt_throttle.record_failure(request, normalized_email)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Incorrect email or password",
            headers={"WWW-Authenticate": "Bearer"},
        )

    if not user.is_active:
        await login_attempt_throttle.record_failure(request, normalized_email)
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Inactive user account. Contact your workspace administrator.",
        )

    await login_attempt_throttle.clear_failures(request, normalized_email)

    auth_ctx = await resolve_user_membership_context(user, db=db, check_pending_invite=True)
    token_role = auth_ctx.role if auth_ctx.authorized else None
    token_org_id = auth_ctx.organization_id if auth_ctx.authorized else None

    session, access_jwt, raw_refresh, csrf_token = await create_auth_session_and_tokens(
        db,
        user,
        request,
        role=token_role,
        org_id=token_org_id,
    )
    set_auth_cookies(
        response,
        access_jwt=access_jwt,
        raw_refresh_token=raw_refresh,
        csrf_token=csrf_token,
    )

    return LoginResponse(
        token_type="cookie",
        session_id=session.id,
        expires_in=settings.ACCESS_TOKEN_EXPIRE_MINUTES * 60,
        csrf_token=csrf_token,
        user=await build_user_auth_response(user, db),
    )


@router.get("/csrf")
async def bootstrap_csrf_token(
    request: Request,
    response: Response,
    db: AsyncSession = Depends(get_db),
):
    """
    Bootstrap a session-bound CSRF token for separate frontend/API origins after page
    reload or access-token expiry without exposing HttpOnly authentication tokens.
    """
    origin_header = request.headers.get("origin")
    referer_header = request.headers.get("referer")
    if origin_header and not is_trusted_origin(origin_header, request):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "untrusted_origin", "message": "Request origin is not trusted."},
        )
    if not origin_header and referer_header and not is_trusted_origin(referer_header, request):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "untrusted_origin", "message": "Request referer origin is not trusted."},
        )

    session_id = await resolve_active_session_id_for_csrf(db, request)
    if not session_id:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Active authentication session required to issue CSRF token.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    csrf_token = ensure_session_csrf_cookie_and_header(request, response, session_id)
    return {"csrf_token": csrf_token, "session_id": session_id}


@router.post("/refresh-token", response_model=LoginResponse)
async def refresh_access_token(
    request: Request,
    response: Response,
    payload: Optional[TokenRefreshRequest] = None,
    db: AsyncSession = Depends(get_db),
):
    """
    Atomic refresh token rotation backed by PostgreSQL AuthSession & AuthRefreshToken.
    Reads refresh token from HttpOnly cookie, detects replay of previously consumed tokens
    (immediately revoking the affected session), and rotates cookies.
    """
    cookie_refresh = request.cookies.get(settings.AUTH_COOKIE_REFRESH_NAME)
    raw_refresh = cookie_refresh
    if not raw_refresh and payload and payload.refresh_token:
        raw_refresh = payload.refresh_token.strip() or None

    if not raw_refresh:
        err_resp = build_http_exception_response(
            HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Missing refresh token.",
                headers={"WWW-Authenticate": "Bearer"},
            )
        )
        clear_auth_cookies(err_resp)
        return err_resp

    expected_csrf = (
        (request.cookies.get(settings.AUTH_COOKIE_CSRF_NAME) or "").strip()
        if cookie_refresh
        else None
    )

    try:
        user, session, new_access_jwt, new_raw_refresh, new_csrf = await rotate_refresh_token(
            db, raw_refresh, request, expected_csrf_token=expected_csrf
        )
    except HTTPException as exc:
        if exc.status_code == status.HTTP_403_FORBIDDEN:
            raise
        err_resp = build_http_exception_response(exc)
        clear_auth_cookies(err_resp)
        return err_resp

    set_auth_cookies(
        response,
        access_jwt=new_access_jwt,
        raw_refresh_token=new_raw_refresh,
        csrf_token=new_csrf,
    )

    return LoginResponse(
        token_type="cookie",
        session_id=session.id,
        expires_in=settings.ACCESS_TOKEN_EXPIRE_MINUTES * 60,
        csrf_token=new_csrf,
        user=await build_user_auth_response(user, db),
    )


@router.post("/switch-organization", response_model=LoginResponse)
async def switch_organization(
    payload: SwitchOrganizationRequest,
    request: Request,
    response: Response,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """
    Explicitly switch the caller's active organization context to another organization
    where they hold an active membership. Rejects suspended, revoked, or non-member organizations.
    """
    target_org_id = (payload.organization_id or "").strip()
    if not target_org_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "organization_id_required", "message": "Target organization ID is required."},
        )

    auth_ctx = await resolve_user_membership_context(
        current_user,
        db=db,
        target_org_id=target_org_id,
        check_pending_invite=True,
    )
    if not auth_ctx.authorized:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={
                "code": auth_ctx.reason_code or "cross_org_denied",
                "message": auth_ctx.reason_message or "You do not have an active membership in this organization.",
                "active_organizations": auth_ctx.active_organizations,
            },
        )

    current_user.organization_id = auth_ctx.organization_id
    current_user.role = auth_ctx.role
    await db.commit()
    await db.refresh(current_user)

    res = await db.execute(
        select(User)
        .options(joinedload(User.organization), joinedload(User.memberships).joinedload(Membership.organization))
        .where(User.id == current_user.id)
    )
    refreshed_user = res.unique().scalars().first() or current_user

    session_id = getattr(request.state, "auth_session_id", None)
    if session_id:
        access_jwt = create_access_token(
            subject=refreshed_user.id,
            role=auth_ctx.role,
            org_id=auth_ctx.organization_id,
            email=refreshed_user.email,
            session_id=session_id,
            token_version=int(getattr(refreshed_user, "token_version", 0) or 0),
        )
        # Preserve existing refresh cookie while updating access + session-bound CSRF cookies cleanly
        cookie_refresh = request.cookies.get(settings.AUTH_COOKIE_REFRESH_NAME)
        csrf_token = ensure_session_csrf_cookie_and_header(request, response, str(session_id))
        if cookie_refresh:
            set_auth_cookies(
                response,
                access_jwt=access_jwt,
                raw_refresh_token=cookie_refresh,
                csrf_token=csrf_token,
            )
        else:
            set_access_cookie(response, access_jwt)
    else:
        session, access_jwt, raw_refresh, csrf_token = await create_auth_session_and_tokens(
            db,
            refreshed_user,
            request,
            role=auth_ctx.role,
            org_id=auth_ctx.organization_id,
        )
        session_id = session.id
        set_auth_cookies(
            response,
            access_jwt=access_jwt,
            raw_refresh_token=raw_refresh,
            csrf_token=csrf_token,
        )

    return LoginResponse(
        token_type="cookie",
        session_id=session_id,
        expires_in=settings.ACCESS_TOKEN_EXPIRE_MINUTES * 60,
        csrf_token=csrf_token,
        user=await build_user_auth_response(refreshed_user, db),
    )


@router.post("/logout")
async def logout_current_session(
    request: Request,
    response: Response,
    db: AsyncSession = Depends(get_db),
):
    """Server-side logout for the current device session and clear auth cookies."""
    session_id = None
    access_cookie = request.cookies.get(settings.AUTH_COOKIE_ACCESS_NAME)
    if access_cookie:
        try:
            decoded = decode_jwt_token(access_cookie, expected_type="access")
            session_id = decoded.get("sid")
        except ValueError:
            session_id = None

    if not session_id:
        refresh_cookie = request.cookies.get(settings.AUTH_COOKIE_REFRESH_NAME)
        if refresh_cookie:
            tok_res = await db.execute(
                select(AuthRefreshToken.session_id).where(
                    AuthRefreshToken.token_hash == hash_token_sha256(refresh_cookie)
                )
            )
            session_id = tok_res.scalar_one_or_none()

    if session_id:
        has_auth_cookie = bool(
            request.cookies.get(settings.AUTH_COOKIE_ACCESS_NAME)
            or request.cookies.get(settings.AUTH_COOKIE_REFRESH_NAME)
        )
        if has_auth_cookie:
            cookie_csrf = (request.cookies.get(settings.AUTH_COOKIE_CSRF_NAME) or "").strip()
            if not verify_session_csrf_token(cookie_csrf, str(session_id)):
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail={
                        "code": "csrf_validation_failed",
                        "message": "CSRF token is not bound to the active session.",
                    },
                )
        await revoke_session(db, str(session_id), reason="logout")

    clear_auth_cookies(response)
    return {"success": True, "message": "Signed out successfully."}


@router.post("/logout-all")
async def logout_all_sessions(
    response: Response,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Invalidate all device sessions and active access tokens for the current user."""
    await revoke_all_user_sessions(db, current_user, reason="logout_all")
    clear_auth_cookies(response)
    return {"success": True, "message": "All active sessions have been signed out."}


@router.get("/sessions")
async def list_active_sessions(
    request: Request,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """List active non-revoked device sessions for the authenticated user."""
    now = datetime.now(timezone.utc)
    current_sid = getattr(request.state, "auth_session_id", None)
    res = await db.execute(
        select(AuthSession)
        .where(
            AuthSession.user_id == current_user.id,
            AuthSession.revoked_at.is_(None),
            AuthSession.expires_at > now,
        )
        .order_by(AuthSession.last_used_at.desc())
    )
    sessions = res.scalars().all()
    return [
        {
            "id": s.id,
            "device_label": s.device_label or "Browser / Client",
            "created_at": s.created_at.isoformat() if s.created_at else None,
            "last_used_at": s.last_used_at.isoformat() if s.last_used_at else None,
            "expires_at": s.expires_at.isoformat() if s.expires_at else None,
            "is_current": bool(current_sid and s.id == current_sid),
        }
        for s in sessions
    ]


@router.delete("/sessions/{session_id}")
async def revoke_specific_session(
    session_id: str,
    request: Request,
    response: Response,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Revoke a specific device session owned by the authenticated user."""
    revoked = await revoke_session(db, session_id, user_id=current_user.id, reason="session_revoked_by_user")
    if not revoked:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Active session not found.",
        )
    if getattr(request.state, "auth_session_id", None) == session_id:
        clear_auth_cookies(response)
    return {"success": True, "message": "Session revoked."}


@router.get("/me", response_model=UserRead)
async def get_current_authenticated_user(
    request: Request,
    response: Response,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Retrieve verified profile of currently authenticated user session including onboarding status."""
    start_time = time.perf_counter()
    auth_sid = getattr(request.state, "auth_session_id", None)
    if auth_sid:
        ensure_session_csrf_cookie_and_header(request, response, str(auth_sid))
    user_payload = await build_user_auth_response(current_user, db)
    if settings.ENVIRONMENT == "development" or settings.DEBUG:
        duration_ms = (time.perf_counter() - start_time) * 1000
        query_count = get_current_query_count()
        logger.info(
            f"[DEV] GET /auth/me finished in {duration_ms:.2f}ms with {query_count} DB queries"
        )
    return user_payload


@router.post("/onboarding/complete", response_model=OnboardingCompleteResponse)
async def complete_onboarding(
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Mark onboarding tour completed for the currently authenticated user in database."""
    current_user.onboarding_completed = True
    await db.commit()
    await db.refresh(current_user)
    return OnboardingCompleteResponse(
        success=True,
        message="Onboarding marked as completed",
        onboarding_completed=True,
        user=await build_user_auth_response(current_user, db),
    )
class ForgotPasswordRequest(BaseModel):
    email: TrimmedEmailStr


class ResetPasswordRequest(BaseModel):
    token: str
    new_password: str = Field(..., min_length=8, description="New password with minimum 8 characters")

    @field_validator("new_password")
    @classmethod
    def validate_new_pwd(cls, v: str) -> str:
        validate_password_strength(v)
        return v


class VerifyEmailRequest(BaseModel):
    token: str


@router.post("/forgot-password")
async def forgot_password(payload: ForgotPasswordRequest, db: AsyncSession = Depends(get_db)):
    """
    Password recovery endpoint.
    Never exposes raw reset tokens or reveals account registration status.
    Returns 503 Service Unavailable while outbound email delivery (Brevo) is deferred.
    """
    _ = normalize_email_for_lookup(str(payload.email))
    raise HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail={
            "code": "email_delivery_unavailable",
            "message": "Password reset email delivery is currently unavailable because outbound email delivery is not configured in this environment. Please contact your workspace administrator.",
        },
    )


@router.post("/reset-password")
async def reset_password(payload: ResetPasswordRequest, db: AsyncSession = Depends(get_db)):
    """Cryptographically verify reset token and securely update password in database."""
    try:
        decoded = decode_jwt_token(payload.token, expected_type="password_reset")
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid, expired, or malformed password reset token.",
        )

    user_id = decoded.get("sub")
    token_pwd_fp = decoded.get("pwd_fp")
    if not user_id or not token_pwd_fp:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid, expired, or malformed password reset token.",
        )

    res = await db.execute(select(User).where(User.id == user_id))
    user = res.scalars().first()
    if not user or not user.is_active:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid, expired, or already used password reset token.",
        )

    if not verify_password_fingerprint(user.hashed_password, token_pwd_fp):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Password reset token is invalid or has already been used.",
        )

    user.hashed_password = get_password_hash(payload.new_password)
    await revoke_all_user_sessions(db, user, reason="password_reset")
    return {"message": "Password successfully reset. You may now log in with your new credentials."}


@router.post("/verify-email")
async def verify_email(payload: VerifyEmailRequest, db: AsyncSession = Depends(get_db)):
    """Cryptographically verify email verification token bound to user ID and normalized email."""
    try:
        decoded = decode_jwt_token(payload.token, expected_type="email_verification")
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid, expired, or malformed email verification token.",
        )

    user_id = decoded.get("sub")
    token_email = decoded.get("email")
    if not user_id or not token_email:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid, expired, or malformed email verification token.",
        )

    res = await db.execute(select(User).where(User.id == user_id))
    user = res.scalars().first()
    if not user or not user.is_active:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid, expired, or mismatched email verification token.",
        )

    if normalize_email_for_lookup(user.email) != normalize_email_for_lookup(str(token_email)):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid, expired, or mismatched email verification token.",
        )

    user.email_verified = True
    await db.commit()

    return {
        "verified": True,
        "email": user.email,
        "message": "Email address verified.",
    }


@router.post("/resend-verification")
async def resend_verification(
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """
    Request email verification delivery for the authenticated user.
    Never exposes raw verification tokens in API responses and honestly reports 503
    while outbound email delivery (Brevo) is deferred.
    """
    if current_user.email_verified:
        return {
            "verified": True,
            "email": current_user.email,
            "message": "Email address is already verified.",
        }

    raise HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail={
            "code": "email_delivery_unavailable",
            "message": "Email verification delivery is currently unavailable because outbound email delivery is not configured in this environment.",
        },
    )
