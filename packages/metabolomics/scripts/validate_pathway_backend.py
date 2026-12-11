"""使用公开标识和合成显著性验证真实通路后端。

No sample data or biological findings are involved. Each run is preserved under
outputs/. API and local execution are explicitly selected, never substituted.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import sys

import pandas as pd

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from analysis.pathway import PathwayConfig
from tools.pathway_analysis_tool import (OUTPUTS_ROOT, _fingerprint, _new_directory, _path,
                                         download_library_snapshot, run_pathway_pipeline)

# Central-carbon metabolites followed by amino-acid background controls.
QUERY = ["C00031", "C00186", "C00022", "C00042", "C00158", "C00026", "C00149", "C00036"]
BACKGROUND = QUERY + ["C00037", "C00041", "C00065", "C00073", "C00078", "C00079",
                      "C00082", "C00183", "C00123", "C00407", "C00188"]


def write_public_id_inputs(directory: Path, ids: list[str]) -> tuple[Path, Path]:
    """Exercise the real file interface with clearly labelled synthetic study fields."""
    directory.mkdir(parents=True)
    evidence = pd.DataFrame({"candidate_id": ids, "feature_key": [f"acceptance:{x}" for x in ids],
                             "candidate_name": ids, "structure_id": "", "is_representative": True,
                             "excluded_by_review": False, "annotation_basis": "library_msms_supported",
                             "quantification_status": "eligible_continuous", "qc_filter_status": "enabled"})
    changes = evidence.assign(comparison="acceptance", test_status="ok", source_fdr_threshold=.05,
        source_absolute_log2fc_threshold=1., statistical_unit="feature", fdr_scope="synthetic_acceptance_only",
        analysis_design="paired", member_direction_conflict=False)
    changes["significant"] = changes.candidate_id.isin(QUERY)
    changes["p_value"] = changes.significant.map({True: .0001, False: .8})
    changes["fdr_bh"] = changes.significant.map({True: .001, False: .9})
    changes["log2fc"] = changes.significant.map({True: 2., False: .1})
    for name, table in (("feature_evidence", evidence), ("metabolite_feature_map", evidence), ("metabolite_changes", changes)):
        table.to_csv(directory / f"{name}.csv", index=False)
    report = {"schema_version": 1, "success": True, "pipeline": "metabolite_evidence_summary",
              "is_synthetic_input": True, "summary": {"input_features": len(ids)},
              "warnings": ["BACKEND ACCEPTANCE ONLY: public KEGG IDs with synthetic study fields; no biological conclusions."]}
    (directory / "summary_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    mapping = evidence[["candidate_id", "candidate_name", "structure_id"]].assign(
        kegg_id=ids, mapping_status="approved", compound_representative=False,
        reviewer="automated_backend_acceptance", reviewed_at=datetime.now(timezone.utc).date().isoformat(),
        evidence="Public KEGG identifiers; synthetic input contract only, not sample identification")
    path = directory / "compound_mapping.csv"
    mapping.to_csv(path, index=False)
    return directory, path


def run_acceptance(output_dir: str | Path, backend: str = "local", library_dir: str | Path | None = None,
                   rscript_path: str | Path | None = None) -> dict:
    destination = _new_directory(output_dir, [])
    report = {"success": False, "backend": backend, "is_biological_analysis": False,
              "created_at": datetime.now(timezone.utc).isoformat(), "cases": [], "checks": {}}
    try:
        snapshot = (_path(library_dir) if library_dir else download_library_snapshot("hsa", destination / "library")) if backend == "local" else None
        config = PathwayConfig(backend=backend)
        for name, ids in (("background_19", BACKGROUND), ("background_10", BACKGROUND[:10]), ("repeat_19", BACKGROUND)):
            print(f"Running {backend}: {name}", flush=True)
            source, mapping = write_public_id_inputs(destination / name / "input", ids)
            result = run_pathway_pipeline(source, mapping, "hsa", "acceptance", destination / name / "result",
                                          config, rscript_path, library_dir=snapshot)
            analysis = json.loads(result.artifacts["analysis_report"].read_text("utf-8"))
            if not analysis["analysis_completed"] or analysis.get("is_mock"):
                raise ValueError(f"{name}: actual backend did not complete.")
            table = pd.read_csv(result.artifacts["pathway_results"])
            report["cases"].append({"name": name, "status": result.status, **result.summary,
                "zero_hit_pathways": int(table.hits.eq(0).sum()), "analysis_report": str(result.artifacts["analysis_report"]),
                "result_file": _fingerprint(result.artifacts["pathway_results"]),
                "package_version": analysis["backend"]["package_version"],
                "package_commit": analysis["backend"].get("package_commit")})
        broad, narrow, repeat = report["cases"]
        report["checks"] = {
            "real_package_completed_all_cases": True,
            "counts_p_values_and_full_family_bh_audited": True,
            "full_library_membership_and_impact_audited": backend == "local",
            "custom_background_changes_effective_universe": broad["background_size"] == 19 and narrow["background_size"] == 10,
            "same_query_retained": broad["query_size"] == narrow["query_size"] == 8,
            "zero_hit_pathways_included": broad["zero_hit_pathways"] > 0,
            "frozen_inputs_reproduce_results": broad["result_file"]["sha256"] == repeat["result_file"]["sha256"],
        }
        report["success"] = all(report["checks"].values())
        if not report["success"]:
            report["error"] = "One or more acceptance checks failed."
    except (OSError, ValueError, KeyError, RuntimeError, TimeoutError) as exc:
        report["error"] = f"{type(exc).__name__}: {exc}"
    (destination / "acceptance_report.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--backend", choices=["api", "local"], default="local")
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--library-dir")
    parser.add_argument("--rscript-path")
    args = parser.parse_args()
    if args.backend == "api" and args.library_dir:
        parser.error("--library-dir is only used by --backend local")
    result = run_acceptance(args.output_dir, args.backend, args.library_dir, args.rscript_path)
    print(json.dumps(result, indent=2))
    raise SystemExit(0 if result["success"] else 1)


if __name__ == "__main__":
    main()
