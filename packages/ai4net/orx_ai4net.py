"""OpenResearch AI4Network domain engine CLI (JSON protocol for Rust gateway & `orx ai4net`)."""

from __future__ import annotations

import argparse
import base64
import csv
import json
import os
from pathlib import Path
import platform
import sys
from typing import Any

PACKAGE_ROOT = Path(__file__).resolve().parent
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

from llm_adapter import llm_status_public
import reviews
from sim_client import probe_sidecar
from storage_paths import get_output_root, get_project_root, get_rsi_store_dir, portable_path, resolve_output_path
from tool_catalog import list_tool_schemas, run_tool

CURATED_SUBDIRS = (
    "topologies",
    "workloads",
    "bounds",
    "theory",
    "baselines",
    "bottleneck",
    "solvers",
    "verify",
    "search",
    "cc",
    "lb",
    "codesign",
    "rsi_evolution",
    "rsi_reviews",
    "rsi_store",
    "evidence",
    "figures",
    "report",
    "delivery",
)


def check_environment() -> dict[str, Any]:
    sidecar = probe_sidecar()
    llm = llm_status_public()
    store_dir = get_rsi_store_dir()
    lib_path = store_dir / "library.json"
    kb_counts: dict[str, int] = {}
    kb_version = 0
    kb_sha = ""
    total_cards = 0
    if lib_path.is_file():
        try:
            kb_sha = reviews.digest(lib_path)
            d = json.loads(lib_path.read_text(encoding="utf-8"))
            kb_version = int(d.get("version", 0))
            cards = d.get("cards", [])
            total_cards = len(cards)
            for c in cards:
                st = str(c.get("knowledge_status") or "candidate")
                kb_counts[st] = kb_counts.get(st, 0) + 1
        except Exception:
            pass
    bins = sidecar.get("binaries", {}) if isinstance(sidecar, dict) else {}
    solvers_raw = sidecar.get("solvers", {}) if isinstance(sidecar, dict) else {}
    solvers_bool = {
        k: bool(v.get("available") if isinstance(v, dict) else v)
        for k, v in solvers_raw.items()
    }
    sidecar_ok = bool(sidecar.get("reachable") and sidecar.get("ok"))
    return {
        "ok": True,
        "arch": platform.machine(),
        "architecture": platform.machine(),
        "python": platform.python_version(),
        "packageDir": str(PACKAGE_ROOT),
        "sidecar": {
            **sidecar,
            "ok": sidecar_ok,
            "simaiMounted": bool(sidecar.get("simai_dir")),
            "binaries": {
                "replay": bool(bins.get("simai-replay", {}).get("available")),
                "replayDag": bool(bins.get("simai-replay-dag", {}).get("available")),
                "replayFlow": bool(bins.get("simai-replay-flow", {}).get("available")),
                "dagCapabilities": bins.get("simai-replay-dag", {}).get("capability", ""),
                "flowCapabilities": bins.get("simai-replay-flow", {}).get("capability", ""),
                "raw": bins,
            },
            "solvers": {
                "highs_milp": solvers_bool.get("highs_milp", False),
                "cp_sat": solvers_bool.get("cp_sat", False),
                "z3": solvers_bool.get("z3", False),
                "official_sccl": solvers_bool.get("official_sccl", False),
                "gurobi": False,
                "raw": solvers_raw,
            },
        },
        "nativeSimReady": bool(
            sidecar_ok
            and bins.get("simai-replay-dag", {}).get("available")
            and bins.get("simai-replay-flow", {}).get("available")
        ),
        "supportedCcModes": sidecar.get("cc_modes", {"1": "dcqcn", "3": "hpcc", "7": "timely", "8": "dctcp", "10": "hpcc_pint", "11": "swift", "12": "poseidon", "13": "bolt", "14": "aeolus", "15": "bfc", "99": "custom_cc"}),
        "ccModes": sidecar.get("cc_modes", {"1": "dcqcn", "3": "hpcc", "7": "timely", "8": "dctcp", "10": "hpcc_pint", "11": "swift", "12": "poseidon", "13": "bolt", "14": "aeolus", "15": "bfc", "99": "custom_cc"}),
        "lbModes": sidecar.get("lb_modes", {"0": "ecmp", "1": "wcmp", "2": "flowlet", "3": "drill", "4": "packet_spray", "5": "po2c", "6": "reps"}),
        "capabilities": sidecar.get("capabilities", []),
        "solvers": solvers_raw,
        "llm": llm,
        "gurobiRequired": False,
        "rsiStore": {
            "path": portable_path(lib_path),
            "version": kb_version,
            "sha256": kb_sha,
            "counts": kb_counts,
            "totalCards": total_cards,
            "activeCards": kb_counts.get("active", 0),
            "candidateCards": kb_counts.get("candidate", 0) + kb_counts.get("shadow", 0),
            "archivedCards": kb_counts.get("archived", 0),
        },
    }


