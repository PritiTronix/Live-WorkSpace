"""
Teams / Squads router — Persistent multi-tenant squad management.

Enforces:
- Strict active organization Membership & tenant isolation.
- Existing RBAC: Owner & Admin create/edit squads and manage squad members;
  active organization members may list/view squads within their organization.
- Team membership never grants restricted project access or elevates org roles.
- Preserves existing records (no destructive team deletion endpoint without approval).
"""
from __future__ import annotations

import json
import uuid
from datetime import datetime, timezone
from typing import Dict, List, Optional, Set

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from backend.app.database import get_db
from backend.app.dependencies import get_current_active_user
from backend.app.models import AuditLog, Membership, Team, TeamMember, User
from backend.app.schemas import (
    TeamCreate,
    TeamMemberAddRequest,
    TeamMemberRead,
    TeamMemberUserSummary,
    TeamRead,
    TeamUpdate,
)
from backend.app.services.membership_auth import normalize_org_role, resolve_user_membership_context
from backend.app.utils.db_errors import is_unique_constraint_violation

router = APIRouter()


async def _require_team_org_context(
    current_user: User,
    db: AsyncSession,
    *,
    require_admin: bool = False,
) -> str:
    auth_ctx = await resolve_user_membership_context(
        current_user,
        db=db,
        target_org_id=current_user.organization_id,
        check_pending_invite=True,
    )
    if not auth_ctx.authorized or not auth_ctx.organization_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={
                "code": auth_ctx.reason_code or "organization_required",
                "message": auth_ctx.reason_message or "Active organization membership is required.",
            },
        )
    if require_admin and normalize_org_role(auth_ctx.role) not in ("owner", "admin"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={
                "code": "insufficient_permissions",
                "message": "Only organization Owners and Administrators can manage squads and teams.",
            },
        )
    return auth_ctx.organization_id


async def _load_active_org_users_map(
    db: AsyncSession,
    org_id: str,
    user_ids: Optional[Set[str]] = None,
) -> Dict[str, User]:
    stmt = (
        select(User)
        .join(Membership, Membership.user_id == User.id)
        .where(
            Membership.organization_id == org_id,
            Membership.status == "active",
            User.is_active.is_(True),
        )
    )
    if user_ids is not None:
        if not user_ids:
            return {}
        stmt = stmt.where(User.id.in_(list(user_ids)))
    rows = (await db.execute(stmt)).scalars().all()
    return {u.id: u for u in rows}


def _serialize_team(team: Team, active_user_ids: Set[str]) -> TeamRead:
    visible_members: List[TeamMemberRead] = []
    for tm in sorted(
        team.members or [],
        key=lambda m: (
            ((m.user.full_name or "") if m.user else "").lower(),
            m.created_at or datetime.min.replace(tzinfo=timezone.utc),
        ),
    ):
        if tm.user_id not in active_user_ids or not tm.user:
            continue
        visible_members.append(
            TeamMemberRead(
                id=tm.id,
                team_id=tm.team_id,
                user_id=tm.user_id,
                created_at=tm.created_at,
                user=TeamMemberUserSummary.model_validate(tm.user),
            )
        )

    lead_summary = (
        TeamMemberUserSummary.model_validate(team.lead)
        if team.lead_id and team.lead and team.lead_id in active_user_ids
        else None
    )

    return TeamRead(
        id=team.id,
        organization_id=team.organization_id,
        name=team.name,
        description=team.description,
        lead_id=team.lead_id if lead_summary else None,
        lead=lead_summary,
        member_count=len(visible_members),
        members=visible_members,
        created_at=team.created_at,
        updated_at=team.updated_at,
    )


async def _fetch_team_or_404(db: AsyncSession, team_id: str, org_id: str) -> Team:
    res = await db.execute(
        select(Team)
        .options(
            selectinload(Team.lead),
            selectinload(Team.members).selectinload(TeamMember.user),
        )
        .execution_options(populate_existing=True)
        .where(Team.id == team_id, Team.organization_id == org_id)
    )
    team = res.scalars().first()
    if not team:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "team_not_found", "message": "Team / Squad not found."},
        )
    return team


