"""将已审核身份与源统计结果绑定，不推测身份。"""
from __future__ import annotations

import json
from typing import Any

import pandas as pd

from analysis.knowledge_retrieval import InputModel, stable_id
from analysis.reporting import ReportInput
from analysis.mechanism import SUPPORTED_ANNOTATIONS
from i18n import t as _t
from tools.evidence_io import require_columns


BINDING_COLUMNS = ["binding_id", "analysis_id", "evidence_id", "kind", "entity_id", "node_id", "identity_id", "identity_label", "role",
    "observed_direction", "significant", "p_value", "fdr", "log2fc", "eligible", "hard_reasons", "quality_reasons",
    "observation_level", "source_file", "source_sha256"]
APPLICATION_COLUMNS = ["analysis_id", "relation_id", "applicable", "context_status", "reasons"]
GAP_COLUMNS = ["analysis_id", "entity_id", "relation_id", "reason", "detail"]
IDENTITY_COLUMNS = ["analysis_id", "entity_id", "identity_id", "identity_label", "review_status", "annotation_basis", "reviewer", "reviewed_at", "evidence"]


class BindingInput(InputModel):
    extraction_dir: str
    analysis_input: ReportInput
    identity_csv: str
    observations_csv: str | None = None
    study_taxon_id: str = ""
    organism_terms: list[str] = []
    allow_exploratory: bool = False
    allow_context_transfer: bool = False
    allow_legacy: bool = False


