"""
SLA Warning, Urgent & Breach Alert Evaluation Service.
Provides:
- Independent evaluation of Response SLA and Resolution SLA milestones
- Atomic database-backed deduplication via `ticket_sla_alert_events`
- Transactional alert event + in-app notification persistence (commit before WS publish)
- Legacy notification compatibility without replaying historical cycle-1 alerts
- Bounded, failure-isolated, round-robin cross-organization evaluation (`run_bounded_sla_evaluation`)
"""
from __future__ import annotations

import json
import logging
import uuid
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Sequence, Set, Tuple

from sqlalchemy import and_, exists, inspect as sa_inspect, or_, select, tuple_
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from backend.app.core.config import settings
from backend.app.models import (
    Membership,
    Notification,
    Project,
    Ticket,
    TicketSLAAlertEvent,
    User,
    WorkspaceSetting,
)
from backend.app.services.membership_auth import normalize_org_role
from backend.app.services.project_auth import (
    get_restricted_project_authorized_user_ids,
    is_restricted_project,
)
from backend.app.services.sla import (
    compute_ticket_sla_details,
    format_duration_compact,
)
from backend.app.services.notification_emails import (
    EmailRecipient,
    dispatch_sla_alert_emails,
    org_allows_email_event,
    user_allows_email_notification,
)

logger = logging.getLogger(__name__)

_LEVEL_RANK = {"warning": 1, "urgent": 2, "breach": 3}


def _parse_json_dict(raw: Any) -> Dict[str, Any]:
    if not raw:
        return {}
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
            return parsed if isinstance(parsed, dict) else {}
        except Exception:
            return {}
    return {}


def _org_allows_in_app_sla_alert(notif_config: Dict[str, Any], event_key: str) -> bool:
    """
    Check WorkspaceSetting.notification_config for org-level in-app SLA alert preference.
    `event_key` is 'sla_approaching' or 'sla_breached'. Defaults to True when unset.
    """
    if not notif_config:
        return True
    if notif_config.get("in_app_toast") is False or notif_config.get("in_app") is False:
        return False
    rule = notif_config.get(event_key)
    if isinstance(rule, dict) and "in_app" in rule:
        return bool(rule["in_app"])
    if isinstance(rule, bool):
        return rule
    return True


def _user_allows_sla_notification(user: User, notif_type: str) -> bool:
    """Respect User.notification_preferences when configured; defaults to True when unset."""
    prefs = _parse_json_dict(getattr(user, "notification_preferences", None))
    if not prefs:
        return True
    if prefs.get("in_app") is False:
        return False
    if notif_type in prefs and prefs.get(notif_type) is False:
        return False
    if notif_type == "sla_warning" and prefs.get("sla_approaching") is False:
        return False
    if notif_type == "sla_breach" and prefs.get("sla_breached") is False:
        return False
    muted = prefs.get("muted_types")
    if isinstance(muted, list) and notif_type in muted:
        return False
    return True


def _latest_sla_cycle_start(ticket: Ticket) -> Optional[datetime]:
    """
    Determine the start timestamp of the current SLA alert cycle for legacy compatibility:
    resets only when the ticket is explicitly reopened or its deadline is changed.
    """
    try:
        if "activities" in sa_inspect(ticket).unloaded:
            activities = []
        else:
            activities = getattr(ticket, "activities", None) or []
    except Exception:
        activities = getattr(ticket, "activities", None) or []

    latest_cycle: Optional[datetime] = None
    for act in activities:
        action = (getattr(act, "action", None) or "").lower()
        ts = getattr(act, "created_at", None)
        if not ts:
            continue
        ts_utc = ts if ts.tzinfo else ts.replace(tzinfo=timezone.utc)
        if action in ("reopened", "deadline_changed"):
            if latest_cycle is None or ts_utc > latest_cycle:
                latest_cycle = ts_utc
    if latest_cycle:
        return latest_cycle
    created = getattr(ticket, "created_at", None)
    if created:
        return created if created.tzinfo else created.replace(tzinfo=timezone.utc)
    return None


