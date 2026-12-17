"""
SLA Monitoring, Overview, Alerts & Policies router — Enterprise Multi-Tenant Implementation.
Calculates SLA compliance metrics, dual-timer status, project/severity breakdowns,
trends, and deduplicated SLA warning/breach alerts strictly scoped to the current
user's active organization and authorized projects.
"""
from __future__ import annotations

import csv
import io
import json
import math
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import StreamingResponse
from sqlalchemy import desc, func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import joinedload, noload, selectinload

from backend.app.core.config import settings

from backend.app.database import get_db
from backend.app.dependencies import get_current_active_user, require_roles
from backend.app.models import Membership, Project, Ticket, User, WorkspaceSetting
from backend.app.schemas import (
    SLAAlertItem,
    SLAAlertsResponse,
    SLAFilterOptionProject,
    SLAFilterOptionUser,
    SLAOverviewKPIs,
    SLAOverviewPolicyContext,
    SLAOverviewResponse,
    SLAOverviewTicketRow,
    SLAProjectBreakdownItem,
    SLARead,
    SLASeverityBreakdownItem,
    SLAStateBreakdownItem,
    SLATicketSummary,
    SLATrendPoint,
    UserRead,
)
from backend.app.services.membership_auth import resolve_user_membership_context
from backend.app.services.project_auth import accessible_project_filter, get_accessible_project_ids
from backend.app.services.sla import (
    calculate_working_seconds_between,
    compute_ticket_sla_details,
    format_duration_compact,
    get_first_response_target_minutes,
    get_resolution_target_minutes,
    is_active_sla_breach,
    resolve_effective_sla_policy,
)
from backend.app.services.sla_alerts import evaluate_and_dispatch_sla_alerts, run_bounded_sla_evaluation

router = APIRouter()

DEFAULT_POLICIES = [
    {
        "id": "sla_p0",
        "name": "P0 - Blocker Outage",
        "response_time_minutes": 15,
        "resolution_time_minutes": 120,
        "is_default": True,
        "created_at": datetime(2026, 1, 1, tzinfo=timezone.utc),
    },
    {
        "id": "sla_p1",
        "name": "P1 - Critical Degradation",
        "response_time_minutes": 30,
        "resolution_time_minutes": 240,
        "is_default": True,
        "created_at": datetime(2026, 1, 1, tzinfo=timezone.utc),
    },
    {
        "id": "sla_p2",
        "name": "P2 - Major Issue",
        "response_time_minutes": 60,
        "resolution_time_minutes": 480,
        "is_default": True,
        "created_at": datetime(2026, 1, 1, tzinfo=timezone.utc),
    },
    {
        "id": "sla_p3",
        "name": "P3 - Minor / Cosmetic",
        "response_time_minutes": 240,
        "resolution_time_minutes": 1440,
        "is_default": True,
        "created_at": datetime(2026, 1, 1, tzinfo=timezone.utc),
    },
]

SEVERITY_META = [
    ("blocker", "Blocker (P0)"),
    ("critical", "Critical (P1)"),
    ("major", "Major (P2)"),
    ("minor", "Minor (P3)"),
]


def _as_utc(dt: Optional[datetime]) -> Optional[datetime]:
    if dt is None:
        return None
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


def _sanitize_csv_cell(value: Any) -> str:
    text = "" if value is None else str(value)
    if text and text[0] in ("=", "+", "-", "@", "\t", "\r"):
        return "'" + text
    return text


async def _require_active_org_id(current_user: User, db: AsyncSession) -> str:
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
    return auth_ctx.organization_id


async def _load_workspace_setting(db: AsyncSession, org_id: str) -> Optional[WorkspaceSetting]:
    res = await db.execute(
        select(WorkspaceSetting).where(WorkspaceSetting.organization_id == org_id)
    )
    return res.scalars().first()


