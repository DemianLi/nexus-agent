"""Rust 相依的檢查（cargo-deny）：授權、來源、禁用的 crate，與 RustSec 已知漏洞。

    check_cargo_deny.py policy        授權、來源、禁用。PR 動到 Rust 相依檔時與完整一輪在 `ci.yml` 的 plan 跑，紅了擋合併
    check_cargo_deny.py advisories    已知漏洞。每天（`audit.yml`）與發版打包之前（`release.yml`）跑，不擋 PR：
                                      公告隨時會出，擋 PR 會讓不相干的改動一起紅

兩種都查版控裡的每一份 `Cargo.lock`，不用另外登記；設定是根目錄的 `deny.toml`。
每次都先跑 `cargo_deny_samples.py` 的壞樣本：樣本沒有照預期紅，就不信後面的綠。

## 什麼會紅

- cargo-deny 報的任何一條 error：不允許的授權、不是 crates.io 的來源、禁用的 crate、漏洞（不分嚴重度）；
- 漏洞例外（`deny.toml` 的 `advisories.ignore`）沒寫公告編號或理由；
- 漏洞例外在每一份 `Cargo.lock` 都用不到；
- 版控裡有 `deny.exceptions.toml`：cargo-deny 會自動讀它放行授權，例外只准寫在 `deny.toml`；
- 下載的 cargo-deny 對不上釘住的 SHA-256；
- 公告資料庫抓不到、輸出解不出來、沒有總結、結束碼不是 0（fail-closed）。

停止維護、不安全用法、被撤回的版本只列出來。
"""

from __future__ import annotations

import hashlib
import http.client
import io
import json
import os
import platform
import re
import subprocess
import sys
import tarfile
import tempfile
import time
import tomllib
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

from project_paths import tracked

ROOT = Path(__file__).resolve().parents[2]

# 升版時兩個一起改；SHA-256 抄 Release 上同名的 `.sha256`。
VERSION = '0.22.3'
SHA256 = 'f035cdae94653ba549241b4ef9e442b35649e9f7f5c1ee462381571763a9ff8c'
BUILD = f'cargo-deny-{VERSION}-x86_64-unknown-linux-musl'
URL = f'https://github.com/EmbarkStudios/cargo-deny/releases/download/{VERSION}/{BUILD}.tar.gz'

CHECKS = {'policy': ('bans', 'licenses', 'sources'), 'advisories': ('advisories',)}
# 只列出、不紅的公告種類。
LISTED_ONLY = ('unmaintained', 'unsound')
ADVISORY_RE = re.compile(r'RUSTSEC-\d{4}-\d{4}')
EXCEPTION_FILE_RE = re.compile(r'(^|/)\.?deny\.exceptions\.toml$')

# 傳到一半斷線是 HTTPException，不是 OSError。
DOWNLOAD_ERRORS = (OSError, http.client.HTTPException)


@dataclass
class Result:
    problems: list[str] = field(default_factory=list)
    notices: list[str] = field(default_factory=list)
    # cargo-deny 說這一份 Cargo.lock 用不到的例外。
    unused: set[str] = field(default_factory=set)


def fetch(url: str) -> bytes:
    for attempt in range(3):
        try:
            with urllib.request.urlopen(url, timeout=60) as response:
                return response.read()
        except DOWNLOAD_ERRORS:
            if attempt == 2:
                raise
            time.sleep(5)
    raise AssertionError


def install(into: Path, download: Callable[[str], bytes] = fetch) -> Path:
    """下載釘住的版本，SHA-256 對得上才解開。"""
    if (platform.system(), platform.machine()) != ('Linux', 'x86_64'):
        raise SystemExit('::error::check_cargo_deny 只釘了 linux x86_64 的 cargo-deny，請在 CI 或這種主機上跑。')
    try:
        archive = download(URL)
    except DOWNLOAD_ERRORS as error:
        raise SystemExit(f'::error::cargo-deny 下載失敗：{error}（{URL}）') from error
    if (got := hashlib.sha256(archive).hexdigest()) != SHA256:
        raise SystemExit(f'::error::cargo-deny {VERSION} 的 SHA-256 不對：要 {SHA256}，拿到 {got}')
    binary = into / 'cargo-deny'
    with tarfile.open(fileobj=io.BytesIO(archive)) as tar:
        binary.write_bytes(tar.extractfile(f'{BUILD}/cargo-deny').read())
    binary.chmod(0o755)
    return binary