async def _resolve_ticket_project(db: AsyncSession, ticket: Ticket) -> Optional[Project]:
    """Safely return ticket's Project (with sla_policy if loaded) without lazy-loading MissingGreenlet."""
    try:
        if "project" not in sa_inspect(ticket).unloaded:
            return getattr(ticket, "project", None)
    except Exception:
        if "project" in getattr(ticket, "__dict__", {}):
            return ticket.__dict__.get("project")
    if not ticket.project_id:
        return None
    res = await db.execute(
        select(Project)
        .options(selectinload(Project.sla_policy))
        .where(Project.id == ticket.project_id)
    )
    return res.scalar_one_or_none()


async def _resolve_org_sla_recipients(
    db: AsyncSession,
    organization_id: str,
    ticket: Ticket,
    *,
    escalate_to_leadership: bool,
    notif_type: str,
    project: Optional[Project] = None,
) -> List[str]:
    """
    Determine authorized recipients for an SLA event:
    - Assignee (if active member of org)
    - Project Lead (if active member of org)
    - On urgent or breach: also Organization Owners and Administrators (if authorized for project)
    Strictly respects restricted project membership boundaries and User.notification_preferences.
    """
    proj = project if project is not None else await _resolve_ticket_project(db, ticket)
    candidate_ids: Set[str] = set()
    if ticket.assignee_id:
        candidate_ids.add(ticket.assignee_id)
    if proj and proj.lead_id:
        candidate_ids.add(proj.lead_id)

    mem_res = await db.execute(
        select(User, Membership.role)
        .join(Membership, Membership.user_id == User.id)
        .where(
            User.is_active.is_(True),
            Membership.organization_id == organization_id,
            Membership.status == "active",
        )
    )
    active_users_by_id: Dict[str, User] = {}
    for user_obj, mem_role in mem_res.all():
        active_users_by_id[user_obj.id] = user_obj
        if escalate_to_leadership and normalize_org_role(mem_role) in ("owner", "admin"):
            candidate_ids.add(user_obj.id)

    # Strictly honor suspended/revoked/pending Membership denials and only fall back
    # to legacy User.organization_id when LEGACY_MEMBERSHIP_FALLBACK_ENABLED is explicitly True.
    if getattr(settings, "LEGACY_MEMBERSHIP_FALLBACK_ENABLED", False):
        non_active_ids = set(
            (
                await db.execute(
                    select(Membership.user_id).where(
                        Membership.organization_id == organization_id,
                        Membership.status != "active",
                    )
                )
            ).scalars().all()
        )
        legacy_res = await db.execute(
            select(User).where(
                User.is_active.is_(True),
                User.organization_id == organization_id,
            )
        )
        for user_obj in legacy_res.scalars().all():
            if user_obj.id not in active_users_by_id and user_obj.id not in non_active_ids:
                active_users_by_id[user_obj.id] = user_obj
                if escalate_to_leadership and normalize_org_role(user_obj.role) in ("owner", "admin"):
                    candidate_ids.add(user_obj.id)

    if proj and is_restricted_project(proj):
        restricted_allowed = set(
            await get_restricted_project_authorized_user_ids(db, proj)
        )
        candidate_ids = candidate_ids & restricted_allowed

    final_recipients: List[str] = []
    for uid in sorted(candidate_ids):
        u_obj = active_users_by_id.get(uid)
        if not u_obj:
            continue
        if not _user_allows_sla_notification(u_obj, notif_type):
            continue
        final_recipients.append(uid)
    return final_recipients


def _parse_existing_notif_key(notif_type: str, title: Optional[str]) -> Tuple[str, str]:
    t = (title or "").lower()
    milestone = "response" if "response" in t else "resolution"
    if notif_type.lower() == "sla_breach" or "breach" in t:
        level = "breach"
    elif "urgent" in t:
        level = "urgent"
    else:
        level = "warning"
    return milestone, level


