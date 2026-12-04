import os
import re
import html
import time
import uuid
import json
import logging
from pathlib import Path
from typing import List, Optional, Dict, Tuple, Set
from datetime import datetime, timezone, timedelta
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, UploadFile, File, status
from fastapi.responses import FileResponse
from sqlalchemy import select, desc, or_, func, text
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import selectinload
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker
from backend.app.core.config import settings
from backend.app.core.websockets import ws_manager
from backend.app.database import get_db, AsyncSessionLocal
from backend.app.dependencies import get_current_active_user
from backend.app.models import (
    Discussion,
    DiscussionComment,
    Membership,
    Notification,
    Project,
    ProjectActivity,
    ProjectMember,
    TicketAttachment,
    AuditLog,
    User,
)
from backend.app.schemas import (
    DiscussionCreate,
    DiscussionUpdate,
    DiscussionPinUpdate,
    DiscussionRead,
    DiscussionCommentCreate,
    DiscussionCommentUpdate,
    DiscussionCommentRead,
    DiscussionMetaRead,
    DiscussionCategoryCount,
    DiscussionTopicCount,
    DiscussionTrendingTopic,
    DiscussionPinnedSummary,
    NotificationType,
    ReactionRequest,
    TicketAttachmentRead,
)
from backend.app.routes.notifications import _format_notification_item
from backend.app.routes.tickets import (
    validate_file_content,
    check_upload_rate_limit,
    _resolve_attachment_path,
    is_org_owner,
)

logger = logging.getLogger(__name__)
router = APIRouter()

CATEGORY_LABELS: Dict[str, str] = {
    "announcement": "Announcements",
    "question": "Questions & Help",
    "rfc": "Architecture RFCs",
    "general": "General",
    "discussion": "Discussions",
}

REACTION_ALIASES: Dict[str, str] = {
    "thumbs_up": "👍",
    "+1": "👍",
    "rocket": "🚀",
    "heart": "❤️",
    "eyes": "👀",
    "raised_hands": "🙌",
}

HASHTAG_RE = re.compile(r"(?<![\w/])#([a-zA-Z][a-zA-Z0-9_-]{1,30})(?!\w)")
MENTION_RE = re.compile(r"(?<![\w.])@([a-zA-Z0-9._-]+(?:@[a-zA-Z0-9._-]+\.[a-zA-Z]{2,})?)")
PREVIEW_MAX_LEN = 140
TITLE_MAX_LEN = 255
NOTIFICATION_BATCH_CONFLICT_WHERE = text(
    "target_id IS NOT NULL AND type IN "
    "('announcement_posted', 'discussion_posted', 'discussion_reply', 'discussion_mention')"
)


def _discussion_load_options():
    return (
        selectinload(Discussion.author),
        selectinload(Discussion.project),
        selectinload(Discussion.attachments).selectinload(TicketAttachment.uploader),
        selectinload(Discussion.comments).selectinload(DiscussionComment.author),
        selectinload(Discussion.comments).selectinload(DiscussionComment.attachments).selectinload(TicketAttachment.uploader),
    )


def _require_user_org_id(current_user: User) -> str:
    if not current_user.organization_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "organization_required", "message": "User has no associated organization workspace."},
        )
    return current_user.organization_id


async def _resolve_user_org_from_db(current_user: User, db: AsyncSession) -> Tuple[str, str]:
    """Resolve organization_id and membership role strictly from database membership."""
    mem_res = await db.execute(select(Membership).where(Membership.user_id == current_user.id))
    all_mems = mem_res.scalars().all()
    active_mems = [m for m in all_mems if m.status == "active"]
    if active_mems:
        if current_user.organization_id:
            matched = next((m for m in active_mems if m.organization_id == current_user.organization_id), None)
            if matched:
                return matched.organization_id, (matched.role or "member").strip().lower()
        first = active_mems[0]
        return first.organization_id, (first.role or "member").strip().lower()
    if all_mems:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "organization_required", "message": "User has no active organization membership."},
        )
    if current_user.organization_id:
        u_res = await db.execute(select(User).where(User.id == current_user.id))
        db_user = u_res.scalars().first()
        if db_user and db_user.organization_id:
            return db_user.organization_id, (db_user.role or "member").strip().lower()
        return current_user.organization_id, (current_user.role or "member").strip().lower()
    raise HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail={"code": "organization_required", "message": "User has no associated organization workspace."},
    )


def _is_authorized_org(project: Optional[Project], current_user: User) -> bool:
    if not project or not current_user.organization_id:
        return False
    return project.organization_id == current_user.organization_id


def _is_org_admin_or_owner(current_user: User, org_id: Optional[str], db_role: Optional[str] = None) -> bool:
    if not org_id:
        return False
    if db_role is not None:
        return db_role.strip().lower() in ("owner", "admin")
    loaded_memberships = getattr(current_user, "__dict__", {}).get("memberships") or []
    active_memberships = [
        m for m in loaded_memberships
        if m.organization_id == org_id and m.status == "active"
    ]
    if active_memberships:
        return any(m.role in ("owner", "admin") for m in active_memberships)
    if current_user.organization_id == org_id and (current_user.role or "").strip().lower() in ("owner", "admin"):
        return True
    return False


def _build_session_factory(db: AsyncSession):
    bind = getattr(db, "bind", None)
    if isinstance(bind, AsyncEngine):
        return async_sessionmaker(bind=bind, class_=AsyncSession, expire_on_commit=False)
    sync_bind = db.get_bind()
    if sync_bind is not None:
        return async_sessionmaker(bind=AsyncEngine(sync_bind), class_=AsyncSession, expire_on_commit=False)
    return AsyncSessionLocal


def _build_preview_text(raw_text: Optional[str], max_len: int = PREVIEW_MAX_LEN) -> str:
    cleaned = re.sub(r"\s+", " ", (raw_text or "").strip())
    if not cleaned:
        return ""
    if len(cleaned) > max_len:
        cleaned = cleaned[: max_len - 3].rstrip() + "..."
    return html.escape(cleaned, quote=True)


def _build_notif_title(prefix: str, raw_title: Optional[str], max_len: int = TITLE_MAX_LEN) -> str:
    cleaned = re.sub(r"\s+", " ", (raw_title or "").strip())
    safe_title = html.escape(cleaned, quote=True)
    full = f"{prefix}: {safe_title}" if safe_title else prefix
    if len(full) > max_len:
        return full[: max_len - 3].rstrip() + "..."
    return full


def _user_allows_discussion_notifications(user: User) -> bool:
    raw = getattr(user, "notification_preferences", None)
    if not raw:
        return True
    try:
        prefs = json.loads(raw) if isinstance(raw, str) else raw
        if isinstance(prefs, dict) and "discussions" in prefs:
            val = prefs["discussions"]
            if isinstance(val, dict):
                return bool(val.get("in_app", True))
            return bool(val)
    except Exception:
        return True
    return True


