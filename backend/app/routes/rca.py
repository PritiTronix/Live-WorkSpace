"""
Root Cause Analysis (RCA) router — Enterprise Database Driven Implementation.
Manages comprehensive RCA incident records (RCARecord), immutable submitted
version snapshots (RCAVersion), ticket RCA metadata, RBAC approvals,
workflow enforcement, audit logging, and restricted-project-safe notifications.
"""
from __future__ import annotations

import json
import math
from typing import Any, Dict, List, Optional, Set
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field
from sqlalchemy import and_, desc, exists, func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from backend.app.core.config import settings
from backend.app.database import get_db
from backend.app.utils.db_errors import is_unique_constraint_violation
from backend.app.dependencies import get_current_active_user
from backend.app.models import (
    AuditLog,
    Membership,
    Project,
    ProjectMember,
    RCARecord,
    RCAVersion,
    Ticket,
    User,
)
from backend.app.routes.notifications import (
    broadcast_notification_events,
    create_in_app_notifications,
)
from backend.app.services.membership_auth import normalize_org_role
from backend.app.services.notification_emails import (
    dispatch_generic_notification_emails,
    resolve_authorized_email_recipients,
)
from backend.app.services.ticket_ack import ensure_ticket_acknowledged_for_mutation
from backend.app.services.project_auth import (
    accessible_project_filter,
    broadcast_project_ws,
    ensure_project_write_access,
    get_restricted_project_authorized_user_ids,
    has_project_role_or_org_role,
    is_effective_project_viewer,
    is_project_accessible,
    is_restricted_project,
)

router = APIRouter()

ALLOWED_RCA_SEVERITIES: Set[str] = {
    "blocker",
    "critical",
    "major",
    "minor",
    "high",
    "medium",
    "low",
}
ALLOWED_RCA_STATUSES: Set[str] = {"draft", "under_review", "approved", "closed"}
APPROVER_ORG_ROLES: Set[str] = {"owner", "admin", "manager", "lead"}
APPROVER_PROJECT_ROLES: Set[str] = {"owner", "lead", "admin", "manager", "project_manager"}
MIN_RETURN_FEEDBACK_LEN = 5


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------

class RCARequest(BaseModel):
    rca_trigger: str
    rca_mitigation: str
    rca_action_items: Optional[str] = None


class RCAResponse(BaseModel):
    ticket_id: str
    ticket_number: str
    title: str
    rca_trigger: Optional[str] = None
    rca_mitigation: Optional[str] = None
    rca_action_items: Optional[str] = None
    updated_at: Optional[datetime] = None


class RCARecordCreate(BaseModel):
    ticket_id: str
    title: str
    incident_date: Optional[datetime] = None
    severity: str = "critical"
    five_whys: List[str] = Field(default_factory=list)
    root_cause: str
    immediate_mitigation: str
    preventative_actions: List[str] = Field(default_factory=list)
    impact_summary: Optional[str] = None
    timeline: Optional[str] = None
    submit_for_review: bool = False


class RCARecordUpdate(BaseModel):
    title: Optional[str] = None
    incident_date: Optional[datetime] = None
    severity: Optional[str] = None
    five_whys: Optional[List[str]] = None
    root_cause: Optional[str] = None
    immediate_mitigation: Optional[str] = None
    preventative_actions: Optional[List[str]] = None
    impact_summary: Optional[str] = None
    timeline: Optional[str] = None


class RCAVersionActionRequest(BaseModel):
    expected_version: Optional[int] = None


class RCAApproveRequest(BaseModel):
    expected_version: Optional[int] = None
    feedback: Optional[str] = None


class RCAReturnRequest(BaseModel):
    reason: Optional[str] = None
    expected_version: Optional[int] = None


class RCAAuditEventRead(BaseModel):
    id: str
    action: str
    actor_id: Optional[str] = None
    actor_name: Optional[str] = None
    reason: Optional[str] = None
    details: Dict[str, Any] = Field(default_factory=dict)
    created_at: datetime


class RCAVersionRead(BaseModel):
    id: str
    rca_id: str
    version_number: int
    title: str
    severity: str
    incident_date: Optional[datetime] = None
    impact_summary: Optional[str] = None
    five_whys: List[str] = Field(default_factory=list)
    root_cause: str
    immediate_mitigation: str
    preventative_actions: List[str] = Field(default_factory=list)
    timeline: Optional[str] = None
    author_id: str
    author_name: Optional[str] = None
    submitted_by_id: str
    submitted_by_name: Optional[str] = None
    submitted_at: datetime
    review_status: str
    reviewed_by_id: Optional[str] = None
    reviewed_by_name: Optional[str] = None
    reviewed_at: Optional[datetime] = None
    review_feedback: Optional[str] = None
    created_at: datetime
    is_current: bool = False


class RCAVersionListResponse(BaseModel):
    items: List[RCAVersionRead] = Field(default_factory=list)
    total: int = 0
    page: int = 1
    page_size: int = 20
    total_pages: int = 1
    current_version: int = 0
    has_history: bool = False


class RCARecordRead(BaseModel):
    id: str
    ticket_id: str
    ticket_number: Optional[str] = None
    ticket_title: Optional[str] = None
    ticket_severity: Optional[str] = None
    ticket_status: Optional[str] = None
    project_id: Optional[str] = None
    project_name: Optional[str] = None
    project_key: Optional[str] = None
    title: str
    incident_date: Optional[datetime] = None
    severity: str
    five_whys: List[str] = Field(default_factory=list)
    root_cause: str
    immediate_mitigation: str
    preventative_actions: List[str] = Field(default_factory=list)
    impact_summary: Optional[str] = None
    timeline: Optional[str] = None
    status: str
    current_version: int = 0
    version_count: int = 0
    author_id: str
    author_name: Optional[str] = None
    author_email: Optional[str] = None
    submitted_by_id: Optional[str] = None
    submitted_by_name: Optional[str] = None
    submitted_at: Optional[datetime] = None
    reviewed_by_id: Optional[str] = None
    reviewed_by_name: Optional[str] = None
    reviewed_at: Optional[datetime] = None
    review_feedback: Optional[str] = None
    approved_by_id: Optional[str] = None
    approved_by_name: Optional[str] = None
    approved_by_email: Optional[str] = None
    approved_at: Optional[datetime] = None
    created_at: datetime
    updated_at: Optional[datetime] = None
    can_edit: bool = False
    can_submit: bool = False
    can_approve: bool = False
    can_return_to_draft: bool = False
    can_close: bool = False
    audit_events: List[RCAAuditEventRead] = Field(default_factory=list)
    versions: List[RCAVersionRead] = Field(default_factory=list)


class RCASummaryCounts(BaseModel):
    total: int = 0
    draft: int = 0
    under_review: int = 0
    approved: int = 0
    closed: int = 0


class RCAPagedResponse(BaseModel):
    items: List[RCARecordRead] = Field(default_factory=list)
    total: int = 0
    page: int = 1
    page_size: int = 20
    total_pages: int = 1
    summary: RCASummaryCounts = Field(default_factory=RCASummaryCounts)


class RCATicketOption(BaseModel):
    id: str
    ticket_number: str
    title: str
    severity: str
    status: str
    project_id: str
    project_name: Optional[str] = None
    project_key: Optional[str] = None
    created_at: datetime
    rca_trigger: Optional[str] = None
    rca_mitigation: Optional[str] = None
    rca_action_items: Optional[str] = None


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _user_display_name(u: Optional[User]) -> Optional[str]:
    if not u:
        return None
    return (u.display_name or u.full_name or u.email or "").strip() or None


def _parse_json_list(raw: Optional[str]) -> List[str]:
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, list):
            return [str(item).strip() for item in parsed if str(item).strip()]
    except Exception:
        pass
    return []


def _clean_str_list(items: Optional[List[str]], *, max_items: int = 25) -> List[str]:
    if not items:
        return []
    cleaned = [str(item).strip() for item in items if item is not None and str(item).strip()]
    if len(cleaned) > max_items:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"At most {max_items} entries are allowed.",
        )
    return cleaned


def _validate_severity(raw: Optional[str]) -> str:
    clean = (raw or "critical").strip().lower()
    if clean not in ALLOWED_RCA_SEVERITIES:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Invalid RCA severity '{raw}'. Allowed values: blocker, critical, major, minor.",
        )
    return clean


def _validate_required_text(value: Optional[str], field_label: str, *, min_len: int = 3) -> str:
    clean = (value or "").strip()
    if len(clean) < min_len:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"{field_label} is required and must be at least {min_len} characters.",
        )
    return clean


