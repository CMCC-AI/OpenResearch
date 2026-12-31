"""Deterministic symbolic data provenance check, independent of native execution."""
import copy
import networkx as nx
from .algorithms import initial

def validate(plan,topology):
    n=plan['n'];op=plan['op']; errors=[]
    state=initial(op,n,plan.get('pieces',1)); g=topology['g']
    if topology['n']!=n:return {'valid':False,'errors':['rank count mismatch']}
    for stage,flows in enumerate(plan['stages']):
        updated=copy.deepcopy(state);sends=[0]*n;recvs=[0]*n; writes={}
        for idx,f in enumerate(flows):
            s=f['src'];d=f['dst'];prefix=f'stage {stage} flow {idx}: '
            if not 0<=s<n or not 0<=d<n or s==d:errors.append(prefix+'invalid endpoint');continue
            sends[s]+=1;recvs[d]+=1
            if not nx.has_path(g,s,d):errors.append(prefix+'unreachable destination')
            if f['bytes']!=len(f['data'])*plan['atom_bytes'] or f['bytes']<=0:errors.append(prefix+'byte size mismatch')
            for key,contributors in f['data'].items():
                v=set(contributors)
                if state[s].get(key)!=v:errors.append(prefix+'source provenance mismatch: '+key)
                if len(v)!=len(contributors):errors.append(prefix+'duplicate contribution')
                dest=(d,key)
                if f['merge']:
                    if op not in ['allreduce','reducescatter']:errors.append(prefix+'illegal reduction')
                    if v & updated[d].get(key,set()):errors.append(prefix+'double reduction: '+key)
                    updated[d].setdefault(key,set()).update(v)
                else:
                    if dest in writes and writes[dest]!=v:errors.append(prefix+'conflicting write')
                    writes[dest]=v;updated[d][key]=v
        if max(sends,default=0)>plan['max_sends']:errors.append(f'stage {stage}: send concurrency exceeded')
        if max(recvs,default=0)>plan['max_recvs']:errors.append(f'stage {stage}: recv concurrency exceeded')
        state=updated
    allr=set(range(n))
    for r in range(n):
        if op=='allgather':expected={f'{c}:{p}':{c} for c in range(n) for p in range(plan.get('pieces',1))}
        elif op=='allreduce':expected={str(c):allr for c in range(n)}
        elif op=='reducescatter':expected={str(r):allr}
        elif op=='alltoall':expected={f'{c}:{r}':{c} for c in range(n)}
        else:expected={'root':{0}}
        for key,value in expected.items():
            if state[r].get(key)!=value:errors.append(f'rank {r}: incomplete output {key}')
    return {'valid':not errors,'errors':errors,'scope':'symbolic exact provenance and reachability; no GPU numerical execution',
            'stages':len(plan['stages']),'transfers':sum(map(len,plan['stages']))}