async def _get_allowed_project_users(
    db: AsyncSession,
    project: Project,
    org_id: str,
) -> List[User]:
    users_res = await db.execute(
        select(User)
        .join(Membership, Membership.user_id == User.id)
        .where(
            Membership.organization_id == org_id,
            Membership.status == "active",
            User.is_active.is_(True),
        )
    )
    active_users = users_res.scalars().all()

    visibility = (project.visibility or "organization").strip().lower()
    if visibility in ("restricted", "private"):
        pm_res = await db.execute(
            select(ProjectMember.user_id).where(ProjectMember.project_id == project.id)
        )
        allowed_ids = {uid for uid in pm_res.scalars().all() if uid}
        if project.lead_id:
            allowed_ids.add(project.lead_id)
        return [u for u in active_users if u.id in allowed_ids]
    return list(active_users)


async def _can_user_access_project(
    db: AsyncSession,
    project: Project,
    user_id: str,
    author_id: Optional[str] = None,
) -> bool:
    visibility = (project.visibility or "organization").strip().lower()
    if visibility not in ("restricted", "private"):
        return True
    if project.lead_id == user_id or (author_id and author_id == user_id):
        return True
    pm_res = await db.execute(
        select(ProjectMember.id).where(
            ProjectMember.project_id == project.id,
            ProjectMember.user_id == user_id,
        )
    )
    return pm_res.scalars().first() is not None


def _resolve_mentioned_user_ids(
    text_body: Optional[str],
    explicit_ids: Optional[List[str]],
    allowed_users: List[User],
    actor_id: str,
) -> Set[str]:
    allowed_map = {u.id: u for u in allowed_users if u.id != actor_id}
    if not allowed_map:
        return set()

    mentioned: Set[str] = set()
    for uid in (explicit_ids or []):
        if uid in allowed_map:
            mentioned.add(uid)

    if not text_body:
        return mentioned

    tokens = {m.lower() for m in MENTION_RE.findall(text_body)}
    if not tokens:
        return mentioned

    unique_lookup: Dict[str, str] = {}
    ambiguous_keys: Set[str] = set()

    def _register(key: str, uid: str) -> None:
        if not key:
            return
        if key in ambiguous_keys:
            return
        existing = unique_lookup.get(key)
        if existing and existing != uid:
            unique_lookup.pop(key, None)
            ambiguous_keys.add(key)
        else:
            unique_lookup[key] = uid

    for uid, u in allowed_map.items():
        email = (u.email or "").strip().lower()
        if email:
            _register(email, uid)
            _register(email.split("@")[0], uid)
        slack = (u.slack_handle or "").strip().lstrip("@").lower()
        if slack:
            _register(slack, uid)
        for name_val in (u.display_name, u.full_name):
            clean = (name_val or "").strip().lower()
            if clean:
                _register(re.sub(r"\s+", "_", clean), uid)
                _register(re.sub(r"\s+", ".", clean), uid)
                _register(clean.split()[0], uid)

    for tok in tokens:
        matched_uid = unique_lookup.get(tok)
        if matched_uid:
            mentioned.add(matched_uid)

    return mentioned


async def _bulk_insert_and_push_notifications(
    db: AsyncSession,
    rows: List[Dict],
    actor: Optional[User],
    org_id: str,
    target_label: Optional[str],
) -> int:
    if not rows:
        return 0

    dialect_name = db.bind.dialect.name if db.bind is not None else "postgresql"
    inserted_ids: List[str] = []

    if dialect_name == "postgresql":
        stmt = (
            pg_insert(Notification)
            .values(rows)
            .on_conflict_do_nothing(
                index_elements=["user_id", "type", "target_id"],
                index_where=NOTIFICATION_BATCH_CONFLICT_WHERE,
            )
            .returning(Notification.id)
        )
        res = await db.execute(stmt)
        inserted_ids = list(res.scalars().all())
    else:
        target_ids = {r["target_id"] for r in rows if r.get("target_id")}
        types = {r["type"] for r in rows}
        existing_res = await db.execute(
            select(Notification.user_id, Notification.type, Notification.target_id).where(
                Notification.target_id.in_(target_ids),
                Notification.type.in_(types),
            )
        )
        existing_keys = set(existing_res.all())
        new_rows = [
            r for r in rows
            if (r["user_id"], r["type"], r.get("target_id")) not in existing_keys
        ]
        if new_rows:
            db.add_all([Notification(**r) for r in new_rows])
            inserted_ids = [r["id"] for r in new_rows]

    await db.commit()

    if not inserted_ids:
        return 0

    inserted_set = set(inserted_ids)
    discussion_map = None
    if target_label and rows[0].get("target_id"):
        discussion_map = {rows[0]["target_id"]: target_label}

    for r in rows:
        if r["id"] not in inserted_set:
            continue
        try:
            notif_obj = Notification(
                id=r["id"],
                user_id=r["user_id"],
                organization_id=r["organization_id"],
                type=r["type"],
                title=r["title"],
                body=r["body"],
                is_read=False,
                actor_id=r["actor_id"],
                target_id=r["target_id"],
                target_type=r["target_type"],
                target_route=r["target_route"],
                created_at=r["created_at"],
            )
            notif_obj.actor = actor
            item = _format_notification_item(notif_obj, discussion_map=discussion_map)
            await ws_manager.broadcast_to_user(
                r["user_id"],
                {
                    "event": "new_notification",
                    "user_id": r["user_id"],
                    "organization_id": org_id,
                    "notification": item.model_dump(mode="json"),
                },
                organization_id=org_id,
            )
        except Exception as exc:
            logger.warning(
                "WebSocket push failed for notification (entity_id=%s, error=%s)",
                r.get("target_id"),
                type(exc).__name__,
            )

    return len(inserted_ids)


