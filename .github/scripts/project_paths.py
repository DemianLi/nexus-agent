from __future__ import annotations

import subprocess
from collections.abc import Callable
from pathlib import Path

HARNESS_DIR = 'harness'
WEB_DIR = 'web'

LEGACY_SOURCE_ROOTS = ('apps', 'packages', 'native', 'vendor', 'scripts')
OTHER_ROOTS = ('docs', 'licenses', '.github', '.agents', '.claude', 'references')
# `tools/` 底下只認這一支：它的檢查在 ci.yml 的 plan 跑。別的工具沒有檢查，照認不出的位置全跑。
STANDARD_CHECK = 'tools/standard-check/'
SOURCE_SUFFIXES = ('.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.rs')


def tracked(root: Path) -> list[str]:
    out = subprocess.run(['git', 'ls-files', '-z'], cwd=root, capture_output=True, check=True).stdout
    return [p for p in out.decode('utf-8').split('\0') if p]


def canonical(path: str) -> str:
    if path == WEB_DIR:
        return 'apps/web'
    head, _, rest = path.partition('/')
    if head == HARNESS_DIR and rest:
        return rest
    if head == WEB_DIR and rest:
        return f'apps/web/{rest}'
    return path


def actual(path: str, exists: Callable[[str], bool]) -> str:
    head, _, rest = path.partition('/')
    if head == 'apps' and rest.startswith('web/') or path == 'apps/web':
        candidates = [path, f'{WEB_DIR}/{rest[len("web/"):]}'.rstrip('/')]
    elif head in LEGACY_SOURCE_ROOTS and rest:
        candidates = [path, f'{HARNESS_DIR}/{path}']
    else:
        return path
    for candidate in candidates:
        if exists(candidate):
            return candidate
    return path


def known(path: str) -> bool:
    head, sep, _ = path.partition('/')
    if not sep:
        return True
    return path.startswith(STANDARD_CHECK) or head in LEGACY_SOURCE_ROOTS or head in OTHER_ROOTS


def unknown_source(path: str) -> bool:
    return path.endswith(SOURCE_SUFFIXES) and not known(canonical(path))