def _build_milestone_alert_events(
    details: Dict[str, Any],
    *,
    allow_warning: bool,
    allow_breach: bool,
) -> List[Tuple[str, str, str]]:
    """
    Evaluate Response SLA and Resolution SLA independently.
    Emits only the current highest active condition per milestone (breach > urgent > warning)
    so stale lower-level warnings never fire once urgent/breach is reached.
    """
    events: List[Tuple[str, str, str]] = []

    # 1. Response SLA milestone (only while first_response_at is unset and not terminal/paused)
    if not details.get("response_completed") and details.get("response_deadline") is not None:
        resp_status = details.get("response_status")
        if resp_status == "breached" and allow_breach:
            events.append(("response", "breach", "sla_breach"))
        elif resp_status == "approaching_breach" and allow_warning:
            lvl = "urgent" if details.get("response_is_at_risk_urgent") else "warning"
            events.append(("response", lvl, "sla_warning"))

    # 2. Resolution SLA milestone (only when active & unpaused)
    if not details.get("resolution_completed") and not details.get("is_paused"):
        if details.get("is_breached") and allow_breach:
            events.append(("resolution", "breach", "sla_breach"))
        elif details.get("is_approaching_breach") and allow_warning:
            lvl = "urgent" if details.get("is_at_risk_urgent") else "warning"
            events.append(("resolution", lvl, "sla_warning"))

    return events


async def _atomic_claim_alert_event(
    db: AsyncSession,
    *,
    organization_id: str,
    ticket_id: str,
    sla_cycle_version: int,
    milestone: str,
    alert_level: str,
    triggered_at: datetime,
) -> bool:
    """
    Atomically insert a `ticket_sla_alert_events` row for `(ticket_id, sla_cycle_version, milestone, alert_level)`.
    Returns True if THIS caller claimed the event, False if already persisted (including concurrent workers).
    Caller is responsible for transaction commit/rollback boundary.
    """
    event_id = str(uuid.uuid4())
    values = {
        "id": event_id,
        "organization_id": organization_id,
        "ticket_id": ticket_id,
        "sla_cycle_version": sla_cycle_version,
        "milestone": milestone,
        "alert_level": alert_level,
        "triggered_at": triggered_at,
    }

    dialect_name = ""
    try:
        bind = db.get_bind()
        if bind is not None:
            dialect_name = (bind.dialect.name or "").lower()
    except Exception:
        dialect_name = ""

    if dialect_name == "postgresql":
        stmt = (
            pg_insert(TicketSLAAlertEvent)
            .values(**values)
            .on_conflict_do_nothing(
                index_elements=["ticket_id", "sla_cycle_version", "milestone", "alert_level"]
            )
            .returning(TicketSLAAlertEvent.id)
        )
        res = await db.execute(stmt)
        return res.scalar_one_or_none() is not None

    stmt = (
        sqlite_insert(TicketSLAAlertEvent)
        .values(**values)
        .on_conflict_do_nothing(
            index_elements=["ticket_id", "sla_cycle_version", "milestone", "alert_level"]
        )
    )
    res = await db.execute(stmt)
    return (res.rowcount or 0) == 1


