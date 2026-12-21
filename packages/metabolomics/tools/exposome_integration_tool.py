"""暴露组—代谢组整合关联与 CTD AOP 候选链工具。"""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
from typing import Any, Sequence

import pandas as pd

from analysis.exposome_integration import run_exposome_integration_core
from storage_paths import portable_path, resolve_input_path, resolve_output_path, safe_replace


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def run_exposome_integration(
    pollutant_candidates: str | Path,
    pollutant_area_matrix: str | Path,
    qc_matrix: str | Path,
    sample_metadata: str | Path,
    output_dir: str | Path = "outputs/exposome_integration",
    *,
    differential_results: str | Path | None = None,
    pathway_members: str | Path | None = None,
    ctd_relations: str | Path | None = None,
    covariates: Sequence[str] | None = None,
    min_pollutant_detection_rate: float = 0.2,
    min_samples: int = 5,
    fdr_threshold: float = 0.05,
    max_metabolites: int = 100,
) -> dict[str, Any]:
    inputs: dict[str, Path] = {
        "pollutant_candidates": resolve_input_path(pollutant_candidates),
        "pollutant_area_matrix": resolve_input_path(pollutant_area_matrix),
        "qc_matrix": resolve_input_path(qc_matrix),
        "sample_metadata": resolve_input_path(sample_metadata),
    }
    if differential_results:
        inputs["differential_results"] = resolve_input_path(differential_results)
    if pathway_members:
        inputs["pathway_members"] = resolve_input_path(pathway_members)
    if ctd_relations:
        inputs["ctd_relations"] = resolve_input_path(ctd_relations)

    cand_df = pd.read_csv(inputs["pollutant_candidates"], encoding="utf-8-sig", low_memory=False)
    pmat_df = pd.read_csv(inputs["pollutant_area_matrix"], encoding="utf-8-sig", low_memory=False)
    qmat_df = pd.read_csv(inputs["qc_matrix"], encoding="utf-8-sig", low_memory=False)
    meta_df = pd.read_csv(inputs["sample_metadata"], encoding="utf-8-sig", low_memory=False)
    diff_df = pd.read_csv(inputs["differential_results"], encoding="utf-8-sig", low_memory=False) if "differential_results" in inputs else None
    pw_df = pd.read_csv(inputs["pathway_members"], encoding="utf-8-sig", low_memory=False) if "pathway_members" in inputs else None
    ctd_df = pd.read_csv(inputs["ctd_relations"], encoding="utf-8-sig", low_memory=False) if "ctd_relations" in inputs else None

    result = run_exposome_integration_core(
        cand_df,
        pmat_df,
        qmat_df,
        meta_df,
        differential_results=diff_df,
        pathway_members=pw_df,
        ctd_relations=ctd_df,
        covariates=tuple(covariates or ()),
        min_pollutant_detection_rate=min_pollutant_detection_rate,
        min_samples=min_samples,
        fdr_threshold=fdr_threshold,
        max_metabolites=max_metabolites,
    )

    out_dir = resolve_output_path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    met_path = out_dir / "pollutant_metabolite_correlations.csv"
    pw_path = out_dir / "pollutant_pathway_correlations.csv"
    aop_path = out_dir / "aop_candidate_chains.csv"
    result.metabolite_correlations.to_csv(met_path, index=False, encoding="utf-8-sig")
    result.pathway_correlations.to_csv(pw_path, index=False, encoding="utf-8-sig")
    result.aop_candidates.to_csv(aop_path, index=False, encoding="utf-8-sig")

    outputs = {
        "metabolite_correlations": met_path,
        "pathway_correlations": pw_path,
        "aop_candidates": aop_path,
    }
    manifest = {
        "schema_version": 1,
        "pipeline": "exposome_integration",
        "created_at": datetime.now(timezone.utc).isoformat(),
        "interpretation_scope": "exploratory_correlational",
        "summary": result.summary,
        "warnings": result.warnings,
        "input_hashes": {k: {"path": portable_path(v), "sha256": _sha256(v)} for k, v in inputs.items()},
        "output_hashes": {k: {"path": portable_path(v), "sha256": _sha256(v)} for k, v in outputs.items()},
    }
    manifest_path = out_dir / "integration_manifest.json"
    stage = out_dir / ".integration_manifest.tmp"
    stage.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    safe_replace(stage, manifest_path)

    return {
        "success": True,
        "status": "completed",
        "message": (
            f"暴露-代谢整合分析完成：{result.summary['active_pollutants']} 个污染物，"
            f"{result.summary['metabolite_correlations']} 对代谢物相关，"
            f"{result.summary['aop_candidates']} 条 AOP 候选链（仅供探索性审核）。"
        ),
        "summary": result.summary,
        "warnings": result.warnings,
        "artifacts": {
            "integration_dir": portable_path(out_dir),
            "integration_manifest": portable_path(manifest_path),
            **{k: portable_path(v) for k, v in outputs.items()},
        },
    }
