"""
Comprehensive test suite for discussion & announcement notifications using an isolated test_ schema:
1. Author excluded (announcements, normal discussions, replies)
2. Same organization only & active members only (suspended / inactive / cross-org excluded; org resolved from DB membership)
3. Restricted audience respected (restricted project notifies only project members / lead)
4. Announcement ignores user mute setting
5. Normal discussion respects user mute setting ('discussions' preference)
6. Only owner or admin can post an announcement (403 for member/viewer)
7. No duplicates on retry (partial unique index on (user_id, type, target_id))
8. Post still succeeds if notification creation raises (logged without PII/post text)
9. Reply recipients are correct (post author, mentioned users, earlier repliers; never replier; never whole org)
10. Tenant scoping holds (REST + live WebSocket push scoped to organization)
"""
import json
import logging
import uuid
import pytest
from httpx import AsyncClient, ASGITransport
from sqlalchemy import event, select, text
from sqlalchemy.ext.asyncio import create_async_engine, AsyncSession, async_sessionmaker

from backend.app.main import app
from backend.app.core.config import settings
from backend.app.core.websockets import ws_manager
from backend.app.database import Base, get_db
from backend.app.dependencies import get_current_active_user, get_current_user_id
from backend.app.models import (
    User,
    Organization,
    Membership,
    Project,
    ProjectMember,
    Notification,
    Discussion,
)
from backend.app.routes import discussions as discussions_route
from backend.app.schemas import NotificationType


async_direct_url = settings.DATABASE_URL.replace("-pooler", "")
sync_direct_url = async_direct_url.replace("postgresql+asyncpg://", "postgresql://").replace(
    "?ssl=require", "?sslmode=require"
)


class _DummyWebSocket:
    def __init__(self):
        self.accepted = False
        self.sent = []

    async def accept(self):
        self.accepted = True

    async def send_text(self, text_data: str):
        self.sent.append(json.loads(text_data))


