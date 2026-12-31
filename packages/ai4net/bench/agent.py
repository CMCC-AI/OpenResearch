"""Minimal feedback agent. Candidate data never controls evaluator code or task size."""
import hashlib
import json
import os
import pathlib
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request

from .algorithms import generate
from .baselines import FAMILIES, BaselineEvaluationError, select_baseline
from .bounds import compare_with_bounds, compute_bounds
from .intent import translate
from .topology import create, describe, from_description, scenario
from .verify import validate

SYSTEM = """Design an AllGather communication algorithm for the supplied fixed task.
Return ONLY a JSON object: {"name":"short name", "rationale":"brief explanation",
"transfers":[[origin,src,dst], ...]}. No code, markdown, or additional fields.
OPTIONAL scheduling: instead use [origin,src,dst,stage] for EVERY transfer.
Never mix 3- and 4-element transfers. Obey task.execution.schedule_mode:
auto permits only triples, explicit permits only quadruples, optional allows either.
Explicit stage IDs must be contiguous from 0, nonempty, below max_stages.
Stage k starts after ALL stage k-1 transfers complete plus the launch delay.
A source must already own the origin BEFORE the stage; same-stage forwarding is
invalid. A stage is an order/barrier, not an absolute time in ns. You may delay
ready transfers to later stages to reduce concurrent contention. Idle stages
are unsupported. Without stages the translator launches maximal ready sets.
Each rank starts with its own origin atom. Every foreign origin must be received
exactly once at every destination. The sender must obtain the origin before it
can forward it. Instructions are unordered intents, not sequential commands.
The translator merges same-stage atoms on the same directed peer pair, then
waits for a global stage barrier. Stage choices change coalescing and contention.
Each atom has the fixed per-rank input size. All links and resource assumptions
are provided in task. Minimize measured SimAI duration_ns, while passing exact
symbolic provenance, fixed-task contract, and actual completed-QP audits.
Use feedback to repair invalid proposals or improve the best valid proposal.
A duplicate translated schedule is cached and does not earn a new measurement.
You may propose arbitrary forwarding trees; you are not restricted to baselines.
The result is best found within this budget, never a proof of optimality."""


def save(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding="utf-8")


def task_spec(n, size, kind, schedule_mode="optional", scenario_name=None, bw=100):
    if type(n) is not int or not 4 <= n <= 64 or type(size) is not int or size <= 0:
        raise ValueError("require integer 4 <= n <= 64 and positive per-rank bytes")
    if type(bw) is not int or bw <= 0:
        raise ValueError("bw must be a positive integer Gbps")
    topology = create(kind, n, bw=bw)
    if scenario_name is not None:
        topology = scenario(topology, scenario_name)
    if schedule_mode not in ("auto", "optional", "explicit"):
        raise ValueError("schedule_mode must be auto, optional or explicit")
    return {"op": "allgather", "n": n, "input_bytes_per_rank": size,
            "pieces": 1, "max_sends": n-1, "max_recvs": n-1,
            "topology": describe(topology),
            "execution": {"barriers": "global", "launch_ns_per_stage": 6000,
                          "schedule_mode": schedule_mode, "max_stages": 256,
                          "stage_semantics": "contiguous nonempty stages from 0; no same-stage forwarding",
                          "shared_endpoint_injection_cap": None,
                          "gpu_compute": False, "payload_values": "symbolic"}}


def decode_candidate(raw, task):
    if len(raw.encode("utf-8")) > 1_000_000:
        raise ValueError("candidate exceeds 1 MB limit")
    candidate = json.loads(raw)
    if not isinstance(candidate, dict) or set(candidate) != {"name", "rationale", "transfers"}:
        raise ValueError("expected exactly name, rationale, transfers")
    if not isinstance(candidate["name"], str) or not 1 <= len(candidate["name"]) <= 128:
        raise ValueError("invalid candidate name")
    if not isinstance(candidate["rationale"], str) or len(candidate["rationale"]) > 4000:
        raise ValueError("invalid rationale")
    edges = candidate["transfers"]
    n = task["n"]
    if not isinstance(edges, list) or len(edges) != n * (n-1):
        raise ValueError("expected exactly N*(N-1) transfers")
    width = len(edges[0]) if isinstance(edges[0], list) else 0
    if width not in (3, 4):
        raise ValueError("transfers must all be [origin,src,dst] or [origin,src,dst,stage]")
    mode = task["execution"].get("schedule_mode", "optional")
    if (mode == "auto" and width != 3) or (mode == "explicit" and width != 4):
        raise ValueError(f"candidate does not match task schedule_mode={mode}")
    for edge in edges:
        if (not isinstance(edge, list) or len(edge) != width or
                any(type(r) is not int or not 0 <= r < n for r in edge[:3])):
            raise ValueError("inconsistent transfer format or invalid integer ranks")
    # Validate stages before sorting to report bad types without comparison errors.
    if width == 4 and any(type(e[3]) is not int or not 0 <= e[3] <
                         task["execution"].get("max_stages", 256) for e in edges):
        raise ValueError("stage must be a nonnegative integer below task max_stages")
    # Canonical order removes spurious differences due only to response ordering.
    edges = sorted(edges)
    dsl = "\n".join(f"instr {i}: D({e[0]}): G({e[1]}) => G({e[2]})"
                    for i, e in enumerate(edges))
    stages = [e[3] for e in edges] if width == 4 else None
    plan, lowering = translate(dsl, n, task["input_bytes_per_rank"], stages,
                               task["execution"].get("max_stages", 256))
    check_contract(plan, task)
    return candidate, dsl, plan, lowering


