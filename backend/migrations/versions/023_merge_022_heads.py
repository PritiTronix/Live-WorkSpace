"""Merge 022_discussion_notifications_and_user_prefs and 022_ticket_acknowledgment_fields

Revision ID: 023_merge_022_heads
Revises: 022_discussion_notifications_and_user_prefs, 022_ticket_acknowledgment_fields
Create Date: 2026-12-05
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

# revision identifiers, used by Alembic.
revision: str = "023_merge_022_heads"
down_revision: Union[str, tuple[str, ...], None] = (
    "022_discussion_notifications_and_user_prefs",
    "022_ticket_acknowledgment_fields",
)
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    pass


def downgrade() -> None:
    pass
