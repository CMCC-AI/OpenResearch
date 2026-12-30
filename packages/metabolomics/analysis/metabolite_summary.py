"""保留特征统计单位，汇总代谢物注释、证据与变化。

不搜索外部数据库，不重算 P/FDR，不把谱库名称视为标准品确认。
默认一特征一候选；跨特征合并必须有带证据的人工审核记录。
"""
from __future__ import annotations

from dataclasses import dataclass
from itertools import combinations
from typing import Any, Callable

from i18n import t as _t

import numpy as np
import pandas as pd


@dataclass(frozen=True)
class SummaryConfig:
    groups: tuple[str, ...] = ("A", "B", "C")
    subject_column: str = "subject_id"
    minimum_detection_rate: float = 0.8
    minimum_complete_subjects: int = 3
    suggestion_rt_tolerance: float = 0.1

    def __post_init__(self) -> None:
        if isinstance(self.groups, str) or len(self.groups) != 3:
            raise ValueError(_t("groups 必须显式提供三个有序时间点。", "groups must explicitly provide three ordered timepoints."))
        if any(not isinstance(g, str) or not g.strip() or g != g.strip() for g in self.groups):
            raise ValueError(_t("groups 必须为非空、无首尾空格的字符串。", "groups must be non-empty strings without leading or trailing whitespace."))
        if len(set(self.groups)) != 3:
            raise ValueError(_t("groups 不得重复。", "groups must not contain duplicates."))
        object.__setattr__(self, "groups", tuple(self.groups))
        if not isinstance(self.subject_column, str) or not self.subject_column.strip():
            raise ValueError(_t("subject_column 不能为空。", "subject_column cannot be empty."))
        for key in ("minimum_detection_rate", "suggestion_rt_tolerance"):
            value = getattr(self, key)
            if isinstance(value, bool) or not isinstance(value, (float, int)) or not np.isfinite(value):
                raise ValueError(_t(f"{key} 必须为有限数值。", f"{key} must be a finite number."))
        if not 0 < self.minimum_detection_rate <= 1 or self.suggestion_rt_tolerance < 0:
            raise ValueError(_t("检出率范围应为 (0,1]，RT 容差须非负。", "Detection rate must be in (0, 1] and RT tolerance must be non-negative."))
        if (isinstance(self.minimum_complete_subjects, bool)
                or not isinstance(self.minimum_complete_subjects, int)
                or self.minimum_complete_subjects < 3):
            raise ValueError(_t("minimum_complete_subjects 必须为至少 3 的整数。", "minimum_complete_subjects must be an integer of at least 3."))


@dataclass
class ModeInput:
    ion_mode: str
    matrix: pd.DataFrame
    raw_matrix: pd.DataFrame
    metadata: pd.DataFrame
    metrics: pd.DataFrame
    qc_report: dict[str, Any]
    # 每项为全量 differential_results.csv 及同目录 differential_report.json。
    analyses: list[tuple[pd.DataFrame, dict[str, Any]]]
    annotation: pd.DataFrame | None = None
    detection_matrix: pd.DataFrame | None = None


@dataclass
class SummaryResult:
    tables: dict[str, pd.DataFrame]
    report: dict[str, Any]


REVIEW_COLUMNS = ["ion_mode", "feature_id", "candidate_name", "structure_id", "group_id",
                  "representative", "exclude", "standard_supported", "reviewer",
                  "reviewed_at", "evidence"]
STAT_COLUMNS = ["p_value", "fdr_bh", "significant", "test_status", "log2fc", "fold_change",
                "ci_lower_log2fc", "ci_upper_log2fc", "n_pairs", "n_subjects",
                "f_statistic", "p_gg", "partial_eta_squared"]
REVIEW_QUEUE_COLUMNS = ["feature_key", "candidate_id", "reason", "detail"]
SUGGESTION_COLUMNS = ["feature_key_1", "feature_key_2", "structure_id", "rt_difference",
                      "adduct_1", "adduct_2", "status", "reason"]


def _bools(values: pd.Series, label: str, allow_missing: bool = False) -> pd.Series:
    text = values.astype("string").str.strip().str.lower()
    valid = text.isin(["true", "false", "1", "0"])
    missing = values.isna() | text.eq("").fillna(False)
    if ((~valid) & ~(missing if allow_missing else False)).any():
        raise ValueError(_t(f"{label} 包含无效布尔值。", f"{label} contains invalid boolean values."))
    return text.map({"true": True, "false": False, "1": True, "0": False}).astype("boolean")


def _indexed(table: pd.DataFrame, label: str) -> pd.DataFrame:
    if "feature_id" not in table:
        raise ValueError(_t(f"{label} 缺少 feature_id。", f"{label} is missing feature_id."))
    result = table.copy()
    ids = result["feature_id"].astype("string").str.strip()
    if ids.isna().any() or ids.eq("").any() or ids.duplicated().any():
        raise ValueError(_t(f"{label} feature_id 必须非空且唯一。", f"{label} feature_id must be non-empty and unique."))
    result["feature_id"] = ids
    return result.set_index("feature_id", drop=False)


