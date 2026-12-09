"""
Centralized Email Validation, Normalization, and Non-Blocking Typo Suggestions.

Guarantees:
- Uses `email_validator` with `check_deliverability=False` (no live DNS lookups).
- Supports valid public providers, corporate domains, custom domains, subdomains,
  plus-addressing (`user+tag@domain.tld`), and modern TLDs without any domain allowlist.
- Trims leading/trailing whitespace before validation.
- Normalizes consistently to lowercase while preserving local-part `+tag` and dots
  to avoid account collisions.
- Provides advisory-only domain typo suggestions without mutating input or rejecting
  valid custom domains.
"""
from __future__ import annotations

from typing import Annotated, Any, Dict, Optional

from email_validator import EmailNotValidError, validate_email
from pydantic import AfterValidator, BeforeValidator, EmailStr

# Advisory typo dictionary for common public email providers only.
# Never used as an allowlist or to block custom domains.
COMMON_DOMAIN_TYPOS: Dict[str, str] = {
    "gmial.com": "gmail.com",
    "gmal.com": "gmail.com",
    "gamil.com": "gmail.com",
    "gnail.com": "gmail.com",
    "gmali.com": "gmail.com",
    "gmaill.com": "gmail.com",
    "gmai.com": "gmail.com",
    "gmaul.com": "gmail.com",
    "gimail.com": "gmail.com",
    "gmsil.com": "gmail.com",
    "gmail.con": "gmail.com",
    "gmail.co": "gmail.com",
    "gmail.cm": "gmail.com",
    "gmail.om": "gmail.com",
    "hotmial.com": "hotmail.com",
    "hotmal.com": "hotmail.com",
    "hotamil.com": "hotmail.com",
    "hotmaill.com": "hotmail.com",
    "hotmai.com": "hotmail.com",
    "homail.com": "hotmail.com",
    "htmail.com": "hotmail.com",
    "hotmail.con": "hotmail.com",
    "hotmail.cm": "hotmail.com",
    "outlok.com": "outlook.com",
    "outllok.com": "outlook.com",
    "oulook.com": "outlook.com",
    "outloook.com": "outlook.com",
    "otlook.com": "outlook.com",
    "outook.com": "outlook.com",
    "outlook.con": "outlook.com",
    "outlook.cm": "outlook.com",
    "yaho.com": "yahoo.com",
    "yahooo.com": "yahoo.com",
    "yhoo.com": "yahoo.com",
    "yaoo.com": "yahoo.com",
    "yhaoo.com": "yahoo.com",
    "yahoo.con": "yahoo.com",
    "yahoo.cm": "yahoo.com",
    "iclod.com": "icloud.com",
    "icoud.com": "icloud.com",
    "icluod.com": "icloud.com",
    "icloud.con": "icloud.com",
    "icloud.cm": "icloud.com",
    "protonmal.com": "protonmail.com",
    "protonmial.com": "protonmail.com",
    "protonmail.con": "protonmail.com",
    "live.con": "live.com",
}


def trim_email_input(value: Any) -> Any:
    """Trim accidental leading and trailing whitespace on string email inputs."""
    if isinstance(value, str):
        return value.strip()
    return value


def empty_email_to_none(value: Any) -> Any:
    """Trim string email inputs and convert blank strings to None for optional fields."""
    if value is None:
        return None
    if isinstance(value, str):
        cleaned = value.strip()
        return cleaned if cleaned else None
    return value


def normalize_email_for_lookup(value: str) -> str:
    """
    Normalize an email address consistently for database identity lookup.
    Trims whitespace and lowercases without stripping `+tag` or `.` in local-part.
    """
    if not isinstance(value, str):
        return ""
    return value.strip().lower()


def validate_and_normalize_email(value: str) -> str:
    """
    Authoritatively validate email syntax (without live DNS lookups) and return
    a consistently normalized lowercase email address.
    """
    if not isinstance(value, str):
        raise ValueError("Email address must be a valid string.")

    cleaned = value.strip()
    if not cleaned:
        raise ValueError("Email address is required.")

    if len(cleaned) > 254:
        raise ValueError("Email address cannot exceed 254 characters.")

    try:
        info = validate_email(cleaned, check_deliverability=False, allow_smtputf8=True)
    except EmailNotValidError as exc:
        raise ValueError(str(exc)) from exc

    normalized = info.normalized
    if "@" not in normalized:
        raise ValueError("Email address must contain an @ symbol.")

    _, domain = normalized.rsplit("@", 1)
    labels = domain.split(".")
    if len(labels) < 2:
        raise ValueError("Email domain must include a valid domain extension.")

    tld = labels[-1]
    is_valid_punycode_tld = tld.lower().startswith("xn--") and len(tld) > 4
    is_valid_alpha_tld = len(tld) >= 2 and any(ch.isalpha() for ch in tld) and not tld.isdigit()
    if not (is_valid_punycode_tld or is_valid_alpha_tld):
        raise ValueError("Email domain must have a valid top-level domain extension.")

    # Preserve local-part semantics (dots, +tags) while normalizing case consistently.
    return normalized.lower()


def suggest_email_domain_typo(email: str) -> Optional[Dict[str, str]]:
    """
    Return an advisory typo suggestion if the entered email uses a well-known
    misspelled public provider domain. Never mutates input or blocks custom domains.
    """
    if not isinstance(email, str):
        return None
    cleaned = email.strip()
    if not cleaned or "@" not in cleaned:
        return None

    local_part, domain_part = cleaned.rsplit("@", 1)
    if not local_part or not domain_part:
        return None

    domain_lower = domain_part.lower()
    suggested_domain = COMMON_DOMAIN_TYPOS.get(domain_lower)
    if not suggested_domain or suggested_domain == domain_lower:
        return None

    return {
        "original_domain": domain_lower,
        "suggested_domain": suggested_domain,
        "suggested_email": f"{local_part}@{suggested_domain}",
    }


TrimmedEmailStr = Annotated[
    EmailStr,
    BeforeValidator(trim_email_input),
    AfterValidator(lambda v: normalize_email_for_lookup(str(v))),
]

ValidatedEmailStr = Annotated[
    str,
    BeforeValidator(trim_email_input),
    AfterValidator(validate_and_normalize_email),
]

OptionalValidatedEmailStr = Annotated[
    Optional[str],
    BeforeValidator(empty_email_to_none),
    AfterValidator(lambda v: validate_and_normalize_email(v) if v is not None else None),
]
