"""读取 M05 产物，执行差异统计并保存审计结果。"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any, Mapping
from uuid import uuid4

import pandas as pd

# 兼容 ``python tools/differential_analysis_tool.py`` 与模块导入两种方式。
if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from analysis.statistics import DifferentialConfig, run_differential_analysis
from analysis.repeated_measures import RepeatedMeasuresConfig, run_repeated_measures_analysis
from analysis.differential_inputs import validate_qc_report
from i18n import t as _t
from storage_paths import resolve_path, resolve_output_path, safe_replace, safe_unlink


DIFFERENTIAL_OUTPUT_FILENAMES = {
    "differential_results": "differential_results.csv",
    "significant_features": "significant_features.csv",
    "differential_report": "differential_report.json",
    "pairing_manifest": "pairing_manifest.csv",
    "repeated_measures_manifest": "repeated_measures_manifest.csv",
}
PROJECT_ROOT = Path(__file__).resolve().parents[1]
OUTPUTS_ROOT = PROJECT_ROOT / "outputs"
INPUT_FILENAMES = {
    "qc_matrix": "qc_matrix.csv",
    "qc_analysis_metadata": "qc_analysis_metadata.csv",
    "qc_feature_metrics": "qc_feature_metrics.csv",
    "qc_report": "qc_report.json",
}
EVIDENCE_FILENAMES = {
    "qc_filtered_raw_matrix": "qc_filtered_raw_matrix.csv",
    "qc_detection_matrix": "qc_detection_matrix.csv",
    "qc_imputation_mask": "qc_imputation_mask.csv",
}


@dataclass(frozen=True, slots=True)
class DifferentialArtifacts:
    """一次 M06 运行的产物路径、摘要和警告。"""

    artifacts: dict[str, Path]
    summary: dict[str, Any]
    warnings: list[str]


def _read_csv(
    path: str | Path, label: str, dtype: Mapping[str, str] | None = None
) -> pd.DataFrame:
    selected = Path(path)
    if not selected.is_file():
        raise FileNotFoundError(f"{label} 不存在：{selected}")
    return pd.read_csv(selected, low_memory=False, dtype=dtype)


def _read_json(path: str | Path, label: str) -> dict[str, Any]:
    selected = Path(path)
    if not selected.is_file():
        raise FileNotFoundError(f"{label} 不存在：{selected}")
    with selected.open("r", encoding="utf-8-sig") as stream:
        loaded = json.load(stream)
    if not isinstance(loaded, dict):
        raise ValueError(f"{label} 顶层必须是 JSON 对象。")
    return loaded


def _resolve_output_dir(value: str | Path) -> Path:
    return resolve_output_path(value)


def _output_paths(output_dir: Path, overwrite: bool) -> dict[str, Path]:
    paths = {
        name: output_dir / filename
        for name, filename in DIFFERENTIAL_OUTPUT_FILENAMES.items()
    }
    existing = [path.name for path in paths.values() if path.exists()]
    if existing and not overwrite:
        raise FileExistsError(
            "M06 结果已存在；确认覆盖后再运行：" + ", ".join(sorted(existing))
        )
    return paths


def _input_path(value: str | Path) -> Path:
    return resolve_path(value)


def _fingerprint(path: Path) -> dict[str, str]:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return {"path": str(path), "sha256": digest.hexdigest()}


def _input_paths(
    qc_dir: str | Path | None, explicit: tuple[str | Path | None, ...],
) -> dict[str, Path]:
    if qc_dir is not None:
        if any(path is not None for path in explicit):
            raise ValueError("qc_dir / --qc-dir cannot be combined with individual input paths.")
        folder = _input_path(qc_dir)
        return {name: folder / filename for name, filename in INPUT_FILENAMES.items()}
    if any(path is None for path in explicit):
        raise ValueError("Specify qc_dir / --qc-dir or all four M05 input paths.")
    return {name: _input_path(path) for name, path in zip(INPUT_FILENAMES, explicit)}


def run_differential_pipeline(
    qc_matrix_path: str | Path | None = None,
    analysis_metadata_path: str | Path | None = None,
    qc_feature_metrics_path: str | Path | None = None,
    qc_report_path: str | Path | None = None,
    reference_group: str | None = None,
    target_group: str | None = None,
    output_dir: str | Path = "outputs/differential",
    config: DifferentialConfig | RepeatedMeasuresConfig | Mapping[str, Any] | None = None,
    overwrite: bool = False,
    *,
    analysis_design: str | None = None,
    subject_column: str | None = None,
    min_pairs: int | None = None,
    groups: list[str] | tuple[str, ...] | None = None,
    min_subjects: int | None = None,
    qc_dir: str | Path | None = None,
    allow_legacy: bool | None = None,
    covariates: list[str] | tuple[str, ...] | None = None,
) -> DifferentialArtifacts:
    """执行 M06 两组比较或三时间点整体检验，并保存人员匹配清单。"""
    settings = (
        asdict(config) if isinstance(config, (DifferentialConfig, RepeatedMeasuresConfig))
        else dict(config or {})
    )
    # 显式 CLI/Tool 参数优先于配置文件中的同名设计字段。
    for name, value in {
        "analysis_design": analysis_design,
        "subject_column": subject_column,
        "min_pairs": min_pairs,
        "groups": groups,
        "min_subjects": min_subjects,
        "allow_legacy": allow_legacy,
        "covariates": tuple(covariates) if covariates is not None else None,
    }.items():
        if value is not None:
            settings[name] = value
    if qc_dir is not None and "analysis_design" not in settings:
        raise ValueError("qc_dir requires explicit analysis_design / --design.")
    repeated = settings.get("analysis_design") == "repeated_measures"
    if repeated:
        if reference_group is not None or target_group is not None:
            raise ValueError("三时间点整体检验使用 groups，不接受 reference/target。")
        selected_config = RepeatedMeasuresConfig.from_mapping(settings)
    else:
        if not reference_group or not target_group:
            raise ValueError("独立组或配对比较必须指定 reference 和 target。")
        selected_config = DifferentialConfig.from_mapping(settings)
    destination = _resolve_output_dir(output_dir)
    paths = _output_paths(destination, overwrite)
    inputs = _input_paths(qc_dir, (qc_matrix_path, analysis_metadata_path,
                                 qc_feature_metrics_path, qc_report_path))
    report_fingerprint = _fingerprint(inputs["qc_report"])
    qc_report = _read_json(inputs["qc_report"], "qc_report.json")
    validate_qc_report(qc_report, allow_legacy=selected_config.allow_legacy)
    area_input = qc_report.get("schema_version", 1) == 2
    if area_input:
        folder = inputs["qc_report"].parent
        inputs.update({name: folder / filename for name, filename in EVIDENCE_FILENAMES.items()})
    for name, path in inputs.items():
        if not path.is_file():
            raise FileNotFoundError(f"Missing M06 input {name}: {path}")
    if set(inputs.values()) & set(paths.values()):
        raise ValueError("M06 outputs must not overwrite input files.")
    fingerprints = {name: _fingerprint(path) for name, path in inputs.items()}
    if report_fingerprint != fingerprints["qc_report"]:
        raise ValueError("M05 report changed while reading inputs.")
    hashes = qc_report.get("output_hashes", {})
    if not isinstance(hashes, Mapping):
        raise ValueError("M05 output_hashes must be an object.")
    verified = []
    for name in inputs:
        expected = hashes.get(name)
        if area_input and name in {"qc_matrix", "qc_analysis_metadata", "qc_feature_metrics"} and not expected:
            raise ValueError(f"M05 v2 missing required output hash: {name}")
        if expected:
            if fingerprints[name]["sha256"] != expected:
                raise ValueError(f"M05 input changed or belongs to another run: {name}")
            verified.append(name)
    dtype = {"feature_id": "string"}
    qc_matrix = _read_csv(inputs["qc_matrix"], "qc_matrix.csv", dtype)
    analysis_metadata = _read_csv(
        inputs["qc_analysis_metadata"], "qc_analysis_metadata.csv",
        dtype={"sample_id": "string", "biological_id": "string",
               "group": "string", selected_config.subject_column: "string"},
    )
    feature_metrics = _read_csv(inputs["qc_feature_metrics"], "qc_feature_metrics.csv", dtype)
    evidence = {name: _read_csv(inputs[name], filename, dtype) for name, filename in EVIDENCE_FILENAMES.items()} if area_input else {}

    if repeated:
        result = run_repeated_measures_analysis(
            qc_matrix, analysis_metadata, feature_metrics, qc_report, selected_config, **evidence,
        )
        manifests = {"repeated_measures_manifest": result.repeated_measures_manifest}
    else:
        result = run_differential_analysis(
            qc_matrix=qc_matrix,
            analysis_metadata=analysis_metadata,
            qc_feature_metrics=feature_metrics,
            qc_report=qc_report,
            reference_group=reference_group,
            target_group=target_group,
            config=selected_config,
            **evidence,
        )
        manifests = {"pairing_manifest": result.pairing_manifest}
    # Recheck inputs after computation so the report describes the bytes actually read.
    for name, path in inputs.items():
        if _fingerprint(path)["sha256"] != fingerprints[name]["sha256"]:
            raise ValueError(f"M05 input changed during M06: {name}")
    report = result.differential_report
    report["inputs"] = fingerprints
    report["input_validation"] = {
        "m05_published_hashes_verified": verified,
        "auxiliary_tables_without_m05_hash": [name for name in evidence if name not in verified],
        "auxiliary_validation": "feature/sample IDs, booleans and raw/processed missingness consistency",
        "legacy_compatibility_used": not area_input,
    }
    tables = {"differential_results": result.differential_results,
              "significant_features": result.significant_features,
              **{name: table for name, table in manifests.items() if not table.empty}}
    report["artifacts"] = {name: paths[name].name for name in [*tables, "differential_report"]}
    destination.mkdir(parents=True, exist_ok=True)
    # Ordinary mkdir inherits the output directory ACL on Windows. TemporaryDirectory
    # protects its ACL; os.replace would carry that protection into published files.
    stage = destination / f".m06-staging-{uuid4().hex}"
    stage.mkdir()
    try:
        for name, table in tables.items():
            table.to_csv(stage / paths[name].name, index=False, encoding="utf-8-sig")
        report["output_hashes"] = {name: _fingerprint(stage / paths[name].name)["sha256"] for name in tables}
        (stage / paths["differential_report"].name).write_text(
            json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8",
        )
        # Invalidate the old completion marker before publishing; publish the new one last.
        safe_unlink(paths["differential_report"], missing_ok=True)
        for name in tables:
            safe_replace(stage / paths[name].name, paths[name])
        for name in ("pairing_manifest", "repeated_measures_manifest"):
            if name not in tables:
                safe_unlink(paths[name], missing_ok=True)
        safe_replace(stage / paths["differential_report"].name, paths["differential_report"])
    finally:
        for filename in DIFFERENTIAL_OUTPUT_FILENAMES.values():
            (stage / filename).unlink(missing_ok=True)
        stage.rmdir()
    return DifferentialArtifacts(
        artifacts={name: path for name, path in paths.items() if path.is_file()},
        summary=dict(result.differential_report["summary"]),
        warnings=result.warnings,
    )


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=_t("运行 M06 独立组、配对或三时间点整体差异统计。", "Run M06 independent, paired, or three-timepoint overall differential statistics."))
    parser.add_argument("--qc-dir", help=_t("同一次 M05 运行目录；须显式指定 --design。", "M05 run directory; --design must be specified explicitly."))
    parser.add_argument("--qc-matrix", help="M05 qc_matrix.csv")
    parser.add_argument(
        "--analysis-metadata", help="M05 qc_analysis_metadata.csv"
    )
    parser.add_argument(
        "--qc-feature-metrics", help="M05 qc_feature_metrics.csv"
    )
    parser.add_argument("--qc-report", help="M05 qc_report.json")
    parser.add_argument("--allow-legacy", action="store_true", default=None,
                        help=_t("显式允许旧版 M05；不提供原生面积检出/插补证据。", "Explicitly allow legacy M05 without native peak-area detection/imputation provenance."))
    parser.add_argument("--reference", help=_t("两组比较的参照组名称", "Reference group name for two-group comparison"))
    parser.add_argument("--target", help=_t("两组比较的目标组名称", "Target group name for two-group comparison"))
    parser.add_argument("--output-dir", default="outputs/differential")
    parser.add_argument(
        "--config-json",
        help=_t("可选 JSON 文件；键名须符合当前设计的 DifferentialConfig 或 RepeatedMeasuresConfig。", "Optional JSON file matching DifferentialConfig or RepeatedMeasuresConfig for the selected design."),
    )
    parser.add_argument("--design", choices=("independent", "paired", "repeated_measures"),
                        help=_t("默认 independent；paired 为配对 t；repeated_measures 为三时间点 ANOVA+GG。", "Defaults to independent; paired uses paired t-test; repeated_measures uses 3-timepoint ANOVA+GG."))
    parser.add_argument("--subject-column", help=_t("配对/重复测量的人员字段，默认 subject_id。", "Subject ID column for paired/repeated-measures designs (default: subject_id)."))
    parser.add_argument("--min-pairs", type=int, help=_t("每个 feature 最小配对数，默认3。", "Minimum number of pairs per feature (default: 3)."))
    parser.add_argument("--groups", nargs=3, metavar=("TIME1", "TIME2", "TIME3"),
                        help=_t("整体检验的三个时间点，如 A B C；不推定实际年份或等间隔。", "Three ordered timepoints for the overall test (e.g., A B C); no calendar spacing assumed."))
    parser.add_argument("--min-subjects", type=int, help=_t("整体检验每个 feature 最少完整人员数，默认3。", "Minimum complete subjects per feature for the overall test (default: 3)."))
    parser.add_argument("--overwrite", action="store_true")
    return parser


def main() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    args = _build_parser().parse_args()
    config: Mapping[str, Any] | None = None
    if args.config_json:
        config = _read_json(args.config_json, "M06 config JSON")
    result = run_differential_pipeline(
        qc_matrix_path=args.qc_matrix,
        analysis_metadata_path=args.analysis_metadata,
        qc_feature_metrics_path=args.qc_feature_metrics,
        qc_report_path=args.qc_report,
        reference_group=args.reference,
        target_group=args.target,
        output_dir=args.output_dir,
        config=config,
        overwrite=args.overwrite,
        analysis_design=args.design,
        subject_column=args.subject_column,
        min_pairs=args.min_pairs,
        groups=args.groups,
        min_subjects=args.min_subjects,
        qc_dir=args.qc_dir,
        allow_legacy=args.allow_legacy,
    )
    print(
        json.dumps(
            {
                "success": True,
                "summary": result.summary,
                "artifacts": {
                    name: str(path) for name, path in result.artifacts.items()
                },
                "warnings": result.warnings,
            },
            ensure_ascii=False,
            indent=2,
        )
    )


if __name__ == "__main__":
    main()


__all__ = [
    "DifferentialArtifacts",
    "DIFFERENTIAL_OUTPUT_FILENAMES",
    "run_differential_pipeline",
]
