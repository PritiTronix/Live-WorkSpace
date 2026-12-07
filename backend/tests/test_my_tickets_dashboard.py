import uuid
from datetime import datetime, timedelta, timezone

import httpx
import pytest
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import StaticPool

from backend.app.core.security import create_access_token
from backend.app.database import Base, get_db
from backend.app.main import app
from backend.app.models import Membership, Organization, Project, Ticket, User


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(scope="function")
async def test_env():
    """Isolated in-memory database (no main database touched)."""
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

    org1_id = f"test_org1_{uuid.uuid4().hex[:8]}"
    org2_id = f"test_org2_{uuid.uuid4().hex[:8]}"
    u1_id = f"test_u1_{uuid.uuid4().hex[:8]}"
    u2_id = f"test_u2_{uuid.uuid4().hex[:8]}"
    u_org2_id = f"test_uorg2_{uuid.uuid4().hex[:8]}"
    proj1_id = f"test_proj1_{uuid.uuid4().hex[:8]}"
    proj2_id = f"test_proj2_{uuid.uuid4().hex[:8]}"

    now = _utc_now()
    async with session_factory() as session:
        session.add_all([
            Organization(id=org1_id, name="Test Org 1", slug=f"test-org-1-{uuid.uuid4().hex[:4]}", created_at=now),
            Organization(id=org2_id, name="Test Org 2", slug=f"test-org-2-{uuid.uuid4().hex[:4]}", created_at=now),
            User(
                id=u1_id,
                email="test_u1@org1.example",
                hashed_password="pw",
                full_name="Test User One",
                role="member",
                is_active=True,
                email_verified=True,
                organization_id=org1_id,
                created_at=now,
            ),
            User(
                id=u2_id,
                email="test_u2@org1.example",
                hashed_password="pw",
                full_name="Test User Two",
                role="member",
                is_active=True,
                email_verified=True,
                organization_id=org1_id,
                created_at=now,
            ),
            User(
                id=u_org2_id,
                email="test_u@org2.example",
                hashed_password="pw",
                full_name="Test Org2 User",
                role="member",
                is_active=True,
                email_verified=True,
                organization_id=org2_id,
                created_at=now,
            ),
            Membership(id=str(uuid.uuid4()), user_id=u1_id, organization_id=org1_id, role="member", status="active"),
            Membership(id=str(uuid.uuid4()), user_id=u2_id, organization_id=org1_id, role="member", status="active"),
            Membership(id=str(uuid.uuid4()), user_id=u_org2_id, organization_id=org2_id, role="member", status="active"),
            Project(id=proj1_id, name="Alpha Project", key="ALP", organization_id=org1_id, created_at=now),
            Project(id=proj2_id, name="Beta Project", key="BET", organization_id=org2_id, created_at=now),
        ])
        await session.commit()

    tokens = {
        "u1": create_access_token(u1_id, role="member", org_id=org1_id),
        "u2": create_access_token(u2_id, role="member", org_id=org1_id),
        "org2": create_access_token(u_org2_id, role="member", org_id=org2_id),
    }

    yield {
        "session_factory": session_factory,
        "org1_id": org1_id,
        "org2_id": org2_id,
        "u1_id": u1_id,
        "u2_id": u2_id,
        "u_org2_id": u_org2_id,
        "proj1_id": proj1_id,
        "proj2_id": proj2_id,
        "tokens": tokens,
    }

    app.dependency_overrides.clear()
    await engine.dispose()


async def _seed_ticket(
    session_factory,
    project_id: str,
    reporter_id: str,
    assignee_id: str | None = None,
    status: str = "open",
    severity: str = "major",
    deadline: datetime | None = None,
    title: str = "Test Ticket",
) -> str:
    ticket_id = f"test_tkt_{uuid.uuid4().hex[:8]}"
    now = _utc_now()
    async with session_factory() as session:
        session.add(
            Ticket(
                id=ticket_id,
                ticket_number=f"TKT-{uuid.uuid4().hex[:5].upper()}",
                title=title,
                description="Test ticket",
                severity=severity,
                status=status,
                project_id=project_id,
                reporter_id=reporter_id,
                assignee_id=assignee_id,
                deadline=deadline,
                created_at=now,
                updated_at=now,
            )
        )
        await session.commit()
    return ticket_id


