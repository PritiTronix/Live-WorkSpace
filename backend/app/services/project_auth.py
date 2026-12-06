"""
Centralized Organization & Project Authorization Service.

Single source of truth for:
- Organization scoping via active memberships
- Restricted project visibility (`visibility == "restricted"`)
- Designated Project Lead & ProjectMember authorization
- Restricted-project WebSocket recipient resolution
"""
from __future__ import annotations

from typing import List, Optional, Set

from fastapi import HTTPException, status
from sqlalchemy import exists, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from backend.app.core.websockets import ws_manager
from backend.app.models import Membership, Project, ProjectMember, User
from backend.app.services.membership_auth import (
    get_authorized_org_ids_sync,
    get_user_org_role_sync,
)


def is_restricted_project(project: Optional[Project]) -> bool:
    if not project:
        return False
    return (getattr(project, "visibility", None) or "organization").strip().lower() == "restricted"


def has_org_wide_project_access(
    current_user: User,
    organization_id: Optional[str],
    *,
    allow_org_admin: bool = False,
) -> bool:
    """
    Organization Owner retains legitimate organization-wide access across all projects.
    Admin org-wide bypass on restricted projects is opt-in ONLY where legacy module behavior
    explicitly requires preserving it (e.g., discussions/project management); default is restricted
    so Admins without ProjectMember/lead_id do not gain expanded access across newly guarded modules.
    """
    if not organization_id:
        return False
    role = get_user_org_role_sync(current_user, organization_id)
    if role == "owner":
        return True
    if allow_org_admin and role == "admin":
        return True
    return False


def accessible_project_filter(
    current_user: User,
    *,
    organization_id: Optional[str] = None,
    allow_org_admin: bool = False,
):
    """
    Build SQLAlchemy WHERE clauses selecting only Projects authorized for current_user.
    """
    org_id = organization_id or current_user.organization_id
    if org_id:
        clauses = [Project.organization_id == org_id]
    else:
        auth_orgs = get_authorized_org_ids_sync(current_user)
        if not auth_orgs:
            return [Project.id == "__no_authorized_org__"]
        clauses = [Project.organization_id.in_(auth_orgs)]

    if not has_org_wide_project_access(current_user, org_id, allow_org_admin=allow_org_admin):
        clauses.append(
            or_(
                Project.visibility != "restricted",
                Project.visibility.is_(None),
                Project.lead_id == current_user.id,
                exists(
                    select(ProjectMember.id).where(
                        ProjectMember.project_id == Project.id,
                        ProjectMember.user_id == current_user.id,
                    )
                ),
            )
        )
    return clauses


async def get_accessible_project_ids(
    db: AsyncSession,
    current_user: User,
    *,
    organization_id: Optional[str] = None,
    allow_org_admin: bool = False,
) -> List[str]:
    """Return IDs of all projects the user is permitted to access in the organization."""
    stmt = select(Project.id).where(
        *accessible_project_filter(
            current_user,
            organization_id=organization_id,
            allow_org_admin=allow_org_admin,
        )
    )
    res = await db.execute(stmt)
    return list(res.scalars().all())


async def is_project_accessible(
    db: AsyncSession,
    project: Optional[Project],
    current_user: User,
    *,
    allow_org_admin: bool = False,
) -> bool:
    """Verify tenant match and restricted-project membership/lead authorization."""
    if not project:
        return False
    auth_orgs = get_authorized_org_ids_sync(current_user)
    if current_user.organization_id:
        if project.organization_id != current_user.organization_id and project.organization_id not in auth_orgs:
            return False
    elif project.organization_id not in auth_orgs:
        return False

    if not is_restricted_project(project):
        return True

    if has_org_wide_project_access(
        current_user,
        project.organization_id,
        allow_org_admin=allow_org_admin,
    ):
        return True

    if project.lead_id == current_user.id:
        return True

    pm_res = await db.execute(
        select(ProjectMember.id).where(
            ProjectMember.project_id == project.id,
            ProjectMember.user_id == current_user.id,
        )
    )
    return pm_res.scalars().first() is not None


async def get_accessible_project_or_404(
    db: AsyncSession,
    project_id_or_key: str,
    current_user: User,
    *,
    allow_org_admin: bool = False,
    with_relations: bool = False,
) -> Project:
    """Fetch project by ID or key inside caller's org and enforce restricted project access."""
    auth_orgs = get_authorized_org_ids_sync(current_user)
    org_filter = (
        Project.organization_id == current_user.organization_id
        if current_user.organization_id
        else Project.organization_id.in_(auth_orgs)
    )
    stmt = select(Project).where(
        or_(Project.id == project_id_or_key, Project.key == project_id_or_key),
        org_filter,
    )
    if with_relations:
        stmt = stmt.options(
            selectinload(Project.lead),
            selectinload(Project.members).selectinload(ProjectMember.user),
        )
    res = await db.execute(stmt)
    project = res.scalars().first()
    if not project or not await is_project_accessible(
        db,
        project,
        current_user,
        allow_org_admin=allow_org_admin,
    ):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Project not found or not accessible in your organization.",
        )
    return project


async def get_restricted_project_authorized_user_ids(
    db: AsyncSession,
    project: Project,
    *,
    include_admins: bool = False,
) -> Set[str]:
    """
    Resolve active user IDs authorized to receive live WebSocket events for a restricted project.
    """
    authorized_ids: Set[str] = set()
    if project.lead_id:
        authorized_ids.add(project.lead_id)

    pm_res = await db.execute(
        select(ProjectMember.user_id).where(ProjectMember.project_id == project.id)
    )
    for uid in pm_res.scalars().all():
        if uid:
            authorized_ids.add(uid)

    priv_roles = ["owner", "admin"] if include_admins else ["owner"]
    owner_mem_res = await db.execute(
        select(Membership.user_id).where(
            Membership.organization_id == project.organization_id,
            Membership.status == "active",
            Membership.role.in_(priv_roles),
        )
    )
    for uid in owner_mem_res.scalars().all():
        if uid:
            authorized_ids.add(uid)

    return authorized_ids


async def broadcast_project_ws(
    db: AsyncSession,
    project: Optional[Project],
    workspace_id: str,
    *,
    event_type: Optional[str] = None,
    data: Optional[dict] = None,
    payload: Optional[dict] = None,
    include_admins: bool = False,
    precomputed_user_ids: Optional[Set[str]] = None,
) -> None:
    """
    Broadcast a WebSocket event scoped cleanly to authorized users when `project` is restricted,
    or to the workspace when organization-wide (still scoped to active workspace sockets).
    """
    if not workspace_id:
        return

    if is_restricted_project(project) or precomputed_user_ids is not None:
        recipients = (
            precomputed_user_ids
            if precomputed_user_ids is not None
            else await get_restricted_project_authorized_user_ids(
                db, project, include_admins=include_admins
            )
        )
        if payload is not None:
            await ws_manager.broadcast_payload_to_users(workspace_id, recipients, payload)
        elif event_type is not None:
            await ws_manager.broadcast_to_users(workspace_id, recipients, event_type, data or {})
        return

    if payload is not None:
        await ws_manager.broadcast_to_workspace(workspace_id, payload)
    elif event_type is not None:
        await ws_manager.broadcast(workspace_id, event_type, data or {})
