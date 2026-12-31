"""AI4Network native simulation & exact solver sidecar (Ubuntu 24.04 + mounted SimAI ns-3).

Listens on 127.0.0.1:7020 inside `compose.yaml` (`network_mode: host`), serving:
  - GET  /healthz
  - POST /sim/replay       (serial stage-barrier CCL replay)
  - POST /sim/replay-dag   (2D-DAG dependency-completion CCL replay, BENCH_DAG_V1)
  - POST /sim/replay-flow  (general RDMA transport flow replay, AI4NET_FLOW_V1, 5 CC modes + 5 monitors)
  - POST /solver/synthesize (HiGHS MILP / OR-Tools CP-SAT / Z3 / official MSCCL-SCCL)
"""

from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import csv
import importlib.metadata
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import time
from typing import Any

from fastapi import Depends, FastAPI, Header, HTTPException
from pydantic import BaseModel, Field

ROOT = Path(__file__).resolve().parent
BIN_DIR = Path(os.environ.get("AI4NET_BIN_DIR", "/opt/ai4net-bin")).resolve()
SIMAI_DIR = Path(os.environ.get("AI4NET_SIMAI_DIR", "/opt/SimAI")).resolve()
TMP_BASE = Path(os.environ.get("AI4NET_SIM_TMP", "/tmp/ai4net-sim")).resolve()
TMP_BASE.mkdir(parents=True, exist_ok=True)
AUTH_TOKEN = os.environ.get("AI4NET_SIM_TOKEN", "").strip()
MAX_WORKERS = max(1, int(os.environ.get("AI4NET_SIM_WORKERS", "4")))

import sys
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from bench.dag_backend import write_dag_schedule
from bench.topology import export as export_topology, from_description as topology_from_description

EXECUTOR = ThreadPoolExecutor(max_workers=MAX_WORKERS)
app = FastAPI(title="AI4Network SimAI/ns-3 Sidecar", version="1.0.0")

CC_MODE_NAMES = {
    1: "dcqcn",
    3: "hpcc",
    7: "timely",
    8: "dctcp",
    10: "hpcc_pint",
    11: "swift",
    12: "poseidon",
    13: "bolt",
    14: "aeolus",
    15: "bfc",
    99: "custom_cc",
}

LB_MODE_NAMES = {
    0: "ecmp",
    1: "wcmp",
    2: "flowlet",
    3: "drill",
    4: "packet_spray",
    5: "po2c",
    6: "reps",
}


def verify_auth(authorization: str | None = Header(default=None)) -> None:
    if not AUTH_TOKEN:
        return
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing Bearer token")
    token = authorization[7:].strip()
    if token != AUTH_TOKEN:
        raise HTTPException(status_code=403, detail="Invalid Bearer token")


def _probe_binary(name: str, expected: str | None = None) -> dict[str, Any]:
    path = BIN_DIR / name
    if not path.is_file():
        return {"available": False, "path": str(path)}
    if expected is None:
        return {"available": True, "path": str(path)}
    try:
        r = subprocess.run([str(path), "--capabilities"], capture_output=True, text=True, timeout=5)
        cap = r.stdout.strip()
        return {"available": r.returncode == 0 and cap == expected, "path": str(path), "capability": cap}
    except Exception as exc:
        return {"available": False, "path": str(path), "error": str(exc)}


def _available_solvers() -> dict[str, dict[str, Any]]:
    solvers: dict[str, dict[str, Any]] = {}
    for key, pkg in [
        ("highs_milp", "scipy"),
        ("cp_sat", "ortools"),
        ("z3", "z3-solver"),
        ("official_sccl", "msccl"),
    ]:
        try:
            ver = importlib.metadata.version(pkg)
            solvers[key] = {"available": True, "package": pkg, "version": ver}
        except importlib.metadata.PackageNotFoundError:
            solvers[key] = {"available": False, "package": pkg}
    return solvers