def _validate_submission_completeness(
    *,
    title: str,
    root_cause: str,
    immediate_mitigation: str,
    five_whys: List[str],
    preventative_actions: List[str],
) -> None:
    if len(title.strip()) < 3:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="RCA title must be at least 3 characters before submitting for review.",
        )
    if len(root_cause.strip()) < 3:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Root cause is required before submitting for review.",
        )
    if len(immediate_mitigation.strip()) < 3:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="Immediate mitigation is required before submitting for review.",
        )
    if not five_whys:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="At least one Five Whys entry is required before submitting for review.",
        )
    if not preventative_actions:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail="At least one preventive action is required before submitting for review.",
        )


def _sync_ticket_rca_summary(ticket: Ticket, rca: RCARecord, preventative: List[str], now: datetime) -> None:
    ticket.rca_trigger = (rca.root_cause or "")[:500]
    ticket.rca_mitigation = (rca.immediate_mitigation or "")[:500]
    if preventative:
        ticket.rca_action_items = "; ".join(preventative)[:1000]
    else:
        ticket.rca_action_items = None
    ticket.updated_at = now


def _user_allows_rca_notif(user: User, notif_type: str) -> bool:
    raw = getattr(user, "notification_preferences", None)
    if not raw:
        return True
    try:
        prefs = json.loads(raw) if isinstance(raw, str) else raw
    except Exception:
        return True
    if not isinstance(prefs, dict):
        return True
    if prefs.get("in_app") is False or prefs.get("rca") is False:
        return False
    if notif_type in prefs and prefs.get(notif_type) is False:
        return False
    muted = prefs.get("muted_types")
    if isinstance(muted, list) and notif_type in muted:
        return False
    return True


async def _filter_rca_notification_recipients(
    db: AsyncSession,
    project: Project,
    candidate_ids: List[Optional[str]],
    actor_id: str,
    notif_type: str,
) -> List[str]:
    clean_ids = list(dict.fromkeys(uid for uid in candidate_ids if uid and uid != actor_id))
    if not clean_ids:
        return []

    if is_restricted_project(project):
        authorized_ids = await get_restricted_project_authorized_user_ids(db, project)
        clean_ids = [uid for uid in clean_ids if uid in authorized_ids]
        if not clean_ids:
            return []

    u_res = await db.execute(
        select(User).where(User.id.in_(clean_ids), User.is_active.is_(True))
    )
    users_by_id = {u.id: u for u in u_res.scalars().all()}

    final_ids: List[str] = []
    for uid in clean_ids:
        u = users_by_id.get(uid)
        if u and _user_allows_rca_notif(u, notif_type):
            final_ids.append(uid)
    return final_ids


async def _get_rca_reviewer_ids(
    db: AsyncSession,
    project: Project,
    org_id: str,
) -> List[str]:
    """Resolve active organization/project leaders eligible to review/approve RCAs for `project`."""
    reviewer_ids: Set[str] = set()
    if project.lead_id:
        reviewer_ids.add(project.lead_id)

    pm_res = await db.execute(
        select(ProjectMember).where(ProjectMember.project_id == project.id)
    )
    project_viewer_ids: Set[str] = set()
    for pm in pm_res.scalars().all():
        role_lower = (pm.role or "").strip().lower()
        if role_lower == "viewer":
            project_viewer_ids.add(pm.user_id)
        elif role_lower in APPROVER_PROJECT_ROLES:
            reviewer_ids.add(pm.user_id)

    mem_res = await db.execute(
        select(Membership).where(
            Membership.organization_id == org_id,
            Membership.status == "active",
        )
    )
    active_memberships = mem_res.scalars().all()
    if active_memberships:
        for m in active_memberships:
            if normalize_org_role(m.role) in APPROVER_ORG_ROLES:
                if m.user_id not in project_viewer_ids or normalize_org_role(m.role) == "owner":
                    reviewer_ids.add(m.user_id)
    elif getattr(settings, "LEGACY_MEMBERSHIP_FALLBACK_ENABLED", False):
        non_active_ids = set(
            (
                await db.execute(
                    select(Membership.user_id).where(
                        Membership.organization_id == org_id,
                        Membership.status != "active",
                    )
                )
            ).scalars().all()
        )
        u_res = await db.execute(
            select(User).where(User.organization_id == org_id, User.is_active.is_(True))
        )
        for u in u_res.scalars().all():
            if u.id in non_active_ids:
                continue
            if normalize_org_role(u.role) in APPROVER_ORG_ROLES:
                if u.id not in project_viewer_ids or normalize_org_role(u.role) == "owner":
                    reviewer_ids.add(u.id)

    if is_restricted_project(project):
        authorized_ids = await get_restricted_project_authorized_user_ids(db, project)
        reviewer_ids &= authorized_ids

    return sorted(reviewer_ids)


async def _compute_rca_permissions(
    db: AsyncSession,
    rca: RCARecord,
    current_user: User,
) -> Dict[str, bool]:
    project = rca.ticket.project if rca.ticket else None
    if not project or not await is_project_accessible(db, project, current_user):
        return {
            "can_edit": False,
            "can_submit": False,
            "can_approve": False,
            "can_return_to_draft": False,
            "can_close": False,
        }

    is_viewer = await is_effective_project_viewer(db, project, current_user)
    is_leader = await has_project_role_or_org_role(
        db,
        project,
        current_user,
        allowed_org_roles=APPROVER_ORG_ROLES,
        allowed_project_roles=APPROVER_PROJECT_ROLES,
    )
    is_author = rca.author_id == current_user.id
    rca_status = (rca.status or "draft").strip().lower()

    can_author_mutate = (not is_viewer) and (is_author or is_leader)
    return {
        "can_edit": can_author_mutate and rca_status == "draft",
        "can_submit": can_author_mutate and rca_status == "draft",
        "can_approve": (not is_viewer) and is_leader and rca_status == "under_review",
        "can_return_to_draft": (not is_viewer) and is_leader and rca_status == "under_review",
        "can_close": (not is_viewer) and is_leader and rca_status == "approved",
    }


async def _load_rca_audit_events(
    db: AsyncSession,
    rca_id: str,
    org_id: str,
) -> List[RCAAuditEventRead]:
    res = await db.execute(
        select(AuditLog)
        .options(selectinload(AuditLog.actor))
        .where(
            AuditLog.organization_id == org_id,
            AuditLog.action.like("rca_%"),
            AuditLog.details.contains(rca_id),
        )
        .order_by(desc(AuditLog.created_at))
    )
    events: List[RCAAuditEventRead] = []
    for log in res.scalars().all():
        parsed: Dict[str, Any] = {}
        try:
            raw_parsed = json.loads(log.details or "{}")
            if isinstance(raw_parsed, dict):
                parsed = raw_parsed
        except Exception:
            parsed = {}
        if parsed.get("rca_id") != rca_id:
            continue
        events.append(
            RCAAuditEventRead(
                id=log.id,
                action=log.action,
                actor_id=log.actor_id,
                actor_name=_user_display_name(log.actor),
                reason=parsed.get("reason"),
                details=parsed,
                created_at=log.created_at,
            )
        )
    return events


def _format_rca_version(v: RCAVersion, current_version: int) -> RCAVersionRead:
    return RCAVersionRead(
        id=v.id,
        rca_id=v.rca_id,
        version_number=v.version_number,
        title=v.title,
        severity=(v.severity or "critical").lower(),
        incident_date=v.incident_date,
        impact_summary=v.impact_summary,
        five_whys=_parse_json_list(v.five_whys),
        root_cause=v.root_cause,
        immediate_mitigation=v.immediate_mitigation,
        preventative_actions=_parse_json_list(v.preventative_actions),
        timeline=v.timeline,
        author_id=v.author_id,
        author_name=_user_display_name(getattr(v, "author", None)),
        submitted_by_id=v.submitted_by_id,
        submitted_by_name=_user_display_name(getattr(v, "submitted_by", None)),
        submitted_at=v.submitted_at,
        review_status=(v.review_status or "under_review").lower(),
        reviewed_by_id=v.reviewed_by_id,
        reviewed_by_name=_user_display_name(getattr(v, "reviewed_by", None)),
        reviewed_at=v.reviewed_at,
        review_feedback=v.review_feedback,
        created_at=v.created_at,
        is_current=(current_version > 0 and v.version_number == current_version),
    )


