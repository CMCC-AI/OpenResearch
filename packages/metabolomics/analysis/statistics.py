"""M06 独立组与配对设计的差异统计分析。"""

from __future__ import annotations

from dataclasses import asdict, dataclass, field, fields
from typing import Any, Literal, Mapping

from i18n import t as _t

import numpy as np
import pandas as pd
from scipy import stats
from statsmodels.stats.multitest import multipletests

from analysis.differential_inputs import (
    evidence_counts, input_provenance, prepare_evidence, validate_qc_report,
)


@dataclass(frozen=True, slots=True)
class DifferentialConfig:
    """M06 的可复现统计配置。"""

    test_method: Literal["welch_t", "paired_t", "ols_covariate_adjusted"] | None = None
    alternative: Literal["two_sided"] = "two_sided"
    fdr_method: Literal["fdr_bh"] = "fdr_bh"
    fdr_threshold: float = 0.05
    log2fc_threshold: float = float(np.log2(1.5))
    min_samples_per_group: int = 3
    small_sample_warning_threshold: int = 5
    confidence_level: float = 0.95
    effect_size_method: Literal["hedges_g", "cohen_dz"] | None = None
    require_log2_scale: bool = True
    analysis_design: Literal["independent", "paired"] = "independent"
    subject_column: str = "subject_id"
    min_pairs: int = 3
    allow_legacy: bool = False
    covariates: tuple[str, ...] = ()

    def __post_init__(self) -> None:
        if type(self.allow_legacy) is not bool:
            raise ValueError("allow_legacy must be boolean.")
        if self.analysis_design not in {"independent", "paired"}:
            raise ValueError(_t("analysis_design 仅支持 independent/paired。", "analysis_design only supports independent/paired."))
        raw_covs = self.covariates
        if isinstance(raw_covs, str):
            cov_list = [raw_covs.strip()] if raw_covs.strip() else []
        else:
            cov_list = [str(c).strip() for c in (raw_covs or ()) if str(c).strip()]
        reserved = {"sample_id", "group", "biological_id", "sample_type"}
        if any(c in reserved for c in cov_list):
            raise ValueError(_t(f"covariates 不能包含保留字段：{sorted(reserved & set(cov_list))}", f"covariates cannot contain reserved fields: {sorted(reserved & set(cov_list))}"))
        dedup_covs = tuple(dict.fromkeys(cov_list))
        object.__setattr__(self, "covariates", dedup_covs)
        paired = self.analysis_design == "paired"
        if paired and dedup_covs:
            raise ValueError(_t("paired 设计暂不支持协变量调整，请使用 independent 设计或先进行受试者内差值分析。", "Covariate adjustment is not supported for paired designs; use the independent design or compute within-subject differences first."))
        expected_test = "paired_t" if paired else ("ols_covariate_adjusted" if dedup_covs else "welch_t")
        expected_effect = "cohen_dz" if paired else "hedges_g"
        if self.test_method is None:
            object.__setattr__(self, "test_method", expected_test)
        if self.effect_size_method is None:
            object.__setattr__(self, "effect_size_method", expected_effect)
        if self.test_method != expected_test:
            raise ValueError(
                _t(f"设计 {self.analysis_design!r} 要求 test_method={expected_test!r}。", f"Design {self.analysis_design!r} requires test_method={expected_test!r}.")
            )
        if self.effect_size_method != expected_effect:
            raise ValueError(
                _t(f"设计 {self.analysis_design!r} 要求 effect_size_method={expected_effect!r}。", f"Design {self.analysis_design!r} requires effect_size_method={expected_effect!r}.")
            )
        if self.alternative != "two_sided":
            raise ValueError(_t("M06 仅支持 alternative='two_sided'。", "M06 only supports alternative='two_sided'."))
        if self.fdr_method != "fdr_bh":
            raise ValueError(_t("M06 仅支持 fdr_method='fdr_bh'。", "M06 only supports fdr_method='fdr_bh'."))
        if not 0 < self.fdr_threshold < 1:
            raise ValueError(_t("fdr_threshold 必须位于 0 到 1 之间。", "fdr_threshold must be between 0 and 1."))
        if not np.isfinite(self.log2fc_threshold) or self.log2fc_threshold < 0:
            raise ValueError(_t("log2fc_threshold 必须是非负有限数。", "log2fc_threshold must be a non-negative finite number."))
        if self.min_samples_per_group < 2:
            raise ValueError(_t("min_samples_per_group 至少为 2。", "min_samples_per_group must be at least 2."))
        if isinstance(self.min_pairs, bool) or not isinstance(self.min_pairs, int):
            raise ValueError(_t("min_pairs 必须是整数。", "min_pairs must be an integer."))
        if self.min_pairs < 2:
            raise ValueError(_t("min_pairs 至少为 2。", "min_pairs must be at least 2."))
        minimum = self.min_pairs if paired else self.min_samples_per_group
        if self.small_sample_warning_threshold < minimum:
            raise ValueError(_t("small_sample_warning_threshold 不能小于当前设计的最小样本量。", "small_sample_warning_threshold cannot be smaller than the minimum sample size for this design."))
        if not isinstance(self.subject_column, str) or not self.subject_column.strip():
            raise ValueError(_t("subject_column 必须为非空字段名。", "subject_column must be a non-empty field name."))
        object.__setattr__(self, "subject_column", self.subject_column.strip())
        if not 0 < self.confidence_level < 1:
            raise ValueError(_t("confidence_level 必须位于 0 到 1 之间。", "confidence_level must be between 0 and 1."))

    @classmethod
    def from_mapping(
        cls, values: Mapping[str, Any] | None
    ) -> "DifferentialConfig":
        """从字典构造配置，并拒绝未知字段。"""
        if values is None:
            return cls()
        allowed = {item.name for item in fields(cls)}
        unknown = sorted(set(values) - allowed)
        if unknown:
            raise ValueError(_t(f"未知 M06 配置参数：{', '.join(unknown)}", f"Unknown M06 configuration parameters: {', '.join(unknown)}"))
        try:
            return cls(**dict(values))
        except TypeError as exc:
            raise ValueError(_t(f"M06 配置格式无效：{exc}", f"Invalid M06 configuration: {exc}")) from exc


