import time
import logging
from contextvars import ContextVar
from typing import Any, Dict, Optional
from sqlalchemy import event
from starlette.types import ASGIApp, Message, Receive, Scope, Send
from backend.app.database import engine
from backend.app.core.config import settings

logger = logging.getLogger("api.performance")
if not logger.handlers:
    _handler = logging.StreamHandler()
    _handler.setFormatter(logging.Formatter("%(asctime)s [%(levelname)s] %(name)s: %(message)s"))
    logger.addHandler(_handler)
logger.setLevel(logging.INFO)

_query_stats_var: ContextVar[Optional[Dict[str, Any]]] = ContextVar("query_stats_var", default=None)


def before_cursor_execute(conn, cursor, statement, parameters, context, executemany):
    stats = _query_stats_var.get()
    if stats is not None:
        stats["queries"] += 1
        if context is not None:
            context._dev_perf_sql_start = time.perf_counter()


def after_cursor_execute(conn, cursor, statement, parameters, context, executemany):
    stats = _query_stats_var.get()
    if stats is not None and context is not None:
        started = getattr(context, "_dev_perf_sql_start", None)
        if started is not None:
            stats["sql_ms"] += (time.perf_counter() - started) * 1000.0


def handle_cursor_error(exception_context):
    stats = _query_stats_var.get()
    exec_ctx = getattr(exception_context, "execution_context", None)
    if stats is not None and exec_ctx is not None:
        started = getattr(exec_ctx, "_dev_perf_sql_start", None)
        if started is not None:
            stats["sql_ms"] += (time.perf_counter() - started) * 1000.0
            exec_ctx._dev_perf_sql_start = None


def attach_query_counter(target_sync_engine) -> None:
    """Attach SQLAlchemy cursor counting & timing listeners idempotently to a sync_engine."""
    if not event.contains(target_sync_engine, "before_cursor_execute", before_cursor_execute):
        event.listen(target_sync_engine, "before_cursor_execute", before_cursor_execute)
    if not event.contains(target_sync_engine, "after_cursor_execute", after_cursor_execute):
        event.listen(target_sync_engine, "after_cursor_execute", after_cursor_execute)
    if not event.contains(target_sync_engine, "handle_error", handle_cursor_error):
        event.listen(target_sync_engine, "handle_error", handle_cursor_error)


attach_query_counter(engine.sync_engine)


def get_current_query_count() -> int:
    """Return the total number of database queries executed in the current request context."""
    stats = _query_stats_var.get()
    return int(stats["queries"]) if stats is not None else 0


def get_current_sql_duration_ms() -> float:
    """Return accumulated SQL execution time (ms) observed for the current request context."""
    stats = _query_stats_var.get()
    return float(stats["sql_ms"]) if stats is not None else 0.0


class DevQueryLoggingMiddleware:
    """
    Pure ASGI development/debug middleware that measures total request duration,
    SQL execution duration, and SQLAlchemy query count without isolating ContextVars
    across BaseHTTPMiddleware child tasks or buffering response bodies.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or (settings.ENVIRONMENT != "development" and not settings.DEBUG):
            await self.app(scope, receive, send)
            return

        stats: Dict[str, Any] = {"queries": 0, "sql_ms": 0.0}
        token = _query_stats_var.set(stats)
        start_time = time.perf_counter()
        status_code = 500
        method = scope.get("method", "GET")
        path = scope.get("path", "")

        async def send_wrapper(message: Message) -> None:
            nonlocal status_code
            if message["type"] == "http.response.start":
                status_code = int(message.get("status", 200))
            await send(message)

        try:
            await self.app(scope, receive, send_wrapper)
        finally:
            duration_ms = (time.perf_counter() - start_time) * 1000.0
            sql_ms = float(stats["sql_ms"])
            non_sql_ms = max(0.0, duration_ms - sql_ms)
            total_queries = int(stats["queries"])
            _query_stats_var.reset(token)
            logger.info(
                "[DEV-PERF] %s %s status=%d completed in %.2fms (sql=%.2fms, app_or_net=%.2fms, %d DB queries)",
                method,
                path,
                status_code,
                duration_ms,
                sql_ms,
                non_sql_ms,
                total_queries,
            )
