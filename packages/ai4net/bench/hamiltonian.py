"""Directed Hamiltonian decomposition and striped, parallel AllGather.

Cycle synthesis is a feasibility problem, separate from schedule validation and
network timing. It does not reproduce a user-supplied constructive proof.
"""
from collections import Counter
import time

from .algorithms import Builder


def check_cycles(cycles, n):
    """Independently check a complete, directed, arc-disjoint decomposition."""
    errors = []
    if n < 2:
        return {"valid": False, "errors": ["at least two ranks required"]}
    if len(cycles) != n - 1:
        errors.append("expected N-1 cycles")
    arcs = Counter()
    for k, cycle in enumerate(cycles):
        if len(cycle) != n or sorted(cycle) != list(range(n)):
            errors.append(f"cycle {k}: expected every rank exactly once")
            continue
        arcs.update(zip(cycle, cycle[1:] + cycle[:1]))
    expected = {(s, d) for s in range(n) for d in range(n) if s != d}
    missing = expected - set(arcs)
    repeated = {edge: count for edge, count in arcs.items() if count != 1}
    if missing:
        errors.append(f"missing directed arcs: {sorted(missing)}")
    if repeated:
        errors.append(f"repeated directed arcs: {repeated}")
    return {"valid": not errors, "errors": errors, "n": n,
            "cycles": len(cycles), "directed_arcs": sum(arcs.values()),
            "unique_directed_arcs": len(arcs),
            "scope": "directed arcs; opposite directions may share one full-duplex cable"}


def synthesize_cycles(n, seconds=60):
    """Find an instance with CP-SAT; UNKNOWN is never treated as infeasible."""
    from ortools.sat.python import cp_model

    if n < 2 or n in (4, 6):
        raise ValueError("directed Hamiltonian decomposition excludes N=4,6 and N<2")
    started = time.monotonic()
    model = cp_model.CpModel()
    arc = {(k, s, d): model.NewBoolVar(f"a_{k}_{s}_{d}")
           for k in range(n - 1) for s in range(n) for d in range(n) if s != d}
    for k in range(n - 1):
        # No self-loops: AddCircuit therefore visits ALL N nodes in one cycle.
        model.AddCircuit([(s, d, arc[k, s, d])
                          for s in range(n) for d in range(n) if s != d])
    for s in range(n):
        for d in range(n):
            if s != d:
                model.AddExactlyOne([arc[k, s, d] for k in range(n - 1)])
    # Relabel vertices so the first cycle is 0,1,...,N-1; order other cycles
    # by their unique successor of rank 0. These remove equivalent solutions.
    for s in range(n):
        model.Add(arc[0, s, (s + 1) % n] == 1)
    for k in range(n - 1):
        model.Add(arc[k, 0, k + 1] == 1)
    solver = cp_model.CpSolver()
    solver.parameters.max_time_in_seconds = seconds
    solver.parameters.num_search_workers = 1
    solver.parameters.random_seed = 0
    status = solver.Solve(model)
    record = {"backend": "ortools_cp_sat", "status": solver.StatusName(status),
              "wall_s": time.monotonic() - started, "budget_s": seconds,
              "workers": 1, "seed": 0, "objective": "feasibility only",
              "boolean_variables": len(arc)}
    if status not in (cp_model.OPTIMAL, cp_model.FEASIBLE):
        return None, record
    cycles = []
    for k in range(n - 1):
        successor = {s: d for s in range(n) for d in range(n)
                     if s != d and solver.Value(arc[k, s, d])}
        cycle = [0]
        for _ in range(n - 1):
            cycle.append(successor[cycle[-1]])
        cycles.append(cycle)
    record["independent_check"] = check_cycles(cycles, n)
    if not record["independent_check"]["valid"]:
        raise RuntimeError(record)
    return cycles, record


def parallel_allgather(cycles, n, input_bytes):
    """Stripe each rank's input across rings; execute every ring per stage."""
    check = check_cycles(cycles, n)
    if not check["valid"]:
        raise ValueError(check["errors"])
    k = len(cycles)
    x = Builder("allgather", n, input_bytes, "parallel_hamiltonian", pieces=k)
    x.plan.update(max_sends=k, max_recvs=k, cycles=cycles,
                  ring_contract="directed_arc_disjoint")
    for step in range(n - 1):
        transfers = []
        for piece, cycle in enumerate(cycles):
            for i, src in enumerate(cycle):
                dst = cycle[(i + 1) % n]
                origin = cycle[(i - step) % n]
                transfers.append((src, dst, [f"{origin}:{piece}"]))
        x.stage(transfers)
    return x.plan


def direct_parallel_allgather(n, input_bytes):
    """Full-mesh control: all ordered peers exchange original input at once."""
    x = Builder("allgather", n, input_bytes, "direct_parallel")
    x.plan.update(max_sends=n - 1, max_recvs=n - 1)
    x.stage([(s, d, [f"{s}:0"]) for s in range(n) for d in range(n) if s != d])
    return x.plan
