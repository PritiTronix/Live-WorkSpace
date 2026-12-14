"""
Isolated Batch 18 tests for Persistent Object Storage Integration.

Uses an isolated in-memory SQLite database, temporary local upload directories,
and an in-memory MockS3Client (simulating boto3 S3 responses, 404 NoSuchKey,
and 503 outages). Never writes to Neon PostgreSQL or live Neon S3.
"""
from __future__ import annotations

import os
import uuid
from datetime import datetime, timezone
from io import BytesIO
from pathlib import Path
from typing import Any, Dict, List, Optional

import httpx
import pytest
import pytest_asyncio
from botocore.exceptions import ClientError, EndpointConnectionError
from PIL import Image
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.config import settings
from backend.app.core.security import create_access_token
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import (
    Discussion,
    DiscussionComment,
    Membership,
    Organization,
    Project,
    ProjectFile,
    ProjectMember,
    Task,
    TaskAttachment,
    Ticket,
    TicketAttachment,
    User,
)
from backend.app.services.storage_service import (
    StorageConfigurationError,
    StorageError,
    StorageObjectNotFoundError,
    StorageUnavailableError,
    build_task_attachment_key,
    storage_service,
    validate_object_key,
    validate_storage_configuration,
)
from backend.scripts.migrate_local_storage_to_s3 import migrate_legacy_storage


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _make_png_bytes(color=(30, 120, 210)) -> bytes:
    buf = BytesIO()
    img = Image.new("RGB", (8, 8), color=color)
    img.save(buf, format="PNG")
    return buf.getvalue()


VALID_PNG_BYTES = _make_png_bytes()
ALT_PNG_BYTES = _make_png_bytes(color=(210, 80, 40))
VALID_PDF_BYTES = b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n"


class MockS3Client:
    """In-memory S3 client implementing the boto3 methods used by StorageService."""

    def __init__(self, expected_bucket: str = "test-bucket"):
        self.expected_bucket = expected_bucket
        self.objects: Dict[str, Dict[str, Any]] = {}
        self.fail_ops: Dict[str, Exception] = {}

    def _maybe_fail(self, op_name: str) -> None:
        exc = self.fail_ops.get(op_name)
        if exc is not None:
            raise exc

    def _check_bucket(self, bucket: str) -> None:
        if bucket != self.expected_bucket:
            raise ClientError(
                {"Error": {"Code": "NoSuchBucket", "Message": "Bucket missing"}, "ResponseMetadata": {"HTTPStatusCode": 404}},
                "S3Op",
            )

    def put_object(self, Bucket: str, Key: str, Body: bytes, ContentType: str = "application/octet-stream", **kwargs):
        self._maybe_fail("put_object")
        self._check_bucket(Bucket)
        data = bytes(Body)
        self.objects[Key] = {
            "Body": data,
            "ContentType": ContentType,
            "ContentLength": len(data),
            "Metadata": kwargs.get("Metadata", {}),
        }
        return {"ResponseMetadata": {"HTTPStatusCode": 200}}

    def get_object(self, Bucket: str, Key: str):
        self._maybe_fail("get_object")
        self._check_bucket(Bucket)
        obj = self.objects.get(Key)
        if obj is None:
            raise ClientError(
                {"Error": {"Code": "NoSuchKey", "Message": "The specified key does not exist."}, "ResponseMetadata": {"HTTPStatusCode": 404}},
                "GetObject",
            )
        return {
            "Body": BytesIO(obj["Body"]),
            "ContentType": obj["ContentType"],
            "ContentLength": obj["ContentLength"],
            "ResponseMetadata": {"HTTPStatusCode": 200},
        }

    def head_object(self, Bucket: str, Key: str):
        self._maybe_fail("head_object")
        self._check_bucket(Bucket)
        obj = self.objects.get(Key)
        if obj is None:
            raise ClientError(
                {"Error": {"Code": "404", "Message": "Not Found"}, "ResponseMetadata": {"HTTPStatusCode": 404}},
                "HeadObject",
            )
        return {
            "ContentType": obj["ContentType"],
            "ContentLength": obj["ContentLength"],
            "ResponseMetadata": {"HTTPStatusCode": 200},
        }

    def delete_object(self, Bucket: str, Key: str):
        self._maybe_fail("delete_object")
        self._check_bucket(Bucket)
        self.objects.pop(Key, None)
        return {"ResponseMetadata": {"HTTPStatusCode": 204}}

    def list_objects_v2(self, Bucket: str, Prefix: str = "", MaxKeys: int = 200, **kwargs):
        self._maybe_fail("list_objects_v2")
        self._check_bucket(Bucket)
        matching = sorted(k for k in self.objects.keys() if k.startswith(Prefix))[:MaxKeys]
        return {
            "Contents": [{"Key": k, "Size": self.objects[k]["ContentLength"]} for k in matching],
            "IsTruncated": False,
            "ResponseMetadata": {"HTTPStatusCode": 200},
        }

    def generate_presigned_url(self, ClientMethod: str, Params: Dict[str, Any], ExpiresIn: int = 300):
        self._maybe_fail("generate_presigned_url")
        return f"https://s3.mock.local/{Params['Bucket']}/{Params['Key']}?X-Amz-Expires={ExpiresIn}"


def _s3_503_error(op: str = "PutObject") -> ClientError:
    return ClientError(
        {"Error": {"Code": "ServiceUnavailable", "Message": "Storage temporarily unavailable"}, "ResponseMetadata": {"HTTPStatusCode": 503}},
        op,
    )


