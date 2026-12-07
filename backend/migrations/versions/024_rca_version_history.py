"""Add RCA version history table and RCA review/timeline columns

Revision ID: 024_rca_version_history
Revises: 023_merge_022_heads
Create Date: 2026-12-07
"""
from typing import Sequence, Union

from alembic import context, op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision: str = "024_rca_version_history"
down_revision: Union[str, tuple[str, ...], None] = "023_merge_022_heads"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind) if not context.is_offline_mode() else None

    if inspector and inspector.has_table("rca_records"):
        existing_cols = {c["name"] for c in inspector.get_columns("rca_records")}
    else:
        existing_cols = set()

    with op.batch_alter_table("rca_records") as batch_op:
        if "timeline" not in existing_cols:
            batch_op.add_column(sa.Column("timeline", sa.Text(), nullable=True))
        if "current_version" not in existing_cols:
            batch_op.add_column(
                sa.Column(
                    "current_version",
                    sa.Integer(),
                    nullable=False,
                    server_default=sa.text("0"),
                )
            )
        if "submitted_by_id" not in existing_cols:
            batch_op.add_column(
                sa.Column(
                    "submitted_by_id",
                    sa.String(length=36),
                    sa.ForeignKey(
                        "users.id",
                        name="fk_rca_records_submitted_by_id",
                        ondelete="SET NULL",
                    ),
                    nullable=True,
                )
            )
        if "submitted_at" not in existing_cols:
            batch_op.add_column(
                sa.Column("submitted_at", sa.DateTime(timezone=True), nullable=True)
            )
        if "reviewed_by_id" not in existing_cols:
            batch_op.add_column(
                sa.Column(
                    "reviewed_by_id",
                    sa.String(length=36),
                    sa.ForeignKey(
                        "users.id",
                        name="fk_rca_records_reviewed_by_id",
                        ondelete="SET NULL",
                    ),
                    nullable=True,
                )
            )
        if "reviewed_at" not in existing_cols:
            batch_op.add_column(
                sa.Column("reviewed_at", sa.DateTime(timezone=True), nullable=True)
            )
        if "review_feedback" not in existing_cols:
            batch_op.add_column(sa.Column("review_feedback", sa.Text(), nullable=True))

    if not inspector or not inspector.has_table("rca_versions"):
        op.create_table(
            "rca_versions",
            sa.Column("id", sa.String(length=36), primary_key=True),
            sa.Column(
                "rca_id",
                sa.String(length=36),
                sa.ForeignKey("rca_records.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column(
                "organization_id",
                sa.String(length=36),
                sa.ForeignKey("organizations.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column("version_number", sa.Integer(), nullable=False),
            sa.Column("title", sa.String(length=255), nullable=False),
            sa.Column(
                "severity",
                sa.String(length=50),
                nullable=False,
                server_default=sa.text("'critical'"),
            ),
            sa.Column("incident_date", sa.DateTime(timezone=True), nullable=True),
            sa.Column("impact_summary", sa.Text(), nullable=True),
            sa.Column("five_whys", sa.Text(), nullable=True, server_default=sa.text("'[]'")),
            sa.Column("root_cause", sa.Text(), nullable=False),
            sa.Column("immediate_mitigation", sa.Text(), nullable=False),
            sa.Column(
                "preventative_actions",
                sa.Text(),
                nullable=True,
                server_default=sa.text("'[]'"),
            ),
            sa.Column("timeline", sa.Text(), nullable=True),
            sa.Column(
                "author_id",
                sa.String(length=36),
                sa.ForeignKey("users.id"),
                nullable=False,
            ),
            sa.Column(
                "submitted_by_id",
                sa.String(length=36),
                sa.ForeignKey("users.id"),
                nullable=False,
            ),
            sa.Column(
                "submitted_at",
                sa.DateTime(timezone=True),
                nullable=False,
                server_default=sa.func.now(),
            ),
            sa.Column(
                "review_status",
                sa.String(length=50),
                nullable=False,
                server_default=sa.text("'under_review'"),
            ),
            sa.Column(
                "reviewed_by_id",
                sa.String(length=36),
                sa.ForeignKey("users.id", ondelete="SET NULL"),
                nullable=True,
            ),
            sa.Column("reviewed_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("review_feedback", sa.Text(), nullable=True),
            sa.Column(
                "created_at",
                sa.DateTime(timezone=True),
                nullable=False,
                server_default=sa.func.now(),
            ),
            sa.UniqueConstraint("rca_id", "version_number", name="uq_rca_versions_rca_version"),
        )
        op.create_index("ix_rca_versions_rca_id", "rca_versions", ["rca_id"])
        op.create_index("ix_rca_versions_organization_id", "rca_versions", ["organization_id"])
        op.create_index(
            "ix_rca_versions_rca_version_desc",
            "rca_versions",
            ["rca_id", "version_number"],
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind) if not context.is_offline_mode() else None

    if not inspector or inspector.has_table("rca_versions"):
        existing_indexes = (
            {ix["name"] for ix in inspector.get_indexes("rca_versions")}
            if inspector
            else {"ix_rca_versions_rca_id", "ix_rca_versions_organization_id", "ix_rca_versions_rca_version_desc"}
        )
        for ix_name in (
            "ix_rca_versions_rca_version_desc",
            "ix_rca_versions_organization_id",
            "ix_rca_versions_rca_id",
        ):
            if ix_name in existing_indexes:
                op.drop_index(ix_name, table_name="rca_versions")
        op.drop_table("rca_versions")

    if not inspector or inspector.has_table("rca_records"):
        existing_cols = (
            {c["name"] for c in inspector.get_columns("rca_records")}
            if inspector
            else {
                "timeline",
                "current_version",
                "submitted_by_id",
                "submitted_at",
                "reviewed_by_id",
                "reviewed_at",
                "review_feedback",
            }
        )
        existing_fks = (
            {fk["name"] for fk in inspector.get_foreign_keys("rca_records") if fk.get("name")}
            if inspector
            else {"fk_rca_records_submitted_by_id", "fk_rca_records_reviewed_by_id"}
        )
        with op.batch_alter_table("rca_records") as batch_op:
            for fk_name in (
                "fk_rca_records_reviewed_by_id",
                "fk_rca_records_submitted_by_id",
            ):
                if fk_name in existing_fks:
                    batch_op.drop_constraint(fk_name, type_="foreignkey")
            for col in (
                "review_feedback",
                "reviewed_at",
                "reviewed_by_id",
                "submitted_at",
                "submitted_by_id",
                "current_version",
                "timeline",
            ):
                if col in existing_cols:
                    batch_op.drop_column(col)
