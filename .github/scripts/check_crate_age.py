"""Rust crate 的發布年齡檢查（#4319）：PR 新帶進任一份 `Cargo.lock` 的版本，發布不到 `minimumReleaseAge` 就紅。

    check_crate_age.py <base sha>

規則與 npm 那支（`check_lockfile_age.py`）相同，判斷也共用它的 `check_versions`：

- 門檻讀 `pnpm-workspace.yaml` 的 `minimumReleaseAge`（分鐘）；
- 進版控的每一份 `Cargo.lock` 都算。只查 base 的每一份都沒有、head 有的版本，沒有就不發請求；
- **查不到就紅（fail-closed）**：網路錯、404、回應沒有那個版本的時間；
- 例外寫在 `.github/crate-age-exceptions.json`，每一條是 `{"crate": "name@1.2.3", "reason": "為什麼不能等"}`。
  只收精確版本，理由必填。清單寫錯一律紅，不管這次有沒有新版本。

只查 crates.io 來源的 crate：path 的本地 crate 沒有發布時間，git 與別的 registry 不在這支的範圍。
"""

from __future__ import annotations

import json
import subprocess
import sys
import time
import tomllib
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from check_lockfile_age import _SEMVER_RE, ROOT, Policy, check_versions, excluded, git_show, read_policy, report

EXCEPTIONS = '.github/crate-age-exceptions.json'
API = 'https://crates.io/api/v1/crates/'
# crates.io 的爬蟲規則：每秒最多一次請求，要帶 User-Agent（https://crates.io/data-access）。
HEADERS = {'Accept': 'application/json', 'User-Agent': 'crate-age-check'}
REQUEST_INTERVAL_SECONDS = 1
# Cargo 對 crates.io 一律寫第一種，用 sparse 協定下載時也是；第二種是把 sparse 索引另外設成具名 registry。
CRATES_IO = frozenset({'registry+https://github.com/rust-lang/crates.io-index', 'sparse+https://index.crates.io/'})


def crates(lock: str, path: str) -> set[tuple[str, str]]:
    """一份 `Cargo.lock` 裡來自 crates.io 的每一個 `(name, version)`。"""
    try:
        packages = tomllib.loads(lock).get('package', [])
    except tomllib.TOMLDecodeError as error:
        raise ValueError(f'{path} 不是合法的 TOML：{error}') from error
    return {(p['name'], p['version']) for p in packages if p.get('source') in CRATES_IO}


def read_exceptions(text: str) -> frozenset[str]:
    data = json.loads(text)
    entries = data.get('exceptions') if isinstance(data, dict) else None
    if not isinstance(entries, list) or set(data) != {'exceptions'}:
        raise ValueError(f'{EXCEPTIONS} 要是 {{"exceptions": [...]}}')
    for entry in entries:
        if not isinstance(entry, dict) or set(entry) != {'crate', 'reason'} or not all(isinstance(v, str) for v in entry.values()):
            raise ValueError(f'{EXCEPTIONS} 每一條要有 crate 與 reason 兩個字串，這一條不是：{entry}')
        name, _, version = entry['crate'].rpartition('@')
        if not name or not _SEMVER_RE.match(version):
            raise ValueError(f'{EXCEPTIONS} 只收精確版本（name@x.y.z），這一條不是：{entry["crate"]}')
        if not entry['reason'].strip():
            raise ValueError(f'{EXCEPTIONS} 每一條要寫理由，這一條沒有：{entry["crate"]}')
    return frozenset(entry['crate'] for entry in entries)


class CratesIo:
    """問 crates.io 一個 crate 每個版本的發布時間，整理成 `check_versions` 認的形狀。兩次請求之間隔一秒。"""

    def __init__(self, sleep: Callable[[float], None] = time.sleep) -> None:
        self.sleep = sleep
        self.asked = False

    def __call__(self, name: str) -> dict:
        if self.asked:
            self.sleep(REQUEST_INTERVAL_SECONDS)
        self.asked = True
        request = urllib.request.Request(API + urllib.parse.quote(name, safe=''), headers=HEADERS)
        with urllib.request.urlopen(request, timeout=60) as response:
            body = json.load(response)
        try:
            return {'time': {v['num']: v.get('created_at') for v in body['versions']}}
        except (AttributeError, KeyError, TypeError) as error:
            raise ValueError(f'回應的形狀不對：{error!r}') from error


def lock_paths(root: Path, *args: str) -> list[str]:
    """`git ls-files` 或 `git ls-tree` 列出的路徑裡，檔名是 `Cargo.lock` 的。"""
    out = subprocess.run(['git', *args, '-z'], cwd=root, capture_output=True, text=True, check=True).stdout
    return [path for path in out.split('\0') if path.rpartition('/')[2] == 'Cargo.lock']


def run(root: Path, base: str, now: datetime, fetch: Callable[[str], dict]) -> int:
    minutes = read_policy((root / 'pnpm-workspace.yaml').read_text(encoding='utf-8')).minutes
    policy = Policy(minutes, read_exceptions((root / EXCEPTIONS).read_text(encoding='utf-8')))
    before = {c for path in lock_paths(root, 'ls-tree', '-r', '--name-only', base) for c in crates(git_show(base, path, root), f'{base[:8]} 的 {path}')}
    after = {c for path in lock_paths(root, 'ls-files') for c in crates((root / path).read_text(encoding='utf-8'), path)}
    for name, version in sorted(after - before):
        if excluded(name, version, policy):
            print(f'例外放行，不查：{name}@{version}（{EXCEPTIONS}）')
    checked, findings = check_versions(after - before, policy, now, fetch)
    remedy = f'等它發布滿 {minutes} 分鐘再更新 Cargo.lock；真的等不了，在 {EXCEPTIONS} 加精確版本並寫理由。'
    return report('Cargo.lock', base, policy, checked, findings, remedy)


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    try:
        return run(ROOT, argv[1], datetime.now(timezone.utc), CratesIo())
    except ValueError as error:
        print(f'::error::{error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main(sys.argv))
