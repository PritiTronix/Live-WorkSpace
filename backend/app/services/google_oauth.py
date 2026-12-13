"""
Google OAuth 2.0 / OpenID Connect Service

Handles:
- Configuration validation without credential exposure
- PKCE (S256) challenge/verifier generation and high-entropy state/nonce helpers
- Backend-only authorization code exchange via httpx
- Cryptographic Google ID token signature (RS256 via JWKS), issuer, audience, expiry,
  nonce, and verified-email validation
- Injectable httpx transport for deterministic offline/mocked testing
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import logging
import secrets
import time
from dataclasses import dataclass
from typing import Any, Dict, Optional
from urllib.parse import urlencode

import httpx
from jose import JWTError, jwk, jwt

from backend.app.core.config import settings
from backend.app.utils.email_validation import validate_and_normalize_email

logger = logging.getLogger("api.google_oauth")

GOOGLE_ISSUERS = ("https://accounts.google.com", "accounts.google.com")


@dataclass(frozen=True)
class GoogleOAuthConfigStatus:
    enabled: bool
    error_code: Optional[str] = None
    redirect_uri: Optional[str] = None
    frontend_base_url: Optional[str] = None


@dataclass(frozen=True)
class VerifiedGoogleIdentity:
    sub: str
    email: str
    full_name: str
    avatar_url: Optional[str] = None


class GoogleOAuthError(Exception):
    def __init__(self, code: str, message: str, status_code: int = 400):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


def validate_google_oauth_config() -> GoogleOAuthConfigStatus:
    """Inspect Google OAuth settings safely without returning or logging secrets."""
    client_id = (settings.GOOGLE_CLIENT_ID or "").strip()
    client_secret = (settings.GOOGLE_CLIENT_SECRET or "").strip()
    if not client_id or not client_secret:
        return GoogleOAuthConfigStatus(
            enabled=False,
            error_code="google_oauth_unconfigured",
        )

    redirect_uri = settings.resolve_google_redirect_uri()
    if not redirect_uri:
        return GoogleOAuthConfigStatus(
            enabled=False,
            error_code="google_redirect_uri_unconfigured",
        )

    frontend_base = settings.resolve_frontend_base_url()
    if not frontend_base:
        return GoogleOAuthConfigStatus(
            enabled=False,
            error_code="frontend_url_unconfigured",
        )

    return GoogleOAuthConfigStatus(
        enabled=True,
        redirect_uri=redirect_uri,
        frontend_base_url=frontend_base,
    )


def generate_pkce_pair() -> tuple[str, str]:
    """Generate RFC 7636 PKCE (code_verifier, S256 code_challenge)."""
    code_verifier = secrets.token_urlsafe(64)
    digest = hashlib.sha256(code_verifier.encode("ascii")).digest()
    code_challenge = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    return code_verifier, code_challenge


def build_google_authorization_url(
    *,
    state: str,
    nonce: str,
    code_challenge: str,
    redirect_uri: str,
    client_id: Optional[str] = None,
) -> str:
    params = {
        "client_id": (client_id or settings.GOOGLE_CLIENT_ID or "").strip(),
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": "openid email profile",
        "state": state,
        "nonce": nonce,
        "code_challenge": code_challenge,
        "code_challenge_method": "S256",
        "prompt": "select_account",
    }
    return f"{settings.GOOGLE_AUTH_URL}?{urlencode(params)}"


def sanitize_post_auth_redirect(raw_redirect: Optional[str]) -> Optional[str]:
    """
    Accept strictly same-site relative paths starting with '/' (never '//' or absolute URLs).
    Preserves invitation acceptance & intended workspace routes without open redirects.
    """
    if not raw_redirect or not isinstance(raw_redirect, str):
        return None
    cleaned = raw_redirect.strip()
    if not cleaned.startswith("/"):
        return None
    if cleaned.startswith("//") or cleaned.startswith("/\\"):
        return None
    if "\r" in cleaned or "\n" in cleaned or "\x00" in cleaned:
        return None
    lower = cleaned.lower()
    if lower.startswith("/auth/google/callback"):
        return None
    return cleaned[:500]


def _sanitize_google_avatar_url(raw_url: Any) -> Optional[str]:
    if not raw_url or not isinstance(raw_url, str):
        return None
    cleaned = raw_url.strip()
    if cleaned.startswith("https://") and len(cleaned) <= 500:
        return cleaned
    return None


def _extract_max_age(cache_control: Optional[str], default_ttl: int = 300) -> int:
    if not cache_control:
        return default_ttl
    for part in cache_control.split(","):
        item = part.strip().lower()
        if item.startswith("max-age="):
            try:
                val = int(item.split("=", 1)[1])
                return max(30, min(val, 86400))
            except ValueError:
                return default_ttl
    return default_ttl


class GoogleOAuthService:
    """Asynchronous Google OAuth 2.0 / OIDC code-exchange & ID-token verification service."""

    def __init__(self) -> None:
        self._transport: Optional[httpx.AsyncBaseTransport] = None
        self._jwks_cache: Optional[Dict[str, Dict[str, Any]]] = None
        self._jwks_expires_at: float = 0.0

    def set_transport(self, transport: Optional[httpx.AsyncBaseTransport]) -> None:
        """Inject custom httpx transport (e.g. MockTransport in isolated tests) and reset JWKS cache."""
        self._transport = transport
        self._jwks_cache = None
        self._jwks_expires_at = 0.0

    def _build_client(self) -> httpx.AsyncClient:
        timeout = float(getattr(settings, "GOOGLE_OAUTH_TIMEOUT_SECONDS", 10.0) or 10.0)
        return httpx.AsyncClient(
            timeout=httpx.Timeout(timeout),
            transport=self._transport,
            follow_redirects=False,
        )

    async def _fetch_jwks(self, force_refresh: bool = False) -> Dict[str, Dict[str, Any]]:
        now = time.monotonic()
        if not force_refresh and self._jwks_cache and now < self._jwks_expires_at:
            return self._jwks_cache

        try:
            async with self._build_client() as client:
                resp = await client.get(settings.GOOGLE_JWKS_URL)
        except httpx.TimeoutException as exc:
            logger.warning("Google JWKS fetch timed out")
            raise GoogleOAuthError(
                "google_provider_timeout",
                "Google authentication timed out. Please try again.",
                status_code=503,
            ) from exc
        except httpx.HTTPError as exc:
            logger.warning("Google JWKS fetch network error: err=%s", type(exc).__name__)
            raise GoogleOAuthError(
                "google_provider_unavailable",
                "Unable to reach Google authentication servers.",
                status_code=503,
            ) from exc

        if resp.status_code != 200:
            logger.warning("Google JWKS fetch returned HTTP %s", resp.status_code)
            raise GoogleOAuthError(
                "google_provider_unavailable",
                "Unable to verify Google signing keys at this moment.",
                status_code=503,
            )

        try:
            payload = resp.json()
        except Exception as exc:
            raise GoogleOAuthError(
                "google_provider_unavailable",
                "Received malformed signing keys from Google.",
                status_code=503,
            ) from exc

        keys = payload.get("keys") if isinstance(payload, dict) else None
        if not isinstance(keys, list) or not keys:
            raise GoogleOAuthError(
                "google_provider_unavailable",
                "Google signing key set is empty.",
                status_code=503,
            )

        indexed: Dict[str, Dict[str, Any]] = {}
        for item in keys:
            if isinstance(item, dict) and item.get("kid") and item.get("kty") == "RSA":
                indexed[str(item["kid"])] = item

        if not indexed:
            raise GoogleOAuthError(
                "google_provider_unavailable",
                "No valid RSA signing keys found from Google.",
                status_code=503,
            )

        ttl = _extract_max_age(resp.headers.get("cache-control"), default_ttl=300)
        self._jwks_cache = indexed
        self._jwks_expires_at = time.monotonic() + ttl
        return indexed

    async def exchange_code(
        self,
        *,
        code: str,
        code_verifier: str,
        redirect_uri: str,
    ) -> str:
        """Exchange authorization code + PKCE verifier at Google token endpoint for raw id_token."""
        cfg = validate_google_oauth_config()
        if not cfg.enabled:
            raise GoogleOAuthError(
                cfg.error_code or "google_oauth_unconfigured",
                "Google Sign-In is not configured in this environment.",
                status_code=503,
            )

        form_data = {
            "code": code,
            "client_id": (settings.GOOGLE_CLIENT_ID or "").strip(),
            "client_secret": (settings.GOOGLE_CLIENT_SECRET or "").strip(),
            "redirect_uri": redirect_uri,
            "grant_type": "authorization_code",
            "code_verifier": code_verifier,
        }

        try:
            async with self._build_client() as client:
                resp = await client.post(
                    settings.GOOGLE_TOKEN_URL,
                    data=form_data,
                    headers={"Accept": "application/json"},
                )
        except httpx.TimeoutException as exc:
            logger.warning("Google token exchange timed out")
            raise GoogleOAuthError(
                "google_provider_timeout",
                "Google authentication timed out. Please try again.",
                status_code=503,
            ) from exc
        except httpx.HTTPError as exc:
            logger.warning("Google token exchange network error: err=%s", type(exc).__name__)
            raise GoogleOAuthError(
                "google_provider_unavailable",
                "Unable to communicate with Google authentication servers.",
                status_code=503,
            ) from exc

        if resp.status_code != 200:
            error_hint = "google_token_exchange_failed"
            try:
                err_body = resp.json()
                if isinstance(err_body, dict) and err_body.get("error") == "invalid_grant":
                    error_hint = "google_code_invalid_or_expired"
            except Exception:
                pass
            logger.warning("Google token exchange rejected: status=%s code=%s", resp.status_code, error_hint)
            raise GoogleOAuthError(
                error_hint,
                "Google authorization failed or expired. Please try again.",
                status_code=400 if resp.status_code < 500 else 503,
            )

        try:
            token_payload = resp.json()
        except Exception as exc:
            raise GoogleOAuthError(
                "google_token_exchange_failed",
                "Invalid response received from Google token endpoint.",
                status_code=502,
            ) from exc

        id_token = token_payload.get("id_token") if isinstance(token_payload, dict) else None
        if not id_token or not isinstance(id_token, str):
            raise GoogleOAuthError(
                "google_id_token_missing",
                "Google response did not include an OpenID Connect ID token.",
                status_code=400,
            )
        return id_token

    async def verify_id_token(
        self,
        *,
        id_token: str,
        expected_nonce_hash: str,
    ) -> VerifiedGoogleIdentity:
        """
        Verify Google OIDC ID token signature (RS256 + JWKS), issuer, audience,
        expiration, nonce hash, and email_verified claim.
        """
        client_id = (settings.GOOGLE_CLIENT_ID or "").strip()
        if not client_id:
            raise GoogleOAuthError(
                "google_oauth_unconfigured",
                "Google Sign-In is not configured.",
                status_code=503,
            )

        try:
            header = jwt.get_unverified_header(id_token)
        except JWTError as exc:
            raise GoogleOAuthError(
                "google_id_token_invalid",
                "Malformed Google ID token header.",
                status_code=400,
            ) from exc

        if header.get("alg") != "RS256" or not header.get("kid"):
            raise GoogleOAuthError(
                "google_id_token_invalid",
                "Unsupported Google ID token algorithm or missing key ID.",
                status_code=400,
            )

        kid = str(header["kid"])
        jwks = await self._fetch_jwks(force_refresh=False)
        key_dict = jwks.get(kid)
        if not key_dict:
            jwks = await self._fetch_jwks(force_refresh=True)
            key_dict = jwks.get(kid)

        if not key_dict:
            raise GoogleOAuthError(
                "google_id_token_invalid",
                "Google signing key could not be verified.",
                status_code=400,
            )

        try:
            public_key = jwk.construct(key_dict, algorithm="RS256")
            claims = jwt.decode(
                id_token,
                public_key,
                algorithms=["RS256"],
                audience=client_id,
                options={
                    "verify_signature": True,
                    "verify_aud": True,
                    "verify_exp": True,
                    "verify_nbf": True,
                    "verify_iss": False,
                    "verify_at_hash": False,
                },
            )
        except JWTError as exc:
            logger.warning("Google ID token verification failed: err=%s", type(exc).__name__)
            raise GoogleOAuthError(
                "google_id_token_invalid",
                "Google identity token failed cryptographic verification or expired.",
                status_code=400,
            ) from exc

        issuer = claims.get("iss")
        if issuer not in GOOGLE_ISSUERS:
            raise GoogleOAuthError(
                "google_id_token_invalid",
                "Invalid Google identity token issuer.",
                status_code=400,
            )

        azp = claims.get("azp")
        if azp is not None and azp != client_id:
            raise GoogleOAuthError(
                "google_id_token_invalid",
                "Google token authorized party mismatch.",
                status_code=400,
            )

        token_nonce = claims.get("nonce")
        if not token_nonce or not isinstance(token_nonce, str):
            raise GoogleOAuthError(
                "google_nonce_invalid",
                "Google identity token missing required nonce.",
                status_code=400,
            )
        computed_nonce_hash = hashlib.sha256(token_nonce.encode("utf-8")).hexdigest()
        if not hmac.compare_digest(computed_nonce_hash, expected_nonce_hash):
            raise GoogleOAuthError(
                "google_nonce_invalid",
                "Google identity nonce verification failed.",
                status_code=400,
            )

        sub = claims.get("sub")
        if not sub or not isinstance(sub, str) or len(sub) > 255:
            raise GoogleOAuthError(
                "google_id_token_invalid",
                "Google identity missing valid subject identifier.",
                status_code=400,
            )

        if claims.get("email_verified") is not True:
            raise GoogleOAuthError(
                "google_email_unverified",
                "Your Google email address must be verified before signing in.",
                status_code=400,
            )

        raw_email = claims.get("email")
        if not raw_email or not isinstance(raw_email, str):
            raise GoogleOAuthError(
                "google_email_unverified",
                "Google account did not return an email address.",
                status_code=400,
            )

        try:
            normalized_email = validate_and_normalize_email(raw_email)
        except ValueError as exc:
            raise GoogleOAuthError(
                "google_email_invalid",
                "Google account email format is invalid.",
                status_code=400,
            ) from exc

        raw_name = claims.get("name")
        fallback_name = normalized_email.split("@")[0].replace(".", " ").title() or "Workspace User"
        full_name = (
            raw_name.strip()
            if isinstance(raw_name, str) and raw_name.strip()
            else fallback_name
        )[:255]

        return VerifiedGoogleIdentity(
            sub=sub,
            email=normalized_email,
            full_name=full_name,
            avatar_url=_sanitize_google_avatar_url(claims.get("picture")),
        )

    async def exchange_code_and_verify_id_token(
        self,
        *,
        code: str,
        code_verifier: str,
        redirect_uri: str,
        expected_nonce_hash: str,
    ) -> VerifiedGoogleIdentity:
        id_token = await self.exchange_code(
            code=code,
            code_verifier=code_verifier,
            redirect_uri=redirect_uri,
        )
        return await self.verify_id_token(
            id_token=id_token,
            expected_nonce_hash=expected_nonce_hash,
        )


google_oauth_service = GoogleOAuthService()