@pytest_asyncio.fixture
async def storage_env(monkeypatch, tmp_path):
    upload_dir = tmp_path / "uploads"
    att_dir = upload_dir / "ticket_attachments"
    upload_dir.mkdir(parents=True, exist_ok=True)
    att_dir.mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr(settings, "UPLOAD_DIR", str(upload_dir))
    monkeypatch.setattr(settings, "ATTACHMENT_UPLOAD_DIR", str(att_dir))
    monkeypatch.setattr(settings, "STORAGE_PROVIDER", "s3")
    monkeypatch.setattr(settings, "AWS_ENDPOINT_URL_S3", "https://storage.example.test")
    monkeypatch.setattr(settings, "AWS_ACCESS_KEY_ID", "test-ak")
    monkeypatch.setattr(settings, "AWS_SECRET_ACCESS_KEY", "test-sk")
    monkeypatch.setattr(settings, "AWS_REGION", "ap-southeast-1")
    monkeypatch.setattr(settings, "S3_BUCKET", "test-bucket")

    mock_s3 = MockS3Client(expected_bucket="test-bucket")
    storage_service.set_s3_client(mock_s3)

    # Point module-level legacy directories to isolated tmp_path dirs during tests
    from backend.app.routes import files as files_route
    from backend.app.routes import settings as settings_route
    from backend.app.routes import users as users_route

    legacy_files_dir = upload_dir / "files"
    legacy_avatars_dir = upload_dir / "avatars"
    legacy_logos_dir = upload_dir / "org_logos"
    legacy_files_dir.mkdir(parents=True, exist_ok=True)
    legacy_avatars_dir.mkdir(parents=True, exist_ok=True)
    legacy_logos_dir.mkdir(parents=True, exist_ok=True)

    monkeypatch.setattr(files_route, "FILES_DIR", str(legacy_files_dir))
    monkeypatch.setattr(users_route, "AVATARS_DIR", str(legacy_avatars_dir))
    monkeypatch.setattr(settings_route, "ORG_LOGOS_DIR", str(legacy_logos_dir))

    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
        echo=False,
    )
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)

    async def override_get_db():
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db

    org1_id = f"org_{uuid.uuid4().hex[:8]}"
    org2_id = f"org_{uuid.uuid4().hex[:8]}"
    owner_id = f"usr_{uuid.uuid4().hex[:8]}"
    member_id = f"usr_{uuid.uuid4().hex[:8]}"
    viewer_id = f"usr_{uuid.uuid4().hex[:8]}"
    org2_user_id = f"usr_{uuid.uuid4().hex[:8]}"
    proj_id = f"proj_{uuid.uuid4().hex[:8]}"
    ticket_id = f"tkt_{uuid.uuid4().hex[:8]}"
    task_id = f"tsk_{uuid.uuid4().hex[:8]}"
    disc_id = f"dsc_{uuid.uuid4().hex[:8]}"

    async with session_factory() as db:
        db.add_all([
            Organization(id=org1_id, name="Alpha Corp", slug=f"alpha-{uuid.uuid4().hex[:6]}", created_at=_utc_now()),
            Organization(id=org2_id, name="Beta Corp", slug=f"beta-{uuid.uuid4().hex[:6]}", created_at=_utc_now()),
        ])
        db.add_all([
            User(
                id=owner_id, email="owner@alpha.com", hashed_password="pw",
                full_name="Owner Alpha", role="owner", is_active=True, email_verified=True,
                organization_id=org1_id, created_at=_utc_now(),
            ),
            User(
                id=member_id, email="member@alpha.com", hashed_password="pw",
                full_name="Member Alpha", role="member", is_active=True, email_verified=True,
                organization_id=org1_id, created_at=_utc_now(),
            ),
            User(
                id=viewer_id, email="viewer@alpha.com", hashed_password="pw",
                full_name="Viewer Alpha", role="member", is_active=True, email_verified=True,
                organization_id=org1_id, created_at=_utc_now(),
            ),
            User(
                id=org2_user_id, email="owner@beta.com", hashed_password="pw",
                full_name="Owner Beta", role="owner", is_active=True, email_verified=True,
                organization_id=org2_id, created_at=_utc_now(),
            ),
        ])
        db.add_all([
            Membership(id=f"mem_{uuid.uuid4().hex[:8]}", user_id=owner_id, organization_id=org1_id, role="owner", status="active", joined_at=_utc_now()),
            Membership(id=f"mem_{uuid.uuid4().hex[:8]}", user_id=member_id, organization_id=org1_id, role="member", status="active", joined_at=_utc_now()),
            Membership(id=f"mem_{uuid.uuid4().hex[:8]}", user_id=viewer_id, organization_id=org1_id, role="viewer", status="active", joined_at=_utc_now()),
            Membership(id=f"mem_{uuid.uuid4().hex[:8]}", user_id=org2_user_id, organization_id=org2_id, role="owner", status="active", joined_at=_utc_now()),
        ])
        db.add(
            Project(
                id=proj_id, name="Core Platform", key="CORE", organization_id=org1_id,
                lead_id=owner_id, visibility="organization", created_at=_utc_now(),
            )
        )
        db.add_all([
            ProjectMember(id=f"pm_{uuid.uuid4().hex[:8]}", project_id=proj_id, user_id=owner_id, role="lead", created_at=_utc_now()),
            ProjectMember(id=f"pm_{uuid.uuid4().hex[:8]}", project_id=proj_id, user_id=member_id, role="member", created_at=_utc_now()),
            ProjectMember(id=f"pm_{uuid.uuid4().hex[:8]}", project_id=proj_id, user_id=viewer_id, role="viewer", created_at=_utc_now()),
        ])
        db.add(
            Ticket(
                id=ticket_id, ticket_number="CORE-101", title="Storage Smoke Ticket", description="desc", status="open",
                severity="high", project_id=proj_id, reporter_id=owner_id, assignee_id=member_id,
                ack_status="accepted", ack_at=_utc_now(),
                created_at=_utc_now(), updated_at=_utc_now(),
            )
        )
        db.add(
            Task(
                id=task_id, task_number="CORE-1", title="Storage Task", organization_id=org1_id, project_id=proj_id,
                reporter_id=owner_id, assignee_id=member_id, status="todo", priority="medium",
                created_at=_utc_now(), updated_at=_utc_now(),
            )
        )
        db.add(
            Discussion(
                id=disc_id, title="Architecture Thread", content="Discuss storage",
                project_id=proj_id, author_id=owner_id, created_at=_utc_now(), updated_at=_utc_now(),
            )
        )
        await db.commit()

    def token_header(uid: str) -> Dict[str, str]:
        return {"Authorization": f"Bearer {create_access_token(uid)}"}

    yield {
        "session_factory": session_factory,
        "mock_s3": mock_s3,
        "upload_dir": upload_dir,
        "legacy_files_dir": legacy_files_dir,
        "legacy_att_dir": att_dir,
        "legacy_avatars_dir": legacy_avatars_dir,
        "legacy_logos_dir": legacy_logos_dir,
        "org1_id": org1_id,
        "org2_id": org2_id,
        "owner_id": owner_id,
        "member_id": member_id,
        "viewer_id": viewer_id,
        "org2_user_id": org2_user_id,
        "proj_id": proj_id,
        "ticket_id": ticket_id,
        "task_id": task_id,
        "disc_id": disc_id,
        "headers": token_header,
    }

    app.dependency_overrides.clear()
    await engine.dispose()


