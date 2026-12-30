"""科研审核表发现、编辑、SHA-256 并发冲突校验与可追溯发布（无 Web 框架依赖）。"""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
from typing import Any
from uuid import uuid4

import pandas as pd

from analysis.evidence_binding import IDENTITY_COLUMNS
from analysis.mechanism import KNOWLEDGE_COLUMNS
from analysis.pathway import MAPPING_COLUMNS, boolean_column
from storage_paths import get_output_root, portable_path, resolve_output_path, safe_replace
from tools.sample_metadata_tool import (
    ASSIGNABLE,
    METADATA_COLUMNS,
    PREPARATION_FILE,
    approve_sample_metadata,
    validate_sample_metadata,
)


class ReviewConflict(ValueError):
    pass


ALLOWED_MAPPING_STATUSES = ["pending", "approved", "unmatched", "ambiguous", "rejected", "excluded"]
ALLOWED_IDENTITY_STATUSES = ["pending", "approved", "ambiguous", "rejected", "excluded"]
ALLOWED_KNOWLEDGE_STATUSES = ["needs_review", "pending", "approved", "rejected", "excluded"]
ALLOWED_STANCES = {"supports", "contradicts", "uncertain"}
ALLOWED_EXPECTED_DIRECTIONS = {"up", "down", "any", "not_applicable"}
RESOLVED_ROW_STATUSES = {"approved", "excluded", "rejected"}
METADATA_APPROVE_OPTIONS = {
    "analysis_design",
    "groups",
    "overwrite",
    "confirmed_exclusions",
    "allow_incomplete",
    "incomplete_reason",
}
KEGG_COMPOUND_RE = r"C\d{5}"
KNOWLEDGE_ID_RE = r"K[A-Za-z0-9_-]+"

LABELS = {
    "metadata": "样本分组审核",
    "pathway": "通路映射审核",
    "identity": "身份映射审核",
    "knowledge": "机制知识审核",
}
LABELS_EN = {
    "metadata": "Sample Metadata Review",
    "pathway": "Pathway Mapping Review",
    "identity": "Identity Mapping Review",
    "knowledge": "Mechanism Knowledge Review",
}


def _is_en() -> bool:
    return os.environ.get("ORX_LOCALE", "").strip().lower().startswith("en")


def _t(zh: str, en: str) -> str:
    return en if _is_en() else zh


def _label(kind: str) -> str:
    return (LABELS_EN if _is_en() else LABELS)[kind]
EDITABLE = {
    "metadata": ASSIGNABLE,
    "pathway": {"kegg_id", "mapping_status", "compound_representative", "evidence"},
    "identity": {
        "identity_id",
        "identity_label",
        "review_status",
        "annotation_basis",
        "evidence",
        "role",
        "knowledge_entity_id",
    },
    "knowledge": {
        "expected_direction",
        "stance",
        "process_label",
        "relation_label",
        "source_group_id",
        "review_status",
    },
}


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def review_kind(path: Path) -> str | None:
    if not path.is_file() or path.suffix.lower() != ".csv" or path.stat().st_size > 10 * 1024 * 1024:
        return None
    try:
        columns = set(pd.read_csv(path, nrows=0, encoding="utf-8-sig").columns)
    except Exception:
        return None
    if (
        path.name == "sample_metadata.csv"
        and set(METADATA_COLUMNS).issubset(columns)
        and (path.parent / PREPARATION_FILE).is_file()
    ):
        try:
            report = json.loads((path.parent / PREPARATION_FILE).read_text("utf-8"))
        except Exception:
            report = {}
        if report.get("pipeline") == "sample_metadata_preparation":
            return "metadata"
    if set(MAPPING_COLUMNS).issubset(columns):
        return "pathway"
    if set(KNOWLEDGE_COLUMNS).issubset(columns):
        return "knowledge"
    if set(IDENTITY_COLUMNS).issubset(columns):
        return "identity"
    return None


def review_id_for_path(path: Path) -> str:
    return hashlib.sha256(portable_path(path).encode("utf-8")).hexdigest()[:16]


def _review_progress(kind: str, table: pd.DataFrame, path: Path) -> tuple[bool, int]:
    if kind == "metadata":
        already_approved = (path.parent / "sample_metadata_review.json").is_file()
        return already_approved, 0 if already_approved else len(table)
    status_col = "mapping_status" if kind == "pathway" else "review_status"
    if status_col not in table:
        return False, len(table)
    unresolved = ~table[status_col].astype(str).str.strip().isin(RESOLVED_ROW_STATUSES)
    pending_count = int(unresolved.sum())
    return len(table) > 0 and pending_count == 0, pending_count


