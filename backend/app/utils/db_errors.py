"""Database exception classification helpers for targeted IntegrityError handling."""
from __future__ import annotations

from typing import Sequence

from sqlalchemy.exc import IntegrityError


def is_unique_constraint_violation(
    exc: IntegrityError,
    constraint_names: Sequence[str] = (),
    column_tokens: Sequence[str] = (),
) -> bool:
    """
    Return True only when an IntegrityError represents a unique-constraint
    violation matching the supplied constraint names or column tokens.
    """
    orig = getattr(exc, "orig", exc)
    pgcode = getattr(orig, "pgcode", None) or getattr(orig, "sqlstate", None)
    lowered_constraints = {c.lower() for c in constraint_names if c}
    lowered_tokens = [t.lower() for t in column_tokens if t]

    diag = getattr(orig, "diag", None)
    constraint_name = (
        getattr(orig, "constraint_name", None)
        or (getattr(diag, "constraint_name", None) if diag else None)
    )

    if pgcode is not None:
        if str(pgcode) != "23505":
            return False
        if constraint_name:
            cname = str(constraint_name).lower()
            if lowered_constraints and cname in lowered_constraints:
                return True
            if lowered_tokens and any(tok in cname for tok in lowered_tokens):
                return True
            return not (lowered_constraints or lowered_tokens)
        err_text = str(orig).lower()
        if not (lowered_constraints or lowered_tokens):
            return True
        return any(c in err_text for c in lowered_constraints) or any(
            t in err_text for t in lowered_tokens
        )

    err_text = str(orig).lower()
    is_unique_msg = (
        "unique constraint failed" in err_text
        or "is not unique" in err_text
        or "duplicate key" in err_text
        or "duplicate entry" in err_text
    )
    if not is_unique_msg:
        return False
    if not (lowered_constraints or lowered_tokens):
        return True
    return any(c in err_text for c in lowered_constraints) or any(
        t in err_text for t in lowered_tokens
    )
