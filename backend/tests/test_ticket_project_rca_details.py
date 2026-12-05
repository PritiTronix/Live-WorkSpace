import json
import uuid
from datetime import datetime, timezone
from unittest.mock import AsyncMock

import httpx
import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.security import create_access_token
from backend.app.core.websockets import ws_manager
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import (
    Membership,
    Organization,
    Project,
    ProjectMember,
    RCARecord,
    Task,
    Ticket,
    User,
)


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(scope="function")
async def test_env():
    """Isolated in-memory SQLite database; never touches shared DB."""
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
    u1_id = f"usr_{uuid.uuid4().hex[:8]}"
    u2_id = f"usr_{uuid.uuid4().hex[:8]}"
    proj1_id = f"prj_{uuid.uuid4().hex[:8]}"
    proj2_id = f"prj_{uuid.uuid4().hex[:8]}"
    proj_other_org_id = f"prj_{uuid.uuid4().hex[:8]}"
    task1_id = f"tsk_{uuid.uuid4().hex[:8]}"
    task2_id = f"tsk_{uuid.uuid4().hex[:8]}"
    task_proj2_id = f"tsk_{uuid.uuid4().hex[:8]}"
    tkt1_id = f"tkt_{uuid.uuid4().hex[:8]}"

    async with session_factory() as session:
        session.add_all([
            Organization(id=org1_id, name="Org One", slug="org-one", created_at=_utc_now()),
            Organization(id=org2_id, name="Org Two", slug="org-two", created_at=_utc_now()),
        ])
        session.add_all([
            User(
                id=u1_id,
                email="u1@org1.com",
                hashed_password="pw",
                full_name="Test Member One",
                role="owner",
                is_active=True,
                email_verified=True,
                organization_id=org1_id,
                created_at=_utc_now(),
            ),
            User(
                id=u2_id,
                email="u2@org2.com",
                hashed_password="pw",
                full_name="Test Member Two",
                role="owner",
                is_active=True,
                email_verified=True,
                organization_id=org2_id,
                created_at=_utc_now(),
            ),
        ])
        session.add_all([
            Membership(id=str(uuid.uuid4()), user_id=u1_id, organization_id=org1_id, role="owner", status="active"),
            Membership(id=str(uuid.uuid4()), user_id=u2_id, organization_id=org2_id, role="owner", status="active"),
        ])
        session.add_all([
            Project(id=proj1_id, name="Restaurant Table & Order Management System", key="RTOMS", organization_id=org1_id, created_at=_utc_now()),
            Project(id=proj2_id, name="Billing Gateway Revamp", key="BGR", organization_id=org1_id, created_at=_utc_now()),
            Project(id=proj_other_org_id, name="Secret External Project", key="SEC", organization_id=org2_id, created_at=_utc_now()),
        ])
        session.add_all([
            ProjectMember(id=str(uuid.uuid4()), project_id=proj1_id, user_id=u1_id, role="admin"),
            ProjectMember(id=str(uuid.uuid4()), project_id=proj2_id, user_id=u1_id, role="admin"),
            ProjectMember(id=str(uuid.uuid4()), project_id=proj_other_org_id, user_id=u2_id, role="admin"),
        ])
        session.add_all([
            Task(
                id=task1_id,
                task_number="RTOMS-102",
                title="User & Staff Login system",
                status="in_progress",
                priority="high",
                project_id=proj1_id,
                organization_id=org1_id,
                assignee_id=u1_id,
                created_at=_utc_now(),
            ),
            Task(
                id=task2_id,
                task_number="RTOMS-103",
                title="Menu Table Schema",
                status="todo",
                priority="medium",
                project_id=proj1_id,
                organization_id=org1_id,
                assignee_id=u1_id,
                created_at=_utc_now(),
            ),
            Task(
                id=task_proj2_id,
                task_number="BGR-001",
                title="Invoice Settlement Worker",
                status="todo",
                priority="medium",
                project_id=proj2_id,
                organization_id=org1_id,
                assignee_id=u1_id,
                created_at=_utc_now(),
            ),
        ])
        session.add(
            Ticket(
                id=tkt1_id,
                ticket_number="TKT-9001",
                title="Design Users and Roles database tables",
                description="Schema design issue",
                severity="major",
                status="in_progress",
                project_id=proj1_id,
                task_id=task1_id,
                reporter_id=u1_id,
                assignee_id=u1_id,
                created_at=_utc_now(),
                updated_at=_utc_now(),
            )
        )
        # Seed a second org1 ticket for testing real RCA creation (rca_records.ticket_id is unique)
        tkt2_id = f"tkt_{uuid.uuid4().hex[:8]}"
        session.add(
            Ticket(
                id=tkt2_id,
                ticket_number="TKT-9002",
                title="Second org1 ticket for RCA",
                description="Schema design issue 2",
                severity="critical",
                status="open",
                project_id=proj1_id,
                reporter_id=u1_id,
                assignee_id=u1_id,
                created_at=_utc_now(),
                updated_at=_utc_now(),
            )
        )
        await session.commit()

    yield {
        "session_factory": session_factory,
        "org1_id": org1_id,
        "org2_id": org2_id,
        "u1_id": u1_id,
        "u2_id": u2_id,
        "proj1_id": proj1_id,
        "proj2_id": proj2_id,
        "task1_id": task1_id,
        "task2_id": task2_id,
        "task_proj2_id": task_proj2_id,
        "tkt1_id": tkt1_id,
        "tkt2_id": tkt2_id,
        "token_u1": create_access_token(u1_id, role="owner", org_id=org1_id),
        "token_u2": create_access_token(u2_id, role="owner", org_id=org2_id),
    }

    app.dependency_overrides.clear()
    await engine.dispose()