def _valid_candidate_indices(kind: str, table: pd.DataFrame) -> list[int]:
    if kind == "pathway":
        if "kegg_id" not in table or "mapping_status" not in table:
            return []
        unresolved = ~table["mapping_status"].astype(str).str.strip().isin(RESOLVED_ROW_STATUSES)
        valid_id = table["kegg_id"].astype(str).str.strip().str.fullmatch(KEGG_COMPOUND_RE)
        return [int(idx) for idx in table.index[unresolved & valid_id]]
    if kind == "identity":
        required = {"identity_id", "identity_label", "annotation_basis", "review_status"}
        if not required.issubset(table):
            return []
        unresolved = ~table["review_status"].astype(str).str.strip().isin(RESOLVED_ROW_STATUSES)
        filled = (
            table["identity_id"].astype(str).str.strip().ne("")
            & table["identity_label"].astype(str).str.strip().ne("")
            & table["annotation_basis"].astype(str).str.strip().ne("")
        )
        return [int(idx) for idx in table.index[unresolved & filled]]
    if kind == "knowledge":
        required = {
            "knowledge_id", "process_id", "process_label", "entity_id",
            "identity_id", "source_id", "evidence_text", "stance",
            "expected_direction", "review_status",
        }
        if not required.issubset(table):
            return []
        unresolved = ~table["review_status"].astype(str).str.strip().isin(RESOLVED_ROW_STATUSES)
        valid_id = table["knowledge_id"].astype(str).str.strip().str.fullmatch(KNOWLEDGE_ID_RE)
        valid_stance = table["stance"].astype(str).str.strip().isin(ALLOWED_STANCES)
        valid_dir = table["expected_direction"].astype(str).str.strip().isin(ALLOWED_EXPECTED_DIRECTIONS)
        filled = (
            table["process_id"].astype(str).str.strip().ne("")
            & table["process_label"].astype(str).str.strip().ne("")
            & table["entity_id"].astype(str).str.strip().ne("")
            & table["identity_id"].astype(str).str.strip().ne("")
            & table["source_id"].astype(str).str.strip().ne("")
            & table["evidence_text"].astype(str).str.strip().ne("")
        )
        return [int(idx) for idx in table.index[unresolved & valid_id & valid_stance & valid_dir & filled]]
    return []


def discover_reviews(output_root: Path | None = None) -> list[dict[str, Any]]:
    """扫描当前项目输出目录下的全部可审核表，返回结构化元数据列表。"""
    root = (output_root or get_output_root()).resolve()
    if not root.is_dir():
        return []
    revisions_dir = (root / "reviews" / "revisions").resolve()
    items: list[dict[str, Any]] = []
    for candidate in sorted(root.rglob("*.csv"), key=lambda p: p.stat().st_mtime, reverse=True):
        resolved = candidate.resolve()
        if resolved.is_relative_to(revisions_dir):
            continue
        if resolved.name.startswith(".web-review-"):
            continue
        kind = review_kind(resolved)
        if not kind:
            continue
        try:
            table = pd.read_csv(resolved, dtype=str, keep_default_na=False, encoding="utf-8-sig", nrows=10001)
        except Exception:
            continue
        if len(table) > 10000:
            continue
        already_approved, pending_count = _review_progress(kind, table, resolved)
        items.append(
            {
                "id": review_id_for_path(resolved),
                "kind": kind,
                "title": _label(kind),
                "name": resolved.name,
                "path": portable_path(resolved),
                "total": len(table),
                "pendingCount": pending_count,
                "alreadyApproved": already_approved,
                "sha256": digest(resolved),
                "updatedAt": int(resolved.stat().st_mtime * 1000),
            }
        )
    return items


def resolve_review_by_id(file_id: str, output_root: Path | None = None) -> Path:
    for item in discover_reviews(output_root):
        if item["id"] == file_id:
            return resolve_output_path(item["path"])
    raise FileNotFoundError(_t(f"未找到审核表：{file_id}", f"Review table not found: {file_id}"))