def check_contract(plan, task):
    required = {"op": "allgather", "n": task["n"],
                "input_bytes": task["input_bytes_per_rank"],
                "atom_bytes": task["input_bytes_per_rank"], "pieces": 1,
                "max_sends": task["max_sends"], "max_recvs": task["max_recvs"]}
    if any(plan.get(k) != v for k, v in required.items()):
        raise ValueError("plan violates independent task contract")
    if (len(plan["stages"]) > task["execution"].get("max_stages", 256) or
            any(not stage for stage in plan["stages"])):
        raise ValueError("plan violates task stage limit or contains idle stages")


def plan_hash(plan):
    stages = [sorted((f["src"], f["dst"], f["bytes"],
                      tuple(sorted((k, tuple(v)) for k, v in f["data"].items())))
                     for f in stage) for stage in plan["stages"]]
    return hashlib.sha256(json.dumps(stages, sort_keys=True).encode()).hexdigest()


class ChatProvider:
    """Minimal configurable /chat/completions JSON-over-HTTP adapter (no SDK)."""
    def __init__(self, base_url, model, key_env="LLM_API_KEY", timeout=120):
        url = urllib.parse.urlsplit(base_url)
        if url.scheme not in ("https", "http") or not url.netloc or url.username or url.password or url.query or url.fragment:
            raise ValueError("base URL must be an HTTP(S) API root without credentials/query")
        key = os.environ.get(key_env)
        if not key:
            raise ValueError(f"missing API key environment variable: {key_env}")
        if not model:
            raise ValueError("model is required")
        self.base_url, self.model = base_url.rstrip("/"), model
        self.key, self.timeout = key, timeout
        if timeout <= 0:
            raise ValueError("model timeout must be positive")

    def _read(self, request):
        started = time.monotonic()
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                payload = response.read(2_000_001)
        except urllib.error.HTTPError as exc:
            raise RuntimeError(f"model HTTP error {exc.code}; response body omitted") from None
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            cause = exc.reason if isinstance(exc, urllib.error.URLError) else exc
            if isinstance(cause, ssl.SSLCertVerificationError):
                category = "TLS certificate verification failed"
            elif isinstance(cause, TimeoutError):
                category = "connection/read timeout"
            else:
                category = "network/proxy/TLS connection failed"
            # Avoid logging raw exception strings: proxy URLs may contain credentials.
            detail = f"type={type(cause).__name__}, errno={getattr(cause, 'errno', None)}"
            raise RuntimeError(f"{category}; {detail}; elapsed_s={time.monotonic()-started:.1f}; "
                               f"configured_timeout_s={self.timeout}") from None
        if len(payload) > 2_000_000:
            raise RuntimeError("model response exceeds 2 MB")
        return payload

    def check_models(self):
        request = urllib.request.Request(self.base_url + "/models",
                                         headers={"Authorization": "Bearer " + self.key})
        try:
            envelope = json.loads(self._read(request))
            ids = [item["id"] for item in envelope["data"]]
        except (ValueError, KeyError, TypeError):
            raise RuntimeError("invalid /models response") from None
        return {"status": "connected", "model": self.model,
                "model_listed": self.model in ids, "available_model_ids": ids,
                "note": "GET /models only; generation not tested"}

    def request(self, messages):
        return {"model": self.model, "messages": messages,
                "max_completion_tokens": 12000}

    def _read_stream_or_json(self, request):
        started = time.monotonic()
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                ctype = ""
                if hasattr(response, "headers") and response.headers is not None:
                    ctype = str(response.headers.get("Content-Type", "")).lower()
                is_sse = "text/event-stream" in ctype
                if not is_sse and not hasattr(response, "readline"):
                    payload = response.read(2_000_001)
                    if len(payload) > 2_000_000:
                        raise RuntimeError("model response exceeds 2 MB")
                    return json.loads(payload)

                content_parts, reasoning_parts = [], []
                meta = {"id": None, "model": self.model, "finish_reason": None, "usage": None}
                total_bytes = 0
                raw_buf = bytearray()
                saw_sse = is_sse
                while True:
                    line = response.readline()
                    if not line:
                        break
                    total_bytes += len(line)
                    if total_bytes > 8_000_000:
                        raise RuntimeError("model stream response exceeds 8 MB")
                    stripped = line.strip()
                    if not saw_sse:
                        if not stripped:
                            continue
                        if stripped.startswith(b"data:"):
                            saw_sse = True
                        else:
                            raw_buf.extend(line)
                            rest = response.read(2_000_001 - len(raw_buf))
                            raw_buf.extend(rest)
                            if len(raw_buf) > 2_000_000:
                                raise RuntimeError("model response exceeds 2 MB")
                            return json.loads(bytes(raw_buf))
                    if not stripped or stripped.startswith(b":"):
                        continue
                    if not stripped.startswith(b"data:"):
                        continue
                    data_bytes = stripped[5:].strip()
                    if data_bytes == b"[DONE]":
                        break
                    chunk = json.loads(data_bytes)
                    if chunk.get("id"):
                        meta["id"] = chunk["id"]
                    if chunk.get("model"):
                        meta["model"] = chunk["model"]
                    if isinstance(chunk.get("usage"), dict):
                        meta["usage"] = chunk["usage"]
                    for ch in chunk.get("choices") or ():
                        if isinstance(ch.get("usage"), dict):
                            meta["usage"] = ch["usage"]
                        if ch.get("finish_reason") is not None:
                            meta["finish_reason"] = ch["finish_reason"]
                        delta = ch.get("delta") or ch.get("message") or {}
                        if isinstance(delta.get("content"), str):
                            content_parts.append(delta["content"])
                        if isinstance(delta.get("reasoning_content"), str):
                            reasoning_parts.append(delta["reasoning_content"])
                if not saw_sse:
                    return json.loads(bytes(raw_buf))
                msg = {"role": "assistant", "content": "".join(content_parts)}
                if reasoning_parts:
                    msg["reasoning_content"] = "".join(reasoning_parts)
                env = {
                    "id": meta["id"],
                    "model": meta["model"],
                    "choices": [{"index": 0, "message": msg, "finish_reason": meta["finish_reason"]}],
                }
                if meta["usage"] is not None:
                    env["usage"] = meta["usage"]
                return env
        except urllib.error.HTTPError as exc:
            raise RuntimeError(f"model HTTP error {exc.code}; response body omitted") from None
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            cause = exc.reason if isinstance(exc, urllib.error.URLError) else exc
            if isinstance(cause, ssl.SSLCertVerificationError):
                category = "TLS certificate verification failed"
            elif isinstance(cause, TimeoutError):
                category = "connection/read timeout"
            else:
                category = "network/proxy/TLS connection failed"
            detail = f"type={type(cause).__name__}, errno={getattr(cause, 'errno', None)}"
            raise RuntimeError(f"{category}; {detail}; elapsed_s={time.monotonic()-started:.1f}; "
                               f"configured_timeout_s={self.timeout}") from None

    def propose(self, messages):
        body = dict(self.request(messages))
        if "stream" not in body:
            body["stream"] = True
            body.setdefault("stream_options", {"include_usage": True})
        request = urllib.request.Request(
            self.base_url + "/chat/completions",
            data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json", "Authorization": "Bearer " + self.key})
        from .token_usage import Call
        ledger = Call(self)
        envelope, failure = None, None
        try:
            try:
                if "_read" in self.__dict__ or type(self)._read is not ChatProvider._read:
                    envelope = json.loads(self._read(request))
                else:
                    envelope = self._read_stream_or_json(request)
                raw = envelope["choices"][0]["message"]["content"]
                if not isinstance(raw, str):
                    raise ValueError("content is not text")
            except RuntimeError:
                raise
            except (ValueError, KeyError, IndexError, TypeError):
                raise RuntimeError("invalid chat/completions response envelope") from None
            return raw, envelope
        except BaseException as exc:
            failure = exc
            raise
        finally:
            ledger.finish(envelope, failure)



class OfflineProvider:
    """Deterministic integration fixture, explicitly NOT an LLM or search result."""
    def __init__(self, n):
        self.n, self.calls = n, 0

    def request(self, messages):
        return {"provider": "offline_fixture", "messages": messages}

    def propose(self, messages):
        context = json.loads(messages[-1]["content"])
        history = context["history"]
        if self.calls == 0:
            edges = [[o, next(s for s in range(self.n) if s not in (o, d)), d]
                     for o in range(self.n) for d in range(self.n) if o != d]
            name = "deliberate-dependency-error"
        else:
            if not any(r["status"] == "rejected" for r in history):
                raise RuntimeError("offline fixture expected rejection feedback")
            edges = [[o, o, d] for o in range(self.n) for d in range(self.n) if o != d]
            name = "direct-after-feedback"
        self.calls += 1
        raw = json.dumps({"name": name, "rationale": "offline integration fixture",
                          "transfers": edges})
        return raw, {"provider": "offline_fixture", "call": self.calls, "content": raw}


def evaluate(root, simai, task, topology, plan, folder, timeout):
    # Lazy imports allow contract/provider tests to run on Windows too.
    from .backend import run_native
    from scripts.run_hamiltonian_experiment import audit_replay
    check_contract(plan, task)
    verification = validate(plan, topology)
    save(folder / "validation.json", verification)
    if not verification["valid"]:
        raise ValueError("symbolic validation failed: " + str(verification["errors"][:8]))
    native = run_native(root, simai, plan, topology, folder, timeout=timeout)
    if native["status"] != "completed":
        raise RuntimeError("SimAI backend status: " + native["status"])
    audit = audit_replay(plan, folder)
    if not audit["valid"]:
        raise RuntimeError("completed-QP audit failed")
    return {"status": "completed", "duration_ns": native["duration_ns"],
            "stages": len(plan["stages"]), "qps": audit["qps"],
            "payload_bytes": audit["total_payload_bytes"], "audit_valid": True}


def search(root, simai, task, provider, out, rounds=3, timeout=180):
    if not 1 <= rounds <= 50:
        raise ValueError("rounds must be in [1,50]")
    out = pathlib.Path(out).resolve()
    out.mkdir(parents=True, exist_ok=False)
    save(out / "task.json", task)
    topology = from_description(task["topology"])
    if describe(topology) != task["topology"]:
        raise ValueError("task topology differs from actual evaluator topology")
    bounds = compute_bounds(task, topology)
    save(out / "bounds.json", bounds)
    compact_bounds = {
        "artifact": "bounds.json",
        "theoretical_lower_bound_ns": bounds["theoretical_lower_bound_ns"],
        "pure_bandwidth_lb_ns": bounds["pure_bandwidth_lb_ns"],
        "pure_latency_lb_ns": bounds["pure_latency_lb_ns"],
        "dominant_regime": bounds["dominant_regime"],
        "tightest_bound_source": bounds["tightest_bound_source"],
        "bottleneck_links": bounds["bottleneck_links"][:8],
        "topology_profile": bounds["topology_profile"],
    }
    files = [pathlib.Path(__file__), root / "bench/intent.py", root / "bench/verify.py",
             root / "bench/algorithms.py", root / "bench/baselines.py", root / "bench/bounds.py",
             root / "bench/topology.py", root / "bench/backend.py",
             root / "scripts/run_agent.py", root / "scripts/run_hamiltonian_experiment.py",
             root / "native/replay.cc", root / "native/simai-replay",
             pathlib.Path(simai) / "astra-sim-alibabacloud/inputs/config/SimAI.conf"]
    offline = isinstance(provider, OfflineProvider)
    save(out / "manifest.json", {
        "provider": "offline_fixture" if offline else "chat_completions",
        "model": getattr(provider, "model", None), "base_url": getattr(provider, "base_url", None),
        "model_timeout_s": getattr(provider, "timeout", None),
        "rounds": rounds, "timeout_s": timeout, "system_prompt": SYSTEM,
        "baseline_policy": {"families": FAMILIES[task['op']], "metric": "duration_ns"},
        "scope": "network simulation; fixed single-atom AllGather; best found, not optimum",
        "source_sha256": {str(p): hashlib.sha256(p.read_bytes()).hexdigest() for p in files}})
    cache = {}

    def assess_baseline(plan, folder):
        save(folder / 'plan.json', plan)
        try:
            return evaluate(root, simai, task, topology, plan, folder, timeout)
        except RuntimeError as exc:
            raise BaselineEvaluationError(str(exc)) from exc

    def cache_baseline(row, plan):
        cache[plan_hash(plan)] = dict(row)

    baseline, baseline_plan, baseline_rows = select_baseline(
        task, out / 'baseline', assess_baseline, on_valid=cache_baseline)
    ring = next((r for r in baseline_rows if r['name'] == 'ring' and r['status'] == 'completed'), None)
    best = dict(baseline)
    best_plan = baseline_plan
    history = []
    for index in range(rounds):
        folder = out / f"round-{index:03d}"
        folder.mkdir()
        # Keep candidate structures available to subsequent proposals, not just timings.
        messages = [{"role": "system", "content": SYSTEM},
                    {"role": "user", "content": json.dumps({
                        "task": task, "theoretical_bounds": compact_bounds,
                        "round": index, "budget": rounds,
                        "baseline": baseline, "best": best, "history": history}, ensure_ascii=False)}]
        save(folder / "request.json", provider.request(messages))
        feedback = {"round": index, "artifact": folder.name}
        candidate = None
        try:
            try:
                from .token_usage import bind
                bind(provider, out, "generator")
                raw, envelope = provider.propose(messages)
            except Exception as exc:
                raise RuntimeError("provider failed: " + str(exc)) from None
            save(folder / "response.json", envelope)
            (folder / "candidate.txt").write_text(raw, encoding="utf-8")
            candidate, dsl, plan, lowering = decode_candidate(raw, task)
            feedback["name"] = candidate["name"]
            (folder / "intent.dsl").write_text(dsl, encoding="utf-8")
            save(folder / "candidate.json", candidate)
            save(folder / "plan.json", plan)
            save(folder / "lowering.json", lowering)
            feedback["scheduling_mode"] = lowering["scheduling_mode"]
            digest = plan_hash(plan)
            feedback["schedule_sha256"] = digest
            if digest in cache:
                prior = cache[digest]
                feedback.update(status="cached", duration_ns=prior["duration_ns"],
                                cached_from=prior["artifact"], audit_valid=prior["audit_valid"])
            else:
                feedback.update(evaluate(root, simai, task, topology, plan, folder, timeout))
                cache[digest] = dict(feedback)
                if feedback["duration_ns"] < best["duration_ns"]:
                    best, best_plan = dict(feedback), plan
        except (ValueError, TypeError, RecursionError) as exc:
            feedback.update(status="rejected", error=str(exc)[:2000])
        except RuntimeError as exc:
            feedback.update(status="evaluation_error", error=str(exc)[:2000])
        feedback["best_duration_ns"] = best["duration_ns"]
        feedback["speedup_vs_baseline"] = baseline["duration_ns"] / best["duration_ns"]
        feedback["speedup_vs_ring"] = ring["duration_ns"] / best["duration_ns"] if ring else None
        feedback["ratio_vs_theoretical_lb"] = (
            best["duration_ns"] / bounds["theoretical_lower_bound_ns"]
            if bounds["theoretical_lower_bound_ns"] else None
        )
        save(folder / "feedback.json", feedback)
        # Raw failed responses are included, so the model can repair its own errors.
        history.append(dict(feedback, proposal=(candidate if candidate else
                            (folder / "candidate.txt").read_text(encoding="utf-8")[:16000]
                            if (folder / "candidate.txt").exists() else None)))
        save(out / "history.json", history)
        save(out / "best_plan.json", best_plan)
        save(out / "best.json", best)
        print(json.dumps(feedback), flush=True)
    bounds_cmp = compare_with_bounds(bounds, baseline=baseline, candidate=best, baseline_candidates=baseline_rows)
    summary = {"provider": "offline_fixture" if offline else "chat_completions",
               "theoretical_bounds": compact_bounds,
               "bounds_comparison": bounds_cmp,
               "baseline": baseline, "best": best, "rounds": len(history),
               "baseline_candidates": baseline_rows,
               "new_valid_measurements": sum(h["status"] == "completed" for h in history),
               "rejected": sum(h["status"] == "rejected" for h in history),
               "cached": sum(h["status"] == "cached" for h in history),
               "errors": sum(h["status"] == "evaluation_error" for h in history),
               "speedup_vs_baseline": baseline["duration_ns"] / best["duration_ns"],
               "speedup_vs_ring": ring["duration_ns"] / best["duration_ns"] if ring else None}
    save(out / "summary.json", summary)
    return summary
