"""生成发表级科研图表（300 DPI PNG + 矢量 SVG，无头渲染）。"""

from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
from typing import Any

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd

from storage_paths import get_output_root, portable_path, resolve_output_path


plt.rcParams["axes.unicode_minus"] = False
plt.rcParams["font.sans-serif"] = ["DejaVu Sans", "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", "SimHei"]


def _save_pair(fig: plt.Figure, out_dir: Path, stem: str, dpi: int) -> dict[str, str]:
    png_path = out_dir / f"{stem}.png"
    svg_path = out_dir / f"{stem}.svg"
    fig.savefig(png_path, dpi=dpi, bbox_inches="tight", facecolor="white")
    fig.savefig(svg_path, bbox_inches="tight", facecolor="white")
    plt.close(fig)
    return {"png": portable_path(png_path), "svg": portable_path(svg_path)}


def _plot_qc_pca(pca_csv: Path, out_dir: Path, dpi: int) -> dict[str, str] | None:
    df = pd.read_csv(pca_csv, encoding="utf-8-sig")
    if df.empty or not {"stage", "group", "PC1", "PC2"}.issubset(df.columns):
        return None
    stages = [s for s in ("before", "after") if s in set(df["stage"].astype(str))]
    if not stages:
        return None
    fig, axes = plt.subplots(1, len(stages), figsize=(5.2 * len(stages), 4.2), squeeze=False)
    for ax, stage in zip(axes[0], stages):
        sub = df[df["stage"].astype(str) == stage]
        for grp_name, grp_df in sub.groupby("group", sort=True):
            marker = "^" if str(grp_name).lower() == "qc" else "o"
            ax.scatter(grp_df["PC1"], grp_df["PC2"], label=str(grp_name), s=42, alpha=0.85, marker=marker)
        ev1 = sub["PC1_explained_variance_ratio"].iloc[0] * 100 if "PC1_explained_variance_ratio" in sub.columns else None
        ev2 = sub["PC2_explained_variance_ratio"].iloc[0] * 100 if "PC2_explained_variance_ratio" in sub.columns else None
        ax.set_xlabel(f"PC1 ({ev1:.1f}%)" if ev1 is not None and pd.notna(ev1) else "PC1")
        ax.set_ylabel(f"PC2 ({ev2:.1f}%)" if ev2 is not None and pd.notna(ev2) else "PC2")
        ax.set_title(f"QC PCA ({stage})")
        ax.grid(alpha=0.25, linestyle="--")
        ax.legend(frameon=False, fontsize=8)
    fig.tight_layout()
    return _save_pair(fig, out_dir, "fig1_qc_pca", dpi)


def _plot_volcano(diff_csv: Path, out_dir: Path, stem: str, dpi: int) -> dict[str, str] | None:
    df = pd.read_csv(diff_csv, encoding="utf-8-sig")
    if df.empty or not {"log2fc", "p_value"}.issubset(df.columns):
        return None
    x = pd.to_numeric(df["log2fc"], errors="coerce")
    p = pd.to_numeric(df["p_value"], errors="coerce")
    valid = np.isfinite(x) & np.isfinite(p) & (p > 0)
    if valid.sum() == 0:
        return None
    sub = df.loc[valid].copy()
    sub["_x"] = x[valid]
    sub["_y"] = -np.log10(np.clip(p[valid], 1e-300, 1.0))
    sig = sub["significant"].astype(str).str.lower().isin({"true", "1"}) if "significant" in sub.columns else pd.Series(False, index=sub.index)
    up = sig & sub["_x"].gt(0)
    down = sig & sub["_x"].lt(0)
    ns = ~(up | down)

    fig, ax = plt.subplots(figsize=(5.8, 4.4))
    ax.scatter(sub.loc[ns, "_x"], sub.loc[ns, "_y"], c="#94a3b8", s=16, alpha=0.55, label=f"NS ({int(ns.sum())})")
    ax.scatter(sub.loc[up, "_x"], sub.loc[up, "_y"], c="#dc2626", s=24, alpha=0.85, label=f"UP ({int(up.sum())})")
    ax.scatter(sub.loc[down, "_x"], sub.loc[down, "_y"], c="#2563eb", s=24, alpha=0.85, label=f"DOWN ({int(down.sum())})")
    ax.axvline(0.585, color="#64748b", linestyle="--", linewidth=0.8)
    ax.axvline(-0.585, color="#64748b", linestyle="--", linewidth=0.8)
    ax.axhline(-np.log10(0.05), color="#64748b", linestyle=":", linewidth=0.8)
    ax.set_xlabel("log2 Fold Change")
    ax.set_ylabel("-log10(P-value)")
    ax.set_title("Volcano Plot")
    ax.legend(frameon=False, fontsize=8)
    ax.grid(alpha=0.2, linestyle="--")
    fig.tight_layout()
    return _save_pair(fig, out_dir, stem, dpi)