async def dispatch_new_discussion_notifications(
    discussion_id: str,
    actor_id: str,
    org_id: str,
    mentioned_user_ids: Optional[List[str]] = None,
    session_factory=None,
) -> int:
    factory = session_factory or AsyncSessionLocal
    async with factory() as db:
        disc_res = await db.execute(
            select(Discussion)
            .options(selectinload(Discussion.project), selectinload(Discussion.author))
            .where(Discussion.id == discussion_id)
        )
        disc = disc_res.scalars().first()
        if not disc or not disc.project or disc.project.organization_id != org_id:
            return 0

        actor = disc.author
        if not actor:
            a_res = await db.execute(select(User).where(User.id == actor_id))
            actor = a_res.scalars().first()

        allowed_users = await _get_allowed_project_users(db, disc.project, org_id)
        is_announcement = (disc.category or "").strip().lower() == "announcement"
        now = datetime.now(timezone.utc)
        preview = _build_preview_text(disc.content)
        target_route = f"/workspace/discussions/{disc.id}"
        target_label = (disc.title[:60] + ("..." if len(disc.title) > 60 else "")) if disc.title else None

        rows: List[Dict] = []
        if is_announcement:
            title = _build_notif_title("Announcement", disc.title)
            for u in allowed_users:
                if u.id == actor_id:
                    continue
                rows.append({
                    "id": str(uuid.uuid4()),
                    "user_id": u.id,
                    "organization_id": org_id,
                    "type": NotificationType.announcement_posted.value,
                    "title": title,
                    "body": preview or "New announcement posted.",
                    "is_read": False,
                    "actor_id": actor_id,
                    "target_id": disc.id,
                    "target_type": "discussion",
                    "target_route": target_route,
                    "created_at": now,
                })
        else:
            mentioned_ids = _resolve_mentioned_user_ids(
                f"{disc.title}\n{disc.content}",
                mentioned_user_ids,
                allowed_users,
                actor_id,
            )
            mention_title = _build_notif_title("Mentioned in", disc.title)
            disc_title = _build_notif_title("New discussion", disc.title)
            for u in allowed_users:
                if u.id == actor_id:
                    continue
                if u.id in mentioned_ids:
                    rows.append({
                        "id": str(uuid.uuid4()),
                        "user_id": u.id,
                        "organization_id": org_id,
                        "type": NotificationType.discussion_mention.value,
                        "title": mention_title,
                        "body": preview or "You were mentioned in a discussion.",
                        "is_read": False,
                        "actor_id": actor_id,
                        "target_id": disc.id,
                        "target_type": "discussion",
                        "target_route": target_route,
                        "created_at": now,
                    })
                elif _user_allows_discussion_notifications(u):
                    rows.append({
                        "id": str(uuid.uuid4()),
                        "user_id": u.id,
                        "organization_id": org_id,
                        "type": NotificationType.discussion_posted.value,
                        "title": disc_title,
                        "body": preview or "New discussion posted.",
                        "is_read": False,
                        "actor_id": actor_id,
                        "target_id": disc.id,
                        "target_type": "discussion",
                        "target_route": target_route,
                        "created_at": now,
                    })

        return await _bulk_insert_and_push_notifications(db, rows, actor, org_id, target_label)


async def dispatch_discussion_reply_notifications(
    discussion_id: str,
    comment_id: str,
    actor_id: str,
    org_id: str,
    mentioned_user_ids: Optional[List[str]] = None,
    session_factory=None,
) -> int:
    factory = session_factory or AsyncSessionLocal
    async with factory() as db:
        disc_res = await db.execute(
            select(Discussion)
            .options(selectinload(Discussion.project))
            .where(Discussion.id == discussion_id)
        )
        disc = disc_res.scalars().first()
        if not disc or not disc.project or disc.project.organization_id != org_id:
            return 0

        comment_res = await db.execute(
            select(DiscussionComment)
            .options(selectinload(DiscussionComment.author))
            .where(DiscussionComment.id == comment_id, DiscussionComment.discussion_id == discussion_id)
        )
        comment = comment_res.scalars().first()
        if not comment:
            return 0

        actor = comment.author
        if not actor:
            a_res = await db.execute(select(User).where(User.id == actor_id))
            actor = a_res.scalars().first()

        allowed_users = await _get_allowed_project_users(db, disc.project, org_id)
        allowed_by_id = {u.id: u for u in allowed_users if u.id != actor_id}

        earlier_res = await db.execute(
            select(DiscussionComment.author_id).where(
                DiscussionComment.discussion_id == discussion_id,
                DiscussionComment.id != comment_id,
            )
        )
        earlier_replier_ids = {uid for uid in earlier_res.scalars().all() if uid}

        participant_ids = ({disc.author_id} | earlier_replier_ids) & set(allowed_by_id.keys())
        mentioned_ids = _resolve_mentioned_user_ids(
            comment.content,
            mentioned_user_ids,
            allowed_users,
            actor_id,
        )

        now = datetime.now(timezone.utc)
        preview = _build_preview_text(comment.content)
        target_route = f"/workspace/discussions/{disc.id}"
        target_label = (disc.title[:60] + ("..." if len(disc.title) > 60 else "")) if disc.title else None
        mention_title = _build_notif_title("Mentioned in reply", disc.title)
        reply_title = _build_notif_title("New reply on", disc.title)

        rows: List[Dict] = []
        for uid in mentioned_ids:
            if uid not in allowed_by_id:
                continue
            rows.append({
                "id": str(uuid.uuid4()),
                "user_id": uid,
                "organization_id": org_id,
                "type": NotificationType.discussion_mention.value,
                "title": mention_title,
                "body": preview or "You were mentioned in a reply.",
                "is_read": False,
                "actor_id": actor_id,
                "target_id": comment.id,
                "target_type": "discussion_comment",
                "target_route": target_route,
                "created_at": now,
            })

        for uid in (participant_ids - mentioned_ids):
            rows.append({
                "id": str(uuid.uuid4()),
                "user_id": uid,
                "organization_id": org_id,
                "type": NotificationType.discussion_reply.value,
                "title": reply_title,
                "body": preview or "New reply posted.",
                "is_read": False,
                "actor_id": actor_id,
                "target_id": comment.id,
                "target_type": "discussion_comment",
                "target_route": target_route,
                "created_at": now,
            })

        return await _bulk_insert_and_push_notifications(db, rows, actor, org_id, target_label)


async def _safe_run_notification_task(coro_fn, *args, entity_id: str = "", **kwargs) -> None:
    try:
        await coro_fn(*args, **kwargs)
    except Exception as exc:
        logger.error(
            "Failed to dispatch discussion notifications (entity_id=%s, error=%s)",
            entity_id,
            type(exc).__name__,
        )


def _ensure_aware_utc(dt: Optional[datetime]) -> Optional[datetime]:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


def _extract_tags(text: Optional[str]) -> List[str]:
    if not text:
        return []
    seen: Set[str] = set()
    ordered: List[str] = []
    for match in HASHTAG_RE.findall(text):
        tag = match.lower()
        if tag not in seen:
            seen.add(tag)
            ordered.append(tag)
    return ordered


def _parse_reactions_raw(reactions_str: Optional[str]) -> Dict:
    if not reactions_str:
        return {}
    try:
        parsed = json.loads(reactions_str)
        return parsed if isinstance(parsed, dict) else {}
    except Exception:
        return {}


def _compute_reaction_summary(reactions_str: Optional[str], current_user_id: str) -> Tuple[Dict[str, int], List[str]]:
    raw = _parse_reactions_raw(reactions_str)
    counts: Dict[str, int] = {}
    user_reacted: Set[str] = set()

    for key, val in raw.items():
        emoji = REACTION_ALIASES.get(str(key), str(key))
        if isinstance(val, list):
            unique_users = {str(u) for u in val if u}
            if unique_users:
                counts[emoji] = counts.get(emoji, 0) + len(unique_users)
                if current_user_id in unique_users:
                    user_reacted.add(emoji)
        elif isinstance(val, dict):
            base = max(0, int(val.get("base", 0) or 0))
            unique_users = {str(u) for u in (val.get("users") or []) if u}
            total = base + len(unique_users)
            if total > 0:
                counts[emoji] = counts.get(emoji, 0) + total
            if current_user_id in unique_users:
                user_reacted.add(emoji)
        elif isinstance(val, (int, float)) and val > 0:
            counts[emoji] = counts.get(emoji, 0) + int(val)

    return counts, sorted(user_reacted)


