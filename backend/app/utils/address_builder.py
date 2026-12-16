import hmac
import hashlib
import re
from datetime import datetime, timezone
from typing import Optional
from urllib.parse import parse_qs, urlsplit

from backend.app.core.config import settings

_SIGNED_AVATAR_RE = re.compile(r"/users/([^/]+)/avatar(?:\?|$)")


def build_public_url(path: Optional[str], base_url: Optional[str] = None) -> Optional[str]:
    """
    Builds an absolute URL when PUBLIC_API_BASE_URL (or base_url override) is set.
    When empty or unset, returns relative path unchanged so local development works.
    Already absolute addresses (http://, https://) are returned unchanged.
    Never logs secret keys or signatures.
    """
    if not path or not isinstance(path, str):
        return path

    trimmed = path.strip()
    if not trimmed:
        return path

    # If already absolute, return unchanged
    if trimmed.startswith("http://") or trimmed.startswith("https://"):
        return trimmed

    base = base_url if base_url is not None else settings.PUBLIC_API_BASE_URL
    if not base or not isinstance(base, str):
        return trimmed

    clean_base = base.strip().rstrip("/")
    if not clean_base:
        return trimmed

    clean_path = trimmed if trimmed.startswith("/") else f"/{trimmed}"

    # Handle scenario where base URL includes API_V1_PREFIX (e.g. https://api.domain.com/api/v1)
    # and path also starts with API_V1_PREFIX (e.g. /api/v1/users/...)
    api_prefix = (settings.API_V1_PREFIX or "/api/v1").rstrip("/")
    if clean_base.endswith(api_prefix) and clean_path.startswith(f"{api_prefix}/"):
        clean_path = clean_path[len(api_prefix):]

    return f"{clean_base}{clean_path}"


def generate_avatar_signed_url(
    user_id: str,
    base_url: Optional[str] = None,
    ttl_seconds: int = 86400,
) -> str:
    """
    Generate expiring HMAC-signed avatar URL for user_id.
    Binds user_id and expiration timestamp into the HMAC signature.
    Returns absolute URL when PUBLIC_API_BASE_URL is configured, else relative URL.
    Never logs signatures or secret keys.
    """
    now_ts = int(datetime.now(timezone.utc).timestamp())
    exp = now_ts + max(60, int(ttl_seconds))
    sig = hmac.new(
        settings.SECRET_KEY.encode(),
        f"avatar:{user_id}:{exp}".encode(),
        hashlib.sha256,
    ).hexdigest()[:16]
    rel_path = f"{settings.API_V1_PREFIX}/users/{user_id}/avatar?sig={sig}&exp={exp}&v={now_ts}"
    return build_public_url(rel_path, base_url=base_url)


def verify_avatar_signature(user_id: str, sig: str, exp: Optional[int] = None) -> bool:
    """
    Verify HMAC signature and expiration timestamp for avatar URL access.
    Never logs signatures or secret keys.
    """
    if not sig or exp is None:
        return False
    now_ts = int(datetime.now(timezone.utc).timestamp())
    if int(exp) < now_ts:
        return False
    expected_sig = hmac.new(
        settings.SECRET_KEY.encode(),
        f"avatar:{user_id}:{int(exp)}".encode(),
        hashlib.sha256,
    ).hexdigest()[:16]
    return hmac.compare_digest(sig, expected_sig)


def refresh_avatar_url(avatar_url: Optional[str], base_url: Optional[str] = None) -> Optional[str]:
    """
    Refresh expiring HMAC signature on stored internal signed avatar URLs on read
    only when missing/expired/near-expiry (< 3600s remaining), preserving existing
    valid URLs (including upload version `v=`) so browser HTTP caches remain effective.
    """
    if not avatar_url or not isinstance(avatar_url, str):
        return avatar_url
    trimmed = avatar_url.strip()
    if not trimmed:
        return avatar_url
    if "sig=" in trimmed:
        match = _SIGNED_AVATAR_RE.search(trimmed)
        if match:
            user_id = match.group(1)
            parsed = urlsplit(trimmed)
            qs = parse_qs(parsed.query)
            sig = (qs.get("sig") or [None])[0]
            exp_raw = (qs.get("exp") or [None])[0]
            v_param = (qs.get("v") or [None])[0]
            if sig and exp_raw:
                try:
                    exp_int = int(exp_raw)
                except ValueError:
                    exp_int = 0
                now_ts = int(datetime.now(timezone.utc).timestamp())
                if (exp_int - now_ts) >= 3600 and verify_avatar_signature(user_id, sig, exp=exp_int):
                    v_suffix = f"&v={v_param}" if v_param else ""
                    rel_path = f"{settings.API_V1_PREFIX}/users/{user_id}/avatar?sig={sig}&exp={exp_int}{v_suffix}"
                    return build_public_url(rel_path, base_url=base_url)
            return generate_avatar_signed_url(user_id, base_url=base_url)
    return build_public_url(trimmed, base_url=base_url)


def generate_org_logo_signed_url(
    org_id: str,
    base_url: Optional[str] = None,
    ttl_seconds: int = 86400,
) -> str:
    """
    Generate expiring HMAC-signed logo URL for organization_id.
    Binds org_id and expiration timestamp into the HMAC signature.
    """
    now_ts = int(datetime.now(timezone.utc).timestamp())
    exp = now_ts + max(60, int(ttl_seconds))
    sig = hmac.new(
        settings.SECRET_KEY.encode(),
        f"org_logo:{org_id}:{exp}".encode(),
        hashlib.sha256,
    ).hexdigest()[:16]
    rel_path = f"{settings.API_V1_PREFIX}/settings/workspace/logo/{org_id}?sig={sig}&exp={exp}&v={now_ts}"
    return build_public_url(rel_path, base_url=base_url)


def verify_org_logo_signature(org_id: str, sig: str, exp: Optional[int] = None) -> bool:
    """Verify HMAC signature and expiration timestamp for organization logo access."""
    if not sig or exp is None:
        return False
    now_ts = int(datetime.now(timezone.utc).timestamp())
    if int(exp) < now_ts:
        return False
    expected_sig = hmac.new(
        settings.SECRET_KEY.encode(),
        f"org_logo:{org_id}:{int(exp)}".encode(),
        hashlib.sha256,
    ).hexdigest()[:16]
    return hmac.compare_digest(sig, expected_sig)


def build_file_download_url(file_id: str, base_url: Optional[str] = None) -> str:
    """
    Build file download URL. Returns absolute URL if PUBLIC_API_BASE_URL is set,
    otherwise relative.
    """
    rel_path = f"{settings.API_V1_PREFIX}/files/{file_id}/download"
    return build_public_url(rel_path, base_url=base_url)


def build_ticket_attachment_url(ticket_id: str, attachment_id: str, base_url: Optional[str] = None) -> str:
    """
    Build ticket attachment download URL. Returns absolute URL if PUBLIC_API_BASE_URL is set,
    otherwise relative.
    """
    rel_path = f"{settings.API_V1_PREFIX}/tickets/{ticket_id}/attachments/{attachment_id}/download"
    return build_public_url(rel_path, base_url=base_url)
