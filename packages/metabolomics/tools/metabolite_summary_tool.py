"""汇总 M06 后的代谢物证据与变化，保留审计记录。"""
from __future__ import annotations

import argparse
from dataclasses import asdict, dataclass
import hashlib
import json
import math
import os
from pathlib import Path
import sys
import threading
import time
from typing import Any, Callable
from uuid import uuid4

import pandas as pd

if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from analysis.metabolite_summary import ModeInput, SummaryConfig, run_metabolite_summary
from i18n import t as _t
from storage_paths import resolve_path, resolve_output_path, safe_replace, safe_unlink

PROJECT_ROOT = Path(__file__).resolve().parents[1]
OUTPUTS_ROOT = PROJECT_ROOT / "outputs"
TABLE_NAMES = ("feature_evidence", "feature_statistics", "metabolite_feature_map", "grouping_suggestions",
               "metabolite_changes", "significant_metabolite_candidates", "metabolite_abundance_long",
               "review_queue", "review_template")
FILENAMES = {**{name: f"{name}.csv" for name in TABLE_NAMES}, "summary_report": "summary_report.json"}


@dataclass(frozen=True)
class SummaryArtifacts:
    artifacts: dict[str, Path]
    summary: dict[str, Any]
    warnings: list[str]


class ProgressReporter:
    """仅 CLI 启用，stderr 心跳不会破坏 stdout JSON。"""
    def __init__(self, interval: float = 30) -> None:
        if not math.isfinite(interval) or interval <= 0:
            raise ValueError(_t("progress-interval 必须为正的有限秒数。", "progress-interval must be a positive finite number of seconds."))
        self.interval, self.stage = interval, _t("准备输入", "Preparing input")
        self.stop = threading.Event()
        self.started = time.monotonic()
        self.thread = threading.Thread(target=self._heartbeat, daemon=True, name="metabolite-summary-progress")

    def update(self, stage: str) -> None:
        self.stage = stage

    def write(self, status: str) -> None:
        print(f"{_t('[代谢物汇总]', '[Metabolite Summary]')} {status} | {time.monotonic()-self.started:.0f}s | {self.stage}", file=sys.stderr, flush=True)

    def _heartbeat(self) -> None:
        while not self.stop.wait(self.interval):
            self.write(_t("运行中", "running"))

    def __enter__(self) -> "ProgressReporter":
        self.write(_t("开始", "started"))
        self.thread.start()
        return self

    def __exit__(self, exc_type: Any, exc: Any, traceback: Any) -> None:
        self.stop.set()
        self.thread.join()
        self.write(_t("完成", "completed") if exc_type is None else _t("中止", "aborted") if issubclass(exc_type, KeyboardInterrupt) else _t("失败", "failed"))


def _path(value: str | Path) -> Path:
    return resolve_path(value)


def _json(path: Path) -> dict[str, Any]:
    with path.open(encoding="utf-8-sig") as stream:
        result = json.load(stream)
    if not isinstance(result, dict):
        raise ValueError(_t(f"JSON 必须为对象：{path}", f"JSON must be an object: {path}"))
    return result


def _fingerprint(path: Path) -> dict[str, Any]:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return {"path": str(path), "bytes": path.stat().st_size, "sha256": digest.hexdigest()}