@pytest.mark.asyncio
async def test_storage_service_abstraction_security_and_no_silent_fallback(storage_env):
    mock_s3: MockS3Client = storage_env["mock_s3"]

    # Path traversal and unsafe key rejection
    for bad in ["../etc/passwd", "/abs/path", "org\\a\\b", "org/a?sig=1", "org/a#frag", "org/../b"]:
        with pytest.raises(StorageError):
            validate_object_key(bad)

    # Missing config error in s3 mode
    validate_storage_configuration()
    old_bucket = settings.S3_BUCKET
    try:
        settings.S3_BUCKET = None
        with pytest.raises(StorageConfigurationError):
            validate_storage_configuration()
    finally:
        settings.S3_BUCKET = old_bucket

    # Put / Head / Get / Presign / Delete
    key = build_task_attachment_key(storage_env["org1_id"], storage_env["proj_id"], storage_env["task_id"], "att1", "doc.pdf")
    info = await storage_service.put_bytes(key, VALID_PDF_BYTES, content_type="application/pdf")
    assert info.provider == "s3"
    assert key in mock_s3.objects

    head_info = await storage_service.head(key)
    assert head_info is not None and head_info.size_bytes == len(VALID_PDF_BYTES)

    fetched = await storage_service.get_bytes(key)
    assert fetched.content == VALID_PDF_BYTES

    presigned = await storage_service.generate_presigned_download_url(key, filename="doc.pdf")
    assert presigned and "test-bucket" in presigned

    # S3 outage MUST raise StorageUnavailableError (never silent local fallback)
    mock_s3.fail_ops["put_object"] = EndpointConnectionError(endpoint_url="https://storage.example.test")
    with pytest.raises(StorageUnavailableError):
        await storage_service.put_bytes("org/o1/projects/p1/files/f1/x.pdf", VALID_PDF_BYTES)
    mock_s3.fail_ops.pop("put_object", None)

    legacy_file = storage_env["legacy_files_dir"] / "legacy_doc.pdf"
    legacy_file.write_bytes(b"%PDF-legacy")

    mock_s3.fail_ops["get_object"] = _s3_503_error("GetObject")
    with pytest.raises(StorageUnavailableError):
        await storage_service.get_bytes("org/o1/projects/p1/files/missing/legacy_doc.pdf", legacy_local_path=str(legacy_file))
    mock_s3.fail_ops.pop("get_object", None)

    # Read-only legacy local fallback ONLY on 404 NoSuchKey
    legacy_read = await storage_service.get_bytes("org/o1/projects/p1/files/missing/legacy_doc.pdf", legacy_local_path=str(legacy_file))
    assert legacy_read.is_legacy_local is True
    assert legacy_read.content == b"%PDF-legacy"

    # Missing everywhere raises StorageObjectNotFoundError
    with pytest.raises(StorageObjectNotFoundError):
        await storage_service.get_bytes("org/o1/projects/p1/files/nonexistent/none.pdf")


