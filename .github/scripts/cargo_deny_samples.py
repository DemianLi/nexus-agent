"""`check_cargo_deny.py` 的樣本：每次跑那支檢查都先跑，用的是釘住的 cargo-deny 與真的 `deny.toml`。

漏洞樣本的公告資料庫是這裡現做的一份，不看當天的 RustSec：新公告不會改變樣本的結果。
"""

from __future__ import annotations

import os
import re
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path

import check_cargo_deny
from testsupport import commit

VULNERABLE, PATCHED = (
    ('1.6.0', '1a55ca5f3b68e41c979bf8c46a6f1da892ca4db8f94023ce0bd32407573b1ac0'),
    ('1.6.1', 'fe0f37c9e8f3c5a4a66ad655a93c74daac4ad00c441533bf5c6e7990bb42604e'),
)
ADVISORY = 'RUSTSEC-2021-0003'
ADVISORY_DB = {
    f'crates/smallvec/{ADVISORY}.md': f"""```toml
[advisory]
id = "{ADVISORY}"
package = "smallvec"
date = "2021-01-08"

[versions]
patched = [">= 1.6.1"]
```

# Buffer overflow in SmallVec::insert_many

Sample advisory.
"""
}
DB_URL = 'https://github.com/rustsec/advisory-db'


def package(name: str, license: str = 'MIT', rest: str = '') -> str:
    return f'[package]\nname = "{name}"\nversion = "1.0.0"\nedition = "2021"\nlicense = "{license}"\n{rest}'


def crates_io(version: str, checksum: str) -> dict[str, str]:
    return {
        'Cargo.toml': package('sample', rest=f'[dependencies]\nsmallvec = "={version}"\n'),
        'src/lib.rs': '',
        'Cargo.lock': f"""version = 4

[[package]]
name = "sample"
version = "1.0.0"
dependencies = [
 "smallvec",
]

[[package]]
name = "smallvec"
version = "{version}"
source = "registry+https://github.com/rust-lang/crates.io-index"
checksum = "{checksum}"
""",
    }


@dataclass
class Sample:
    mode: str
    files: dict[str, str]
    # 問題裡要有的每一段；空的就是要通過。
    expect: tuple[str, ...] = ()
    ignore: str = ''
    database: bool = True


# 違規的都放在不是預設會查到的地方：workspace 的成員，或沒打開的 feature。
SAMPLES = {
    '沒有問題的相依': Sample('policy', crates_io(*PATCHED)),
    '不允許的授權': Sample(
        'policy',
        {
            'Cargo.toml': package('sample', rest='[workspace]\nmembers = ["member"]\n'),
            'src/lib.rs': '',
            'member/Cargo.toml': package('gpl-member', 'GPL-3.0-only'),
            'member/src/lib.rs': '',
        },
        ('rejected', 'gpl-member@1.0.0', 'GPL-3.0-only'),
    ),
    '只給開發用的相依，授權不允許': Sample(
        'policy',
        {
            'Cargo.toml': package('sample', rest='[dev-dependencies]\ngpl-dev = { path = "dev" }\n'),
            'src/lib.rs': '',
            'dev/Cargo.toml': package('gpl-dev', 'GPL-3.0-only'),
            'dev/src/lib.rs': '',
        },
        ('rejected', 'gpl-dev@1.0.0', 'GPL-3.0-only'),
    ),
    '不是 crates.io 的來源': Sample(
        'policy',
        {'Cargo.toml': package('sample', rest='[dependencies]\ngit-dep = { git = "GIT_DEP" }\n'), 'src/lib.rs': ''},
        ('source-not-allowed', 'git-dep@1.0.0'),
    ),
    '禁用的 crate': Sample(
        'policy',
        {
            'Cargo.toml': package('sample', rest='[dependencies]\nopenssl-sys = { path = "banned", optional = true }\n'),
            'src/lib.rs': '',
            'banned/Cargo.toml': package('openssl-sys'),
            'banned/src/lib.rs': '',
        },
        ('banned', 'openssl-sys@1.0.0'),
    ),
    '沒有漏洞的版本': Sample('advisories', crates_io(*PATCHED)),
    '有已知漏洞的版本': Sample('advisories', crates_io(*VULNERABLE), ('vulnerability', ADVISORY, 'smallvec@1.6.0')),
    '寫了理由的例外': Sample('advisories', crates_io(*VULNERABLE), ignore=f'{{ id = "{ADVISORY}", reason = "樣本" }}'),
    '沒寫理由的例外': Sample('advisories', crates_io(*VULNERABLE), (ADVISORY, '沒寫理由'), ignore=f'"{ADVISORY}"'),
    '用不到的例外': Sample(
        'advisories', crates_io(*PATCHED), (ADVISORY, '都用不到'), ignore=f'{{ id = "{ADVISORY}", reason = "樣本" }}'
    ),
    '抓不到公告資料庫': Sample('advisories', crates_io(*PATCHED), ('failed to fetch advisory database',), database=False),
}


