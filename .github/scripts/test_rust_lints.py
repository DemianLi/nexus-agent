"""形狀測試：`harness/native/` 的每個 `unsafe` 區塊都要寫 `// SAFETY:`，由 clippy 擋；這裡擋的是把那條 lint 關掉。"""
from __future__ import annotations

import os
import re
import tomllib
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from testsupport import write

ROOT = Path(__file__).resolve().parents[2]
NATIVE = 'harness/native'
WORKSPACE = f'{NATIVE}/sandbox-spawner/Cargo.toml'
HOST = f'{NATIVE}/sandbox-spawner/host/Cargo.toml'
LIB = f'{NATIVE}/sandbox-spawner/src/lib.rs'
LINT = 'undocumented_unsafe_blocks'
# 名字出現就算，不解析屬性：allow、expect、cfg_attr、跨行、rustflags 的 `-A` 都一樣擋（命令列上底線也能寫成連字號）。整組 `clippy::restriction` 含這條 lint。
SILENCER = re.compile(rf'{LINT.replace("_", "[_-]")}|clippy\s*::\s*restriction')


def native_files(root: Path) -> list[Path]:
    out = []
    for folder, dirs, names in os.walk(root / NATIVE):
        dirs[:] = [d for d in dirs if d != 'target']
        out += [Path(folder) / n for n in names if n.endswith(('.rs', '.toml'))]
    return sorted(out)


def problems(root: Path) -> list[str]:
    errors = []
    packages = []
    for path in native_files(root):
        rel = path.relative_to(root).as_posix()
        text = path.read_text(encoding='utf-8')
        if path.name == 'Cargo.toml':
            manifest = tomllib.loads(text)
            packages.append(rel)
            if manifest.get('lints') != {'workspace': True}:
                errors.append(f'{rel}：要寫 `[lints]` 與 `workspace = true`')
        if rel == WORKSPACE:
            level = manifest.get('workspace', {}).get('lints', {}).get('clippy', {}).get(LINT)
            if level != 'deny':
                errors.append(f'{rel}：`{LINT}` 要是 "deny"，現在是 {level!r}')
            text = re.sub(rf'(?m)^{LINT} = .*$', '', text, count=1)
        errors += [f'{rel}：不能提到 `{m.group()}`，unsafe 區塊的前提要寫出來，不能關掉這條 lint' for m in SILENCER.finditer(text)]
    errors += [f'{rel}：找不到這個 package' for rel in (WORKSPACE, HOST) if rel not in packages]
    return errors


class RustLints(unittest.TestCase):
    def tree(self, extra: dict[str, str | None]) -> list[str]:
        """真的兩份 Cargo.toml 加一個 `.rs`，蓋上 `extra`（None 是沒有那個檔）之後的結果。"""
        files = {rel: (ROOT / rel).read_text(encoding='utf-8') for rel in (WORKSPACE, HOST)}
        files |= {LIB: 'fn f() {}\n'} | extra
        with TemporaryDirectory() as tmp:
            write(Path(tmp), {rel: text for rel, text in files.items() if text is not None})
            return problems(Path(tmp))

    def changed(self, rel: str, old: str, new: str) -> list[str]:
        text = (ROOT / rel).read_text(encoding='utf-8')
        self.assertIn(old, text)
        return self.tree({rel: text.replace(old, new, 1)})

    def test_this_repo_passes(self) -> None:
        self.assertEqual(problems(ROOT), [])

    def test_an_unchanged_copy_passes(self) -> None:
        self.assertEqual(self.tree({}), [])

    def test_a_package_that_does_not_inherit_is_red(self) -> None:
        for rel in (WORKSPACE, HOST):
            with self.subTest(rel=rel):
                self.assertEqual(self.changed(rel, '[lints]\nworkspace = true\n', ''), [f'{rel}：要寫 `[lints]` 與 `workspace = true`'])

    def test_a_missing_package_is_red(self) -> None:
        self.assertEqual(self.tree({HOST: None}), [f'{HOST}：找不到這個 package'])

    def test_a_weaker_level_is_red(self) -> None:
        for line in (f'{LINT} = "warn"', f'{LINT} = "allow"', ''):
            with self.subTest(line=line):
                errors = self.changed(WORKSPACE, f'{LINT} = "deny"', line)
                self.assertEqual(len(errors), 1, errors)
                self.assertIn('要是 "deny"', errors[0])

    def test_silencing_it_in_the_source_is_red(self) -> None:
        for attribute in (
            f'#[allow(clippy::{LINT})]',
            f'#![allow(clippy::{LINT})]',
            f'#[expect(clippy::{LINT}, reason = "x")]',
            f'#[allow(\n    clippy::disallowed_methods,\n    clippy::{LINT}\n)]',
            f'#[cfg_attr(test, allow(clippy::{LINT}))]',
            '#![allow(clippy::restriction)]',
        ):
            with self.subTest(attribute=attribute):
                errors = self.tree({LIB: f'{attribute}\nfn f() {{}}\n'})
                self.assertEqual(len(errors), 1, errors)
                self.assertIn('src/lib.rs：不能提到', errors[0])

    def test_silencing_it_in_the_cargo_config_is_red(self) -> None:
        for name in (LINT, LINT.replace('_', '-')):
            with self.subTest(name=name):
                errors = self.tree({f'{NATIVE}/sandbox-spawner/.cargo/config.toml': f'[build]\nrustflags = ["-Aclippy::{name}"]\n'})
                self.assertEqual(len(errors), 1, errors)
                self.assertIn('.cargo/config.toml：不能提到', errors[0])

    def test_a_new_package_must_inherit_too(self) -> None:
        errors = self.tree({f'{NATIVE}/sandbox-spawner/third/Cargo.toml': '[package]\nname = "third"\n'})
        self.assertEqual(errors, [f'{NATIVE}/sandbox-spawner/third/Cargo.toml：要寫 `[lints]` 與 `workspace = true`'])

    def test_build_output_is_not_read(self) -> None:
        self.assertEqual(self.tree({f'{NATIVE}/sandbox-spawner/target/debug/build/out.rs': f'#![allow(clippy::{LINT})]\n'}), [])

    def test_other_lints_may_still_be_allowed(self) -> None:
        self.assertEqual(self.tree({LIB: '#[allow(clippy::disallowed_methods)]\nfn f() {}\n'}), [])


if __name__ == '__main__':
    unittest.main()
