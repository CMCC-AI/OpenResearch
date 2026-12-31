"""Budgeted chief/planner/generator/auditor runtime; workers return data only."""
import copy
import hashlib
import json
import math
import pathlib
import time

from .agent import ChatProvider
from .algorithms import generate
from .baselines import FAMILIES, BaselineEvaluationError, select_baseline
from .bounds import compare_with_bounds, compute_bounds, static_plan_bounds
from .dag import (audit_plan, decode, from_legacy, physical_edge_load_projection,
                  static_diagnostics, ring_candidate, chunk_layout)
from .topology import from_description
from .knowledge import load_for_task
from .rsi_knowledge import load_rsi_cards, retrieve as retrieve_rsi

ROLES = ("chief", "planner", "generator", "auditor")


def save(path, value):
    path = pathlib.Path(path)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False), encoding="utf-8")
    tmp.replace(path)


def strict_json(raw):
    def pairs(items):
        obj = {}
        for key, value in items:
            if key in obj:
                raise ValueError("duplicate JSON key: " + key)
            obj[key] = value
        return obj
    if not isinstance(raw, str) or len(raw.encode()) > 1_000_000:
        raise ValueError("role output must be text within 1 MB")
    return json.loads(raw, object_pairs_hook=pairs,
                      parse_constant=lambda x: (_ for _ in ()).throw(ValueError("nonfinite JSON")))


def exact(obj, keys):
    if not isinstance(obj, dict) or set(obj) != set(keys):
        raise ValueError("expected exact fields: " + ", ".join(keys))


def string(value, maximum=4000):
    if not isinstance(value, str) or not value.strip() or len(value) > maximum:
        raise ValueError("invalid bounded nonempty text")


def check_role(role, value, proposals=(), existing_proposal_ids=()):
    if role == "planner":
        exact(value, ("proposals",))
        rows = value["proposals"]
        if not isinstance(rows, list) or not 1 <= len(rows) <= 3:
            raise ValueError("planner must return 1..3 proposals")
        ids = set()
        forbidden = set(existing_proposal_ids)
        for row in rows:
            exact(row, ("id", "family", "rationale", "applicability", "risks", "parameters"))
            for key in ("id", "family", "rationale", "applicability"):
                string(row[key])
            if row["id"] in ids or not isinstance(row["parameters"], dict):
                raise ValueError("duplicate proposal ID or invalid parameters")
            if row["id"] in forbidden:
                raise ValueError("replan proposal ID collides with existing proposal: " + row["id"])
            ids.add(row["id"])
            if not isinstance(row["risks"], list) or len(row["risks"]) > 20:
                raise ValueError("invalid risks")
            for risk in row["risks"]:
                string(risk)
    elif role == "chief":
        exact(value, ("action", "reason", "proposal_id"))
        if value["action"] not in ("refine", "pivot", "replan", "stop"):
            raise ValueError("invalid chief action")
        string(value["reason"])
        if value["action"] in ("refine", "pivot") and value["proposal_id"] not in {p["id"] for p in proposals}:
            raise ValueError("chief selected unknown proposal")
        if value["action"] in ("stop", "replan") and value["proposal_id"] is not None:
            raise ValueError(value["action"] + " requires null proposal_id")
    elif role == "auditor":
        exact(value, ("assessment", "bottlenecks", "recommendation"))
        string(value["assessment"])
        if value["recommendation"] not in ("refine", "pivot", "replan", "stop"):
            raise ValueError("invalid audit recommendation")
        if not isinstance(value["bottlenecks"], list) or len(value["bottlenecks"]) > 30:
            raise ValueError("invalid bottleneck list")
        for item in value["bottlenecks"]:
            exact(item, ("stage", "evidence", "suggestion"))
            if item["stage"] is not None and (type(item["stage"]) is not int or item["stage"] < 0):
                raise ValueError("invalid diagnostic stage")
            string(item["evidence"])
            string(item["suggestion"])
    return value


class RoleChatProvider(ChatProvider):
    def __init__(self, *args, max_completion_tokens=32768, **kwargs):
        super().__init__(*args, **kwargs)
        if type(max_completion_tokens) is not int or not 256 <= max_completion_tokens <= 131072:
            raise ValueError("max_completion_tokens must be 256..131072")
        self.max_completion_tokens = max_completion_tokens

    def request(self, messages):
        return dict(super().request(messages), max_completion_tokens=self.max_completion_tokens)


