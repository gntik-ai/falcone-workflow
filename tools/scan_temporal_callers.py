#!/usr/bin/env python3
"""Scan a pinned Falcone source tarball without extracting or executing upstream code.

Usage: python3 tools/scan_temporal_callers.py falcone-<commit>.tar.gz > scan.json
The report is conservative: review candidates before excluding non-callers.
"""
import hashlib
import json
import re
import sys
import tarfile

COMMIT = '47674add95223e6ccd7f6f0dcd11106469a0a30e'
PATTERNS = {
    'sdk': re.compile(r'@temporalio(?:/|[\'"]\s*,\s*[\'"])'),
    'api': re.compile(r'\.(?:workflow\.(?:start|list|getHandle|signalWithStart)|schedule\.(?:create|list|getHandle)|workflowService\.)|\.fetchHistory\('),
    'endpoint': re.compile(r':7233|TEMPORAL_(?:ADDRESS|HOST)|temporal\.api\.'),
    'connection': re.compile(r'(?:Native)?Connection\.connect\('),
}


def scan(archive):
    candidates = []
    scanned = 0
    for member in archive:
        path = member.name.partition('/')[2]
        if not member.isfile() or not re.search(r'\.(?:[cm]?[jt]sx?|py|go|sh|ya?ml)$', path):
            continue
        # Lockfiles and server configuration are not executable callers.
        if path.endswith('pnpm-lock.yaml'):
            continue
        content = archive.extractfile(member).read()
        scanned += 1
        hits = {}
        for number, line in enumerate(content.decode('utf8', errors='replace').splitlines(), 1):
            # Keep block comments/string literals as conservative candidates for review.
            if line.lstrip().startswith(('//', '#', '*')):
                continue
            for kind, pattern in PATTERNS.items():
                if pattern.search(line):
                    hits.setdefault(kind, []).append(number)
        if hits:
            blob = b'blob ' + str(len(content)).encode() + b'\0' + content
            candidates.append({'path': path, 'blob': hashlib.sha1(blob).hexdigest(), 'hits': hits})
    return {'repository': 'gntik-ai/falcone', 'commit': COMMIT,
            'scannedFiles': scanned, 'candidates': sorted(candidates, key=lambda x: x['path'])}


if __name__ == '__main__':
    with tarfile.open(sys.argv[1]) as archive:
        if any(m.name.partition('/')[0] != 'falcone-' + COMMIT for m in archive.getmembers()):
            raise SystemExit('Expected pinned Falcone archive root')
        print(json.dumps(scan(archive), indent=2))
