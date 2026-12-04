# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "pandas>=2.1",
#   "lifelines>=0.28",
#   "matplotlib>=3.8",
# ]
# ///
"""生存分析套件（Kaplan-Meier + Log-rank + Cox 比例风险回归）"""
import argparse
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import pandas as pd
from lifelines import CoxPHFitter, KaplanMeierFitter
from lifelines.statistics import multivariate_logrank_test


def main() -> None:
    parser = argparse.ArgumentParser(description="生存分析套件")
    parser.add_argument("--input", required=True)
    parser.add_argument("--time-col", required=True)
    parser.add_argument("--event-col", required=True)
    parser.add_argument("--group-col", required=True)
    parser.add_argument("--covariates", default="")
    parser.add_argument("--out-dir", required=True)
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    df = pd.read_csv(args.input).dropna(subset=[args.time_col, args.event_col, args.group_col])

    lr = multivariate_logrank_test(df[args.time_col], df[args.group_col], df[args.event_col])
    fig, ax = plt.subplots(figsize=(6.5, 4.8), dpi=180)
    km_rows = []
    for name, grp in df.groupby(args.group_col):
        kmf = KaplanMeierFitter()
        kmf.fit(grp[args.time_col], event_observed=grp[args.event_col], label=f"{name} (n={len(grp)})")
        kmf.plot_survival_function(ax=ax, ci_show=True)
        km_rows.append({"group": str(name), "n": len(grp), "events": int(grp[args.event_col].sum()), "median_survival": float(kmf.median_survival_time_) if pd.notna(kmf.median_survival_time_) else None})

    ax.set_title(f"Kaplan-Meier Survival Curve (Log-rank p = {lr.p_value:.4g})")
    ax.set_xlabel(args.time_col)
    ax.set_ylabel("Survival Probability")
    fig.tight_layout()
    fig.savefig(out_dir / "km_curve.png", dpi=200)
    fig.savefig(out_dir / "km_curve.svg")
    plt.close(fig)
    pd.DataFrame(km_rows).to_csv(out_dir / "km_summary.csv", index=False)

    outputs = {"km_summary": str(out_dir / "km_summary.csv"), "figure_png": str(out_dir / "km_curve.png"), "figure_svg": str(out_dir / "km_curve.svg")}
    covs = [c.strip() for c in args.covariates.split(",") if c.strip()]
    if covs:
        cox_df = pd.get_dummies(df[[args.time_col, args.event_col] + covs].dropna(), drop_first=True)
        cph = CoxPHFitter()
        cph.fit(cox_df, duration_col=args.time_col, event_col=args.event_col)
        cph.summary.to_csv(out_dir / "cox_summary.csv")
        outputs["cox_summary"] = str(out_dir / "cox_summary.csv")

    manifest = {
        "operator": "bio_survival_analysis",
        "status": "success",
        "summary": {"logrank_p": float(lr.p_value), "logrank_stat": float(lr.test_statistic), "groups": km_rows},
        "outputs": outputs,
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
