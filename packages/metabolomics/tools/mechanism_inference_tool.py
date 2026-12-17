"""使用本地审核知识生成机制候选与待审核解释。"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
from datetime import datetime, timezone
import json
from pathlib import Path
import sys
from typing import Any, Literal
from uuid import uuid4

import pandas as pd

PROJECT_ROOT = Path(__file__).resolve().parents[1]
if __package__ in {None, ""} and str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

from analysis.mechanism import (IDENTITY_COLUMNS, MechanismInput, compile_mechanisms, hypothesis_tables, stable_id)
from analysis.reporting import EVIDENCE_COLUMNS, KNOWLEDGE_COLUMNS as REPORT_KNOWLEDGE_COLUMNS, ReportInput, records
from storage_paths import portable_path, resolve_input_path, resolve_output_path, safe_replace
from tools.report_writer_tool import ReportSources, build_analysis_bundle, file_hash, _same_table


TABLE_NAMES = ("mechanism_relations", "data_evidence", "knowledge_evidence", "identity_audit", "mechanism_candidates",
               "claim_evidence_map", "evidence_gaps", "validation_plan")
FILENAMES = {**{name: f"{name}.csv" for name in TABLE_NAMES}, "mechanism_hypotheses": "mechanism_hypotheses.json",
             "mechanism_manifest": "mechanism_manifest.json"}


@dataclass
class MechanismArtifacts:
    artifacts: dict[str, Path]
    summary: dict[str, Any]
    warnings: list[str]
    status: str = "completed"


def read_review_csv(sources: ReportSources, value: str | Path) -> pd.DataFrame:
    return pd.read_csv(sources.add(value), dtype=str, keep_default_na=False, encoding="utf-8-sig")


def run_mechanism_pipeline(manifest_path: str | Path | None = None, output_dir: str | Path = "outputs/mechanism",
                           *, mechanism_input: dict[str, Any] | None = None, mode: Literal["template", "qwen"] = "template",
                           max_hypotheses: int = 10, allow_exploratory: bool = False, allow_legacy: bool = False,
                           client: Any = None) -> MechanismArtifacts:
    if (manifest_path is None) == (mechanism_input is None):
        raise ValueError("必须且只能提供 manifest_path 或 mechanism_input。")
    if mode not in {"template", "qwen"} or isinstance(max_hypotheses, bool) or not isinstance(max_hypotheses, int) or not 1 <= max_hypotheses <= 10:
        raise ValueError("mode 须为 template/qwen，max_hypotheses 须为 1~10 整数。")
    if not isinstance(allow_exploratory, bool) or not isinstance(allow_legacy, bool):
        raise ValueError("allow_exploratory/allow_legacy 必须为布尔值。")
    destination = resolve_output_path(output_dir)
    if destination.exists():
        raise FileExistsError("机制输出目录已存在，请使用新目录。")
    sources = ReportSources()
    spec = MechanismInput.model_validate(sources.json(manifest_path) if manifest_path is not None else mechanism_input)
    before = set(sources.files)
    analysis_spec = spec.analysis_input()
    data, analysis_tables = build_analysis_bundle(sources, analysis_spec, allow_legacy)
    analysis_fingerprints = [dict(sources.files[path]) for path in sources.files if path not in before]
    raw_tables = {entry.analysis_id: sources.csv(resolve_input_path(entry.differential_dir) / "differential_results.csv") for entry in spec.analyses}
    identities = read_review_csv(sources, spec.identity_csv) if spec.identity_csv else pd.DataFrame(columns=IDENTITY_COLUMNS)
    knowledge = read_review_csv(sources, spec.knowledge_csv)
    hypotheses, tables = compile_mechanisms(spec, data, analysis_tables["evidence"], raw_tables, identities, knowledge,
                                           allow_exploratory=allow_exploratory, max_hypotheses=max_hypotheses)
    metadata: dict[str, Any] = {"mode": "template", "model_called": False, "template_version": "mechanism-local-v1"}
    if mode == "qwen":
        from llm import express_mechanisms
        hypotheses, metadata = express_mechanisms(hypotheses, tables, spec.study.model_dump(), client=client)
    tables["claim_evidence_map"], tables["validation_plan"] = hypothesis_tables(hypotheses, tables["mechanism_relations"])
    if any(path.is_relative_to(destination) for path in sources.files):
        raise ValueError("机制输出目录不得包含输入。")
    warnings = [w for w in data["warnings"] if not w.startswith("未提供已审核机制知识")]
    warnings += ["本轮仅使用本地审核关系，不检索文献，也不独立核实来源内容或化合物 ID 的数据库存在性。",
                 "身份、知识和来源组审核声明由输入提供；所有假说仍 needs_review。",
                 "优先级是证据维度排序，不是机制成立概率；不同模式/比较分别生成候选。",
                 "结构、引用和词语检查不能替代生物学语义审核。"]
    if not hypotheses:
        warnings.append("没有合格支持锚点，未生成机制假说；请查看 identity_audit 和 evidence_gaps。")
    summary = {"hypotheses": len(hypotheses), "candidates": len(tables["mechanism_candidates"]),
               "relations": len(tables["mechanism_relations"]), "gaps": len(tables["evidence_gaps"]), "review_status": "needs_review"}
    payload = {"schema_version": 1, "study": spec.study.model_dump(), "review_status": "needs_review", "hypotheses": hypotheses,
               "summary": summary, "warnings": warnings, "generation": metadata}
    completion = {"schema_version": 1, "pipeline": "mechanism_inference", "success": True, "status": "completed",
        "review_status": "needs_review", "created_at": datetime.now(timezone.utc).isoformat(), "mechanism_input": spec.model_dump(),
        "analysis_input": analysis_spec.model_dump(), "analysis_fingerprints": analysis_fingerprints,
        "config": {"mode": mode, "max_hypotheses": max_hypotheses, "allow_exploratory": allow_exploratory, "allow_legacy": allow_legacy,
                   "minimum_detection_rate": .8, "policy_version": "mechanism-local-v1"},
        "inputs": list(sources.files.values()), "summary": summary, "warnings": warnings, "generation": metadata,
        "software": {"python": sys.version.split()[0], "pandas": pd.__version__},
        "generator_hashes": {portable_path(path): file_hash(path) for path in (Path(__file__).resolve(), PROJECT_ROOT / "analysis/mechanism.py", PROJECT_ROOT / "llm.py")}}
    sources.verify()
    destination.mkdir(parents=True, exist_ok=False)
    stage = destination / f".mechanism-staging-{uuid4().hex}"
    stage.mkdir()
    try:
        for name, frame in tables.items():
            frame.to_csv(stage / FILENAMES[name], index=False, encoding="utf-8-sig")
        (stage / FILENAMES["mechanism_hypotheses"]).write_text(json.dumps(payload, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
        sources.verify()
        completion["output_hashes"] = {name: file_hash(stage / filename) for name, filename in FILENAMES.items() if name != "mechanism_manifest"}
        (stage / FILENAMES["mechanism_manifest"]).write_text(json.dumps(completion, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
        for filename in FILENAMES.values():
            safe_replace(stage / filename, destination / filename)
    finally:
        for filename in FILENAMES.values():
            (stage / filename).unlink(missing_ok=True)
        stage.rmdir()
    return MechanismArtifacts({**{name: destination / filename for name, filename in FILENAMES.items()}, "mechanism_dir": destination}, summary, warnings)


def load_mechanism_package(sources: ReportSources, directory: str, spec: ReportInput,
                           data: dict, evidence: pd.DataFrame) -> tuple[dict, dict[str, pd.DataFrame]]:
    """供报告导入使用：核对当前分析范围、全部文件哈希和固定证据关系，不调用模型。"""
    folder = resolve_input_path(directory)
    completion = sources.json(folder / FILENAMES["mechanism_manifest"])
    if (completion.get("schema_version") != 1 or completion.get("pipeline") != "mechanism_inference"
            or completion.get("success") is not True or completion.get("status") != "completed"
            or completion.get("review_status") != "needs_review"):
        raise ValueError("需要已完成、保持待审核状态的机制产物。")
    expected = ReportInput.model_validate(completion["analysis_input"])
    if expected.study.model_dump(exclude={"title"}) != spec.study.model_dump(exclude={"title"}):
        raise ValueError("机制与报告的研究背景不一致。")
    def scope(value: ReportInput) -> list[tuple]:
        return sorted((item.analysis_id, item.ion_mode, str(resolve_input_path(item.differential_dir)),
                       str(resolve_input_path(item.pathway_dir)) if item.pathway_dir else "") for item in value.analyses)
    if scope(expected) != scope(spec) or (resolve_input_path(expected.summary_dir) if expected.summary_dir else None) != (resolve_input_path(spec.summary_dir) if spec.summary_dir else None):
        raise ValueError("机制与报告必须使用完全相同的分析范围。")
    current = {path: fingerprint["sha256"] for path, fingerprint in sources.files.items()}
    fingerprints = completion.get("analysis_fingerprints")
    if not isinstance(fingerprints, list) or not fingerprints:
        raise ValueError("机制缺少上游分析指纹。")
    for item in fingerprints:
        if current.get(resolve_input_path(item["path"])) != item["sha256"]:
            raise ValueError("机制与当前分析的文件哈希不一致。")
    for item in completion["inputs"]:
        sources.add(item["path"], item["sha256"])
    hashes = completion.get("output_hashes", {})
    if set(hashes) != set(FILENAMES) - {"mechanism_manifest"}:
        raise ValueError("机制缺少完整输出哈希。")
    for name, digest in hashes.items():
        sources.add(folder / FILENAMES[name], digest)
    payload = sources.json(folder / FILENAMES["mechanism_hypotheses"])
    tables = {name: sources.csv(folder / FILENAMES[name]) for name in TABLE_NAMES}
    _same_table(tables["data_evidence"][EVIDENCE_COLUMNS], evidence[EVIDENCE_COLUMNS], ["evidence_id"], "机制数据证据")
    claims = payload.get("hypotheses")
    if not isinstance(claims, list) or payload.get("review_status") != "needs_review" or payload.get("study") != expected.study.model_dump():
        raise ValueError("机制假说文件的背景/状态无效。")
    selected = tables["mechanism_candidates"].loc[tables["mechanism_candidates"].selected]
    if len(claims) != len(selected) or {h["candidate_id"] for h in claims} != set(selected.candidate_id):
        raise ValueError("机制假说与选定候选不一致。")
    for claim in claims:
        group = tables["mechanism_relations"].loc[lambda frame: frame.candidate_id.eq(claim["candidate_id"])]
        refs = sorted(set(group.evidence_id) | set(group.knowledge_id))
        if (claim.get("review_status") != "needs_review" or claim.get("claim_type") != "hypothesis"
                or claim.get("claim_id") != stable_id("H", claim["candidate_id"])
                or claim.get("evidence_ids") != refs or set(group.analysis_id) != {claim["analysis_id"]}
                or not group.role.eq("support").any()):
            raise ValueError("机制假说引用或分析范围无效。")
        for role, key in (("support", "supporting_evidence_ids"), ("contradiction", "contradicting_evidence_ids"), ("uncertain", "uncertain_evidence_ids")):
            subset = group.loc[group.role.eq(role)]
            if claim.get(key) != sorted(set(subset.evidence_id) | set(subset.knowledge_id)):
                raise ValueError("机制假说遗漏了支持、冲突或不确定证据。")
    links, validation = hypothesis_tables(claims, tables["mechanism_relations"])
    _same_table(tables["claim_evidence_map"], links, ["claim_id", "evidence_id", "role"], "机制引用表")
    _same_table(tables["validation_plan"], validation, ["claim_id", "suggestion"], "机制验证计划")
    return {**payload, "source_dir": portable_path(folder), "config": completion["config"]}, tables


def knowledge_for_report(tables: dict[str, pd.DataFrame]) -> pd.DataFrame:
    relations = tables["mechanism_relations"]
    frame = relations[[*REPORT_KNOWLEDGE_COLUMNS, "evidence_id", "significant"]].copy()
    return frame.rename(columns={"evidence_id": "data_evidence_id"})


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--mode", choices=["template", "qwen"], default="template")
    parser.add_argument("--max-hypotheses", type=int, default=10)
    parser.add_argument("--allow-exploratory", action="store_true")
    parser.add_argument("--allow-legacy", action="store_true")
    args = parser.parse_args()
    try:
        result = run_mechanism_pipeline(args.manifest, args.output_dir, mode=args.mode, max_hypotheses=args.max_hypotheses,
                                        allow_exploratory=args.allow_exploratory, allow_legacy=args.allow_legacy)
    except (ValueError, TypeError, KeyError, OSError, pd.errors.ParserError) as exc:
        print(json.dumps({"success": False, "status": "failed", "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1
    print(json.dumps({"success": True, "status": result.status, "summary": result.summary, "warnings": result.warnings,
                      "artifacts": {name: portable_path(path) for name, path in result.artifacts.items()}}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    raise SystemExit(main())
