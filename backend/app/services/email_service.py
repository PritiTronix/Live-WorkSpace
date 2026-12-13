"""
Centralized Asynchronous Brevo Transactional Email Service.

Uses the official Brevo Transactional Email API v3 (`POST /v3/smtp/email`) over
`httpx.AsyncClient` with bounded timeouts, safe error classification, controlled
pre-acceptance retries, and strict credential/token logging hygiene.

Important delivery semantics:
- `accepted=True` (`delivery_state="accepted_by_provider"`) means Brevo's API
  accepted the message for asynchronous dispatch (returning a `messageId`).
  It does NOT guarantee final inbox delivery.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
import logging
from typing import Any, Dict, List, Optional, Sequence

import httpx

from backend.app.core.config import settings
from backend.app.utils.email_validation import validate_and_normalize_email

logger = logging.getLogger("api.email")

_PLACEHOLDER_PREFIXES = (
    "<",
    "your_",
    "your-",
    "replace_",
    "placeholder",
    "changeme",
    "xkeysib-example",
    "dummy",
    "test-placeholder",
)


@dataclass(frozen=True)
class BrevoConfigStatus:
    configured: bool
    valid: bool
    error_code: Optional[str] = None
    reason: Optional[str] = None


@dataclass(frozen=True)
class EmailSendResult:
    accepted: bool
    delivery_state: str
    provider_message_id: Optional[str] = None
    status_code: Optional[int] = None
    error_code: Optional[str] = None
    error_message: Optional[str] = None
    retryable: bool = False


def mask_email_for_log(email: Optional[str]) -> str:
    """Return a privacy-safe masked email for operational logs (e.g. 'u***@domain.com')."""
    if not email or "@" not in email:
        return "<invalid>"
    local, domain = email.strip().rsplit("@", 1)
    prefix = local[:1] if local else "*"
    return f"{prefix}***@{domain.lower()}"


def _is_placeholder_secret(value: str) -> bool:
    lowered = value.strip().lower()
    if not lowered or len(lowered) < 10:
        return True
    return any(lowered.startswith(p) or p in lowered and lowered.startswith("<") for p in _PLACEHOLDER_PREFIXES)


def validate_brevo_config() -> BrevoConfigStatus:
    """
    Validate Brevo configuration from application settings without exposing credentials.
    """
    api_key = (settings.BREVO_API_KEY or "").strip()
    sender_email = (settings.BREVO_SENDER_EMAIL or "").strip()
    sender_name = (settings.BREVO_SENDER_NAME or "").strip()

    if not api_key and not sender_email:
        return BrevoConfigStatus(
            configured=False,
            valid=False,
            error_code="email_delivery_unavailable",
            reason="Outbound email delivery is not configured in this environment.",
        )

    if not api_key:
        return BrevoConfigStatus(
            configured=False,
            valid=False,
            error_code="email_configuration_invalid",
            reason="Brevo API key is missing.",
        )

    if _is_placeholder_secret(api_key):
        return BrevoConfigStatus(
            configured=True,
            valid=False,
            error_code="email_configuration_invalid",
            reason="Brevo API key appears invalid or is set to a placeholder value.",
        )

    if not sender_email:
        return BrevoConfigStatus(
            configured=False,
            valid=False,
            error_code="email_configuration_invalid",
            reason="Brevo sender email is missing.",
        )

    try:
        validate_and_normalize_email(sender_email)
    except ValueError:
        return BrevoConfigStatus(
            configured=True,
            valid=False,
            error_code="email_configuration_invalid",
            reason="Brevo sender email has invalid syntax.",
        )

    if not sender_name:
        return BrevoConfigStatus(
            configured=True,
            valid=False,
            error_code="email_configuration_invalid",
            reason="Brevo sender name is missing.",
        )

    return BrevoConfigStatus(configured=True, valid=True)


def _classify_brevo_http_error(status_code: int, body_data: Any) -> EmailSendResult:
    """Map Brevo HTTP error responses to safe internal delivery states."""
    brevo_code = ""
    brevo_msg = ""
    if isinstance(body_data, dict):
        brevo_code = str(body_data.get("code") or "").strip().lower()
        brevo_msg = str(body_data.get("message") or "").strip()
    msg_lower = brevo_msg.lower()

    if status_code == 401:
        return EmailSendResult(
            accepted=False,
            delivery_state="invalid_credentials",
            status_code=status_code,
            error_code="email_provider_auth_failed",
            error_message="Email provider rejected API authentication credentials.",
            retryable=False,
        )

    if status_code == 403 or (
        status_code == 400
        and ("sender" in msg_lower or "not valid" in msg_lower or "unauthorized" in brevo_code)
    ):
        if "sender" in msg_lower or "domain" in msg_lower or "not valid" in msg_lower:
            return EmailSendResult(
                accepted=False,
                delivery_state="unauthorized_sender",
                status_code=status_code,
                error_code="email_sender_unauthorized",
                error_message="Configured Brevo sender email is not authorized or verified.",
                retryable=False,
            )
        return EmailSendResult(
            accepted=False,
            delivery_state="invalid_credentials" if status_code == 403 else "rejected",
            status_code=status_code,
            error_code="email_provider_rejected",
            error_message="Email provider rejected the request.",
            retryable=False,
        )

    if status_code == 429:
        return EmailSendResult(
            accepted=False,
            delivery_state="rate_limited",
            status_code=status_code,
            error_code="email_rate_limited",
            error_message="Email provider rate limit exceeded. Please try again shortly.",
            retryable=True,
        )

    if status_code in (400, 404, 422):
        return EmailSendResult(
            accepted=False,
            delivery_state="rejected",
            status_code=status_code,
            error_code="email_request_rejected",
            error_message="Email provider rejected the message parameters.",
            retryable=False,
        )

    if status_code >= 500:
        return EmailSendResult(
            accepted=False,
            delivery_state="provider_unavailable",
            status_code=status_code,
            error_code="email_provider_unavailable",
            error_message="Email provider is temporarily unavailable.",
            retryable=True,
        )

    return EmailSendResult(
        accepted=False,
        delivery_state="rejected",
        status_code=status_code,
        error_code="email_delivery_failed",
        error_message="Email delivery failed with an unexpected provider status.",
        retryable=False,
    )


class BrevoEmailService:
    """Reusable async client wrapper for Brevo transactional email delivery."""

    def __init__(self, transport: Optional[httpx.AsyncBaseTransport] = None) -> None:
        self._clients: Dict[int, httpx.AsyncClient] = {}
        self._custom_transport: Optional[httpx.AsyncBaseTransport] = transport

    def set_transport(self, transport: Optional[httpx.AsyncBaseTransport]) -> None:
        """Replace custom HTTP transport (used by isolated automated tests)."""
        self._custom_transport = transport
        # Clear cached clients so next send binds to the updated transport cleanly
        self._clients.clear()

    def _get_client(self) -> httpx.AsyncClient:
        loop = asyncio.get_running_loop()
        loop_key = id(loop)
        client = self._clients.get(loop_key)
        if client is not None and not client.is_closed:
            return client

        timeout_sec = float(getattr(settings, "BREVO_TIMEOUT_SECONDS", 10.0) or 10.0)
        bounded_timeout = httpx.Timeout(
            connect=min(5.0, timeout_sec),
            read=timeout_sec,
            write=min(5.0, timeout_sec),
            pool=min(5.0, timeout_sec),
        )
        kwargs: Dict[str, Any] = {
            "timeout": bounded_timeout,
            "follow_redirects": False,
        }
        if self._custom_transport is not None:
            kwargs["transport"] = self._custom_transport

        client = httpx.AsyncClient(**kwargs)
        self._clients[loop_key] = client
        return client

    async def close(self) -> None:
        """Close all managed AsyncClient instances cleanly during app shutdown."""
        clients = list(self._clients.values())
        self._clients.clear()
        for client in clients:
            if not client.is_closed:
                try:
                    await client.aclose()
                except Exception:
                    pass

    async def send_email(
        self,
        *,
        to_email: str,
        subject: str,
        html_content: str,
        text_content: Optional[str] = None,
        to_name: Optional[str] = None,
        tags: Optional[Sequence[str]] = None,
        reply_to_email: Optional[str] = None,
        reply_to_name: Optional[str] = None,
        event_tag: str = "transactional",
    ) -> EmailSendResult:
        """
        Send a single transactional email via Brevo API v3.

        Retries are strictly bounded and limited to safe pre-acceptance failures
        (connection errors, 502/503/504, or 429 with <= 1s Retry-After) to prevent
        duplicate email delivery. Never retries on ReadTimeout or 4xx errors.
        """
        cfg_status = validate_brevo_config()
        if not cfg_status.valid:
            logger.warning(
                "Brevo email skipped (%s): event=%s code=%s",
                "unconfigured" if not cfg_status.configured else "invalid_config",
                event_tag,
                cfg_status.error_code,
            )
            return EmailSendResult(
                accepted=False,
                delivery_state="not_configured" if not cfg_status.configured else "invalid_config",
                error_code=cfg_status.error_code,
                error_message=cfg_status.reason,
                retryable=False,
            )

        try:
            normalized_recipient = validate_and_normalize_email(to_email)
        except ValueError:
            logger.warning("Brevo email skipped due to invalid recipient syntax: event=%s", event_tag)
            return EmailSendResult(
                accepted=False,
                delivery_state="rejected",
                error_code="invalid_recipient_email",
                error_message="Recipient email address is invalid.",
                retryable=False,
            )

        sender_email = validate_and_normalize_email(str(settings.BREVO_SENDER_EMAIL))
        sender_name = (settings.BREVO_SENDER_NAME or "Live Workspace").strip()
        api_base = (settings.BREVO_API_BASE_URL or "https://api.brevo.com/v3").rstrip("/")
        endpoint = f"{api_base}/smtp/email"

        recipient_entry: Dict[str, str] = {"email": normalized_recipient}
        if to_name and to_name.strip():
            recipient_entry["name"] = to_name.strip()[:120]

        payload: Dict[str, Any] = {
            "sender": {"name": sender_name[:120], "email": sender_email},
            "to": [recipient_entry],
            "subject": subject.strip()[:255],
            "htmlContent": html_content,
        }
        if text_content and text_content.strip():
            payload["textContent"] = text_content
        if tags:
            clean_tags = [str(t).strip()[:64] for t in tags if t and str(t).strip()]
            if clean_tags:
                payload["tags"] = clean_tags[:5]
        if reply_to_email:
            try:
                rt_email = validate_and_normalize_email(reply_to_email)
                rt_obj: Dict[str, str] = {"email": rt_email}
                if reply_to_name and reply_to_name.strip():
                    rt_obj["name"] = reply_to_name.strip()[:120]
                payload["replyTo"] = rt_obj
            except ValueError:
                pass

        headers = {
            "api-key": str(settings.BREVO_API_KEY).strip(),
            "Content-Type": "application/json",
            "Accept": "application/json",
        }

        max_retries = int(getattr(settings, "BREVO_MAX_RETRIES", 1) or 0)
        client = self._get_client()
        masked_to = mask_email_for_log(normalized_recipient)

        last_result: Optional[EmailSendResult] = None
        for attempt in range(max_retries + 1):
            try:
                response = await client.post(endpoint, json=payload, headers=headers)
            except (httpx.ConnectTimeout, httpx.ConnectError) as exc:
                logger.warning(
                    "Brevo connect failure (attempt %d/%d): event=%s to=%s err=%s",
                    attempt + 1,
                    max_retries + 1,
                    event_tag,
                    masked_to,
                    type(exc).__name__,
                )
                last_result = EmailSendResult(
                    accepted=False,
                    delivery_state="network_error",
                    error_code="email_network_error",
                    error_message="Unable to reach email provider.",
                    retryable=True,
                )
                if attempt < max_retries:
                    await asyncio.sleep(0.25 * (attempt + 1))
                    continue
                return last_result
            except httpx.TimeoutException as exc:
                # Never retry ReadTimeout/WriteTimeout after transmit to prevent duplicate delivery
                logger.warning(
                    "Brevo request timed out without retry: event=%s to=%s err=%s",
                    event_tag,
                    masked_to,
                    type(exc).__name__,
                )
                return EmailSendResult(
                    accepted=False,
                    delivery_state="timeout",
                    error_code="email_provider_timeout",
                    error_message="Email provider request timed out.",
                    retryable=False,
                )
            except httpx.RequestError as exc:
                logger.warning(
                    "Brevo transport error: event=%s to=%s err=%s",
                    event_tag,
                    masked_to,
                    type(exc).__name__,
                )
                return EmailSendResult(
                    accepted=False,
                    delivery_state="network_error",
                    error_code="email_network_error",
                    error_message="Network error while communicating with email provider.",
                    retryable=False,
                )

            if 200 <= response.status_code < 300:
                msg_id = None
                try:
                    data = response.json()
                    if isinstance(data, dict) and data.get("messageId"):
                        msg_id = str(data["messageId"])
                except Exception:
                    msg_id = None
                logger.info(
                    "Brevo accepted email: event=%s to=%s status=%d message_id=%s",
                    event_tag,
                    masked_to,
                    response.status_code,
                    msg_id or "none",
                )
                return EmailSendResult(
                    accepted=True,
                    delivery_state="accepted_by_provider",
                    provider_message_id=msg_id,
                    status_code=response.status_code,
                    retryable=False,
                )

            body_data: Any = None
            try:
                body_data = response.json()
            except Exception:
                body_data = None

            classified = _classify_brevo_http_error(response.status_code, body_data)
            logger.warning(
                "Brevo rejected/failed email (attempt %d/%d): event=%s to=%s status=%d state=%s code=%s",
                attempt + 1,
                max_retries + 1,
                event_tag,
                masked_to,
                response.status_code,
                classified.delivery_state,
                classified.error_code,
            )

            if response.status_code in (502, 503, 504) and attempt < max_retries:
                await asyncio.sleep(0.25 * (attempt + 1))
                last_result = classified
                continue

            if response.status_code == 429 and attempt < max_retries:
                retry_after_raw = response.headers.get("Retry-After")
                try:
                    retry_sec = float(retry_after_raw) if retry_after_raw else 0.0
                except ValueError:
                    retry_sec = 0.0
                if 0 < retry_sec <= 1.0:
                    await asyncio.sleep(retry_sec)
                    last_result = classified
                    continue

            return classified

        return last_result or EmailSendResult(
            accepted=False,
            delivery_state="provider_unavailable",
            error_code="email_provider_unavailable",
            error_message="Email provider unavailable.",
            retryable=False,
        )


email_service = BrevoEmailService()