def judge(output: str, returncode: int, checks: tuple[str, ...]) -> Result:
    """讀 `cargo-deny --format json` 的輸出，一行一個 JSON。"""
    result, summary = Result(), {}
    for line in filter(str.strip, output.splitlines()):
        try:
            entry = json.loads(line)
            kind, fields = entry['type'], entry['fields']
            if kind == 'summary':
                summary = fields
            elif kind == 'log':
                (result.problems if fields['level'] == 'ERROR' else result.notices).append(fields['message'])
            else:
                code, spans = fields.get('code'), [label['span'] for label in fields.get('labels', [])]
                advisory = (fields.get('advisory') or {}).get('id')
                crates = [f'{graph["Krate"]["name"]}@{graph["Krate"]["version"]}' for graph in fields.get('graphs', [])]
                text = '；'.join(filter(None, [code, advisory, *crates, fields['message'], *spans]))
                if fields['severity'] == 'error':
                    result.problems.append(text)
                elif code == 'advisory-not-detected':
                    result.unused.update(span for span in spans if ADVISORY_RE.fullmatch(span))
                elif fields['severity'] == 'warning':
                    result.notices.append(text)
        except (ValueError, KeyError, TypeError, AttributeError):
            result.problems.append(f'cargo-deny 的輸出解不出來：{line[:300]}')
    if missing := [check for check in checks if check not in summary]:
        result.problems.append(f'cargo-deny 沒有跑完，總結裡沒有 {"、".join(missing)}')
    if returncode != 0 and not result.problems:
        result.problems.append(f'cargo-deny 的結束碼是 {returncode}，卻沒有報出問題')
    return result


def run(binary: Path, manifest: Path, config: Path, checks: tuple[str, ...], env: dict[str, str] | None = None) -> Result:
    # 少了 `--workspace`，manifest 是 workspace 裡的一個 package 時只查它自己，其他成員的相依整批漏掉。
    command = [binary, '--format', 'json', '--manifest-path', manifest, '--config', config, '--workspace', '--locked', 'check']
    command += [arg for code in LISTED_ONLY for arg in ('--warn', code)]
    done = subprocess.run([*command, *checks], capture_output=True, text=True, check=False, env={**os.environ, **(env or {})})
    return judge(done.stdout + done.stderr, done.returncode, checks)


def read_ignores(text: str) -> tuple[set[str], list[str]]:
    """漏洞例外的公告編號，與寫法不對的。"""
    found: set[str] = set()
    problems: list[str] = []
    for entry in tomllib.loads(text).get('advisories', {}).get('ignore', []):
        entry = entry if isinstance(entry, dict) else {'id': entry}
        advisory, reason = entry.get('id'), entry.get('reason')
        if not isinstance(advisory, str) or not ADVISORY_RE.fullmatch(advisory):
            problems.append(f'漏洞例外要寫公告編號（RUSTSEC-YYYY-NNNN）：{entry}')
        elif not isinstance(reason, str) or not reason.strip():
            problems.append(f'漏洞例外 {advisory} 沒寫理由')
        else:
            found.add(advisory)
    return found, problems


def stale(ignores: set[str], results: list[Result]) -> list[str]:
    everywhere = set.intersection(ignores, *(result.unused for result in results))
    return [f'漏洞例外 {advisory} 在每一份 Cargo.lock 都用不到：撤掉' for advisory in sorted(everywhere)]


def lockfiles(root: Path) -> list[str]:
    return [path for path in tracked(root) if Path(path).name == 'Cargo.lock']


def check(root: Path, mode: str, scan: Callable[[Path, Path, tuple[str, ...]], Result]) -> tuple[list[str], list[str]]:
    """查每一份 Cargo.lock。回傳（問題，只列出來的）。"""
    config = root / 'deny.toml'
    ignores, problems = read_ignores(config.read_text(encoding='utf-8'))
    problems += [f'{path}：例外只准寫在 deny.toml' for path in tracked(root) if EXCEPTION_FILE_RE.search(path)]
    notices: list[str] = []
    locks = lockfiles(root)
    if not locks:
        problems.append('版控裡找不到 Cargo.lock')
    results = [scan((root / lock).with_name('Cargo.toml'), config, CHECKS[mode]) for lock in locks]
    for lock, result in zip(locks, results):
        problems += [f'{lock}：{problem}' for problem in result.problems]
        notices += [f'{lock}：{notice}' for notice in result.notices]
    if mode == 'advisories' and results:
        problems += stale(ignores, results)
    return problems, notices


def main(argv: list[str]) -> int:
    if len(argv) != 2 or argv[1] not in CHECKS:
        print(__doc__, file=sys.stderr)
        return 2
    import cargo_deny_samples

    with tempfile.TemporaryDirectory() as name:
        binary = install(Path(name))
        if wrong := cargo_deny_samples.failures(binary):
            for line in wrong:
                print(f'::error::壞樣本：{line}')
            return 1
        print(f'壞樣本都照預期：{"、".join(cargo_deny_samples.SAMPLES)}')
        problems, notices = check(ROOT, argv[1], lambda *args: run(binary, *args))
    for notice in notices:
        print(f'只列出：{notice}')
    for problem in problems:
        # GitHub 的 error 註記只認一行，換行要跳脫。
        print('::error::' + problem.replace('%', '%25').replace('\n', '%0A'))
    if not problems:
        print(f'{argv[1]} 通過：{"、".join(lockfiles(ROOT))}')
    return 1 if problems else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
