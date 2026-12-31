"""从完整的 PubMed 和 CTD 检索结果中抽取可追溯关系。"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
from typing import Any

import pandas as pd

if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from llm import extract_abstract
from analysis.knowledge_extraction import (AbstractRelation, ENTITY_COLUMNS, EVIDENCE_COLUMNS, RELATION_COLUMNS,
    STATUS_COLUMNS, EntityRegistry, abstract_relation, ctd_relation)
from analysis.knowledge_retrieval import InputModel
from pydantic import Field
from typing import Literal
from i18n import t as _t
from storage_paths import portable_path, resolve_input_path
from tools.evidence_io import publish, read_csv, require_columns
from tools.report_writer_tool import ReportSources


class ExtractionInput(InputModel):
    retrieval_dir: str
    abstract_mode: Literal["qwen", "local_csv", "skip"] = "qwen"
    local_relations_csv: str | None = None
    entity_catalog_csv: str | None = None
    max_articles: int = Field(default=20, ge=1, le=1000, strict=True)


def run_knowledge_extraction(output_dir: str, *, manifest_path: str | None = None,
                             extraction_input: dict | None = None, client: Any = None) -> dict:
    if (manifest_path is None) == (extraction_input is None):
        raise ValueError("必须且只能提供 manifest_path 或 extraction_input。")
    sources = ReportSources()
    spec = ExtractionInput.model_validate(sources.json(manifest_path) if manifest_path else extraction_input)
    folder = resolve_input_path(spec.retrieval_dir)
    retrieval = sources.json(folder / "retrieval_manifest.json")
    if retrieval.get("pipeline") != "knowledge_retrieval" or retrieval.get("success") is not True or retrieval.get("status") != "completed":
        raise ValueError("需要完整完成的 PubMed/CTD 检索结果。")
    tables = {}
    for name in ("pubmed_articles", "ctd_relations"):
        digest = retrieval.get("output_hashes", {}).get(name)
        if not digest:
            raise ValueError("检索包缺少文件哈希。")
        sources.add(folder / f"{name}.csv", digest)
        tables[name] = read_csv(sources, folder / f"{name}.csv")
    catalog = read_csv(sources, spec.entity_catalog_csv) if spec.entity_catalog_csv else None
    registry = EntityRegistry(catalog)
    relations, evidences, statuses, model_log = [], [], [], []
    for raw in tables["ctd_relations"].to_dict("records"):
        row, evidence = ctd_relation(raw, registry)
        referenced = json.loads(evidence["reference_ids"])
        flagged = tables["pubmed_articles"].loc[tables["pubmed_articles"].pmid.map(lambda p: "PMID:" + p in referenced), ["publication_flags", "publication_types"]]
        evidence["publication_flags"] = "|".join(sorted({flag for column in flagged for value in flagged[column] for flag in value.split("|") if flag}))
        relations.append(row)
        evidences.append(evidence)
        statuses.append(["CTD:" + raw["relation_id"], "converted", 1, "保留 CTD 原始证据类型；未重新推断方向。"])
    local = None
    if spec.abstract_mode == "local_csv":
        if not spec.local_relations_csv:
            raise ValueError("local_csv 模式需要 local_relations_csv。")
        local = read_csv(sources, spec.local_relations_csv)
        require_columns(local, ["pmid", *AbstractRelation.model_fields], _t("本地抽取 CSV", "local extraction CSV"))
        unknown = set(local.pmid) - set(tables["pubmed_articles"].pmid)
        if unknown:
            raise ValueError("本地抽取 CSV 引用了检索包不存在的 PMID。")
    elif spec.local_relations_csv:
        raise ValueError("只有 local_csv 模式可以提供 local_relations_csv。")
    failed = 0
    for index, article in enumerate(tables["pubmed_articles"].to_dict("records")):
        source_id = "PMID:" + article["pmid"]
        if not article["abstract"]:
            statuses.append([source_id, "no_abstract", 0, "只有题录，未调用模型。"])
            continue
        if spec.abstract_mode == "skip" or index >= spec.max_articles:
            statuses.append([source_id, "skipped", 0, "配置跳过或达到 max_articles；未做语义抽取。"])
            continue
        try:
            if local is not None:
                drafts = [AbstractRelation.model_validate(row) for row in local.loc[local.pmid.eq(article["pmid"]), list(AbstractRelation.model_fields)].to_dict("records")]
            else:
                parsed, log = extract_abstract(article, client)
                drafts = parsed.relations
                model_log.append(log)
            converted = [abstract_relation(draft, article, registry) for draft in drafts]
            for row, evidence in converted:
                relations.append(row)
                evidences.append(evidence)
            statuses.append([source_id, "extracted" if drafts else "no_relations", len(drafts), "原文片段通过程序核对，语义仍待人工审核。"])
        except ValueError as exc:
            failed += 1
            statuses.append([source_id, "failed", 0, str(exc)])
    relation_table = pd.DataFrame(relations, columns=RELATION_COLUMNS).drop_duplicates("relation_id")
    evidence_table = pd.DataFrame(evidences, columns=EVIDENCE_COLUMNS).drop_duplicates("evidence_id")
    status_table = pd.DataFrame(statuses, columns=STATUS_COLUMNS)
    coverage = {"retrieved_articles": len(tables["pubmed_articles"]),
        "retrieval_truncated_queries": retrieval.get("summary", {}).get("truncated_queries", 0),
        **{key: int(status_table.status.eq(value).sum()) for key, value in {
            "extracted_articles": "extracted", "no_relation_articles": "no_relations", "skipped_articles": "skipped", "no_abstract_articles": "no_abstract"}.items()}}
    result = publish(output_dir, "knowledge_extraction", "extraction_manifest.json", {
        "entities": pd.DataFrame(registry.entities.values(), columns=ENTITY_COLUMNS), "relations": relation_table,
        "relation_evidence": evidence_table, "extraction_status": status_table}, sources,
        {"success": failed == 0, "status": "partial_failure" if failed else "completed", "config": spec.model_dump(), "knowledge_coverage": coverage,
         "is_mock": bool(retrieval.get("is_mock")) or spec.abstract_mode == "local_csv",
         "summary": {"relations": len(relation_table), "entities": len(registry.entities), "failed_articles": failed,
                     "skipped_articles": int(status_table.status.eq("skipped").sum()), "abstract_relations": int(relation_table.origin.eq("abstract_extracted").sum())},
         "warnings": ["全部关系 needs_review；原文/结构检查不保证语义正确。", "摘要不代表全文；CTD 推断与治疗关系保持独立类型。",
             f"知识覆盖：{coverage['retrieved_articles']} 篇记录，{coverage['skipped_articles']} 篇跳过抽取，{coverage['no_abstract_articles']} 篇无摘要；{coverage['retrieval_truncated_queries']} 项检索达到上限。结果不代表穷尽证据。"],
         "retrieval_manifest": portable_path(folder / "retrieval_manifest.json")}, {"model_log": model_log})
    result["artifacts"]["extraction_dir"] = portable_path(resolve_input_path(output_dir))
    return result


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--output-dir", required=True)
    args = parser.parse_args()
    try:
        result = run_knowledge_extraction(args.output_dir, manifest_path=args.manifest)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0 if result["success"] else 2
    except (ValueError, TypeError, KeyError, OSError) as exc:
        print(json.dumps({"success": False, "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