def _serialize_discussion(disc: Discussion, current_user: User) -> DiscussionRead:
    dto = DiscussionRead.model_validate(disc)
    dto.comments.sort(key=lambda c: _ensure_aware_utc(c.created_at) or datetime.min.replace(tzinfo=timezone.utc))
    dto.comment_count = len(dto.comments)
    counts, user_reactions = _compute_reaction_summary(disc.reactions, current_user.id)
    dto.reaction_counts = counts
    dto.user_reactions = user_reactions
    dto.visibility = None
    return dto


async def _get_authorized_discussion(
    discussion_id: str,
    current_user: User,
    db: AsyncSession,
    full_load: bool = False,
) -> Discussion:
    """Verifies discussion existence, DB organization membership, and restricted audience access."""
    org_id, _ = await _resolve_user_org_from_db(current_user, db)
    options = _discussion_load_options() if full_load else (
        selectinload(Discussion.project),
        selectinload(Discussion.author),
    )
    res = await db.execute(
        select(Discussion)
        .options(*options)
        .where(Discussion.id == discussion_id)
    )
    disc = res.scalars().first()
    if not disc or not disc.project or disc.project.organization_id != org_id:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "not_found", "message": "Discussion not found"},
        )
    if not await _can_user_access_project(db, disc.project, current_user.id, author_id=disc.author_id):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "not_found", "message": "Discussion not found"},
        )
    return disc


def _category_display_label(key: str) -> str:
    if key in CATEGORY_LABELS:
        return CATEGORY_LABELS[key]
    return key.replace("_", " ").title()


@router.get("/meta", response_model=DiscussionMetaRead)
async def get_discussions_meta(
    project_id: Optional[str] = Query(None, description="Filter metadata by project ID"),
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Compute real categories, topics, trending topics (7d), and pinned notices for the user's organization."""
    org_id, _ = await _resolve_user_org_from_db(current_user, db)
    query = (
        select(Discussion)
        .options(selectinload(Discussion.comments), selectinload(Discussion.project))
        .join(Discussion.project)
        .where(Project.organization_id == org_id)
    )
    if project_id and project_id.lower() != "all":
        query = query.where(Discussion.project_id == project_id)

    res = await db.execute(query)
    raw_discs = res.scalars().all()
    discs = []
    for d in raw_discs:
        if d.project and await _can_user_access_project(db, d.project, current_user.id, author_id=d.author_id):
            discs.append(d)

    cat_counts: Dict[str, int] = {}
    topic_counts: Dict[str, int] = {}
    trending_contrib: Dict[str, int] = {}
    trending_threads: Dict[str, Set[str]] = {}
    pinned_list: List[DiscussionPinnedSummary] = []

    cutoff = datetime.now(timezone.utc) - timedelta(days=7)

    for disc in discs:
        cat_key = (disc.category or "general").strip().lower() or "general"
        cat_counts[cat_key] = cat_counts.get(cat_key, 0) + 1

        if disc.is_pinned:
            pinned_list.append(
                DiscussionPinnedSummary(
                    id=disc.id,
                    title=disc.title,
                    category=cat_key,
                    created_at=disc.created_at,
                    updated_at=disc.updated_at,
                )
            )

        disc_tags = _extract_tags(f"{disc.title}\n{disc.content}")
        for tag in disc_tags:
            topic_counts[tag] = topic_counts.get(tag, 0) + 1

        disc_created = _ensure_aware_utc(disc.created_at)
        if disc_created and disc_created >= cutoff:
            for tag in disc_tags:
                trending_contrib[tag] = trending_contrib.get(tag, 0) + 1
                trending_threads.setdefault(tag, set()).add(disc.id)

        for comment in (disc.comments or []):
            comment_tags = _extract_tags(comment.content)
            for tag in comment_tags:
                if tag not in disc_tags:
                    topic_counts[tag] = topic_counts.get(tag, 0) + 1
            comment_created = _ensure_aware_utc(comment.created_at)
            if comment_created and comment_created >= cutoff:
                for tag in comment_tags:
                    trending_contrib[tag] = trending_contrib.get(tag, 0) + 1
                    trending_threads.setdefault(tag, set()).add(disc.id)

    categories = [
        DiscussionCategoryCount(key=k, label=_category_display_label(k), count=c)
        for k, c in sorted(cat_counts.items(), key=lambda item: (-item[1], item[0]))
        if c > 0
    ]

    topics = [
        DiscussionTopicCount(tag=t, count=c)
        for t, c in sorted(topic_counts.items(), key=lambda item: (-item[1], item[0]))[:15]
        if c > 0
    ]

    trending_topics = [
        DiscussionTrendingTopic(
            tag=t,
            contributions_count=c,
            threads_count=len(trending_threads.get(t, set())),
        )
        for t, c in sorted(
            trending_contrib.items(),
            key=lambda item: (-item[1], -len(trending_threads.get(item[0], set())), item[0]),
        )[:5]
        if c > 0
    ]

    pinned_list.sort(
        key=lambda p: _ensure_aware_utc(p.updated_at or p.created_at) or datetime.min.replace(tzinfo=timezone.utc),
        reverse=True,
    )

    return DiscussionMetaRead(
        total_count=len(discs),
        categories=categories,
        topics=topics,
        trending_topics=trending_topics,
        pinned_discussions=pinned_list,
        unread_count=None,
    )


@router.get("", response_model=List[DiscussionRead])
@router.get("/", response_model=List[DiscussionRead], include_in_schema=False)
async def list_discussions(
    project_id: Optional[str] = Query(None, description="Filter by project ID"),
    category: Optional[str] = Query(None, description="Filter by category (announcement, rfc, question, general)"),
    topic: Optional[str] = Query(None, description="Filter by #tag topic"),
    search: Optional[str] = Query(None, description="Search in title or content"),
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db)
):
    """List discussions with authors, comments, and attachments scoped to tenant."""
    org_id, _ = await _resolve_user_org_from_db(current_user, db)
    query = (
        select(Discussion)
        .options(*_discussion_load_options())
        .join(Discussion.project)
        .where(Project.organization_id == org_id)
    )

    if project_id and project_id.lower() != "all":
        query = query.where(Discussion.project_id == project_id)
    if category and category.lower() != "all":
        query = query.where(func.lower(Discussion.category) == category.strip().lower())
    if search:
        s = f"%{search.strip()}%"
        query = query.where(Discussion.title.ilike(s) | Discussion.content.ilike(s))

    query = query.order_by(desc(Discussion.is_pinned), desc(Discussion.created_at))
    res = await db.execute(query)
    raw_discs = res.scalars().all()
    discs = []
    for d in raw_discs:
        if d.project and await _can_user_access_project(db, d.project, current_user.id, author_id=d.author_id):
            discs.append(d)

    if topic and topic.lower() != "all":
        clean_topic = topic.strip().lstrip("#").lower()
        filtered = []
        for d in discs:
            tags = set(_extract_tags(f"{d.title}\n{d.content}"))
            for c in (d.comments or []):
                tags.update(_extract_tags(c.content))
            if clean_topic in tags:
                filtered.append(d)
        discs = filtered

    return [_serialize_discussion(d, current_user) for d in discs]


