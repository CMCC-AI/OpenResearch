"""Provider-side usage ledger. No prompts, credentials or additional API calls."""
import datetime
import json
import os
from pathlib import Path
import time
import uuid


def save(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + '.' + uuid.uuid4().hex + '.tmp')
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding='utf-8')
    tmp.replace(path)


def counts(envelope):
    usage = envelope.get('usage') if isinstance(envelope, dict) else None
    usage = usage if isinstance(usage, dict) else {}
    def number(*keys):
        for key in keys:
            v = usage.get(key)
            if type(v) is int and v >= 0:
                return v
        return None
    inp = number('prompt_tokens', 'input_tokens')
    out = number('completion_tokens', 'output_tokens')
    total = number('total_tokens')
    if total is None and inp is not None and out is not None:
        total = inp + out
    return dict(input_tokens=inp, output_tokens=out, total_tokens=total,
                usage_available=all(v is not None for v in (inp, out, total)))


class Call:
    def __init__(self, provider):
        self.started = time.monotonic()
        context = dict(getattr(provider, 'usage_context', {}))
        folder = Path(context.pop('folder', os.environ.get('TOKEN_USAGE_DIR', 'runs/token-usage-unscoped')))
        ident = uuid.uuid4().hex
        self.path = folder / 'token_calls' / (ident + '.json')
        self.row = dict(schema_version=1, call_id=ident, run_id=context.get('run_id', 'unscoped'),
                        case_id=context.get('case_id', 'unscoped'), variant=context.get('variant', 'default'),
                        attempt=context.get('attempt'), role=context.get('role', getattr(provider, 'role', 'unknown')),
                        model=provider.model, status='started',
                        started_utc=datetime.datetime.now(datetime.timezone.utc).isoformat(),
                        **counts(None))
        save(self.path, self.row)

    def finish(self, envelope, error):
        self.row.update(counts(envelope))
        self.row.update(status='response_received' if error is None else 'request_failed',
                        error_type=type(error).__name__ if error else None,
                        wall_seconds=time.monotonic()-self.started)
        save(self.path, self.row)


def bind(provider, folder, role):
    folder = Path(folder).resolve()
    parts = folder.parts
    context = dict(folder=str(folder), role=role, run_id=folder.name,
                   case_id=folder.name, variant='default', attempt=None)
    if 'cases' in parts:
        i = len(parts)-1-list(reversed(parts)).index('cases')
        context.update(run_id=parts[i-1], case_id=parts[i+1],
                       variant=parts[i+2] if len(parts)>i+2 else 'default',
                       attempt=parts[i+3] if len(parts)>i+3 else None)
    provider.usage_context = context


def aggregate(rows):
    result = dict(calls=len(rows), complete_usage_calls=sum(r['usage_available'] for r in rows),
                  pending_or_interrupted_calls=sum(r['status']=='started' for r in rows))
    result['missing_usage_calls'] = result['calls']-result['complete_usage_calls']
    result['usage_coverage'] = result['complete_usage_calls']/len(rows) if rows else None
    for key in ('input_tokens', 'output_tokens', 'total_tokens'):
        known = [r[key] for r in rows if r.get(key) is not None]
        result['known_'+key] = sum(known)
        result[key] = sum(known) if len(known)==len(rows) else None
        result['missing_'+key+'_calls'] = len(rows)-len(known)
    return result


def summarize(root, output=None):
    root = Path(root)
    rows = {}
    for path in root.rglob('token_calls/*.json'):
        row = json.loads(path.read_text(encoding='utf-8'))
        ident = row['call_id']
        if ident in rows and rows[ident] != row:
            raise ValueError('Conflicting token call ID: '+ident)
        rows[ident] = row
    values = list(rows.values())
    report = dict(schema_version=1, scope=str(root.resolve()), total=aggregate(values))
    for label, keys in [('per_configuration', ('run_id','case_id','variant')),
                        ('per_role', ('run_id','variant','role')), ('per_experiment', ('run_id',))]:
        groups = {}
        for row in values:
            key = tuple(row[k] for k in keys)
            groups.setdefault(key, []).append(row)
        report[label] = [dict(zip(keys,k), **aggregate(v)) for k,v in sorted(groups.items())]
    report['missing_usage'] = [{k:r.get(k) for k in ('call_id','run_id','case_id','variant','attempt','role','status')}
                               for r in values if not r['usage_available']]
    save(output or root/'token_usage_summary.json', report)
    return report
