"""Three exact backends for the SAME bounded, fixed-path AllGather model.

This is a small prototype synthesizer, not an implementation of TACCL/TE-CCL.
One send peer and one receive peer per rank per synchronous slot. Data is
indivisible, one atom per origin; packets of atoms may be aggregated per peer.
"""
import math, time
import networkx as nx
from .algorithms import Builder

def formulate(t,h,capacity):
    n=t['n'];names=[];index={};rows=[];lower=[];upper=[]
    def var(key):
        index[key]=len(names);names.append(key);return len(names)-1
    def add(terms,lo=-math.inf,hi=math.inf):
        row={}
        for i,c in terms:row[i]=row.get(i,0)+c
        rows.append(row);lower.append(lo);upper.append(hi)
    p={(k,r,c):var(('p',k,r,c)) for k in range(h+1) for r in range(n) for c in range(n)}
    x={(k,s,d,c):var(('x',k,s,d,c)) for k in range(h) for s in range(n) for d in range(n) if s!=d for c in range(n)}
    y={(k,s,d):var(('y',k,s,d)) for k in range(h) for s in range(n) for d in range(n) if s!=d}
    for r in range(n):
        for c in range(n):
            add([(p[0,r,c],1)],int(r==c),int(r==c));add([(p[h,r,c],1)],1,1)
    routes={(s,d):nx.shortest_path(t['g'],s,d) for s in range(n) for d in range(n) if s!=d}
    for k in range(h):
        for r in range(n):
            add([(y[k,r,d],1) for d in range(n) if d!=r],hi=1)
            add([(y[k,s,r],1) for s in range(n) if s!=r],hi=1)
            for c in range(n):
                inc=[x[k,s,r,c] for s in range(n) if s!=r]
                # Non-redundant acquisition and exact knowledge evolution.
                add([(p[k+1,r,c],1),(p[k,r,c],-1)]+[(i,-1) for i in inc],0,0)
        for s in range(n):
            for d in range(n):
                if s==d:continue
                add([(x[k,s,d,c],1) for c in range(n)]+[(y[k,s,d],-capacity)],hi=0)
                add([(y[k,s,d],1)]+[(x[k,s,d,c],-1) for c in range(n)],hi=0)
                for c in range(n):add([(x[k,s,d,c],1),(p[k,s,c],-1)],hi=0)
        # Capacity is measured in atoms per directed physical link per slot.
        for a,b,data in t['g'].edges(data=True):
            for u,v in [(a,b),(b,a)]:
                terms=[]
                for (s,d),path in routes.items():
                    if (u,v) in list(zip(path,path[1:])):
                        terms += [(x[k,s,d,c],1) for c in range(n)]
                if terms:add(terms,hi=max(1,math.floor(capacity*data['bw_gbps']/t['bw_gbps'])))
    return names,rows,lower,upper

