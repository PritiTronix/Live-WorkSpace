"""
Centralized Mandatory Ticket Acknowledgment Enforcement Service.

Single source of truth for:
- Computing stable assignment identity keys (assignment_key)
- Checking whether a ticket has an active pending acknowledgment for a user
- Enforcing explicit acknowledgment (HTTP 409 TICKET_ACKNOWLEDGMENT_REQUIRED)
  prior to any ticket or RCA mutation by the pending assignee, regardless of role,
  while preserving authorized governance over other employees' assignments.
"""
from __future__ import annotations

from typing import Optional

from fastapi import HTTPException, status

from backend.app.models import Ticket, User
from backend.app.services.sla import _as_utc


def compute_ticket_assignment_key(ticket: Ticket) -> str:
    """
    Compute a stable assignment identity bound to the current assignee and assignment timestamp.
    Falls back to created_at (never updated_at) so unrelated ticket edits do not mutate the key.
    """
    assigned_ref_dt = _as_utc(ticket.assigned_at) or _as_utc(ticket.created_at)
    ts_part = (
        assigned_ref_dt.isoformat()
        if assigned_ref_dt is not None
        else f"v{ticket.version or 0}"
    )
    return f"{ticket.id}:{ticket.assignee_id}:{ts_part}"


def is_ticket_pending_ack_for_user(
    ticket: Optional[Ticket],
    user: Optional[User],
) -> bool:
    """
    Return True when `user` is the current assignee of an active (non-resolved/closed)
    ticket whose acknowledgment status is `pending`.
    """
    if ticket is None or user is None:
        return False
    if not ticket.assignee_id or ticket.assignee_id != user.id:
        return False
    if (ticket.ack_status or "accepted").strip().lower() != "pending":
        return False
    if (ticket.status or "open").strip().lower() in ("resolved", "closed"):
        return False
    return True


def ensure_ticket_acknowledged_for_mutation(
    ticket: Optional[Ticket],
    current_user: Optional[User],
    *,
    action_label: str = "modify this ticket",
) -> None:
    """
    Block pending assignees from mutating an assigned ticket (regardless of org/project role)
    until they explicitly acknowledge it via POST /api/v1/tickets/{ticket_id}/accept.

    Preserves authorized creator, Owner, Admin, Manager, and Team Lead governance over
    other employees' pending assignments (where ticket.assignee_id != current_user.id).
    """
    if not is_ticket_pending_ack_for_user(ticket, current_user):
        return

    assert ticket is not None
    raise HTTPException(
        status_code=status.HTTP_409_CONFLICT,
        detail={
            "code": "TICKET_ACKNOWLEDGMENT_REQUIRED",
            "message": f"You must acknowledge ticket {ticket.ticket_number} before you can {action_label}.",
            "ticket_id": ticket.id,
            "ticket_number": ticket.ticket_number,
            "ack_status": (ticket.ack_status or "pending").strip().lower(),
            "assignment_key": compute_ticket_assignment_key(ticket),
            "version": ticket.version or 0,
        },
    )
