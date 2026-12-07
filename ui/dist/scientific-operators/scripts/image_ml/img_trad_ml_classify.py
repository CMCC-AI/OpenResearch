# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "scikit-image>=0.22",
#   "scikit-learn>=1.4",
#   "opencv-python-headless>=4.9",
#   "pandas>=2.1",
#   "numpy>=1.26",
#   "matplotlib>=3.8",
#   "seaborn>=0.13",
# ]
# ///
"""传统视觉纹理特征（GLCM / LBP / 灰度统计）提取与机器学习分类算子"""
import argparse
import json
from pathlib import Path

import cv2
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import seaborn as sns
from skimage.feature import graycomatrix, graycoprops, local_binary_pattern
from sklearn.ensemble import RandomForestClassifier
from sklearn.metrics import accuracy_score, classification_report, confusion_matrix
from sklearn.model_selection import StratifiedKFold, cross_val_predict
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from sklearn.svm import SVC

EXTS = {".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp"}


def extract_features(path: Path) -> dict[str, float]:
    img = cv2.imread(str(path), cv2.IMREAD_GRAYSCALE)
    if img is None:
        raise ValueError(f"无法读取图像: {path}")
    img = cv2.resize(img, (128, 128))
    glcm = graycomatrix(img // 4, distances=[1, 2], angles=[0, np.pi / 4, np.pi / 2], levels=64, symmetric=True, normed=True)
    lbp = local_binary_pattern(img, P=8, R=1, method="uniform")
    hist, _ = np.histogram(lbp.ravel(), bins=10, range=(0, 10), density=True)
    feats = {
        "mean": float(img.mean()),
        "std": float(img.std()),
        "glcm_contrast": float(graycoprops(glcm, "contrast").mean()),
        "glcm_homogeneity": float(graycoprops(glcm, "homogeneity").mean()),
        "glcm_energy": float(graycoprops(glcm, "energy").mean()),
        "glcm_correlation": float(graycoprops(glcm, "correlation").mean()),
    }
    for i, val in enumerate(hist):
        feats[f"lbp_{i}"] = float(val)
    return feats


def main() -> None:
    parser = argparse.ArgumentParser(description="图像纹理特征提取与 ML 分类")
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--model", default="rf", choices=["rf", "svm"])
    parser.add_argument("--cv", type=int, default=5)
    parser.add_argument("--out-dir", required=True)
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    root = Path(args.data_dir)
    rows = []
    for cls_dir in sorted(p for p in root.iterdir() if p.is_dir()):
        for f in sorted(cls_dir.iterdir()):
            if f.suffix.lower() in EXTS:
                feat = extract_features(f)
                feat["file"] = f.name
                feat["label"] = cls_dir.name
                rows.append(feat)

    df = pd.DataFrame(rows)
    df.to_csv(out_dir / "features.csv", index=False)
    feature_cols = [c for c in df.columns if c not in ("file", "label")]
    X, y = df[feature_cols].to_numpy(), df["label"].to_numpy()
    classes = sorted(df["label"].unique().tolist())
    n_splits = min(args.cv, int(df["label"].value_counts().min()))

    clf = RandomForestClassifier(n_estimators=200, random_state=42) if args.model == "rf" else make_pipeline(StandardScaler(), SVC(kernel="rbf", C=1.0))
    preds = cross_val_predict(clf, X, y, cv=StratifiedKFold(n_splits=max(2, n_splits), shuffle=True, random_state=42))
    acc = float(accuracy_score(y, preds))
    rep = pd.DataFrame(classification_report(y, preds, output_dict=True)).T
    rep.to_csv(out_dir / "classification_report.csv")

    cm = confusion_matrix(y, preds, labels=classes)
    fig, ax = plt.subplots(figsize=(max(5, 0.9 * len(classes) + 2), max(4.5, 0.8 * len(classes) + 2)), dpi=180)
    sns.heatmap(cm, annot=True, fmt="d", cmap="Blues", xticklabels=classes, yticklabels=classes, ax=ax)
    ax.set_xlabel("Predicted")
    ax.set_ylabel("True")
    ax.set_title(f"{args.model.upper()} {n_splits}-Fold CV (Accuracy = {acc:.3f})")
    fig.tight_layout()
    fig.savefig(out_dir / "confusion_matrix.png", dpi=200)
    plt.close(fig)

    manifest = {
        "operator": "img_trad_ml_classify",
        "status": "success",
        "summary": {"n_images": len(df), "classes": classes, "model": args.model, "cv_accuracy": round(acc, 4)},
        "outputs": {
            "features_csv": str(out_dir / "features.csv"),
            "report_csv": str(out_dir / "classification_report.csv"),
            "confusion_matrix_png": str(out_dir / "confusion_matrix.png"),
        },
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