def _numeric(table: pd.DataFrame, columns: list[str], label: str) -> pd.DataFrame:
    if not set(columns).issubset(table.columns):
        raise ValueError(_t(f"{label} 缺少分析样本列。", f"{label} is missing analysis sample columns."))
    original = table[columns]
    result = original.apply(pd.to_numeric, errors="coerce")
    if (original.notna() & result.isna()).any().any() or np.isinf(result.to_numpy(float)).any():
        raise ValueError(_t(f"{label} 含非数值或无穷强度。", f"{label} contains non-numeric or infinite intensities."))
    return result


def _annotation_basis(row: pd.Series) -> str:
    name = str(row.get("Metabolite name", "")).strip()
    if not name or name.lower() in {"unknown", "nan", "none"}:
        return "unknown"
    matched = str(row.get("MS/MS matched", "")).lower() == "true"
    if name.lower().startswith(("no ms2:", "w/o ms2:")):
        return "annotation_conflict" if matched else "non_msms_candidate"
    return "library_msms_supported" if matched else "named_without_msms_support"


def _prepare_mode(data: ModeInput, config: SummaryConfig) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    if data.ion_mode not in {"pos", "neg"}:
        raise ValueError(_t("ion_mode 必须为 pos 或 neg。", "ion_mode must be pos or neg."))
    report = data.qc_report
    processing = report.get("processing", {})
    if report.get("success") is not True or report.get("pipeline") != "metabolomics_qc":
        raise ValueError(_t("需要成功的 M05 报告。", "A successful M05 report is required."))
    if report.get("schema_version", 1) >= 2 and report.get("ready_for_statistics") is not True:
        raise ValueError("M05 is not ready for statistical interpretation; inspect QC diagnostics.")
    if processing.get("data_scale") != "log2":
        raise ValueError(_t("需要 log2 尺度的纵向访视矩阵。", "A longitudinal visit matrix on the log2 scale is required."))
    if report.get("schema_version", 1) < 2 and processing.get("replicate_aggregation") != "none":
        raise ValueError(_t("旧 M05 的聚合矩阵缺少访视层原始证据，不能直接汇总。", "Legacy M05 aggregated matrices lack visit-level raw evidence and cannot be summarized directly."))
    meta = data.metadata.copy()
    required = ["sample_id", config.subject_column, "group", "sample_type"]
    if not set(required).issubset(meta):
        raise ValueError(_t("分析元数据缺少 sample_id/subject/group/sample_type。", "Analysis metadata is missing sample_id/subject/group/sample_type."))
    for col in required:
        meta[col] = meta[col].astype("string").str.strip()
        if meta[col].isna().any() or meta[col].eq("").any():
            raise ValueError(_t(f"元数据 {col} 不能为空。", f"Metadata {col} cannot be empty."))
    if not meta["sample_type"].str.lower().eq("sample").all():
        raise ValueError(_t("分析元数据只能包含生物样本；QC/Blank 不参与时间比较。", "Analysis metadata may contain only biological samples; QC/Blank do not participate in temporal comparisons."))
    if meta["sample_id"].duplicated().any() or meta.duplicated([config.subject_column, "group"]).any():
        raise ValueError(_t("存在重复样本或同一人员同一时间点多个样本。", "Duplicate samples or multiple samples for the same subject and timepoint exist."))
    if "include" in meta and not _bools(meta["include"], "include").all():
        raise ValueError(_t("分析元数据包含已排除样本。", "Analysis metadata contains excluded samples."))
    if set(meta["group"]) != set(config.groups):
        raise ValueError(_t("分析元数据组别必须恰好对应配置的三个时间点。", "Analysis metadata groups must exactly match the three configured timepoints."))
    samples = meta["sample_id"].tolist()
    matrix = _indexed(data.matrix, "M05 processed")
    raw = _indexed(data.raw_matrix, "M05 raw")
    metrics = _indexed(data.metrics, "M05 metrics")
    if matrix.empty or set(matrix.index) != set(raw.index) or not set(matrix.index).issubset(metrics.index):
        raise ValueError(_t("M05 特征集合不一致或矩阵为空。", "M05 feature sets are inconsistent or the matrix is empty."))
    if set(matrix.columns) - set(metrics.columns) != set(samples):
        raise ValueError(_t("M05 矩阵样本与分析元数据不一致。", "M05 matrix samples do not match analysis metadata."))
    raw = raw.loc[matrix.index]
    metric = metrics.loc[matrix.index]
    if "retained" not in metric or not _bools(metric["retained"], "retained").all():
        raise ValueError(_t("矩阵含未被 M05 保留的特征。", "The matrix contains features not retained by M05."))
    values = _numeric(matrix, samples, "M05 processed")
    before = _numeric(raw, samples, "M05 raw")
    if (before < 0).any().any():
        raise ValueError(_t("插补前强度不得为负。", "Pre-imputation intensities cannot be negative."))
    limit = report.get("config", {}).get("detection_limit", 0)
    observed = before.notna() & before.gt(limit)
    native_detected = observed
    if data.detection_matrix is not None:
        original = _indexed(data.detection_matrix, "M05 detection").loc[matrix.index, samples]
        native_detected = original.apply(lambda col: _bools(col, "native detection").astype(bool))
    elif report.get("schema_version", 1) >= 2:
        raise ValueError(_t("新版 M05 需要 qc_detection_matrix.csv，以区分补峰和原始检出。", "New M05 requires qc_detection_matrix.csv to distinguish gap filling from native detection."))
    evidence = matrix.drop(columns=samples).copy()
    # 不把 annotation 中未找到的记录视为可靠鉴定；同名字段矛盾直接拒绝混用。
    if data.annotation is not None:
        annotation = data.annotation.copy()
        if "feature_id" not in annotation and "Alignment ID" in annotation:
            annotation = annotation.rename(columns={"Alignment ID": "feature_id"})
        annotation = _indexed(annotation, "MS-DIAL annotations")
        if not set(matrix.index).issubset(annotation.index):
            raise ValueError(_t("MS-DIAL 注释缺少 M05 特征。", "MS-DIAL annotations are missing M05 features."))
        annotation = annotation.loc[matrix.index]
        for col in annotation:
            if col in evidence:
                equal = evidence[col].fillna("").astype(str).eq(annotation[col].fillna("").astype(str))
                if not equal.all():
                    raise ValueError(_t(f"MS-DIAL 与 M05 注释字段不一致：{col}", f"MS-DIAL and M05 annotation fields differ: {col}"))
            else:
                evidence[col] = annotation[col]
    for col in metric:
        if col not in evidence:
            evidence[col] = metric[col]
    if "Average Mz" in evidence and "Reference m/z" in evidence:
        measured = pd.to_numeric(evidence["Average Mz"], errors="coerce")
        reference = pd.to_numeric(evidence["Reference m/z"], errors="coerce")
        evidence["precursor_error_ppm"] = (measured - reference) / reference.where(reference > 0) * 1e6
    evidence["ion_mode"] = data.ion_mode
    evidence["feature_key"] = data.ion_mode + ":" + evidence["feature_id"]
    evidence["annotation_basis"] = evidence.apply(_annotation_basis, axis=1)
    names = evidence.get("Metabolite name", pd.Series("", index=evidence.index)).fillna("").astype(str)
    evidence["candidate_name"] = names.str.replace(r"^(?:no MS2:|w/o MS2:)\s*", "", regex=True, case=False)
    evidence.loc[evidence["annotation_basis"].eq("unknown"), "candidate_name"] = ""
    evidence["structure_id"] = evidence.get("INCHIKEY", pd.Series("", index=evidence.index)).fillna("").astype(str).str.strip()
    evidence["structure_id"] = evidence["structure_id"].replace({"Unknown": "", "unknown": "", "null": ""})
    for g in config.groups:
        selected = meta.loc[meta["group"].eq(g), "sample_id"].tolist()
        rate = native_detected[selected].mean(axis=1)
        metric_name = f"detection_rate__{g}"
        if metric_name in metric and not np.allclose(rate, pd.to_numeric(metric[metric_name]), equal_nan=False):
            raise ValueError(_t(f"{g} 检出率与 M05 指标不一致，可能混用处理版本。", f"Detection rate for {g} does not match M05 metrics; processing versions may be mixed."))
        evidence[f"pre_imputation_detection_rate__{g}"] = rate
        evidence[f"mean_log2__{g}"] = values[selected].mean(axis=1)
        evidence[f"n_nonmissing_before_imputation__{g}"] = observed[selected].sum(axis=1)
        evidence[f"n_filled_by_m05__{g}"] = ((~observed[selected]) & values[selected].notna()).sum(axis=1)
    visits = meta.pivot(index=config.subject_column, columns="group", values="sample_id").reindex(columns=config.groups).dropna()
    complete = np.zeros(len(matrix), dtype=int)
    for _, visit in visits.iterrows():
        complete += observed[visit.tolist()].all(axis=1).to_numpy(int)
    evidence["n_complete_before_imputation"] = complete
    evidence["n_subjects_with_all_visits"] = len(visits)
    cube = np.stack([values[visits[g].tolist()].to_numpy(float) for g in config.groups], axis=2)
    valid_processed = np.isfinite(cube).all(axis=2)
    evidence["n_complete_processed"] = valid_processed.sum(axis=1)
    for i, group in enumerate(config.groups):
        evidence[f"mean_log2__{group}"] = pd.DataFrame(np.where(valid_processed, cube[:, :, i], np.nan)).mean(axis=1).to_numpy()
    evidence["descriptive_mean_basis"] = "same_complete_subjects_on_processed_values"
    evidence["pre_imputation_missing_fraction"] = 1 - observed.mean(axis=1)
    rates = evidence[[f"pre_imputation_detection_rate__{g}" for g in config.groups]]
    evidence["quantification_status"] = np.where(
        rates.ge(config.minimum_detection_rate).all(axis=1) & (complete >= config.minimum_complete_subjects),
        "eligible_continuous", "review_required")
    flags: list[list[str]] = [[] for _ in range(len(evidence))]
    for g in config.groups:
        rate = evidence[f"pre_imputation_detection_rate__{g}"].to_numpy()
        for i in np.flatnonzero(rate < config.minimum_detection_rate):
            flags[i].append(f"group_all_missing:{g}" if rate[i] == 0 else f"low_detection:{g}")
    for i in np.flatnonzero(complete < config.minimum_complete_subjects):
        flags[i].append("insufficient_complete_before_imputation")
    for i in np.flatnonzero(evidence["annotation_basis"].eq("annotation_conflict")):
        flags[i].append("annotation_conflict")
    evidence["quality_flags"] = [";".join(v) for v in flags]
    qc_config = report.get("config", {})
    if report.get("schema_version", 1) >= 2:
        evidence["qc_filter_status"] = ("disabled_no_qc" if qc_config.get("qc_mode") == "no_qc"
                                        else "enabled" if report.get("quality_status") == "complete" else "incomplete")
    else:
        disabled = any(qc_config.get(k) is False for k in ("apply_qc_detection_filter", "apply_qc_rsd_filter"))
        # Legacy switches alone are not evidence that QC checks actually ran.
        count = report.get("summary", {}).get("qc_samples", 0)
        enough = count >= qc_config.get("min_qc_samples_for_rsd", 5)
        evidence["qc_filter_status"] = "disabled_or_partial" if disabled else "legacy_requires_review" if enough else "not_recorded"
    # 长表保留所有特征、所有访视；不把插补前非缺失等同于原始峰检测成功。
    long = values.rename_axis("feature_id").reset_index().melt(id_vars="feature_id", var_name="sample_id", value_name="processed_log2")
    raw_long = before.rename_axis("feature_id").reset_index().melt(id_vars="feature_id", var_name="sample_id", value_name="pre_imputation_intensity")
    long = long.merge(raw_long, on=["feature_id", "sample_id"], validate="one_to_one")
    long["nonmissing_before_imputation"] = long["pre_imputation_intensity"].notna() & long["pre_imputation_intensity"].gt(limit)
    long["filled_by_m05"] = ~long["nonmissing_before_imputation"] & long["processed_log2"].notna()
    long["peak_detection_status"] = "not_available_after_msdial_gap_filling"
    if data.detection_matrix is not None:
        detected_long = native_detected.rename_axis("feature_id").reset_index().melt(
            id_vars="feature_id", var_name="sample_id", value_name="native_detected")
        long = long.merge(detected_long, on=["feature_id", "sample_id"], validate="one_to_one")
        long["peak_detection_status"] = np.where(long.native_detected, "detected",
            np.where(long.nonmissing_before_imputation, "quantified_without_native_detection", "not_detected"))
    long = long.merge(meta, on="sample_id", validate="many_to_one")
    long["ion_mode"] = data.ion_mode
    long["feature_key"] = data.ion_mode + ":" + long["feature_id"]
    return evidence.reset_index(drop=True), long, meta