class OfflineRoles:
    """Deterministic wiring fixture. Never presented as model search or performance evidence."""
    model = "offline-role-fixture"

    def __init__(self, role):
        self.role = role

    def request(self, messages):
        return {"provider": "offline_fixture", "role": self.role, "messages": messages}

    def propose(self, messages):
        ctx = json.loads(messages[-1]["content"])
        if self.role == "planner":
            value = {"proposals": [{"id": "ring", "family": "ring", "rationale": "Deterministic fixture",
                     "applicability": "Test wiring, not a performance claim", "risks": ["Global barriers"],
                     "parameters": {}}]}
        elif self.role == "generator":
            task = ctx["task"]
            value = ring_candidate(task)
        elif self.role == "auditor":
            value = {"assessment": "Fixture review; deterministic checks remain authoritative",
                     "bottlenecks": [], "recommendation": "stop"}
        else:
            if ctx["phase"] == "select":
                value = {"action": "pivot", "reason": "Deterministic fixture control", "proposal_id": "ring"}
            elif ctx["phase"] == "select_replan":
                pid = ctx["proposals"][0]["id"]
                value = {"action": "pivot", "reason": "Deterministic fixture replan select", "proposal_id": pid}
            else:
                value = {"action": "stop", "reason": "Deterministic fixture control", "proposal_id": None}
        raw = json.dumps(value)
        return raw, {"provider": "offline_fixture", "role": self.role, "content": raw}


class BudgetExhausted(RuntimeError):
    pass


class Runtime:
    def __init__(self, root, out, providers, max_model_calls, max_wall_seconds, max_simulations):
        self.root, self.out, self.providers = pathlib.Path(root), pathlib.Path(out), providers
        if set(providers) != set(ROLES):
            raise ValueError("exactly four role providers required")
        if type(max_model_calls) is not int or max_model_calls < 1:
            raise ValueError("max_model_calls must be positive integer")
        if not math.isfinite(max_wall_seconds) or max_wall_seconds <= 0:
            raise ValueError("max_wall_seconds must be finite and positive")
        if type(max_simulations) is not int or max_simulations < 0:
            raise ValueError("max_simulations must be nonnegative integer")
        self.limits = {"model_calls": max_model_calls, "wall_seconds": max_wall_seconds,
                       "simulations": max_simulations}
        self.started, self.calls, self.simulations = time.monotonic(), 0, 0
        self.baseline_simulations = 0
        self.events, self.usage = [], {"prompt_tokens": 0, "completion_tokens": 0}

    def remaining(self):
        return self.limits["wall_seconds"] - (time.monotonic() - self.started)

    def guard(self):
        if self.remaining() <= 0:
            raise BudgetExhausted("wall_time_budget")

    def event(self, kind, **fields):
        row = dict(index=len(self.events), elapsed_s=time.monotonic() - self.started, kind=kind, **fields)
        self.events.append(row)
        save(self.out / "execution-state.json", {"events": self.events, "model_calls": self.calls,
             "simulations": self.simulations, "baseline_simulations": self.baseline_simulations,
             "search_simulations": self.simulations-self.baseline_simulations,
             "usage": self.usage, "limits": self.limits})

    def call(self, role, context, proposals=(), existing_proposal_ids=()):
        self.guard()
        if self.calls >= self.limits["model_calls"]:
            raise BudgetExhausted("model_call_budget")
        prompt = (self.root / "agent_roles" / (role + ".md")).read_text(encoding="utf-8")
        # Each invocation has a fresh context. Workers have no filesystem/shell/dispatch tools.
        messages = [{"role": "system", "content": prompt},
                    {"role": "user", "content": json.dumps(context, ensure_ascii=False)}]
        if len(json.dumps(messages).encode()) > 2_000_000:
            raise ValueError("context exceeds 2 MB; reduce task size/history")
        provider = self.providers[role]
        from .token_usage import bind
        bind(provider, self.out, role)
        folder = self.out / "calls" / f"{self.calls:04d}-{role}"
        folder.mkdir(parents=True)
        save(folder / "request.json", provider.request(messages))
        self.calls += 1
        self.event("role_started", role=role, artifact=str(folder.relative_to(self.out)))
        old_timeout = getattr(provider, "timeout", None)
        if old_timeout is not None:
            provider.timeout = min(old_timeout, max(0.01, self.remaining()))
        try:
            max_attempts = 2 if isinstance(provider, RoleChatProvider) else 1
            raw, envelope, value = "", {}, None
            for attempt in range(max_attempts):
                raw, envelope = provider.propose(messages)
                save(folder / "response.json", envelope)
                (folder / "content.txt").write_text(raw, encoding="utf-8")
                for key in self.usage:
                    count = envelope.get("usage", {}).get(key)
                    if type(count) is int and count >= 0:
                        self.usage[key] += count
                try:
                    value = strict_json(raw)
                    break
                except ValueError:
                    if attempt + 1 < max_attempts and self.calls < self.limits["model_calls"] and self.remaining() > 15:
                        self.calls += 1
                        self.event("role_retry_empty_json", role=role, attempt=attempt + 1)
                        continue
                    raise
            check_role(role, value, proposals, existing_proposal_ids=existing_proposal_ids)
            save(folder / "output.json", value)
            self.event("role_completed", role=role, artifact=str(folder.relative_to(self.out)))
            return value
        except Exception as exc:
            self.event("role_failed", role=role, error=str(exc)[:2000])
            raise
        finally:
            if old_timeout is not None:
                provider.timeout = old_timeout


