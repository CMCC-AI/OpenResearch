"""提供可审计的 MetaboAnalystR 通路富集命令行。"""
from __future__ import annotations

import argparse
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from typing import Any

import pandas as pd
import requests

if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from analysis.pathway import (PathwayConfig, RESULT_COLUMNS, audit_backend, mapping_template,
                              prepare_compounds, run_python_ora_enrichment, validate_summary)
from storage_paths import resolve_database_path, resolve_path, resolve_output_path, safe_replace

PROJECT_ROOT = Path(__file__).resolve().parents[1]
OUTPUTS_ROOT = PROJECT_ROOT / "outputs"
DEFAULT_LIBRARY_ROOT = resolve_database_path("pathway/metaboanalyst")
DEFAULT_KEGG_REST_ROOT = resolve_database_path("pathway/kegg_rest")
SUMMARY_TABLES = ("feature_evidence", "metabolite_feature_map", "metabolite_changes")
LIBRARY_BASE = "https://www.metaboanalyst.ca/resources/libs/"
KEGG_REST_BASE = "https://rest.kegg.jp/"


@dataclass(frozen=True)
class PathwayArtifacts:
    status: str
    artifacts: dict[str, Path]
    summary: dict[str, Any]
    warnings: list[str]


def _path(value: str | Path) -> Path:
    return resolve_path(value)


def _fingerprint(path: Path) -> dict[str, Any]:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return {"path": str(path), "sha256": digest.hexdigest(), "bytes": path.stat().st_size}


def _json(path: Path) -> dict[str, Any]:
    result = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(result, dict):
        raise ValueError(f"Expected JSON object: {path}")
    return result


def _csv(path: Path) -> pd.DataFrame:
    # Keep IDs/names intact, including literal strings such as NA.
    return pd.read_csv(path, dtype=str, keep_default_na=False, encoding="utf-8-sig")


def _load_summary(directory: Path) -> tuple[dict[str, pd.DataFrame], dict[str, Any], list[Path]]:
    paths = [directory / f"{name}.csv" for name in SUMMARY_TABLES] + [directory / "summary_report.json"]
    tables = {name: _csv(path) for name, path in zip(SUMMARY_TABLES, paths)}
    report = _json(paths[-1])
    validate_summary(tables, report)
    return tables, report, paths


def _new_directory(output_dir: str | Path, inputs: list[Path]) -> Path:
    destination = resolve_output_path(output_dir)
    if any(path.is_relative_to(destination) for path in inputs):
        raise ValueError("Output directory must not contain or overwrite input files.")
    # A new directory per run avoids stale backend files and preserves failed runs.
    destination.mkdir(parents=True, exist_ok=False)
    return destination


def write_mapping_template(summary_dir: str | Path, output_dir: str | Path) -> Path:
    tables, _, inputs = _load_summary(_path(summary_dir))
    destination = _new_directory(output_dir, inputs)
    template = mapping_template(tables["metabolite_changes"])
    path = destination / "compound_mapping.csv"
    template.to_csv(path, index=False, encoding="utf-8-sig")
    return path


