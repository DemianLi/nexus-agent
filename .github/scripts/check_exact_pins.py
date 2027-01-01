"""`harness/native/` 每份 Cargo.toml 的 registry 相依都要鎖精確版本（`=1.2.3`，#4320）。

    check_exact_pins.py

`"1.2.3"` 在 Cargo 是 `^1.2.3`：lockfile 一重解就可能換到別的版本。規則逐筆看相依的寫法：

- 字串就是版本；表格要有 `version`，而且同樣要精確（帶 `path` 也一樣）。
- 只有 `path`、沒有 `version` 的是本地 crate，放行；`workspace = true` 放行，版本在 `workspace.dependencies` 那一筆查
  （workspace 根也要在 `harness/native/` 底下，在外面的查不到）。
- 相依表裡的 `git` 一律不收。

不查 `[patch]` 與 `[replace]`：用它們把 crate 換成別的來源（包括 `git`），這裡不會紅。

清單不手寫：掃整個 `harness/native/`，只跳過 cargo 的建置輸出（帶 `CACHEDIR.TAG` 的 `target` 目錄）。
一份都掃不到就紅。
"""

from __future__ import annotations

import json
import re
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
NATIVE = 'harness/native'
# 底線寫法是 Cargo 已棄用但仍接受的別名。
TABLES = ('dependencies', 'dev-dependencies', 'build-dependencies', 'dev_dependencies', 'build_dependencies')
_IDENTIFIERS = r'[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*'
_EXACT_RE = re.compile(rf'=[0-9]+\.[0-9]+\.[0-9]+(?:-{_IDENTIFIERS})?(?:\+{_IDENTIFIERS})?')


def is_build_output(directory: Path) -> bool:
    return directory.name == 'target' and (directory / 'CACHEDIR.TAG').is_file()


def manifests(root: Path) -> list[Path]:
    base = root / NATIVE
    return sorted(
        path
        for path in base.rglob('Cargo.toml')
        if not any(is_build_output(base / parent) for parent in path.relative_to(base).parents)
    )


def dependency_tables(manifest: dict) -> list[tuple[str, dict]]:
    """一份 manifest 裡每一張相依表：`(表名, {crate: 寫法})`。"""
    scopes = [('', manifest)]
    scopes += [(f"target.'{name}'.", target) for name, target in manifest.get('target', {}).items()]
    found = [(prefix + table, scope[table]) for prefix, scope in scopes for table in TABLES if table in scope]
    workspace = manifest.get('workspace', {})
    if 'dependencies' in workspace:
        found.append(('workspace.dependencies', workspace['dependencies']))
    return found


def problem(spec: object) -> str | None:
    """一筆相依寫法哪裡不合格；合格回 None。"""
    if isinstance(spec, str):
        version = spec
    elif isinstance(spec, dict):
        if 'git' in spec:
            return '不收 git 相依'
        if spec.get('workspace') is True:
            return None
        if 'version' not in spec:
            return None if 'path' in spec else '沒寫 version'
        version = spec['version']
    else:
        return '寫法不是字串也不是表格'
    if not isinstance(version, str) or not _EXACT_RE.fullmatch(version):
        return '版本沒鎖精確，要寫成 "=x.y.z"'
    return None


def violations(path: str, manifest: dict) -> list[str]:
    errors = []
    for table, dependencies in dependency_tables(manifest):
        for crate, spec in dependencies.items():
            reason = problem(spec)
            if reason:
                written = json.dumps(spec, ensure_ascii=False, default=str)
                errors.append(f'{path}：[{table}] 的 {crate}：{reason}，現在寫的是 {written}')
    return errors


def check(root: Path) -> tuple[list[str], list[str]]:
    """回傳掃到的 manifest（相對 repo 根）與錯誤。"""
    found = []
    errors = []
    for manifest in manifests(root):
        path = manifest.relative_to(root).as_posix()
        found.append(path)
        try:
            data = tomllib.loads(manifest.read_text(encoding='utf-8'))
        except (UnicodeDecodeError, tomllib.TOMLDecodeError) as e:
            errors.append(f'{path}：讀不成 TOML：{e}')
            continue
        errors.extend(violations(path, data))
    if not found:
        errors.append(f'{NATIVE}/ 掃到 0 份 Cargo.toml：路徑搬了，這一關就空掃了。')
    return found, errors


def main(root: Path = ROOT) -> int:
    found, errors = check(root)
    for e in errors:
        print(f'::error::{e}')
    if errors:
        return 1
    print(f'相依版本鎖定檢查通過：{len(found)} 份 Cargo.toml。')
    return 0


if __name__ == '__main__':
    sys.exit(main())
