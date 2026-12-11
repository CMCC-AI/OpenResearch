"""绘制已有三访视 M06 结果和映射状态，不重算统计。"""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import sys
from typing import Any

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.lines import Line2D
import numpy as np
import pandas as pd

if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from storage_paths import resolve_input_path, resolve_output_path


def fingerprint(path: Path) -> dict[str, str]:
    return {"path": str(path), "sha256": hashlib.sha256(path.read_bytes()).hexdigest()}


def load_results(directory: str | Path, mode: str) -> tuple[pd.DataFrame, dict[str, Any]]:
    """Require the actual omnibus design; never invent a directional fold change."""
    folder = resolve_input_path(directory)
    report = json.loads((folder / "differential_report.json").read_text(encoding="utf-8-sig"))
    if report.get("success") is not True or report.get("analysis_design") != "repeated_measures":
        raise ValueError("Expected successful three-visit repeated-measures M06 results.")
    table = pd.read_csv(folder / "differential_results.csv", dtype={"feature_id": str}, low_memory=False)
    required = {"feature_id", "p_value", "p_gg", "partial_eta_squared", "fdr_bh", "significant", "test_status"}
    if missing := required - set(table.columns):
        raise ValueError(f"Missing M06 columns: {sorted(missing)}")
    if table.empty or table.feature_id.duplicated().any():
        raise ValueError("M06 features must be nonempty and unique within each ion mode.")
    for column in ("p_value", "p_gg", "partial_eta_squared", "fdr_bh"):
        table[column] = pd.to_numeric(table[column], errors="raise")
        finite = np.isfinite(table[column])
        if not table.loc[finite, column].between(0, 1).all():
            raise ValueError(f"{column} must lie in [0, 1].")
        if np.isinf(table[column]).any():
            raise ValueError(f"{column} contains infinity.")
    if not np.allclose(table.p_value, table.p_gg, equal_nan=True):
        raise ValueError("Reported P values must match Greenhouse-Geisser corrected P values.")
    flag = table.significant.astype(str).str.lower()
    if not flag.isin(["true", "false"]).all():
        raise ValueError("significant must be boolean.")
    table["significant"] = flag.eq("true")
    threshold = float(report["thresholds"]["fdr"])
    expected = table.fdr_bh.le(threshold) & table.test_status.eq("ok")
    if not table.significant.equals(expected):
        raise ValueError("M06 significant flags disagree with the recorded FDR threshold.")
    if len(table) != report["summary"]["input_features"]:
        raise ValueError("M06 input feature count does not match its report.")
    if int(table.significant.sum()) != report["summary"]["significant_features"]:
        raise ValueError("M06 significant count does not match its report.")
    published = report.get("output_hashes", {}).get("differential_results")
    if published and fingerprint(folder / "differential_results.csv")["sha256"] != published:
        raise ValueError("M06 result hash differs from the published report.")
    table["ion_mode"] = mode
    table["fdr_threshold"] = threshold
    # NaN rows are retained in source data and counted explicitly in the manifest.
    table["plottable"] = (
        np.isfinite(table.p_value) & np.isfinite(table.partial_eta_squared)
        & np.isfinite(table.fdr_bh)
    )
    table["display_neg_log10_p"] = -np.log10(table.p_value.clip(lower=np.finfo(float).tiny))
    return table, report


def mapping_readiness(mapping: pd.DataFrame, results: pd.DataFrame) -> pd.DataFrame:
    """Count actual review states; no pathway statistics are inferred from mapping."""
    required = {"candidate_id", "mapping_status", "kegg_id", "reviewer", "reviewed_at", "evidence"}
    if missing := required - set(mapping.columns):
        raise ValueError(f"Missing mapping columns: {sorted(missing)}")
    if mapping.candidate_id.eq("").any() or mapping.candidate_id.duplicated().any():
        raise ValueError("Mapping candidate IDs must be present and unique.")
    expected_ids = set("feature:" + results.ion_mode + ":" + results.feature_id)
    if set(mapping.candidate_id) != expected_ids:
        raise ValueError("Mapping candidate IDs do not match these unmerged M06 features.")
    approved = mapping.mapping_status.eq("approved")
    valid = approved & mapping.kegg_id.str.fullmatch(r"C\d{5}")
    for column in ("reviewer", "reviewed_at", "evidence"):
        valid &= mapping[column].str.strip().ne("")
    pending = mapping.mapping_status.eq("pending")
    return pd.DataFrame({
        "metric": ["pending_mapping", "approved_documented_kegg_mapping", "fdr_significant_features"],
        "label": ["待审核化合物映射", "已审核有效 KEGG 映射", "FDR 显著特征"],
        "count": [int(pending.sum()), int(valid.sum()), int(results.significant.sum())],
        "unit": ["candidate_entries", "candidate_entries", "features"],
    })


