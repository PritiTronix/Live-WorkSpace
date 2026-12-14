"""
Explicit, idempotent utility to migrate legacy local uploaded files to the
configured S3-compatible object storage bucket.

Safety guarantees:
- Defaults strictly to --dry-run (reads local disk + checks S3 HEAD only).
- Requires explicit --apply flag to upload objects and update DB key pointers.
- Idempotent: objects already present in S3 (HTTP 200 on HEAD) are skipped cleanly.
- Never prints secrets, database URLs, or user PII.
- Does not delete local source files automatically during migration.

Usage (do NOT run automatically against production without approval):
    python -m backend.scripts.migrate_local_storage_to_s3 --dry-run
    python -m backend.scripts.migrate_local_storage_to_s3 --apply
"""
from __future__ import annotations

import argparse
import asyncio
import mimetypes
import os
import sys
from pathlib import Path
from typing import Any, Dict, Optional

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from backend.app.core.config import settings
from backend.app.database import AsyncSessionLocal
from backend.app.models import (
    Discussion,
    DiscussionComment,
    Organization,
    Project,
    ProjectFile,
    Task,
    TaskAttachment,
    Ticket,
    TicketAttachment,
    User,
)
from backend.app.services.storage_service import (
    StorageService,
    build_avatar_key,
    build_discussion_attachment_key,
    build_org_logo_key,
    build_project_file_key,
    build_task_attachment_key,
    build_ticket_attachment_key,
    sanitize_filename,
    storage_service,
    validate_object_key,
    validate_storage_configuration,
)


def _guess_mime(path: Path, fallback: str = "application/octet-stream") -> str:
    guessed, _ = mimetypes.guess_type(str(path))
    return guessed or fallback


def _safe_candidate(root_dir: str, *parts: str) -> Optional[Path]:
    root = Path(os.path.abspath(root_dir)).resolve()
    cand = (root / Path(*parts)).resolve()
    try:
        cand.relative_to(root)
    except ValueError:
        return None
    if cand.exists() and cand.is_file():
        return cand
    return None


def _resolve_legacy_project_file(pf: ProjectFile) -> Optional[Path]:
    files_dir = os.path.abspath(os.path.join(settings.UPLOAD_DIR, "files"))
    candidates = []
    if pf.file_url and not pf.file_url.startswith(("http://", "https://", "org/")):
        candidates.append(os.path.basename(pf.file_url))
    if pf.name:
        candidates.append(f"{pf.id}_{sanitize_filename(pf.name)}")
        candidates.append(sanitize_filename(pf.name))
    for leaf in candidates:
        match = _safe_candidate(files_dir, leaf)
        if match:
            return match
    return None


def _resolve_legacy_ticket_attachment(att: TicketAttachment) -> Optional[Path]:
    dirs = [
        getattr(settings, "ATTACHMENT_UPLOAD_DIR", os.path.join(settings.UPLOAD_DIR, "ticket_attachments")),
        os.path.join(settings.UPLOAD_DIR, "tickets"),
        os.path.join(settings.UPLOAD_DIR, "discussions"),
    ]
    for base in dirs:
        candidates = []
        if att.stored_name and "/" not in att.stored_name and "\\" not in att.stored_name:
            candidates.append(att.stored_name)
        if att.filename:
            candidates.append(f"{att.id}_{att.filename}")
        if att.file_url:
            url_leaf = os.path.basename(att.file_url.split("?")[0].rstrip("/"))
            if url_leaf and url_leaf not in ("download", "preview"):
                candidates.append(url_leaf)
        for leaf in candidates:
            match = _safe_candidate(base, leaf)
            if match:
                return match
    return None


def _resolve_legacy_task_attachment(att: TaskAttachment) -> Optional[Path]:
    upload_root = os.path.abspath(settings.UPLOAD_DIR or "./uploads")
    try:
        clean_key = validate_object_key(att.storage_key)
    except Exception:
        clean_key = ""
    if clean_key:
        match = _safe_candidate(upload_root, clean_key)
        if match:
            return match
    if att.filename:
        return _safe_candidate(upload_root, "tasks", att.task_id, f"{att.id}_{sanitize_filename(att.filename)}")
    return None


