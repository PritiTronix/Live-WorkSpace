"""
Transactional Email Notification Dispatcher.

Centralizes preference resolution, tenant & restricted-project authorization checks,
recipient deduplication, and non-blocking post-commit Brevo email delivery for:
- Ticket assignment, pass, and reassignment
- Task assignment
- SLA warning, urgent escalation, and breach alerts
- Other preference-supported workspace events (P0 created, status transitions,
  acknowledgment overdue, discussion mentions/replies, RCA lifecycle)

Important: Callers gather recipient data before or immediately around commit and
invoke email dispatch AFTER `db.commit()` so database connections/transactions are
never held open during external HTTP calls and email failures never roll back
business operations or block mandatory ticket acknowledgments.
"""
from __future__ import annotations

from dataclasses import dataclass
import asyncio
import json
import logging
from typing import Any, Awaitable, Dict, Iterable, List, Optional, Sequence, Set, Tuple

from sqlalchemy import and_, exists, select
from sqlalchemy.ext.asyncio import AsyncSession

from backend.app.core.config import settings
from backend.app.models import Membership, Project, User, WorkspaceSetting
from backend.app.services.email_service import email_service, validate_brevo_config
from backend.app.services.email_templates import (
    build_frontend_url,
    render_assignment_email,
    render_notification_email,
    render_sla_alert_email,
)
from backend.app.services.project_auth import (
    get_restricted_project_authorized_user_ids,
    is_restricted_project,
)
from backend.app.utils.user_prefs import parse_user_prefs

logger = logging.getLogger("api.notifications.email")

# Maps internal notification types / event names to WorkspaceSetting.notification_config keys
# and their default email opt-in status matching SlaConfigPage.jsx.
_ORG_EVENT_DEFAULTS: Dict[str, Tuple[str, bool]] = {
    "ticket_assigned": ("ticket_assigned", True),
    "task_assigned": ("ticket_assigned", True),
    "p0_created": ("p0_created", True),
    "sla_warning": ("sla_approaching", False),
    "sla_urgent": ("sla_approaching", False),
    "sla_approaching": ("sla_approaching", False),
    "sla_breach": ("sla_breached", True),
    "sla_breached": ("sla_breached", True),
    "ticket_ack_overdue": ("sla_breached", True),
    "status_transitioned": ("status_transitioned", True),
    "mention_discussion": ("mention_discussion", False),
    "discussion_mention": ("mention_discussion", False),
    "discussion_reply": ("mention_discussion", False),
    "comment": ("mention_discussion", False),
    "mention": ("mention_discussion", False),
    "rca_submitted": ("rca_submitted", True),
    "rca_approved": ("rca_finalized", True),
    "rca_returned": ("rca_finalized", True),
    "rca_closed": ("rca_finalized", True),
    "rca_finalized": ("rca_finalized", True),
}


@dataclass(frozen=True)
class EmailRecipient:
    user_id: str
    email: str
    display_name: str


def parse_org_notification_config(raw: Any) -> Dict[str, Any]:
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


def org_allows_email_event(notif_config: Dict[str, Any], event_key: str) -> bool:
    """
    Evaluate WorkspaceSetting.notification_config for an event's `email` toggle.
    """
    mapped_key, default_enabled = _ORG_EVENT_DEFAULTS.get(
        (event_key or "").strip().lower(),
        (event_key, True),
    )
    if not notif_config:
        return default_enabled
    if notif_config.get("email") is False or notif_config.get("email_enabled") is False:
        return False

    # Check direct event_key first (e.g. 'task_assigned' if explicitly configured), then mapped_key
    for candidate_key in (event_key, mapped_key):
        if candidate_key in notif_config:
            rule = notif_config[candidate_key]
            if isinstance(rule, dict):
                if "email" in rule:
                    return bool(rule["email"])
                return default_enabled
            if isinstance(rule, bool):
                return rule
    return default_enabled


def user_allows_email_notification(user: User, event_key: str, notif_type: Optional[str] = None) -> bool:
    """
    Evaluate per-user `User.notification_preferences` for email delivery.
    Defaults to True when unset, matching existing SLA/discussion/RCA behavior.
    """
    prefs = parse_user_prefs(user)
    if not prefs:
        return True
    if prefs.get("email") is False or prefs.get("email_notifications") is False:
        return False

    keys_to_check = [k for k in (event_key, notif_type) if k]
    mapped_key, _ = _ORG_EVENT_DEFAULTS.get((event_key or "").strip().lower(), (event_key, True))
    if mapped_key and mapped_key not in keys_to_check:
        keys_to_check.append(mapped_key)

    for k in keys_to_check:
        val = prefs.get(k)
        if val is False:
            return False
        if isinstance(val, dict) and val.get("email") is False:
            return False

    muted = prefs.get("muted_types")
    if isinstance(muted, list):
        muted_set = {str(m).strip().lower() for m in muted}
        if any(k.lower() in muted_set for k in keys_to_check):
            return False

    return True


