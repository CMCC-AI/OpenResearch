"""Deterministic transport-layer traffic workload generator for CC & LB research."""

from __future__ import annotations

import math
import random
from typing import Any

# Empirical DCTCP / WebSearch CDF (bytes, cumulative prob) for realistic heavy-tail traffic
WEBSEARCH_CDF: list[tuple[int, float]] = [
    (4_096, 0.15),
    (16_384, 0.30),
    (32_768, 0.45),
    (65_536, 0.60),
    (262_144, 0.75),
    (1_048_576, 0.90),
    (4_194_304, 0.97),
    (8_388_608, 1.00),
]


def _sample_websearch_bytes(rng: random.Random, scale: float = 1.0) -> int:
    u = rng.random()
    prev_b, prev_p = 1_024, 0.0
    for b, p in WEBSEARCH_CDF:
        if u <= p:
            frac = (u - prev_p) / max(1e-9, p - prev_p)
            raw = int(prev_b + frac * (b - prev_b))
            return max(1_024, int(round(raw * scale / 1000.0) * 1000))
        prev_b, prev_p = b, p
    return int(8_388_608 * scale)


def generate_workload(
    pattern: str,
    n: int,
    message_bytes: int = 262_144,
    num_flows: int | None = None,
    seed: int = 42,
    stagger_ns: int = 0,
    qps_per_flow: int = 1,
    skew_alpha: float = 1.2,
    load_factor: float = 0.6,
    bw_gbps: int = 100,
) -> dict[str, Any]:
    """Generate deterministic flow list [{start_ns, src, dst, bytes, pg, sport}]."""
    if n < 2:
        raise ValueError("n must be >= 2")
    if qps_per_flow < 1 or qps_per_flow > 16:
        raise ValueError("qps_per_flow must be in 1..16")
    rng = random.Random(seed)
    base_flows: list[tuple[int, int, int, int]] = []  # (start_ns, src, dst, bytes)

    if pattern == "incast":
        # N-1 senders simultaneously burst to receiver rank 0
        senders = list(range(1, n))
        count = num_flows if num_flows is not None else len(senders)
        for i in range(count):
            src = senders[i % len(senders)]
            start = 1000 + i * max(0, stagger_ns)
            base_flows.append((start, src, 0, message_bytes))

    elif pattern == "alltoall":
        # Standard all-to-all across all ordered pairs
        idx = 0
        for s in range(n):
            for d in range(n):
                if s == d:
                    continue
                base_flows.append((1000 + idx * max(0, stagger_ns), s, d, message_bytes))
                idx += 1

    elif pattern == "moe_skewed":
        # MoE All-to-All with Zipf-skewed hot expert destinations
        weights = [1.0 / ((r + 1) ** max(0.1, skew_alpha)) for r in range(n)]
        total_w = sum(weights)
        probs = [w / total_w for w in weights]
        target_count = num_flows if num_flows is not None else n * max(2, min(n - 1, 8))
        for i in range(target_count):
            src = i % n
            # Sample destination != src according to Zipf
            for _ in range(16):
                dst = rng.choices(range(n), weights=probs, k=1)[0]
                if dst != src:
                    break
            else:
                dst = (src + 1) % n
            # Mix hot elephant tokens and regular tokens
            sz = message_bytes * (2 if dst < max(1, n // 4) else 1)
            base_flows.append((1000 + (i // n) * max(1000, stagger_ns), src, dst, sz))

    elif pattern == "permutation":
        # Cross-rack stride permutation (maximizes spine/fabric traffic)
        stride = max(1, n // 2)
        rounds = max(1, (num_flows // n) if num_flows else 1)
        for rd in range(rounds):
            for s in range(n):
                d = (s + stride + rd) % n
                if d == s:
                    d = (d + 1) % n
                base_flows.append((1000 + rd * max(10_000, stagger_ns), s, d, message_bytes))

    elif pattern == "websearch_mix":
        # Heavy-tailed mice + elephant flows with Poisson arrivals
        count = num_flows if num_flows is not None else max(24, n * 6)
        avg_bytes = 350_000.0
        # Target arrival rate from load_factor across n hosts
        total_bps = n * bw_gbps * 1e9 * max(0.05, min(0.95, load_factor))
        mean_interarrival_ns = max(500.0, (avg_bytes * 8.0 / total_bps) * 1e9)
        t_ns = 1000.0
        for _ in range(count):
            src = rng.randrange(n)
            dst = rng.randrange(n - 1)
            if dst >= src:
                dst += 1
            sz = _sample_websearch_bytes(rng, scale=max(0.1, message_bytes / 262_144.0))
            base_flows.append((int(t_ns), src, dst, sz))
            t_ns += rng.expovariate(1.0 / mean_interarrival_ns)

    elif pattern == "ccl_plus_background":
        # Foreground ring-like AllGather wave + concurrent background elephant incast
        for s in range(n):
            d = (s + 1) % n
            base_flows.append((1000, s, d, message_bytes))
        bg_count = max(2, n // 2)
        for i in range(bg_count):
            src = (i + 1) % n
            dst = (src + max(1, n // 2)) % n
            if dst == src:
                dst = (src + 1) % n
            base_flows.append((1000 + i * 2000, src, dst, message_bytes * 2))
    else:
        raise ValueError(
            f"Unsupported workload pattern '{pattern}'; choose from "
            "incast, alltoall, moe_skewed, permutation, websearch_mix, ccl_plus_background"
        )

    # Expand multi-QP splitting if qps_per_flow > 1 (explicit distinct sports for ECMP spread)
    flows: list[dict[str, Any]] = []
    port_cursor = 10000
    for start_ns, src, dst, total_b in base_flows:
        if qps_per_flow == 1:
            flows.append({
                "start_ns": int(start_ns),
                "src": int(src),
                "dst": int(dst),
                "bytes": int(total_b),
                "pg": 3,
                "sport": port_cursor,
            })
            port_cursor = 10000 + ((port_cursor - 9999) % 50000)
        else:
            chunk = max(1000, total_b // qps_per_flow)
            rem = total_b - chunk * (qps_per_flow - 1)
            for q in range(qps_per_flow):
                sz = rem if q == qps_per_flow - 1 else chunk
                flows.append({
                    "start_ns": int(start_ns),
                    "src": int(src),
                    "dst": int(dst),
                    "bytes": max(1000, int(sz)),
                    "pg": 3,
                    "sport": port_cursor,
                })
                port_cursor = 10000 + ((port_cursor - 9999) % 50000)

    sizes = sorted(f["bytes"] for f in flows)
    mean_sz = sum(sizes) / len(sizes)
    var_sz = sum((x - mean_sz) ** 2 for x in sizes) / len(sizes)
    cv = math.sqrt(var_sz) / mean_sz if mean_sz > 0 else 0.0
    return {
        "pattern": pattern,
        "n": n,
        "seed": seed,
        "qps_per_flow": qps_per_flow,
        "flow_count": len(flows),
        "total_bytes": sum(sizes),
        "min_flow_bytes": sizes[0],
        "max_flow_bytes": sizes[-1],
        "flow_size_cv": round(cv, 4),
        "flows": flows,
    }