@pytest.mark.asyncio
async def test_project_files_s3_lifecycle_rbac_legacy_and_compensation(storage_env, monkeypatch):
    mock_s3: MockS3Client = storage_env["mock_s3"]
    proj_id = storage_env["proj_id"]
    owner_h = storage_env["headers"](storage_env["owner_id"])
    viewer_h = storage_env["headers"](storage_env["viewer_id"])
    other_org_h = storage_env["headers"](storage_env["org2_user_id"])

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        # Viewer cannot upload (RBAC)
        r_view_up = await client.post(
            "/api/v1/files/upload",
            headers=viewer_h,
            data={"project_id": proj_id},
            files={"file": ("spec.png", VALID_PNG_BYTES, "image/png")},
        )
        assert r_view_up.status_code == 403

        # Owner uploads PNG -> stored in mocked S3 under tenant key
        r_up = await client.post(
            "/api/v1/files/upload",
            headers=owner_h,
            data={"project_id": proj_id},
            files={"file": ("../evil/spec.png", VALID_PNG_BYTES, "image/png")},
        )
        assert r_up.status_code == 201, r_up.text
        pf_id = r_up.json()["id"]
        assert len(mock_s3.objects) == 1
        s3_key = next(iter(mock_s3.objects.keys()))
        assert s3_key.startswith(f"org/{storage_env['org1_id']}/projects/{proj_id}/files/{pf_id}/")
        assert ".." not in s3_key

        # Viewer can download & preview in same org
        r_dl = await client.get(f"/api/v1/files/{pf_id}/download", headers=viewer_h)
        assert r_dl.status_code == 200
        assert r_dl.content == VALID_PNG_BYTES
        assert "attachment;" in r_dl.headers.get("content-disposition", "")

        r_prev = await client.get(f"/api/v1/files/{pf_id}/preview", headers=viewer_h)
        assert r_prev.status_code == 200
        assert "inline;" in r_prev.headers.get("content-disposition", "")

        # Cross-tenant denied (404)
        r_cross = await client.get(f"/api/v1/files/{pf_id}/download", headers=other_org_h)
        assert r_cross.status_code == 404

        # S3 outage returns 503 cleanly without falling back
        mock_s3.fail_ops["get_object"] = _s3_503_error("GetObject")
        r_outage = await client.get(f"/api/v1/files/{pf_id}/download", headers=owner_h)
        assert r_outage.status_code == 503
        mock_s3.fail_ops.pop("get_object", None)

        # Delete removes object from S3
        r_del = await client.delete(f"/api/v1/files/{pf_id}", headers=owner_h)
        assert r_del.status_code in (200, 204)
        assert s3_key not in mock_s3.objects

        # External link preserved without touching S3
        r_ext = await client.post(
            f"/api/v1/files?project_id={proj_id}",
            headers=owner_h,
            json={"name": "External Design Doc", "file_url": "https://docs.example.test/spec"},
        )
        assert r_ext.status_code == 201
        assert r_ext.json()["file_url"] == "https://docs.example.test/spec"
        ext_id = r_ext.json()["id"]
        r_ext_dl = await client.get(f"/api/v1/files/{ext_id}/download", headers=owner_h)
        assert r_ext_dl.status_code == 400

        # Legacy local project file falls back gracefully on 404 NoSuchKey
        legacy_id = f"pf_{uuid.uuid4().hex[:8]}"
        legacy_path = storage_env["legacy_files_dir"] / f"{legacy_id}_legacy.txt"
        legacy_path.write_bytes(b"legacy file bytes")
        async with storage_env["session_factory"]() as db:
            db.add(ProjectFile(
                id=legacy_id, project_id=proj_id, uploader_id=storage_env["owner_id"], name="legacy.txt",
                file_url=f"/uploads/files/{legacy_id}_legacy.txt", size_bytes=17, created_at=_utc_now(),
            ))
            await db.commit()

        r_leg = await client.get(f"/api/v1/files/{legacy_id}/download", headers=owner_h)
        assert r_leg.status_code == 200
        assert r_leg.content == b"legacy file bytes"

        # Compensation check: DB failure after S3 upload removes uploaded S3 object
        from sqlalchemy.ext.asyncio import AsyncSession as RealAsyncSession

        orig_commit = RealAsyncSession.commit

        async def fail_once(self):
            raise RuntimeError("Simulated DB commit failure")

        monkeypatch.setattr(RealAsyncSession, "commit", fail_once)
        pre_keys = set(mock_s3.objects.keys())
        r_comp = await client.post(
            "/api/v1/files/upload",
            headers=owner_h,
            data={"project_id": proj_id},
            files={"file": ("comp.png", VALID_PNG_BYTES, "image/png")},
        )
        assert r_comp.status_code == 500
        monkeypatch.setattr(RealAsyncSession, "commit", orig_commit)
        assert set(mock_s3.objects.keys()) == pre_keys


@pytest.mark.asyncio
async def test_ticket_and_discussion_attachments_s3_lifecycle(storage_env):
    mock_s3: MockS3Client = storage_env["mock_s3"]
    owner_h = storage_env["headers"](storage_env["owner_id"])
    other_org_h = storage_env["headers"](storage_env["org2_user_id"])
    tkt_id = storage_env["ticket_id"]
    disc_id = storage_env["disc_id"]

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        # Invalid PE executable rejected without hitting S3
        r_bad = await client.post(
            f"/api/v1/tickets/{tkt_id}/attachments",
            headers=owner_h,
            files={"file": ("payload.png", b"MZ\x90\x00evil", "image/png")},
        )
        assert r_bad.status_code == 400
        assert len(mock_s3.objects) == 0

        # Ticket upload -> download -> preview -> cross-tenant denied -> delete
        r_up = await client.post(
            f"/api/v1/tickets/{tkt_id}/attachments",
            headers=owner_h,
            files={"file": ("shot.png", VALID_PNG_BYTES, "image/png")},
        )
        assert r_up.status_code == 201, r_up.text
        att_id = r_up.json()["id"]
        tkt_key = next(k for k in mock_s3.objects if f"/tickets/{tkt_id}/attachments/{att_id}" in k)

        r_dl = await client.get(f"/api/v1/tickets/{tkt_id}/attachments/{att_id}/download", headers=owner_h)
        assert r_dl.status_code == 200
        assert r_dl.content == VALID_PNG_BYTES

        r_cross = await client.get(f"/api/v1/tickets/{tkt_id}/attachments/{att_id}/download", headers=other_org_h)
        assert r_cross.status_code == 404

        r_del = await client.delete(f"/api/v1/tickets/{tkt_id}/attachments/{att_id}", headers=owner_h)
        assert r_del.status_code in (200, 204)
        assert tkt_key not in mock_s3.objects

        # Discussion upload -> post comment linking attachment -> download -> delete comment cleans S3
        r_dup = await client.post(
            f"/api/v1/discussions/{disc_id}/attachments",
            headers=owner_h,
            files={"file": ("notes.pdf", VALID_PDF_BYTES, "application/pdf")},
        )
        assert r_dup.status_code == 201, r_dup.text
        d_att_id = r_dup.json()["id"]
        disc_key = next(k for k in mock_s3.objects if f"/discussions/{disc_id}/attachments/{d_att_id}" in k)

        r_comment = await client.post(
            f"/api/v1/discussions/{disc_id}/comments",
            headers=owner_h,
            json={"content": "See PDF", "attachment_ids": [d_att_id]},
        )
        assert r_comment.status_code == 201, r_comment.text
        comment_id = r_comment.json()["id"]

        r_ddl = await client.get(f"/api/v1/discussions/{disc_id}/attachments/{d_att_id}/download", headers=owner_h)
        assert r_ddl.status_code == 200
        assert r_ddl.content == VALID_PDF_BYTES

        r_ddel = await client.delete(f"/api/v1/discussions/{disc_id}/comments/{comment_id}", headers=owner_h)
        assert r_ddel.status_code in (200, 204)
        assert disc_key not in mock_s3.objects