@pytest.mark.anyio
async def test_discussion_notifications_end_to_end(caplog):
    test_schema = f"test_disc_notif_{uuid.uuid4().hex[:8]}"
    current_mock_user = None

    import psycopg2

    conn = psycopg2.connect(sync_direct_url)
    cur = conn.cursor()
    cur.execute(f"CREATE SCHEMA IF NOT EXISTS {test_schema};")
    conn.commit()
    conn.close()

    engine = create_async_engine(
        async_direct_url,
        echo=False,
    )

    @event.listens_for(engine.sync_engine, "begin")
    def _set_test_schema_on_begin(conn):
        conn.exec_driver_sql(f'SET LOCAL search_path TO "{test_schema}"')

    session_factory = async_sessionmaker(engine, expire_on_commit=False, class_=AsyncSession)

    def override_user():
        return current_mock_user

    def override_user_id():
        return current_mock_user.id if current_mock_user else None

    async def override_get_db():
        async with session_factory() as session:
            yield session

    try:
        async with engine.begin() as db_conn:
            cur_schema = (await db_conn.execute(text("SELECT current_schema()"))).scalar()
            assert cur_schema == test_schema, f"Expected isolated schema {test_schema}, got {cur_schema}"
            await db_conn.run_sync(Base.metadata.create_all)

        org1_id = f"org1_{uuid.uuid4().hex[:6]}"
        org2_id = f"org2_{uuid.uuid4().hex[:6]}"

        org1 = Organization(id=org1_id, name="Alpha Org", slug=f"alpha-{uuid.uuid4().hex[:4]}")
        org2 = Organization(id=org2_id, name="Beta Org", slug=f"beta-{uuid.uuid4().hex[:4]}")

        # Org 1 users: owner, admin, member1 (default prefs), member2 (muted discussions),
        # suspended_member (suspended), inactive_member (is_active=False)
        owner = User(
            id=f"usr_own_{uuid.uuid4().hex[:6]}",
            email=f"owner_{uuid.uuid4().hex[:4]}@alpha.example.com",
            hashed_password="hash",
            full_name="Alice Owner",
            role="owner",
            organization_id=org1_id,
            avatar_url="https://example.com/alice.png",
            is_active=True,
        )
        admin = User(
            id=f"usr_adm_{uuid.uuid4().hex[:6]}",
            email=f"admin_{uuid.uuid4().hex[:4]}@alpha.example.com",
            hashed_password="hash",
            full_name="Bob Admin",
            role="admin",
            organization_id=org1_id,
            is_active=True,
        )
        member1 = User(
            id=f"usr_m1_{uuid.uuid4().hex[:6]}",
            email=f"charlie_{uuid.uuid4().hex[:4]}@alpha.example.com",
            hashed_password="hash",
            full_name="Charlie Member",
            slack_handle="charlie",
            role="member",
            organization_id=org1_id,
            is_active=True,
        )
        member2_muted = User(
            id=f"usr_m2_{uuid.uuid4().hex[:6]}",
            email=f"diana_{uuid.uuid4().hex[:4]}@alpha.example.com",
            hashed_password="hash",
            full_name="Diana Muted",
            slack_handle="diana",
            role="member",
            organization_id=org1_id,
            is_active=True,
        )
        member3_observer = User(
            id=f"usr_m3_{uuid.uuid4().hex[:6]}",
            email=f"evan_{uuid.uuid4().hex[:4]}@alpha.example.com",
            hashed_password="hash",
            full_name="Evan Observer",
            slack_handle="evan",
            role="member",
            organization_id=org1_id,
            is_active=True,
        )
        suspended_member = User(
            id=f"usr_susp_{uuid.uuid4().hex[:6]}",
            email=f"susp_{uuid.uuid4().hex[:4]}@alpha.example.com",
            hashed_password="hash",
            full_name="Frank Suspended",
            role="member",
            organization_id=org1_id,
            is_active=True,
        )
        inactive_member = User(
            id=f"usr_inact_{uuid.uuid4().hex[:6]}",
            email=f"inact_{uuid.uuid4().hex[:4]}@alpha.example.com",
            hashed_password="hash",
            full_name="Grace Inactive",
            role="member",
            organization_id=org1_id,
            is_active=False,
        )
        org2_user = User(
            id=f"usr_org2_{uuid.uuid4().hex[:6]}",
            email=f"zack_{uuid.uuid4().hex[:4]}@beta.example.com",
            hashed_password="hash",
            full_name="Zack Beta",
            role="owner",
            organization_id=org2_id,
            is_active=True,
        )

        memberships = [
            Membership(user_id=owner.id, organization_id=org1_id, role="owner", status="active"),
            Membership(user_id=admin.id, organization_id=org1_id, role="admin", status="active"),
            Membership(user_id=member1.id, organization_id=org1_id, role="member", status="active"),
            Membership(user_id=member2_muted.id, organization_id=org1_id, role="member", status="active"),
            Membership(user_id=member3_observer.id, organization_id=org1_id, role="member", status="active"),
            Membership(user_id=suspended_member.id, organization_id=org1_id, role="member", status="suspended"),
            Membership(user_id=inactive_member.id, organization_id=org1_id, role="member", status="active"),
            Membership(user_id=org2_user.id, organization_id=org2_id, role="owner", status="active"),
        ]

        proj_org = Project(
            id=f"prj_org_{uuid.uuid4().hex[:6]}",
            name="Org Wide Project",
            key="ORG",
            visibility="organization",
            organization_id=org1_id,
            lead_id=owner.id,
        )
        proj_restricted = Project(
            id=f"prj_rest_{uuid.uuid4().hex[:6]}",
            name="Restricted Secret Project",
            key="SEC",
            visibility="restricted",
            organization_id=org1_id,
            lead_id=owner.id,
        )
        pm_owner = ProjectMember(project_id=proj_restricted.id, user_id=owner.id, role="owner")
        pm_member1 = ProjectMember(project_id=proj_restricted.id, user_id=member1.id, role="developer")

        async with session_factory() as session:
            session.add_all([
                org1, org2,
                owner, admin, member1, member2_muted, member3_observer,
                suspended_member, inactive_member, org2_user,
                *memberships,
                proj_org, proj_restricted,
                pm_owner, pm_member1,
            ])
            await session.commit()

        app.dependency_overrides[get_db] = override_get_db
        app.dependency_overrides[get_current_active_user] = override_user
        app.dependency_overrides[get_current_user_id] = override_user_id

        # Register dummy WebSockets scoped to org1 and org2
        ws_member1 = _DummyWebSocket()
        ws_org2 = _DummyWebSocket()
        await ws_manager.connect(ws_member1, org1_id, user_id=member1.id)
        await ws_manager.connect(ws_org2, org2_id, user_id=org2_user.id)

        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="http://test") as client:
            # 1. Preference API: member2_muted disables 'discussions' (allowed for non-admin!)
            current_mock_user = member2_muted
            pref_get = await client.get("/api/v1/settings/notifications")
            assert pref_get.status_code == 200
            assert pref_get.json()["discussions"] is True

            pref_patch = await client.patch("/api/v1/settings/notifications", json={"discussions": False})
            assert pref_patch.status_code == 200
            assert pref_patch.json()["config"]["discussions"] is False

            # Member cannot modify workspace-wide keys
            forbidden_patch = await client.patch(
                "/api/v1/settings/notifications",
                json={"p0_created": {"in_app": False}},
            )
            assert forbidden_patch.status_code == 403

            # 2. Only owner or admin can post an announcement (403 for member)
            current_mock_user = member1
            res_forbidden_ann = await client.post(
                f"/api/v1/discussions?project_id={proj_org.id}",
                json={
                    "title": "Unauthorized Announcement",
                    "content": "Should fail with 403",
                    "category": "announcement",
                },
            )
            assert res_forbidden_ann.status_code == 403

            # 3. Owner posts an announcement (with HTML + long text + spoofed organization_id in body)
            current_mock_user = owner
            long_html_body = "Important <script>alert('xss')</script> notice " + ("details " * 30)
            res_ann = await client.post(
                f"/api/v1/discussions?project_id={proj_org.id}",
                json={
                    "title": "System <Maintenance> Window",
                    "content": long_html_body,
                    "category": "announcement",
                    "organization_id": org2_id,  # Must be ignored in favor of DB membership!
                },
            )
            assert res_ann.status_code == 201, res_ann.text
            ann_id = res_ann.json()["id"]

            # Verify announcement notifications:
            # - admin, member1, member2_muted (even though muted!), member3_observer notified
            # - owner (author) excluded
            # - suspended_member, inactive_member, org2_user excluded
            async with session_factory() as session:
                n_res = await session.execute(
                    select(Notification).where(Notification.target_id == ann_id)
                )
                ann_notifs = n_res.scalars().all()
                recipient_ids = {n.user_id for n in ann_notifs}
                assert recipient_ids == {admin.id, member1.id, member2_muted.id, member3_observer.id}
                assert owner.id not in recipient_ids
                assert suspended_member.id not in recipient_ids
                assert inactive_member.id not in recipient_ids
                assert org2_user.id not in recipient_ids
                for n in ann_notifs:
                    assert n.type == NotificationType.announcement_posted.value
                    assert n.organization_id == org1_id
                    assert n.target_route == f"/workspace/discussions/{ann_id}"
                    assert "<script>" not in n.body
                    assert "&lt;script&gt;" in n.body
                    assert len(n.body) <= 200
                    assert n.body.endswith("...")
                    assert "<Maintenance>" not in n.title

            # Verify live WebSocket push went to member1 (org1) and NOT org2_user
            live_events_m1 = [
                m for m in ws_member1.sent
                if m.get("event") == "new_notification" and m["notification"]["target_id"] == ann_id
            ]
            assert len(live_events_m1) == 1
            ws_notif = live_events_m1[0]["notification"]
            assert ws_notif["actor"]["name"] == "Alice Owner"
            assert ws_notif["actor"]["avatar_url"] == "https://example.com/alice.png"
            assert ws_notif["target_route"] == f"/workspace/discussions/{ann_id}"
            assert ws_notif["created_at"]
            assert not any(
                m.get("event") == "new_notification" and m["notification"]["target_id"] == ann_id
                for m in ws_org2.sent
            )

            # 4. No duplicates on retry (calling dispatch again for same announcement creates 0 new rows)
            count_retry = await discussions_route.dispatch_new_discussion_notifications(
                discussion_id=ann_id,
                actor_id=owner.id,
                org_id=org1_id,
                session_factory=session_factory,
            )
            assert count_retry == 0
            async with session_factory() as session:
                n_res_after = await session.execute(
                    select(Notification).where(Notification.target_id == ann_id)
                )
                assert len(n_res_after.scalars().all()) == 4

            # 5. Normal discussion respects mute setting ('discussions': False on member2_muted)
            current_mock_user = admin
            res_disc = await client.post(
                f"/api/v1/discussions?project_id={proj_org.id}",
                json={
                    "title": "Weekly Engineering Sync",
                    "content": "Let us review deployment metrics.",
                    "category": "general",
                },
            )
            assert res_disc.status_code == 201
            disc_id = res_disc.json()["id"]

            async with session_factory() as session:
                n_res = await session.execute(
                    select(Notification).where(Notification.target_id == disc_id)
                )
                disc_notifs = n_res.scalars().all()
                disc_recipients = {n.user_id for n in disc_notifs}
                assert disc_recipients == {owner.id, member1.id, member3_observer.id}
                assert member2_muted.id not in disc_recipients  # Muted!
                assert admin.id not in disc_recipients  # Author excluded!
                assert all(n.type == NotificationType.discussion_posted.value for n in disc_notifs)

            # 6. Restricted audience respected (restricted project only notifies owner + member1, not admin or member3)
            current_mock_user = owner
            res_rest = await client.post(
                f"/api/v1/discussions?project_id={proj_restricted.id}",
                json={
                    "title": "Security Key Rotation",
                    "content": "Restricted to project members only.",
                    "category": "general",
                },
            )
            assert res_rest.status_code == 201
            rest_id = res_rest.json()["id"]

            async with session_factory() as session:
                n_res = await session.execute(
                    select(Notification).where(Notification.target_id == rest_id)
                )
                rest_recipients = {n.user_id for n in n_res.scalars().all()}
                assert rest_recipients == {member1.id}  # Only member1 (owner is author; admin/member3 not in project)

            # 7. Reply recipients: post author + mentioned users + earlier repliers, excluding replier; never whole org
            # First reply by member1 (mentions @diana -> member2_muted)
            current_mock_user = member1
            res_r1 = await client.post(
                f"/api/v1/discussions/{disc_id}/comments",
                json={"content": "Looks good @diana please check!"},
            )
            assert res_r1.status_code == 201
            r1_id = res_r1.json()["id"]

            async with session_factory() as session:
                n_res = await session.execute(
                    select(Notification).where(Notification.target_id == r1_id)
                )
                r1_notifs = {n.user_id: n.type for n in n_res.scalars().all()}
                # Post author is admin, mentioned is member2_muted. owner & member3_observer NOT notified!
                assert r1_notifs == {
                    admin.id: NotificationType.discussion_reply.value,
                    member2_muted.id: NotificationType.discussion_mention.value,
                }
                assert member1.id not in r1_notifs  # Replier excluded
                assert owner.id not in r1_notifs
                assert member3_observer.id not in r1_notifs

            # Second reply by owner -> notifies post author (admin) + earlier replier (member1), excludes owner & member3
            current_mock_user = owner
            res_r2 = await client.post(
                f"/api/v1/discussions/{disc_id}/comments",
                json={"content": "Following up on this thread."},
            )
            assert res_r2.status_code == 201
            r2_id = res_r2.json()["id"]

            async with session_factory() as session:
                n_res = await session.execute(
                    select(Notification).where(Notification.target_id == r2_id)
                )
                r2_notifs = {n.user_id: n.type for n in n_res.scalars().all()}
                assert r2_notifs == {
                    admin.id: NotificationType.discussion_reply.value,
                    member1.id: NotificationType.discussion_reply.value,
                }
                assert owner.id not in r2_notifs
                assert member3_observer.id not in r2_notifs

            # 8. Filter endpoint & tenant scoping
            current_mock_user = member1
            list_disc_notifs = await client.get("/api/v1/notifications?type=discussions")
            assert list_disc_notifs.status_code == 200
            assert list_disc_notifs.json()["total"] >= 3

            current_mock_user = org2_user
            list_org2 = await client.get("/api/v1/notifications")
            assert list_org2.status_code == 200
            assert list_org2.json()["total"] == 0

            # 9. Post still succeeds if notification creation raises, and logs without PII/post text
            original_dispatch = discussions_route.dispatch_new_discussion_notifications

            async def _exploding_dispatch(*args, **kwargs):
                raise RuntimeError("Notification failure for Secret Title alice@alpha.example.com")

            discussions_route.dispatch_new_discussion_notifications = _exploding_dispatch
            try:
                caplog.clear()
                with caplog.at_level(logging.ERROR):
                    current_mock_user = admin
                    secret_title = "UniqueSecretPostTitle999"
                    secret_body = "ConfidentialBodyText999"
                    res_fail_notif = await client.post(
                        f"/api/v1/discussions?project_id={proj_org.id}",
                        json={
                            "title": secret_title,
                            "content": secret_body,
                            "category": "general",
                        },
                    )
                    assert res_fail_notif.status_code == 201
                    created_id = res_fail_notif.json()["id"]

                    async with session_factory() as session:
                        d_check = await session.execute(
                            select(Discussion).where(Discussion.id == created_id)
                        )
                        assert d_check.scalars().first() is not None

                    log_blob = "\n".join(r.getMessage() for r in caplog.records)
                    assert "Failed to dispatch discussion notifications" in log_blob
                    assert secret_title not in log_blob
                    assert secret_body not in log_blob
                    assert "alice@alpha.example.com" not in log_blob
                    assert "Alice Owner" not in log_blob
            finally:
                discussions_route.dispatch_new_discussion_notifications = original_dispatch

    finally:
        ws_manager.disconnect(ws_member1, org1_id, user_id=member1.id)
        ws_manager.disconnect(ws_org2, org2_id, user_id=org2_user.id)
        app.dependency_overrides.clear()
        await engine.dispose()
        conn = psycopg2.connect(sync_direct_url)
        cur = conn.cursor()
        cur.execute(f"DROP SCHEMA IF EXISTS {test_schema} CASCADE;")
        conn.commit()
        conn.close()
