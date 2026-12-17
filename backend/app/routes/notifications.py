"""
Notifications router — Enterprise Database Driven Implementation.
Replaces in-memory stores with persistent SQLAlchemy queries against the Notification model,
strictly scoped to current user and tenant organization.
"""
from __future__ import annotations

import asyncio
import json
import re
from datetime import datetime, timezone
from typing import Dict, List, Optional, Sequence, Set, Tuple
from urllib.parse import parse_qs, urlparse
from uuid import uuid4

from fastapi import APIRouter, Depends, HTTPException, Query, WebSocket, WebSocketDisconnect, status
from pydantic import BaseModel
from sqlalchemy import select, func, desc, update, or_
from sqlalchemy.orm import selectinload
from sqlalchemy.orm.attributes import set_committed_value
from sqlalchemy.ext.asyncio import AsyncSession

from backend.app.database import get_db
from backend.app.dependencies import get_current_active_user
from backend.app.models import Notification, User, Membership, Ticket, Project, Task, Discussion, RCARecord
from backend.app.core.websockets import ws_manager, authenticate_ws, revalidate_ws_membership, open_ws_db_session, ws_no_db
from backend.app.services.membership_auth import get_loaded_memberships_sync
from backend.app.services.project_auth import get_accessible_project_ids, has_org_wide_project_access

router = APIRouter()

INBOX_NOTIFICATION_TYPES = (
    "ticket_assigned",
    "task_assigned",
    "ticket_accepted",
    "ticket_declined",
    "ticket_ack_overdue",
    "mention",
    "comment",
    "discussion_reply",
    "discussion_mention",
    "rca_submitted",
    "rca_approved",
    "rca_returned",
    "rca_closed",
)


def create_in_app_notifications(
    db: AsyncSession,
    *,
    organization_id: str,
    recipient_ids: Sequence[Optional[str]],
    notif_type: str,
    title: str,
    body: str,
    actor_id: Optional[str] = None,
    target_id: Optional[str] = None,
    target_type: Optional[str] = "ticket",
    target_route: Optional[str] = None,
    exclude_actor: bool = True,
) -> List[Tuple[str, dict]]:
    """
    Create persistent in-app Notification rows and return (user_id, ws_payload) tuples
    for live WebSocket delivery after the caller commits.
    """
    now = datetime.now(timezone.utc)
    clean_type = (notif_type or "system").strip().lower()
    seen = set()
    ws_events: List[Tuple[str, dict]] = []

    for uid in recipient_ids:
        if not uid or uid in seen:
            continue
        if exclude_actor and actor_id and uid == actor_id:
            continue
        seen.add(uid)
        notif_id = str(uuid4())
        notif = Notification(
            id=notif_id,
            user_id=uid,
            organization_id=organization_id,
            type=clean_type,
            title=title,
            body=body,
            actor_id=actor_id,
            target_id=target_id,
            target_type=target_type,
            target_route=target_route,
            created_at=now,
        )
        db.add(notif)
        ws_events.append((
            uid,
            {
                "event": "new_notification",
                "notification": {
                    "id": notif_id,
                    "type": clean_type,
                    "title": title,
                    "body": body,
                    "is_read": False,
                    "created_at": now.isoformat(),
                    "target_id": target_id,
                    "target_type": target_type,
                    "target_route": target_route,
                },
            },
        ))

    return ws_events


async def broadcast_notification_events(ws_events: Sequence[Tuple[str, dict]]) -> None:
    """Broadcast prepared notification payloads over active per-user WebSocket connections."""
    for uid, payload in ws_events:
        try:
            await ws_manager.broadcast_to_user(uid, payload)
        except Exception:
            pass


def _get_user_org_id(user: User) -> Optional[str]:
    """Safely resolve user's tenant organization ID with active membership fallback."""
    memberships = get_loaded_memberships_sync(user)
    if memberships:
        active = [m for m in memberships if (getattr(m, "status", "active") or "").lower() == "active"]
        if user.organization_id and any(m.organization_id == user.organization_id for m in active):
            return user.organization_id
        if active:
            return active[0].organization_id
        return None
    return user.organization_id


