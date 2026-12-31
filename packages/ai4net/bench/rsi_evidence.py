"""Offline, evidence-linked RSI preparation. No model calls or simulator changes."""
import csv
import hashlib
import io
import json
from pathlib import Path
import re
import tarfile
from .token_usage import save


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


class Source:
    def __init__(self, path):
        self.path = Path(path).resolve()
        self.tar = tarfile.open(self.path) if self.path.is_file() else None
        if self.tar:
            # Read selected small evidence files once, sequentially. Random seeks in
            # gzip archives otherwise repeatedly decompress the whole experiment.
            self.members = {}
            self.cache = {}
            for m in self.tar:
                if m.isfile():
                    self.members[m.name] = m
                    if m.name.endswith(('.json','.csv','network.conf','fct_output_file.txt')):
                        self.cache[m.name] = self.tar.extractfile(m).read()
        else:
            self.members = {p.relative_to(self.path).as_posix():p for p in self.path.rglob('*') if p.is_file()}

    def raw(self, name):
        if self.tar:
            return self.cache[name] if name in self.cache else self.tar.extractfile(self.members[name]).read()
        return self.members[name].read_bytes()

    def read(self, name, default=None):
        return json.loads(self.raw(name)) if name in self.members else default

    def ref(self, name):
        return {'source':str(self.path), 'member':name,
                'sha256':hashlib.sha256(self.raw(name)).hexdigest()}

    def close(self):
        if self.tar: self.tar.close()


def expectation(candidate):
    text = candidate.get('rationale', '')
    fields = {}
    for key in ('条件','预期','代价','知识'):
        match = re.search(r'(?:^|[；;\n。])\s*'+key+r'[:：](.*?)(?=(?:[；;\n。]\s*(?:条件|预期|代价|知识)[:：])|$)', text, re.S)
        fields[key] = match.group(1).strip() if match else None
    return {'source':'model_claim', 'condition':fields['条件'], 'expected_effect':fields['预期'],
            'tradeoff':fields['代价'], 'knowledge_reference':fields['知识'],
            'structured':all(fields[k] for k in ('条件','预期','代价')), 'rationale':text}


def features(plan, task, events):
    access = {}
    for link in task.get('topology', {}).get('links', []):
        if link.get('role') == 'access':
            if link['a'] < plan['n']: access[link['a']] = link['b']
            if link['b'] < plan['n']: access[link['b']] = link['a']
    groups_known = len(access) == plan['n']
    times = {(int(r['stage']),int(r['event'])):int(r['time_ns']) for r in events}
    stages = []
    coords = plan.get('cell_coordinates') if isinstance(plan.get('cell_coordinates'), list) else None
    for i, flows in enumerate(plan['stages']):
        sends, recvs, pairs, sizes = {}, {}, {}, {}
        for f in flows:
            sends[f['src']] = sends.get(f['src'],0)+f['bytes']
            recvs[f['dst']] = recvs.get(f['dst'],0)+f['bytes']
            pair = (f['src'],f['dst'])
            pairs[pair] = pairs.get(pair,0)+f['bytes']
        for size in pairs.values(): sizes[str(size)] = sizes.get(str(size),0)+1
        start, end = times.get((i,0)), times.get((i,1))
        row = dict(stage=i, dependencies=plan['stage_dependencies'][str(i)],
            payload_bytes=sum(f['bytes'] for f in flows), qps=len(pairs), qp_size_distribution=sizes,
            cross_group_bytes=sum(f['bytes'] for f in flows if access[f['src']]!=access[f['dst']]) if groups_known else None,
            max_rank_send_bytes=max(sends.values(),default=0), max_rank_recv_bytes=max(recvs.values(),default=0),
            start_ns=start, completion_ns=end, active_ns=end-start if start is not None and end is not None else None)
        if coords and i < len(coords):
            row.update(logical_stage=coords[i]['stage'], channel=coords[i]['channel'], dependon=coords[i]['dependon'])
        stages.append(row)
    depth = {}
    pending = set(range(len(stages)))
    while pending:
        ready = [i for i in pending if all(d in depth for d in stages[i]['dependencies'])]
        if not ready: raise ValueError('Invalid dependency DAG')
        for i in ready:
            depth[i] = 1+max((depth[d] for d in stages[i]['dependencies']),default=0)
            pending.remove(i)
    critical = []
    if stages and all(s['completion_ns'] is not None and s['start_ns'] is not None for s in stages):
        i = max(range(len(stages)),key=lambda k:stages[k]['completion_ns'])
        while True:
            critical.append(i)
            deps = stages[i]['dependencies']
            if not deps: break
            i = max(deps,key=lambda k:stages[k]['completion_ns'])
        critical.reverse()
    launch = sum(stages[i]['start_ns']-max((stages[d]['completion_ns'] for d in stages[i]['dependencies']),default=0) for i in critical) if critical else None
    return dict(stage_count=len(stages), channels=plan.get('channels', 1),
        partition_mode=plan.get('partition', {}).get('mode', 'task_uniform') if isinstance(plan.get('partition'), dict) else 'task_uniform',
        dependency_depth=max(depth.values(),default=0),
        payload_bytes=sum(s['payload_bytes'] for s in stages), qp_count=sum(s['qps'] for s in stages),
        cross_group_bytes=sum(s['cross_group_bytes'] for s in stages) if groups_known else None,
        observed_critical_path=critical, critical_path_launch_ns=launch,
        critical_path_active_ns=sum(stages[i]['active_ns'] for i in critical) if critical else None,
        stages=stages, scope='Logical payload and observed DAG timing; not physical routing or congestion proof')


