"""Add Google OAuth identity columns to users and oauth_login_states table

Revision ID: 030_google_oauth_identity
Revises: 029_add_teams_and_team_members
Create Date: 2026-12-13
"""
from __future__ import annotations

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa


revision: str = "030_google_oauth_identity"
down_revision: Union[str, tuple[str, ...], None] = "029_add_teams_and_team_members"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    dialect = bind.dialect.name

    if inspector.has_table("users"):
        user_cols = {c["name"] for c in inspector.get_columns("users")}
        user_indexes = {idx["name"] for idx in inspector.get_indexes("users")}
        user_uniques = {uc["name"] for uc in inspector.get_unique_constraints("users")}

        # Allow passwordless Google-only accounts without storing unusable dummy password strings
        if "hashed_password" in user_cols:
            if dialect == "postgresql":
                op.alter_column(
                    "users",
                    "hashed_password",
                    existing_type=sa.String(length=255),
                    nullable=True,
                )
            else:
                with op.batch_alter_table("users") as batch_op:
                    batch_op.alter_column(
                        "hashed_password",
                        existing_type=sa.String(length=255),
                        nullable=True,
                    )

        if "auth_provider" not in user_cols:
            op.add_column(
                "users",
                sa.Column(
                    "auth_provider",
                    sa.String(length=32),
                    nullable=False,
                    server_default=sa.text("'local'"),
                ),
            )
        if "google_sub" not in user_cols:
            op.add_column(
                "users",
                sa.Column("google_sub", sa.String(length=255), nullable=True),
            )
        if "google_linked_at" not in user_cols:
            op.add_column(
                "users",
                sa.Column("google_linked_at", sa.DateTime(timezone=True), nullable=True),
            )

        if "uq_users_google_sub" not in user_uniques and "ix_users_google_sub" not in user_indexes:
            if dialect == "postgresql":
                op.create_unique_constraint("uq_users_google_sub", "users", ["google_sub"])
            else:
                op.create_index("ix_users_google_sub", "users", ["google_sub"], unique=True)

    if not inspector.has_table("oauth_login_states"):
        op.create_table(
            "oauth_login_states",
            sa.Column("id", sa.String(length=36), primary_key=True, nullable=False),
            sa.Column("state_hash", sa.String(length=64), nullable=False),
            sa.Column("nonce_hash", sa.String(length=64), nullable=False),
            sa.Column("code_verifier", sa.String(length=255), nullable=False),
            sa.Column("browser_binding_hash", sa.String(length=64), nullable=False),
            sa.Column("purpose", sa.String(length=32), nullable=False, server_default=sa.text("'login'")),
            sa.Column(
                "target_user_id",
                sa.String(length=36),
                sa.ForeignKey("users.id", ondelete="CASCADE"),
                nullable=True,
            ),
            sa.Column("post_auth_redirect", sa.String(length=500), nullable=True),
            sa.Column("pending_google_sub", sa.String(length=255), nullable=True),
            sa.Column("pending_google_email", sa.String(length=255), nullable=True),
            sa.Column("failed_attempts", sa.Integer(), nullable=False, server_default=sa.text("0")),
            sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("consumed_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column(
                "created_at",
                sa.DateTime(timezone=True),
                nullable=False,
                server_default=sa.text("now()") if dialect == "postgresql" else sa.text("CURRENT_TIMESTAMP"),
            ),
            sa.UniqueConstraint("state_hash", name="uq_oauth_login_states_state_hash"),
        )
        op.create_index("ix_oauth_login_states_expires_at", "oauth_login_states", ["expires_at"])
        op.create_index("ix_oauth_login_states_consumed_at", "oauth_login_states", ["consumed_at"])
        op.create_index("ix_oauth_login_states_target_user_id", "oauth_login_states", ["target_user_id"])


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    dialect = bind.dialect.name

    if inspector.has_table("oauth_login_states"):
        op.drop_table("oauth_login_states")

    if inspector.has_table("users"):
        user_cols = {c["name"] for c in inspector.get_columns("users")}
        user_indexes = {idx["name"] for idx in inspector.get_indexes("users")}
        user_uniques = {uc["name"] for uc in inspector.get_unique_constraints("users")}

        if "uq_users_google_sub" in user_uniques:
            op.drop_constraint("uq_users_google_sub", "users", type_="unique")
        if "ix_users_google_sub" in user_indexes:
            op.drop_index("ix_users_google_sub", table_name="users")
        if "google_linked_at" in user_cols:
            op.drop_column("users", "google_linked_at")
        if "google_sub" in user_cols:
            op.drop_column("users", "google_sub")
        if "auth_provider" in user_cols:
            op.drop_column("users", "auth_provider")
        # Note: leave hashed_password nullable on downgrade if Google-only rows exist
        if dialect == "postgresql":
            pass
