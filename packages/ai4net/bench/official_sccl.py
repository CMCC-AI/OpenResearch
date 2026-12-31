"""Run the public MSCCL/SCCL PathEncoding, export JSON + MSCCL XML, replay."""
import hashlib,json,pathlib,time
import z3
from .algorithms import Builder

def synthesize_official(t,b,folder,budget=15):
    from msccl.topologies.topology import Topology
    from msccl.collectives import allgather
    from msccl.instance import Instance
    from msccl.path_encoding import PathEncoding
    from msccl.serialization import save_msccl_object
    from msccl.ncclize import ncclize
    n=t['n'];folder=pathlib.Path(folder);folder.mkdir(parents=True,exist_ok=True)
    # This public topology API represents ranks, not IP switches. Shared endpoint
    # limits are represented by virtual switches; detailed fabric is replayed.
    links=[[int(s!=d) for s in range(n)] for d in range(n)]
    switches=[]
    for r in range(n):
        peers=[d for d in range(n) if d!=r]
        switches += [([r],peers,2,f'tx{r}'),(peers,[r],2,f'rx{r}')]
    logical=Topology('prototype-rank-overlay',links,switches)
    z3.set_param('timeout',int(budget*1000));start=time.monotonic()
    algorithm=PathEncoding(logical,allgather(n)).solve(Instance(steps=2,extra_rounds=1))
    record={'backend':'official_MSCCL_SCCL_PathEncoding','status':'no_candidate','search_wall_s':time.monotonic()-start,
      'source':'https://github.com/Azure/msccl-tools','model':'rank overlay; two sends/receives per abstract round; 2 steps, <=3 rounds; physical fabric evaluated by ns-3',
      'minimum_horizon_proven':False,'limitation':'different model from the three local solvers; no cross-model optimality comparison; MSCCL XML exported but GPU executor not run'}
    if algorithm is None:return None,record
    save_msccl_object(algorithm,str(folder/'official.msccl.json'))
    xml=ncclize(algorithm,remap_scratch=False)
    (folder/'official.msccl.xml').write_text(xml)
    x=Builder('allgather',n,b,'official_sccl')
    for step in algorithm.steps:
        peers={}
        for chunk,src,dst in step.sends:peers.setdefault((src,dst),[]).append(f'{chunk}:0')
        x.stage([(s,d,keys) for (s,d),keys in sorted(peers.items())])
    record['status']='feasible';record['xml_sha256']=hashlib.sha256(xml.encode()).hexdigest()
    record['mscccl_rounds']=[s.rounds for s in algorithm.steps]
    x.plan['solver']=record
    return x.plan,record
