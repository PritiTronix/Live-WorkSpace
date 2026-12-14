import asyncio
import hashlib
import ipaddress
import time
from collections import OrderedDict
from typing import Dict, List, Optional, Tuple
from fastapi import HTTPException, status
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse
from backend.app.core.config import settings


def _is_trusted_proxy(peer_ip: Optional[str]) -> bool:
    """Return True only when the immediate TCP peer IP is explicitly configured as trusted."""
    if not peer_ip:
        return False
    trusted_entries = getattr(settings, "TRUSTED_PROXY_IPS", None) or []
    if not trusted_entries:
        return False
    try:
        peer_addr = ipaddress.ip_address(peer_ip.strip())
    except ValueError:
        return peer_ip.strip() in trusted_entries

    for entry in trusted_entries:
        clean = (entry or "").strip()
        if not clean:
            continue
        try:
            if "/" in clean:
                if peer_addr in ipaddress.ip_network(clean, strict=False):
                    return True
            elif peer_addr == ipaddress.ip_address(clean):
                return True
        except ValueError:
            if peer_ip.strip() == clean:
                return True
    return False


def get_trusted_client_ip(request: Request) -> str:
    """
    Resolve client IP safely.
    Uses the actual connection peer address unless the immediate peer is an explicitly
    configured trusted proxy, preventing spoofed X-Forwarded-For / X-Real-IP / CF-Connecting-IP bypasses.
    """
    peer_ip = request.client.host if (request.client and request.client.host) else None
    if _is_trusted_proxy(peer_ip):
        cf_ip = request.headers.get("cf-connecting-ip")
        if cf_ip and cf_ip.strip():
            return cf_ip.strip()

        real_ip = request.headers.get("x-real-ip")
        if real_ip and real_ip.strip():
            return real_ip.strip()

        xff = request.headers.get("x-forwarded-for")
        if xff:
            client_ip = xff.split(",")[0].strip()
            if client_ip:
                return client_ip

    return peer_ip or "unknown"


class BoundedSlidingWindowStore:
    """
    Bounded in-memory sliding-window store keyed strictly by hashed identifiers.
    Never retains raw passwords, tokens, or unhashed email PII, and bounds bucket count.
    """

    def __init__(self, max_buckets: int = 10000):
        self.max_buckets = max(100, int(max_buckets))
        self.history: "OrderedDict[str, List[float]]" = OrderedDict()
        self._lock = asyncio.Lock()
        self._op_counter = 0

    def _evict_if_needed(self, cutoff: float) -> None:
        self._op_counter += 1
        if self._op_counter % 200 == 0 or len(self.history) >= self.max_buckets:
            stale_keys = [
                k for k, timestamps in self.history.items()
                if not timestamps or timestamps[-1] <= cutoff
            ]
            for k in stale_keys:
                del self.history[k]

        while len(self.history) >= self.max_buckets:
            self.history.popitem(last=False)

    async def check_and_record(
        self,
        bucket_key: str,
        *,
        limit: int,
        window_seconds: int,
        record: bool = True,
    ) -> Tuple[bool, int]:
        """
        Check sliding window for `bucket_key`.
        Returns (allowed, retry_after_seconds).
        """
        now = time.time()
        cutoff = now - window_seconds

        async with self._lock:
            self._evict_if_needed(cutoff)
            active = [t for t in self.history.get(bucket_key, []) if t > cutoff]
            if active:
                self.history[bucket_key] = active
                self.history.move_to_end(bucket_key)
            elif bucket_key in self.history:
                del self.history[bucket_key]

            if len(active) >= limit:
                oldest_ts = active[0]
                retry_after = max(1, int(window_seconds - (now - oldest_ts)))
                return False, retry_after

            if record:
                active.append(now)
                self.history[bucket_key] = active
                self.history.move_to_end(bucket_key)

            return True, 0

    async def clear_key(self, bucket_key: str) -> None:
        async with self._lock:
            self.history.pop(bucket_key, None)


