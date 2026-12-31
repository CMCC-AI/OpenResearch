"""Build the general RDMA flow simulator binary against an already-built SimAI tree."""
import argparse
import hashlib
import json
import pathlib
import re
import shlex
import subprocess


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--simai", required=True)
    p.add_argument("--out-dir", default=None, help="optional output directory for binary & manifest")
    args = p.parse_args()
    root = pathlib.Path(__file__).resolve().parents[1]
    out_dir = pathlib.Path(args.out_dir).resolve() if args.out_dir else (root / "native")
    out_dir.mkdir(parents=True, exist_ok=True)
    sim = pathlib.Path(args.simai).resolve()
    build = sim / "astra-sim-alibabacloud/extern/network_backend/ns3-interface/simulation"
    target = build / "cmake-cache/scratch/CMakeFiles/scratch_AstraSimNetwork.dir"
    flags = (target / "flags.make").read_text()

    def _rewrite_path(tok: str) -> str:
        # Handle host path vs container mount path (/home/songz/SimAI -> /opt/SimAI)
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

    command = ["c++", "-std=c++17", "-O2", "-include", "cstdint"]
    for key in ["CXX_DEFINES", "CXX_INCLUDES"]:
        m = re.search(r"^" + key + r" = (.*)$", flags, re.M)
        if m:
            command += [_rewrite_path(t) for t in shlex.split(m.group(1))]
    source = root / "native/replay_flow.cc"
    obj = out_dir / "replay_flow.o"
    common_src = (build / "scratch/common.h").read_text(encoding="utf-8")
    (out_dir / "common_flow.h").write_text(
        common_src.replace("CreateObject<SwitchNode>()", "CreateObject<Ai4NetSwitchNode>()"),
        encoding="utf-8",
    )
    command += ["-I" + str(out_dir), "-I" + str(build / "scratch"), "-c", str(source), "-o", str(obj)]
    subprocess.run(command, check=True)

    link = [_rewrite_path(t) for t in shlex.split((target / "link.txt").read_text())]
    link[link.index("CMakeFiles/scratch_AstraSimNetwork.dir/AstraSimNetwork.cc.o")] = str(obj)
    binary = out_dir / "simai-replay-flow"
    link[link.index("-o") + 1] = str(binary)
    if "-Wl,--export-dynamic" not in link:
        link.insert(1, "-Wl,--export-dynamic")
    subprocess.run(link, check=True, cwd=build / "cmake-cache/scratch")

    probe = subprocess.run([str(binary), "--capabilities"], capture_output=True, text=True, check=True)
    if probe.stdout.strip() != "AI4NET_FLOW_V1":
        raise RuntimeError(f"built binary failed capability probe: {probe.stdout!r}")

    manifest = {
        "simai": str(sim),
        "binary": str(binary),
        "capability": "AI4NET_FLOW_V1",
        "source_sha256": hashlib.sha256(source.read_bytes()).hexdigest(),
        "binary_sha256": hashlib.sha256(binary.read_bytes()).hexdigest(),
    }
    try:
        manifest["simai_commit"] = subprocess.check_output(
            ["git", "-C", str(sim), "rev-parse", "HEAD"], text=True, stderr=subprocess.DEVNULL
        ).strip()
    except Exception:
        manifest["simai_commit"] = "unknown"
    (out_dir / "build_manifest_flow.json").write_text(json.dumps(manifest, indent=2))
    print(binary)


if __name__ == "__main__":
    main()