@pytest.mark.anyio
async def test_ticket_detail_returns_real_project_on_ticket_and_related_task(test_env):
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        res = await client.get(
            f"/api/v1/tickets/{test_env['tkt1_id']}",
            headers={"Authorization": f"Bearer {test_env['token_u1']}"},
        )
    assert res.status_code == 200
    data = res.json()

    assert data["project_id"] == test_env["proj1_id"]
    assert data["project"]["id"] == test_env["proj1_id"]
    assert data["project"]["name"] == "Restaurant Table & Order Management System"
    assert data["project"]["key"] == "RTOMS"

    assert data["task"] is not None
    assert data["task"]["id"] == test_env["task1_id"]
    assert data["task"]["key"] == "RTOMS-102"
    assert data["task"]["project_id"] == test_env["proj1_id"]
    assert data["task"]["project_name"] == "Restaurant Table & Order Management System"
    assert data["task"]["project"]["name"] == "Restaurant Table & Order Management System"

    assert data["rca_record"] is None


@pytest.mark.anyio
async def test_ticket_task_relink_unlink_and_cross_project_guard(test_env):
    transport = httpx.ASGITransport(app=app)
    headers = {"Authorization": f"Bearer {test_env['token_u1']}"}
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # Change related task to task2 within same project
        res_change = await client.patch(
            f"/api/v1/tickets/{test_env['tkt1_id']}",
            headers=headers,
            json={"task_id": test_env["task2_id"]},
        )
        assert res_change.status_code == 200
        changed = res_change.json()
        assert changed["task"]["id"] == test_env["task2_id"]
        assert changed["task"]["project_name"] == "Restaurant Table & Order Management System"
        assert changed["project"]["name"] == "Restaurant Table & Order Management System"

        # Linking a task from a different project should be rejected with 422
        res_cross_proj = await client.patch(
            f"/api/v1/tickets/{test_env['tkt1_id']}",
            headers=headers,
            json={"task_id": test_env["task_proj2_id"]},
        )
        assert res_cross_proj.status_code == 422

        # Unlink related task -> ticket.project still preserved, task becomes null
        res_unlink = await client.patch(
            f"/api/v1/tickets/{test_env['tkt1_id']}",
            headers=headers,
            json={"task_id": None},
        )
        assert res_unlink.status_code == 200
        unlinked = res_unlink.json()
        assert unlinked["task"] is None
        assert unlinked["project"]["id"] == test_env["proj1_id"]
        assert unlinked["project"]["name"] == "Restaurant Table & Order Management System"


@pytest.mark.anyio
async def test_ticket_detail_returns_org_scoped_rca_and_broadcasts_ws_event(test_env, monkeypatch):
    broadcast_mock = AsyncMock()
    monkeypatch.setattr(ws_manager, "broadcast_to_workspace", broadcast_mock)

    # Seed an unrelated cross-org RCARecord pointing to same ticket_id to verify strict org scoping
    async with test_env["session_factory"]() as session:
        session.add(
            RCARecord(
                id=f"rca_{uuid.uuid4().hex[:8]}",
                organization_id=test_env["org2_id"],
                ticket_id=test_env["tkt1_id"],
                author_id=test_env["u2_id"],
                title="Cross-org RCA",
                root_cause="LEAKED CROSS ORG CAUSE",
                immediate_mitigation="LEAKED MITIGATION",
                preventative_actions=json.dumps(["LEAKED ACTION"]),
                status="approved",
                created_at=_utc_now(),
            )
        )
        await session.commit()

    transport = httpx.ASGITransport(app=app)
    headers = {"Authorization": f"Bearer {test_env['token_u1']}"}
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # Cross-org record must NOT leak into org1's ticket detail
        res_before = await client.get(f"/api/v1/tickets/{test_env['tkt1_id']}", headers=headers)
        assert res_before.status_code == 200
        assert res_before.json()["rca_record"] is None

        # Create real RCA record for org1 ticket
        res_create = await client.post(
            "/api/v1/rca/",
            headers=headers,
            json={
                "ticket_id": test_env["tkt2_id"],
                "title": "Missing foreign key constraint RCA",
                "root_cause": "Missing foreign key constraint on role mapping table",
                "immediate_mitigation": "Applied hotfix migration constraint",
                "preventative_actions": ["Add schema lint check in CI"],
            },
        )
        assert res_create.status_code == 201
        assert any(
            call.args[1].get("event") == "rca_updated" and call.args[1].get("ticket_id") == test_env["tkt2_id"]
            for call in broadcast_mock.await_args_list
        )

        # Ticket detail now returns the real persisted org1 RCARecord
        res_after = await client.get(f"/api/v1/tickets/{test_env['tkt2_id']}", headers=headers)
        assert res_after.status_code == 200
        rca = res_after.json()["rca_record"]
        assert rca is not None
        assert rca["root_cause"] == "Missing foreign key constraint on role mapping table"
        assert rca["immediate_mitigation"] == "Applied hotfix migration constraint"
        assert rca["preventative_actions"] == ["Add schema lint check in CI"]
        assert rca["status"] == "draft"
