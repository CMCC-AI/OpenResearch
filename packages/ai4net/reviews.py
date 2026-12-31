"""SHA-256 concurrency-locked scientific review governance for RSI knowledge cards & experiment splits."""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import shutil
from typing import Any

from storage_paths import get_output_root, get_rsi_store_dir, portable_path, write_json


class ReviewConflict(ValueError):
    """Raised when SHA-256 optimistic lock fails (maps to exit code 49 / HTTP 409)."""


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _review_audit_path() -> Path:
    p = get_output_root() / "rsi_reviews/review_audit_journal.jsonl"
    p.parent.mkdir(parents=True, exist_ok=True)
    return p


def _append_audit(entry: dict[str, Any]) -> None:
    rec = {"timestamp": datetime.now(timezone.utc).isoformat(), **entry}
    with _review_audit_path().open("a", encoding="utf-8") as f:
        f.write(json.dumps(rec, ensure_ascii=False) + "\n")


def _load_store_json() -> tuple[Path, dict[str, Any], str]:
    store_dir = get_rsi_store_dir()
    lib_path = store_dir / "library.json"
    if not lib_path.is_file():
        write_json(
            lib_path,
            {
                "schema_version": 1,
                "version": 0,
                "capacity": {"strategy": 15, "dsl_repair": 10},
                "cards": [],
                "history": [],
            },
        )
    sha = digest(lib_path)
    data = json.loads(lib_path.read_text(encoding="utf-8"))
    return lib_path, data, sha


def list_reviews() -> dict[str, Any]:
    """List RSI knowledge store cards awaiting human review and protocol drafts."""
    lib_path, data, sha = _load_store_json()
    cards = data.get("cards", [])
    by_status: dict[str, int] = {}
    for c in cards:
        st = str(c.get("knowledge_status") or "candidate")
        by_status[st] = by_status.get(st, 0) + 1

    items: list[dict[str, Any]] = [
        {
            "fileId": "rsi-knowledge-store",
            "kind": "rsi_knowledge",
            "label": "RSI 策略知识库审核（晋升 / 归档 / 回滚）",
            "path": portable_path(lib_path),
            "sha256": sha,
            "version": data.get("version", 0),
            "totalCards": len(cards),
            "statusCounts": by_status,
            "pendingCount": by_status.get("candidate", 0) + by_status.get("shadow", 0),
            "activeCount": by_status.get("active", 0),
        }
    ]

    # Also surface any standalone gatekeeper verdict / protocol drafts under outputs/rsi_reviews/
    rev_dir = get_output_root() / "rsi_reviews"
    if rev_dir.is_dir():
        for p in sorted(rev_dir.glob("*.json")):
            try:
                doc = json.loads(p.read_text(encoding="utf-8"))
            except Exception:
                continue
            items.append({
                "fileId": p.stem,
                "kind": doc.get("kind", "gatekeeper_report"),
                "label": doc.get("title") or p.stem,
                "path": portable_path(p),
                "sha256": digest(p),
                "status": doc.get("status", "pending_review"),
                "pendingCount": len(doc.get("pending_cards", [])) if isinstance(doc.get("pending_cards"), list) else 0,
            })

    versions_dir = get_rsi_store_dir() / "versions"
    snap_paths = sorted(versions_dir.glob("*.json"), reverse=True)[:20] if versions_dir.is_dir() else []
    versions = [p.name for p in snap_paths]
    snapshots = [
        {
            "name": p.name,
            "path": portable_path(p),
            "modifiedAt": int(p.stat().st_mtime * 1000),
            "size": p.stat().st_size,
        }
        for p in snap_paths
    ]
    normalized_cards = [
        {
            **c,
            "status": str(c.get("knowledge_status") or c.get("status") or "candidate"),
            "review_note": c.get("human_review_note") or c.get("review_note") or "",
        }
        for c in cards
    ]
    gatekeeper_reports = [
        {
            "id": it["fileId"],
            "name": it["label"],
            "path": it["path"],
            "updatedAt": 0,
        }
        for it in items
        if it.get("fileId") != "rsi-knowledge-store"
    ]
    return {
        "sha256": sha,
        "libraryPath": portable_path(lib_path),
        "summary": {
            "total": len(cards),
            "active": by_status.get("active", 0),
            "candidate": by_status.get("candidate", 0) + by_status.get("shadow", 0),
            "archived": by_status.get("archived", 0),
        },
        "cards": normalized_cards,
        "snapshots": snapshots,
        "gatekeeperReports": gatekeeper_reports,
        "reviews": items,
        "storeVersion": data.get("version", 0),
        "versions": versions,
    }


