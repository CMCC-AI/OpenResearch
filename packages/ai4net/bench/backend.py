import csv, json, os, pathlib, re, subprocess, time
try:
    import resource
except ImportError:
    resource = None
from .topology import export

def config(simai,folder):
    lines=(pathlib.Path(simai)/'astra-sim-alibabacloud/inputs/config/SimAI.conf').read_text().splitlines()
    result=[]
    for line in lines:
        fields=line.split()
        if not fields:continue
        key=fields[0]
        if key in ['FLOW_FILE','TRACE_FILE']:
            target=folder/(key.lower()+'.txt');target.write_text('0\n');line=key+' '+str(target)
        elif key.endswith('_FILE'):
            line=key+' '+str(folder/(key.lower()+'.txt'))
        elif key=='ENABLE_TRACE':line='ENABLE_TRACE 0'
        elif key=='SIMULATOR_STOP_TIME':line='SIMULATOR_STOP_TIME 1'
        result.append(line)
    (folder/'network.conf').write_text('\n'.join(result)+'\n')

def run_native(root,simai,plan,topology,folder,timeout=30,inflight=None):
    folder=pathlib.Path(folder).resolve();folder.mkdir(parents=True,exist_ok=True)
    export(topology,folder/'topology.txt');config(simai,folder)
    schedule=[]
    for stage,flows in enumerate(plan['stages']):
        # Coalesce multiple atoms on the same directed peer pair.
        pairs={}
        for f in flows:pairs[f['src'],f['dst']]=pairs.get((f['src'],f['dst']),0)+f['bytes']
        schedule += [f'{stage} {s} {d} {b}' for (s,d),b in pairs.items()]
    (folder/'schedule.txt').write_text('\n'.join(schedule)+'\n')
    command=[str(root/'native/simai-replay'),str(folder/'topology.txt'),str(folder/'network.conf'),str(folder/'schedule.txt'),'6000']
    if inflight:command += list(map(str,inflight))
    start=time.monotonic()
    try:
        result=subprocess.run(command,cwd=folder,capture_output=True,text=True,timeout=timeout)
        (folder/'stdout.log').write_text(result.stdout);(folder/'stderr.log').write_text(result.stderr)
        m=re.search(r'BENCH_RESULT completed=(\d+) expected=(\d+) duration_ns=(\d+)',result.stdout)
        ok=result.returncode==0 and m is not None and m[1]==m[2]
        data={'backend':'SimAI_ns3_RDMA_replay','status':'completed' if ok else 'failed','returncode':result.returncode,
              'wall_s':time.monotonic()-start,'command':command,'launch_latency_ns':6000,
              'execution':'global stage barriers; conservative completion waits for RDMA QP completion/ACK; no GPU compute'}
        if ok:data.update(completed=int(m[1]),expected=int(m[2]),duration_ns=int(m[3]))
        if inflight:
            event=re.search(r'BENCH_EVENT time_ns=(\d+) link_down=(\d+),(\d+)',result.stdout)
            data['inflight_event']={'observed':event is not None,'time_ns':int(event[1]) if event else None,'edge':inflight[1:]}
            if not event:data['status']='failed'
    except subprocess.TimeoutExpired as e:
        (folder/'stdout.log').write_bytes(e.stdout or b'');(folder/'stderr.log').write_bytes(e.stderr or b'')
        data={'backend':'SimAI_ns3_RDMA_replay','status':'timeout','wall_s':time.monotonic()-start,'command':command}
    (folder/'native_result.json').write_text(json.dumps(data,indent=2));return data

def run_simccl(simai,op,n,b,folder,mode='auto'):
    """Actual installed SimCCL standalone, preserving version and raw output."""
    folder=pathlib.Path(folder).resolve();folder.mkdir(parents=True,exist_ok=True)
    names={'allgather':'AllGather','allreduce':'AllReduce','reducescatter':'ReduceScatter','alltoall':'AlltoAll','broadcast':'Broadcast'}
    size=b*n if op=='allgather' else b
    command=[str(pathlib.Path(simai)/'SimCCL/src/build/simccl-standalone'),'--op',names[op],'--size',str(size),
             '--nRanks',str(n),'--nNodes',str(n),'--gpus_per_node','1','--gpu_type','A100']
    env=dict(os.environ,SIMAI_PAT_ENABLE={'ring':'0','pat':'1'}.get(mode,'2'),SIMAI_DUMP_DETAILED_FLOWS='1')
    try:
        r=subprocess.run(command,cwd=folder,env=env,capture_output=True,text=True,timeout=30)
        (folder/'stdout.log').write_text(r.stdout);(folder/'stderr.log').write_text(r.stderr)
        path=folder/'ncclFlowModel_detailed_flows.csv'
        rows=list(csv.DictReader(path.open())) if path.exists() else []
        return {'status':'exported' if r.returncode==0 and rows else 'failed','rows':len(rows),'command':command,
           'scope':'SimCCL NCCL model flow decomposition; not real NCCL kernel or numerical execution',
           'fields':list(rows[0]) if rows else [],'mode_requested':mode}
    except subprocess.TimeoutExpired:return {'status':'timeout','command':command}