async def evaluate_and_dispatch_sla_alerts(
    db: AsyncSession,
    tickets: Sequence[Ticket],
    organization_id: Optional[str],
    *,
    workspace_setting: Optional[WorkspaceSetting] = None,
    now: Optional[datetime] = None,
    notification_hook: Optional[Callable[[AsyncSession, List[str]], None]] = None,
) -> Dict[str, int]:
    """
    Evaluate tickets for Response and Resolution SLA warning/urgent/breach events
    and persist `ticket_sla_alert_events` + in-app `Notification` rows atomically.

    Guarantees:
    - Never emits stale lower-level warnings when a higher-level alert (urgent/breach) exists.
    - Respects existing pre-025 notifications on cycle 1 without replaying historical alerts.
    - Persists alert event AND recipient notifications within the same transaction.
    - Rolls back claimed alert events if notification persistence fails before commit.
    - Publishes WebSocket events strictly AFTER database commit succeeds.
    """
    empty_res = {"warnings_sent": 0, "urgent_sent": 0, "breaches_sent": 0}
    if not tickets or not organization_id:
        return empty_res

    now_utc = now if now else datetime.now(timezone.utc)
    if not now_utc.tzinfo:
        now_utc = now_utc.replace(tzinfo=timezone.utc)

    if workspace_setting is None:
        ws_res = await db.execute(
            select(WorkspaceSetting).where(WorkspaceSetting.organization_id == organization_id)
        )
        workspace_setting = ws_res.scalars().first()

    notif_config = _parse_json_dict(
        getattr(workspace_setting, "notification_config", None) if workspace_setting else None
    )
    allow_warning_in_app = _org_allows_in_app_sla_alert(notif_config, "sla_approaching")
    allow_breach_in_app = _org_allows_in_app_sla_alert(notif_config, "sla_breached")
    allow_warning_email = org_allows_email_event(notif_config, "sla_approaching")
    allow_breach_email = org_allows_email_event(notif_config, "sla_breached")

    allow_warning = allow_warning_in_app or allow_warning_email
    allow_breach = allow_breach_in_app or allow_breach_email
    if not allow_warning and not allow_breach:
        return empty_res

    candidates: List[Tuple[Ticket, Dict[str, Any], str, str, str, int]] = []
    for t in tickets:
        if (t.status or "").lower() in ("resolved", "closed"):
            continue
        details = compute_ticket_sla_details(
            t,
            sla_config=None,
            workspace_setting=workspace_setting,
            now=now_utc,
        )
        cycle_ver = int(getattr(t, "sla_cycle_version", None) or 1)
        for milestone, alert_level, notif_type in _build_milestone_alert_events(
            details,
            allow_warning=allow_warning,
            allow_breach=allow_breach,
        ):
            candidates.append((t, details, milestone, alert_level, notif_type, cycle_ver))

    if not candidates:
        return empty_res

    ticket_ids = list({t.id for t, _, _, _, _, _ in candidates})

    # 1. Load existing `ticket_sla_alert_events` for these tickets (highest emitted rank per (ticket_id, cycle, milestone))
    ev_res = await db.execute(
        select(
            TicketSLAAlertEvent.ticket_id,
            TicketSLAAlertEvent.sla_cycle_version,
            TicketSLAAlertEvent.milestone,
            TicketSLAAlertEvent.alert_level,
        ).where(
            TicketSLAAlertEvent.organization_id == organization_id,
            TicketSLAAlertEvent.ticket_id.in_(ticket_ids),
        )
    )
    emitted_events: Set[Tuple[str, int, str, str]] = set()
    highest_rank_by_ms: Dict[Tuple[str, int, str], int] = {}
    for tid, cver, ms, lvl in ev_res.all():
        emitted_events.add((tid, int(cver), ms, lvl))
        rk = _LEVEL_RANK.get(lvl, 0)
        ms_key = (tid, int(cver), ms)
        if rk > highest_rank_by_ms.get(ms_key, 0):
            highest_rank_by_ms[ms_key] = rk

    # 2. Legacy pre-025 compatibility: inspect existing `notifications` so upgraded cycle-1 tickets do not replay alerts
    legacy_notif_res = await db.execute(
        select(
            Notification.target_id,
            Notification.user_id,
            Notification.type,
            Notification.title,
            Notification.created_at,
        ).where(
            Notification.organization_id == organization_id,
            Notification.target_type == "ticket",
            Notification.target_id.in_(ticket_ids),
            Notification.type.in_(("sla_warning", "sla_breach")),
        )
    )
    legacy_notified_users: Dict[Tuple[str, str, str, str], datetime] = {}
    legacy_highest_rank: Dict[Tuple[str, str], Tuple[int, datetime]] = {}
    for tid, uid, ntype, ntitle, created_at in legacy_notif_res.all():
        if not tid or not uid or not ntype or not created_at:
            continue
        c_utc = created_at if created_at.tzinfo else created_at.replace(tzinfo=timezone.utc)
        ms, lvl = _parse_existing_notif_key(ntype, ntitle)
        u_key = (tid, uid, ms, lvl)
        if u_key not in legacy_notified_users or c_utc > legacy_notified_users[u_key]:
            legacy_notified_users[u_key] = c_utc
        rk = _LEVEL_RANK.get(lvl, 0)
        ms_legacy_key = (tid, ms)
        prev_rk, prev_dt = legacy_highest_rank.get(ms_legacy_key, (0, c_utc))
        if rk > prev_rk or (rk == prev_rk and c_utc > prev_dt):
            legacy_highest_rank[ms_legacy_key] = (rk, c_utc)

    ws_events: List[Tuple[str, dict]] = []
    email_jobs: List[Dict[str, Any]] = []
    claimed_any = False
    warnings_sent = 0
    urgent_sent = 0
    breaches_sent = 0

    # Lazy import avoids circular route initialization when invoked from standalone CLI
    from backend.app.routes.notifications import broadcast_notification_events, create_in_app_notifications

    try:
        async with db.begin_nested():
            for ticket, details, milestone, alert_level, notif_type, cycle_ver in candidates:
                lvl_rank = _LEVEL_RANK.get(alert_level, 0)
                ms_key = (ticket.id, cycle_ver, milestone)

                # Skip if exact event or higher-severity level already emitted for this cycle + milestone
                if (ticket.id, cycle_ver, milestone, alert_level) in emitted_events:
                    continue
                if highest_rank_by_ms.get(ms_key, 0) >= lvl_rank:
                    continue

                cycle_start = _latest_sla_cycle_start(ticket)
                # Suppress stale lower-level alerts if a higher-level legacy notification exists in current cycle
                if cycle_ver == 1:
                    leg_rk, leg_dt = legacy_highest_rank.get((ticket.id, milestone), (0, datetime.min.replace(tzinfo=timezone.utc)))
                    if leg_rk > lvl_rank and (cycle_start is None or leg_dt >= cycle_start):
                        continue

                proj = await _resolve_ticket_project(db, ticket)
                escalate_leadership = alert_level in ("urgent", "breach")
                in_app_allowed_for_level = allow_breach_in_app if alert_level == "breach" else allow_warning_in_app
                email_allowed_for_level = allow_breach_email if alert_level == "breach" else allow_warning_email

                recipients = (
                    await _resolve_org_sla_recipients(
                        db,
                        organization_id,
                        ticket,
                        escalate_to_leadership=escalate_leadership,
                        notif_type=notif_type,
                        project=proj,
                    )
                    if in_app_allowed_for_level
                    else []
                )

                # Exclude recipients who already received this notification in cycle 1 (pre-025 upgrade)
                deduped_recipients: List[str] = []
                for uid in recipients:
                    if cycle_ver == 1:
                        prev_ts = legacy_notified_users.get((ticket.id, uid, milestone, alert_level))
                        if prev_ts is not None and (cycle_start is None or prev_ts >= cycle_start):
                            continue
                    deduped_recipients.append(uid)

                email_recipients: List[EmailRecipient] = []
                if email_allowed_for_level:
                    from backend.app.services.notification_emails import resolve_authorized_email_recipients
                    # Gather authorized leadership/assignee/lead candidate IDs cleanly
                    raw_email_candidates: Set[str] = set()
                    if ticket.assignee_id:
                        raw_email_candidates.add(ticket.assignee_id)
                    if proj and proj.lead_id:
                        raw_email_candidates.add(proj.lead_id)
                    if escalate_leadership:
                        lead_mem_res = await db.execute(
                            select(Membership.user_id, Membership.role).where(
                                Membership.organization_id == organization_id,
                                Membership.status == "active",
                            )
                        )
                        for m_uid, m_role in lead_mem_res.all():
                            if normalize_org_role(m_role) in ("owner", "admin"):
                                raw_email_candidates.add(m_uid)
                    email_event_key = "sla_breached" if alert_level == "breach" else "sla_approaching"
                    resolved_email_recs = await resolve_authorized_email_recipients(
                        db,
                        organization_id=organization_id,
                        recipient_ids=sorted(raw_email_candidates),
                        event_key=email_event_key,
                        notif_type=notif_type,
                        project=proj,
                        org_notif_config=notif_config,
                    )
                    for er in resolved_email_recs:
                        if cycle_ver == 1:
                            prev_ts = legacy_notified_users.get((ticket.id, er.user_id, milestone, alert_level))
                            if prev_ts is not None and (cycle_start is None or prev_ts >= cycle_start):
                                continue
                        email_recipients.append(er)

                if not deduped_recipients and not email_recipients:
                    continue

                # Atomic event claim inside same DB transaction/savepoint
                claimed = await _atomic_claim_alert_event(
                    db,
                    organization_id=organization_id,
                    ticket_id=ticket.id,
                    sla_cycle_version=cycle_ver,
                    milestone=milestone,
                    alert_level=alert_level,
                    triggered_at=now_utc,
                )
                if not claimed:
                    # Lost concurrent race or already claimed in DB
                    emitted_events.add((ticket.id, cycle_ver, milestone, alert_level))
                    continue

                claimed_any = True
                emitted_events.add((ticket.id, cycle_ver, milestone, alert_level))
                highest_rank_by_ms[ms_key] = max(highest_rank_by_ms.get(ms_key, 0), lvl_rank)

                project_label = proj.name if proj else "Workspace"
                ms_label = "Response" if milestone == "response" else "Resolution"

                if alert_level == "breach":
                    overrun_sec = (
                        details.get("response_overrun_seconds")
                        if milestone == "response"
                        else details.get("overrun_seconds")
                    )
                    overrun_str = format_duration_compact(overrun_sec) or details.get("overrun_duration") or "Overdue"
                    title = f"SLA {ms_label} Breached: {ticket.ticket_number}"
                    body = (
                        f"{ticket.ticket_number} ({ticket.title}) in {project_label} has breached its "
                        f"{ms_label.lower()} SLA by {overrun_str}."
                    )
                    breaches_sent += len(deduped_recipients)
                elif alert_level == "urgent":
                    rem_sec = (
                        details.get("response_remaining_seconds")
                        if milestone == "response"
                        else details.get("remaining_seconds")
                    )
                    rem_text = format_duration_compact(rem_sec) or "soon"
                    pct = (
                        details.get("response_elapsed_pct")
                        if milestone == "response"
                        else details.get("elapsed_pct")
                    )
                    pct_str = f" ({pct:.0f}% consumed)" if pct is not None else ""
                    title = f"SLA {ms_label} Urgent: {ticket.ticket_number}"
                    body = (
                        f"{ticket.ticket_number} ({ticket.title}) in {project_label} reached urgent "
                        f"{ms_label.lower()} SLA threshold{pct_str} — {rem_text} remaining."
                    )
                    urgent_sent += len(deduped_recipients)
                else:
                    rem_sec = (
                        details.get("response_remaining_seconds")
                        if milestone == "response"
                        else details.get("remaining_seconds")
                    )
                    rem_text = format_duration_compact(rem_sec) or "soon"
                    title = f"SLA {ms_label} Warning: {ticket.ticket_number}"
                    body = (
                        f"{ticket.ticket_number} ({ticket.title}) in {project_label} is approaching its "
                        f"{ms_label.lower()} SLA deadline ({rem_text} remaining)."
                    )
                    warnings_sent += len(deduped_recipients)

                if deduped_recipients:
                    if notification_hook is not None:
                        notification_hook(db, deduped_recipients)

                    created_ws = create_in_app_notifications(
                        db,
                        organization_id=organization_id,
                        recipient_ids=deduped_recipients,
                        notif_type=notif_type,
                        title=title,
                        body=body,
                        actor_id=None,
                        target_id=ticket.id,
                        target_type="ticket",
                        target_route=f"/workspace/tickets/{ticket.id}",
                        exclude_actor=False,
                    )
                    ws_events.extend(created_ws)

                if email_recipients:
                    email_jobs.append(
                        {
                            "recipients": email_recipients,
                            "ticket_number": ticket.ticket_number,
                            "ticket_title": ticket.title,
                            "project_name": project_label,
                            "milestone_label": ms_label,
                            "alert_level": alert_level,
                            "summary_text": body,
                            "target_route": f"/workspace/tickets/{ticket.id}",
                            "severity": ticket.severity,
                        }
                    )

            if ws_events or claimed_any:
                await db.flush()
    except Exception as exc:
        logger.warning("Transactional SLA alert dispatch failed (rolled back cleanly): %s", exc)
        return empty_res

    if ws_events or claimed_any:
        try:
            await db.commit()
        except Exception as exc:
            logger.warning("SLA alert commit failed (rolled back cleanly): %s", exc)
            await db.rollback()
            return empty_res
        if ws_events:
            await broadcast_notification_events(ws_events)
        if email_jobs:
            await dispatch_sla_alert_emails(email_jobs)

    return {
        "warnings_sent": warnings_sent,
        "urgent_sent": urgent_sent,
        "breaches_sent": breaches_sent,
    }


