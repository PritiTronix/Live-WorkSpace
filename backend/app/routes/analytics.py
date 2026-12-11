import io
import csv
from datetime import datetime, timezone, timedelta
from typing import Dict, Any, Optional, List
from fastapi import APIRouter, Depends, Query, HTTPException, status
from fastapi.responses import Response, StreamingResponse
from sqlalchemy import select, func, and_, or_, case
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from backend.app.core.config import settings

from backend.app.database import get_db
from backend.app.dependencies import get_current_active_user
from backend.app.models import Task, Ticket, Project, User, Membership, Organization, RCARecord
from backend.app.services.analytics_export import (
    build_analytics_csv,
    build_analytics_pdf,
    build_analytics_xlsx,
)
from backend.app.services.membership_auth import resolve_user_membership_context
from backend.app.services.project_auth import get_accessible_project_ids
from backend.app.schemas import (
    AnalyticsDashboardResponse,
    AnalyticsKPIMetrics,
    VelocityTrendResponse,
    VelocityTrendItem,
    SeverityDistributionItem,
    StatusDistributionItem,
    SquadSLAComplianceItem,
    EmployeeWorkloadItem,
    AnalyticsExportRequest,
)

router = APIRouter()


def _as_utc(dt: Optional[datetime]) -> Optional[datetime]:
    if dt is None:
        return None
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


