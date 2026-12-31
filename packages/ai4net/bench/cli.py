import argparse, csv, datetime, hashlib, importlib.metadata, json, pathlib, subprocess, sys
from .topology import KINDS,create,scenario,describe
from .algorithms import ALGORITHMS,generate
from .verify import validate
from .solvers import synthesize
from .backend import run_native,run_simccl,run_stock_simai

ROOT=pathlib.Path(__file__).resolve().parents[1]
def save(path,obj):path.write_text(json.dumps(obj,ensure_ascii=False,indent=2))

def main():
    p=argparse.ArgumentParser(description='Collective validation prototype on installed SimAI ns-3')
    p.add_argument('--simai',default='/home/wyx/kzy/SimAI')
    p.add_argument('--out',default='runs/smoke');p.add_argument('--ranks',type=int,default=8)
    p.add_argument('--bytes',type=int,default=65536)
    p.add_argument('--profile',choices=['smoke','matrix','dynamic','solvers','sccl','simccl','stock','import','all'],default='smoke')
    p.add_argument('--plan',help='external uniform plan JSON for --profile import')
    p.add_argument('--topology',choices=KINDS,default='leaf_spine')
    p.add_argument('--timeout',type=int,default=30);p.add_argument('--solver-budget',type=float,default=15)
    p.add_argument('--no-native',action='store_true');a=p.parse_args()
    out=pathlib.Path(a.out).resolve()
    if (out/'results.json').exists():p.error('output directory already contains results; choose a new --out to preserve evidence')
    out.mkdir(parents=True,exist_ok=True);results=[]
    manifest={'utc':datetime.datetime.now(datetime.timezone.utc).isoformat(),'arguments':vars(a),
      'python':sys.version,'packages':{},'source_sha256':{str(f.relative_to(ROOT)):hashlib.sha256(f.read_bytes()).hexdigest()
      for f in sorted((ROOT/'bench').glob('*.py'))}}
    for module in ['networkx','scipy','ortools','z3-solver','gurobipy','msccl']:
        try:manifest['packages'][module]=importlib.metadata.version(module)
        except importlib.metadata.PackageNotFoundError:pass
    if (ROOT/'native/build_manifest.json').exists():manifest['native']=json.loads((ROOT/'native/build_manifest.json').read_text())
    save(out/'manifest.json',manifest)
    def execute(label,t,plan,solver=None,inflight=None):
        folder=out/label;folder.mkdir(parents=True,exist_ok=True)
        save(folder/'topology.json',describe(t))
        record={'case':label,'topology':t['kind'],'scenario':t.get('scenario','base'),'n':t['n'],
          'op':plan['op'] if plan else 'allgather','algorithm':plan['algorithm'] if plan else (solver or {}).get('backend'),
          'input_bytes':a.bytes}
        if solver:save(folder/'solver.json',solver);record['solver']=solver
        if plan:
            save(folder/'plan.json',plan);check=validate(plan,t);save(folder/'validation.json',check)
            record['validation']=check
            if check['valid'] and not a.no_native:
                record['native']=run_native(ROOT,a.simai,plan,t,folder,a.timeout,inflight)
            elif not check['valid']:record['native']={'status':'rejected_before_simulation'}
        else:record['native']={'status':'no_candidate'}
        results.append(record);save(out/'results.json',results)
        print(label,record.get('validation',{}).get('valid'),record['native']['status'],flush=True)
    if a.profile in ['smoke','matrix','all']:
        kinds=KINDS if a.profile!='smoke' else [a.topology]
        for kind in kinds:
            t=scenario(create(kind,a.ranks),'base')
            algorithms=ALGORITHMS if a.profile!='smoke' else {'allgather':['ring','recursive_doubling','bruck']}
            for op,names in algorithms.items():
                for algo in names:
                    try:plan=generate(op,algo,a.ranks,a.bytes)
                    except ValueError as e:
                        results.append({'case':f'{kind}-{op}-{algo}','status':'unsupported','reason':str(e)});continue
                    execute(f'{kind}-{op}-{algo}',t,plan)
    if a.profile in ['dynamic','all']:
        save(out/'episodes.json',{'semantics':'independent snapshots presented in this order; each round finishes before the next snapshot is loaded; no in-flight collective state transfer',
          'sequence':['base','degraded','failed','recovered','partitioned'],'solvers_n':4,'baselines_n':a.ranks})
        for kind in ['leaf_spine','dual_rail']:
            base=create(kind,a.ranks)
            for phase in ['base','degraded','failed','recovered','partitioned']:
                t=scenario(base,phase)
                execute(f'{kind}-{phase}-ring',t,generate('allgather','ring',a.ranks,a.bytes))
                # Re-synthesize under each snapshot with a bounded 4-rank fixture.
                small=scenario(create(kind,4),phase)
                plan,record=synthesize(small,a.bytes,'cp_sat',a.solver_budget)
                execute(f'{kind}-{phase}-cp_sat-n4',small,plan,record)
            # RDMA link-down/re-route while data is in flight. Recovery is not claimed.
            edge=scenario(base,'failed')['events'][0]['edge']
            execute(f'{kind}-inflight-link-down',scenario(base,'base'),generate('allgather','ring',a.ranks,a.bytes),inflight=[10,*edge])
    if a.profile in ['solvers','all']:
        for kind in ['leaf_spine','fullmesh_routers','torus_routers']:
            for backend in ['highs_milp','cp_sat','z3','gurobi']:
                t=scenario(create(kind,4),'base')
                plan,record=synthesize(t,a.bytes,backend,a.solver_budget)
                execute(f'{kind}-{backend}-n4',t,plan,record)
    if a.profile in ['sccl','all']:
        from .official_sccl import synthesize_official
        for kind in ['leaf_spine','fullmesh_routers','torus_routers']:
            t=create(kind,4);label=f'{kind}-official-sccl-n4'
            plan,record=synthesize_official(t,a.bytes,out/label,a.solver_budget)
            execute(label,t,plan,record)
    if a.profile=='import':
        if not a.plan:p.error('--profile import requires --plan')
        plan=json.loads(pathlib.Path(a.plan).read_text());execute('external-plan',create(a.topology,a.ranks),plan)
    if a.profile in ['simccl','all']:
        for op in ALGORITHMS:
            for mode in (['ring','pat'] if op in ['allgather','reducescatter'] else ['auto']):
                label=f'simccl-{op}-{mode}';folder=out/label
                record=run_simccl(a.simai,op,a.ranks,a.bytes,folder,mode)
                save(folder/'simccl_result.json',record);results.append({'case':label,'simccl':record})
                save(out/'results.json',results);print(label,record['status'],flush=True)
    if a.profile in ['stock','all']:
        for op in ALGORITHMS:
            for mode in (['ring','pat'] if op in ['allgather','reducescatter'] else ['auto']):
                label=f'stock-{op}-{mode}';folder=out/label
                record=run_stock_simai(a.simai,op,a.ranks,a.bytes,create('leaf_spine',a.ranks),folder,mode,a.timeout)
                results.append({'case':label,'stock':record});save(out/'results.json',results)
                print(label,record['status'],flush=True)
    save(out/'results.json',results)
    columns=['case','topology','scenario','n','op','algorithm','input_bytes','semantic_valid','native_status','duration_ns','solver_status','solver_wall_s','minimum_horizon_proven']
    with (out/'summary.csv').open('w',newline='') as f:
        writer=csv.DictWriter(f,columns);writer.writeheader()
        for r in results:
            row={k:r.get(k,'') for k in columns}
            row.update(semantic_valid=r.get('validation',{}).get('valid',''),native_status=r.get('native',{}).get('status',r.get('stock',{}).get('status',r.get('simccl',{}).get('status',r.get('status','')))),
              duration_ns=r.get('native',{}).get('duration_ns',''),solver_status=r.get('solver',{}).get('status',''),
              solver_wall_s=r.get('solver',{}).get('search_wall_s',''),minimum_horizon_proven=r.get('solver',{}).get('minimum_horizon_proven',''))
            writer.writerow(row)
    print('Results:',out,flush=True)
    bad=[r for r in results if any(r.get(k,{}).get('status') in ['failed','timeout'] for k in ['native','simccl','stock'])]
    bad += [r for r in results if r.get('scenario')!='partitioned' and
            (r.get('validation',{}).get('valid') is False or r.get('native',{}).get('status')=='no_candidate')]
    if bad:sys.exit(1)
if __name__=='__main__':main()