def read_review(path: Path) -> tuple[str, pd.DataFrame, str]:
    kind = review_kind(path)
    if not kind:
        raise ValueError(_t(
            "此文件不是支持的审核表；分析数值结果不能在审核编辑器中修改。",
            "This file is not a supported review table; numeric analysis outputs cannot be edited here.",
        ))
    before = digest(path)
    table = pd.read_csv(path, dtype=str, keep_default_na=False, encoding="utf-8-sig", nrows=10001)
    if len(table) > 10000:
        raise ValueError(_t(
            "在线审核最多支持 10000 行，请拆分审核任务。",
            "Online review supports up to 10,000 rows; please split the table.",
        ))
    if digest(path) != before:
        raise ReviewConflict(_t(
            "读取期间文件已变化，请刷新审核表。",
            "The file changed while reading; please refresh the review table.",
        ))
    return kind, table, before


def list_audit_history(path: Path) -> list[dict[str, Any]]:
    revisions_root = resolve_output_path("outputs/reviews/revisions")
    if not revisions_root.is_dir():
        return []
    target_str = str(path.resolve())
    history: list[dict[str, Any]] = []
    for audit_file in revisions_root.glob("*/audit.json"):
        try:
            record = json.loads(audit_file.read_text("utf-8"))
        except Exception:
            continue
        if record.get("path") == target_str:
            history.append(
                {
                    "id": record.get("id", ""),
                    "action": record.get("action", ""),
                    "reviewer": record.get("reviewer", ""),
                    "at": record.get("at", ""),
                    "beforeSha256": record.get("before_sha256", ""),
                    "afterSha256": record.get("after_sha256", ""),
                    "backupPath": record.get("backup_path", ""),
                    "status": record.get("status", ""),
                }
            )
    history.sort(key=lambda item: item.get("at", ""), reverse=True)
    return history[:30]


def document(path: Path, offset: int = 0, limit: int = 50) -> dict[str, Any]:
    kind, table, sha = read_review(path)
    validation = None
    if kind == "metadata" and (path.parent / "sample_metadata_validation.json").is_file():
        validation = json.loads((path.parent / "sample_metadata_validation.json").read_text("utf-8"))
    already_approved, pending_count = _review_progress(kind, table, path)
    valid_candidate_rows = _valid_candidate_indices(kind, table)

    return {
        "id": review_id_for_path(path),
        "kind": kind,
        "title": LABELS[kind],
        "name": path.name,
        "sha256": sha,
        "path": portable_path(path),
        "columns": table.columns.tolist(),
        "total": len(table),
        "pendingCount": pending_count,
        "editableColumns": [col for col in table.columns if col in EDITABLE[kind]],
        "rows": table.iloc[offset : offset + limit].values.tolist(),
        "offset": offset,
        "limit": limit,
        "validation": validation,
        "alreadyApproved": already_approved,
        "validCandidateRows": valid_candidate_rows,
        "audit": list_audit_history(path),
    }


def check_version(path: Path, expected: str) -> None:
    if digest(path) != expected:
        raise ReviewConflict(_t(
            "审核表已被其他窗口或程序修改，请刷新后再编辑，未覆盖现有内容。",
            "This review table was modified elsewhere; refresh before editing (changes were not overwritten).",
        ))


def audit_event(path: Path, before: str, action: str, reviewer: str = "", evidence: str = "") -> dict[str, Any]:
    event_id = uuid4().hex
    directory = resolve_output_path(f"outputs/reviews/revisions/{event_id}")
    directory.mkdir(parents=True, exist_ok=False)
    backup = directory / path.name
    backup.write_bytes(path.read_bytes())
    event = {
        "id": event_id,
        "path": str(path.resolve()),
        "before_sha256": before,
        "action": action,
        "reviewer": reviewer,
        "evidence": evidence,
        "at": datetime.now(timezone.utc).isoformat(),
        "backup_path": portable_path(backup),
        "journal_path": str(directory / "audit.json"),
        "status": "prepared",
    }
    finish_event(event, path, "prepared")
    return event


def finish_event(event: dict[str, Any], path: Path, status: str = "committed") -> None:
    event.update(after_sha256=digest(path), status=status)
    journal = Path(event["journal_path"])
    stage = journal.with_suffix(".tmp")
    try:
        stage.write_text(json.dumps(event, ensure_ascii=False, indent=2), encoding="utf-8")
        safe_replace(stage, journal)
    finally:
        stage.unlink(missing_ok=True)


def publish(path: Path, table: pd.DataFrame, expected: str) -> None:
    stage = path.with_name(f".web-review-{uuid4().hex}.csv")
    try:
        table.to_csv(stage, index=False, encoding="utf-8-sig")
        check_version(path, expected)
        safe_replace(stage, path)
    finally:
        stage.unlink(missing_ok=True)