@pytest.mark.asyncio
async def test_task_binary_attachments_lifecycle_rbac_and_legacy_compat(storage_env):
    mock_s3: MockS3Client = storage_env["mock_s3"]
    task_id = storage_env["task_id"]
    owner_h = storage_env["headers"](storage_env["owner_id"])
    viewer_h = storage_env["headers"](storage_env["viewer_id"])
    other_org_h = storage_env["headers"](storage_env["org2_user_id"])

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        # Disallowed script content rejected
        r_bad = await client.post(
            f"/api/v1/tasks/{task_id}/attachments/upload",
            headers=owner_h,
            files={"file": ("run.txt", b"#!/bin/sh\nrm -rf /", "text/plain")},
        )
        assert r_bad.status_code == 400

        # Viewer denied write upload
        r_view = await client.post(
            f"/api/v1/tasks/{task_id}/attachments/upload",
            headers=viewer_h,
            files={"file": ("diagram.png", VALID_PNG_BYTES, "image/png")},
        )
        assert r_view.status_code == 403

        # Upload valid PNG attachment #1 for normal delete check
        r_up = await client.post(
            f"/api/v1/tasks/{task_id}/attachments/upload",
            headers=owner_h,
            files={"file": ("diagram.png", VALID_PNG_BYTES, "image/png")},
        )
        assert r_up.status_code == 201, r_up.text
        data = r_up.json()
        att_id = data["id"]
        assert data["file_url"] == f"/api/v1/tasks/{task_id}/attachments/{att_id}/download"
        assert data["storage_key"] in mock_s3.objects

        # Download & preview work
        r_dl = await client.get(data["file_url"], headers=viewer_h)
        assert r_dl.status_code == 200
        assert r_dl.content == VALID_PNG_BYTES

        r_prev = await client.get(f"/api/v1/tasks/{task_id}/attachments/{att_id}/preview", headers=viewer_h)
        assert r_prev.status_code == 200
        assert "inline;" in r_prev.headers.get("content-disposition", "")

        # Cross-tenant denied
        r_cross = await client.get(data["file_url"], headers=other_org_h)
        assert r_cross.status_code == 404

        # Successful delete removes both DB record and S3 object
        r_del = await client.delete(f"/api/v1/tasks/{task_id}/attachments/{att_id}", headers=owner_h)
        assert r_del.status_code == 204
        assert data["storage_key"] not in mock_s3.objects

        # Post-commit S3 outage on delete reports explicit 503 storage_cleanup_failed without resurrecting record
        r_up2 = await client.post(
            f"/api/v1/tasks/{task_id}/attachments/upload",
            headers=owner_h,
            files={"file": ("diagram2.png", VALID_PNG_BYTES, "image/png")},
        )
        assert r_up2.status_code == 201
        att2_id = r_up2.json()["id"]
        mock_s3.fail_ops["delete_object"] = _s3_503_error("DeleteObject")
        r_del_fail = await client.delete(f"/api/v1/tasks/{task_id}/attachments/{att2_id}", headers=owner_h)
        assert r_del_fail.status_code == 503
        assert r_del_fail.json()["detail"]["code"] == "storage_cleanup_failed"
        assert r_del_fail.json()["detail"]["db_committed"] is True
        mock_s3.fail_ops.pop("delete_object", None)
        assert (await client.get(f"/api/v1/tasks/{task_id}/attachments/{att2_id}/download", headers=owner_h)).status_code == 404

        # Legacy metadata-only task attachment: 404 on download (not 500), clean delete
        r_reg = await client.post(
            f"/api/v1/tasks/{task_id}/attachments",
            headers=owner_h,
            json={"filename": "old.txt", "file_size": 10, "mime_type": "text/plain", "storage_key": f"tasks/{task_id}/old.txt"},
        )
        assert r_reg.status_code == 201
        old_id = r_reg.json()["id"]
        r_old_dl = await client.get(f"/api/v1/tasks/{task_id}/attachments/{old_id}/download", headers=owner_h)
        assert r_old_dl.status_code == 404
        r_old_del = await client.delete(f"/api/v1/tasks/{task_id}/attachments/{old_id}", headers=owner_h)
        assert r_old_del.status_code == 204