@pytest.mark.anyio
async def test_my_tickets_empty_returns_zeros(test_env):
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        res = await client.get(
            "/api/v1/dashboard/metrics",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
        )
        assert res.status_code == 200
        body = res.json()
        assert body["my_tickets"] == 0
        assert body["my_tickets_breached"] == 0
        assert body["my_tickets_due_today"] == 0


@pytest.mark.anyio
async def test_my_tickets_counts_breach_due_today_and_tenant_scoping(test_env):
    sf = test_env["session_factory"]
    now = _utc_now()
    today_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
    today_end = today_start + timedelta(days=1)

    # 1. Active assigned to u1, breached yesterday (breached, not due today)
    await _seed_ticket(
        sf,
        test_env["proj1_id"],
        test_env["u2_id"],
        assignee_id=test_env["u1_id"],
        status="open",
        severity="blocker",
        deadline=today_start - timedelta(hours=3),
        title="Breached yesterday",
    )
    # 2. Active assigned to u1, breached earlier today (breached AND due today)
    await _seed_ticket(
        sf,
        test_env["proj1_id"],
        test_env["u2_id"],
        assignee_id=test_env["u1_id"],
        status="wip",
        severity="critical",
        deadline=today_start + timedelta(milliseconds=100),
        title="Breached earlier today",
    )
    # 3. Active assigned to u1, due later today (not breached, due today)
    await _seed_ticket(
        sf,
        test_env["proj1_id"],
        test_env["u2_id"],
        assignee_id=test_env["u1_id"],
        status="on_hold",
        severity="major",
        deadline=today_end - timedelta(seconds=5),
        title="Due later today",
    )
    # 4. Active assigned to u1, due next week (active, neither breached nor due today)
    await _seed_ticket(
        sf,
        test_env["proj1_id"],
        test_env["u2_id"],
        assignee_id=test_env["u1_id"],
        status="passed",
        severity="minor",
        deadline=now + timedelta(days=5),
        title="Due next week",
    )
    # 5. Terminal (resolved & closed) assigned to u1 with past/today deadline -> MUST NOT count
    await _seed_ticket(
        sf,
        test_env["proj1_id"],
        test_env["u2_id"],
        assignee_id=test_env["u1_id"],
        status="resolved",
        severity="blocker",
        deadline=today_start + timedelta(milliseconds=100),
        title="Resolved ticket",
    )
    await _seed_ticket(
        sf,
        test_env["proj1_id"],
        test_env["u2_id"],
        assignee_id=test_env["u1_id"],
        status="closed",
        severity="blocker",
        deadline=now - timedelta(days=1),
        title="Closed ticket",
    )
    # 6. Assigned to u2 in same org -> MUST NOT count for u1
    await _seed_ticket(
        sf,
        test_env["proj1_id"],
        test_env["u1_id"],
        assignee_id=test_env["u2_id"],
        status="open",
        severity="blocker",
        deadline=now - timedelta(hours=2),
        title="Other user ticket",
    )
    # 7. Unassigned in same org -> MUST NOT count for u1
    await _seed_ticket(
        sf,
        test_env["proj1_id"],
        test_env["u1_id"],
        assignee_id=None,
        status="open",
        deadline=now - timedelta(hours=1),
        title="Unassigned ticket",
    )
    # 8. Ticket in org2 assigned to u1_id (cross-tenant edge case) & ticket assigned to org2 user
    await _seed_ticket(
        sf,
        test_env["proj2_id"],
        test_env["u_org2_id"],
        assignee_id=test_env["u1_id"],
        status="open",
        deadline=now - timedelta(hours=1),
        title="Cross-tenant ticket",
    )
    await _seed_ticket(
        sf,
        test_env["proj2_id"],
        test_env["u_org2_id"],
        assignee_id=test_env["u_org2_id"],
        status="open",
        deadline=today_end - timedelta(seconds=5),
        title="Org2 user ticket",
    )

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        r_u1 = await client.get(
            "/api/v1/dashboard/metrics",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
        )
        assert r_u1.status_code == 200
        d1 = r_u1.json()
        assert d1["my_tickets"] == 4
        assert d1["my_tickets_breached"] == 2
        assert d1["my_tickets_due_today"] == 2

        # Org 2 user sees only their own org2 ticket
        r_org2 = await client.get(
            "/api/v1/dashboard/metrics",
            headers={"Authorization": f"Bearer {test_env['tokens']['org2']}"},
        )
        assert r_org2.status_code == 200
        d2 = r_org2.json()
        assert d2["my_tickets"] == 1
        assert d2["my_tickets_breached"] == 0
        assert d2["my_tickets_due_today"] == 1


