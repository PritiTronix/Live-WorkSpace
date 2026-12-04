"""
Backend tests for Discussions organization scoping, RBAC permissions, metadata, reactions, and replies.
Uses an isolated test_<random> schema when PostgreSQL is configured (or in-memory SQLite otherwise).
Never touches the public/main schema or database.
"""
import secrets
import uuid
from datetime import datetime, timezone, timedelta
from typing import AsyncGenerator

import pytest
import httpx
from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker, AsyncSession
from sqlalchemy.pool import StaticPool

from backend.app.main import app
from backend.app.database import Base, get_db, db_url, engine_kwargs
from backend.app.models import User, Organization, Membership, Project, Discussion, DiscussionComment
from backend.app.core.security import create_access_token


def _utc_now():
    return datetime.now(timezone.utc)


@pytest.fixture(scope="function")
async def isolated_discussions_env():
    use_postgres = bool(db_url and "postgresql" in db_url)
    schema_name = f"test_{secrets.token_hex(4)}"
    assert schema_name.startswith("test_")

    if use_postgres:
        setup_engine = create_async_engine(db_url, **engine_kwargs)
        async with setup_engine.begin() as conn:
            await conn.execute(text(f'CREATE SCHEMA "{schema_name}"'))
            await conn.execute(text(f'SET LOCAL search_path TO "{schema_name}"'))
            await conn.run_sync(Base.metadata.create_all)
        await setup_engine.dispose()

        pg_kwargs = dict(engine_kwargs)
        pg_kwargs["connect_args"] = {"server_settings": {"search_path": schema_name}}
        engine = create_async_engine(db_url, **pg_kwargs)
    else:
        engine = create_async_engine(
            "sqlite+aiosqlite:///:memory:",
            poolclass=StaticPool,
            connect_args={"check_same_thread": False},
            echo=False,
        )
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(
        bind=engine,
        class_=AsyncSession,
        autocommit=False,
        autoflush=False,
        expire_on_commit=False,
    )

    async def override_get_db() -> AsyncGenerator[AsyncSession, None]:
        async with session_factory() as session:
            if use_postgres:
                await session.execute(text(f'SET search_path TO "{schema_name}"'))
            yield session

    app.dependency_overrides[get_db] = override_get_db

    org1_id = f"org_{uuid.uuid4().hex[:8]}"
    org2_id = f"org_{uuid.uuid4().hex[:8]}"
    owner1_id = f"usr_{uuid.uuid4().hex[:8]}"
    admin1_id = f"usr_{uuid.uuid4().hex[:8]}"
    member1_id = f"usr_{uuid.uuid4().hex[:8]}"
    member2_id = f"usr_{uuid.uuid4().hex[:8]}"
    org2_owner_id = f"usr_{uuid.uuid4().hex[:8]}"

    proj1_id = f"proj_{uuid.uuid4().hex[:8]}"
    proj2_id = f"proj_{uuid.uuid4().hex[:8]}"
    disc1_id = f"disc_{uuid.uuid4().hex[:8]}"
    disc_old_id = f"disc_{uuid.uuid4().hex[:8]}"
    disc2_id = f"disc_{uuid.uuid4().hex[:8]}"
    comment1_id = f"dcom_{uuid.uuid4().hex[:8]}"

    now = _utc_now()
    ten_days_ago = now - timedelta(days=10)

    async with session_factory() as session:
        if use_postgres:
            await session.execute(text(f'SET search_path TO "{schema_name}"'))

        org1 = Organization(id=org1_id, name="Acme Engineering", slug=f"acme-{uuid.uuid4().hex[:6]}", created_at=now)
        org2 = Organization(id=org2_id, name="Other Corp", slug=f"other-{uuid.uuid4().hex[:6]}", created_at=now)
        session.add_all([org1, org2])

        users = [
            User(id=owner1_id, email="owner@acme.com", hashed_password="pw", full_name="Acme Owner", role="owner", is_active=True, email_verified=True, organization_id=org1_id, created_at=now),
            User(id=admin1_id, email="admin@acme.com", hashed_password="pw", full_name="Acme Admin", role="admin", is_active=True, email_verified=True, organization_id=org1_id, created_at=now),
            User(id=member1_id, email="member1@acme.com", hashed_password="pw", full_name="Acme Member One", role="member", is_active=True, email_verified=True, organization_id=org1_id, created_at=now),
            User(id=member2_id, email="member2@acme.com", hashed_password="pw", full_name="Acme Member Two", role="member", is_active=True, email_verified=True, organization_id=org1_id, created_at=now),
            User(id=org2_owner_id, email="owner@othercorp.com", hashed_password="pw", full_name="Other Owner", role="owner", is_active=True, email_verified=True, organization_id=org2_id, created_at=now),
        ]
        session.add_all(users)

        memberships = [
            Membership(id=str(uuid.uuid4()), user_id=owner1_id, organization_id=org1_id, role="owner", status="active", joined_at=now),
            Membership(id=str(uuid.uuid4()), user_id=admin1_id, organization_id=org1_id, role="admin", status="active", joined_at=now),
            Membership(id=str(uuid.uuid4()), user_id=member1_id, organization_id=org1_id, role="member", status="active", joined_at=now),
            Membership(id=str(uuid.uuid4()), user_id=member2_id, organization_id=org1_id, role="member", status="active", joined_at=now),
            Membership(id=str(uuid.uuid4()), user_id=org2_owner_id, organization_id=org2_id, role="owner", status="active", joined_at=now),
        ]
        session.add_all(memberships)

        p1 = Project(id=proj1_id, name="Core Platform", key="CORE", organization_id=org1_id, lead_id=owner1_id, created_at=now)
        p2 = Project(id=proj2_id, name="Other Project", key="OTHR", organization_id=org2_id, lead_id=org2_owner_id, created_at=now)
        session.add_all([p1, p2])

        d1 = Discussion(
            id=disc1_id,
            project_id=proj1_id,
            author_id=member1_id,
            title="Recent RFC #infra",
            content="Proposal for #infra and #caching improvements.",
            category="rfc",
            is_pinned=False,
            reactions="{}",
            created_at=now - timedelta(hours=2),
            updated_at=now - timedelta(hours=2),
        )
        d_old = Discussion(
            id=disc_old_id,
            project_id=proj1_id,
            author_id=owner1_id,
            title="Older Notice #legacy",
            content="Archived note about #legacy setup.",
            category="announcement",
            is_pinned=True,
            reactions="{}",
            created_at=ten_days_ago,
            updated_at=ten_days_ago,
        )
        d2 = Discussion(
            id=disc2_id,
            project_id=proj2_id,
            author_id=org2_owner_id,
            title="Other Org Secret #secret",
            content="Confidential org2 discussion.",
            category="general",
            is_pinned=True,
            reactions="{}",
            created_at=now,
            updated_at=now,
        )
        session.add_all([d1, d_old, d2])

        c1 = DiscussionComment(
            id=comment1_id,
            discussion_id=disc1_id,
            author_id=member2_id,
            content="Support this #infra direction!",
            created_at=now - timedelta(hours=1),
        )
        session.add(c1)
        await session.commit()

    tokens = {
        "owner1": create_access_token(owner1_id, role="owner", org_id=org1_id),
        "admin1": create_access_token(admin1_id, role="admin", org_id=org1_id),
        "member1": create_access_token(member1_id, role="member", org_id=org1_id),
        "member2": create_access_token(member2_id, role="member", org_id=org1_id),
        "org2_owner": create_access_token(org2_owner_id, role="owner", org_id=org2_id),
    }

    try:
        yield {
            "tokens": tokens,
            "org1_id": org1_id,
            "org2_id": org2_id,
            "proj1_id": proj1_id,
            "proj2_id": proj2_id,
            "disc1_id": disc1_id,
            "disc_old_id": disc_old_id,
            "disc2_id": disc2_id,
            "comment1_id": comment1_id,
        }
    finally:
        app.dependency_overrides.clear()
        await engine.dispose()
        if use_postgres:
            cleanup_engine = create_async_engine(db_url, **engine_kwargs)
            async with cleanup_engine.begin() as conn:
                await conn.execute(text(f'DROP SCHEMA IF EXISTS "{schema_name}" CASCADE'))
            await cleanup_engine.dispose()


