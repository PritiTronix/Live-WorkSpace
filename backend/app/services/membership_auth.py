"""
Shared Organization Membership Authorization Service.

Single source of truth for resolving a user's active organization context and role
from persisted Membership records, safely distinguishing explicit non-active
memberships (suspended, revoked, pending, inactive) from genuine legacy records
without falling back to stale User.role or JWT claims.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Set

from sqlalchemy import func, inspect as sa_inspect, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import joinedload

from backend.app.core.config import settings
from backend.app.models import Membership, User, UserInvitation

ORG_ROLE_ALIASES: Dict[str, str] = {
    "project_manager": "manager",
    "project-manager": "manager",
    "employee": "member",
    "developer": "member",
}

CANONICAL_ORG_ROLES_SET: Set[str] = {
    "owner",
    "admin",
    "manager",
    "lead",
    "member",
    "viewer",
}


def normalize_org_role(role: Optional[str]) -> str:
    """Map persisted organization role strings to their canonical effective organization role."""
    clean = (role or "member").strip().lower()
    if not clean:
        return "member"
    return ORG_ROLE_ALIASES.get(clean, clean)

NON_ACTIVE_STATUS_CODES: Dict[str, tuple[str, str]] = {
    "suspended": (
        "membership_suspended",
        "Your organization membership is suspended or inactive.",
    ),
    "revoked": (
        "membership_revoked",
        "Your organization membership has been revoked.",
    ),
    "pending": (
        "membership_pending",
        "Your organization membership is pending approval.",
    ),
    "inactive": (
        "membership_suspended",
        "Your organization membership is suspended or inactive.",
    ),
}


@dataclass
class MembershipAuthResult:
    authorized: bool
    organization_id: Optional[str] = None
    role: Optional[str] = None
    reason_code: Optional[str] = None
    reason_message: Optional[str] = None
    used_legacy_fallback: bool = False
    active_memberships: List[Membership] = field(default_factory=list)
    active_organizations: List[Dict[str, Any]] = field(default_factory=list)
    membership_status: Optional[str] = None


def _map_non_active_status(raw_status: Optional[str]) -> tuple[str, str]:
    clean = (raw_status or "").strip().lower()
    if clean in NON_ACTIVE_STATUS_CODES:
        return NON_ACTIVE_STATUS_CODES[clean]
    return (
        "membership_suspended",
        "Your organization membership is suspended or inactive.",
    )


def get_loaded_memberships_sync(user: Optional[User]) -> List[Membership]:
    """Safely return loaded user Membership rows without triggering lazy or detached loads."""
    if user is None:
        return []
    insp = sa_inspect(user)
    if "memberships" not in insp.unloaded:
        return list(user.memberships or [])
    return []


async def load_user_memberships(
    user: User,
    db: Optional[AsyncSession] = None,
) -> List[Membership]:
    """Return user's Membership rows using eager-loaded relation or DB query."""
    loaded = get_loaded_memberships_sync(user)
    if loaded or "memberships" not in sa_inspect(user).unloaded:
        return loaded
    if db is None:
        return []
    res = await db.execute(
        select(Membership)
        .options(joinedload(Membership.organization))
        .where(Membership.user_id == user.id)
    )
    return list(res.unique().scalars().all())