def _write_network_conf(
    folder: Path,
    overrides: dict[str, Any] | None = None,
    enable_monitors: bool = False,
) -> Path:
    """Generate a self-contained SimAI ns-3 network.conf with configurable CC/ECN/PFC & monitors."""
    base_cfg = SIMAI_DIR / "astra-sim-alibabacloud/inputs/config/SimAI.conf"
    if base_cfg.is_file():
        lines = base_cfg.read_text(encoding="utf-8", errors="ignore").splitlines()
    else:
        lines = [
            "ENABLE_QCN 1",
            "USE_DYNAMIC_PFC_THRESHOLD 1",
            "PACKET_PAYLOAD_SIZE 1000",
            "TOPOLOGY_FILE topology.txt",
            "FLOW_FILE flow.txt",
            "TRACE_FILE trace.txt",
            "TRACE_OUTPUT_FILE mix.tr",
            "FCT_OUTPUT_FILE fct_output_file.txt",
            "PFC_OUTPUT_FILE pfc_output_file.txt",
            "SIMULATOR_STOP_TIME 4.00",
            "CC_MODE 1",
            "ALPHA_RESUME_INTERVAL 1",
            "RATE_DECREASE_INTERVAL 4",
            "CLAMP_TARGET_RATE 0",
            "RP_TIMER 900",
            "EWMA_GAIN 0.00390625",
            "FAST_RECOVERY_TIMES 1",
            "RATE_AI 50Mb/s",
            "RATE_HAI 100Mb/s",
            "MIN_RATE 100Mb/s",
            "DCTCP_RATE_AI 1000Mb/s",
            "ERROR_RATE_PER_LINK 0.0000",
            "L2_CHUNK_SIZE 4000",
            "L2_ACK_INTERVAL 1",
            "L2_BACK_TO_ZERO 0",
            "HAS_WIN 1",
            "GLOBAL_T 1",
            "MI_THRESH 0",
            "VAR_WIN 1",
            "FAST_REACT 1",
            "U_TARGET 0.95",
            "INT_MULTI 1",
            "RATE_BOUND 1",
            "ACK_HIGH_PRIO 0",
            "LINK_DOWN 0 0 0",
            "ENABLE_TRACE 0",
            "KMAX_MAP 2 100000000000 400 400000000000 1600",
            "KMIN_MAP 2 100000000000 100 400000000000 400",
            "PMAX_MAP 2 100000000000 0.2 400000000000 0.2",
            "BUFFER_SIZE 32",
            "QLEN_MON_FILE qlen_mon.csv",
            "BW_MON_FILE bw_mon.csv",
            "RATE_MON_FILE rate_mon.csv",
            "CNP_MON_FILE cnp_mon.csv",
            "MON_START 0",
            "MON_END 2000000",
            "QP_MON_INTERVAL 10",
            "BW_MON_INTERVAL 10",
            "QLEN_MON_INTERVAL 10",
        ]

    # Always pin file paths inside the isolated run folder.
    (folder / "trace.txt").write_text("0\n", encoding="utf-8")
    pinned: dict[str, str] = {
        "TOPOLOGY_FILE": str(folder / "topology.txt"),
        "FLOW_FILE": str(folder / "flow.txt"),
        "TRACE_FILE": str(folder / "trace.txt"),
        "TRACE_OUTPUT_FILE": str(folder / "trace_out.tr"),
        "FCT_OUTPUT_FILE": str(folder / "fct_output_file.txt"),
        "PFC_OUTPUT_FILE": str(folder / "pfc_output_file.txt"),
        "QLEN_MON_FILE": str(folder / "qlen_mon.csv"),
        "BW_MON_FILE": str(folder / "bw_mon.csv"),
        "RATE_MON_FILE": str(folder / "rate_mon.csv"),
        "CNP_MON_FILE": str(folder / "cnp_mon.csv"),
        "ENABLE_TRACE": "0",
    }
    if enable_monitors:
        pinned.setdefault("MON_START", "0")
        pinned.setdefault("MON_END", "2000000")
        pinned.setdefault("QP_MON_INTERVAL", "10")
        pinned.setdefault("BW_MON_INTERVAL", "10")
        pinned.setdefault("QLEN_MON_INTERVAL", "10")

    allowed_override_keys = {
        "CC_MODE",
        "ENABLE_QCN",
        "USE_DYNAMIC_PFC_THRESHOLD",
        "PACKET_PAYLOAD_SIZE",
        "ALPHA_RESUME_INTERVAL",
        "RATE_DECREASE_INTERVAL",
        "CLAMP_TARGET_RATE",
        "RP_TIMER",
        "EWMA_GAIN",
        "FAST_RECOVERY_TIMES",
        "RATE_AI",
        "RATE_HAI",
        "MIN_RATE",
        "DCTCP_RATE_AI",
        "ERROR_RATE_PER_LINK",
        "HAS_WIN",
        "GLOBAL_T",
        "MI_THRESH",
        "VAR_WIN",
        "FAST_REACT",
        "U_TARGET",
        "INT_MULTI",
        "RATE_BOUND",
        "ACK_HIGH_PRIO",
        "MULTI_RATE",
        "SAMPLE_FEEDBACK",
        "PINT_LOG_BASE",
        "PINT_PROB",
        "KMAX_MAP",
        "KMIN_MAP",
        "PMAX_MAP",
        "BUFFER_SIZE",
        "PAUSE_TIME",
        "MON_START",
        "MON_END",
        "QP_MON_INTERVAL",
        "BW_MON_INTERVAL",
        "QLEN_MON_INTERVAL",
    }
    if overrides:
        for k, v in overrides.items():
            ku = str(k).strip().upper()
            if ku in allowed_override_keys and v is not None:
                pinned[ku] = str(v)

    seen_keys: set[str] = set()
    out_lines: list[str] = []
    for raw in lines:
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        key = stripped.split()[0]
        if key in pinned:
            out_lines.append(f"{key} {pinned[key]}")
            seen_keys.add(key)
        else:
            out_lines.append(stripped)
    for k, v in pinned.items():
        if k not in seen_keys:
            out_lines.append(f"{k} {v}")

    # Name config file "config.csv" so common.h::get_output_file_name() keeps ".csv"
    # on QLEN_MON_FILE / BW_MON_FILE / RATE_MON_FILE / CNP_MON_FILE.
    conf_path = folder / "config.csv"
    conf_path.write_text("\n".join(out_lines) + "\n", encoding="utf-8")
    return conf_path


