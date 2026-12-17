"""Add ticket work_started_at, declined_by_id, ticket_comments.is_internal, and ticket_assignment_histories table

Revision ID: 031_ticket_ack_work_start_and_history
Revises: 030_google_oauth_identity
Create Date: 2026-12-17
"""
from __future__ import annotations

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "031_ticket_ack_work_start_and_history"
down_revision: Union[str, tuple[str, ...], None] = "030_google_oauth_identity"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    dialect = bind.dialect.name

    if inspector.has_table("tickets"):
        ticket_cols = {c["name"] for c in inspector.get_columns("tickets")}
        ticket_indexes = {idx["name"] for idx in inspector.get_indexes("tickets")}
        ticket_fks = {fk.get("name") for fk in inspector.get_foreign_keys("tickets") if fk.get("name")}

        if "work_started_at" not in ticket_cols:
            op.add_column(
                "tickets",
                sa.Column("work_started_at", sa.DateTime(timezone=True), nullable=True),
            )

        if "declined_by_id" not in ticket_cols:
            op.add_column(
                "tickets",
                sa.Column("declined_by_id", sa.String(length=36), nullable=True),
            )
            if dialect != "sqlite" and "fk_tickets_declined_by_id_users" not in ticket_fks:
                op.create_foreign_key(
                    "fk_tickets_declined_by_id_users",
                    "tickets",
                    "users",
                    ["declined_by_id"],
                    ["id"],
                    ondelete="SET NULL",
                )

        if "ix_tickets_declined_by_id" not in ticket_indexes:
            op.create_index("ix_tickets_declined_by_id", "tickets", ["declined_by_id"])

    if inspector.has_table("ticket_comments"):
        comment_cols = {c["name"] for c in inspector.get_columns("ticket_comments")}
        if "is_internal" not in comment_cols:
            op.add_column(
                "ticket_comments",
                sa.Column(
                    "is_internal",
                    sa.Boolean(),
                    nullable=False,
                    server_default=sa.text("false") if dialect == "postgresql" else sa.text("0"),
                ),
            )

    if not inspector.has_table("ticket_assignment_histories"):
        op.create_table(
            "ticket_assignment_histories",
            sa.Column("id", sa.String(length=36), primary_key=True, nullable=False),
            sa.Column("ticket_id", sa.String(length=36), sa.ForeignKey("tickets.id", ondelete="CASCADE"), nullable=False),
            sa.Column("organization_id", sa.String(length=36), sa.ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False),
            sa.Column("cycle_number", sa.Integer(), nullable=False, server_default=sa.text("1")),
            sa.Column("assignment_kind", sa.String(length=20), nullable=False, server_default="assign"),
            sa.Column("assignee_id", sa.String(length=36), sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True),
            sa.Column("assigned_by_id", sa.String(length=36), sa.ForeignKey("users.id", ondelete="SET NULL"), nullable=True),
            sa.Column("assignment_key", sa.String(length=160), nullable=False),
            sa.Column("assigned_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("ack_target_minutes", sa.Integer(), nullable=True),
            sa.Column("ack_deadline", sa.DateTime(timezone=True), nullable=True),
            sa.Column("outcome", sa.String(length=20), nullable=False, server_default="pending"),
            sa.Column("responded_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("response_seconds", sa.Integer(), nullable=True),
            sa.Column(
                "was_overdue",
                sa.Boolean(),
                nullable=False,
                server_default=sa.text("false") if dialect == "postgresql" else sa.text("0"),
            ),
            sa.Column("decline_reason", sa.String(length=300), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        )
        op.create_index(
            "ix_ticket_assignment_histories_ticket_cycle",
            "ticket_assignment_histories",
            ["ticket_id", "cycle_number"],
        )
        op.create_index(
            "ix_ticket_assignment_histories_org_outcome",
            "ticket_assignment_histories",
            ["organization_id", "outcome"],
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    dialect = bind.dialect.name

    if inspector.has_table("ticket_assignment_histories"):
        hist_indexes = {idx["name"] for idx in inspector.get_indexes("ticket_assignment_histories")}
        if "ix_ticket_assignment_histories_org_outcome" in hist_indexes:
            op.drop_index("ix_ticket_assignment_histories_org_outcome", table_name="ticket_assignment_histories")
        if "ix_ticket_assignment_histories_ticket_cycle" in hist_indexes:
            op.drop_index("ix_ticket_assignment_histories_ticket_cycle", table_name="ticket_assignment_histories")
        op.drop_table("ticket_assignment_histories")

    if inspector.has_table("ticket_comments"):
        comment_cols = {c["name"] for c in inspector.get_columns("ticket_comments")}
        if "is_internal" in comment_cols:
            if dialect == "postgresql":
                op.drop_column("ticket_comments", "is_internal")
            else:
                with op.batch_alter_table("ticket_comments") as batch_op:
                    batch_op.drop_column("is_internal")

    if inspector.has_table("tickets"):
        ticket_cols = {c["name"] for c in inspector.get_columns("tickets")}
        ticket_indexes = {idx["name"] for idx in inspector.get_indexes("tickets")}
        ticket_fks = {fk.get("name") for fk in inspector.get_foreign_keys("tickets") if fk.get("name")}

        if "ix_tickets_declined_by_id" in ticket_indexes:
            op.drop_index("ix_tickets_declined_by_id", table_name="tickets")
        if dialect != "sqlite" and "fk_tickets_declined_by_id_users" in ticket_fks:
            op.drop_constraint("fk_tickets_declined_by_id_users", "tickets", type_="foreignkey")
        if "declined_by_id" in ticket_cols:
            if dialect == "postgresql":
                op.drop_column("tickets", "declined_by_id")
            else:
                with op.batch_alter_table("tickets") as batch_op:
                    batch_op.drop_column("declined_by_id")
        if "work_started_at" in ticket_cols:
            if dialect == "postgresql":
                op.drop_column("tickets", "work_started_at")
            else:
                with op.batch_alter_table("tickets") as batch_op:
                    batch_op.drop_column("work_started_at")