@dataclass(slots=True)
class DifferentialResult:
    """M06 算法层返回的内存结果。"""

    differential_results: pd.DataFrame
    significant_features: pd.DataFrame
    differential_report: dict[str, Any]
    warnings: list[str]
    pairing_manifest: pd.DataFrame = field(default_factory=pd.DataFrame)


def _prepare_metadata(
    metadata: pd.DataFrame,
    sample_columns: set[str],
    reference_group: str,
    target_group: str,
    config: DifferentialConfig,
) -> tuple[pd.DataFrame, list[str], list[str]]:
    required = {
        "sample_id",
        "biological_id",
        "group",
        "sample_type",
        "replicate_type",
    }
    missing = sorted(required - set(metadata.columns))
    if missing:
        raise ValueError(
            _t("qc_analysis_metadata 缺少必需字段：", "qc_analysis_metadata is missing required fields: ") + ", ".join(missing)
        )
    if metadata.empty:
        raise ValueError(_t("qc_analysis_metadata 为空。", "qc_analysis_metadata is empty."))

    prepared = metadata.copy()
    prepared["sample_id"] = prepared["sample_id"].astype("string").str.strip()
    prepared["group"] = prepared["group"].astype("string").str.strip()
    prepared["biological_id"] = (
        prepared["biological_id"].astype("string").str.strip()
    )
    prepared["sample_type"] = (
        prepared["sample_type"].astype("string").str.strip().str.lower()
    )
    prepared["replicate_type"] = (
        prepared["replicate_type"].astype("string").str.strip().str.lower()
    )
    if prepared["sample_id"].isna().any() or prepared["sample_id"].eq("").any():
        raise ValueError(_t("qc_analysis_metadata 的 sample_id 不能为空。", "qc_analysis_metadata sample_id cannot be empty."))
    duplicated = prepared.loc[
        prepared["sample_id"].duplicated(), "sample_id"
    ].tolist()
    if duplicated:
        raise ValueError(_t(f"qc_analysis_metadata 的 sample_id 重复：{duplicated}", f"qc_analysis_metadata has duplicate sample_id values: {duplicated}"))
    if not prepared["sample_type"].eq("sample").all():
        raise ValueError(_t("M06 输入元数据只能包含 M05 输出的生物学 Sample。", "M06 input metadata may contain only biological Sample rows output by M05."))
    if prepared["biological_id"].isna().any() or prepared["biological_id"].eq("").any():
        raise ValueError(_t("qc_analysis_metadata 的 biological_id 不能为空。", "qc_analysis_metadata biological_id cannot be empty."))
    duplicated_units = prepared.loc[
        prepared["biological_id"].duplicated(), "biological_id"
    ].tolist()
    if duplicated_units:
        raise ValueError(
            _t("M06 的 biological_id 必须一行一个独立单位；重复值：", "M06 biological_id must identify one independent unit per row; duplicated values: ")
            + ", ".join(map(str, duplicated_units))
        )
    independent_labels = {"biological_unit", "independent", "biological"}
    accepted_labels = (
        independent_labels | {"longitudinal"}
        if config.analysis_design == "paired" else independent_labels
    )
    if not prepared["replicate_type"].isin(accepted_labels).all():
        raise ValueError(
            _t("M06 只接受 biological_unit/independent 等已聚合访视单位；paired 模式额外接受 longitudinal。请先用 M05 聚合技术重复。", "M06 only accepts aggregated visit units such as biological_unit/independent; paired mode additionally accepts longitudinal. Aggregate technical replicates in M05 first.")
        )
    if prepared["group"].isna().any() or prepared["group"].eq("").any():
        raise ValueError(_t("qc_analysis_metadata 的 group 不能为空。", "qc_analysis_metadata group cannot be empty."))
    subject_column = config.subject_column
    if config.analysis_design == "paired":
        if subject_column not in prepared:
            raise ValueError(_t(f"配对设计缺少人员标识字段：{subject_column}", f"Paired design is missing the subject identifier field: {subject_column}"))
        prepared[subject_column] = prepared[subject_column].astype("string").str.strip()
        if prepared[subject_column].isna().any() or prepared[subject_column].eq("").any():
            raise ValueError(_t(f"配对设计的 {subject_column} 不能为空。", f"Paired design {subject_column} cannot be empty."))
        if prepared.duplicated([subject_column, "group"]).any():
            raise ValueError(_t("同一人员、同一时间点只能有一个分析值；请先聚合技术重复。", "Only one analysis value is allowed per subject and timepoint; aggregate technical replicates first."))
    elif subject_column in prepared:
        subjects = prepared[subject_column].astype("string").str.strip()
        usable = subjects.notna() & subjects.ne("")
        if subjects.loc[usable].duplicated().any():
            raise ValueError(_t("独立设计发现重复人员标识；重复测量应使用 paired 模式。", "Duplicate subject identifiers found in an independent design; repeated measures should use paired mode."))

    metadata_ids = set(prepared["sample_id"].astype(str))
    missing_matrix_columns = sorted(metadata_ids - sample_columns)
    extra_matrix_columns = sorted(sample_columns - metadata_ids)
    if missing_matrix_columns or extra_matrix_columns:
        details: list[str] = []
        if missing_matrix_columns:
            details.append(_t("矩阵缺少 ", "Matrix is missing: ") + ", ".join(missing_matrix_columns))
        if extra_matrix_columns:
            details.append(_t("元数据缺少 ", "Metadata is missing: ") + ", ".join(extra_matrix_columns))
        raise ValueError(_t("qc_matrix 与分析元数据样本不一致：", "qc_matrix samples do not match analysis metadata: ") + _t("；", "; ").join(details))

    groups = set(prepared["group"].dropna().astype(str))
    expected_groups = {reference_group, target_group}
    if config.analysis_design == "paired" and not expected_groups.issubset(groups):
        raise ValueError(_t(f"指定的时间点不存在：实际={sorted(groups)}，指定={sorted(expected_groups)}。", f"Specified timepoints are missing: actual={sorted(groups)}, expected={sorted(expected_groups)}."))
    if config.analysis_design == "independent" and groups != expected_groups:
        raise ValueError(
            _t("M06 v1 要求输入恰好包含指定的两个组；", "M06 v1 requires the input to contain exactly the two specified groups; ") + f"actual={sorted(groups)}, expected={sorted(expected_groups)}."
        )
    reference_ids = prepared.loc[
        prepared["group"].eq(reference_group), "sample_id"
    ].astype(str).tolist()
    target_ids = prepared.loc[
        prepared["group"].eq(target_group), "sample_id"
    ].astype(str).tolist()
    for group, identifiers in (
        (reference_group, reference_ids),
        (target_group, target_ids),
    ):
        if config.analysis_design == "independent" and len(identifiers) < config.min_samples_per_group:
            raise ValueError(
                _t(f"组 {group!r} 只有 {len(identifiers)} 个独立样本；至少需要 {config.min_samples_per_group} 个。", f"Group {group!r} has only {len(identifiers)} independent samples; at least {config.min_samples_per_group} are required.")
            )
    return prepared, reference_ids, target_ids