def _plot_source_composition(summary_csv: Path, out_dir: Path, dpi: int) -> dict[str, str] | None:
    df = pd.read_csv(summary_csv, encoding="utf-8-sig")
    if df.empty or not {"category", "dedup_compound_count"}.issubset(df.columns):
        return None
    env_rows = df[df["category"].astype(str).str.startswith(("env:", "domain:", "schymanski:"))].copy()
    if env_rows.empty:
        return None
    env_rows = env_rows.sort_values("dedup_compound_count", ascending=True).tail(15)
    fig, ax = plt.subplots(figsize=(6.4, max(3.6, 0.32 * len(env_rows))))
    labels = env_rows["label"].astype(str) if "label" in env_rows.columns else env_rows["category"].astype(str)
    ax.barh(labels, pd.to_numeric(env_rows["dedup_compound_count"], errors="coerce").fillna(0), color="#0ea5a4")
    ax.set_xlabel("Deduplicated Compound Count")
    ax.set_title("Exposome Source & Confidence Summary")
    ax.grid(axis="x", alpha=0.25, linestyle="--")
    fig.tight_layout()
    return _save_pair(fig, out_dir, "fig3_source_composition", dpi)


def _plot_pathway_bubble(pathway_csv: Path, out_dir: Path, dpi: int) -> dict[str, str] | None:
    df = pd.read_csv(pathway_csv, encoding="utf-8-sig")
    if df.empty or not {"pathway_name", "p_value", "pathway_fdr_bh", "hits"}.issubset(df.columns):
        return None
    df = df.copy()
    df["p_value"] = pd.to_numeric(df["p_value"], errors="coerce")
    df["pathway_fdr_bh"] = pd.to_numeric(df["pathway_fdr_bh"], errors="coerce")
    df["hits"] = pd.to_numeric(df["hits"], errors="coerce").fillna(0)
    df["impact"] = pd.to_numeric(df.get("impact", 0), errors="coerce").fillna(0)
    df = df.dropna(subset=["p_value"]).sort_values(["pathway_fdr_bh", "p_value"]).head(15)
    if df.empty:
        return None
    y_vals = -np.log10(np.clip(df["p_value"], 1e-300, 1.0))
    x_vals = df["impact"] if df["impact"].max() > 0 else df["hits"]
    sizes = np.clip(df["hits"].to_numpy(dtype=float) * 45.0, 35.0, 420.0)
    fig, ax = plt.subplots(figsize=(6.8, 4.8))
    sc = ax.scatter(x_vals, y_vals, s=sizes, c=df["pathway_fdr_bh"], cmap="viridis_r", alpha=0.85, edgecolors="#1e293b", linewidth=0.5)
    fig.colorbar(sc, ax=ax, label="BH-FDR")
    for _, row in df.head(6).iterrows():
        xv = row["impact"] if df["impact"].max() > 0 else row["hits"]
        yv = -np.log10(max(float(row["p_value"]), 1e-300))
        ax.annotate(str(row["pathway_name"])[:28], (xv, yv), fontsize=7, xytext=(4, 4), textcoords="offset points")
    ax.set_xlabel("Topology Impact" if df["impact"].max() > 0 else "Hit Count")
    ax.set_ylabel("-log10(P-value)")
    ax.set_title("KEGG Pathway Enrichment Bubble Plot")
    ax.grid(alpha=0.25, linestyle="--")
    fig.tight_layout()
    return _save_pair(fig, out_dir, "fig4_pathway_bubble", dpi)


