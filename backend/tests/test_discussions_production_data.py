import uuid
import json
import pytest
import httpx
from datetime import datetime, timezone, timedelta
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker, AsyncSession
from sqlalchemy.pool import StaticPool

from backend.app.main import app
from backend.app.database import Base, get_db
from backend.app.models import (
    User,
    Organization,
    Project,
    ProjectMember,
    Discussion,
    DiscussionComment,
    TicketAttachment,
    Membership,
    Notification,
)
from backend.app.core.security import create_access_token


def _utc_now():
    return datetime.now(timezone.utc)


@pytest.fixture(scope="function")
async def disc_env():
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
    u_owner_id = f"usr_{uuid.uuid4().hex[:8]}"
    u_mem1_id = f"usr_{uuid.uuid4().hex[:8]}"
    u_mem2_id = f"usr_{uuid.uuid4().hex[:8]}"
    u_org2_id = f"usr_{uuid.uuid4().hex[:8]}"

    pub_proj_id = f"proj_{uuid.uuid4().hex[:8]}"
    rest_proj_id = f"proj_{uuid.uuid4().hex[:8]}"
    org2_proj_id = f"proj_{uuid.uuid4().hex[:8]}"

    async with session_factory() as session:
        org1 = Organization(id=org1_id, name="Automax", slug="automax", created_at=_utc_now())
        org2 = Organization(id=org2_id, name="OtherCorp", slug="othercorp", created_at=_utc_now())
        session.add_all([org1, org2])

        u_owner = User(
            id=u_owner_id,
            email="owner@automax.com",
            hashed_password="pw",
            full_name="Shruti",
            role="owner",
            is_active=True,
            email_verified=True,
            organization_id=org1_id,
            created_at=_utc_now(),
        )
        u_mem1 = User(
            id=u_mem1_id,
            email="prit@automax.com",
            hashed_password="pw",
            full_name="prit",
            role="member",
            is_active=True,
            email_verified=True,
            organization_id=org1_id,
            created_at=_utc_now(),
        )
        u_mem2 = User(
            id=u_mem2_id,
            email="dev@automax.com",
            hashed_password="pw",
            full_name="Dev",
            role="member",
            is_active=True,
            email_verified=True,
            organization_id=org1_id,
            created_at=_utc_now(),
        )
        u_org2 = User(
            id=u_org2_id,
            email="user@othercorp.com",
            hashed_password="pw",
            full_name="Other User",
            role="owner",
            is_active=True,
            email_verified=True,
            organization_id=org2_id,
            created_at=_utc_now(),
        )
        session.add_all([u_owner, u_mem1, u_mem2, u_org2])

        session.add_all([
            Membership(id=str(uuid.uuid4()), user_id=u_owner_id, organization_id=org1_id, role="owner", status="active", joined_at=_utc_now()),
            Membership(id=str(uuid.uuid4()), user_id=u_mem1_id, organization_id=org1_id, role="member", status="active", joined_at=_utc_now()),
            Membership(id=str(uuid.uuid4()), user_id=u_mem2_id, organization_id=org1_id, role="member", status="active", joined_at=_utc_now()),
            Membership(id=str(uuid.uuid4()), user_id=u_org2_id, organization_id=org2_id, role="owner", status="active", joined_at=_utc_now()),
        ])

        pub_proj = Project(
            id=pub_proj_id,
            name="MyBillBook",
            key="MYBILL",
            visibility="organization",
            organization_id=org1_id,
            lead_id=u_owner_id,
            created_at=_utc_now(),
        )
        rest_proj = Project(
            id=rest_proj_id,
            name="Secret Ops",
            key="SEC",
            visibility="restricted",
            organization_id=org1_id,
            lead_id=u_owner_id,
            created_at=_utc_now(),
        )
        org2_proj = Project(
            id=org2_proj_id,
            name="Other Project",
            key="OTH",
            visibility="organization",
            organization_id=org2_id,
            lead_id=u_org2_id,
            created_at=_utc_now(),
        )
        session.add_all([pub_proj, rest_proj, org2_proj])
        # Only mem1 has access to restricted project (besides owner)
        session.add(ProjectMember(id=str(uuid.uuid4()), project_id=rest_proj_id, user_id=u_mem1_id, role="developer"))
        await session.commit()

    yield {
        "session_factory": session_factory,
        "org1_id": org1_id,
        "org2_id": org2_id,
        "pub_proj_id": pub_proj_id,
        "rest_proj_id": rest_proj_id,
        "org2_proj_id": org2_proj_id,
        "users": {
            "owner": u_owner_id,
            "mem1": u_mem1_id,
            "mem2": u_mem2_id,
            "org2": u_org2_id,
        },
        "tokens": {
            "owner": create_access_token(u_owner_id, role="owner", org_id=org1_id),
            "mem1": create_access_token(u_mem1_id, role="member", org_id=org1_id),
            "mem2": create_access_token(u_mem2_id, role="member", org_id=org1_id),
            "org2": create_access_token(u_org2_id, role="owner", org_id=org2_id),
        },
    }

    app.dependency_overrides.clear()
    await engine.dispose()


