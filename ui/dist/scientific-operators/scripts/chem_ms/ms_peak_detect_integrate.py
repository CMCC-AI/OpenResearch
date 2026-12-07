# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "pandas>=2.1",
#   "numpy>=1.26",
#   "scipy>=1.11",
#   "pybaselines>=1.1",
#   "matplotlib>=3.8",
# ]
# ///
"""色谱/质谱信号平滑、ALS 基线校正、自动寻峰与峰面积积分算子"""
import argparse
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from pybaselines import Baseline
from scipy.signal import find_peaks, peak_widths, savgol_filter


def main() -> None:
    parser = argparse.ArgumentParser(description="基线校正与寻峰积分")
    parser.add_argument("--input", required=True)
    parser.add_argument("--x-col", default="rt")
    parser.add_argument("--y-col", default="intensity")
    parser.add_argument("--prominence", type=float, default=0.05)
    parser.add_argument("--out-dir", required=True)
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    df = pd.read_csv(args.input).sort_values(args.x_col)
    x = df[args.x_col].to_numpy(dtype=float)
    y = df[args.y_col].to_numpy(dtype=float)

    win = min(11, len(y) if len(y) % 2 == 1 else len(y) - 1)
    y_smooth = savgol_filter(y, window_length=max(5, win), polyorder=2) if len(y) >= 7 else y.copy()
    baseline, _ = Baseline(x_data=x).asls(y_smooth, lam=1e5, p=0.01)
    y_corr = np.maximum(y_smooth - baseline, 0.0)

    prom = max(float(np.max(y_corr)) * args.prominence, 1e-9)
    peaks, props = find_peaks(y_corr, prominence=prom)
    widths = peak_widths(y_corr, peaks, rel_height=0.9)
    noise = float(np.std(y_corr[y_corr <= np.percentile(y_corr, 25)])) or 1e-9

    peak_rows = []
    for idx, p in enumerate(peaks):
        left = max(0, int(np.floor(widths[2][idx])))
        right = min(len(x) - 1, int(np.ceil(widths[3][idx])))
        area = float(np.trapz(y_corr[left : right + 1], x[left : right + 1]))
        peak_rows.append({
            "peak_id": idx + 1,
            "x_apex": float(x[p]),
            "height": float(y_corr[p]),
            "area": area,
            "snr": float(y_corr[p] / noise),
            "x_left": float(x[left]),
            "x_right": float(x[right]),
        })

    peaks_df = pd.DataFrame(peak_rows)
    peaks_df.to_csv(out_dir / "peaks.csv", index=False)
    pd.DataFrame({args.x_col: x, "raw": y, "baseline": baseline, "corrected": y_corr}).to_csv(out_dir / "corrected_signal.csv", index=False)

    fig, ax = plt.subplots(figsize=(8.5, 4.4), dpi=180)
    ax.plot(x, y, color="#999999", lw=0.8, alpha=0.6, label="Raw")
    ax.plot(x, baseline, color="#ff7f0e", ls="--", lw=1.0, label="ALS Baseline")
    ax.plot(x, y_corr, color="#1f77b4", lw=1.2, label="Corrected")
    if len(peaks):
        ax.scatter(x[peaks], y_corr[peaks], color="#d62728", s=26, zorder=5, label=f"Peaks ({len(peaks)})")
    ax.set_xlabel(args.x_col)
    ax.set_ylabel(args.y_col)
    ax.set_title("Baseline Correction & Peak Integration")
    ax.legend()
    fig.tight_layout()
    fig.savefig(out_dir / "peaks_plot.png", dpi=200)
    fig.savefig(out_dir / "peaks_plot.svg")
    plt.close(fig)

    manifest = {
        "operator": "chem_ms_peak_integrate",
        "status": "success",
        "summary": {"peaks_found": len(peak_rows), "total_area": float(peaks_df["area"].sum()) if len(peak_rows) else 0.0},
        "outputs": {
            "peaks_csv": str(out_dir / "peaks.csv"),
            "corrected_csv": str(out_dir / "corrected_signal.csv"),
            "figure_png": str(out_dir / "peaks_plot.png"),
            "figure_svg": str(out_dir / "peaks_plot.svg"),
        },
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