def bind_experiment(spec: BindingInput, data: dict, tables: dict[str, pd.DataFrame], entities: pd.DataFrame,
                    relations: pd.DataFrame, evidence: pd.DataFrame, identities: pd.DataFrame,
                    raw_tables: dict[str, pd.DataFrame]) -> tuple[pd.DataFrame, pd.DataFrame, pd.DataFrame]:
    require_columns(identities, IDENTITY_COLUMNS, _t("身份映射", "identity mapping"))
    identities = identities.copy()
    if "kind" not in identities:
        identities["kind"] = "feature"
    if identities.duplicated(["analysis_id", "kind", "entity_id"]).any():
        raise ValueError("同一分析/类型/特征只能有一项身份映射。")
    if not identities.review_status.isin(["approved", "ambiguous", "rejected"]).all():
        raise ValueError("身份状态只支持 approved/ambiguous/rejected。")
    known = set(zip(tables["evidence"].analysis_id, tables["evidence"].kind, tables["evidence"].entity_id))
    if any(key not in known for key in zip(identities.analysis_id, identities.kind, identities.entity_id)):
        raise ValueError("身份映射引用不存在的分析/特征/通路。")
    approved = identities.review_status.eq("approved")
    for column in ["identity_id", "identity_label", "reviewer", "reviewed_at", "evidence"]:
        if identities.loc[approved, column].str.strip().eq("").any():
            raise ValueError("批准身份需要实际身份、审核人、日期及证据。")
    if pd.to_datetime(identities.loc[approved, "reviewed_at"], utc=True, errors="coerce").isna().any():
        raise ValueError("身份审核日期无效。")
    index = identities.set_index(["analysis_id", "kind", "entity_id"])
    contexts = {item["analysis_id"]: item for item in data["analyses"]}
    nodes = entities.set_index("entity_id")
    rows = []
    for item in tables["evidence"].to_dict("records"):
        aid, kind, eid = item["analysis_id"], item["kind"], item["entity_id"]
        context = contexts[aid]
        hard, soft = [], []
        node, identity, label = "", "", str(item["name"])
        role = "pathway" if kind == "pathway" else "metabolite"
        key = (aid, kind, eid)
        if key in index.index:
            binding = index.loc[key]
            identity, label = str(binding.identity_id), str(binding.identity_label)
            node = str(binding.get("knowledge_entity_id", "")) or identity
            role = str(binding.get("role", "")) or role
            if binding.review_status != "approved":
                hard.append("identity_" + str(binding.review_status))
            if kind == "feature" and binding.annotation_basis not in SUPPORTED_ANNOTATIONS:
                hard.append("annotation_unresolved")
        elif kind == "pathway":
            identity = node = f"PATHWAY:{spec.analysis_input.study.organism}:{eid}"
        else:
            hard.append("identity_not_reviewed")
        if role not in ({"metabolite", "exposure"} if kind == "feature" else {"pathway"}):
            raise ValueError("feature role 只支持 metabolite/exposure，pathway 只能为 pathway。")
        if node not in nodes.index:
            hard.append("knowledge_identity_not_found")
        elif nodes.loc[node, "entity_type"] != ("compound" if kind == "feature" else "pathway"):
            hard.append("identity_type_mismatch")
        elif node.startswith("TEXT:") or nodes.loc[node, "identity_status"] == "ambiguous":
            hard.append("knowledge_identity_unresolved")
        if not bool(item["significant"]):
            hard.append("non_significant_context")
        direction = "not_applicable"
        if kind == "feature":
            raw = raw_tables[aid].set_index("feature_id").loc[eid]
            if key in index.index and index.loc[key].annotation_basis == "library_msms_supported":
                if str(raw.get("MS/MS matched", "")).lower() not in {"true", "1"} and str(item.get("annotation_basis", "")) != "library_msms_supported":
                    hard.append("annotation_support_unavailable")
            if context["input_provenance"].get("qc_quality_status") != "complete" or str(raw.get("qc_filter_status", "enabled")) != "enabled":
                soft.append("qc_not_complete")
            groups = context["comparison_definition"].get("groups") or [context["comparison_definition"].get("reference_group"), context["comparison_definition"].get("target_group")]
            source_rates = raw.reindex(["detection_rate__" + group for group in groups])
            rates = pd.to_numeric(source_rates, errors="coerce")
            if (source_rates.notna() & rates.isna()).any() or not rates.dropna().between(0, 1).all():
                hard.append("invalid_detection_rate")
            elif rates.isna().any():
                soft.append("detection_not_recorded")
            elif rates.lt(.8).any():
                soft.append("low_detection")
            flags = str(item.get("quality_flags", "")) + ";" + str(raw.get("review_reason", ""))
            if any(token in flags for token in ("group_all_missing", "direction_conflict")):
                hard.append("quantification_conflict")
            if context["design"] != "repeated_measures":
                value = item["log2fc"]
                direction = "up" if pd.notna(value) and value > 0 else "down" if pd.notna(value) and value < 0 else "unchanged"
        rows.append(dict(zip(BINDING_COLUMNS, [stable_id("BIND", [aid, kind, eid]), aid, item["evidence_id"], kind, eid, node, identity, label, role,
            direction, bool(item["significant"]), item["p_value"], item["fdr"], item["log2fc"],
            not hard and (not soft or spec.allow_exploratory), ";".join(hard), ";".join(soft),
            "candidate_signal" if role == "exposure" else "feature_statistic" if kind == "feature" else "pathway_enrichment",
            item["source_file"], item["source_sha256"]])))
    frame = pd.DataFrame(rows, columns=BINDING_COLUMNS)
    for _, group in frame.loc[frame.kind.eq("feature") & frame.significant & frame.node_id.ne("")].groupby(["analysis_id", "node_id"]):
        if {"up", "down"}.issubset(set(group.observed_direction)):
            frame.loc[group.index, "eligible"] = False
            frame.loc[group.index, "hard_reasons"] += ";same_identity_direction_conflict"
    gaps = [{"analysis_id": row["analysis_id"], "entity_id": row["entity_id"], "relation_id": "", "reason": row["hard_reasons"] or row["quality_reasons"],
             "detail": "保留原始统计及身份/质量限制，不作为合格数据锚点。"} for row in frame.to_dict("records") if row["hard_reasons"] or row["quality_reasons"]]
    applicability = []
    for aid in contexts:
        for relation in relations.to_dict("records"):
            reasons, incompatible = [], False
            if relation["organism_id"] and spec.study_taxon_id:
                if relation["organism_id"] != spec.study_taxon_id:
                    incompatible = True
                    reasons.append("species_mismatch")
            elif relation["organism"] and spec.organism_terms:
                if relation["organism"].casefold() not in {t.casefold() for t in spec.organism_terms}:
                    incompatible = True
                    reasons.append("species_mismatch")
            else:
                reasons.append("species_context_unknown")
            if relation["tissue"]:
                if relation["tissue"].casefold() != spec.analysis_input.study.sample_type.casefold():
                    incompatible = True
                    reasons.append("tissue_mismatch")
            else:
                reasons.append("tissue_context_unknown")
            source = evidence.loc[evidence.relation_id.eq(relation["relation_id"])]
            if source.publication_flags.str.contains("RetractionIn|RetractionOf|Retracted Publication|Retraction of Publication", regex=True, case=False).any():
                incompatible = True
                reasons.append("publication_retraction_flag")
            applicable = not incompatible or (spec.allow_context_transfer and "publication_retraction_flag" not in reasons)
            applicability.append([aid, relation["relation_id"], applicable, "context_transfer" if incompatible else "context_limited" if reasons else "matched", ";".join(reasons)])
            if reasons:
                gaps.append({"analysis_id": aid, "entity_id": "", "relation_id": relation["relation_id"], "reason": ";".join(reasons),
                             "detail": "原研究条件与本研究的适用性需要人工核对，剂量/时长未自动匹配。"})
    return frame, pd.DataFrame(applicability, columns=APPLICATION_COLUMNS), pd.DataFrame(gaps, columns=GAP_COLUMNS)