async def load_org_notification_config(db: AsyncSession, organization_id: Optional[str]) -> Dict[str, Any]:
    if not organization_id:
        return {}
    res = await db.execute(
        select(WorkspaceSetting.notification_config).where(
            WorkspaceSetting.organization_id == organization_id
        )
    )
    raw = res.scalar_one_or_none()
    return parse_org_notification_config(raw)


async def resolve_authorized_email_recipients(
    db: AsyncSession,
    *,
    organization_id: Optional[str],
    recipient_ids: Sequence[Optional[str]],
    event_key: str,
    notif_type: Optional[str] = None,
    project: Optional[Project] = None,
    exclude_user_id: Optional[str] = None,
    org_notif_config: Optional[Dict[str, Any]] = None,
) -> List[EmailRecipient]:
    """
    Resolve authorized, deduplicated email recipients within organization and project
    boundaries, respecting both organization and per-user email preferences.
    """
    if not organization_id or not recipient_ids:
        return []

    cfg_status = validate_brevo_config()
    if not cfg_status.valid or not settings.resolve_frontend_base_url():
        return []

    cfg = org_notif_config if org_notif_config is not None else await load_org_notification_config(db, organization_id)
    if not org_allows_email_event(cfg, event_key):
        return []

    candidate_ids: List[str] = []
    seen_ids: Set[str] = set()
    for uid in recipient_ids:
        if not uid or uid == exclude_user_id or uid in seen_ids:
            continue
        seen_ids.add(uid)
        candidate_ids.append(uid)

    if not candidate_ids:
        return []

    if project is not None and is_restricted_project(project):
        allowed_proj_ids = await get_restricted_project_authorized_user_ids(db, project)
        candidate_ids = [uid for uid in candidate_ids if uid in allowed_proj_ids]
        if not candidate_ids:
            return []

    # Active membership enforcement (with optional legacy fallback toggle)
    active_mem_clause = exists(
        select(Membership.id).where(
            Membership.user_id == User.id,
            Membership.organization_id == organization_id,
            Membership.status == "active",
        )
    )
    if getattr(settings, "LEGACY_MEMBERSHIP_FALLBACK_ENABLED", False):
        any_mem_clause = exists(
            select(Membership.id).where(
                Membership.user_id == User.id,
                Membership.organization_id == organization_id,
            )
        )
        org_auth_clause = active_mem_clause | and_(User.organization_id == organization_id, ~any_mem_clause)
    else:
        org_auth_clause = active_mem_clause

    u_res = await db.execute(
        select(User).where(
            User.id.in_(candidate_ids),
            User.is_active.is_(True),
            org_auth_clause,
        )
    )
    users_by_id = {u.id: u for u in u_res.scalars().all()}

    recipients: List[EmailRecipient] = []
    seen_emails: Set[str] = set()
    for uid in candidate_ids:
        u = users_by_id.get(uid)
        if not u or not u.email:
            continue
        if not user_allows_email_notification(u, event_key, notif_type=notif_type):
            continue
        norm_email = u.email.strip().lower()
        if not norm_email or norm_email in seen_emails:
            continue
        seen_emails.add(norm_email)
        recipients.append(
            EmailRecipient(
                user_id=u.id,
                email=norm_email,
                display_name=(u.display_name or u.full_name or norm_email).strip(),
            )
        )

    return recipients


async def _send_bounded_email_batch(
    coros: Sequence[Awaitable[Any]],
    *,
    event_tag: str,
    context_label: Optional[str] = None,
    max_concurrency: int = 5,
) -> Dict[str, int]:
    """Run transactional email coroutines with bounded concurrency and explicit observability."""
    if not coros:
        return {"accepted": 0, "failed": 0, "total": 0}
    sem = asyncio.Semaphore(max(1, max_concurrency))

    async def _guarded(coro: Awaitable[Any]):
        async with sem:
            return await coro

    results = await asyncio.gather(*(_guarded(c) for c in coros), return_exceptions=True)
    accepted = 0
    failed = 0
    for item in results:
        if isinstance(item, Exception):
            failed += 1
        elif getattr(item, "accepted", False):
            accepted += 1
        else:
            failed += 1

    label_part = f" target={context_label}" if context_label else ""
    if failed > 0:
        logger.warning(
            "Transactional email batch completed with failures: event=%s%s accepted=%d failed=%d total=%d",
            event_tag,
            label_part,
            accepted,
            failed,
            len(results),
        )
    else:
        logger.info(
            "Transactional email batch accepted: event=%s%s accepted=%d total=%d",
            event_tag,
            label_part,
            accepted,
            len(results),
        )
    return {"accepted": accepted, "failed": failed, "total": len(results)}


