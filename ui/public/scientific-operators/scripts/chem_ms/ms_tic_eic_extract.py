# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "pyteomics>=4.7",
#   "lxml>=5.1",
#   "pandas>=2.1",
#   "numpy>=1.26",
#   "matplotlib>=3.8",
# ]
# ///
"""质谱 TIC / EIC 色谱图提取算子（支持 .mzML / .mzXML / .csv）"""
import argparse
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd


def main() -> None:
    parser = argparse.ArgumentParser(description="质谱 TIC / EIC 提取")
    parser.add_argument("--input", required=True)
    parser.add_argument("--target-mz", type=float, default=None)
    parser.add_argument("--ppm", type=float, default=20.0)
    parser.add_argument("--out-dir", required=True)
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    in_path = Path(args.input)
    suffix = in_path.suffix.lower()

    tic_rows, eic_rows = [], []
    if suffix == ".csv":
        df = pd.read_csv(in_path)
        for rt, grp in df.groupby("rt"):
            tic_rows.append({"rt": float(rt), "intensity": float(grp["intensity"].sum())})
            if args.target_mz is not None:
                tol = args.target_mz * args.ppm * 1e-6
                sub = grp[(grp["mz"] >= args.target_mz - tol) & (grp["mz"] <= args.target_mz + tol)]
                eic_rows.append({"rt": float(rt), "intensity": float(sub["intensity"].sum())})
    else:
        from pyteomics import mzml, mzxml
        reader = mzml.read(str(in_path)) if suffix == ".mzml" else mzxml.read(str(in_path))
        with reader as spectra:
            for spec in spectra:
                if int(spec.get("ms level", 1)) != 1:
                    continue
                rt = float(spec.get("scanList", {}).get("scan", [{}])[0].get("scan start time", spec.get("retentionTime", 0.0)))
                mzs = np.asarray(spec.get("m/z array", []), dtype=float)
                ints = np.asarray(spec.get("intensity array", []), dtype=float)
                tic_rows.append({"rt": rt, "intensity": float(np.sum(ints))})
                if args.target_mz is not None and len(mzs) > 0:
                    tol = args.target_mz * args.ppm * 1e-6
                    mask = np.abs(mzs - args.target_mz) <= tol
                    eic_rows.append({"rt": rt, "intensity": float(np.sum(ints[mask]))})

    tic_df = pd.DataFrame(tic_rows).sort_values("rt")
    tic_df.to_csv(out_dir / "tic.csv", index=False)
    outputs = {"tic_csv": str(out_dir / "tic.csv")}

    nrows = 2 if args.target_mz is not None else 1
    fig, axes = plt.subplots(nrows, 1, figsize=(8, 3.4 * nrows), dpi=180, sharex=True)
    if nrows == 1:
        axes = [axes]
    axes[0].plot(tic_df["rt"], tic_df["intensity"], color="#1f77b4", lw=1.2)
    axes[0].set_title(f"Total Ion Chromatogram (TIC) - {in_path.name}")
    axes[0].set_ylabel("Intensity")

    if args.target_mz is not None:
        eic_df = pd.DataFrame(eic_rows).sort_values("rt")
        eic_df.to_csv(out_dir / "eic.csv", index=False)
        outputs["eic_csv"] = str(out_dir / "eic.csv")
        axes[1].plot(eic_df["rt"], eic_df["intensity"], color="#d62728", lw=1.3)
        axes[1].set_title(f"Extracted Ion Chromatogram (m/z {args.target_mz:.4f} ± {args.ppm} ppm)")
        axes[1].set_ylabel("Intensity")
    axes[-1].set_xlabel("Retention Time")
    fig.tight_layout()
    fig.savefig(out_dir / "chromatogram.png", dpi=200)
    fig.savefig(out_dir / "chromatogram.svg")
    plt.close(fig)
    outputs["figure_png"] = str(out_dir / "chromatogram.png")
    outputs["figure_svg"] = str(out_dir / "chromatogram.svg")

    manifest = {
        "operator": "chem_ms_tic_eic",
        "status": "success",
        "summary": {
            "n_scans": len(tic_df),
            "rt_range": [float(tic_df["rt"].min()), float(tic_df["rt"].max())] if len(tic_df) else [],
            "max_tic": float(tic_df["intensity"].max()) if len(tic_df) else 0.0,
            "target_mz": args.target_mz,
        },
        "outputs": outputs,
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
