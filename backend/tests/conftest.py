"""
Global pytest safety guard for backend/tests:
Ensures `.env` Brevo credentials are cleared by default in automated tests so
no existing test ever dispatches real outbound emails or leaks credentials.
Tests that exercise Brevo delivery explicitly configure monkeypatched settings
and inject an `httpx.MockTransport` into `email_service`.
"""
import pytest

from backend.app.core.config import settings
from backend.app.services.email_service import email_service
from backend.app.services.google_oauth import google_oauth_service


@pytest.fixture(autouse=True)
def _isolate_brevo_in_tests(monkeypatch):
    monkeypatch.setattr(settings, "BREVO_API_KEY", None)
    monkeypatch.setattr(settings, "BREVO_SENDER_EMAIL", None)
    monkeypatch.setattr(settings, "BREVO_SENDER_NAME", "Live Workspace")
    monkeypatch.setattr(settings, "GOOGLE_CLIENT_ID", None)
    monkeypatch.setattr(settings, "GOOGLE_CLIENT_SECRET", None)
    monkeypatch.setattr(settings, "GOOGLE_REDIRECT_URI", None)
    monkeypatch.setattr(settings, "FRONTEND_BASE_URL", "http://localhost:5173")
    email_service.set_transport(None)
    google_oauth_service.set_transport(None)
    yield
    email_service.set_transport(None)
    google_oauth_service.set_transport(None)
