"""編好的原生執行檔只用到 crate 目錄裡的檔。

    check_native_inputs.py <crate 目錄> <target>

`.github/actions/native-release` 的快取鍵只看 crate 目錄：執行檔用到外面的檔，那個檔改了鍵不變，就會拿到舊的執行檔。在 `cargo build --release` 之後跑：

- 讀 cargo 替四支執行檔各寫的相依檔（`target/<target>/release/<名字>.d`），`include_str!`、`path` 相依與 `#[path]` 都列在裡面；少一份就紅。
- 不准有建置腳本（`build.rs`，或 Cargo.toml 的 `package.build`）：它讀了什麼只有它自己宣告的才會列出來。
"""

from __future__ import annotations

import re
import sys
import tomllib
from pathlib import Path

BINARIES = ('nexus-sandbox-spawner', 'nexus-supervisor', 'nexus-host', 'nexus-composition')


def problems(crate: Path, target: str) -> list[str]:
    crate = crate.resolve()
    found = []
    for name in BINARIES:
        listed = crate / 'target' / target / 'release' / f'{name}.d'
        if not listed.is_file():
            found.append(f'沒有 {name} 的相依檔')
            continue
        # 一行是「產物: 相依 相依…」，路徑裡的空白寫成 `\ `。
        _, _, inputs = listed.read_text(encoding='utf-8').partition(': ')
        for path in re.findall(r'(?:\\ |\S)+', inputs):
            real = Path(path.replace('\\ ', ' ')).resolve()
            if not real.is_relative_to(crate):
                found.append(f'{name} 用到 crate 目錄外的檔：{real}')
    for manifest in sorted(crate.glob('**/Cargo.toml')):
        if (crate / 'target') in manifest.parents:
            continue
        build = tomllib.loads(manifest.read_text(encoding='utf-8')).get('package', {}).get('build')
        if build or (build is None and (manifest.parent / 'build.rs').exists()):
            found.append(f'{manifest.relative_to(crate)} 的套件有建置腳本')
    return found


def main(argv: list[str]) -> int:
    found = problems(Path(argv[1]), argv[2])
    for line in found:
        print(f'::error::原生執行檔的快取鍵會漏：{line}')
    if not found:
        print('原生執行檔只用到 crate 裡的檔。')
    return 1 if found else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
