"""Add ticket acknowledgment columns to tickets table

Revision ID: 022_ticket_acknowledgment_fields
Revises: 021_task_activities_and_ticket_task_id
Create Date: 2026-12-05
"""
from alembic import op, context
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision = "022_ticket_acknowledgment_fields"
down_revision = "021_task_activities_and_ticket_task_id"
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind) if not context.is_offline_mode() else None

    if inspector and inspector.has_table("tickets"):
        existing_cols = {c["name"] for c in inspector.get_columns("tickets")}
        existing_indexes = {ix["name"] for ix in inspector.get_indexes("tickets")}
    else:
        existing_cols = set()
        existing_indexes = set()

    with op.batch_alter_table("tickets") as batch_op:
        if "ack_status" not in existing_cols:
            batch_op.add_column(
                sa.Column(
                    "ack_status",
                    sa.String(length=20),
                    nullable=False,
                    server_default=sa.text("'accepted'"),
                )
            )
        if "assigned_at" not in existing_cols:
            batch_op.add_column(
                sa.Column("assigned_at", sa.DateTime(timezone=True), nullable=True)
            )
        if "assigned_by" not in existing_cols:
            batch_op.add_column(
                sa.Column(
                    "assigned_by",
                    sa.String(length=36),
                    sa.ForeignKey("users.id", ondelete="SET NULL"),
                    nullable=True,
                )
            )
        if "ack_at" not in existing_cols:
            batch_op.add_column(
                sa.Column("ack_at", sa.DateTime(timezone=True), nullable=True)
            )
        if "decline_reason" not in existing_cols:
            batch_op.add_column(
                sa.Column("decline_reason", sa.String(length=300), nullable=True)
            )
        if "ack_overdue_notified_at" not in existing_cols:
            batch_op.add_column(
                sa.Column("ack_overdue_notified_at", sa.DateTime(timezone=True), nullable=True)
            )

    if "ix_tickets_ack_status" not in existing_indexes:
        op.create_index("ix_tickets_ack_status", "tickets", ["ack_status"])


def downgrade() -> None:
    pass