def workspace_status() -> dict[str, Any]:
    out_root = get_output_root()
    artifacts: list[dict[str, Any]] = []
    counts_by_dir: dict[str, int] = {}
    for sub in CURATED_SUBDIRS:
        sd = out_root / sub
        if not sd.is_dir():
            continue
        sub_count = 0
        for p in sorted(sd.rglob("*"), key=lambda x: x.stat().st_mtime if x.is_file() else 0, reverse=True):
            if not p.is_file() or p.name.startswith("."):
                continue
            sub_count += 1
            if len(artifacts) < 120:
                ext = p.suffix.lower()
                kind = "image" if ext in (".png", ".svg", ".jpg", ".webp") else ("table" if ext == ".csv" else ("markdown" if ext == ".md" else ("archive" if ext == ".zip" else "json")))
                rel = portable_path(p)
                sz = p.stat().st_size
                artifacts.append({
                    "id": rel,
                    "name": p.name,
                    "path": rel,
                    "category": sub,
                    "extension": ext,
                    "kind": kind,
                    "size": sz,
                    "bytes": sz,
                    "updatedAt": int(p.stat().st_mtime * 1000),
                })
        counts_by_dir[sub] = sub_count

    rev_info = reviews.list_reviews()
    rev_sum = rev_info.get("summary") or {}
    s1_n = counts_by_dir.get("topologies", 0) + counts_by_dir.get("workloads", 0)
    s2_n = counts_by_dir.get("bounds", 0) + counts_by_dir.get("theory", 0)
    s3_n = counts_by_dir.get("baselines", 0) + counts_by_dir.get("cc", 0) + counts_by_dir.get("lb", 0)
    s4_n = counts_by_dir.get("bottleneck", 0)
    s5_n = counts_by_dir.get("solvers", 0) + counts_by_dir.get("search", 0) + counts_by_dir.get("codesign", 0)
    s6_n = counts_by_dir.get("verify", 0) + counts_by_dir.get("evidence", 0)
    s7_n = counts_by_dir.get("rsi_evolution", 0) + counts_by_dir.get("rsi_reviews", 0)
    s8_n = counts_by_dir.get("figures", 0) + counts_by_dir.get("report", 0) + counts_by_dir.get("delivery", 0)
    stages = [
        {"id": "contract", "label": "1. 实验契约与高阶参数", "done": s1_n > 0 or s4_n > 0, "completed": s1_n > 0 or s4_n > 0, "artifactCount": s1_n},
        {"id": "theory", "label": "2. 理论边界标定", "done": s2_n > 0, "completed": s2_n > 0, "artifactCount": s2_n},
        {"id": "simulation", "label": "3. 基线与多协议仿真", "done": s3_n > 0, "completed": s3_n > 0, "artifactCount": s3_n},
        {"id": "bottleneck", "label": "4. 瓶颈可视化定位", "done": s4_n > 0, "completed": s4_n > 0, "artifactCount": s4_n},
        {"id": "optimize", "label": "5. 算法合成与协同寻优", "done": s5_n > 0, "completed": s5_n > 0, "artifactCount": s5_n},
        {"id": "verify", "label": "6. 对抗验证与泛化审计", "done": s6_n > 0, "completed": s6_n > 0, "artifactCount": s6_n},
        {"id": "review", "label": "7. 人工科研审核门禁", "done": s7_n > 0 or rev_info.get("storeVersion", 0) > 0, "completed": s7_n > 0 or rev_info.get("storeVersion", 0) > 0, "artifactCount": s7_n},
        {"id": "delivery", "label": "8. 发表级出图与交付", "done": s8_n > 0, "completed": s8_n > 0, "artifactCount": s8_n},
    ]

    latest_diag = None
    diag_files = sorted(out_root.glob("bottleneck/*/bottleneck_diagnosis.json"), key=lambda p: p.stat().st_mtime, reverse=True)
    if diag_files:
        try:
            d_obj = json.loads(diag_files[0].read_text(encoding="utf-8"))
            latest_diag = {
                "path": portable_path(diag_files[0]),
                "algorithm": d_obj.get("algorithm"),
                "headline": d_obj.get("headline"),
                "waterfall": d_obj.get("waterfall"),
                "rootCauseCard": d_obj.get("root_cause_card"),
                "contractSha256": d_obj.get("contract_sha256"),
            }
        except Exception:
            latest_diag = None

    return {
        "projectRoot": str(get_project_root()),
        "outputRoot": str(out_root),
        "outputsRoot": str(out_root),
        "stages": stages,
        "latestDiagnosis": latest_diag,
        "countsByCategory": counts_by_dir,
        "artifacts": artifacts,
        "reviews": rev_info["reviews"],
        "pendingReviewCount": int(rev_sum.get("candidate", 0)),
        "activeCardCount": int(rev_sum.get("active", 0)),
        "totalCardCount": int(rev_sum.get("total", 0)),
        "storeVersion": rev_info["storeVersion"],
        "versions": rev_info["versions"],
    }