def _validate_report(
    report: Mapping[str, Any], config: DifferentialConfig
) -> dict[str, Any]:
    return validate_qc_report(
        report, allow_legacy=config.allow_legacy, require_log2_scale=config.require_log2_scale,
    )


def _prepare_feature_tables(
    qc_matrix: pd.DataFrame,
    qc_feature_metrics: pd.DataFrame,
    sample_ids: set[str],
) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    if not qc_matrix.columns.is_unique or not qc_feature_metrics.columns.is_unique:
        raise ValueError("M05 feature tables must have unique columns.")
    if "feature_id" not in qc_matrix.columns:
        raise ValueError(_t("qc_matrix 缺少 feature_id。", "qc_matrix is missing feature_id."))
    if "feature_id" not in qc_feature_metrics.columns:
        raise ValueError(_t("qc_feature_metrics 缺少 feature_id。", "qc_feature_metrics is missing feature_id."))
    if qc_matrix.empty:
        raise ValueError(_t("qc_matrix 为空。", "qc_matrix is empty."))
    qc_matrix = qc_matrix.copy()
    qc_feature_metrics = qc_feature_metrics.copy()
    for table in (qc_matrix, qc_feature_metrics):
        table["feature_id"] = table["feature_id"].astype("string").str.strip()
    if (qc_matrix["feature_id"].isna().any() or qc_matrix["feature_id"].eq("").any()
            or qc_matrix["feature_id"].duplicated().any()):
        raise ValueError(_t("qc_matrix 的 feature_id 必须非空且唯一。", "qc_matrix feature_id must be non-empty and unique."))
    if (
        qc_feature_metrics["feature_id"].isna().any()
        or qc_feature_metrics["feature_id"].eq("").any()
        or qc_feature_metrics["feature_id"].duplicated().any()
    ):
        raise ValueError(_t("qc_feature_metrics 的 feature_id 必须非空且唯一。", "qc_feature_metrics feature_id must be non-empty and unique."))

    sample_columns = [column for column in qc_matrix.columns if str(column) in sample_ids]
    feature_columns = [column for column in qc_matrix.columns if column not in sample_columns]
    values = qc_matrix.loc[:, sample_columns].apply(pd.to_numeric, errors="coerce")
    original_missing = qc_matrix.loc[:, sample_columns].isna()
    invalid_numeric = values.isna() & ~original_missing
    if invalid_numeric.any().any():
        invalid_columns = invalid_numeric.columns[invalid_numeric.any()].astype(str).tolist()
        raise ValueError(
            _t("qc_matrix 样本列包含非数值内容：", "qc_matrix sample columns contain non-numeric values: ") + ", ".join(invalid_columns)
        )
    if np.isinf(values.to_numpy(dtype=float)).any():
        raise ValueError(_t("qc_matrix 样本列包含正无穷或负无穷。", "qc_matrix sample columns contain positive or negative infinity."))

    metrics = qc_feature_metrics.copy()
    matrix_ids = set(qc_matrix["feature_id"])
    metric_ids = set(metrics["feature_id"])
    missing_metrics = matrix_ids - metric_ids
    if missing_metrics:
        preview = list(missing_metrics)[:10]
        raise ValueError(_t(f"qc_feature_metrics 缺少 feature_id：{preview}", f"qc_feature_metrics is missing feature_id values: {preview}"))
    quality_names = {
        "biological_detection_rate_max",
        "biological_detection_rate_min",
        "blank_detection_rate",
        "blank_ratio",
        "qc_detection_rate",
        "qc_rsd_percent",
        "retained",
        "removal_reasons",
        "negative_area_count",
        "gap_filled_fraction",
        "abnormal_gap_fill_count",
        "qc_filter_status",
        "review_reason",
    }
    quality_columns = [
        column
        for column in metrics.columns
        if column in quality_names or str(column).startswith("detection_rate__")
    ]
    quality_columns = [
        column for column in quality_columns if column not in feature_columns
    ]
    quality = metrics.loc[:, ["feature_id", *quality_columns]]
    feature_metadata = qc_matrix.loc[:, feature_columns].copy()
    return feature_metadata, values, quality