@pytest.mark.anyio
async def test_discussions_require_authentication(isolated_discussions_env):
    disc1_id = isolated_discussions_env["disc1_id"]
    comment1_id = isolated_discussions_env["comment1_id"]

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        assert (await client.get("/api/v1/discussions")).status_code == 401
        assert (await client.get("/api/v1/discussions/meta")).status_code == 401
        assert (await client.get(f"/api/v1/discussions/{disc1_id}")).status_code == 401
        assert (await client.post("/api/v1/discussions", json={"title": "t", "content": "c"})).status_code == 401
        assert (await client.patch(f"/api/v1/discussions/{disc1_id}", json={"title": "x"})).status_code == 401
        assert (await client.patch(f"/api/v1/discussions/{disc1_id}/pin", json={"is_pinned": True})).status_code == 401
        assert (await client.delete(f"/api/v1/discussions/{disc1_id}")).status_code == 401
        assert (await client.post(f"/api/v1/discussions/{disc1_id}/reactions", json={"emoji": "👍"})).status_code == 401
        assert (await client.get(f"/api/v1/discussions/{disc1_id}/comments")).status_code == 401
        assert (await client.post(f"/api/v1/discussions/{disc1_id}/comments", json={"content": "hi"})).status_code == 401
        assert (await client.patch(f"/api/v1/discussions/{disc1_id}/comments/{comment1_id}", json={"content": "hi"})).status_code == 401
        assert (await client.delete(f"/api/v1/discussions/{disc1_id}/comments/{comment1_id}")).status_code == 401