def solve_once(model,backend,seconds):
    names,rows,lo,hi=model
    if backend=='gurobi':
        import gurobipy as gp
        try:
            with gp.Env(empty=True) as env:
                env.setParam('OutputFlag',0);env.start()
                with gp.Model(env=env) as m:
                    m.Params.TimeLimit=seconds;m.Params.Threads=1;m.Params.Seed=0
                    v=m.addVars(len(names),vtype=gp.GRB.BINARY)
                    for row,a,b in zip(rows,lo,hi):
                        z=gp.quicksum(c*v[i] for i,c in row.items())
                        if math.isfinite(a):m.addConstr(z>=int(a))
                        if math.isfinite(b):m.addConstr(z<=int(b))
                    m.optimize()
                    if m.SolCount:return 'feasible',[round(v[i].X) for i in range(len(names))]
                    return ('infeasible' if m.Status==gp.GRB.INFEASIBLE else 'unknown'),None
        except gp.GurobiError:return 'unavailable',None
    if backend=='cp_sat':
        from ortools.sat.python import cp_model
        m=cp_model.CpModel();v=[m.NewBoolVar(str(i)) for i in range(len(names))]
        for row,a,b in zip(rows,lo,hi):
            z=sum(c*v[i] for i,c in row.items())
            if math.isfinite(a):m.Add(z>=int(a))
            if math.isfinite(b):m.Add(z<=int(b))
        s=cp_model.CpSolver();s.parameters.max_time_in_seconds=seconds;s.parameters.num_search_workers=1;s.parameters.random_seed=0
        status=s.Solve(m)
        if status in [cp_model.OPTIMAL,cp_model.FEASIBLE]:return 'feasible',[s.Value(x) for x in v]
        return ('infeasible' if status==cp_model.INFEASIBLE else 'unknown'),None
    if backend=='highs_milp':
        import numpy as np
        from scipy.optimize import milp,Bounds,LinearConstraint
        from scipy.sparse import coo_matrix
        rr=[];cc=[];vv=[]
        for r,row in enumerate(rows):
            for i,c in row.items():rr.append(r);cc.append(i);vv.append(c)
        a=coo_matrix((vv,(rr,cc)),shape=(len(rows),len(names))).tocsc()
        result=milp(np.zeros(len(names)),integrality=np.ones(len(names)),bounds=Bounds(0,1),
          constraints=LinearConstraint(a,lo,hi),options={'time_limit':seconds,'mip_rel_gap':0})
        if result.x is not None:
            rounded=np.rint(result.x).astype(int)
            # Never accept an incumbent without checking integrality and all rows.
            values=a@rounded
            if np.max(np.abs(result.x-rounded))<1e-5 and np.all(values>=np.array(lo)-1e-6) and np.all(values<=np.array(hi)+1e-6):
                return 'feasible',rounded.tolist()
        return ('infeasible' if result.status==2 else 'unknown'),None
    if backend=='z3':
        import z3
        s=z3.Solver();s.set(timeout=max(1,int(seconds*1000)))
        v=[z3.Int(str(i)) for i in range(len(names))]
        s.add(*[z3.And(a>=0,a<=1) for a in v])
        for row,a,b in zip(rows,lo,hi):
            z=z3.Sum([c*v[i] for i,c in row.items()])
            if math.isfinite(a):s.add(z>=int(a))
            if math.isfinite(b):s.add(z<=int(b))
        result=s.check()
        if result==z3.sat:return 'feasible',[s.model().eval(a).as_long() for a in v]
        return ('infeasible' if result==z3.unsat else 'unknown'),None
    raise ValueError(backend)

def synthesize(t,b,backend,budget=15,max_horizon=None):
    n=t['n']; start=time.monotonic(); attempts=[];capacity=max(4,n//2)
    if not nx.is_connected(t['g']):return None,{'status':'unreachable','backend':backend,'attempts':[]}
    if n>8:raise ValueError('exact prototype synthesis is bounded to <=8 ranks')
    for h in range(1,(max_horizon or n)+1):
        remaining=budget-(time.monotonic()-start)
        if remaining<=0:break
        model=formulate(t,h,capacity)
        status,values=solve_once(model,backend,remaining)
        attempts.append({'horizon':h,'status':status,'variables':len(model[0])})
        if status=='feasible':
            x=Builder('allgather',n,b,backend)
            x.plan['max_sends']=x.plan['max_recvs']=1
            for stage in range(h):
                flows={}
                for key,value in zip(model[0],values):
                    if key[0]=='x' and key[1]==stage and value:
                        _,_,s,d,c=key;flows.setdefault((s,d),[]).append(f'{c}:0')
                x.stage([(s,d,keys) for (s,d),keys in sorted(flows.items())])
            record={'backend':backend,'status':'feasible','horizon':h,
              'minimum_horizon_proven':all(a['status']=='infeasible' for a in attempts[:-1]),
              'attempts':attempts,'search_wall_s':time.monotonic()-start,'slot_capacity_atoms':capacity,
              'model':'AllGather; synchronous slots; one send/recv peer; fixed shortest paths; full duplex directed link capacities',
              'limitation':'minimum slots in this bounded abstraction is not minimum ns-3 completion time; ns-3 ECMP may use other paths'}
            x.plan['solver']=record
            return x.plan,record
        if status!='infeasible':break
    return None,{'backend':backend,'status':'no_solution_within_budget','attempts':attempts,'search_wall_s':time.monotonic()-start}