@router.get("/{discussion_id}", response_model=DiscussionRead)
async def get_discussion(
    discussion_id: str,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db)
):
    """Retrieve a single discussion thread with comments, authors, and attachments."""
    disc = await _get_authorized_discussion(discussion_id, current_user, db, full_load=True)
    return _serialize_discussion(disc, current_user)


@router.post("", response_model=DiscussionRead, status_code=status.HTTP_201_CREATED)
@router.post("/", response_model=DiscussionRead, status_code=status.HTTP_201_CREATED, include_in_schema=False)
async def create_discussion(
    disc_in: DiscussionCreate,
    background_tasks: BackgroundTasks,
    project_id: Optional[str] = Query(None, description="Project ID"),
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db)
):
    """Create a new discussion topic or announcement in project within tenant with optional attachments."""
    org_id, db_role = await _resolve_user_org_from_db(current_user, db)
    is_admin_or_owner = _is_org_admin_or_owner(current_user, org_id, db_role=db_role)

    category = (disc_in.category or "general").strip().lower()
    if category == "announcement" and not is_admin_or_owner:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "forbidden", "message": "Only organization owners or administrators can create announcements."},
        )

    wants_pinned = bool(disc_in.is_pinned)
    if wants_pinned and not is_admin_or_owner:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "forbidden", "message": "Only organization owners or administrators can pin discussions."},
        )

    target_project_id = project_id
    if not target_project_id:
        p_res = await db.execute(
            select(Project)
            .where(Project.organization_id == org_id)
            .order_by((Project.visibility != "organization").asc(), Project.created_at)
        )
        proj = p_res.scalars().first()
        if not proj:
            raise HTTPException(status_code=400, detail="No workspace project available in your organization")
        target_project_id = proj.id
    else:
        p_res = await db.execute(
            select(Project).where(
                Project.id == target_project_id,
                Project.organization_id == org_id
            )
        )
        proj = p_res.scalars().first()
        if not proj:
            raise HTTPException(status_code=404, detail="Project not found or not in your organization")
        if not await _can_user_access_project(db, proj, current_user.id):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail={"code": "forbidden", "message": "You do not have access to this restricted project."},
            )

    now = datetime.now(timezone.utc)
    new_disc = Discussion(
        project_id=target_project_id,
        author_id=current_user.id,
        title=disc_in.title.strip(),
        content=disc_in.content.strip(),
        category=category,
        is_pinned=wants_pinned,
        reactions="{}",
        created_at=now,
        updated_at=now,
    )
    db.add(new_disc)
    await db.flush()

    # Link optional attachments (max 5)
    if disc_in.attachment_ids:
        if len(disc_in.attachment_ids) > 5:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={"code": "too_many_attachments", "message": "A discussion can have at most 5 attachments."}
            )
        att_res = await db.execute(
            select(TicketAttachment).where(
                TicketAttachment.id.in_(disc_in.attachment_ids),
                TicketAttachment.uploader_id == current_user.id,
                TicketAttachment.discussion_id.is_(None),
                TicketAttachment.ticket_id.is_(None),
            )
        )
        found_atts = att_res.scalars().all()
        for fa in found_atts:
            fa.discussion_id = new_disc.id
            fa.file_url = f"/api/v1/discussions/{new_disc.id}/attachments/{fa.id}/download"

    activity = ProjectActivity(
        project_id=target_project_id,
        actor_id=current_user.id,
        action="discussion_created",
        category="discussions",
        target_type="discussion",
        target_id=new_disc.id,
        target_title=new_disc.title,
        details=f"Category: {new_disc.category}",
        created_at=now,
    )
    db.add(activity)
    await db.commit()

    background_tasks.add_task(
        _safe_run_notification_task,
        dispatch_new_discussion_notifications,
        discussion_id=new_disc.id,
        actor_id=current_user.id,
        org_id=org_id,
        mentioned_user_ids=disc_in.mentioned_user_ids,
        session_factory=_build_session_factory(db),
        entity_id=new_disc.id,
    )

    res = await db.execute(
        select(Discussion)
        .options(*_discussion_load_options())
        .where(Discussion.id == new_disc.id)
    )
    return _serialize_discussion(res.scalars().first(), current_user)


@router.patch("/{discussion_id}", response_model=DiscussionRead)
async def update_discussion(
    discussion_id: str,
    disc_in: DiscussionUpdate,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Edit a discussion (author, admin, or owner only; pin changes admin/owner only)."""
    disc = await _get_authorized_discussion(discussion_id, current_user, db, full_load=True)
    org_id = disc.project.organization_id
    is_admin_or_owner = _is_org_admin_or_owner(current_user, org_id)

    if disc.author_id != current_user.id and not is_admin_or_owner:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "forbidden", "message": "Only the author or organization administrators may edit this discussion."},
        )

    if disc_in.is_pinned is not None and bool(disc_in.is_pinned) != bool(disc.is_pinned):
        if not is_admin_or_owner:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail={"code": "forbidden", "message": "Only organization owners or administrators can pin or unpin discussions."},
            )
        disc.is_pinned = bool(disc_in.is_pinned)

    if disc_in.title is not None:
        disc.title = disc_in.title
    if disc_in.content is not None:
        disc.content = disc_in.content
    if disc_in.category is not None:
        next_category = disc_in.category.strip().lower()
        if next_category == "announcement" and not is_admin_or_owner:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail={"code": "forbidden", "message": "Only organization owners or administrators may set announcement category."},
            )
        disc.category = next_category

    now = datetime.now(timezone.utc)
    disc.updated_at = now
    db.add(
        AuditLog(
            organization_id=org_id,
            actor_id=current_user.id,
            action="discussion_updated",
            details=json.dumps({"discussion_id": disc.id, "title": disc.title}),
        )
    )
    await db.commit()

    res = await db.execute(
        select(Discussion)
        .options(*_discussion_load_options())
        .where(Discussion.id == disc.id)
    )
    return _serialize_discussion(res.scalars().first(), current_user)


@router.patch("/{discussion_id}/pin", response_model=DiscussionRead)
async def toggle_discussion_pin(
    discussion_id: str,
    payload: Optional[DiscussionPinUpdate] = None,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Pin or unpin a discussion (organization admin or owner only)."""
    disc = await _get_authorized_discussion(discussion_id, current_user, db, full_load=True)
    org_id = disc.project.organization_id

    if not _is_org_admin_or_owner(current_user, org_id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "forbidden", "message": "Only organization owners or administrators can pin or unpin discussions."},
        )

    target_state = (not disc.is_pinned) if (payload is None or payload.is_pinned is None) else bool(payload.is_pinned)
    disc.is_pinned = target_state
    disc.updated_at = datetime.now(timezone.utc)
    db.add(
        AuditLog(
            organization_id=org_id,
            actor_id=current_user.id,
            action="discussion_pinned" if target_state else "discussion_unpinned",
            details=json.dumps({"discussion_id": disc.id, "is_pinned": target_state}),
        )
    )
    await db.commit()

    res = await db.execute(
        select(Discussion)
        .options(*_discussion_load_options())
        .where(Discussion.id == disc.id)
    )
    return _serialize_discussion(res.scalars().first(), current_user)