def _statistics(data: ModeInput, evidence: pd.DataFrame, config: SummaryConfig) -> pd.DataFrame:
    rows = []
    seen: set[str] = set()
    ids = set(evidence["feature_id"])
    for table, report in data.analyses:
        if report.get("success") is not True or report.get("pipeline") != "differential_analysis":
            raise ValueError(_t("需要成功的 M06 报告。", "A successful M06 report is required."))
        design = report.get("analysis_design")
        if report.get("config", {}).get("subject_column", "subject_id") != config.subject_column:
            raise ValueError(_t("M06 人员字段与汇总配置不同。", "M06 subject field differs from the summary configuration."))
        comparison = report.get("comparison", {})
        if design == "paired":
            reference, target = comparison.get("reference_group"), comparison.get("target_group")
            if reference not in config.groups or target not in config.groups or reference == target:
                raise ValueError(_t("配对比较组别无效。", "Invalid paired comparison groups."))
            label = f"{target}_vs_{reference}"
        elif design == "repeated_measures":
            if tuple(comparison.get("groups", [])) != config.groups:
                raise ValueError(_t("整体检验时间点顺序与汇总配置不同。", "Overall test timepoint order differs from the summary configuration."))
            reference, target, label = "", "", "overall"
        else:
            raise ValueError(_t("当前汇总只接受 paired 或 repeated_measures 纵向分析。", "This summary only accepts paired or repeated_measures longitudinal analyses."))
        if label in seen:
            raise ValueError(_t(f"同模式重复的比较：{label}", f"Duplicate comparison for the same mode: {label}"))
        seen.add(label)
        provenance = report.get("input_provenance", {})
        for key in ("data_scale", "normalization", "imputation", "replicate_aggregation", "quantification_type", "area_type"):
            if key in provenance and provenance[key] != data.qc_report["processing"].get(key):
                raise ValueError(_t(f"M05/M06 处理配置不一致：{key}", f"M05/M06 processing configuration differs: {key}"))
        checked = _indexed(table, f"M06 {label}")
        if set(checked.index) != ids:
            raise ValueError(_t("必须使用与 M05 特征集合一致的全量 differential_results.csv。", "Use the full differential_results.csv with the same feature set as M05."))
        if report.get("summary", {}).get("input_features") != len(checked):
            raise ValueError(_t("M06 报告中的特征数与结果表不一致。", "Feature count in the M06 report does not match the results table."))
        if not {"p_value", "fdr_bh", "significant", "test_status"}.issubset(checked):
            raise ValueError(_t("M06 缺少必要统计字段。", "M06 is missing required statistical fields."))
        for key in ("p_value", "fdr_bh"):
            number = pd.to_numeric(checked[key], errors="coerce")
            if (checked[key].notna() & number.isna()).any() or (number.notna() & ~number.between(0, 1)).any():
                raise ValueError(_t(f"无效 {key}。", f"Invalid {key} values."))
            checked[key] = number
        checked["significant"] = _bools(checked["significant"], "M06 significant")
        if (checked["significant"] & checked["fdr_bh"].isna()).any():
            raise ValueError(_t("显著特征缺少 FDR。", "Significant features are missing FDR values."))
        threshold = report.get("thresholds", {}).get("fdr")
        if isinstance(threshold, bool) or not isinstance(threshold, (int, float)) or not 0 < threshold <= 1:
            raise ValueError(_t("M06 报告缺少有效 FDR 阈值。", "M06 report is missing a valid FDR threshold."))
        expected_significant = checked["fdr_bh"].le(threshold) & checked["p_value"].notna()
        if design == "paired":
            cutoff = report.get("thresholds", {}).get("absolute_log2fc")
            if not isinstance(cutoff, (int, float)) or not np.isfinite(cutoff) or cutoff < 0 or "log2fc" not in checked:
                raise ValueError(_t("M06 配对报告缺少有效 FC 阈值或结果字段。", "M06 paired report is missing a valid FC threshold or result fields."))
            expected_significant &= checked["log2fc"].abs().ge(cutoff)
        if not checked["significant"].eq(expected_significant).all():
            raise ValueError(_t("M06 significant 标记与报告阈值不一致。", "M06 significant flags do not match the report thresholds."))
        # 校验主要效应对应当前 M05 数值，避免同 ID 的不同运行被误接。
        matrix = _indexed(data.matrix, "M05")
        meta = data.metadata.copy()
        meta[config.subject_column] = meta[config.subject_column].astype(str)
        visits = meta.pivot(index=config.subject_column, columns="group", values="sample_id")
        if design == "paired":
            pairs = visits[[reference, target]].dropna()
            diffs = matrix[pairs[target].tolist()].to_numpy(float) - matrix[pairs[reference].tolist()].to_numpy(float)
            expected = pd.Series(pd.DataFrame(diffs).mean(axis=1).to_numpy(), index=matrix.index)
            if "log2fc" not in checked or not np.allclose(checked["log2fc"], expected.loc[checked.index], equal_nan=True, rtol=1e-7, atol=1e-8):
                raise ValueError(_t("M06 log2FC 与当前 M05 配对数据不一致。", "M06 log2FC does not match the current M05 paired data."))
            count = pd.Series(np.isfinite(diffs).sum(axis=1), index=matrix.index)
            if "n_pairs" not in checked or not np.array_equal(checked["n_pairs"], count.loc[checked.index]):
                raise ValueError(_t("M06 配对人数与当前 M05 不一致。", "M06 pair counts do not match the current M05."))
            raw = _indexed(data.raw_matrix, "M05 raw").loc[matrix.index]
            detection_limit = data.qc_report.get("config", {}).get("detection_limit", 0)
            raw_reference = raw[pairs[reference].tolist()].to_numpy(float)
            raw_target = raw[pairs[target].tolist()].to_numpy(float)
            pre_count = pd.Series(((raw_reference > detection_limit) & (raw_target > detection_limit)).sum(axis=1), index=matrix.index)
            checked["n_pairs_before_imputation"] = pre_count.loc[checked.index]
        else:
            complete_visits = visits[list(config.groups)].dropna()
            cube = np.stack([matrix[complete_visits[g].tolist()].to_numpy(float) for g in config.groups], axis=2)
            complete_values = np.isfinite(cube).all(axis=2)
            counts = pd.Series(complete_values.sum(axis=1), index=matrix.index)
            if "n_subjects" not in checked or not np.array_equal(checked["n_subjects"], counts.loc[checked.index]):
                raise ValueError(_t("M06 整体检验人数与当前 M05 不一致。", "M06 overall test subject counts do not match the current M05."))
            for i, group in enumerate(config.groups):
                means = pd.Series(pd.DataFrame(np.where(complete_values, cube[:, :, i], np.nan)).mean(axis=1).to_numpy(), index=matrix.index)
                col = f"mean_log2__{group}"
                if col not in checked or not np.allclose(checked[col], means.loc[checked.index], equal_nan=True, rtol=1e-7, atol=1e-8):
                    raise ValueError(_t("M06 整体检验均值与当前 M05 不一致。", "M06 overall test means do not match the current M05."))
        for key in STAT_COLUMNS:
            if key not in checked:
                checked[key] = np.nan
        output = checked[["feature_id", *STAT_COLUMNS]].copy()
        output["feature_key"] = data.ion_mode + ":" + output["feature_id"]
        output["analysis_design"] = design
        output["comparison"] = label
        output["reference_group"], output["target_group"] = reference, target
        output["statistical_unit"] = "feature"
        output["fdr_scope"] = f"{data.ion_mode}:{label}:all_testable_input_features"
        output["source_fdr_threshold"] = threshold
        output["source_absolute_log2fc_threshold"] = report.get("thresholds", {}).get("absolute_log2fc", np.nan)
        output["n_pairs_before_imputation"] = checked.get("n_pairs_before_imputation", np.nan)
        rows.append(output.reset_index(drop=True))
    if not rows:
        raise ValueError(_t("每个离子模式至少需要一个全量 M06 结果。", "Each ion mode requires at least one full M06 result."))
    return pd.concat(rows, ignore_index=True)


