"""M06 输入校验与插补前证据处理。"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Mapping

import numpy as np
import pandas as pd


def validate_qc_report(
    report: Mapping[str, Any], *, allow_legacy: bool = False,
    require_log2_scale: bool = True,
) -> dict[str, Any]:
    if report.get("success") is not True or report.get("pipeline") != "metabolomics_qc":
        raise ValueError("qc_report.json 不是成功的 M05 metabolomics_qc 报告。")
    version = report.get("schema_version", 1)
    if type(version) is not int or version not in {1, 2}:
        raise ValueError("Unsupported M05 schema_version; expected 1 (legacy) or 2.")
    config = report.get("config", {})
    if not isinstance(config, Mapping):
        raise ValueError("M05 config must be an object.")
    processing = report.get("processing")
    if not isinstance(processing, Mapping):
        raise ValueError("qc_report.json 缺少 processing 对象。")
    if (version == 2 or require_log2_scale) and processing.get("data_scale") != "log2":
        raise ValueError("M06 要求 M05 输出为 log2 尺度。")
    if version == 1:
        if not allow_legacy:
            raise ValueError("Legacy M05 requires explicit allow_legacy=True / --allow-legacy.")
        if report.get("ready_for_statistics") is False or report.get("status") == "incomplete":
            raise ValueError("M05 is not ready for statistics.")
        return dict(processing)
    if report.get("ready_for_statistics") is not True:
        raise ValueError("M05 is not ready for statistics; inspect QC checks and diagnostics.")
    if report.get("status") != "completed":
        raise ValueError("M05 status must be completed.")
    qc_mode = config.get("qc_mode", "required")
    if not isinstance(qc_mode, str) or qc_mode not in {"required", "no_qc"}:
        raise ValueError("Unsupported M05 qc_mode.")
    expected_quality = "not_evaluated_no_qc" if qc_mode == "no_qc" else "complete"
    if report.get("quality_status") != expected_quality:
        raise ValueError(f"M05 quality_status must be {expected_quality} for qc_mode={qc_mode}.")
    if qc_mode == "no_qc":
        checks = report.get("checks", {})
        summary = report.get("summary", {})
        if (report.get("interpretation_scope") != "exploratory"
                or processing.get("drift_correction") != "none"
                or not isinstance(summary, Mapping) or type(summary.get("qc_samples")) is not int
                or summary["qc_samples"] != 0 or not isinstance(checks, Mapping)
                or any(checks.get(k) != "skipped_no_qc" for k in
                       ("qc_detection_filter", "qc_rsd_filter", "drift_correction"))):
            raise ValueError("M05 no_qc report must record zero QC samples, skipped QC checks and exploratory scope.")
    if processing.get("quantification_type") != "peak_area":
        raise ValueError("M05 v2 quantification_type must be peak_area.")
    if processing.get("area_type") not in {"zero", "baseline"}:
        raise ValueError("M05 v2 area_type must be zero or baseline.")
    if processing.get("area_unit") != "intensity * second":
        raise ValueError("Unsupported M05 area_unit.")
    if processing.get("log_transform") is not True or processing.get("log_pseudocount") != 0:
        raise ValueError("M05 v2 requires log2 areas without an added pseudocount.")
    if config.get("area_type", processing["area_type"]) != processing["area_type"]:
        raise ValueError("M05 config and processing disagree on area_type.")
    return dict(processing)


def input_provenance(report: Mapping[str, Any], processing: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "source_pipeline": report.get("pipeline"),
        "source_schema_version": report.get("schema_version", 1),
        **processing,
        "qc_quality_status": report.get("quality_status", "legacy_not_recorded"),
        "qc_mode": report.get("config", {}).get("qc_mode", "required"),
        "interpretation_scope": report.get("interpretation_scope", "standard"),
        "qc_filter_config": report.get("config", {}),
        "source_area_software": report.get("source_area_software"),
    }


@dataclass
class QuantificationEvidence:
    observed: pd.DataFrame
    native_detected: pd.DataFrame
    imputed: pd.DataFrame


def _aligned(
    table: pd.DataFrame, feature_ids: pd.Series, samples: list[str], label: str,
    *, annotation_columns: set[str] | None = None,
) -> pd.DataFrame:
    if not table.columns.is_unique or "feature_id" not in table:
        raise ValueError(f"{label}: requires unique columns and feature_id.")
    ids = table["feature_id"].astype("string").str.strip()
    if ids.isna().any() or ids.eq("").any() or ids.duplicated().any():
        raise ValueError(f"{label}: feature_id must be nonempty and unique.")
    expected = feature_ids.astype("string").str.strip().tolist()
    if set(ids) != set(expected):
        raise ValueError(f"{label}: feature IDs do not match qc_matrix.")
    columns = set(table) - {"feature_id"} - (annotation_columns or set())
    if columns != set(samples):
        raise ValueError(f"{label}: sample IDs do not match qc_matrix.")
    selected = table.assign(feature_id=ids).set_index("feature_id").loc[expected, samples]
    return selected.reset_index(drop=True)


def prepare_evidence(
    matrix: pd.DataFrame, values: pd.DataFrame, report: Mapping[str, Any],
    raw: pd.DataFrame | None, detection: pd.DataFrame | None, imputation: pd.DataFrame | None,
) -> QuantificationEvidence | None:
    """Validate auxiliary tables without modifying processed log2 intensities."""
    if report.get("schema_version", 1) == 1:
        if any(table is not None for table in (raw, detection, imputation)):
            raise ValueError("Legacy inputs cannot claim native area evidence.")
        return None
    if any(table is None for table in (raw, detection, imputation)):
        raise ValueError("M05 v2 requires qc_filtered_raw_matrix, qc_detection_matrix and qc_imputation_mask.")
    samples = values.columns.tolist()
    annotation_columns = set(matrix) - set(samples) - {"feature_id"}
    raw_values = _aligned(raw, matrix.feature_id, samples, "qc_filtered_raw_matrix",
                          annotation_columns=annotation_columns).apply(pd.to_numeric, errors="raise")
    if np.isinf(raw_values.to_numpy(float)).any() or (raw_values.notna() & raw_values.le(0)).any().any():
        raise ValueError("qc_filtered_raw_matrix must contain positive finite areas or missing values.")
    masks = []
    for table, label in ((detection, "qc_detection_matrix"), (imputation, "qc_imputation_mask")):
        aligned = _aligned(table, matrix.feature_id, samples, label)
        strings = aligned.astype("string").apply(lambda column: column.str.lower())
        if not strings.isin(["true", "false"]).all().all():
            raise ValueError(f"{label}: expected nonmissing true/false values.")
        masks.append(strings.eq("true").astype(bool))
    native, imputed = masks
    observed = raw_values.notna()
    processed = values.reset_index(drop=True).notna()
    if (observed & ~processed).any().any() or not imputed.eq(processed & ~observed).all().all():
        raise ValueError("qc_imputation_mask disagrees with raw/processed missingness.")
    if (native & ~observed).any().any():
        raise ValueError("Native detection requires an observed, usable area.")
    if report["processing"].get("imputation") == "none" and imputed.any().any():
        raise ValueError("imputation=none disagrees with qc_imputation_mask.")
    return QuantificationEvidence(observed, native, imputed)


def evidence_counts(
    evidence: QuantificationEvidence | None, values: pd.DataFrame,
    group_samples: Mapping[str, list[str]], *, matched: bool,
) -> tuple[pd.DataFrame, dict[str, Any]]:
    """Counts use selected visits; matched lists must share the same subject order."""
    if evidence is None:
        return pd.DataFrame(index=range(len(values))), {
            "available": False, "reason": "legacy_M05_without_native_area_evidence",
        }
    output = pd.DataFrame(index=range(len(values)))
    selected = [sample for samples in group_samples.values() for sample in samples]
    for group, samples in group_samples.items():
        output[f"n_processed__{group}"] = values[samples].notna().sum(axis=1).to_numpy()
        output[f"n_before_imputation__{group}"] = evidence.observed[samples].sum(axis=1)
        output[f"n_native_detected__{group}"] = evidence.native_detected[samples].sum(axis=1)
        output[f"n_imputed__{group}"] = evidence.imputed[samples].sum(axis=1)
    output["imputed_fraction_selected_visits"] = evidence.imputed[selected].mean(axis=1)
    if matched:
        processed = np.stack([values[samples].notna().to_numpy() for samples in group_samples.values()], axis=2).all(axis=2)
        observed = np.stack([evidence.observed[samples].to_numpy() for samples in group_samples.values()], axis=2).all(axis=2)
        native = np.stack([evidence.native_detected[samples].to_numpy() for samples in group_samples.values()], axis=2).all(axis=2)
        filled = np.stack([evidence.imputed[samples].to_numpy() for samples in group_samples.values()], axis=2).any(axis=2)
        prefix = "n_pairs" if len(group_samples) == 2 else "n_subjects"
        for suffix, mask in (("processed", processed), ("before_imputation", observed),
                             ("native_detected", native), ("with_imputation", processed & filled)):
            output[f"{prefix}_{suffix}"] = mask.sum(axis=1)
    return output, {
        "available": True,
        "basis": "selected_visits; matched designs exclude subjects missing selected visits before featurewise deletion",
        "native_detection_basis": "M05 qc_detection_matrix; native detected and valid area; technical units use M05 aggregation threshold",
        "imputed_cells_in_selected_visits": int(evidence.imputed[selected].to_numpy().sum()),
        "selected_measurements": len(selected),
        "statistical_values_changed": False,
    }