def _hedges_g(
    target_mean: float,
    reference_mean: float,
    target_sd: float,
    reference_sd: float,
    target_n: int,
    reference_n: int,
) -> float:
    pooled_variance = (
        (target_n - 1) * target_sd**2 + (reference_n - 1) * reference_sd**2
    ) / (target_n + reference_n - 2)
    difference = target_mean - reference_mean
    if pooled_variance == 0:
        return 0.0 if difference == 0 else np.nan
    correction = 1.0 - 3.0 / (4.0 * (target_n + reference_n) - 9.0)
    return float(correction * difference / np.sqrt(pooled_variance))


def _calculate_feature_statistics(
    values: pd.DataFrame,
    reference_ids: list[str],
    target_ids: list[str],
    config: DifferentialConfig,
) -> pd.DataFrame:
    rows: list[dict[str, Any]] = []
    alpha = 1.0 - config.confidence_level
    for _, record in values.iterrows():
        reference = record.loc[reference_ids].dropna().to_numpy(dtype=float)
        target = record.loc[target_ids].dropna().to_numpy(dtype=float)
        reference_n = int(reference.size)
        target_n = int(target.size)
        reference_mean = float(np.mean(reference)) if reference_n else np.nan
        target_mean = float(np.mean(target)) if target_n else np.nan
        reference_sd = float(np.std(reference, ddof=1)) if reference_n >= 2 else np.nan
        target_sd = float(np.std(target, ddof=1)) if target_n >= 2 else np.nan
        log2fc = target_mean - reference_mean
        with np.errstate(over="ignore", invalid="ignore"):
            fold_change = float(np.exp2(log2fc)) if np.isfinite(log2fc) else np.nan

        statistic = np.nan
        p_value = np.nan
        standard_error = np.nan
        degrees_of_freedom = np.nan
        ci_low = np.nan
        ci_high = np.nan
        effect_size = np.nan
        status = "ok"
        if min(reference_n, target_n) < config.min_samples_per_group:
            status = "insufficient_samples"
        elif reference_sd == 0 and target_sd == 0:
            if np.isclose(reference_mean, target_mean, rtol=1e-12, atol=1e-12):
                statistic = 0.0
                p_value = 1.0
                standard_error = 0.0
                ci_low = log2fc
                ci_high = log2fc
                effect_size = 0.0
                status = "constant_equal"
            else:
                status = "zero_variance_both"
        else:
            reference_term = reference_sd**2 / reference_n
            target_term = target_sd**2 / target_n
            variance_sum = reference_term + target_term
            denominator = (
                reference_term**2 / (reference_n - 1)
                + target_term**2 / (target_n - 1)
            )
            standard_error = float(np.sqrt(variance_sum))
            degrees_of_freedom = float(variance_sum**2 / denominator)
            statistic = float(log2fc / standard_error)
            p_value = float(
                2.0 * stats.t.sf(abs(statistic), degrees_of_freedom)
            )
            critical = float(
                stats.t.ppf(1.0 - alpha / 2.0, degrees_of_freedom)
            )
            ci_low = float(log2fc - critical * standard_error)
            ci_high = float(log2fc + critical * standard_error)
            effect_size = _hedges_g(
                target_mean,
                reference_mean,
                target_sd,
                reference_sd,
                target_n,
                reference_n,
            )

        if log2fc > 0:
            direction = "UP"
        elif log2fc < 0:
            direction = "DOWN"
        else:
            direction = "NO_CHANGE"
        rows.append(
            {
                "n_reference": reference_n,
                "n_target": target_n,
                "mean_reference_log2": reference_mean,
                "mean_target_log2": target_mean,
                "sd_reference_log2": reference_sd,
                "sd_target_log2": target_sd,
                "log2fc": log2fc,
                "fold_change": fold_change,
                "standard_error": standard_error,
                "ci_lower_log2fc": ci_low,
                "ci_upper_log2fc": ci_high,
                "welch_t": statistic,
                "welch_df": degrees_of_freedom,
                "p_value": p_value,
                "hedges_g": effect_size,
                "effect_direction": direction,
                "test_status": status,
            }
        )
    return pd.DataFrame(rows)



