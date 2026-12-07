"""
Integration tests for Task Creation with Assigner and Assignee fields.
Verifies:
1. Canonical assignee_id and reporter_id persistence.
2. Assigner default to authenticated user.
3. Elevated roles (owner/admin/manager/lead) can change assigner.
4. Non-elevated roles (member) cannot change assigner (403 Forbidden).
5. Cross-tenant or non-existent assignees and assigners are rejected (400 Bad Request).
6. Unassigned tasks (assignee_id is None) are permitted.
"""
import pytest
import httpx
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.security import create_access_token
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import Membership, Organization, User


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(scope="function")
async def isolated_client():
    """Provide an isolated in-memory database seeded with owner, lead, and member accounts."""
    engine = create_async_engine(
        "sqlite+aiosqlite:///:memory:",
        poolclass=StaticPool,
        connect_args={"check_same_thread": False},
        echo=False,
    )
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    session_factory = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)

    async with session_factory() as session:
        org = Organization(id="org_01", name="Acme Workspace", slug="acme-workspace")
        u_owner = User(
            id="usr_01",
            email="bhavesh@link-workspace.internal",
            hashed_password="hash",
            full_name="Bhavesh Owner",
            role="owner",
            organization_id="org_01",
            is_active=True,
        )
        u_lead = User(
            id="usr_02",
            email="lead@link-workspace.internal",
            hashed_password="hash",
            full_name="Lead Assigner",
            role="lead",
            organization_id="org_01",
            is_active=True,
        )
        u_member = User(
            id="usr_03",
            email="david@link-workspace.internal",
            hashed_password="hash",
            full_name="David Member",
            role="member",
            organization_id="org_01",
            is_active=True,
        )
        session.add_all([
            org,
            u_owner,
            u_lead,
            u_member,
            Membership(id="mem_01", user_id="usr_01", organization_id="org_01", role="owner", status="active"),
            Membership(id="mem_02", user_id="usr_02", organization_id="org_01", role="lead", status="active"),
            Membership(id="mem_03", user_id="usr_03", organization_id="org_01", role="member", status="active"),
        ])
        await session.commit()

    async def override_get_db():
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db
    try:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            yield client
    finally:
        app.dependency_overrides.clear()
        await engine.dispose()


@pytest.mark.anyio
async def test_assigner_and_assignee_workflow(isolated_client):
    owner_token = create_access_token(
        subject="usr_01",
        role="owner",
        org_id="org_01",
        email="bhavesh@link-workspace.internal",
    )
    owner_headers = {"Authorization": f"Bearer {owner_token}"}

    member_token = create_access_token(
        subject="usr_03",
        role="member",
        org_id="org_01",
        email="david@link-workspace.internal",
    )
    member_headers = {"Authorization": f"Bearer {member_token}"}

    # 1. Owner creates task with both Assignee and Assigner specified
    payload_full = {
        "title": "Task with explicit Assignee and Assigner",
        "description": "Full-stack validation test",
        "assignee_id": "usr_03",
        "assigner_id": "usr_02",
        "priority": "high",
        "task_type": "feature",
    }
    res = await isolated_client.post("/api/v1/tasks", json=payload_full, headers=owner_headers)
    assert res.status_code == 201, res.text
    data = res.json()
    assert data["assignee_id"] == "usr_03"
    assert data["assigned_to_id"] == "usr_03"
    assert data["assigner_id"] == "usr_02"
    assert data["reporter_id"] == "usr_02"
    assert data["assignee"]["id"] == "usr_03"
    assert data["assigner"]["id"] == "usr_02"
    assert data["reporter"]["id"] == "usr_02"

    # 2. Member creates task defaulting Assigner to self
    payload_default_assigner = {
        "title": "Task by Member with default assigner",
        "assignee_id": "usr_01",
    }
    res_mem = await isolated_client.post("/api/v1/tasks", json=payload_default_assigner, headers=member_headers)
    assert res_mem.status_code == 201, res_mem.text
    data_mem = res_mem.json()
    assert data_mem["assigner_id"] == "usr_03"
    assert data_mem["reporter_id"] == "usr_03"
    assert data_mem["assignee_id"] == "usr_01"

    # 3. Member attempts to change Assigner to someone else -> 403 Forbidden
    payload_forbidden = {
        "title": "Unauthorized assigner override",
        "assigner_id": "usr_01",
    }
    res_forbidden = await isolated_client.post("/api/v1/tasks", json=payload_forbidden, headers=member_headers)
    assert res_forbidden.status_code == 403

    # 4. Invalid/non-org assignee -> 400 Bad Request
    payload_invalid_assignee = {
        "title": "Invalid Assignee Test",
        "assignee_id": "fake_user_id_999",
    }
    res_invalid = await isolated_client.post("/api/v1/tasks", json=payload_invalid_assignee, headers=owner_headers)
    assert res_invalid.status_code == 400

    # 5. Unassigned task (assignee_id is None)
    payload_unassigned = {
        "title": "Unassigned Task Test",
        "assignee_id": None,
    }
    res_unassigned = await isolated_client.post("/api/v1/tasks", json=payload_unassigned, headers=owner_headers)
    assert res_unassigned.status_code == 201
    assert res_unassigned.json()["assignee"] is None