def _apply_reviews(evidence: pd.DataFrame, reviews: pd.DataFrame | None) -> pd.DataFrame:
    result = evidence.copy().set_index("feature_key", drop=False)
    result["candidate_id"] = "feature:" + result["feature_key"]
    result["grouping_status"] = "unmerged_feature_candidate"
    result["manual_representative"] = False
    result["excluded_by_review"] = False
    result["reviewer"] = ""
    result["reviewed_at"] = ""
    result["review_evidence"] = ""
    if reviews is None or reviews.empty:
        return result.reset_index(drop=True)
    if not set(REVIEW_COLUMNS).issubset(reviews):
        raise ValueError(_t("人工审核表字段不完整；请使用输出的 review_template.csv。", "Manual review table fields are incomplete; use the generated review_template.csv."))
    review = reviews.copy().fillna("")
    review["feature_id"] = review["feature_id"].astype(str)
    review["feature_key"] = review["ion_mode"].astype(str) + ":" + review["feature_id"]
    if review["feature_key"].duplicated().any() or not set(review["feature_key"]).issubset(result.index):
        raise ValueError(_t("人工审核表含重复或不存在的特征。", "Manual review table contains duplicate or missing features."))
    for col in ("representative", "exclude", "standard_supported"):
        review[col] = _bools(review[col], col, allow_missing=True).fillna(False).astype(bool)
    for _, row in review.iterrows():
        if not any(str(row[k]).strip() for k in ("candidate_name", "structure_id", "group_id", "reviewer", "reviewed_at", "evidence")) and not any(row[k] for k in ("representative", "exclude", "standard_supported")):
            continue
        if any(not str(row[k]).strip() for k in ("reviewer", "reviewed_at", "evidence")):
            raise ValueError(_t("人工审核变更必须记录 reviewer、reviewed_at 和 evidence。", "Manual review changes must record reviewer, reviewed_at, and evidence."))
        if pd.isna(pd.to_datetime(row["reviewed_at"], errors="coerce")):
            raise ValueError(_t("reviewed_at 不是有效日期。", "reviewed_at is not a valid date."))
        key = row["feature_key"]
        for col in ("candidate_name", "structure_id"):
            if str(row[col]).strip():
                result.at[key, col] = str(row[col]).strip()
        if row["candidate_name"] or row["structure_id"]:
            result.at[key, "annotation_basis"] = "manual_candidate_reviewed"
        if row["standard_supported"]:
            if not result.at[key, "candidate_name"]:
                raise ValueError(_t("标准品支持声明必须有候选名称。", "Reference-standard support claims require a candidate name."))
            result.at[key, "annotation_basis"] = "standard_support_reported_by_reviewer"
        if str(row["group_id"]).strip():
            result.at[key, "candidate_id"] = "reviewed:" + str(row["group_id"]).strip()
            result.at[key, "grouping_status"] = "reviewer_confirmed_group"
        result.at[key, "manual_representative"] = row["representative"]
        result.at[key, "excluded_by_review"] = row["exclude"]
        result.at[key, "reviewer"] = row["reviewer"]
        result.at[key, "reviewed_at"] = row["reviewed_at"]
        result.at[key, "review_evidence"] = row["evidence"]
    for _, group in result.groupby("candidate_id", sort=False):
        structures = set(group["structure_id"]) - {""}
        if len(structures) > 1:
            raise ValueError(_t("人工合并组仍含冲突的结构标识；请先解决结构歧义。", "Manually merged groups still contain conflicting structure identifiers; resolve structural ambiguity first."))
        if group["manual_representative"].sum() > 1:
            raise ValueError(_t("一个候选组只能指定一个代表特征。", "Each candidate group can designate only one representative feature."))
        if (group["manual_representative"] & group["excluded_by_review"]).any():
            raise ValueError(_t("排除特征不能指定为代表。", "Excluded features cannot be designated as representatives."))
    return result.reset_index(drop=True)