def _plot_exposome_heatmap(corr_csv: Path, out_dir: Path, dpi: int) -> dict[str, str] | None:
    df = pd.read_csv(corr_csv, encoding="utf-8-sig")
    if df.empty or not {"pollutant_name", "metabolite_name", "spearman_rho"}.issubset(df.columns):
        return None
    df["spearman_rho"] = pd.to_numeric(df["spearman_rho"], errors="coerce")
    df = df.dropna(subset=["spearman_rho"])
    if df.empty:
        return None
    top_p = df.groupby("pollutant_name")["spearman_rho"].apply(lambda s: s.abs().max()).nlargest(12).index.tolist()
    top_m = df.groupby("metabolite_name")["spearman_rho"].apply(lambda s: s.abs().max()).nlargest(15).index.tolist()
    sub = df[df["pollutant_name"].isin(top_p) & df["metabolite_name"].isin(top_m)]
    pivot = sub.pivot_table(index="pollutant_name", columns="metabolite_name", values="spearman_rho", aggfunc="mean").fillna(0.0)
    if pivot.empty:
        return None
    fig, ax = plt.subplots(figsize=(max(6.0, 0.52 * pivot.shape[1] + 2.0), max(3.8, 0.42 * pivot.shape[0] + 1.4)))
    im = ax.imshow(pivot.to_numpy(dtype=float), cmap="RdBu_r", vmin=-1, vmax=1, aspect="auto")
    fig.colorbar(im, ax=ax, label="Spearman rho")
    ax.set_xticks(range(pivot.shape[1]))
    ax.set_xticklabels([str(c)[:18] for c in pivot.columns], rotation=45, ha="right", fontsize=7)
    ax.set_yticks(range(pivot.shape[0]))
    ax.set_yticklabels([str(r)[:22] for r in pivot.index], fontsize=8)
    ax.set_title("Exposome-Metabolome Correlation Heatmap")
    fig.tight_layout()
    return _save_pair(fig, out_dir, "fig5_exposome_heatmap", dpi)


def generate_metabolomics_figures(
    output_dir: str | Path = "outputs/figures",
    *,
    dpi: int = 300,
    qc_pca_csv: str | Path | None = None,
    differential_results_csv: str | Path | None = None,
    source_summary_csv: str | Path | None = None,
    pathway_results_csv: str | Path | None = None,
    exposome_corr_csv: str | Path | None = None,
) -> dict[str, Any]:
    out_root = get_output_root()
    dest = resolve_output_path(output_dir)
    dest.mkdir(parents=True, exist_ok=True)

    def _find(explicit: str | Path | None, pattern: str) -> Path | None:
        if explicit is not None:
            p = Path(explicit)
            return p if p.is_file() else (out_root / p if (out_root / p).is_file() else None)
        hits = sorted(out_root.rglob(pattern), key=lambda x: x.stat().st_mtime, reverse=True)
        return hits[0] if hits else None

    generated: dict[str, dict[str, str]] = {}
    skipped: dict[str, str] = {}

    jobs = [
        ("fig1_qc_pca", _find(qc_pca_csv, "qc_pca_coordinates.csv"), lambda p: _plot_qc_pca(p, dest, dpi)),
        ("fig2_volcano", _find(differential_results_csv, "differential_results.csv"), lambda p: _plot_volcano(p, dest, "fig2_volcano", dpi)),
        ("fig3_source_composition", _find(source_summary_csv, "*_source_classification_summary.csv"), lambda p: _plot_source_composition(p, dest, dpi)),
        ("fig4_pathway_bubble", _find(pathway_results_csv, "pathway_results.csv"), lambda p: _plot_pathway_bubble(p, dest, dpi)),
        ("fig5_exposome_heatmap", _find(exposome_corr_csv, "pollutant_metabolite_correlations.csv"), lambda p: _plot_exposome_heatmap(p, dest, dpi)),
    ]
    for name, src, fn in jobs:
        if src is None:
            skipped[name] = "missing_upstream_artifact"
            continue
        res = fn(src)
        if res is None:
            skipped[name] = "insufficient_or_empty_data"
        else:
            generated[name] = res

    manifest = {
        "schema_version": 1,
        "pipeline": "metabolomics_figures",
        "created_at": datetime.now(timezone.utc).isoformat(),
        "dpi": dpi,
        "generated": generated,
        "skipped": skipped,
    }
    manifest_path = dest / "figures_manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    return {
        "success": True,
        "status": "completed" if generated else "no_figures_generated",
        "message": f"已生成 {len(generated)} 组发表级图表（PNG+SVG，{dpi} DPI），跳过 {len(skipped)} 组。",
        "summary": {
            "generated_count": len(generated),
            "skipped_count": len(skipped),
            "dpi": dpi,
        },
        "artifacts": {
            "figures_dir": portable_path(dest),
            "figures_manifest": portable_path(manifest_path),
            **{k: v["png"] for k, v in generated.items()},
        },
        "warnings": [f"{k}: {v}" for k, v in skipped.items()],
    }
