"""Validate and render the migration plan without Node or installed dependencies."""
import json
import re


def render(root):
    package = root / 'packages'
    plan = json.loads((package / 'migration-harness/classification-v1.json').read_text())
    inventory = json.loads((package / 'contract-fixtures/inventory/temporal-callers.json').read_text())
    scan = json.loads((package / 'contract-fixtures/inventory/temporal-scan.json').read_text())
    assert plan['schemaVersion'] == 1 and re.fullmatch('[a-f0-9]{40}', plan['inspectedFalconeCommit']), 'Unsupported classification schema'
    assert plan['inspectedFalconeCommit'] == inventory['commit'] == scan['commit'], 'Classification source pin mismatch'
    reviewed = {e['path'] for e in inventory['callers'] + inventory['reviewedNonCallers']}
    assert all(e['path'] in reviewed for e in scan['candidates']), 'Unreviewed Temporal dependency'
    ids = ([f"temporal.{e['path']}" for e in inventory['callers']]
           + [e['id'] for e in inventory['drainItems']]
           + [f"reviewed.{e['path']}" for e in inventory['reviewedNonCallers']])
    categories = {'namespaces', 'definitions', 'schedules', 'triggers', 'worker-routing', 'search-attributes', 'credential-references', 'open-runs', 'closed-run-history'}
    entries = {}
    for entry in plan['entries']:
        assert entry['id'] and entry['id'] not in entries, 'Invalid or duplicate classification'
        assert entry['owner'].strip() and entry['detail'].strip(), 'Missing owner or detail'
        assert entry['category'] in categories | {'dependency'}, 'Invalid category'
        assert entry['disposition'] in {'move', 'drain', 'leave-behind'}, 'Invalid disposition'
        if entry['category'] in {'open-runs', 'closed-run-history'}:
            assert entry['disposition'] == ('drain' if entry['category'] == 'open-runs' else 'leave-behind'), 'Runs and history cannot move'
        if entry['disposition'] == 'move':
            assert entry['target'].strip() and isinstance(entry['predecessors'], list), 'Move requires target and predecessors'
            assert all(isinstance(p, str) for p in entry['predecessors']), 'Invalid predecessor'
            assert len(set(entry['predecessors'])) == len(entry['predecessors']), 'Duplicate predecessor'
        else:
            assert 'target' not in entry and 'predecessors' not in entry, 'Only moves have targets and predecessors'
        entries[entry['id']] = entry
    assert categories <= {e['category'] for e in entries.values()}, 'Missing category'
    assert set(ids) <= entries.keys(), 'Missing disposition'
    moves, visiting, done = [], set(), set()

    def visit(entry):
        key = entry['id']
        assert key not in visiting, 'Move dependency cycle'
        if key in done:
            return
        visiting.add(key)
        for predecessor in entry['predecessors']:
            assert predecessor in entries and entries[predecessor]['disposition'] == 'move', 'Missing move predecessor'
            visit(entries[predecessor])
        visiting.remove(key)
        done.add(key)
        moves.append(entry)

    for entry in sorted(entries.values(), key=lambda e: e['id']):
        if entry['disposition'] == 'move':
            visit(entry)

    def cell(value):
        return value.replace('|', '\\|').replace('\r\n', ' ').replace('\n', ' ')

    lines = [
        '<!-- temporal-classification:start -->', '## Temporal data and configuration classification (v1)', '',
        'Generated from `packages/migration-harness/classification-v1.json`. Source-derived planning only; deployed values and completeness require MIG-01 evidence. Read-only pinned checkout scans must be classified before cohort approval. No secrets or history payloads belong in this plan.', '',
        'Existing runs drain on Temporal under [ADR-0010](adr/0010-dual-engine-migration.md). Closed history and retained configuration stay under the [#336 retention manifest](https://github.com/gntik-ai/falcone-workflow/issues/336). Temporal history is never converted. This plan authorizes no removal of Temporal.', '',
        '### Dependency-ordered native move sequence', '',
        'Targets are tenant-scoped native configuration for future admissions. Legacy workers, routing and credential references required by draining runs remain available. Schedule handover uses [TIM-03](https://github.com/gntik-ai/falcone-workflow/issues/27); backend ownership uses [MIG-02](https://github.com/gntik-ai/falcone-workflow/issues/47). This sequence supplies prerequisites, not replacement cutover protocols.', '',
    ]
    for i, entry in enumerate(moves, 1):
        lines.append(f"{i}. **{cell(entry['id'])}** → {cell(entry['target'])}. Owner: {cell(entry['owner'])}. Predecessors: {', '.join(entry['predecessors']) or 'none'}. {cell(entry['detail'])}")
    lines += ['', '### Complete classification', '', '| Item | Disposition | Owner | Scope |', '|---|---|---|---|']
    for entry in plan['entries']:
        lines.append(f"| {cell(entry['id'])} | {entry['disposition']} | {cell(entry['owner'])} | {cell(entry['detail'])} |")
    return '\n'.join(lines + ['', '<!-- temporal-classification:end -->'])