@router.get("", response_model=List[TeamRead])
@router.get("/", response_model=List[TeamRead], include_in_schema=False)
async def list_teams(
    search: Optional[str] = Query(None, description="Search squads by name or description"),
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """List persistent squads/teams scoped strictly to the caller's active organization."""
    org_id = await _require_team_org_context(current_user, db, require_admin=False)
    stmt = (
        select(Team)
        .options(
            selectinload(Team.lead),
            selectinload(Team.members).selectinload(TeamMember.user),
        )
        .where(Team.organization_id == org_id)
        .order_by(func.lower(Team.name).asc())
    )
    if search and search.strip():
        pat = f"%{search.strip()}%"
        stmt = stmt.where(Team.name.ilike(pat) | Team.description.ilike(pat))

    teams = (await db.execute(stmt)).scalars().all()
    if not teams:
        return []

    active_users = await _load_active_org_users_map(db, org_id)
    active_ids = set(active_users.keys())
    return [_serialize_team(t, active_ids) for t in teams]


@router.get("/{team_id}", response_model=TeamRead)
async def get_team(
    team_id: str,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Retrieve a single team/squad with active organization member details."""
    org_id = await _require_team_org_context(current_user, db, require_admin=False)
    team = await _fetch_team_or_404(db, team_id, org_id)
    active_users = await _load_active_org_users_map(db, org_id)
    return _serialize_team(team, set(active_users.keys()))


@router.post("", response_model=TeamRead, status_code=status.HTTP_201_CREATED)
@router.post("/", response_model=TeamRead, status_code=status.HTTP_201_CREATED, include_in_schema=False)
async def create_team(
    payload: TeamCreate,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Create a new persistent organization Team / Squad (Owner/Admin only)."""
    org_id = await _require_team_org_context(current_user, db, require_admin=True)

    clean_name = (payload.name or "").strip()
    if len(clean_name) < 2 or len(clean_name) > 120:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_team_name", "message": "Team name must be between 2 and 120 characters."},
        )

    clean_desc = payload.description.strip() if payload.description else None
    if clean_desc and len(clean_desc) > 1000:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_team_description", "message": "Description must be at most 1000 characters."},
        )

    dup = (
        await db.execute(
            select(Team.id)
            .where(Team.organization_id == org_id, func.lower(Team.name) == clean_name.lower())
            .limit(1)
        )
    ).first()
    if dup:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"code": "duplicate_team_name", "message": f"A team named '{clean_name}' already exists in this organization."},
        )

    requested_member_ids: List[str] = []
    seen_ids: Set[str] = set()
    for uid in payload.member_ids or []:
        if uid and uid not in seen_ids:
            seen_ids.add(uid)
            requested_member_ids.append(uid)

    lead_id = (payload.lead_id or "").strip() or None
    if lead_id and lead_id not in seen_ids:
        seen_ids.add(lead_id)
        requested_member_ids.append(lead_id)

    active_map = await _load_active_org_users_map(db, org_id, seen_ids) if seen_ids else {}
    missing_ids = [uid for uid in requested_member_ids if uid not in active_map]
    if missing_ids:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "code": "invalid_team_member",
                "message": "Team lead and members must have an active membership in this organization.",
            },
        )

    now = datetime.now(timezone.utc)
    team = Team(
        id=str(uuid.uuid4()),
        organization_id=org_id,
        name=clean_name,
        description=clean_desc,
        lead_id=lead_id,
        created_by_id=current_user.id,
        created_at=now,
        updated_at=now,
    )
    db.add(team)
    await db.flush()

    for uid in requested_member_ids:
        db.add(
            TeamMember(
                id=str(uuid.uuid4()),
                team_id=team.id,
                user_id=uid,
                organization_id=org_id,
                added_by_id=current_user.id,
                created_at=now,
            )
        )

    db.add(
        AuditLog(
            id=f"aud_{uuid.uuid4().hex[:8]}",
            organization_id=org_id,
            actor_id=current_user.id,
            action="team_created",
            details=json.dumps({"team_id": team.id, "name": clean_name, "lead_id": lead_id, "member_count": len(requested_member_ids)}),
            created_at=now,
        )
    )

    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        if is_unique_constraint_violation(
            exc,
            constraint_names=("uq_teams_org_name_lower",),
            column_tokens=("teams.name", "uq_teams_org_name_lower"),
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={"code": "duplicate_team_name", "message": f"A team named '{clean_name}' already exists in this organization."},
            )
        if is_unique_constraint_violation(
            exc,
            constraint_names=("uq_team_members_team_user",),
            column_tokens=("team_members.team_id", "team_members.user_id"),
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={"code": "duplicate_team_member", "message": "Duplicate team membership detected."},
            )
        raise

    created = await _fetch_team_or_404(db, team.id, org_id)
    active_users = await _load_active_org_users_map(db, org_id)
    return _serialize_team(created, set(active_users.keys()))