@pytest.mark.anyio
async def test_summary_counts_visibility_and_org_isolation(disc_env):
    """Verifies category counts, pinned notices, hashtag topics, restricted visibility, and org isolation."""
    sf = disc_env["session_factory"]
    now = _utc_now()
    old_dt = now - timedelta(days=14)

    async with sf() as session:
        d_ann = Discussion(
            id="disc_ann",
            project_id=disc_env["pub_proj_id"],
            author_id=disc_env["users"]["owner"],
            title="Daily Meeting Time",
            content="Meeting at 1pm #schedule #infra",
            category="announcement",
            is_pinned=True,
            reactions="{}",
            created_at=now,
            updated_at=now,
        )
        d_rfc_old = Discussion(
            id="disc_rfc_old",
            project_id=disc_env["pub_proj_id"],
            author_id=disc_env["users"]["mem1"],
            title="Legacy RFC",
            content="Old proposal #legacy",
            category="rfc",
            is_pinned=False,
            reactions="{}",
            created_at=old_dt,
            updated_at=old_dt,
        )
        d_rest_q = Discussion(
            id="disc_rest_q",
            project_id=disc_env["rest_proj_id"],
            author_id=disc_env["users"]["mem1"],
            title="Restricted Security Question",
            content="Details #secret-ops",
            category="question",
            is_pinned=True,
            reactions="{}",
            created_at=now,
            updated_at=now,
        )
        d_other_org = Discussion(
            id="disc_other_org",
            project_id=disc_env["org2_proj_id"],
            author_id=disc_env["users"]["org2"],
            title="Org 2 Private Announcement",
            content="Confidential #other",
            category="announcement",
            is_pinned=True,
            reactions="{}",
            created_at=now,
            updated_at=now,
        )
        session.add_all([d_ann, d_rfc_old, d_rest_q, d_other_org])
        await session.commit()

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Owner sees all 3 Org1 discussions (including restricted), never Org2
        res_owner = await client.get("/api/v1/discussions/summary", headers={"Authorization": f"Bearer {disc_env['tokens']['owner']}"})
        assert res_owner.status_code == 200
        s_owner = res_owner.json()
        assert s_owner["total"] == 3
        assert s_owner["counts"] == {"all": 3, "announcement": 1, "question": 1, "rfc": 1, "general": 0}
        assert len(s_owner["pinned_notices"]) == 2
        assert {p["id"] for p in s_owner["pinned_notices"]} == {"disc_ann", "disc_rest_q"}
        # Trending only includes tags from past 7 days (#legacy is 14d old -> excluded from trending, included in topics)
        assert {t["tag"] for t in s_owner["topics"]} == {"schedule", "infra", "legacy", "secret-ops"}
        assert {t["tag"] for t in s_owner["trending_topics"]} == {"schedule", "infra", "secret-ops"}

        # 2. mem2 (NOT in restricted project) only sees 2 public discussions and 1 pinned notice
        res_mem2 = await client.get("/api/v1/discussions/summary", headers={"Authorization": f"Bearer {disc_env['tokens']['mem2']}"})
        assert res_mem2.status_code == 200
        s_mem2 = res_mem2.json()
        assert s_mem2["total"] == 2
        assert s_mem2["counts"] == {"all": 2, "announcement": 1, "question": 0, "rfc": 1, "general": 0}
        assert [p["id"] for p in s_mem2["pinned_notices"]] == ["disc_ann"]
        assert "secret-ops" not in {t["tag"] for t in s_mem2["topics"]}

        # 3. mem2 cannot access restricted discussion directly
        get_rest = await client.get("/api/v1/discussions/disc_rest_q", headers={"Authorization": f"Bearer {disc_env['tokens']['mem2']}"})
        assert get_rest.status_code == 404

        # 4. Org2 sees only its 1 discussion
        res_org2 = await client.get("/api/v1/discussions/summary", headers={"Authorization": f"Bearer {disc_env['tokens']['org2']}"})
        assert res_org2.status_code == 200
        assert res_org2.json()["total"] == 1

        # 5. Topic filter works with list_discussions
        list_topic = await client.get("/api/v1/discussions?topic=schedule", headers={"Authorization": f"Bearer {disc_env['tokens']['mem2']}"})
        assert list_topic.status_code == 200
        assert [d["id"] for d in list_topic.json()] == ["disc_ann"]


