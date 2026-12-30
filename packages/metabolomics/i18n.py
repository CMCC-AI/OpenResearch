"""Shared locale switch for the deterministic metabolomics engine.

The Rust gateway exports ORX_LOCALE ("en" or "zh-CN") to the Python process;
defaulting to Chinese keeps existing CLI behavior when the variable is absent.
"""

from __future__ import annotations

import os


def is_english() -> bool:
    return os.environ.get("ORX_LOCALE", "").strip().lower().startswith("en")


def t(zh: str, en: str) -> str:
    """Return the English copy when ORX_LOCALE selects English, else Chinese."""
    return en if is_english() else zh