@pytest.mark.anyio
async def test_discussions_organization_scoping(isolated_discussions_env):
    tokens = isolated_discussions_env["tokens"]
    disc1_id = isolated_discussions_env["disc1_id"]
    disc2_id = isolated_discussions_env["disc2_id"]
    proj2_id = isolated_discussions_env["proj2_id"]
    comment1_id = isolated_discussions_env["comment1_id"]

    h_mem1 = {"Authorization": f"Bearer {tokens['member1']}"}
    h_org2 = {"Authorization": f"Bearer {tokens['org2_owner']}"}

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # Org1 sees only Org1 discussions
        list1 = await client.get("/api/v1/discussions", headers=h_mem1)
        assert list1.status_code == 200
        ids1 = {d["id"] for d in list1.json()}
        assert disc1_id in ids1
        assert disc2_id not in ids1

        # Org2 sees only Org2 discussions (even though user is owner in Org2)
        list2 = await client.get("/api/v1/discussions", headers=h_org2)
        assert list2.status_code == 200
        ids2 = {d["id"] for d in list2.json()}
        assert disc2_id in ids2
        assert disc1_id not in ids2

        # Org2 owner cannot read, edit, pin, delete, react, or comment on Org1 discussion
        assert (await client.get(f"/api/v1/discussions/{disc1_id}", headers=h_org2)).status_code == 404
        assert (await client.patch(f"/api/v1/discussions/{disc1_id}", json={"title": "Hack"}, headers=h_org2)).status_code == 404
        assert (await client.patch(f"/api/v1/discussions/{disc1_id}/pin", json={"is_pinned": True}, headers=h_org2)).status_code == 404
        assert (await client.delete(f"/api/v1/discussions/{disc1_id}", headers=h_org2)).status_code == 404
        assert (await client.post(f"/api/v1/discussions/{disc1_id}/reactions", json={"emoji": "👍"}, headers=h_org2)).status_code == 404
        assert (await client.get(f"/api/v1/discussions/{disc1_id}/comments", headers=h_org2)).status_code == 404
        assert (await client.post(f"/api/v1/discussions/{disc1_id}/comments", json={"content": "Hack"}, headers=h_org2)).status_code == 404
        assert (await client.patch(f"/api/v1/discussions/{disc1_id}/comments/{comment1_id}", json={"content": "Hack"}, headers=h_org2)).status_code == 404
        assert (await client.delete(f"/api/v1/discussions/{disc1_id}/comments/{comment1_id}", headers=h_org2)).status_code == 404

        # Org1 member cannot create discussion in Org2 project
        bad_proj = await client.post(
            f"/api/v1/discussions?project_id={proj2_id}",
            json={"title": "Cross tenant", "content": "Blocked", "category": "general"},
            headers=h_mem1,
        )
        assert bad_proj.status_code == 404


