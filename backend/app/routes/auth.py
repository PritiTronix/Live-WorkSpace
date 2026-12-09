import uuid
import time
import logging
from datetime import datetime, timezone
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException, status, Request
from pydantic import BaseModel, EmailStr, Field, field_validator
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from jose import jwt, JWTError

from backend.app.core.config import settings
from backend.app.database import get_db
from backend.app.dependencies import get_current_active_user
from backend.app.models import User, Organization, Membership
from backend.app.schemas import (
    UserCreate, UserRead, Token, TokenRefreshRequest,
    OnboardingCompleteResponse, UserMembershipRead, OrganizationSummary,
    SwitchOrganizationRequest,
)
from backend.app.services.membership_auth import resolve_user_membership_context
from backend.app.utils.address_builder import generate_org_logo_signed_url
from backend.app.utils.email_validation import TrimmedEmailStr, normalize_email_for_lookup
from backend.app.utils.user_prefs import extract_user_bio, extract_user_appearance
from sqlalchemy import inspect as sa_inspect
from sqlalchemy.orm import selectinload, joinedload 
from backend.app.middleware.query_counter import get_current_query_count

logger = logging.getLogger("api.auth")
from backend.app.core.security import (
    get_password_hash,
    verify_password,
    create_access_token,
    create_refresh_token,
    decode_jwt_token,
    create_password_reset_token,
    create_email_verification_token,
    verify_password_fingerprint,
    validate_password_strength,
)

router = APIRouter()


class LoginRequest(BaseModel):
    email: TrimmedEmailStr
    password: str


class LoginResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    refresh_token: Optional[str] = None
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
    if existing_user_res.scalars().first():
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="A user with this email address already exists.",
        )

    now = datetime.now(timezone.utc)
    org_id = None
    role = "member"
    onboarding_completed = False

    if user_in.organization_name and user_in.organization_name.strip():
        org_name = user_in.organization_name.strip()
        slug = org_name.lower().replace(" ", "-")
        org_slug_res = await db.execute(select(Organization).where(Organization.slug == slug))
        org = org_slug_res.scalars().first()
        if not org:
            org = Organization(
                id=f"org_{uuid.uuid4().hex[:8]}",
                name=org_name,
                slug=slug,
                created_at=now,
            )
            db.add(org)
            await db.flush()
        org_id = org.id
        role = "owner"
        onboarding_completed = True

    new_user = User(
        id=f"usr_{uuid.uuid4().hex[:8]}",
        email=normalized_email,
        hashed_password=get_password_hash(user_in.password),
        full_name=user_in.full_name.strip(),
        role=role,
        title=user_in.title or "Software Engineer",
        department=user_in.department or "Engineering",
        avatar_url=user_in.avatar_url,
        is_active=True,
        email_verified=False,
        onboarding_completed=onboarding_completed,
        organization_id=org_id,
        created_at=now,
    )
    db.add(new_user)
    await db.flush()

    if org_id:
        membership = Membership(
            id=f"mem_{uuid.uuid4().hex[:8]}",
            user_id=new_user.id,
            organization_id=org_id,
            role=role,
            status="active",
            joined_at=now,
        )
        db.add(membership)

    await db.commit()
    await db.refresh(new_user)
    return await build_user_auth_response(new_user, db)


@router.post("/login", response_model=LoginResponse)
async def login(login_data: LoginRequest, db: AsyncSession = Depends(get_db)):
    """Authenticate with email and password to retrieve a secure JWT access token."""
    normalized_email = normalize_email_for_lookup(str(login_data.email))
    res = await db.execute(
        select(User)
        .options(joinedload(User.organization), joinedload(User.memberships).joinedload(Membership.organization))
        .where(func.lower(User.email) == normalized_email)
    )
    user = res.unique().scalars().first()

    if not user or not verify_password(login_data.password, user.hashed_password):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Incorrect email or password",
            headers={"WWW-Authenticate": "Bearer"},
        )

    if not user.is_active:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Inactive user account. Contact your workspace administrator.",
        )

    auth_ctx = await resolve_user_membership_context(user, db=db, check_pending_invite=True)
    token_role = auth_ctx.role if auth_ctx.authorized else None
    token_org_id = auth_ctx.organization_id if auth_ctx.authorized else None

    access_token = create_access_token(
        subject=user.id,
        role=token_role,
        org_id=token_org_id,
        email=user.email,
    )
    refresh_token = create_refresh_token(subject=user.id)

    return LoginResponse(
        access_token=access_token,
        token_type="bearer",
        refresh_token=refresh_token,
        user=await build_user_auth_response(user, db),
    )


