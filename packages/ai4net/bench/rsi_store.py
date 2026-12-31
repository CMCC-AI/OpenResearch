"""Versioned RSI knowledge store with lifecycle governance, L0 cap, EMA decay, and rollback."""
import copy
import datetime
import hashlib
import json
import pathlib

from .rsi_knowledge import validate_predicates

VALID_STATUSES = ('candidate', 'shadow', 'active', 'probation', 'archived')
DEFAULT_CAPACITY = {'strategy': 15, 'dsl_repair': 10}


def _now_iso():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()


def bucket_of(card):
    """Classify a card into L0 capacity buckets ('strategy' vs 'dsl_repair')."""
    if card.get('category') == 'dsl_repair' or card.get('roles') == ['generator']:
        return 'dsl_repair'
    return 'strategy'


def validate_card_schema(card, enforce_inductive_bias=True):
    """Validate structural fields and scale-invariant predicate constraints."""
    errors = []
    if not isinstance(card, dict):
        return ['card must be a dict']
    for field in ('id', 'category', 'operations', 'roles', 'mechanism'):
        if not card.get(field):
            errors.append(f'missing required field: {field}')
    if not isinstance(card.get('operations', []), list):
        errors.append('operations must be a list')
    if not isinstance(card.get('roles', []), list):
        errors.append('roles must be a list')
    status = card.get('knowledge_status', 'candidate')
    if status not in VALID_STATUSES:
        errors.append(f'invalid knowledge_status: {status}')
    predicates = card.get('task_predicates', {})
    if enforce_inductive_bias:
        errors.extend(validate_predicates(predicates))
    elif not isinstance(predicates, dict):
        errors.append('task_predicates must be a dict')
    return errors


def _normalize_card(card, version=0):
    c = copy.deepcopy(card)
    c.setdefault('knowledge_status', 'candidate')
    c.setdefault('task_predicates', {})
    c.setdefault('dimensions', [])
    c.setdefault('conditions', [])
    c.setdefault('tradeoffs', [])
    c.setdefault('misuse', [])
    c.setdefault('counterexamples', [])
    c.setdefault('supporting_evidence', [])
    stats = c.setdefault('utility_stats', {})
    stats.setdefault('hits', 0)
    stats.setdefault('wins', 0)
    stats.setdefault('regresses', 0)
    stats.setdefault('ema_score', 0.5)
    stats.setdefault('last_updated_version', version)
    c.setdefault('created_at', _now_iso())
    return c


