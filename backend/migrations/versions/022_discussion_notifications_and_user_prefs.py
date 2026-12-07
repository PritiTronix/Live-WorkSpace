"""Add user notification_preferences and discussion notification uniqueness index

Revision ID: 022_discussion_notifications_and_user_prefs
Revises: 021_task_activities_and_ticket_task_id
Create Date: 2026-12-04
"""
from alembic import op, context
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision = "022_discussion_notifications_and_user_prefs"
down_revision = "021_task_activities_and_ticket_task_id"
branch_labels = None
depends_on = None

INDEX_NAME = "uq_notifications_discussion_user_type_target"
INDEX_WHERE = sa.text(
    "target_id IS NOT NULL AND type IN "
    "('announcement_posted', 'discussion_posted', 'discussion_reply', 'discussion_mention')"
)


def upgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind) if not context.is_offline_mode() else None

    if inspector and inspector.has_table("users"):
        existing_user_cols = {c["name"] for c in inspector.get_columns("users")}
        if "notification_preferences" not in existing_user_cols:
            with op.batch_alter_table("users") as batch_op:
                batch_op.add_column(
                    sa.Column("notification_preferences", sa.Text(), nullable=True)
                )
    elif not inspector:
        with op.batch_alter_table("users") as batch_op:
            batch_op.add_column(
                sa.Column("notification_preferences", sa.Text(), nullable=True)
            )

    if inspector and inspector.has_table("notifications"):
        existing_indexes = {ix["name"] for ix in inspector.get_indexes("notifications")}
        if INDEX_NAME not in existing_indexes:
            op.create_index(
                INDEX_NAME,
                "notifications",
                ["user_id", "type", "target_id"],
                unique=True,
                postgresql_where=INDEX_WHERE,
                sqlite_where=INDEX_WHERE,
            )
    elif not inspector:
        op.create_index(
            INDEX_NAME,
            "notifications",
            ["user_id", "type", "target_id"],
            unique=True,
            postgresql_where=INDEX_WHERE,
            sqlite_where=INDEX_WHERE,
        )


def downgrade() -> None:
    bind = op.get_bind()
    inspector = sa.inspect(bind) if not context.is_offline_mode() else None

    if not inspector or (
        inspector.has_table("notifications")
        and INDEX_NAME in {ix["name"] for ix in inspector.get_indexes("notifications")}
    ):
        op.drop_index(INDEX_NAME, table_name="notifications")

    if not inspector or (
        inspector.has_table("users")
        and "notification_preferences" in {c["name"] for c in inspector.get_columns("users")}
    ):
        with op.batch_alter_table("users") as batch_op:
            batch_op.drop_column("notification_preferences")
