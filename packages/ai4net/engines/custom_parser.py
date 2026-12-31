"""Multi-format custom CCL algorithm importer (DSL v2 JSON, DSL v1 legacy JSON, MSCCL XML, Schedule CSV)."""

from __future__ import annotations

import csv
import io
import json
from pathlib import Path
import sys
from typing import Any
import xml.etree.ElementTree as ET

PACKAGE_ROOT = Path(__file__).resolve().parents[1]
if str(PACKAGE_ROOT) not in sys.path:
    sys.path.insert(0, str(PACKAGE_ROOT))

from bench.dag import decode as decode_candidate, from_legacy, make_task
from storage_paths import resolve_output_path


def _parse_msccl_xml(xml_text: str, op: str, n: int, input_bytes: int) -> dict[str, Any]:
    """Parse MSCCL XML (<algo><gpu id=...><tb ...><step s=... type=... srcbuf=... dstbuf=.../></tb></gpu></algo>) into DSL v2 DAG."""
    root = ET.fromstring(xml_text.strip())
    nchunks = int(root.attrib.get("nchunksperloop", "1") or "1")
    chunk_bytes = max(64, int(input_bytes // max(1, nchunks)))

    # Collect per-step transfers from <gpu id="src"><tb send="dst"><step s="k" type="s|rcs|..." .../>
    stages_map: dict[int, list[dict[str, Any]]] = {}
    for gpu in root.findall(".//gpu"):
        gid = int(gpu.attrib.get("id", "0"))
        for tb in gpu.findall("tb"):
            send_peer = int(tb.attrib.get("send", "-1"))
            for step in tb.findall("step"):
                stype = (step.attrib.get("type") or "").lower()
                if stype in ("s", "rcs", "cpy_s", "send") and send_peer >= 0 and send_peer != gid:
                    s_idx = int(step.attrib.get("s", "0"))
                    cnt = int(step.attrib.get("cnt", "1") or "1")
                    src_off = int(step.attrib.get("srcoff", "0") or "0")
                    stages_map.setdefault(s_idx, []).append({
                        "src": gid,
                        "dst": send_peer,
                        "data": [src_off % max(1, n)],
                        "bytes": chunk_bytes * cnt,
                    })

    if not stages_map:
        raise ValueError("MSCCL XML 中未解析到有效的发送步（type='s'/'rcs' 且 send>=0）。")

    ordered_keys = sorted(stages_map.keys())
    stage_flows = []
    stage_deps: dict[str, list[int]] = {}
    for i, sk in enumerate(ordered_keys):
        stage_flows.append([
            {"src": f["src"], "dst": f["dst"], "bytes": f["bytes"], "data": f["data"], "merge": "union"}
            for f in stages_map[sk]
        ])
        stage_deps[str(i)] = [i - 1] if i > 0 else []
    return {
        "execution": "dependency_dag",
        "algorithm": "custom_msccl_xml",
        "op": op,
        "n": n,
        "input_bytes": input_bytes,
        "stage_dependencies": stage_deps,
        "stages": stage_flows,
        "source_format": "msccl_xml",
    }


def _parse_csv_schedule(csv_text: str, op: str, n: int, input_bytes: int) -> dict[str, Any]:
    """Parse CSV/TSV transfer schedule: stage,src,dst,bytes[,chunk] or src,dst,bytes."""
    lines = [ln.strip() for ln in csv_text.strip().splitlines() if ln.strip() and not ln.strip().startswith("#")]
    if not lines:
        raise ValueError("自定义 CSV 调度表为空。")
    delimiter = "\t" if "\t" in lines[0] else ","
    reader = csv.reader(io.StringIO("\n".join(lines)), delimiter=delimiter)
    rows = list(reader)
    # Detect header
    header = [c.strip().lower() for c in rows[0]]
    has_header = any(h in ("src", "dst", "stage", "bytes") for h in header)
    data_rows = rows[1:] if has_header else rows

    stages_map: dict[int, list[dict[str, Any]]] = {}
    for idx, r in enumerate(data_rows):
        if len(r) < 3:
            continue
        if has_header:
            row_d = {header[i]: r[i].strip() for i in range(min(len(header), len(r)))}
            st = int(row_d.get("stage", "0") or "0")
            src = int(row_d["src"])
            dst = int(row_d["dst"])
            b = int(row_d.get("bytes", str(input_bytes)))
            chunk = int(row_d.get("chunk", str(src % max(1, n))))
        else:
            if len(r) >= 4:
                st, src, dst, b = int(r[0]), int(r[1]), int(r[2]), int(r[3])
                chunk = int(r[4]) if len(r) >= 5 else (src % max(1, n))
            else:
                st, src, dst, b = 0, int(r[0]), int(r[1]), int(r[2])
                chunk = src % max(1, n)
        if src == dst or b <= 0:
            continue
        stages_map.setdefault(st, []).append({"src": src, "dst": dst, "data": [chunk], "bytes": b})

    if not stages_map:
        raise ValueError("CSV 调度表中未找到有效的 (src, dst, bytes) 传输行。")

    ordered = sorted(stages_map.keys())
    stage_flows = []
    stage_deps: dict[str, list[int]] = {}
    for i, sk in enumerate(ordered):
        stage_flows.append([
            {"src": f["src"], "dst": f["dst"], "bytes": f["bytes"], "data": f["data"], "merge": "union"}
            for f in stages_map[sk]
        ])
        stage_deps[str(i)] = [i - 1] if i > 0 else []
    return {
        "execution": "dependency_dag",
        "algorithm": "custom_schedule_csv",
        "op": op,
        "n": n,
        "input_bytes": input_bytes,
        "stage_dependencies": stage_deps,
        "stages": stage_flows,
        "source_format": "schedule_csv",
    }


def parse_custom_ccl_algorithm(
    raw_text: str | None = None,
    file_path: str | None = None,
    op: str = "allgather",
    n: int = 8,
    input_bytes: int = 262_144,
    topology_kind: str = "leaf_spine",
    scenario_name: str = "base",
    bw_gbps: int = 100,
    pieces: int = 1,
) -> dict[str, Any]:
    """Auto-detect and normalize user-uploaded DSL v2 JSON, DSL v1 JSON, MSCCL XML, or CSV schedule."""
    if raw_text is None and file_path:
        p = resolve_output_path(file_path)
        raw_text = p.read_text(encoding="utf-8")
    if not raw_text or not raw_text.strip():
        raise ValueError("必须提供自定义算法文本（custom_algorithm_text）或文件路径（custom_algorithm_path）。")

    stripped = raw_text.strip()
    task = make_task(op, n, input_bytes, topology_kind, pieces, scenario_name=scenario_name, bw=bw_gbps)

    if stripped.startswith("<"):
        fmt = "msccl_xml"
        plan = _parse_msccl_xml(stripped, op=op, n=n, input_bytes=input_bytes)
    elif stripped.startswith("{") or stripped.startswith("["):
        obj = json.loads(stripped)
        if isinstance(obj, list):
            # Treat list of transfer dicts as single-stage schedule
            obj = {"stages": [obj]}
        if obj.get("execution") == "dependency_dag":
            fmt = "dsl_v2_json"
            try:
                plan = decode_candidate(json.dumps(obj), task)
            except Exception:
                plan = obj
        else:
            fmt = "dsl_v1_legacy_json"
            try:
                plan = decode_candidate(json.dumps(from_legacy(obj)), task)
            except Exception:
                plan = from_legacy(obj)
    else:
        fmt = "schedule_csv"
        plan = _parse_csv_schedule(stripped, op=op, n=n, input_bytes=input_bytes)

    stages = plan.get("stages", [])
    total_transfers = 0
    total_bytes = 0
    for st in stages:
        trs = st.get("transfers", st) if isinstance(st, dict) else (st if isinstance(st, list) else [])
        total_transfers += len(trs)
        for tr in trs:
            if isinstance(tr, dict):
                total_bytes += int(tr.get("bytes", 0))

    return {
        "format": fmt,
        "plan": plan,
        "summary": {
            "format": fmt,
            "stages": len(stages),
            "transfers": total_transfers,
            "total_bytes": total_bytes,
        },
    }