_ROUTE_TICKET_RE = re.compile(r"/tickets/([^/?#]+)")
_ROUTE_TASK_RE = re.compile(r"/tasks/([^/?#]+)")
_ROUTE_DISC_RE = re.compile(r"/discussions/([^/?#]+)")
_ROUTE_PROJECT_RE = re.compile(r"/projects/([^/?#]+)")
_ROUTE_RCA_RE = re.compile(r"/rca/([^/?#]+)")
_TICKET_NUM_RE = re.compile(r"\b(TKT-\d+)\b", re.IGNORECASE)
_TASK_NUM_RE = re.compile(r"\b(TSK-\d+)\b", re.IGNORECASE)


def _extract_notification_entity_refs(n: Notification) -> Tuple[Set[str], Set[str], Set[str], Set[str], Set[str]]:
    """Extract referenced ticket, task, discussion, project, and RCA identifiers from a notification."""
    ticket_refs: Set[str] = set()
    task_refs: Set[str] = set()
    disc_refs: Set[str] = set()
    project_refs: Set[str] = set()
    rca_refs: Set[str] = set()

    ttype = (n.target_type or "").strip().lower()
    tid = (n.target_id or "").strip()
    if tid:
        if ttype == "ticket" or tid.upper().startswith("TKT-"):
            ticket_refs.add(tid)
        elif ttype == "task" or tid.upper().startswith("TSK-"):
            task_refs.add(tid)
        elif ttype == "discussion":
            disc_refs.add(tid)
        elif ttype == "project":
            project_refs.add(tid)
        elif ttype == "rca":
            rca_refs.add(tid)

    route = (n.target_route or "").strip()
    if route:
        parsed = urlparse(route)
        path = parsed.path or route
        qs = parse_qs(parsed.query)
        for qk, bucket in (
            ("ticket_id", ticket_refs),
            ("ticket", ticket_refs),
            ("task_id", task_refs),
            ("task", task_refs),
            ("discussion_id", disc_refs),
            ("discussion", disc_refs),
            ("project_id", project_refs),
            ("project", project_refs),
            ("rca_id", rca_refs),
            ("rca", rca_refs),
        ):
            for val in qs.get(qk, []):
                if val and val.strip():
                    bucket.add(val.strip())

        for m in _ROUTE_TICKET_RE.finditer(path):
            ticket_refs.add(m.group(1))
        for m in _ROUTE_TASK_RE.finditer(path):
            task_refs.add(m.group(1))
        for m in _ROUTE_DISC_RE.finditer(path):
            disc_refs.add(m.group(1))
        for m in _ROUTE_PROJECT_RE.finditer(path):
            project_refs.add(m.group(1))
        for m in _ROUTE_RCA_RE.finditer(path):
            rca_refs.add(m.group(1))

    text_blob = f"{n.title or ''} {n.body or ''}"
    for m in _TICKET_NUM_RE.finditer(text_blob):
        ticket_refs.add(m.group(1).upper())
    for m in _TASK_NUM_RE.finditer(text_blob):
        task_refs.add(m.group(1).upper())

    return ticket_refs, task_refs, disc_refs, project_refs, rca_refs