async def _load_rca_versions(
    db: AsyncSession,
    rca_id: str,
    current_version: int,
    *,
    limit: int = 50,
) -> tuple[List[RCAVersionRead], int]:
    total_res = await db.execute(
        select(func.count(RCAVersion.id)).where(RCAVersion.rca_id == rca_id)
    )
    total = int(total_res.scalar() or 0)
    if total == 0:
        return [], 0

    res = await db.execute(
        select(RCAVersion)
        .options(
            selectinload(RCAVersion.author),
            selectinload(RCAVersion.submitted_by),
            selectinload(RCAVersion.reviewed_by),
        )
        .execution_options(populate_existing=True)
        .where(RCAVersion.rca_id == rca_id)
        .order_by(desc(RCAVersion.version_number))
        .limit(limit)
    )
    rows = res.scalars().all()
    return [_format_rca_version(v, current_version) for v in rows], total


async def _format_rca_record(
    db: AsyncSession,
    r: RCARecord,
    current_user: User,
    *,
    ticket_number: Optional[str] = None,
    include_audit_events: bool = False,
    include_versions: bool = False,
    version_count_override: Optional[int] = None,
) -> RCARecordRead:
    ticket = getattr(r, "ticket", None)
    project = getattr(ticket, "project", None) if ticket else None
    author = getattr(r, "author", None)
    submitted_by = getattr(r, "submitted_by", None)
    reviewed_by = getattr(r, "reviewed_by", None)
    approved_by = getattr(r, "approved_by", None)

    perms = await _compute_rca_permissions(db, r, current_user)
    audit_events = (
        await _load_rca_audit_events(db, r.id, r.organization_id)
        if include_audit_events
        else []
    )

    current_ver = int(getattr(r, "current_version", 0) or 0)
    versions: List[RCAVersionRead] = []
    version_count = int(version_count_override or 0)
    if include_versions:
        versions, version_count = await _load_rca_versions(db, r.id, current_ver)
    elif version_count_override is None:
        version_count = current_ver

    return RCARecordRead(
        id=r.id,
        ticket_id=r.ticket_id,
        ticket_number=ticket_number or (ticket.ticket_number if ticket else None),
        ticket_title=ticket.title if ticket else None,
        ticket_severity=ticket.severity if ticket else None,
        ticket_status=ticket.status if ticket else None,
        project_id=project.id if project else (ticket.project_id if ticket else None),
        project_name=project.name if project else None,
        project_key=project.key if project else None,
        title=r.title,
        incident_date=r.incident_date,
        severity=(r.severity or "critical").lower(),
        five_whys=_parse_json_list(r.five_whys),
        root_cause=r.root_cause,
        immediate_mitigation=r.immediate_mitigation,
        preventative_actions=_parse_json_list(r.preventative_actions),
        impact_summary=r.impact_summary,
        timeline=r.timeline,
        status=(r.status or "draft").lower(),
        current_version=current_ver,
        version_count=version_count,
        author_id=r.author_id,
        author_name=_user_display_name(author),
        author_email=author.email if author else None,
        submitted_by_id=r.submitted_by_id,
        submitted_by_name=_user_display_name(submitted_by),
        submitted_at=r.submitted_at,
        reviewed_by_id=r.reviewed_by_id,
        reviewed_by_name=_user_display_name(reviewed_by),
        reviewed_at=r.reviewed_at,
        review_feedback=r.review_feedback,
        approved_by_id=r.approved_by_id,
        approved_by_name=_user_display_name(approved_by),
        approved_by_email=approved_by.email if approved_by else None,
        approved_at=r.approved_at,
        created_at=r.created_at,
        updated_at=r.updated_at,
        can_edit=perms["can_edit"],
        can_submit=perms["can_submit"],
        can_approve=perms["can_approve"],
        can_return_to_draft=perms["can_return_to_draft"],
        can_close=perms["can_close"],
        audit_events=audit_events,
        versions=versions,
    )


async def _fetch_authorized_rca_or_404(
    db: AsyncSession,
    rca_id: str,
    current_user: User,
    *,
    for_update: bool = False,
) -> RCARecord:
    stmt = (
        select(RCARecord)
        .options(
            selectinload(RCARecord.ticket).selectinload(Ticket.project),
            selectinload(RCARecord.author),
            selectinload(RCARecord.submitted_by),
            selectinload(RCARecord.reviewed_by),
            selectinload(RCARecord.approved_by),
        )
        .execution_options(populate_existing=True)
        .where(
            and_(
                RCARecord.id == rca_id,
                RCARecord.organization_id == current_user.organization_id,
            )
        )
    )
    if for_update and db.bind is not None and db.bind.dialect.name != "sqlite":
        stmt = stmt.with_for_update(of=RCARecord)

    res = await db.execute(stmt)
    record = res.scalars().first()
    if (
        not record
        or not record.ticket
        or not await is_project_accessible(db, record.ticket.project, current_user, allow_org_admin=False)
    ):
        raise HTTPException(status_code=404, detail="RCA record not found")
    return record


async def _create_submitted_version_snapshot(
    db: AsyncSession,
    rca: RCARecord,
    submitted_by_id: str,
    now: datetime,
) -> RCAVersion:
    max_ver_res = await db.execute(
        select(func.coalesce(func.max(RCAVersion.version_number), 0)).where(
            RCAVersion.rca_id == rca.id
        )
    )
    max_db_version = int(max_ver_res.scalar() or 0)
    next_version = max(int(rca.current_version or 0), max_db_version) + 1

    version_row = RCAVersion(
        rca_id=rca.id,
        organization_id=rca.organization_id,
        version_number=next_version,
        title=rca.title,
        severity=(rca.severity or "critical").lower(),
        incident_date=rca.incident_date,
        impact_summary=rca.impact_summary,
        five_whys=rca.five_whys or "[]",
        root_cause=rca.root_cause,
        immediate_mitigation=rca.immediate_mitigation,
        preventative_actions=rca.preventative_actions or "[]",
        timeline=rca.timeline,
        author_id=rca.author_id,
        submitted_by_id=submitted_by_id,
        submitted_at=now,
        review_status="under_review",
        reviewed_by_id=None,
        reviewed_at=None,
        review_feedback=None,
        created_at=now,
    )
    db.add(version_row)
    rca.current_version = next_version
    rca.submitted_by_id = submitted_by_id
    rca.submitted_at = now
    rca.reviewed_by_id = None
    rca.reviewed_at = None
    rca.review_feedback = None
    return version_row


def _build_rca_list_query(
    current_user: User,
    *,
    search: Optional[str] = None,
    status_filter: Optional[str] = None,
    severity: Optional[str] = None,
    project_id: Optional[str] = None,
    ticket_id: Optional[str] = None,
):
    query = (
        select(RCARecord)
        .options(
            selectinload(RCARecord.ticket).selectinload(Ticket.project),
            selectinload(RCARecord.author),
            selectinload(RCARecord.submitted_by),
            selectinload(RCARecord.reviewed_by),
            selectinload(RCARecord.approved_by),
        )
        .join(RCARecord.ticket)
        .join(Ticket.project)
        .where(
            RCARecord.organization_id == current_user.organization_id,
            *accessible_project_filter(current_user, allow_org_admin=False),
        )
    )

    if project_id and project_id.strip().lower() not in ("", "all"):
        query = query.where(Ticket.project_id == project_id.strip())

    if ticket_id and ticket_id.strip():
        query = query.where(RCARecord.ticket_id == ticket_id.strip())

    if severity and severity.strip().lower() not in ("", "all"):
        query = query.where(func.lower(RCARecord.severity) == severity.strip().lower())

    if status_filter and status_filter.strip().lower() not in ("", "all"):
        query = query.where(func.lower(RCARecord.status) == status_filter.strip().lower())

    if search and search.strip():
        term = f"%{search.strip()}%"
        query = query.where(
            or_(
                RCARecord.title.ilike(term),
                RCARecord.root_cause.ilike(term),
                RCARecord.immediate_mitigation.ilike(term),
                RCARecord.impact_summary.ilike(term),
                RCARecord.timeline.ilike(term),
                Ticket.ticket_number.ilike(term),
                Ticket.title.ilike(term),
                Project.name.ilike(term),
                Project.key.ilike(term),
            )
        )

    return query.order_by(desc(RCARecord.updated_at), desc(RCARecord.created_at))


async def _load_version_counts_map(db: AsyncSession, rca_ids: List[str]) -> Dict[str, int]:
    if not rca_ids:
        return {}
    res = await db.execute(
        select(RCAVersion.rca_id, func.count(RCAVersion.id))
        .where(RCAVersion.rca_id.in_(rca_ids))
        .group_by(RCAVersion.rca_id)
    )
    return {rid: int(cnt) for rid, cnt in res.all()}


# ---------------------------------------------------------------------------
# Organization-wide RCA Incident Records
# ---------------------------------------------------------------------------