def download_library_snapshot(organism: str, output_dir: str | Path) -> Path:
    """Freeze the provider's public current library and compound name map."""
    if not re.fullmatch(r"[a-z][a-z0-9]{1,9}", organism):
        raise ValueError("Invalid organism code.")
    destination = _new_directory(output_dir, [])
    manifest = {"provider": "MetaboAnalyst", "organism": organism, "library_version": "current",
                "retrieved_at": datetime.now(timezone.utc).isoformat(), "provider_release": None, "files": {}}
    for name, relative in ((f"{organism}.qs", f"kegg/metpa/{organism}.qs"), ("compound_db.qs", "compound_db.qs")):
        response = requests.get(LIBRARY_BASE + relative, timeout=(15, 60))
        response.raise_for_status()
        path = destination / name
        path.write_bytes(response.content)
        manifest["files"][name] = {**_fingerprint(path), "url": LIBRARY_BASE + relative}
    (destination / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return destination


def download_kegg_pathway_snapshot(organism: str, output_dir: str | Path, *, allow_database_dir: bool = False) -> Path:
    """Freeze KEGG REST organism pathway-to-compound links as a hashed CSV snapshot."""
    if not re.fullmatch(r"[a-z][a-z0-9]{1,9}", organism):
        raise ValueError("Invalid organism code.")
    if allow_database_dir:
        destination = Path(output_dir).expanduser().resolve()
    else:
        destination = resolve_output_path(output_dir)
    list_resp = requests.get(f"{KEGG_REST_BASE}list/pathway/{organism}", timeout=(15, 60))
    list_resp.raise_for_status()
    pathway_names: dict[str, str] = {}
    for line in list_resp.text.splitlines():
        if "\t" not in line:
            continue
        pid, pname = line.split("\t", 1)
        clean_pid = pid.strip().removeprefix("path:")
        clean_name = re.sub(r"\s*-\s*[^-]+$", "", pname.strip()) if " - " in pname else pname.strip()
        if clean_pid:
            pathway_names[clean_pid] = clean_name
    cpd_resp = requests.get(f"{KEGG_REST_BASE}link/pathway/cpd", timeout=(15, 60))
    cpd_resp.raise_for_status()
    rows: list[dict[str, str]] = []
    seen_pairs: set[tuple[str, str]] = set()
    org_map_suffixes = {pid.removeprefix(organism): pid for pid in pathway_names if pid.startswith(organism)}
    for line in cpd_resp.text.splitlines():
        if "\t" not in line:
            continue
        cpd_raw, map_raw = line.split("\t", 1)
        cid = cpd_raw.strip().removeprefix("cpd:")
        map_id = map_raw.strip().removeprefix("path:")
        if not re.fullmatch(r"C\d{5}", cid):
            continue
        suffix = map_id.removeprefix("map")
        org_pid = org_map_suffixes.get(suffix)
        if not org_pid or (org_pid, cid) in seen_pairs:
            continue
        seen_pairs.add((org_pid, cid))
        rows.append({"pathway_id": org_pid, "pathway_name": pathway_names[org_pid], "kegg_id": cid})
    if not rows:
        raise ValueError(f"No compound-pathway links found for organism={organism}.")
    destination.mkdir(parents=True, exist_ok=True)
    csv_path = destination / "pathway_membership.csv"
    pd.DataFrame(rows).sort_values(["pathway_id", "kegg_id"]).to_csv(csv_path, index=False, encoding="utf-8-sig")
    manifest = {
        "provider": "KEGG REST",
        "organism": organism,
        "library_version": "current",
        "retrieved_at": datetime.now(timezone.utc).isoformat(),
        "pathway_count": len({r["pathway_id"] for r in rows}),
        "compound_count": len({r["kegg_id"] for r in rows}),
        "link_count": len(rows),
        "files": {
            "pathway_membership.csv": {
                **{**_fingerprint(csv_path), "path": "pathway_membership.csv"},
                "list_url": f"{KEGG_REST_BASE}list/pathway/{organism}",
                "link_url": f"{KEGG_REST_BASE}link/pathway/cpd",
            }
        },
    }
    (destination / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return destination


def _stage_python_ora_library(directory: Path, raw_dir: Path, organism: str) -> tuple[pd.DataFrame, dict[str, Any]]:
    if not (directory / "manifest.json").is_file():
        raise FileNotFoundError(
            f"KEGG REST pathway snapshot not found: {directory}. Run prepare_pathway_library or pass --library-dir."
        )
    manifest = _json(directory / "manifest.json")
    if manifest.get("organism") != organism or manifest.get("library_version") != "current":
        raise ValueError("KEGG REST snapshot does not match the organism/current library request.")
    csv_path = directory / "pathway_membership.csv"
    if _fingerprint(csv_path)["sha256"] != manifest["files"]["pathway_membership.csv"]["sha256"]:
        raise ValueError("KEGG REST snapshot hash mismatch: pathway_membership.csv")
    shutil.copyfile(csv_path, raw_dir / "library_membership.csv")
    shutil.copyfile(directory / "manifest.json", raw_dir / "library_manifest.json")
    return _csv(csv_path), manifest


def _stage_library(directory: Path, raw_dir: Path, organism: str) -> dict[str, Any]:
    if not (directory / "manifest.json").is_file():
        raise FileNotFoundError(f"Local library snapshot not found: {directory}. Provide --library-dir with a valid snapshot.")
    manifest = _json(directory / "manifest.json")
    if manifest.get("organism") != organism or manifest.get("library_version") != "current":
        raise ValueError("Library snapshot does not match the organism/current library request.")
    for name in (f"{organism}.qs", "compound_db.qs"):
        path = directory / name
        if _fingerprint(path)["sha256"] != manifest["files"][name]["sha256"]:
            raise ValueError(f"Library snapshot hash mismatch: {name}")
        shutil.copyfile(path, raw_dir / name)
    shutil.copyfile(directory / "manifest.json", raw_dir / "library_manifest.json")
    return manifest


def resolve_rscript(value: str | Path | None = None) -> Path:
    requested = str(value or os.environ.get("RSCRIPT_PATH", "Rscript"))
    located = shutil.which(requested)
    path = Path(located).resolve() if located else _path(requested)
    if not path.is_file():
        raise FileNotFoundError("Rscript not found. Set RSCRIPT_PATH or --rscript-path; --prepare-only does not need R.")
    return path


def _run_r(work_dir: Path, config: PathwayConfig, rscript_path: str | Path | None) -> dict[str, Any]:
    executable = resolve_rscript(rscript_path)
    command = [str(executable), "--vanilla", str(PROJECT_ROOT / "scripts/metaboanalyst_pathway.R"),
               str(work_dir / "request.json")]
    with (work_dir.parent / "run.log").open("w", encoding="utf-8") as log:
        try:
            completed = subprocess.run(
                command, cwd=work_dir, stdout=log, stderr=subprocess.STDOUT, check=False,
                timeout=config.timeout_seconds,
                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
            )
        except subprocess.TimeoutExpired as exc:
            raise TimeoutError(f"MetaboAnalystR exceeded {config.timeout_seconds:g}s; see run.log.") from exc
    if completed.returncode:
        detail = _json(work_dir / "backend_report.json").get("error", "") if (work_dir / "backend_report.json").is_file() else ""
        raise ValueError(f"MetaboAnalystR failed (exit {completed.returncode}): {detail}; see run.log.")
    report = _json(work_dir / "backend_report.json")
    if report.get("success") is not True or report.get("backend") != "MetaboAnalystR":
        raise ValueError("Backend did not return a successful MetaboAnalystR report.")
    if report.get("status") not in {"completed", "insufficient_library_coverage"}:
        raise ValueError("Unknown backend completion status.")
    if config.expected_r_package_version and report.get("package_version") != config.expected_r_package_version:
        raise ValueError("Unexpected MetaboAnalystR package version.")
    return report


def run_pathway_pipeline(
    summary_dir: str | Path, compound_mapping: str | Path, organism: str, comparison: str,
    output_dir: str | Path, config: PathwayConfig | None = None,
    rscript_path: str | Path | None = None, prepare_only: bool = False,
    *, library_dir: str | Path | None = None,
) -> PathwayArtifacts:
    """Prepare one comparison, invoke R and audit its full pathway test family.

Failed backend runs retain a success=false report and log, then raise. Empty
query sets and preparation-only runs have explicit non-completed statuses.
"""
    config = config or PathwayConfig()
    if config.backend == "api" and library_dir is not None:
        raise ValueError("library_dir is only used by backend=local or backend=python_ora.")
    if not isinstance(organism, str) or not re.fullmatch(r"[a-z][a-z0-9]{1,9}", organism):
        raise ValueError("Explicit organism code required, e.g. hsa.")
    if not isinstance(prepare_only, bool):
        raise ValueError("prepare_only must be boolean.")
    tables, source_report, inputs = _load_summary(_path(summary_dir))
    mapping_path = _path(compound_mapping)
    compounds, audit = prepare_compounds(tables["metabolite_changes"], _csv(mapping_path), comparison, config)
    inputs.append(mapping_path)
    fingerprints = [_fingerprint(path) for path in inputs]
    destination = _new_directory(output_dir, inputs)
    artifacts: dict[str, Path] = {}

    def save_table(name: str, table: pd.DataFrame) -> None:
        path = destination / f"{name}.csv"
        table.to_csv(path, index=False, encoding="utf-8-sig")
        artifacts[name] = path

    warnings = list(source_report.get("warnings", [])) + [
        "Source P/FDR remain feature-level; mapping does not establish metabolite-level FDR or confirmed identity.",
        "ORA/impact do not establish pathway activation, inhibition or exposure causality.",
        "BH scope is this comparison's complete filtered pathway family, not all comparisons jointly.",
        ("KEGG analysis uses the remote API; its database snapshot is not frozen." if config.backend == "api" else
         "Pure-Python hypergeometric ORA (backend=python_ora) has no R/MetaboAnalystR topology impact (impact=0.0); exploratory without topology." if config.backend == "python_ora" else
         "KEGG analysis uses a hashed MetaboAnalyst library snapshot; its retrieval date is not a provider release date."),
    ]
    if not config.require_qc_enabled:
        warnings.append("QC completeness requirement explicitly disabled; results are exploratory.")
    if config.allow_tentative_annotations:
        warnings.append("Exploratory analysis includes reviewed tentative compound annotations in both background and query; source identification confidence is unchanged.")
    summary: dict[str, Any] = {"input_candidates": len(audit), "eligible_compounds": len(compounds),
                               "requested_query_compounds": int(compounds.significant.sum()),
                               "background_size": None, "query_size": None, "tested_pathways": 0,
                               "significant_pathways": 0,
                               "tentative_annotation_compounds": int(compounds.tentative_annotation_included.sum())}
    report: dict[str, Any] = {"schema_version": 1, "pipeline": "pathway_analysis", "success": False,
        "analysis_completed": False, "status": "running", "organism": organism, "comparison": comparison,
        "created_at": datetime.now(timezone.utc).isoformat(), "config": asdict(config), "method": "hyperg",
        "topology": "none" if config.backend == "python_ora" else "rbc",
        "inputs": fingerprints, "summary": summary, "warnings": warnings,
        "python_version": sys.version.split()[0], "pandas_version": pd.__version__,
        "source_statistical_unit": "feature", "counting_unit": "unique_approved_kegg_compound_id",
        "fdr_scope": "all_background_supported_pathways_within_this_comparison",
        "source_summary": source_report,
        "interpretation_scope": (
            "exploratory_no_topology" if config.backend == "python_ora"
            else "exploratory" if config.allow_tentative_annotations or not config.require_qc_enabled
            else "standard"
        )}
    report_path = destination / "analysis_report.json"
    artifacts["analysis_report"] = report_path

    def finish(status: str, success: bool, completed: bool = False) -> PathwayArtifacts:
        report.update(status=status, success=success, analysis_completed=completed)
        report["artifacts"] = {k: str(v) for k, v in artifacts.items()}
        temporary = destination / ".analysis_report.tmp"
        try:
            temporary.write_text(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
            safe_replace(temporary, report_path)
        finally:
            temporary.unlink(missing_ok=True)
        return PathwayArtifacts(status, dict(artifacts), dict(summary), warnings)

    try:
        save_table("compound_selection_audit", audit)
        save_table("eligible_compounds", compounds)
        links = tables["metabolite_feature_map"].merge(
            audit[["candidate_id", "kegg_id", "mapping_status", "eligible", "selection_reason"]],
            on="candidate_id", how="left", validate="many_to_one")
        selected_features = compounds.set_index("kegg_id").feature_key.to_dict()
        links["is_counted_representative"] = links.feature_key.eq(links.kegg_id.map(selected_features))
        save_table("compound_feature_map", links)
        raw_dir = destination / "backend_raw"
        raw_dir.mkdir()
        artifacts["backend_raw"] = raw_dir
        pd.Series(compounds.kegg_id, dtype=str).to_csv(raw_dir / "background_requested.txt", index=False, header=False)
        pd.Series(compounds.loc[compounds.significant, "kegg_id"], dtype=str).to_csv(raw_dir / "query_requested.txt", index=False, header=False)
        request = {"schema_version": 1, "organism": organism, "library_version": config.library_version,
                   "backend": config.backend,
                   "expected_package_version": config.expected_r_package_version,
                   "background_file": "background_requested.txt", "query_file": "query_requested.txt"}
        python_ora_library: pd.DataFrame | None = None
        if config.backend == "local":
            snapshot = _path(library_dir) if library_dir is not None else DEFAULT_LIBRARY_ROOT / organism / config.library_version
            report["library_directory"] = str(snapshot)
            report["library_snapshot"] = _stage_library(snapshot, raw_dir, organism)
            request["library_file"] = f"{organism}.qs"
        elif config.backend == "python_ora":
            snapshot = _path(library_dir) if library_dir is not None else DEFAULT_KEGG_REST_ROOT / organism / config.library_version
            report["library_directory"] = str(snapshot)
            python_ora_library, manifest_info = _stage_python_ora_library(snapshot, raw_dir, organism)
            report["library_snapshot"] = manifest_info
        (raw_dir / "request.json").write_text(json.dumps(request, indent=2), encoding="utf-8")
        report["r_script"] = _fingerprint(PROJECT_ROOT / "scripts/metaboanalyst_pathway.R") if config.backend != "python_ora" else None
        if prepare_only:
            return finish("prepared", True)
        if compounds.empty or summary["requested_query_compounds"] < 3:
            save_table("pathway_results", pd.DataFrame(columns=RESULT_COLUMNS))
            status = "no_eligible_compounds" if compounds.empty else ("no_query_compounds" if summary["requested_query_compounds"] == 0 else "insufficient_query_compounds")
            warnings.append("Enrichment was not invoked; effective library background and pathway results are unavailable.")
            return finish(status, True)
        if config.backend == "python_ora":
            assert python_ora_library is not None
            try:
                results, members, background, filtered_membership, ora_results = run_python_ora_enrichment(
                    compounds, python_ora_library, comparison, organism, config
                )
            except ValueError as exc:
                if "Insufficient pathway/query coverage" in str(exc):
                    warnings.append(str(exc))
                    return finish("insufficient_library_coverage", True)
                raise
            (raw_dir / "background_accepted.txt").write_text(
                "\n".join(sorted(set(background["kegg_id"]))) + "\n", encoding="utf-8"
            )
            filtered_membership.to_csv(raw_dir / "pathway_membership.csv", index=False, encoding="utf-8-sig")
            ora_results.to_csv(raw_dir / "ora_results.csv", index=False, encoding="utf-8-sig")
            backend = {
                "success": True,
                "backend": "python_ora",
                "execution_mode": "python_ora",
                "is_mock": False,
                "status": "completed",
                "organism": organism,
                "library_version": config.library_version,
                "background_filter_enabled": True,
                "effective_background_count": len(background),
                "tested_pathway_count": len(results),
                "topology": "none",
            }
            (raw_dir / "backend_report.json").write_text(json.dumps(backend, ensure_ascii=False, indent=2), encoding="utf-8")
            report["backend"] = backend
            report["is_mock"] = False
            audit["in_backend_background"] = audit.eligible & audit.kegg_id.isin(set(background.kegg_id))
            audit.loc[audit.eligible & ~audit.in_backend_background, "selection_reason"] = "not_in_effective_backend_background"
            save_table("compound_selection_audit", audit)
            save_table("background_compounds", background)
            save_table("query_compounds", background[background.significant])
            save_table("pathway_members", members)
            save_table("pathway_results", results)
            summary.update(background_size=len(background), query_size=int(background.significant.sum()),
                           tested_pathways=len(results), significant_pathways=int(results.significant.sum()))
            report["backend_artifact_hashes"] = [_fingerprint(path) for path in raw_dir.iterdir() if path.is_file()]
            return finish("completed" if summary["significant_pathways"] else "completed_no_significant_pathways", True, True)
        backend = _run_r(raw_dir, config, rscript_path)
        report["backend"] = backend
        report["is_mock"] = backend.get("is_mock") is True
        artifacts["run_log"] = destination / "run.log"
        artifacts["r_session_info"] = raw_dir / "r_session_info.txt"
        for key, expected in (("organism", organism), ("library_version", config.library_version)):
            if backend.get(key) != expected:
                raise ValueError(f"Backend request mismatch: {key}")
        accepted = set((raw_dir / "background_accepted.txt").read_text("utf-8").splitlines())
        if not accepted.issubset(set(compounds.kegg_id)):
            raise ValueError("Backend accepted unexpected background IDs.")
        if backend.get("status") == "insufficient_library_coverage":
            warnings.append("The backend reported insufficient pathway/query coverage after mapping; see backend_raw.")
            return finish("insufficient_library_coverage", True)
        if not report["is_mock"] and backend.get("execution_mode") != config.backend:
            raise ValueError("Backend execution mode does not match the requested mode.")
        library = _csv(raw_dir / "library_membership.csv") if config.backend == "local" else None
        accepted_compounds = compounds[compounds.kegg_id.isin(accepted)]
        results, members, background = audit_backend(accepted_compounds, _csv(raw_dir / "pathway_membership.csv"),
            _csv(raw_dir / "ora_results.csv"), comparison, organism, config, library)
        if not set(background.kegg_id).issubset(accepted):
            raise ValueError("Backend membership disagrees with accepted background IDs.")
        if not report["is_mock"]:
            if backend.get("background_filter_enabled") is not True:
                raise ValueError("Backend did not confirm custom background filtering.")
            if backend.get("effective_background_count") != len(background) or backend.get("tested_pathway_count") != len(results):
                raise ValueError("Backend universe/test-family count mismatch.")
        audit["in_backend_background"] = audit.eligible & audit.kegg_id.isin(set(background.kegg_id))
        audit.loc[audit.eligible & ~audit.in_backend_background, "selection_reason"] = "not_in_effective_backend_background"
        save_table("compound_selection_audit", audit)
        save_table("background_compounds", background)
        save_table("query_compounds", background[background.significant])
        save_table("pathway_members", members)
        save_table("pathway_results", results)
        summary.update(background_size=len(background), query_size=int(background.significant.sum()),
                       tested_pathways=len(results), significant_pathways=int(results.significant.sum()))
        report["backend_artifact_hashes"] = [_fingerprint(path) for path in raw_dir.iterdir() if path.is_file()]
        if report["is_mock"]:
            warnings.append("LOCAL CSV TEST FIXTURE; R/database analysis was not executed.")
            return finish("test_fixture", True)
        return finish("completed" if summary["significant_pathways"] else "completed_no_significant_pathways", True, True)
    except Exception as exc:
        report["error"] = f"{type(exc).__name__}: {exc}"
        if (destination / "backend_raw/backend_report.json").is_file():
            report["backend"] = _json(destination / "backend_raw/backend_report.json")
        if (destination / "run.log").exists():
            artifacts["run_log"] = destination / "run.log"
        finish("failed", False)
        raise


def main() -> None:
    # Keep JSON machine-readable on Windows even when its default code page is GBK.
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--summary-dir", required=True)
    parser.add_argument("--compound-mapping")
    parser.add_argument("--organism")
    parser.add_argument("--comparison")
    parser.add_argument("--output-dir", required=True, help="New directory below outputs/; existing runs are never overwritten")
    parser.add_argument("--config-json")
    parser.add_argument("--rscript-path")
    parser.add_argument("--backend", choices=["api", "local", "python_ora"], help="Execution mode (default: local); no automatic fallback")
    parser.add_argument("--library-dir", help="Override local snapshot directory (default: database/pathway/metaboanalyst/<organism>/current or kegg_rest/<organism>/current)")
    parser.add_argument("--prepare-only", action="store_true")
    parser.add_argument("--write-mapping-template", action="store_true")
    parser.add_argument("--auto-fill-kegg", action="store_true", help="Fill exact KEGG candidates; use with --write-mapping-template")
    parser.add_argument("--reference-csv", help="Local KEGG name/InChIKey reference for automatic mapping")
    parser.add_argument("--mapping-csv", help="Existing mapping to supplement without overwriting reviewed rows")
    args = parser.parse_args()
    try:
        if (args.auto_fill_kegg or args.reference_csv or args.mapping_csv) and not args.write_mapping_template:
            parser.error("--auto-fill-kegg/--reference-csv/--mapping-csv require --write-mapping-template")
        if (args.reference_csv or args.mapping_csv) and not args.auto_fill_kegg:
            parser.error("--reference-csv/--mapping-csv require --auto-fill-kegg")
        if args.write_mapping_template and args.auto_fill_kegg:
            from tools.kegg_mapping_tool import run_kegg_mapping
            artifacts = run_kegg_mapping(args.summary_dir, args.output_dir,
                reference_csv=args.reference_csv, mapping_csv=args.mapping_csv)
            result = {"status": artifacts.status, "summary": artifacts.summary, "warnings": artifacts.warnings,
                      "artifacts": {key: str(path) for key, path in artifacts.artifacts.items()}}
        elif args.write_mapping_template:
            result = {"status": "mapping_template", "path": str(write_mapping_template(args.summary_dir, args.output_dir))}
        else:
            if not all((args.compound_mapping, args.organism, args.comparison)):
                parser.error("--compound-mapping, --organism and --comparison are required for analysis/preparation")
            settings = _json(_path(args.config_json)) if args.config_json else {}
            if args.backend:
                settings["backend"] = args.backend
            unknown = set(settings) - set(PathwayConfig.__dataclass_fields__)
            if unknown:
                raise ValueError(f"Unknown config parameters: {sorted(unknown)}")
            artifacts = run_pathway_pipeline(args.summary_dir, args.compound_mapping, args.organism, args.comparison,
                args.output_dir, PathwayConfig(**settings), args.rscript_path, args.prepare_only, library_dir=args.library_dir)
            result = {"status": artifacts.status, "artifacts": {k: str(v) for k, v in artifacts.artifacts.items()},
                      "summary": artifacts.summary, "warnings": artifacts.warnings}
        print(json.dumps(result, ensure_ascii=False, indent=2))
    except (OSError, ValueError, KeyError, TypeError) as exc:
        print(json.dumps({"success": False, "status": "failed", "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        raise SystemExit(1) from exc


if __name__ == "__main__":
    main()
