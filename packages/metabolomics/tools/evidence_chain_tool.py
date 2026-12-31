"""基于实验绑定结果生成候选暴露与疾病证据链。"""
from __future__ import annotations
import argparse
import json
from pathlib import Path
import sys
if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from analysis.evidence_chains import ChainInput, build_chains
from analysis.reporting import records
from i18n import t as _t
from storage_paths import portable_path, resolve_input_path
from tools.evidence_io import load_package, publish
from tools.report_writer_tool import ReportSources, _same_table


def run_evidence_chains(output_dir: str, *, manifest_path: str | None = None, chain_input: dict | None = None) -> dict:
    if (manifest_path is None) == (chain_input is None):
        raise ValueError("必须且只能提供 manifest_path 或 chain_input。")
    sources = ReportSources()
    spec = ChainInput.model_validate(sources.json(manifest_path) if manifest_path else chain_input)
    binding, tables = load_package(sources, spec.binding_dir, "evidence_binding", "binding_manifest.json")
    generated, summary = build_chains(spec, binding, tables)
    payload = {name: records(frame) for name, frame in generated.items()}
    result = publish(output_dir, "mechanism_evidence_chains", "chain_manifest.json", {**generated, **tables}, sources,
        {"config": spec.model_dump(), "analysis_input": binding["analysis_input"], "analysis_fingerprints": binding["analysis_fingerprints"],
         "is_mock": binding.get("is_mock", False), "knowledge_coverage": binding.get("knowledge_coverage", {}), "summary": summary, "warnings": binding["warnings"] +
            ["候选机制链全部待审核；同一 PMID 的 CTD 和摘要不作为独立重复验证。", "排序用于候选筛选，不是可信概率；剂量、时长及跨研究可迁移性未自动确认。"] +
            (["搜索达到边界，结果不代表穷尽全部证据链。"] if summary["search_truncated"] else [])}, {"candidate_chains": payload})
    result["artifacts"]["evidence_chain_dir"] = portable_path(resolve_input_path(output_dir))
    return result


def load_chains_for_report(sources: ReportSources, directory: str, manifest, data: dict, evidence) -> dict:
    report, tables = load_package(sources, directory, "mechanism_evidence_chains", "chain_manifest.json")
    from analysis.reporting import ReportInput
    baseline = ReportInput.model_validate(report["analysis_input"])
    expected = manifest.model_dump(exclude={"evidence_chain_dir", "mechanism_dir", "knowledge_csv"})
    if baseline.model_dump(exclude={"evidence_chain_dir", "mechanism_dir", "knowledge_csv"}) != expected:
        raise ValueError("证据链与报告的研究范围/分析输入不一致。")
    for item in report["analysis_fingerprints"]:
        path = resolve_input_path(item["path"])
        if path not in sources.files or sources.files[path]["sha256"] != item["sha256"]:
            raise ValueError("证据链与当前报告的实验源文件不一致。")
    _same_table(tables["data_evidence"], evidence, ["evidence_id"], _t("证据链实验数据", "evidence-chain experiment data"))
    folder = resolve_input_path(directory)
    sources.add(folder / "candidate_chains.json", report["output_hashes"]["candidate_chains"])
    payload = sources.json(folder / "candidate_chains.json")
    for name, frame in tables.items():
        if name in payload and records(frame) != payload[name]:
            # CSV columns are strings while JSON retains booleans/numbers: compare normalized strings.
            import pandas as pd
            actual = pd.DataFrame(payload[name], columns=frame.columns).fillna("").astype(str)
            if not actual.equals(frame.astype(str)):
                raise ValueError("证据链 JSON 与 CSV 不一致。")
    return {"source_dir": portable_path(folder), "is_mock": report.get("is_mock", False), "review_status": "needs_review",
        "summary": report["summary"], "knowledge_coverage": report.get("knowledge_coverage", {}), "warnings": report["warnings"], **payload}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--output-dir", required=True)
    args = parser.parse_args()
    try:
        result = run_evidence_chains(args.output_dir, manifest_path=args.manifest)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except (ValueError, TypeError, KeyError, OSError) as exc:
        print(json.dumps({"success": False, "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1


def render_chain_report(package: dict) -> str:
    import html
    def text(value) -> str:
        return html.escape(str(value)).replace("|", "&#124;").replace("\n", " ")
    lines = ["", "## 候选暴露—疾病机制证据链", "", "以下为待人工审核的候选假说，关系连接不证明因果。"]
    if package["is_mock"]:
        lines += ["", "**LOCAL MOCK / SYNTHETIC：本节用于软件验收，不代表真实生物学发现。**"]
    lines += ["", "来源包：" + text(package["source_dir"]), ""]
    if not package["chain_candidates"]:
        lines.append("没有满足当前输入与搜索条件的连通候选链。请根据证据缺口补充输入；本程序未补造关系。")
    for row in package["chain_candidates"]:
        cid = row["chain_id"]
        lines += ["", f"### {text(cid)}（{text(row['analysis_id'])}）", "", text(row["interpretation"]), "",
            f"状态：{text(row['status'])}；唯一 PMID 数：{row['unique_pmid_count']}；待审核。",
            "", "|关系 ID|遍历|关系类型|证据来源|", "|---|---|---|---|"]
        for edge in package["chain_edges"]:
            if edge["chain_id"] == cid:
                lines.append("|" + "|".join(text(edge[key]) for key in ["relation_id", "traversal", "predicate", "origin"]) + "|")
        lines += ["", "数据关联：" + text(", ".join(row["evidence_id"] for row in package["chain_support"] if row["chain_id"] == cid) or "无"),
            "", "引用（CTD 与摘要相同 PMID 合并计数，不代表独立验证）：" + text(row["reference_ids"])]
        for conflict in package["chain_conflicts"]:
            if conflict["chain_id"] == cid:
                lines += ["", "冲突：" + text(conflict["reason"] + "；" + conflict["detail"])]
        for plan in package["validation_plan"]:
            if plan["chain_id"] == cid:
                lines += ["", "待验证：" + text(plan["suggestion"])]
    lines += ["", "完整关系原文、数据关联、冲突和缺口见来源包 CSV；本报告 report_data.json 同时保留链条表。", ""]
    for gap in package["evidence_gaps"]:
        if not gap["chain_id"]:
            locator = "/".join(filter(None, [gap["analysis_id"], gap["relation_id"], gap["entity_id"]]))
            lines += ["- " + text(locator + "：" + gap["reason"] + "；" + gap["detail"])]
    return "\n".join(lines) + "\n"

if __name__ == "__main__":
    raise SystemExit(main())
