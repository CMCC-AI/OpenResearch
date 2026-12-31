"""基于已审核本地关系生成机制候选、冲突和引用。"""
from __future__ import annotations

import hashlib
import json
from typing import Any, Literal

import pandas as pd
from pydantic import Field

from analysis.reporting import ReportInput, records, require_columns
from i18n import t as _t


IDENTITY_COLUMNS = ["analysis_id", "entity_id", "identity_id", "identity_label", "review_status",
                    "annotation_basis", "reviewer", "reviewed_at", "evidence"]
KNOWLEDGE_COLUMNS = ["knowledge_id", "analysis_id", "mechanism_id", "process_id", "process_label",
                     "entity_type", "entity_id", "identity_id", "relation_label", "expected_direction", "stance",
                     "organism", "sample_type", "source_id", "source_group_id", "source_locator", "evidence_text",
                     "review_status", "reviewer", "reviewed_at"]
GAP_COLUMNS = ["analysis_id", "mechanism_id", "candidate_id", "entity_id", "knowledge_id", "reason", "detail"]
LINK_COLUMNS = ["claim_id", "evidence_id", "kind", "analysis_id", "entity_id", "source_id", "role"]
VALIDATION_COLUMNS = ["claim_id", "analysis_id", "prediction", "suggestion", "status"]
SUPPORTED_ANNOTATIONS = {"library_msms_supported", "standard_support_reported_by_reviewer"}
NAMESPACE_PATTERNS = {"KEGG": r"KEGG:C\d{5}", "HMDB": r"HMDB:HMDB\d+",
                      "InChIKey": r"InChIKey:[A-Z]{14}-[A-Z]{10}-[A-Z]"}


class MechanismInput(ReportInput):
    knowledge_csv: str = Field(min_length=1)
    identity_csv: str | None = None
    compound_namespace: Literal["KEGG", "HMDB", "InChIKey"] = "KEGG"

    def analysis_input(self) -> ReportInput:
        if self.mechanism_dir is not None or self.evidence_chain_dir is not None:
            raise ValueError(_t("机制输入不能引用另一个 mechanism_dir。", "Mechanism input cannot reference another mechanism_dir."))
        return ReportInput(study=self.study, analyses=self.analyses, summary_dir=self.summary_dir)


def stable_id(prefix: str, *values: str) -> str:
    return prefix + hashlib.sha256(json.dumps(values, ensure_ascii=False).encode()).hexdigest()[:20]


def clean_table(table: pd.DataFrame, columns: list[str], label: str, *, allow_blank: set[str] | None = None) -> pd.DataFrame:
    require_columns(table, columns, label)
    unknown = set(table) - set(columns)
    if unknown:
        raise ValueError(_t(f"{label} 含未知字段：{sorted(unknown)}", f"{label} contains unknown columns: {sorted(unknown)}"))
    result = table[columns].fillna("").astype("string").apply(lambda col: col.str.strip())
    for col in set(columns) - (allow_blank or set()):
        if result[col].eq("").any():
            raise ValueError(_t(f"{label} {col} 不得为空。", f"{label} column {col} cannot be empty."))
    if not result.empty:
        reviewed_mask = result.reviewed_at.ne("") if "review_status" not in result else result.review_status.eq("approved")
        if reviewed_mask.any() and pd.to_datetime(result.loc[reviewed_mask, "reviewed_at"], errors="coerce", utc=True).isna().any():
            raise ValueError(_t(f"{label} reviewed_at 日期无效。", f"{label} has an invalid reviewed_at date."))
    return result