@router.delete("/{discussion_id}")
async def delete_discussion(
    discussion_id: str,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Delete a discussion thread (author, admin, or owner only)."""
    disc = await _get_authorized_discussion(discussion_id, current_user, db, full_load=True)
    org_id = disc.project.organization_id
    is_admin_or_owner = _is_org_admin_or_owner(current_user, org_id)

    if disc.author_id != current_user.id and not is_admin_or_owner:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "forbidden", "message": "Only the author or organization administrators may delete this discussion."},
        )

    # Collect all attachment files on the discussion and its replies
    atts_to_clean = list(disc.attachments or [])
    for comment in (disc.comments or []):
        atts_to_clean.extend(comment.attachments or [])

    for att in atts_to_clean:
        candidate_path = _resolve_attachment_path(att)
        if candidate_path and os.path.exists(candidate_path) and os.path.isfile(candidate_path):
            try:
                os.remove(candidate_path)
            except Exception as e:
                logger.warning(f"Failed to remove discussion attachment file {candidate_path}: {e}")

    title_snapshot = disc.title
    await db.delete(disc)
    db.add(
        AuditLog(
            organization_id=org_id,
            actor_id=current_user.id,
            action="discussion_deleted",
            details=json.dumps({"discussion_id": discussion_id, "title": title_snapshot}),
        )
    )
    await db.commit()
    return {"success": True, "id": discussion_id}


@router.post("/{discussion_id}/reactions")
async def toggle_discussion_reaction(
    discussion_id: str,
    payload: ReactionRequest,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db)
):
    """Toggle an emoji reaction on a discussion per user (persisted on/off)."""
    disc = await _get_authorized_discussion(discussion_id, current_user, db, full_load=False)

    raw_emoji = (payload.emoji or "").strip()
    if not raw_emoji or len(raw_emoji) > 16:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "invalid_reaction", "message": "Invalid emoji reaction."},
        )

    emoji = REACTION_ALIASES.get(raw_emoji, raw_emoji)
    reactions_dict = _parse_reactions_raw(disc.reactions)

    # Consolidate any legacy alias keys for this canonical emoji
    alias_keys = [k for k, v in REACTION_ALIASES.items() if v == emoji and k in reactions_dict]
    if alias_keys:
        merged_users: List[str] = []
        base_count = 0
        for k in [emoji, *alias_keys]:
            existing = reactions_dict.pop(k, None)
            if isinstance(existing, list):
                merged_users.extend(str(u) for u in existing if u)
            elif isinstance(existing, dict):
                base_count += max(0, int(existing.get("base", 0) or 0))
                merged_users.extend(str(u) for u in (existing.get("users") or []) if u)
            elif isinstance(existing, (int, float)) and existing > 0:
                base_count += int(existing)
        deduped = list(dict.fromkeys(merged_users))
        if base_count > 0:
            reactions_dict[emoji] = {"base": base_count, "users": deduped}
        elif deduped:
            reactions_dict[emoji] = deduped

    current_entry = reactions_dict.get(emoji)
    if isinstance(current_entry, list):
        users = list(dict.fromkeys(str(u) for u in current_entry if u))
        if current_user.id in users:
            users = [u for u in users if u != current_user.id]
        else:
            users.append(current_user.id)
        if users:
            reactions_dict[emoji] = users
        else:
            reactions_dict.pop(emoji, None)
    elif isinstance(current_entry, dict):
        base_count = max(0, int(current_entry.get("base", 0) or 0))
        users = list(dict.fromkeys(str(u) for u in (current_entry.get("users") or []) if u))
        if current_user.id in users:
            users = [u for u in users if u != current_user.id]
        else:
            users.append(current_user.id)
        if base_count > 0:
            reactions_dict[emoji] = {"base": base_count, "users": users}
        elif users:
            reactions_dict[emoji] = users
        else:
            reactions_dict.pop(emoji, None)
    elif isinstance(current_entry, (int, float)) and current_entry > 0:
        reactions_dict[emoji] = {"base": int(current_entry), "users": [current_user.id]}
    else:
        reactions_dict[emoji] = [current_user.id]

    serialized = json.dumps(reactions_dict)
    disc.reactions = serialized
    await db.commit()

    counts, user_reactions = _compute_reaction_summary(serialized, current_user.id)
    return {
        "reactions": reactions_dict,
        "reaction_counts": counts,
        "user_reactions": user_reactions,
    }


@router.get("/{discussion_id}/comments", response_model=List[DiscussionCommentRead])
async def list_discussion_comments(
    discussion_id: str,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """List all replies on a discussion thread chronologically."""
    await _get_authorized_discussion(discussion_id, current_user, db, full_load=False)
    res = await db.execute(
        select(DiscussionComment)
        .options(
            selectinload(DiscussionComment.author),
            selectinload(DiscussionComment.attachments).selectinload(TicketAttachment.uploader),
        )
        .where(DiscussionComment.discussion_id == discussion_id)
        .order_by(DiscussionComment.created_at.asc())
    )
    return res.scalars().all()


@router.post("/{discussion_id}/comments", response_model=DiscussionCommentRead, status_code=status.HTTP_201_CREATED)
async def add_comment_to_discussion(
    discussion_id: str,
    comment_in: DiscussionCommentCreate,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db)
):
    """Reply or comment on a discussion thread with optional attachments."""
    disc = await _get_authorized_discussion(discussion_id, current_user, db)
    org_id = disc.project.organization_id

    now = datetime.now(timezone.utc)
    new_comment = DiscussionComment(
        discussion_id=discussion_id,
        author_id=current_user.id,
        content=(comment_in.content or "").strip(),
        created_at=now,
    )
    db.add(new_comment)
    disc.updated_at = now
    await db.flush()

    # Link optional attachments (max 5)
    if comment_in.attachment_ids:
        if len(comment_in.attachment_ids) > 5:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail={"code": "too_many_attachments", "message": "A reply can have at most 5 attachments."}
            )
        att_res = await db.execute(
            select(TicketAttachment).where(
                TicketAttachment.id.in_(comment_in.attachment_ids),
                TicketAttachment.uploader_id == current_user.id,
                TicketAttachment.ticket_id.is_(None),
                or_(
                    TicketAttachment.discussion_id.is_(None),
                    TicketAttachment.discussion_id == disc.id,
                ),
            )
        )
        found_atts = att_res.scalars().all()
        for fa in found_atts:
            fa.discussion_id = disc.id
            fa.discussion_comment_id = new_comment.id
            fa.file_url = f"/api/v1/discussions/{disc.id}/attachments/{fa.id}/download"

    activity = ProjectActivity(
        project_id=disc.project_id,
        actor_id=current_user.id,
        action="discussion_comment_added",
        category="discussions",
        target_type="discussion",
        target_id=disc.id,
        target_title=disc.title,
        details="Added reply",
        created_at=now,
    )
    db.add(activity)
    await db.commit()

    background_tasks.add_task(
        _safe_run_notification_task,
        dispatch_discussion_reply_notifications,
        discussion_id=disc.id,
        comment_id=new_comment.id,
        actor_id=current_user.id,
        org_id=org_id,
        mentioned_user_ids=comment_in.mentioned_user_ids,
        session_factory=_build_session_factory(db),
        entity_id=new_comment.id,
    )

    res = await db.execute(
        select(DiscussionComment)
        .options(
            selectinload(DiscussionComment.author),
            selectinload(DiscussionComment.attachments).selectinload(TicketAttachment.uploader),
        )
        .where(DiscussionComment.id == new_comment.id)
    )
    return res.scalars().first()


@router.patch("/{discussion_id}/comments/{comment_id}", response_model=DiscussionCommentRead)
async def update_discussion_comment(
    discussion_id: str,
    comment_id: str,
    comment_in: DiscussionCommentUpdate,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Edit a discussion reply (author, admin, or owner only)."""
    disc = await _get_authorized_discussion(discussion_id, current_user, db)
    org_id = disc.project.organization_id

    res = await db.execute(
        select(DiscussionComment)
        .options(
            selectinload(DiscussionComment.author),
            selectinload(DiscussionComment.attachments).selectinload(TicketAttachment.uploader),
        )
        .where(
            DiscussionComment.id == comment_id,
            DiscussionComment.discussion_id == discussion_id,
        )
    )
    comment = res.scalars().first()
    if not comment:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "not_found", "message": "Reply not found"},
        )

    if comment.author_id != current_user.id and not _is_org_admin_or_owner(current_user, org_id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "forbidden", "message": "Only the author or organization administrators may edit this reply."},
        )

    comment.content = comment_in.content
    disc.updated_at = datetime.now(timezone.utc)
    await db.commit()
    await db.refresh(comment)
    return comment