class RSIKnowledgeStore:
    """Manages the modular RSI knowledge base with Git-like version snapshots."""

    def __init__(self, store_dir, capacity=None, max_mutations_per_step=2):
        self.store_dir = pathlib.Path(store_dir)
        self.versions_dir = self.store_dir / 'versions'
        self.library_path = self.store_dir / 'library.json'
        self.max_mutations_per_step = max_mutations_per_step
        self.store_dir.mkdir(parents=True, exist_ok=True)
        self.versions_dir.mkdir(parents=True, exist_ok=True)
        if self.library_path.exists():
            self.data = json.loads(self.library_path.read_text(encoding='utf-8'))
            if capacity is not None:
                self.data['capacity'] = dict(capacity)
        else:
            self.data = {
                'schema_version': 1,
                'version': 0,
                'capacity': dict(capacity or DEFAULT_CAPACITY),
                'cards': [],
                'history': [],
            }
            self._commit('init', {'note': 'initialized empty RSI knowledge store'})

    @property
    def version(self):
        return self.data['version']

    @property
    def cards(self):
        return self.data['cards']

    def _index(self, card_id):
        for idx, c in enumerate(self.data['cards']):
            if c.get('id') == card_id:
                return idx
        return None

    def get(self, card_id):
        idx = self._index(card_id)
        return copy.deepcopy(self.data['cards'][idx]) if idx is not None else None

    def cards_by_status(self, *statuses):
        allowed = set(statuses)
        return [copy.deepcopy(c) for c in self.data['cards'] if c.get('knowledge_status') in allowed]

    def active_cards(self):
        return self.cards_by_status('active')

    def _commit(self, action, detail):
        self.data['version'] += 1
        ver = self.data['version']
        entry = {'version': ver, 'timestamp': _now_iso(), 'action': action, 'detail': detail}
        self.data['history'].append(entry)
        payload = json.dumps(self.data, ensure_ascii=False, indent=2)
        self.library_path.write_text(payload, encoding='utf-8')
        snap_path = self.versions_dir / f'v{ver:04d}.json'
        snap_path.write_text(payload, encoding='utf-8')
        return {
            'version': ver,
            'snapshot': str(snap_path),
            'sha256': hashlib.sha256(payload.encode('utf-8')).hexdigest(),
        }

    def seed_from_library(self, src_path, default_status='candidate', enforce_inductive_bias=False):
        """Import existing cards from a JSON file without promoting them to active."""
        raw = json.loads(pathlib.Path(src_path).read_text(encoding='utf-8'))
        items = raw if isinstance(raw, list) else raw.get('cards', [])
        added = []
        for item in items:
            cid = item.get('id')
            if not cid or self._index(cid) is not None:
                continue
            card = _normalize_card(item, version=self.version)
            card['knowledge_status'] = default_status
            errs = validate_card_schema(card, enforce_inductive_bias=enforce_inductive_bias)
            if errs:
                continue
            self.data['cards'].append(card)
            added.append(cid)
        if added:
            self._commit('seed', {'source': str(src_path), 'added_count': len(added), 'ids': added})
        return added

    def add_candidate(self, card, enforce_inductive_bias=True):
        """Add a new candidate card to staging (never directly active)."""
        c = _normalize_card(card, version=self.version)
        c['knowledge_status'] = 'candidate'
        errs = validate_card_schema(c, enforce_inductive_bias=enforce_inductive_bias)
        if errs:
            raise ValueError('Invalid candidate card: ' + '; '.join(errs))
        if self._index(c['id']) is not None:
            raise ValueError(f"Duplicate card id: {c['id']}")
        self.data['cards'].append(c)
        snap = self._commit('add_candidate', {'card_id': c['id'], 'bucket': bucket_of(c)})
        return {'card': copy.deepcopy(c), 'commit': snap}

    def set_shadow(self, card_id):
        idx = self._index(card_id)
        if idx is None:
            raise KeyError(f'Unknown card id: {card_id}')
        self.data['cards'][idx]['knowledge_status'] = 'shadow'
        return self._commit('set_shadow', {'card_id': card_id})

    def refine_candidate(self, card_id, new_predicates, counterexample=None, updated_fields=None):
        """Narrow task_predicates using Hard Negative counterexamples."""
        idx = self._index(card_id)
        if idx is None:
            raise KeyError(f'Unknown card id: {card_id}')
        errs = validate_predicates(new_predicates)
        if errs:
            raise ValueError('Invalid refined predicates: ' + '; '.join(errs))
        card = self.data['cards'][idx]
        old_predicates = copy.deepcopy(card.get('task_predicates', {}))
        card['task_predicates'] = copy.deepcopy(new_predicates)
        card['knowledge_status'] = 'candidate'
        if counterexample is not None:
            card.setdefault('counterexamples', []).append(counterexample)
        if updated_fields:
            for k in ('mechanism', 'conditions', 'tradeoffs', 'misuse', 'dsl_template'):
                if k in updated_fields:
                    card[k] = updated_fields[k]
        snap = self._commit('refine_candidate', {
            'card_id': card_id,
            'old_predicates': old_predicates,
            'new_predicates': new_predicates,
            'has_counterexample': counterexample is not None,
        })
        return {'card': copy.deepcopy(card), 'commit': snap}

    def promote(self, card_id, gain_score=0.1, evidence=None, allow_replace=True, complexity_penalty=0.0):
        """Promote a validated card to active, enforcing L0 capacity cap and MDL replacement."""
        idx = self._index(card_id)
        if idx is None:
            raise KeyError(f'Unknown card id: {card_id}')
        card = self.data['cards'][idx]
        bucket = bucket_of(card)
        cap = int(self.data['capacity'].get(bucket, DEFAULT_CAPACITY.get(bucket, 15)))
        active_in_bucket = [
            (i, c) for i, c in enumerate(self.data['cards'])
            if c.get('knowledge_status') == 'active' and bucket_of(c) == bucket and c['id'] != card_id
        ]
        evicted_id = None
        new_ema = max(0.5, min(1.0, 0.5 + float(gain_score) - float(complexity_penalty)))
        if len(active_in_bucket) >= cap:
            if not allow_replace or not active_in_bucket:
                return {'promoted': False, 'reason': 'l0_capacity_cap_reached', 'bucket': bucket, 'cap': cap}
            # MDL net-gain replacement: evict lowest-utility card only if new card strictly outperforms it.
            active_in_bucket.sort(key=lambda pair: (float(pair[1]['utility_stats'].get('ema_score', 0.5)), pair[1]['id']))
            victim_idx, victim = active_in_bucket[0]
            victim_ema = float(victim['utility_stats'].get('ema_score', 0.5))
            if new_ema <= victim_ema:
                return {
                    'promoted': False,
                    'reason': 'mdl_net_gain_insufficient_for_replacement',
                    'new_ema': new_ema,
                    'lowest_active_id': victim['id'],
                    'lowest_active_ema': victim_ema,
                }
            victim['knowledge_status'] = 'archived'
            victim['archived_reason'] = f'evicted_by_l0_cap:{card_id}'
            evicted_id = victim['id']

        card['knowledge_status'] = 'active'
        stats = card['utility_stats']
        stats['ema_score'] = round(new_ema, 4)
        stats['last_updated_version'] = self.version + 1
        if evidence is not None:
            card.setdefault('supporting_evidence', []).append(evidence)
        snap = self._commit('promote', {
            'card_id': card_id,
            'bucket': bucket,
            'gain_score': gain_score,
            'evicted_id': evicted_id,
        })
        return {'promoted': True, 'card_id': card_id, 'evicted_id': evicted_id, 'commit': snap}

    def reject(self, card_id, reason, counterexample=None):
        idx = self._index(card_id)
        if idx is None:
            raise KeyError(f'Unknown card id: {card_id}')
        card = self.data['cards'][idx]
        card['knowledge_status'] = 'archived'
        card['archived_reason'] = reason
        if counterexample is not None:
            card.setdefault('counterexamples', []).append(counterexample)
        snap = self._commit('reject', {'card_id': card_id, 'reason': reason})
        return {'rejected': True, 'card_id': card_id, 'commit': snap}

    def record_outcome(self, card_ids, outcome, decay=0.25, probation_threshold=0.30, archive_threshold=0.12):
        """Apply Weight Decay / EMA utility tracking and auto-demote stale/regressing cards."""
        if outcome not in ('win', 'neutral', 'regress'):
            raise ValueError(f'Invalid outcome: {outcome}')
        target = {'win': 1.0, 'neutral': 0.45, 'regress': 0.0}[outcome]
        transitions = []
        for cid in card_ids:
            idx = self._index(cid)
            if idx is None:
                continue
            card = self.data['cards'][idx]
            status = card.get('knowledge_status')
            if status not in ('active', 'probation'):
                continue
            stats = card['utility_stats']
            stats['hits'] += 1
            if outcome == 'win':
                stats['wins'] += 1
            elif outcome == 'regress':
                stats['regresses'] += 1
            ema = (1.0 - decay) * float(stats.get('ema_score', 0.5)) + decay * target
            stats['ema_score'] = round(ema, 4)
            stats['last_updated_version'] = self.version + 1
            new_status = status
            if status == 'active' and stats['hits'] >= 2 and ema < probation_threshold:
                new_status = 'probation'
            elif status == 'probation' and ema < archive_threshold:
                new_status = 'archived'
                card['archived_reason'] = 'weight_decay_exhausted'
            elif status == 'probation' and outcome == 'win' and ema >= probation_threshold + 0.15:
                new_status = 'active'
            if new_status != status:
                card['knowledge_status'] = new_status
                transitions.append({'card_id': cid, 'from': status, 'to': new_status, 'ema_score': stats['ema_score']})
        snap = self._commit('record_outcome', {'card_ids': list(card_ids), 'outcome': outcome, 'transitions': transitions})
        return {'transitions': transitions, 'commit': snap}

    def demote_by_loo(self, card_id, reason='loo_no_marginal_gain'):
        """Demote a card that Leave-One-Out ablation found to have zero/negative marginal contribution."""
        idx = self._index(card_id)
        if idx is None:
            raise KeyError(f'Unknown card id: {card_id}')
        card = self.data['cards'][idx]
        old = card.get('knowledge_status')
        if old == 'active':
            card['knowledge_status'] = 'probation'
        elif old == 'probation':
            card['knowledge_status'] = 'archived'
            card['archived_reason'] = reason
        snap = self._commit('demote_by_loo', {'card_id': card_id, 'from': old, 'to': card['knowledge_status'], 'reason': reason})
        return {'card_id': card_id, 'from': old, 'to': card['knowledge_status'], 'commit': snap}

    def rollback(self, target_version):
        """Restore library state to an earlier immutable version snapshot."""
        snap_path = self.versions_dir / f'v{int(target_version):04d}.json'
        if not snap_path.exists():
            raise FileNotFoundError(f'Snapshot not found: {snap_path}')
        restored = json.loads(snap_path.read_text(encoding='utf-8'))
        prev_ver = self.data['version']
        # Preserve monotonic history log while restoring cards/capacity from target snapshot.
        self.data['cards'] = restored['cards']
        self.data['capacity'] = restored['capacity']
        snap = self._commit('rollback', {'from_version': prev_ver, 'to_version': int(target_version)})
        return {'rolled_back_to': int(target_version), 'commit': snap}
