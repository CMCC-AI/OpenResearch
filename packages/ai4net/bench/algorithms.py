"""Explicit bulk-synchronous schedules. Sizes are documented in README."""
import copy, math

OPS=['allgather','allreduce','reducescatter','alltoall','broadcast']
ALGORITHMS={'allgather':['ring','tree','recursive_doubling','bruck','direct','hierarchical','bidirectional_ring'],
 'allreduce':['ring','recursive_doubling','tree','rabenseifner'],
 'reducescatter':['ring','recursive_halving'],'alltoall':['pairwise'],'broadcast':['binomial_tree']}

def initial(op,n,pieces=1):
    if op=='allgather':return [{f'{r}:{p}':{r} for p in range(pieces)} for r in range(n)]
    if op in ['allreduce','reducescatter']:return [{str(c):{r} for c in range(n)} for r in range(n)]
    if op=='alltoall':return [{f'{r}:{d}':{r} for d in range(n)} for r in range(n)]
    if op=='broadcast':return [{'root':{0}} if r==0 else {} for r in range(n)]
    raise ValueError(op)

class Builder:
    def __init__(self,op,n,b,algorithm,pieces=1):
        self.state=initial(op,n,pieces)
        if b<=0 or b%max(n if op in ['allreduce','reducescatter','alltoall'] else pieces,1):
            raise ValueError('message bytes must be positive and divisible by chunk count')
        self.plan={'op':op,'n':n,'input_bytes':b,'algorithm':algorithm,'pieces':pieces,'stages':[],
          'atom_bytes':b//(n if op in ['allreduce','reducescatter','alltoall'] else pieces),
          'execution':'bulk_synchronous_full_duplex','max_sends':2 if pieces==2 else n-1,
          'max_recvs':2 if pieces==2 else n-1}
    def stage(self,transfers,merge=False):
        flows=[]; updated=copy.deepcopy(self.state)
        for src,dst,keys in transfers:
            if not keys:continue
            payload={k:sorted(self.state[src][k]) for k in keys}
            flows.append({'src':src,'dst':dst,'data':payload,'merge':merge,
                          'bytes':len(keys)*self.plan['atom_bytes']})
            for k,v in payload.items():
                if merge:updated[dst].setdefault(k,set()).update(v)
                else:updated[dst][k]=set(v)
        self.state=updated
        if flows:self.plan['stages'].append(flows)

def generate(op,algorithm,n,b):
    if algorithm not in ALGORITHMS[op]:raise ValueError('unsupported algorithm')
    power=n&(n-1)==0
    if algorithm in ['recursive_doubling','recursive_halving','rabenseifner'] and not power:
        raise ValueError('this baseline requires a power-of-two rank count')
    pieces=2 if algorithm=='bidirectional_ring' else 1
    x=Builder(op,n,b,algorithm,pieces)
    if op=='allgather':
        if algorithm in ['ring','bidirectional_ring']:
            for step in range(n-1):
                x.stage([(r,(r+direction)%n,[f'{(r-direction*step)%n}:{p}'])
                         for r in range(n) for p,direction in enumerate([1,-1] if pieces==2 else [1])])
        elif algorithm=='direct':
            for step in range(1,n):x.stage([(r,(r+step)%n,[f'{r}:0']) for r in range(n)])
        elif algorithm=='tree':
            # A fixed rank-relative binomial broadcast tree for each origin.
            # Trees run together; neither rank order nor edges depend on topology.
            d=1
            while d<n:
                x.stage([((origin+r)%n,(origin+r+d)%n,[f'{origin}:0'])
                         for origin in range(n) for r in range(min(d,n-d))])
                d*=2
        elif algorithm=='recursive_doubling':
            for k in range(int(math.log2(n))):
                x.stage([(r,r^(1<<k),list(x.state[r])) for r in range(n)])
        elif algorithm=='bruck':
            d=1
            while d<n:
                x.stage([(r,(r-d)%n,[f'{(r+j)%n}:0' for j in range(min(d,n-d))]) for r in range(n)])
                d*=2
        elif algorithm=='hierarchical':
            groups=[list(range(s,min(n,s+4))) for s in range(0,n,4)]
            for step in range(1,max(map(len,groups))):
                x.stage([(r,g[(i+step)%len(g)],[f'{r}:0']) for g in groups if step<len(g) for i,r in enumerate(g)])
            leaders=[g[0] for g in groups]
            for step in range(len(groups)-1):
                x.stage([(leaders[i],leaders[(i+1)%len(groups)],
                  [f'{r}:0' for r in groups[(i-step)%len(groups)]]) for i in range(len(groups))])
            for local in range(1,max(map(len,groups))):
                x.stage([(g[0],g[local],[k for k in x.state[g[0]] if k not in x.state[g[local]]])
                         for g in groups if local<len(g)])
    elif op in ['allreduce','reducescatter']:
        if algorithm=='ring':
            for step in range(n-1):x.stage([(r,(r+1)%n,[str((r-step-1)%n)]) for r in range(n)],True)
            if op=='allreduce':
                for step in range(n-1):x.stage([(r,(r+1)%n,[str((r-step)%n)]) for r in range(n)])
        elif algorithm=='recursive_doubling':
            for k in range(int(math.log2(n))):x.stage([(r,r^(1<<k),list(x.state[r])) for r in range(n)],True)
        elif algorithm=='tree':
            for depth in reversed(range(int(math.log2(n))+1)):
                children=[r for r in range(1,n) if int(math.log2(r+1))==depth]
                x.stage([(r,(r-1)//2,list(x.state[r])) for r in children],True)
            for depth in range(1,int(math.log2(n))+1):
                children=[r for r in range(1,n) if int(math.log2(r+1))==depth]
                x.stage([((r-1)//2,r,list(x.state[(r-1)//2])) for r in children])
        elif algorithm in ['recursive_halving','rabenseifner']:
            active=[set(map(str,range(n))) for _ in range(n)]
            bits=list(reversed(range(int(math.log2(n)))))
            for k in bits:
                transfers=[]
                for r in range(n):
                    keys=[c for c in active[r] if (int(c)>>k&1)!=(r>>k&1)]
                    transfers.append((r,r^(1<<k),keys));active[r]-=set(keys)
                x.stage(transfers,True)
            if algorithm=='rabenseifner':
                for k in reversed(bits):
                    x.stage([(r,r^(1<<k),sorted(active[r])) for r in range(n)])
                    active=[active[r]|active[r^(1<<k)] for r in range(n)]
    elif op=='alltoall':
        for d in range(1,n):x.stage([(r,(r+d)%n,[f'{r}:{(r+d)%n}']) for r in range(n)])
    elif op=='broadcast':
        d=1
        while d<n:
            x.stage([(r,r+d,['root']) for r in range(d) if r+d<n]);d*=2
    return x.plan