@router.post("/refresh-token", response_model=LoginResponse)
async def refresh_access_token(payload: TokenRefreshRequest, db: AsyncSession = Depends(get_db)):
    """
    Industrial refresh token rotation.
    Validates cryptographic signature, checks user active status, resolves active membership,
    and returns a new access token without restoring revoked or suspended organization privileges.
    """
    try:
        decoded = decode_jwt_token(payload.refresh_token, expected_type="refresh")
    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail=str(e),
            headers={"WWW-Authenticate": "Bearer"},
        )

    user_id = decoded.get("sub")
    if not user_id:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid refresh token payload.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    res = await db.execute(
        select(User)
        .options(joinedload(User.organization), joinedload(User.memberships).joinedload(Membership.organization))
        .where(User.id == user_id)
    )
    user = res.unique().scalars().first()
    if not user or not user.is_active:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="User account is inactive or not found.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    auth_ctx = await resolve_user_membership_context(user, db=db, check_pending_invite=True)
    token_role = auth_ctx.role if auth_ctx.authorized else None
    token_org_id = auth_ctx.organization_id if auth_ctx.authorized else None

    new_access_token = create_access_token(
        subject=user.id,
        role=token_role,
        org_id=token_org_id,
        email=user.email,
    )
    new_refresh_token = create_refresh_token(subject=user.id)

    return LoginResponse(
        access_token=new_access_token,
        token_type="bearer",
        refresh_token=new_refresh_token,
        user=await build_user_auth_response(user, db),
    )


@router.post("/switch-organization", response_model=LoginResponse)
async def switch_organization(
    payload: SwitchOrganizationRequest,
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

    access_token = create_access_token(
        subject=refreshed_user.id,
        role=auth_ctx.role,
        org_id=auth_ctx.organization_id,
        email=refreshed_user.email,
    )
    refresh_token = create_refresh_token(subject=refreshed_user.id)

    return LoginResponse(
        access_token=access_token,
        token_type="bearer",
        refresh_token=refresh_token,
        user=await build_user_auth_response(refreshed_user, db),
    )


@router.get("/me", response_model=UserRead)
async def get_current_authenticated_user(
    request: Request,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Retrieve verified profile of currently authenticated user session including onboarding status."""
    start_time = time.perf_counter()
    response = await build_user_auth_response(current_user, db)
    if settings.ENVIRONMENT == "development" or settings.DEBUG:
        duration_ms = (time.perf_counter() - start_time) * 1000
        query_count = get_current_query_count()
        logger.info(
            f"[DEV] GET /auth/me finished in {duration_ms:.2f}ms with {query_count} DB queries"
        )
    return response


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
    """Request password reset link. Returns a uniform response preventing user enumeration."""
    normalized_email = normalize_email_for_lookup(str(payload.email))
    res = await db.execute(select(User).where(func.lower(User.email) == normalized_email))
    user = res.scalars().first()
    reset_token = None
    if user and user.is_active:
        reset_token = create_password_reset_token(subject=user.id, password_hash=user.hashed_password)

    return {
        "status": "success",
        "message": "If an active account exists with that email address, password reset instructions have been generated.",
        "reset_token": reset_token if (settings.ENVIRONMENT == "development" or settings.DEBUG) else None
    }


@router.post("/reset-password")
async def reset_password(payload: ResetPasswordRequest, db: AsyncSession = Depends(get_db)):
    """Cryptographically verify reset token and securely update password in database."""
    try:
        decoded = jwt.decode(payload.token, settings.JWT_SECRET, algorithms=[settings.ALGORITHM])
    except JWTError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid, expired, or malformed password reset token.",
        )

    if decoded.get("type") != "password_reset":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid token type for password reset.",
        )

    user_id = decoded.get("sub")
    token_pwd_fp = decoded.get("pwd_fp")
    if not user_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Reset token payload missing user identifier.",
        )

    res = await db.execute(select(User).where(User.id == user_id))
    user = res.scalars().first()
    if not user:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="User account associated with this token was not found.",
        )

    if not token_pwd_fp or not verify_password_fingerprint(user.hashed_password, token_pwd_fp):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Password reset token is invalid or has already been used.",
        )

    user.hashed_password = get_password_hash(payload.new_password)
    await db.commit()
    return {"message": "Password successfully reset. You may now log in with your new credentials."}


@router.post("/verify-email")
async def verify_email(payload: VerifyEmailRequest, db: AsyncSession = Depends(get_db)):
    """Cryptographically verify email verification token and update user record."""
    try:
        decoded = jwt.decode(payload.token, settings.JWT_SECRET, algorithms=[settings.ALGORITHM])
    except JWTError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid, expired, or malformed email verification token.",
        )

    if decoded.get("type") != "email_verification":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid token type for email verification.",
        )

    user_id = decoded.get("sub")
    res = await db.execute(select(User).where(User.id == user_id))
    user = res.scalars().first()
    if not user:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="User account associated with this verification token was not found.",
        )

    user.email_verified = True
    await db.commit()

    return {
        "verified": True,
        "email": user.email,
        "message": "Email signature successfully verified.",
    }


@router.post("/resend-verification")
async def resend_verification(
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Resend email verification token for the authenticated user."""
    token = create_email_verification_token(current_user.email)
    return {
        "success": True,
        "message": "Verification email resent successfully.",
        "email": current_user.email,
        "token": token,
    }