async def dispatch_assignment_emails(
    recipients: Sequence[EmailRecipient],
    *,
    entity_type: str,
    item_number: str,
    title: str,
    project_name: str,
    actor_name: str,
    event_heading: str,
    summary_text: str,
    target_route: str,
    action_label: str,
    priority_or_severity: Optional[str] = None,
    ack_required: bool = False,
    due_label: Optional[str] = None,
    event_tag: str = "assignment",
) -> Dict[str, int]:
    """Send assignment emails post-commit with bounded concurrency; never raises on provider errors."""
    if not recipients:
        return {"accepted": 0, "failed": 0, "total": 0}
    action_url = build_frontend_url(target_route)
    if not action_url:
        return {"accepted": 0, "failed": 0, "total": 0}

    async def _send_one(recipient: EmailRecipient):
        try:
            rendered = render_assignment_email(
                recipient_name=recipient.display_name,
                entity_type=entity_type,
                item_number=item_number,
                title=title,
                project_name=project_name,
                actor_name=actor_name,
                action_label=action_label,
                action_url=action_url,
                event_heading=event_heading,
                summary_text=summary_text,
                priority_or_severity=priority_or_severity,
                ack_required=ack_required,
                due_label=due_label,
            )
            return await email_service.send_email(
                to_email=recipient.email,
                to_name=recipient.display_name,
                subject=rendered.subject,
                html_content=rendered.html_content,
                text_content=rendered.text_content,
                tags=[event_tag],
                event_tag=event_tag,
            )
        except Exception as exc:
            logger.warning(
                "Assignment email failed cleanly: event=%s user_id=%s err=%s",
                event_tag,
                recipient.user_id,
                type(exc).__name__,
            )
            raise

    return await _send_bounded_email_batch(
        [_send_one(recipient) for recipient in recipients],
        event_tag=event_tag,
        context_label=item_number,
    )


async def dispatch_sla_alert_emails(
    email_jobs: Sequence[Dict[str, Any]],
) -> None:
    """
    Send deduplicated SLA warning/urgent/breach emails post-commit.
    Each job dict contains recipients + ticket/milestone metadata.
    """
    if not email_jobs:
        return
    for job in email_jobs:
        recipients: Sequence[EmailRecipient] = job.get("recipients") or []
        if not recipients:
            continue
        action_url = build_frontend_url(job["target_route"])
        if not action_url:
            continue
        for recipient in recipients:
            try:
                rendered = render_sla_alert_email(
                    recipient_name=recipient.display_name,
                    ticket_number=job["ticket_number"],
                    ticket_title=job["ticket_title"],
                    project_name=job["project_name"],
                    milestone_label=job["milestone_label"],
                    alert_level=job["alert_level"],
                    summary_text=job["summary_text"],
                    action_url=action_url,
                    severity=job.get("severity"),
                )
                await email_service.send_email(
                    to_email=recipient.email,
                    to_name=recipient.display_name,
                    subject=rendered.subject,
                    html_content=rendered.html_content,
                    text_content=rendered.text_content,
                    tags=[f"sla_{job['alert_level']}"],
                    event_tag=f"sla_{job['alert_level']}",
                )
            except Exception as exc:
                logger.warning(
                    "SLA email failed cleanly: level=%s user_id=%s err=%s",
                    job.get("alert_level"),
                    recipient.user_id,
                    type(exc).__name__,
                )


async def dispatch_generic_notification_emails(
    recipients: Sequence[EmailRecipient],
    *,
    subject: str,
    heading: str,
    summary_text: str,
    target_route: str,
    action_label: str = "Open in Live Workspace",
    details: Optional[List[Tuple[str, str]]] = None,
    badge_text: Optional[str] = None,
    badge_tone: str = "primary",
    event_tag: str = "notification",
) -> Dict[str, int]:
    """Send generic transactional notification emails post-commit with bounded concurrency; never raises."""
    if not recipients:
        return {"accepted": 0, "failed": 0, "total": 0}
    action_url = build_frontend_url(target_route)
    if not action_url:
        return {"accepted": 0, "failed": 0, "total": 0}

    async def _send_one(recipient: EmailRecipient):
        try:
            rendered = render_notification_email(
                recipient_name=recipient.display_name,
                subject=subject,
                heading=heading,
                summary_text=summary_text,
                action_url=action_url,
                action_label=action_label,
                details=details,
                badge_text=badge_text,
                badge_tone=badge_tone,
            )
            return await email_service.send_email(
                to_email=recipient.email,
                to_name=recipient.display_name,
                subject=rendered.subject,
                html_content=rendered.html_content,
                text_content=rendered.text_content,
                tags=[event_tag],
                event_tag=event_tag,
            )
        except Exception as exc:
            logger.warning(
                "Notification email failed cleanly: event=%s user_id=%s err=%s",
                event_tag,
                recipient.user_id,
                type(exc).__name__,
            )
            raise

    return await _send_bounded_email_batch(
        [_send_one(recipient) for recipient in recipients],
        event_tag=event_tag,
        context_label=target_route,
    )