def run_stock_simai(simai,op,n,b,t,folder,mode='auto',timeout=30):
    folder=pathlib.Path(folder).resolve();folder.mkdir(parents=True,exist_ok=True)
    config(simai,folder);export(t,folder/'topology.txt')
    names={'allgather':'ALLGATHER','allreduce':'ALLREDUCE','reducescatter':'REDUCESCATTER','alltoall':'ALLTOALL','broadcast':'BROADCAST'}
    size=b*n if op=='allgather' else b
    workload=(f'HYBRID_TRANSFORMER_FWD_IN_BCKWD model_parallel_NPU_group: {n} ep: 1 pp: 1 vpp: 1 ga: 1 all_gpus: {n} checkpoints: 0 checkpoint_initiates: 0\n'
      f'1\ncollective -1 0 {names[op]} {size} 0 NONE 0 0 NONE 0 1\n')
    (folder/'workload.txt').write_text(workload)
    command=[str(pathlib.Path(simai)/'bin/SimAI_simulator'),'-t','1','-w',str(folder/'workload.txt'),'-n',str(folder/'topology.txt'),'-c',str(folder/'network.conf')]
    env=dict(os.environ,AS_LOG_LEVEL='ERROR',SIMAI_PAT_ENABLE={'ring':'0','pat':'1'}.get(mode,'2'),SIMAI_DUMP_DETAILED_FLOWS='1')
    try:
        def no_core():
            if resource is not None:
                resource.setrlimit(resource.RLIMIT_CORE,(0,0))
        r=subprocess.run(command,cwd=folder,env=env,capture_output=True,text=True,timeout=timeout,
                         preexec_fn=no_core if resource is not None else None)
        (folder/'stdout.log').write_text(r.stdout);(folder/'stderr.log').write_text(r.stderr)
        path=folder/'ncclFlowModel_EndToEnd.csv';raw=path.read_text() if path.exists() else ''
        end=re.search(r'total exposed comm,([^,]+),total comp,([^,]+),total time,([^\s,]+)',raw)
        flows=folder/'ncclFlowModel_detailed_flows.csv';rows=list(csv.DictReader(flows.open())) if flows.exists() else []
        injected=re.search(r'Total streams injected: (\d+)',r.stdout)
        finished=re.search(r'Total streams finished: (\d+)',r.stdout)
        all_finished=injected and finished and int(injected[1])>0 and injected[1]==finished[1]
        result={'status':'completed' if r.returncode==0 and end and rows and all_finished else 'failed','returncode':r.returncode,
          'command':command,'mode_requested':mode,'flow_rows':len(rows),
          'algorithms_observed':sorted({r['algorithm'] for r in rows}),
          'protocols_observed':sorted({r['protocol'] for r in rows}),
          'scope':'unmodified SimAI/SimCCL full workload pipeline; no GPU data or numerical correctness test'}
        if injected:result['streams_injected']=int(injected[1])
        if finished:result['streams_finished']=int(finished[1])
        if mode=='pat' and result['status']=='failed':result['known_issue']='installed_PAT_flowmodel_integration_failure'
        if op=='broadcast' and not rows:result['known_issue']='installed_workload_parser_does_not_inject_broadcast'
        if end:
            # Retain original units: legacy output has inconsistent headers/scaling.
            # Raw summary and raw QP timestamps are authoritative until calibrated.
            result.update(raw_total_time=float(end[3]),raw_time_unit='upstream reported ticks; not calibrated by this prototype')
    except subprocess.TimeoutExpired as e:
        (folder/'stdout.log').write_bytes(e.stdout or b'');(folder/'stderr.log').write_bytes(e.stderr or b'')
        result={'status':'timeout','command':command}
    (folder/'stock_result.json').write_text(json.dumps(result,indent=2));return result