def build(source_path, output):
    src = Source(source_path)
    records, index, issues = [], {}, []
    relevant = {'task.json','manifest.json','protocol.json','runtime_hashes.json','result.json','attempt_result.json',
        'candidate.json','plan.json','generated_best_plan.json','request.json','output.json','feedback.json',
        'validation.json','review.json','chief_decision.json','native_result.json','replay_audit.json',
        'dag_stage_events.csv','qp_map.csv','fct_output_file.txt','knowledge_selection.json','network.conf',
        'token_usage_summary.json','execution-state.json','summary.json','proposals.json','comparison_conditions.json'}
    try:
        for name in src.members:
            if name.rsplit('/',1)[-1] in relevant or '/token_calls/' in name:
                ident = digest({'source':str(src.path),'member':name})
                index[ident] = src.ref(name)
        for name in sorted(src.members):
            match = re.search(r'(?P<root>.*?)(?:cases/)(?P<case>[^/]+)/(?P<variant>[^/]+)/result.json$',name)
            if not match: continue
            root, case, variant = match.group('root','case','variant')
            terminal = src.read(name)
            base = name[:-len('result.json')]
            attempts = terminal.get('attempts', [])
            selected = terminal.get('selected_attempt')
            row = dict(record_id=digest({'source':str(src.path),'case':case,'variant':variant}),
                run_id=root.rstrip('/').split('/')[-1] if root else src.path.name,
                case_id=case, variant=variant, status=terminal.get('status','unknown'), attempts=attempts,
                selected_attempt=selected, result_evidence=digest({'source':str(src.path),'member':name}),
                task=None, task_sha256=None, plan_sha256=None, duration_ns=None,
                expectation=None, features=None, evidence={}, comparison_conditions={})
            folders = sorted({p[:p.index('/task.json')+1] for p in src.members if p.startswith(base+'attempt-') and p.endswith('/task.json')})
            folder = base+f'attempt-{selected:02d}/' if isinstance(selected,int) else (folders[-1] if folders else None)
            if folder:
                task = src.read(folder+'task.json')
                plan = src.read(folder+'generated_best_plan.json')
                manifest = src.read(folder+'manifest.json', {})
                protocol = src.read(root+'protocol.json', {})
                row.update(task=task, task_sha256=digest(task) if task else None)
                row['comparison_conditions'] = dict(protocol=protocol,
                    source_sha256=manifest.get('source_sha256', {}), roles=manifest.get('roles', {}),
                    generation_mode='unknown', upstream_fixed='unknown',
                    repetition_unit='attempts are failure retries, not independent repetitions',
                    selection=protocol.get('selection',protocol.get('first_success_stop')))
                declared=src.read(root+'comparison_conditions.json',{})
                for key in ('generation_mode','upstream_fixed','repetition_unit'):
                    if key in declared: row['comparison_conditions'][key]=declared[key]
                conf_name=folder+'confirmation/network.conf'
                if conf_name in src.members:
                    # Output paths vary per replay; normalize them without discarding numeric settings.
                    lines=[]
                    for line in src.raw(conf_name).decode().splitlines():
                        parts=line.split()
                        lines.append(' '.join('<path>' if '/' in x or '\\' in x else x for x in parts))
                    row['comparison_conditions']['network_settings_sha256']=digest(lines)
                native = src.read(folder+'confirmation/native_result.json', {})
                audit = src.read(folder+'confirmation/replay_audit.json', {})
                row['confirmation_audited'] = native.get('status')=='completed' and audit.get('valid') is True
                row['duration_ns'] = native.get('duration_ns') if row['confirmation_audited'] else None
                attempt = src.read(folder+'attempt_result.json', {})
                art = (attempt.get('generated_best') or {}).get('generated_artifact')
                if art:
                    row['expectation'] = expectation(src.read(folder+art+'/candidate.json', {}))
                if plan and task:
                    row['plan_sha256'] = digest({k:v for k,v in plan.items() if k!='algorithm'})
                    event_name = folder+'confirmation/dag_stage_events.csv'
                    events = list(csv.DictReader(io.StringIO(src.raw(event_name).decode()))) if event_name in src.members else []
                    row['features'] = features(plan,task,events)
                row['evidence'] = {p[len(folder):]:digest({'source':str(src.path),'member':p}) for p in src.members
                    if p.startswith(folder) and p.rsplit('/',1)[-1] in relevant}
                # Actual generator contexts identify upstream changes without trusting names.
                upstream = []
                for p in sorted(src.members):
                    if p.startswith(folder+'calls/') and p.endswith('-generator/request.json'):
                        req = src.read(p,{})
                        try:
                            ctx = json.loads(req['messages'][-1]['content'])
                            upstream.append(digest({k:ctx.get(k) for k in ('proposal','chief_instruction')}))
                        except (KeyError,ValueError,TypeError): issues.append({'path':p,'error':'unreadable generator context'})
                row['comparison_conditions']['upstream_context_sha256'] = upstream
            records.append(row)
        if not records: raise ValueError('No cases/<case>/<variant>/result.json found; choose a complete experiment root')
        output = Path(output)
        save(output/'evidence_index.json', {'schema_version':1,'artifacts':index})
        save(output/'records.json', {'schema_version':1,'records':records,'issues':issues})
        save(output/'overview.json', {'configurations':len(records),'success':sum(r['status']=='success' for r in records),
             'audited_measurements':sum(r['duration_ns'] is not None for r in records),'issues':issues})
        return records
    finally: src.close()