def _calculate_covariate_adjusted_statistics(
    values: pd.DataFrame,
    metadata: pd.DataFrame,
    reference_ids: list[str],
    target_ids: list[str],
    config: DifferentialConfig,
) -> pd.DataFrame:
    """Fit per-feature OLS: y ~ 1 + group_target + covariates."""
    import statsmodels.api as sm

    meta_idx = metadata.set_index("sample_id")
    sample_order = reference_ids + target_ids
    missing_covs = [c for c in config.covariates if c not in meta_idx.columns]
    if missing_covs:
        raise ValueError(_t(f"元数据缺少指定的协变量列：{', '.join(missing_covs)}", f"Metadata is missing specified covariate columns: {', '.join(missing_covs)}"))
    base_design = pd.DataFrame(index=sample_order)
    base_design["__group_target"] = [0.0] * len(reference_ids) + [1.0] * len(target_ids)
    for cov in config.covariates:
        series = meta_idx.loc[sample_order, cov]
        num = pd.to_numeric(series, errors="coerce")
        if num.notna().all():
            base_design[f"cov__{cov}"] = num.to_numpy(dtype=float)
        else:
            dummies = pd.get_dummies(series.astype(str).str.strip(), prefix=f"cov__{cov}", drop_first=True, dtype=float)
            for col in dummies.columns:
                base_design[col] = dummies[col].to_numpy(dtype=float)

    rows: list[dict[str, Any]] = []
    alpha = 1.0 - config.confidence_level
    for _, record in values.iterrows():
        reference = record.loc[reference_ids].dropna().to_numpy(dtype=float)
        target = record.loc[target_ids].dropna().to_numpy(dtype=float)
        ref_n, tgt_n = int(reference.size), int(target.size)
        ref_mean = float(np.mean(reference)) if ref_n else np.nan
        tgt_mean = float(np.mean(target)) if tgt_n else np.nan
        ref_sd = float(np.std(reference, ddof=1)) if ref_n >= 2 else np.nan
        tgt_sd = float(np.std(target, ddof=1)) if tgt_n >= 2 else np.nan
        hedges = _hedges_g(tgt_mean, ref_mean, tgt_sd, ref_sd, tgt_n, ref_n) if min(ref_n, tgt_n) >= 2 else np.nan

        y = pd.to_numeric(record.loc[sample_order], errors="coerce").to_numpy(dtype=float)
        valid = np.isfinite(y) & np.all(np.isfinite(base_design.to_numpy(dtype=float)), axis=1)
        x_df = base_design.loc[valid]
        yv = y[valid]
        n_ref_v = int((x_df["__group_target"] == 0.0).sum())
        n_tgt_v = int((x_df["__group_target"] == 1.0).sum())

        log2fc = np.nan
        fold_change = np.nan
        statistic = np.nan
        df_resid = np.nan
        p_value = np.nan
        standard_error = np.nan
        ci_low = np.nan
        ci_high = np.nan
        status = "ok"

        if min(n_ref_v, n_tgt_v) < config.min_samples_per_group:
            status = "insufficient_samples"
        elif np.ptp(yv) == 0:
            log2fc, fold_change, statistic, p_value, standard_error = 0.0, 1.0, 0.0, 1.0, 0.0
            ci_low = ci_high = 0.0
            df_resid = float(max(0, len(yv) - x_df.shape[1] - 1))
            status = "constant_equal"
        else:
            x_mat = sm.add_constant(x_df, has_constant="add")
            if x_mat.shape[0] <= x_mat.shape[1] + 1 or np.linalg.matrix_rank(x_mat.to_numpy(dtype=float)) < x_mat.shape[1]:
                status = "collinear_design"
            else:
                fit = sm.OLS(yv, x_mat).fit()
                coef = float(fit.params["__group_target"])
                se = float(fit.bse["__group_target"])
                t_val = float(fit.tvalues["__group_target"])
                pv = float(fit.pvalues["__group_target"])
                ci = fit.conf_int(alpha=alpha).loc["__group_target"]
                log2fc = coef
                with np.errstate(over="ignore", invalid="ignore"):
                    fold_change = float(np.exp2(log2fc)) if np.isfinite(log2fc) else np.nan
                standard_error = se
                statistic = t_val
                df_resid = float(fit.df_resid)
                p_value = pv
                ci_low, ci_high = float(ci.iloc[0]), float(ci.iloc[1])

        direction = "UP" if (np.isfinite(log2fc) and log2fc > 0) else ("DOWN" if (np.isfinite(log2fc) and log2fc < 0) else "NO_CHANGE")
        rows.append({
            "n_reference": n_ref_v,
            "n_target": n_tgt_v,
            "mean_reference_log2": ref_mean,
            "mean_target_log2": tgt_mean,
            "sd_reference_log2": ref_sd,
            "sd_target_log2": tgt_sd,
            "log2fc": log2fc,
            "fold_change": fold_change,
            "standard_error": standard_error,
            "ci_lower_log2fc": ci_low,
            "ci_upper_log2fc": ci_high,
            "ols_t": statistic,
            "ols_df": df_resid,
            "p_value": p_value,
            "hedges_g": hedges,
            "effect_direction": direction,
            "test_status": status,
        })
    return pd.DataFrame(rows)


def _match_subject_pairs(
    metadata: pd.DataFrame,
    reference_group: str,
    target_group: str,
    config: DifferentialConfig,
) -> pd.DataFrame:
    """按人员标识连接访视；保留未匹配人员，便于审计。"""
    column = config.subject_column
    reference = metadata.loc[
        metadata["group"].eq(reference_group), [column, "sample_id"]
    ].rename(columns={column: "subject_id", "sample_id": "reference_sample_id"})
    target = metadata.loc[
        metadata["group"].eq(target_group), [column, "sample_id"]
    ].rename(columns={column: "subject_id", "sample_id": "target_sample_id"})
    pairs = reference.merge(target, on="subject_id", how="outer", validate="one_to_one")
    pairs = pairs.sort_values("subject_id", kind="stable").reset_index(drop=True)
    pairs["reference_group"] = reference_group
    pairs["target_group"] = target_group
    pairs["pair_status"] = "matched"
    pairs["exclusion_reason"] = ""
    missing_reference = pairs["reference_sample_id"].isna()
    missing_target = pairs["target_sample_id"].isna()
    pairs.loc[missing_reference, "pair_status"] = "missing_reference_visit"
    pairs.loc[missing_reference, "exclusion_reason"] = f"missing_{reference_group}_visit"
    pairs.loc[missing_target, "pair_status"] = "missing_target_visit"
    pairs.loc[missing_target, "exclusion_reason"] = f"missing_{target_group}_visit"
    matched_count = int(pairs["pair_status"].eq("matched").sum())
    if matched_count < config.min_pairs:
        raise ValueError(
            _t(f"仅有 {matched_count} 个完整配对；至少需要 {config.min_pairs} 对。", f"Only {matched_count} complete pairs found; at least {config.min_pairs} are required.")
        )
    return pairs.loc[:, [
        "subject_id", "reference_group", "target_group",
        "reference_sample_id", "target_sample_id", "pair_status", "exclusion_reason",
    ]]