@pytest.mark.anyio
async def test_discussion_edit_delete_and_pin_permissions(isolated_discussions_env):
    tokens = isolated_discussions_env["tokens"]
    disc1_id = isolated_discussions_env["disc1_id"]
    proj1_id = isolated_discussions_env["proj1_id"]
    comment1_id = isolated_discussions_env["comment1_id"]

    h_owner = {"Authorization": f"Bearer {tokens['owner1']}"}
    h_admin = {"Authorization": f"Bearer {tokens['admin1']}"}
    h_mem1 = {"Authorization": f"Bearer {tokens['member1']}"}  # author of disc1
    h_mem2 = {"Authorization": f"Bearer {tokens['member2']}"}  # author of comment1

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Member cannot create a pinned discussion (403)
        res_pin_create = await client.post(
            f"/api/v1/discussions?project_id={proj1_id}",
            json={"title": "Member Pin Attempt", "content": "No pin", "category": "general", "is_pinned": True},
            headers=h_mem1,
        )
        assert res_pin_create.status_code == 403

        # 2. Author (member1) CANNOT pin their own discussion (403)
        assert (await client.patch(f"/api/v1/discussions/{disc1_id}/pin", json={"is_pinned": True}, headers=h_mem1)).status_code == 403
        assert (await client.patch(f"/api/v1/discussions/{disc1_id}", json={"is_pinned": True}, headers=h_mem1)).status_code == 403
        assert (await client.patch(f"/api/v1/discussions/{disc1_id}/pin", json={"is_pinned": True}, headers=h_mem2)).status_code == 403

        # 3. Admin and Owner CAN pin and unpin
        pin_admin = await client.patch(f"/api/v1/discussions/{disc1_id}/pin", json={"is_pinned": True}, headers=h_admin)
        assert pin_admin.status_code == 200
        assert pin_admin.json()["is_pinned"] is True

        unpin_owner = await client.patch(f"/api/v1/discussions/{disc1_id}/pin", json={"is_pinned": False}, headers=h_owner)
        assert unpin_owner.status_code == 200
        assert unpin_owner.json()["is_pinned"] is False

        # 4. Non-author member2 CANNOT edit or delete member1's discussion (403)
        assert (await client.patch(f"/api/v1/discussions/{disc1_id}", json={"title": "Edited by mem2"}, headers=h_mem2)).status_code == 403
        assert (await client.delete(f"/api/v1/discussions/{disc1_id}", headers=h_mem2)).status_code == 403

        # 5. Author (member1) CAN edit their own discussion
        edit_author = await client.patch(
            f"/api/v1/discussions/{disc1_id}",
            json={"title": "Updated RFC #infra", "category": "rfc"},
            headers=h_mem1,
        )
        assert edit_author.status_code == 200
        assert edit_author.json()["title"] == "Updated RFC #infra"

        # 6. Admin CAN edit discussion
        edit_admin = await client.patch(
            f"/api/v1/discussions/{disc1_id}",
            json={"content": "Updated by admin #infra #caching"},
            headers=h_admin,
        )
        assert edit_admin.status_code == 200

        # 7. Reply permissions: member1 cannot edit/delete member2's comment1 (403), owner/author can
        assert (await client.patch(f"/api/v1/discussions/{disc1_id}/comments/{comment1_id}", json={"content": "No"}, headers=h_mem1)).status_code == 403
        assert (await client.delete(f"/api/v1/discussions/{disc1_id}/comments/{comment1_id}", headers=h_mem1)).status_code == 403

        edit_c = await client.patch(f"/api/v1/discussions/{disc1_id}/comments/{comment1_id}", json={"content": "Updated reply #infra"}, headers=h_mem2)
        assert edit_c.status_code == 200
        assert edit_c.json()["content"] == "Updated reply #infra"

        del_c = await client.delete(f"/api/v1/discussions/{disc1_id}/comments/{comment1_id}", headers=h_admin)
        assert del_c.status_code == 200

        # 8. Author CAN delete their own discussion
        del_author = await client.delete(f"/api/v1/discussions/{disc1_id}", headers=h_mem1)
        assert del_author.status_code == 200
        assert (await client.get(f"/api/v1/discussions/{disc1_id}", headers=h_owner)).status_code == 404