def _eligible_active_tickets_filter():
    """
    Filter eligible active SLA tickets while excluding tickets whose active milestones
    have already recorded 'breach' alert events for their current sla_cycle_version,
    preventing permanent queue starvation across large workspaces.
    """
    res_breach_exists = exists(
        select(TicketSLAAlertEvent.id).where(
            TicketSLAAlertEvent.ticket_id == Ticket.id,
            TicketSLAAlertEvent.sla_cycle_version == Ticket.sla_cycle_version,
            TicketSLAAlertEvent.milestone == "resolution",
            TicketSLAAlertEvent.alert_level == "breach",
        )
    )
    resp_breach_exists = exists(
        select(TicketSLAAlertEvent.id).where(
            TicketSLAAlertEvent.ticket_id == Ticket.id,
            TicketSLAAlertEvent.sla_cycle_version == Ticket.sla_cycle_version,
            TicketSLAAlertEvent.milestone == "response",
            TicketSLAAlertEvent.alert_level == "breach",
        )
    )
    resolution_still_eligible = and_(Ticket.deadline.isnot(None), ~res_breach_exists)
    response_still_eligible = and_(Ticket.first_response_at.is_(None), ~resp_breach_exists)
    return and_(
        ~Ticket.status.in_(("resolved", "closed")),
        or_(resolution_still_eligible, response_still_eligible),
    )


