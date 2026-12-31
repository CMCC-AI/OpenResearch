"""Build the separate DAG replay binary against an already-built SimAI tree."""
import argparse
import hashlib
import json
import pathlib
import re
import shlex
import subprocess


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--simai', required=True)
    args = p.parse_args()
    root = pathlib.Path(__file__).resolve().parents[1]
    sim = pathlib.Path(args.simai).resolve()
    build = sim/'astra-sim-alibabacloud/extern/network_backend/ns3-interface/simulation'
    target = build/'cmake-cache/scratch/CMakeFiles/scratch_AstraSimNetwork.dir'
    flags = (target/'flags.make').read_text()
    command = ['c++', '-std=c++17', '-O2', '-include', 'cstdint']
    for key in ['CXX_DEFINES', 'CXX_INCLUDES']:
        command += shlex.split(re.search(r'^'+key+r' = (.*)$', flags, re.M).group(1))
    source, obj = root/'native/replay_dag.cc', root/'native/replay_dag.o'
    command += ['-I'+str(build/'scratch'), '-c', str(source), '-o', str(obj)]
    subprocess.run(command, check=True)
    link = shlex.split((target/'link.txt').read_text())
    link[link.index('CMakeFiles/scratch_AstraSimNetwork.dir/AstraSimNetwork.cc.o')] = str(obj)
    binary = root/'native/simai-replay-dag'
    link[link.index('-o')+1] = str(binary)
    subprocess.run(link, check=True, cwd=build/'cmake-cache/scratch')
    probe = subprocess.run([str(binary), '--capabilities'], capture_output=True, text=True, check=True)
    if probe.stdout.strip() != 'BENCH_DAG_V1':
        raise RuntimeError('built binary failed DAG capability probe')
    manifest = {'simai': str(sim), 'binary': str(binary), 'capability': 'BENCH_DAG_V1',
                'source_sha256': hashlib.sha256(source.read_bytes()).hexdigest(),
                'scheduler_sha256': hashlib.sha256((root/'native/dag_scheduler.h').read_bytes()).hexdigest(),
                'binary_sha256': hashlib.sha256(binary.read_bytes()).hexdigest(),
                'compile': command, 'link': link}
    for name, path in [('simai_commit', sim), ('simccl_commit', sim/'SimCCL')]:
        manifest[name] = subprocess.check_output(['git', '-C', str(path), 'rev-parse', 'HEAD'], text=True).strip()
    (root/'native/build_manifest_dag.json').write_text(json.dumps(manifest, indent=2))
    print(binary)


if __name__ == '__main__':
    main()
