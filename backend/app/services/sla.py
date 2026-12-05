"""
SLA Service — Centralized Service Level Agreement & Breach Calculations.
Enterprise multi-tenant implementation providing a single shared source of truth
for active SLA breach evaluation across the entire platform.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Optional, NamedTuple, Any, Dict
import json


def format_overrun_duration(seconds: int) -> str:
    """
    Format overrun duration in seconds to a human-readable string.
    Examples: '45s', '12m', '2h 15m', '3d 4h'.
    """
    if seconds < 0:
        return "0m"
    days = seconds // 86400
    hours = (seconds % 86400) // 3600
    minutes = (seconds % 3600) // 60

    if days > 0:
        return f"{days}d {hours}h" if hours > 0 else f"{days}d"
    if hours > 0:
        return f"{hours}h {minutes}m" if minutes > 0 else f"{hours}h"
    if minutes > 0:
        return f"{minutes}m"
    return f"{seconds}s"


class TicketBreachInfo(NamedTuple):
    is_breached: bool
    breached_at: Optional[datetime]
    overrun_duration: Optional[str]
    overrun_seconds: Optional[int]


def check_ticket_sla_breach(ticket: Any, now: Optional[datetime] = None) -> TicketBreachInfo:
    """
    Unified definition of 'active SLA breach':
    The ticket's SLA deadline is in the past and its status is not resolved or closed.

    Returns breach fields per ticket:
    - is_breached: bool
    - breached_at: Optional[datetime] (the exact deadline timestamp when breach started)
    - overrun_duration: Optional[str] (e.g. '2h 15m')
    - overrun_seconds: Optional[int] (raw elapsed seconds since breach)
    """
    if now is None:
        now = datetime.now(timezone.utc)
    elif not now.tzinfo:
        now = now.replace(tzinfo=timezone.utc)

    status = (getattr(ticket, "status", None) or "").lower()
    if status in ("resolved", "closed"):
        return TicketBreachInfo(
            is_breached=False,
            breached_at=None,
            overrun_duration=None,
            overrun_seconds=None,
        )

    deadline = getattr(ticket, "deadline", None)
    if deadline is None:
        return TicketBreachInfo(
            is_breached=False,
            breached_at=None,
            overrun_duration=None,
            overrun_seconds=None,
        )

    dl = deadline if deadline.tzinfo else deadline.replace(tzinfo=timezone.utc)
    if dl < now:
        diff_seconds = max(0, int((now - dl).total_seconds()))
        return TicketBreachInfo(
            is_breached=True,
            breached_at=dl,
            overrun_duration=format_overrun_duration(diff_seconds),
            overrun_seconds=diff_seconds,
        )

    return TicketBreachInfo(
        is_breached=False,
        breached_at=None,
        overrun_duration=None,
        overrun_seconds=None,
    )


def is_active_sla_breach(ticket: Any, now: Optional[datetime] = None) -> bool:
    """
    Unified boolean helper: returns True if ticket is currently in active SLA breach.
    Deadline is in the past and status is not resolved or closed.
    """
    return check_ticket_sla_breach(ticket, now).is_breached


class TicketAckInfo(NamedTuple):
    ack_status: str
    is_overdue: bool
    awaiting_seconds: int
    limit_minutes: Optional[int]


def _parse_sla_config_dict(sla_config: Any) -> Dict[str, Any]:
    if not sla_config:
        return {}
    if isinstance(sla_config, dict):
        return sla_config
    if isinstance(sla_config, str):
        try:
            parsed = json.loads(sla_config)
            return parsed if isinstance(parsed, dict) else {}
        except Exception:
            return {}
    return {}


def get_first_response_target_minutes(
    severity: Optional[str],
    sla_config: Any = None,
    default_minutes: Optional[int] = None,
) -> Optional[int]:
    """
    Resolve the SLA first-response target in minutes for a ticket severity.
    1. Organization WorkspaceSetting.sla_config (when configured=True)
    2. Default SLA policies (sla_p0..sla_p3)
    3. Configured fallback setting TICKET_ACK_DEFAULT_MINUTES (no hardcoded fallback)
    """
    sev = (severity or "").strip().lower()
    cfg = _parse_sla_config_dict(sla_config)
    if cfg.get("configured") is not False and isinstance(cfg.get("targets"), dict):
        target = cfg["targets"].get(sev)
        if isinstance(target, dict) and target.get("response_value") is not None:
            try:
                val = int(target.get("response_value", 0))
                unit = str(target.get("response_unit", "minutes")).lower()
                if val > 0:
                    if unit == "hours":
                        return val * 60
                    if unit == "days":
                        return val * 1440
                    return val
            except (TypeError, ValueError):
                pass

    from backend.app.routes.sla import DEFAULT_POLICIES

    policy_id_by_sev = {
        "blocker": "sla_p0",
        "critical": "sla_p1",
        "major": "sla_p2",
        "minor": "sla_p3",
    }
    target_policy_id = policy_id_by_sev.get(sev)
    if target_policy_id:
        for policy in DEFAULT_POLICIES:
            if policy.get("id") == target_policy_id and policy.get("response_time_minutes"):
                return int(policy["response_time_minutes"])

    if default_minutes is not None:
        try:
            dm = int(default_minutes)
            if dm > 0:
                return dm
        except (TypeError, ValueError):
            pass

    return None


def compute_ticket_ack_info(
    ticket: Any,
    limit_minutes: Optional[int] = None,
    sla_config: Any = None,
    default_minutes: Optional[int] = None,
    now: Optional[datetime] = None,
) -> TicketAckInfo:
    """
    Compute awaiting_seconds and is_overdue for a ticket in pending acknowledgment.
    """
    if now is None:
        now = datetime.now(timezone.utc)
    elif not now.tzinfo:
        now = now.replace(tzinfo=timezone.utc)

    ack_status = (getattr(ticket, "ack_status", None) or "accepted").lower()
    status = (getattr(ticket, "status", None) or "").lower()
    assignee_id = getattr(ticket, "assignee_id", None)
    assigned_at = getattr(ticket, "assigned_at", None)

    eff_limit = limit_minutes
    if eff_limit is None:
        eff_limit = getattr(ticket, "_ack_limit_minutes", None)
    if eff_limit is None:
        if default_minutes is None:
            from backend.app.core.config import settings
            default_minutes = getattr(settings, "TICKET_ACK_DEFAULT_MINUTES", None)
        eff_limit = get_first_response_target_minutes(
            getattr(ticket, "severity", None),
            sla_config=sla_config,
            default_minutes=default_minutes,
        )

    if ack_status != "pending" or not assignee_id or not assigned_at or status in ("resolved", "closed"):
        return TicketAckInfo(
            ack_status=ack_status,
            is_overdue=False,
            awaiting_seconds=0,
            limit_minutes=eff_limit,
        )

    assigned_dt = assigned_at if assigned_at.tzinfo else assigned_at.replace(tzinfo=timezone.utc)
    awaiting_seconds = max(0, int((now - assigned_dt).total_seconds()))
    is_overdue = bool(eff_limit is not None and eff_limit > 0 and awaiting_seconds >= (eff_limit * 60))

    return TicketAckInfo(
        ack_status=ack_status,
        is_overdue=is_overdue,
        awaiting_seconds=awaiting_seconds,
        limit_minutes=eff_limit,
    )