@router.get("", response_model=List[RCARecordRead], summary="List all RCA records")
@router.get("/", response_model=List[RCARecordRead], include_in_schema=False)
async def list_rca_records(
    search: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None, alias="status"),
    severity: Optional[str] = Query(None),
    project_id: Optional[str] = Query(None),
    ticket_id: Optional[str] = Query(None),
    skip: int = Query(0, ge=0),
    limit: int = Query(200, ge=1, le=500),
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """List Root Cause Analysis documents within accessible projects of user's organization."""
    query = _build_rca_list_query(
        current_user,
        search=search,
        status_filter=status_filter,
        severity=severity,
        project_id=project_id,
        ticket_id=ticket_id,
    ).offset(skip).limit(limit)
    res = await db.execute(query)
    records = res.scalars().all()
    counts = await _load_version_counts_map(db, [r.id for r in records])
    return [
        await _format_rca_record(
            db, r, current_user, version_count_override=counts.get(r.id, 0)
        )
        for r in records
    ]


@router.get("/paged", response_model=RCAPagedResponse, summary="Paginated RCA records with summary counts")
async def list_rca_records_paged(
    search: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None, alias="status"),
    severity: Optional[str] = Query(None),
    project_id: Optional[str] = Query(None),
    ticket_id: Optional[str] = Query(None),
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Return paginated authorized RCA records alongside real authorized status summary counts."""
    base_scope_query = (
        select(RCARecord.status)
        .join(RCARecord.ticket)
        .join(Ticket.project)
        .where(
            RCARecord.organization_id == current_user.organization_id,
            *accessible_project_filter(current_user, allow_org_admin=False),
        )
    )
    scope_res = await db.execute(base_scope_query)
    all_statuses = [(s or "draft").strip().lower() for s in scope_res.scalars().all()]
    summary = RCASummaryCounts(
        total=len(all_statuses),
        draft=sum(1 for s in all_statuses if s == "draft"),
        under_review=sum(1 for s in all_statuses if s == "under_review"),
        approved=sum(1 for s in all_statuses if s == "approved"),
        closed=sum(1 for s in all_statuses if s == "closed"),
    )

    filtered_query = _build_rca_list_query(
        current_user,
        search=search,
        status_filter=status_filter,
        severity=severity,
        project_id=project_id,
        ticket_id=ticket_id,
    )
    filtered_res = await db.execute(filtered_query)
    all_matching = filtered_res.scalars().all()
    total = len(all_matching)
    total_pages = max(1, math.ceil(total / page_size)) if total > 0 else 1
    safe_page = min(page, total_pages)
    start_idx = (safe_page - 1) * page_size
    page_records = all_matching[start_idx : start_idx + page_size]

    counts = await _load_version_counts_map(db, [r.id for r in page_records])
    items = [
        await _format_rca_record(
            db, r, current_user, version_count_override=counts.get(r.id, 0)
        )
        for r in page_records
    ]
    return RCAPagedResponse(
        items=items,
        total=total,
        page=safe_page,
        page_size=page_size,
        total_pages=total_pages,
        summary=summary,
    )


@router.get("/eligible-tickets", response_model=List[RCATicketOption], summary="List authorized tickets eligible for new RCA")
async def list_eligible_tickets_for_rca(
    project_id: Optional[str] = Query(None),
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Return authorized tickets in writable projects that do not yet have a formal RCARecord."""
    existing_rca_subq = select(RCARecord.id).where(
        RCARecord.ticket_id == Ticket.id,
        RCARecord.organization_id == current_user.organization_id,
    )
    query = (
        select(Ticket)
        .options(selectinload(Ticket.project))
        .join(Ticket.project)
        .where(
            *accessible_project_filter(current_user, allow_org_admin=False),
            ~exists(existing_rca_subq),
        )
        .order_by(desc(Ticket.created_at))
    )
    if project_id and project_id.strip().lower() not in ("", "all"):
        query = query.where(Ticket.project_id == project_id.strip())

    res = await db.execute(query)
    tickets = res.scalars().all()

    options: List[RCATicketOption] = []
    for t in tickets:
        if not t.project:
            continue
        if await is_effective_project_viewer(db, t.project, current_user):
            continue
        options.append(
            RCATicketOption(
                id=t.id,
                ticket_number=t.ticket_number,
                title=t.title,
                severity=t.severity,
                status=t.status,
                project_id=t.project_id,
                project_name=t.project.name,
                project_key=t.project.key,
                created_at=t.created_at,
                rca_trigger=t.rca_trigger,
                rca_mitigation=t.rca_mitigation,
                rca_action_items=t.rca_action_items,
            )
        )
    return options


# ---------------------------------------------------------------------------
# Ticket-specific RCA Endpoints (Screen Compatibility)
# ---------------------------------------------------------------------------

@router.get("/ticket/{ticket_id}", response_model=RCAResponse)
async def get_ticket_rca(
    ticket_id: str,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Retrieve Root Cause Analysis summary for a specific authorized ticket."""
    res = await db.execute(
        select(Ticket)
        .options(selectinload(Ticket.project))
        .where(Ticket.id == ticket_id)
    )
    ticket = res.scalars().first()
    if not ticket or not await is_project_accessible(db, ticket.project, current_user):
        raise HTTPException(status_code=404, detail="Ticket not found")

    return RCAResponse(
        ticket_id=ticket.id,
        ticket_number=ticket.ticket_number,
        title=ticket.title,
        rca_trigger=ticket.rca_trigger,
        rca_mitigation=ticket.rca_mitigation,
        rca_action_items=ticket.rca_action_items,
        updated_at=ticket.updated_at,
    )


@router.post("/ticket/{ticket_id}", response_model=RCAResponse, status_code=status.HTTP_200_OK)
async def submit_ticket_rca(
    ticket_id: str,
    payload: RCARequest,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Update quick RCA summary fields on a ticket when not locked by an approved/closed formal RCA."""
    res = await db.execute(
        select(Ticket)
        .options(selectinload(Ticket.project))
        .where(Ticket.id == ticket_id)
    )
    ticket = res.scalars().first()
    if not ticket or not await is_project_accessible(db, ticket.project, current_user):
        raise HTTPException(status_code=404, detail="Ticket not found")
    await ensure_project_write_access(db, ticket.project, current_user, action_label="submit or update RCA")
    ensure_ticket_acknowledged_for_mutation(ticket, current_user, action_label="update ticket RCA")

    existing_rca_res = await db.execute(
        select(RCARecord).where(
            RCARecord.ticket_id == ticket.id,
            RCARecord.organization_id == current_user.organization_id,
        )
    )
    existing_rca = existing_rca_res.scalars().first()
    if existing_rca and (existing_rca.status or "").strip().lower() in ("approved", "closed"):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Cannot overwrite RCA summary when the formal RCA record is already approved or closed.",
        )

    ticket.rca_trigger = payload.rca_trigger.strip()
    ticket.rca_mitigation = payload.rca_mitigation.strip()
    if payload.rca_action_items is not None:
        ticket.rca_action_items = payload.rca_action_items.strip() or None
    ticket.updated_at = datetime.now(timezone.utc)

    await db.commit()
    await db.refresh(ticket)
    await broadcast_project_ws(
        db,
        ticket.project,
        current_user.organization_id,
        payload={"event": "rca_updated", "ticket_id": ticket.id},
    )

    return RCAResponse(
        ticket_id=ticket.id,
        ticket_number=ticket.ticket_number,
        title=ticket.title,
        rca_trigger=ticket.rca_trigger,
        rca_mitigation=ticket.rca_mitigation,
        rca_action_items=ticket.rca_action_items,
        updated_at=ticket.updated_at,
    )


# ---------------------------------------------------------------------------
# Formal RCA Record Lifecycle & Version History Endpoints
# ---------------------------------------------------------------------------

