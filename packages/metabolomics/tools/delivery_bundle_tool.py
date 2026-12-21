"""导出可追溯科研交付 ZIP 包（含报告、图表、结果表、审核日志与 SHA-256 清单）。"""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
from typing import Any
import zipfile

from storage_paths import get_output_root, portable_path, resolve_output_path


INCLUDED_SUFFIXES = {".md", ".pdf", ".png", ".svg", ".jpg", ".jpeg", ".csv", ".tsv", ".json", ".txt"}
EXCLUDED_DIRS = {"msdial_raw", "raw_results", "curated_mzml", "_logs", "_manifests", "delivery", "job-logs", "backend_raw"}
EXCLUDED_SUFFIXES = {".mdmsp", ".mdpeak", ".abf", ".dcl", ".mtd", ".tmp", ".qs", ".rds", ".mzml", ".raw", ".zip"}


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _stage_for_rel(rel_posix: str) -> str:
    head = rel_posix.split("/", 1)[0]
    return head if head else "root"


def export_delivery_bundle(
    output_dir: str | Path = "outputs/delivery",
    *,
    bundle_name: str | None = None,
    include_audit_revisions: bool = True,
) -> dict[str, Any]:
    out_root = get_output_root().resolve()
    dest = resolve_output_path(output_dir)
    dest.mkdir(parents=True, exist_ok=True)
    raw_name = (bundle_name or f"mobilesci_delivery_{datetime.now(timezone.utc).strftime('%Y%m%d_%H%M%S')}").strip()
    safe_name = re.sub(r"[^A-Za-z0-9_.-]+", "_", raw_name).strip("._") or "mobilesci_delivery"
    if not safe_name.endswith(".zip"):
        safe_name += ".zip"
    zip_path = dest / safe_name

    entries: list[dict[str, object]] = []
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for path in sorted(out_root.rglob("*")):
            if not path.is_file():
                continue
            resolved = path.resolve()
            if resolved == zip_path.resolve() or resolved.name.startswith("."):
                continue
            rel_posix = resolved.relative_to(out_root).as_posix()
            parts = rel_posix.split("/")
            if any(part.lower().endswith("_backup") or part in EXCLUDED_DIRS for part in parts[:-1]):
                continue
            if not include_audit_revisions and "reviews" in parts and "revisions" in parts:
                continue
            suffix = resolved.suffix.lower()
            if suffix in EXCLUDED_SUFFIXES or suffix not in INCLUDED_SUFFIXES:
                continue
            if resolved.stat().st_size > 50 * 1024 * 1024:
                continue
            data = resolved.read_bytes()
            zf.writestr(rel_posix, data)
            entries.append({
                "path": rel_posix,
                "stage": _stage_for_rel(rel_posix),
                "bytes": len(data),
                "sha256": _sha256_bytes(data),
            })

        manifest = {
            "schema_version": 1,
            "pipeline": "delivery_bundle",
            "created_at": datetime.now(timezone.utc).isoformat(),
            "file_count": len(entries),
            "total_bytes": sum(int(e["bytes"]) for e in entries),
            "files": entries,
        }
        zf.writestr("MANIFEST.json", json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8"))

    return {
        "success": True,
        "status": "completed",
        "message": f"已打包 {len(entries)} 个可追溯科研产物至 {zip_path.name}（含 MANIFEST.json SHA-256 校验清单）。",
        "summary": {
            "file_count": len(entries),
            "total_bytes": manifest["total_bytes"],
            "zip_bytes": zip_path.stat().st_size,
        },
        "artifacts": {
            "delivery_zip": portable_path(zip_path),
            "delivery_dir": portable_path(dest),
        },
        "warnings": [],
    }