def schedule_hash(plan):
    canonical = {"op": plan["op"], "n": plan["n"], "input_bytes": plan["input_bytes"],
                 "pieces": plan["pieces"], "atom_bytes": plan["atom_bytes"],
                 "dependencies": plan["stage_dependencies"],
                 "stages": [sorted(flows, key=lambda f: json.dumps(f, sort_keys=True)) for flows in plan["stages"]]}
    if plan.get("dsl_version") == 2:
        canonical.update(dsl_version=2, channels=plan.get("channels", 1),
                         has_2d_dependencies=plan.get("has_2d_dependencies", False),
                         partition=plan.get("partition"),
                         cell_coordinates=plan.get("cell_coordinates"))
    return hashlib.sha256(json.dumps(canonical, sort_keys=True).encode()).hexdigest()


def _compact_bounds(bounds):
    return {
        "artifact": "bounds.json",
        "reachable": bounds["reachable"],
        "theoretical_lower_bound_ns": bounds["theoretical_lower_bound_ns"],
        "pure_bandwidth_lb_ns": bounds["pure_bandwidth_lb_ns"],
        "pure_latency_lb_ns": bounds["pure_latency_lb_ns"],
        "endpoint_bound_ns": bounds["analytical"]["endpoint_bound_ns"],
        "cut_bound_ns": bounds["analytical"]["cut_bound_ns"],
        "lp_bandwidth_lb_ns": bounds["lp_relaxation"].get("lp_bandwidth_lb_ns"),
        "dominant_regime": bounds["dominant_regime"],
        "tightest_bound_source": bounds["tightest_bound_source"],
        "theoretical_max_algbw_gbps": bounds["theoretical_max_algbw_gbps"],
        "theoretical_max_busbw_gbps": bounds["theoretical_max_busbw_gbps"],
        "bottleneck_links": bounds["bottleneck_links"][:8],
        "tightest_cuts": bounds["analytical"].get("tightest_cuts", [])[:3],
        "topology_profile": bounds["topology_profile"],
    }


def _replan_gate(history, proposals, replans_used, max_replans, remaining_rounds,
                 remaining_model_calls, evaluation, baseline_result, best_result, bounds):
    """Hard precondition gate + advisory trigger hints for runtime Chief->Planner replan."""
    blocked = []
    if max_replans <= 0 or replans_used >= max_replans:
        blocked.append(f"replan_budget_exhausted ({replans_used}/{max_replans})")
    if remaining_rounds < 1:
        blocked.append(f"insufficient_remaining_rounds ({remaining_rounds} < 1)")
    if remaining_model_calls < 2:
        blocked.append(f"insufficient_model_call_budget ({remaining_model_calls} < 2)")

    measured_pids = set()
    consecutive_rejects = {}
    repeated_failure_pids = set()
    for rec in history:
        fb = rec["feedback"]
        pid = fb.get("proposal_id")
        st = fb.get("status")
        if evaluation == "native":
            if st in ("completed", "cached") and fb.get("duration_ns") is not None:
                measured_pids.add(pid)
        else:
            if st in ("semantic_valid", "cached"):
                measured_pids.add(pid)
        if st == "rejected":
            consecutive_rejects[pid] = consecutive_rejects.get(pid, 0) + 1
            if consecutive_rejects[pid] >= 2:
                repeated_failure_pids.add(pid)
        else:
            consecutive_rejects[pid] = 0

    if not measured_pids and not repeated_failure_pids:
        blocked.append("insufficient_validation_evidence (need >=1 measured/valid proposal or >=2 consecutive contract rejections)")

    hints = []
    tried_pids = {rec["feedback"].get("proposal_id") for rec in history}
    if proposals and all(p["id"] in tried_pids for p in proposals):
        hints.append("all_proposals_tried")
    if repeated_failure_pids:
        hints.append("repeated_contract_failure")
    if evaluation == "native" and best_result and baseline_result:
        b_ns = best_result.get("duration_ns")
        base_ns = baseline_result.get("duration_ns")
        lb_ns = bounds.get("theoretical_lower_bound_ns")
        if b_ns is not None and base_ns is not None and b_ns >= base_ns and measured_pids:
            hints.append("best_not_beating_baseline")
        if b_ns is not None and lb_ns and lb_ns > 0 and (b_ns / lb_ns) > 1.4:
            # Check if latest two valid measured runs on current proposal plateaued (<3% gain)
            cur_pid = history[-1]["feedback"].get("proposal_id") if history else None
            cur_times = [
                r["feedback"]["duration_ns"] for r in history
                if r["feedback"].get("proposal_id") == cur_pid and r["feedback"].get("duration_ns") is not None
            ]
            if len(cur_times) >= 2:
                prev_t, last_t = cur_times[-2], cur_times[-1]
                gain = (prev_t - last_t) / prev_t if prev_t > 0 else 0.0
                if gain < 0.03:
                    hints.append("plateau_far_from_lower_bound")

    return {
        "allowed": not blocked,
        "replans_used": replans_used,
        "max_replans": max_replans,
        "remaining_rounds": remaining_rounds,
        "measured_proposals": sorted(p for p in measured_pids if p is not None),
        "repeated_failure_proposals": sorted(p for p in repeated_failure_pids if p is not None),
        "blocked_reasons": blocked,
        "trigger_hints": hints,
    }