async def migrate_legacy_storage(
    db: AsyncSession,
    *,
    apply: bool = False,
    storage: StorageService = storage_service,
) -> Dict[str, Any]:
    """Scan local legacy files and upload missing objects to configured S3 storage."""
    if storage.active_provider != "s3":
        raise RuntimeError("STORAGE_PROVIDER must be 's3' to migrate local files to object storage.")

    summary: Dict[str, int] = {
        "scanned": 0,
        "uploaded": 0,
        "already_present": 0,
        "missing_local": 0,
        "skipped_external": 0,
        "errors": 0,
    }

    async def _transfer(target_key: str, local_path: Path, content_type: str) -> bool:
        existing = await storage.head(target_key)
        if existing is not None:
            summary["already_present"] += 1
            return True
        if apply:
            data = await asyncio.to_thread(local_path.read_bytes)
            await storage.put_bytes(target_key, data, content_type=content_type)
            summary["uploaded"] += 1
            return True
        summary["uploaded"] += 1
        return False

    # 1. Project files
    pf_res = await db.execute(select(ProjectFile).options(selectinload(ProjectFile.project)))
    for pf in pf_res.scalars().all():
        summary["scanned"] += 1
        url_val = (pf.file_url or "").strip()
        if url_val.startswith(("http://", "https://")) and not _resolve_legacy_project_file(pf):
            summary["skipped_external"] += 1
            continue
        org_id = pf.project.organization_id if pf.project else None
        if not org_id:
            summary["missing_local"] += 1
            continue
        local_path = _resolve_legacy_project_file(pf)
        target_key = build_project_file_key(
            org_id, pf.project_id, pf.id, sanitize_filename(pf.name)
        )
        if not local_path:
            existing = await storage.head(target_key)
            if existing is not None:
                summary["already_present"] += 1
            else:
                summary["missing_local"] += 1
            continue
        try:
            await _transfer(target_key, local_path, _guess_mime(local_path))
        except Exception:
            summary["errors"] += 1

    # 2. Ticket and discussion attachments (including comment-linked and pending uploads)
    att_res = await db.execute(
        select(TicketAttachment).options(
            selectinload(TicketAttachment.ticket).selectinload(Ticket.project),
            selectinload(TicketAttachment.discussion).selectinload(Discussion.project),
            selectinload(TicketAttachment.discussion_comment)
            .selectinload(DiscussionComment.discussion)
            .selectinload(Discussion.project),
            selectinload(TicketAttachment.uploader),
        )
    )
    for att in att_res.scalars().all():
        summary["scanned"] += 1
        stored = (att.stored_name or "").strip()
        local_path = _resolve_legacy_ticket_attachment(att)
        ext = Path(att.filename or "").suffix.lower()

        if stored.startswith("org/"):
            target_key = stored
        elif att.ticket_id and att.ticket and att.ticket.project:
            target_key = build_ticket_attachment_key(
                att.ticket.project.organization_id,
                att.ticket_id,
                att.id,
                ext,
            )
        else:
            disc = att.discussion or (
                att.discussion_comment.discussion if att.discussion_comment else None
            )
            disc_org_id: Optional[str] = None
            disc_id_seg: Optional[str] = att.discussion_id
            if disc and disc.project:
                disc_org_id = disc.project.organization_id
                disc_id_seg = disc.id
            elif att.uploader and att.uploader.organization_id:
                disc_org_id = att.uploader.organization_id

            if not disc_org_id:
                summary["errors"] += 1
                continue

            target_key = build_discussion_attachment_key(
                disc_org_id,
                disc_id_seg,
                att.id,
                ext,
            )

        if not local_path:
            existing = await storage.head(target_key)
            if existing is not None:
                summary["already_present"] += 1
            else:
                summary["missing_local"] += 1
            continue
        try:
            await _transfer(target_key, local_path, att.content_type or _guess_mime(local_path))
            if apply and att.stored_name != target_key:
                att.stored_name = target_key
        except Exception:
            summary["errors"] += 1

    # 3. Task attachments
    task_att_res = await db.execute(
        select(TaskAttachment).options(selectinload(TaskAttachment.task))
    )
    for tatt in task_att_res.scalars().all():
        summary["scanned"] += 1
        local_path = _resolve_legacy_task_attachment(tatt)
        org_id = tatt.task.organization_id if tatt.task else "legacy"
        proj_id = (tatt.task.project_id or "workspace") if tatt.task else "workspace"
        target_key = (
            tatt.storage_key
            if (tatt.storage_key or "").startswith("org/")
            else build_task_attachment_key(org_id, proj_id, tatt.task_id, tatt.id, sanitize_filename(tatt.filename))
        )
        if not local_path:
            existing = await storage.head(target_key)
            if existing is not None:
                summary["already_present"] += 1
            else:
                summary["missing_local"] += 1
            continue
        try:
            await _transfer(target_key, local_path, tatt.mime_type or _guess_mime(local_path))
            if apply and tatt.storage_key != target_key:
                tatt.storage_key = target_key
        except Exception:
            summary["errors"] += 1

    # 4. User avatars on local disk
    avatars_dir = os.path.abspath(os.path.join(settings.UPLOAD_DIR, "avatars"))
    if os.path.isdir(avatars_dir):
        user_ids = set((await db.execute(select(User.id))).scalars().all())
        for fname in sorted(os.listdir(avatars_dir)):
            if not fname.startswith("avatar_") or "_" not in fname[len("avatar_"):]:
                continue
            uid = fname[len("avatar_"):].rsplit("_", 1)[0]
            if uid not in user_ids:
                continue
            summary["scanned"] += 1
            local_path = _safe_candidate(avatars_dir, fname)
            if not local_path:
                summary["missing_local"] += 1
                continue
            target_key = build_avatar_key(uid, fname)
            try:
                await _transfer(target_key, local_path, _guess_mime(local_path, "image/png"))
            except Exception:
                summary["errors"] += 1

    # 5. Organization logos on local disk
    logos_dir = os.path.abspath(os.path.join(settings.UPLOAD_DIR, "org_logos"))
    if os.path.isdir(logos_dir):
        org_ids = set((await db.execute(select(Organization.id))).scalars().all())
        for fname in sorted(os.listdir(logos_dir)):
            if not fname.startswith("logo_") or "_" not in fname[len("logo_"):]:
                continue
            oid = fname[len("logo_"):].rsplit("_", 1)[0]
            if oid not in org_ids:
                continue
            summary["scanned"] += 1
            local_path = _safe_candidate(logos_dir, fname)
            if not local_path:
                summary["missing_local"] += 1
                continue
            target_key = build_org_logo_key(oid, fname)
            try:
                await _transfer(target_key, local_path, _guess_mime(local_path, "image/png"))
            except Exception:
                summary["errors"] += 1

    if apply:
        await db.commit()
    else:
        await db.rollback()

    return summary


async def _main_async(apply: bool) -> int:
    validate_storage_configuration()
    async with AsyncSessionLocal() as db:
        result = await migrate_legacy_storage(db, apply=apply, storage=storage_service)
    mode = "APPLY" if apply else "DRY-RUN"
    print(f"[{mode}] Migration summary: {result}")
    return 1 if result["errors"] > 0 else 0


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Migrate legacy local workspace files to S3 object storage.")
    mode_group = parser.add_mutually_exclusive_group()
    mode_group.add_argument("--dry-run", action="store_true", help="Inspect without writing to S3 or updating DB (default).")
    mode_group.add_argument("--apply", action="store_true", help="Upload missing legacy local files to S3 and update DB keys.")
    args = parser.parse_args(argv)
    return asyncio.run(_main_async(apply=bool(args.apply)))


if __name__ == "__main__":
    sys.exit(main())