@router.get("/{rca_id}/versions", response_model=RCAVersionListResponse, summary="List paginated RCA version history")
async def list_rca_versions(
    rca_id: str,
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=50),
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Return read-only paginated submitted versions for an authorized RCA record."""
    rca = await _fetch_authorized_rca_or_404(db, rca_id, current_user)
    total_res = await db.execute(
        select(func.count(RCAVersion.id)).where(RCAVersion.rca_id == rca.id)
    )
    total = int(total_res.scalar() or 0)
    total_pages = max(1, math.ceil(total / page_size)) if total > 0 else 1
    safe_page = min(page, total_pages)
    offset = (safe_page - 1) * page_size

    current_ver = int(getattr(rca, "current_version", 0) or 0)
    items: List[RCAVersionRead] = []
    if total > 0:
        res = await db.execute(
            select(RCAVersion)
            .options(
                selectinload(RCAVersion.author),
                selectinload(RCAVersion.submitted_by),
                selectinload(RCAVersion.reviewed_by),
            )
            .where(RCAVersion.rca_id == rca.id)
            .order_by(desc(RCAVersion.version_number))
            .offset(offset)
            .limit(page_size)
        )
        items = [_format_rca_version(v, current_ver) for v in res.scalars().all()]

    return RCAVersionListResponse(
        items=items,
        total=total,
        page=safe_page,
        page_size=page_size,
        total_pages=total_pages,
        current_version=current_ver,
        has_history=total > 0,
    )


@router.get("/{rca_id}/versions/{version_number}", response_model=RCAVersionRead, summary="Get read-only RCA version snapshot")
async def get_rca_version(
    rca_id: str,
    version_number: int,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Retrieve a single immutable historical RCA version snapshot."""
    rca = await _fetch_authorized_rca_or_404(db, rca_id, current_user)
    res = await db.execute(
        select(RCAVersion)
        .options(
            selectinload(RCAVersion.author),
            selectinload(RCAVersion.submitted_by),
            selectinload(RCAVersion.reviewed_by),
        )
        .where(
            RCAVersion.rca_id == rca.id,
            RCAVersion.organization_id == current_user.organization_id,
            RCAVersion.version_number == version_number,
        )
    )
    version = res.scalars().first()
    if not version:
        raise HTTPException(status_code=404, detail="RCA version not found")
    return _format_rca_version(version, int(getattr(rca, "current_version", 0) or 0))