def _build_replan_brief(replan_index, decision, review, proposals, history, baseline_result, bounds):
    """Build a concise ~300-word structured brief for Planner replanning (never full history dump)."""
    base_ns = baseline_result.get("duration_ns") if baseline_result else None
    lb_ns = bounds.get("theoretical_lower_bound_ns")
    tried_rows = []
    for p in proposals:
        pid = p["id"]
        recs = [r for r in history if r["feedback"].get("proposal_id") == pid]
        if not recs:
            continue
        durations = [r["feedback"]["duration_ns"] for r in recs if r["feedback"].get("duration_ns") is not None]
        best_ns = min(durations) if durations else None
        last_fb = recs[-1]["feedback"]
        hotspots = []
        for r in reversed(recs):
            pe = r["feedback"].get("physical_edge_hotspots")
            if pe and pe.get("hotspot_summary"):
                hotspots = pe["hotspot_summary"][:3]
                break
        tried_rows.append({
            "id": pid,
            "family": p["family"],
            "parameters": p["parameters"],
            "attempts": len(recs),
            "valid_attempts": sum(r["feedback"].get("status") in ("completed", "cached", "semantic_valid") for r in recs),
            "best_duration_ns": best_ns,
            "ratio_vs_baseline": round(best_ns / base_ns, 4) if (best_ns and base_ns) else None,
            "ratio_vs_lb": round(best_ns / lb_ns, 4) if (best_ns and lb_ns) else None,
            "last_status": last_fb.get("status"),
            "last_error": str(last_fb.get("error", ""))[:300] or None,
            "top_physical_edge_hotspots": hotspots,
        })
    return {
        "replan_index": replan_index,
        "chief_reason": decision["reason"],
        "auditor_assessment": review.get("assessment") if isinstance(review, dict) else None,
        "auditor_bottlenecks": (review.get("bottlenecks") or [])[:8] if isinstance(review, dict) else [],
        "tried_proposals": tried_rows,
        "forbidden_proposal_ids": [p["id"] for p in proposals],
        "anti_repetition_requirement": (
            "禁止提出与已证伪或已试预案同构的方案，禁止复用 forbidden_proposal_ids；"
            "必须针对上述实测瓶颈与物理边负载热点给出 1~2 个结构显著不同的新预案。"
        ),
    }


