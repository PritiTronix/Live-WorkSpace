"""
Automatic Background SLA Monitoring Scheduler (Batch 12).

Features:
- Explicitly opt-in (`SLA_BACKGROUND_MONITOR_ENABLED=False` by default) so development
  processes sharing Neon never emit unintended background SLA notifications.
- Periodic, zero-traffic SLA evaluation independent of frontend activity or Redis.
- Bounded batching and cursor continuation via `run_bounded_sla_evaluation`.
- In-process `asyncio.Lock` prevents overlapping ticks inside a worker.
- Neon direct vs. transaction-pooled awareness: never attempts session-level
  `pg_try_advisory_lock` over PgBouncer / `-pooler` transaction-pooled connections.
  Uses a dedicated unpooled direct PostgreSQL engine (`NullPool`) when available,
  and otherwise relies on single-scheduler configuration plus atomic persistent
  `ticket_sla_alert_events` idempotency (`ON CONFLICT DO NOTHING`).
- Safe FastAPI lifespan startup/shutdown, deterministic lock release/invalidation on
  cancellation/timeout, transaction rollback recovery, and bounded waits.
"""
from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from typing import Any, Callable, Dict, Optional, Tuple
from urllib.parse import parse_qs, urlsplit

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine
from sqlalchemy.pool import NullPool

from backend.app.core.config import settings
from backend.app.database import AsyncSessionLocal, engine
from backend.app.services.sla_alerts import run_bounded_sla_evaluation

logger = logging.getLogger(__name__)

# Deterministic signed 64-bit PostgreSQL advisory lock key for Link-Workspace SLA monitor
SLA_MONITOR_ADVISORY_LOCK_KEY: int = 4815162342


def is_transaction_pooled_url(raw_url: Optional[str]) -> bool:
    """
    Detect Neon/PgBouncer transaction-pooled connection URLs where session-level
    advisory locks (`pg_try_advisory_lock`) are unsafe or unsupported.
    Never logs or returns credential components.
    """
    if not raw_url:
        return False
    try:
        parsed = urlsplit(str(raw_url).strip())
    except Exception:
        return False

    hostname = (parsed.hostname or "").lower()
    if (
        "-pooler." in hostname
        or ".pooler." in hostname
        or hostname.startswith("pooler.")
        or "-pgbouncer" in hostname
    ):
        return True

    qs = {k.lower(): [v.lower() for v in vals] for k, vals in parse_qs(parsed.query).items()}
    if any(v in ("true", "1", "yes") for v in qs.get("pgbouncer", [])):
        return True
    if any(v == "transaction" for v in qs.get("pool_mode", [])):
        return True
    return False