@router.get("/{rca_id}", response_model=RCARecordRead, summary="Get single RCA record by ID")
async def get_rca_record(
    rca_id: str,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Get a single authorized RCA record with version history, review metadata, and audit trail."""
    record = await _fetch_authorized_rca_or_404(db, rca_id, current_user)
    return await _format_rca_record(
        db, record, current_user, include_audit_events=True, include_versions=True
    )


@router.post("", response_model=RCARecordRead, status_code=status.HTTP_201_CREATED, summary="Create formal RCA record")
@router.post("/", response_model=RCARecordRead, status_code=status.HTTP_201_CREATED, include_in_schema=False)
async def create_rca_record(
    payload: RCARecordCreate,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Create a formal RCA record linked to an existing authorized ticket."""
    t_res = await db.execute(
        select(Ticket)
        .options(selectinload(Ticket.project))
        .where(Ticket.id == payload.ticket_id)
    )
    ticket = t_res.scalars().first()
    if not ticket or not await is_project_accessible(db, ticket.project, current_user):
        raise HTTPException(status_code=404, detail="Referenced ticket not found in your organization")
    await ensure_project_write_access(db, ticket.project, current_user, action_label="create RCA records")
    ensure_ticket_acknowledged_for_mutation(ticket, current_user, action_label="create an RCA record")

    existing_rca = await db.execute(select(RCARecord).where(RCARecord.ticket_id == payload.ticket_id))
    if existing_rca.scalars().first():
        raise HTTPException(status_code=400, detail="An RCA record already exists for this ticket")

    title = _validate_required_text(payload.title, "RCA title")
    root_cause = _validate_required_text(payload.root_cause, "Root cause")
    immediate_mitigation = _validate_required_text(payload.immediate_mitigation, "Immediate mitigation")
    severity = _validate_severity(payload.severity)
    five_whys = _clean_str_list(payload.five_whys)
    preventative_actions = _clean_str_list(payload.preventative_actions)
    impact_summary = payload.impact_summary.strip() if payload.impact_summary and payload.impact_summary.strip() else None
    timeline = payload.timeline.strip() if payload.timeline and payload.timeline.strip() else None

    target_status = "draft"
    if payload.submit_for_review:
        _validate_submission_completeness(
            title=title,
            root_cause=root_cause,
            immediate_mitigation=immediate_mitigation,
            five_whys=five_whys,
            preventative_actions=preventative_actions,
        )
        target_status = "under_review"

    now = datetime.now(timezone.utc)
    rca = RCARecord(
        ticket_id=payload.ticket_id,
        organization_id=current_user.organization_id,
        author_id=current_user.id,
        title=title,
        incident_date=payload.incident_date or ticket.created_at or now,
        severity=severity,
        five_whys=json.dumps(five_whys),
        root_cause=root_cause,
        immediate_mitigation=immediate_mitigation,
        preventative_actions=json.dumps(preventative_actions),
        impact_summary=impact_summary,
        timeline=timeline,
        status=target_status,
        current_version=0,
        created_at=now,
        updated_at=now,
    )
    db.add(rca)
    try:
        await db.flush()
    except IntegrityError as exc:
        await db.rollback()
        if is_unique_constraint_violation(
            exc,
            constraint_names=("rca_records_ticket_id_key", "ix_rca_records_ticket_id"),
            column_tokens=("rca_records.ticket_id", "ticket_id"),
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="An RCA record already exists for this ticket",
            )
        raise

    created_version_num = 0
    if target_status == "under_review":
        v_row = await _create_submitted_version_snapshot(db, rca, current_user.id, now)
        created_version_num = v_row.version_number

    _sync_ticket_rca_summary(ticket, rca, preventative_actions, now)

    audit_action = "rca_submitted" if target_status == "under_review" else "rca_created"
    db.add(
        AuditLog(
            organization_id=current_user.organization_id,
            actor_id=current_user.id,
            action=audit_action,
            details=json.dumps(
                {
                    "rca_id": rca.id,
                    "ticket_id": ticket.id,
                    "ticket_number": ticket.ticket_number,
                    "title": rca.title,
                    "severity": rca.severity,
                    "status": target_status,
                    "version_number": created_version_num,
                }
            ),
            created_at=now,
        )
    )

    ws_notif_events = []
    rca_create_email_recs = []
    rca_create_body = ""
    if target_status == "under_review":
        reviewer_ids = await _get_rca_reviewer_ids(db, ticket.project, current_user.organization_id)
        eligible_recipients = await _filter_rca_notification_recipients(
            db, ticket.project, reviewer_ids, current_user.id, "rca_submitted"
        )
        if eligible_recipients:
            actor_name = _user_display_name(current_user) or "A team member"
            rca_create_body = f"{actor_name} submitted RCA v{created_version_num} for {ticket.ticket_number}: {rca.title}"
            ws_notif_events = create_in_app_notifications(
                db,
                organization_id=current_user.organization_id,
                recipient_ids=eligible_recipients,
                notif_type="rca_submitted",
                title="RCA Submitted for Review",
                body=rca_create_body,
                actor_id=current_user.id,
                target_id=rca.id,
                target_type="rca",
                target_route=f"/workspace/rca/{rca.id}",
            )
            rca_create_email_recs = await resolve_authorized_email_recipients(
                db,
                organization_id=current_user.organization_id,
                recipient_ids=eligible_recipients,
                event_key="rca_submitted",
                notif_type="rca_submitted",
                project=ticket.project,
                exclude_user_id=current_user.id,
            )

    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        if is_unique_constraint_violation(
            exc,
            constraint_names=("rca_records_ticket_id_key", "ix_rca_records_ticket_id"),
            column_tokens=("rca_records.ticket_id", "ticket_id"),
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="An RCA record already exists for this ticket",
            )
        raise

    if ws_notif_events:
        await broadcast_notification_events(ws_notif_events)
    if rca_create_email_recs:
        await dispatch_generic_notification_emails(
            rca_create_email_recs,
            subject=f"[RCA Submitted] {ticket.ticket_number}: {rca.title}",
            heading="RCA Submitted for Review",
            summary_text=rca_create_body,
            target_route=f"/workspace/rca/{rca.id}",
            action_label="Review RCA",
            details=[("Ticket", ticket.ticket_number), ("RCA", rca.title)],
            badge_text="RCA Review",
            badge_tone="primary",
            event_tag="rca_submitted",
        )

    created = await _fetch_authorized_rca_or_404(db, rca.id, current_user)
    await broadcast_project_ws(
        db,
        ticket.project,
        current_user.organization_id,
        payload={"event": "rca_updated", "ticket_id": payload.ticket_id, "rca_id": rca.id},
    )
    return await _format_rca_record(
        db, created, current_user, include_audit_events=True, include_versions=True
    )


@router.patch("/{rca_id}", response_model=RCARecordRead, summary="Update draft RCA record")
async def update_rca_record(
    rca_id: str,
    payload: RCARecordUpdate,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Update a draft RCA record without creating a submitted version. Under-review, approved, and closed records cannot be edited."""
    rca = await _fetch_authorized_rca_or_404(db, rca_id, current_user, for_update=True)
    await ensure_project_write_access(db, rca.ticket.project, current_user, action_label="update RCA records")
    ensure_ticket_acknowledged_for_mutation(rca.ticket, current_user, action_label="update RCA records")

    is_leader = await has_project_role_or_org_role(
        db,
        rca.ticket.project,
        current_user,
        allowed_org_roles=APPROVER_ORG_ROLES,
        allowed_project_roles=APPROVER_PROJECT_ROLES,
    )
    if rca.author_id != current_user.id and not is_leader:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only the RCA author or authorized leadership may edit this RCA draft.",
        )

    current_status = (rca.status or "draft").strip().lower()
    if current_status in ("approved", "closed"):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "rca_immutable",
                "message": "Approved or closed RCA records cannot be modified.",
            },
        )
    if current_status == "under_review":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "rca_under_review",
                "message": "This RCA is currently under review. Return it to draft before making edits.",
            },
        )

    update_data = payload.model_dump(exclude_unset=True)
    if "title" in update_data:
        rca.title = _validate_required_text(update_data["title"], "RCA title")
    if "root_cause" in update_data:
        rca.root_cause = _validate_required_text(update_data["root_cause"], "Root cause")
    if "immediate_mitigation" in update_data:
        rca.immediate_mitigation = _validate_required_text(update_data["immediate_mitigation"], "Immediate mitigation")
    if "severity" in update_data:
        rca.severity = _validate_severity(update_data["severity"])
    if "incident_date" in update_data and update_data["incident_date"] is not None:
        rca.incident_date = update_data["incident_date"]
    if "impact_summary" in update_data:
        raw_imp = update_data["impact_summary"]
        rca.impact_summary = raw_imp.strip() if raw_imp and raw_imp.strip() else None
    if "timeline" in update_data:
        raw_tl = update_data["timeline"]
        rca.timeline = raw_tl.strip() if raw_tl and raw_tl.strip() else None

    preventative = _parse_json_list(rca.preventative_actions)
    if "five_whys" in update_data:
        five_whys = _clean_str_list(update_data["five_whys"])
        rca.five_whys = json.dumps(five_whys)
    if "preventative_actions" in update_data:
        preventative = _clean_str_list(update_data["preventative_actions"])
        rca.preventative_actions = json.dumps(preventative)

    now = datetime.now(timezone.utc)
    rca.updated_at = now
    _sync_ticket_rca_summary(rca.ticket, rca, preventative, now)

    db.add(
        AuditLog(
            organization_id=current_user.organization_id,
            actor_id=current_user.id,
            action="rca_updated",
            details=json.dumps(
                {
                    "rca_id": rca.id,
                    "ticket_id": rca.ticket_id,
                    "ticket_number": rca.ticket.ticket_number,
                    "title": rca.title,
                    "status": rca.status,
                }
            ),
            created_at=now,
        )
    )

    await db.commit()
    refreshed = await _fetch_authorized_rca_or_404(db, rca.id, current_user)
    await broadcast_project_ws(
        db,
        refreshed.ticket.project,
        current_user.organization_id,
        payload={"event": "rca_updated", "ticket_id": refreshed.ticket_id, "rca_id": refreshed.id},
    )
    return await _format_rca_record(
        db, refreshed, current_user, include_audit_events=True, include_versions=True
    )


@router.post("/{rca_id}/submit", response_model=RCARecordRead, summary="Submit draft RCA for review")
async def submit_rca_record(
    rca_id: str,
    payload: Optional[RCAVersionActionRequest] = None,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Transition a complete draft RCA to under_review, creating an immutable sequential RCAVersion snapshot."""
    rca = await _fetch_authorized_rca_or_404(db, rca_id, current_user, for_update=True)
    await ensure_project_write_access(db, rca.ticket.project, current_user, action_label="submit RCA records")
    ensure_ticket_acknowledged_for_mutation(rca.ticket, current_user, action_label="submit RCA records")

    is_leader = await has_project_role_or_org_role(
        db,
        rca.ticket.project,
        current_user,
        allowed_org_roles=APPROVER_ORG_ROLES,
        allowed_project_roles=APPROVER_PROJECT_ROLES,
    )
    if rca.author_id != current_user.id and not is_leader:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only the RCA author or authorized leadership may submit this RCA for review.",
        )

    current_status = (rca.status or "draft").strip().lower()
    if current_status != "draft":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Cannot submit RCA from '{current_status}' status. Only draft RCAs can be submitted.",
        )

    expected_ver = int(rca.current_version or 0)
    if payload and payload.expected_version is not None and payload.expected_version != expected_ver:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "stale_version",
                "message": "RCA version has changed since you loaded it. Refresh and retry.",
            },
        )

    five_whys = _parse_json_list(rca.five_whys)
    preventative = _parse_json_list(rca.preventative_actions)
    _validate_submission_completeness(
        title=rca.title,
        root_cause=rca.root_cause,
        immediate_mitigation=rca.immediate_mitigation,
        five_whys=five_whys,
        preventative_actions=preventative,
    )

    now = datetime.now(timezone.utc)
    try:
        max_ver_res = await db.execute(
            select(func.coalesce(func.max(RCAVersion.version_number), 0)).where(
                RCAVersion.rca_id == rca.id
            )
        )
        max_db_version = int(max_ver_res.scalar() or 0)
        next_version = max(expected_ver, max_db_version) + 1

        res_upd = await db.execute(
            update(RCARecord)
            .where(
                RCARecord.id == rca.id,
                RCARecord.status == current_status,
                RCARecord.current_version == expected_ver,
            )
            .values(
                status="under_review",
                current_version=next_version,
                submitted_by_id=current_user.id,
                submitted_at=now,
                reviewed_by_id=None,
                reviewed_at=None,
                review_feedback=None,
                updated_at=now,
            )
        )
        if res_upd.rowcount == 0:
            await db.rollback()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={
                    "code": "concurrency_conflict",
                    "message": "Concurrent RCA submission detected. Please refresh and try again.",
                },
            )

        v_row = RCAVersion(
            rca_id=rca.id,
            organization_id=rca.organization_id,
            version_number=next_version,
            title=rca.title,
            severity=(rca.severity or "critical").lower(),
            incident_date=rca.incident_date,
            impact_summary=rca.impact_summary,
            five_whys=rca.five_whys or "[]",
            root_cause=rca.root_cause,
            immediate_mitigation=rca.immediate_mitigation,
            preventative_actions=rca.preventative_actions or "[]",
            timeline=rca.timeline,
            author_id=rca.author_id,
            submitted_by_id=current_user.id,
            submitted_at=now,
            review_status="under_review",
            reviewed_by_id=None,
            reviewed_at=None,
            review_feedback=None,
            created_at=now,
        )
        db.add(v_row)
        rca.status = "under_review"
        rca.current_version = next_version
        rca.submitted_by_id = current_user.id
        rca.submitted_at = now
        rca.reviewed_by_id = None
        rca.reviewed_at = None
        rca.review_feedback = None
    except IntegrityError as exc:
        await db.rollback()
        if is_unique_constraint_violation(
            exc,
            constraint_names=("uq_rca_versions_rca_version",),
            column_tokens=("rca_versions.rca_id", "version_number"),
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={
                    "code": "concurrent_submission",
                    "message": "Concurrent RCA submission detected. Please refresh and try again.",
                },
            )
        raise

    db.add(
        AuditLog(
            organization_id=current_user.organization_id,
            actor_id=current_user.id,
            action="rca_submitted",
            details=json.dumps(
                {
                    "rca_id": rca.id,
                    "ticket_id": rca.ticket_id,
                    "ticket_number": rca.ticket.ticket_number,
                    "title": rca.title,
                    "old_status": current_status,
                    "new_status": "under_review",
                    "version_number": v_row.version_number,
                }
            ),
            created_at=now,
        )
    )

    reviewer_ids = await _get_rca_reviewer_ids(db, rca.ticket.project, current_user.organization_id)
    eligible_recipients = await _filter_rca_notification_recipients(
        db, rca.ticket.project, reviewer_ids, current_user.id, "rca_submitted"
    )
    ws_notif_events = []
    rca_sub_email_recs = []
    rca_sub_body = ""
    if eligible_recipients:
        actor_name = _user_display_name(current_user) or "A team member"
        rca_sub_body = f"{actor_name} submitted RCA v{v_row.version_number} for {rca.ticket.ticket_number}: {rca.title}"
        ws_notif_events = create_in_app_notifications(
            db,
            organization_id=current_user.organization_id,
            recipient_ids=eligible_recipients,
            notif_type="rca_submitted",
            title="RCA Submitted for Review",
            body=rca_sub_body,
            actor_id=current_user.id,
            target_id=rca.id,
            target_type="rca",
            target_route=f"/workspace/rca/{rca.id}",
        )
        rca_sub_email_recs = await resolve_authorized_email_recipients(
            db,
            organization_id=current_user.organization_id,
            recipient_ids=eligible_recipients,
            event_key="rca_submitted",
            notif_type="rca_submitted",
            project=rca.ticket.project,
            exclude_user_id=current_user.id,
        )

    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        if is_unique_constraint_violation(
            exc,
            constraint_names=("uq_rca_versions_rca_version",),
            column_tokens=("rca_versions.rca_id", "version_number"),
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={
                    "code": "concurrent_submission",
                    "message": "Concurrent RCA submission detected. Please refresh and try again.",
                },
            )
        raise

    if ws_notif_events:
        await broadcast_notification_events(ws_notif_events)
    if rca_sub_email_recs:
        await dispatch_generic_notification_emails(
            rca_sub_email_recs,
            subject=f"[RCA Submitted] {rca.ticket.ticket_number}: {rca.title}",
            heading="RCA Submitted for Review",
            summary_text=rca_sub_body,
            target_route=f"/workspace/rca/{rca.id}",
            action_label="Review RCA",
            details=[("Ticket", rca.ticket.ticket_number), ("RCA", rca.title)],
            badge_text="RCA Review",
            badge_tone="primary",
            event_tag="rca_submitted",
        )

    refreshed = await _fetch_authorized_rca_or_404(db, rca.id, current_user)
    await broadcast_project_ws(
        db,
        refreshed.ticket.project,
        current_user.organization_id,
        payload={"event": "rca_updated", "ticket_id": refreshed.ticket_id, "rca_id": refreshed.id},
    )
    return await _format_rca_record(
        db, refreshed, current_user, include_audit_events=True, include_versions=True
    )


