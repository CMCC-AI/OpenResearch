"""Universal native builder supporting relocated /opt/SimAI mount inside Ubuntu 24.04 container."""
import argparse
import hashlib
import json
import pathlib
import re
import shlex
import subprocess


def _rewrite_path(tok: str, sim: pathlib.Path) -> str:
    marker = "/astra-sim-alibabacloud/"
    if marker in tok:
        prefix, rest = tok.split(marker, 1)
        if prefix.startswith("-I"):
            return "-I" + str(sim) + marker + rest
        if prefix.startswith("-DPROJECT_SOURCE_PATH="):
            return f'-DPROJECT_SOURCE_PATH="{sim}/astra-sim-alibabacloud/extern/network_backend/ns3-interface/simulation"'
        if prefix.startswith("-Wl,-rpath,"):
            return "-Wl,-rpath," + str(sim) + marker + rest
        if prefix.startswith("/"):
            return str(sim) + marker + rest
    return tok


def _generate_common_ai4net(build: pathlib.Path, out_dir: pathlib.Path) -> pathlib.Path:
    """Create container-local patched common_ai4net.h without ever touching read-only /opt/SimAI."""
    common_src = (build / "scratch/common.h").read_text(encoding="utf-8")
    patched = common_src.replace(
        "CreateObject<SwitchNode>()",
        "CreateObject<Ai4NetSwitchNode>()",
    ).replace(
        "DynamicCast<SwitchNode>(node)->AddTableEntry(",
        "DynamicCast<Ai4NetSwitchNode>(node)->AddAi4TableEntry(",
    ).replace(
        "DynamicCast<SwitchNode>(n.Get(i))->ClearTable()",
        "DynamicCast<Ai4NetSwitchNode>(n.Get(i))->ClearAi4Table()",
    ).replace(
        "if (cc_mode == 7)",
        "if (cc_mode == 7 || cc_mode >= 11)",
    )
    dst = out_dir / "common_ai4net.h"
    dst.write_text(patched, encoding="utf-8")
    return dst


def build_one(root: pathlib.Path, sim: pathlib.Path, out_dir: pathlib.Path, source_name: str, bin_name: str, expected_cap: str | None = None):
    build = sim / "astra-sim-alibabacloud/extern/network_backend/ns3-interface/simulation"
    target = build / "cmake-cache/scratch/CMakeFiles/scratch_AstraSimNetwork.dir"
    flags = (target / "flags.make").read_text()

    command = ["c++", "-std=c++17", "-O2", "-include", "cstdint"]
    for key in ["CXX_DEFINES", "CXX_INCLUDES"]:
        m = re.search(r"^" + key + r" = (.*)$", flags, re.M)
        if m:
            command += [_rewrite_path(t, sim) for t in shlex.split(m.group(1))]
    source = root / "native" / source_name
    obj = out_dir / (pathlib.Path(source_name).stem + ".o")
    if source_name in ("replay_flow.cc", "replay_dag.cc"):
        _generate_common_ai4net(build, out_dir)
        command += ["-I" + str(out_dir), "-I" + str(root / "native")]
    command += ["-I" + str(build / "scratch"), "-c", str(source), "-o", str(obj)]
    subprocess.run(command, check=True)

    link = [_rewrite_path(t, sim) for t in shlex.split((target / "link.txt").read_text())]
    link[link.index("CMakeFiles/scratch_AstraSimNetwork.dir/AstraSimNetwork.cc.o")] = str(obj)
    binary = out_dir / bin_name
    link[link.index("-o") + 1] = str(binary)
    if bin_name in ("simai-replay-flow", "simai-replay-dag") and "-Wl,--export-dynamic" not in link:
        link.insert(1, "-Wl,--export-dynamic")
    subprocess.run(link, check=True, cwd=build / "cmake-cache/scratch")

    if expected_cap:
        probe = subprocess.run([str(binary), "--capabilities"], capture_output=True, text=True, check=True)
        if probe.stdout.strip() != expected_cap:
            raise RuntimeError(f"{bin_name} capability mismatch: got {probe.stdout!r}, expected {expected_cap!r}")

    return {
        "binary": str(binary),
        "capability": expected_cap,
        "source_sha256": hashlib.sha256(source.read_bytes()).hexdigest(),
        "binary_sha256": hashlib.sha256(binary.read_bytes()).hexdigest(),
    }


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--simai", required=True)
    p.add_argument("--out-dir", required=True)
    args = p.parse_args()
    root = pathlib.Path(__file__).resolve().parents[1]
    sim = pathlib.Path(args.simai).resolve()
    out_dir = pathlib.Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    results = {}
    results["simai-replay"] = build_one(root, sim, out_dir, "replay.cc", "simai-replay", None)
    results["simai-replay-dag"] = build_one(root, sim, out_dir, "replay_dag.cc", "simai-replay-dag", "BENCH_DAG_V1")
    results["simai-replay-flow"] = build_one(root, sim, out_dir, "replay_flow.cc", "simai-replay-flow", "AI4NET_FLOW_V2")

    commit = "unknown"
    try:
        commit = subprocess.check_output(
            ["git", "-C", str(sim), "rev-parse", "HEAD"], text=True, stderr=subprocess.DEVNULL
        ).strip()
    except Exception:
        pass
    manifest = {"simai": str(sim), "simai_commit": commit, "binaries": results}
    (out_dir / "build_manifest_all.json").write_text(json.dumps(manifest, indent=2))
    print(json.dumps(manifest, indent=2))


if __name__ == "__main__":
    main()