def search(root, simai, task, providers, out, rounds=2, evaluation="semantic", timeout=180,
           max_model_calls=20, max_wall_seconds=3600, max_simulations=2, max_replans=1,
           rsi_kb_path=None, rsi_route="conditions", rsi_allowed_statuses=("active",),
           rsi_shadow_card=None, rsi_limit=4):
    """Only deterministic checks and audited native results can validate/rank candidates."""
    root, out = pathlib.Path(root).resolve(), pathlib.Path(out).resolve()
    if type(rounds) is not int or not 1 <= rounds <= 50 or evaluation not in ("semantic", "native"):
        raise ValueError("invalid rounds or evaluation")
    if not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("timeout must be finite and positive")
    if type(max_replans) is not int or not 0 <= max_replans <= 5:
        raise ValueError("max_replans must be integer in 0..5")
    # Validate the task contract before creating a run directory (skip ring preflight only if QP cap is tighter than ring).
    exec_cfg = task.get("execution", {})
    if (exec_cfg.get("max_concurrent_qps") is None or exec_cfg.get("max_concurrent_qps") >= 2) and exec_cfg.get("max_total_qps_per_rank") is None:
        decode(json.dumps(ring_candidate(task)), task)
    topology = from_description(task["topology"])
    rt = Runtime(root, out, providers, max_model_calls, max_wall_seconds, max_simulations)
    out.mkdir(parents=True, exist_ok=False)
    save(out / "task.json", task)
    save(out / "chunk_layout.json", chunk_layout(task))
    bounds = compute_bounds(task, topology)
    save(out / "bounds.json", bounds)
    compact_bounds = _compact_bounds(bounds)
    rt.event("bounds_computed", theoretical_lower_bound_ns=bounds["theoretical_lower_bound_ns"],
             dominant_regime=bounds["dominant_regime"], tightest_bound_source=bounds["tightest_bound_source"])
    sources = [p for pattern in ("bench/*.py", "agent_roles/*.md", "knowledge/*.json", "native/*dag*", "scripts/run_multi_agent.py")
               for p in root.glob(pattern) if p.is_file()]
    offline = all(isinstance(p, OfflineRoles) for p in providers.values())
    save(out / "manifest.json", {"provider": "offline_fixture" if offline else "chat_completions",
         "roles": {r: {"model": getattr(p, "model", None), "base_url": getattr(p, "base_url", None),
                   "max_completion_tokens": getattr(p, "max_completion_tokens", None)} for r, p in providers.items()},
         "evaluation": evaluation, "rounds": rounds, "limits": dict(rt.limits, max_replans=max_replans),
         "baseline_policy": {"families": FAMILIES[task['op']], "metric": "duration_ns",
                             "simulation_budget_scope": "generated candidates only; baseline sweep separately counted"},
         "source_sha256": {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest() for p in sources},
         "scope": "Symbolic AllGather/AllReduce and optional RDMA network simulation; no GPU numerical execution"})
    history, cache = [], {}
    replans_used, replan_records = 0, []
    best, best_plan, first_valid, first_valid_plan = None, None, None, None
    stop_reason, fatal = "round_budget", None
    result, baseline_rows = None, []

    def assess(plan, folder, is_baseline=False):
        rt.guard()
        folder.mkdir(parents=True, exist_ok=True)
        checked = audit_plan(plan, task, topology)
        save(folder / "validation.json", checked)
        if not checked["valid"]:
            raise ValueError("independent validation failed: " + str(checked["errors"][:12]))
        diagnostics = static_diagnostics(plan, topology)
        s_bounds = static_plan_bounds(plan, task, topology)
        save(folder / "diagnostics.json", diagnostics)
        save(folder / "static_bounds.json", s_bounds)
        save(folder / "plan.json", plan)
        if evaluation == "semantic":
            return {"status": "semantic_valid", "duration_ns": None, "diagnostics": diagnostics,
                    "static_bounds": s_bounds,
                    "physical_edge_hotspots": diagnostics.get("physical_edge_projection")}
        if not is_baseline and rt.simulations-rt.baseline_simulations >= rt.limits["simulations"]:
            raise BudgetExhausted("simulation_budget")
        from .dag_backend import run_native_dag, audit_dag_replay
        rt.simulations += 1
        if is_baseline:
            rt.baseline_simulations += 1
        rt.event("simulation_started", artifact=str(folder.relative_to(out)))
        result = run_native_dag(root, simai, plan, topology, folder, timeout=min(timeout, max(0.01, rt.remaining())))
        if result["status"] != "completed":
            raise RuntimeError("native evaluation failed: " + result["status"] + "; " + result.get("error", "see native_result.json"))
        audit = audit_dag_replay(plan, folder, task=task)
        save(folder / "replay_audit.json", audit)
        if not audit["valid"]:
            raise RuntimeError("completed-QP dependency audit failed: " + str(audit["errors"][:8]))
        rt.event("simulation_completed", artifact=str(folder.relative_to(out)), duration_ns=result["duration_ns"])
        edge_proj = physical_edge_load_projection(plan, topology, measured_duration_ns=result["duration_ns"])
        out_res = {"status": "completed", "duration_ns": result["duration_ns"], "audit_valid": True,
                   "diagnostics": diagnostics, "static_bounds": s_bounds,
                   "physical_edge_hotspots": edge_proj,
                   "measured_stages": audit.get("stages", []), "native": result}
        if audit.get("observed_rank_qp_peaks"):
            out_res["observed_rank_qp_peaks"] = audit["observed_rank_qp_peaks"]
        if "channel_summary" in audit:
            out_res["measured_channels"] = audit["channel_summary"]
        return out_res

    def retain(result, plan, artifact):
        nonlocal best, best_plan, first_valid, first_valid_plan
        saved = dict(result, artifact=artifact)
        if first_valid is None:
            first_valid, first_valid_plan = saved, copy.deepcopy(plan)
            save(out / "first_valid.json", first_valid)
            save(out / "first_valid_plan.json", first_valid_plan)
        if result["duration_ns"] is not None and (best is None or result["duration_ns"] < best["duration_ns"]):
            best, best_plan = saved, copy.deepcopy(plan)
            save(out / "best.json", best)
            save(out / "best_plan.json", best_plan)

    def assess_baseline(plan, folder):
        try:
            return assess(plan, folder, is_baseline=True)
        except BudgetExhausted:
            raise
        except RuntimeError as exc:
            raise BaselineEvaluationError(str(exc)) from exc

    def cache_baseline(row, plan):
        cache[schedule_hash(plan)] = dict(row)

    try:
        result, baseline, baseline_rows = select_baseline(
            task, out / "baseline", assess_baseline,
            convert=lambda plan: decode(json.dumps(from_legacy(plan)), task), on_valid=cache_baseline)
        retain(result, baseline, result['artifact'])
        baseline_bracket = compare_with_bounds(bounds, baseline=result, candidate=result, baseline_candidates=baseline_rows)
        save(out / "baseline" / "bounds_comparison.json", baseline_bracket)
        rt.event("baseline_completed", result=result, baseline_headroom_ratio=baseline_bracket["baseline_headroom_ratio"])
        knowledge = load_for_task(root, task)
        save(out / "knowledge_selection.json", knowledge)

        def _compact_knowledge(k):
            algos = [
                {field: a[field] for field in ("id", "name", "operations", "conditions", "strengths", "weaknesses") if field in a}
                for a in k.get("algorithms", [])
            ]
            patterns = [
                {field: p[field] for field in ("id", "name", "operations", "summary", "mechanism", "conditions") if field in p}
                for p in k.get("design_patterns", [])
            ]
            ctx = {
                "design_patterns": patterns,
                "execution_boundary": k.get("execution_boundary"),
            }
            return algos, ctx

        planner_algos, planner_kctx = _compact_knowledge(knowledge)

        def _compact_result(res, keep_top_stages=0):
            if not isinstance(res, dict):
                return res
            out_b = {k: res[k] for k in ("round", "proposal_id", "status", "duration_ns", "artifact",
                                         "audit_valid", "static_bounds", "bounds_comparison", "error") if k in res}
            if isinstance(res.get("diagnostics"), dict):
                out_b["diagnostics"] = {k: v for k, v in res["diagnostics"].items() if k != "stage_metrics"}
            if isinstance(res.get("measured_stages"), list):
                out_b["measured_stage_count"] = len(res["measured_stages"])
                if keep_top_stages > 0:
                    ranked_st = sorted(res["measured_stages"], key=lambda s: -(s.get("duration_ns") or 0))
                    out_b["top_slowest_stages"] = ranked_st[:keep_top_stages]
            hotspots = res.get("physical_edge_hotspots")
            if isinstance(hotspots, dict):
                compact_h = {k: v for k, v in hotspots.items() if k not in ("edges", "per_edge", "edge_loads")}
                for list_key in ("top_edges", "bottleneck_edges", "edges"):
                    if isinstance(hotspots.get(list_key), list):
                        compact_h[list_key] = hotspots[list_key][:8]
                out_b["physical_edge_hotspots"] = compact_h
            return out_b

        large_scale = task["n"] >= 16
        planner_baseline = _compact_result(result)
        role_baseline = planner_baseline if large_scale else result
        rsi_by_role, rsi_used_ids = {}, []
        if rsi_kb_path is not None or rsi_shadow_card is not None:
            rsi_cards = load_rsi_cards(rsi_kb_path) if rsi_kb_path is not None else []
            rsi_trace = {}
            seen_ids = set()
            for role in ROLES:
                ret = retrieve_rsi(
                    rsi_cards, task, role, route=rsi_route, limit=rsi_limit,
                    allowed_statuses=rsi_allowed_statuses, shadow_card=rsi_shadow_card
                )
                rsi_trace[role] = ret
                selected_cards = [item["card"] for item in ret["selected"]]
                rsi_by_role[role] = selected_cards
                for card in selected_cards:
                    seen_ids.add(card["id"])
            rsi_used_ids = sorted(seen_ids)
            save(out / "rsi_knowledge_trace.json", {
                "kb_path": str(rsi_kb_path) if rsi_kb_path is not None else None,
                "route": rsi_route,
                "allowed_statuses": list(rsi_allowed_statuses) if rsi_allowed_statuses is not None else None,
                "shadow_card_id": rsi_shadow_card.get("id") if isinstance(rsi_shadow_card, dict) else None,
                "used_card_ids": rsi_used_ids,
                "by_role": rsi_trace,
            })

        def with_rsi(role, payload):
            cards_for_role = rsi_by_role.get(role)
            if cards_for_role:
                out_payload = dict(payload)
                out_payload["rsi_knowledge"] = cards_for_role
                return out_payload
            return payload

        planning = rt.call("planner", with_rsi("planner", {"phase": "initial", "task": task, "theoretical_bounds": compact_bounds,
                          "baseline_bounds": baseline_bracket, "knowledge": planner_algos,
                          "knowledge_context": planner_kctx,
                          "baseline": planner_baseline, "limits": rt.limits}))
        proposals = list(planning["proposals"])
        save(out / "proposals.json", {"proposals": proposals, "replans": replan_records})
        decision = rt.call("chief", with_rsi("chief", {"phase": "select", "task": task, "theoretical_bounds": compact_bounds,
                           "baseline_bounds": baseline_bracket, "proposals": proposals,
                           "baseline": role_baseline, "history": [], "limits": rt.limits}), proposals)
        selected = decision["proposal_id"]
        for index in range(rounds):
            rt.guard()
            if decision["action"] == "stop":
                stop_reason = "chief_stop"
                break
            proposal = next(p for p in proposals if p["id"] == selected)
            folder = out / f"round-{index:03d}"
            folder.mkdir()
            feedback = {"round": index, "proposal_id": selected}
            candidate = None
            try:
                gen_best_plan = best_plan
                if task["n"] >= 16 and isinstance(best_plan, dict):
                    gen_best_plan = {
                        "omitted_for_scale": True,
                        "n": task["n"],
                        "stage_count": len(best_plan.get("stages", [])),
                        "channels": best_plan.get("channels"),
                        "partition": best_plan.get("partition"),
                        "note": "Expanded transfer list omitted for n>=16 to save context; use compact macros.",
                    }
                role_best = _compact_result(best) if large_scale else best
                role_prev = (
                    {"candidate": history[-1].get("candidate"), "feedback": _compact_result(history[-1].get("feedback"), keep_top_stages=6), "review": history[-1].get("review")}
                    if (large_scale and history) else (history[-1] if history else None)
                )
                candidate = rt.call("generator", with_rsi("generator", {"task": task, "theoretical_bounds": compact_bounds,
                    "proposal": proposal, "chief_instruction": decision, "best": role_best, "best_plan": gen_best_plan,
                    "previous": role_prev, "round": index, "rounds": rounds}))
                save(folder / "candidate.json", candidate)
                plan = decode(json.dumps(candidate, allow_nan=False), task)
                digest = schedule_hash(plan)
                feedback["schedule_sha256"] = digest
                # Independently check even cache hits; model diagnostics never certify correctness.
                checked = audit_plan(plan, task, topology)
                if not checked["valid"]:
                    raise ValueError(str(checked["errors"][:12]))
                save(folder / "plan.json", plan)
                if digest in cache:
                    feedback.update(cache[digest], status="cached", cached_from=cache[digest]["artifact"])
                else:
                    measured = assess(plan, folder)
                    cache[digest] = dict(measured, artifact=folder.name)
                    feedback.update(measured)
                feedback["bounds_comparison"] = compare_with_bounds(
                    bounds, baseline=result, candidate=feedback, baseline_candidates=baseline_rows)
                retain(feedback, plan, folder.name)
            except BudgetExhausted:
                raise
            except (ValueError, TypeError, KeyError, RecursionError) as exc:
                feedback.update(status="rejected", error=str(exc)[:4000])
            except (RuntimeError, OSError) as exc:
                feedback.update(status="evaluation_error", error=str(exc)[:4000])
            save(folder / "feedback.json", feedback)
            rt.event("candidate_evaluated", **feedback)
            record = {"candidate": candidate, "feedback": feedback}
            history.append(record)
            save(out / "history.json", history)
            lb_ns = bounds.get("theoretical_lower_bound_ns")
            if (not offline and best is not None and best.get("duration_ns") is not None
                    and lb_ns and best["duration_ns"] <= 1.15 * lb_ns):
                stop_reason = "near_theoretical_bound"
                break
            if not offline and index == rounds - 1:
                break
            remaining_rounds = rounds - index - 1
            replan_gate = _replan_gate(
                history, proposals, replans_used, max_replans, remaining_rounds,
                rt.limits["model_calls"] - rt.calls, evaluation, result, best, bounds
            )
            # Audit suggestions cannot override deterministic rejection or change measured duration.
            try:
                role_fb = _compact_result(feedback, keep_top_stages=8) if large_scale else feedback
                role_best_now = _compact_result(best) if large_scale else best
                review = rt.call("auditor", with_rsi("auditor", {"task": task, "theoretical_bounds": compact_bounds,
                    "proposal": proposal, "candidate": candidate,
                    "feedback": role_fb, "baseline": role_baseline, "best": role_best_now,
                    "replan_status": replan_gate}))
            except BudgetExhausted:
                raise
            except (ValueError, RuntimeError, OSError, TypeError) as exc:
                review = {"status": "review_error", "error": str(exc)[:2000]}
            record["review"] = review
            save(folder / "review.json", review)
            save(out / "history.json", history)
            if index == rounds - 1:
                break
            # Recompute gate after auditor call so remaining_model_calls is exact.
            replan_gate = _replan_gate(
                history, proposals, replans_used, max_replans, remaining_rounds,
                rt.limits["model_calls"] - rt.calls, evaluation, result, best, bounds
            )
            # Chief receives compact history, the full last candidate is retained for targeted repair.
            role_latest = (
                {"candidate": record.get("candidate"), "feedback": _compact_result(record.get("feedback"), keep_top_stages=6), "review": record.get("review")}
                if large_scale else record
            )
            role_hist = [
                {"feedback": _compact_result(h["feedback"]) if large_scale else h["feedback"], "review": h.get("review")}
                for h in history
            ]
            decision = rt.call("chief", with_rsi("chief", {"phase": "adjust", "task": task, "theoretical_bounds": compact_bounds,
                "proposals": proposals, "current_proposal_id": selected, "latest": role_latest,
                "best": _compact_result(best) if large_scale else best,
                "history": role_hist,
                "replan_status": replan_gate,
                "remaining_rounds": remaining_rounds, "limits": rt.limits,
                "model_calls_used": rt.calls, "simulations_used": rt.simulations}), proposals)
            if decision["action"] == "refine" and decision["proposal_id"] != selected:
                raise ValueError("refine must keep the current proposal; use pivot to switch")
            if decision["action"] == "replan":
                if not replan_gate["allowed"]:
                    raise ValueError("replan disallowed by hard gate: " + "; ".join(replan_gate["blocked_reasons"]))
                save(folder / "chief_decision.json", decision)
                rt.event("chief_decision", **decision)
                replans_used += 1
                replan_brief = _build_replan_brief(
                    replans_used, decision, review, proposals, history, result, bounds
                )
                save(folder / "replan_brief.json", replan_brief)
                rt.event("replan_started", replan_index=replans_used, reason=decision["reason"])
                existing_ids = [p["id"] for p in proposals]
                replan_resp = rt.call("planner", with_rsi("planner", {
                    "phase": "replan",
                    "task": task,
                    "theoretical_bounds": compact_bounds,
                    "baseline_bounds": baseline_bracket,
                    "knowledge": planner_algos,
                    "knowledge_context": planner_kctx,
                    "baseline": planner_baseline,
                    "replan_brief": replan_brief,
                    "existing_proposal_ids": existing_ids,
                    "limits": rt.limits,
                }), existing_proposal_ids=existing_ids)
                new_proposals = list(replan_resp["proposals"])
                save(folder / "replan_proposals.json", replan_resp)
                proposals.extend(new_proposals)
                replan_records.append({
                    "replan_index": replans_used,
                    "triggered_after_round": index,
                    "reason": decision["reason"],
                    "new_proposal_ids": [p["id"] for p in new_proposals],
                    "brief_artifact": str((folder / "replan_brief.json").relative_to(out)),
                })
                save(out / "proposals.json", {"proposals": proposals, "replans": replan_records})
                rt.event("replan_completed", replan_index=replans_used,
                         new_proposal_ids=[p["id"] for p in new_proposals])
                if len(new_proposals) == 1:
                    selected = new_proposals[0]["id"]
                    decision = {"action": "pivot", "reason": "replan: " + decision["reason"], "proposal_id": selected}
                else:
                    decision = rt.call("chief", {
                        "phase": "select_replan",
                        "task": task,
                        "theoretical_bounds": compact_bounds,
                        "baseline_bounds": baseline_bracket,
                        "proposals": new_proposals,
                        "all_proposals": proposals,
                        "replan_brief": replan_brief,
                        "baseline": result,
                        "best": best,
                        "remaining_rounds": remaining_rounds,
                        "limits": rt.limits,
                    }, new_proposals)
                    if decision["action"] == "replan":
                        raise ValueError("select_replan cannot immediately re-trigger replan")
                    save(folder / "replan_selection.json", decision)
                    rt.event("replan_selected", **decision)
                    selected = decision["proposal_id"]
                continue
            selected = decision["proposal_id"]
            save(folder / "chief_decision.json", decision)
            rt.event("chief_decision", **decision)
    except BudgetExhausted as exc:
        stop_reason = str(exc)
    except (ValueError, RuntimeError, OSError, TypeError, KeyError) as exc:
        stop_reason, fatal = "runtime_error", str(exc)[:4000]
        rt.event("runtime_error", error=fatal)
    bounds_cmp = compare_with_bounds(
        bounds, baseline=result, candidate=best if best is not None else first_valid,
        baseline_candidates=baseline_rows)
    summary = {"provider": "offline_fixture" if offline else "chat_completions", "evaluation": evaluation,
        "stop_reason": stop_reason, "error": fatal, "rounds_completed": len(history),
        "replans_used": replans_used, "max_replans": max_replans,
        "model_calls": rt.calls, "simulations": rt.simulations, "usage": rt.usage,
        "baseline_simulations": rt.baseline_simulations,
        "search_simulations": rt.simulations-rt.baseline_simulations,
        "theoretical_bounds": compact_bounds,
        "bounds_comparison": bounds_cmp,
        "baseline": result, "baseline_candidates": baseline_rows,
        "elapsed_s": time.monotonic()-rt.started, "best": best, "first_valid": first_valid,
        "performance_ranked": best is not None, "optimality_proven": False,
        "speedup_vs_baseline": result["duration_ns"]/best["duration_ns"] if result and best else None,
        "speedup_vs_ring": next((r['duration_ns']/best['duration_ns'] for r in baseline_rows
                                 if r['name'] == 'ring' and r['status'] == 'completed'), None) if best else None,
        "candidate_statuses": [h["feedback"]["status"] for h in history]}
    summary["generated_valid_candidates"] = sum(h["feedback"]["status"] in ("cached", "semantic_valid", "completed") for h in history)
    summary["outcome"] = ("failed" if fatal else "candidate_validated" if summary["generated_valid_candidates"] else "baseline_only")
    if rsi_kb_path is not None or rsi_shadow_card is not None:
        summary["rsi_knowledge_used"] = rsi_used_ids
    from .token_usage import summarize
    summary["token_usage"] = summarize(out)["total"]
    save(out / "summary.json", summary)
    rt.event("finished", stop_reason=stop_reason, error=fatal)
    return summary
