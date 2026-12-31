"""Compile one isolated executable against the already-built SimAI libraries."""
import argparse, json, pathlib, re, shlex, subprocess
p=argparse.ArgumentParser(); p.add_argument('--simai', required=True); a=p.parse_args()
root=pathlib.Path(__file__).resolve().parents[1]
sim=pathlib.Path(a.simai).resolve()
build=sim/'astra-sim-alibabacloud/extern/network_backend/ns3-interface/simulation'
target=build/'cmake-cache/scratch/CMakeFiles/scratch_AstraSimNetwork.dir'
flags=(target/'flags.make').read_text()
args=['c++','-std=c++17','-O2','-include','cstdint']
for key in ['CXX_DEFINES','CXX_INCLUDES']:
    args+=shlex.split(re.search(r'^'+key+r' = (.*)$',flags,re.M).group(1))
args+=['-I'+str(build/'scratch'),'-c',str(root/'native/replay.cc'),'-o',str(root/'native/replay.o')]
subprocess.run(args,check=True)
link=shlex.split((target/'link.txt').read_text())
link[link.index('CMakeFiles/scratch_AstraSimNetwork.dir/AstraSimNetwork.cc.o')]=str(root/'native/replay.o')
out=root/'native/simai-replay'
link[link.index('-o')+1]=str(out)
subprocess.run(link,check=True,cwd=build/'cmake-cache/scratch')
manifest={'simai':str(sim),'simai_commit':subprocess.check_output(['git','-C',str(sim),'rev-parse','HEAD'],text=True).strip(),
 'simccl_commit':subprocess.check_output(['git','-C',str(sim/'SimCCL'),'rev-parse','HEAD'],text=True).strip(),
 'binary':str(out),'compile':args,'link':link}
(root/'native/build_manifest.json').write_text(json.dumps(manifest,indent=2))
print(out)
