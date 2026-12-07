# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "pandas>=2.1",
#   "numpy>=1.26",
#   "scipy>=1.11",
# ]
# ///
"""临床基线特征三线表（Table 1）自动生成算子"""
import argparse
import json
from pathlib import Path

import numpy as np
import pandas as pd
from scipy import stats


def fmt_p(p: float) -> str:
    if np.isnan(p):
        return "-"
    return "<0.001" if p < 0.001 else f"{p:.3f}"


def main() -> None:
    parser = argparse.ArgumentParser(description="临床基线特征三线表生成")
    parser.add_argument("--input", required=True)
    parser.add_argument("--group-col", required=True)
    parser.add_argument("--continuous", default="")
    parser.add_argument("--categorical", default="")
    parser.add_argument("--out-dir", required=True)
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    df = pd.read_csv(args.input).dropna(subset=[args.group_col])
    groups = sorted(df[args.group_col].astype(str).unique().tolist())
    df[args.group_col] = df[args.group_col].astype(str)

    cont_cols = [c.strip() for c in args.continuous.split(",") if c.strip()]
    cat_cols = [c.strip() for c in args.categorical.split(",") if c.strip()]
    if not cont_cols and not cat_cols:
        for col in df.columns:
            if col == args.group_col:
                continue
            if pd.api.types.is_numeric_dtype(df[col]) and df[col].nunique() > 6:
                cont_cols.append(col)
            else:
                cat_cols.append(col)

    rows = [{"Variable": "N", "Overall": str(len(df)), **{g: str((df[args.group_col] == g).sum()) for g in groups}, "P-value": ""}]

    for col in cont_cols:
        series = pd.to_numeric(df[col], errors="coerce")
        samples = [series[df[args.group_col] == g].dropna().values for g in groups]
        normal = all(3 <= len(s) <= 5000 and stats.shapiro(s).pvalue > 0.05 for s in samples if len(s) >= 3)
        if len(groups) == 2 and all(len(s) > 1 for s in samples):
            p = float(stats.ttest_ind(samples[0], samples[1], equal_var=False).pvalue if normal else stats.mannwhitneyu(samples[0], samples[1]).pvalue)
        elif len(groups) > 2 and all(len(s) > 1 for s in samples):
            p = float(stats.f_oneway(*samples).pvalue if normal else stats.kruskal(*samples).pvalue)
        else:
            p = np.nan

        def summarize(vals: np.ndarray) -> str:
            if len(vals) == 0:
                return "-"
            if normal:
                return f"{np.mean(vals):.2f} ± {np.std(vals, ddof=1):.2f}"
            q25, q50, q75 = np.percentile(vals, [25, 50, 75])
            return f"{q50:.2f} [{q25:.2f}, {q75:.2f}]"

        row = {"Variable": f"{col} ({'Mean±SD' if normal else 'Median[IQR]'})", "Overall": summarize(series.dropna().values)}
        for g, s in zip(groups, samples):
            row[g] = summarize(s)
        row["P-value"] = fmt_p(p)
        rows.append(row)

    for col in cat_cols:
        ct = pd.crosstab(df[col].fillna("Missing").astype(str), df[args.group_col])
        p = float(stats.chi2_contingency(ct).pvalue) if ct.shape[0] > 1 and ct.shape[1] > 1 else np.nan
        rows.append({"Variable": f"{col}, n (%)", "Overall": "", **{g: "" for g in groups}, "P-value": fmt_p(p)})
        for level in ct.index:
            tot = int(ct.loc[level].sum())
            row = {"Variable": f"  {level}", "Overall": f"{tot} ({100.0 * tot / len(df):.1f}%)"}
            for g in groups:
                cnt = int(ct.loc[level, g]) if g in ct.columns else 0
                g_tot = int((df[args.group_col] == g).sum())
                row[g] = f"{cnt} ({100.0 * cnt / max(g_tot, 1):.1f}%)"
            row["P-value"] = ""
            rows.append(row)

    out_df = pd.DataFrame(rows)
    out_df.to_csv(out_dir / "table1.csv", index=False)
    md_lines = ["| " + " | ".join(out_df.columns) + " |", "| " + " | ".join(["---"] * len(out_df.columns)) + " |"]
    for _, r in out_df.iterrows():
        md_lines.append("| " + " | ".join(str(r[c]) for c in out_df.columns) + " |")
    (out_dir / "table1.md").write_text("\n".join(md_lines) + "\n", encoding="utf-8")

    manifest = {
        "operator": "bio_clinical_table1",
        "status": "success",
        "summary": {"n_samples": len(df), "groups": groups, "n_continuous": len(cont_cols), "n_categorical": len(cat_cols)},
        "outputs": {"table_csv": str(out_dir / "table1.csv"), "table_md": str(out_dir / "table1.md")},
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