class RateLimitMiddleware(BaseHTTPMiddleware):
    """
    Process-local sliding-window rate limiter for authentication and intake paths.

    Features:
    - Trusted-proxy-aware IP resolution (ignores spoofed headers from untrusted peers).
    - Bounded bucket storage preventing unbounded memory growth.
    - Coverage across login, registration, password reset, token refresh, verification,
      organization switching, and support intake.
    - DEBUG does not disable rate limiting.
    """

    def __init__(
        self,
        app,
        max_requests: int = 60,
        window_seconds: int = 60,
        auth_max_requests: int = 20,
        max_buckets: int = 10000,
        bypass_in_testing: bool = True,
    ):
        super().__init__(app)
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self.auth_max_requests = auth_max_requests
        self.bypass_in_testing = bypass_in_testing
        self.store = BoundedSlidingWindowStore(max_buckets=max_buckets)

        api_prefix = (getattr(settings, "API_V1_PREFIX", "/api/v1") or "/api/v1").rstrip("/")
        self.auth_paths = (
            f"{api_prefix}/auth/login",
            f"{api_prefix}/auth/register",
            f"{api_prefix}/auth/forgot-password",
            f"{api_prefix}/auth/reset-password",
            f"{api_prefix}/auth/refresh-token",
            f"{api_prefix}/auth/verify-email",
            f"{api_prefix}/auth/resend-verification",
            f"{api_prefix}/auth/request-verification",
            f"{api_prefix}/auth/switch-organization",
        )
        self.monitored_paths = self.auth_paths + (
            f"{api_prefix}/support/requests",
        )

    def _get_client_key(self, request: Request) -> str:
        """
        Derive an isolated rate-limiting key using hashed Bearer token (when present on
        authenticated endpoints like switch-organization) or trusted client IP hash.
        """
        auth_header = request.headers.get("authorization", "")
        if auth_header.startswith("Bearer "):
            raw_token = auth_header[7:].strip()
            if raw_token and raw_token not in ("null", "undefined"):
                token_hash = hashlib.sha256(raw_token.encode("utf-8")).hexdigest()[:16]
                return f"user:{token_hash}"

        client_ip = get_trusted_client_ip(request)
        ip_hash = hashlib.sha256(client_ip.encode("utf-8")).hexdigest()[:24]
        return f"ip:{ip_hash}"

    async def dispatch(self, request: Request, call_next):
        path = request.url.path

        # Only bypass in explicit testing mode when configured; DEBUG never disables rate limits.
        if self.bypass_in_testing and getattr(settings, "is_testing", False):
            return await call_next(request)

        is_auth_path = any(path.startswith(ap) for ap in self.auth_paths)
        is_monitored = is_auth_path or any(path.startswith(mp) for mp in self.monitored_paths)

        if is_monitored:
            client_key = self._get_client_key(request)
            bucket_scope = path if is_auth_path else "general"
            bucket_key = f"{bucket_scope}:{client_key}"
            limit = min(self.max_requests, self.auth_max_requests) if is_auth_path else self.max_requests

            allowed, retry_after = await self.store.check_and_record(
                bucket_key,
                limit=limit,
                window_seconds=self.window_seconds,
                record=True,
            )
            if not allowed:
                return JSONResponse(
                    status_code=429,
                    content={
                        "detail": "Too many requests. Please slow down and try again later.",
                        "retry_after_seconds": retry_after,
                    },
                    headers={"Retry-After": str(retry_after)},
                )

        return await call_next(request)


class LoginAttemptThrottle:
    """
    Bounded per-(trusted IP, normalized account identifier) login failure throttle.
    Stores only SHA-256 digests so no raw passwords, tokens, or emails are retained in memory.
    Uses temporary sliding-window cooldowns (never permanent account lockout).
    """

    def __init__(self, max_attempts: int = 8, window_seconds: int = 60, max_buckets: int = 10000):
        self.max_attempts = max_attempts
        self.window_seconds = window_seconds
        self.store = BoundedSlidingWindowStore(max_buckets=max_buckets)

    @staticmethod
    def _build_key(client_ip: str, normalized_email: str) -> str:
        digest = hashlib.sha256(f"{client_ip}:{normalized_email}".encode("utf-8")).hexdigest()[:32]
        return f"login_acct:{digest}"

    async def ensure_allowed(self, request: Request, normalized_email: str) -> None:
        client_ip = get_trusted_client_ip(request)
        key = self._build_key(client_ip, normalized_email)
        allowed, retry_after = await self.store.check_and_record(
            key,
            limit=self.max_attempts,
            window_seconds=self.window_seconds,
            record=False,
        )
        if not allowed:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail={
                    "code": "rate_limited",
                    "message": "Too many failed login attempts. Please wait before trying again.",
                    "retry_after_seconds": retry_after,
                },
                headers={"Retry-After": str(retry_after)},
            )

    async def record_failure(self, request: Request, normalized_email: str) -> None:
        client_ip = get_trusted_client_ip(request)
        key = self._build_key(client_ip, normalized_email)
        await self.store.check_and_record(
            key,
            limit=self.max_attempts,
            window_seconds=self.window_seconds,
            record=True,
        )

    async def clear_failures(self, request: Request, normalized_email: str) -> None:
        client_ip = get_trusted_client_ip(request)
        key = self._build_key(client_ip, normalized_email)
        await self.store.clear_key(key)


login_attempt_throttle = LoginAttemptThrottle()