@router.post("/{rca_id}/return-to-draft", response_model=RCARecordRead, summary="Request corrections and return RCA to draft")
async def return_rca_to_draft(
    rca_id: str,
    payload: Optional[RCAReturnRequest] = None,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """
    Request changes on an under-review RCA with mandatory reviewer feedback,
    recording `changes_requested` on the current submitted version and unlocking draft editing.
    Approved/closed records cannot be reverted.
    """
    rca = await _fetch_authorized_rca_or_404(db, rca_id, current_user, for_update=True)
    await ensure_project_write_access(db, rca.ticket.project, current_user, action_label="return RCA to draft")
    ensure_ticket_acknowledged_for_mutation(rca.ticket, current_user, action_label="return RCA to draft")

    if not await has_project_role_or_org_role(
        db,
        rca.ticket.project,
        current_user,
        allowed_org_roles=APPROVER_ORG_ROLES,
        allowed_project_roles=APPROVER_PROJECT_ROLES,
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only authorized organization or project leadership may return an RCA for corrections.",
        )

    current_status = (rca.status or "draft").strip().lower()
    if current_status in ("approved", "closed"):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Approved or closed RCA records cannot be reverted to draft.",
        )
    if current_status != "under_review":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Only under-review RCA records can be returned to draft.",
        )

    expected_ver = int(rca.current_version or 0)
    if payload and payload.expected_version is not None and payload.expected_version != expected_ver:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "stale_version",
                "message": "RCA version has changed since you loaded it. Refresh and retry.",
            },
        )

    reason = payload.reason.strip() if payload and payload.reason else ""
    if len(reason) < MIN_RETURN_FEEDBACK_LEN:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Meaningful reviewer feedback (at least {MIN_RETURN_FEEDBACK_LEN} characters) is required when returning an RCA to draft.",
        )

    now = datetime.now(timezone.utc)
    res_upd = await db.execute(
        update(RCARecord)
        .where(
            RCARecord.id == rca.id,
            RCARecord.status == current_status,
            RCARecord.current_version == expected_ver,
        )
        .values(
            status="draft",
            reviewed_by_id=current_user.id,
            reviewed_at=now,
            review_feedback=reason,
            updated_at=now,
        )
    )
    if res_upd.rowcount == 0:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "concurrency_conflict",
                "message": "RCA state changed concurrently. Refresh and retry.",
            },
        )

    if expected_ver > 0:
        await db.execute(
            update(RCAVersion)
            .where(
                RCAVersion.rca_id == rca.id,
                RCAVersion.version_number == expected_ver,
                RCAVersion.review_status == "under_review",
            )
            .values(
                review_status="changes_requested",
                reviewed_by_id=current_user.id,
                reviewed_at=now,
                review_feedback=reason,
            )
        )

    db.add(
        AuditLog(
            organization_id=current_user.organization_id,
            actor_id=current_user.id,
            action="rca_returned_to_draft",
            details=json.dumps(
                {
                    "rca_id": rca.id,
                    "ticket_id": rca.ticket_id,
                    "ticket_number": rca.ticket.ticket_number,
                    "title": rca.title,
                    "old_status": current_status,
                    "new_status": "draft",
                    "version_number": expected_ver,
                    "reason": reason,
                }
            ),
            created_at=now,
        )
    )

    candidate_ids = [rca.author_id, rca.submitted_by_id, rca.ticket.assignee_id]
    eligible_recipients = await _filter_rca_notification_recipients(
        db, rca.ticket.project, candidate_ids, current_user.id, "rca_returned"
    )
    ws_notif_events = []
    rca_ret_email_recs = []
    rca_ret_body = ""
    if eligible_recipients:
        actor_name = _user_display_name(current_user) or "A reviewer"
        ver_label = f" v{expected_ver}" if expected_ver > 0 else ""
        rca_ret_body = f"{actor_name} requested changes on RCA{ver_label} for {rca.ticket.ticket_number}: {reason}"
        ws_notif_events = create_in_app_notifications(
            db,
            organization_id=current_user.organization_id,
            recipient_ids=eligible_recipients,
            notif_type="rca_returned",
            title="RCA Changes Requested",
            body=rca_ret_body,
            actor_id=current_user.id,
            target_id=rca.id,
            target_type="rca",
            target_route=f"/workspace/rca/{rca.id}",
        )
        rca_ret_email_recs = await resolve_authorized_email_recipients(
            db,
            organization_id=current_user.organization_id,
            recipient_ids=eligible_recipients,
            event_key="rca_returned",
            notif_type="rca_returned",
            project=rca.ticket.project,
            exclude_user_id=current_user.id,
        )

    await db.commit()
    if ws_notif_events:
        await broadcast_notification_events(ws_notif_events)
    if rca_ret_email_recs:
        await dispatch_generic_notification_emails(
            rca_ret_email_recs,
            subject=f"[RCA Changes Requested] {rca.ticket.ticket_number}: {rca.title}",
            heading="RCA Changes Requested",
            summary_text=rca_ret_body,
            target_route=f"/workspace/rca/{rca.id}",
            action_label="Revise RCA",
            details=[("Ticket", rca.ticket.ticket_number), ("RCA", rca.title)],
            badge_text="Changes Requested",
            badge_tone="warning",
            event_tag="rca_returned",
        )

    refreshed = await _fetch_authorized_rca_or_404(db, rca.id, current_user)
    await broadcast_project_ws(
        db,
        refreshed.ticket.project,
        current_user.organization_id,
        payload={"event": "rca_updated", "ticket_id": refreshed.ticket_id, "rca_id": refreshed.id},
    )
    return await _format_rca_record(
        db, refreshed, current_user, include_audit_events=True, include_versions=True
    )


