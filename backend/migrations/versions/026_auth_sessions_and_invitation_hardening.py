"""Add persistent multi-device auth sessions, refresh tokens, token_version, and invitation security columns

Revision ID: 026_auth_sessions_and_invitation_hardening
Revises: 025_sla_lifecycle_columns
Create Date: 2026-12-09
"""
from __future__ import annotations

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision: str = "026_auth_sessions_and_invitation_hardening"
down_revision: Union[str, tuple[str, ...], None] = "025_sla_lifecycle_columns"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    dialect = bind.dialect.name

    # 1. Add users.token_version for global session/access-token invalidation
    if inspector.has_table("users"):
        user_cols = {c["name"] for c in inspector.get_columns("users")}
        if "token_version" not in user_cols:
            op.add_column(
                "users",
                sa.Column(
                    "token_version",
                    sa.Integer(),
                    nullable=False,
                    server_default=sa.text("0"),
                ),
            )

    # 2. Create auth_sessions for device-specific persistent sessions
    if not inspector.has_table("auth_sessions"):
        op.create_table(
            "auth_sessions",
            sa.Column("id", sa.String(length=36), primary_key=True, nullable=False),
            sa.Column(
                "user_id",
                sa.String(length=36),
                sa.ForeignKey("users.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column("device_label", sa.String(length=120), nullable=True),
            sa.Column("ip_hash", sa.String(length=64), nullable=True),
            sa.Column(
                "created_at",
                sa.DateTime(timezone=True),
                nullable=False,
                server_default=sa.text("now()") if dialect == "postgresql" else sa.text("CURRENT_TIMESTAMP"),
            ),
            sa.Column(
                "last_used_at",
                sa.DateTime(timezone=True),
                nullable=False,
                server_default=sa.text("now()") if dialect == "postgresql" else sa.text("CURRENT_TIMESTAMP"),
            ),
            sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("revoked_reason", sa.String(length=64), nullable=True),
        )
        op.create_index("ix_auth_sessions_user_id", "auth_sessions", ["user_id"])
        op.create_index("ix_auth_sessions_expires_at", "auth_sessions", ["expires_at"])
        op.create_index("ix_auth_sessions_revoked_at", "auth_sessions", ["revoked_at"])

    # 3. Create auth_refresh_tokens for atomic single-use rotation & replay detection
    if not inspector.has_table("auth_refresh_tokens"):
        op.create_table(
            "auth_refresh_tokens",
            sa.Column("id", sa.String(length=36), primary_key=True, nullable=False),
            sa.Column(
                "session_id",
                sa.String(length=36),
                sa.ForeignKey("auth_sessions.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column(
                "user_id",
                sa.String(length=36),
                sa.ForeignKey("users.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column("token_hash", sa.String(length=64), nullable=False),
            sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
            sa.Column("consumed_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column(
                "created_at",
                sa.DateTime(timezone=True),
                nullable=False,
                server_default=sa.text("now()") if dialect == "postgresql" else sa.text("CURRENT_TIMESTAMP"),
            ),
            sa.UniqueConstraint("token_hash", name="uq_auth_refresh_tokens_token_hash"),
        )
        op.create_index("ix_auth_refresh_tokens_session_id", "auth_refresh_tokens", ["session_id"])
        op.create_index("ix_auth_refresh_tokens_user_id", "auth_refresh_tokens", ["user_id"])
        op.create_index("ix_auth_refresh_tokens_expires_at", "auth_refresh_tokens", ["expires_at"])

    # 4. Harden user_invitations for hashed tokens, single-use acceptance, and revocation
    if inspector.has_table("user_invitations"):
        inv_cols = {c["name"] for c in inspector.get_columns("user_invitations")}
        inv_indexes = {idx["name"] for idx in inspector.get_indexes("user_invitations")}

        if "token" in inv_cols:
            if dialect == "postgresql":
                op.alter_column(
                    "user_invitations",
                    "token",
                    existing_type=sa.String(length=128),
                    nullable=True,
                )

        add_cols = [
            ("token_hash", sa.String(length=64), True, None),
            ("accepted_at", sa.DateTime(timezone=True), True, None),
            ("accepted_by_user_id", sa.String(length=36), True, ("users", "id", "SET NULL")),
            ("revoked_at", sa.DateTime(timezone=True), True, None),
            ("revoked_by_id", sa.String(length=36), True, ("users", "id", "SET NULL")),
            ("project_id", sa.String(length=36), True, ("projects", "id", "SET NULL")),
            ("note", sa.String(length=500), True, None),
        ]
        for col_name, col_type, nullable, fk_spec in add_cols:
            if col_name not in inv_cols:
                op.add_column("user_invitations", sa.Column(col_name, col_type, nullable=nullable))
                if fk_spec is not None and dialect == "postgresql":
                    ref_table, ref_col, ondelete = fk_spec
                    op.create_foreign_key(
                        f"fk_user_invitations_{col_name}",
                        "user_invitations",
                        ref_table,
                        [col_name],
                        [ref_col],
                        ondelete=ondelete,
                    )

        if "uq_user_invitations_token_hash" not in inv_indexes:
            op.create_index(
                "uq_user_invitations_token_hash",
                "user_invitations",
                ["token_hash"],
                unique=True,
            )

        if "uq_user_invitations_active_pending" not in inv_indexes:
            if dialect == "postgresql":
                op.execute(
                    sa.text(
                        "CREATE UNIQUE INDEX uq_user_invitations_active_pending "
                        "ON user_invitations (organization_id, lower(email)) "
                        "WHERE status = 'pending'"
                    )
                )
            else:
                op.create_index(
                    "uq_user_invitations_active_pending",
                    "user_invitations",
                    ["organization_id", "email"],
                    unique=True,
                    sqlite_where=sa.text("status = 'pending'"),
                )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    dialect = bind.dialect.name

    if inspector.has_table("user_invitations"):
        inv_cols = {c["name"] for c in inspector.get_columns("user_invitations")}
        inv_indexes = {idx["name"] for idx in inspector.get_indexes("user_invitations")}
        if "uq_user_invitations_active_pending" in inv_indexes:
            op.drop_index("uq_user_invitations_active_pending", table_name="user_invitations")
        if "uq_user_invitations_token_hash" in inv_indexes:
            op.drop_index("uq_user_invitations_token_hash", table_name="user_invitations")

        for col_name in ("note", "project_id", "revoked_by_id", "revoked_at", "accepted_by_user_id", "accepted_at", "token_hash"):
            if col_name in inv_cols:
                if dialect == "postgresql" and col_name in ("accepted_by_user_id", "revoked_by_id", "project_id"):
                    try:
                        op.drop_constraint(f"fk_user_invitations_{col_name}", "user_invitations", type_="foreignkey")
                    except Exception:
                        pass
                op.drop_column("user_invitations", col_name)

    if inspector.has_table("auth_refresh_tokens"):
        op.drop_index("ix_auth_refresh_tokens_expires_at", table_name="auth_refresh_tokens")
        op.drop_index("ix_auth_refresh_tokens_user_id", table_name="auth_refresh_tokens")
        op.drop_index("ix_auth_refresh_tokens_session_id", table_name="auth_refresh_tokens")
        op.drop_table("auth_refresh_tokens")

    if inspector.has_table("auth_sessions"):
        op.drop_index("ix_auth_sessions_revoked_at", table_name="auth_sessions")
        op.drop_index("ix_auth_sessions_expires_at", table_name="auth_sessions")
        op.drop_index("ix_auth_sessions_user_id", table_name="auth_sessions")
        op.drop_table("auth_sessions")

    if inspector.has_table("users"):
        user_cols = {c["name"] for c in inspector.get_columns("users")}
        if "token_version" in user_cols:
            op.drop_column("users", "token_version")
