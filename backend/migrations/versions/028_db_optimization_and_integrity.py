"""Database optimization, case-insensitive email uniqueness, missing query indexes, and integrity constraints

Revision ID: 028_db_optimization_and_integrity
Revises: 027_membership_backfill
Create Date: 2026-12-09
"""
from __future__ import annotations

from typing import List, Sequence, Tuple, Union

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision: str = "028_db_optimization_and_integrity"
down_revision: Union[str, tuple[str, ...], None] = "027_membership_backfill"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

# Non-redundant indexes targeting high-frequency workspace filters & sorts
TABLE_INDEXES: List[Tuple[str, str, List[str]]] = [
    ("memberships", "ix_memberships_org_status", ["organization_id", "status"]),
    ("projects", "ix_projects_org_archived_updated", ["organization_id", "is_archived", "updated_at"]),
    ("projects", "ix_projects_org_visibility", ["organization_id", "visibility"]),
    ("project_members", "ix_project_members_user_id", ["user_id"]),
    ("tasks", "ix_tasks_org_assignee_status", ["organization_id", "assignee_id", "status"]),
    ("tasks", "ix_tasks_org_created_at", ["organization_id", "created_at"]),
    ("tickets", "ix_tickets_assignee_ack_status", ["assignee_id", "ack_status", "status"]),
    ("tickets", "ix_tickets_project_created_at", ["project_id", "created_at"]),
    ("tickets", "ix_tickets_deadline", ["deadline"]),
    ("tickets", "ix_tickets_reporter_id", ["reporter_id"]),
    ("ticket_comments", "ix_ticket_comments_ticket_created", ["ticket_id", "created_at"]),
    ("ticket_activities", "ix_ticket_activities_ticket_created", ["ticket_id", "created_at"]),
    ("task_comments", "ix_task_comments_task_created", ["task_id", "created_at"]),
    ("task_attachments", "ix_task_attachments_task_created", ["task_id", "created_at"]),
    ("notifications", "ix_notifications_user_org_read_created", ["user_id", "organization_id", "is_read", "created_at"]),
    ("discussions", "ix_discussions_project_pinned_created", ["project_id", "is_pinned", "created_at"]),
    ("discussion_comments", "ix_discussion_comments_disc_created", ["discussion_id", "created_at"]),
]


def _existing_index_names(bind: sa.engine.Connection, inspector: sa.Inspector, table_name: str) -> set[str]:
    if bind.dialect.name == "sqlite":
        rows = bind.execute(sa.text(f'PRAGMA index_list("{table_name}")')).fetchall()
        return {str(r[1]) for r in rows if len(r) > 1 and r[1]}
    return {idx["name"] for idx in inspector.get_indexes(table_name) if idx.get("name")}


def _existing_unique_names(inspector: sa.Inspector, table_name: str) -> set[str]:
    return {c["name"] for c in inspector.get_unique_constraints(table_name) if c.get("name")}


def _existing_column_names(inspector: sa.Inspector, table_name: str) -> set[str]:
    return {c["name"] for c in inspector.get_columns(table_name) if c.get("name")}


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    dialect = bind.dialect.name

    # 1. Fail-fast pre-check & creation of case-insensitive unique LOWER(email) index on users
    if inspector.has_table("users"):
        user_cols = _existing_column_names(inspector, "users")
        if "email" in user_cols:
            dup_emails = bind.execute(
                sa.text(
                    """
                    SELECT COUNT(*) FROM (
                        SELECT LOWER(email) FROM users GROUP BY LOWER(email) HAVING COUNT(*) > 1
                    ) d
                    """
                )
            ).scalar_one()
            if dup_emails:
                raise RuntimeError(
                    f"Aborting migration 028: {dup_emails} case-insensitive duplicate email group(s) exist in users."
                )

            user_indexes = _existing_index_names(bind, inspector, "users")
            if "uq_users_email_lower" not in user_indexes:
                op.execute(sa.text("CREATE UNIQUE INDEX uq_users_email_lower ON users (LOWER(email))"))

    # 2. Fail-fast pre-check & unique constraint on project_members(project_id, user_id)
    if inspector.has_table("project_members"):
        pm_cols = _existing_column_names(inspector, "project_members")
        if {"project_id", "user_id"}.issubset(pm_cols):
            dup_pm = bind.execute(
                sa.text(
                    """
                    SELECT COUNT(*) FROM (
                        SELECT project_id, user_id
                        FROM project_members
                        GROUP BY project_id, user_id
                        HAVING COUNT(*) > 1
                    ) d
                    """
                )
            ).scalar_one()
            if dup_pm:
                raise RuntimeError(
                    f"Aborting migration 028: {dup_pm} duplicate (project_id, user_id) row(s) exist in project_members."
                )

            pm_uniques = _existing_unique_names(inspector, "project_members")
            pm_indexes = _existing_index_names(bind, inspector, "project_members")
            if "uq_project_members_project_user" not in pm_uniques and "uq_project_members_project_user" not in pm_indexes:
                if dialect == "postgresql":
                    op.create_unique_constraint(
                        "uq_project_members_project_user",
                        "project_members",
                        ["project_id", "user_id"],
                    )
                else:
                    op.create_index(
                        "uq_project_members_project_user",
                        "project_members",
                        ["project_id", "user_id"],
                        unique=True,
                    )

    # 3. Add non-redundant missing query indexes
    table_cols_cache: dict[str, set[str]] = {}
    for table_name, index_name, columns in TABLE_INDEXES:
        if not inspector.has_table(table_name):
            continue
        if table_name not in table_cols_cache:
            table_cols_cache[table_name] = _existing_column_names(inspector, table_name)
        if not set(columns).issubset(table_cols_cache[table_name]):
            continue
        existing = _existing_index_names(bind, inspector, table_name)
        if index_name not in existing:
            op.create_index(index_name, table_name, columns)


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind)
    dialect = bind.dialect.name

    for table_name, index_name, _ in reversed(TABLE_INDEXES):
        if not inspector.has_table(table_name):
            continue
        existing = _existing_index_names(bind, inspector, table_name)
        if index_name in existing:
            op.drop_index(index_name, table_name=table_name)

    if inspector.has_table("project_members"):
        pm_uniques = _existing_unique_names(inspector, "project_members")
        pm_indexes = _existing_index_names(bind, inspector, "project_members")
        if dialect == "postgresql" and "uq_project_members_project_user" in pm_uniques:
            op.drop_constraint("uq_project_members_project_user", "project_members", type_="unique")
        elif "uq_project_members_project_user" in pm_indexes:
            if dialect == "sqlite" and "uq_project_members_project_user" in pm_uniques:
                # SQLite table created via Base.metadata.create_all binds UniqueConstraint to autoindex; drop via batch_alter_table
                with op.batch_alter_table("project_members") as batch_op:
                    batch_op.drop_constraint("uq_project_members_project_user", type_="unique")
            else:
                op.drop_index("uq_project_members_project_user", table_name="project_members")

    if inspector.has_table("users"):
        user_indexes = _existing_index_names(bind, inspector, "users")
        if "uq_users_email_lower" in user_indexes:
            op.execute(sa.text("DROP INDEX uq_users_email_lower"))