@pytest.mark.anyio
async def test_tickets_list_assignee_me_filter_and_security(test_env):
    sf = test_env["session_factory"]
    now = _utc_now()

    t1 = await _seed_ticket(
        sf,
        test_env["proj1_id"],
        test_env["u2_id"],
        assignee_id=test_env["u1_id"],
        status="open",
        severity="blocker",
        deadline=now - timedelta(hours=2),
        title="u1 open blocker breached",
    )
    t2 = await _seed_ticket(
        sf,
        test_env["proj1_id"],
        test_env["u2_id"],
        assignee_id=test_env["u1_id"],
        status="wip",
        severity="major",
        deadline=now + timedelta(days=1),
        title="u1 wip major future",
    )
    t3 = await _seed_ticket(
        sf,
        test_env["proj1_id"],
        test_env["u2_id"],
        assignee_id=test_env["u1_id"],
        status="closed",
        severity="blocker",
        deadline=now - timedelta(hours=4),
        title="u1 closed blocker",
    )
    # Other user in org1 & user in org2
    await _seed_ticket(
        sf,
        test_env["proj1_id"],
        test_env["u1_id"],
        assignee_id=test_env["u2_id"],
        status="open",
        severity="blocker",
        deadline=now - timedelta(hours=1),
        title="u2 open blocker",
    )
    await _seed_ticket(
        sf,
        test_env["proj2_id"],
        test_env["u_org2_id"],
        assignee_id=test_env["u1_id"],
        status="open",
        severity="blocker",
        deadline=now - timedelta(hours=1),
        title="org2 cross-tenant",
    )

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # 1. assignee=me returns only authenticated user's tickets in their org
        r_me = await client.get(
            "/api/v1/tickets?assignee=me",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
        )
        assert r_me.status_code == 200
        ids_me = {t["id"] for t in r_me.json()}
        assert ids_me == {t1, t2, t3}

        # 2. assignee=me&status=active matches dashboard metrics my_tickets count
        r_active = await client.get(
            "/api/v1/tickets?assignee=me&status=active",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
        )
        r_metrics = await client.get(
            "/api/v1/dashboard/metrics",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
        )
        assert r_active.status_code == 200
        assert r_metrics.status_code == 200
        active_ids = {t["id"] for t in r_active.json()}
        assert active_ids == {t1, t2}
        assert len(r_active.json()) == r_metrics.json()["my_tickets"]

        # 3. Combined with status, severity, and sla filters
        r_combo = await client.get(
            "/api/v1/tickets?assignee=me&status=open&severity=blocker&sla=breached",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
        )
        assert r_combo.status_code == 200
        assert [t["id"] for t in r_combo.json()] == [t1]

        r_closed = await client.get(
            "/api/v1/tickets?assignee=me&status=closed",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
        )
        assert r_closed.status_code == 200
        assert [t["id"] for t in r_closed.json()] == [t3]

        # 4. Cannot override assignee=me with a client-supplied user id
        r_spoof = await client.get(
            f"/api/v1/tickets?assignee=me&assignee_id={test_env['u2_id']}",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
        )
        assert r_spoof.status_code == 403

        # 5. Cannot filter by a user from another organization
        r_cross_org = await client.get(
            f"/api/v1/tickets?assignee_id={test_env['u_org2_id']}",
            headers={"Authorization": f"Bearer {test_env['tokens']['u1']}"},
        )
        assert r_cross_org.status_code == 403
