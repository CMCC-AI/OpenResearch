"""Load traceable algorithm priors without expanding executable task support."""
import hashlib
import json
import pathlib


import os


def load_for_task(root, task, verify_sources=None):
    root = pathlib.Path(root)
    library = json.loads((root / 'knowledge/collective_algorithms.json').read_text(encoding='utf-8'))
    if library.get('schema_version') != 1 or not isinstance(library.get('algorithms'), list):
        raise ValueError('unsupported algorithm knowledge format')
    ids = set()
    for entry in library['algorithms']:
        if not isinstance(entry, dict) or not isinstance(entry.get('id'), str) or entry['id'] in ids:
            raise ValueError('duplicate or invalid knowledge entry ID')
        ids.add(entry['id'])
        if (not isinstance(entry.get('operations'), list) or
                not isinstance(entry.get('conditions'), dict) or not entry.get('sources')):
            raise ValueError('knowledge entry is missing applicability or provenance')
    registry = library.get('source_registry', {})
    if verify_sources is None:
        verify_sources = os.environ.get('RSI_SKIP_PDF_HASH', '').strip().lower() not in ('1', 'true', 'yes')
    if verify_sources:
        for ident, source in registry.items():
            relative = pathlib.PurePosixPath(source['local_pdf'])
            if relative.is_absolute() or '..' in relative.parts:
                raise ValueError('knowledge source must stay inside project')
            path = root / relative
            if hashlib.sha256(path.read_bytes()).hexdigest() != source['sha256']:
                raise ValueError('knowledge source hash mismatch: ' + ident)
    relevant = [a for a in library['algorithms'] if task['op'] in a['operations']]
    patterns = [p for p in library.get('design_patterns', []) if task['op'] in p['operations']]
    return {'algorithms': relevant, 'design_patterns': patterns,
            'source_registry': registry, 'cost_models': library.get('cost_models'),
            'survey_caveats': library.get('survey_caveats', []),
            'performance_contexts': library.get('performance_contexts', []),
            'evidence_policy': library.get('evidence_policy'),
            'selection': {'operator': task['op'], 'algorithm_ids': [a['id'] for a in relevant],
                          'pattern_ids': [p['id'] for p in patterns]},
            'execution_boundary': 'Knowledge is advisory. Current generator supports only its frozen task contract; no GPU kernels, noncommutative-order proof or new operators are enabled.'}
