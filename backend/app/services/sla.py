"""
SLA Service — Centralized Service Level Agreement & Breach Calculations.
Enterprise multi-tenant implementation providing a single shared source of truth
for active SLA breach evaluation, working-hours/timezone/holiday deadline math,
on-hold pause accounting, and dual-timer (response + resolution) status across
the entire platform.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date, datetime, time as dt_time, timedelta, timezone, tzinfo
from typing import Any, Dict, Iterable, List, NamedTuple, Optional, Set, Tuple
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
import json

from sqlalchemy import inspect as sa_inspect


# Centralized SLA Threshold Rules (preserving approved docs/workflows/SLA_WORKFLOW.md rules:
# Normal >25% remaining (<75% consumed), Warning 10-25% remaining (75-90% consumed),
# Urgent <10% remaining (>=90% consumed), Breach 100% consumed).
DEFAULT_WARNING_CONSUMED_PCT = 75
DEFAULT_URGENT_CONSUMED_PCT = 90
BREACH_CONSUMED_PCT = 100
DEFAULT_WARNING_THRESHOLD_PCT = 100 - DEFAULT_WARNING_CONSUMED_PCT  # Remaining % alias (25)
URGENT_AT_RISK_SECONDS = 15 * 60    # Fallback when total target window is unknown
FALLBACK_APPROACHING_SECONDS = 60 * 60  # Fallback warning window when total target duration is unknown

SEVERITY_TO_DEFAULT_POLICY_ID = {
    "blocker": "sla_p0",
    "critical": "sla_p1",
    "major": "sla_p2",
    "minor": "sla_p3",
}


def _as_utc(dt: Optional[datetime]) -> Optional[datetime]:
    if dt is None:
        return None
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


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


def format_duration_compact(seconds: Optional[int]) -> Optional[str]:
    """Format a non-negative duration in seconds cleanly for UI/metrics."""
    if seconds is None or seconds < 0:
        return None
    return format_overrun_duration(int(seconds))


class TicketBreachInfo(NamedTuple):
    is_breached: bool
    breached_at: Optional[datetime]
    overrun_duration: Optional[str]
    overrun_seconds: Optional[int]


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


@dataclass
class EffectiveSLAPolicy:
    configured: bool
    working_schedule: str
    timezone_name: str
    tz: tzinfo
    is_business_hours: bool
    business_start_hour: int = 8
    business_end_hour: int = 18
    working_days: Set[int] = field(default_factory=lambda: {0, 1, 2, 3, 4})  # Mon-Fri
    holidays: Set[date] = field(default_factory=set)
    pause_on_hold: bool = True
    targets: Dict[str, Any] = field(default_factory=dict)
    escalation_rules: List[Dict[str, Any]] = field(default_factory=list)
    warning_consumed_pct: int = DEFAULT_WARNING_CONSUMED_PCT
    urgent_consumed_pct: int = DEFAULT_URGENT_CONSUMED_PCT
    warning_threshold_pct: int = DEFAULT_WARNING_THRESHOLD_PCT
    warning_threshold_is_default: bool = True
    policy_source: str = "workspace"
    project_sla_tier: Optional[str] = None
    raw_holidays: List[Any] = field(default_factory=list)
    explicitly_disabled: bool = False


def build_sla_policy_snapshot(policy: "EffectiveSLAPolicy") -> str:
    """Serialize an immutable EffectiveSLAPolicy snapshot JSON string for Ticket.sla_policy_snapshot."""
    payload = {
        "configured": policy.configured,
        "policy_source": policy.policy_source,
        "project_sla_tier": policy.project_sla_tier,
        "working_schedule": policy.working_schedule,
        "timezone": policy.timezone_name,
        "holidays": policy.raw_holidays or sorted(d.isoformat() for d in policy.holidays),
        "pause_on_hold": policy.pause_on_hold,
        "targets": policy.targets,
        "thresholds": {
            "warning_consumed_pct": policy.warning_consumed_pct,
            "urgent_consumed_pct": policy.urgent_consumed_pct,
            "breach_consumed_pct": BREACH_CONSUMED_PCT,
            "is_default": policy.warning_threshold_is_default,
        },
    }
    return json.dumps(payload)


def parse_and_validate_sla_thresholds(
    raw_thresholds: Any,
    *,
    strict: bool = False,
) -> Tuple[int, int, bool]:
    """
    Validate and normalize warning/urgent consumed percentage thresholds.
    Preserves approved defaults (Warning 75% consumed / 25% remaining, Urgent 90% consumed).
    Returns (warning_consumed_pct, urgent_consumed_pct, is_default).
    """
    if not isinstance(raw_thresholds, dict) or not raw_thresholds:
        return DEFAULT_WARNING_CONSUMED_PCT, DEFAULT_URGENT_CONSUMED_PCT, True

    raw_warn = raw_thresholds.get("warning_consumed_pct")
    if raw_warn is None and raw_thresholds.get("warning_threshold_pct") is not None:
        # Backward-compat support for remaining-% notation when passed explicitly
        try:
            rem_pct = int(raw_thresholds["warning_threshold_pct"])
            raw_warn = 100 - rem_pct
        except (TypeError, ValueError):
            if strict:
                raise ValueError("warning_threshold_pct must be an integer between 1 and 98.")
            return DEFAULT_WARNING_CONSUMED_PCT, DEFAULT_URGENT_CONSUMED_PCT, True

    raw_urg = raw_thresholds.get("urgent_consumed_pct")
    has_custom = raw_warn is not None or raw_urg is not None
    if not has_custom:
        return DEFAULT_WARNING_CONSUMED_PCT, DEFAULT_URGENT_CONSUMED_PCT, True

    try:
        warn_val = int(raw_warn) if raw_warn is not None else DEFAULT_WARNING_CONSUMED_PCT
        urg_val = int(raw_urg) if raw_urg is not None else DEFAULT_URGENT_CONSUMED_PCT
    except (TypeError, ValueError):
        if strict:
            raise ValueError("SLA thresholds must be valid integers.")
        return DEFAULT_WARNING_CONSUMED_PCT, DEFAULT_URGENT_CONSUMED_PCT, True

    if warn_val < 1 or warn_val > 98:
        if strict:
            raise ValueError("warning_consumed_pct must be between 1 and 98.")
        return DEFAULT_WARNING_CONSUMED_PCT, DEFAULT_URGENT_CONSUMED_PCT, True
    if urg_val < 2 or urg_val > 99:
        if strict:
            raise ValueError("urgent_consumed_pct must be between 2 and 99.")
        return DEFAULT_WARNING_CONSUMED_PCT, DEFAULT_URGENT_CONSUMED_PCT, True
    if warn_val >= urg_val:
        if strict:
            raise ValueError("warning_consumed_pct must be strictly less than urgent_consumed_pct (< 100%).")
        return DEFAULT_WARNING_CONSUMED_PCT, DEFAULT_URGENT_CONSUMED_PCT, True

    return warn_val, urg_val, False


def resolve_effective_sla_policy(
    sla_config: Any = None,
    workspace_setting: Any = None,
    project: Any = None,
    project_sla_policy: Any = None,
    policy_source_override: Optional[str] = None,
) -> EffectiveSLAPolicy:
    """
    Resolve effective SLA policy parameters from ProjectSLAPolicy (if project_specific)
    or WorkspaceSetting + sla_config JSON (inheriting workspace policy by default).
    """
    if isinstance(sla_config, EffectiveSLAPolicy):
        return sla_config

    proj_tier = getattr(project, "sla_tier", None) if project is not None else None
    proj_mode = (getattr(project, "sla_policy_mode", None) or "inherit_workspace").lower() if project is not None else "inherit_workspace"

    # Determine if project override applies (takes precedence over workspace sla_config unless caller overrides source)
    effective_source = policy_source_override or "workspace"
    raw_cfg = sla_config if policy_source_override else None
    if raw_cfg is None and proj_mode == "project_specific":
        proj_pol = project_sla_policy
        if proj_pol is None and project is not None:
            try:
                if "sla_policy" not in sa_inspect(project).unloaded:
                    proj_pol = getattr(project, "sla_policy", None)
            except Exception:
                proj_pol = getattr(project, "sla_policy", None)
        if proj_pol is not None:
            proj_raw = getattr(proj_pol, "sla_config", None) if not isinstance(proj_pol, (dict, str)) else proj_pol
            parsed_proj = _parse_sla_config_dict(proj_raw)
            if parsed_proj:
                raw_cfg = parsed_proj
                effective_source = "project"

    if raw_cfg is None:
        raw_cfg = sla_config
    if raw_cfg is None and workspace_setting is not None:
        raw_cfg = getattr(workspace_setting, "sla_config", None)

    cfg = _parse_sla_config_dict(raw_cfg)
    if cfg.get("policy_source") in ("workspace", "project") and not policy_source_override:
        effective_source = cfg["policy_source"]

    configured = bool(cfg and cfg.get("configured") is True)
    working_schedule = (
        cfg.get("working_schedule")
        or (getattr(workspace_setting, "working_schedule", None) if workspace_setting is not None else None)
        or "24x7 Continuous Tier-1 Operations"
    )
    tz_name = (
        cfg.get("timezone")
        or (getattr(workspace_setting, "timezone", None) if workspace_setting is not None else None)
        or "UTC"
    )
    try:
        tz = ZoneInfo(str(tz_name).strip() or "UTC")
        tz_clean = str(tz_name).strip() or "UTC"
    except (ZoneInfoNotFoundError, Exception):
        try:
            tz = ZoneInfo("UTC")
        except (ZoneInfoNotFoundError, Exception):
            tz = timezone.utc
        tz_clean = "UTC"

    sched_lower = str(working_schedule).lower()
    is_business_hours = ("standard business" in sched_lower) or ("business hours" in sched_lower)

    holidays: Set[date] = set()
    raw_holidays = cfg.get("holidays") if isinstance(cfg.get("holidays"), list) else []
    for item in raw_holidays:
        date_str = item.get("date") if isinstance(item, dict) else (str(item) if item else None)
        if date_str:
            try:
                holidays.add(date.fromisoformat(str(date_str).strip()[:10]))
            except ValueError:
                pass

    if "pause_on_hold" in cfg and cfg["pause_on_hold"] is not None:
        pause_on_hold = bool(cfg["pause_on_hold"])
    elif workspace_setting is not None and getattr(workspace_setting, "pause_on_hold", None) is not None:
        pause_on_hold = bool(getattr(workspace_setting, "pause_on_hold"))
    else:
        pause_on_hold = True

    targets = cfg.get("targets") if isinstance(cfg.get("targets"), dict) else {}
    escalation_rules = cfg.get("escalation_rules") if isinstance(cfg.get("escalation_rules"), list) else []
    warn_consumed, urg_consumed, is_default_thresh = parse_and_validate_sla_thresholds(
        cfg.get("thresholds"), strict=False
    )

    return EffectiveSLAPolicy(
        configured=configured,
        working_schedule=str(working_schedule),
        timezone_name=tz_clean,
        tz=tz,
        is_business_hours=is_business_hours,
        holidays=holidays,
        pause_on_hold=pause_on_hold,
        targets=targets,
        escalation_rules=escalation_rules,
        warning_consumed_pct=warn_consumed,
        urgent_consumed_pct=urg_consumed,
        warning_threshold_pct=max(1, 100 - warn_consumed),
        warning_threshold_is_default=is_default_thresh,
        policy_source=effective_source,
        project_sla_tier=proj_tier,
        raw_holidays=raw_holidays,
        explicitly_disabled=(cfg.get("configured") is False),
    )


def resolve_effective_sla_policy_for_ticket(
    ticket: Any,
    sla_config: Any = None,
    workspace_setting: Any = None,
    project_sla_policy: Any = None,
    *,
    use_snapshot: bool = True,
) -> EffectiveSLAPolicy:
    """
    Resolve effective SLA policy for a ticket.
    1. If `ticket.sla_policy_snapshot` exists and `use_snapshot=True`, honors frozen snapshot so
       policy edits never alter historical ticket SLA evaluation.
    2. Otherwise falls back to project override (when project_specific) or workspace policy.
    """
    project = None
    try:
        if ticket is not None and "project" not in sa_inspect(ticket).unloaded:
            project = getattr(ticket, "project", None)
    except Exception:
        project = getattr(ticket, "project", None) if ticket is not None else None

    if use_snapshot and ticket is not None:
        raw_snap = getattr(ticket, "sla_policy_snapshot", None)
        snap_dict = _parse_sla_config_dict(raw_snap)
        if snap_dict:
            return resolve_effective_sla_policy(
                sla_config=snap_dict,
                workspace_setting=workspace_setting,
                project=project,
                policy_source_override=snap_dict.get("policy_source") or "workspace",
            )

    return resolve_effective_sla_policy(
        sla_config=sla_config,
        workspace_setting=workspace_setting,
        project=project,
        project_sla_policy=project_sla_policy,
    )


def _target_to_minutes(target: Any, value_key: str, unit_key: str, minutes_key: str) -> Optional[int]:
    if not isinstance(target, dict):
        return None
    if target.get(value_key) is not None:
        try:
            val = int(target.get(value_key, 0))
            unit = str(target.get(unit_key, "minutes")).lower()
            if val > 0:
                if unit == "hours":
                    return val * 60
                if unit == "days":
                    return val * 1440
                return val
        except (TypeError, ValueError):
            pass
    if target.get(minutes_key) is not None:
        try:
            m = int(target.get(minutes_key, 0))
            if m > 0:
                return m
        except (TypeError, ValueError):
            pass
    return None


def get_acknowledgment_target_minutes(
    severity: Optional[str],
    sla_config: Any = None,
    default_minutes: Optional[int] = None,
) -> Optional[int]:
    """
    Resolve the Assignment Acknowledgment SLA target in minutes independently from First-Response SLA.
    - Reads explicit `ack_value` / `ack_unit` / `ack_minutes` on the effective SLA policy target.
    - Falls back ONLY to explicit `default_minutes` (e.g. configured TICKET_ACK_DEFAULT_MINUTES).
    - Never fabricates defaults or borrows response_value when ack target is unconfigured.
    """
    sev = (severity or "").strip().lower()
    if isinstance(sla_config, EffectiveSLAPolicy):
        if not sla_config.explicitly_disabled and isinstance(sla_config.targets, dict):
            mins = _target_to_minutes(
                sla_config.targets.get(sev),
                "ack_value",
                "ack_unit",
                "ack_minutes",
            )
            if mins is not None:
                return mins
    else:
        cfg = _parse_sla_config_dict(sla_config)
        if cfg.get("configured") is not False and isinstance(cfg.get("targets"), dict):
            mins = _target_to_minutes(
                cfg["targets"].get(sev),
                "ack_value",
                "ack_unit",
                "ack_minutes",
            )
            if mins is not None:
                return mins

    if default_minutes is not None:
        try:
            dm = int(default_minutes)
            if dm > 0:
                return dm
        except (TypeError, ValueError):
            pass

    return None


def get_first_response_target_minutes(
    severity: Optional[str],
    sla_config: Any = None,
    default_minutes: Optional[int] = None,
    *,
    allow_default_fallback: bool = True,
) -> Optional[int]:
    """
    Resolve the SLA first-response target in minutes for a ticket severity.
    1. Organization WorkspaceSetting.sla_config (when configured != False)
    2. Default SLA policies (sla_p0..sla_p3) when allow_default_fallback is True
    3. Configured fallback setting TICKET_ACK_DEFAULT_MINUTES (when provided)
    """
    sev = (severity or "").strip().lower()
    if isinstance(sla_config, EffectiveSLAPolicy):
        if not sla_config.explicitly_disabled and isinstance(sla_config.targets, dict):
            mins = _target_to_minutes(
                sla_config.targets.get(sev),
                "response_value",
                "response_unit",
                "response_minutes",
            )
            if mins is not None:
                return mins
    else:
        cfg = _parse_sla_config_dict(sla_config)
        if cfg.get("configured") is not False and isinstance(cfg.get("targets"), dict):
            mins = _target_to_minutes(
                cfg["targets"].get(sev),
                "response_value",
                "response_unit",
                "response_minutes",
            )
            if mins is not None:
                return mins

    if allow_default_fallback:
        from backend.app.routes.sla import DEFAULT_POLICIES

        target_policy_id = SEVERITY_TO_DEFAULT_POLICY_ID.get(sev)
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


def get_resolution_target_minutes(
    severity: Optional[str],
    sla_config: Any = None,
    *,
    allow_default_fallback: bool = True,
) -> Optional[int]:
    """Resolve SLA resolution target minutes from org settings or default SLA policies."""
    sev = (severity or "").strip().lower()
    if isinstance(sla_config, EffectiveSLAPolicy):
        if not sla_config.explicitly_disabled and isinstance(sla_config.targets, dict):
            mins = _target_to_minutes(
                sla_config.targets.get(sev),
                "resolution_value",
                "resolution_unit",
                "resolution_minutes",
            )
            if mins is not None:
                return mins
    else:
        cfg = _parse_sla_config_dict(sla_config)
        if cfg.get("configured") is not False and isinstance(cfg.get("targets"), dict):
            mins = _target_to_minutes(
                cfg["targets"].get(sev),
                "resolution_value",
                "resolution_unit",
                "resolution_minutes",
            )
            if mins is not None:
                return mins

    if allow_default_fallback:
        from backend.app.routes.sla import DEFAULT_POLICIES

        target_policy_id = SEVERITY_TO_DEFAULT_POLICY_ID.get(sev)
        if target_policy_id:
            for policy in DEFAULT_POLICIES:
                if policy.get("id") == target_policy_id and policy.get("resolution_time_minutes"):
                    return int(policy["resolution_time_minutes"])

    return None


def _day_working_window_utc(
    local_date: date,
    policy: EffectiveSLAPolicy,
) -> Optional[Tuple[datetime, datetime]]:
    """Return UTC [start, end) working interval for a local calendar date, or None if non-working."""
    if local_date in policy.holidays:
        return None
    if policy.is_business_hours:
        if local_date.weekday() not in policy.working_days:
            return None
        start_local = datetime.combine(
            local_date, dt_time(policy.business_start_hour, 0), tzinfo=policy.tz
        )
        end_local = datetime.combine(
            local_date, dt_time(policy.business_end_hour, 0), tzinfo=policy.tz
        )
    else:
        start_local = datetime.combine(local_date, dt_time(0, 0), tzinfo=policy.tz)
        end_local = datetime.combine(local_date + timedelta(days=1), dt_time(0, 0), tzinfo=policy.tz)
    return start_local.astimezone(timezone.utc), end_local.astimezone(timezone.utc)


def add_working_seconds(
    start_dt: datetime,
    target_seconds: int,
    sla_config: Any = None,
    workspace_setting: Any = None,
) -> datetime:
    """
    Add `target_seconds` of SLA working time starting from `start_dt`, respecting:
    - Workspace timezone and DST transitions (via zoneinfo)
    - Working schedule (24x7 vs Standard Business Hours 08:00-18:00 Mon-Fri)
    - Observed holidays
    """
    cur_utc = _as_utc(start_dt) or datetime.now(timezone.utc)
    if target_seconds <= 0:
        return cur_utc

    policy = resolve_effective_sla_policy(sla_config, workspace_setting)

    # Fast path for 24x7 without observed holidays
    if not policy.is_business_hours and not policy.holidays:
        return cur_utc + timedelta(seconds=target_seconds)

    remaining = int(target_seconds)
    local_day = cur_utc.astimezone(policy.tz).date()
    max_days = 3650  # 10-year safety guard against degenerate holiday configs

    for _ in range(max_days):
        win = _day_working_window_utc(local_day, policy)
        if win is not None:
            win_start_utc, win_end_utc = win
            effective_start = max(cur_utc, win_start_utc)
            if effective_start < win_end_utc:
                available = int((win_end_utc - effective_start).total_seconds())
                if remaining <= available:
                    return effective_start + timedelta(seconds=remaining)
                remaining -= available
                cur_utc = win_end_utc
        local_day += timedelta(days=1)

    return cur_utc + timedelta(seconds=remaining)


def add_working_minutes(
    start_dt: datetime,
    target_minutes: int,
    sla_config: Any = None,
    workspace_setting: Any = None,
) -> datetime:
    """Add `target_minutes` of SLA working time respecting timezone, DST, schedule, and holidays."""
    return add_working_seconds(
        start_dt,
        max(0, int(target_minutes)) * 60,
        sla_config=sla_config,
        workspace_setting=workspace_setting,
    )


def calculate_working_seconds_between(
    start_dt: datetime,
    end_dt: datetime,
    sla_config: Any = None,
    workspace_setting: Any = None,
) -> int:
    """
    Count SLA working seconds elapsed between `start_dt` and `end_dt` respecting
    workspace timezone, DST transitions, working schedule, weekends, and holidays.
    """
    s_utc = _as_utc(start_dt)
    e_utc = _as_utc(end_dt)
    if not s_utc or not e_utc or e_utc <= s_utc:
        return 0

    policy = resolve_effective_sla_policy(sla_config, workspace_setting)
    if not policy.is_business_hours and not policy.holidays:
        return max(0, int((e_utc - s_utc).total_seconds()))

    total_seconds = 0
    start_local_date = s_utc.astimezone(policy.tz).date()
    end_local_date = e_utc.astimezone(policy.tz).date()

    # Include +/-1 day around local date bounds to safely span DST/midnight edge offsets
    cur_date = start_local_date - timedelta(days=1)
    stop_date = end_local_date + timedelta(days=1)
    days_checked = 0
    while cur_date <= stop_date and days_checked < 3650:
        win = _day_working_window_utc(cur_date, policy)
        if win is not None:
            win_start_utc, win_end_utc = win
            seg_start = max(s_utc, win_start_utc)
            seg_end = min(e_utc, win_end_utc)
            if seg_end > seg_start:
                total_seconds += int((seg_end - seg_start).total_seconds())
        cur_date += timedelta(days=1)
        days_checked += 1

    return total_seconds


def _get_loaded_activities(ticket: Any) -> List[Any]:
    """Safely read ticket.activities without triggering async lazy loads."""
    try:
        insp = sa_inspect(ticket)
        if "activities" in insp.unloaded:
            return []
    except Exception:
        pass
    acts = getattr(ticket, "activities", None)
    if not acts:
        return []
    return sorted(
        list(acts),
        key=lambda a: _as_utc(getattr(a, "created_at", None)) or datetime.min.replace(tzinfo=timezone.utc),
    )


def extract_ticket_lifecycle_timestamps(
    ticket: Any,
    activities: Optional[Iterable[Any]] = None,
) -> Dict[str, Any]:
    """
    Extract persisted lifecycle timestamps from TicketActivity rows:
    - resolved_at: timestamp when ticket entered closed/resolved after any reopen
    - hold_intervals: list of (start_utc, end_utc) pairs for completed holds
    - active_hold_start: timestamp of current unmatched on_hold transition (if status == 'on_hold')
    """
    if activities is not None:
        sorted_acts = sorted(
            list(activities),
            key=lambda a: _as_utc(getattr(a, "created_at", None)) or datetime.min.replace(tzinfo=timezone.utc),
        )
    else:
        sorted_acts = _get_loaded_activities(ticket)

    status = (getattr(ticket, "status", None) or "").lower()
    resolved_at: Optional[datetime] = None
    hold_intervals: List[Tuple[datetime, datetime]] = []
    open_hold_start: Optional[datetime] = None

    for act in sorted_acts:
        action = (getattr(act, "action", None) or "").lower()
        new_val = (getattr(act, "new_value", None) or "").lower()
        ts = _as_utc(getattr(act, "created_at", None))
        if not ts:
            continue

        if action == "placed_on_hold" or (action == "status_changed" and new_val.startswith("on_hold")):
            if open_hold_start is None:
                open_hold_start = ts
        elif action == "resumed" or (
            action == "status_changed"
            and (getattr(act, "old_value", None) or "").lower() == "on_hold"
            and not new_val.startswith("on_hold")
        ):
            if open_hold_start is not None:
                if ts > open_hold_start:
                    hold_intervals.append((open_hold_start, ts))
                open_hold_start = None
        elif action == "closed" or (
            action == "status_changed"
            and (new_val.startswith("closed") or new_val.startswith("resolved"))
        ):
            resolved_at = ts
            if open_hold_start is not None:
                if ts > open_hold_start:
                    hold_intervals.append((open_hold_start, ts))
                open_hold_start = None
        elif action == "reopened":
            resolved_at = None

    if status not in ("resolved", "closed"):
        resolved_at = None
    active_hold_start = open_hold_start if status == "on_hold" else None

    return {
        "resolved_at": resolved_at,
        "hold_intervals": hold_intervals,
        "active_hold_start": active_hold_start,
    }


def check_ticket_sla_breach(
    ticket: Any,
    now: Optional[datetime] = None,
    *,
    pause_on_hold: Optional[bool] = None,
) -> TicketBreachInfo:
    """
    Unified definition of 'active SLA breach':
    The ticket's SLA deadline is in the past and its status is not resolved or closed
    (and if pause_on_hold is True and the ticket is currently on_hold having been
    paused BEFORE its deadline, it is paused rather than actively breaching).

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

    # When pause_on_hold is explicitly enabled and ticket is on_hold with a recorded hold start
    # strictly before deadline, the SLA clock is frozen rather than breaching.
    if pause_on_hold is True and status == "on_hold":
        persisted_paused_at = _as_utc(getattr(ticket, "paused_at", None))
        active_hold_start = persisted_paused_at
        if active_hold_start is None:
            lifecycle = extract_ticket_lifecycle_timestamps(ticket)
            active_hold_start = lifecycle.get("active_hold_start")
        if active_hold_start is not None and active_hold_start < dl:
            return TicketBreachInfo(
                is_breached=False,
                breached_at=None,
                overrun_duration=None,
                overrun_seconds=None,
            )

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


