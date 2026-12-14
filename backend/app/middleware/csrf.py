"""
CSRF Double-Submit Cookie & Trusted Origin Protection Middleware.

Protects cookie-authenticated state-changing endpoints (POST, PUT, PATCH, DELETE)
against Cross-Site Request Forgery while preserving non-cookie Bearer API clients.
"""
from __future__ import annotations

import hmac
from typing import Set
from urllib.parse import urlparse

from jose import JWTError, jwt
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse

from backend.app.core.config import settings
from backend.app.core.security import verify_session_csrf_token

SAFE_METHODS: Set[str] = {"GET", "HEAD", "OPTIONS", "TRACE"}


def _extract_origin(url_value: str) -> str:
    try:
        parsed = urlparse(url_value.strip())
        if parsed.scheme and parsed.netloc:
            return f"{parsed.scheme.lower()}://{parsed.netloc.lower()}"
    except Exception:
        pass
    return ""


def is_trusted_origin(origin_or_referer: str, request: Request) -> bool:
    origin = _extract_origin(origin_or_referer)
    if not origin:
        return False

    allowed = {
        _extract_origin(str(item))
        for item in (settings.BACKEND_CORS_ORIGINS or [])
        if item
    }
    request_origin = _extract_origin(str(request.base_url))
    if request_origin:
        allowed.add(request_origin)

    return origin in allowed


class CSRFMiddleware(BaseHTTPMiddleware):
    """
    Enforces Origin/Referer verification and double-submit CSRF token matching
    (lw_csrf_token cookie == X-CSRF-Token header) on cookie-authenticated unsafe requests.
    """

    def __init__(self, app):
        super().__init__(app)
        api_prefix = (settings.API_V1_PREFIX or "/api/v1").rstrip("/")
        self.public_exempt_paths = {
            f"{api_prefix}/auth/login",
            f"{api_prefix}/auth/register",
            f"{api_prefix}/auth/forgot-password",
            f"{api_prefix}/auth/reset-password",
            f"{api_prefix}/auth/verify-email",
            f"{api_prefix}/auth/request-verification",
            f"{api_prefix}/auth/google/start",
            f"{api_prefix}/auth/google/link/confirm",
        }
        self.refresh_session_csrf_paths = {
            f"{api_prefix}/auth/refresh-token",
            f"{api_prefix}/auth/logout",
        }

    async def dispatch(self, request: Request, call_next):
        if request.method.upper() in SAFE_METHODS:
            return await call_next(request)

        path = request.url.path.rstrip("/")

        # Validate Origin/Referer when present from a browser on any unsafe request
        origin_header = request.headers.get("origin")
        referer_header = request.headers.get("referer")
        if origin_header:
            if not is_trusted_origin(origin_header, request):
                return JSONResponse(
                    status_code=403,
                    content={
                        "error": {
                            "code": "untrusted_origin",
                            "message": "Request origin is not trusted.",
                        },
                        "detail": "Request origin is not trusted.",
                    },
                )
        elif referer_header and not is_trusted_origin(referer_header, request):
            return JSONResponse(
                status_code=403,
                content={
                    "error": {
                        "code": "untrusted_origin",
                        "message": "Request referer origin is not trusted.",
                    },
                    "detail": "Request referer origin is not trusted.",
                },
            )

        if path in self.public_exempt_paths:
            return await call_next(request)

        has_auth_cookie = bool(
            request.cookies.get(settings.AUTH_COOKIE_ACCESS_NAME)
            or request.cookies.get(settings.AUTH_COOKIE_REFRESH_NAME)
        )
        auth_header = (request.headers.get("authorization") or "").strip()
        is_explicit_bearer_only = auth_header.startswith("Bearer ") and not has_auth_cookie

        if has_auth_cookie and not is_explicit_bearer_only:
            cookie_csrf = (request.cookies.get(settings.AUTH_COOKIE_CSRF_NAME) or "").strip()
            header_csrf = (request.headers.get("x-csrf-token") or "").strip()
            if (
                not cookie_csrf
                or not header_csrf
                or not hmac.compare_digest(cookie_csrf, header_csrf)
            ):
                return JSONResponse(
                    status_code=403,
                    content={
                        "error": {
                            "code": "csrf_validation_failed",
                            "message": "Missing or invalid CSRF token.",
                        },
                        "detail": "Missing or invalid CSRF token.",
                    },
                )

            access_cookie = (request.cookies.get(settings.AUTH_COOKIE_ACCESS_NAME) or "").strip()
            if access_cookie and access_cookie not in ("null", "undefined"):
                try:
                    decoded = jwt.decode(
                        access_cookie,
                        settings.JWT_SECRET,
                        algorithms=[settings.ALGORITHM],
                        options={"verify_exp": False},
                    )
                    if decoded.get("type", "access") == "access" and decoded.get("sid"):
                        if not verify_session_csrf_token(cookie_csrf, str(decoded["sid"])):
                            return JSONResponse(
                                status_code=403,
                                content={
                                    "error": {
                                        "code": "csrf_validation_failed",
                                        "message": "CSRF token is not bound to the active session.",
                                    },
                                    "detail": "CSRF token is not bound to the active session.",
                                },
                            )
                except JWTError:
                    if path not in self.refresh_session_csrf_paths:
                        return JSONResponse(
                            status_code=403,
                            content={
                                "error": {
                                    "code": "csrf_validation_failed",
                                    "message": "Invalid access token cookie for CSRF session binding.",
                                },
                                "detail": "Invalid access token cookie for CSRF session binding.",
                            },
                        )

        return await call_next(request)