def compare(before, after, output, before_variant=None, after_variant=None):
    def load(path, variant):
        rows = json.loads(Path(path).read_text(encoding='utf-8'))['records']
        rows = [r for r in rows if variant is None or r['variant']==variant]
        result = {}
        for r in rows:
            if r['case_id'] in result: raise ValueError('Select a variant; duplicate case IDs')
            result[r['case_id']] = r
        return result
    old,new = load(before,before_variant),load(after,after_variant)
    rows = []
    for case in sorted(old.keys() | new.keys()):
        a,b = old.get(case),new.get(case)
        row = dict(case_id=case, before_record=a['record_id'] if a else None, after_record=b['record_id'] if b else None,
                   status='unpaired', speedup=None, deltas={}, evidence_level='observation', causal_attribution='not established')
        if a and b:
            ca,cb = a['comparison_conditions'],b['comparison_conditions']
            same_task = a['task_sha256'] is not None and a['task_sha256']==b['task_sha256']
            settings_a,settings_b=ca.get('network_settings_sha256'),cb.get('network_settings_sha256')
            settings_equal=settings_a==settings_b if settings_a and settings_b else None
            row.update(before_status=a['status'],after_status=b['status'],same_task=same_task,
                same_network_settings=settings_equal,
                same_upstream_context=bool(ca.get('upstream_context_sha256')) and ca.get('upstream_context_sha256')==cb.get('upstream_context_sha256'),
                source_changes=[k for k in sorted(set(ca.get('source_sha256',{}))|set(cb.get('source_sha256',{})))
                    if ca.get('source_sha256',{}).get(k)!=cb.get('source_sha256',{}).get(k)])
            if not same_task: row['status']='task_mismatch'
            elif settings_equal is False: row['status']='network_settings_mismatch'
            elif a['duration_ns'] and b['duration_ns']:
                row.update(status='paired_observation',before_ns=a['duration_ns'],after_ns=b['duration_ns'],speedup=a['duration_ns']/b['duration_ns'])
                for k in ('stage_count','dependency_depth','payload_bytes','qp_count','cross_group_bytes','critical_path_launch_ns','critical_path_active_ns'):
                    av,bv=(a['features'] or {}).get(k),(b['features'] or {}).get(k)
                    row['deltas'][k] = bv-av if av is not None and bv is not None else None
            else: row['status']='missing_measurement'
        rows.append(row)
    output=Path(output)
    save(output/'comparison.json', {'schema_version':1,'before':str(Path(before).resolve()),'after':str(Path(after).resolve()),
         'scope':'Descriptive comparison; historical reruns are not controlled causal evidence. Inspect evaluator/protocol differences.', 'rows':rows})
    lines=['# RSI offline comparison','', '| Case | Status | Old/new time ratio | Upstream identical |','|---|---|---:|---|']
    for r in rows:
        ratio=f"{r['speedup']:.4f}" if r['speedup'] is not None else '—'
        lines.append(f"| {r['case_id']} | {r['status']} | {ratio} | {r.get('same_upstream_context','unknown')} |")
    lines += ['', 'Ratios above 1 indicate the new measured plan is faster. Failures remain in the table.',
              'Mechanistic explanations require referenced plan/timing evidence; no automatic knowledge promotion.']
    (output/'comparison.md').write_text('\n'.join(lines)+'\n',encoding='utf-8')
    return rows


def validate_improvement(value):
    required={'id','status','target','before_version','after_version','change','hypothesis','conditions','predicted_effect','tradeoffs',
              'supporting_evidence','counterexamples','validation_plan','evidence_level','conclusion'}
    if set(value)!=required: raise ValueError('Improvement fields must match the template')
    if value['status'] not in ('proposed','evaluating','supported','refuted','inconclusive'): raise ValueError('Invalid status')
    if value['evidence_level'] not in ('hypothesis','observation','controlled_validation'): raise ValueError('Invalid evidence level')
    for k in ('supporting_evidence','counterexamples'):
        if not isinstance(value[k],list): raise ValueError(k+' must be a list')
        for e in value[k]:
            if not isinstance(e,dict) or not e.get('artifact') or not e.get('locator') or not e.get('claim'):
                raise ValueError('Each evidence item needs artifact, locator and claim')
    if value['status']=='supported' and (not value['supporting_evidence'] or value['evidence_level']=='hypothesis'):
        raise ValueError('Supported experience requires evidence')
    return value
