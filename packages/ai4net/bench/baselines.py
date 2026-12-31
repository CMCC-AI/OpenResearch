"""Fixed rank-rule algorithms, measured under the candidate's task contract."""
import copy
import json
import math
from pathlib import Path

from .algorithms import generate

FAMILIES = {
    'allgather': ('ring', 'tree', 'recursive_doubling', 'bruck', 'direct', 'hierarchical'),
    'allreduce': ('ring', 'tree', 'recursive_doubling', 'halving_doubling'),
}


class BaselineEvaluationError(RuntimeError):
    """A candidate failed evaluation, rather than exhausting a run budget."""


def fixed_plan(task, family):
    """Lift a fixed algorithm to the task's existing disjoint pieces."""
    if family not in FAMILIES[task['op']]:
        raise ValueError('unsupported baseline family')
    algorithm = 'rabenseifner' if family == 'halving_doubling' else family
    old = generate(task['op'], algorithm, task['n'], task['input_bytes_per_rank'])
    pieces = task['pieces']
    plan = copy.deepcopy(old)
    plan.update(algorithm=family, pieces=pieces, atom_bytes=old['atom_bytes']//pieces)
    for stage in plan['stages']:
        for flow in stage:
            flow['data'] = {(key.split(':')[0] + ':' + str(piece)
                             if task['op'] == 'allgather' or pieces > 1 else key): values
                            for key, values in flow['data'].items() for piece in range(pieces)}
    return plan


def select_baseline(task, folder, assess, convert=lambda plan: plan, on_valid=None):
    """Audit/measure all applicable families; never rank semantic-only results.

    Budget exceptions must propagate, so an interrupted sweep cannot silently
    claim the fastest member of the full pool. Failed measurements are recorded.
    """
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    rows, valid = [], []

    def save(name, value):
        (folder / name).write_text(json.dumps(value, ensure_ascii=False, indent=2,
                                              allow_nan=False), encoding='utf-8')

    for family in FAMILIES[task['op']]:
        artifact = 'baseline/' + family
        row = {'name': family, 'artifact': artifact}
        case = folder / family
        case.mkdir()
        try:
            if family in ('recursive_doubling', 'halving_doubling') and task['n'] & (task['n']-1):
                row.update(status='unsupported', reason='requires power-of-two ranks')
            else:
                plan = convert(fixed_plan(task, family))
                result = assess(plan, case)
                duration = result['duration_ns']
                if duration is not None and (not math.isfinite(duration) or duration <= 0):
                    raise ValueError('baseline duration must be finite and positive')
                row.update(result)
                if result['status'] not in ('completed', 'semantic_valid'):
                    raise ValueError('baseline did not complete validation/evaluation')
                valid.append((dict(row), plan))
                if on_valid:
                    on_valid(row, plan)
        except (ValueError, TypeError, KeyError, OSError, BaselineEvaluationError) as exc:
            row.update(status='evaluation_error', error=str(exc)[:2000])
        # Backend errors are normalized by the caller, not budget exceptions.
        save(f'{family}/feedback.json', row)
        rows.append(row)
        save('candidates.json', rows)
    measured = [(row, plan) for row, plan in valid if row['duration_ns'] is not None]
    if not valid:
        raise RuntimeError('no valid fixed-rule baseline; see baseline/candidates.json')
    selected, plan = min(measured, key=lambda item: item[0]['duration_ns']) if measured else valid[0]
    selection = {'metric': 'duration_ns', 'performance_ranked': bool(measured),
                 'selection_status': 'measured' if measured else 'semantic_only_unranked',
                 'all_applicable_completed': all(r['status'] != 'evaluation_error' for r in rows),
                 'selected': selected, 'candidates': rows}
    save('selection.json', selection)
    save('plan.json', plan)
    save('feedback.json', selected)
    return selected, plan, rows