def _suggestions(evidence: pd.DataFrame, config: SummaryConfig) -> pd.DataFrame:
    rows = []
    # 仅候选关系，不据此合并。RT 不可用时不生成关系。
    eligible = evidence[evidence["structure_id"].ne("")].copy()
    eligible["rt"] = pd.to_numeric(eligible.get("Average Rt(min)", pd.Series(index=eligible.index, dtype=float)), errors="coerce")
    for structure, group in eligible.groupby("structure_id", sort=True):
        records = group.dropna(subset=["rt"]).sort_values("rt").to_dict("records")
        for i, left in enumerate(records):
            for right in records[i + 1:]:
                difference = right["rt"] - left["rt"]
                if difference > config.suggestion_rt_tolerance:
                    break
                rows.append({"feature_key_1": left["feature_key"], "feature_key_2": right["feature_key"],
                             "structure_id": structure, "rt_difference": difference,
                             "adduct_1": left.get("Adduct type", ""), "adduct_2": right.get("Adduct type", ""),
                             "status": "suggestion_only_not_merged",
                             "reason": "same_structure_and_nearby_rt;requires_peak_and_ion_evidence_review"})
    return pd.DataFrame(rows, columns=SUGGESTION_COLUMNS)


def _representatives(evidence: pd.DataFrame) -> pd.DataFrame:
    result = evidence.copy()
    rank = {"standard_support_reported_by_reviewer": 0, "library_msms_supported": 1,
            "manual_candidate_reviewed": 2, "named_without_msms_support": 3,
            "non_msms_candidate": 4, "unknown": 5, "annotation_conflict": 6}
    result["_annotation_rank"] = result["annotation_basis"].map(rank)
    result["_quant_rank"] = result["quantification_status"].ne("eligible_continuous").astype(int)
    result["_sn"] = pd.to_numeric(result.get("S/N average", pd.Series(0., index=result.index)), errors="coerce").fillna(0)
    candidates = result[~result["excluded_by_review"]].sort_values(
        ["candidate_id", "manual_representative", "_quant_rank", "pre_imputation_missing_fraction", "_annotation_rank", "_sn", "feature_key"],
        ascending=[True, False, True, True, True, False, True], kind="stable")
    selected = candidates.drop_duplicates("candidate_id")["feature_key"]
    result["is_representative"] = result["feature_key"].isin(selected)
    return result.drop(columns=["_annotation_rank", "_quant_rank", "_sn"])