@pytest.mark.anyio
async def test_reaction_list_mapping_toggle_and_no_fake_attachments(disc_env):
    """Verifies user-ID-list reactions map to numeric counts without raw IDs and attachments do not leak."""
    sf = disc_env["session_factory"]
    now = _utc_now()
    mem1_id = disc_env["users"]["mem1"]

    async with sf() as session:
        d1 = Discussion(
            id="disc_with_react",
            project_id=disc_env["pub_proj_id"],
            author_id=disc_env["users"]["owner"],
            title="Daily Meeting Time",
            content="From tomorrow at 1pm",
            category="announcement",
            is_pinned=True,
            reactions=json.dumps({"👍": [mem1_id]}),
            created_at=now,
            updated_at=now,
        )
        d2 = Discussion(
            id="disc_no_att",
            project_id=disc_env["pub_proj_id"],
            author_id=disc_env["users"]["owner"],
            title="No Attachment Thread",
            content="Clean thread",
            category="general",
            is_pinned=False,
            reactions="{}",
            created_at=now,
            updated_at=now,
        )
        att = TicketAttachment(
            id="att_real_1",
            discussion_id="disc_with_react",
            uploader_id=disc_env["users"]["owner"],
            filename="real-notes.pdf",
            original_name="real-notes.pdf",
            stored_name="stored.pdf",
            content_type="application/pdf",
            size_bytes=2048,
            file_url="/api/v1/discussions/disc_with_react/attachments/att_real_1/download",
            created_at=now,
        )
        session.add_all([d1, d2, att])
        await session.commit()

    transport = httpx.ASGITransport(app=app)
    owner_headers = {"Authorization": f"Bearer {disc_env['tokens']['owner']}"}
    mem1_headers = {"Authorization": f"Bearer {disc_env['tokens']['mem1']}"}

    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        res = await client.get("/api/v1/discussions", headers=owner_headers)
        assert res.status_code == 200
        items = {d["id"]: d for d in res.json()}

        # Attachment strictly on d1 only
        assert len(items["disc_with_react"]["attachments"]) == 1
        assert items["disc_with_react"]["attachments"][0]["original_name"] == "real-notes.pdf"
        assert items["disc_no_att"]["attachments"] == []

        # Reaction summary resolves numeric count=1 and user name 'prit'
        thumbs = items["disc_with_react"]["reaction_summary"]["👍"]
        assert thumbs["count"] == 1
        assert thumbs["user_reacted"] is False
        assert thumbs["users"][0]["full_name"] == "prit"

        # Owner toggles 👍 -> count becomes 2, user_reacted True
        t1 = await client.post("/api/v1/discussions/disc_with_react/reactions", json={"emoji": "👍"}, headers=owner_headers)
        assert t1.status_code == 200
        assert t1.json()["reaction_summary"]["👍"]["count"] == 2
        assert t1.json()["reaction_summary"]["👍"]["user_reacted"] is True

        # Owner toggles 👍 again -> removes reaction, count returns to 1
        t2 = await client.post("/api/v1/discussions/disc_with_react/reactions", json={"emoji": "👍"}, headers=owner_headers)
        assert t2.status_code == 200
        assert t2.json()["reaction_summary"]["👍"]["count"] == 1
        assert t2.json()["reaction_summary"]["👍"]["user_reacted"] is False

        # mem1 toggles 👍 -> removes mem1's reaction, count becomes 0 (key omitted)
        t3 = await client.post("/api/v1/discussions/disc_with_react/reactions", json={"emoji": "👍"}, headers=mem1_headers)
        assert t3.status_code == 200
        assert "👍" not in t3.json()["reaction_summary"]


