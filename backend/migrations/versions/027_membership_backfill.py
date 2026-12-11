"""Backfill eligible legacy Membership records safely from validated User.organization_id/role mappings

Revision ID: 027_membership_backfill
Revises: 026_auth_sessions_and_invitation_hardening
Create Date: 2026-12-09
"""
from __future__ import annotations

import uuid
from datetime import datetime, timezone
from typing import Dict, List, Sequence, Union

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision: str = "027_membership_backfill"
down_revision: Union[str, tuple[str, ...], None] = "026_auth_sessions_and_invitation_hardening"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

CANONICAL_ROLES = {"owner", "admin", "manager", "lead", "member", "viewer"}
ROLE_ALIASES: Dict[str, str] = {
    "project_manager": "manager",
    "project-manager": "manager",
    "employee": "member",
    "developer": "member",
}


def normalize_backfill_role(raw_role: object) -> str:
    clean = (str(raw_role) if raw_role is not None else "").strip().lower()
    mapped = ROLE_ALIASES.get(clean, clean)
    if mapped not in CANONICAL_ROLES:
        raise RuntimeError(f"Aborting membership backfill: unsupported legacy user role '{raw_role}'.")
    return mapped


def backfill_legacy_memberships(bind: sa.engine.Connection) -> int:
    """
    Safely backfill active Membership records for eligible legacy active users who have
    a valid User.organization_id, zero existing Membership rows, and no unaccepted pending invitation.

    Guards:
    - Aborts on dangling User.organization_id references.
    - Aborts on unrecognized User.role values.
    - Never grants active memberships to inactive users (is_active = false).
    - Never overwrites or duplicates existing Membership rows (active, suspended, revoked, pending).
    - Excludes users with a matching pending UserInvitation in the target organization.
    - Preserves users without organizations and never deletes accounts or business data.
    """
    inspector = sa.inspect(bind)
    if not (inspector.has_table("users") and inspector.has_table("memberships") and inspector.has_table("organizations")):
        return 0

    has_invitations = inspector.has_table("user_invitations")

    # 1. Fail-fast check: no dangling organization_id foreign keys
    dangling_count = bind.execute(
        sa.text(
            """
            SELECT COUNT(*) FROM users u
            WHERE u.organization_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id = u.organization_id)
            """
        )
    ).scalar_one()
    if dangling_count:
        raise RuntimeError(
            f"Aborting membership backfill: {dangling_count} user(s) reference missing organizations."
        )

    # 2. Fetch candidate legacy active users (organization_id set, zero Membership rows)
    candidates = bind.execute(
        sa.text(
            """
            SELECT u.id, u.email, u.organization_id, u.role, u.created_at
            FROM users u
            WHERE u.is_active = :active_val
              AND u.organization_id IS NOT NULL
              AND NOT EXISTS (
                  SELECT 1 FROM memberships m WHERE m.user_id = u.id
              )
            """
        ),
        {"active_val": True},
    ).fetchall()

    if not candidates:
        return 0

    pending_invite_pairs = set()
    if has_invitations:
        inv_rows = bind.execute(
            sa.text(
                """
                SELECT LOWER(email), organization_id
                FROM user_invitations
                WHERE LOWER(status) = 'pending'
                """
            )
        ).fetchall()
        pending_invite_pairs = {(str(r[0]).strip().lower(), str(r[1])) for r in inv_rows if r[0] and r[1]}

    now = datetime.now(timezone.utc)
    to_insert: List[Dict[str, object]] = []

    for row in candidates:
        user_id, email, org_id, raw_role, created_at = row[0], row[1], row[2], row[3], row[4]
        email_key = (str(email or "").strip().lower(), str(org_id))
        if email_key in pending_invite_pairs:
            # Never auto-activate pre-provisioned users with unaccepted pending invitations.
            continue

        canonical_role = normalize_backfill_role(raw_role)
        to_insert.append(
            {
                "id": f"mem_{uuid.uuid4().hex[:8]}",
                "user_id": user_id,
                "organization_id": org_id,
                "role": canonical_role,
                "status": "active",
                "joined_at": created_at or now,
            }
        )

    if not to_insert:
        return 0

    # Verify zero conflicts on (user_id, organization_id) before insert
    for item in to_insert:
        exists = bind.execute(
            sa.text(
                "SELECT 1 FROM memberships WHERE user_id = :uid AND organization_id = :oid"
            ),
            {"uid": item["user_id"], "oid": item["organization_id"]},
        ).first()
        if exists:
            raise RuntimeError(
                f"Aborting membership backfill: unexpected existing membership conflict for user {item['user_id']}."
            )

    bind.execute(
        sa.text(
            """
            INSERT INTO memberships (id, user_id, organization_id, role, status, joined_at)
            VALUES (:id, :user_id, :organization_id, :role, :status, :joined_at)
            """
        ),
        to_insert,
    )
    return len(to_insert)


def upgrade() -> None:
    bind = op.get_bind()
    backfill_legacy_memberships(bind)


def downgrade() -> None:
    # Non-destructive downgrade: backfilled Membership rows are not deleted automatically
    # to avoid revoking legitimate workspace access or losing membership history.
    pass