class SLABackgroundScheduler:
    """Lifecycle-managed periodic SLA evaluator with direct-PG advisory lock coordination."""

    def __init__(
        self,
        *,
        session_factory: Callable[[], Any] = AsyncSessionLocal,
        db_engine: Optional[AsyncEngine] = engine,
        interval_seconds: Optional[float] = None,
        initial_delay_seconds: Optional[float] = None,
        batch_size: Optional[int] = None,
        max_batches: Optional[int] = None,
        use_advisory_lock: Optional[bool] = None,
        lock_database_url: Optional[str] = None,
        lock_timeout_seconds: Optional[float] = None,
        now_provider: Optional[Callable[[], datetime]] = None,
    ) -> None:
        self.session_factory = session_factory
        self.db_engine = db_engine
        self.now_provider = now_provider or (lambda: datetime.now(timezone.utc))
        self.interval_seconds = float(
            settings.SLA_MONITOR_INTERVAL_SECONDS if interval_seconds is None else interval_seconds
        )
        self.initial_delay_seconds = float(
            settings.SLA_MONITOR_INITIAL_DELAY_SECONDS
            if initial_delay_seconds is None
            else initial_delay_seconds
        )
        self.batch_size = int(
            settings.SLA_MONITOR_BATCH_SIZE if batch_size is None else batch_size
        )
        self.max_batches = int(
            settings.SLA_MONITOR_MAX_BATCHES if max_batches is None else max_batches
        )
        self.use_advisory_lock = (
            settings.SLA_MONITOR_ADVISORY_LOCK_ENABLED
            if use_advisory_lock is None
            else bool(use_advisory_lock)
        )
        self.lock_database_url: Optional[str] = (
            settings.SLA_MONITOR_LOCK_DATABASE_URL
            if lock_database_url is None
            else lock_database_url
        )
        self.lock_timeout_seconds = float(
            settings.SLA_MONITOR_LOCK_TIMEOUT_SECONDS
            if lock_timeout_seconds is None
            else lock_timeout_seconds
        )

        self._run_lock = asyncio.Lock()
        self._stop_event: Optional[asyncio.Event] = None
        self._task: Optional[asyncio.Task[None]] = None
        self._pending_cursors: Optional[Dict[str, Tuple[datetime, str]]] = None
        self._dedicated_lock_engine: Optional[AsyncEngine] = None
        self._dedicated_lock_url: Optional[str] = None
        self._logged_pooled_skip: bool = False

        self.is_running: bool = False
        self.runs_completed: int = 0
        self.last_run_at: Optional[datetime] = None
        self.last_summary: Optional[Dict[str, Any]] = None
        self.last_error: Optional[str] = None
        self.consecutive_errors: int = 0

    def configure_from_settings(self) -> None:
        """Refresh runtime cadence/bounds from active configuration settings."""
        self.interval_seconds = float(settings.SLA_MONITOR_INTERVAL_SECONDS)
        self.initial_delay_seconds = float(settings.SLA_MONITOR_INITIAL_DELAY_SECONDS)
        self.batch_size = int(settings.SLA_MONITOR_BATCH_SIZE)
        self.max_batches = int(settings.SLA_MONITOR_MAX_BATCHES)
        self.use_advisory_lock = bool(settings.SLA_MONITOR_ADVISORY_LOCK_ENABLED)
        self.lock_database_url = settings.SLA_MONITOR_LOCK_DATABASE_URL
        self.lock_timeout_seconds = float(settings.SLA_MONITOR_LOCK_TIMEOUT_SECONDS)

    def _resolve_advisory_lock_engine(self) -> Optional[AsyncEngine]:
        """
        Return a direct unpooled PostgreSQL engine safe for session-level advisory locks,
        or None when advisory locking should be skipped (SQLite, disabled, or transaction-pooled).
        """
        if not self.use_advisory_lock or self.db_engine is None:
            return None

        # Explicit lock URL overrides default routing
        if self.lock_database_url:
            if "postgresql" not in self.lock_database_url.lower():
                return None
            if is_transaction_pooled_url(self.lock_database_url):
                if not self._logged_pooled_skip:
                    self._logged_pooled_skip = True
                    logger.warning(
                        "SLA monitor lock URL uses transaction pooling; skipping session-level advisory lock "
                        "and relying on atomic ticket_sla_alert_events idempotency."
                    )
                return None
            if self._dedicated_lock_engine is None or self._dedicated_lock_url != self.lock_database_url:
                self._dedicated_lock_url = self.lock_database_url
                self._dedicated_lock_engine = create_async_engine(
                    self.lock_database_url,
                    echo=False,
                    poolclass=NullPool,
                    connect_args={"server_settings": {"search_path": "public"}},
                )
            return self._dedicated_lock_engine

        # When wired to the default app engine, prefer direct settings.DATABASE_URL over pooled DATABASE_URL_POOLED
        if self.db_engine is engine:
            direct_url = settings.DATABASE_URL
            if not direct_url or "postgresql" not in direct_url.lower():
                return None
            if is_transaction_pooled_url(direct_url):
                if not self._logged_pooled_skip:
                    self._logged_pooled_skip = True
                    logger.warning(
                        "SLA monitor detected transaction-pooled PostgreSQL configuration without a direct URL; "
                        "skipping session-level pg_try_advisory_lock and relying on single-scheduler deployment "
                        "plus atomic ticket_sla_alert_events idempotency."
                    )
                return None
            if self._dedicated_lock_engine is None or self._dedicated_lock_url != direct_url:
                self._dedicated_lock_url = direct_url
                self._dedicated_lock_engine = create_async_engine(
                    direct_url,
                    echo=False,
                    poolclass=NullPool,
                    connect_args={"server_settings": {"search_path": "public"}},
                )
            return self._dedicated_lock_engine

        # Custom / isolated test engine
        dialect_name = (getattr(self.db_engine.dialect, "name", "") or "").lower()
        if dialect_name != "postgresql":
            return None
        raw_engine_url = getattr(self.db_engine, "url", None)
        if raw_engine_url is not None and is_transaction_pooled_url(
            raw_engine_url.render_as_string(hide_password=True)
            if hasattr(raw_engine_url, "render_as_string")
            else str(raw_engine_url)
        ):
            if not self._logged_pooled_skip:
                self._logged_pooled_skip = True
                logger.warning(
                    "SLA monitor engine uses transaction pooling; skipping session-level advisory lock "
                    "and relying on atomic ticket_sla_alert_events idempotency."
                )
            return None
        return self.db_engine

    @asynccontextmanager
    async def _advisory_lock_guard(self):
        """
        Acquire a non-blocking PostgreSQL session advisory lock on a direct unpooled
        AUTOCOMMIT connection when supported. Never runs session advisory locks over
        PgBouncer / Neon `-pooler` transaction pooling. Ensures deterministic unlock or
        connection invalidation even under timeout or task cancellation.
        """
        lock_engine = self._resolve_advisory_lock_engine()
        if lock_engine is None:
            yield True
            return

        lock_conn = None
        acquired = False
        try:
            lock_conn = await asyncio.wait_for(
                lock_engine.connect(),
                timeout=self.lock_timeout_seconds,
            )
            lock_conn = await lock_conn.execution_options(isolation_level="AUTOCOMMIT")
            res = await asyncio.wait_for(
                lock_conn.execute(
                    text("SELECT pg_try_advisory_lock(:lock_key)"),
                    {"lock_key": SLA_MONITOR_ADVISORY_LOCK_KEY},
                ),
                timeout=self.lock_timeout_seconds,
            )
            acquired = bool(res.scalar())
        except BaseException as exc:
            if not isinstance(exc, asyncio.CancelledError):
                logger.warning("SLA monitor advisory lock check failed: %s", exc)
            if lock_conn is not None:
                try:
                    await lock_conn.invalidate()
                except BaseException:
                    pass
                try:
                    await lock_conn.close()
                except BaseException:
                    pass
                lock_conn = None
            raise

        try:
            yield acquired
        finally:
            if lock_conn is not None:
                unlocked = False
                if acquired:
                    try:
                        await asyncio.shield(
                            asyncio.wait_for(
                                lock_conn.execute(
                                    text("SELECT pg_advisory_unlock(:lock_key)"),
                                    {"lock_key": SLA_MONITOR_ADVISORY_LOCK_KEY},
                                ),
                                timeout=min(self.lock_timeout_seconds, 2.0),
                            )
                        )
                        unlocked = True
                    except BaseException as exc:
                        logger.debug("SLA monitor advisory unlock interrupted; invalidating lock connection (%s)", type(exc).__name__)
                try:
                    if acquired and not unlocked and hasattr(lock_conn, "invalidate"):
                        await lock_conn.invalidate()
                except BaseException:
                    pass
                try:
                    await lock_conn.close()
                except BaseException:
                    pass

    async def run_once(self, *, now: Optional[datetime] = None) -> Dict[str, Any]:
        """
        Execute a single bounded SLA evaluation sweep.
        - Never runs concurrently within the same worker (`_run_lock`).
        - Skips cleanly if another worker holds the direct PG advisory lock.
        - Recovers cleanly from errors without terminating the periodic loop.
        """
        now_utc = now if now else self.now_provider()
        if not now_utc.tzinfo:
            now_utc = now_utc.replace(tzinfo=timezone.utc)

        if self._run_lock.locked():
            return {
                "evaluated_at": now_utc.isoformat(),
                "skipped_in_process": True,
                "skipped_locked": False,
                "tickets_scanned": 0,
                "warnings_sent": 0,
                "urgent_sent": 0,
                "breaches_sent": 0,
                "errors": 0,
            }

        async with self._run_lock:
            try:
                async with self._advisory_lock_guard() as acquired:
                    if not acquired:
                        summary: Dict[str, Any] = {
                            "evaluated_at": now_utc.isoformat(),
                            "skipped_in_process": False,
                            "skipped_locked": True,
                            "tickets_scanned": 0,
                            "batches_processed": 0,
                            "organizations_evaluated": 0,
                            "warnings_sent": 0,
                            "urgent_sent": 0,
                            "breaches_sent": 0,
                            "errors": 0,
                            "truncated": False,
                        }
                        self.last_run_at = now_utc
                        self.last_summary = summary
                        return summary

                    summary = await run_bounded_sla_evaluation(
                        session_factory=self.session_factory,
                        batch_size=self.batch_size,
                        max_batches=self.max_batches,
                        org_cursors=self._pending_cursors,
                        now=now_utc,
                    )
                    summary["skipped_locked"] = False
                    summary["skipped_in_process"] = False

                    if summary.get("truncated") and summary.get("errors", 0) == 0:
                        raw_next = summary.get("next_org_cursors") or {}
                        parsed_next: Dict[str, Tuple[datetime, str]] = {}
                        for oid, pair in raw_next.items():
                            if pair and len(pair) == 2:
                                dt_val = datetime.fromisoformat(pair[0]) if isinstance(pair[0], str) else pair[0]
                                if not dt_val.tzinfo:
                                    dt_val = dt_val.replace(tzinfo=timezone.utc)
                                parsed_next[oid] = (dt_val, str(pair[1]))
                        self._pending_cursors = parsed_next or None
                    else:
                        self._pending_cursors = None

                    self.runs_completed += 1
                    self.last_run_at = now_utc
                    self.last_summary = summary
                    self.last_error = None
                    self.consecutive_errors = 0

                    if (
                        summary.get("warnings_sent", 0)
                        or summary.get("urgent_sent", 0)
                        or summary.get("breaches_sent", 0)
                    ):
                        logger.info(
                            "Background SLA sweep dispatched alerts (warnings=%s, urgent=%s, breaches=%s, scanned=%s).",
                            summary.get("warnings_sent", 0),
                            summary.get("urgent_sent", 0),
                            summary.get("breaches_sent", 0),
                            summary.get("tickets_scanned", 0),
                        )
                    return summary
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._pending_cursors = None
                self.consecutive_errors += 1
                self.last_run_at = now_utc
                self.last_error = str(exc)
                logger.warning("Background SLA sweep error (attempt=%s): %s", self.consecutive_errors, exc)
                err_summary: Dict[str, Any] = {
                    "evaluated_at": now_utc.isoformat(),
                    "skipped_locked": False,
                    "skipped_in_process": False,
                    "tickets_scanned": 0,
                    "batches_processed": 0,
                    "organizations_evaluated": 0,
                    "warnings_sent": 0,
                    "urgent_sent": 0,
                    "breaches_sent": 0,
                    "errors": 1,
                    "truncated": False,
                }
                self.last_summary = err_summary
                return err_summary

    async def _sleep_or_stop(self, seconds: float) -> bool:
        """Sleep up to `seconds`, returning True immediately if stop was signaled."""
        if seconds <= 0:
            return bool(self._stop_event and self._stop_event.is_set())
        if self._stop_event is None:
            return True
        try:
            await asyncio.wait_for(self._stop_event.wait(), timeout=seconds)
            return True
        except asyncio.TimeoutError:
            return False

    async def _run_loop(self) -> None:
        self.is_running = True
        try:
            if self.initial_delay_seconds > 0:
                if await self._sleep_or_stop(self.initial_delay_seconds):
                    return

            while self._stop_event is not None and not self._stop_event.is_set():
                await self.run_once()
                if await self._sleep_or_stop(self.interval_seconds):
                    break
        except asyncio.CancelledError:
            logger.debug("SLA background scheduler loop cancelled during shutdown.")
        finally:
            self.is_running = False

    def start(self) -> None:
        """Start the background SLA polling task if not already running."""
        if self._task is not None and not self._task.done():
            return
        self._stop_event = asyncio.Event()
        self._task = asyncio.create_task(self._run_loop(), name="sla-background-scheduler")
        logger.info(
            "SLA background scheduler started (interval=%ss, batch_size=%s, max_batches=%s, advisory_lock=%s).",
            self.interval_seconds,
            self.batch_size,
            self.max_batches,
            self.use_advisory_lock,
        )

    async def stop(self, *, timeout: float = 5.0) -> None:
        """Signal the background scheduler to stop cleanly, await exit, and dispose any dedicated lock engine."""
        if self._stop_event is not None:
            self._stop_event.set()
        task = self._task
        self._task = None
        if task is not None and not task.done():
            try:
                await asyncio.wait_for(task, timeout=timeout)
            except asyncio.TimeoutError:
                task.cancel()
                try:
                    await task
                except asyncio.CancelledError:
                    pass
            except asyncio.CancelledError:
                pass
        self.is_running = False
        if self._dedicated_lock_engine is not None:
            lock_eng = self._dedicated_lock_engine
            self._dedicated_lock_engine = None
            self._dedicated_lock_url = None
            try:
                await lock_eng.dispose()
            except Exception as exc:
                logger.debug("SLA monitor lock engine disposal warning: %s", exc)
        logger.info("SLA background scheduler stopped cleanly.")


sla_scheduler = SLABackgroundScheduler()