def save_draft(path: Path, expected: str, edits: list[dict[str, Any]]) -> dict[str, Any]:
    kind, table, before = read_review(path)
    check_version(path, expected)
    seen = set()
    for edit in edits:
        row = edit["row"]
        if row < 0 or row >= len(table) or row in seen:
            raise ValueError(_t("编辑行号无效或重复。", "Edited row indices are invalid or duplicated."))
        seen.add(row)
        for column, value in edit["changes"].items():
            if column not in table or column not in EDITABLE[kind]:
                raise ValueError(_t(f"来源字段不能修改：{column}", f"Source field cannot be edited: {column}"))
            table.at[row, column] = value
        if kind in {"pathway", "identity", "knowledge"}:
            status_col = "mapping_status" if kind == "pathway" else "review_status"
            if table.at[row, status_col] == "approved":
                table.at[row, status_col] = "pending"
            table.at[row, "reviewer"] = ""
            table.at[row, "reviewed_at"] = ""
    event = audit_event(path, before, "save_draft")
    publish(path, table, before)
    try:
        if kind == "metadata":
            validate_sample_metadata(path.parent)
    finally:
        finish_event(event, path)
    return event


def validate_review(path: Path, expected: str) -> dict[str, Any]:
    kind, _, _ = read_review(path)
    check_version(path, expected)
    if kind != "metadata":
        return {"ok": True, "message": _t(
            "非元数据表无需单独预校验，请在提交审核时校验必填字段。",
            "Non-metadata tables do not require separate pre-validation; required fields are checked on approval.",
        )}
    report = validate_sample_metadata(path.parent)
    return {"ok": True, "message": _t("已完成样本表校验。", "Sample metadata validation complete."), "validation": report}


