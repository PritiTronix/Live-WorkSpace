"""Helpers for reading/writing per-user profile bio and appearance preferences in User.notification_preferences."""
from __future__ import annotations

import json
from typing import Any, Dict, Optional

ALLOWED_THEMES = ("light", "dark", "system")
ALLOWED_SIDEBAR_MODES = ("expanded", "collapsed")
ALLOWED_DENSITIES = ("comfortable", "compact")

DEFAULT_APPEARANCE: Dict[str, Any] = {
    "theme": "light",
    "sidebar_mode": "expanded",
    "density": "comfortable",
    "high_contrast": False,
    "compact_tables": False,
}


def parse_user_prefs(user: Any) -> Dict[str, Any]:
    """Safely parse User.notification_preferences as a dict without raising."""
    raw = getattr(user, "notification_preferences", None)
    if not raw:
        return {}
    if isinstance(raw, dict):
        return dict(raw)
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
            return dict(parsed) if isinstance(parsed, dict) else {}
        except Exception:
            return {}
    return {}


def extract_user_bio(user: Any) -> Optional[str]:
    """Return persisted user bio stored inside notification_preferences JSON, if present."""
    prefs = parse_user_prefs(user)
    bio = prefs.get("bio")
    if isinstance(bio, str):
        cleaned = bio.strip()
        return cleaned if cleaned else None
    return None


def merge_user_bio(user: Any, bio: Optional[str]) -> str:
    """Merge updated bio into User.notification_preferences JSON while preserving all other keys."""
    prefs = parse_user_prefs(user)
    if bio is None or not str(bio).strip():
        prefs.pop("bio", None)
    else:
        prefs["bio"] = str(bio).strip()
    serialized = json.dumps(prefs)
    user.notification_preferences = serialized
    return serialized


def normalize_appearance_dict(raw: Optional[Dict[str, Any]], include_defaults: bool = True) -> Dict[str, Any]:
    """Sanitize and normalize appearance fields to allowed values only."""
    result: Dict[str, Any] = dict(DEFAULT_APPEARANCE) if include_defaults else {}
    if not isinstance(raw, dict):
        return result

    theme = raw.get("theme")
    if isinstance(theme, str) and theme.strip().lower() in ALLOWED_THEMES:
        result["theme"] = theme.strip().lower()

    sidebar_mode = raw.get("sidebar_mode")
    if isinstance(sidebar_mode, str) and sidebar_mode.strip().lower() in ALLOWED_SIDEBAR_MODES:
        result["sidebar_mode"] = sidebar_mode.strip().lower()

    density = raw.get("density")
    if isinstance(density, str) and density.strip().lower() in ALLOWED_DENSITIES:
        result["density"] = density.strip().lower()

    if isinstance(raw.get("high_contrast"), bool):
        result["high_contrast"] = raw["high_contrast"]

    if isinstance(raw.get("compact_tables"), bool):
        result["compact_tables"] = raw["compact_tables"]

    return result


def extract_user_appearance(user: Any) -> Optional[Dict[str, Any]]:
    """Return normalized personal appearance preferences if explicitly saved by this user, else None."""
    prefs = parse_user_prefs(user)
    raw = prefs.get("appearance")
    if not isinstance(raw, dict) or not raw:
        return None
    return normalize_appearance_dict(raw, include_defaults=True)


def merge_user_appearance(user: Any, patch: Dict[str, Any]) -> Dict[str, Any]:
    """Merge partial appearance updates into User.notification_preferences['appearance'] without affecting other keys."""
    prefs = parse_user_prefs(user)
    existing_raw = prefs.get("appearance")
    current = normalize_appearance_dict(existing_raw if isinstance(existing_raw, dict) else {}, include_defaults=True)
    sanitized_patch = normalize_appearance_dict(patch, include_defaults=False)
    current.update(sanitized_patch)
    prefs["appearance"] = current
    user.notification_preferences = json.dumps(prefs)
    return current


def resolve_effective_appearance(user: Any, workspace_appearance_config: Optional[str] = None) -> Dict[str, Any]:
    """
    Resolve a user's effective appearance preferences:
    1. Personal user preference (if saved)
    2. Workspace default appearance_config (if set)
    3. System default (light + expanded sidebar)
    """
    personal = extract_user_appearance(user)
    if personal is not None:
        return {**personal, "source": "personal"}

    if workspace_appearance_config:
        try:
            ws_raw = json.loads(workspace_appearance_config) if isinstance(workspace_appearance_config, str) else workspace_appearance_config
            if isinstance(ws_raw, dict) and ws_raw:
                return {**normalize_appearance_dict(ws_raw, include_defaults=True), "source": "workspace_default"}
        except Exception:
            pass

    return {**DEFAULT_APPEARANCE, "source": "default"}
