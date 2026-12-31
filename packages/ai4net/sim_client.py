"""HTTP client for the Ubuntu 24.04 ai4net-sim Sidecar (with graceful semantic fallback)."""

from __future__ import annotations

import json
import os
from typing import Any
import urllib.error
import urllib.request


def sidecar_url() -> str:
    return os.environ.get("AI4NET_SIM_URL", "http://127.0.0.1:7020").strip().rstrip("/")


def sidecar_token() -> str:
    return os.environ.get("AI4NET_SIM_TOKEN", "").strip()


def _headers() -> dict[str, str]:
    h = {"Content-Type": "application/json", "Accept": "application/json"}
    tok = sidecar_token()
    if tok:
        h["Authorization"] = f"Bearer {tok}"
    return h


def probe_sidecar(timeout: float = 3.0) -> dict[str, Any]:
    url = f"{sidecar_url()}/healthz"
    req = urllib.request.Request(url, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            data["reachable"] = True
            data["url"] = sidecar_url()
            return data
    except Exception as exc:
        return {
            "ok": False,
            "reachable": False,
            "url": sidecar_url(),
            "error": str(exc),
        }


def _post(path: str, payload: dict[str, Any], timeout: float = 180.0) -> dict[str, Any]:
    url = f"{sidecar_url()}{path}"
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=_headers(), method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        try:
            detail = json.loads(body).get("detail", body)
        except Exception:
            detail = body
        raise RuntimeError(f"ai4net-sim {path} 返回 HTTP {exc.code}: {detail}") from exc
    except Exception as exc:
        raise RuntimeError(f"无法连接 ai4net-sim ({url}): {exc}") from exc


def replay_dag(
    topology_desc: dict[str, Any],
    plan: dict[str, Any],
    launch_ns: int = 6000,
    timeout: int = 120,
    network_overrides: dict[str, Any] | None = None,
    enable_monitors: bool = False,
    lb_mode: str = "ecmp",
    flowlet_gap_us: float = 50.0,
    ecmp_seed: int | None = None,
    cc_params: dict[str, Any] | None = None,
    link_down: list[int] | None = None,
) -> dict[str, Any]:
    return _post(
        "/sim/replay-dag",
        {
            "topology": topology_desc,
            "plan": plan,
            "launch_ns": launch_ns,
            "timeout": timeout,
            "network_overrides": network_overrides,
            "enable_monitors": enable_monitors,
            "lb_mode": lb_mode,
            "flowlet_gap_us": flowlet_gap_us,
            "ecmp_seed": ecmp_seed,
            "cc_params": cc_params,
            "link_down": link_down,
        },
        timeout=float(timeout) + 30.0,
    )


def replay_serial(
    topology_desc: dict[str, Any],
    plan: dict[str, Any],
    launch_ns: int = 6000,
    timeout: int = 120,
    inflight_link_down: list[int] | None = None,
    network_overrides: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return _post(
        "/sim/replay",
        {
            "topology": topology_desc,
            "plan": plan,
            "launch_ns": launch_ns,
            "timeout": timeout,
            "inflight_link_down": inflight_link_down,
            "network_overrides": network_overrides,
        },
        timeout=float(timeout) + 30.0,
    )


def replay_flow(
    topology_desc: dict[str, Any],
    flows: list[dict[str, Any]],
    cc_mode: int = 1,
    network_overrides: dict[str, Any] | None = None,
    stop_ms: float = 2000.0,
    ecmp_seed: int | None = None,
    link_down: list[int] | None = None,
    enable_monitors: bool = True,
    timeout: int = 120,
    lb_mode: str = "ecmp",
    flowlet_gap_us: float = 50.0,
    cc_params: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return _post(
        "/sim/replay-flow",
        {
            "topology": topology_desc,
            "flows": flows,
            "cc_mode": cc_mode,
            "network_overrides": network_overrides,
            "stop_ms": stop_ms,
            "ecmp_seed": ecmp_seed,
            "lb_mode": lb_mode,
            "flowlet_gap_us": flowlet_gap_us,
            "cc_params": cc_params,
            "link_down": link_down,
            "enable_monitors": enable_monitors,
            "timeout": timeout,
        },
        timeout=float(timeout) + 30.0,
    )


def solve_exact(
    topology_desc: dict[str, Any],
    input_bytes: int,
    backend: str = "cp_sat",
    budget_s: float = 15.0,
) -> dict[str, Any]:
    return _post(
        "/solver/synthesize",
        {
            "topology": topology_desc,
            "input_bytes": input_bytes,
            "backend": backend,
            "budget_s": budget_s,
        },
        timeout=float(budget_s) + 45.0,
    )
