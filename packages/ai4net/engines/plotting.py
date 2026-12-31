"""Publication-grade figure exporter (300 DPI PNG + vector SVG) for CCL, CC, and LB results."""

from __future__ import annotations

from datetime import datetime, timezone
import json
from pathlib import Path
from typing import Any

from storage_paths import get_output_root, portable_path, resolve_output_path

plt: Any = None


def _ensure_plt() -> Any:
    global plt
    if plt is None:
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as _pyplot
        plt = _pyplot
    return plt


def _save_dual(fig: Any, stem: Path) -> dict[str, str]:
    p = _ensure_plt()
    stem.parent.mkdir(parents=True, exist_ok=True)
    png = stem.with_suffix(".png")
    svg = stem.with_suffix(".svg")
    fig.savefig(png, dpi=300, bbox_inches="tight")
    fig.savefig(svg, bbox_inches="tight")
    p.close(fig)
    return {"png": portable_path(png), "svg": portable_path(svg)}


def generate_figures(source_json_path: str, title: str | None = None) -> dict[str, Any]:
    _ensure_plt()
    src = resolve_output_path(source_json_path)
    if not src.is_file():
        raise FileNotFoundError(f"未找到实验数据文件：{source_json_path}")
    data = json.loads(src.read_text(encoding="utf-8"))
    kind = data.get("kind", "")
    fig_dir = get_output_root() / "figures"
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    generated: list[dict[str, Any]] = []

    plt.rcParams.update({
        "font.size": 10,
        "axes.spines.top": False,
        "axes.spines.right": False,
        "axes.grid": True,
        "grid.alpha": 0.25,
    })

    if kind == "cc_protocol_benchmark" or ("results" in data and isinstance(data["results"], list) and data["results"] and "cc_mode" in data["results"][0]):
        rows = [r for r in data["results"] if r.get("status") == "completed"]
        if not rows:
            raise ValueError("没有已完成的拥塞控制协议记录可供绘图")
        names = [r["protocol"].upper() for r in rows]
        p50 = [(r.get("p50_fct_ns") or 0) / 1000.0 for r in rows]
        p99 = [(r.get("p99_fct_ns") or 0) / 1000.0 for r in rows]
        pfc = [r.get("pfc_pause_frames") or 0 for r in rows]
        qlen = [(r.get("max_qlen_bytes") or 0) / 1024.0 for r in rows]
        gp = [r.get("aggregate_goodput_gbps") or 0 for r in rows]

        fig, axes = plt.subplots(1, 3, figsize=(14, 4.2))
        x = range(len(names))
        w = 0.36
        axes[0].bar([i - w / 2 for i in x], p50, width=w, label="p50 FCT", color="#38bdf8")
        axes[0].bar([i + w / 2 for i in x], p99, width=w, label="p99 FCT", color="#0284c7")
        axes[0].set_xticks(list(x))
        axes[0].set_xticklabels(names, rotation=15)
        axes[0].set_ylabel("FCT (us)")
        axes[0].set_title("Flow Completion Time")
        axes[0].legend(frameon=False)

        axes[1].bar(list(x), gp, color="#10b981", width=0.55)
        axes[1].set_xticks(list(x))
        axes[1].set_xticklabels(names, rotation=15)
        axes[1].set_ylabel("Goodput (Gbps)")
        axes[1].set_title("Aggregate Goodput")

        ax2 = axes[2]
        ax2.bar([i - w / 2 for i in x], qlen, width=w, label="Max Queue (KiB)", color="#f59e0b")
        ax2.bar([i + w / 2 for i in x], pfc, width=w, label="PFC Pause Frames", color="#ef4444")
        ax2.set_xticks(list(x))
        ax2.set_xticklabels(names, rotation=15)
        ax2.set_ylabel("Queue (KiB) / PFC Frames")
        ax2.set_title("Queue & PFC Overhead")
        ax2.legend(frameon=False)

        fig.suptitle(title or f"RDMA Congestion Control Benchmark ({data.get('topology', {}).get('kind', '')})", y=1.02)
        fig.tight_layout()
        paths = _save_dual(fig, fig_dir / f"cc_benchmark_{stamp}")
        generated.append({"chart": "cc_protocol_benchmark", **paths})

    elif kind == "cc_parameter_sweep":
        pts = [p for p in data.get("points", []) if p.get("status") == "completed"]
        if not pts:
            raise ValueError("没有已完成的参数扫描点可供绘图")
        labels = [p["param_label"] for p in pts]
        p99 = [(p.get("p99_fct_ns") or 0) / 1000.0 for p in pts]
        gp = [p.get("aggregate_goodput_gbps") or 0 for p in pts]
        pfc = [p.get("pfc_pause_frames") or 0 for p in pts]

        fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(11, 4.2))
        ax1.plot(labels, p99, marker="o", linewidth=2, color="#0284c7", label="p99 FCT (us)")
        ax1.set_xlabel(data.get("param_name", "Parameter"))
        ax1.set_ylabel("p99 FCT (us)", color="#0284c7")
        ax1.set_title(f"{data.get('protocol', '').upper()} Latency Sensitivity")
        ax1b = ax1.twinx()
        ax1b.bar(labels, pfc, alpha=0.25, color="#ef4444", label="PFC Frames")
        ax1b.set_ylabel("PFC Pause Frames", color="#ef4444")

        colors = ["#10b981" if p.get("pareto_optimal") else "#94a3b8" for p in pts]
        ax2.scatter(p99, gp, c=colors, s=85, zorder=3)
        for p, x_v, y_v in zip(pts, p99, gp):
            ax2.annotate(p["param_label"], (x_v, y_v), xytext=(5, 4), textcoords="offset points", fontsize=8)
        ax2.set_xlabel("p99 FCT (us) - lower is better")
        ax2.set_ylabel("Aggregate Goodput (Gbps) - higher is better")
        ax2.set_title("Pareto Frontier (Green = Pareto Optimal)")
        fig.suptitle(title or f"CC Parameter Sweep: {data.get('protocol', '').upper()} ({data.get('param_name')})", y=1.02)
        fig.tight_layout()
        paths = _save_dual(fig, fig_dir / f"cc_sweep_{stamp}")
        generated.append({"chart": "cc_parameter_sweep", **paths})

    elif kind == "lb_ecmp_diagnosis":
        fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(11.5, 4.2))
        seed_trials = data.get("ecmp_seed_trials") or []
        if seed_trials:
            sx = [str(r["ecmp_seed"]) for r in seed_trials]
            sy = [(r.get("makespan_ns") or 0) / 1000.0 for r in seed_trials]
            ax1.bar(sx, sy, color="#6366f1", width=0.55)
            ax1.set_xlabel("ECMP Hash Seed")
            ax1.set_ylabel("Makespan (us)")
            ax1.set_title(f"ECMP Seed Variance (max/min={data.get('ecmp_seed_makespan_ratio')})")
        else:
            hs = (data.get("top_link_hotspots") or [])[:10]
            ax1.barh([f"{h['edge'][0]}-{h['edge'][1]}" for h in hs], [h["expected_drain_ns"] / 1000.0 for h in hs], color="#f59e0b")
            ax1.set_xlabel("Expected Drain Time (us)")
            ax1.set_title("Top Link Hotspots")

        qp_trials = data.get("multi_qp_trials") or []
        if qp_trials:
            qx = [f"{r['qps_per_flow']} QP" for r in qp_trials]
            qy = [(r.get("makespan_ns") or 0) / 1000.0 for r in qp_trials]
            ax2.plot(qx, qy, marker="s", linewidth=2.2, color="#10b981")
            ax2.set_xlabel("QPs per Flow (Multi-QP Splitting)")
            ax2.set_ylabel("Makespan (us)")
            ax2.set_title("Multi-QP Load Balancing Gain")
        fig.suptitle(title or f"Load Balancing / ECMP Diagnosis ({data.get('topology', {}).get('kind', '')})", y=1.02)
        fig.tight_layout()
        paths = _save_dual(fig, fig_dir / f"lb_ecmp_{stamp}")
        generated.append({"chart": "lb_ecmp_diagnosis", **paths})

    elif kind == "ccl_bottleneck_diagnosis":
        # Figure 1: 5-Segment Bottleneck Attribution Waterfall
        wf = data.get("waterfall") or []
        hl = data.get("headline") or {}
        if wf:
            fig, ax = plt.subplots(figsize=(9.5, 4.4))
            en_map = {
                "t_lb": "T_LB (Physical)",
                "delta_algo": "Delta_Algo",
                "delta_lb": "Delta_LB (Straggler)",
                "delta_cc": "Delta_CC (Queue/Launch)",
                "delta_pfc": "Delta_PFC (Pause)",
            }
            labels = [en_map.get(w.get("id", ""), w["label"]) for w in wf]
            vals = [w["us"] for w in wf]
            bottoms = []
            acc = 0.0
            for v in vals:
                bottoms.append(acc)
                acc += v
            palette = ["#0ea5e9", "#f59e0b", "#8b5cf6", "#ec4899", "#ef4444"]
            bars = ax.bar(labels, vals, bottom=bottoms, color=palette[:len(vals)], width=0.55)
            ax.axhline(hl.get("measured_us", acc), color="#0f172a", linestyle="--", linewidth=1.3, label=f"Measured T_ns3 = {hl.get('measured_us', acc):.2f} us (Gap={hl.get('gap_to_lb')}x)")
            for b, v, bot, w_item in zip(bars, vals, bottoms, wf):
                ax.text(b.get_x() + b.get_width() / 2, bot + v + max(0.5, acc * 0.02), f"{v:.1f} us\n({w_item['pct']}%)", ha="center", va="bottom", fontsize=8)
            ax.set_ylabel("Latency Attribution (us)")
            ax.set_title(title or f"CCL Bottleneck Attribution Waterfall ({(data.get('algorithm') or {}).get('label', '')})")
            ax.legend(frameon=False)
            plt.xticks(rotation=14, ha="right")
            fig.tight_layout()
            generated.append({"chart": "bottleneck_waterfall", **_save_dual(fig, fig_dir / f"bottleneck_waterfall_{stamp}")})

        # Figure 2: Dual-Layer Topology Bottleneck Heatmap (LP Shadow Price vs Measured Switch Port Utilization)
        hm = data.get("topology_heatmap") or {}
        lp_lks = (hm.get("lp_bottleneck_links") or [])[:12]
        sw_pts = (hm.get("switch_port_utilization") or [])[:12]
        if lp_lks or sw_pts:
            fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(12.5, 4.5))
            if lp_lks:
                yl = [f"{lk['src']}->{lk['dst']} ({lk.get('bw_gbps', '')}G)" for lk in lp_lks]
                xv = [float(lk.get("sensitivity_share") or lk.get("shadow_price") or 0.0) * 100.0 for lk in lp_lks]
                ax1.barh(yl[::-1], xv[::-1], color="#0284c7")
                ax1.set_xlabel("LP Dual Sensitivity Share (%)")
                ax1.set_title("Theoretical Physical Bottlenecks (LP Shadow Price)")
            else:
                ax1.text(0.5, 0.5, "No LP dual bottleneck edges", ha="center", va="center")
            if sw_pts:
                yl2 = [f"SW{p['switch_id']}:P{p['port']} ({p['bw_gbps']:.0f}G)" for p in sw_pts]
                xv2 = [p["measured_util_pct"] for p in sw_pts]
                cols2 = ["#ef4444" if p.get("ecn_marks", 0) > 0 else "#10b981" for p in sw_pts]
                ax2.barh(yl2[::-1], xv2[::-1], color=cols2[::-1])
                ax2.set_xlabel("Measured Avg Port Utilization (%) [Red = ECN Marked]")
                ax2.set_title(f"ns-3 Measured Switch Port Load (Jain={hl.get('port_jain_fairness')})")
            else:
                ax2.text(0.5, 0.5, "No switch port telemetry", ha="center", va="center")
            fig.suptitle(title or "Dual-Layer Topology Bottleneck Heatmap: LP Theory vs ns-3 Measured", y=1.02)
            fig.tight_layout()
            generated.append({"chart": "topology_dual_heatmap", **_save_dual(fig, fig_dir / f"topology_dual_heatmap_{stamp}")})

        # Figure 3: 2D-DAG Stage Gantt & Critical Path
        gbars = (data.get("gantt_bars") or [])[:48]
        if gbars:
            fig, ax = plt.subplots(figsize=(11.5, max(4.2, min(9.0, 0.22 * len(gbars) + 1.5))))
            t0 = min(b["start_ns"] for b in gbars)
            ylabels = []
            for idx, b in enumerate(gbars):
                s_us = (b["start_ns"] - t0) / 1000.0
                d_us = max(0.2, b["fct_ns"] / 1000.0)
                col = "#ef4444" if b.get("is_critical") else "#38bdf8"
                ax.barh(idx, d_us, left=s_us, height=0.72, color=col, edgecolor="#0f172a", linewidth=0.4)
                ylabels.append(f"S{b['stage']} r{b['src']}->r{b['dst']}")
            ax.set_yticks(range(len(gbars)))
            ax.set_yticklabels(ylabels, fontsize=7.5)
            ax.invert_yaxis()
            ax.set_xlabel("Elapsed Time (us) [Red = Stage Critical Path Straggler]")
            ax.set_title(title or "2D-DAG Stage Gantt Chart & Critical Path Localization")
            fig.tight_layout()
            generated.append({"chart": "dag_gantt_critical_path", **_save_dual(fig, fig_dir / f"dag_gantt_critical_path_{stamp}")})

        # Figure 4: Stage Straggler Gap & Micro-Telemetry Microscope
        cp_st = data.get("critical_path_stages") or []
        if cp_st:
            fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(11.5, 4.2))
            sx = [f"Stage {c['stage']}" for c in cp_st]
            med_us = [c["median_fct_ns"] / 1000.0 for c in cp_st]
            max_us = [c["max_fct_ns"] / 1000.0 for c in cp_st]
            x = range(len(sx))
            w = 0.36
            ax1.bar([i - w / 2 for i in x], med_us, width=w, label="Median QP FCT", color="#38bdf8")
            ax1.bar([i + w / 2 for i in x], max_us, width=w, label="Straggler Max FCT", color="#ef4444")
            ax1.set_xticks(list(x))
            ax1.set_xticklabels(sx)
            ax1.set_ylabel("FCT (us)")
            ax1.set_title("Per-Stage Straggler Gap (Barrier Bubble Source)")
            ax1.legend(frameon=False)

            tel = data.get("telemetry") or {}
            q_max = float((tel.get("qlen") or {}).get("max_qlen_bytes", 0)) / 1024.0
            q_p99 = float((tel.get("qlen") or {}).get("p99_qlen_bytes", 0)) / 1024.0
            cnp_n = float((tel.get("cnp_rate") or {}).get("total_cnp_packets", 0))
            pfc_n = float((data.get("pfc") or {}).get("pause_frames", 0))
            ax2.bar(["Max Queue (KiB)", "p99 Queue (KiB)", "CNP Pkts", "PFC Pauses"], [q_max, q_p99, cnp_n, pfc_n], color=["#f59e0b", "#fbbf24", "#6366f1", "#ef4444"], width=0.55)
            ax2.set_title("Transport Micro-Telemetry Summary")
            plt.setp(ax2.get_xticklabels(), rotation=14, ha="right")
            fig.tight_layout()
            generated.append({"chart": "telemetry_microscope", **_save_dual(fig, fig_dir / f"telemetry_microscope_{stamp}")})

    elif kind == "lb_strategy_benchmark":
        rows = [r for r in data.get("results", []) if r.get("status") == "completed"]
        if not rows:
            raise ValueError("没有已完成的负载均衡策略记录可供绘图")
        names = [r["strategy"].upper() for r in rows]
        p50 = [(r.get("p50_fct_ns") or 0) / 1000.0 for r in rows]
        p99 = [(r.get("p99_fct_ns") or 0) / 1000.0 for r in rows]
        gp = [r.get("aggregate_goodput_gbps") or 0 for r in rows]
        jains = [r.get("port_jain_fairness") or 0 for r in rows]

        fig, axes = plt.subplots(1, 3, figsize=(14.5, 4.3))
        x = range(len(names))
        w = 0.36
        axes[0].bar([i - w / 2 for i in x], p50, width=w, label="p50 FCT", color="#38bdf8")
        axes[0].bar([i + w / 2 for i in x], p99, width=w, label="p99 FCT", color="#6366f1")
        axes[0].set_xticks(list(x))
        axes[0].set_xticklabels(names, rotation=20, ha="right")
        axes[0].set_ylabel("FCT (us)")
        axes[0].set_title("Tail Latency Across LB Strategies")
        axes[0].legend(frameon=False)

        axes[1].bar(list(x), gp, color="#10b981", width=0.55)
        wcmp_th = ((data.get("theory") or {}).get("asymmetric_collapse_theorem") or {}).get("wcmp_optimal_throughput_gbps")
        if wcmp_th:
            axes[1].axhline(wcmp_th, color="#ef4444", linestyle="--", linewidth=1.3, label=f"WCMP Cut Ceiling ({wcmp_th:.0f}G)")
            axes[1].legend(frameon=False)
        axes[1].set_xticks(list(x))
        axes[1].set_xticklabels(names, rotation=20, ha="right")
        axes[1].set_ylabel("Goodput (Gbps)")
        axes[1].set_title("Aggregate Goodput vs Theory")

        axes[2].bar(list(x), jains, color="#f59e0b", width=0.55)
        axes[2].set_ylim(0, 1.08)
        axes[2].set_xticks(list(x))
        axes[2].set_xticklabels(names, rotation=20, ha="right")
        axes[2].set_ylabel("Jain Fairness Index")
        axes[2].set_title("Switch Port Load Balance (Jain)")
        fig.suptitle(title or f"Switch-Side Load Balancing Benchmark ({data.get('topology', {}).get('kind', '')}/{data.get('topology', {}).get('scenario', '')})", y=1.02)
        fig.tight_layout()
        generated.append({"chart": "lb_strategy_benchmark", **_save_dual(fig, fig_dir / f"lb_strategy_{stamp}")})

    elif kind == "cross_layer_codesign":
        ab = [r for r in data.get("ablation", []) if r.get("duration_us")]
        if not ab:
            raise ValueError("没有已完成的跨层消融点可供绘图")
        labels = [f"{r['stage']}\n({r['ccl']}+{r['cc']}+{r['lb']})" for r in ab]
        vals = [r["duration_us"] for r in ab]
        cols = ["#94a3b8", "#38bdf8", "#f59e0b", "#8b5cf6", "#10b981"][:len(ab)]
        fig, ax = plt.subplots(figsize=(10.5, 4.5))
        bars = ax.bar(labels, vals, color=cols, width=0.52)
        lb_ns = data.get("theoretical_lower_bound_ns")
        if lb_ns:
            lb_us = float(lb_ns) / 1000.0
            ax.axhline(lb_us, color="#ef4444", linestyle="--", linewidth=1.5, label=f"Theoretical Physical LB = {lb_us:.2f} us")
            ax.legend(frameon=False)
        for b, r in zip(bars, ab):
            sp = f" ({r['speedup_vs_l0']}x)" if r.get("speedup_vs_l0") else ""
            ax.text(b.get_x() + b.get_width() / 2, r["duration_us"], f"{r['duration_us']:.1f} us{sp}", ha="center", va="bottom", fontsize=8.5)
        ax.set_ylabel("Completion Time (us) - lower is better")
        ax.set_title(title or "CCL x CC x LB Cross-Layer Co-Design Ablation")
        fig.tight_layout()
        generated.append({"chart": "cross_layer_codesign", **_save_dual(fig, fig_dir / f"cross_layer_codesign_{stamp}")})

    elif kind == "cc_theory_bounds":
        fc = (data.get("incast_pfc_theory") or {}).get("fanin_curve") or []
        pe = data.get("pareto_envelope") or []
        fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(11.5, 4.2))
        if fc:
            ax1.plot([r["fanin"] for r in fc], [r["q_peak_kb"] for r in fc], marker="o", linewidth=2, color="#0284c7", label="Predicted Q_peak (KiB)")
            ceil_kb = (data.get("incast_pfc_theory") or {}).get("safe_ecn_ceiling_kb")
            if ceil_kb:
                ax1.axhline(ceil_kb, color="#ef4444", linestyle="--", label=f"Safe Zero-PFC Ceiling ({ceil_kb:.0f} KiB)")
            ax1.set_xlabel("Incast Fan-in (M)")
            ax1.set_ylabel("Peak Queue (KiB)")
            ax1.set_title("Incast Buffer & Zero-PFC Critical Fan-in")
            ax1.legend(frameon=False)
        if pe:
            ax2.plot([r["queue_delay_us"] for r in pe], [r["goodput_gbps"] for r in pe], marker="s", linewidth=2, color="#10b981")
            ax2.set_xlabel("Steady-State Queueing Delay (us)")
            ax2.set_ylabel("Goodput (Gbps)")
            ax2.set_title("Theoretical Goodput vs Queueing Delay Envelope")
        fig.suptitle(title or "RDMA Congestion Control Analytical Theory Bounds", y=1.02)
        fig.tight_layout()
        generated.append({"chart": "cc_theory_bounds", **_save_dual(fig, fig_dir / f"cc_theory_{stamp}")})

    elif kind == "lb_theory_bounds":
        bib = (data.get("balls_into_bins_ecmp") or {}).get("scaling_curve") or []
        ac = data.get("asymmetric_collapse_theorem") or {}
        fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(11.5, 4.2))
        if bib:
            ax1.plot([r["flows_m"] for r in bib], [r["collision_inflation"] for r in bib], marker="o", color="#6366f1", label="Mean Max-Bin Inflation")
            ax1.plot([r["flows_m"] for r in bib], [r["p95_collision_inflation"] for r in bib], marker="^", linestyle="--", color="#ef4444", label="p95 Max-Bin Inflation")
            ax1.set_xlabel("Number of Flows (m)")
            ax1.set_ylabel("Collision Load Inflation Ratio")
            ax1.set_title("Balls-into-Bins ECMP Collision Scaling")
            ax1.legend(frameon=False)
        if ac:
            ax2.bar(["Static ECMP\n(Collapse Ceiling)", "Optimal WCMP\n(LP Cut Ceiling)"], [ac.get("ecmp_max_throughput_gbps", 0), ac.get("wcmp_optimal_throughput_gbps", 0)], color=["#ef4444", "#10b981"], width=0.5)
            ax2.set_ylabel("Max Aggregate Throughput (Gbps)")
            ax2.set_title(f"Asymmetric Topology Collapse (Loss={ac.get('ecmp_bandwidth_loss_pct')}%)")
        fig.suptitle(title or "Load Balancing Analytical Theory Bounds", y=1.02)
        fig.tight_layout()
        generated.append({"chart": "lb_theory_bounds", **_save_dual(fig, fig_dir / f"lb_theory_{stamp}")})

    elif kind in ("ccl_baselines", "ccl_multi_agent") or "baselines" in data or "theoretical_lower_bound_ns" in data:
        # CCL bounds vs baselines vs multi-agent comparison
        labels: list[str] = []
        vals_us: list[float] = []
        colors: list[str] = []
        lb_ns = data.get("theoretical_lower_bound_ns") or (data.get("bounds") or {}).get("theoretical_lower_bound_ns")
        for row in data.get("baselines", []):
            dur = row.get("duration_ns")
            if dur:
                labels.append(str(row.get("algorithm", "baseline")))
                vals_us.append(float(dur) / 1000.0)
                colors.append("#64748b")
        best = data.get("best") or {}
        if best.get("duration_ns"):
            labels.append("RSI-CCL Best")
            vals_us.append(float(best["duration_ns"]) / 1000.0)
            colors.append("#10b981")
        if not labels and lb_ns:
            labels.append("Theoretical LB")
            vals_us.append(float(lb_ns) / 1000.0)
            colors.append("#0ea5e9")

        fig, ax = plt.subplots(figsize=(9, 4.4))
        bars = ax.bar(labels, vals_us, color=colors, width=0.55)
        if lb_ns:
            lb_us = float(lb_ns) / 1000.0
            ax.axhline(lb_us, color="#ef4444", linestyle="--", linewidth=1.6, label=f"Theoretical LB = {lb_us:.1f} us")
            ax.legend(frameon=False)
        for bar, v in zip(bars, vals_us):
            ax.text(bar.get_x() + bar.get_width() / 2, v, f"{v:.1f}", ha="center", va="bottom", fontsize=8)
        ax.set_ylabel("Completion Time (us) - lower is better")
        ax.set_title(title or "Collective Communication Performance vs Theoretical Lower Bound")
        plt.xticks(rotation=20, ha="right")
        fig.tight_layout()
        paths = _save_dual(fig, fig_dir / f"ccl_compare_{stamp}")
        generated.append({"chart": "ccl_comparison", **paths})

    else:
        raise ValueError(f"暂不支持的数据文件类型（kind={kind!r}），请传入 CCL/CC/LB 工具输出的 JSON 路径。")

    all_fig_paths = [p for f in generated for p in (f["png"], f["svg"])]
    return {
        "success": True,
        "tool_name": "generate_ai4net_figures",
        "status": "completed",
        "message": f"已导出 {len(generated)} 组发表级图表（300 DPI PNG + 矢量 SVG）至 outputs/figures/",
        "summary": {"figures": generated, "source": portable_path(src)},
        "artifacts": {"figures": all_fig_paths} | {f["chart"] + "_png": f["png"] for f in generated} | {f["chart"] + "_svg": f["svg"] for f in generated},
        "warnings": [],
    }