def validate_inputs(identities: pd.DataFrame, knowledge: pd.DataFrame, spec: MechanismInput,
                    evidence: pd.DataFrame) -> tuple[pd.DataFrame, pd.DataFrame]:
    identities = clean_table(identities, IDENTITY_COLUMNS, _t("身份表", "identity table"), allow_blank={"identity_id", "identity_label"})
    knowledge = clean_table(knowledge, KNOWLEDGE_COLUMNS, _t("机制知识表", "mechanism knowledge table"), allow_blank={"reviewer", "reviewed_at"})
    feature_keys = set(zip(evidence.loc[evidence.kind.eq("feature"), "analysis_id"], evidence.loc[evidence.kind.eq("feature"), "entity_id"]))
    if identities.duplicated(["analysis_id", "entity_id"]).any():
        raise ValueError(_t("同一分析/特征只能有一项身份审核；歧义请标记 ambiguous。", "Each analysis/feature may have only one identity review; mark ambiguities as ambiguous."))
    if not identities.review_status.isin(["approved", "ambiguous", "rejected"]).all():
        raise ValueError(_t("身份审核状态必须为 approved/ambiguous/rejected。", "Identity review_status must be approved, ambiguous, or rejected."))
    if any(key not in feature_keys for key in zip(identities.analysis_id, identities.entity_id)):
        raise ValueError(_t("身份表引用了不存在的分析/特征。", "Identity table references a nonexistent analysis or feature."))
    approved = identities.review_status.eq("approved")
    if (not identities.loc[approved, "identity_id"].str.fullmatch(NAMESPACE_PATTERNS[spec.compound_namespace]).all()
            or identities.loc[approved, "identity_label"].eq("").any()):
        raise ValueError(_t("批准的身份必须有名称及当前命名空间的规范 ID。", "Approved identities must include a name and a canonical ID in the selected namespace."))
    if not identities.annotation_basis.isin(SUPPORTED_ANNOTATIONS | {"unresolved"}).all():
        raise ValueError(_t("身份表 annotation_basis 无效。", "Invalid annotation_basis in identity table."))
    if not knowledge.knowledge_id.str.fullmatch(r"K[A-Za-z0-9_-]+").all() or knowledge.knowledge_id.duplicated().any():
        raise ValueError(_t("knowledge_id 必须以 K 开头且唯一。", "knowledge_id must start with K and be unique."))
    if not knowledge.review_status.isin(["approved", "excluded", "rejected"]).all():
        raise ValueError(_t("机制知识必须由实际审核人完成审核（不能含 pending/needs_review）。", "Mechanism knowledge must be reviewed by a human (pending/needs_review is not allowed)."))
    knowledge = knowledge.loc[knowledge.review_status.eq("approved")].copy().reset_index(drop=True)
    if not knowledge.empty and (
        knowledge.reviewer.eq("").any()
        or knowledge.reviewed_at.eq("").any()
        or pd.to_datetime(knowledge.reviewed_at, errors="coerce", utc=True).isna().any()
    ):
        raise ValueError(_t("已批准的机制知识必须填写 reviewer 和有效的 reviewed_at。", "Approved mechanism knowledge must include reviewer and a valid reviewed_at timestamp."))
    if not knowledge.entity_type.isin(["feature", "pathway"]).all():
        raise ValueError(_t("机制知识 entity_type 只支持 feature/pathway。", "Mechanism knowledge entity_type only supports feature or pathway."))
    if not knowledge.expected_direction.isin(["up", "down", "any", "not_applicable"]).all():
        raise ValueError(_t("expected_direction 无效。", "Invalid expected_direction."))
    if not knowledge.stance.isin(["supports", "contradicts", "uncertain"]).all():
        raise ValueError(_t("stance 必须为 supports/contradicts/uncertain。", "stance must be supports, contradicts, or uncertain."))
    if not knowledge.organism.eq(spec.study.organism).all() or not knowledge.sample_type.eq(spec.study.sample_type).all():
        raise ValueError(_t("机制知识物种/样本类型与本研究不一致。", "Mechanism knowledge organism or sample_type does not match this study."))
    keys = set(zip(evidence.analysis_id, evidence.kind, evidence.entity_id))
    if any(key not in keys for key in zip(knowledge.analysis_id, knowledge.entity_type, knowledge.entity_id)):
        raise ValueError(_t("机制知识引用了不存在的分析/实体。", "Mechanism knowledge references a nonexistent analysis or entity."))
    feature_rows = knowledge.entity_type.eq("feature")
    if not knowledge.loc[feature_rows, "identity_id"].str.fullmatch(NAMESPACE_PATTERNS[spec.compound_namespace]).all():
        raise ValueError(_t("特征知识必须使用同一化合物命名空间。", "Feature knowledge must use the same compound namespace."))
    # 同一论文的 DOI 大小写/URL 写法不能制造多个独立来源。
    knowledge["source_id"] = knowledge.source_id.str.replace(r"(?i)^https?://(?:dx\.)?doi\.org/", "doi:", regex=True).str.lower()
    knowledge["source_id"] = knowledge.source_id.str.replace(r"^10\.", "doi:10.", regex=True)
    if knowledge.groupby("source_id").source_group_id.nunique().gt(1).any():
        raise ValueError(_t("同一来源不能被分配到多个独立来源组。", "A single source cannot be assigned to multiple independent source groups."))
    signature = ["analysis_id", "mechanism_id", "entity_type", "entity_id", "source_id", "source_locator", "evidence_text", "stance", "expected_direction"]
    if knowledge.duplicated(signature).any():
        raise ValueError(_t("重复知识关系不能用不同 ID 重复计数。", "Duplicate knowledge relations cannot be counted twice under different IDs."))
    if (knowledge.groupby(["analysis_id", "mechanism_id"]).process_id.nunique().gt(1).any()
            or knowledge.groupby("process_id").process_label.nunique().gt(1).any()):
        raise ValueError(_t("mechanism_id/process_id 对应的生物过程不一致。", "Biological process labels are inconsistent across mechanism_id/process_id."))
    return identities, knowledge