@router.patch("/{team_id}", response_model=TeamRead)
async def update_team(
    team_id: str,
    payload: TeamUpdate,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Update team/squad name, description, or designated lead (Owner/Admin only)."""
    org_id = await _require_team_org_context(current_user, db, require_admin=True)
    team = await _fetch_team_or_404(db, team_id, org_id)
    updates = payload.model_dump(exclude_unset=True)
    now = datetime.now(timezone.utc)

    if "name" in updates:
        clean_name = (updates["name"] or "").strip()
        if len(clean_name) < 2 or len(clean_name) > 120:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={"code": "invalid_team_name", "message": "Team name must be between 2 and 120 characters."},
            )
        if clean_name.lower() != (team.name or "").lower():
            dup = (
                await db.execute(
                    select(Team.id)
                    .where(
                        Team.organization_id == org_id,
                        func.lower(Team.name) == clean_name.lower(),
                        Team.id != team.id,
                    )
                    .limit(1)
                )
            ).first()
            if dup:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail={"code": "duplicate_team_name", "message": f"A team named '{clean_name}' already exists in this organization."},
                )
        team.name = clean_name

    if "description" in updates:
        clean_desc = updates["description"].strip() if updates["description"] else None
        if clean_desc and len(clean_desc) > 1000:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={"code": "invalid_team_description", "message": "Description must be at most 1000 characters."},
            )
        team.description = clean_desc

    if "lead_id" in updates:
        new_lead_id = (updates["lead_id"] or "").strip() or None
        if new_lead_id:
            active_map = await _load_active_org_users_map(db, org_id, {new_lead_id})
            if new_lead_id not in active_map:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail={"code": "invalid_team_member", "message": "Designated team lead must be an active member of this organization."},
                )
            existing_member_ids = {m.user_id for m in (team.members or [])}
            if new_lead_id not in existing_member_ids:
                db.add(
                    TeamMember(
                        id=str(uuid.uuid4()),
                        team_id=team.id,
                        user_id=new_lead_id,
                        organization_id=org_id,
                        added_by_id=current_user.id,
                        created_at=now,
                    )
                )
        team.lead_id = new_lead_id

    team.updated_at = now
    db.add(
        AuditLog(
            id=f"aud_{uuid.uuid4().hex[:8]}",
            organization_id=org_id,
            actor_id=current_user.id,
            action="team_updated",
            details=json.dumps({"team_id": team.id, "updated_fields": sorted(updates.keys())}),
            created_at=now,
        )
    )

    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        if is_unique_constraint_violation(
            exc,
            constraint_names=("uq_teams_org_name_lower",),
            column_tokens=("teams.name", "uq_teams_org_name_lower"),
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={"code": "duplicate_team_name", "message": "A team with this name already exists in this organization."},
            )
        if is_unique_constraint_violation(
            exc,
            constraint_names=("uq_team_members_team_user",),
            column_tokens=("team_members.team_id", "team_members.user_id"),
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={"code": "duplicate_team_member", "message": "Designated lead is already recorded as a team member."},
            )
        raise

    refreshed = await _fetch_team_or_404(db, team.id, org_id)
    active_users = await _load_active_org_users_map(db, org_id)
    return _serialize_team(refreshed, set(active_users.keys()))


@router.post("/{team_id}/members", response_model=TeamRead)
async def add_team_members(
    team_id: str,
    payload: TeamMemberAddRequest,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Add active organization member(s) to a team/squad without granting project/org privileges (Owner/Admin only)."""
    org_id = await _require_team_org_context(current_user, db, require_admin=True)
    team = await _fetch_team_or_404(db, team_id, org_id)

    clean_ids: List[str] = []
    seen: Set[str] = set()
    for uid in payload.user_ids or []:
        u_clean = (uid or "").strip()
        if u_clean and u_clean not in seen:
            seen.add(u_clean)
            clean_ids.append(u_clean)

    if not clean_ids:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "empty_member_list", "message": "Select at least one active organization member to add."},
        )

    active_map = await _load_active_org_users_map(db, org_id, seen)
    if any(uid not in active_map for uid in clean_ids):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_team_member", "message": "All team members must be active members of this organization."},
        )

    existing_ids = {m.user_id for m in (team.members or [])}
    duplicate_ids = [uid for uid in clean_ids if uid in existing_ids]
    if duplicate_ids:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"code": "duplicate_team_member", "message": "Selected user is already a member of this team."},
        )

    now = datetime.now(timezone.utc)
    for uid in clean_ids:
        db.add(
            TeamMember(
                id=str(uuid.uuid4()),
                team_id=team.id,
                user_id=uid,
                organization_id=org_id,
                added_by_id=current_user.id,
                created_at=now,
            )
        )

    db.add(
        AuditLog(
            id=f"aud_{uuid.uuid4().hex[:8]}",
            organization_id=org_id,
            actor_id=current_user.id,
            action="team_member_added",
            details=json.dumps({"team_id": team.id, "added_user_ids": clean_ids}),
            created_at=now,
        )
    )

    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        if is_unique_constraint_violation(
            exc,
            constraint_names=("uq_team_members_team_user",),
            column_tokens=("team_members.team_id", "team_members.user_id"),
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={"code": "duplicate_team_member", "message": "User is already a member of this team."},
            )
        raise

    refreshed = await _fetch_team_or_404(db, team.id, org_id)
    active_users = await _load_active_org_users_map(db, org_id)
    return _serialize_team(refreshed, set(active_users.keys()))