def run_metabolite_summary_pipeline(
    manifest_path: str | Path, output_dir: str | Path = "outputs/metabolite_summary",
    review_csv: str | Path | None = None, overwrite: bool = False,
    progress_callback: Callable[[str], None] | None = None,
) -> SummaryArtifacts:
    """清单内相对路径一律相对项目根目录。读取全量 M06，输出均位于 outputs/。"""
    progress = progress_callback or (lambda _: None)
    destination = _path(output_dir)
    destination = resolve_output_path(destination)
    artifacts = {name: destination / filename for name, filename in FILENAMES.items()}
    if not overwrite and any(p.exists() for p in artifacts.values()):
        raise FileExistsError(_t("结果已存在；请使用新目录或显式 --overwrite。", "Results already exist; use a new directory or pass --overwrite explicitly."))
    manifest_file = _path(manifest_path)
    manifest = _json(manifest_file)
    if set(manifest) - {"schema_version", "config", "modes"} or manifest.get("schema_version") != 1:
        raise ValueError(_t("输入清单仅支持 schema_version=1、config 和 modes。", "The input manifest only supports schema_version=1, config, and modes."))
    if not isinstance(manifest.get("config"), dict) or "groups" not in manifest["config"]:
        raise ValueError(_t("清单 config 必须显式指定 groups。", "Manifest config must explicitly specify groups."))
    try:
        config = SummaryConfig(**manifest["config"])
    except TypeError as exc:
        raise ValueError(_t(f"无效汇总配置：{exc}", f"Invalid summary configuration: {exc}")) from exc
    entries = manifest.get("modes")
    if not isinstance(entries, list) or not entries:
        raise ValueError(_t("modes 必须是非空列表。", "modes must be a non-empty list."))
    files: set[Path] = {manifest_file}

    def read_table(path: Path) -> pd.DataFrame:
        files.add(path)
        return pd.read_csv(path, low_memory=False, dtype={"feature_id": "string", "Alignment ID": "string",
                           "sample_id": "string", "group": "string", config.subject_column: "string"})

    modes = []
    for item in entries:
        if not isinstance(item, dict) or set(item) - {"ion_mode", "qc_dir", "analysis_dirs", "annotation_csv"}:
            raise ValueError(_t("模式项只能含 ion_mode、qc_dir、analysis_dirs、annotation_csv。", "Mode entries may only contain ion_mode, qc_dir, analysis_dirs, and annotation_csv."))
        if not {"ion_mode", "qc_dir", "analysis_dirs"}.issubset(item):
            raise ValueError(_t("模式项缺少必需字段。", "Mode entry is missing required fields."))
        if not isinstance(item["analysis_dirs"], list) or not item["analysis_dirs"]:
            raise ValueError(_t("analysis_dirs 必须是全量 M06 输出目录列表。", "analysis_dirs must be a list of full M06 output directories."))
        qc = _path(item["qc_dir"])
        progress(_t(f"{item['ion_mode']}：读取 M05/M06 输入文件", f"{item['ion_mode']}: reading M05/M06 input files"))
        report_path = qc / "qc_report.json"
        files.add(report_path)
        analyses = []
        for source in item["analysis_dirs"]:
            source_dir = _path(source)
            source_report = source_dir / "differential_report.json"
            files.add(source_report)
            analyses.append((read_table(source_dir / "differential_results.csv"), _json(source_report)))
        modes.append(ModeInput(
            ion_mode=item["ion_mode"], matrix=read_table(qc / "qc_matrix.csv"),
            raw_matrix=read_table(qc / "qc_filtered_raw_matrix.csv"),
            metadata=read_table(qc / "qc_analysis_metadata.csv"), metrics=read_table(qc / "qc_feature_metrics.csv"),
            qc_report=_json(report_path), analyses=analyses,
            annotation=read_table(_path(item["annotation_csv"])) if item.get("annotation_csv") else None,
            detection_matrix=read_table(qc / "qc_detection_matrix.csv") if (qc / "qc_detection_matrix.csv").is_file() else None))
    reviews = read_table(_path(review_csv)) if review_csv else None
    if any(path in files for path in artifacts.values()):
        raise ValueError(_t("输出不得覆盖输入文件（包括审核表）。请另存审核表或使用新输出目录。", "Outputs must not overwrite input files (including review tables). Save the review table separately or use a new output directory."))
    result = run_metabolite_summary(modes, config, reviews, progress)
    progress(_t("计算输入校验值与写入结果", "Computing input checksums and writing results"))
    result.report["config"] = asdict(config)
    result.report["inputs"] = [_fingerprint(p) for p in sorted(files)]
    result.report["source_analysis_reports"] = [
        {"ion_mode": mode.ion_mode, "reports": [report for _, report in mode.analyses],
         "qc_processing": mode.qc_report["processing"], "qc_config": mode.qc_report.get("config", {})}
        for mode in modes]
    result.report["software"] = {"python": sys.version.split()[0], "pandas": pd.__version__}
    destination.mkdir(parents=True, exist_ok=True)
    # 验证、分析完成后才写文件；报告最后替换，作为一次完整导出的完成标记。
    # TemporaryDirectory 在 Windows 上会应用仅创建者可访问的 ACL。
    # 同卷 os.replace 会保留该 ACL，导致沙箱导出的结果无法被桌面用户读取。
    # 用不可预测名称创建普通目录，权限自然继承最终输出目录；不另行扩大 ACL。
    stage = destination / f".summary-staging-{uuid4().hex}"
    stage.mkdir()
    try:
        for name, table in result.tables.items():
            table.to_csv(stage / FILENAMES[name], index=False, encoding="utf-8-sig")
        (stage / FILENAMES["summary_report"]).write_text(
            json.dumps(result.report, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
        # 显式覆盖时先撤下旧完成标记，避免中途 I/O 失败后旧报告掩盖部分更新。
        if artifacts["summary_report"].exists():
            safe_unlink(artifacts["summary_report"], missing_ok=True)
        for name, target in artifacts.items():
            safe_replace(stage / FILENAMES[name], target)
    finally:
        # 只清理本次拥有的已知文件，不递归删除未知内容。
        for filename in FILENAMES.values():
            (stage / filename).unlink(missing_ok=True)
        stage.rmdir()
    return SummaryArtifacts(artifacts, result.report["summary"], result.report["warnings"])


def main() -> None:
    parser = argparse.ArgumentParser(description=_t("汇总 M06 特征证据与候选代谢物时间变化；不重算 P/FDR。", "Summarize M06 feature evidence and candidate metabolite temporal changes without recomputing P/FDR."))
    parser.add_argument("--manifest", required=True, help=_t("schema_version=1 的输入清单 JSON", "Input manifest JSON with schema_version=1"))
    parser.add_argument("--output-dir", default="outputs/metabolite_summary")
    parser.add_argument("--review-csv", help=_t("可选人工审核表；模板见 review_template.csv", "Optional manual review CSV; see review_template.csv for template"))
    parser.add_argument("--progress-interval", type=float, default=30)
    parser.add_argument("--overwrite", action="store_true")
    args = parser.parse_args()
    with ProgressReporter(args.progress_interval) as progress:
        result = run_metabolite_summary_pipeline(args.manifest, args.output_dir, args.review_csv,
                                                args.overwrite, progress.update)
    print(json.dumps({"success": True, "summary": result.summary,
                      "artifacts": {name: str(path) for name, path in result.artifacts.items()},
                      "warnings": result.warnings}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
