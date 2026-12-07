# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "pandas>=2.1",
#   "numpy>=1.26",
#   "scipy>=1.11",
#   "statsmodels>=0.14",
#   "seaborn>=0.13",
#   "matplotlib>=3.8",
# ]
# ///
"""组学差异表达分析与出版级火山图/热图算子"""
import argparse
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import seaborn as sns
from scipy import stats
from statsmodels.stats.multitest import multipletests


def main() -> None:
    parser = argparse.ArgumentParser(description="组学差异表达分析与火山图")
    parser.add_argument("--matrix", required=True)
    parser.add_argument("--meta", required=True)
    parser.add_argument("--case-group", required=True)
    parser.add_argument("--control-group", required=True)
    parser.add_argument("--fc-thresh", type=float, default=1.0)
    parser.add_argument("--fdr-thresh", type=float, default=0.05)
    parser.add_argument("--out-dir", required=True)
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    mat = pd.read_csv(args.matrix, index_col=0)
    meta = pd.read_csv(args.meta)
    case_samples = [s for s in meta.loc[meta["group"] == args.case_group, "sample"] if s in mat.columns]
    ctrl_samples = [s for s in meta.loc[meta["group"] == args.control_group, "sample"] if s in mat.columns]
    if len(case_samples) < 2 or len(ctrl_samples) < 2:
        raise ValueError("实验组与对照组均至少需要 2 个匹配样本")

    rows = []
    for feature, row in mat.iterrows():
        c1 = pd.to_numeric(row[case_samples], errors="coerce").dropna().values
        c0 = pd.to_numeric(row[ctrl_samples], errors="coerce").dropna().values
        if len(c1) < 2 or len(c0) < 2:
            continue
        m1, m0 = float(np.mean(c1)), float(np.mean(c0))
        log2fc = float(np.log2((m1 + 1e-6) / (m0 + 1e-6))) if (m1 >= 0 and m0 >= 0) else float(m1 - m0)
        p = float(stats.ttest_ind(c1, c0, equal_var=False).pvalue)
        rows.append({"feature": str(feature), "mean_case": m1, "mean_control": m0, "log2FC": log2fc, "pvalue": p if np.isfinite(p) else 1.0})

    res = pd.DataFrame(rows)
    res["fdr"] = multipletests(res["pvalue"].values, method="fdr_bh")[1]
    res["neg_log10_fdr"] = -np.log10(np.clip(res["fdr"].values, 1e-300, 1.0))
    res["regulation"] = np.where((res["fdr"] < args.fdr_thresh) & (res["log2FC"] >= args.fc_thresh), "Up", np.where((res["fdr"] < args.fdr_thresh) & (res["log2FC"] <= -args.fc_thresh), "Down", "NS"))
    res = res.sort_values(["fdr", "pvalue"])
    res.to_csv(out_dir / "deg_results.csv", index=False)

    fig, ax = plt.subplots(figsize=(6.5, 5.2), dpi=180)
    palette = {"Up": "#d62728", "Down": "#1f77b4", "NS": "#bdbdbd"}
    sns.scatterplot(data=res, x="log2FC", y="neg_log10_fdr", hue="regulation", palette=palette, s=22, alpha=0.8, ax=ax, edgecolor=None)
    ax.axvline(args.fc_thresh, color="#666", ls="--", lw=0.8)
    ax.axvline(-args.fc_thresh, color="#666", ls="--", lw=0.8)
    ax.axhline(-np.log10(args.fdr_thresh), color="#666", ls="--", lw=0.8)
    ax.set_title(f"Volcano Plot ({args.case_group} vs {args.control_group})")
    ax.set_ylabel("-log10(FDR)")
    fig.tight_layout()
    fig.savefig(out_dir / "volcano.png", dpi=200)
    fig.savefig(out_dir / "volcano.svg")
    plt.close(fig)

    top_feats = res.head(min(30, len(res)))["feature"].tolist()
    sub = mat.loc[top_feats, case_samples + ctrl_samples].apply(pd.to_numeric, errors="coerce").fillna(0)
    z = sub.sub(sub.mean(axis=1), axis=0).div(sub.std(axis=1).replace(0, 1), axis=0)
    fig2, ax2 = plt.subplots(figsize=(max(6, 0.4 * len(z.columns) + 2), max(5, 0.25 * len(z.index) + 2)), dpi=160)
    sns.heatmap(z, cmap="vlag", center=0, ax=ax2)
    ax2.set_title("Top Differential Features (Row Z-score)")
    fig2.tight_layout()
    fig2.savefig(out_dir / "top_heatmap.png", dpi=180)
    plt.close(fig2)

    manifest = {
        "operator": "bio_diff_expression",
        "status": "success",
        "summary": {
            "total_features": len(res),
            "up_regulated": int((res["regulation"] == "Up").sum()),
            "down_regulated": int((res["regulation"] == "Down").sum()),
            "top_5_features": res.head(5)["feature"].tolist(),
        },
        "outputs": {
            "deg_csv": str(out_dir / "deg_results.csv"),
            "volcano_png": str(out_dir / "volcano.png"),
            "volcano_svg": str(out_dir / "volcano.svg"),
            "heatmap_png": str(out_dir / "top_heatmap.png"),
        },
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