@pytest.mark.anyio
async def test_discussions_meta_reactions_and_replies(isolated_discussions_env):
    tokens = isolated_discussions_env["tokens"]
    disc1_id = isolated_discussions_env["disc1_id"]
    disc_old_id = isolated_discussions_env["disc_old_id"]
    disc2_id = isolated_discussions_env["disc2_id"]

    h_mem1 = {"Authorization": f"Bearer {tokens['member1']}"}
    h_mem2 = {"Authorization": f"Bearer {tokens['member2']}"}

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Meta returns real counts, categories, tags, 7d trending, pinned, and null unread_count
        meta_res = await client.get("/api/v1/discussions/meta", headers=h_mem1)
        assert meta_res.status_code == 200
        meta = meta_res.json()
        assert meta["total_count"] == 2
        assert meta["unread_count"] is None

        cat_map = {c["key"]: c["count"] for c in meta["categories"]}
        assert cat_map == {"announcement": 1, "rfc": 1}

        pinned_ids = {p["id"] for p in meta["pinned_discussions"]}
        assert pinned_ids == {disc_old_id}
        assert disc2_id not in pinned_ids

        # Trending only includes last 7 days (#infra: disc1 + comment1 = 2; #caching: disc1 = 1; #legacy excluded)
        trending_map = {t["tag"]: t for t in meta["trending_topics"]}
        assert "infra" in trending_map
        assert trending_map["infra"]["contributions_count"] == 2
        assert trending_map["infra"]["threads_count"] == 1
        assert "caching" in trending_map
        assert "legacy" not in trending_map
        assert "secret" not in trending_map

        # 2. Reactions toggle on/off per user
        r1 = await client.post(f"/api/v1/discussions/{disc1_id}/reactions", json={"emoji": "👍"}, headers=h_mem1)
        assert r1.status_code == 200
        assert r1.json()["reaction_counts"]["👍"] == 1
        assert "👍" in r1.json()["user_reactions"]

        r2 = await client.post(f"/api/v1/discussions/{disc1_id}/reactions", json={"emoji": "👍"}, headers=h_mem2)
        assert r2.status_code == 200
        assert r2.json()["reaction_counts"]["👍"] == 2
        assert "👍" in r2.json()["user_reactions"]

        # Toggle off for member1
        r3 = await client.post(f"/api/v1/discussions/{disc1_id}/reactions", json={"emoji": "👍"}, headers=h_mem1)
        assert r3.status_code == 200
        assert r3.json()["reaction_counts"]["👍"] == 1
        assert "👍" not in r3.json()["user_reactions"]

        # 3. Replies list & create
        c_list = await client.get(f"/api/v1/discussions/{disc1_id}/comments", headers=h_mem1)
        assert c_list.status_code == 200
        assert len(c_list.json()) == 1

        c_add = await client.post(
            f"/api/v1/discussions/{disc1_id}/comments",
            json={"content": "Second reply"},
            headers=h_mem1,
        )
        assert c_add.status_code == 201

        c_list_after = await client.get(f"/api/v1/discussions/{disc1_id}/comments", headers=h_mem1)
        assert len(c_list_after.json()) == 2
