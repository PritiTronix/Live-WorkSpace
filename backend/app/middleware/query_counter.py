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
        if stats.get("response_done"):
            stats["bg_queries"] += 1
        else:
            stats["queries"] += 1
        if context is not None:
            context._dev_perf_sql_start = time.perf_counter()


def after_cursor_execute(conn, cursor, statement, parameters, context, executemany):
    stats = _query_stats_var.get()
    if stats is not None and context is not None:
        started = getattr(context, "_dev_perf_sql_start", None)
        if started is not None:
            elapsed = (time.perf_counter() - started) * 1000.0
            if stats.get("response_done"):
                stats["bg_sql_ms"] += elapsed
            else:
                stats["sql_ms"] += elapsed


def handle_cursor_error(exception_context):
    stats = _query_stats_var.get()
    exec_ctx = getattr(exception_context, "execution_context", None)
    if stats is not None and exec_ctx is not None:
        started = getattr(exec_ctx, "_dev_perf_sql_start", None)
        if started is not None:
            elapsed = (time.perf_counter() - started) * 1000.0
            if stats.get("response_done"):
                stats["bg_sql_ms"] += elapsed
            else:
                stats["sql_ms"] += elapsed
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
    """Return total database queries executed during the active HTTP request phase."""
    stats = _query_stats_var.get()
    return int(stats["queries"]) if stats is not None else 0


def get_current_sql_duration_ms() -> float:
    """Return accumulated SQL execution time (ms) observed during the HTTP request phase."""
    stats = _query_stats_var.get()
    return float(stats["sql_ms"]) if stats is not None else 0.0


class DevQueryLoggingMiddleware:
    """
    Pure ASGI development/debug middleware that separates HTTP response completion time
    from post-response BackgroundTasks execution time, measuring SQL duration and query
    counts accurately across middlewares.
    """

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or (settings.ENVIRONMENT != "development" and not settings.DEBUG):
            await self.app(scope, receive, send)
            return

        stats: Dict[str, Any] = {
            "queries": 0,
            "sql_ms": 0.0,
            "bg_queries": 0,
            "bg_sql_ms": 0.0,
            "response_done": False,
            "response_sent_at": None,
        }
        token = _query_stats_var.set(stats)
        start_time = time.perf_counter()
        status_code = 500
        method = scope.get("method", "GET")
        path = scope.get("path", "")

        async def send_wrapper(message: Message) -> None:
            nonlocal status_code
            msg_type = message["type"]
            if msg_type == "http.response.start":
                status_code = int(message.get("status", 200))
            await send(message)
            if msg_type == "http.response.body" and not message.get("more_body", False):
                if stats["response_sent_at"] is None:
                    stats["response_sent_at"] = time.perf_counter()
                    stats["response_done"] = True

        try:
            await self.app(scope, receive, send_wrapper)
        finally:
            finished_at = time.perf_counter()
            total_ms = (finished_at - start_time) * 1000.0
            http_end = stats["response_sent_at"] or finished_at
            http_ms = (http_end - start_time) * 1000.0
            bg_ms = max(0.0, (finished_at - http_end) * 1000.0)
            sql_ms = float(stats["sql_ms"])
            non_sql_http_ms = max(0.0, http_ms - sql_ms)
            total_queries = int(stats["queries"])
            bg_queries = int(stats["bg_queries"])
            _query_stats_var.reset(token)
            logger.info(
                "[DEV-PERF] %s %s status=%d completed in %.2fms http=%.2fms (sql=%.2fms, app_or_net=%.2fms, %d DB queries) bg=%.2fms (%d bg queries)",
                method,
                path,
                status_code,
                total_ms,
                http_ms,
                sql_ms,
                non_sql_http_ms,
                total_queries,
                bg_ms,
                bg_queries,
            )