def approve(
    path: Path,
    expected: str,
    reviewer: str,
    evidence: str,
    selected_rows: list[int],
    options: dict[str, Any],
) -> dict[str, Any]:
    kind, table, before = read_review(path)
    check_version(path, expected)
    if not reviewer.strip() or not evidence.strip():
        raise ValueError(_t(
            "审核通过必须填写实际审核人和审核依据。",
            "Reviewer name and evidence are required to approve.",
        ))
    if kind == "metadata":
        event = audit_event(path, before, "approve", reviewer.strip(), evidence.strip())
        metadata_options = {key: value for key, value in options.items() if key in METADATA_APPROVE_OPTIONS}
        try:
            result = approve_sample_metadata(path.parent, reviewer, evidence, **metadata_options)
            event["artifacts"] = result["artifacts"]
        except Exception:
            finish_event(event, path, "rejected")
            raise
        finish_event(event, path)
        return event
    status_col = "mapping_status" if kind == "pathway" else "review_status"
    exclude_unmatched = bool(options.get("exclude_unmatched"))
    raw_exclude = options.get("exclude_rows") or []
    if not isinstance(raw_exclude, list) or any(
        not isinstance(index, int) or isinstance(index, bool) or index < 0 or index >= len(table)
        for index in raw_exclude
    ):
        raise ValueError(_t("待排除行号列表无效，请刷新页面后重试。", "Pending exclusion row list is invalid; refresh and try again."))
    exclude_set = set(raw_exclude)
    if selected_rows and (
        len(set(selected_rows)) != len(selected_rows)
        or any(index < 0 or index >= len(table) for index in selected_rows)
    ):
        raise ValueError(_t("所选行号无效或存在重复，请刷新页面后重试。", "Selected row indices are invalid or duplicated; refresh and try again."))
    selected_set = set(selected_rows)
    if selected_set & exclude_set:
        raise ValueError(_t("同一行不能同时批准和排除。", "The same row cannot be both approved and excluded."))
    if exclude_unmatched:
        for row_idx in range(len(table)):
            if row_idx in selected_set:
                continue
            current_status = str(table.at[row_idx, status_col]).strip()
            if current_status not in RESOLVED_ROW_STATUSES:
                exclude_set.add(row_idx)
    if not selected_set and not exclude_set:
        raise ValueError(_t(
            "请明确选择需要批准的行。",
            "Please select the rows to approve.",
        ))

    now_iso = datetime.now(timezone.utc).isoformat()
    reviewer_text = reviewer.strip()
    evidence_text = evidence.strip()
    for row in selected_rows:
        table.at[row, status_col] = "approved"
        table.at[row, "reviewer"] = reviewer_text
        table.at[row, "reviewed_at"] = now_iso
        if "evidence" in table.columns and not table.at[row, "evidence"].strip():
            table.at[row, "evidence"] = evidence_text
    for row in sorted(exclude_set):
        table.at[row, status_col] = "excluded"
        table.at[row, "reviewer"] = reviewer_text
        table.at[row, "reviewed_at"] = now_iso
        if "evidence" in table.columns and not table.at[row, "evidence"].strip():
            table.at[row, "evidence"] = evidence_text + _t("（未入选或未匹配行标记排除）", " (rows not selected or unmatched are marked excluded)")
    approved = table[status_col].eq("approved")
    required_audit_cols = ("reviewer", "reviewed_at", "evidence") if "evidence" in table.columns else ("reviewer", "reviewed_at")
    for column in required_audit_cols:
        if table.loc[approved, column].str.strip().eq("").any():
            raise ValueError(_t(f"批准行缺少 {column}。", f"Approved row is missing {column}."))
    if kind == "pathway":
        if table.candidate_id.duplicated().any() or table.candidate_id.eq("").any():
            raise ValueError(_t("候选物 ID 不能为空或重复。", "Candidate IDs cannot be empty or duplicated."))
        if not table.mapping_status.isin(ALLOWED_MAPPING_STATUSES).all():
            raise ValueError(_t("通路映射状态无效。", "Invalid pathway mapping status."))
        if not table.loc[approved, "kegg_id"].str.fullmatch(KEGG_COMPOUND_RE).all():
            raise ValueError(_t("批准的通路映射必须填写规范 KEGG ID：C 后跟五位数字。", "Approved pathway mappings require a canonical KEGG ID: C followed by five digits."))
        boolean_column(table.compound_representative, "compound_representative")
    elif kind == "knowledge":
        if table.knowledge_id.duplicated().any() or not table.knowledge_id.str.fullmatch(KNOWLEDGE_ID_RE).all():
            raise ValueError(_t("knowledge_id 必须以 K 开头且唯一。", "knowledge_id must start with K and be unique."))
        if not table.review_status.isin(ALLOWED_KNOWLEDGE_STATUSES).all():
            raise ValueError(_t("机制知识审核状态无效。", "Invalid mechanism knowledge review status."))
        if not table.loc[approved, "stance"].isin(ALLOWED_STANCES).all():
            raise ValueError(_t("批准的机制知识立场（stance）仅支持：supports（支持）、contradicts（反驳）、uncertain（不确定）。", "Approved mechanism knowledge stance must be supports, contradicts, or uncertain."))
        if not table.loc[approved, "expected_direction"].isin(ALLOWED_EXPECTED_DIRECTIONS).all():
            raise ValueError(_t("批准的机制知识预期方向（expected_direction）取值无效。", "Invalid expected_direction for approved mechanism knowledge."))
        if not table.loc[approved, "entity_type"].isin(["feature", "pathway"]).all():
            raise ValueError(_t("机制知识实体类型（entity_type）仅支持 feature（特征）或 pathway（通路）。", "Mechanism knowledge entity_type must be feature or pathway."))
        for column in ("process_id", "process_label", "entity_id", "identity_id", "source_id", "source_group_id", "evidence_text"):
            if table.loc[approved, column].str.strip().eq("").any():
                raise ValueError(_t(f"批准机制知识必须填写 {column}。", f"Approved mechanism knowledge requires {column}."))
        if table.loc[approved].groupby("source_id").source_group_id.nunique().gt(1).any():
            raise ValueError(_t("同一来源不能被分配到多个独立来源组。", "The same source cannot be assigned to multiple independent source groups."))
    else:
        keys = ["analysis_id", "entity_id"] + (["kind"] if "kind" in table else [])
        if table.duplicated(keys).any():
            raise ValueError(_t("同一分析/类型/特征的身份审核不能重复。", "Identity review rows for the same analysis/type/feature cannot be duplicated."))
        for column in ("identity_id", "identity_label", "annotation_basis"):
            if table.loc[approved, column].str.strip().eq("").any():
                raise ValueError(_t(f"批准身份必须填写 {column}。", f"Approved identity requires {column}."))
        if not table.review_status.isin(ALLOWED_IDENTITY_STATUSES).all():
            raise ValueError("身份审核状态无效。")
    if pd.to_datetime(table.loc[approved, "reviewed_at"], utc=True, errors="coerce").isna().any():
        raise ValueError("审核日期无效。")
    action_name = "approve" if selected_rows else "exclude"
    event = audit_event(path, before, action_name, reviewer_text, evidence_text)
    publish(path, table, before)
    event["selected_rows"] = selected_rows
    if exclude_set:
        event["excluded_rows"] = sorted(exclude_set)
    finish_event(event, path)
    return event
