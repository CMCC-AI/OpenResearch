# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "opencv-python-headless>=4.9",
#   "scikit-image>=0.22",
#   "pandas>=2.1",
#   "numpy>=1.26",
#   "matplotlib>=3.8",
# ]
# ///
"""科学图像批量预处理（去噪/CLAHE增强）与质量评估（清晰度/对比度）算子"""
import argparse
import json
from pathlib import Path

import cv2
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd

EXTS = {".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp"}


def main() -> None:
    parser = argparse.ArgumentParser(description="科学图像批量预处理与质检")
    parser.add_argument("--input", required=True)
    parser.add_argument("--denoise", default="bilateral", choices=["none", "gaussian", "bilateral"])
    parser.add_argument("--clahe", default="true")
    parser.add_argument("--out-dir", required=True)
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    proc_dir = out_dir / "processed"
    proc_dir.mkdir(parents=True, exist_ok=True)
    in_path = Path(args.input)
    files = [in_path] if in_path.is_file() else sorted(p for p in in_path.iterdir() if p.suffix.lower() in EXTS)
    use_clahe = args.clahe.lower() == "true"
    clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))

    rows = []
    first_pair = None
    for f in files:
        img = cv2.imread(str(f), cv2.IMREAD_UNCHANGED)
        if img is None:
            continue
        gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY) if img.ndim == 3 else img
        if gray.dtype != np.uint8:
            gray = cv2.normalize(gray, None, 0, 255, cv2.NORM_MINMAX).astype(np.uint8)

        sharp_before = float(cv2.Laplacian(gray, cv2.CV_64F).var())
        proc = gray.copy()
        if args.denoise == "gaussian":
            proc = cv2.GaussianBlur(proc, (5, 5), 0)
        elif args.denoise == "bilateral":
            proc = cv2.bilateralFilter(proc, 7, 50, 50)
        if use_clahe:
            proc = clahe.apply(proc)

        sharp_after = float(cv2.Laplacian(proc, cv2.CV_64F).var())
        cv2.imwrite(str(proc_dir / f"{f.stem}.png"), proc)
        rows.append({
            "file": f.name,
            "width": int(gray.shape[1]),
            "height": int(gray.shape[0]),
            "mean_intensity": round(float(gray.mean()), 2),
            "std_contrast": round(float(gray.std()), 2),
            "sharpness_before": round(sharp_before, 2),
            "sharpness_after": round(sharp_after, 2),
        })
        if first_pair is None:
            first_pair = (f.name, gray, proc)

    qc_df = pd.DataFrame(rows)
    qc_df.to_csv(out_dir / "qc_metrics.csv", index=False)
    outputs = {"qc_csv": str(out_dir / "qc_metrics.csv"), "processed_dir": str(proc_dir)}

    if first_pair is not None:
        name, before, after = first_pair
        fig, axes = plt.subplots(1, 2, figsize=(9, 4.2), dpi=160)
        axes[0].imshow(before, cmap="gray")
        axes[0].set_title(f"Original: {name}")
        axes[0].axis("off")
        axes[1].imshow(after, cmap="gray")
        axes[1].set_title(f"Processed ({args.denoise}, clahe={use_clahe})")
        axes[1].axis("off")
        fig.tight_layout()
        fig.savefig(out_dir / "comparison.png", dpi=180)
        plt.close(fig)
        outputs["figure_png"] = str(out_dir / "comparison.png")

    manifest = {
        "operator": "img_preprocess_qc",
        "status": "success",
        "summary": {"images_processed": len(rows)},
        "outputs": outputs,
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
