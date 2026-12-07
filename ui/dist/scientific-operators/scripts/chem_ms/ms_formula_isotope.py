# /// script
# requires-python = ">=3.10"
# dependencies = [
#   "molmass>=2024.5",
#   "pandas>=2.1",
#   "matplotlib>=3.8",
# ]
# ///
"""精确质量数（m/z）候选分子式推算与理论同位素分布模拟算子"""
import argparse
import json
from pathlib import Path

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import pandas as pd
from molmass import Formula

ADDUCTS = {
    "[M+H]+": 1.007276,
    "[M+Na]+": 22.989218,
    "[M+K]+": 38.963158,
    "[M-H]-": -1.007276,
    "[M+Cl]-": 34.969402,
    "[M]": 0.0,
}

MASS_C = 12.0
MASS_H = 1.007825032
MASS_N = 14.003074005
MASS_O = 15.994914620
MASS_S = 31.972071174


def main() -> None:
    parser = argparse.ArgumentParser(description="精确质量数分子式推算与同位素模拟")
    parser.add_argument("--mz", type=float, required=True)
    parser.add_argument("--adduct", default="[M+H]+")
    parser.add_argument("--ppm", type=float, default=10.0)
    parser.add_argument("--out-dir", required=True)
    args = parser.parse_args()

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    shift = ADDUCTS.get(args.adduct, 1.007276)
    neutral_mass = args.mz - shift
    tol_da = args.mz * args.ppm * 1e-6

    candidates = []
    max_c = min(60, int(neutral_mass // MASS_C))
    for c in range(1, max_c + 1):
        rem_c = neutral_mass - c * MASS_C
        if rem_c < -tol_da:
            break
        for n in range(0, min(12, int((rem_c + tol_da) // MASS_N) + 1)):
            rem_n = rem_c - n * MASS_N
            for o in range(0, min(16, int((rem_n + tol_da) // MASS_O) + 1)):
                rem_o = rem_n - o * MASS_O
                for s in range(0, min(4, int((rem_o + tol_da) // MASS_S) + 1)):
                    rem_s = rem_o - s * MASS_S
                    h = int(round(rem_s / MASS_H))
                    if h < 0 or h > 2 * c + n + 2:
                        continue
                    # Nitrogen rule + RDB check
                    rdb = c - h / 2.0 + n / 2.0 + 1.0
                    if rdb < -0.5 or (h + n) % 2 != 0:
                        continue
                    calc_neutral = c * MASS_C + h * MASS_H + n * MASS_N + o * MASS_O + s * MASS_S
                    calc_mz = calc_neutral + shift
                    err_ppm = (args.mz - calc_mz) / args.mz * 1e6
                    if abs(err_ppm) <= args.ppm:
                        fstr = f"C{c}H{h}" + (f"N{n}" if n else "") + (f"O{o}" if o else "") + (f"S{s}" if s else "")
                        candidates.append({"formula": fstr, "adduct": args.adduct, "calc_mz": round(calc_mz, 6), "err_ppm": round(err_ppm, 3), "rdb": round(rdb, 1)})

    cand_df = pd.DataFrame(candidates).sort_values("err_ppm", key=lambda s: s.abs()).head(25) if candidates else pd.DataFrame(columns=["formula", "adduct", "calc_mz", "err_ppm", "rdb"])
    cand_df.to_csv(out_dir / "candidate_formulas.csv", index=False)

    outputs = {"candidates_csv": str(out_dir / "candidate_formulas.csv")}
    top_formula = cand_df.iloc[0]["formula"] if len(cand_df) else None
    if top_formula:
        spec = Formula(top_formula).spectrum()
        xs = [float(p.mass + shift) for p in spec.values()]
        ys = [float(p.intensity) for p in spec.values()]
        fig, ax = plt.subplots(figsize=(7, 4), dpi=180)
        ax.vlines(xs, 0, ys, color="#1f77b4", lw=2.0)
        ax.set_title(f"Simulated Isotope Pattern: {top_formula} {args.adduct}")
        ax.set_xlabel("m/z")
        ax.set_ylabel("Relative Intensity (%)")
        fig.tight_layout()
        fig.savefig(out_dir / "isotope_pattern.png", dpi=200)
        fig.savefig(out_dir / "isotope_pattern.svg")
        plt.close(fig)
        outputs["figure_png"] = str(out_dir / "isotope_pattern.png")
        outputs["figure_svg"] = str(out_dir / "isotope_pattern.svg")

    manifest = {
        "operator": "chem_ms_formula_isotope",
        "status": "success",
        "summary": {"input_mz": args.mz, "adduct": args.adduct, "n_candidates": len(cand_df), "top_formula": top_formula},
        "outputs": outputs,
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(manifest, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
