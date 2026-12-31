"""Project-scoped storage paths, atomic file replacement, and live job progress writer."""

from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import tempfile
from typing import Any

PACKAGE_ROOT = Path(__file__).resolve().parent


def get_project_root() -> Path:
    raw = os.environ.get("ORX_AI4NET_PROJECT_ROOT", "").strip()
    if raw:
        return Path(raw).resolve()
    return Path.cwd().resolve()


def get_output_root() -> Path:
    raw = os.environ.get("AI4NET_OUTPUT_ROOT", "").strip()
    if raw:
        p = Path(raw).resolve()
    else:
        p = (get_project_root() / "outputs").resolve()
    p.mkdir(parents=True, exist_ok=True)
    return p


def get_rsi_store_dir() -> Path:
    """Each project gets its own versioned RSI knowledge store seeded from curated store-v5-pruned."""
    store_dir = get_output_root() / "rsi_store"
    lib_path = store_dir / "library.json"
    if not lib_path.is_file():
        store_dir.mkdir(parents=True, exist_ok=True)
        seed = PACKAGE_ROOT / "knowledge/rsi/store-v5-pruned/library.json"
        if seed.is_file():
            shutil.copy2(seed, lib_path)
            (store_dir / "versions").mkdir(exist_ok=True)
            shutil.copy2(seed, store_dir / "versions/v0000_seed.json")
    return store_dir


def resolve_output_path(rel_or_abs: str | Path) -> Path:
    out_root = get_output_root()
    candidate = Path(rel_or_abs)
    if not candidate.is_absolute():
        if str(rel_or_abs).startswith("outputs/"):
            candidate = get_project_root() / candidate
        else:
            candidate = out_root / candidate
    resolved = candidate.resolve()
    try:
        resolved.relative_to(out_root)
    except ValueError as exc:
        raise PermissionError(f"路径超出项目 outputs/ 边界：{rel_or_abs}") from exc
    return resolved


def portable_path(path: Path) -> str:
    proj = get_project_root()
    try:
        return path.resolve().relative_to(proj).as_posix()
    except ValueError:
        return path.resolve().as_posix()


def safe_replace(target: Path, content: bytes | str) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    data = content.encode("utf-8") if isinstance(content, str) else content
    fd, tmp_name = tempfile.mkstemp(prefix=".tmp-", dir=target.parent)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_name, target)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def write_json(target: Path, payload: Any) -> Path:
    safe_replace(target, json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
    return target


def write_progress(phase: str, current_item: str, percent: float, message: str) -> None:
    """Write live job progress file polled by Rust `ai4net_jobs.rs` for SSE updates."""
    progress_file = os.environ.get("ORX_AI4NET_PROGRESS_FILE", "").strip()
    if not progress_file:
        return
    try:
        write_json(
            Path(progress_file),
            {
                "phase": phase,
                "currentItem": current_item,
                "progressPercent": max(0.0, min(100.0, round(float(percent), 1))),
                "message": message,
                "updatedAt": datetime.now(timezone.utc).isoformat(),
            },
        )
    except Exception:
        pass