@pytest.mark.asyncio
async def test_avatars_and_org_logos_s3_lifecycle_and_security(storage_env):
    mock_s3: MockS3Client = storage_env["mock_s3"]
    owner_h = storage_env["headers"](storage_env["owner_id"])
    member_h = storage_env["headers"](storage_env["member_id"])
    other_org_h = storage_env["headers"](storage_env["org2_user_id"])
    owner_id = storage_env["owner_id"]
    org1_id = storage_env["org1_id"]

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        # 1. Avatar legacy local read fallback works for an active user whose avatar_url is still set
        from backend.app.utils.address_builder import generate_avatar_signed_url
        legacy_av = storage_env["legacy_avatars_dir"] / f"avatar_{owner_id}_legacy.png"
        legacy_av.write_bytes(VALID_PNG_BYTES)
        async with storage_env["session_factory"]() as db:
            owner_row = (await db.execute(select(User).where(User.id == owner_id))).scalar_one()
            owner_row.avatar_url = generate_avatar_signed_url(owner_id)
            await db.commit()
        r_av_leg = await client.get(f"/api/v1/users/{owner_id}/avatar", headers=owner_h)
        assert r_av_leg.status_code == 200
        assert r_av_leg.content == VALID_PNG_BYTES

        # Upload first avatar -> stored in S3
        r_av1 = await client.post(
            "/api/v1/users/me/avatar",
            headers=owner_h,
            files={"file": ("me.png", VALID_PNG_BYTES, "image/png")},
        )
        assert r_av1.status_code == 200, r_av1.text
        av_url = r_av1.json()["avatar_url"]
        av_keys_1 = [k for k in mock_s3.objects if k.startswith(f"users/{owner_id}/avatars/")]
        assert len(av_keys_1) == 1

        # Fetch via signed URL works without auth header
        r_av_signed = await client.get(av_url)
        assert r_av_signed.status_code == 200
        assert r_av_signed.headers.get("content-type", "").startswith("image/")

        # Replace avatar -> old S3 key deleted, exactly 1 new S3 key remains
        r_av2 = await client.post(
            "/api/v1/users/me/avatar",
            headers=owner_h,
            files={"file": ("me2.png", ALT_PNG_BYTES, "image/png")},
        )
        assert r_av2.status_code == 200
        av_keys_2 = [k for k in mock_s3.objects if k.startswith(f"users/{owner_id}/avatars/")]
        assert len(av_keys_2) == 1
        assert av_keys_2[0] != av_keys_1[0]

        # Delete avatar clears S3 object and DB url
        r_av_del = await client.delete("/api/v1/users/me/avatar", headers=owner_h)
        assert r_av_del.status_code == 200
        assert r_av_del.json()["avatar_url"] is None
        assert [k for k in mock_s3.objects if k.startswith(f"users/{owner_id}/avatars/")] == []

        # 2. Organization logo RBAC: regular member denied (403)
        r_logo_mem = await client.post(
            "/api/v1/settings/workspace/logo",
            headers=member_h,
            files={"file": ("logo.png", VALID_PNG_BYTES, "image/png")},
        )
        assert r_logo_mem.status_code == 403

        # Owner uploads logo -> stored in S3
        r_logo1 = await client.post(
            "/api/v1/settings/workspace/logo",
            headers=owner_h,
            files={"file": ("logo.png", VALID_PNG_BYTES, "image/png")},
        )
        assert r_logo1.status_code == 200, r_logo1.text
        logo_url = r_logo1.json()["logo_path"]
        logo_keys_1 = [k for k in mock_s3.objects if k.startswith(f"org/{org1_id}/logo/")]
        assert len(logo_keys_1) == 1

        # Cross-org member denied logo without valid signature
        r_logo_cross = await client.get(f"/api/v1/settings/workspace/logo/{org1_id}", headers=other_org_h)
        assert r_logo_cross.status_code == 401

        # Signed URL serves logo
        r_logo_get = await client.get(logo_url)
        assert r_logo_get.status_code == 200

        # Replace logo -> old key cleaned
        r_logo2 = await client.post(
            "/api/v1/settings/workspace/logo",
            headers=owner_h,
            files={"file": ("logo2.png", ALT_PNG_BYTES, "image/png")},
        )
        assert r_logo2.status_code == 200
        logo_keys_2 = [k for k in mock_s3.objects if k.startswith(f"org/{org1_id}/logo/")]
        assert len(logo_keys_2) == 1 and logo_keys_2[0] != logo_keys_1[0]

        # Post-commit S3 outage on logo delete reports explicit 503 cleanup error AND clears DB logo_path so logo cannot resurrect
        mock_s3.fail_ops["list_objects_v2"] = _s3_503_error("ListObjectsV2")
        r_logo_outage = await client.delete("/api/v1/settings/workspace/logo", headers=owner_h)
        assert r_logo_outage.status_code == 503
        assert r_logo_outage.json()["detail"]["code"] == "storage_cleanup_failed"
        assert r_logo_outage.json()["detail"]["db_committed"] is True
        mock_s3.fail_ops.pop("list_objects_v2", None)
        assert (await client.get(f"/api/v1/settings/workspace/logo/{org1_id}", headers=owner_h)).status_code == 404

        # Retry delete succeeds idempotently and cleans up orphaned S3 object
        r_logo_del = await client.delete("/api/v1/settings/workspace/logo", headers=owner_h)
        assert r_logo_del.status_code == 200
        assert r_logo_del.json()["logo_path"] is None
        assert [k for k in mock_s3.objects if k.startswith(f"org/{org1_id}/logo/")] == []


