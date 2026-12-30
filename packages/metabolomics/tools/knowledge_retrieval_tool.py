"""检索 PubMed 和 CTD，保留各来源状态与原始记录。"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
from pathlib import Path
import sys
from typing import Any

import pandas as pd

if __package__ in {None, ""}:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from analysis.knowledge_retrieval import (ARTICLE_COLUMNS, RELATION_COLUMNS, STATUS_COLUMNS, RetrievalInput, split_pmids)
from i18n import t as _t
from storage_paths import portable_path, resolve_input_path, resolve_output_path
from tools.ctd_client import obtain_snapshot, select_relations, sha256, snapshot_header
from tools.pubmed_client import PubMedClient, SourceError


TABLE_FILES = {"pubmed_articles": "pubmed_articles.csv", "article_query_links": "article_query_links.csv",
               "ctd_relations": "ctd_relations.csv", "ctd_query_links": "ctd_query_links.csv",
               "ctd_reference_links": "ctd_reference_links.csv", "query_status": "query_status.csv"}


def run_knowledge_retrieval(manifest_path: str | Path | None = None, output_dir: str | Path = "outputs/knowledge_retrieval",
                            *, retrieval_input: dict[str, Any] | None = None,
                            ctd_cache_dir: str | Path = "outputs/knowledge_cache/ctd", refresh_ctd: bool = False,
                            timeout_seconds: float = 45.0) -> dict[str, Any]:
    if (manifest_path is None) == (retrieval_input is None):
        raise ValueError("必须且只能提供 manifest_path 或 retrieval_input。")
    if isinstance(timeout_seconds, bool) or not 0 < timeout_seconds <= 300:
        raise ValueError("timeout_seconds 必须在 (0,300] 范围内。")
    if not isinstance(refresh_ctd, bool):
        raise ValueError(_t("refresh_ctd 必须为布尔值。", "refresh_ctd must be a boolean."))
    inputs = []
    if manifest_path is not None:
        path = resolve_input_path(manifest_path)
        inputs.append({"path": portable_path(path), "sha256": sha256(path)})
        retrieval_input = json.loads(path.read_text(encoding="utf-8"))
    spec = RetrievalInput.model_validate(retrieval_input)
    destination = resolve_output_path(output_dir)
    if destination.exists():
        raise FileExistsError(_t("检索输出目录已存在，请使用新目录。", "Retrieval output directory already exists; use a new directory."))
    cache = resolve_output_path(ctd_cache_dir)
    if cache.is_relative_to(destination) or destination.is_relative_to(cache):
        raise ValueError(_t("CTD 缓存与本次输出目录不得互相包含。", "The CTD cache and output directory must not contain each other."))
    local_paths = {key: resolve_input_path(value) for key, value in spec.ctd_local_files.items()}
    mock_file = resolve_input_path(spec.pubmed_mock_csv) if spec.pubmed_mock_csv else None
    if any(path.is_relative_to(destination) for path in [*local_paths.values(), *([mock_file] if mock_file else [])]):
        raise ValueError("检索输出不得包含输入文件。")
    destination.mkdir(parents=True)
    raw_dir = destination / "raw"
    raw_dir.mkdir()
    client = None if spec.execution_mode == "local_mock_csv" else PubMedClient(raw_dir, timeout=timeout_seconds)
    statuses, article_frames, relation_frames, article_links, ctd_links = [], [], [], [], []
    source_snapshots, reference_links = [], []
    warnings = ["检索记录及 CTD 关系均待审核，未进行语义抽取、暴露归因或因果推理。",
                "PubMed 仅取元数据与摘要，不声称已读取全文。",
                "CTD 人工整理关系不等于本研究验证；therapeutic 不等于毒性/致病，inference_score 不是因果概率。",
                "精确 CTD 筛选不自动展开同义词、下位术语或后代疾病。"]

    def status(query_id: str, source: str, count: int | None, returned: int, message: str = "", translation: str = "", failed: bool = False):
        truncated = not failed and count is not None and count > returned
        statuses.append(dict(zip(STATUS_COLUMNS, [query_id, source, "failed" if failed else "no_hits" if not count else "truncated" if truncated else "completed",
                       count, returned, truncated, translation, message])))

    def add_articles(frame: pd.DataFrame, query_id: str, via: str) -> None:
        article_frames.append(frame)
        article_links.extend({"query_id": query_id, "pmid": pmid, "retrieved_via": via} for pmid in frame.pmid)

    mock_articles = None
    try:
        if mock_file:
            mock_articles = pd.read_csv(mock_file, dtype=str, keep_default_na=False)
            if not set(["query_id", *ARTICLE_COLUMNS]).issubset(mock_articles.columns):
                raise ValueError("PubMed mock CSV 缺少 query_id 或文献字段。")
            inputs.append({"path": portable_path(mock_file), "sha256": sha256(mock_file), "is_mock": True})
            warnings.append("LOCAL MOCK CSV：全部记录仅用于离线测试，不能作为实际研究知识。")
        for query in spec.pubmed_queries:
            print(f"[检索] PubMed: {query.query_id}", file=sys.stderr, flush=True)
            try:
                if mock_articles is not None:
                    all_rows = mock_articles.loc[mock_articles.query_id.eq(query.query_id), ARTICLE_COLUMNS]
                    frame, info = all_rows.head(query.max_results).copy(), {"matched_records": len(all_rows), "query_translation": "LOCAL MOCK CSV", "message": "LOCAL MOCK CSV"}
                else:
                    frame, info = client.search(query)
                add_articles(frame, query.query_id, "pubmed_query")
                status(query.query_id, "pubmed", info["matched_records"], len(frame), info["message"], info["query_translation"])
            except (ValueError, OSError) as exc:
                status(query.query_id, "pubmed", None, 0, str(exc), failed=True)
        for dataset in dict.fromkeys(q.dataset for q in spec.ctd_queries):
            print(f"[检索] CTD: {dataset}（下载/校验快照并扫描）", file=sys.stderr, flush=True)
            queries = [q for q in spec.ctd_queries if q.dataset == dataset]
            try:
                if dataset in local_paths:
                    path = local_paths[dataset]
                    digest = sha256(path)
                    _, _, created = snapshot_header(path, dataset)
                    info = {"path": portable_path(path), "sha256": digest, "dataset": dataset, "report_created": created,
                            "source_kind": "local_mock_csv" if spec.execution_mode == "local_mock_csv" else "user_local_snapshot"}
                    inputs.append(info)
                else:
                    path, info = obtain_snapshot(dataset, cache, refresh=refresh_ctd, timeout=timeout_seconds)
                    digest = info["sha256"]
                    info = {**info, "path": portable_path(path), "source_kind": "official_download"}
                source_snapshots.append(info)
                results = select_relations(path, queries, digest)
                if sha256(path) != digest:
                    raise SourceError("CTD 输入在读取期间发生变化。")
                for query in queries:
                    frame, counts = results[query.query_id]
                    relation_frames.append(frame)
                    ctd_links.extend({"query_id": query.query_id, "relation_id": rid} for rid in frame.relation_id)
                    status(query.query_id, "ctd", counts["matched_records"], len(frame),
                           f"scanned_records={counts['scanned_records']}; exact match; source_kind={info['source_kind']}")
            except (ValueError, OSError, EOFError) as exc:
                for query in queries:
                    status(query.query_id, "ctd", None, 0, str(exc), failed=True)
        relations = pd.concat(relation_frames, ignore_index=True).drop_duplicates("relation_id") if relation_frames else pd.DataFrame(columns=RELATION_COLUMNS)
        for row in relations.to_dict(orient="records"):
            reference_links.extend({"relation_id": row["relation_id"], "pmid": pmid, "evidence_type": row["evidence_type"]}
                                   for pmid in split_pmids(row["pubmed_ids"]))
        references = pd.DataFrame(reference_links, columns=["relation_id", "pmid", "evidence_type"]).drop_duplicates()
        if spec.fetch_ctd_references:
            wanted = sorted(set(references.pmid), key=int)
            chosen = wanted[:spec.max_ctd_references]
            try:
                if mock_articles is not None:
                    frame = mock_articles.loc[mock_articles.pmid.isin(chosen), ARTICLE_COLUMNS].drop_duplicates("pmid")
                    if set(frame.pmid) != set(chosen):
                        raise SourceError("本地 mock CSV 未包含请求的 CTD 引用。")
                else:
                    frame = client.fetch(chosen, "ctd_references")
                add_articles(frame, "ctd_references", "ctd_reference")
                status("ctd_references", "pubmed", len(wanted), len(frame), "CTD 引用补取不是独立支持来源。")
            except (ValueError, OSError) as exc:
                status("ctd_references", "pubmed", len(wanted), 0, str(exc), failed=True)
        articles = pd.concat(article_frames, ignore_index=True).drop_duplicates("pmid") if article_frames else pd.DataFrame(columns=ARTICLE_COLUMNS)
        tables = {"pubmed_articles": articles, "article_query_links": pd.DataFrame(article_links, columns=["query_id", "pmid", "retrieved_via"]).drop_duplicates(),
                  "ctd_relations": relations, "ctd_query_links": pd.DataFrame(ctd_links, columns=["query_id", "relation_id"]).drop_duplicates(),
                  "ctd_reference_links": references, "query_status": pd.DataFrame(statuses, columns=STATUS_COLUMNS)}
        for column in ("matched_records", "returned_records"):
            tables["query_status"][column] = tables["query_status"][column].astype("Int64")
        failed = sum(row["status"] == "failed" for row in statuses)
        primary = [row for row in statuses if row["query_id"] != "ctd_references"]
        overall = "failed" if all(row["status"] == "failed" for row in primary) else "partial_failure" if failed else "completed"
        artifacts = {}
        for name, filename in TABLE_FILES.items():
            tables[name].to_csv(destination / filename, index=False, encoding="utf-8-sig")
            artifacts[name] = portable_path(destination / filename)
        requests_path = destination / "request_log.json"
        requests_path.write_text(json.dumps(client.requests if client else [], ensure_ascii=False, indent=2), encoding="utf-8")
        artifacts["request_log"] = portable_path(requests_path)
        # Verify local inputs again before publishing the completion marker.
        for item in [*inputs, *source_snapshots]:
            if sha256(resolve_input_path(item["path"])) != item["sha256"]:
                raise SourceError("检索输入在运行期间发生变化，未发布完成清单。")
        summary = {"articles": len(articles), "ctd_relations": len(relations), "failed_queries": failed,
                   "truncated_queries": sum(row["truncated"] and row["status"] != "failed" for row in statuses),
                   "query_count": len(statuses), "ctd_references": len(set(references.pmid))}
        report = {"schema_version": 1, "pipeline": "knowledge_retrieval", "status": overall, "success": failed == 0,
                  "is_mock": spec.execution_mode == "local_mock_csv", "review_status": "needs_review",
                  "created_at": datetime.now(timezone.utc).isoformat(), "retrieval_input": spec.model_dump(),
                  "inputs": inputs, "ctd_snapshots": source_snapshots, "summary": summary, "warnings": warnings,
                  "software": {"python": sys.version.split()[0], "pandas": pd.__version__},
                  "generator_hashes": {portable_path(path): sha256(path) for path in
                      [Path(__file__).resolve(), Path(__file__).with_name("pubmed_client.py"), Path(__file__).with_name("ctd_client.py"),
                       Path(__file__).resolve().parents[1] / "analysis/knowledge_retrieval.py"]},
                  "output_hashes": {name: sha256(resolve_input_path(value)) for name, value in artifacts.items()}}
        report_path = destination / "retrieval_manifest.json"
        report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
        artifacts.update(retrieval_manifest=portable_path(report_path), retrieval_dir=portable_path(destination))
        return {**{key: report[key] for key in ("success", "status", "is_mock", "review_status", "summary", "warnings")},
                "artifacts": artifacts, "message": f"检索结束：{overall}；请检查 query_status，结果待审核。"}
    finally:
        if client is not None:
            # Failed requests remain inspectable even if publication itself fails.
            (destination / "request_log.json").write_text(json.dumps(client.requests, ensure_ascii=False, indent=2), encoding="utf-8")
            client.close()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--ctd-cache-dir", default="outputs/knowledge_cache/ctd")
    parser.add_argument("--refresh-ctd", action="store_true")
    parser.add_argument("--timeout-seconds", type=float, default=45.0)
    args = parser.parse_args()
    try:
        result = run_knowledge_retrieval(args.manifest, args.output_dir, ctd_cache_dir=args.ctd_cache_dir,
                                        refresh_ctd=args.refresh_ctd, timeout_seconds=args.timeout_seconds)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0 if result["success"] else 2
    except (ValueError, OSError, EOFError) as exc:
        print(json.dumps({"success": False, "status": "failed", "message": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