async def _filter_accessible_notifications(
    db: AsyncSession,
    current_user: User,
    notifications: Sequence[Notification],
    user_org_id: Optional[str],
    accessible_project_ids: Optional[Set[str]] = None,
) -> Tuple[List[Notification], Set[str]]:
    """
    Exclude any notification whose referenced project, ticket, task, discussion, or RCA
    belongs to a restricted (or foreign-org) project the user cannot access.
    """
    if not notifications or not user_org_id:
        return [], accessible_project_ids if accessible_project_ids is not None else set()

    all_ticket_refs: Set[str] = set()
    all_task_refs: Set[str] = set()
    all_disc_refs: Set[str] = set()
    all_project_refs: Set[str] = set()
    all_rca_refs: Set[str] = set()
    per_notif_refs: Dict[str, Tuple[Set[str], Set[str], Set[str], Set[str], Set[str]]] = {}

    for n in notifications:
        refs = _extract_notification_entity_refs(n)
        per_notif_refs[n.id] = refs
        all_ticket_refs.update(refs[0])
        all_task_refs.update(refs[1])
        all_disc_refs.update(refs[2])
        all_project_refs.update(refs[3])
        all_rca_refs.update(refs[4])

    has_any_refs = bool(
        all_ticket_refs or all_task_refs or all_disc_refs or all_project_refs or all_rca_refs
    )
    if not has_any_refs:
        return list(notifications), (accessible_project_ids if accessible_project_ids is not None else set())

    owner_wide = has_org_wide_project_access(current_user, user_org_id)
    if accessible_project_ids is None and not owner_wide:
        accessible_project_ids = set(
            await get_accessible_project_ids(db, current_user, organization_id=user_org_id)
        )
    elif accessible_project_ids is None:
        accessible_project_ids = set()

    ticket_project_map: Dict[str, Tuple[str, str]] = {}
    if all_ticket_refs:
        t_res = await db.execute(
            select(Ticket.id, Ticket.ticket_number, Ticket.project_id, Project.organization_id)
            .join(Project, Ticket.project_id == Project.id)
            .where(or_(Ticket.id.in_(all_ticket_refs), Ticket.ticket_number.in_(all_ticket_refs)))
        )
        for tid, tnum, pid, porg in t_res.all():
            if tid:
                ticket_project_map[tid] = (pid, porg)
            if tnum:
                ticket_project_map[tnum] = (pid, porg)
                ticket_project_map[tnum.upper()] = (pid, porg)

    task_project_map: Dict[str, Tuple[Optional[str], str]] = {}
    if all_task_refs:
        tk_res = await db.execute(
            select(Task.id, Task.task_number, Task.project_id, Task.organization_id)
            .where(or_(Task.id.in_(all_task_refs), Task.task_number.in_(all_task_refs)))
        )
        for tkid, tknum, pid, torg in tk_res.all():
            if tkid:
                task_project_map[tkid] = (pid, torg)
            if tknum:
                task_project_map[tknum] = (pid, torg)
                task_project_map[tknum.upper()] = (pid, torg)

    disc_project_map: Dict[str, Tuple[str, str]] = {}
    if all_disc_refs:
        d_res = await db.execute(
            select(Discussion.id, Discussion.project_id, Project.organization_id)
            .join(Project, Discussion.project_id == Project.id)
            .where(Discussion.id.in_(all_disc_refs))
        )
        for did, pid, porg in d_res.all():
            if did:
                disc_project_map[did] = (pid, porg)

    project_org_map: Dict[str, str] = {}
    if all_project_refs:
        p_res = await db.execute(
            select(Project.id, Project.organization_id).where(Project.id.in_(all_project_refs))
        )
        for pid, porg in p_res.all():
            project_org_map[pid] = porg

    rca_project_map: Dict[str, Tuple[str, str]] = {}
    if all_rca_refs:
        r_res = await db.execute(
            select(RCARecord.id, Ticket.project_id, Project.organization_id)
            .join(Ticket, RCARecord.ticket_id == Ticket.id)
            .join(Project, Ticket.project_id == Project.id)
            .where(RCARecord.id.in_(all_rca_refs))
        )
        for rid, pid, porg in r_res.all():
            if rid:
                rca_project_map[rid] = (pid, porg)

    visible: List[Notification] = []
    for n in notifications:
        t_refs, tk_refs, d_refs, p_refs, r_refs = per_notif_refs[n.id]
        blocked = False

        for ref in t_refs:
            info = ticket_project_map.get(ref)
            if info:
                pid, porg = info
                if porg != user_org_id or (not owner_wide and pid not in accessible_project_ids):
                    blocked = True
                    break
        if blocked:
            continue

        for ref in tk_refs:
            info = task_project_map.get(ref)
            if info:
                pid, torg = info
                if torg != user_org_id or (not owner_wide and pid is not None and pid not in accessible_project_ids):
                    blocked = True
                    break
        if blocked:
            continue

        for ref in d_refs:
            info = disc_project_map.get(ref)
            if info:
                pid, porg = info
                if porg != user_org_id or (not owner_wide and pid not in accessible_project_ids):
                    blocked = True
                    break
        if blocked:
            continue

        for ref in p_refs:
            porg = project_org_map.get(ref)
            if porg is not None:
                if porg != user_org_id or (not owner_wide and ref not in accessible_project_ids):
                    blocked = True
                    break
        if blocked:
            continue

        for ref in r_refs:
            info = rca_project_map.get(ref)
            if info:
                pid, porg = info
                if porg != user_org_id or (not owner_wide and pid not in accessible_project_ids):
                    blocked = True
                    break
        if blocked:
            continue

        visible.append(n)

    return visible, accessible_project_ids


# ---------------------------------------------------------------------------
# Schemas
# ---------------------------------------------------------------------------