@pytest.mark.asyncio
async def test_legacy_migration_utility_dry_run_and_idempotent_apply(storage_env):
    mock_s3: MockS3Client = storage_env["mock_s3"]
    org1_id = storage_env["org1_id"]
    proj_id = storage_env["proj_id"]
    ticket_id = storage_env["ticket_id"]
    task_id = storage_env["task_id"]
    disc_id = storage_env["disc_id"]
    owner_id = storage_env["owner_id"]

    # Seed one legacy local file in each supported category (including discussion attachments)
    pf_id = f"pf_{uuid.uuid4().hex[:8]}"
    tatt_id = f"ta_{uuid.uuid4().hex[:8]}"
    datt_id = f"da_{uuid.uuid4().hex[:8]}"
    tk_att_id = f"tka_{uuid.uuid4().hex[:8]}"

    (storage_env["legacy_files_dir"] / f"{pf_id}_guide.pdf").write_bytes(VALID_PDF_BYTES)
    (storage_env["legacy_att_dir"] / f"{tatt_id}_screen.png").write_bytes(VALID_PNG_BYTES)
    legacy_disc_dir = storage_env["upload_dir"] / "discussions"
    legacy_disc_dir.mkdir(parents=True, exist_ok=True)
    (legacy_disc_dir / f"{datt_id}_rfc.pdf").write_bytes(VALID_PDF_BYTES)
    task_rel_key = f"tasks/{task_id}/local_note.txt"
    task_local = storage_env["upload_dir"] / task_rel_key
    task_local.parent.mkdir(parents=True, exist_ok=True)
    task_local.write_bytes(b"task note body")
    (storage_env["legacy_avatars_dir"] / f"avatar_{owner_id}_old.png").write_bytes(VALID_PNG_BYTES)
    (storage_env["legacy_logos_dir"] / f"logo_{org1_id}_old.png").write_bytes(ALT_PNG_BYTES)

    async with storage_env["session_factory"]() as db:
        db.add(ProjectFile(
            id=pf_id, project_id=proj_id, uploader_id=owner_id, name="guide.pdf",
            file_url=f"/uploads/files/{pf_id}_guide.pdf", size_bytes=len(VALID_PDF_BYTES), created_at=_utc_now(),
        ))
        db.add(TicketAttachment(
            id=tatt_id, ticket_id=ticket_id, uploader_id=owner_id, filename="screen.png",
            original_name="screen.png", stored_name=f"{tatt_id}_screen.png", content_type="image/png",
            size_bytes=len(VALID_PNG_BYTES), file_url="", created_at=_utc_now(),
        ))
        db.add(TicketAttachment(
            id=datt_id, ticket_id=None, discussion_id=disc_id, uploader_id=owner_id, filename="rfc.pdf",
            original_name="rfc.pdf", stored_name=f"{datt_id}_rfc.pdf", content_type="application/pdf",
            size_bytes=len(VALID_PDF_BYTES), file_url=f"/api/v1/discussions/{disc_id}/attachments/{datt_id}/download",
            created_at=_utc_now(),
        ))
        db.add(TaskAttachment(
            id=tk_att_id, task_id=task_id, uploader_id=owner_id, filename="local_note.txt",
            file_size=14, mime_type="text/plain", storage_key=task_rel_key, created_at=_utc_now(),
        ))
        await db.commit()

    # 1. Dry-run uploads 0 objects to MockS3 and leaves DB unchanged
    async with storage_env["session_factory"]() as db:
        dry = await migrate_legacy_storage(db, apply=False, storage=storage_service)
        assert dry["scanned"] == 6
        assert dry["uploaded"] == 6
        assert len(mock_s3.objects) == 0

    # 2. Apply uploads all 6 legacy objects (including tenant-isolated discussion attachment)
    async with storage_env["session_factory"]() as db:
        applied = await migrate_legacy_storage(db, apply=True, storage=storage_service)
        assert applied["errors"] == 0
        assert applied["uploaded"] == 6
        assert len(mock_s3.objects) == 6

        pf = (await db.execute(select(ProjectFile).where(ProjectFile.id == pf_id))).scalar_one()
        tatt = (await db.execute(select(TicketAttachment).where(TicketAttachment.id == tatt_id))).scalar_one()
        datt = (await db.execute(select(TicketAttachment).where(TicketAttachment.id == datt_id))).scalar_one()
        assert pf.file_url == f"/uploads/files/{pf_id}_guide.pdf"
        assert any(k.startswith(f"org/{org1_id}/projects/{proj_id}/files/{pf_id}/") for k in mock_s3.objects)
        assert tatt.stored_name.startswith(f"org/{org1_id}/tickets/{ticket_id}/attachments/{tatt_id}")
        assert datt.stored_name == f"org/{org1_id}/discussions/{disc_id}/attachments/{datt_id}.pdf"
        assert datt.file_url == f"/api/v1/discussions/{disc_id}/attachments/{datt_id}/download"
        assert datt.stored_name in mock_s3.objects

    # 3. Second --apply is idempotent (0 uploads, 6 already_present)
    async with storage_env["session_factory"]() as db:
        second = await migrate_legacy_storage(db, apply=True, storage=storage_service)
        assert second["uploaded"] == 0
        assert second["already_present"] == 6
        assert second["errors"] == 0