def is_active_sla_breach(
    ticket: Any,
    now: Optional[datetime] = None,
    *,
    pause_on_hold: Optional[bool] = None,
) -> bool:
    """
    Unified boolean helper: returns True if ticket is currently in active SLA breach.
    Deadline is in the past and status is not resolved or closed.
    """
    return check_ticket_sla_breach(ticket, now, pause_on_hold=pause_on_hold).is_breached


def compute_ticket_sla_details(
    ticket: Any,
    sla_config: Any = None,
    workspace_setting: Any = None,
    now: Optional[datetime] = None,
    project_sla_policy: Any = None,
) -> Dict[str, Any]:
    """
    Compute authoritative dual-timer SLA details (First Response + Resolution) for a ticket
    using persisted ticket lifecycle timestamps/snapshots, TicketActivity history (for legacy
    compatibility), project overrides, and org SLA policy.
    """
    now_utc = _as_utc(now) or datetime.now(timezone.utc)
    policy = resolve_effective_sla_policy_for_ticket(
        ticket,
        sla_config=sla_config,
        workspace_setting=workspace_setting,
        project_sla_policy=project_sla_policy,
    )
    severity = (getattr(ticket, "severity", None) or "major").strip().lower()
    status = (getattr(ticket, "status", None) or "open").strip().lower()
    created_at = _as_utc(getattr(ticket, "created_at", None))
    resolution_deadline = _as_utc(getattr(ticket, "deadline", None))
    first_response_at = _as_utc(getattr(ticket, "first_response_at", None))
    persisted_response_deadline = _as_utc(getattr(ticket, "response_deadline", None))
    persisted_resolved_at = _as_utc(getattr(ticket, "resolved_at", None))
    persisted_paused_at = _as_utc(getattr(ticket, "paused_at", None))
    persisted_paused_sec = getattr(ticket, "total_paused_seconds", None)
    sla_cycle_version = getattr(ticket, "sla_cycle_version", None) or 1

    need_activity_fallback = (
        (persisted_resolved_at is None and status in ("resolved", "closed"))
        or (persisted_paused_at is None and status == "on_hold")
        or (persisted_paused_sec is None or persisted_paused_sec == 0)
    )
    lifecycle = (
        extract_ticket_lifecycle_timestamps(ticket)
        if need_activity_fallback
        else {"resolved_at": persisted_resolved_at, "hold_intervals": [], "active_hold_start": persisted_paused_at}
    )
    resolved_at = persisted_resolved_at or lifecycle["resolved_at"]
    hold_intervals: List[Tuple[datetime, datetime]] = lifecycle["hold_intervals"]
    active_hold_start: Optional[datetime] = persisted_paused_at or lifecycle["active_hold_start"]

    response_target_minutes = get_first_response_target_minutes(
        severity,
        sla_config=policy,
        allow_default_fallback=False,
    )
    resolution_target_minutes = get_resolution_target_minutes(
        severity,
        sla_config=policy,
        allow_default_fallback=False,
    )

    response_deadline: Optional[datetime] = persisted_response_deadline
    if response_deadline is None and created_at and response_target_minutes is not None:
        response_deadline = add_working_minutes(
            created_at,
            response_target_minutes,
            sla_config=policy,
            workspace_setting=workspace_setting,
        )

    # Paused working seconds: prefer persisted total_paused_seconds + active hold when available,
    # avoiding double-counting with historical TicketActivity intervals.
    if persisted_paused_sec and persisted_paused_sec > 0:
        completed_paused_seconds = int(persisted_paused_sec)
    elif persisted_paused_at is None and hold_intervals:
        completed_paused_seconds = 0
        for h_start, h_end in hold_intervals:
            completed_paused_seconds += calculate_working_seconds_between(
                h_start, h_end, sla_config=policy, workspace_setting=workspace_setting
            )
    else:
        completed_paused_seconds = 0

    total_paused_seconds = completed_paused_seconds
    if policy.pause_on_hold and active_hold_start and active_hold_start < now_utc:
        total_paused_seconds += calculate_working_seconds_between(
            active_hold_start, now_utc, sla_config=policy, workspace_setting=workspace_setting
        )

    # First-response evaluation (independent working-time threshold evaluation)
    response_completed = first_response_at is not None
    response_met: Optional[bool] = None
    response_remaining_seconds: Optional[int] = None
    response_overrun_seconds: Optional[int] = None
    response_elapsed_seconds: Optional[int] = None
    response_elapsed_pct: Optional[float] = None
    response_is_approaching_breach = False
    response_is_at_risk_urgent = False

    if created_at:
        resp_end = first_response_at or now_utc
        response_elapsed_seconds = calculate_working_seconds_between(
            created_at, resp_end, sla_config=policy, workspace_setting=workspace_setting
        )
        # Respect pause_on_hold on active/historical holds prior to first response
        if policy.pause_on_hold:
            resp_paused = 0
            for h_start, h_end in hold_intervals:
                eff_end = min(h_end, resp_end)
                if eff_end > h_start:
                    resp_paused += calculate_working_seconds_between(
                        h_start, eff_end, sla_config=policy, workspace_setting=workspace_setting
                    )
            if active_hold_start and active_hold_start < resp_end:
                resp_paused += calculate_working_seconds_between(
                    active_hold_start, resp_end, sla_config=policy, workspace_setting=workspace_setting
                )
            response_elapsed_seconds = max(0, response_elapsed_seconds - resp_paused)

    total_resp_sec = (response_target_minutes or 0) * 60
    if total_resp_sec > 0 and response_elapsed_seconds is not None:
        response_elapsed_pct = round(min(999.9, (response_elapsed_seconds / total_resp_sec) * 100.0), 1)

    if response_deadline is not None:
        if first_response_at is not None:
            response_met = first_response_at <= response_deadline
            if response_met:
                response_status = "response_completed"
            else:
                response_status = "breached"
                response_overrun_seconds = max(0, int((first_response_at - response_deadline).total_seconds()))
        elif status in ("resolved", "closed"):
            response_status = "sla_not_applicable"
        elif now_utc > response_deadline:
            response_met = False
            response_status = "breached"
            response_overrun_seconds = max(0, int((now_utc - response_deadline).total_seconds()))
        elif status == "on_hold" and policy.pause_on_hold and (
            (active_hold_start is not None and active_hold_start < response_deadline)
            or (active_hold_start is None and response_deadline > now_utc)
        ):
            pause_pt = active_hold_start or now_utc
            response_remaining_seconds = calculate_working_seconds_between(
                pause_pt, response_deadline, sla_config=policy, workspace_setting=workspace_setting
            )
            response_status = "paused"
        else:
            response_remaining_seconds = calculate_working_seconds_between(
                now_utc, response_deadline, sla_config=policy, workspace_setting=workspace_setting
            )
            if response_elapsed_pct is not None:
                response_is_at_risk_urgent = response_elapsed_pct >= policy.urgent_consumed_pct
                response_is_approaching_breach = response_elapsed_pct >= policy.warning_consumed_pct
            else:
                response_is_at_risk_urgent = response_remaining_seconds <= URGENT_AT_RISK_SECONDS
                response_is_approaching_breach = response_remaining_seconds <= FALLBACK_APPROACHING_SECONDS

            if response_is_approaching_breach:
                response_status = "approaching_breach"
            else:
                response_status = "within_sla"
    else:
        if response_completed:
            response_status = "response_completed"
        elif not policy.configured:
            response_status = "sla_not_configured"
        else:
            response_status = "sla_not_applicable"

    # Resolution evaluation
    is_terminal = status in ("resolved", "closed")
    is_paused = bool(
        not is_terminal
        and status == "on_hold"
        and policy.pause_on_hold
        and (
            resolution_deadline is None
            or (active_hold_start is not None and active_hold_start < resolution_deadline)
            or (active_hold_start is None and resolution_deadline > now_utc)
        )
    )

    elapsed_ref = resolved_at if (is_terminal and resolved_at) else (active_hold_start if (is_paused and active_hold_start) else now_utc)
    resolution_elapsed_seconds: Optional[int] = None
    if created_at and elapsed_ref:
        raw_work_elapsed = calculate_working_seconds_between(
            created_at, elapsed_ref, sla_config=policy, workspace_setting=workspace_setting
        )
        completed_pause_before_ref = 0
        if policy.pause_on_hold:
            if persisted_paused_sec and persisted_paused_sec > 0:
                completed_pause_before_ref = int(persisted_paused_sec)
            else:
                for h_start, h_end in hold_intervals:
                    eff_end = min(h_end, elapsed_ref)
                    if eff_end > h_start:
                        completed_pause_before_ref += calculate_working_seconds_between(
                            h_start, eff_end, sla_config=policy, workspace_setting=workspace_setting
                        )
        resolution_elapsed_seconds = max(0, raw_work_elapsed - completed_pause_before_ref)

    resolution_met: Optional[bool] = None
    remaining_seconds: Optional[int] = None
    wall_remaining_seconds: Optional[int] = None
    overrun_seconds: Optional[int] = None
    overrun_duration: Optional[str] = None
    elapsed_pct: Optional[float] = None
    is_approaching_breach = False
    is_at_risk_urgent = False
    is_breached = False
    is_within_sla = False

    if is_terminal:
        if resolution_deadline is not None:
            state = "resolution_completed"
            if resolved_at is not None:
                resolution_met = resolved_at <= resolution_deadline
                if not resolution_met:
                    overrun_seconds = max(0, int((resolved_at - resolution_deadline).total_seconds()))
                    overrun_duration = format_overrun_duration(overrun_seconds)
        else:
            state = "sla_not_configured" if not policy.configured else "sla_not_applicable"
    elif resolution_deadline is None:
        state = "sla_not_configured" if not policy.configured else "sla_not_applicable"
    elif is_paused:
        state = "paused"
        pause_point = active_hold_start or now_utc
        if pause_point < resolution_deadline:
            remaining_seconds = calculate_working_seconds_between(
                pause_point, resolution_deadline, sla_config=policy, workspace_setting=workspace_setting
            )
    else:
        breach = check_ticket_sla_breach(
            ticket,
            now_utc,
            pause_on_hold=policy.pause_on_hold,
        )
        if breach.is_breached:
            is_breached = True
            resolution_met = False
            overrun_seconds = breach.overrun_seconds
            overrun_duration = breach.overrun_duration
            state = "breached"
        else:
            remaining_seconds = calculate_working_seconds_between(
                now_utc, resolution_deadline, sla_config=policy, workspace_setting=workspace_setting
            )
            wall_remaining_seconds = max(0, int((resolution_deadline - now_utc).total_seconds()))

            # Determine total SLA window for percentage-based warning threshold
            if resolution_target_minutes and resolution_target_minutes > 0:
                total_window_seconds = resolution_target_minutes * 60
            elif created_at and resolution_deadline > created_at:
                total_window_seconds = max(
                    1,
                    calculate_working_seconds_between(
                        created_at, resolution_deadline, sla_config=policy, workspace_setting=workspace_setting
                    ),
                )
            else:
                total_window_seconds = 0

            if total_window_seconds > 0 and resolution_elapsed_seconds is not None:
                elapsed_pct = round(min(999.9, (resolution_elapsed_seconds / total_window_seconds) * 100.0), 1)
                is_at_risk_urgent = elapsed_pct >= policy.urgent_consumed_pct
                is_approaching_breach = elapsed_pct >= policy.warning_consumed_pct
            else:
                is_at_risk_urgent = wall_remaining_seconds <= URGENT_AT_RISK_SECONDS
                is_approaching_breach = wall_remaining_seconds < FALLBACK_APPROACHING_SECONDS

            if is_approaching_breach:
                state = "approaching_breach"
            else:
                is_within_sla = True
                state = "within_sla"

    if elapsed_pct is None and resolution_target_minutes and resolution_target_minutes > 0 and resolution_elapsed_seconds is not None:
        elapsed_pct = round(min(999.9, (resolution_elapsed_seconds / (resolution_target_minutes * 60)) * 100.0), 1)

    ack_target_minutes = get_acknowledgment_target_minutes(
        severity,
        sla_config=policy,
    )
    if ack_target_minutes is None:
        from backend.app.core.config import settings
        cfg_default = getattr(settings, "TICKET_ACK_DEFAULT_MINUTES", None)
        if cfg_default is not None:
            try:
                if int(cfg_default) > 0:
                    ack_target_minutes = int(cfg_default)
            except (TypeError, ValueError):
                pass
    ack_info = compute_ticket_ack_info(
        ticket,
        limit_minutes=ack_target_minutes,
        sla_config=policy,
        now=now_utc,
    )
    raw_ack_status = (getattr(ticket, "ack_status", None) or "accepted").strip().lower()
    if ack_target_minutes is None and raw_ack_status == "pending":
        ack_sla_state = "unconfigured"
    elif raw_ack_status == "declined":
        ack_sla_state = "declined"
    elif raw_ack_status == "accepted":
        ack_sla_state = "accepted" if ack_target_minutes is not None else "unconfigured"
    elif ack_info.is_overdue:
        ack_sla_state = "overdue"
    else:
        ack_sla_state = "pending"
    ack_at_dt = _as_utc(getattr(ticket, "ack_at", None))
    work_started_dt = _as_utc(getattr(ticket, "work_started_at", None))

    return {
        "policy_configured": policy.configured,
        "state": state,
        "is_active": bool(not is_terminal and resolution_deadline is not None),
        "is_within_sla": is_within_sla,
        "is_approaching_breach": is_approaching_breach,
        "is_at_risk_urgent": is_at_risk_urgent,
        "is_breached": is_breached,
        "is_paused": is_paused,
        "response_completed": response_completed,
        "resolution_completed": is_terminal,
        "response_status": response_status,
        "response_met": response_met,
        "resolution_met": resolution_met,
        "response_target_minutes": response_target_minutes,
        "resolution_target_minutes": resolution_target_minutes,
        "response_deadline": response_deadline,
        "resolution_deadline": resolution_deadline,
        "first_response_at": first_response_at,
        "resolved_at": resolved_at,
        "paused_at": active_hold_start if is_paused else None,
        "total_paused_seconds": total_paused_seconds,
        "remaining_seconds": remaining_seconds,
        "wall_remaining_seconds": wall_remaining_seconds,
        "response_remaining_seconds": response_remaining_seconds,
        "response_overrun_seconds": response_overrun_seconds,
        "response_elapsed_seconds": response_elapsed_seconds,
        "response_elapsed_pct": response_elapsed_pct,
        "response_is_approaching_breach": response_is_approaching_breach,
        "response_is_at_risk_urgent": response_is_at_risk_urgent,
        "elapsed_seconds": resolution_elapsed_seconds,
        "elapsed_pct": elapsed_pct,
        "overrun_seconds": overrun_seconds,
        "overrun_duration": overrun_duration,
        "warning_threshold_pct": policy.warning_threshold_pct,
        "warning_consumed_pct": policy.warning_consumed_pct,
        "urgent_consumed_pct": policy.urgent_consumed_pct,
        "warning_threshold_is_default": policy.warning_threshold_is_default,
        "policy_source": policy.policy_source,
        "project_sla_tier": policy.project_sla_tier,
        "sla_cycle_version": sla_cycle_version,
        "timezone": policy.timezone_name,
        "working_schedule": policy.working_schedule,
        "pause_on_hold": policy.pause_on_hold,
        "ack_target_minutes": ack_info.limit_minutes,
        "ack_sla_configured": ack_info.limit_minutes is not None,
        "ack_sla_state": ack_sla_state,
        "ack_status": raw_ack_status,
        "ack_at": ack_at_dt,
        "work_started_at": work_started_dt,
    }


class TicketAckInfo(NamedTuple):
    ack_status: str
    is_overdue: bool
    awaiting_seconds: int
    limit_minutes: Optional[int]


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
        eff_limit = get_acknowledgment_target_minutes(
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
