# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "pandas>=2.1",
#   "scipy>=1.11",
#   "pingouin>=0.5.4",
#   "seaborn>=0.13",
#   "matplotlib>=3.8",
# ]
# ///
"""智能科研组间差异统计检验算子（自动前提检验 + 效应量 + 出版级图表）"""
import argparse
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import pandas as pd
import pingouin as pg
import seaborn as sns
from scipy import stats


def main() -> None:
    parser = argparse.ArgumentParser(description="智能组间差异统计检验")
    parser.add_argument("--input", required=True, help="输入 CSV/TSV 文件")
    parser.add_argument("--group-col", required=True, help="分组列名")
    parser.add_argument("--value-col", required=True, help="数值列名")
    parser.add_argument("--out-dir", required=True, help="输出目录")
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    sep = "\t" if args.input.lower().endswith(".tsv") else ","
    df = pd.read_csv(args.input, sep=sep)[[args.group_col, args.value_col]].dropna()
    df[args.value_col] = pd.to_numeric(df[args.value_col], errors="coerce")
    df = df.dropna()

    groups = [g for g, _ in df.groupby(args.group_col)]
    samples = [sub[args.value_col].values for _, sub in df.groupby(args.group_col)]
    if len(groups) < 2:
        raise ValueError("至少需要 2 个有效分组才能执行差异检验")

    norm_p = []
    for arr in samples:
        if 3 <= len(arr) <= 5000:
            norm_p.append(float(stats.shapiro(arr).pvalue))
        else:
            norm_p.append(0.0)
    is_normal = all(p > 0.05 for p in norm_p)
    levene_p = float(stats.levene(*samples).pvalue) if len(samples) >= 2 else 0.0
    equal_var = levene_p > 0.05

    if len(groups) == 2:
        if is_normal:
            method = "Student's t-test" if equal_var else "Welch's t-test"
            res = pg.ttest(samples[0], samples[1], correction=not equal_var)
            stat_val = float(res["T"].iloc[0])
            p_val = float(res["p-val"].iloc[0])
            eff_name, eff_val = "Cohen's d", float(res["cohen-d"].iloc[0])
        else:
            method = "Mann-Whitney U test"
            res = pg.mwu(samples[0], samples[1])
            stat_val = float(res["U-val"].iloc[0])
            p_val = float(res["p-val"].iloc[0])
            eff_name, eff_val = "RBC", float(res["RBC"].iloc[0])
    else:
        if is_normal and equal_var:
            method = "One-way ANOVA"
            res = pg.anova(data=df, dv=args.value_col, between=args.group_col)
            stat_val = float(res["F"].iloc[0])
            p_val = float(res["p-unc"].iloc[0])
            eff_name, eff_val = "np2", float(res["np2"].iloc[0])
        elif is_normal:
            method = "Welch's ANOVA"
            res = pg.welch_anova(data=df, dv=args.value_col, between=args.group_col)
            stat_val = float(res["F"].iloc[0])
            p_val = float(res["p-unc"].iloc[0])
            eff_name, eff_val = "np2", float(res["np2"].iloc[0])
        else:
            method = "Kruskal-Wallis test"
            res = pg.kruskal(data=df, dv=args.value_col, between=args.group_col)
            stat_val = float(res["H"].iloc[0])
            p_val = float(res["p-unc"].iloc[0])
            eff_name, eff_val = "eps-sq", float(res["eps-sq"].iloc[0])

    desc = df.groupby(args.group_col)[args.value_col].agg(["count", "mean", "std", "median"]).reset_index()
    desc.to_csv(out_dir / "stats_summary.csv", index=False)

    fig, ax = plt.subplots(figsize=(max(5, 1.4 * len(groups) + 2), 4.5), dpi=180)
    sns.boxplot(data=df, x=args.group_col, y=args.value_col, ax=ax, width=0.5, palette="Set2")
    sns.stripplot(data=df, x=args.group_col, y=args.value_col, ax=ax, color="#222222", alpha=0.55, size=4)
    ax.set_title(f"{method}: p = {p_val:.4g}, {eff_name} = {eff_val:.3f}")
    fig.tight_layout()
    fig.savefig(out_dir / "group_compare.png", dpi=200)
    fig.savefig(out_dir / "group_compare.svg")
    plt.close(fig)

    manifest = {
        "operator": "bio_smart_group_test",
        "status": "success",
        "method": method,
        "assumptions": {"shapiro_p": norm_p, "is_normal": is_normal, "levene_p": levene_p, "equal_var": equal_var},
        "summary": {"statistic": stat_val, "p_value": p_val, "effect_size_name": eff_name, "effect_size": eff_val, "n_groups": len(groups)},
        "outputs": {
            "stats_summary": str(out_dir / "stats_summary.csv"),
            "figure_png": str(out_dir / "group_compare.png"),
            "figure_svg": str(out_dir / "group_compare.svg"),
        },
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