def _summarize_active_orgs(active_memberships: List[Membership]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for m in active_memberships:
        org_obj = getattr(m, "__dict__", {}).get("organization")
        if org_obj is None:
            try:
                org_obj = m.organization
            except Exception:
                org_obj = None
        out.append(
            {
                "id": m.organization_id,
                "name": getattr(org_obj, "name", "") if org_obj else "",
                "role": normalize_org_role(m.role),
                "plan": getattr(org_obj, "plan", None) if org_obj else None,
            }
        )
    return out


async def _has_unaccepted_pending_invite(
    user: User,
    org_id: str,
    db: AsyncSession,
) -> bool:
    """
    Detect pre-provisioned invited accounts that still only have a pending invitation
    (and unverified email) so they cannot obtain premature workspace access before accepting.
    """
    if getattr(user, "email_verified", False):
        return False
    email_clean = (user.email or "").strip().lower()
    if not email_clean:
        return False
    inv_res = await db.execute(
        select(UserInvitation.status).where(
            func.lower(UserInvitation.email) == email_clean,
            UserInvitation.organization_id == org_id,
        )
    )
    statuses = [(s or "").strip().lower() for s in inv_res.scalars().all()]
    if not statuses:
        return False
    return "pending" in statuses and "accepted" not in statuses


async def resolve_user_membership_context(
    user: Optional[User],
    db: Optional[AsyncSession] = None,
    *,
    target_org_id: Optional[str] = None,
    check_pending_invite: bool = True,
) -> MembershipAuthResult:
    """
    Authoritatively resolve organization access & role for a user.

    Rules:
    - Inactive accounts are always denied (`account_inactive`).
    - Explicit Membership rows for (user, org) are always authoritative:
      non-active statuses (`suspended`, `revoked`, `pending`, `inactive`) NEVER fall back
      to stale User.role or User.organization_id and NEVER silently switch to another org.
    - If a user has any Membership rows in the system, cross-org fallback to User.organization_id
      is denied (`cross_org_denied` / `membership_revoked`).
    - Legacy fallback (`User.organization_id` + `User.role`) is allowed ONLY when the user
      has zero Membership rows across all organizations and does not have an unaccepted pending
      pre-provisioned invitation.
    """
    if not user or not getattr(user, "is_active", False):
        return MembershipAuthResult(
            authorized=False,
            reason_code="account_inactive",
            reason_message="Inactive user account. Contact your workspace administrator.",
        )

    all_memberships = await load_user_memberships(user, db=db)
    active_memberships = [
        m for m in all_memberships if (m.status or "").strip().lower() == "active"
    ]
    active_orgs_summary = _summarize_active_orgs(active_memberships)

    # 1. Explicit target organization requested (e.g. WS /ws/{workspace_id}, resource check)
    if target_org_id:
        org_rows = [m for m in all_memberships if m.organization_id == target_org_id]
        if org_rows:
            active_row = next(
                (m for m in org_rows if (m.status or "").strip().lower() == "active"),
                None,
            )
            if active_row:
                return MembershipAuthResult(
                    authorized=True,
                    organization_id=target_org_id,
                    role=normalize_org_role(active_row.role),
                    active_memberships=active_memberships,
                    active_organizations=active_orgs_summary,
                    membership_status="active",
                )
            code, msg = _map_non_active_status(org_rows[0].status)
            return MembershipAuthResult(
                authorized=False,
                reason_code=code,
                reason_message=msg,
                active_memberships=active_memberships,
                active_organizations=active_orgs_summary,
                membership_status=(org_rows[0].status or "suspended").strip().lower(),
            )

        if all_memberships:
            return MembershipAuthResult(
                authorized=False,
                reason_code="cross_org_denied",
                reason_message="You do not have an active membership in this organization.",
                active_memberships=active_memberships,
                active_organizations=active_orgs_summary,
            )

        if user.organization_id == target_org_id:
            if db is not None and check_pending_invite:
                if await _has_unaccepted_pending_invite(user, target_org_id, db):
                    return MembershipAuthResult(
                        authorized=False,
                        reason_code="invitation_pending",
                        reason_message="Pending invitation must be accepted before accessing this workspace.",
                        active_memberships=active_memberships,
                        active_organizations=active_orgs_summary,
                        membership_status="pending",
                    )
            if getattr(settings, "LEGACY_MEMBERSHIP_FALLBACK_ENABLED", False):
                return MembershipAuthResult(
                    authorized=True,
                    organization_id=target_org_id,
                    role=normalize_org_role(user.role),
                    used_legacy_fallback=True,
                    active_memberships=active_memberships,
                    active_organizations=active_orgs_summary,
                    membership_status="legacy",
                )
            return MembershipAuthResult(
                authorized=False,
                reason_code="organization_required",
                reason_message="Active organization membership record is required.",
                active_memberships=active_memberships,
                active_organizations=active_orgs_summary,
            )

        return MembershipAuthResult(
            authorized=False,
            reason_code="cross_org_denied",
            reason_message="You do not belong to the requested organization.",
            active_memberships=active_memberships,
            active_organizations=active_orgs_summary,
        )

    # 2. Implicit organization context (current user.organization_id or primary active membership)
    selected_org_id = user.organization_id
    if selected_org_id:
        org_rows = [m for m in all_memberships if m.organization_id == selected_org_id]
        if org_rows:
            active_row = next(
                (m for m in org_rows if (m.status or "").strip().lower() == "active"),
                None,
            )
            if active_row:
                return MembershipAuthResult(
                    authorized=True,
                    organization_id=active_row.organization_id,
                    role=normalize_org_role(active_row.role),
                    active_memberships=active_memberships,
                    active_organizations=active_orgs_summary,
                    membership_status="active",
                )
            code, msg = _map_non_active_status(org_rows[0].status)
            return MembershipAuthResult(
                authorized=False,
                reason_code=code,
                reason_message=msg,
                active_memberships=active_memberships,
                active_organizations=active_orgs_summary,
                membership_status=(org_rows[0].status or "suspended").strip().lower(),
            )

        if all_memberships:
            return MembershipAuthResult(
                authorized=False,
                reason_code="membership_revoked",
                reason_message="Your membership in the selected organization is no longer active.",
                active_memberships=active_memberships,
                active_organizations=active_orgs_summary,
                membership_status="revoked",
            )

        if db is not None and check_pending_invite:
            if await _has_unaccepted_pending_invite(user, selected_org_id, db):
                return MembershipAuthResult(
                    authorized=False,
                    reason_code="invitation_pending",
                    reason_message="Pending invitation must be accepted before accessing this workspace.",
                    active_memberships=active_memberships,
                    active_organizations=active_orgs_summary,
                    membership_status="pending",
                )

        if getattr(settings, "LEGACY_MEMBERSHIP_FALLBACK_ENABLED", False):
            return MembershipAuthResult(
                authorized=True,
                organization_id=selected_org_id,
                role=normalize_org_role(user.role),
                used_legacy_fallback=True,
                active_memberships=active_memberships,
                active_organizations=active_orgs_summary,
                membership_status="legacy",
            )
        return MembershipAuthResult(
            authorized=False,
            reason_code="organization_required",
            reason_message="Active organization membership record is required.",
            active_memberships=active_memberships,
            active_organizations=active_orgs_summary,
        )

    # No selected user.organization_id: pick first active membership if any exist
    if active_memberships:
        chosen = active_memberships[0]
        return MembershipAuthResult(
            authorized=True,
            organization_id=chosen.organization_id,
            role=normalize_org_role(chosen.role),
            active_memberships=active_memberships,
            active_organizations=active_orgs_summary,
            membership_status="active",
        )

    if all_memberships:
        code, msg = _map_non_active_status(all_memberships[0].status)
        return MembershipAuthResult(
            authorized=False,
            reason_code=code,
            reason_message=msg,
            active_memberships=active_memberships,
            active_organizations=active_orgs_summary,
            membership_status=(all_memberships[0].status or "suspended").strip().lower(),
        )

    return MembershipAuthResult(
        authorized=False,
        reason_code="organization_required",
        reason_message="User has no active organization membership. Please complete organization onboarding.",
        active_memberships=active_memberships,
        active_organizations=active_orgs_summary,
    )


def get_authorized_org_ids_sync(user: User) -> Set[str]:
    """
    Return the set of organization IDs the user is actively authorized to access.
    When Membership rows are present, ONLY 'active' Membership organization IDs are included
    (never unconditionally adding stale user.organization_id).
    """
    memberships = get_loaded_memberships_sync(user)
    if memberships:
        return {
            m.organization_id
            for m in memberships
            if (m.status or "").strip().lower() == "active"
        }
    if user.organization_id and getattr(settings, "LEGACY_MEMBERSHIP_FALLBACK_ENABLED", False):
        return {user.organization_id}
    return set()


def get_user_org_role_sync(user: User, organization_id: str) -> str:
    """
    Synchronously resolve user's effective canonical active role inside the target organization.
    Explicit non-active memberships or memberships in other orgs never fall back to User.role.
    """
    memberships = get_loaded_memberships_sync(user)
    if memberships:
        org_memberships = [m for m in memberships if m.organization_id == organization_id]
        if org_memberships:
            for m in org_memberships:
                if (m.status or "").strip().lower() == "active":
                    return normalize_org_role(m.role)
            return ""
        # User has explicit memberships in other orgs, none here
        return ""
    if user.organization_id == organization_id and getattr(settings, "LEGACY_MEMBERSHIP_FALLBACK_ENABLED", False):
        return normalize_org_role(user.role)
    return ""


def is_org_owner_sync(user: User, organization_id: str) -> bool:
    """Check whether the user holds active Owner privileges in the target organization."""
    return get_user_org_role_sync(user, organization_id) == "owner"
