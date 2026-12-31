"""Paper-inspired AllGather intent DSL, lowered to conservative SimAI stages.

Canonical flattened notation: instr 0: D(0): G(0) => G(1)
Instruction order is not execution order. A rank may forward only an atom it owns.
This restricted experiment requires one reception per (origin, destination).
"""
import re

from .algorithms import Builder

LINE = re.compile(r"instr (\d+): D\((\d+)\): G\((\d+)\) => G\((\d+)\)")


def translate(text, n, input_bytes, send_stages=None, max_stages=256):
    if n < 2 or input_bytes <= 0:
        raise ValueError("invalid task contract")
    instructions = []
    ids, writes = set(), set()
    for line in text.splitlines():
        if not line.strip():
            continue
        match = LINE.fullmatch(line.strip())
        if not match:
            raise ValueError("malformed DSL: " + line[:160])
        ident, origin, src, dst = map(int, match.groups())
        if ident in ids or any(r >= n for r in (origin, src, dst)) or src == dst:
            raise ValueError("invalid instruction id or rank")
        if dst == origin or (origin, dst) in writes:
            raise ValueError("duplicate/redundant origin reception")
        ids.add(ident)
        writes.add((origin, dst))
        instructions.append((ident, origin, src, dst))
    if len(instructions) != n * (n - 1):
        raise ValueError("incomplete AllGather reception set")
    if send_stages is not None:
        if (not isinstance(send_stages, list) or len(send_stages) != len(instructions) or
                any(type(s) is not int or not 0 <= s < max_stages for s in send_stages)):
            raise ValueError("send stages must be bounded nonnegative integers, one per instruction")
        used = set(send_stages)
        if used != set(range(max(used) + 1)):
            raise ValueError("explicit stages must be contiguous from 0; idle stages are unsupported")
    builder = Builder("allgather", n, input_bytes, "intent_dsl")
    pending = instructions[:]
    levels = []
    if send_stages is not None:
        for stage in range(max(send_stages) + 1):
            ready = [i for i, s in zip(instructions, send_stages) if s == stage]
            for ident, origin, src, dst in ready:
                if f"{origin}:0" not in builder.state[src]:
                    raise ValueError(f"stage {stage} instruction {ident}: source {src} does not own "
                                     f"origin {origin} before stage; same-stage forwarding is invalid")
            builder.stage([(src, dst, [f"{origin}:0"]) for _, origin, src, dst in ready])
            levels.append([i[0] for i in ready])
        pending = []
    while pending:
        ready = [i for i in pending if f"{i[1]}:0" in builder.state[i[2]]]
        if not ready:
            raise ValueError("unsatisfied source dependencies / cyclic intent")
        builder.stage([(src, dst, [f"{origin}:0"]) for _, origin, src, dst in ready])
        levels.append([i[0] for i in ready])
        ready_ids = {i[0] for i in ready}
        pending = [i for i in pending if i[0] not in ready_ids]
    # Backend coalesces atoms on each directed peer pair. Enforce concurrency
    # on that same transport unit rather than counting each DSL atom as a QP.
    for stage in builder.plan["stages"]:
        pairs = {}
        for flow in stage:
            key = flow["src"], flow["dst"]
            if key not in pairs:
                pairs[key] = dict(flow, data=dict(flow["data"]))
            else:
                pairs[key]["data"].update(flow["data"])
                pairs[key]["bytes"] += flow["bytes"]
        stage[:] = list(pairs.values())
    mode = "explicit_stages" if send_stages is not None else "automatic_ready_set"
    builder.plan["scheduling_mode"] = mode
    return builder.plan, {"instruction_count": len(instructions), "levels": levels,
                          "scheduling_mode": mode,
                          "send_stages": send_stages,
                          "policy": ("explicit stages" if send_stages is not None else "maximal ready set")
                                    + "; global barriers; pair coalescing"}