class NotificationActor(BaseModel):
    id: str
    name: str
    avatar_url: Optional[str] = None


class NotificationItem(BaseModel):
    id: str
    type: str                       # ticket_assigned | sla_breach | comment | mention | system
    title: str
    body: str
    is_read: bool = False
    created_at: str                 # ISO-8601
    actor: Optional[NotificationActor] = None
    target_id: Optional[str] = None
    target_type: Optional[str] = None
    target_label: Optional[str] = None
    target_route: Optional[str] = None


class NotificationListResponse(BaseModel):
    items: List[NotificationItem]
    total: int
    unread_count: int
    page: int
    page_size: int


class UnreadCountResponse(BaseModel):
    unread_count: int
    sla_breach_count: int = 0
    inbox_count: int = 0


class InboxCountResponse(BaseModel):
    inbox_count: int


class MarkReadRequest(BaseModel):
    notification_id: str


class BulkMarkReadResponse(BaseModel):
    marked_count: int


def _format_notification_item(
    n: Notification,
    user_name_map: Optional[dict] = None,
    ticket_map: Optional[dict] = None,
    task_map: Optional[dict] = None,
    discussion_map: Optional[dict] = None,
) -> NotificationItem:
    actor = None
    if n.actor:
        actor = NotificationActor(
            id=n.actor.id,
            name=n.actor.full_name or n.actor.email,
            avatar_url=n.actor.avatar_url,
        )
    user_name_map = user_name_map or {}
    ticket_map = ticket_map or {}
    task_map = task_map or {}
    discussion_map = discussion_map or {}

    target_label = None
    if n.target_type == "user" or (n.target_id and n.target_id.startswith("usr_")):
        if n.target_id in user_name_map:
            target_label = f"User: {user_name_map[n.target_id]}"
        else:
            target_label = "User: Team Member"
    elif n.target_type == "ticket" and n.target_id:
        if n.target_id.startswith("TKT-"):
            target_label = n.target_id
        else:
            target_label = ticket_map.get(n.target_id, "Ticket")
    elif n.target_type == "task" and n.target_id:
        target_label = task_map.get(n.target_id, "Task")
    elif n.target_type == "discussion" and n.target_id:
        target_label = discussion_map.get(n.target_id, "Discussion")
    elif n.target_type == "join_request":
        target_label = "Join Request"
    elif n.target_id and not n.target_id.startswith("usr_"):
        target_label = n.target_id

    return NotificationItem(
        id=n.id,
        type=n.type,
        title=n.title,
        body=n.body,
        is_read=n.is_read,
        created_at=n.created_at.isoformat() if n.created_at else datetime.now(timezone.utc).isoformat(),
        actor=actor,
        target_id=n.target_id,
        target_type=n.target_type,
        target_label=target_label,
        target_route=n.target_route,
    )


# ---------------------------------------------------------------------------
# REST Endpoints
# ---------------------------------------------------------------------------

