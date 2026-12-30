"""M06 三时间点重复测量 ANOVA 与 GG 校正。

按 feature 使用完整人员；F、偏 eta² 和 GG epsilon 使用标准平方和/协方差公式。
参考：https://pingouin-stats.org/generated/pingouin.rm_anova.html
      https://pingouin-stats.org/generated/pingouin.epsilon.html
不执行两两比较、趋势检验、缺失值填补或仪器漂移校正。
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, fields
from itertools import combinations
from typing import Any, Mapping

import numpy as np
import pandas as pd
from scipy import stats
from scipy.linalg import helmert
from statsmodels.stats.multitest import multipletests

from analysis.differential_inputs import evidence_counts, input_provenance, prepare_evidence
from i18n import t as _t

from analysis.statistics import (
    DifferentialConfig,
    _design_diagnostics,
    _prepare_feature_tables,
    _prepare_metadata,
    _validate_report,
)


@dataclass(frozen=True, slots=True)
class RepeatedMeasuresConfig:
    """整体检验使用独立配置，拒绝误用两两比较的 FC 阈值等参数。"""

    groups: tuple[str, ...] = ()
    analysis_design: str = "repeated_measures"
    subject_column: str = "subject_id"
    min_subjects: int = 3
    fdr_threshold: float = 0.05
    small_sample_warning_threshold: int = 5
    allow_legacy: bool = False

    def __post_init__(self) -> None:
        if type(self.allow_legacy) is not bool:
            raise ValueError("allow_legacy must be boolean.")
        if self.analysis_design != "repeated_measures":
            raise ValueError(_t("整体检验要求 analysis_design='repeated_measures'。", "The overall test requires analysis_design='repeated_measures'."))
        if not isinstance(self.groups, (list, tuple)) or len(self.groups) != 3:
            raise ValueError(_t("groups 必须显式指定三个不同的时间点。", "groups must explicitly specify three distinct timepoints."))
        if any(not isinstance(g, str) or not g.strip() for g in self.groups):
            raise ValueError(_t("groups 中的时间点必须为非空字符串。", "Timepoints in groups must be non-empty strings."))
        groups = tuple(g.strip() for g in self.groups)
        if len(set(groups)) != 3:
            raise ValueError(_t("groups 必须指定三个不同的时间点。", "groups must specify three distinct timepoints."))
        object.__setattr__(self, "groups", groups)
        if not isinstance(self.subject_column, str) or not self.subject_column.strip():
            raise ValueError(_t("subject_column 必须为非空字段名。", "subject_column must be a non-empty field name."))
        object.__setattr__(self, "subject_column", self.subject_column.strip())
        for name in ("min_subjects", "small_sample_warning_threshold"):
            count = getattr(self, name)
            if isinstance(count, bool) or not isinstance(count, int) or count < 3:
                raise ValueError(_t(f"{name} 必须为至少 3 的整数。", f"{name} must be an integer of at least 3."))
        if isinstance(self.fdr_threshold, bool) or not 0 < self.fdr_threshold < 1:
            raise ValueError(_t("fdr_threshold 必须位于 0 到 1 之间。", "fdr_threshold must be between 0 and 1."))

    @classmethod
    def from_mapping(cls, values: Mapping[str, Any] | None) -> "RepeatedMeasuresConfig":
        settings = dict(values or {})
        unknown = sorted(set(settings) - {item.name for item in fields(cls)})
        if unknown:
            raise ValueError(_t("整体检验不支持的配置参数：", "Unsupported overall-test configuration parameters: ") + ", ".join(unknown))
        try:
            return cls(**settings)
        except TypeError as exc:
            raise ValueError(_t(f"整体检验配置格式无效：{exc}", f"Invalid overall-test configuration: {exc}")) from exc


@dataclass(slots=True)
class RepeatedMeasuresResult:
    differential_results: pd.DataFrame
    significant_features: pd.DataFrame
    differential_report: dict[str, Any]
    repeated_measures_manifest: pd.DataFrame
    warnings: list[str]


def _match_repeated_subjects(
    metadata: pd.DataFrame, config: RepeatedMeasuresConfig,
) -> pd.DataFrame:
    selected = metadata.loc[metadata["group"].isin(config.groups)]
    wide = selected.pivot(
        index=config.subject_column, columns="group", values="sample_id"
    ).reindex(columns=list(config.groups)).sort_index()
    missing = wide.isna()
    manifest = wide.rename(columns={g: f"sample_id__{g}" for g in config.groups})
    manifest.columns.name = None
    manifest = manifest.rename_axis("subject_id").reset_index()
    manifest["subject_status"] = np.where(missing.any(axis=1), "missing_visits", "complete")
    manifest["missing_groups"] = [
        ";".join(g for g in config.groups if row[g])
        for row in missing.to_dict(orient="records")
    ]
    count = int(manifest["subject_status"].eq("complete").sum())
    if count < config.min_subjects:
        raise ValueError(_t(f"仅有 {count} 名三时间点完整人员；至少需要 {config.min_subjects} 名。", f"Only {count} subjects are complete across all three timepoints; at least {config.min_subjects} are required."))
    return manifest


def _feature_anova(data: np.ndarray, min_subjects: int) -> dict[str, Any]:
    """data 为人员×三个时间点；删除本 feature 任一时间点非有限的人员。"""
    complete = data[np.isfinite(data).all(axis=1)]
    n, k = complete.shape
    row: dict[str, Any] = {
        "n_subjects": n,
        "n_subjects_missing_feature": len(data) - n,
        "f_statistic": np.nan,
        "df_time": float(k - 1),
        "df_error": float((n - 1) * (k - 1)) if n > 1 else np.nan,
        "epsilon_gg": np.nan,
        "df_time_gg": np.nan,
        "df_error_gg": np.nan,
        "p_uncorrected": np.nan,
        "p_gg": np.nan,
        "p_value": np.nan,
        "partial_eta_squared": np.nan,
        "test_status": "insufficient_subjects",
    }
    if n < min_subjects:
        return row

    # 先去除人员基线，再缩放，避免人员间大基线及极小信号导致平方和相消。
    with np.errstate(over="ignore", invalid="ignore"):
        differences = complete - complete[:, [0]]
        scale = float(np.abs(differences).max())
    if not np.isfinite(scale):
        row["test_status"] = "numerical_error"
        return row
    if scale == 0:
        # 每个人三个时间点完全相同：p=1；epsilon 无法估计，不伪造球形性结论。
        row.update(f_statistic=0., p_uncorrected=1., p_gg=1., p_value=1.,
                   partial_eta_squared=0., test_status="constant_equal")
        return row
    within = differences / scale
    within -= within.mean(axis=1, keepdims=True)
    time_mean = within.mean(axis=0)
    residual = within - time_mean
    ss_time = float(n * np.square(time_mean).sum())
    ss_error = float(np.square(residual).sum())
    if ss_error <= 1e-12 * (ss_time + ss_error):
        # 恒定非零时间效应而无误差方差：不制造 F=inf、p=0 的显著结果。
        row["test_status"] = "zero_error_variance"
        return row

    f_value = (ss_time / row["df_time"]) / (ss_error / row["df_error"])
    contrasts = residual @ helmert(k, full=False).T
    covariance = contrasts.T @ contrasts / (n - 1)
    epsilon = float(np.trace(covariance) ** 2 / ((k - 1) * np.square(covariance).sum()))
    epsilon = float(np.clip(epsilon, 1. / (k - 1), 1.))
    df_time_gg, df_error_gg = row["df_time"] * epsilon, row["df_error"] * epsilon
    p_uncorrected = float(stats.f.sf(f_value, row["df_time"], row["df_error"]))
    p_gg = float(stats.f.sf(f_value, df_time_gg, df_error_gg))
    row.update(
        f_statistic=float(f_value), epsilon_gg=epsilon,
        df_time_gg=df_time_gg, df_error_gg=df_error_gg,
        p_uncorrected=p_uncorrected, p_gg=p_gg, p_value=p_gg,
        partial_eta_squared=ss_time / (ss_time + ss_error), test_status="ok",
    )
    return row


def _calculate_statistics(
    values: pd.DataFrame, manifest: pd.DataFrame, config: RepeatedMeasuresConfig,
) -> pd.DataFrame:
    matched = manifest.loc[manifest["subject_status"].eq("complete")]
    cube = np.stack([
        values.loc[:, matched[f"sample_id__{g}"].tolist()].to_numpy(dtype=float)
        for g in config.groups
    ], axis=2)
    rows: list[dict[str, Any]] = []
    for data in cube:
        row = _feature_anova(data, config.min_subjects)
        complete = data[np.isfinite(data).all(axis=1)]
        for i, group in enumerate(config.groups):
            row[f"mean_log2__{group}"] = float(complete[:, i].mean()) if len(complete) else np.nan
            row[f"sd_log2__{group}"] = (
                float(complete[:, i].std(ddof=1)) if len(complete) > 1 else np.nan
            )
        rows.append(row)
    table = pd.DataFrame(rows)
    table["fdr_bh"] = np.nan
    valid = np.isfinite(table["p_value"])
    if valid.any():
        table.loc[valid, "fdr_bh"] = multipletests(table.loc[valid, "p_value"], method="fdr_bh")[1]
    table["significant"] = table["fdr_bh"].le(config.fdr_threshold)
    table["significance_label"] = np.where(table["significant"], "TIME_EFFECT", "NOT_SIGNIFICANT")
    table.loc[~valid, "significance_label"] = "NOT_TESTED"
    return table


def run_repeated_measures_analysis(
    qc_matrix: pd.DataFrame,
    analysis_metadata: pd.DataFrame,
    qc_feature_metrics: pd.DataFrame,
    qc_report: Mapping[str, Any],
    config: RepeatedMeasuresConfig,
    *,
    qc_filtered_raw_matrix: pd.DataFrame | None = None,
    qc_detection_matrix: pd.DataFrame | None = None,
    qc_imputation_mask: pd.DataFrame | None = None,
) -> RepeatedMeasuresResult:
    """检验三个分类时间点总体均值相等；GG 校正后按本次全部有效 feature 做 BH。"""
    # 复用 M06 的数值、人员/访视、技术重复和 log2 输入约束；不运行两两统计。
    contract = DifferentialConfig(analysis_design="paired", subject_column=config.subject_column,
                                  allow_legacy=config.allow_legacy)
    processing = _validate_report(qc_report, contract)
    columns = {str(c) for c in qc_matrix if c not in qc_feature_metrics.columns}
    metadata, _, _ = _prepare_metadata(
        analysis_metadata, columns, config.groups[0], config.groups[1], contract
    )
    missing_groups = set(config.groups) - set(metadata["group"])
    if missing_groups:
        raise ValueError(_t("指定的时间点不存在：", "Specified timepoints are missing: ") + ", ".join(sorted(missing_groups)))
    feature_metadata, values, quality = _prepare_feature_tables(
        qc_matrix, qc_feature_metrics, set(metadata["sample_id"].astype(str))
    )
    evidence = prepare_evidence(
        qc_matrix, values, qc_report, qc_filtered_raw_matrix, qc_detection_matrix, qc_imputation_mask,
    )
    manifest = _match_repeated_subjects(metadata, config)
    table = _calculate_statistics(values, manifest, config)
    matched = manifest.loc[manifest.subject_status.eq("complete")]
    counts, evidence_report = evidence_counts(
        evidence, values, {g: matched[f"sample_id__{g}"].tolist() for g in config.groups}, matched=True,
    )
    results = pd.concat([feature_metadata.reset_index(drop=True), table, counts], axis=1).merge(
        quality, on="feature_id", how="left", validate="one_to_one"
    )
    significant = results.loc[results["significant"]].sort_values(
        "fdr_bh", kind="stable"
    ).reset_index(drop=True)
    complete_count = int(manifest["subject_status"].eq("complete").sum())
    excluded_count = len(manifest) - complete_count
    ignored_groups = sorted(set(metadata["group"]) - set(config.groups))
    warnings = [f"M05: {w}" for w in qc_report.get("warnings", [])]
    if evidence is None:
        warnings.append("Legacy M05 compatibility enabled: native detection and imputation evidence unavailable.")
    if excluded_count:
        warnings.append(_t(f"{excluded_count} 名人员缺少指定时间点访视，已在清单记录并排除。", f"{excluded_count} subjects are missing a specified timepoint visit; recorded in the manifest and excluded."))
    if ignored_groups:
        warnings.append(_t("整体检验未使用时间点：", "Timepoints not used by the overall test: ") + ", ".join(ignored_groups))
    if complete_count <= config.small_sample_warning_threshold:
        warnings.append(_t(f"仅有 {complete_count} 名完整人员，统计功效有限。", f"Only {complete_count} complete subjects; statistical power is limited."))
    if table["n_subjects_missing_feature"].gt(0).any():
        warnings.append(_t("部分 feature 存在非有限值，按 feature 排除任一时间点缺失的人员。", "Some features have non-finite values; subjects missing any timepoint are excluded per feature."))
    if processing.get("imputation") not in {None, "none"}:
        warnings.append(_t("检验使用 M05 填补后的强度；n_subjects 不等于原始三个时间点均检出的人员数。", "The test uses intensities after M05 imputation; n_subjects is not the number of subjects originally detected at all three timepoints."))
    source_config = qc_report.get("config", {})
    if any(source_config.get(key) is False for key in ("apply_qc_detection_filter", "apply_qc_rsd_filter")):
        warnings.append(_t("来源 M05 关闭了部分 QC 过滤；整体显著不代表技术重复性合格。", "Source M05 disabled some QC filters; overall significance does not imply technical reproducibility passed."))
    warnings.append(_t("人员间须独立；需评估残差分布、异常值和缺失机制。GG 校正不解决填补偏差或仪器漂移。", "Subjects must be independent; assess residual distribution, outliers, and missingness mechanisms. GG correction does not fix imputation bias or instrument drift."))
    diagnostics: dict[str, Any] = {"analysis_unit": "subject", "time_factor": "categorical", "pairwise_design_checks": {}}
    selected = metadata.loc[metadata[config.subject_column].isin(
        manifest.loc[manifest["subject_status"].eq("complete"), "subject_id"]
    ) & metadata["group"].isin(config.groups)]
    for a, b in combinations(config.groups, 2):
        diagnostic, notes = _design_diagnostics(selected.loc[selected["group"].isin([a, b])], a, b)
        diagnostic["analysis_unit"] = "subject"
        diagnostic["independent_two_group_assumption"] = False
        diagnostics["pairwise_design_checks"][f"{a} / {b}"] = diagnostic
        warnings.extend(f"{a}/{b}: {note}" for note in notes)
    if not any(d["injection_order_available"] for d in diagnostics["pairwise_design_checks"].values()):
        warnings.append(_t("缺少进样顺序，不能评估时间点与进样顺序混杂。", "Injection order is missing; confounding with timepoint cannot be assessed."))
    if not any(d["batch_available"] for d in diagnostics["pairwise_design_checks"].values()):
        warnings.append(_t("缺少批次信息，不能评估时间点与批次混杂。", "Batch information is missing; confounding with timepoint cannot be assessed."))
    warnings = list(dict.fromkeys(warnings))
    valid_count = int(np.isfinite(table["p_value"]).sum())
    summary = {
        "input_features": len(results), "valid_tests": valid_count,
        "invalid_tests": len(results) - valid_count, "significant_features": len(significant),
        "complete_subjects": complete_count, "excluded_incomplete_subjects": excluded_count,
        "minimum_feature_subjects": int(table["n_subjects"].min()),
        "maximum_feature_subjects": int(table["n_subjects"].max()),
        "test_status_counts": {str(k): int(v) for k, v in table["test_status"].value_counts().items()},
    }
    report = {
        "schema_version": 2,
        "success": True, "pipeline": "differential_analysis", "analysis_design": "repeated_measures",
        "comparison": {"groups": list(config.groups), "ignored_groups": ignored_groups,
                       "null_hypothesis": "equal_population_means_across_three_timepoints",
                       "time_factor": "categorical", "direction": "not_defined_for_omnibus_test"},
        "sample_counts": {g: int(metadata["group"].eq(g).sum()) for g in config.groups},
        "input_provenance": input_provenance(qc_report, processing),
        "quantification_evidence": evidence_report,
        "statistics": {"test": "One-way repeated-measures ANOVA", "sphericity_correction": "Greenhouse-Geisser (always)",
                       "p_value_basis": "p_gg", "multiple_testing": "Benjamini-Hochberg FDR",
                       "fdr_scope": "finite_GG_p_values_across_all_features_in_this_run",
                       "effect_size": "partial_eta_squared", "posthoc_performed": False,
                       "mauchly_test_performed": False,
                       "constant_equal_policy": "p=1; epsilon and corrected df undefined",
                       "zero_error_variance_policy": "nonzero time effect with no error variance is not tested"},
        "repeated_measures": {"subject_column": config.subject_column,
                              "complete_subjects": complete_count, "subjects_in_selected_groups": len(manifest),
                              "visit_missing_policy": "exclude_subject_missing_any_selected_visit",
                              "feature_missing_policy": "listwise_per_feature_on_processed_values",
                              "subject_count_basis": "M05_processed_matrix",
                              "group_summary_basis": "same_complete_subjects_per_feature"},
        "thresholds": {"fdr": config.fdr_threshold, "minimum_subjects_per_feature": config.min_subjects,
                       "fold_change_filter_applied": False},
        "summary": summary, "design_diagnostics": diagnostics, "config": asdict(config), "warnings": warnings,
    }
    return RepeatedMeasuresResult(results, significant, report, manifest, warnings)


__all__ = ["RepeatedMeasuresConfig", "RepeatedMeasuresResult", "run_repeated_measures_analysis"]
