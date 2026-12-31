"""Independently compile and check a candidate without calling a model."""
import argparse
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from bench.dag import make_task, decode, audit_plan, static_diagnostics
from bench.topology import create


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--candidate", required=True)
    p.add_argument("--op", choices=("allgather", "allreduce"), required=True)
    p.add_argument("--n", type=int, required=True)
    p.add_argument("--bytes", dest="size", type=int, required=True)
    p.add_argument("--pieces", type=int, default=1, help="pieces per origin (AllGather) or per logical reduction chunk (AllReduce)")
    p.add_argument("--topology", choices=("fullmesh", "leaf_spine"), default="fullmesh")
    p.add_argument("--out", help="new directory for checked plan/task/diagnostics")
    args = p.parse_args()
    try:
        task = make_task(args.op, args.n, args.size, args.topology, args.pieces)
        plan = decode(pathlib.Path(args.candidate).read_text(encoding="utf-8"), task)
        audit = audit_plan(plan, task)
        if not audit["valid"]:
            raise ValueError(str(audit["errors"]))
        diagnostics = static_diagnostics(plan, create(args.topology, args.n))
        if args.out:
            folder = pathlib.Path(args.out)
            folder.mkdir(parents=True, exist_ok=False)
            for name, value in (("task", task), ("plan", plan), ("validation", audit), ("diagnostics", diagnostics)):
                (folder/(name+".json")).write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps({"validation": audit, "diagnostics": diagnostics}, ensure_ascii=False, indent=2))
        return 0
    except (OSError, ValueError, TypeError, KeyError, RecursionError) as exc:
        print(str(exc), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