async def _load_authorized_tickets(
    db: AsyncSession,
    current_user: User,
    org_id: str,
    *,
    project_id: Optional[str] = None,
    severity: Optional[str] = None,
    assignee_id: Optional[str] = None,
    search: Optional[str] = None,
    date_range: Optional[str] = None,
    now: Optional[datetime] = None,
    exclude_closed: bool = False,
) -> List[Ticket]:
    now_utc = _as_utc(now) or datetime.now(timezone.utc)
    query = (
        select(Ticket)
        .options(
            noload(Ticket.reporter),
            noload(Ticket.assigner),
            noload(Ticket.task),
            noload(Ticket.comments),
            noload(Ticket.attachments),
            noload(Ticket.handoffs),
            joinedload(Ticket.project).joinedload(Project.sla_policy),
            joinedload(Ticket.assignee),
            selectinload(Ticket.activities),
        )
        .join(Ticket.project)
        .where(*accessible_project_filter(current_user, organization_id=org_id, allow_org_admin=False))
    )

    if exclude_closed:
        query = query.where(~func.lower(Ticket.status).in_(["resolved", "closed"]))
    if project_id and project_id.lower() != "all":
        query = query.where(Ticket.project_id == project_id)
    if severity and severity.lower() != "all":
        query = query.where(Ticket.severity == severity.strip().lower())
    if assignee_id and assignee_id.lower() != "all":
        if assignee_id.lower() == "unassigned":
            query = query.where(Ticket.assignee_id.is_(None))
        else:
            query = query.where(Ticket.assignee_id == assignee_id)
    if search and search.strip():
        s = f"%{search.strip()}%"
        query = query.where(Ticket.title.ilike(s) | Ticket.ticket_number.ilike(s))

    dr = (date_range or "30d").strip().lower()
    if dr == "7d":
        query = query.where(Ticket.created_at >= now_utc - timedelta(days=7))
    elif dr == "30d":
        query = query.where(Ticket.created_at >= now_utc - timedelta(days=30))
    elif dr == "90d":
        query = query.where(Ticket.created_at >= now_utc - timedelta(days=90))

    query = query.order_by(desc(Ticket.created_at))
    res = await db.execute(query)
    return list(res.unique().scalars().all())


def _is_tracked_ticket(details: Dict[str, Any]) -> bool:
    return bool(
        details.get("resolution_deadline") is not None
        or details.get("response_deadline") is not None
    )


def _matches_sla_state_filter(details: Dict[str, Any], sla_state: Optional[str]) -> bool:
    flt = (sla_state or "all").strip().lower()
    if flt in ("", "all"):
        return True
    state = details.get("state")
    if flt == "active_risks":
        return bool(details.get("is_breached") or details.get("is_approaching_breach"))
    if flt == "completed":
        return bool(details.get("resolution_completed")) and _is_tracked_ticket(details)
    if flt == "untracked":
        return state in ("sla_not_configured", "sla_not_applicable")
    if flt in ("approaching", "approaching_breach", "at_risk"):
        return bool(details.get("is_approaching_breach"))
    if flt in ("within_sla", "healthy", "stable"):
        return bool(details.get("is_within_sla"))
    return state == flt


def _sort_key_for_overview(pair: tuple[Ticket, Dict[str, Any]]):
    ticket, d = pair
    if d["is_breached"]:
        bucket = 0
        sub = -(d.get("overrun_seconds") or 0)
    elif d["is_approaching_breach"]:
        bucket = 1
        sub = d.get("remaining_seconds") if d.get("remaining_seconds") is not None else 99999999
    elif d["is_paused"]:
        bucket = 2
        sub = d.get("remaining_seconds") if d.get("remaining_seconds") is not None else 99999999
    elif d["is_within_sla"]:
        bucket = 3
        sub = d.get("remaining_seconds") if d.get("remaining_seconds") is not None else 99999999
    elif d["resolution_completed"] and _is_tracked_ticket(d):
        bucket = 4
        sub = 0
    else:
        bucket = 5
        sub = 0
    created = _as_utc(ticket.created_at) or datetime.min.replace(tzinfo=timezone.utc)
    return (bucket, sub, -created.timestamp())