@router.delete("/{discussion_id}/comments/{comment_id}")
async def delete_discussion_comment(
    discussion_id: str,
    comment_id: str,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
):
    """Delete a discussion reply (author, admin, or owner only)."""
    disc = await _get_authorized_discussion(discussion_id, current_user, db)
    org_id = disc.project.organization_id

    res = await db.execute(
        select(DiscussionComment)
        .options(selectinload(DiscussionComment.attachments))
        .where(
            DiscussionComment.id == comment_id,
            DiscussionComment.discussion_id == discussion_id,
        )
    )
    comment = res.scalars().first()
    if not comment:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "not_found", "message": "Reply not found"},
        )

    if comment.author_id != current_user.id and not _is_org_admin_or_owner(current_user, org_id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "forbidden", "message": "Only the author or organization administrators may delete this reply."},
        )

    for att in (comment.attachments or []):
        candidate_path = _resolve_attachment_path(att)
        if candidate_path and os.path.exists(candidate_path) and os.path.isfile(candidate_path):
            try:
                os.remove(candidate_path)
            except Exception as e:
                logger.warning(f"Failed to remove reply attachment file {candidate_path}: {e}")

    await db.delete(comment)
    disc.updated_at = datetime.now(timezone.utc)
    await db.commit()
    return {"success": True, "id": comment_id}


# ---------------------------------------------------------------------------
# Attachment Endpoints for Discussions (Reusing Ticket Attachment Security)
# ---------------------------------------------------------------------------

async def _process_upload(
    file: UploadFile,
    current_user: User,
    db: AsyncSession,
    discussion: Optional[Discussion] = None,
) -> TicketAttachment:
    """Reusable secure file upload logic enforcing size, allowlist, and magic bytes."""
    check_upload_rate_limit(current_user.id)

    raw_filename = file.filename or "attachment.bin"
    safe_name = os.path.basename(raw_filename).replace("..", "").strip()
    if not safe_name:
        safe_name = "attachment.bin"

    ext = Path(safe_name).suffix.lower()
    allowed_exts = set(getattr(settings, "ATTACHMENT_ALLOWED_EXTENSIONS", [
        ".png", ".jpg", ".jpeg", ".webp", ".gif", ".pdf", ".txt", ".log", ".csv", ".json"
    ]))
    if ext not in allowed_exts:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "disallowed_file_type", "message": f"File extension '{ext}' is not permitted."}
        )

    upload_dir = getattr(settings, "ATTACHMENT_UPLOAD_DIR", os.path.join(settings.UPLOAD_DIR, "ticket_attachments"))
    os.makedirs(upload_dir, exist_ok=True)

    att_id = str(uuid.uuid4())
    stored_filename = f"{uuid.uuid4().hex}_{uuid.uuid4().hex}{ext}"
    destination_path = os.path.abspath(os.path.join(upload_dir, stored_filename))

    max_size = getattr(settings, "ATTACHMENT_MAX_FILE_SIZE_BYTES", 10 * 1024 * 1024)
    total_bytes = 0
    CHUNK_SIZE = 64 * 1024  # 64 KB

    try:
        with open(destination_path, "wb") as buffer:
            while True:
                chunk = await file.read(CHUNK_SIZE)
                if not chunk:
                    break
                total_bytes += len(chunk)
                if total_bytes > max_size:
                    buffer.close()
                    if os.path.exists(destination_path):
                        os.remove(destination_path)
                    max_mb = max_size / (1024 * 1024)
                    raise HTTPException(
                        status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                        detail={"code": "file_too_large", "message": f"File exceeds maximum allowed upload size of {max_mb:.0f} MB."}
                    )
                buffer.write(chunk)
    except Exception:
        if os.path.exists(destination_path):
            try:
                os.remove(destination_path)
            except Exception:
                pass
        raise
    finally:
        await file.close()

    try:
        with open(destination_path, "rb") as f:
            full_content = f.read()
        detected_mime = validate_file_content(full_content, ext)
    except HTTPException:
        if os.path.exists(destination_path):
            try:
                os.remove(destination_path)
            except Exception:
                pass
        raise

    now = datetime.now(timezone.utc)
    disc_id = discussion.id if discussion else None
    file_url = (
        f"/api/v1/discussions/{disc_id}/attachments/{att_id}/download"
        if disc_id else
        f"/api/v1/discussions/attachments/{att_id}/download"
    )

    att = TicketAttachment(
        id=att_id,
        ticket_id=None,
        discussion_id=disc_id,
        uploader_id=current_user.id,
        filename=safe_name,
        original_name=safe_name,
        stored_name=stored_filename,
        content_type=detected_mime,
        size_bytes=total_bytes,
        file_url=file_url,
        created_at=now,
    )
    db.add(att)

    org_id = discussion.project.organization_id if (discussion and discussion.project) else current_user.organization_id
    audit_entry = AuditLog(
        organization_id=org_id,
        actor_id=current_user.id,
        action="discussion_attachment_uploaded",
        details=json.dumps({
            "name": safe_name,
            "size_bytes": total_bytes,
            "discussion_id": disc_id,
        })
    )
    db.add(audit_entry)
    await db.commit()

    res_att = await db.execute(
        select(TicketAttachment)
        .options(selectinload(TicketAttachment.uploader))
        .where(TicketAttachment.id == att.id)
    )
    return res_att.scalars().first()


