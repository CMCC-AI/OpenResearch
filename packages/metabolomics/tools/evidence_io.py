"""知识抽取、证据绑定和证据链共用的文件操作。"""
from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
from typing import Any

import pandas as pd

from i18n import t as _t
from storage_paths import portable_path, resolve_input_path, resolve_output_path, safe_replace
from tools.report_writer_tool import ReportSources, file_hash


def read_csv(sources: ReportSources, value: str | Path) -> pd.DataFrame:
    return pd.read_csv(sources.add(value), dtype=str, keep_default_na=False)


def require_columns(frame: pd.DataFrame, columns: list[str], label: str) -> None:
    if not set(columns).issubset(frame.columns):
        missing = sorted(set(columns) - set(frame.columns))
        raise ValueError(_t(f"{label} 缺少字段：{missing}", f"{label} is missing columns: {missing}"))


def truth(value: object) -> bool:
    if str(value).lower() not in {"true", "false", "1", "0"}:
        raise ValueError(_t(f"无效布尔值：{value}", f"Invalid boolean value: {value}"))
    return str(value).lower() in {"true", "1"}


def load_package(sources: ReportSources, directory: str | Path, pipeline: str, manifest: str) -> tuple[dict, dict[str, pd.DataFrame]]:
    folder = resolve_input_path(directory)
    report = sources.json(folder / manifest)
    if report.get("pipeline") != pipeline or report.get("success") is not True or report.get("status") != "completed":
        raise ValueError(
            _t(
                f"需要完整完成的 {pipeline} 产物，不能使用失败/部分失败结果。",
                f"A completed {pipeline} artifact is required; failed or partial results cannot be used.",
            )
        )
    files, hashes = report.get("table_files", {}), report.get("output_hashes", {})
    if not files or not set(files).issubset(hashes):
        raise ValueError(_t(f"{pipeline} 缺少输出文件及哈希。", f"{pipeline} is missing output files or hashes."))
    for item in report.get("inputs", []):
        sources.add(item["path"], item["sha256"])
    tables = {}
    for key, filename in files.items():
        path = (folder / filename).resolve()
        if path.parent != folder or path.suffix != ".csv":
            raise ValueError(_t("证据包表格路径无效。", "Invalid evidence package table path."))
        sources.add(path, hashes[key])
        tables[key] = read_csv(sources, path)
    return report, tables


def publish(output_dir: str | Path, pipeline: str, manifest_name: str, tables: dict[str, pd.DataFrame],
            sources: ReportSources, metadata: dict[str, Any], payloads: dict[str, Any] | None = None) -> dict:
    destination = resolve_output_path(output_dir)
    if destination.exists():
        raise FileExistsError(_t("输出目录已存在，请使用新目录。", "Output directory already exists; use a new directory."))
    if any(path.is_relative_to(destination) for path in sources.files):
        raise ValueError(_t("输出不得包含输入文件。", "Output directory must not contain input files."))
    sources.verify()
    destination.mkdir(parents=True)
    artifacts = {}
    for name, frame in tables.items():
        path = destination / f"{name}.csv"
        frame.to_csv(path, index=False, encoding="utf-8-sig")
        artifacts[name] = path
    for name, value in (payloads or {}).items():
        path = destination / f"{name}.json"
        path.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
        artifacts[name] = path
    sources.verify()
    completion = {"schema_version": 1, "pipeline": pipeline, "status": "completed", "success": True,
        "review_status": "needs_review", "created_at": datetime.now(timezone.utc).isoformat(),
        **metadata, "inputs": list(sources.files.values()), "table_files": {key: path.name for key, path in artifacts.items() if path.suffix == ".csv"},
        "output_hashes": {key: file_hash(path) for key, path in artifacts.items()}}
    temporary = destination / ".manifest.tmp"
    try:
        temporary.write_text(json.dumps(completion, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
        safe_replace(temporary, destination / manifest_name)
    finally:
        temporary.unlink(missing_ok=True)
    artifacts["manifest"] = destination / manifest_name
    return {"success": completion["success"], "status": completion["status"], "review_status": "needs_review",
            "is_mock": completion.get("is_mock", False), "summary": completion.get("summary", {}),
            "warnings": completion.get("warnings", []), "artifacts": {key: portable_path(path) for key, path in artifacts.items()}}