def compile_mechanisms(spec: MechanismInput, data: dict, evidence: pd.DataFrame,
                       raw_tables: dict[str, pd.DataFrame], identities: pd.DataFrame, knowledge: pd.DataFrame,
                       *, allow_exploratory: bool = False, max_hypotheses: int = 10) -> tuple[list[dict], dict[str, pd.DataFrame]]:
    identities, knowledge = validate_inputs(identities, knowledge, spec, evidence)
    if evidence.empty:
        raise ValueError(_t("机制推理至少需要一条完整分析数据证据。", "Mechanism inference requires at least one complete analysis evidence row."))
    contexts = {item["analysis_id"]: item for item in data["analyses"]}
    identity_index = identities.set_index(["analysis_id", "entity_id"])
    raw_indexes = {aid: frame.set_index("feature_id") for aid, frame in raw_tables.items()}
    audits = []
    # 数值证据直接使用 pandas 标量，不经过用于 JSON 展示的精度格式化。
    for row in evidence.to_dict(orient="records"):
        aid, entity, kind = row["analysis_id"], row["entity_id"], row["kind"]
        context = contexts[aid]
        hard, soft = [], []
        identity_id, label, identity_ready = "", row["name"], False
        if kind == "pathway":
            identity_id = f"PATHWAY:{spec.study.organism}:{entity}"
            identity_ready = True
            pathway = next(item for item in data["pathways"] if item["analysis_id"] == aid)
            if pathway["config"].get("allow_tentative_annotations") or not pathway["config"].get("require_qc_enabled", True):
                soft.append("exploratory_pathway")
        else:
            raw = raw_indexes[aid].loc[entity]
            key = (aid, entity)
            if key not in identity_index.index:
                hard.append("identity_not_reviewed")
            else:
                binding = identity_index.loc[key]
                identity_id, label = str(binding.identity_id), str(binding.identity_label)
                if binding.review_status != "approved":
                    hard.append("identity_" + str(binding.review_status))
                else:
                    identity_ready = True
                    basis = str(binding.annotation_basis)
                    msms = str(raw.get("MS/MS matched", "")).lower() in {"true", "1"}
                    if basis == "library_msms_supported" and not (msms or row["annotation_basis"] == basis):
                        hard.append("annotation_support_unavailable")
                    elif basis not in SUPPORTED_ANNOTATIONS:
                        hard.append("annotation_unresolved")
            qc_complete = context["input_provenance"].get("qc_quality_status") == "complete"
            if str(raw.get("qc_filter_status", "enabled")) != "enabled":
                qc_complete = False
            if not qc_complete:
                soft.append("qc_not_complete")
            selected_groups = context["comparison_definition"].get("groups") or [context["comparison_definition"].get("reference_group"), context["comparison_definition"].get("target_group")]
            rate_source = raw.reindex(["detection_rate__" + group for group in selected_groups])
            rates = pd.to_numeric(rate_source, errors="coerce")
            if (rate_source.notna() & rates.isna()).any() or not rates.dropna().between(0, 1).all():
                hard.append("invalid_detection_rate")
            elif rates.isna().any():
                soft.append("detection_not_recorded")
            elif rates.lt(.8).any():
                soft.append("low_detection")
            flags = str(row.get("quality_flags", "")) + ";" + str(raw.get("review_reason", ""))
            if any(token in flags for token in ("group_all_missing", "direction_conflict")):
                hard.append("quantification_conflict")
        if not row["significant"]:
            hard.append("non_significant_context")
        direction = "not_applicable" if kind == "pathway" or context["design"] == "repeated_measures" else ("up" if (row["log2fc"] or 0) > 0 else "down" if (row["log2fc"] or 0) < 0 else "unchanged")
        audits.append({**row, "identity_id": identity_id, "identity_label": label, "identity_ready": identity_ready,
                       "observed_direction": direction, "hard_reasons": ";".join(hard), "quality_reasons": ";".join(soft),
                       "exploratory": bool(soft), "anchor_eligible": not hard and (not soft or allow_exploratory)})
    audit = pd.DataFrame(audits)
    for _, group in audit.loc[audit.kind.eq("feature") & audit.significant & audit.identity_ready].groupby(["analysis_id", "identity_id"]):
        if {"up", "down"}.issubset(set(group.observed_direction)):
            audit.loc[group.index, "anchor_eligible"] = False
            audit.loc[group.index, "hard_reasons"] += ";same_identity_direction_conflict"
    relations = knowledge.merge(audit.rename(columns={"identity_id": "data_identity_id", "kind": "entity_type"}),
                                on=["analysis_id", "entity_type", "entity_id"], how="left", validate="many_to_one")
    if (relations.identity_ready & relations.identity_id.ne(relations.data_identity_id)).any():
        raise ValueError(_t("知识化合物/通路身份与当前审核身份不一致。", "Knowledge compound/pathway identity does not match the reviewed identity."))
    roles, reasons = [], []
    for row in records(relations):
        reason = ";".join(filter(None, [row["hard_reasons"], row["quality_reasons"]]))
        role = "uncertain"
        if row["identity_ready"]:
            if row["stance"] == "contradicts":
                role = "contradiction"
                reason += ";external_contradiction"
            elif row["stance"] == "supports":
                expected, observed = row["expected_direction"], row["observed_direction"]
                if expected in {"up", "down"} and observed == "not_applicable":
                    reason += ";direction_not_defined"
                elif expected in {"up", "down"} and observed in {"up", "down"} and expected != observed and row["anchor_eligible"]:
                    role, reason = "contradiction", reason + ";data_direction_conflict"
                elif row["anchor_eligible"]:
                    role = "support"
            else:
                reason += ";external_uncertainty"
        roles.append(role)
        reasons.append(reason.strip(";"))
    relations["role"], relations["reason"] = roles, reasons
    relations["candidate_id"] = [stable_id("C", aid, mid) for aid, mid in zip(relations.analysis_id, relations.mechanism_id)]
    candidates, gaps = [], []
    def gap(aid: str, mid: str, cid: str, entity: str, kid: str, reason: str, detail: str) -> None:
        gaps.append(dict(zip(GAP_COLUMNS, [aid, mid, cid, entity, kid, reason, detail])))
    for row in records(relations):
        if row["role"] != "support" or row["reason"]:
            gap(row["analysis_id"], row["mechanism_id"], row["candidate_id"], row["entity_id"], row["knowledge_id"],
                row["reason"] or "uncertain_relation", _t("此关系的局限或冲突必须随假说保留。", "Limitations or conflicts for this relation must be retained with the hypothesis."))
    for row in records(audit.loc[audit.significant & ~audit.evidence_id.isin(relations.evidence_id)]):
        gap(row["analysis_id"], "", "", row["entity_id"], "", "no_reviewed_knowledge", _t("未提供该显著实体的审核知识；本轮未进行在线检索。", "No reviewed knowledge was provided for this significant entity; online retrieval was not run."))
    for (aid, mid), group in relations.groupby(["analysis_id", "mechanism_id"], sort=True):
        support = group.loc[group.role.eq("support")]
        conflicts = group.loc[group.role.eq("contradiction")]
        first = group.iloc[0]
        candidates.append({"candidate_id": first.candidate_id, "analysis_id": aid, "mechanism_id": mid,
            "process_id": first.process_id, "process_label": first.process_label,
            "supporting_identities": int(support.identity_id.nunique()), "declared_support_source_groups": int(support.source_group_id.nunique()),
            "contradicting_source_groups": int(conflicts.source_group_id.nunique()), "uncertain_relations": int(group.role.eq("uncertain").sum()),
            "exploratory": bool(support.exploratory.any()), "eligible": not support.empty})
        if support.empty:
            gap(aid, mid, first.candidate_id, "", "", "no_eligible_support", _t("没有合格的显著数据支持锚点，不生成该候选假说。", "No eligible significant data anchors support this candidate hypothesis."))
    columns = ["candidate_id", "analysis_id", "mechanism_id", "process_id", "process_label", "supporting_identities",
               "declared_support_source_groups", "contradicting_source_groups", "uncertain_relations", "exploratory", "eligible"]
    candidates_table = pd.DataFrame(candidates, columns=columns).sort_values(
        ["eligible", "exploratory", "contradicting_source_groups", "supporting_identities", "declared_support_source_groups", "candidate_id"],
        ascending=[False, True, True, False, False, True], kind="stable").reset_index(drop=True)
    candidates_table["priority_rank"] = range(1, len(candidates_table) + 1)
    candidates_table["selected"] = candidates_table.eligible & candidates_table.priority_rank.le(max_hypotheses)
    for row in records(candidates_table.loc[candidates_table.eligible & ~candidates_table.selected]):
        gap(row["analysis_id"], row["mechanism_id"], row["candidate_id"], "", "", "hypothesis_limit", _t("超过本轮假说数量上限；候选与关系仍完整保留。", "Exceeded the hypothesis limit for this run; candidates and relations are preserved."))
    hypotheses = []
    for row in records(candidates_table.loc[candidates_table.selected]):
        group = relations.loc[relations.candidate_id.eq(row["candidate_id"])]
        context = contexts[row["analysis_id"]]
        groups = {role: group.loc[group.role.eq(role)] for role in ("support", "contradiction", "uncertain")}
        ids = lambda frame: sorted(set(frame.evidence_id) | set(frame.knowledge_id))
        limitations = [
            _t("本结果仅为局部关联假说，不建立暴露或疾病因果链。", "This result is a local association hypothesis only and does not establish an exposure or disease causal chain."),
            _t("来源组由审核人声明，其独立性未由软件核实。", "Source groups are declared by the reviewer; their independence is not verified by software."),
            _t("相同身份的多个特征不是独立化合物证据；信号丰度不等于代谢通量或过程活性。", "Multiple features of the same identity are not independent compound evidence; signal abundance does not equal metabolic flux or process activity."),
        ]
        if row["exploratory"]:
            limitations.append(_t("包含显式允许的探索性质量证据；需先解决 QC 或检出限制。", "Includes explicitly allowed exploratory-quality evidence; QC or detection limitations should be resolved first."))
        if not groups["contradiction"].empty:
            limitations.append(_t("存在方向冲突或外部反对证据，不能仅呈现支持结果。", "Conflicting directionality or contradicting external evidence exists and must not be omitted."))
        if context["design"] == "repeated_measures":
            limitations.append(_t("整体时间效应不定义两组方向。", "Overall time tests do not define two-group directionality."))
        hypotheses.append({"claim_id": stable_id("H", row["candidate_id"]), "candidate_id": row["candidate_id"],
            "analysis_id": row["analysis_id"], "mechanism_id": row["mechanism_id"], "process_id": row["process_id"],
            "process_label": row["process_label"], "claim_type": "hypothesis", "review_status": "needs_review",
            "title": _t(f"{row['process_label']}相关变化假说", f"Hypothesis on {row['process_label']}-related changes"),
            "interpretation": _t(
                f"在本次 {context['comparison']} 分析中，合格显著实体与审核知识的关联提示可能涉及{row['process_label']}。该解释需结合冲突与缺口验证。",
                f"In the {context['comparison']} analysis, associations between eligible significant entities and reviewed knowledge suggest possible involvement of {row['process_label']}. This interpretation requires verification alongside conflicts and gaps.",
            ),
            "evidence_ids": ids(group), "supporting_evidence_ids": ids(groups["support"]),
            "contradicting_evidence_ids": ids(groups["contradiction"]), "uncertain_evidence_ids": ids(groups["uncertain"]),
            "limitations": limitations,
            "alternative_explanations": [
                _t("注释、补峰、插补或积分问题可能影响信号。", "Annotation, gap-filling, imputation, or integration artifacts may affect signals."),
                _t("共同混杂因素或其他生物过程也可能解释观察。", "Shared confounders or alternative biological processes may also explain the observation."),
            ],
            "evidence_gaps": sorted(set(group.reason) - {""}) + [_t("尚缺独立过程测量及干预验证。", "Independent process measurements and interventional validation are still lacking.")],
            "validation_prediction": _t(
                f"若该解释成立，独立样本中的已核实实体变化应与{row['process_label']}的独立测量相容；具体指标和方向需预先定义。",
                f"If this interpretation holds, verified entity changes in independent samples should align with independent measurements of {row['process_label']}; specific markers and directions must be prespecified.",
            ),
            "validation_suggestions": [
                _t("先核实候选身份、EIC、检出和插补证据。", "Verify candidate identity, EICs, detection rates, and imputation evidence first."),
                _t(
                    f"预先选定{row['process_label']}的独立指标，结合时间设计或干预区分替代解释。",
                    f"Prespecify independent markers of {row['process_label']} and use longitudinal or interventional designs to distinguish alternative explanations.",
                ),
            ],
            "evidence_dimensions": {key: row[key] for key in ("supporting_identities", "declared_support_source_groups", "contradicting_source_groups", "uncertain_relations", "exploratory")}})
    tables = {"data_evidence": audit, "identity_audit": audit[["evidence_id", "analysis_id", "kind", "entity_id", "identity_id", "identity_label", "identity_ready", "anchor_eligible", "hard_reasons", "quality_reasons", "observed_direction"]],
              "knowledge_evidence": knowledge, "mechanism_relations": relations, "mechanism_candidates": candidates_table,
              "evidence_gaps": pd.DataFrame(gaps, columns=GAP_COLUMNS).drop_duplicates()}
    return hypotheses, tables


def hypothesis_tables(hypotheses: list[dict], relations: pd.DataFrame) -> tuple[pd.DataFrame, pd.DataFrame]:
    links, validation = [], []
    for claim in hypotheses:
        for row in records(relations.loc[relations.candidate_id.eq(claim["candidate_id"])]):
            for eid, kind in ((row["evidence_id"], row["entity_type"]), (row["knowledge_id"], "knowledge")):
                links.append({"claim_id": claim["claim_id"], "evidence_id": eid, "kind": kind, "analysis_id": row["analysis_id"],
                              "entity_id": row["entity_id"], "source_id": row["source_id"] if kind == "knowledge" else "", "role": row["role"]})
        for suggestion in claim["validation_suggestions"]:
            validation.append({"claim_id": claim["claim_id"], "analysis_id": claim["analysis_id"], "prediction": claim["validation_prediction"],
                               "suggestion": suggestion, "status": "proposed_not_performed"})
    return pd.DataFrame(links, columns=LINK_COLUMNS).drop_duplicates(), pd.DataFrame(validation, columns=VALIDATION_COLUMNS)
