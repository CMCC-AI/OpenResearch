# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "scikit-image>=0.22",
#   "opencv-python-headless>=4.9",
#   "scipy>=1.11",
#   "pandas>=2.1",
#   "numpy>=1.26",
#   "matplotlib>=3.8",
# ]
# ///
"""阈值/分水岭分割与科学图像形态学定量算子（细胞/颗粒计数与统计）"""
import argparse
import json
from pathlib import Path

import cv2
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from scipy import ndimage as ndi
from skimage import color, filters, measure, morphology, segmentation


def main() -> None:
    parser = argparse.ArgumentParser(description="阈值/分水岭分割与形态学定量")
    parser.add_argument("--input", required=True)
    parser.add_argument("--min-area", type=int, default=30)
    parser.add_argument("--invert", default="false")
    parser.add_argument("--out-dir", required=True)
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    img = cv2.imread(args.input, cv2.IMREAD_UNCHANGED)
    if img is None:
        raise FileNotFoundError(f"无法读取图像: {args.input}")
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY) if img.ndim == 3 else img
    if gray.dtype != np.uint8:
        gray = cv2.normalize(gray, None, 0, 255, cv2.NORM_MINMAX).astype(np.uint8)

    work = 255 - gray if args.invert.lower() == "true" else gray
    blur = cv2.GaussianBlur(work, (5, 5), 0)
    thresh = filters.threshold_otsu(blur)
    bw = morphology.remove_small_objects(blur > thresh, min_size=args.min_area)
    bw = ndi.binary_fill_holes(bw)

    dist = ndi.distance_transform_edt(bw)
    local_max = morphology.local_maxima(dist)
    markers = measure.label(local_max)
    labels = segmentation.watershed(-dist, markers, mask=bw)

    rows = []
    for prop in measure.regionprops(labels, intensity_image=gray):
        if prop.area < args.min_area:
            continue
        perim = max(float(prop.perimeter), 1e-6)
        circ = float(4.0 * np.pi * prop.area / (perim ** 2))
        rows.append({
            "object_id": int(prop.label),
            "area_px": int(prop.area),
            "perimeter_px": round(perim, 2),
            "equiv_diameter_px": round(float(prop.equivalent_diameter_area), 2),
            "circularity": round(min(circ, 1.0), 4),
            "mean_intensity": round(float(prop.intensity_mean), 2),
            "centroid_y": round(float(prop.centroid[0]), 1),
            "centroid_x": round(float(prop.centroid[1]), 1),
        })

    df = pd.DataFrame(rows)
    df.to_csv(out_dir / "objects_morphology.csv", index=False)

    overlay = color.label2rgb(labels, image=gray, bg_label=0, alpha=0.35)
    fig, ax = plt.subplots(figsize=(7, 5.5), dpi=180)
    ax.imshow(overlay)
    ax.set_title(f"Watershed Segmentation ({len(rows)} objects)")
    ax.axis("off")
    fig.tight_layout()
    fig.savefig(out_dir / "segmentation_overlay.png", dpi=200)
    plt.close(fig)

    if len(df):
        fig2, ax2 = plt.subplots(figsize=(6, 4), dpi=160)
        ax2.hist(df["area_px"], bins=min(30, max(5, len(df) // 2)), color="#1f77b4", edgecolor="white")
        ax2.set_xlabel("Object Area (px)")
        ax2.set_ylabel("Count")
        ax2.set_title("Object Area Distribution")
        fig2.tight_layout()
        fig2.savefig(out_dir / "area_hist.png", dpi=180)
        plt.close(fig2)

    manifest = {
        "operator": "img_seg_morphology",
        "status": "success",
        "summary": {
            "object_count": len(rows),
            "mean_area_px": round(float(df["area_px"].mean()), 2) if len(df) else 0.0,
            "median_area_px": round(float(df["area_px"].median()), 2) if len(df) else 0.0,
        },
        "outputs": {
            "morphology_csv": str(out_dir / "objects_morphology.csv"),
            "overlay_png": str(out_dir / "segmentation_overlay.png"),
            "area_hist_png": str(out_dir / "area_hist.png") if len(df) else None,
        },
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