@router.post("/{rca_id}/approve", response_model=RCARecordRead, summary="Approve RCA record")
async def approve_rca_record(
    rca_id: str,
    payload: Optional[RCAApproveRequest] = None,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Sign off and approve an under-review RCA version (Requires Lead, Manager, Admin, or Owner; never Viewers)."""
    rca = await _fetch_authorized_rca_or_404(db, rca_id, current_user, for_update=True)
    ensure_ticket_acknowledged_for_mutation(rca.ticket, current_user, action_label="approve RCA records")

    if not await has_project_role_or_org_role(
        db,
        rca.ticket.project,
        current_user,
        allowed_org_roles=APPROVER_ORG_ROLES,
        allowed_project_roles=APPROVER_PROJECT_ROLES,
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only authorized organization or project leadership may approve RCA records.",
        )

    current_status = (rca.status or "draft").strip().lower()
    if current_status == "approved":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="RCA record is already approved.",
        )
    if current_status == "closed":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Closed RCA records cannot be re-approved.",
        )
    if current_status != "under_review":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="RCA record must be submitted for review before approval.",
        )

    expected_ver = int(rca.current_version or 0)
    if payload and payload.expected_version is not None and payload.expected_version != expected_ver:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "stale_version",
                "message": "Cannot approve stale RCA version. Please review the latest submitted version.",
            },
        )

    feedback = payload.feedback.strip() if payload and payload.feedback and payload.feedback.strip() else None
    now = datetime.now(timezone.utc)

    res_upd = await db.execute(
        update(RCARecord)
        .where(
            RCARecord.id == rca.id,
            RCARecord.status == current_status,
            RCARecord.current_version == expected_ver,
        )
        .values(
            status="approved",
            approved_by_id=current_user.id,
            approved_at=now,
            reviewed_by_id=current_user.id,
            reviewed_at=now,
            review_feedback=feedback,
            updated_at=now,
        )
    )
    if res_upd.rowcount == 0:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "concurrency_conflict",
                "message": "RCA state changed concurrently. Refresh and retry.",
            },
        )

    if expected_ver > 0:
        ver_upd = await db.execute(
            update(RCAVersion)
            .where(
                RCAVersion.rca_id == rca.id,
                RCAVersion.version_number == expected_ver,
                RCAVersion.review_status == "under_review",
            )
            .values(
                review_status="approved",
                reviewed_by_id=current_user.id,
                reviewed_at=now,
                review_feedback=feedback,
            )
        )
        if ver_upd.rowcount == 0:
            await db.rollback()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={
                    "code": "stale_version",
                    "message": "Submitted RCA version is no longer pending review.",
                },
            )

    db.add(
        AuditLog(
            organization_id=current_user.organization_id,
            actor_id=current_user.id,
            action="rca_approved",
            details=json.dumps(
                {
                    "rca_id": rca.id,
                    "ticket_id": rca.ticket_id,
                    "ticket_number": rca.ticket.ticket_number,
                    "title": rca.title,
                    "approved_by_id": current_user.id,
                    "old_status": current_status,
                    "new_status": "approved",
                    "version_number": expected_ver,
                    "reason": feedback,
                }
            ),
            created_at=now,
        )
    )

    candidate_ids = [rca.author_id, rca.submitted_by_id, rca.ticket.reporter_id, rca.ticket.assignee_id]
    eligible_recipients = await _filter_rca_notification_recipients(
        db, rca.ticket.project, candidate_ids, current_user.id, "rca_approved"
    )
    ws_notif_events = []
    rca_app_email_recs = []
    rca_app_body = ""
    if eligible_recipients:
        actor_name = _user_display_name(current_user) or "A reviewer"
        ver_label = f" v{expected_ver}" if expected_ver > 0 else ""
        rca_app_body = f"{actor_name} approved RCA{ver_label} for {rca.ticket.ticket_number}: {rca.title}"
        ws_notif_events = create_in_app_notifications(
            db,
            organization_id=current_user.organization_id,
            recipient_ids=eligible_recipients,
            notif_type="rca_approved",
            title="RCA Approved",
            body=rca_app_body,
            actor_id=current_user.id,
            target_id=rca.id,
            target_type="rca",
            target_route=f"/workspace/rca/{rca.id}",
        )
        rca_app_email_recs = await resolve_authorized_email_recipients(
            db,
            organization_id=current_user.organization_id,
            recipient_ids=eligible_recipients,
            event_key="rca_approved",
            notif_type="rca_approved",
            project=rca.ticket.project,
            exclude_user_id=current_user.id,
        )

    await db.commit()
    if ws_notif_events:
        await broadcast_notification_events(ws_notif_events)
    if rca_app_email_recs:
        await dispatch_generic_notification_emails(
            rca_app_email_recs,
            subject=f"[RCA Approved] {rca.ticket.ticket_number}: {rca.title}",
            heading="RCA Approved",
            summary_text=rca_app_body,
            target_route=f"/workspace/rca/{rca.id}",
            action_label="View RCA",
            details=[("Ticket", rca.ticket.ticket_number), ("RCA", rca.title)],
            badge_text="Approved",
            badge_tone="success",
            event_tag="rca_approved",
        )

    refreshed = await _fetch_authorized_rca_or_404(db, rca.id, current_user)
    await broadcast_project_ws(
        db,
        refreshed.ticket.project,
        current_user.organization_id,
        payload={"event": "rca_updated", "ticket_id": refreshed.ticket_id, "rca_id": refreshed.id},
    )
    return await _format_rca_record(
        db, refreshed, current_user, include_audit_events=True, include_versions=True
    )


@router.post("/{rca_id}/close", response_model=RCARecordRead, summary="Close approved RCA record")
async def close_rca_record(
    rca_id: str,
    payload: Optional[RCAVersionActionRequest] = None,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Archive/close an approved RCA record while preserving its approved version (Requires Lead, Manager, Admin, or Owner; never Viewers)."""
    rca = await _fetch_authorized_rca_or_404(db, rca_id, current_user, for_update=True)
    ensure_ticket_acknowledged_for_mutation(rca.ticket, current_user, action_label="close RCA records")

    if not await has_project_role_or_org_role(
        db,
        rca.ticket.project,
        current_user,
        allowed_org_roles=APPROVER_ORG_ROLES,
        allowed_project_roles=APPROVER_PROJECT_ROLES,
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only authorized organization or project leadership may close RCA records.",
        )

    current_status = (rca.status or "draft").strip().lower()
    if current_status == "closed":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="RCA record is already closed.",
        )
    if current_status != "approved":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Only approved RCA records can be closed.",
        )

    expected_ver = int(rca.current_version or 0)
    if payload and payload.expected_version is not None and payload.expected_version != expected_ver:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "stale_version",
                "message": "RCA version has changed since you loaded it. Refresh and retry.",
            },
        )

    now = datetime.now(timezone.utc)
    res_upd = await db.execute(
        update(RCARecord)
        .where(
            RCARecord.id == rca.id,
            RCARecord.status == current_status,
            RCARecord.current_version == expected_ver,
        )
        .values(status="closed", updated_at=now)
    )
    if res_upd.rowcount == 0:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "concurrency_conflict",
                "message": "RCA state changed concurrently. Refresh and retry.",
            },
        )

    db.add(
        AuditLog(
            organization_id=current_user.organization_id,
            actor_id=current_user.id,
            action="rca_closed",
            details=json.dumps(
                {
                    "rca_id": rca.id,
                    "ticket_id": rca.ticket_id,
                    "ticket_number": rca.ticket.ticket_number,
                    "title": rca.title,
                    "old_status": current_status,
                    "new_status": "closed",
                    "version_number": expected_ver,
                }
            ),
            created_at=now,
        )
    )

    candidate_ids = [rca.author_id, rca.submitted_by_id, rca.ticket.reporter_id, rca.ticket.assignee_id]
    eligible_recipients = await _filter_rca_notification_recipients(
        db, rca.ticket.project, candidate_ids, current_user.id, "rca_closed"
    )
    ws_notif_events = []
    rca_cls_email_recs = []
    rca_cls_body = ""
    if eligible_recipients:
        actor_name = _user_display_name(current_user) or "A reviewer"
        rca_cls_body = f"{actor_name} closed RCA for {rca.ticket.ticket_number}: {rca.title}"
        ws_notif_events = create_in_app_notifications(
            db,
            organization_id=current_user.organization_id,
            recipient_ids=eligible_recipients,
            notif_type="rca_closed",
            title="RCA Closed",
            body=rca_cls_body,
            actor_id=current_user.id,
            target_id=rca.id,
            target_type="rca",
            target_route=f"/workspace/rca/{rca.id}",
        )
        rca_cls_email_recs = await resolve_authorized_email_recipients(
            db,
            organization_id=current_user.organization_id,
            recipient_ids=eligible_recipients,
            event_key="rca_closed",
            notif_type="rca_closed",
            project=rca.ticket.project,
            exclude_user_id=current_user.id,
        )

    await db.commit()
    if ws_notif_events:
        await broadcast_notification_events(ws_notif_events)
    if rca_cls_email_recs:
        await dispatch_generic_notification_emails(
            rca_cls_email_recs,
            subject=f"[RCA Closed] {rca.ticket.ticket_number}: {rca.title}",
            heading="RCA Closed",
            summary_text=rca_cls_body,
            target_route=f"/workspace/rca/{rca.id}",
            action_label="View RCA",
            details=[("Ticket", rca.ticket.ticket_number), ("RCA", rca.title)],
            badge_text="Closed",
            badge_tone="neutral",
            event_tag="rca_closed",
        )

    refreshed = await _fetch_authorized_rca_or_404(db, rca.id, current_user)
    await broadcast_project_ws(
        db,
        refreshed.ticket.project,
        current_user.organization_id,
        payload={"event": "rca_updated", "ticket_id": refreshed.ticket_id, "rca_id": refreshed.id},
    )
    return await _format_rca_record(
        db, refreshed, current_user, include_audit_events=True, include_versions=True
    )