def get_review(file_id: str) -> dict[str, Any]:
    if file_id == "rsi-knowledge-store":
        lib_path, data, sha = _load_store_json()
        versions_dir = get_rsi_store_dir() / "versions"
        versions = sorted([p.name for p in versions_dir.glob("*.json")], reverse=True)[:20] if versions_dir.is_dir() else []
        return {
            "fileId": file_id,
            "kind": "rsi_knowledge",
            "path": portable_path(lib_path),
            "sha256": sha,
            "version": data.get("version", 0),
            "capacity": data.get("capacity", {}),
            "cards": data.get("cards", []),
            "history": (data.get("history") or [])[-30:],
            "versions": versions,
        }
    p = get_output_root() / "rsi_reviews" / f"{file_id}.json"
    if not p.is_file():
        raise FileNotFoundError(f"未找到审核文件：{file_id}")
    return {
        "fileId": file_id,
        "path": portable_path(p),
        "sha256": digest(p),
        "document": json.loads(p.read_text(encoding="utf-8")),
    }


def mutate_card_status(
    card_id: str,
    target_status: str,
    expected_sha256: str,
    note: str = "",
    reviewer: str = "workbench-researcher",
) -> dict[str, Any]:
    """Human-only SHA-256 locked promotion/archiving of an RSI knowledge card."""
    if target_status not in ("active", "archived", "shadow", "candidate"):
        raise ValueError(f"无效的目标状态：{target_status}")
    lib_path, data, current_sha = _load_store_json()
    if expected_sha256 and expected_sha256 != current_sha:
        raise ReviewConflict(
            f"知识库版本冲突（期望 SHA-256={expected_sha256[:12]}，当前={current_sha[:12]}），请刷新后重试。"
        )
    cards = data.get("cards", [])
    target_card = next((c for c in cards if c.get("id") == card_id), None)
    if target_card is None:
        raise FileNotFoundError(f"未找到知识卡：{card_id}")

    prev_status = target_card.get("knowledge_status", "candidate")
    target_card["knowledge_status"] = target_status
    target_card["human_reviewed_at"] = datetime.now(timezone.utc).isoformat()
    target_card["human_reviewer"] = reviewer
    if note:
        target_card["human_review_note"] = note

    new_version = int(data.get("version", 0)) + 1
    data["version"] = new_version
    hist = data.setdefault("history", [])
    hist.append({
        "version": new_version,
        "at": datetime.now(timezone.utc).isoformat(),
        "action": f"human_{target_status}",
        "card_id": card_id,
        "from_status": prev_status,
        "to_status": target_status,
        "reviewer": reviewer,
        "note": note,
        "prev_sha256": current_sha,
    })

    # Snapshot previous version before overwriting
    versions_dir = get_rsi_store_dir() / "versions"
    versions_dir.mkdir(parents=True, exist_ok=True)
    snap_name = f"v{new_version:04d}_{card_id}_{target_status}.json"
    write_json(lib_path, data)
    shutil.copy2(lib_path, versions_dir / snap_name)
    new_sha = digest(lib_path)

    _append_audit({
        "action": "card_status_change",
        "card_id": card_id,
        "from_status": prev_status,
        "to_status": target_status,
        "reviewer": reviewer,
        "note": note,
        "prev_sha256": current_sha,
        "new_sha256": new_sha,
        "version": new_version,
    })
    return {
        "ok": True,
        "cardId": card_id,
        "fromStatus": prev_status,
        "toStatus": target_status,
        "version": new_version,
        "sha256": new_sha,
        "snapshot": snap_name,
    }


def rollback_store(snapshot_name: str, expected_sha256: str, reviewer: str = "workbench-researcher") -> dict[str, Any]:
    lib_path, _data, current_sha = _load_store_json()
    if expected_sha256 and expected_sha256 != current_sha:
        raise ReviewConflict(
            f"知识库版本冲突（期望 SHA-256={expected_sha256[:12]}，当前={current_sha[:12]}），请刷新后重试。"
        )
    if "/" in snapshot_name or "\\" in snapshot_name or ".." in snapshot_name:
        raise ValueError("非法快照文件名")
    snap_path = get_rsi_store_dir() / "versions" / snapshot_name
    if not snap_path.is_file():
        raise FileNotFoundError(f"未找到历史快照：{snapshot_name}")
    restored = json.loads(snap_path.read_text(encoding="utf-8"))
    write_json(lib_path, restored)
    new_sha = digest(lib_path)
    _append_audit({
        "action": "store_rollback",
        "snapshot": snapshot_name,
        "reviewer": reviewer,
        "prev_sha256": current_sha,
        "new_sha256": new_sha,
    })
    return {
        "ok": True,
        "snapshot": snapshot_name,
        "version": restored.get("version", 0),
        "sha256": new_sha,
    }