@router.get("", response_model=NotificationListResponse, summary="List notifications")
@router.get("/", response_model=NotificationListResponse, include_in_schema=False)
async def list_notifications(
    page: int = Query(1, ge=1),
    page_size: int = Query(20, ge=1, le=100),
    unread_only: bool = Query(False),
    inbox_only: bool = Query(False),
    type: Optional[str] = Query(None),
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Return paginated notifications strictly scoped to the authenticated user within their organization."""
    user_org_id = _get_user_org_id(current_user)
    if not user_org_id:
        return NotificationListResponse(items=[], total=0, unread_count=0, page=page, page_size=page_size)

    base_filter = [
        Notification.user_id == current_user.id,
        Notification.organization_id == user_org_id,
    ]
    if inbox_only:
        base_filter.append(Notification.type.in_(INBOX_NOTIFICATION_TYPES))
    if type and type.lower() != "all":
        base_filter.append(Notification.type == type.lower())

    accessible_project_ids = set(
        await get_accessible_project_ids(db, current_user, organization_id=user_org_id)
    )
    inaccessible_stmt = select(Project.id).where(Project.organization_id == user_org_id)
    if accessible_project_ids:
        inaccessible_stmt = inaccessible_stmt.where(~Project.id.in_(accessible_project_ids))
    has_excluded_projects = bool((await db.execute(inaccessible_stmt.limit(1))).first())

    if not has_excluded_projects:
        unread_count = (
            await db.execute(
                select(func.count(Notification.id)).where(*base_filter, Notification.is_read.is_(False))
            )
        ).scalar_one() or 0
        list_filter = [*base_filter, Notification.is_read.is_(False)] if unread_only else base_filter
        total = (
            unread_count
            if unread_only
            else ((await db.execute(select(func.count(Notification.id)).where(*list_filter))).scalar_one() or 0)
        )
        page_res = await db.execute(
            select(Notification)
            .options(selectinload(Notification.actor))
            .where(*list_filter)
            .order_by(desc(Notification.created_at))
            .offset((page - 1) * page_size)
            .limit(page_size)
        )
        notifications = page_res.scalars().all()
    else:
        all_res = await db.execute(
            select(Notification)
            .where(*base_filter)
            .order_by(desc(Notification.created_at))
        )
        all_stream_notifs = all_res.scalars().all()
        accessible_stream_notifs, accessible_project_ids = await _filter_accessible_notifications(
            db,
            current_user,
            all_stream_notifs,
            user_org_id,
            accessible_project_ids=accessible_project_ids,
        )

        unread_count = sum(1 for n in accessible_stream_notifs if not n.is_read)
        filtered_notifs = (
            [n for n in accessible_stream_notifs if not n.is_read]
            if unread_only
            else accessible_stream_notifs
        )
        total = len(filtered_notifs)
        start_idx = (page - 1) * page_size
        notifications = filtered_notifs[start_idx : start_idx + page_size]

        actor_ids = {n.actor_id for n in notifications if n.actor_id}
        if actor_ids:
            actors_res = await db.execute(select(User).where(User.id.in_(actor_ids)))
            actors_by_id = {u.id: u for u in actors_res.scalars().all()}
            for n in notifications:
                set_committed_value(n, "actor", actors_by_id.get(n.actor_id) if n.actor_id else None)
        else:
            for n in notifications:
                set_committed_value(n, "actor", None)

    user_ids = {
        n.target_id
        for n in notifications
        if n.target_id and (n.target_type == "user" or n.target_id.startswith("usr_"))
    }
    ticket_ids = {
        n.target_id
        for n in notifications
        if n.target_id and n.target_type == "ticket" and not n.target_id.startswith("TKT-")
    }
    task_ids = {
        n.target_id
        for n in notifications
        if n.target_id and n.target_type == "task"
    }
    discussion_ids = {
        n.target_id
        for n in notifications
        if n.target_id and n.target_type == "discussion"
    }

    user_name_map = {}
    if user_ids:
        u_res = await db.execute(
            select(User)
            .join(Membership, Membership.user_id == User.id)
            .where(
                User.id.in_(user_ids),
                Membership.organization_id == user_org_id,
                Membership.status == "active",
            )
        )
        for u in u_res.scalars().all():
            user_name_map[u.id] = u.display_name or u.full_name or u.email

    ticket_map = {}
    if ticket_ids:
        t_res = await db.execute(
            select(Ticket.id, Ticket.ticket_number)
            .join(Project, Ticket.project_id == Project.id)
            .where(
                Ticket.id.in_(ticket_ids),
                Project.organization_id == user_org_id,
                Ticket.project_id.in_(accessible_project_ids),
            )
        )
        for tid, tnum in t_res.all():
            if tnum:
                ticket_map[tid] = tnum

    task_map = {}
    if task_ids:
        tk_res = await db.execute(
            select(Task.id, Task.task_number)
            .where(
                Task.id.in_(task_ids),
                Task.organization_id == user_org_id,
                or_(Task.project_id.is_(None), Task.project_id.in_(accessible_project_ids)),
            )
        )
        for tkid, tknum in tk_res.all():
            if tknum:
                task_map[tkid] = tknum

    discussion_map = {}
    if discussion_ids:
        d_res = await db.execute(
            select(Discussion.id, Discussion.title)
            .join(Project, Discussion.project_id == Project.id)
            .where(
                Discussion.id.in_(discussion_ids),
                Project.organization_id == user_org_id,
                Discussion.project_id.in_(accessible_project_ids),
            )
        )
        for did, dtitle in d_res.all():
            if dtitle:
                discussion_map[did] = dtitle

    items = [_format_notification_item(n, user_name_map, ticket_map, task_map, discussion_map) for n in notifications]

    return NotificationListResponse(
        items=items,
        total=total,
        unread_count=unread_count,
        page=page,
        page_size=page_size,
    )


@router.get("/unread-count", response_model=UnreadCountResponse, summary="Unread notification count")
async def get_unread_count(
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Returns unread notification counts (total, SLA breach, and inbox) for badge display."""
    user_org_id = _get_user_org_id(current_user)
    if not user_org_id:
        return UnreadCountResponse(unread_count=0, sla_breach_count=0, inbox_count=0)

    unread_rows = (
        await db.execute(
            select(
                Notification.id,
                Notification.type,
                Notification.target_type,
                Notification.target_id,
                Notification.target_route,
                Notification.title,
                Notification.body,
            ).where(
                Notification.user_id == current_user.id,
                Notification.organization_id == user_org_id,
                Notification.is_read.is_(False),
            )
        )
    ).all()
    if not unread_rows:
        return UnreadCountResponse(unread_count=0, sla_breach_count=0, inbox_count=0)

    visible_unread, _ = await _filter_accessible_notifications(
        db, current_user, unread_rows, user_org_id
    )
    count = len(visible_unread)
    breach_count = sum(1 for n in visible_unread if (n.type or "").lower() == "sla_breach")
    inbox_count = sum(1 for n in visible_unread if n.type in INBOX_NOTIFICATION_TYPES)

    return UnreadCountResponse(unread_count=count, sla_breach_count=breach_count, inbox_count=inbox_count)


@router.get("/inbox-count", response_model=InboxCountResponse, summary="Inbox badge count")
async def get_inbox_count(
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Returns unread actionable notification count (assigned tickets, mentions, comments) for the user."""
    user_org_id = _get_user_org_id(current_user)
    if not user_org_id:
        return InboxCountResponse(inbox_count=0)

    inbox_rows = (
        await db.execute(
            select(
                Notification.id,
                Notification.type,
                Notification.target_type,
                Notification.target_id,
                Notification.target_route,
                Notification.title,
                Notification.body,
            ).where(
                Notification.user_id == current_user.id,
                Notification.organization_id == user_org_id,
                Notification.is_read.is_(False),
                Notification.type.in_(INBOX_NOTIFICATION_TYPES),
            )
        )
    ).all()
    if not inbox_rows:
        return InboxCountResponse(inbox_count=0)

    visible_inbox, _ = await _filter_accessible_notifications(
        db, current_user, inbox_rows, user_org_id
    )
    return InboxCountResponse(inbox_count=len(visible_inbox))


@router.patch("/{notification_id}/read", summary="Mark a notification as read")
async def mark_notification_read(
    notification_id: str,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Mark a single notification as read."""
    user_org_id = _get_user_org_id(current_user)
    res = await db.execute(
        select(Notification).where(
            Notification.id == notification_id,
            Notification.user_id == current_user.id,
            Notification.organization_id == user_org_id,
        )
    )
    notif = res.scalars().first()
    if not notif:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Notification not found")

    visible_single, accessible_project_ids = await _filter_accessible_notifications(
        db, current_user, [notif], user_org_id
    )
    if not visible_single:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Notification not found")

    notif.is_read = True
    await db.commit()

    unread_res = await db.execute(
        select(Notification).where(
            Notification.user_id == current_user.id,
            Notification.organization_id == user_org_id,
            Notification.is_read.is_(False),
        )
    )
    visible_unread, _ = await _filter_accessible_notifications(
        db,
        current_user,
        unread_res.scalars().all(),
        user_org_id,
        accessible_project_ids=accessible_project_ids,
    )
    new_unread = len(visible_unread)

    await ws_manager.broadcast_to_user(
        current_user.id,
        {
            "event": "notification_read",
            "notification_id": notification_id,
            "user_id": current_user.id,
            "unread_count": new_unread,
        }
    )
    return {"success": True, "notification_id": notification_id, "unread_count": new_unread}


@router.patch("/read-all", response_model=BulkMarkReadResponse, summary="Mark all notifications as read")
async def mark_all_notifications_read(
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Mark every unread notification as read for the authenticated user."""
    user_org_id = _get_user_org_id(current_user)
    unread_res = await db.execute(
        select(Notification).where(
            Notification.user_id == current_user.id,
            Notification.organization_id == user_org_id,
            Notification.is_read.is_(False),
        )
    )
    visible_unread, _ = await _filter_accessible_notifications(
        db, current_user, unread_res.scalars().all(), user_org_id
    )
    visible_ids = [n.id for n in visible_unread]
    count = 0
    if visible_ids:
        stmt = (
            update(Notification)
            .where(Notification.id.in_(visible_ids))
            .values(is_read=True)
        )
        res = await db.execute(stmt)
        await db.commit()
        count = res.rowcount if hasattr(res, "rowcount") and res.rowcount is not None else len(visible_ids)

    await ws_manager.broadcast_to_user(
        current_user.id,
        {
            "event": "all_notifications_read",
            "marked_count": count,
            "user_id": current_user.id,
            "unread_count": 0,
        }
    )
    return BulkMarkReadResponse(marked_count=count)


# ---------------------------------------------------------------------------
# WebSocket endpoint (Authenticated)
# ---------------------------------------------------------------------------

@router.websocket("/ws")
@router.websocket("/ws/{workspace_id}")
async def notifications_ws(
    websocket: WebSocket,
    workspace_id: Optional[str] = None,
    db: Optional[AsyncSession] = Depends(ws_no_db),
):
    """
    Authenticated WebSocket endpoint for real-time notification events.
    Strictly isolated per-user connection; releases DB pool connections while idle.
    """
    async with open_ws_db_session(websocket, db) as auth_db:
        user = await authenticate_ws(websocket, None, auth_db, required_workspace_id=workspace_id)
        if not user:
            return

        user_id = user.id
        user_org_id = _get_user_org_id(user)
        target_ws = workspace_id or user_org_id
        last_active_dt = user.last_active_at

        # Send current unread count on connect (filtered for restricted project visibility)
        unread_res = await auth_db.execute(
            select(Notification).where(
                Notification.user_id == user_id,
                Notification.organization_id == user_org_id,
                Notification.is_read.is_(False),
            )
        )
        visible_unread, _ = await _filter_accessible_notifications(
            auth_db, user, unread_res.scalars().all(), user_org_id
        )
        unread = len(visible_unread)

    await ws_manager.connect(websocket, target_ws, user_id=user_id)
    await websocket.send_text(json.dumps({"event": "init", "unread_count": unread}))

    try:
        while True:
            try:
                raw_data = await asyncio.wait_for(websocket.receive_text(), timeout=45.0)
            except asyncio.TimeoutError:
                if not await revalidate_ws_membership(
                    websocket, user_id, user_org_id, db, min_interval_seconds=45
                ):
                    break
                continue
            if not await revalidate_ws_membership(websocket, user_id, user_org_id, db):
                break
            now = datetime.now(timezone.utc)
            ws_manager.touch_user_activity(user_id, now)

            # Throttle last_active_at update to at most once per minute
            should_update_dt = False
            if not last_active_dt:
                should_update_dt = True
            else:
                last_dt = last_active_dt if last_active_dt.tzinfo else last_active_dt.replace(tzinfo=timezone.utc)
                if (now - last_dt).total_seconds() >= 60:
                    should_update_dt = True

            if should_update_dt:
                async with open_ws_db_session(websocket, db) as write_db:
                    try:
                        await write_db.execute(
                            update(User).where(User.id == user_id).values(last_active_at=now)
                        )
                        await write_db.commit()
                        last_active_dt = now
                    except Exception:
                        await write_db.rollback()

            try:
                msg = json.loads(raw_data)
                ev = (msg.get("event") or msg.get("type") or "").lower()
                if ev in ("heartbeat", "ping"):
                    if not await revalidate_ws_membership(websocket, user_id, user_org_id, db):
                        break
                    await websocket.send_text(json.dumps({"event": "pong", "timestamp": now.isoformat()}))
                elif ev in ("presence", "set_presence"):
                    new_pres = (msg.get("presence") or msg.get("status") or "").lower()
                    if new_pres in ("online", "away", "busy", "offline"):
                        ws_manager.set_user_status(user_id, new_pres)
                        await ws_manager.broadcast(
                            target_ws,
                            "presence_updated",
                            {
                                "user_id": user.id,
                                "presence": new_pres,
                                "last_active_at": user.last_active_at.isoformat() if user.last_active_at else None,
                            }
                        )
            except Exception:
                pass
    except WebSocketDisconnect:
        ws_manager.disconnect(websocket, target_ws, user_id=user.id)
    except Exception:
        ws_manager.disconnect(websocket, target_ws, user_id=user.id)