def config(ignore: str, database: Path) -> str:
    """真的 `deny.toml`，只換掉例外清單與公告資料庫存放的位置。"""
    text = (check_cargo_deny.ROOT / 'deny.toml').read_text(encoding='utf-8')
    # `ignore` 是 [advisories] 的最後一項：換到下一段為止，清單裡外的註解都不影響。
    text, ignores = re.subn(r'(?ms)^ignore = .*?(?=^\[licenses\]$)', lambda _: f'ignore = [{ignore}]\n\n', text)
    text, sections = re.subn(r'(?m)^\[advisories\]$', f'[advisories]\ndb-path = "{database}"', text)
    if (ignores, sections) != (1, 1):
        raise SystemExit('::error::deny.toml 的 advisories 換了寫法，cargo_deny_samples.py 換不掉例外清單')
    return text


def redirect(source: Path) -> dict[str, str]:
    """讓 git 抓公告資料庫時改抓 `source`。接在環境裡已有的 git 設定後面。"""
    count = int(os.environ.get('GIT_CONFIG_COUNT', '0'))
    return {
        'GIT_CONFIG_COUNT': str(count + 1),
        f'GIT_CONFIG_KEY_{count}': f'url.file://{source}.insteadOf',
        f'GIT_CONFIG_VALUE_{count}': DB_URL,
    }


def repo(root: Path, files: dict[str, str]) -> Path:
    root.mkdir(parents=True)
    subprocess.run(['git', 'init', '-q', '-b', 'main', root], check=True)
    commit(root, files)
    return root


def problems(binary: Path, sample: Sample, tmp: Path) -> list[str]:
    files = {path: text.replace('GIT_DEP', f'file://{tmp}/git-dep') for path, text in sample.files.items()}
    repo(tmp / 'git-dep', {'Cargo.toml': package('git-dep'), 'src/lib.rs': ''})
    root = repo(tmp / 'sample', {**files, 'deny.toml': config(sample.ignore, tmp / 'fetched')})
    if 'Cargo.lock' not in files:
        subprocess.run(['cargo', 'generate-lockfile', '--quiet'], cwd=root, check=True)
        commit(root, {'Cargo.lock': (root / 'Cargo.lock').read_text(encoding='utf-8')})
    env = redirect(repo(tmp / 'db', ADVISORY_DB) if sample.database else tmp / 'nowhere')
    return check_cargo_deny.check(root, sample.mode, lambda *args: check_cargo_deny.run(binary, *args, env))[0]


def failures(binary: Path, samples: dict[str, Sample] = SAMPLES) -> list[str]:
    """沒有照預期的樣本。"""
    wrong = []
    for name, sample in samples.items():
        with tempfile.TemporaryDirectory() as tmp:
            found = problems(binary, sample, Path(tmp))
        as_expected = any(all(part in problem for part in sample.expect) for problem in found) if sample.expect else not found
        if not as_expected:
            wrong.append(f'{name}：要{"紅在 " + "、".join(sample.expect) if sample.expect else "通過"}，拿到 {found}')
    return wrong
