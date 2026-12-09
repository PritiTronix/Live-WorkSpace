from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import Response
from backend.app.core.config import settings


def _is_https_request(request: Request) -> bool:
    if request.url.scheme == "https":
        return True
    peer_ip = request.client.host if (request.client and request.client.host) else None
    if peer_ip and peer_ip in (settings.TRUSTED_PROXY_IPS or []):
        forwarded_proto = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
        return forwarded_proto == "https"
    return False


class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    """Production-grade security headers middleware.

    Enforces HSTS on production HTTPS deployments, clickjacking prevention,
    MIME-sniffing prevention, and cross-site scripting filters according to OWASP standards.
    """

    async def dispatch(self, request: Request, call_next):
        response: Response = await call_next(request)

        # OWASP Recommended Security Headers
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["X-XSS-Protection"] = "1; mode=block"
        if settings.is_production and _is_https_request(request):
            response.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains; preload"
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=(), payment=()"

        return response
