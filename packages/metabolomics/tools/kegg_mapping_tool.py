"""通过 KEGG 名称或本地参考表生成待审核身份映射。"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import io
import json
import os
from pathlib import Path
import subprocess
import sys
from typing import Callable

import pandas as pd
import requests

if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from analysis.kegg_mapping import MappingResult, fill_kegg_mapping, validate_reference
from analysis.pathway import MAPPING_COLUMNS, mapping_template
from storage_paths import resolve_database_path, resolve_input_path, resolve_output_path, safe_replace
from tools.pathway_analysis_tool import PathwayArtifacts, _csv, _fingerprint, _load_summary, _new_directory, resolve_rscript
from workflow_cancellation import WorkflowCancelled, raise_if_cancelled


KEGG_COMPOUND_URL = "https://rest.kegg.jp/list/compound"


def parse_kegg_compounds(content: str) -> pd.DataFrame:
    try:
        table = pd.read_csv(io.StringIO(content), sep="\t", header=None, dtype=str, keep_default_na=False)
    except (pd.errors.ParserError, pd.errors.EmptyDataError) as exc:
        raise ValueError("KEGG did not return a valid compound list; this is not zero matches.") from exc
    if table.shape[1] != 2 or table.empty:
        raise ValueError("Invalid KEGG compound list; expected two tab-separated columns.")
    table.columns = ["kegg_id", "compound_name"]
    table["kegg_id"] = table.kegg_id.str.replace(r"^cpd:", "", regex=True)
    if table.kegg_id.duplicated().any() or not table.kegg_id.str.fullmatch(r"C\d{5}").all():
        raise ValueError("Invalid or duplicate IDs in KEGG compound list.")
    table["compound_name"] = table.compound_name.str.split(";")
    table = table.explode("compound_name", ignore_index=True)
    table["compound_name"] = table.compound_name.str.strip()
    if table.compound_name.eq("").any():
        raise ValueError("KEGG compound list contains missing names.")
    return validate_reference(table)


def _download_reference(destination: Path) -> tuple[pd.DataFrame, dict]:
    raise_if_cancelled()
    try:
        response = requests.get(KEGG_COMPOUND_URL, timeout=(10, 45))
        response.raise_for_status()
    except requests.RequestException as exc:
        raise ValueError(f"KEGG compound lookup failed: {exc}; no unmatched results were produced.") from exc
    raise_if_cancelled()
    if len(response.content) > 16 * 1024 * 1024:
        raise ValueError("KEGG compound response exceeds the 16 MiB limit.")
    raw = destination / "kegg_compounds.tsv"
    raw.write_bytes(response.content)
    reference = parse_kegg_compounds(response.content.decode("utf-8-sig"))
    return reference, {"provider": "KEGG REST", "url": KEGG_COMPOUND_URL,
        "retrieved_at": datetime.now(timezone.utc).isoformat(), "provider_release": None,
        "raw_response": _fingerprint(raw), "structure_identifiers_available": False}


def _check_existing(mapping: pd.DataFrame, template: pd.DataFrame) -> None:
    if not set(MAPPING_COLUMNS).issubset(mapping):
        raise ValueError("Existing mapping CSV lacks required template columns.")
    if mapping.candidate_id.duplicated().any() or set(mapping.candidate_id) != set(template.candidate_id):
        raise ValueError("Existing mapping must contain exactly this summary's complete candidate set.")
    identity = template.set_index("candidate_id")
    for column in ("candidate_name", "structure_id"):
        if not mapping[column].eq(mapping.candidate_id.map(identity[column])).all():
            raise ValueError(f"Existing mapping does not match summary identity: {column}.")


def _load_pathway_compound_ids(organism: str = "hsa") -> set[str]:
    """Read KEGG IDs belonging to the bundled organism pathway library (CSV first, R .qs fallback)."""
    csv_lib = resolve_database_path(f"pathway/kegg_rest/{organism}/current/pathway_membership.csv")
    if csv_lib.is_file():
        try:
            frame = pd.read_csv(csv_lib, usecols=["kegg_id"], dtype=str, keep_default_na=False, encoding="utf-8-sig")
            ids = {str(v).strip().upper() for v in frame["kegg_id"] if str(v).strip().upper().startswith("C")}
            if ids:
                return ids
        except Exception:
            pass
    lib_path = resolve_database_path(f"pathway/metaboanalyst/{organism}/current/{organism}.qs")
    if not lib_path.is_file():
        return set()
    try:
        rscript = resolve_rscript()
    except FileNotFoundError:
        return set()
    expr = (
        "lib <- MetaboAnalystR:::ov_qs_read(Sys.getenv('ORX_KEGG_LIB')); "
        "cat(unique(unlist(lib[['mset.list']])), sep='\\n')"
    )
    env = {**os.environ, "ORX_KEGG_LIB": str(lib_path)}
    try:
        proc = subprocess.run(
            [str(rscript), "--vanilla", "-e", expr],
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
            env=env,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
    except Exception:
        return set()
    if proc.returncode != 0:
        return set()
    return {line.strip().upper() for line in proc.stdout.splitlines() if line.strip().startswith("C")}


def run_kegg_mapping(
    summary_dir: str | Path, output_dir: str | Path, *,
    reference_csv: str | Path | None = None, mapping_csv: str | Path | None = None,
    organism: str = "hsa",
    progress_callback: Callable[[str], None] | None = None,
) -> PathwayArtifacts:
    """New output directory per run; no approved/manual mapping is overwritten."""
    notify = progress_callback or (lambda _: None)
    tables, _, inputs = _load_summary(resolve_input_path(summary_dir))
    template = mapping_template(tables["metabolite_changes"])
    mapping = template
    if mapping_csv is not None:
        path = resolve_input_path(mapping_csv)
        mapping = _csv(path)
        _check_existing(mapping, template)
        inputs.append(path)
    reference = None
    if reference_csv is not None:
        path = resolve_input_path(reference_csv)
        reference = validate_reference(_csv(path))
        inputs.append(path)
    before = {str(path): _fingerprint(path) for path in inputs}
    destination = _new_directory(output_dir, inputs)
    report_path = destination / "kegg_mapping_report.json"
    report = {"schema_version": 1, "pipeline": "kegg_id_mapping", "success": False, "status": "running",
        "started_at": datetime.now(timezone.utc).isoformat(), "inputs": before,
        "approval_policy": "human_review_required", "fuzzy_matching": False, "artifacts": {}}
    artifacts = {"kegg_mapping_report": report_path}
    try:
        notify("读取 KEGG 名称快照与同义名" if reference is None else "读取本地 KEGG 对照表")
        if reference is None:
            report["source"] = {"provider": "KEGG REST", "url": KEGG_COMPOUND_URL}
            reference, source = _download_reference(destination)
        else:
            source = {"provider": "local_csv", "reference": _fingerprint(resolve_input_path(reference_csv)),
                      "structure_identifiers_available": bool(reference.inchikey.ne("").any())}
        reference_path = destination / "kegg_reference.csv"
        reference.to_csv(reference_path, index=False, encoding="utf-8-sig")
        reference_hash = _fingerprint(reference_path)["sha256"]
        report["source"] = source
        raise_if_cancelled()
        notify("精确匹配 KEGG ID、完整 InChIKey 与清洗后名称，保留歧义和身份冲突")
        preferred_ids = _load_pathway_compound_ids(organism)
        result: MappingResult = fill_kegg_mapping(
            mapping,
            reference,
            f"{source['provider']}; reference_sha256={reference_hash}",
            preferred_kegg_ids=preferred_ids or None,
        )
        for path in inputs:
            if before[str(path)]["sha256"] != _fingerprint(path)["sha256"]:
                raise ValueError(f"Input changed during KEGG mapping: {path.name}")
        raise_if_cancelled()
        for name, table in (("compound_mapping", result.mapping), ("kegg_mapping_audit", result.audit)):
            artifacts[name] = destination / f"{name}.csv"
            table.to_csv(artifacts[name], index=False, encoding="utf-8-sig")
        artifacts["kegg_reference"] = reference_path
        if (destination / "kegg_compounds.tsv").is_file():
            artifacts["kegg_raw_response"] = destination / "kegg_compounds.tsv"
        report.update(success=True, status="needs_review", summary=result.summary, warnings=result.warnings,
                      reference_sha256=reference_hash)
        notify("KEGG ID 候选已填写，等待映射审核")
        return PathwayArtifacts("needs_review", artifacts, result.summary, result.warnings)
    except WorkflowCancelled as exc:
        report.update(status="cancelled", error=str(exc))
        raise
    except Exception as exc:
        report.update(status="failed", error=str(exc))
        raise
    finally:
        report.update(finished_at=datetime.now(timezone.utc).isoformat(),
                      artifacts={key: path.name for key, path in artifacts.items()})
        # The report is the last published file and records failure as failure.
        stage = report_path.with_suffix(".tmp")
        try:
            stage.write_text(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
            safe_replace(stage, report_path)
        finally:
            stage.unlink(missing_ok=True)


def main() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--summary-dir", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--reference-csv", help="Explicit local CSV; omitted means real KEGG REST, with no silent fallback")
    parser.add_argument("--mapping-csv", help="Existing full template; preserve filled/manual/approved/rejected rows")
    parser.add_argument("--organism", default="hsa", help="KEGG organism code for preferred pathway disambiguation (default: hsa)")
    args = parser.parse_args()
    try:
        result = run_kegg_mapping(**vars(args), progress_callback=lambda message: print(message, file=sys.stderr, flush=True))
        print(json.dumps({"success": True, "status": result.status, "summary": result.summary,
            "warnings": result.warnings, "artifacts": {key: str(path) for key, path in result.artifacts.items()}},
            ensure_ascii=False, indent=2))
    except (OSError, ValueError, KeyError) as exc:
        print(json.dumps({"success": False, "status": "failed", "error": str(exc)}, ensure_ascii=False))
        raise SystemExit(1)


if __name__ == "__main__":
    main()
