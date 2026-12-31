import json
import pathlib
import tempfile
import unittest
from unittest.mock import patch

from bench.baselines import FAMILIES, fixed_plan
from bench.bounds import (
    analytical_lower_bound,
    compare_with_bounds,
    compute_bounds,
    lp_relaxation_lower_bound,
    static_plan_bounds,
    topology_profile,
)
from bench.dag import audit_plan, decode, from_legacy, make_task
from bench.multi_agent import ROLES, OfflineRoles, search
from bench.topology import KINDS, create, describe, from_description, scenario

ROOT = pathlib.Path(__file__).resolve().parents[1]


class BoundsAndBaselineTests(unittest.TestCase):
    def test_topology_roundtrip_preserves_scenarios_and_metadata(self):
        for kind in KINDS:
            base = create(kind, 8)
            self.assertEqual(describe(from_description(describe(base))), describe(base))
            if kind != "fullmesh":
                deg = scenario(base, "degraded")
                self.assertEqual(describe(from_description(describe(deg))), describe(deg))
            part = scenario(base, "partitioned")
            self.assertEqual(describe(from_description(describe(part))), describe(part))

    def test_exact_closed_form_fullmesh_and_leaf_spine_bounds(self):
        # 1. Fullmesh AllGather (n=4, B_in=1024 B, bw=100 Gbps -> B_r=300 Gbps):
        #    Direct AllGather wire serialization = 3 * 1024 * 8 / 300 = 81.92 ns;
        #    1-stage launch (6000 ns) + 1-hop propagation (500 ns) = 6500 ns (latency-bound).
        t_small = make_task("allgather", 4, 1024, "fullmesh")
        b_small = compute_bounds(t_small)
        self.assertAlmostEqual(b_small["analytical"]["endpoint_bound_ns"], 81.92, places=5)
        self.assertAlmostEqual(b_small["lp_relaxation"]["lp_bandwidth_lb_ns"], 81.92, places=4)
        self.assertAlmostEqual(b_small["pure_latency_lb_ns"], 6500.0, places=5)
        self.assertEqual(b_small["dominant_regime"], "latency_bound")
        self.assertEqual(b_small["tightest_bound_source"], "latency")

        # 2. Leaf-Spine base AllGather (n=8, B_in=1 MiB, access=100 Gbps, rack uplink=200 Gbps):
        #    Endpoint bound = 7 * 1048576 * 8 / 100 = 587202.56 ns (bandwidth-bound).
        t_ag = make_task("allgather", 8, 1048576, "leaf_spine", 2, scenario_name="base")
        b_ag = compute_bounds(t_ag)
        self.assertAlmostEqual(b_ag["analytical"]["endpoint_bound_ns"], 587202.56, places=3)
        self.assertAlmostEqual(b_ag["lp_relaxation"]["lp_bandwidth_lb_ns"], 587202.56, places=2)
        self.assertAlmostEqual(b_ag["theoretical_lower_bound_ns"], 587202.56, places=2)
        self.assertEqual(b_ag["dominant_regime"], "bandwidth_bound")

        # 3. Leaf-Spine degraded AllGather (Rack 0 uplinks degraded to 2x25 = 50 Gbps):
        #    Rack 0 cut S={0,1,2,3} must receive/send 4 MiB over 50 Gbps -> 4 * 1048576 * 8 / 50 = 671088.64 ns > 587202.56 ns!
        t_deg = make_task("allgather", 8, 1048576, "leaf_spine", 2, scenario_name="degraded")
        b_deg = compute_bounds(t_deg)
        self.assertAlmostEqual(b_deg["analytical"]["endpoint_bound_ns"], 587202.56, places=3)
        self.assertAlmostEqual(b_deg["analytical"]["cut_bound_ns"], 671088.64, places=3)
        self.assertAlmostEqual(b_deg["lp_relaxation"]["lp_bandwidth_lb_ns"], 671088.64, places=2)
        self.assertAlmostEqual(b_deg["theoretical_lower_bound_ns"], 671088.64, places=2)
        self.assertIn(b_deg["tightest_bound_source"], ("physical_cut", "lp_relaxation"))
        # Dual shadow prices must sum to 1.0 and concentrate on degraded Rack 0 switch (node 8) uplinks!
        self.assertAlmostEqual(b_deg["lp_relaxation"]["dual_sensitivity_sum"], 1.0, places=4)
        top_links = b_deg["bottleneck_links"]
        self.assertTrue(top_links)
        self.assertTrue(all(8 in (lk["src"], lk["dst"]) and lk["bw_gbps"] == 25.0 for lk in top_links))
        self.assertAlmostEqual(sum(lk["sensitivity_share"] for lk in top_links), 1.0, places=4)

        # 4. Leaf-Spine base vs degraded AllReduce (n=8, B_in=1 MiB):
        #    Base: 2*(7/8)*1 MiB * 8 / 100 = 146800.64 ns;
        #    Degraded: Rack 0 cut requires >= 1 MiB over 50 Gbps -> 1048576 * 8 / 50 = 167772.16 ns > 146800.64 ns!
        ar_base = compute_bounds(make_task("allreduce", 8, 1048576, "leaf_spine", 2, scenario_name="base"))
        ar_deg = compute_bounds(make_task("allreduce", 8, 1048576, "leaf_spine", 2, scenario_name="degraded"))
        self.assertAlmostEqual(ar_base["theoretical_lower_bound_ns"], 146800.64, places=2)
        self.assertAlmostEqual(ar_deg["theoretical_lower_bound_ns"], 167772.16, places=2)

    def test_highs_and_gurobi_lp_agree_when_gurobi_available(self):
        for op in ("allgather", "allreduce"):
            for kind, scen in (("leaf_spine", "degraded"), ("torus_routers", "base"), ("dual_rail", "degraded")):
                task = make_task(op, 8, 524288, kind, 2, scenario_name=scen)
                hi = lp_relaxation_lower_bound(task, backend="highs")
                self.assertEqual(hi["status"], "optimal")
                gu = lp_relaxation_lower_bound(task, backend="gurobi")
                if gu["status"] == "optimal":
                    self.assertAlmostEqual(hi["lp_bandwidth_lb_ns"], gu["lp_bandwidth_lb_ns"], places=2)

    def test_soundness_every_valid_baseline_respects_theoretical_lower_bound(self):
        # Universal soundness invariant: no valid collective schedule's ideal multi-path static bound
        # or latency-aware critical path can ever beat the mathematical lower bound T_LB!
        for op, families in FAMILIES.items():
            for kind, scen in (("fullmesh", "base"), ("leaf_spine", "base"), ("leaf_spine", "degraded"), ("torus_routers", "base")):
                for n in (4, 8):
                    for size in (4096, 524288):
                        task = make_task(op, n, size, kind, 2, scenario_name=scen)
                        bounds = compute_bounds(task)
                        t_lb = bounds["theoretical_lower_bound_ns"]
                        bw_lb = bounds["pure_bandwidth_lb_ns"]
                        for fam in families:
                            with self.subTest(op=op, kind=kind, scen=scen, n=n, size=size, family=fam):
                                plan = decode(json.dumps(from_legacy(fixed_plan(task, fam))), task)
                                self.assertTrue(audit_plan(plan, task)["valid"])
                                sb = static_plan_bounds(plan, task)
                                self.assertGreaterEqual(sb["plan_ideal_multipath_serialization_ns"] + 1e-5, bw_lb)
                                self.assertGreaterEqual(sb["plan_static_lower_bound_ns"] + 1e-5, t_lb)
                                self.assertGreaterEqual(sb["critical_path_with_latency_ns"] + 1e-5, t_lb)

    def test_partitioned_topology_is_json_strict_without_nan_or_inf(self):
        task = make_task("allgather", 4, 4096, "leaf_spine", 1, scenario_name="partitioned")
        bounds = compute_bounds(task)
        self.assertFalse(bounds["reachable"])
        self.assertIsNone(bounds["theoretical_lower_bound_ns"])
        serialized = json.dumps(bounds, allow_nan=False)
        self.assertIn('"reachable": false', serialized)

    def test_multi_agent_records_bounds_and_degraded_scenario_bracket(self):
        task = make_task("allgather", 8, 1048576, "leaf_spine", 2, scenario_name="degraded")
        providers = {r: OfflineRoles(r) for r in ROLES}
        # Mock native durations >= T_LB (671,088.64 ns): hierarchical fastest at 750,000 ns, ring at 1,380,000 ns
        timings = [1380000, 980000, 1100000, 1050000, 1200000, 750000]
        with tempfile.TemporaryDirectory() as tmp:
            out = pathlib.Path(tmp) / "run"
            with patch("bench.dag_backend.run_native_dag", side_effect=[
                {"status": "completed", "duration_ns": t} for t in timings
            ]), patch("bench.dag_backend.audit_dag_replay", return_value={"valid": True, "errors": []}):
                summary = search(ROOT, "unused", task, providers, out, rounds=1, evaluation="native", max_simulations=0)
            self.assertIsNone(summary["error"])
            self.assertTrue((out / "bounds.json").is_file())
            self.assertEqual(summary["baseline"]["name"], "hierarchical")
            cmp_data = summary["bounds_comparison"]
            self.assertAlmostEqual(cmp_data["theoretical_lower_bound_ns"], 671088.64, places=2)
            self.assertEqual(cmp_data["baseline_upper_bound_ns"], 750000.0)
            self.assertAlmostEqual(cmp_data["baseline_headroom_ratio"], 750000.0 / 671088.64, places=5)
            self.assertTrue(cmp_data["bound_invariant_satisfied"])


if __name__ == "__main__":
    unittest.main()