def _format_duration(seconds: float) -> Optional[str]:
    if seconds is None or seconds < 0:
        return None
    hours = int(seconds // 3600)
    minutes = int((seconds % 3600) // 60)
    secs = int(seconds % 60)
    if hours > 0:
        return f"{hours}h {minutes}m"
    if minutes > 0:
        return f"{minutes}m {secs}s"
    return f"{secs}s"


def _format_duration_delta(diff_seconds: float) -> str:
    sign = "+" if diff_seconds >= 0 else "-"
    abs_sec = abs(diff_seconds)
    hours = int(abs_sec // 3600)
    minutes = int((abs_sec % 3600) // 60)
    secs = int(abs_sec % 60)
    if hours > 0:
        return f"{sign}{hours}h {minutes}m"
    if minutes > 0:
        return f"{sign}{minutes}m"
    return f"{sign}{secs}s"


@router.get("/summary")
async def get_analytics_summary(
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db)
) -> Dict[str, Any]:
    """Get high-level workspace performance analytics (organization scoped)."""
    user_res = None
    # current_user is injected directly
    org_id = current_user.organization_id if current_user else None

    if not org_id:
        return {
            "total_projects": 0,
            "total_tasks": 0,
            "tasks_completed": 0,
            "task_completion_rate": 0.0,
            "total_tickets": 0,
            "tickets_resolved": 0,
            "velocity_points": 0,
            "average_cycle_time_days": 0.0,
        }

    org_project_ids = await get_accessible_project_ids(
        db,
        current_user,
        organization_id=org_id,
        allow_org_admin=False,
    )

    if not org_project_ids:
        return {
            "total_projects": 0,
            "total_tasks": 0,
            "tasks_completed": 0,
            "task_completion_rate": 0.0,
            "total_tickets": 0,
            "tickets_resolved": 0,
            "velocity_points": 0,
            "average_cycle_time_days": 0.0,
        }

    task_agg = (
        await db.execute(
            select(
                func.count(Task.id).label("total_tasks"),
                func.coalesce(
                    func.sum(
                        case(
                            (func.lower(Task.status).in_(["done", "completed"]), 1),
                            else_=0,
                        )
                    ),
                    0,
                ).label("done_tasks"),
            ).where(Task.project_id.in_(org_project_ids))
        )
    ).one()
    total_tasks = int(task_agg.total_tasks or 0)
    done_tasks = int(task_agg.done_tasks or 0)
    completion_rate = round((done_tasks / total_tasks * 100), 1) if total_tasks > 0 else 0.0

    ticket_agg = (
        await db.execute(
            select(
                func.count(Ticket.id).label("total_tickets"),
                func.coalesce(
                    func.sum(
                        case(
                            (func.lower(Ticket.status).in_(["resolved", "closed"]), 1),
                            else_=0,
                        )
                    ),
                    0,
                ).label("resolved_tickets"),
            ).where(Ticket.project_id.in_(org_project_ids))
        )
    ).one()
    total_tickets = int(ticket_agg.total_tickets or 0)
    resolved_tickets = int(ticket_agg.resolved_tickets or 0)

    return {
        "total_projects": len(org_project_ids),
        "total_tasks": total_tasks,
        "tasks_completed": done_tasks,
        "task_completion_rate": completion_rate,
        "total_tickets": total_tickets,
        "tickets_resolved": resolved_tickets,
        "velocity_points": resolved_tickets * 5,
        "average_cycle_time_days": 0.0,
    }


@router.get("/dashboard", response_model=AnalyticsDashboardResponse)
async def get_analytics_dashboard(
    time_horizon: str = Query("30d", description="Time window: today, 7d, 30d, month"),
    project_id: Optional[str] = Query(None, description="Filter by project ID or 'all'"),
    severity: Optional[str] = Query(None, description="Filter by severity or 'all'"),
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db)
) -> AnalyticsDashboardResponse:
    """Retrieve verified organization-scoped analytics telemetry for Screen 1."""
    # 1. Fetch current user and org
    user_res = None
    # current_user is injected directly
    org_id = current_user.organization_id if current_user else None

    # Strict Tenant Isolation: if user has no org, return empty structure with zero fabricated data
    if not org_id:
        return AnalyticsDashboardResponse(
            window_label="No Organization Assigned",
            kpis=AnalyticsKPIMetrics(),
            velocity_trend=VelocityTrendResponse(),
            severity_distribution=[
                SeverityDistributionItem(key="blocker", label="Blocker (P0)", count=0, percentage=0.0),
                SeverityDistributionItem(key="critical", label="Critical (P1)", count=0, percentage=0.0),
                SeverityDistributionItem(key="major", label="Major (P2)", count=0, percentage=0.0),
                SeverityDistributionItem(key="minor", label="Minor (P3)", count=0, percentage=0.0),
            ],
            status_distribution=[
                StatusDistributionItem(key="open", label="Open Backlog", count=0, percentage=0.0),
                StatusDistributionItem(key="wip", label="In Progress", count=0, percentage=0.0),
                StatusDistributionItem(key="on_hold", label="On Hold", count=0, percentage=0.0),
                StatusDistributionItem(key="resolved", label="Resolved", count=0, percentage=0.0),
                StatusDistributionItem(key="closed", label="Closed", count=0, percentage=0.0),
            ],
            squad_sla=[],
            employees=[],
            total_employees=0
        )

    # 2. Get accessible organization projects (respecting restricted project isolation)
    org_project_ids = await get_accessible_project_ids(
        db,
        current_user,
        organization_id=org_id,
        allow_org_admin=False,
    )

    if not org_project_ids:
        return AnalyticsDashboardResponse(
            window_label="Empty Workspace",
            kpis=AnalyticsKPIMetrics(),
            velocity_trend=VelocityTrendResponse(),
            severity_distribution=[
                SeverityDistributionItem(key="blocker", label="Blocker (P0)", count=0, percentage=0.0),
                SeverityDistributionItem(key="critical", label="Critical (P1)", count=0, percentage=0.0),
                SeverityDistributionItem(key="major", label="Major (P2)", count=0, percentage=0.0),
                SeverityDistributionItem(key="minor", label="Minor (P3)", count=0, percentage=0.0),
            ],
            status_distribution=[
                StatusDistributionItem(key="open", label="Open Backlog", count=0, percentage=0.0),
                StatusDistributionItem(key="wip", label="In Progress", count=0, percentage=0.0),
                StatusDistributionItem(key="on_hold", label="On Hold", count=0, percentage=0.0),
                StatusDistributionItem(key="resolved", label="Resolved", count=0, percentage=0.0),
                StatusDistributionItem(key="closed", label="Closed", count=0, percentage=0.0),
            ],
            squad_sla=[],
            employees=[],
            total_employees=0
        )

    # 3. Calculate Date Windows for Current & Comparison Periods
    now = datetime.now(timezone.utc)
    if time_horizon == "today":
        window_duration = timedelta(days=1)
        window_label = "Past 24 Hours"
    elif time_horizon == "7d":
        window_duration = timedelta(days=7)
        window_label = "Last 7 Days"
    elif time_horizon == "month":
        start_of_month = datetime(now.year, now.month, 1, tzinfo=timezone.utc)
        window_duration = now - start_of_month
        window_label = "This Month"
    else:  # default "30d"
        window_duration = timedelta(days=30)
        window_label = "Last 30 Days"

    window_start = now - window_duration
    prev_window_start = window_start - window_duration

    # 4. Query all organization tickets scoped to accessible projects & comparison window
    t_query = select(Ticket).options(
        selectinload(Ticket.assignee),
        selectinload(Ticket.project)
    ).where(
        Ticket.project_id.in_(org_project_ids),
        Ticket.created_at >= prev_window_start,
    )

    if project_id and project_id != "all":
        t_query = t_query.where(Ticket.project_id == project_id)
    if severity and severity != "all":
        t_query = t_query.where(Ticket.severity == severity.lower())

    t_res = await db.execute(t_query)
    all_tickets = t_res.scalars().all()

    # Split into current period vs previous period (timezone-safe for both SQLite & Postgres)
    curr_tickets = [
        t for t in all_tickets
        if _as_utc(t.created_at) and _as_utc(t.created_at) >= window_start
    ]
    prev_tickets = [
        t for t in all_tickets
        if _as_utc(t.created_at) and prev_window_start <= _as_utc(t.created_at) < window_start
    ]

    total_tickets = len(curr_tickets)
    resolved_tickets = [t for t in curr_tickets if (t.status or "").lower() in ("resolved", "closed")]
    open_tickets = [t for t in curr_tickets if (t.status or "").lower() in ("open", "wip", "on_hold")]
    high_priority_backlog = [t for t in open_tickets if (t.severity or "").lower() in ("blocker", "critical")]

    completion_rate = round((len(resolved_tickets) / total_tickets * 100), 1) if total_tickets > 0 else 0.0

    # Real Delta calculation: Compare current period vs previous period
    if len(prev_tickets) > 0:
        total_tickets_delta_pct = round(((total_tickets - len(prev_tickets)) / len(prev_tickets) * 100), 1)
    else:
        total_tickets_delta_pct = None

    # SLA Adherence cannot be authoritatively calculated without a resolved_at timestamp
    # (updated_at advances on any subsequent ticket mutation). Return None.
    sla_adherence_pct = None

    # Calculate Mean First Reply for current & previous
    curr_first_replies = [
        (_as_utc(t.first_response_at) - _as_utc(t.created_at)).total_seconds()
        for t in curr_tickets
        if t.first_response_at and t.created_at and (_as_utc(t.first_response_at) - _as_utc(t.created_at)).total_seconds() >= 0
    ]
    prev_first_replies = [
        (_as_utc(t.first_response_at) - _as_utc(t.created_at)).total_seconds()
        for t in prev_tickets
        if t.first_response_at and t.created_at and (_as_utc(t.first_response_at) - _as_utc(t.created_at)).total_seconds() >= 0
    ]

    if curr_first_replies:
        curr_avg_reply_sec = sum(curr_first_replies) / len(curr_first_replies)
        avg_response_time = _format_duration(curr_avg_reply_sec)
        if prev_first_replies:
            prev_avg_reply_sec = sum(prev_first_replies) / len(prev_first_replies)
            avg_response_delta = _format_duration_delta(curr_avg_reply_sec - prev_avg_reply_sec)
        else:
            avg_response_delta = None
    else:
        avg_response_time = None
        avg_response_delta = None

    # Mean MTTR cannot be authoritatively calculated without a resolved_at timestamp.
    # (updated_at - created_at reflects the latest ticket modification rather than resolution time).
    avg_mttr = None
    avg_mttr_delta = None

    kpis = AnalyticsKPIMetrics(
        total_tickets=total_tickets,
        total_tickets_delta_pct=total_tickets_delta_pct,
        resolved_tickets=len(resolved_tickets),
        completion_rate=completion_rate,
        open_backlog=len(open_tickets),
        high_priority_backlog=len(high_priority_backlog),
        sla_adherence_pct=sla_adherence_pct,
        sla_target_pct=None,  # No configured SLA target percentage in database
        avg_response_time=avg_response_time,
        avg_response_delta=avg_response_delta,
        avg_mttr=avg_mttr,
        avg_mttr_delta=avg_mttr_delta,
    )

    # 5. Velocity Trend Calculation
    # Created ticket counts use authentic created_at timestamps.
    # Historical resolution timestamps are not recorded in the Ticket model;
    # do NOT fabricate resolution timestamps using updated_at.
    trend_items: List[VelocityTrendItem] = []
    if time_horizon == "today":
        for i in range(6):
            t_start = window_start + timedelta(hours=i * 4)
            t_end = t_start + timedelta(hours=4)
            c_cnt = sum(1 for t in curr_tickets if _as_utc(t.created_at) and t_start <= _as_utc(t.created_at) < t_end)
            trend_items.append(VelocityTrendItem(
                period_label=f"{t_start.strftime('%H:%M')}",
                created_count=c_cnt,
                resolved_count=None,
                target_sla=None
            ))
    elif time_horizon == "7d":
        for i in range(7):
            day = window_start + timedelta(days=i)
            day_end = day + timedelta(days=1)
            c_cnt = sum(1 for t in curr_tickets if _as_utc(t.created_at) and day <= _as_utc(t.created_at) < day_end)
            trend_items.append(VelocityTrendItem(
                period_label=day.strftime("%a"),
                created_count=c_cnt,
                resolved_count=None,
                target_sla=None
            ))
    else:
        interval_days = max(1, int(window_duration.days / 6))
        for i in range(6):
            b_start = window_start + timedelta(days=i * interval_days)
            b_end = b_start + timedelta(days=interval_days)
            c_cnt = sum(1 for t in curr_tickets if _as_utc(t.created_at) and b_start <= _as_utc(t.created_at) < b_end)
            trend_items.append(VelocityTrendItem(
                period_label=f"Wk {i+1} ({b_start.strftime('%b %d')})",
                created_count=c_cnt,
                resolved_count=None,
                target_sla=None
            ))

    # Net velocity ratio and sprint velocity change cannot be computed without authoritative resolution timestamps
    velocity_trend = VelocityTrendResponse(
        items=trend_items,
        baseline_threshold=None,
        net_velocity_ratio=None,
        sprint_velocity_pct=None
    )

    # 6. Severity Distribution (Real database counts)
    sev_counts = {"blocker": 0, "critical": 0, "major": 0, "minor": 0}
    for t in curr_tickets:
        sev = (t.severity or "major").lower()
        if sev in sev_counts:
            sev_counts[sev] += 1
        else:
            sev_counts["major"] += 1

    sev_labels = {
        "blocker": "Blocker (P0)",
        "critical": "Critical (P1)",
        "major": "Major (P2)",
        "minor": "Minor (P3)",
    }
    severity_distribution = [
        SeverityDistributionItem(
            key=k,
            label=sev_labels[k],
            count=cnt,
            percentage=round((cnt / total_tickets * 100), 1) if total_tickets > 0 else 0.0
        )
        for k, cnt in sev_counts.items()
    ]

    # 7. Status Distribution (Real database counts)
    stat_counts = {"open": 0, "wip": 0, "on_hold": 0, "resolved": 0, "closed": 0}
    for t in curr_tickets:
        st = (t.status or "open").lower()
        if st in stat_counts:
            stat_counts[st] += 1
        else:
            stat_counts["open"] += 1

    stat_labels = {
        "open": "Open Backlog",
        "wip": "In Progress",
        "on_hold": "On Hold",
        "resolved": "Resolved",
        "closed": "Closed",
    }
    status_distribution = [
        StatusDistributionItem(
            key=k,
            label=stat_labels[k],
            count=cnt,
            percentage=round((cnt / total_tickets * 100), 1) if total_tickets > 0 else 0.0
        )
        for k, cnt in stat_counts.items()
    ]

    # 8. Squad SLA Compliance: Return empty list because no Squad entity/SLA target exists in DB (F-01)
    squad_sla: List[SquadSLAComplianceItem] = []

    # 9. Employee Workload Table (Derived strictly from active memberships & accessible ticket assignments)
    mem_users = (
        await db.execute(
            select(User)
            .join(Membership, Membership.user_id == User.id)
            .where(
                User.is_active.is_(True),
                Membership.organization_id == org_id,
                Membership.status == "active",
            )
            .limit(15)
        )
    ).scalars().all()
    org_users_map = {u.id: u for u in mem_users}
    if getattr(settings, "LEGACY_MEMBERSHIP_FALLBACK_ENABLED", False) and len(org_users_map) < 15:
        susp_user_ids = set(
            (
                await db.execute(
                    select(Membership.user_id).where(
                        Membership.organization_id == org_id,
                        Membership.status != "active",
                    )
                )
            ).scalars().all()
        )
        legacy_users = (
            await db.execute(
                select(User).where(User.organization_id == org_id, User.is_active.is_(True)).limit(15)
            )
        ).scalars().all()
        for u in legacy_users:
            if u.id not in org_users_map and u.id not in susp_user_ids:
                org_users_map[u.id] = u
    org_users = list(org_users_map.values())

    employees: List[EmployeeWorkloadItem] = []
    for u in org_users[:15]:
        u_tickets = [t for t in curr_tickets if t.assignee_id == u.id]
        u_resolved = [t for t in u_tickets if (t.status or "").lower() in ("resolved", "closed")]
        u_active = [t for t in u_tickets if (t.status or "").lower() in ("open", "wip", "on_hold")]
        res_count = len(u_resolved)

        # MTTR and SLA adherence are unavailable because authoritative resolution timestamps are not recorded
        u_mean_mttr = None
        u_sla = None

        employees.append(EmployeeWorkloadItem(
            user_id=u.id,
            name=u.full_name or "Engineer",
            role=u.title or u.role or "Member",
            avatar_url=u.avatar_url,
            squad=u.department or "General",
            resolved_count=res_count,
            mean_mttr=u_mean_mttr,
            sla_adherence=u_sla,
            active_tickets=len(u_active),
            active_capacity=None,  # No synthetic capacity percentages
            capacity_status=None
        ))

    return AnalyticsDashboardResponse(
        window_label=window_label,
        kpis=kpis,
        velocity_trend=velocity_trend,
        severity_distribution=severity_distribution,
        status_distribution=status_distribution,
        squad_sla=squad_sla,
        employees=employees,
        total_employees=len(employees)
    )


@router.post("/export")
async def export_analytics_report(
    req: AnalyticsExportRequest,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Generate and stream authorized organization-scoped analytics report in CSV, XLSX, or PDF format."""
    fmt = (req.format or "csv").strip().lower()
    if fmt not in ("csv", "xlsx", "pdf"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Export format '{req.format}' is not supported. Supported formats: csv, xlsx, pdf",
        )

    report_type = (req.report_type or "full").strip().lower()
    if report_type not in ("full", "tickets", "sla_rca", "workload"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Report type '{req.report_type}' is not supported. Supported types: full, tickets, sla_rca, workload",
        )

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
    org_id = auth_ctx.organization_id

    org_row = (await db.execute(select(Organization).where(Organization.id == org_id))).scalar_one_or_none()
    organization_name = org_row.name if org_row else "Workspace"

    org_project_ids = await get_accessible_project_ids(
        db,
        current_user,
        organization_id=org_id,
        allow_org_admin=False,
    )

    if req.project_id and req.project_id != "all":
        if req.project_id not in org_project_ids:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Project not found or not accessible.",
            )

    now = datetime.now(timezone.utc)
    horizon = (req.time_horizon or "30d").strip().lower()
    window_start: Optional[datetime] = None
    window_label = "Last 30 Days"
    if horizon == "today":
        window_start = now - timedelta(days=1)
        window_label = "Past 24 Hours"
    elif horizon == "7d":
        window_start = now - timedelta(days=7)
        window_label = "Last 7 Days"
    elif horizon == "month":
        window_start = datetime(now.year, now.month, 1, tzinfo=timezone.utc)
        window_label = "This Month"
    elif horizon == "all":
        window_start = None
        window_label = "All Time"
    else:
        window_start = now - timedelta(days=30)
        window_label = "Last 30 Days"

    date_from = _as_utc(req.date_from)
    date_to = _as_utc(req.date_to)
    if date_from and date_to and date_from > date_to:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid date range: date_from must be earlier than date_to.",
        )

    EXPORT_MAX_TICKETS = 5000
    tickets: List[Ticket] = []
    export_truncated = False
    if org_project_ids:
        t_query = (
            select(Ticket)
            .options(selectinload(Ticket.assignee), selectinload(Ticket.project))
            .where(Ticket.project_id.in_(org_project_ids))
            .order_by(Ticket.created_at.desc(), Ticket.id.asc())
        )
        if req.project_id and req.project_id != "all":
            t_query = t_query.where(Ticket.project_id == req.project_id)
        if req.severity and req.severity != "all":
            t_query = t_query.where(Ticket.severity == req.severity.lower())

        effective_start = date_from or window_start
        if effective_start is not None:
            t_query = t_query.where(Ticket.created_at >= effective_start)
        if date_to is not None:
            t_query = t_query.where(Ticket.created_at <= date_to)

        t_res = await db.execute(t_query.limit(EXPORT_MAX_TICKETS + 1))
        rows = t_res.scalars().all()
        if len(rows) > EXPORT_MAX_TICKETS:
            export_truncated = True
            tickets = list(rows[:EXPORT_MAX_TICKETS])
        else:
            tickets = list(rows)

    # Load linked RCA records for filtered tickets when RCA audit is included
    rca_by_ticket: Dict[str, RCARecord] = {}
    if tickets and (req.include_rca_breakdown or report_type in ("full", "sla_rca")):
        ticket_ids = [t.id for t in tickets]
        rca_res = await db.execute(select(RCARecord).where(RCARecord.ticket_id.in_(ticket_ids)))
        for rca in rca_res.scalars().all():
            rca_by_ticket[rca.ticket_id] = rca

    # Compute KPI & distribution summaries from authorized tickets
    total_tickets = len(tickets)
    resolved_tickets = [t for t in tickets if (t.status or "").lower() in ("resolved", "closed")]
    open_tickets = [t for t in tickets if (t.status or "").lower() in ("open", "wip", "on_hold")]
    high_priority_backlog = [t for t in open_tickets if (t.severity or "").lower() in ("blocker", "critical")]
    completion_rate = round((len(resolved_tickets) / total_tickets * 100), 1) if total_tickets > 0 else 0.0
    first_replies = [
        (_as_utc(t.first_response_at) - _as_utc(t.created_at)).total_seconds()
        for t in tickets
        if t.first_response_at and t.created_at and (_as_utc(t.first_response_at) - _as_utc(t.created_at)).total_seconds() >= 0
    ]
    avg_response_time = _format_duration(sum(first_replies) / len(first_replies)) if first_replies else None
    kpis_dict = {
        "total_tickets": total_tickets,
        "resolved_tickets": len(resolved_tickets),
        "completion_rate": completion_rate,
        "open_backlog": len(open_tickets),
        "high_priority_backlog": len(high_priority_backlog),
        "avg_response_time": avg_response_time,
    }

    sev_counts = {"blocker": 0, "critical": 0, "major": 0, "minor": 0}
    stat_counts = {"open": 0, "wip": 0, "on_hold": 0, "resolved": 0, "closed": 0}
    for t in tickets:
        sv = (t.severity or "major").lower()
        sev_counts[sv if sv in sev_counts else "major"] += 1
        st = (t.status or "open").lower()
        stat_counts[st if st in stat_counts else "open"] += 1

    severity_dist = [
        {"label": lbl, "count": sev_counts[k], "percentage": round((sev_counts[k] / total_tickets * 100), 1) if total_tickets else 0.0}
        for k, lbl in (("blocker", "Blocker (P0)"), ("critical", "Critical (P1)"), ("major", "Major (P2)"), ("minor", "Minor (P3)"))
    ]
    status_dist = [
        {"label": lbl, "count": stat_counts[k], "percentage": round((stat_counts[k] / total_tickets * 100), 1) if total_tickets else 0.0}
        for k, lbl in (("open", "Open Backlog"), ("wip", "In Progress"), ("on_hold", "On Hold"), ("resolved", "Resolved"), ("closed", "Closed"))
    ]

    workload_rows: List[Dict[str, Any]] = []
    if req.include_workload_charts or report_type == "workload":
        mem_users = (
            await db.execute(
                select(User)
                .join(Membership, Membership.user_id == User.id)
                .where(
                    User.is_active.is_(True),
                    Membership.organization_id == org_id,
                    Membership.status == "active",
                )
                .order_by(User.full_name.asc())
                .limit(50)
            )
        ).scalars().all()
        for u in mem_users:
            u_tickets = [t for t in tickets if t.assignee_id == u.id]
            u_res = [t for t in u_tickets if (t.status or "").lower() in ("resolved", "closed")]
            u_act = [t for t in u_tickets if (t.status or "").lower() in ("open", "wip", "on_hold")]
            workload_rows.append(
                {
                    "name": u.display_name or u.full_name or "Member",
                    "role": u.title or u.role or "Member",
                    "squad": u.department or "General",
                    "resolved_count": len(u_res),
                    "active_tickets": len(u_act),
                }
            )

    project_filter_label = "All Accessible Projects"
    if req.project_id and req.project_id != "all":
        proj_obj = next((t.project for t in tickets if t.project_id == req.project_id and t.project), None)
        project_filter_label = proj_obj.name if proj_obj else req.project_id
    sev_filter_label = req.severity.upper() if req.severity and req.severity != "all" else "All Severities"
    filters_label = f"Project: {project_filter_label} | Severity: {sev_filter_label}"
    if date_from or date_to:
        filters_label += f" | Range: {date_from.date().isoformat() if date_from else '...'} to {date_to.date().isoformat() if date_to else '...'}"
    if export_truncated:
        filters_label += f" | Capped at {EXPORT_MAX_TICKETS} tickets"

    generator_name = current_user.display_name or current_user.full_name or current_user.email
    timestamp_slug = now.strftime("%Y%m%d-%H%M%S")

    if fmt == "csv":
        content_bytes = build_analytics_csv(
            organization_name=organization_name,
            generated_by=generator_name,
            generated_at=now,
            report_type=report_type,
            window_label=window_label,
            filters_label=filters_label,
            kpis=kpis_dict,
            workload_rows=workload_rows,
            tickets=tickets,
            rca_by_ticket=rca_by_ticket,
            include_sla_audit=req.include_sla_audit,
            include_rca_breakdown=req.include_rca_breakdown,
            include_workload_charts=req.include_workload_charts,
        )
        filename = f"analytics-{report_type}-{timestamp_slug}.csv"
        return Response(
            content=content_bytes,
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )

    if fmt == "xlsx":
        content_bytes = build_analytics_xlsx(
            organization_name=organization_name,
            generated_by=generator_name,
            generated_at=now,
            report_type=report_type,
            window_label=window_label,
            filters_label=filters_label,
            kpis=kpis_dict,
            severity_dist=severity_dist,
            status_dist=status_dist,
            workload_rows=workload_rows,
            tickets=tickets,
            rca_by_ticket=rca_by_ticket,
            include_sla_audit=req.include_sla_audit,
            include_rca_breakdown=req.include_rca_breakdown,
            include_workload_charts=req.include_workload_charts,
        )
        filename = f"analytics-{report_type}-{timestamp_slug}.xlsx"
        return Response(
            content=content_bytes,
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )

    content_bytes = build_analytics_pdf(
        organization_name=organization_name,
        generated_by=generator_name,
        generated_at=now,
        report_type=report_type,
        window_label=window_label,
        filters_label=filters_label,
        kpis=kpis_dict,
        workload_rows=workload_rows,
        tickets=tickets,
        rca_by_ticket=rca_by_ticket,
        include_sla_audit=req.include_sla_audit,
        include_rca_breakdown=req.include_rca_breakdown,
        include_workload_charts=req.include_workload_charts,
    )
    filename = f"analytics-{report_type}-{timestamp_slug}.pdf"
    return Response(
        content=content_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )
