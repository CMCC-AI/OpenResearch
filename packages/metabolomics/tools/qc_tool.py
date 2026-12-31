"""M05 面积质控的文件与命令行接口。"""
from __future__ import annotations

from i18n import t as _t

import argparse
from dataclasses import asdict, dataclass, fields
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

import numpy as np
import pandas as pd

if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from analysis.preprocessing import QCConfig, QCResult, run_qc_preprocessing
from storage_paths import resolve_path, resolve_output_path, safe_replace
from tools.sample_metadata_tool import resolve_metadata_for_qc

PROJECT_ROOT = Path(__file__).resolve().parents[1]
OUTPUTS_ROOT = PROJECT_ROOT / "outputs"


@dataclass
class QCArtifacts:
    artifacts: dict[str, Path]
    summary: dict[str, Any]
    warnings: list[str]
    status: str
    ready_for_statistics: bool


class _ProgressReporter:
    def __init__(self, interval: float, label: str) -> None:
        if not math.isfinite(interval) or interval <= 0:
            raise ValueError("Progress interval must be finite and positive.")
        self.interval, self.label, self.stage = interval, label, _t("读取输入", "Loading input")
        self.started = time.monotonic()
        self.stop = threading.Event()
        self._thread = threading.Thread(target=self._heartbeat, daemon=True)

    def update(self, stage: str) -> None:
        self.stage = stage

    def _write(self, state: str) -> None:
        print(f"[M05 {self.label}] {state} | {time.monotonic()-self.started:.0f}s | {self.stage}",
              file=sys.stderr, flush=True)

    def _heartbeat(self) -> None:
        while not self.stop.wait(self.interval):
            self._write(_t("运行中", "running"))

    def __enter__(self) -> "_ProgressReporter":
        self._write(_t("开始", "started"))
        self._thread.start()
        return self

    def __exit__(self, exc_type: Any, exc: Any, traceback: Any) -> None:
        self.stop.set()
        self._thread.join()
        self._write(_t("完成", "completed") if exc_type is None else _t("已中止", "aborted") if issubclass(exc_type, KeyboardInterrupt) else _t("失败", "failed"))


def _path(value: str | Path) -> Path:
    return resolve_path(value)


def _fingerprint(path: Path) -> dict[str, Any]:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return {"path": str(path), "sha256": digest.hexdigest()}


def _diagnostics(result: QCResult, path: Path) -> None:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    tables = result.tables
    metrics, samples = tables["qc_feature_metrics"], tables["qc_sample_metrics"]
    fig, axes = plt.subplots(2, 2, figsize=(12, 8), constrained_layout=True)
    # Same prefilter family, including later RSD failures, avoids selection artefacts.
    mask = metrics.pass_blank & metrics.pass_detection_rate & metrics.pass_qc_detection_rate
    bins = np.arange(0, 205, 5)
    no_qc = result.qc_report["config"].get("qc_mode") == "no_qc"
    if no_qc:
        axes[0, 0].set_axis_off()
        axes[0, 0].text(.5, .5, "No QC samples\nQC RSD not evaluated\nExploratory analysis",
                         ha="center", va="center", transform=axes[0, 0].transAxes)
    else:
        for col, label in (("qc_rsd_before", "Before"), ("qc_rsd_percent", "After")):
            axes[0, 0].hist(metrics.loc[mask, col].dropna().clip(upper=200), bins=bins,
                            histtype="step", linewidth=1.5, label=label)
        axes[0, 0].axvline(result.qc_report["config"]["qc_rsd_threshold"], color="black", linestyle="--")
        axes[0, 0].set(xlabel="QC RSD (%) [values >200 pooled at 200]", ylabel="Features", title="Same features; no imputation")
        axes[0, 0].legend()
    pca = tables["qc_pca_coordinates"]
    for ax, stage in ((axes[0, 1], "before"), (axes[1, 0], "after")):
        subset = pca.loc[pca.stage.eq(stage)]
        for (kind, group), rows in subset.groupby(["sample_type", "group"], dropna=False):
            ax.scatter(rows.PC1, rows.PC2, marker="D" if kind == "qc" else "o",
                       s=35, alpha=.75, label="QC" if kind == "qc" else str(group))
        ax.set(xlabel="PC1", ylabel="PC2", title=f"{stage.title()} - shared log2/Pareto PCA")
        if not subset.empty:
            ax.legend(fontsize=8)
        else:
            ax.text(.5, .5, "PCA unavailable: insufficient usable variation", ha="center", transform=ax.transAxes, fontsize=9)
    if not pca.empty:
        bounds = [(pca[c].min(), pca[c].max()) for c in ("PC1", "PC2")]
        for ax in (axes[0, 1], axes[1, 0]):
            for limits, setter in zip(bounds, (ax.set_xlim, ax.set_ylim)):
                margin = max((limits[1] - limits[0]) * .05, 1e-6)
                setter(limits[0] - margin, limits[1] + margin)
    qcs = samples.loc[samples.sample_type.eq("qc")]
    if qcs.injection_order.notna().any():
        for batch, rows in qcs.groupby(qcs.batch.fillna("unspecified")):
            rows = rows.sort_values("injection_order")
            for col, style in (("total_area_before", "--"), ("total_area_after", "-")):
                axes[1, 1].plot(rows.injection_order, rows[col], style, marker="o", label=f"{batch}: {col}")
        axes[1, 1].set(xlabel="Recorded injection order", ylabel="Total usable area", title="QC total signal (diagnostic only)")
        axes[1, 1].legend(fontsize=7)
    else:
        axes[1, 1].bar(np.arange(len(samples)), samples.missing_fraction)
        axes[1, 1].set(xlabel="Measurement index (not injection order)", ylabel="Missing fraction",
                       title="No QC samples; missingness shown" if no_qc else "Injection order unavailable; missingness shown")
    fig.suptitle(f"M05: {result.qc_report['status']} | area={result.qc_report['processing']['area_type']}")
    fig.savefig(path, dpi=140)
    plt.close(fig)