@router.post("/attachments", response_model=TicketAttachmentRead, status_code=status.HTTP_201_CREATED)
async def upload_standalone_discussion_attachment(
    file: UploadFile = File(...),
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db)
):
    """Upload attachment from discussion composer prior to thread creation."""
    return await _process_upload(file, current_user, db, discussion=None)


@router.post("/{discussion_id}/attachments", response_model=TicketAttachmentRead, status_code=status.HTTP_201_CREATED)
async def upload_discussion_attachment(
    discussion_id: str,
    file: UploadFile = File(...),
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db)
):
    """Upload attachment attached to an existing discussion thread."""
    if discussion_id in ("new", "composer"):
        return await _process_upload(file, current_user, db, discussion=None)
    discussion = await _get_authorized_discussion(discussion_id, current_user, db)
    return await _process_upload(file, current_user, db, discussion=discussion)


@router.get("/{discussion_id}/attachments", response_model=List[TicketAttachmentRead])
async def list_discussion_attachments(
    discussion_id: str,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db)
):
    """List all attachments belonging to a discussion thread."""
    discussion = await _get_authorized_discussion(discussion_id, current_user, db)
    res = await db.execute(
        select(TicketAttachment)
        .options(selectinload(TicketAttachment.uploader))
        .where(TicketAttachment.discussion_id == discussion.id)
        .order_by(TicketAttachment.created_at.desc())
    )
    return res.scalars().all()


async def _resolve_and_verify_attachment(
    attachment_id: str,
    current_user: User,
    db: AsyncSession,
    discussion_id: Optional[str] = None,
) -> TicketAttachment:
    """Verifies access to discussion attachment by organization membership."""
    query = (
        select(TicketAttachment)
        .options(
            selectinload(TicketAttachment.discussion).selectinload(Discussion.project),
            selectinload(TicketAttachment.uploader),
        )
        .where(
            or_(
                TicketAttachment.id == attachment_id,
                TicketAttachment.file_url.ilike(f"%{attachment_id}%")
            )
        )
    )
    if discussion_id and discussion_id not in ("new", "composer"):
        query = query.where(TicketAttachment.discussion_id == discussion_id)

    res = await db.execute(query)
    att = res.scalars().first()
    if not att:
        raise HTTPException(
            status_code=404,
            detail={"code": "not_found", "message": "Attachment record not found"}
        )

    # Permission check: if linked to discussion, must have org membership
    if att.discussion and att.discussion.project:
        if not _is_authorized_org(att.discussion.project, current_user):
            raise HTTPException(
                status_code=404,
                detail={"code": "not_found", "message": "Attachment record not found"}
            )
    else:
        # Pre-creation attachment: must belong to user's active organization
        user_org_id = _require_user_org_id(current_user)
        if att.uploader and att.uploader.organization_id != user_org_id:
            raise HTTPException(
                status_code=404,
                detail={"code": "not_found", "message": "Attachment record not found"}
            )

    return att


@router.get("/{discussion_id}/attachments/{attachment_id}/download")
@router.get("/attachments/{attachment_id}/download")
async def download_discussion_attachment(
    attachment_id: str,
    discussion_id: Optional[str] = None,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db)
):
    """
    Authenticated download endpoint:
    - Enforces Content-Disposition: attachment
    - Enforces Content-Type and X-Content-Type-Options: nosniff
    """
    att = await _resolve_and_verify_attachment(attachment_id, current_user, db, discussion_id)
    candidate_path = _resolve_attachment_path(att)
    if not candidate_path or not os.path.exists(candidate_path) or not os.path.isfile(candidate_path):
        raise HTTPException(
            status_code=404,
            detail={"code": "not_found", "message": "Attachment file not found on storage"}
        )

    filename = att.original_name or att.filename
    return FileResponse(
        path=candidate_path,
        filename=filename,
        media_type=att.content_type or "application/octet-stream",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "X-Content-Type-Options": "nosniff"
        }
    )


@router.get("/{discussion_id}/attachments/{attachment_id}/preview")
@router.get("/attachments/{attachment_id}/preview")
async def preview_discussion_attachment(
    attachment_id: str,
    discussion_id: Optional[str] = None,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db)
):
    """
    Authenticated inline preview endpoint for image attachments only:
    - Enforces Content-Disposition: inline
    - Enforces Content-Type and X-Content-Type-Options: nosniff
    """
    att = await _resolve_and_verify_attachment(attachment_id, current_user, db, discussion_id)
    if att.content_type not in ("image/png", "image/jpeg", "image/webp", "image/gif"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"code": "preview_not_supported", "message": "Inline preview is only supported for image attachments."}
        )

    candidate_path = _resolve_attachment_path(att)
    if not candidate_path or not os.path.exists(candidate_path) or not os.path.isfile(candidate_path):
        raise HTTPException(
            status_code=404,
            detail={"code": "not_found", "message": "Attachment file not found on storage"}
        )

    filename = att.original_name or att.filename
    return FileResponse(
        path=candidate_path,
        filename=filename,
        media_type=att.content_type,
        headers={
            "Content-Disposition": f'inline; filename="{filename}"',
            "X-Content-Type-Options": "nosniff"
        }
    )


@router.delete("/{discussion_id}/attachments/{attachment_id}")
@router.delete("/attachments/{attachment_id}")
async def delete_discussion_attachment(
    attachment_id: str,
    discussion_id: Optional[str] = None,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db)
):
    """
    Delete discussion attachment endpoint:
    - Only the uploader and organization owner/admin may delete.
    - Removes stored file from disk and records AuditLog.
    """
    att = await _resolve_and_verify_attachment(attachment_id, current_user, db, discussion_id)

    org_id = (
        att.discussion.project.organization_id
        if (att.discussion and att.discussion.project)
        else current_user.organization_id
    )

    is_owner_or_admin = _is_org_admin_or_owner(current_user, org_id)

    if att.uploader_id != current_user.id and not is_owner_or_admin:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail={"code": "forbidden", "message": "Only the uploader or organization administrators may delete this attachment."}
        )

    candidate_path = _resolve_attachment_path(att)
    if candidate_path and os.path.exists(candidate_path) and os.path.isfile(candidate_path):
        try:
            os.remove(candidate_path)
        except Exception as e:
            logger.warning(f"Failed to remove attachment file on disk {candidate_path}: {e}")

    await db.delete(att)
    audit = AuditLog(
        organization_id=org_id,
        actor_id=current_user.id,
        action="discussion_attachment_deleted",
        details=json.dumps({"attachment_id": att.id, "filename": att.original_name or att.filename}),
    )
    db.add(audit)
    await db.commit()

    return {"success": True, "message": "Attachment deleted successfully", "id": attachment_id}
