# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "rdkit>=2023.9",
#   "pandas>=2.1",
#   "numpy>=1.26",
#   "scikit-learn>=1.4",
#   "matplotlib>=3.8",
# ]
# ///
"""小分子描述符计算（Lipinski 五规则 / Morgan 指纹）与 QSAR 基线建模算子"""
import argparse
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from rdkit import Chem
from rdkit.Chem import AllChem, Descriptors, Lipinski
from sklearn.ensemble import RandomForestRegressor
from sklearn.metrics import r2_score, root_mean_squared_error
from sklearn.model_selection import KFold, cross_val_predict


def main() -> None:
    parser = argparse.ArgumentParser(description="小分子描述符与 QSAR 基线建模")
    parser.add_argument("--input", required=True)
    parser.add_argument("--smiles-col", default="smiles")
    parser.add_argument("--target-col", default="")
    parser.add_argument("--out-dir", required=True)
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    df = pd.read_csv(args.input)

    rows, fps, valid_idx = [], [], []
    for idx, smi in enumerate(df[args.smiles_col].astype(str)):
        mol = Chem.MolFromSmiles(smi)
        if mol is None:
            continue
        mw = Descriptors.MolWt(mol)
        logp = Descriptors.MolLogP(mol)
        hbd = Lipinski.NumHDonors(mol)
        hba = Lipinski.NumHAcceptors(mol)
        tpsa = Descriptors.TPSA(mol)
        ro5_pass = int(mw <= 500 and logp <= 5 and hbd <= 5 and hba <= 10)
        rows.append({"row_index": idx, "smiles": smi, "MW": round(mw, 2), "LogP": round(logp, 3), "HBD": hbd, "HBA": hba, "TPSA": round(tpsa, 2), "Lipinski_Pass": ro5_pass})
        fp = AllChem.GetMorganFingerprintAsBitVect(mol, 2, nBits=1024)
        fps.append(np.asarray(fp, dtype=np.float32))
        valid_idx.append(idx)

    desc_df = pd.DataFrame(rows)
    desc_df.to_csv(out_dir / "descriptors.csv", index=False)
    outputs = {"descriptors_csv": str(out_dir / "descriptors.csv")}
    qsar_summary = None

    if args.target_col and args.target_col in df.columns and len(valid_idx) >= 10:
        y = pd.to_numeric(df.loc[valid_idx, args.target_col], errors="coerce").to_numpy()
        mask = np.isfinite(y)
        X = np.vstack([fps[i] for i in range(len(fps)) if mask[i]])
        y = y[mask]
        cv = KFold(n_splits=min(5, len(y)), shuffle=True, random_state=42)
        preds = cross_val_predict(RandomForestRegressor(n_estimators=200, random_state=42, n_jobs=-1), X, y, cv=cv)
        r2 = float(r2_score(y, preds))
        rmse = float(root_mean_squared_error(y, preds))
        qsar_summary = {"target": args.target_col, "n_samples": len(y), "cv_r2": round(r2, 4), "cv_rmse": round(rmse, 4)}
        (out_dir / "qsar_metrics.json").write_text(json.dumps(qsar_summary, indent=2), encoding="utf-8")
        outputs["qsar_metrics"] = str(out_dir / "qsar_metrics.json")

        fig, ax = plt.subplots(figsize=(5.2, 5.0), dpi=180)
        ax.scatter(y, preds, alpha=0.7, color="#1f77b4")
        lo, hi = float(min(y.min(), preds.min())), float(max(y.max(), preds.max()))
        ax.plot([lo, hi], [lo, hi], "r--", lw=1.2)
        ax.set_xlabel(f"Observed {args.target_col}")
        ax.set_ylabel(f"Predicted {args.target_col}")
        ax.set_title(f"5-Fold CV QSAR (R² = {r2:.3f}, RMSE = {rmse:.3f})")
        fig.tight_layout()
        fig.savefig(out_dir / "qsar_parity.png", dpi=200)
        plt.close(fig)
        outputs["figure_png"] = str(out_dir / "qsar_parity.png")

    manifest = {
        "operator": "chem_mol_descriptors_qsar",
        "status": "success",
        "summary": {"valid_molecules": len(desc_df), "lipinski_pass_count": int(desc_df["Lipinski_Pass"].sum()) if len(desc_df) else 0, "qsar": qsar_summary},
        "outputs": outputs,
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