@router.delete("/{team_id}/members/{user_id}", response_model=TeamRead)
async def remove_team_member(
    team_id: str,
    user_id: str,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Remove a member from a team/squad without deleting their user account or org membership (Owner/Admin only)."""
    org_id = await _require_team_org_context(current_user, db, require_admin=True)
    team = await _fetch_team_or_404(db, team_id, org_id)

    if team.lead_id and team.lead_id == user_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "code": "team_lead_cannot_be_removed",
                "message": "Reassign or clear the designated team lead before removing this member from the squad.",
            },
        )

    target_row = next((m for m in (team.members or []) if m.user_id == user_id), None)
    if not target_row:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "team_member_not_found", "message": "Member does not belong to this team."},
        )

    now = datetime.now(timezone.utc)
    await db.delete(target_row)
    db.add(
        AuditLog(
            id=f"aud_{uuid.uuid4().hex[:8]}",
            organization_id=org_id,
            actor_id=current_user.id,
            action="team_member_removed",
            details=json.dumps({"team_id": team.id, "removed_user_id": user_id}),
            created_at=now,
        )
    )
    await db.commit()

    refreshed = await _fetch_team_or_404(db, team.id, org_id)
    active_users = await _load_active_org_users_map(db, org_id)
    return _serialize_team(refreshed, set(active_users.keys()))
