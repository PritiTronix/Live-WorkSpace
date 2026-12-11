"""Add teams and team_members tables for V1 Squad/Team management

Revision ID: 029_add_teams_and_team_members
Revises: 028_db_optimization_and_integrity
Create Date: 2026-12-11
"""
from __future__ import annotations

from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision: str = "029_add_teams_and_team_members"
down_revision: Union[str, tuple[str, ...], None] = "028_db_optimization_and_integrity"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _existing_indexes(bind: sa.engine.Connection, inspector: sa.Inspector, table_name: str) -> set[str]:
    if bind.dialect.name == "sqlite":
        rows = bind.execute(sa.text(f'PRAGMA index_list("{table_name}")')).fetchall()
        return {str(r[1]) for r in rows if len(r) > 1 and r[1]}
    return {idx["name"] for idx in inspector.get_indexes(table_name) if idx.get("name")}


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    dialect = bind.dialect.name

    if not inspector.has_table("teams"):
        op.create_table(
            "teams",
            sa.Column("id", sa.String(length=36), primary_key=True, nullable=False),
            sa.Column(
                "organization_id",
                sa.String(length=36),
                sa.ForeignKey("organizations.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column("name", sa.String(length=120), nullable=False),
            sa.Column("description", sa.Text(), nullable=True),
            sa.Column(
                "lead_id",
                sa.String(length=36),
                sa.ForeignKey("users.id", ondelete="SET NULL"),
                nullable=True,
            ),
            sa.Column(
                "created_by_id",
                sa.String(length=36),
                sa.ForeignKey("users.id", ondelete="SET NULL"),
                nullable=True,
            ),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=True),
        )
        op.create_index("ix_teams_organization_id", "teams", ["organization_id"])
        op.create_index("ix_teams_lead_id", "teams", ["lead_id"])
        op.create_index("ix_teams_org_created_at", "teams", ["organization_id", "created_at"])
        op.execute(sa.text("CREATE UNIQUE INDEX uq_teams_org_name_lower ON teams (organization_id, LOWER(name))"))

    if not inspector.has_table("team_members"):
        table_args = [
            sa.Column("id", sa.String(length=36), primary_key=True, nullable=False),
            sa.Column(
                "team_id",
                sa.String(length=36),
                sa.ForeignKey("teams.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column(
                "user_id",
                sa.String(length=36),
                sa.ForeignKey("users.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column(
                "organization_id",
                sa.String(length=36),
                sa.ForeignKey("organizations.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column(
                "added_by_id",
                sa.String(length=36),
                sa.ForeignKey("users.id", ondelete="SET NULL"),
                nullable=True,
            ),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        ]
        if dialect == "postgresql":
            table_args.append(sa.UniqueConstraint("team_id", "user_id", name="uq_team_members_team_user"))
        op.create_table("team_members", *table_args)
        if dialect != "postgresql":
            op.create_index("uq_team_members_team_user", "team_members", ["team_id", "user_id"], unique=True)
        op.create_index("ix_team_members_team_id", "team_members", ["team_id"])
        op.create_index("ix_team_members_user_id", "team_members", ["user_id"])
        op.create_index("ix_team_members_organization_id", "team_members", ["organization_id"])
        op.create_index("ix_team_members_org_user", "team_members", ["organization_id", "user_id"])


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    dialect = bind.dialect.name

    if inspector.has_table("team_members"):
        tm_indexes = _existing_indexes(bind, inspector, "team_members")
        for idx_name in (
            "ix_team_members_org_user",
            "ix_team_members_organization_id",
            "ix_team_members_user_id",
            "ix_team_members_team_id",
        ):
            if idx_name in tm_indexes:
                op.drop_index(idx_name, table_name="team_members")
        if dialect != "postgresql" and "uq_team_members_team_user" in tm_indexes:
            op.drop_index("uq_team_members_team_user", table_name="team_members")
        op.drop_table("team_members")

    if inspector.has_table("teams"):
        t_indexes = _existing_indexes(bind, inspector, "teams")
        if "uq_teams_org_name_lower" in t_indexes:
            op.execute(sa.text("DROP INDEX uq_teams_org_name_lower"))
        for idx_name in ("ix_teams_org_created_at", "ix_teams_lead_id", "ix_teams_organization_id"):
            if idx_name in t_indexes:
                op.drop_index(idx_name, table_name="teams")
        op.drop_table("teams")