def preview_artifact(rel_path: str, offset: int = 0, limit: int = 50) -> dict[str, Any]:
    target = resolve_output_path(rel_path)
    if not target.is_file():
        raise FileNotFoundError(f"产物不存在：{rel_path}")
    ext = target.suffix.lower()
    size = target.stat().st_size
    if ext in (".png", ".svg", ".jpg", ".jpeg", ".webp"):
        return {"kind": "image", "name": target.name, "path": portable_path(target), "size": size, "bytes": size}
    if ext == ".csv":
        dict_rows: list[dict[str, str]] = []
        headers: list[str] = []
        total = 0
        with target.open(encoding="utf-8", errors="replace", newline="") as f:
            reader = csv.reader(f)
            headers = next(reader, [])
            for idx, r in enumerate(reader):
                total += 1
                if offset <= idx < offset + limit:
                    dict_rows.append({h: (r[i] if i < len(r) else "") for i, h in enumerate(headers)})
        return {
            "kind": "table",
            "name": target.name,
            "path": portable_path(target),
            "size": size,
            "headers": headers,
            "columns": headers,
            "rows": dict_rows,
            "totalRows": total,
            "offset": offset,
            "limit": limit,
        }
    raw = target.read_text(encoding="utf-8", errors="replace")
    truncated = len(raw) > 80_000
    return {
        "kind": "markdown" if ext == ".md" else ("json" if ext == ".json" else "text"),
        "name": target.name,
        "path": portable_path(target),
        "size": size,
        "bytes": size,
        "truncated": truncated,
        "content": raw[:80_000],
    }


def _parse_json_args(args_str: str | None, args_file: str | None, args_base64: str | None) -> dict[str, Any]:
    if args_file:
        return json.loads(Path(args_file).read_text(encoding="utf-8"))
    if args_base64:
        return json.loads(base64.b64decode(args_base64).decode("utf-8"))
    if args_str:
        return json.loads(args_str)
    return {}


def main() -> int:
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("check-env")
    sub.add_parser("tools")
    sub.add_parser("workspace-status")

    p_run = sub.add_parser("run")
    p_run.add_argument("--tool", required=True)
    p_run.add_argument("--args", default=None)
    p_run.add_argument("--args-file", default=None)
    p_run.add_argument("--args-base64", default=None)

    sub.add_parser("list-reviews")
    p_gr = sub.add_parser("get-review")
    p_gr.add_argument("--file-id", required=True)

    p_mc = sub.add_parser("mutate-card")
    p_mc.add_argument("--card-id", required=True)
    p_mc.add_argument("--status", required=True)
    p_mc.add_argument("--sha256", default="")
    p_mc.add_argument("--note", default="")

    p_rb = sub.add_parser("rollback-kb")
    p_rb.add_argument("--snapshot", required=True)
    p_rb.add_argument("--sha256", default="")

    p_prev = sub.add_parser("preview-artifact")
    p_prev.add_argument("--path", required=True)
    p_prev.add_argument("--offset", type=int, default=0)
    p_prev.add_argument("--limit", type=int, default=50)

    a = p.parse_args()
    try:
        if a.cmd == "check-env":
            out = check_environment()
        elif a.cmd == "tools":
            out = list_tool_schemas()
        elif a.cmd == "workspace-status":
            out = workspace_status()
        elif a.cmd == "run":
            parsed = _parse_json_args(a.args, a.args_file, a.args_base64)
            out = run_tool(a.tool, parsed)
        elif a.cmd == "list-reviews":
            out = reviews.list_reviews()
        elif a.cmd == "get-review":
            out = reviews.get_review(a.file_id)
        elif a.cmd == "mutate-card":
            out = reviews.mutate_card_status(a.card_id, a.status, a.sha256, note=a.note)
        elif a.cmd == "rollback-kb":
            out = reviews.rollback_store(a.snapshot, a.sha256)
        elif a.cmd == "preview-artifact":
            out = preview_artifact(a.path, a.offset, a.limit)
        else:
            raise ValueError(f"Unknown command: {a.cmd}")
        print(json.dumps(out, ensure_ascii=False))
        return 0
    except reviews.ReviewConflict as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 49
    except Exception as exc:
        print(json.dumps({"error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
