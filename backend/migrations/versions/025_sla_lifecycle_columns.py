"""Add persistent SLA lifecycle columns, project SLA policies, and atomic SLA alert events

Revision ID: 025_sla_lifecycle_columns
Revises: 024_rca_version_history
Create Date: 2026-12-07
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Dict, List, Optional, Sequence, Tuple, Union

from alembic import context, op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision: str = "025_sla_lifecycle_columns"
down_revision: Union[str, tuple[str, ...], None] = "024_rca_version_history"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _as_utc(val: object) -> Optional[datetime]:
    if val is None:
        return None
    if isinstance(val, datetime):
        return val if val.tzinfo is not None else val.replace(tzinfo=timezone.utc)
    if isinstance(val, str):
        try:
            dt = datetime.fromisoformat(val.replace("Z", "+00:00"))
            return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)
        except ValueError:
            return None
    return None


def _backfill_legacy_sla_fields(bind: sa.engine.Connection, inspector: Optional[sa.Inspector] = None) -> None:
    """
    Backfill resolved_at, paused_at, and total_paused_seconds strictly from valid persisted
    ticket_activities records. Never fabricates missing timestamps, deadlines, policy snapshots,
    or alert events.
    """
    if inspector is not None:
        if not (inspector.has_table("tickets") and inspector.has_table("ticket_activities")):
            return
        t_cols = {c["name"] for c in inspector.get_columns("tickets")}
        if "status" not in t_cols or "resolved_at" not in t_cols:
            return
    tickets_tbl = sa.table(
        "tickets",
        sa.column("id", sa.String),
        sa.column("status", sa.String),
        sa.column("resolved_at", sa.DateTime(timezone=True)),
        sa.column("paused_at", sa.DateTime(timezone=True)),
        sa.column("total_paused_seconds", sa.Integer),
    )
    acts_tbl = sa.table(
        "ticket_activities",
        sa.column("ticket_id", sa.String),
        sa.column("action", sa.String),
        sa.column("created_at", sa.DateTime(timezone=True)),
    )

    # 1. Backfill resolved_at only for currently terminal tickets with a real closed/resolved activity
    terminal_rows = bind.execute(
        sa.select(tickets_tbl.c.id, tickets_tbl.c.status).where(
            sa.func.lower(tickets_tbl.c.status).in_(("resolved", "closed")),
            tickets_tbl.c.resolved_at.is_(None),
        )
    ).fetchall()
    terminal_ids = [r[0] for r in terminal_rows]
    if terminal_ids:
        act_rows = bind.execute(
            sa.select(acts_tbl.c.ticket_id, acts_tbl.c.action, acts_tbl.c.created_at)
            .where(
                acts_tbl.c.ticket_id.in_(terminal_ids),
                sa.func.lower(acts_tbl.c.action).in_(("closed", "resolved")),
            )
            .order_by(acts_tbl.c.created_at.asc())
        ).fetchall()
        latest_resolved_by_tid: Dict[str, datetime] = {}
        for tid, _act, ts in act_rows:
            ts_utc = _as_utc(ts)
            if ts_utc is not None:
                prev = latest_resolved_by_tid.get(tid)
                if prev is None or ts_utc > prev:
                    latest_resolved_by_tid[tid] = ts_utc

        for tid, res_ts in latest_resolved_by_tid.items():
            bind.execute(
                sa.update(tickets_tbl)
                .where(tickets_tbl.c.id == tid)
                .values(resolved_at=res_ts)
            )

    # 2. Backfill hold pause duration & active paused_at strictly from valid placed_on_hold/resumed pairs
    hold_ticket_rows = bind.execute(
        sa.select(sa.distinct(acts_tbl.c.ticket_id)).where(
            sa.func.lower(acts_tbl.c.action) == "placed_on_hold"
        )
    ).fetchall()
    hold_tids = [r[0] for r in hold_ticket_rows]
    if hold_tids:
        status_rows = bind.execute(
            sa.select(tickets_tbl.c.id, tickets_tbl.c.status).where(tickets_tbl.c.id.in_(hold_tids))
        ).fetchall()
        status_by_tid = {r[0]: (r[1] or "").lower() for r in status_rows}

        hold_acts = bind.execute(
            sa.select(acts_tbl.c.ticket_id, acts_tbl.c.action, acts_tbl.c.created_at)
            .where(
                acts_tbl.c.ticket_id.in_(hold_tids),
                sa.func.lower(acts_tbl.c.action).in_(
                    ("placed_on_hold", "resumed", "reopened", "closed", "resolved")
                ),
            )
            .order_by(acts_tbl.c.created_at.asc())
        ).fetchall()
        grouped: Dict[str, List[Tuple[str, datetime]]] = {}
        for tid, act, ts in hold_acts:
            ts_utc = _as_utc(ts)
            if ts_utc is not None and act:
                grouped.setdefault(tid, []).append((act.lower(), ts_utc))

        for tid, events in grouped.items():
            total_paused = 0
            open_hold: Optional[datetime] = None
            for act, ts_utc in events:
                if act == "placed_on_hold":
                    if open_hold is None:
                        open_hold = ts_utc
                elif act == "resumed":
                    if open_hold is not None and ts_utc > open_hold:
                        total_paused += int((ts_utc - open_hold).total_seconds())
                    open_hold = None
                elif act in ("reopened", "closed", "resolved"):
                    open_hold = None

            cur_status = status_by_tid.get(tid, "")
            paused_at_val = open_hold if (cur_status == "on_hold" and open_hold is not None) else None
            if total_paused > 0 or paused_at_val is not None:
                bind.execute(
                    sa.update(tickets_tbl)
                    .where(tickets_tbl.c.id == tid)
                    .values(
                        total_paused_seconds=max(0, total_paused),
                        paused_at=paused_at_val,
                    )
                )


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind) if not context.is_offline_mode() else None

    # 1. tickets table additions
    has_tickets = bool(not inspector or inspector.has_table("tickets"))
    if has_tickets:
        ticket_cols = {c["name"] for c in inspector.get_columns("tickets")} if inspector else set()
        ticket_indexes = {idx["name"] for idx in inspector.get_indexes("tickets")} if inspector else set()

        with op.batch_alter_table("tickets") as batch_op:
            if "response_deadline" not in ticket_cols:
                batch_op.add_column(sa.Column("response_deadline", sa.DateTime(timezone=True), nullable=True))
            if "resolved_at" not in ticket_cols:
                batch_op.add_column(sa.Column("resolved_at", sa.DateTime(timezone=True), nullable=True))
            if "paused_at" not in ticket_cols:
                batch_op.add_column(sa.Column("paused_at", sa.DateTime(timezone=True), nullable=True))
            if "total_paused_seconds" not in ticket_cols:
                batch_op.add_column(
                    sa.Column(
                        "total_paused_seconds",
                        sa.Integer(),
                        nullable=False,
                        server_default=sa.text("0"),
                    )
                )
            if "sla_cycle_version" not in ticket_cols:
                batch_op.add_column(
                    sa.Column(
                        "sla_cycle_version",
                        sa.Integer(),
                        nullable=False,
                        server_default=sa.text("1"),
                    )
                )
            if "sla_policy_snapshot" not in ticket_cols:
                batch_op.add_column(sa.Column("sla_policy_snapshot", sa.Text(), nullable=True))

        if "ix_tickets_response_deadline" not in ticket_indexes:
            op.create_index("ix_tickets_response_deadline", "tickets", ["response_deadline"])
        if "ix_tickets_resolved_at" not in ticket_indexes:
            op.create_index("ix_tickets_resolved_at", "tickets", ["resolved_at"])

    # 2. projects.sla_policy_mode
    has_projects = bool(not inspector or inspector.has_table("projects"))
    if has_projects:
        project_cols = {c["name"] for c in inspector.get_columns("projects")} if inspector else set()
        with op.batch_alter_table("projects") as batch_op:
            if "sla_policy_mode" not in project_cols:
                batch_op.add_column(
                    sa.Column(
                        "sla_policy_mode",
                        sa.String(length=32),
                        nullable=False,
                        server_default=sa.text("'inherit_workspace'"),
                    )
                )
                batch_op.create_check_constraint(
                    "ck_projects_sla_policy_mode",
                    "sla_policy_mode IN ('inherit_workspace', 'project_specific')",
                )

    # 3. project_sla_policies table
    if not inspector or not inspector.has_table("project_sla_policies"):
        op.create_table(
            "project_sla_policies",
            sa.Column("id", sa.String(length=36), primary_key=True, nullable=False),
            sa.Column(
                "organization_id",
                sa.String(length=36),
                sa.ForeignKey("organizations.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column(
                "project_id",
                sa.String(length=36),
                sa.ForeignKey("projects.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column("sla_config", sa.Text(), nullable=False, server_default=sa.text("'{}'")),
            sa.Column(
                "updated_by_id",
                sa.String(length=36),
                sa.ForeignKey("users.id", ondelete="SET NULL"),
                nullable=True,
            ),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
            sa.UniqueConstraint("project_id", name="uq_project_sla_policies_project_id"),
        )
        op.create_index("ix_project_sla_policies_org_id", "project_sla_policies", ["organization_id"])

    # 4. ticket_sla_alert_events table
    if not inspector or not inspector.has_table("ticket_sla_alert_events"):
        op.create_table(
            "ticket_sla_alert_events",
            sa.Column("id", sa.String(length=36), primary_key=True, nullable=False),
            sa.Column(
                "organization_id",
                sa.String(length=36),
                sa.ForeignKey("organizations.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column(
                "ticket_id",
                sa.String(length=36),
                sa.ForeignKey("tickets.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column("sla_cycle_version", sa.Integer(), nullable=False, server_default=sa.text("1")),
            sa.Column("milestone", sa.String(length=20), nullable=False),
            sa.Column("alert_level", sa.String(length=20), nullable=False),
            sa.Column("triggered_at", sa.DateTime(timezone=True), nullable=False),
            sa.CheckConstraint("milestone IN ('response', 'resolution')", name="ck_sla_alert_milestone"),
            sa.CheckConstraint("alert_level IN ('warning', 'urgent', 'breach')", name="ck_sla_alert_level"),
            sa.UniqueConstraint(
                "ticket_id",
                "sla_cycle_version",
                "milestone",
                "alert_level",
                name="uq_ticket_sla_alert_event_cycle",
            ),
        )
        op.create_index("ix_ticket_sla_alert_events_org_id", "ticket_sla_alert_events", ["organization_id"])
        op.create_index(
            "ix_ticket_sla_alert_events_ticket_cycle",
            "ticket_sla_alert_events",
            ["ticket_id", "sla_cycle_version"],
        )
        op.create_index(
            "ix_ticket_sla_alert_events_org_triggered",
            "ticket_sla_alert_events",
            ["organization_id", "triggered_at"],
        )

    # 5. Reliable non-destructive legacy backfill
    if not context.is_offline_mode():
        _backfill_legacy_sla_fields(bind, inspector=sa.inspect(bind))


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind) if not context.is_offline_mode() else None

    if not inspector or inspector.has_table("ticket_sla_alert_events"):
        op.drop_index("ix_ticket_sla_alert_events_org_triggered", table_name="ticket_sla_alert_events")
        op.drop_index("ix_ticket_sla_alert_events_ticket_cycle", table_name="ticket_sla_alert_events")
        op.drop_index("ix_ticket_sla_alert_events_org_id", table_name="ticket_sla_alert_events")
        op.drop_table("ticket_sla_alert_events")

    if not inspector or inspector.has_table("project_sla_policies"):
        op.drop_index("ix_project_sla_policies_org_id", table_name="project_sla_policies")
        op.drop_table("project_sla_policies")

    if not inspector or inspector.has_table("projects"):
        project_cols = {c["name"] for c in inspector.get_columns("projects")} if inspector else {"sla_policy_mode"}
        project_checks = (
            {c.get("name") for c in inspector.get_check_constraints("projects")}
            if inspector
            else {"ck_projects_sla_policy_mode"}
        )
        with op.batch_alter_table("projects") as batch_op:
            if "ck_projects_sla_policy_mode" in project_checks:
                batch_op.drop_constraint("ck_projects_sla_policy_mode", type_="check")
            if "sla_policy_mode" in project_cols:
                batch_op.drop_column("sla_policy_mode")

    if not inspector or inspector.has_table("tickets"):
        ticket_cols = {c["name"] for c in inspector.get_columns("tickets")} if inspector else {
            "response_deadline",
            "resolved_at",
            "paused_at",
            "total_paused_seconds",
            "sla_cycle_version",
            "sla_policy_snapshot",
        }
        ticket_indexes = {idx["name"] for idx in inspector.get_indexes("tickets")} if inspector else {
            "ix_tickets_response_deadline",
            "ix_tickets_resolved_at",
        }
        if "ix_tickets_resolved_at" in ticket_indexes:
            op.drop_index("ix_tickets_resolved_at", table_name="tickets")
        if "ix_tickets_response_deadline" in ticket_indexes:
            op.drop_index("ix_tickets_response_deadline", table_name="tickets")

        with op.batch_alter_table("tickets") as batch_op:
            for col in (
                "sla_policy_snapshot",
                "sla_cycle_version",
                "total_paused_seconds",
                "paused_at",
                "resolved_at",
                "response_deadline",
            ):
                if col in ticket_cols:
                    batch_op.drop_column(col)