@pytest.mark.asyncio
async def test_deletion_db_failure_no_binary_loss_and_no_legacy_resurrection(storage_env, monkeypatch):
    """
    Verify:
    1) If db.commit() fails during deletion across project files, ticket/discussion/task
       attachments, avatars, and logos, NO stored binary is permanently deleted.
    2) Legacy fallback cannot resurrect a deleted avatar/logo (even with a leftover local file
       or previously issued signed URL) or serve an unrelated local 'download' file.
    """
    from sqlalchemy.ext.asyncio import AsyncSession as RealAsyncSession

    mock_s3: MockS3Client = storage_env["mock_s3"]
    owner_h = storage_env["headers"](storage_env["owner_id"])
    owner_id = storage_env["owner_id"]
    org1_id = storage_env["org1_id"]
    proj_id = storage_env["proj_id"]
    ticket_id = storage_env["ticket_id"]
    task_id = storage_env["task_id"]
    disc_id = storage_env["disc_id"]

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as client:
        # Upload one real object in each category
        pf_id = (await client.post(
            "/api/v1/files/upload", headers=owner_h, data={"project_id": proj_id},
            files={"file": ("keep.png", VALID_PNG_BYTES, "image/png")},
        )).json()["id"]
        ta_id = (await client.post(
            f"/api/v1/tickets/{ticket_id}/attachments", headers=owner_h,
            files={"file": ("keep_tkt.png", VALID_PNG_BYTES, "image/png")},
        )).json()["id"]
        da_id = (await client.post(
            f"/api/v1/discussions/{disc_id}/attachments", headers=owner_h,
            files={"file": ("keep_disc.pdf", VALID_PDF_BYTES, "application/pdf")},
        )).json()["id"]
        tk_id = (await client.post(
            f"/api/v1/tasks/{task_id}/attachments/upload", headers=owner_h,
            files={"file": ("keep_task.png", VALID_PNG_BYTES, "image/png")},
        )).json()["id"]
        r_av = await client.post(
            "/api/v1/users/me/avatar", headers=owner_h,
            files={"file": ("av.png", VALID_PNG_BYTES, "image/png")},
        )
        av_signed_url = r_av.json()["avatar_url"]
        r_lg = await client.post(
            "/api/v1/settings/workspace/logo", headers=owner_h,
            files={"file": ("lg.png", ALT_PNG_BYTES, "image/png")},
        )
        lg_signed_url = r_lg.json()["logo_path"]

        expected_keys = set(mock_s3.objects.keys())
        assert len(expected_keys) == 6

        # Simulate DB commit failure on every delete endpoint -> zero binaries may be deleted!
        orig_commit = RealAsyncSession.commit

        async def fail_commit(self):
            raise RuntimeError("Simulated DB failure on delete")

        monkeypatch.setattr(RealAsyncSession, "commit", fail_commit)
        try:
            for method_url in [
                f"/api/v1/files/{pf_id}",
                f"/api/v1/tickets/{ticket_id}/attachments/{ta_id}",
                f"/api/v1/discussions/{disc_id}/attachments/{da_id}",
                f"/api/v1/discussions/{disc_id}",
                f"/api/v1/tasks/{task_id}/attachments/{tk_id}",
                "/api/v1/users/me/avatar",
                "/api/v1/settings/workspace/logo",
            ]:
                resp = await client.delete(method_url, headers=owner_h)
                assert resp.status_code == 500
                assert set(mock_s3.objects.keys()) == expected_keys
        finally:
            monkeypatch.setattr(RealAsyncSession, "commit", orig_commit)

        # All objects are still intact & downloadable after DB failure recovery
        assert (await client.get(f"/api/v1/files/{pf_id}/download", headers=owner_h)).status_code == 200
        assert (await client.get(f"/api/v1/tickets/{ticket_id}/attachments/{ta_id}/download", headers=owner_h)).status_code == 200
        assert (await client.get(f"/api/v1/discussions/{disc_id}/attachments/{da_id}/download", headers=owner_h)).status_code == 200
        assert (await client.get(f"/api/v1/tasks/{task_id}/attachments/{tk_id}/download", headers=owner_h)).status_code == 200

        # Anti-resurrection checks for Avatar & Logo:
        # 1) Normal delete clears DB + S3; even if stale legacy files sit on disk, old signed URL & auth GET return 404
        assert (await client.delete("/api/v1/users/me/avatar", headers=owner_h)).status_code == 200
        assert (await client.delete("/api/v1/settings/workspace/logo", headers=owner_h)).status_code == 200
        (storage_env["legacy_avatars_dir"] / f"avatar_{owner_id}_stale.png").write_bytes(VALID_PNG_BYTES)
        (storage_env["legacy_logos_dir"] / f"logo_{org1_id}_stale.png").write_bytes(ALT_PNG_BYTES)

        assert (await client.get(f"/api/v1/users/{owner_id}/avatar", headers=owner_h)).status_code == 404
        assert (await client.get(av_signed_url)).status_code == 404
        assert (await client.get(f"/api/v1/settings/workspace/logo/{org1_id}", headers=owner_h)).status_code == 404
        assert (await client.get(lg_signed_url)).status_code == 404

        # 2) Replacing avatar removes stale legacy file and does NOT serve legacy bytes
        r_av_new = await client.post(
            "/api/v1/users/me/avatar", headers=owner_h,
            files={"file": ("fresh.png", ALT_PNG_BYTES, "image/png")},
        )
        assert r_av_new.status_code == 200
        assert not any(f.startswith(f"avatar_{owner_id}_") for f in os.listdir(storage_env["legacy_avatars_dir"]))

        # 3) Deleted ticket attachment cannot match a spurious legacy file named 'download'
        (storage_env["legacy_att_dir"] / "download").write_bytes(b"spurious")
        assert (await client.delete(f"/api/v1/tickets/{ticket_id}/attachments/{ta_id}", headers=owner_h)).status_code == 200
        assert (await client.get(f"/api/v1/tickets/{ticket_id}/attachments/{ta_id}/download", headers=owner_h)).status_code == 404
