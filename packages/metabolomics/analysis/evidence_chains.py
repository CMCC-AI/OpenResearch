"""构建有搜索边界的证据链，记录方向、冲突与缺口。"""
from __future__ import annotations
import json
from collections import defaultdict
from typing import Any
import pandas as pd
from pydantic import Field
from analysis.knowledge_retrieval import InputModel, stable_id
from tools.evidence_io import truth

class ChainInput(InputModel):
    binding_dir: str
    exposure_entity_ids: list[str] = []
    disease_entity_ids: list[str] = []
    max_hops: int = Field(default=4, ge=1, le=6, strict=True)
    max_candidates: int = Field(default=200, ge=1, le=2000, strict=True)
    max_chains: int = Field(default=10, ge=1, le=100, strict=True)
    max_search_steps: int = Field(default=50000, ge=100, le=1000000, strict=True)
    include_therapeutic: bool = False

CANDIDATE_COLUMNS = ["chain_id", "analysis_id", "exposure_id", "disease_id", "node_ids", "relation_ids", "status",
    "data_anchor_count", "measured_exposure", "measured_phenotype", "unique_pmid_count", "reference_ids", "source_groups",
    "inferred_edges", "conflict_count", "hops", "rank", "review_status", "interpretation"]
EDGE_COLUMNS = ["chain_id", "analysis_id", "relation_id", "edge_role", "from_id", "to_id", "traversal", "predicate", "assertion", "origin", "context_status", "evidence_ids"]
SUPPORT_COLUMNS = ["chain_id", "analysis_id", "binding_id", "evidence_id", "node_id", "role", "observed_direction", "support_location", "observation_level"]
CONFLICT_COLUMNS = ["chain_id", "analysis_id", "relation_id", "binding_id", "reason", "detail"]
GAP_COLUMNS = ["chain_id", "analysis_id", "entity_id", "relation_id", "reason", "detail"]
VALIDATION_COLUMNS = ["chain_id", "analysis_id", "priority", "target_id", "gap", "suggestion"]
REVERSIBLE = {"associated_with", "participates_in", "marker_of", "ctd_disease_association", "inferred_association"}


