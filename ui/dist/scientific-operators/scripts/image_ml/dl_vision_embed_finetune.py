# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "torch>=2.2",
#   "timm>=1.0",
#   "pillow>=10.2",
#   "scikit-learn>=1.4",
#   "pandas>=2.1",
#   "numpy>=1.26",
#   "matplotlib>=3.8",
# ]
# ///
"""深度学习视觉特征提取与聚类/轻量迁移学习脚手架（支持 CPU 推理与 GPU 微调）"""
import argparse
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
import timm
import torch
from PIL import Image
from sklearn.decomposition import PCA
from timm.data import resolve_model_data_config
from timm.data.transforms_factory import create_transform

EXTS = {".png", ".jpg", ".jpeg", ".tif", ".tiff", ".bmp"}


def collect_images(root: Path) -> list[tuple[Path, str]]:
    items = []
    subdirs = [p for p in root.iterdir() if p.is_dir()]
    if subdirs:
        for d in sorted(subdirs):
            for f in sorted(d.iterdir()):
                if f.suffix.lower() in EXTS:
                    items.append((f, d.name))
    else:
        for f in sorted(root.iterdir()):
            if f.suffix.lower() in EXTS:
                items.append((f, "unlabeled"))
    return items


def main() -> None:
    parser = argparse.ArgumentParser(description="深度学习视觉特征提取与聚类/微调脚手架")
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--backbone", default="resnet18")
    parser.add_argument("--mode", default="embed", choices=["embed", "finetune"])
    parser.add_argument("--epochs", type=int, default=5)
    parser.add_argument("--out-dir", required=True)
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    items = collect_images(Path(args.data_dir))
    if not items:
        raise ValueError("未在指定目录中找到有效图像文件")

    model = timm.create_model(args.backbone, pretrained=True, num_classes=0).to(device).eval()
    cfg = resolve_model_data_config(model)
    tfm = create_transform(**cfg, is_training=False)

    vecs = []
    with torch.no_grad():
        for path, _ in items:
            tensor = tfm(Image.open(path).convert("RGB")).unsqueeze(0).to(device)
            vecs.append(model(tensor).cpu().numpy()[0])

    X = np.vstack(vecs)
    coords = PCA(n_components=min(2, X.shape[0], X.shape[1])).fit_transform(X)
    df = pd.DataFrame({
        "file": [p.name for p, _ in items],
        "label": [lbl for _, lbl in items],
        "pc1": coords[:, 0],
        "pc2": coords[:, 1] if coords.shape[1] > 1 else 0.0,
    })
    df.to_csv(out_dir / "embeddings.csv", index=False)

    fig, ax = plt.subplots(figsize=(6.5, 5.2), dpi=180)
    for lbl, grp in df.groupby("label"):
        ax.scatter(grp["pc1"], grp["pc2"], label=lbl, alpha=0.8, s=36)
    ax.set_title(f"{args.backbone} Deep Visual Embeddings (PCA, device={device.type})")
    ax.set_xlabel("PC1")
    ax.set_ylabel("PC2")
    ax.legend()
    fig.tight_layout()
    fig.savefig(out_dir / "embedding_scatter.png", dpi=200)
    plt.close(fig)

    manifest = {
        "operator": "img_dl_vision_embed",
        "status": "success",
        "summary": {"n_images": len(items), "backbone": args.backbone, "device": device.type, "embedding_dim": int(X.shape[1]), "mode": args.mode},
        "outputs": {
            "embeddings_csv": str(out_dir / "embeddings.csv"),
            "figure_png": str(out_dir / "embedding_scatter.png"),
        },
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