def _calculate_paired_statistics(
    values: pd.DataFrame,
    reference_ids: list[str],
    target_ids: list[str],
    config: DifferentialConfig,
) -> pd.DataFrame:
    """对已按人员对应的两列列表计算双侧配对 t 检验。"""
    rows: list[dict[str, Any]] = []
    alpha = 1.0 - config.confidence_level
    for _, record in values.iterrows():
        reference = record.loc[reference_ids].to_numpy(dtype=float, na_value=np.nan)
        target = record.loc[target_ids].to_numpy(dtype=float, na_value=np.nan)
        usable = np.isfinite(reference) & np.isfinite(target)
        reference, target = reference[usable], target[usable]
        differences = target - reference
        count = int(differences.size)
        log2fc = float(differences.mean()) if count else np.nan
        sd_difference = float(differences.std(ddof=1)) if count >= 2 else np.nan
        statistic = p_value = standard_error = degrees = np.nan
        ci_low = ci_high = effect_size = np.nan
        status = "ok"
        if count < config.min_pairs:
            status = "insufficient_pairs"
        elif sd_difference == 0:
            if log2fc == 0:
                statistic, p_value, standard_error, effect_size = 0.0, 1.0, 0.0, 0.0
                degrees = float(count - 1)
                ci_low = ci_high = 0.0
                status = "constant_equal"
            else:
                status = "zero_variance_differences"
        else:
            standard_error = float(sd_difference / np.sqrt(count))
            degrees = float(count - 1)
            statistic = float(log2fc / standard_error)
            p_value = float(2.0 * stats.t.sf(abs(statistic), degrees))
            critical = float(stats.t.ppf(1.0 - alpha / 2.0, degrees))
            ci_low = float(log2fc - critical * standard_error)
            ci_high = float(log2fc + critical * standard_error)
            effect_size = float(log2fc / sd_difference)
        with np.errstate(over="ignore", invalid="ignore"):
            fold_change = float(np.exp2(log2fc)) if np.isfinite(log2fc) else np.nan
        rows.append({
            "n_pairs": count,
            "n_reference": count,
            "n_target": count,
            "n_pairs_missing_feature": int(len(reference_ids) - count),
            "mean_reference_log2": float(reference.mean()) if count else np.nan,
            "mean_target_log2": float(target.mean()) if count else np.nan,
            "sd_reference_log2": float(reference.std(ddof=1)) if count >= 2 else np.nan,
            "sd_target_log2": float(target.std(ddof=1)) if count >= 2 else np.nan,
            "sd_difference_log2": sd_difference,
            "log2fc": log2fc,
            "fold_change": fold_change,
            "standard_error": standard_error,
            "ci_lower_log2fc": ci_low,
            "ci_upper_log2fc": ci_high,
            "paired_t": statistic,
            "paired_df": degrees,
            "p_value": p_value,
            "cohen_dz": effect_size,
            "effect_direction": (
                "UNAVAILABLE" if not np.isfinite(log2fc)
                else "UP" if log2fc > 0 else "DOWN" if log2fc < 0 else "NO_CHANGE"
            ),
            "test_status": status,
        })
    return pd.DataFrame(rows)

def _add_multiple_testing(
    statistics_table: pd.DataFrame, config: DifferentialConfig
) -> pd.DataFrame:
    output = statistics_table.copy()
    output["fdr_bh"] = np.nan
    valid = np.isfinite(output["p_value"].to_numpy(dtype=float))
    if valid.any():
        output.loc[valid, "fdr_bh"] = multipletests(
            output.loc[valid, "p_value"].to_numpy(dtype=float),
            method="fdr_bh",
        )[1]
    output["significant"] = (
        output["fdr_bh"].le(config.fdr_threshold)
        & output["log2fc"].abs().ge(config.log2fc_threshold)
        & output["test_status"].isin({"ok", "constant_equal"})
    )
    output["significance_label"] = "NS"
    output.loc[
        output["significant"] & output["log2fc"].gt(0), "significance_label"
    ] = "UP"
    output.loc[
        output["significant"] & output["log2fc"].lt(0), "significance_label"
    ] = "DOWN"
    return output


def _design_diagnostics(
    metadata: pd.DataFrame,
    reference_group: str,
    target_group: str,
) -> tuple[dict[str, Any], list[str]]:
    warnings: list[str] = []
    diagnostics: dict[str, Any] = {
        "analysis_unit": "independent_biological_unit",
        "independent_two_group_assumption": True,
        "injection_order_available": False,
        "injection_order_group_ranges": {},
        "injection_order_separated_by_group": None,
        "batch_available": False,
        "batch_group_confounded": None,
    }
    if "injection_order" in metadata:
        orders = pd.to_numeric(metadata["injection_order"], errors="coerce")
        if orders.notna().any():
            diagnostics["injection_order_available"] = True
            ranges: dict[str, dict[str, float]] = {}
            for group in (reference_group, target_group):
                group_orders = orders.loc[metadata["group"].eq(group)].dropna()
                if not group_orders.empty:
                    ranges[group] = {
                        "min": float(group_orders.min()),
                        "max": float(group_orders.max()),
                        "median": float(group_orders.median()),
                    }
            diagnostics["injection_order_group_ranges"] = ranges
            if len(ranges) == 2:
                reference_range = ranges[reference_group]
                target_range = ranges[target_group]
                separated = (
                    reference_range["max"] < target_range["min"]
                    or target_range["max"] < reference_range["min"]
                )
                diagnostics["injection_order_separated_by_group"] = separated
                if separated:
                    warnings.append(
                        _t("两个组的进样顺序范围完全分离，组别效应与进样顺序混杂；结果不得直接解释为生物学差异。", "Injection order ranges of the two groups are fully separated, so group effects are confounded with injection order; results must not be interpreted directly as biological differences.")
                    )
    if "batch" in metadata:
        batches = metadata["batch"].astype("string").str.strip()
        usable = batches.notna() & batches.ne("")
        if usable.any():
            diagnostics["batch_available"] = True
            cross = pd.crosstab(metadata.loc[usable, "group"], batches.loc[usable])
            if set(cross.index) == {reference_group, target_group}:
                shared = (cross.gt(0).sum(axis=0) > 1).any()
                diagnostics["batch_group_confounded"] = not bool(shared)
                if not shared and cross.shape[1] > 1:
                    warnings.append(
                        _t("未发现同时包含两个组的 batch，组别与批次可能完全混杂。", "No batch containing both groups was found; group effects may be fully confounded with batch.")
                    )
    return diagnostics, warnings


