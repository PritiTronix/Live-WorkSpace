"""Shared image validation helpers using magic-byte inspection."""
from fastapi import HTTPException, status


def validate_image_signature(content: bytes) -> str:
    """
    Validates file signature strictly by magic bytes.
    Returns format ('jpeg', 'png', 'webp').
    Rejects SVG and any disguised or unsupported formats.
    """
    if len(content) < 12:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid image file: file too small or empty.",
        )

    head_1024 = content[:1024].lower()
    if b"<svg" in head_1024 or b"<?xml" in head_1024:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="SVG format is not permitted. Only JPG, PNG, and WebP images are allowed.",
        )

    if content.startswith(b"\xff\xd8\xff"):
        return "jpeg"

    if content.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"

    if content.startswith(b"RIFF") and content[8:12] == b"WEBP":
        return "webp"

    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail="Unsupported or disguised image format. Only JPG, PNG, and WebP images are allowed.",
    )