def configure_style() -> None:
    matplotlib.rcParams.update({
        "font.family": "sans-serif",
        "font.sans-serif": ["Microsoft YaHei", "Arial", "DejaVu Sans"],
        "font.size": 9,
        "axes.titlesize": 10,
        "axes.labelsize": 9,
        "xtick.labelsize": 8,
        "ytick.labelsize": 8,
        "legend.fontsize": 8,
        "axes.spines.top": False,
        "axes.spines.right": False,
        "axes.linewidth": 0.7,
        "axes.unicode_minus": False,
        "pdf.fonttype": 42,
        "svg.fonttype": "none",
        "savefig.facecolor": "white",
    })


def export_figure(fig: plt.Figure, output: Path, name: str) -> None:
    # Each figure has one plot area, so multi-panel alignment is not applicable.
    fig.canvas.draw()
    if len(fig.axes) != 1:
        raise ValueError("This exporter expects one plot area per figure.")
    bounds = [float(value) for value in fig.axes[0].get_position().bounds]
    (output / f"{name}.alignment.json").write_text(json.dumps({
        "status": "not_applicable", "reason": "single_plot_area", "axes_bounds_fraction": bounds,
    }, indent=2), encoding="utf-8")
    fig.savefig(output / f"{name}.png", dpi=600)
    fig.savefig(output / f"{name}.pdf", dpi=600)
    fig.savefig(output / f"{name}.svg", dpi=600)
    plt.close(fig)


def plot_differential(results: pd.DataFrame, reports: list[dict[str, Any]], output: Path) -> None:
    fig, ax = plt.subplots(figsize=(7.205, 5.197))
    fig.subplots_adjust(left=0.13, right=0.96, bottom=0.25, top=0.74)
    fig.text(0.07, 0.94, "三时间点差异分析", fontsize=15, weight="bold", color="#233845")
    groups = reports[0]["comparison"]["groups"]
    subjects = [r["repeated_measures"]["complete_subjects"] for r in reports]
    fig.text(0.07, 0.88, " → ".join(groups) + f"  |  POS / NEG 完整配对人数：{subjects[0]} / {subjects[1]}", fontsize=8)
    handles = []
    for mode, color, marker in (("pos", "#568E99", "o"), ("neg", "#416A97", "^")):
        data = results.loc[results.ion_mode.eq(mode)]
        shown = data.loc[data.plottable]
        ax.scatter(shown.partial_eta_squared, shown.display_neg_log10_p,
                   s=9, c=color, marker=marker, alpha=0.55, linewidths=0, rasterized=True)
        significant = shown.loc[shown.significant]
        if not significant.empty:
            ax.scatter(significant.partial_eta_squared, significant.display_neg_log10_p,
                       s=20, c="#AD525A", marker=marker, linewidths=0, rasterized=True)
        handles.append(Line2D([], [], color=color, marker=marker, linestyle="none", markersize=5,
                              label=f"{mode.upper()}：{len(data):,} 个特征，FDR 显著 {int(data.significant.sum()):,}"))
    fig.legend(handles=handles, loc="upper left", bbox_to_anchor=(0.12, 0.84),
               ncol=2, frameon=False, handletextpad=0.4, columnspacing=1.8)
    ax.axhline(-np.log10(0.05), color="#A6AEB5", linestyle="--", linewidth=0.7, zorder=0)
    ax.set(xlabel="总体时间效应量（偏 η²；无上调或下调方向）",
           ylabel="−log10(P，Greenhouse–Geisser 校正)", xlim=(-0.02, 1.02),
           ylim=(-0.10, max(4.0, float(results.display_neg_log10_p.max()) * 1.08)))
    ax.grid(axis="y", color="#E8EDF0", linewidth=0.5)
    ax.set_axisbelow(True)
    fig.text(0.07, 0.145, "虚线：名义 P = 0.05，仅作参考；显著性以各离子模式内 BH-FDR ≤ 0.05 判定。", fontsize=7.5)
    fig.text(0.07, 0.095, "每点为一个质谱特征；总体检验不提供两组 log2FC。保留全部有限统计值，不挑选显著条目。", fontsize=7.5)
    fig.text(0.07, 0.045, "探索性结果：无 QC 样本；仪器漂移与技术重复性未评估。未发现 FDR 显著不等于不存在变化。", fontsize=7.5, color="#765624")
    export_figure(fig, output, "differential_effect_significance")


