"""将抽取的知识与完整实验结果绑定，不重算统计。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys

import pandas as pd

if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from analysis.evidence_binding import BINDING_COLUMNS, BindingInput, bind_experiment
from analysis.knowledge_retrieval import stable_id
from i18n import t as _t
from storage_paths import portable_path, resolve_input_path
from tools.evidence_io import load_package, publish, read_csv, require_columns
from tools.report_writer_tool import ReportSources, build_analysis_bundle


def run_evidence_binding(output_dir: str, *, manifest_path: str | None = None, binding_input: dict | None = None) -> dict:
    if (manifest_path is None) == (binding_input is None):
        raise ValueError("必须且只能提供 manifest_path 或 binding_input。")
    sources = ReportSources()
    spec = BindingInput.model_validate(sources.json(manifest_path) if manifest_path else binding_input)
    if spec.analysis_input.knowledge_csv or spec.analysis_input.mechanism_dir or spec.analysis_input.evidence_chain_dir:
        raise ValueError("绑定输入只接受基线分析，不得混入旧知识或机制产物。")
    extraction_report, knowledge = load_package(sources, spec.extraction_dir, "knowledge_extraction", "extraction_manifest.json")
    analysis_sources_start = set(sources.files)
    data, tables = build_analysis_bundle(sources, spec.analysis_input, spec.allow_legacy)
    analysis_fingerprints = [value for path, value in sources.files.items() if path not in analysis_sources_start]
    raw_tables = {item.analysis_id: sources.csv(resolve_input_path(item.differential_dir) / "differential_results.csv") for item in spec.analysis_input.analyses}
    identities = read_csv(sources, spec.identity_csv)
    bindings, applicability, gaps = bind_experiment(spec, data, tables, knowledge["entities"], knowledge["relations"], knowledge["relation_evidence"], identities, raw_tables)
    observations = pd.DataFrame(columns=["analysis_id", "observation_id", "node_id", "role", "measurement", "value", "unit", "source_file", "review_status", "reviewer", "reviewed_at", "evidence"])
    if spec.observations_csv:
        observations = read_csv(sources, spec.observations_csv)
        required = ["analysis_id", "observation_id", "node_id", "role", "measurement", "value", "unit", "source_file", "review_status", "reviewer", "reviewed_at", "evidence"]
        require_columns(observations, required, _t("观测表", "observations table"))
        if observations.duplicated(["analysis_id", "observation_id"]).any():
            raise ValueError("观测 ID 在分析内必须唯一。")
        nodes = knowledge["entities"].set_index("entity_id")
        for row in observations.to_dict("records"):
            if row["analysis_id"] not in set(bindings.analysis_id) or row["node_id"] not in nodes.index or row["role"] not in {"exposure", "phenotype"}:
                raise ValueError("观测对应的分析、知识实体或 role 无效。")
            expected_types = {"compound"} if row["role"] == "exposure" else {"disease", "phenotype"}
            if nodes.loc[row["node_id"], "entity_type"] not in expected_types:
                raise ValueError("暴露或表型观测与知识实体类型不一致。")
            if row["review_status"] != "approved" or any(not row[key].strip() for key in ["measurement", "value", "reviewer", "reviewed_at", "evidence"]):
                raise ValueError("测量绑定须有真实值、审核人、日期与来源证据。")
            if pd.isna(pd.to_datetime(row["reviewed_at"], utc=True, errors="coerce")):
                raise ValueError("观测审核日期无效。")
            path = sources.add(row["source_file"])
            direction = row.get("direction", "unknown") or "unknown"
            if direction not in {"up", "down", "unknown", "unchanged", "not_applicable"}:
                raise ValueError("观测方向无效。")
            entry = dict.fromkeys(BINDING_COLUMNS, "")
            entry.update(binding_id=stable_id("OBS", [row["analysis_id"], row["observation_id"]]), analysis_id=row["analysis_id"],
                evidence_id=stable_id("EOBS", [sources.files[path]["sha256"], row]), kind="observation", entity_id=row["observation_id"],
                node_id=row["node_id"], identity_id=row["node_id"], identity_label=nodes.loc[row["node_id"], "entity_name"], role=row["role"],
                observed_direction=direction, eligible=True, significant=False, observation_level="reported_measurement",
                source_file=portable_path(path), source_sha256=sources.files[path]["sha256"])
            bindings = pd.concat([bindings, pd.DataFrame([entry])], ignore_index=True)
    result = publish(output_dir, "evidence_binding", "binding_manifest.json", {
        "experiment_bindings": bindings, "relation_applicability": applicability, "binding_gaps": gaps,
        "data_evidence": tables["evidence"], "entities": knowledge["entities"], "relations": knowledge["relations"],
        "relation_evidence": knowledge["relation_evidence"], "observations": observations}, sources,
        {"config": spec.model_dump(), "analysis_input": spec.analysis_input.model_dump(), "analysis_fingerprints": analysis_fingerprints,
         "knowledge_coverage": extraction_report.get("knowledge_coverage", {}),
         "analysis_contexts": data["analyses"], "is_mock": extraction_report.get("is_mock", False) or any("SYNTHETIC" in str(w).upper() for w in data["warnings"]),
         "summary": {"bindings": len(bindings), "eligible_bindings": int(bindings.eligible.sum()), "binding_gaps": len(gaps)},
         "warnings": list(dict.fromkeys(data["warnings"] + extraction_report.get("warnings", []) + ["身份及观测审核为输入声明；软件不独立确证实验身份或测量。",
                       "候选污染物信号不等于确认暴露剂量；物种/组织/剂量/时长适用性须审核。", "外部知识保持 needs_review，不自动升级为本研究证据。"]))})
    result["artifacts"]["binding_dir"] = portable_path(resolve_input_path(output_dir))
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--output-dir", required=True)
    args = parser.parse_args()
    try:
        result = run_evidence_binding(args.output_dir, manifest_path=args.manifest)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except (ValueError, TypeError, KeyError, OSError) as exc:
        print(json.dumps({"success": False, "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