@pytest.mark.anyio
async def test_edit_pin_delete_notifications_and_replies(disc_env):
    """Verifies CRUD permissions, pin/unpin, reply edit/delete, and non-duplicate notifications."""
    owner_headers = {"Authorization": f"Bearer {disc_env['tokens']['owner']}"}
    mem1_headers = {"Authorization": f"Bearer {disc_env['tokens']['mem1']}"}
    mem2_headers = {"Authorization": f"Bearer {disc_env['tokens']['mem2']}"}

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. Owner posts an announcement
        create_res = await client.post(
            f"/api/v1/discussions?project_id={disc_env['pub_proj_id']}",
            json={
                "title": "Release Window",
                "content": "Deploying tonight #releases",
                "category": "announcement",
                "is_pinned": False,
            },
            headers=owner_headers,
        )
        assert create_res.status_code == 201
        disc_id = create_res.json()["id"]

        # Notification created for mem1 and mem2, target_label resolved
        notif_res = await client.get("/api/v1/notifications", headers=mem1_headers)
        assert notif_res.status_code == 200
        notifs = notif_res.json()["items"]
        assert any(n["type"] == "announcement_posted" and n["target_id"] == disc_id and n["target_label"] == "Release Window" for n in notifs)

        # 2. mem2 cannot edit or pin owner's discussion (403)
        forb_edit = await client.patch(f"/api/v1/discussions/{disc_id}", json={"title": "Hacked"}, headers=mem2_headers)
        assert forb_edit.status_code == 403
        forb_pin = await client.patch(f"/api/v1/discussions/{disc_id}", json={"is_pinned": True}, headers=mem2_headers)
        assert forb_pin.status_code == 403

        # 3. Owner pins discussion -> appears in summary pinned_notices
        pin_res = await client.patch(f"/api/v1/discussions/{disc_id}", json={"is_pinned": True}, headers=owner_headers)
        assert pin_res.status_code == 200
        assert pin_res.json()["is_pinned"] is True
        sum_res = await client.get("/api/v1/discussions/summary", headers=mem1_headers)
        assert [p["id"] for p in sum_res.json()["pinned_notices"]] == [disc_id]

        # 4. mem1 posts two replies -> no duplicate notification constraint error
        r1 = await client.post(f"/api/v1/discussions/{disc_id}/comments", json={"content": "First reply"}, headers=mem1_headers)
        assert r1.status_code == 201
        r2 = await client.post(f"/api/v1/discussions/{disc_id}/comments", json={"content": "Second reply"}, headers=mem1_headers)
        assert r2.status_code == 201
        comment_id = r1.json()["id"]

        # Edit reply
        er = await client.patch(f"/api/v1/discussions/{disc_id}/comments/{comment_id}", json={"content": "Edited reply"}, headers=mem1_headers)
        assert er.status_code == 200
        assert er.json()["content"] == "Edited reply"

        # Delete reply
        dr = await client.delete(f"/api/v1/discussions/{disc_id}/comments/{comment_id}", headers=mem1_headers)
        assert dr.status_code == 200

        # 5. Delete pinned discussion -> removed from summary & pinned_notices
        del_res = await client.delete(f"/api/v1/discussions/{disc_id}", headers=owner_headers)
        assert del_res.status_code == 200
        sum_after = await client.get("/api/v1/discussions/summary", headers=owner_headers)
        assert sum_after.json()["total"] == 0
        assert sum_after.json()["pinned_notices"] == []