@router.get("/metrics")
async def get_sla_metrics(
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Dict[str, Any]:
    """Retrieve SLA compliance metrics and breach warnings strictly scoped to authorized projects."""
    org_id = await _require_active_org_id(current_user, db)
    ws_setting = await _load_workspace_setting(db, org_id)
    sla_config = ws_setting.sla_config if ws_setting else None
    tickets = await _load_authorized_tickets(db, current_user, org_id, date_range="all")

    now = datetime.now(timezone.utc)
    breached_tickets = 0
    tracked_count = 0
    at_risk_tickets = 0
    resolution_durations: List[int] = []

    for t in tickets:
        details = compute_ticket_sla_details(t, sla_config=sla_config, workspace_setting=ws_setting, now=now)
        if _is_tracked_ticket(details):
            tracked_count += 1
        if details["is_breached"]:
            breached_tickets += 1
        if details["is_approaching_breach"]:
            at_risk_tickets += 1
        if details["resolution_completed"] and details.get("resolved_at") and t.created_at:
            dur_sec = max(
                0,
                calculate_working_seconds_between(
                    t.created_at,
                    details["resolved_at"],
                    sla_config=sla_config,
                    workspace_setting=ws_setting,
                )
                - (details.get("total_paused_seconds") or 0),
            )
            resolution_durations.append(dur_sec)

    adherence_rate = (
        round(((tracked_count - breached_tickets) / tracked_count * 100), 1)
        if tracked_count > 0
        else None
    )
    avg_mttr = (
        format_duration_compact(int(sum(resolution_durations) / len(resolution_durations)))
        if resolution_durations
        else "—"
    )

    return {
        "adherence_rate": adherence_rate,
        "average_mttr": avg_mttr or "—",
        "total_active_tickets": sum(1 for t in tickets if (t.status or "").lower() not in ("resolved", "closed")),
        "total_sla_tracked": tracked_count,
        "breached_count": breached_tickets,
        "at_risk_count": at_risk_tickets,
        "rolling_window_days": 30,
    }


@router.get("/overview", response_model=SLAOverviewResponse)
async def get_sla_overview(
    date_range: str = Query("30d", description="Window: 7d, 30d, 90d, all"),
    project_id: Optional[str] = Query(None),
    severity: Optional[str] = Query(None),
    assignee_id: Optional[str] = Query(None),
    sla_state: Optional[str] = Query(None),
    search: Optional[str] = Query(None),
    page: int = Query(1, ge=1),
    page_size: int = Query(15, ge=1, le=100),
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> SLAOverviewResponse:
    """
    Authoritative SLA Overview endpoint powering the dedicated SLA Overview page.
    All counts, compliance percentages, breakdowns, trends, and rows come solely
    from authorized persisted records and backend SLA calculations.
    """
    org_id = await _require_active_org_id(current_user, db)
    now = datetime.now(timezone.utc)
    ws_setting = await _load_workspace_setting(db, org_id)
    sla_config = ws_setting.sla_config if ws_setting else None
    policy = resolve_effective_sla_policy(sla_config, ws_setting)

    tickets = await _load_authorized_tickets(
        db,
        current_user,
        org_id,
        project_id=project_id,
        severity=severity,
        assignee_id=assignee_id,
        search=search,
        date_range=date_range,
        now=now,
    )

    enriched: List[tuple[Ticket, Dict[str, Any]]] = [
        (t, compute_ticket_sla_details(t, sla_config=sla_config, workspace_setting=ws_setting, now=now))
        for t in tickets
    ]

    # KPI aggregations over scoped tickets
    total_in_scope = len(enriched)
    tracked_pairs = [(t, d) for t, d in enriched if _is_tracked_ticket(d)]
    total_tracked = len(tracked_pairs)
    untracked_tickets = total_in_scope - total_tracked

    active_sla_tickets = sum(1 for _, d in tracked_pairs if d["is_active"])
    within_sla_count = sum(1 for _, d in tracked_pairs if d["is_within_sla"])
    approaching_count = sum(1 for _, d in tracked_pairs if d["is_approaching_breach"])
    at_risk_urgent_count = sum(1 for _, d in tracked_pairs if d["is_at_risk_urgent"])
    breached_count = sum(1 for _, d in tracked_pairs if d["is_breached"])
    paused_count = sum(1 for _, d in tracked_pairs if d["is_paused"])

    completed_tracked = [(t, d) for t, d in tracked_pairs if d["resolution_completed"]]
    completed_count = len(completed_tracked)
    completed_within_sla_count = sum(1 for _, d in completed_tracked if d["resolution_met"] is True)
    completed_breached_count = sum(1 for _, d in completed_tracked if d["resolution_met"] is False)

    non_compliant_total = breached_count + completed_breached_count
    compliance_pct = (
        round(((total_tracked - non_compliant_total) / total_tracked) * 100.0, 1)
        if total_tracked > 0
        else None
    )

    # Response SLA KPI
    resp_eval = [d for _, d in enriched if d.get("response_met") is not None]
    resp_denom = len(resp_eval)
    resp_met = sum(1 for d in resp_eval if d["response_met"] is True)
    response_sla_pct = round((resp_met / resp_denom) * 100.0, 1) if resp_denom > 0 else None

    # Resolution SLA KPI (all tickets with a resolution deadline)
    res_eval = [(t, d) for t, d in enriched if d.get("resolution_deadline") is not None]
    res_denom = len(res_eval)
    res_non_compliant = sum(
        1 for _, d in res_eval if d["is_breached"] or d["resolution_met"] is False
    )
    res_met = max(0, res_denom - res_non_compliant)
    resolution_sla_pct = round((res_met / res_denom) * 100.0, 1) if res_denom > 0 else None

    # Average response & resolution durations (real timestamps only)
    resp_durations = [
        d["response_elapsed_seconds"]
        for t, d in enriched
        if t.first_response_at and t.created_at and d.get("response_elapsed_seconds") is not None
    ]
    avg_resp_sec = int(sum(resp_durations) / len(resp_durations)) if resp_durations else None

    res_durations = [
        d["elapsed_seconds"]
        for t, d in enriched
        if d["resolution_completed"] and d.get("resolved_at") and d.get("elapsed_seconds") is not None
    ]
    avg_res_sec = int(sum(res_durations) / len(res_durations)) if res_durations else None

    kpis = SLAOverviewKPIs(
        total_tickets_in_scope=total_in_scope,
        total_sla_tracked=total_tracked,
        untracked_tickets=untracked_tickets,
        active_sla_tickets=active_sla_tickets,
        within_sla_count=within_sla_count,
        approaching_breach_count=approaching_count,
        at_risk_urgent_count=at_risk_urgent_count,
        breached_count=breached_count,
        paused_count=paused_count,
        completed_count=completed_count,
        completed_within_sla_count=completed_within_sla_count,
        completed_breached_count=completed_breached_count,
        compliance_pct=compliance_pct,
        compliance_denominator=total_tracked,
        response_sla_pct=response_sla_pct,
        response_sla_denominator=resp_denom,
        response_met_count=resp_met,
        resolution_sla_pct=resolution_sla_pct,
        resolution_sla_denominator=res_denom,
        resolution_met_count=res_met,
        avg_first_response_seconds=avg_resp_sec,
        avg_first_response_formatted=format_duration_compact(avg_resp_sec),
        avg_resolution_seconds=avg_res_sec,
        avg_resolution_formatted=format_duration_compact(avg_res_sec),
        overdue_count=breached_count,
    )

    # State breakdown across all tickets in scope
    state_counts = {
        "within_sla": within_sla_count,
        "approaching_breach": approaching_count,
        "breached": breached_count,
        "paused": paused_count,
        "resolution_completed": completed_count,
        "untracked": untracked_tickets,
    }
    state_labels = {
        "within_sla": "Within SLA",
        "approaching_breach": "Approaching Breach",
        "breached": "Breached",
        "paused": "Paused (On Hold)",
        "resolution_completed": "Completed",
        "untracked": "No SLA Policy / Untracked",
    }
    state_breakdown = [
        SLAStateBreakdownItem(
            key=k,
            label=state_labels[k],
            count=cnt,
            percentage=round((cnt / total_in_scope) * 100.0, 1) if total_in_scope > 0 else 0.0,
        )
        for k, cnt in state_counts.items()
    ]

    # Severity breakdown
    severity_breakdown: List[SLASeverityBreakdownItem] = []
    for sev_key, sev_label in SEVERITY_META:
        sev_pairs = [(t, d) for t, d in tracked_pairs if (t.severity or "major").lower() == sev_key]
        s_tot = len(sev_pairs)
        s_within = sum(1 for _, d in sev_pairs if d["is_within_sla"])
        s_app = sum(1 for _, d in sev_pairs if d["is_approaching_breach"])
        s_br = sum(1 for _, d in sev_pairs if d["is_breached"])
        s_pa = sum(1 for _, d in sev_pairs if d["is_paused"])
        s_comp_ok = sum(1 for _, d in sev_pairs if d["resolution_completed"] and d["resolution_met"] is True)
        s_comp_br = sum(1 for _, d in sev_pairs if d["resolution_completed"] and d["resolution_met"] is False)

        s_resp = [d for _, d in sev_pairs if d.get("response_met") is not None]
        s_resp_pct = (
            round((sum(1 for d in s_resp if d["response_met"] is True) / len(s_resp)) * 100.0, 1)
            if s_resp
            else None
        )
        s_res = [d for _, d in sev_pairs if d.get("resolution_deadline") is not None]
        s_res_non_comp = sum(1 for d in s_res if d["is_breached"] or d["resolution_met"] is False)
        s_res_pct = (
            round(((len(s_res) - s_res_non_comp) / len(s_res)) * 100.0, 1)
            if s_res
            else None
        )
        s_comp_pct = (
            round(((s_tot - (s_br + s_comp_br)) / s_tot) * 100.0, 1)
            if s_tot > 0
            else None
        )

        severity_breakdown.append(
            SLASeverityBreakdownItem(
                severity=sev_key,
                label=sev_label,
                total_tracked=s_tot,
                within_sla=s_within,
                approaching_breach=s_app,
                breached=s_br,
                paused=s_pa,
                completed_within_sla=s_comp_ok,
                completed_breached=s_comp_br,
                response_met_pct=s_resp_pct,
                resolution_met_pct=s_res_pct,
                compliance_pct=s_comp_pct,
            )
        )

    # Project breakdown (grouped over authorized projects present in tickets or accessible projects)
    proj_map: Dict[str, List[tuple[Ticket, Dict[str, Any]]]] = defaultdict(list)
    proj_meta: Dict[str, Project] = {}
    for t, d in tracked_pairs:
        if t.project:
            proj_map[t.project_id].append((t, d))
            proj_meta[t.project_id] = t.project

    project_breakdown: List[SLAProjectBreakdownItem] = []
    for pid, p_pairs in proj_map.items():
        proj = proj_meta[pid]
        p_tot = len(p_pairs)
        p_br = sum(1 for _, d in p_pairs if d["is_breached"])
        p_comp_br = sum(1 for _, d in p_pairs if d["resolution_completed"] and d["resolution_met"] is False)
        project_breakdown.append(
            SLAProjectBreakdownItem(
                project_id=pid,
                project_name=proj.name,
                project_key=proj.key,
                sla_tier=proj.sla_tier,
                total_tracked=p_tot,
                active_tracked=sum(1 for _, d in p_pairs if d["is_active"]),
                within_sla=sum(1 for _, d in p_pairs if d["is_within_sla"]),
                approaching_breach=sum(1 for _, d in p_pairs if d["is_approaching_breach"]),
                breached=p_br,
                paused=sum(1 for _, d in p_pairs if d["is_paused"]),
                compliance_pct=round(((p_tot - (p_br + p_comp_br)) / p_tot) * 100.0, 1) if p_tot > 0 else None,
            )
        )
    project_breakdown.sort(key=lambda item: (-item.breached, -item.total_tracked, item.project_name))

    # Trends: real daily buckets in organization timezone
    dr_clean = (date_range or "30d").strip().lower()
    trend_days = 7 if dr_clean == "7d" else (30 if dr_clean == "30d" else 14)
    local_today = now.astimezone(policy.tz).date()
    day_buckets: Dict[str, List[tuple[Ticket, Dict[str, Any]]]] = defaultdict(list)
    for t, d in tracked_pairs:
        c_utc = _as_utc(t.created_at)
        if not c_utc:
            continue
        c_date_str = c_utc.astimezone(policy.tz).date().isoformat()
        day_buckets[c_date_str].append((t, d))

    trends: List[SLATrendPoint] = []
    for i in range(trend_days - 1, -1, -1):
        day_date = local_today - timedelta(days=i)
        iso_day = day_date.isoformat()
        bucket = day_buckets.get(iso_day, [])
        b_tot = len(bucket)
        b_br = sum(1 for _, d in bucket if d["is_breached"] or d["resolution_met"] is False)
        b_resp = [d for _, d in bucket if d.get("response_met") is not None]
        b_resp_pct = (
            round((sum(1 for d in b_resp if d["response_met"] is True) / len(b_resp)) * 100.0, 1)
            if b_resp
            else None
        )
        b_res = [d for _, d in bucket if d.get("resolution_deadline") is not None]
        b_res_non = sum(1 for d in b_res if d["is_breached"] or d["resolution_met"] is False)
        b_res_pct = (
            round(((len(b_res) - b_res_non) / len(b_res)) * 100.0, 1)
            if b_res
            else None
        )
        trends.append(
            SLATrendPoint(
                date=iso_day,
                label="Today" if i == 0 else day_date.strftime("%b %d"),
                total_tracked=b_tot,
                breached_count=b_br,
                response_sla_pct=b_resp_pct,
                resolution_sla_pct=b_res_pct,
            )
        )

    # Table filtering + sorting + pagination
    filtered_pairs = [
        (t, d) for t, d in enriched if _matches_sla_state_filter(d, sla_state)
    ]
    filtered_pairs.sort(key=_sort_key_for_overview)

    total_filtered = len(filtered_pairs)
    total_pages = max(1, math.ceil(total_filtered / page_size)) if total_filtered > 0 else 1
    safe_page = min(page, total_pages)
    start_idx = (safe_page - 1) * page_size
    page_pairs = filtered_pairs[start_idx : start_idx + page_size]

    ticket_rows = [
        SLAOverviewTicketRow(
            id=t.id,
            ticket_number=t.ticket_number,
            title=t.title,
            severity=(t.severity or "major").lower(),
            status=(t.status or "open").lower(),
            project_id=t.project_id,
            project_name=t.project.name if t.project else None,
            project_key=t.project.key if t.project else None,
            project_sla_tier=t.project.sla_tier if t.project else None,
            assignee=UserRead.model_validate(t.assignee) if t.assignee else None,
            created_at=t.created_at,
            deadline=t.deadline,
            first_response_at=t.first_response_at,
            sla_summary=SLATicketSummary.model_validate(d),
        )
        for t, d in page_pairs
    ]

    # Authorized filter dropdown options
    proj_res = await db.execute(
        select(Project)
        .where(*accessible_project_filter(current_user, organization_id=org_id, allow_org_admin=False))
        .order_by(Project.name.asc())
    )
    filter_projects = [
        SLAFilterOptionProject(id=p.id, name=p.name, key=p.key, sla_tier=p.sla_tier)
        for p in proj_res.scalars().all()
    ]

    mem_users_res = await db.execute(
        select(User)
        .join(Membership, Membership.user_id == User.id)
        .where(
            User.is_active.is_(True),
            Membership.organization_id == org_id,
            Membership.status == "active",
        )
        .order_by(User.full_name.asc())
    )
    seen_uids = set()
    filter_assignees: List[SLAFilterOptionUser] = []
    for u in mem_users_res.scalars().all():
        seen_uids.add(u.id)
        filter_assignees.append(
            SLAFilterOptionUser(
                id=u.id,
                full_name=u.display_name or u.full_name or u.email,
                email=u.email,
            )
        )
    if getattr(settings, "LEGACY_MEMBERSHIP_FALLBACK_ENABLED", False):
        non_active_uids = set(
            (
                await db.execute(
                    select(Membership.user_id).where(
                        Membership.organization_id == org_id,
                        Membership.status != "active",
                    )
                )
            ).scalars().all()
        )
        legacy_u_res = await db.execute(
            select(User).where(User.is_active.is_(True), User.organization_id == org_id)
        )
        for u in legacy_u_res.scalars().all():
            if u.id not in seen_uids and u.id not in non_active_uids:
                filter_assignees.append(
                    SLAFilterOptionUser(
                        id=u.id,
                        full_name=u.display_name or u.full_name or u.email,
                        email=u.email,
                    )
                )

    return SLAOverviewResponse(
        synced_at=now,
        date_range=date_range,
        policy=SLAOverviewPolicyContext(
            configured=policy.configured,
            working_schedule=policy.working_schedule,
            timezone=policy.timezone_name,
            pause_on_hold=policy.pause_on_hold,
            holidays_count=len(policy.holidays),
            warning_threshold_pct=policy.warning_threshold_pct,
            warning_consumed_pct=policy.warning_consumed_pct,
            urgent_consumed_pct=policy.urgent_consumed_pct,
            warning_threshold_is_default=policy.warning_threshold_is_default,
        ),
        kpis=kpis,
        state_breakdown=state_breakdown,
        severity_breakdown=severity_breakdown,
        project_breakdown=project_breakdown,
        trends=trends,
        tickets=ticket_rows,
        total_tickets=total_filtered,
        page=safe_page,
        page_size=page_size,
        total_pages=total_pages,
        filter_projects=filter_projects,
        filter_assignees=filter_assignees,
    )


@router.get("/overview/export")
async def export_sla_overview_csv(
    date_range: str = Query("30d"),
    project_id: Optional[str] = Query(None),
    severity: Optional[str] = Query(None),
    assignee_id: Optional[str] = Query(None),
    sla_state: Optional[str] = Query(None),
    search: Optional[str] = Query(None),
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Export authorized SLA-tracked tickets to CSV with formula-injection protection."""
    org_id = await _require_active_org_id(current_user, db)
    now = datetime.now(timezone.utc)
    ws_setting = await _load_workspace_setting(db, org_id)
    sla_config = ws_setting.sla_config if ws_setting else None

    tickets = await _load_authorized_tickets(
        db,
        current_user,
        org_id,
        project_id=project_id,
        severity=severity,
        assignee_id=assignee_id,
        search=search,
        date_range=date_range,
        now=now,
    )

    pairs = [
        (t, compute_ticket_sla_details(t, sla_config=sla_config, workspace_setting=ws_setting, now=now))
        for t in tickets
    ]
    pairs = [(t, d) for t, d in pairs if _matches_sla_state_filter(d, sla_state)]
    pairs.sort(key=_sort_key_for_overview)

    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow([
        "Ticket Number",
        "Title",
        "Project",
        "Severity",
        "Status",
        "SLA State",
        "Assignee",
        "Created At (UTC)",
        "First Response At (UTC)",
        "Resolution Deadline (UTC)",
        "Remaining / Overrun",
        "Timezone",
    ])
    for t, d in pairs:
        rem_or_over = ""
        if d["is_breached"] and d.get("overrun_duration"):
            rem_or_over = f"-{d['overrun_duration']}"
        elif d.get("remaining_seconds") is not None:
            rem_or_over = format_duration_compact(d["remaining_seconds"]) or "0m"
        writer.writerow([
            _sanitize_csv_cell(t.ticket_number),
            _sanitize_csv_cell(t.title),
            _sanitize_csv_cell(t.project.name if t.project else ""),
            _sanitize_csv_cell(t.severity),
            _sanitize_csv_cell(t.status),
            _sanitize_csv_cell(d["state"]),
            _sanitize_csv_cell((t.assignee.display_name or t.assignee.full_name) if t.assignee else "Unassigned"),
            _sanitize_csv_cell(t.created_at.isoformat() if t.created_at else ""),
            _sanitize_csv_cell(t.first_response_at.isoformat() if t.first_response_at else ""),
            _sanitize_csv_cell(t.deadline.isoformat() if t.deadline else ""),
            _sanitize_csv_cell(rem_or_over),
            _sanitize_csv_cell(d["timezone"]),
        ])

    buf.seek(0)
    filename = f"sla-overview-{now.strftime('%Y%m%d-%H%M')}.csv"
    return StreamingResponse(
        iter([buf.getvalue()]),
        media_type="text/csv",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.get("/alerts", response_model=SLAAlertsResponse)
async def get_active_sla_alerts(
    project_id: Optional[str] = Query(None),
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> SLAAlertsResponse:
    """
    Return active real-time Response and Resolution SLA warning, urgent, and breach alerts
    strictly scoped to the caller's active organization and authorized projects.
    Pure read path (does not mutate notification state on polling).
    """
    org_id = await _require_active_org_id(current_user, db)
    now = datetime.now(timezone.utc)
    ws_setting = await _load_workspace_setting(db, org_id)
    sla_config = ws_setting.sla_config if ws_setting else None

    tickets = await _load_authorized_tickets(
        db,
        current_user,
        org_id,
        project_id=project_id,
        date_range="all",
        now=now,
        exclude_closed=True,
    )

    alerts: List[SLAAlertItem] = []
    active_monitored = 0
    for t in tickets:
        if (t.status or "").lower() in ("resolved", "closed"):
            continue
        d = compute_ticket_sla_details(t, sla_config=sla_config, workspace_setting=ws_setting, now=now)
        if _is_tracked_ticket(d):
            active_monitored += 1

        project_name = t.project.name if t.project else None
        project_key = t.project.key if t.project else None
        summary_model = SLATicketSummary.model_validate(d)

        # 1. Resolution SLA Alert
        if not d.get("is_paused") and (d["is_breached"] or d["is_approaching_breach"]):
            is_breach = bool(d["is_breached"])
            is_urgent = bool(d.get("is_at_risk_urgent"))
            alert_type = "sla_breach" if is_breach else "sla_warning"
            alert_level = "breach" if is_breach else ("urgent" if is_urgent else "warning")
            if is_breach:
                overrun = d.get("overrun_duration") or "Overdue"
                msg = (
                    f"{t.ticket_number} ({t.title}) in {project_name or 'Workspace'} "
                    f"exceeded resolution SLA by {overrun}."
                )
            else:
                rem_text = format_duration_compact(d.get("remaining_seconds")) or "soon"
                lvl_text = "urgent threshold" if is_urgent else "warning threshold"
                msg = (
                    f"{t.ticket_number} ({t.title}) in {project_name or 'Workspace'} "
                    f"reached resolution SLA {lvl_text} ({rem_text} remaining)."
                )

            alerts.append(
                SLAAlertItem(
                    id=f"{alert_type}:resolution:{t.id}",
                    alert_type=alert_type,
                    milestone="resolution",
                    alert_level=alert_level,
                    ticket_id=t.id,
                    ticket_number=t.ticket_number,
                    title=t.title,
                    severity=(t.severity or "major").lower(),
                    status=(t.status or "open").lower(),
                    project_id=t.project_id,
                    project_name=project_name,
                    project_key=project_key,
                    assignee_id=t.assignee_id,
                    assignee_name=(t.assignee.display_name or t.assignee.full_name) if t.assignee else None,
                    assignee_avatar_url=t.assignee.avatar_url if t.assignee else None,
                    deadline=t.deadline,
                    remaining_seconds=d.get("remaining_seconds"),
                    overrun_seconds=d.get("overrun_seconds"),
                    overrun_duration=d.get("overrun_duration"),
                    elapsed_pct=d.get("elapsed_pct"),
                    message=msg,
                    target_route=f"/workspace/tickets/{t.id}",
                    sla_summary=summary_model,
                )
            )

        # 2. Independent First-Response SLA Alert
        resp_status = d.get("response_status")
        if not d.get("response_completed") and d.get("response_deadline") is not None and resp_status in ("breached", "approaching_breach"):
            r_breach = resp_status == "breached"
            r_urgent = bool(d.get("response_is_at_risk_urgent"))
            r_type = "sla_breach" if r_breach else "sla_warning"
            r_level = "breach" if r_breach else ("urgent" if r_urgent else "warning")
            r_overrun_sec = d.get("response_overrun_seconds")
            r_overrun_str = format_duration_compact(r_overrun_sec) or "Overdue"
            if r_breach:
                r_msg = (
                    f"{t.ticket_number} ({t.title}) in {project_name or 'Workspace'} "
                    f"exceeded first-response SLA by {r_overrun_str}."
                )
            else:
                r_rem = format_duration_compact(d.get("response_remaining_seconds")) or "soon"
                r_lvl_text = "urgent threshold" if r_urgent else "warning threshold"
                r_msg = (
                    f"{t.ticket_number} ({t.title}) in {project_name or 'Workspace'} "
                    f"reached first-response SLA {r_lvl_text} ({r_rem} remaining)."
                )

            alerts.append(
                SLAAlertItem(
                    id=f"{r_type}:response:{t.id}",
                    alert_type=r_type,
                    milestone="response",
                    alert_level=r_level,
                    ticket_id=t.id,
                    ticket_number=t.ticket_number,
                    title=t.title,
                    severity=(t.severity or "major").lower(),
                    status=(t.status or "open").lower(),
                    project_id=t.project_id,
                    project_name=project_name,
                    project_key=project_key,
                    assignee_id=t.assignee_id,
                    assignee_name=(t.assignee.display_name or t.assignee.full_name) if t.assignee else None,
                    assignee_avatar_url=t.assignee.avatar_url if t.assignee else None,
                    deadline=d.get("response_deadline"),
                    remaining_seconds=d.get("response_remaining_seconds"),
                    overrun_seconds=r_overrun_sec,
                    overrun_duration=r_overrun_str if r_breach else None,
                    elapsed_pct=d.get("response_elapsed_pct"),
                    message=r_msg,
                    target_route=f"/workspace/tickets/{t.id}",
                    sla_summary=summary_model,
                )
            )

    alerts.sort(
        key=lambda a: (
            0 if a.alert_level == "breach" else (1 if a.alert_level == "urgent" else 2),
            -(a.overrun_seconds or 0) if a.alert_level == "breach" else (a.remaining_seconds or 99999999),
        )
    )

    return SLAAlertsResponse(
        synced_at=now,
        breach_count=sum(1 for a in alerts if a.alert_type == "sla_breach"),
        warning_count=sum(1 for a in alerts if a.alert_type == "sla_warning"),
        active_monitored_count=active_monitored,
        alerts=alerts,
    )


@router.post("/evaluate-alerts")
async def trigger_sla_alert_evaluation(
    project_id: Optional[str] = Query(None, description="Optional authorized project scope"),
    current_user: User = Depends(require_roles(["owner", "admin"])),
    db: AsyncSession = Depends(get_db),
) -> Dict[str, Any]:
    """
    Independently trigger bounded SLA evaluation strictly scoped to the requesting
    Owner or Admin's active organization and accessible projects.
    """
    org_id = await _require_active_org_id(current_user, db)
    now = datetime.now(timezone.utc)
    accessible_ids = await get_accessible_project_ids(
        db,
        current_user,
        organization_id=org_id,
        allow_org_admin=False,
    )
    if project_id and project_id.lower() != "all":
        if project_id not in accessible_ids:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Project not found or not accessible.",
            )
        scoped_project_ids = [project_id]
    else:
        scoped_project_ids = accessible_ids

    result = await run_bounded_sla_evaluation(
        db,
        organization_id=org_id,
        accessible_project_ids=scoped_project_ids,
        batch_size=200,
        max_batches=50,
        now=now,
    )
    return {
        "evaluated_tickets": result["tickets_scanned"],
        **result,
    }


@router.get("/policies", response_model=List[SLARead])
async def list_sla_policies(
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """
    List active SLA policy definitions for the user's organization from persisted
    WorkspaceSetting.sla_config, or system baseline definitions if unconfigured.
    """
    org_id = await _require_active_org_id(current_user, db)
    ws_setting = await _load_workspace_setting(db, org_id)
    sla_config = ws_setting.sla_config if ws_setting else None
    policy = resolve_effective_sla_policy(sla_config, ws_setting)

    if policy.configured:
        updated_at = (ws_setting.updated_at or ws_setting.created_at) if ws_setting else datetime.now(timezone.utc)
        out: List[Dict[str, Any]] = []
        for idx, (sev_key, sev_label) in enumerate(SEVERITY_META):
            resp_min = get_first_response_target_minutes(
                sev_key, sla_config=sla_config, allow_default_fallback=False
            )
            res_min = get_resolution_target_minutes(
                sev_key, sla_config=sla_config, allow_default_fallback=False
            )
            if resp_min is not None or res_min is not None:
                out.append(
                    {
                        "id": f"sla_p{idx}",
                        "name": f"P{idx} - {sev_label}",
                        "response_time_minutes": resp_min or 0,
                        "resolution_time_minutes": res_min or 0,
                        "is_default": False,
                        "created_at": updated_at,
                    }
                )
        if out:
            return out

    return DEFAULT_POLICIES


@router.post("/policies")
async def create_sla_policy(
    payload: Dict[str, Any],
    current_user: User = Depends(require_roles(["owner", "admin"])),
    db: AsyncSession = Depends(get_db),
):
    """Deprecated policy creation stub: use PATCH /api/v1/settings/sla."""
    raise HTTPException(
        status_code=status.HTTP_501_NOT_IMPLEMENTED,
        detail="Individual SLA policy creation is managed through PATCH /api/v1/settings/sla.",
    )


@router.put("/policies/{policy_id}")
async def update_sla_policy(
    policy_id: str,
    payload: Dict[str, Any],
    current_user: User = Depends(require_roles(["owner", "admin"])),
    db: AsyncSession = Depends(get_db),
):
    """Deprecated policy update stub: use PATCH /api/v1/settings/sla."""
    raise HTTPException(
        status_code=status.HTTP_501_NOT_IMPLEMENTED,
        detail="SLA policy updates are managed through PATCH /api/v1/settings/sla.",
    )


@router.delete("/policies/{policy_id}")
async def delete_sla_policy(
    policy_id: str,
    current_user: User = Depends(require_roles(["owner", "admin"])),
    db: AsyncSession = Depends(get_db),
):
    """Deprecated policy delete stub: use DELETE /api/v1/settings/sla."""
    raise HTTPException(
        status_code=status.HTTP_501_NOT_IMPLEMENTED,
        detail="SLA policy deletion is managed through DELETE /api/v1/settings/sla.",
    )
