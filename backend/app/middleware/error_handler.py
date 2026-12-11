import logging
import socket
import traceback
from sqlalchemy.exc import DBAPIError, InterfaceError, OperationalError, TimeoutError as SATimeoutError
from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from backend.app.core.config import settings

logger = logging.getLogger("tronix.error_handler")


def _iter_exception_chain(exc: BaseException):
    seen = set()
    stack = [exc]
    while stack:
        cur = stack.pop()
        if cur is None or id(cur) in seen:
            continue
        seen.add(id(cur))
        yield cur
        for attr in ("orig", "__cause__", "__context__"):
            nxt = getattr(cur, attr, None)
            if nxt is not None and id(nxt) not in seen:
                stack.append(nxt)


def _has_db_driver_frame(err: BaseException) -> bool:
    tb = getattr(err, "__traceback__", None)
    if not tb:
        return False
    for frame in traceback.extract_tb(tb):
        fname = (frame.filename or "").lower()
        if "asyncpg" in fname or "sqlalchemy" in fname:
            return True
    return False


def _is_database_connectivity_error(exc: BaseException) -> bool:
    chain = list(_iter_exception_chain(exc))
    has_db_context = any(
        isinstance(parent, DBAPIError)
        or "asyncpg" in (type(parent).__module__ or "").lower()
        or _has_db_driver_frame(parent)
        for parent in chain
    )
    for err in chain:
        if isinstance(err, (socket.gaierror, OperationalError, InterfaceError, SATimeoutError)):
            return True
        if isinstance(err, DBAPIError) and getattr(err, "connection_invalidated", False):
            return True
        if isinstance(err, (ConnectionError, TimeoutError, OSError)) and has_db_context:
            return True
        mod = (type(err).__module__ or "").lower()
        name = type(err).__name__.lower()
        if "asyncpg" in mod and ("connection" in name or "cannotconnect" in name or "timeout" in name):
            return True
    return False


class CatchAllErrorMiddleware(BaseHTTPMiddleware):
    """
    Catch-all error-handling middleware sitting inside CORSMiddleware.
    Maps transient database connectivity failures to sanitized HTTP 503 responses,
    logs unexpected exceptions without leaking credentials/request bodies, and preserves
    configured CORS headers.
    """

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        try:
            return await call_next(request)
        except Exception as exc:
            # Determine CORS headers if request contains an Origin matching configured origins
            cors_headers = {}
            origin = request.headers.get("origin")
            if origin and settings.BACKEND_CORS_ORIGINS:
                configured_origins = [str(o).rstrip("/") for o in settings.BACKEND_CORS_ORIGINS]
                if origin.rstrip("/") in configured_origins:
                    cors_headers["Access-Control-Allow-Origin"] = origin
                    cors_headers["Access-Control-Allow-Credentials"] = "true"
                    cors_headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, PATCH, DELETE, OPTIONS"
                    cors_headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization, Accept, X-Requested-With"

            if _is_database_connectivity_error(exc):
                logger.error(
                    "Database connectivity error during request %s %s (%s)",
                    request.method,
                    request.url.path,
                    type(exc).__name__,
                )
                return JSONResponse(
                    status_code=503,
                    content={
                        "error": {
                            "code": "service_unavailable",
                            "message": "Database service is temporarily unavailable. Please try again shortly.",
                        },
                        "detail": "Database service is temporarily unavailable. Please try again shortly.",
                    },
                    headers=cors_headers if cors_headers else None,
                )

            # Server-side logging of the exception traceback with method and path only
            # Explicitly avoiding any tokens, emails, or request bodies
            logger.error(
                "Unhandled error during request %s %s (%s)",
                request.method,
                request.url.path,
                type(exc).__name__,
                exc_info=True,
            )

            return JSONResponse(
                status_code=500,
                content={
                    "error": {
                        "code": "internal_error",
                        "message": "An internal server error occurred.",
                    }
                },
                headers=cors_headers if cors_headers else None,
            )