def _trend(row: pd.Series, groups: tuple[str, ...]) -> str:
    values = pd.to_numeric(row[[f"mean_log2__{g}" for g in groups]], errors="coerce").to_numpy(float)
    if not np.isfinite(values).all():
        return "not_available"
    differences = np.diff(values)
    if (differences > 0).all():
        return "increasing_means"
    if (differences < 0).all():
        return "decreasing_means"
    if differences[0] > 0 and differences[1] < 0:
        return "rise_then_fall_means"
    if differences[0] < 0 and differences[1] > 0:
        return "fall_then_rise_means"
    return "equal_or_partly_equal_means"


def run_metabolite_summary(
    modes: list[ModeInput], config: SummaryConfig | None = None,
    reviews: pd.DataFrame | None = None, progress_callback: Callable[[str], None] | None = None,
) -> SummaryResult:
    """整理全部输入特征；显著性仅沿用源 M06，候选数量不等于唯一代谢物数量。"""
    config = config or SummaryConfig()
    progress = progress_callback or (lambda _: None)
    if not modes or len({m.ion_mode for m in modes}) != len(modes):
        raise ValueError(_t("必须提供至少一个模式，且模式不可重复。", "Provide at least one mode, and modes cannot be duplicated."))
    evidence_parts, long_parts, stats_parts = [], [], []
    subject_sets = []
    warnings = [
        _t("P/FDR 沿用特征层面的 M06 结果；未计算代谢物层面或跨比较联合 FDR。", "P/FDR values reuse feature-level M06 results; metabolite-level or cross-comparison combined FDR was not computed."),
        _t("插补前非缺失不等于原始峰检测成功；新版保留原生检出标记，旧版不能还原 gap filling。", "Non-missing before imputation does not equal native peak detection; new versions keep native detection flags, while legacy versions cannot recover gap filling."),
        _t("丰度和倍数均为预处理后的相对信号；趋势标签为描述性均值趋势。", "Abundance and fold change are relative signals after preprocessing; trend labels describe mean trends."),
        _t("人工标准品支持声明按审核表记录，软件不独立核实实验凭据。", "Manual reference-standard support claims are recorded from the review table; the software does not independently verify experimental evidence."),
    ]
    for data in modes:
        progress(_t(f"{data.ion_mode}：校验输入与整理特征证据", f"{data.ion_mode}: validating inputs and organizing feature evidence"))
        evidence, long, meta = _prepare_mode(data, config)
        subject_sets.append(set(zip(meta[config.subject_column], meta["group"])))
        stats = _statistics(data, evidence, config)
        for g1, g2 in combinations(config.groups, 2):
            if f"{g2}_vs_{g1}" not in set(stats["comparison"]):
                warnings.append(_t(f"{data.ion_mode} 未提供 {g2}_vs_{g1}；该阶段统计支持留空。", f"{data.ion_mode} did not provide {g2}_vs_{g1}; statistical support for this stage is left blank."))
        if "overall" not in set(stats["comparison"]):
            warnings.append(_t(f"{data.ion_mode} 未提供三时间点整体检验；不声称已确认总体时间效应。", f"{data.ion_mode} did not provide a three-timepoint overall test; no overall time effect is claimed."))
        if "time_year" not in meta or meta["time_year"].isna().any():
            warnings.append(_t(f"{data.ion_mode} 实际年份未完整记录；仅按指定组别顺序描述。", f"{data.ion_mode} actual years are not fully recorded; descriptions follow the specified group order only."))
        if not evidence["qc_filter_status"].eq("enabled").all():
            warnings.append(_t(f"{data.ion_mode} QC 过滤未全部启用或未记录；不将其标为 QC 合格。", f"{data.ion_mode} QC filters were not fully enabled or recorded; this is not marked as QC-passed."))
        evidence_parts.append(evidence)
        long_parts.append(long)
        stats_parts.append(stats)
    if any(s != subject_sets[0] for s in subject_sets[1:]):
        raise ValueError(_t("POS/NEG 人员与时间点集合不同，不能作为同一纵向队列汇总。", "POS/NEG subject and timepoint sets differ; they cannot be summarized as the same longitudinal cohort."))
    evidence = pd.concat(evidence_parts, ignore_index=True)
    statistics = pd.concat(stats_parts, ignore_index=True)
    long = pd.concat(long_parts, ignore_index=True)
    progress(_t(f"审核与代表特征选择：{len(evidence)} 个特征", f"Review and representative selection: {len(evidence)} features"))
    evidence = _representatives(_apply_reviews(evidence, reviews))
    significant = statistics.groupby("feature_key")["significant"].any()
    evidence["any_source_significant"] = evidence["feature_key"].map(significant).fillna(False).astype(bool)
    evidence["descriptive_pattern"] = evidence.apply(_trend, axis=1, groups=config.groups)
    evidence["interpretation_priority"] = np.where(
        evidence["quantification_status"].eq("eligible_continuous") & evidence["annotation_basis"].isin(
            ["library_msms_supported", "standard_support_reported_by_reviewer"]) & ~evidence["excluded_by_review"],
        "priority_candidate", "exploratory_or_review")
    progress(_t("生成归组建议、变化表与人工审核清单", "Generating grouping suggestions, change tables, and manual review checklist"))
    suggestions = _suggestions(evidence, config)
    mapping_columns = ["candidate_id", "candidate_name", "structure_id", "feature_key", "ion_mode", "feature_id",
                       "is_representative", "excluded_by_review", "grouping_status", "reviewer", "reviewed_at", "review_evidence"]
    mapping = evidence[mapping_columns].copy()
    representatives = evidence[evidence["is_representative"]].copy()
    # 谱图全文只存 feature_evidence，避免在每个比较中反复复制大段谱峰字符串。
    representatives = representatives.drop(columns=[c for c in ("MS1 isotopic spectrum", "MS/MS spectrum") if c in representatives])
    changes = representatives.merge(statistics.drop(columns="feature_id"), on="feature_key", validate="one_to_many")
    active = evidence[~evidence["excluded_by_review"]]
    group_significant = active.groupby("candidate_id")["any_source_significant"].any()
    changes["any_member_source_significant"] = changes["candidate_id"].map(group_significant)
    # 不将支持离子的最小 P/FDR 转移给代表特征；冲突只作为审核标记。
    joined = statistics.merge(active[["feature_key", "candidate_id"]], on="feature_key", validate="many_to_one")
    finite = joined[joined["log2fc"].notna()]
    directions = finite.groupby(["candidate_id", "comparison"])["log2fc"].agg(["min", "max"])
    conflict_keys = set(directions[(directions["min"] < 0) & (directions["max"] > 0)].index)
    changes["member_direction_conflict"] = [
        (c, x) in conflict_keys for c, x in zip(changes["candidate_id"], changes["comparison"])]
    conflicting_candidates = {candidate for candidate, _ in conflict_keys}
    changes.loc[changes["candidate_id"].isin(conflicting_candidates), "interpretation_priority"] = "exploratory_or_review"
    queue = []
    for row in evidence.to_dict("records"):
        reasons = [r for r in row["quality_flags"].split(";") if r]
        if row["annotation_basis"] not in {"library_msms_supported", "standard_support_reported_by_reviewer"}:
            reasons.append(row["annotation_basis"])
        if row["excluded_by_review"]:
            reasons.append("excluded_by_reviewer")
        for reason in reasons:
            queue.append({"feature_key": row["feature_key"], "candidate_id": row["candidate_id"],
                          "reason": reason, "detail": _t("保留原统计结果；需结合原始色谱、谱图及审核证据解释。", "Original statistics are retained; interpretation requires raw chromatography, spectra, and review evidence.")})
    for candidate, comparison in sorted(conflict_keys):
        queue.append({"feature_key": "", "candidate_id": candidate, "reason": "member_direction_conflict",
                      "detail": comparison})
    long = long.merge(mapping[["feature_key", "candidate_id", "candidate_name", "is_representative", "excluded_by_review"]],
                      on="feature_key", validate="many_to_one")
    tables = {"feature_evidence": evidence, "feature_statistics": statistics,
              "metabolite_feature_map": mapping, "grouping_suggestions": suggestions,
              "metabolite_changes": changes,
              "significant_metabolite_candidates": changes[changes["significant"].fillna(False)].copy(),
              "metabolite_abundance_long": long,
              "review_queue": pd.DataFrame(queue, columns=REVIEW_QUEUE_COLUMNS),
              "review_template": pd.DataFrame(columns=REVIEW_COLUMNS)}
    summary = {"input_features": len(evidence), "source_significant_features": int(evidence["any_source_significant"].sum()),
               "candidate_groups": int(evidence["candidate_id"].nunique()),
               "representative_features": len(representatives),
               "excluded_by_review_features": int(evidence["excluded_by_review"].sum()),
               "named_candidate_groups": int(representatives.loc[representatives["candidate_name"].ne(""), "candidate_id"].nunique()),
               "significant_representative_candidates": int(changes.loc[changes["significant"].fillna(False), "candidate_id"].nunique()),
               "priority_significant_candidates": int(changes.loc[changes["significant"].fillna(False) & changes["interpretation_priority"].eq("priority_candidate"), "candidate_id"].nunique()),
               "grouping_suggestions": len(suggestions), "review_items": len(queue)}
    return SummaryResult(tables, {"success": True, "pipeline": "metabolite_evidence_summary", "schema_version": 1,
                                 "summary": summary, "statistical_unit": "feature",
                                 "unique_confirmed_metabolite_count": None,
                                 "grouping_policy": "singletons_unless_explicitly_reviewed",
                                 "representative_policy": "manual_then_quality_missingness_annotation_sn_stable_id;no_p_value_selection",
                                 "historical_input_identity": "legacy_M06_has_no_input_hash;configuration_ID_and_effect_checks_only",
                                 "warnings": warnings})