def plot_readiness(readiness: pd.DataFrame, candidates: int, output: Path) -> None:
    fig, ax = plt.subplots(figsize=(7.205, 4.803))
    fig.subplots_adjust(left=0.33, right=0.94, bottom=0.28, top=0.73)
    fig.text(0.07, 0.94, "通路分析准备状态", fontsize=15, weight="bold", color="#233845")
    fig.text(0.07, 0.86, "尚未富集", fontsize=12, weight="bold", color="#AD772D")
    fig.text(0.31, 0.86, f"候选映射条目 {candidates:,} 条  |  实际通路结果尚未生成", fontsize=8)
    y = np.arange(len(readiness))
    colors = ["#C59C61", "#69929B", "#526C87"]
    ax.barh(y, readiness["count"], height=0.48, color=colors, edgecolor="none")
    upper = max(1, int(readiness["count"].max()))
    for position, count in zip(y, readiness["count"]):
        ax.text(float(count) + upper * 0.025, position, f"{count:,}", va="center", fontsize=10)
    ax.set(yticks=y, yticklabels=readiness.label, xlim=(0, upper * 1.21), xlabel="条目数 / 特征数")
    ax.invert_yaxis()
    ax.spines["left"].set_visible(False)
    ax.tick_params(axis="y", length=0, pad=8)
    # Keep the count labels clear of vertical grid lines near bar endpoints.
    ax.grid(False)
    ax.set_axisbelow(True)
    fig.text(0.07, 0.16, "有效映射：状态已批准、KEGG ID 格式有效，且审核人、审核时间与证据均已填写。", fontsize=7.5)
    fig.text(0.07, 0.105, "此图仅展示分析准备状态；未计算通路 P 值、FDR、富集倍数或通路影响值。", fontsize=7.5)
    fig.text(0.07, 0.05, "映射未就绪，且当前 FDR 显著特征为 0；尚不能据此判断任何通路富集、激活或抑制。", fontsize=7.5, color="#765624")
    export_figure(fig, output, "pathway_readiness")


def run(pos_dir: str | Path, neg_dir: str | Path, mapping_path: str | Path, output_dir: str | Path) -> Path:
    pos, pos_report = load_results(pos_dir, "pos")
    neg, neg_report = load_results(neg_dir, "neg")
    if pos_report["comparison"]["groups"] != neg_report["comparison"]["groups"]:
        raise ValueError("POS and NEG must describe the same ordered visits.")
    for report in (pos_report, neg_report):
        if float(report["thresholds"]["fdr"]) != 0.05:
            raise ValueError("This figure contract requires the recorded FDR threshold to be 0.05.")
        if report.get("input_provenance", {}).get("qc_mode") != "no_qc":
            raise ValueError("This exploratory figure contract requires qc_mode=no_qc.")
    results = pd.concat([pos, neg], ignore_index=True)
    if not results.plottable.any():
        raise ValueError("No finite statistics available for plotting.")
    mapping_file = resolve_input_path(mapping_path)
    mapping = pd.read_csv(mapping_file, dtype=str, keep_default_na=False)
    readiness = mapping_readiness(mapping, results)
    destination = resolve_output_path(output_dir)
    inputs = [mapping_file]
    for folder in (pos_dir, neg_dir):
        inputs.extend(resolve_input_path(folder) / name for name in ("differential_results.csv", "differential_report.json"))
    if any(path.is_relative_to(destination) for path in inputs):
        raise ValueError("Figure output directory must not contain the source files.")
    destination.mkdir(parents=True, exist_ok=False)
    results.to_csv(destination / "differential_source.csv", index=False, encoding="utf-8-sig")
    readiness.to_csv(destination / "pathway_readiness_source.csv", index=False, encoding="utf-8-sig")
    configure_style()
    plot_differential(results, [pos_report, neg_report], destination)
    plot_readiness(readiness, len(mapping), destination)
    manifest = {
        "backend": "python_matplotlib", "inputs": [fingerprint(p) for p in inputs],
        "contract": {
            "question": "Do current three-visit M06 results support feature differences and pathway analysis?",
            "figure_1_claim": f"{int(results.significant.sum())} features meet the original per-mode BH-FDR threshold.",
            "figure_2_claim": "Pathway analysis has not been run; this is mapping readiness only.",
            "archetype": "quantitative_grid", "width_mm": 183, "formats": ["png_600dpi", "pdf", "svg"],
        },
        "statistics": [r["statistics"] for r in (pos_report, neg_report)],
        "subjects": [r["repeated_measures"] for r in (pos_report, neg_report)],
        "input_provenance": [r["input_provenance"] for r in (pos_report, neg_report)],
        "counts": {"input_features": len(results), "plotted_features": int(results.plottable.sum()),
                   "excluded_nonfinite_statistics": int((~results.plottable).sum()),
                   "zero_p_display_clipped": int(results.p_value.eq(0).sum()),
                   "fdr_significant_features": int(results.significant.sum()), "mapping_candidates": len(mapping)},
        "pathway_statistics_available": False,
        "exclusion_rule": "Only rows with nonfinite P, partial eta squared, or FDR are not drawn; source CSV retains all rows.",
        "uncertainty": "No error bars: individual feature statistics and exact entry counts, not replicate summary means.",
        "notes": "No statistics were recomputed. FDR families remain separate by ion mode. Mapping entries are not confirmed unique metabolites.",
    }
    (destination / "figure_manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return destination


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pos-dir", required=True)
    parser.add_argument("--neg-dir", required=True)
    parser.add_argument("--mapping", required=True)
    parser.add_argument("--output-dir", required=True, help="New directory under the configured outputs root")
    args = parser.parse_args()
    print(run(args.pos_dir, args.neg_dir, args.mapping, args.output_dir))


if __name__ == "__main__":
    main()
