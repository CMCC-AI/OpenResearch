"""将 PubMed/CTD 抽取关系转换为待人工审核的机制知识草稿表（knowledge.csv）。

严格约束：所有生成行的 review_status 一律为 needs_review，reviewer 与 reviewed_at
均留空，绝不自动批准；研究者必须在工作台“科研审核”标签页核对原文证据并签字后，
才可进入 infer_metabolomics_mechanisms。
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

import pandas as pd

from analysis.mechanism import KNOWLEDGE_COLUMNS
from storage_paths import portable_path, resolve_input_path, resolve_output_path, safe_replace


def _stable_k_id(*parts: str) -> str:
    digest = hashlib.sha256(json.dumps(parts, ensure_ascii=False).encode("utf-8")).hexdigest()[:12]
    return f"K{digest}"


def _infer_expected_direction(predicate: str, target_direction: str) -> str:
    if target_direction in {"up", "down"}:
        return target_direction
    if predicate == "increases":
        return "up"
    if predicate == "decreases":
        return "down"
    return "any"


def _infer_stance(assertion: str) -> str:
    if assertion == "affirmed":
        return "supports"
    if assertion in {"negated", "no_effect"}:
        return "contradicts"
    return "uncertain"


def _slug_id(prefix: str, text: str) -> str:
    digest = hashlib.sha256(text.strip().casefold().encode("utf-8")).hexdigest()[:10]
    return f"{prefix}_{digest}"


def draft_mechanism_knowledge(
    extraction_dir: str | Path,
    analysis_id: str,
    organism: str,
    sample_type: str,
    output_dir: str | Path = "outputs/mechanism_review",
    *,
    identity_csv: str | Path | None = None,
    pathway_members_csv: str | Path | None = None,
    max_rows: int = 200,
) -> dict[str, Any]:
    """Generate a needs_review `knowledge.csv` from `knowledge_extraction` artifacts."""
    ext_dir = resolve_input_path(extraction_dir)
    relations_path = ext_dir / "relations.csv"
    evidence_path = ext_dir / "relation_evidence.csv"
    if not relations_path.is_file() or not evidence_path.is_file():
        raise FileNotFoundError(f"知识抽取目录缺少 relations.csv 或 relation_evidence.csv：{ext_dir}")

    relations = pd.read_csv(relations_path, dtype=str, keep_default_na=False, encoding="utf-8-sig")
    evidences = pd.read_csv(evidence_path, dtype=str, keep_default_na=False, encoding="utf-8-sig")
    ev_by_rel = evidences.drop_duplicates("relation_id").set_index("relation_id")

    identity_lookup: dict[str, tuple[str, str]] = {}
    if identity_csv is not None:
        id_df = pd.read_csv(resolve_input_path(identity_csv), dtype=str, keep_default_na=False, encoding="utf-8-sig")
        for row in id_df.to_dict("records"):
            label = str(row.get("identity_label", "")).strip().casefold()
            eid = str(row.get("entity_id", "")).strip()
            iid = str(row.get("identity_id", "")).strip()
            if label and eid and iid:
                identity_lookup[label] = (eid, iid)

    pathway_lookup: dict[str, str] = {}
    if pathway_members_csv is not None:
        pw_df = pd.read_csv(resolve_input_path(pathway_members_csv), dtype=str, keep_default_na=False, encoding="utf-8-sig")
        for row in pw_df.to_dict("records"):
            pname = str(row.get("pathway_name", "")).strip().casefold()
            pid = str(row.get("pathway_id", "")).strip()
            if pname and pid:
                pathway_lookup[pname] = pid

    draft_rows: list[dict[str, str]] = []
    seen_signatures: set[tuple[str, ...]] = set()
    for rel in relations.to_dict("records"):
        if len(draft_rows) >= max_rows:
            break
        rel_id = str(rel.get("relation_id", "")).strip()
        if rel_id not in ev_by_rel.index:
            continue
        ev = ev_by_rel.loc[rel_id]
        subj_name = str(rel.get("subject_name", "")).strip()
        obj_name = str(rel.get("object_name", "")).strip()
        obj_type = str(rel.get("object_type", "")).strip()
        subj_id = str(rel.get("subject_id", "")).strip()
        obj_id = str(rel.get("object_id", "")).strip()
        predicate = str(rel.get("predicate", "associated_with")).strip()
        assertion = str(rel.get("assertion", "speculative")).strip()
        target_dir = str(rel.get("target_direction", "unknown")).strip()
        source_id = str(ev.get("source_id", "")).strip() or f"REL:{rel_id}"
        source_locator = str(ev.get("source_locator", "")).strip() or "abstract"
        evidence_text = str(ev.get("evidence_text", "")).strip()
        if not evidence_text:
            continue

        entity_type = "pathway" if str(rel.get("subject_type", "")).strip() == "pathway" else "feature"
        mapped_entity_id, mapped_identity_id = identity_lookup.get(subj_name.casefold(), (subj_id, subj_id))
        if entity_type == "pathway":
            pid = pathway_lookup.get(subj_name.casefold(), subj_id)
            mapped_entity_id = pid
            mapped_identity_id = f"PATHWAY:{organism}:{pid}"

        process_label = obj_name or obj_type or "biological_process"
        process_id = obj_id if obj_id and not obj_id.startswith("TEXT:") else _slug_id("PROC", process_label)
        mechanism_id = _slug_id("MECH", f"{analysis_id}:{process_id}")
        expected_direction = _infer_expected_direction(predicate, target_dir)
        stance = _infer_stance(assertion)
        signature = (analysis_id, mechanism_id, entity_type, mapped_entity_id, source_id, source_locator, evidence_text, stance, expected_direction)
        if signature in seen_signatures:
            continue
        seen_signatures.add(signature)

        draft_rows.append({
            "knowledge_id": _stable_k_id(*signature),
            "analysis_id": analysis_id,
            "mechanism_id": mechanism_id,
            "process_id": process_id,
            "process_label": process_label,
            "entity_type": entity_type,
            "entity_id": mapped_entity_id,
            "identity_id": mapped_identity_id,
            "relation_label": predicate,
            "expected_direction": expected_direction,
            "stance": stance,
            "organism": organism,
            "sample_type": sample_type,
            "source_id": source_id,
            "source_group_id": _slug_id("SG", source_id.split(":")[0] + ":" + source_id),
            "source_locator": source_locator,
            "evidence_text": evidence_text,
            "review_status": "needs_review",
            "reviewer": "",
            "reviewed_at": "",
        })

    out_dir = resolve_output_path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    csv_path = out_dir / "knowledge.csv"
    stage = out_dir / ".knowledge.csv.tmp"
    pd.DataFrame(draft_rows, columns=KNOWLEDGE_COLUMNS).to_csv(stage, index=False, encoding="utf-8-sig")
    safe_replace(stage, csv_path)

    manifest = {
        "schema_version": 1,
        "pipeline": "knowledge_review_draft",
        "approval_policy": "human_review_required",
        "analysis_id": analysis_id,
        "organism": organism,
        "sample_type": sample_type,
        "extraction_dir": portable_path(ext_dir),
        "draft_rows": len(draft_rows),
        "review_status": "needs_review",
        "knowledge_csv": portable_path(csv_path),
    }
    manifest_path = out_dir / "knowledge_draft_manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    return {
        "success": True,
        "status": "needs_review",
        "message": f"已生成 {len(draft_rows)} 条待审核机制知识草稿（全部为 needs_review），请在工作台“科研审核”标签页核对原文证据并签字。",
        "summary": {
            "draft_rows": len(draft_rows),
            "analysis_id": analysis_id,
            "auto_approved": 0,
        },
        "artifacts": {
            "knowledge_csv": portable_path(csv_path),
            "knowledge_draft_manifest": portable_path(manifest_path),
        },
        "warnings": [
            "所有草稿关系默认 review_status=needs_review，未执行自动批准。",
            "提交审核前请确认 entity_id 与 identity_id 与本次分析一致，并核对原文证据片段。",
        ],
    }