def _percentile(sorted_vals: list[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return float(sorted_vals[0])
    idx = (len(sorted_vals) - 1) * (pct / 100.0)
    lo = math.floor(idx)
    hi = math.ceil(idx)
    if lo == hi:
        return float(sorted_vals[lo])
    frac = idx - lo
    return float(sorted_vals[lo] * (1.0 - frac) + sorted_vals[hi] * frac)


def _parse_fct_file(path: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    if not path.is_file():
        return rows
    for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 6:
            continue
        try:
            src, dst, sport, size, start_ns, end_ns = map(int, parts[:6])
            rows.append({
                "src": src,
                "dst": dst,
                "sport": sport,
                "bytes": size,
                "start_ns": start_ns,
                "end_ns": end_ns,
                "fct_ns": max(0, end_ns - start_ns),
            })
        except ValueError:
            continue
    return rows


def _parse_pfc_file(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {"pause_frames": 0, "resume_frames": 0, "total_pause_ns": 0, "affected_ports": []}
    pause_frames = 0
    resume_frames = 0
    active_since: dict[tuple[int, int], int] = {}
    total_pause_ns = 0
    ports: set[str] = set()
    for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        parts = line.split()
        if len(parts) < 5:
            continue
        try:
            t_ns, node_id, _ntype, if_idx, ptype = map(int, parts[:5])
        except ValueError:
            continue
        key = (node_id, if_idx)
        ports.add(f"node{node_id}:p{if_idx}")
        if ptype == 1:
            pause_frames += 1
            active_since.setdefault(key, t_ns)
        else:
            resume_frames += 1
            start = active_since.pop(key, None)
            if start is not None and t_ns >= start:
                total_pause_ns += t_ns - start
    return {
        "pause_frames": pause_frames,
        "resume_frames": resume_frames,
        "total_pause_ns": total_pause_ns,
        "affected_ports": sorted(ports)[:50],
    }


def _parse_qlen_file(path: Path, max_series: int = 200) -> dict[str, Any]:
    if not path.is_file():
        return {"samples": 0, "max_qlen_bytes": 0, "p95_qlen_bytes": 0.0, "p99_qlen_bytes": 0.0, "series": []}
    vals: list[float] = []
    by_time: dict[int, int] = {}
    with path.open(encoding="utf-8", errors="ignore") as f:
        reader = csv.reader(f)
        next(reader, None)
        for row in reader:
            if len(row) < 6:
                continue
            try:
                t = int(row[0].strip())
                qlen = int(row[4].strip())
            except ValueError:
                continue
            vals.append(float(qlen))
            if qlen > by_time.get(t, 0):
                by_time[t] = qlen
    if not vals:
        return {"samples": 0, "max_qlen_bytes": 0, "p95_qlen_bytes": 0.0, "p99_qlen_bytes": 0.0, "series": []}
    vals.sort()
    times = sorted(by_time.keys())
    step = max(1, len(times) // max_series)
    series = [{"time_ns": t, "max_qlen_bytes": by_time[t]} for t in times[::step]]
    return {
        "samples": len(vals),
        "max_qlen_bytes": int(vals[-1]),
        "mean_qlen_bytes": round(sum(vals) / len(vals), 2),
        "p95_qlen_bytes": round(_percentile(vals, 95.0), 2),
        "p99_qlen_bytes": round(_percentile(vals, 99.0), 2),
        "series": series,
    }


def _parse_bw_file(path: Path, max_series: int = 200) -> dict[str, Any]:
    if not path.is_file():
        return {"samples": 0, "jain_fairness": None, "per_port_avg_gbps": {}, "series": []}
    port_acc: dict[str, list[float]] = {}
    by_time: dict[int, float] = {}
    with path.open(encoding="utf-8", errors="ignore") as f:
        reader = csv.reader(f)
        next(reader, None)
        for row in reader:
            if len(row) < 4:
                continue
            try:
                t = int(row[0].strip())
                nid = int(row[1].strip())
                pid = int(row[2].strip())
                bw_bps = float(row[3].strip())
            except ValueError:
                continue
            gbps = bw_bps / 1e9 if bw_bps > 1e5 else bw_bps
            key = f"n{nid}:p{pid}"
            port_acc.setdefault(key, []).append(gbps)
            by_time[t] = by_time.get(t, 0.0) + gbps
    active_avgs = [sum(v) / len(v) for v in port_acc.values() if any(x > 0 for x in v)]
    jain = None
    max_min_ratio = None
    if active_avgs:
        s1 = sum(active_avgs)
        s2 = sum(x * x for x in active_avgs)
        jain = round((s1 * s1) / (len(active_avgs) * s2), 4) if s2 > 0 else 1.0
        nz = [x for x in active_avgs if x > 1e-6]
        if nz:
            max_min_ratio = round(max(nz) / min(nz), 3)
    per_port = {k: round(sum(v) / len(v), 3) for k, v in sorted(port_acc.items()) if any(x > 0 for x in v)}
    times = sorted(by_time.keys())
    step = max(1, len(times) // max_series)
    series = [{"time_ns": t, "aggregate_gbps": round(by_time[t], 3)} for t in times[::step]]
    return {
        "samples": sum(len(v) for v in port_acc.values()),
        "active_ports": len(active_avgs),
        "jain_fairness": jain,
        "max_min_ratio": max_min_ratio,
        "per_port_avg_gbps": dict(list(per_port.items())[:80]),
        "series": series,
    }


def _parse_cnp_rate_files(rate_path: Path, cnp_path: Path, max_series: int = 200) -> dict[str, Any]:
    rate_series: list[dict[str, Any]] = []
    if rate_path.is_file():
        by_t: dict[int, list[float]] = {}
        with rate_path.open(encoding="utf-8", errors="ignore") as f:
            reader = csv.reader(f)
            next(reader, None)
            for row in reader:
                if len(row) < 7:
                    continue
                try:
                    t = int(row[0].strip())
                    r_bps = float(row[6].strip())
                except ValueError:
                    continue
                by_t.setdefault(t, []).append(r_bps / 1e9 if r_bps > 1e5 else r_bps)
        times = sorted(by_t.keys())
        step = max(1, len(times) // max_series)
        for t in times[::step]:
            arr = by_t[t]
            rate_series.append({
                "time_ns": t,
                "mean_qp_gbps": round(sum(arr) / len(arr), 3),
                "min_qp_gbps": round(min(arr), 3),
                "max_qp_gbps": round(max(arr), 3),
            })

    total_cnp = 0
    cnp_by_t: dict[int, int] = {}
    if cnp_path.is_file():
        with cnp_path.open(encoding="utf-8", errors="ignore") as f:
            reader = csv.reader(f)
            next(reader, None)
            for row in reader:
                if len(row) < 7:
                    continue
                try:
                    t = int(row[0].strip())
                    cnt = int(row[6].strip())
                except ValueError:
                    continue
                cnp_by_t[t] = cnp_by_t.get(t, 0) + cnt
        if cnp_by_t:
            total_cnp = max(cnp_by_t.values())
    return {
        "total_cnp_packets": total_cnp,
        "rate_series": rate_series,
    }


def _summarize_fcts(fct_rows: list[dict[str, Any]], nominal_bw_gbps: float = 100.0) -> dict[str, Any]:
    if not fct_rows:
        return {"count": 0}
    fcts = sorted(float(r["fct_ns"]) for r in fct_rows)
    total_bytes = sum(int(r["bytes"]) for r in fct_rows)
    t_start = min(int(r["start_ns"]) for r in fct_rows)
    t_end = max(int(r["end_ns"]) for r in fct_rows)
    makespan_ns = max(1, t_end - t_start)
    agg_goodput_gbps = (total_bytes * 8.0) / float(makespan_ns)
    slowdowns: list[float] = []
    for r in fct_rows:
        ideal_ns = max(1000.0, (float(r["bytes"]) * 8.0) / max(1.0, nominal_bw_gbps))
        slowdowns.append(float(r["fct_ns"]) / ideal_ns)
    slowdowns.sort()
    return {
        "count": len(fct_rows),
        "total_bytes": total_bytes,
        "makespan_ns": makespan_ns,
        "aggregate_goodput_gbps": round(agg_goodput_gbps, 3),
        "min_fct_ns": int(fcts[0]),
        "mean_fct_ns": round(sum(fcts) / len(fcts), 2),
        "p50_fct_ns": round(_percentile(fcts, 50.0), 2),
        "p95_fct_ns": round(_percentile(fcts, 95.0), 2),
        "p99_fct_ns": round(_percentile(fcts, 99.0), 2),
        "p999_fct_ns": round(_percentile(fcts, 99.9), 2),
        "max_fct_ns": int(fcts[-1]),
        "mean_slowdown": round(sum(slowdowns) / len(slowdowns), 3),
        "p99_slowdown": round(_percentile(slowdowns, 99.0), 3),
    }


class ReplayDagReq(BaseModel):
    topology: dict[str, Any]
    plan: dict[str, Any]
    launch_ns: int = 6000
    timeout: int = Field(default=120, ge=5, le=600)
    network_overrides: dict[str, Any] | None = None
    enable_monitors: bool = False
    lb_mode: str = "ecmp"
    flowlet_gap_us: float = Field(default=50.0, gt=0.0, le=50000.0)
    ecmp_seed: int | None = None
    cc_params: dict[str, Any] | None = None
    link_down: list[int] | None = None


class ReplaySerialReq(BaseModel):
    topology: dict[str, Any]
    plan: dict[str, Any]
    launch_ns: int = 6000
    timeout: int = Field(default=120, ge=5, le=600)
    inflight_link_down: list[int] | None = None
    network_overrides: dict[str, Any] | None = None


class FlowItem(BaseModel):
    start_ns: int = Field(ge=0)
    src: int = Field(ge=0)
    dst: int = Field(ge=0)
    bytes: int = Field(gt=0)
    pg: int = Field(default=3, ge=0, le=7)
    sport: int = Field(default=0, ge=0, le=65535)


class ReplayFlowReq(BaseModel):
    topology: dict[str, Any]
    flows: list[FlowItem]
    cc_mode: int = Field(default=1)
    network_overrides: dict[str, Any] | None = None
    stop_ms: float = Field(default=2000.0, gt=0.0, le=60000.0)
    ecmp_seed: int | None = None
    lb_mode: str = "ecmp"
    flowlet_gap_us: float = Field(default=50.0, gt=0.0, le=50000.0)
    cc_params: dict[str, Any] | None = None
    link_down: list[int] | None = None  # [us, node_a, node_b]
    enable_monitors: bool = True
    timeout: int = Field(default=120, ge=5, le=600)


class SolverReq(BaseModel):
    topology: dict[str, Any]
    input_bytes: int = Field(gt=0)
    backend: str = Field(default="cp_sat")  # highs_milp | cp_sat | z3 | official_sccl
    budget_s: float = Field(default=15.0, gt=0.5, le=300.0)


def _format_cc_params(cc_params: dict[str, Any] | None) -> str:
    if not cc_params:
        return ""
    parts = []
    for k, v in cc_params.items():
        if v is not None:
            parts.append(f"{k}={v}")
    return ",".join(parts)


def _parse_lb_stats(path: Path) -> dict[str, Any]:
    if not path.is_file():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}


def _exec_replay_dag(req: ReplayDagReq) -> dict[str, Any]:
    binary = BIN_DIR / "simai-replay-dag"
    if not binary.is_file():
        raise RuntimeError(f"simai-replay-dag not found at {binary}")
    tmp_dir = Path(tempfile.mkdtemp(prefix="dag-", dir=TMP_BASE))
    started = time.monotonic()
    try:
        topo = topology_from_description(req.topology)
        export_topology(topo, tmp_dir / "topology.txt")
        write_dag_schedule(req.plan, tmp_dir / "schedule_dag.txt")
        overrides = dict(req.network_overrides or {})
        cc_val = int(overrides.get("CC_MODE", 1))
        if cc_val in (3, 10):
            overrides.setdefault("HAS_WIN", "1")
            overrides.setdefault("VAR_WIN", "1")
            overrides.setdefault("GLOBAL_T", "1")
            overrides.setdefault("FAST_REACT", "1")
            overrides.setdefault("U_TARGET", "0.95")
            overrides.setdefault("INT_MULTI", "1")
            overrides.setdefault("MI_THRESH", "5")
        if cc_val == 10:
            overrides.setdefault("PINT_LOG_BASE", "1.005")
        conf_path = _write_network_conf(tmp_dir, overrides, enable_monitors=req.enable_monitors)
        cmd = [
            str(binary),
            str(tmp_dir / "topology.txt"),
            str(conf_path),
            str(tmp_dir / "schedule_dag.txt"),
            str(req.launch_ns),
        ]
        if req.lb_mode and req.lb_mode != "ecmp":
            cmd += ["--lb-mode", str(req.lb_mode), "--flowlet-gap-us", str(req.flowlet_gap_us)]
        if req.ecmp_seed is not None:
            cmd += ["--ecmp-seed", str(req.ecmp_seed)]
        cc_p_str = _format_cc_params(req.cc_params)
        if cc_p_str:
            cmd += ["--cc-params", cc_p_str]
        if req.enable_monitors:
            cmd += ["--monitors"]
        if req.link_down and len(req.link_down) == 3:
            cmd += ["--link-down", str(req.link_down[0]), str(req.link_down[1]), str(req.link_down[2])]
        r = subprocess.run(cmd, cwd=tmp_dir, capture_output=True, text=True, errors="replace", timeout=req.timeout)
        m = re.search(r"BENCH_DAG_RESULT completed=(\d+) expected=(\d+) duration_ns=(\d+)", r.stdout)
        status = "completed" if (r.returncode == 0 and m and int(m[1]) == int(m[2]) > 0) else "failed"
        fct_txt = (tmp_dir / "fct_output_file.txt").read_text(encoding="utf-8", errors="ignore") if (tmp_dir / "fct_output_file.txt").is_file() else ""
        fct_rows = _parse_fct_file(tmp_dir / "fct_output_file.txt")
        qp_map_csv = (tmp_dir / "qp_map.csv").read_text(encoding="utf-8", errors="ignore") if (tmp_dir / "qp_map.csv").is_file() else ""
        dag_events_csv = (tmp_dir / "dag_stage_events.csv").read_text(encoding="utf-8", errors="ignore") if (tmp_dir / "dag_stage_events.csv").is_file() else ""
        res: dict[str, Any] = {
            "backend": "SimAI_ns3_RDMA_dependency_DAG",
            "execution": "dependency_dag",
            "lb_mode": req.lb_mode,
            "cc_mode": cc_val,
            "status": status,
            "returncode": r.returncode,
            "wall_s": round(time.monotonic() - started, 4),
            "launch_latency_ns": req.launch_ns,
            "stdout_tail": r.stdout[-4000:],
            "stderr_tail": r.stderr[-4000:],
            "fct_output_txt": fct_txt,
            "qp_map_csv": qp_map_csv,
            "dag_stage_events_csv": dag_events_csv,
            "fct_rows": fct_rows,
            "fct_summary": _summarize_fcts(fct_rows, float(topo.get("bw_gbps", 100))),
            "pfc": _parse_pfc_file(tmp_dir / "pfc_output_file.txt"),
            "lb_stats": _parse_lb_stats(tmp_dir / "lb_stats.json"),
        }
        if status == "completed" and m:
            res.update(completed=int(m[1]), expected=int(m[2]), duration_ns=int(m[3]))
        else:
            res["error"] = "DAG replay did not complete all expected QPs"
        if req.enable_monitors:
            res["telemetry"] = {
                "qlen": _parse_qlen_file(tmp_dir / "qlen_mon.csv"),
                "bw": _parse_bw_file(tmp_dir / "bw_mon.csv"),
                "cnp_rate": _parse_cnp_rate_files(tmp_dir / "rate_mon.csv", tmp_dir / "cnp_mon.csv"),
            }
        return res
    except subprocess.TimeoutExpired:
        return {"status": "timeout", "error": f"DAG replay timed out after {req.timeout}s", "wall_s": round(time.monotonic() - started, 4)}
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _exec_replay_serial(req: ReplaySerialReq) -> dict[str, Any]:
    binary = BIN_DIR / "simai-replay"
    if not binary.is_file():
        raise RuntimeError(f"simai-replay not found at {binary}")
    tmp_dir = Path(tempfile.mkdtemp(prefix="ser-", dir=TMP_BASE))
    started = time.monotonic()
    try:
        topo = topology_from_description(req.topology)
        export_topology(topo, tmp_dir / "topology.txt")
        lines = []
        for idx, stage in enumerate(req.plan.get("stages", [])):
            # Coalesce (src, dst) per stage
            pairs: dict[tuple[int, int], int] = {}
            for f in stage:
                k = (int(f["src"]), int(f["dst"]))
                pairs[k] = pairs.get(k, 0) + int(f["bytes"])
            for (s, d), b in sorted(pairs.items()):
                lines.append(f"{idx} {s} {d} {b}")
        (tmp_dir / "schedule.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
        conf_path = _write_network_conf(tmp_dir, req.network_overrides, enable_monitors=False)
        cmd = [
            str(binary),
            str(tmp_dir / "topology.txt"),
            str(conf_path),
            str(tmp_dir / "schedule.txt"),
            str(req.launch_ns),
        ]
        if req.inflight_link_down and len(req.inflight_link_down) == 3:
            cmd += [str(x) for x in req.inflight_link_down]
        r = subprocess.run(cmd, cwd=tmp_dir, capture_output=True, text=True, errors="replace", timeout=req.timeout)
        m = re.search(r"BENCH_RESULT completed=(\d+) expected=(\d+) duration_ns=(\d+)", r.stdout)
        status = "completed" if (r.returncode == 0 and m and int(m[1]) == int(m[2]) > 0) else "failed"
        fct_rows = _parse_fct_file(tmp_dir / "fct_output_file.txt")
        res: dict[str, Any] = {
            "backend": "SimAI_ns3_RDMA_serial",
            "status": status,
            "returncode": r.returncode,
            "wall_s": round(time.monotonic() - started, 4),
            "stdout_tail": r.stdout[-4000:],
            "stderr_tail": r.stderr[-4000:],
            "fct_rows": fct_rows,
            "fct_summary": _summarize_fcts(fct_rows, float(topo.get("bw_gbps", 100))),
            "pfc": _parse_pfc_file(tmp_dir / "pfc_output_file.txt"),
        }
        if status == "completed" and m:
            res.update(completed=int(m[1]), expected=int(m[2]), duration_ns=int(m[3]))
        return res
    except subprocess.TimeoutExpired:
        return {"status": "timeout", "error": f"Serial replay timed out after {req.timeout}s", "wall_s": round(time.monotonic() - started, 4)}
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _exec_replay_flow(req: ReplayFlowReq) -> dict[str, Any]:
    binary = BIN_DIR / "simai-replay-flow"
    if not binary.is_file():
        raise RuntimeError(f"simai-replay-flow not found at {binary}")
    if req.cc_mode not in CC_MODE_NAMES:
        raise ValueError(f"Unsupported cc_mode={req.cc_mode}; allowed: {sorted(CC_MODE_NAMES)}")
    tmp_dir = Path(tempfile.mkdtemp(prefix="flow-", dir=TMP_BASE))
    started = time.monotonic()
    try:
        topo = topology_from_description(req.topology)
        export_topology(topo, tmp_dir / "topology.txt")
        flow_lines = ["# start_ns src dst bytes pg sport"]
        for fl in req.flows:
            flow_lines.append(f"{fl.start_ns} {fl.src} {fl.dst} {fl.bytes} {fl.pg} {fl.sport}")
        (tmp_dir / "flows.txt").write_text("\n".join(flow_lines) + "\n", encoding="utf-8")

        overrides = dict(req.network_overrides or {})
        overrides["CC_MODE"] = str(req.cc_mode)
        if req.cc_mode in (3, 10):
            overrides.setdefault("HAS_WIN", "1")
            overrides.setdefault("VAR_WIN", "1")
            overrides.setdefault("GLOBAL_T", "1")
            overrides.setdefault("FAST_REACT", "1")
            overrides.setdefault("U_TARGET", "0.95")
            overrides.setdefault("INT_MULTI", "1")
            overrides.setdefault("MI_THRESH", "5")
        if req.cc_mode == 10:
            # SimAI IntHeader::GetStaticSize() returns sizeof(pint)==2, so use 2-byte PINT encoding
            overrides.setdefault("PINT_LOG_BASE", "1.005")
        conf_path = _write_network_conf(tmp_dir, overrides, enable_monitors=req.enable_monitors)

        cmd = [
            str(binary),
            str(tmp_dir / "topology.txt"),
            str(conf_path),
            str(tmp_dir / "flows.txt"),
            "--stop-ms",
            str(req.stop_ms),
        ]
        if req.ecmp_seed is not None:
            cmd += ["--ecmp-seed", str(req.ecmp_seed)]
        if req.lb_mode and req.lb_mode != "ecmp":
            cmd += ["--lb-mode", str(req.lb_mode), "--flowlet-gap-us", str(req.flowlet_gap_us)]
        cc_p_str = _format_cc_params(req.cc_params)
        if cc_p_str:
            cmd += ["--cc-params", cc_p_str]
        if req.enable_monitors:
            cmd += ["--monitors"]
        if req.link_down and len(req.link_down) == 3:
            cmd += ["--link-down", str(req.link_down[0]), str(req.link_down[1]), str(req.link_down[2])]

        r = subprocess.run(cmd, cwd=tmp_dir, capture_output=True, text=True, errors="replace", timeout=req.timeout)
        m = re.search(r"AI4NET_FLOW_RESULT completed=(\d+) expected=(\d+) duration_ns=(\d+)", r.stdout)
        status = "completed" if (r.returncode == 0 and m and int(m[1]) == int(m[2]) > 0) else "failed"
        fct_rows = _parse_fct_file(tmp_dir / "fct_output_file.txt")
        res: dict[str, Any] = {
            "backend": "SimAI_ns3_RDMA_flow",
            "cc_mode": req.cc_mode,
            "cc_name": CC_MODE_NAMES[req.cc_mode],
            "lb_mode": req.lb_mode,
            "status": status,
            "returncode": r.returncode,
            "wall_s": round(time.monotonic() - started, 4),
            "stdout_tail": r.stdout[-4000:],
            "stderr_tail": r.stderr[-4000:],
            "fct_summary": _summarize_fcts(fct_rows, float(topo.get("bw_gbps", 100))),
            "fct_rows": fct_rows[:500],
            "pfc": _parse_pfc_file(tmp_dir / "pfc_output_file.txt"),
            "lb_stats": _parse_lb_stats(tmp_dir / "lb_stats.json"),
        }
        if status == "completed" and m:
            res.update(completed=int(m[1]), expected=int(m[2]), duration_ns=int(m[3]))
        else:
            res["error"] = "Flow replay did not complete all flows within stop_ms"
        if req.enable_monitors:
            res["telemetry"] = {
                "qlen": _parse_qlen_file(tmp_dir / "qlen_mon.csv"),
                "bw": _parse_bw_file(tmp_dir / "bw_mon.csv"),
                "cnp_rate": _parse_cnp_rate_files(tmp_dir / "rate_mon.csv", tmp_dir / "cnp_mon.csv"),
            }
        return res
    except subprocess.TimeoutExpired:
        return {"status": "timeout", "error": f"Flow replay timed out after {req.timeout}s", "wall_s": round(time.monotonic() - started, 4)}
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def _exec_solver(req: SolverReq) -> dict[str, Any]:
    topo = topology_from_description(req.topology)
    if topo["n"] > 8:
        raise ValueError("Exact solver synthesis is bounded to n <= 8 ranks")
    if req.backend == "gurobi":
        raise ValueError("Gurobi is disabled in this deployment; use highs_milp, cp_sat, z3, or official_sccl")
    if req.backend == "official_sccl":
        from bench.official_sccl import synthesize_official
        tmp_dir = Path(tempfile.mkdtemp(prefix="sccl-", dir=TMP_BASE))
        try:
            plan, record = synthesize_official(topo, req.input_bytes, tmp_dir, req.budget_s)
            return {"plan": plan, "solver": record}
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)
    elif req.backend in ("highs_milp", "cp_sat", "z3"):
        from bench.solvers import synthesize
        plan, record = synthesize(topo, req.input_bytes, req.backend, req.budget_s)
        return {"plan": plan, "solver": record}
    else:
        raise ValueError(f"Unknown solver backend: {req.backend}")


@app.get("/healthz")
def healthz() -> dict[str, Any]:
    manifest = {}
    mpath = BIN_DIR / "build_manifest_all.json"
    if mpath.is_file():
        try:
            manifest = json.loads(mpath.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {
        "ok": True,
        "service": "ai4net-sim",
        "simai_dir": str(SIMAI_DIR),
        "simai_commit": manifest.get("simai_commit", "unknown"),
        "workers": MAX_WORKERS,
        "binaries": {
            "simai-replay": _probe_binary("simai-replay"),
            "simai-replay-dag": _probe_binary("simai-replay-dag", "BENCH_DAG_V1"),
            "simai-replay-flow": _probe_binary("simai-replay-flow", "AI4NET_FLOW_V2"),
        },
        "cc_modes": CC_MODE_NAMES,
        "lb_modes": LB_MODE_NAMES,
        "capabilities": ["BENCH_DAG_V1", "AI4NET_FLOW_V2", "LB_EXT_V2", "CC_EXT_V2"],
        "solvers": _available_solvers(),
    }


@app.post("/sim/replay-dag", dependencies=[Depends(verify_auth)])
async def sim_replay_dag(req: ReplayDagReq) -> dict[str, Any]:
    loop = asyncio.get_running_loop()
    try:
        return await loop.run_in_executor(EXECUTOR, _exec_replay_dag, req)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/sim/replay", dependencies=[Depends(verify_auth)])
async def sim_replay_serial(req: ReplaySerialReq) -> dict[str, Any]:
    loop = asyncio.get_running_loop()
    try:
        return await loop.run_in_executor(EXECUTOR, _exec_replay_serial, req)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/sim/replay-flow", dependencies=[Depends(verify_auth)])
async def sim_replay_flow(req: ReplayFlowReq) -> dict[str, Any]:
    loop = asyncio.get_running_loop()
    try:
        return await loop.run_in_executor(EXECUTOR, _exec_replay_flow, req)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/solver/synthesize", dependencies=[Depends(verify_auth)])
async def solver_synthesize(req: SolverReq) -> dict[str, Any]:
    loop = asyncio.get_running_loop()
    try:
        return await loop.run_in_executor(EXECUTOR, _exec_solver, req)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