def run_qc_pipeline(
    msdial_run_dir: str | Path, sample_metadata_path: str | Path, output_dir: str | Path,
    *, area_type: str, progress_callback: Callable[[str], None] | None = None, **parameters: Any,
) -> QCArtifacts:
    """New output directory per run. qc_report.json is the completion marker."""
    notify = progress_callback or (lambda _: None)
    config = QCConfig.from_mapping({"area_type": area_type, **parameters})
    source, metadata_path, destination = map(_path, (msdial_run_dir, sample_metadata_path, output_dir))
    metadata_path = resolve_metadata_for_qc(metadata_path, source, area_type)
    destination = resolve_output_path(destination)
    if destination.exists():
        raise FileExistsError("QC output already exists; use a new run directory.")
    area_name = "peak_area_matrix.csv" if area_type == "zero" else "peak_area_above_baseline_matrix.csv"
    paths = {"area": source / area_name, "status": source / "peak_quantification_status_matrix.csv",
             "features": source / "feature_table.csv", "metadata": metadata_path,
             "area_report": source / "peak_area_export_report.json", "area_audit": source / "peak_area_audit.csv.gz"}
    for path in paths.values():
        if not path.is_file():
            raise FileNotFoundError(f"Missing M05 input: {path}")
    area_report = json.loads(paths["area_report"].read_text(encoding="utf-8-sig"))
    if area_report.get("status") != "success" or area_report.get("quantification_type") != "area":
        raise ValueError("A successful native MS-DIAL area export is required.")
    notify(_t("读取峰面积、定量状态、积分边界和样本元数据", "Loading peak areas, quantification states, integration boundaries, and sample metadata"))
    dtype = {"Alignment ID": "string", "feature_id": "string"}
    areas = pd.read_csv(paths["area"], dtype=dtype)
    statuses = pd.read_csv(paths["status"], dtype=dtype, keep_default_na=False)
    features = pd.read_csv(paths["features"], dtype=dtype, low_memory=False)
    metadata = pd.read_csv(metadata_path, dtype={"sample_id": "string", "biological_id": "string",
                                               "subject_id": "string", "group": "string", "batch": "string"})
    bad = []
    for chunk in pd.read_csv(paths["area_audit"], usecols=["Alignment ID", "sample_id", "integration_boundary_valid"],
                             dtype={"Alignment ID": "string", "sample_id": "string"}, chunksize=50000):
        valid = chunk.integration_boundary_valid.astype(str).str.lower()
        if not valid.isin(["true", "false"]).all():
            raise ValueError("Invalid integration boundary flag.")
        bad.append(chunk.loc[valid.eq("false"), ["Alignment ID", "sample_id"]])
    invalid = pd.concat(bad, ignore_index=True).rename(columns={"Alignment ID": "feature_id"})
    result = run_qc_preprocessing(areas, metadata, statuses, config, features,
                                 invalid_boundaries=invalid, progress_callback=notify)
    report = result.qc_report
    report["inputs"] = {key: _fingerprint(path) for key, path in paths.items() if key != "area_audit"}
    report["source_area_software"] = area_report.get("native_software_from_mztab")
    destination.mkdir(parents=True, exist_ok=False)
    stage = destination / f".staging-{uuid4().hex}"
    stage.mkdir()
    artifacts: dict[str, Path] = {}
    try:
        notify(_t("写入质控结果与诊断图", "Writing QC results and diagnostic plots"))
        for name, table in result.tables.items():
            if name == "qc_drift_audit" and table.empty:
                continue
            filename = f"{name}.csv"
            table.to_csv(stage / filename, index=False, encoding="utf-8-sig")
            artifacts[name] = destination / filename
        _diagnostics(result, stage / "qc_diagnostics.png")
        artifacts["qc_diagnostics"] = destination / "qc_diagnostics.png"
        # Only a fully published report declares this run complete.
        report["artifacts"] = {k: v.name for k, v in artifacts.items()}
        report["output_hashes"] = {name: _fingerprint(stage / artifacts[name].name)["sha256"]
                                   for name in ("qc_matrix", "qc_analysis_metadata", "qc_feature_metrics")}
        for temporary in stage.iterdir():
            safe_replace(temporary, destination / temporary.name)
        (stage / "qc_report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
        safe_replace(stage / "qc_report.json", destination / "qc_report.json")
        artifacts["qc_report"] = destination / "qc_report.json"
    finally:
        for temporary in stage.iterdir():
            temporary.unlink()
        stage.rmdir()
    notify(_t("结果写入完成", "QC results written"))
    return QCArtifacts(artifacts, report["summary"], report["warnings"], report["status"], report["ready_for_statistics"])


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=_t("运行 M05 质控过滤、预处理与技术重复聚合。", "Run M05 QC filtering, preprocessing, and technical-replicate aggregation."))
    parser.add_argument("--msdial-run-dir", required=True)
    parser.add_argument("--sample-metadata", dest="sample_metadata_path", required=True)
    parser.add_argument("--output-dir", required=True, help="New outputs/ subdirectory")
    parser.add_argument("--area-type", choices=["zero", "baseline"], required=True)
    types = {"min_qc_samples": int, "min_drift_qcs": int}
    choices = {"qc_mode": ["required", "no_qc"],
               "drift_correction": ["none", "lowess"], "normalization_method": ["none", "median"],
               "imputation_method": ["none", "half_min", "median"],
               "replicate_aggregation_method": ["auto", "none", "median", "mean"]}
    defaults = asdict(QCConfig(area_type="zero"))
    for field in fields(QCConfig):
        if field.name == "area_type":
            continue
        kwargs = {"default": defaults[field.name]}
        if field.name in choices:
            kwargs["choices"] = choices[field.name]
        else:
            kwargs["type"] = types.get(field.name, float)
        parser.add_argument("--" + field.name.replace("_", "-"), **kwargs)
    parser.add_argument("--progress-interval", type=float, default=30.)
    return parser


def main() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    options = vars(_build_parser().parse_args())
    interval = options.pop("progress_interval")
    with _ProgressReporter(interval, Path(options["msdial_run_dir"]).name) as progress:
        result = run_qc_pipeline(**options, progress_callback=progress.update)
    print(json.dumps({"success": result.ready_for_statistics, "status": result.status, "ready_for_statistics": result.ready_for_statistics,
                      "summary": result.summary, "warnings": result.warnings,
                      "artifacts": {k: str(v) for k, v in result.artifacts.items()}}, ensure_ascii=False, indent=2))
    if not result.ready_for_statistics:
        raise SystemExit(2)


if __name__ == "__main__":
    main()