def build_chains(spec: ChainInput, package: dict, tables: dict[str, pd.DataFrame]) -> tuple[dict[str, pd.DataFrame], dict]:
    nodes = tables["entities"].set_index("entity_id")
    relations = tables["relations"].to_dict("records")
    by_relation = {r["relation_id"]: r for r in relations}
    evidence = tables["relation_evidence"]
    bindings = tables["experiment_bindings"]
    eligible = bindings.loc[bindings.eligible.map(truth)]
    starts = spec.exposure_entity_ids or sorted(set(eligible.loc[eligible.role.eq("exposure"), "node_id"]))
    targets = spec.disease_entity_ids or sorted(nodes.loc[nodes.entity_type.isin(["disease", "phenotype"])].index)
    for identifier in starts:
        if identifier not in nodes.index or nodes.loc[identifier, "entity_type"] != "compound":
            raise ValueError("exposure_entity_ids 必须引用知识包中已有的 compound ID。")
    for identifier in targets:
        if identifier not in nodes.index or nodes.loc[identifier, "entity_type"] not in {"disease", "phenotype"}:
            raise ValueError("disease_entity_ids 必须引用知识包中已有的 disease/phenotype ID。")
    candidates, edges, support, conflicts, gaps, plans = [], [], [], [], [], []
    truncated = False
    search_steps = 0
    for item in tables["binding_gaps"].to_dict("records"):
        gaps.append({"chain_id": "", **item})
    if not starts:
        gaps.append(dict(zip(GAP_COLUMNS, ["", "", "", "", "exposure_target_missing", "请指定暴露实体 ID，或提供已审核的暴露信号/观测；不从名称自动猜测污染物。"])))
    if not targets:
        gaps.append(dict(zip(GAP_COLUMNS, ["", "", "", "", "disease_target_missing", "知识包中没有疾病/表型终点。"])))
    scopes = [item["analysis_id"] for item in package["analysis_contexts"]]
    for aid in scopes:
        scope_truncated = False
        applicability = tables["relation_applicability"].loc[tables["relation_applicability"].analysis_id.eq(aid)].set_index("relation_id")
        usable = [r for r in relations if r["relation_id"] in applicability.index and truth(applicability.loc[r["relation_id"], "applicable"])]
        adjacency: dict[str, list] = defaultdict(list)
        positive = []
        for row in usable:
            if row["assertion"] not in {"affirmed", "speculative"} or (row["predicate"] == "therapeutic_relation" and not spec.include_therapeutic):
                continue
            positive.append(row)
            adjacency[row["subject_id"]].append((row["object_id"], row["relation_id"], "forward"))
            if row["predicate"] in REVERSIBLE:
                adjacency[row["object_id"]].append((row["subject_id"], row["relation_id"], "reverse_association"))
        for values in adjacency.values():
            values.sort()
        found = []
        def walk(current: str, path_nodes: list[str], path_edges: list[tuple]) -> None:
            nonlocal search_steps, truncated, scope_truncated
            if search_steps >= spec.max_search_steps or len(found) >= spec.max_candidates:
                truncated = True
                scope_truncated = True
                return
            search_steps += 1
            if current in targets and path_edges:
                found.append((path_nodes, path_edges))
                return
            if len(path_edges) >= spec.max_hops:
                return
            for target, rid, traversal in adjacency.get(current, []):
                if target in path_nodes:
                    continue
                # Other exposures/disease endpoints cannot be used as a mechanistic mediator.
                if target not in targets and nodes.loc[target, "entity_type"] in {"disease", "phenotype"}:
                    continue
                walk(target, path_nodes + [target], path_edges + [(current, target, rid, traversal)])
                if scope_truncated:
                    return
        for start in sorted(set(starts)):
            walk(start, [start], [])
            if scope_truncated:
                break
        scope_bindings = eligible.loc[eligible.analysis_id.eq(aid)]
        for path_nodes, path_edges in found:
            cid = stable_id("CHAIN", [aid, path_nodes, path_edges])
            selected = list(path_edges)
            attachments = []
            anchors = scope_bindings.loc[scope_bindings.node_id.isin(path_nodes)].copy()
            # A measured metabolite or enriched pathway can support an internal process by one explicit membership/association edge.
            internal = set(path_nodes[1:-1])
            for bound in scope_bindings.loc[scope_bindings.role.isin(["metabolite", "pathway"]) & ~scope_bindings.node_id.isin(path_nodes)].to_dict("records"):
                possible = [r for r in positive if r["predicate"] in REVERSIBLE and
                    ((r["subject_id"] == bound["node_id"] and r["object_id"] in internal) or (r["object_id"] == bound["node_id"] and r["subject_id"] in internal))]
                if possible:
                    # Deterministic single-hop attachment; additional alternatives are separate candidate paths.
                    row = sorted(possible, key=lambda r: r["relation_id"])[0]
                    attachments.append((row["subject_id"], row["object_id"], row["relation_id"], "forward"))
                    anchors = pd.concat([anchors, pd.DataFrame([bound])], ignore_index=True)
            selected += attachments
            selected = list(dict.fromkeys(selected))
            rids = [edge[2] for edge in selected]
            ev = evidence.loc[evidence.relation_id.isin(rids)]
            references = sorted({ref for text in ev.reference_ids for ref in json.loads(text) if ref.startswith("PMID:")})
            # CTD and abstract records citing the same PMID are one source group.
            groups = set(references)
            for row in ev.to_dict("records"):
                if not json.loads(row["reference_ids"]):
                    groups.add(row["source_id"])
            local_conflicts = []
            for from_id, to_id, rid, traversal in selected:
                row = by_relation[rid]
                erole = "path" if (from_id, to_id, rid, traversal) in path_edges else "anchor_attachment"
                edge_evidence = sorted(evidence.loc[evidence.relation_id.eq(rid), "evidence_id"])
                edges.append([cid, aid, rid, erole, from_id, to_id, traversal, row["predicate"], row["assertion"], row["origin"], applicability.loc[rid, "context_status"], json.dumps(edge_evidence)])
                observed = anchors.loc[anchors.node_id.eq(row["object_id"])]
                if row["target_direction"] in {"up", "down"}:
                    for bound in observed.to_dict("records"):
                        if bound["observed_direction"] in {"up", "down"} and bound["observed_direction"] != row["target_direction"]:
                            local_conflicts.append([cid, aid, rid, bound["binding_id"], "observed_direction_conflict", "文献关系对象方向与本分析变化方向相反；不自动推导整条链的因果方向。"])
                for other in usable:
                    if other["subject_id"] == row["subject_id"] and other["object_id"] == row["object_id"] and other["relation_id"] != rid:
                        reason = "negative_or_null_evidence" if other["assertion"] in {"negated", "no_effect"} else "literature_direction_conflict" if {row["target_direction"], other["target_direction"]} == {"up", "down"} else ""
                        if reason:
                            local_conflicts.append([cid, aid, other["relation_id"], "", reason, "保留相同实体对的相反/无效应证据，需检查实验条件与研究设计。"])
            local_conflicts = [list(row) for row in dict.fromkeys(tuple(row) for row in local_conflicts)]
            conflicts += local_conflicts
            for row in anchors.to_dict("records"):
                support.append([cid, aid, row["binding_id"], row["evidence_id"], row["node_id"], row["role"], row["observed_direction"], "path" if row["node_id"] in path_nodes else "one_hop_attachment", row["observation_level"]])
            data_anchors = anchors.loc[anchors.role.isin(["metabolite", "pathway"])]
            anchor_count = data_anchors.node_id.nunique()
            measured_exposure = bool(((anchors.role == "exposure") & (anchors.observation_level == "reported_measurement") & (anchors.node_id == path_nodes[0])).any())
            measured_phenotype = bool(((anchors.role == "phenotype") & (anchors.observation_level == "reported_measurement") & (anchors.node_id == path_nodes[-1])).any())
            inferred = sum(by_relation[rid]["origin"] == "ctd_inferred" for rid in rids)
            status = "conflicted_candidate" if local_conflicts else "candidate_with_data_support" if len(data_anchors) else "literature_only"
            limitation = [("exposure_measurement_missing", path_nodes[0], "候选暴露信号或检索目标不等于已确认暴露剂量。", "用靶向定量及暴露史核对暴露，并记录单位、时间和质控。") if not measured_exposure else None,
                ("phenotype_measurement_missing", path_nodes[-1], "文献疾病终点不等于样本具有疾病表型。", "结合临床/组织学或功能表型测量验证疾病终点。") if not measured_phenotype else None,
                ("no_metabolomics_anchor", "", "当前路径没有合格差异代谢物/富集通路支持。", "核对身份映射及质量限制；在独立数据中检验相关代谢变化。") if not len(data_anchors) else None,
                ("mediator_validation_needed", "|".join(path_nodes[1:-1]), "连接文献关系不等于本研究已测量中介活性或证明因果。", "测量候选基因/蛋白/过程活性，并考虑干预、救援和时间顺序实验。"),
                ("knowledge_review_needed", "", "抽取关系尚待人工审核；引用与结构校验不能替代语义核验。", "逐条核对原文片段、CTD 原始记录、研究设计、物种、组织、剂量及时间。")]
            if len(path_edges) == 1:
                limitation.append(("mediator_relation_missing", "", "当前只有暴露与疾病的直接关联，未给出分子中介连接。", "补充基因、过程或通路层面的原始研究证据及中介实验。"))
            for entry in limitation:
                if entry:
                    reason, target, detail, suggestion = entry
                    gaps.append([cid, aid, target, "", reason, detail])
                    plans.append([cid, aid, "high" if "measurement" in reason or local_conflicts else "normal", target, reason, suggestion])
            for rid in rids:
                context = applicability.loc[rid]
                if context.context_status != "matched":
                    gaps.append([cid, aid, "", rid, "context_applicability_limited", context.reasons])
                if by_relation[rid]["assertion"] == "speculative":
                    gaps.append([cid, aid, "", rid, "speculative_relation", "原文为推测性关系，不能视作实验验证。"])
                if by_relation[rid]["origin"] == "ctd_inferred":
                    gaps.append([cid, aid, "", rid, "ctd_inferred_relation", "CTD 计算推断关联不能视为直接疾病或因果证据。"])
            names = " → ".join(nodes.loc[node, "entity_name"] for node in path_nodes)
            interpretation = f"候选路径：{names}。{anchor_count} 项不同知识实体的代谢组数据关联支持；关系连接仅用于提出待验证假说，不构成暴露致病或中介因果证明。"
            candidates.append([cid, aid, path_nodes[0], path_nodes[-1], json.dumps(path_nodes), json.dumps(rids), status, anchor_count, measured_exposure, measured_phenotype,
                len(references), json.dumps(references), json.dumps(sorted(groups)), inferred, len(local_conflicts), len(path_edges), 0, "needs_review", interpretation])
        if not found:
            gaps.append(["", aid, "", "", "no_connected_path", "在指定实体、适用条件与跳数范围内没有连通路径；未补造缺失关系。"])
    frame = pd.DataFrame(candidates, columns=CANDIDATE_COLUMNS)
    if len(frame):
        frame = frame.sort_values(["analysis_id", "conflict_count", "data_anchor_count", "inferred_edges", "hops", "chain_id"], ascending=[True, True, False, True, True, True])
        frame = frame.groupby("analysis_id", sort=False).head(spec.max_chains).copy()
        frame["rank"] = frame.groupby("analysis_id").cumcount() + 1
    keep = set(frame.chain_id)
    def selected_table(rows: list, columns: list[str], retain_global: bool = False) -> pd.DataFrame:
        converted = [row if isinstance(row, dict) else dict(zip(columns, row)) for row in rows]
        return pd.DataFrame([row for row in converted if row["chain_id"] in keep or (retain_global and not row["chain_id"])], columns=columns).drop_duplicates()
    results = {"chain_candidates": frame, "chain_edges": selected_table(edges, EDGE_COLUMNS), "chain_support": selected_table(support, SUPPORT_COLUMNS),
        "chain_conflicts": selected_table(conflicts, CONFLICT_COLUMNS), "evidence_gaps": selected_table(gaps, GAP_COLUMNS, True), "validation_plan": selected_table(plans, VALIDATION_COLUMNS)}
    return results, {"candidate_chains": len(frame), "data_supported_chains": int(frame.data_anchor_count.gt(0).sum()), "literature_only_chains": int(frame.status.eq("literature_only").sum()),
        "conflicted_chains": int(frame.conflict_count.gt(0).sum()), "search_truncated": truncated, "search_steps": search_steps,
        "ranking": "per-analysis: conflicts ascending, data anchors descending, inferred edges ascending, hops ascending, stable ID; not a probability"}
