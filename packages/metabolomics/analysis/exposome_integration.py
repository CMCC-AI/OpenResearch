"""暴露组—代谢组关联分析与 CTD AOP 候选链构建（确定性、无 Web 依赖）。

所有关联结果均为探索性相关（exploratory_correlational），绝不等价于因果关系。
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Sequence

import numpy as np
import pandas as pd
from scipy import stats
from statsmodels.stats.multitest import multipletests


@dataclass(frozen=True)
class IntegrationResult:
    metabolite_correlations: pd.DataFrame
    pathway_correlations: pd.DataFrame
    aop_candidates: pd.DataFrame
    summary: dict[str, object]
    warnings: list[str]


def _rank_residualize(values: np.ndarray, covariates: np.ndarray | None) -> np.ndarray:
    ranks = stats.rankdata(values, method="average").astype(float)
    ranks -= ranks.mean()
    if covariates is None or covariates.size == 0:
        return ranks
    design = np.column_stack([np.ones(len(ranks)), covariates])
    beta, *_ = np.linalg.lstsq(design, ranks, rcond=None)
    return ranks - design @ beta


def _encode_covariates(metadata: pd.DataFrame, sample_ids: list[str], covariates: Sequence[str]) -> np.ndarray | None:
    if not covariates:
        return None
    sub = metadata.set_index("sample_id").loc[sample_ids]
    cols: list[np.ndarray] = []
    for name in covariates:
        if name not in sub.columns:
            raise ValueError(f"协变量列不存在于 sample_metadata：{name}")
        series = sub[name]
        numeric = pd.to_numeric(series, errors="coerce")
        if numeric.notna().all():
            arr = numeric.to_numpy(dtype=float)
            sd = arr.std(ddof=0)
            cols.append((arr - arr.mean()) / sd if sd > 0 else arr - arr.mean())
        else:
            dummies = pd.get_dummies(series.astype(str).str.strip(), drop_first=True, dtype=float)
            for col in dummies.columns:
                arr = dummies[col].to_numpy(dtype=float)
                if np.std(arr) > 0:
                    cols.append(arr - arr.mean())
    if not cols:
        return None
    return np.column_stack(cols)


def _spearman_or_partial(
    x: np.ndarray,
    y: np.ndarray,
    cov_matrix: np.ndarray | None,
) -> tuple[float, float]:
    valid = np.isfinite(x) & np.isfinite(y)
    if cov_matrix is not None:
        valid &= np.all(np.isfinite(cov_matrix), axis=1)
    n = int(valid.sum())
    df = n - 2 - (cov_matrix.shape[1] if cov_matrix is not None else 0)
    if n < 5 or df < 2:
        return float("nan"), float("nan")
    xv = x[valid]
    yv = y[valid]
    if np.ptp(xv) == 0 or np.ptp(yv) == 0:
        return 0.0, 1.0
    cv = cov_matrix[valid] if cov_matrix is not None else None
    if cv is None:
        rho, p_val = stats.spearmanr(xv, yv)
        return float(rho), float(p_val)
    rx = _rank_residualize(xv, cv)
    ry = _rank_residualize(yv, cv)
    norm_x = float(np.linalg.norm(rx))
    norm_y = float(np.linalg.norm(ry))
    if norm_x == 0 or norm_y == 0:
        return 0.0, 1.0
    r = float(np.clip(np.dot(rx, ry) / (norm_x * norm_y), -1.0, 1.0))
    if abs(r) >= 1.0:
        return r, 0.0
    t_stat = r * np.sqrt(df / (1.0 - r * r))
    p_val = float(2.0 * stats.t.sf(abs(t_stat), df))
    return r, p_val


def _apply_bh(frame: pd.DataFrame) -> pd.DataFrame:
    out = frame.copy()
    if out.empty:
        out["fdr_bh"] = pd.Series(dtype=float)
        out["significant"] = pd.Series(dtype=bool)
        return out
    out["fdr_bh"] = np.nan
    valid = np.isfinite(out["p_value"].to_numpy(dtype=float))
    if valid.any():
        out.loc[valid, "fdr_bh"] = multipletests(out.loc[valid, "p_value"].to_numpy(dtype=float), method="fdr_bh")[1]
    return out


def compute_pathway_activity_scores(
    qc_matrix: pd.DataFrame,
    pathway_members: pd.DataFrame,
    sample_ids: list[str],
) -> pd.DataFrame:
    """Compute per-sample pathway activity as mean feature z-score (log2 scale)."""
    if pathway_members.empty or not {"pathway_id", "pathway_name"}.issubset(pathway_members.columns):
        return pd.DataFrame()
    id_col = "feature_id" if "feature_id" in pathway_members.columns else ("feature_key" if "feature_key" in pathway_members.columns else None)
    if id_col is None:
        return pd.DataFrame()
    qmat = qc_matrix.copy()
    qmat["feature_id"] = qmat["feature_id"].astype(str).str.strip()
    qmat = qmat.set_index("feature_id")
    scores: dict[str, tuple[str, np.ndarray]] = {}
    for (pid, pname), grp in pathway_members.groupby(["pathway_id", "pathway_name"], sort=True):
        fids = [str(f).strip() for f in grp[id_col].tolist() if str(f).strip() in qmat.index]
        # Strip ion-mode prefixes like POS:123 when needed
        if not fids:
            fids = [
                str(f).strip().split(":", 1)[-1]
                for f in grp[id_col].tolist()
                if str(f).strip().split(":", 1)[-1] in qmat.index
            ]
        fids = list(dict.fromkeys(fids))
        if not fids:
            continue
        sub = qmat.loc[fids, sample_ids].apply(pd.to_numeric, errors="coerce").to_numpy(dtype=float)
        means = np.nanmean(sub, axis=1, keepdims=True)
        stds = np.nanstd(sub, axis=1, ddof=1, keepdims=True)
        stds = np.where((~np.isfinite(stds)) | (stds == 0), 1.0, stds)
        z = (sub - means) / stds
        scores[str(pid)] = (str(pname), np.nanmean(z, axis=0))
    if not scores:
        return pd.DataFrame()
    rows = []
    for pid, (pname, vec) in scores.items():
        row: dict[str, object] = {"pathway_id": pid, "pathway_name": pname}
        for sid, val in zip(sample_ids, vec):
            row[sid] = float(val) if np.isfinite(val) else np.nan
        rows.append(row)
    return pd.DataFrame(rows)


def run_exposome_integration_core(
    pollutant_candidates: pd.DataFrame,
    pollutant_area_matrix: pd.DataFrame,
    qc_matrix: pd.DataFrame,
    sample_metadata: pd.DataFrame,
    *,
    differential_results: pd.DataFrame | None = None,
    pathway_members: pd.DataFrame | None = None,
    ctd_relations: pd.DataFrame | None = None,
    covariates: Sequence[str] = (),
    min_pollutant_detection_rate: float = 0.2,
    min_samples: int = 5,
    fdr_threshold: float = 0.05,
    max_metabolites: int = 100,
) -> IntegrationResult:
    warnings = [
        "暴露-代谢相关分析属于探索性统计关联（exploratory_correlational），不构成因果证明。",
    ]
    meta = sample_metadata.copy()
    meta["sample_id"] = meta["sample_id"].astype(str).str.strip()
    if "sample_type" in meta.columns:
        bio = meta[meta["sample_type"].astype(str).str.strip().str.lower().isin({"sample", "biological", "biological sample"})].copy()
    else:
        bio = meta.copy()
    if "include" in bio.columns:
        bio = bio[~bio["include"].astype(str).str.strip().str.lower().isin({"false", "0", "no"})]

    mat_id_col = "Alignment ID" if "Alignment ID" in pollutant_area_matrix.columns else ("feature_id" if "feature_id" in pollutant_area_matrix.columns else pollutant_area_matrix.columns[0])
    p_mat = pollutant_area_matrix.copy()
    p_mat[mat_id_col] = p_mat[mat_id_col].astype(str).str.strip()
    p_mat = p_mat.drop_duplicates(mat_id_col).set_index(mat_id_col)

    q_mat = qc_matrix.copy()
    if "feature_id" not in q_mat.columns:
        raise ValueError("qc_matrix 缺少 feature_id 列。")
    q_mat["feature_id"] = q_mat["feature_id"].astype(str).str.strip()
    q_mat = q_mat.drop_duplicates("feature_id").set_index("feature_id")

    shared_samples = [
        s for s in bio["sample_id"].tolist()
        if s in p_mat.columns and s in q_mat.columns
    ]
    if len(shared_samples) < min_samples:
        raise ValueError(f"暴露矩阵、QC 矩阵与元数据共享样本仅 {len(shared_samples)} 个，少于 min_samples={min_samples}。")

    cov_matrix = _encode_covariates(bio, shared_samples, covariates)
    if cov_matrix is not None:
        warnings.append(f"已对 Spearman 相关性执行协变量偏秩残差调整：{', '.join(covariates)}。")

    cand_id_col = "Alignment ID" if "Alignment ID" in pollutant_candidates.columns else ("feature_id" if "feature_id" in pollutant_candidates.columns else None)
    if cand_id_col is None:
        raise ValueError("pollutant_candidates 缺少 Alignment ID 或 feature_id 列。")

    # Select endogenous metabolites (prioritize significant/lowest-P from differential results when provided)
    if differential_results is not None and not differential_results.empty and "feature_id" in differential_results.columns:
        diff_df = differential_results.copy()
        diff_df["feature_id"] = diff_df["feature_id"].astype(str).str.strip()
        sort_col = "fdr_bh" if "fdr_bh" in diff_df.columns else ("p_value" if "p_value" in diff_df.columns else None)
        if sort_col:
            diff_df[sort_col] = pd.to_numeric(diff_df[sort_col], errors="coerce")
            diff_df = diff_df.sort_values(sort_col, na_position="last")
        chosen_met_ids = [fid for fid in diff_df["feature_id"].tolist() if fid in q_mat.index][:max_metabolites]
        name_map = {}
        if "Metabolite name" in diff_df.columns:
            name_map = diff_df.drop_duplicates("feature_id").set_index("feature_id")["Metabolite name"].astype(str).to_dict()
    else:
        chosen_met_ids = [str(fid) for fid in q_mat.index[:max_metabolites]]
        name_map = q_mat["Metabolite name"].astype(str).to_dict() if "Metabolite name" in q_mat.columns else {}

    active_pollutants: list[tuple[dict[str, object], np.ndarray, float]] = []
    for rec in pollutant_candidates.to_dict("records"):
        pid = str(rec.get(cand_id_col, "")).strip()
        if pid not in p_mat.index:
            continue
        vals = pd.to_numeric(p_mat.loc[pid, shared_samples], errors="coerce").fillna(0.0).to_numpy(dtype=float)
        det_rate = float(np.mean(vals > 0))
        if det_rate < min_pollutant_detection_rate:
            continue
        active_pollutants.append((rec, vals, det_rate))

    met_corr_rows: list[dict[str, object]] = []
    for rec, p_vals, det_rate in active_pollutants:
        pid = str(rec.get(cand_id_col, "")).strip()
        pname = str(rec.get("clean_metabolite_name") or rec.get("Metabolite name") or pid)
        env_cat = str(rec.get("environmental_category", ""))
        schym = str(rec.get("schymanski_level", ""))
        for mid in chosen_met_ids:
            m_vals = pd.to_numeric(q_mat.loc[mid, shared_samples], errors="coerce").to_numpy(dtype=float)
            rho, p_val = _spearman_or_partial(p_vals, m_vals, cov_matrix)
            met_corr_rows.append({
                "pollutant_id": pid,
                "pollutant_name": pname,
                "environmental_category": env_cat,
                "schymanski_level": schym,
                "pollutant_detection_rate": round(det_rate, 4),
                "metabolite_id": mid,
                "metabolite_name": name_map.get(mid, mid),
                "n_samples": len(shared_samples),
                "method": "partial_spearman" if cov_matrix is not None else "spearman",
                "spearman_rho": rho,
                "p_value": p_val,
                "interpretation_scope": "exploratory_correlational",
            })
    met_corr_df = _apply_bh(pd.DataFrame(met_corr_rows))
    if not met_corr_df.empty:
        met_corr_df["significant"] = met_corr_df["fdr_bh"].le(fdr_threshold)
        met_corr_df = met_corr_df.sort_values(["fdr_bh", "p_value"], na_position="last").reset_index(drop=True)

    pw_corr_rows: list[dict[str, object]] = []
    if pathway_members is not None and not pathway_members.empty:
        pw_scores = compute_pathway_activity_scores(q_mat.reset_index(), pathway_members, shared_samples)
        for rec, p_vals, det_rate in active_pollutants:
            pid = str(rec.get(cand_id_col, "")).strip()
            pname = str(rec.get("clean_metabolite_name") or rec.get("Metabolite name") or pid)
            env_cat = str(rec.get("environmental_category", ""))
            for pw_row in pw_scores.to_dict("records"):
                vec = np.array([float(pw_row[s]) if pd.notna(pw_row[s]) else np.nan for s in shared_samples], dtype=float)
                rho, p_val = _spearman_or_partial(p_vals, vec, cov_matrix)
                pw_corr_rows.append({
                    "pollutant_id": pid,
                    "pollutant_name": pname,
                    "environmental_category": env_cat,
                    "pathway_id": pw_row["pathway_id"],
                    "pathway_name": pw_row["pathway_name"],
                    "n_samples": len(shared_samples),
                    "spearman_rho": rho,
                    "p_value": p_val,
                    "interpretation_scope": "exploratory_correlational",
                })
    pw_corr_df = _apply_bh(pd.DataFrame(pw_corr_rows))
    if not pw_corr_df.empty:
        pw_corr_df["significant"] = pw_corr_df["fdr_bh"].le(fdr_threshold)
        pw_corr_df = pw_corr_df.sort_values(["fdr_bh", "p_value"], na_position="last").reset_index(drop=True)

    # Link correlated pollutants to CTD chemical-gene / chemical-disease entries for AOP candidates
    aop_rows: list[dict[str, object]] = []
    if ctd_relations is not None and not ctd_relations.empty:
        ctd = ctd_relations.copy().fillna("").astype(str)
        name_col = "chemical_name" if "chemical_name" in ctd.columns else ("subject_name" if "subject_name" in ctd.columns else None)
        if name_col:
            ctd["_chem_key"] = ctd[name_col].str.strip().str.casefold()
            ctd_by_name = {k: grp for k, grp in ctd.groupby("_chem_key", sort=False)}
            source_corrs = pw_corr_df if not pw_corr_df.empty else met_corr_df
            target_col = "pathway_name" if not pw_corr_df.empty else "metabolite_name"
            for corr in source_corrs.to_dict("records"):
                pname_key = str(corr.get("pollutant_name", "")).strip().casefold()
                matches = ctd_by_name.get(pname_key)
                if matches is None or matches.empty:
                    continue
                for ctd_row in matches.head(5).to_dict("records"):
                    aop_rows.append({
                        "pollutant_id": corr["pollutant_id"],
                        "pollutant_name": corr["pollutant_name"],
                        "environmental_category": corr.get("environmental_category", ""),
                        "schymanski_level": corr.get("schymanski_level", ""),
                        "correlated_target": corr.get(target_col, ""),
                        "spearman_rho": corr["spearman_rho"],
                        "fdr_bh": corr["fdr_bh"],
                        "ctd_gene_symbol": ctd_row.get("gene_symbol", "") or ctd_row.get("inference_gene_symbol", ""),
                        "ctd_disease_name": ctd_row.get("disease_name", "") or (ctd_row.get("object_name", "") if ctd_row.get("object_type") == "disease" else ""),
                        "ctd_evidence_type": ctd_row.get("evidence_type", "") or ctd_row.get("origin", ""),
                        "review_status": "needs_review",
                        "interpretation_scope": "exploratory_correlational",
                    })
    aop_df = pd.DataFrame(aop_rows)

    summary = {
        "shared_samples": len(shared_samples),
        "active_pollutants": len(active_pollutants),
        "tested_metabolites": len(chosen_met_ids),
        "metabolite_correlations": len(met_corr_df),
        "significant_metabolite_correlations": int(met_corr_df["significant"].sum()) if not met_corr_df.empty else 0,
        "pathway_correlations": len(pw_corr_df),
        "significant_pathway_correlations": int(pw_corr_df["significant"].sum()) if not pw_corr_df.empty else 0,
        "aop_candidates": len(aop_df),
        "covariates_adjusted": list(covariates),
    }
    return IntegrationResult(met_corr_df, pw_corr_df, aop_df, summary, warnings)
