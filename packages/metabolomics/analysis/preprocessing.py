"""M05 面积数据质控、预处理和生物学单位导出。

Detection is defined by MS-DIAL's native status, not by a filled positive area.
QC precision is measured before imputation on linear areas. No file I/O here.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass, fields
from typing import Any, Callable, Mapping

import numpy as np
import pandas as pd
from statsmodels.nonparametric.smoothers_lowess import lowess


@dataclass(frozen=True)
class QCConfig:
    area_type: str  # explicit choice: zero or baseline; never choose by P values
    blank_ratio_threshold: float = 3.0
    detection_rate_threshold: float = 0.8
    qc_detection_rate_threshold: float = 0.8
    qc_rsd_threshold: float = 30.0
    min_qc_samples: int = 5
    detection_limit: float = 0.0
    drift_correction: str = "none"
    min_drift_qcs: int = 8
    lowess_fraction: float = 0.75
    normalization_method: str = "median"
    imputation_method: str = "half_min"
    replicate_aggregation_method: str = "auto"
    technical_detection_rate: float = 0.5
    qc_mode: str = "required"

    def __post_init__(self) -> None:
        choices = {"area_type": {"zero", "baseline"}, "qc_mode": {"required", "no_qc"},
                   "drift_correction": {"none", "lowess"},
                   "normalization_method": {"none", "median", "pqn"},
                   "imputation_method": {"none", "half_min", "median"},
                   "replicate_aggregation_method": {"auto", "none", "median", "mean"}}
        for key, allowed in choices.items():
            if not isinstance(getattr(self, key), str) or getattr(self, key) not in allowed:
                raise ValueError(f"{key} must be one of {sorted(allowed)}.")
        if self.qc_mode == "no_qc" and self.drift_correction != "none":
            raise ValueError("qc_mode=no_qc requires drift_correction=none.")
        for key in ("blank_ratio_threshold", "detection_rate_threshold", "qc_detection_rate_threshold",
                    "qc_rsd_threshold", "detection_limit", "lowess_fraction", "technical_detection_rate"):
            value = getattr(self, key)
            if isinstance(value, bool) or not isinstance(value, (float, int)) or not np.isfinite(value):
                raise ValueError(f"{key} must be finite numeric.")
            if value < 0:
                raise ValueError(f"{key} cannot be negative.")
        for key in ("detection_rate_threshold", "qc_detection_rate_threshold", "lowess_fraction", "technical_detection_rate"):
            if not 0 < getattr(self, key) <= 1:
                raise ValueError(f"{key} must be in (0,1].")
        for key, minimum in (("min_qc_samples", 3), ("min_drift_qcs", 8)):
            if type(getattr(self, key)) is not int or getattr(self, key) < minimum:
                raise ValueError(f"{key} must be an integer >= {minimum}.")

    @classmethod
    def from_mapping(cls, values: Mapping[str, Any]) -> "QCConfig":
        unknown = set(values) - {f.name for f in fields(cls)}
        if unknown:
            raise ValueError(f"Unknown QC parameters: {sorted(unknown)}")
        return cls(**dict(values))


@dataclass
class QCResult:
    tables: dict[str, pd.DataFrame]
    qc_report: dict[str, Any]

    @property
    def warnings(self) -> list[str]:
        return self.qc_report["warnings"]


SAMPLE_TYPES = {"sample": "sample", "biological": "sample", "biological sample": "sample",
                "qc": "qc", "pooled qc": "qc", "quality control": "qc",
                "blank": "blank", "solvent blank": "blank", "method blank": "blank",
                "extraction blank": "blank"}
STATUSES = {"detected", "gap_filled", "gap_filled_zero_height", "not_detected"}


def _indexed(table: pd.DataFrame, label: str) -> pd.DataFrame:
    table = table.rename(columns={"Alignment ID": "feature_id"}).copy()
    if "feature_id" not in table:
        raise ValueError(f"{label} requires feature_id or Alignment ID.")
    ids = table.pop("feature_id").astype("string").str.strip()
    if ids.isna().any() or ids.eq("").any() or ids.duplicated().any():
        raise ValueError(f"{label}: feature IDs must be nonempty and unique.")
    table.index = pd.Index(ids, name="feature_id")
    if not table.columns.is_unique:
        raise ValueError(f"{label}: duplicate columns.")
    return table


def _metadata(table: pd.DataFrame, samples: list[str], config: QCConfig) -> tuple[pd.DataFrame, str]:
    required = {"sample_id", "group", "sample_type"}
    if not required.issubset(table):
        raise ValueError(f"Metadata requires {sorted(required)}.")
    meta = table.copy()
    meta["sample_id"] = meta.sample_id.astype("string").str.strip()
    if meta.sample_id.isna().any() or meta.sample_id.eq("").any() or meta.sample_id.duplicated().any():
        raise ValueError("sample_id must be nonempty and unique.")
    if set(meta.sample_id) != set(samples):
        raise ValueError("Area matrix and metadata must contain exactly the same sample IDs (use include=false to exclude).")
    if "include" in meta:
        include = meta.include.astype(str).str.lower().str.strip()
        if not include.isin(["true", "false", "1", "0"]).all():
            raise ValueError("include must be true/false or 1/0.")
        meta = meta.loc[include.isin(["true", "1"])].copy()
    types = meta.sample_type.astype(str).str.lower().str.replace("_", " ").str.replace("-", " ").str.strip()
    meta["sample_type"] = types.map(SAMPLE_TYPES)
    if meta.sample_type.isna().any():
        raise ValueError("Unknown sample_type; use Sample, QC (pooled QC) or Blank.")
    if config.qc_mode == "no_qc" and meta.sample_type.eq("qc").any():
        raise ValueError("qc_mode=no_qc requires no included QC samples; review metadata/include first.")
    meta["group"] = meta.group.fillna("").astype(str).str.strip()
    bio = meta.sample_type.eq("sample")
    if not bio.any() or meta.loc[bio, "group"].eq("").any():
        raise ValueError("At least one biological Sample with a nonempty group is required.")
    if "biological_id" not in meta and "replicate_type" in meta and meta.replicate_type.eq("technical").any():
        raise ValueError("Technical repeats require an explicit biological_id.")
    if "biological_id" not in meta:
        meta["biological_id"] = meta.sample_id
    meta["biological_id"] = meta.biological_id.astype("string").str.strip()
    if meta.loc[bio, "biological_id"].isna().any() or meta.loc[bio, "biological_id"].eq("").any():
        raise ValueError("Sample biological_id cannot be empty.")
    if "replicate_type" not in meta:
        meta["replicate_type"] = "independent"
    meta["replicate_type"] = meta.replicate_type.fillna("independent").astype(str).str.lower().str.strip()
    for col in ("batch", "injection_order"):
        if col not in meta:
            meta[col] = pd.NA
    batch = meta.batch.astype("string").str.strip().replace("", pd.NA)
    if batch.notna().any() and batch.isna().any():
        raise ValueError("batch must be specified for all included measurements, or left empty for all.")
    meta["batch"] = batch
    meta["injection_order"] = pd.to_numeric(meta.injection_order, errors="raise")
    order = meta.injection_order.dropna().to_numpy(float)
    if not np.isfinite(order).all():
        raise ValueError("injection_order must be finite when supplied.")
    duplicated = meta.loc[bio, "biological_id"].duplicated().any()
    method = config.replicate_aggregation_method
    if method == "auto":
        method = "median" if duplicated else "none"
    if duplicated and method == "none":
        raise ValueError("Repeated biological_id requires technical-repeat aggregation before M06.")
    variable = {"sample_id", "batch", "injection_order", "include", "replicate_type"}
    for _, members in meta.loc[bio].groupby("biological_id", sort=False):
        if len(members) > 1 and not members.replicate_type.eq("technical").all():
            raise ValueError("Repeated biological_id must explicitly declare replicate_type=technical.")
        for col in set(meta.columns) - variable:
            if members[col].fillna("").astype(str).str.strip().nunique() > 1:
                raise ValueError(f"Technical replicates disagree on {col}: {members.sample_id.tolist()}")
    return meta.set_index("sample_id", drop=False), method


def _units(values: pd.DataFrame, bio: pd.DataFrame, method: str, fraction: float,
           detection: bool = False) -> pd.DataFrame:
    """One vote/value per biological specimen, avoiding technical-repeat weighting."""
    if method == "none":
        return values[bio.sample_id].copy()
    result = {}
    for identifier, members in bio.groupby("biological_id", sort=False):
        part = values[members.sample_id]
        if detection:
            result[str(identifier)] = part.mean(axis=1).ge(fraction)
        else:
            aggregated = part.median(axis=1) if method == "median" else part.mean(axis=1)
            result[str(identifier)] = aggregated.where(part.notna().mean(axis=1).ge(fraction))
    return pd.DataFrame(result, index=values.index)


def _analysis_metadata(bio: pd.DataFrame, method: str) -> pd.DataFrame:
    rows = []
    for identifier, members in bio.groupby("biological_id", sort=False):
        row = members.iloc[0].to_dict()
        if method != "none":
            row.update(sample_id=str(identifier), replicate_type="biological_unit")
        row.update(replicate_count=len(members), source_sample_ids=";".join(members.sample_id))
        # Do not invent a single batch or median injection order for multiple measurements.
        for col in ("batch", "injection_order"):
            if len(members) > 1:
                row[col] = members[col].iloc[0] if members[col].nunique(dropna=False) == 1 else pd.NA
        rows.append(row)
    result = pd.DataFrame(rows)
    if result.sample_id.duplicated().any():
        raise ValueError("Aggregated sample IDs are not unique.")
    return result


def _rsd(values: pd.DataFrame, minimum: int) -> pd.Series:
    mean = values.mean(axis=1)
    return (values.std(axis=1, ddof=1) / mean * 100).where(values.count(axis=1).ge(minimum) & mean.gt(0))


def _drift(values: pd.DataFrame, detected: pd.DataFrame, meta: pd.DataFrame,
           eligible: pd.Series, config: QCConfig) -> tuple[pd.DataFrame, pd.DataFrame, str]:
    result = values.copy()
    records = []
    if config.qc_mode == "no_qc":
        return result, pd.DataFrame(), "skipped_no_qc"
    if config.drift_correction == "none":
        return result, pd.DataFrame(), "not_requested"
    if meta.injection_order.isna().any():
        return result, pd.DataFrame(), "unavailable_missing_order"
    available = True
    for batch, members in meta.groupby(meta.batch.fillna("unspecified"), sort=False):
        qcs = members.loc[members.sample_type.eq("qc")].sort_values("injection_order")
        samples = members.loc[members.sample_type.eq("sample")]
        if (len(qcs) < config.min_drift_qcs or qcs.injection_order.duplicated().any()
                or samples.empty or qcs.injection_order.min() > samples.injection_order.min()
                or qcs.injection_order.max() < samples.injection_order.max()):
            available = False
            continue
        targets = members.loc[~members.sample_type.eq("blank")]
        for feature in values.index[eligible]:
            y = values.loc[feature, qcs.sample_id].where(detected.loc[feature, qcs.sample_id]).dropna()
            record = {"feature_id": feature, "batch": str(batch), "status": "insufficient_qc",
                      "cv_rmse_before": np.nan, "cv_rmse_after": np.nan}
            if len(y) >= config.min_drift_qcs:
                x = qcs.loc[y.index, "injection_order"].to_numpy(float)
                z = np.log2(y.to_numpy(float))
                target_x = targets.injection_order.to_numpy(float)
                if x.min() <= target_x.min() and x.max() >= target_x.max():
                    errors, baseline = [], []
                    # Interior leave-one-out predictions: never validate by extrapolation.
                    for i in range(1, len(x) - 1):
                        keep = np.arange(len(x)) != i
                        fit = lowess(z[keep], x[keep], frac=config.lowess_fraction, it=2, return_sorted=True)
                        errors.append(z[i] - np.interp(x[i], fit[:, 0], fit[:, 1]))
                        baseline.append(z[i] - np.median(z[keep]))
                    before = float(np.sqrt(np.mean(np.square(baseline))))
                    after = float(np.sqrt(np.mean(np.square(errors))))
                    record.update(cv_rmse_before=before, cv_rmse_after=after, status="no_validated_improvement")
                    if np.isfinite(after) and before > 0 and after < before * 0.9:
                        fit = lowess(z, x, frac=config.lowess_fraction, it=2, return_sorted=True)
                        factors = np.exp2(np.interp(target_x, fit[:, 0], fit[:, 1]) - np.median(z))
                        if np.isfinite(factors).all() and (factors > 0).all():
                            result.loc[feature, targets.sample_id] /= factors
                            record["status"] = "corrected"
                else:
                    record["status"] = "insufficient_qc_coverage"
            records.append(record)
    return result, pd.DataFrame(records), "evaluated" if available else "unavailable_batch_coverage"


def _pca(before: pd.DataFrame, after: pd.DataFrame, meta: pd.DataFrame) -> pd.DataFrame:
    """Shared PCA basis, same features, log2; median filling is for this plot only."""
    ids = meta.loc[~meta.sample_type.eq("blank"), "sample_id"].tolist()
    both = pd.concat([before[ids].T, after[ids].T], ignore_index=True)
    both = np.log2(both.where(both > 0))
    both = both.fillna(both.median()).dropna(axis=1)
    sd = both.std(ddof=1)
    both = both.loc[:, sd.gt(0)]
    if both.shape[1] < 2 or len(ids) < 2:
        return pd.DataFrame(columns=["stage", "sample_id", "sample_type", "group", "PC1", "PC2"])
    x = (both - both.mean()).to_numpy() / np.sqrt(sd[sd.gt(0)].to_numpy())
    eig, vec = np.linalg.eigh(x @ x.T)
    order = np.argsort(eig)[::-1]
    eig = np.maximum(eig[order], 0)
    scores = vec[:, order[:2]] * np.sqrt(eig[:2])
    output = pd.concat([meta.loc[ids], meta.loc[ids]], ignore_index=True)
    output["stage"] = ["before"] * len(ids) + ["after"] * len(ids)
    output["PC1"], output["PC2"] = scores[:, 0], scores[:, 1]
    output["PC1_explained_variance_ratio"] = eig[0] / eig.sum()
    output["PC2_explained_variance_ratio"] = eig[1] / eig.sum()
    return output


def _combine(features: pd.DataFrame, values: pd.DataFrame) -> pd.DataFrame:
    if set(features.columns) & set(values.columns):
        raise ValueError("Feature fields collide with sample IDs.")
    return features.join(values).reset_index()


def run_qc_preprocessing(
    area_matrix: pd.DataFrame, sample_metadata: pd.DataFrame,
    quantification_status: pd.DataFrame, config: QCConfig,
    feature_metadata: pd.DataFrame | None = None,
    *, invalid_boundaries: pd.DataFrame | None = None,
    progress_callback: Callable[[str], None] | None = None,
) -> QCResult:
    """Return diagnostic artifacts even if QC is incomplete or no features survive.

    Formal continuous analysis requires detection in EVERY biological group.
    Poor/absent groups remain in feature metrics for presence/absence review.
    """
    notify = progress_callback or (lambda _: None)
    notify("校验峰面积、定量状态与实验设计")
    raw = _indexed(area_matrix, "area matrix")
    status = _indexed(quantification_status, "quantification status")
    if raw.empty or set(raw.index) != set(status.index) or set(raw.columns) != set(status.columns):
        raise ValueError("Area/status feature and sample sets must match and be nonempty.")
    status = status.loc[raw.index, raw.columns]
    if not status.isin(STATUSES).all().all():
        raise ValueError("Unknown MS-DIAL quantification status.")
    raw = raw.apply(pd.to_numeric, errors="raise")
    if np.isinf(raw.to_numpy(float)).any():
        raise ValueError("Area matrix contains infinite values.")
    meta, method = _metadata(sample_metadata, raw.columns.tolist(), config)
    raw, status = raw[meta.sample_id], status[meta.sample_id]
    features = pd.DataFrame(index=raw.index) if feature_metadata is None else _indexed(feature_metadata, "feature metadata")
    if not set(raw.index).issubset(features.index):
        raise ValueError("Feature metadata does not cover area IDs.")
    features = features.loc[raw.index]
    # Spectra remain in the original MS-DIAL run; QC tables carry annotation fields only.
    features = features.drop(columns=["MS1 isotopic spectrum", "MS/MS spectrum"], errors="ignore")
    valid = raw.gt(config.detection_limit) & status.isin(["detected", "gap_filled"])
    boundary_count = 0
    if invalid_boundaries is not None and not invalid_boundaries.empty:
        pairs = pd.MultiIndex.from_frame(invalid_boundaries[["feature_id", "sample_id"]].astype(str))
        rows = pd.MultiIndex.from_product([raw.index, raw.columns])
        bad = pd.DataFrame(rows.isin(pairs).reshape(raw.shape), index=raw.index, columns=raw.columns)
        boundary_count = int(bad.to_numpy().sum())
        valid &= ~bad
    values = raw.where(valid)
    detected = valid & status.eq("detected")
    bio = meta.loc[meta.sample_type.eq("sample")]
    qcs = meta.loc[meta.sample_type.eq("qc"), "sample_id"].tolist()
    blanks = meta.loc[meta.sample_type.eq("blank"), "sample_id"].tolist()
    biological = _units(values, bio, method, config.technical_detection_rate)
    detection = _units(detected, bio, method, config.technical_detection_rate, detection=True)
    analysis_meta = _analysis_metadata(bio, method)
    metrics = pd.DataFrame(index=raw.index)
    for group, members in analysis_meta.groupby("group", sort=False):
        metrics[f"detection_rate__{group}"] = detection[members.sample_id].mean(axis=1)
    rates = metrics.filter(like="detection_rate__")
    metrics["biological_detection_rate_max"] = rates.max(axis=1)
    metrics["biological_detection_rate_min"] = rates.min(axis=1)
    metrics["pass_detection_rate"] = rates.ge(config.detection_rate_threshold).all(axis=1)
    metrics["review_reason"] = np.where(rates.eq(0).any(axis=1), "group_absent_review", "")
    metrics["negative_area_count"] = raw.lt(0).sum(axis=1)
    metrics["gap_filled_fraction"] = status.eq("gap_filled").mean(axis=1)
    metrics["abnormal_gap_fill_count"] = status.eq("gap_filled_zero_height").sum(axis=1)
    checks: dict[str, str] = {}
    notes = []
    no_qc = config.qc_mode == "no_qc"
    if no_qc:
        notes.append("No-QC mode (exploratory): QC detection-rate/RSD filters and QC-based drift correction "
                     "skipped; technical reproducibility and drift not evaluated.")
    batch_sets = list(meta.groupby(meta.batch.fillna("unspecified"), sort=False))
    blank_ratios = []
    for batch, members in batch_sets:
        blank_ids = members.loc[members.sample_type.eq("blank"), "sample_id"].tolist()
        sample_ids = members.loc[members.sample_type.eq("sample"), "sample_id"].tolist()
        if not sample_ids:
            continue
        if blank_ids:
            # Equal weighting of biological specimens in the batch.
            subset = bio.loc[bio.sample_id.isin(sample_ids)]
            median = _units(values, subset, method, config.technical_detection_rate).median(axis=1)
            blank_values = values[blank_ids].copy()
            true_absence = status[blank_ids].eq("not_detected") & raw[blank_ids].eq(0)
            blank_values = blank_values.mask(true_absence, 0.)
            # Invalid baseline/integration is unknown, not evidence of a clean blank.
            blank_median = blank_values.median(axis=1)
            ratio = median / blank_median.replace(0, np.nan)
            ratio = ratio.mask(blank_median.eq(0) & median.gt(0), np.inf)
            blank_ratios.append(ratio)
    blank_complete = len(blank_ratios) == sum(m.sample_type.eq("sample").any() for _, m in batch_sets)
    checks["blank_filter"] = "executed" if blank_complete else "unavailable_missing_blank"
    if no_qc and blank_ratios and not blank_complete:
        checks["blank_filter"] = "partial_missing_blank"
        notes.append("Blank filtering applied only to batches with blanks; background in other batches not evaluated.")
    metrics["blank_ratio"] = pd.concat(blank_ratios, axis=1).min(axis=1) if blank_ratios else np.nan
    metrics["blank_detection_rate"] = detected[blanks].mean(axis=1) if blanks else np.nan
    metrics["pass_blank"] = (metrics.blank_ratio.ge(config.blank_ratio_threshold)
                             if blank_complete or (no_qc and blank_ratios) else True)
    checks["detection_filter"] = "executed"
    notify("无 QC 模式：跳过 QC 重复性与漂移评价" if no_qc else "计算原始 QC 重复性与进样漂移")
    qc_rates, before_rsd, batch_ok = [], [], True
    for batch, members in batch_sets:
        if not members.sample_type.eq("sample").any():
            continue
        ids = members.loc[members.sample_type.eq("qc"), "sample_id"].tolist()
        batch_ok &= len(ids) >= config.min_qc_samples
        if ids:
            qc_rates.append(detected[ids].mean(axis=1))
            before_rsd.append(_rsd(values[ids].where(detected[ids]), config.min_qc_samples))
    checks["qc_detection_filter"] = "skipped_no_qc" if no_qc else "executed" if batch_ok else "unavailable_insufficient_qc"
    checks["qc_rsd_filter"] = checks["qc_detection_filter"]
    metrics["qc_detection_rate"] = pd.concat(qc_rates, axis=1).min(axis=1) if qc_rates else np.nan
    metrics["qc_rsd_before"] = pd.concat(before_rsd, axis=1).max(axis=1) if before_rsd else np.nan
    metrics["pass_qc_detection_rate"] = metrics.qc_detection_rate.ge(config.qc_detection_rate_threshold) if batch_ok else True
    pre = metrics.pass_blank & metrics.pass_detection_rate & metrics.pass_qc_detection_rate
    notify("样本归一化（无 QC 漂移校正）" if no_qc else "QC 漂移校正与样本归一化")
    adjusted, drift_audit, checks["drift_correction"] = _drift(values, detected, meta, pre, config)
    factors = pd.Series(1., index=values.columns)
    if config.normalization_method == "median" and pre.any():
        medians = adjusted.loc[pre, meta.loc[~meta.sample_type.eq("blank"), "sample_id"]].median()
        if medians.isna().any() or medians.le(0).any():
            raise ValueError("A measurement has no usable normalization reference; review sample metrics/metadata.")
        reference = _units(pd.DataFrame([medians], index=["median"]), bio, method,
                           config.technical_detection_rate).iloc[0].median()
        factors.loc[medians.index] = medians / reference
        adjusted = adjusted.divide(factors, axis=1)
    elif config.normalization_method == "pqn" and pre.any():
        non_blank_ids = meta.loc[~meta.sample_type.eq("blank"), "sample_id"].tolist()
        ref_spectrum = _units(adjusted.loc[pre], bio, method, config.technical_detection_rate).median(axis=1)
        usable_ref = ref_spectrum.notna() & ref_spectrum.gt(0)
        if not usable_ref.any():
            raise ValueError("PQN normalization has no positive reference features; review QC filtering.")
        ref_vals = ref_spectrum.loc[usable_ref]
        for sid in non_blank_ids:
            quotients = adjusted.loc[ref_vals.index, sid] / ref_vals
            quotients = quotients.replace([np.inf, -np.inf], np.nan).dropna()
            quotients = quotients[quotients.gt(0)]
            if quotients.empty:
                raise ValueError(f"PQN normalization found no valid positive quotients for sample {sid}.")
            factors.loc[sid] = float(quotients.median())
        adjusted = adjusted.divide(factors, axis=1)
    after_rsd = []
    for _, members in batch_sets:
        if members.sample_type.eq("sample").any():
            ids = members.loc[members.sample_type.eq("qc"), "sample_id"].tolist()
            after_rsd.append(_rsd(adjusted[ids].where(detected[ids]), config.min_qc_samples))
    metrics["qc_rsd_percent"] = pd.concat(after_rsd, axis=1).max(axis=1) if after_rsd else np.nan
    metrics["pass_qc_rsd"] = metrics.qc_rsd_percent.le(config.qc_rsd_threshold) if batch_ok else True
    # A failing batch may not be hidden by a different batch's finite RSD.
    if batch_ok:
        metrics["pass_qc_rsd"] &= pd.concat(after_rsd, axis=1).notna().all(axis=1)
    pass_columns = ["pass_blank", "pass_detection_rate", "pass_qc_detection_rate", "pass_qc_rsd"]
    metrics["retained"] = metrics[pass_columns].all(axis=1)
    metrics["removal_reasons"] = metrics[pass_columns].apply(
        lambda row: ";".join(c.removeprefix("pass_") for c in pass_columns if not row[c]), axis=1)
    for stage, matrix in (("before", values), ("after", adjusted)):
        qc_sd = matrix[qcs].where(detected[qcs]).std(axis=1, ddof=1)
        sample_sd = _units(matrix, bio, method, config.technical_detection_rate).std(axis=1, ddof=1)
        metrics[f"d_ratio_{stage}"] = qc_sd / sample_sd.where(sample_sd > 0) * 100
    metrics["qc_filter_status"] = "disabled_no_qc" if no_qc else "enabled" if blank_complete and batch_ok else "incomplete"
    retained = metrics.index[metrics.retained]
    notify("聚合技术重复、处理缺失与 log2 转换")
    analysis = _units(adjusted.loc[retained], bio, method, config.technical_detection_rate)
    pre_missing = analysis.isna()
    if config.imputation_method != "none":
        fills = analysis.min(axis=1) / 2 if config.imputation_method == "half_min" else analysis.median(axis=1)
        analysis = analysis.T.fillna(fills).T
    imputed = pre_missing & analysis.notna()
    analysis = np.log2(analysis)
    filtered_raw = _units(values.loc[retained], bio, method, config.technical_detection_rate)
    sample_metrics = meta.copy()
    sample_metrics["original_detected_features"] = detected.sum()
    sample_metrics["missing_fraction"] = values.isna().mean()
    sample_metrics["gap_filled_fraction"] = status.eq("gap_filled").mean()
    sample_metrics["negative_area_count"] = raw.lt(0).sum()
    sample_metrics["normalization_factor"] = factors
    sample_metrics["total_area_before"] = values.sum(min_count=1)
    sample_metrics["total_area_after"] = adjusted.sum(min_count=1)
    sample_metrics["sample_flags"] = np.where(sample_metrics.missing_fraction.gt(.5), "high_missingness", "")
    log_tic = np.log2(sample_metrics.loc[bio.index, "total_area_before"].where(lambda x: x > 0))
    mad = (log_tic - log_tic.median()).abs().median()
    if mad > 0:
        outliers = log_tic.index[(log_tic - log_tic.median()).abs().gt(5 * 1.4826 * mad)]
        sample_metrics.loc[outliers, "sample_flags"] += ";total_area_outlier"
    flagged = int(sample_metrics.sample_flags.ne("").sum())
    if flagged:
        notes.append(f"{flagged} measurements flagged for review; no automatic sample deletion.")
    for key, state in checks.items():
        if state.startswith("unavailable"):
            notes.append(f"{key}: {state}; not treated as passed.")
    if meta.injection_order.isna().any():
        notes.append("Injection order incomplete: drift/sequence coverage cannot be fully assessed.")
    if meta.batch.isna().all():
        notes.append("Batch not supplied: all measurements evaluated together; between-batch effects unknown.")
    if raw.lt(0).any().any():
        notes.append("Negative areas excluded from quantification; original input retained, no clipping/absolute value.")
    notify("评价研究样本预处理效果（QC 未评价）" if no_qc else "评价 QC 效果（同一特征集合，填补前）")
    pca = _pca(values.loc[pre], adjusted.loc[pre], meta)
    ready = bool((no_qc or (blank_complete and batch_ok)) and len(retained) > 0
                 and not checks["drift_correction"].startswith("unavailable"))
    coverage = []
    for batch, members in batch_sets:
        orders = members.loc[members.sample_type.eq("sample"), "injection_order"].dropna()
        qc_orders = members.loc[members.sample_type.eq("qc"), "injection_order"].dropna().sort_values()
        assessed = (members.loc[~members.sample_type.eq("blank"), "injection_order"].notna().all()
                    and len(orders) > 1 and len(qc_orders) > 1 and orders.max() > orders.min())
        coverage.append({"batch": str(batch), "order_available": bool(assessed),
                         "qc_brackets_samples": bool(qc_orders.min() <= orders.min() and qc_orders.max() >= orders.max()) if assessed else None,
                         "qc_span_fraction": min(1., float((qc_orders.max() - qc_orders.min()) / (orders.max() - orders.min()))) if assessed else None})
    evaluation = []
    for stage, column in (("before", "qc_rsd_before"), ("after", "qc_rsd_percent")):
        tested = metrics.loc[pre, column].dropna()
        evaluation.append({"stage": stage, "comparison_features": int(pre.sum()), "rsd_evaluable": len(tested),
                           "median_qc_rsd": float(tested.median()) if len(tested) else None,
                           "fraction_rsd_le_threshold": float(tested.le(config.qc_rsd_threshold).mean()) if len(tested) else None})
    stages = {c: int((~metrics[c]).sum()) for c in pass_columns}
    remaining = pd.Series(True, index=metrics.index)
    exclusive = {}
    for column in pass_columns:
        exclusive[column] = int((remaining & ~metrics[column]).sum())
        remaining &= metrics[column]
    sample_map = meta.copy()
    sample_map["analysis_sample_id"] = ""
    sample_map.loc[bio.index, "analysis_sample_id"] = bio.biological_id if method != "none" else bio.sample_id
    tables = {
        "qc_matrix": _combine(features.loc[retained], analysis),
        "qc_filtered_raw_matrix": _combine(features.loc[retained], filtered_raw),
        "qc_detection_matrix": detection.loc[retained].reset_index(),
        "qc_imputation_mask": imputed.reset_index(),
        "qc_analysis_metadata": analysis_meta,
        "qc_feature_metrics": features.join(metrics).reset_index(),
        "qc_sample_metrics": sample_metrics.reset_index(drop=True),
        "qc_pca_coordinates": pca,
        "qc_evaluation": pd.DataFrame(evaluation),
        "qc_drift_audit": drift_audit,
        "qc_sample_map": sample_map.reset_index(drop=True),
    }
    summary = {"input_features": len(raw), "retained_features": len(retained),
               "removed_features": len(raw) - len(retained), "biological_measurements": len(bio),
               "biological_units": len(analysis_meta), "qc_samples": len(qcs), "blank_samples": len(blanks),
               "groups": list(analysis_meta.group.unique()), "flagged_samples": flagged}
    blank_summary = {
        "blank_samples": len(blanks),
        "blank_filter_status": checks["blank_filter"],
        "features_passing_blank": int(metrics.pass_blank.sum()),
        "features_failing_blank": int((~metrics.pass_blank).sum()),
        "blank_ratio_threshold": config.blank_ratio_threshold,
    }
    drift_summary = {
        "method": config.drift_correction,
        "status": checks["drift_correction"],
        "features_evaluated": int(len(drift_audit)),
        "features_corrected": int((drift_audit["status"] == "corrected").sum()) if not drift_audit.empty and "status" in drift_audit.columns else 0,
    }
    report = {"schema_version": 2, "success": True, "pipeline": "metabolomics_qc",
              "status": "completed" if ready else "incomplete", "ready_for_statistics": ready,
              "quality_status": "not_evaluated_no_qc" if no_qc else "complete" if blank_complete and batch_ok else "incomplete",
              "interpretation_scope": "exploratory" if no_qc else "standard",
              "summary": summary, "checks": checks, "config": asdict(config),
              "blank_summary": blank_summary, "drift_summary": drift_summary,
              "processing": {"quantification_type": "peak_area", "area_type": config.area_type,
                             "area_unit": "intensity * second", "data_scale": "log2", "log_transform": True,
                             "log_pseudocount": 0., "normalization": config.normalization_method,
                             "imputation": config.imputation_method, "replicate_aggregation": method,
                             "aggregation_scale": "linear_before_imputation_and_log2",
                             "drift_correction": config.drift_correction},
              "filtering": {"failed_each_rule": stages, "exclusive_removed_at_step": exclusive,
                            "removed_total": summary["removed_features"]},
              "evaluation": evaluation, "invalid_boundary_cells": boundary_count,
              "qc_sequence_coverage": coverage,
              "detection_basis": "native_detected_and_valid_area; technical units use detection fraction",
              "rsd_basis": "unimputed_linear_native_detected_QCs; worst_batch; sample_SD_ddof_1",
              "d_ratio_basis": "100 * pooled_QC_SD / biological_unit_SD; descriptive, may contain batch effects",
              "pca_basis": "same_prefilter_features_shared_log2_Pareto_basis; median_fill_for_plot_only",
              "limitations": ["No automatic biological sample deletion or covariate/batch model.",
                              "QC-RSD/PCA improvement is not evidence of biological validity.",
                              "Required mode: missing QC/Blank checks block M06; no_qc mode permits exploratory statistics.",
                              "Report success means artifacts produced; ready_for_statistics controls M06 entry."],
              "warnings": notes}
    return QCResult(tables, report)


__all__ = ["QCConfig", "QCResult", "run_qc_preprocessing"]