def run_differential_analysis(
    qc_matrix: pd.DataFrame,
    analysis_metadata: pd.DataFrame,
    qc_feature_metrics: pd.DataFrame,
    qc_report: Mapping[str, Any],
    reference_group: str,
    target_group: str,
    config: DifferentialConfig | None = None,
    *,
    qc_filtered_raw_matrix: pd.DataFrame | None = None,
    qc_detection_matrix: pd.DataFrame | None = None,
    qc_imputation_mask: pd.DataFrame | None = None,
) -> DifferentialResult:
    """执行一个独立组或配对比较；BH-FDR 范围为本次比较的有效 feature。"""
    selected_config = config or DifferentialConfig()
    paired = selected_config.analysis_design == "paired"
    reference_group, target_group = str(reference_group).strip(), str(target_group).strip()
    if not reference_group or not target_group:
        raise ValueError(_t("reference_group 和 target_group 不能为空。", "reference_group and target_group cannot be empty."))
    if reference_group == target_group:
        raise ValueError(_t("reference_group 和 target_group 必须不同。", "reference_group and target_group must be different."))
    processing = _validate_report(qc_report, selected_config)
    candidate_sample_columns = {
        str(column) for column in qc_matrix.columns if column not in qc_feature_metrics.columns
    }
    metadata, reference_ids, target_ids = _prepare_metadata(
        analysis_metadata, candidate_sample_columns, reference_group, target_group,
        selected_config,
    )
    # 先识别源数据的全部测定列，避免第三组或未匹配访视被误当成 feature metadata。
    source_ids = set(metadata["sample_id"].astype(str))
    feature_metadata, values, quality = _prepare_feature_tables(
        qc_matrix, qc_feature_metrics, source_ids
    )
    values.columns = values.columns.astype(str)
    evidence = prepare_evidence(
        qc_matrix, values, qc_report, qc_filtered_raw_matrix, qc_detection_matrix, qc_imputation_mask,
    )
    source_counts = {
        reference_group: len(reference_ids), target_group: len(target_ids),
    }
    pairing_manifest = pd.DataFrame()
    ignored_groups = sorted(set(metadata["group"].astype(str)) - {reference_group, target_group})
    if paired:
        pairing_manifest = _match_subject_pairs(
            metadata, reference_group, target_group, selected_config
        )
        matched = pairing_manifest.loc[pairing_manifest["pair_status"].eq("matched")]
        reference_ids = matched["reference_sample_id"].astype(str).tolist()
        target_ids = matched["target_sample_id"].astype(str).tolist()
        statistics_table = _calculate_paired_statistics(
            values, reference_ids, target_ids, selected_config
        )
    elif selected_config.covariates:
        statistics_table = _calculate_covariate_adjusted_statistics(
            values, metadata, reference_ids, target_ids, selected_config
        )
    else:
        statistics_table = _calculate_feature_statistics(
            values, reference_ids, target_ids, selected_config
        )
    statistics_table = _add_multiple_testing(statistics_table, selected_config)
    counts, evidence_report = evidence_counts(
        evidence, values, {reference_group: reference_ids, target_group: target_ids}, matched=paired,
    )
    results = pd.concat(
        [feature_metadata.reset_index(drop=True), statistics_table, counts], axis=1
    ).merge(quality, on="feature_id", how="left", validate="one_to_one")
    significant = results.loc[results["significant"]].copy()
    if not significant.empty:
        significant = significant.sort_values(
            ["fdr_bh", "log2fc"], ascending=[True, False], kind="stable"
        ).reset_index(drop=True)

    warnings = [f"M05: {message}" for message in qc_report.get("warnings", [])]
    if evidence is None:
        warnings.append("Legacy M05 compatibility enabled: native detection and imputation evidence unavailable.")
    group_counts = {reference_group: len(reference_ids), target_group: len(target_ids)}
    if paired:
        if len(reference_ids) <= selected_config.small_sample_warning_threshold:
            warnings.append(_t(f"仅有 {len(reference_ids)} 个完整配对，统计功效有限且结果不稳定。", f"Only {len(reference_ids)} complete pairs; statistical power is limited and results may be unstable."))
        excluded_count = int(pairing_manifest["pair_status"].ne("matched").sum())
        if excluded_count:
            warnings.append(_t(f"{excluded_count} 名人员缺少本次比较的一次访视，已排除并记录。", f"{excluded_count} subjects are missing one visit for this comparison and were excluded and recorded."))
        if ignored_groups:
            warnings.append(_t("本次比较未使用时间点：", "Timepoints not used in this comparison: ") + ", ".join(ignored_groups))
        if processing.get("imputation") not in {None, "none"}:
            warnings.append(
                _t("配对检验使用 M05 填补后的强度；n_pairs 表示处理后有效配对，不等于原始双侧均检出的配对数。", "The paired test uses intensities after M05 imputation; n_pairs is the number of valid pairs after processing, not the number of pairs originally detected in both modes.")
            )
        warnings.append(_t("配对 t 检验假定人员间独立且差值分布适用；未自动按正态性检验切换方法。", "The paired t-test assumes independence between subjects and an appropriate difference distribution; it does not automatically switch methods based on normality tests."))
    else:
        for group, count in group_counts.items():
            if count <= selected_config.small_sample_warning_threshold:
                warnings.append(
                    _t(f"组 {group!r} 仅有 {count} 个独立样本，统计功效有限且结果不稳定。", f"Group {group!r} has only {count} independent samples; statistical power is limited and results may be unstable.")
                )
    selected_ids = set(reference_ids) | set(target_ids)
    diagnostic_metadata = metadata.loc[metadata["sample_id"].isin(selected_ids)]
    diagnostics, diagnostic_warnings = _design_diagnostics(
        diagnostic_metadata, reference_group, target_group
    )
    if paired:
        diagnostics["analysis_unit"] = "paired_subject"
        diagnostics["independent_two_group_assumption"] = False
        diagnostics["subject_column"] = selected_config.subject_column
        if not diagnostics["injection_order_available"]:
            diagnostic_warnings.append(_t("缺少进样顺序，不能评估时间点与进样顺序混杂。", "Injection order is missing; confounding with timepoint cannot be assessed."))
        if not diagnostics["batch_available"]:
            diagnostic_warnings.append(_t("缺少批次信息，不能评估时间点与批次混杂。", "Batch information is missing; confounding with timepoint cannot be assessed."))
    warnings = list(dict.fromkeys([*warnings, *diagnostic_warnings]))

    valid_tests = int(np.isfinite(results["p_value"].to_numpy(dtype=float)).sum())
    summary = {
        "input_features": int(len(results)),
        "valid_tests": valid_tests,
        "invalid_tests": int(len(results) - valid_tests),
        "significant_features": int(len(significant)),
        "upregulated_features": int(results["significance_label"].eq("UP").sum()),
        "downregulated_features": int(results["significance_label"].eq("DOWN").sum()),
        "test_status_counts": {
            str(name): int(count) for name, count in results["test_status"].value_counts().items()
        },
    }
    minimum_key = (
        "minimum_pairs_per_feature" if paired else "minimum_samples_per_group_per_feature"
    )
    report = {
        "schema_version": 2,
        "success": True,
        "pipeline": "differential_analysis",
        "analysis_design": selected_config.analysis_design,
        "comparison": {
            "reference_group": reference_group,
            "target_group": target_group,
            "effect_definition": (
                "mean_within_subject_target_minus_reference_on_log2_scale"
                if paired else (
                    "covariate_adjusted_target_minus_reference_on_log2_scale"
                    if selected_config.covariates else "target_minus_reference_on_log2_scale"
                )
            ),
            "positive_direction": f"{target_group} higher than {reference_group}",
            "ignored_groups": ignored_groups,
            "adjusted_covariates": list(selected_config.covariates),
        },
        "sample_counts": group_counts,
        "input_provenance": input_provenance(qc_report, processing),
        "quantification_evidence": evidence_report,
        "statistics": {
            "test": (
                "Paired t-test" if paired else (
                    "Covariate-adjusted OLS linear model"
                    if selected_config.covariates else "Welch two-sample t-test"
                )
            ),
            "alternative": "two-sided",
            "multiple_testing": "Benjamini-Hochberg FDR",
            "fdr_scope": "finite_p_values_within_this_comparison",
            "effect_size": "Cohen dz (mean difference / SD of differences)" if paired else "Hedges g",
            "confidence_level": selected_config.confidence_level,
            "adjusted_covariates": list(selected_config.covariates),
        },
        "thresholds": {
            "fdr": selected_config.fdr_threshold,
            "absolute_log2fc": selected_config.log2fc_threshold,
            "fold_change": float(np.exp2(selected_config.log2fc_threshold)),
            minimum_key: selected_config.min_pairs if paired else selected_config.min_samples_per_group,
        },
        "summary": summary,
        "design_diagnostics": diagnostics,
        "config": asdict(selected_config),
        "warnings": warnings,
    }
    if paired:
        summary.update(
            matched_pairs=len(reference_ids),
            excluded_unmatched_subjects=int(pairing_manifest["pair_status"].ne("matched").sum()),
            minimum_feature_pairs=int(results["n_pairs"].min()),
            maximum_feature_pairs=int(results["n_pairs"].max()),
        )
        report["pairing"] = {
            "subject_column": selected_config.subject_column,
            "source_sample_counts": source_counts,
            "matched_pairs": len(reference_ids),
            "subjects_in_comparison": len(pairing_manifest),
            "missing_reference_visit": int(
                pairing_manifest["pair_status"].eq("missing_reference_visit").sum()
            ),
            "missing_target_visit": int(
                pairing_manifest["pair_status"].eq("missing_target_visit").sum()
            ),
            "visit_missing_policy": "exclude_unmatched_subject_for_this_comparison",
            "feature_missing_policy": "both_processed_values_must_be_finite",
            "feature_pair_count_basis": "M05_processed_matrix",
        }
    return DifferentialResult(
        differential_results=results,
        significant_features=significant,
        differential_report=report,
        warnings=warnings,
        pairing_manifest=pairing_manifest,
    )


__all__ = [
    "DifferentialConfig",
    "DifferentialResult",
    "run_differential_analysis",
]