async def run_bounded_sla_evaluation(
    db: Optional[AsyncSession] = None,
    *,
    session_factory: Optional[Callable[[], Any]] = None,
    organization_id: Optional[str] = None,
    accessible_project_ids: Optional[Sequence[str]] = None,
    batch_size: int = 200,
    max_batches: int = 50,
    org_cursors: Optional[Dict[str, Tuple[datetime, str]]] = None,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    """
    Independently callable, bounded, starvation-resistant SLA evaluation service.
    - Excludes tickets already having terminal breach events for current cycle.
    - Round-robins fairly across organizations using per-org keyset cursors so one large org
      cannot starve other organizations, and reports `next_org_cursors` + `truncated` when
      the per-run budget is reached.
    - Scopes strictly to `accessible_project_ids` when called on behalf of a user endpoint.
    """
    if db is None and session_factory is None:
        raise ValueError("Either db session or session_factory must be provided.")

    now_utc = now if now else datetime.now(timezone.utc)
    if not now_utc.tzinfo:
        now_utc = now_utc.replace(tzinfo=timezone.utc)

    safe_batch = max(1, min(int(batch_size), 500))
    safe_max_batches = max(1, int(max_batches))
    total_budget = safe_batch * safe_max_batches

    totals: Dict[str, Any] = {
        "evaluated_at": now_utc.isoformat(),
        "tickets_scanned": 0,
        "batches_processed": 0,
        "organizations_evaluated": 0,
        "warnings_sent": 0,
        "urgent_sent": 0,
        "breaches_sent": 0,
        "errors": 0,
        "truncated": False,
        "next_org_cursors": {},
    }

    cursors: Dict[str, Optional[Tuple[datetime, str]]] = {}
    for oid, raw_cur in (org_cursors or {}).items():
        if not raw_cur or len(raw_cur) != 2:
            continue
        raw_dt, raw_tid = raw_cur
        if isinstance(raw_dt, str):
            parsed_dt = datetime.fromisoformat(raw_dt)
            if not parsed_dt.tzinfo:
                parsed_dt = parsed_dt.replace(tzinfo=timezone.utc)
            cursors[oid] = (parsed_dt, str(raw_tid))
        elif isinstance(raw_dt, datetime):
            dt_val = raw_dt if raw_dt.tzinfo else raw_dt.replace(tzinfo=timezone.utc)
            cursors[oid] = (dt_val, str(raw_tid))
    orgs_evaluated: Set[str] = set()
    ws_cache: Dict[str, Optional[WorkspaceSetting]] = {}

    async def _run_on_session(session: AsyncSession) -> None:
        base_filter = _eligible_active_tickets_filter()

        if organization_id:
            target_orgs = [organization_id]
        else:
            org_q = (
                select(Project.organization_id)
                .join(Ticket, Ticket.project_id == Project.id)
                .where(base_filter)
                .distinct()
                .order_by(Project.organization_id.asc())
            )
            org_res = await session.execute(org_q)
            target_orgs = [r[0] for r in org_res.all() if r[0]]

        if not target_orgs:
            return

        remaining_budget = total_budget
        exhausted_orgs: Set[str] = set()

        while remaining_budget > 0 and len(exhausted_orgs) < len(target_orgs):
            active_orgs = [oid for oid in target_orgs if oid not in exhausted_orgs]
            if not active_orgs:
                break

            per_org_slice = max(1, min(safe_batch, max(1, remaining_budget // len(active_orgs))))

            for oid in active_orgs:
                if remaining_budget <= 0:
                    totals["truncated"] = True
                    break

                slice_limit = min(per_org_slice, remaining_budget)
                q = (
                    select(Ticket)
                    .options(
                        selectinload(Ticket.project).selectinload(Project.sla_policy),
                        selectinload(Ticket.activities),
                    )
                    .join(Ticket.project)
                    .where(base_filter, Project.organization_id == oid)
                )
                if accessible_project_ids is not None:
                    proj_ids_list = list(accessible_project_ids)
                    if not proj_ids_list:
                        exhausted_orgs.add(oid)
                        continue
                    q = q.where(Ticket.project_id.in_(proj_ids_list))

                cur = cursors.get(oid)
                if cur is not None:
                    q = q.where(tuple_(Ticket.created_at, Ticket.id) > cur)

                q = q.order_by(Ticket.created_at.asc(), Ticket.id.asc()).limit(slice_limit)
                res = await session.execute(q)
                batch = list(res.scalars().all())

                if not batch:
                    exhausted_orgs.add(oid)
                    continue

                totals["batches_processed"] += 1
                totals["tickets_scanned"] += len(batch)
                remaining_budget -= len(batch)
                last_t = batch[-1]
                orgs_evaluated.add(oid)

                try:
                    if oid not in ws_cache:
                        ws_res = await session.execute(
                            select(WorkspaceSetting).where(WorkspaceSetting.organization_id == oid)
                        )
                        ws_cache[oid] = ws_res.scalars().first()

                    counts = await evaluate_and_dispatch_sla_alerts(
                        session,
                        batch,
                        oid,
                        workspace_setting=ws_cache[oid],
                        now=now_utc,
                    )
                    totals["warnings_sent"] += counts["warnings_sent"]
                    totals["urgent_sent"] += counts["urgent_sent"]
                    totals["breaches_sent"] += counts["breaches_sent"]
                    cursors[oid] = (last_t.created_at, last_t.id)
                except Exception as exc:
                    totals["errors"] += 1
                    exhausted_orgs.add(oid)
                    logger.warning("Bounded SLA evaluation error for org %s: %s", oid, exc)
                    try:
                        await session.rollback()
                    except Exception:
                        pass

                if len(batch) < slice_limit:
                    exhausted_orgs.add(oid)

        if remaining_budget <= 0 and len(exhausted_orgs) < len(target_orgs):
            totals["truncated"] = True

    if db is not None:
        await _run_on_session(db)
    elif session_factory is not None:
        async with session_factory() as session:
            try:
                await _run_on_session(session)
            except BaseException:
                try:
                    await session.rollback()
                except Exception:
                    pass
                raise

    totals["organizations_evaluated"] = len(orgs_evaluated)
    totals["next_org_cursors"] = {
        oid: (c[0].isoformat(), c[1]) for oid, c in cursors.items() if c is not None
    }
    return totals
