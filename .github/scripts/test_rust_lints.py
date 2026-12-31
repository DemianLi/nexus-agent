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
# 名字出現就算，不解析屬性：allow、expect、cfg_attr、跨行都一樣擋。整組 `clippy::restriction` 含這條 lint。
# cargo 設定裡的 rustflags 只看 `harness/native/` 底下的：`-A`（底線也能寫成連字號）與壓低全部 lint 的 `--cap-lints`。
SILENCER = re.compile(rf'{LINT.replace("_", "[_-]")}|clippy\s*::\s*restriction|cap-lints')
BUILD_OUTPUT = f'{NATIVE}/sandbox-spawner/target'


def native_files(root: Path) -> list[Path]:
    out = []
    for folder, dirs, names in os.walk(root / NATIVE):
        dirs[:] = [d for d in dirs if Path(folder) / d != root / BUILD_OUTPUT]
        # `.cargo/config` 沒有副檔名，cargo 照讀。
        out += [Path(folder) / n for n in names if n.endswith(('.rs', '.toml')) or (Path(folder).name, n) == ('.cargo', 'config')]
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
            clippy = manifest.get('workspace', {}).get('lints', {}).get('clippy', {})
            level = clippy.get(LINT)
            if level != 'deny':
                errors.append(f'{rel}：`{LINT}` 要是 "deny"，現在是 {level!r}')
            if 'restriction' in clippy:
                errors.append(f'{rel}：不能設整組 `restriction`，它的 priority 可以蓋過 `{LINT}`')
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
            for lints in ('', '[lints]\n', '[lints.clippy]\nall = "warn"\n'):
                with self.subTest(rel=rel, lints=lints):
                    self.assertEqual(self.changed(rel, '[lints]\nworkspace = true\n', lints), [f'{rel}：要寫 `[lints]` 與 `workspace = true`'])

    def test_a_missing_package_is_red(self) -> None:
        for rel in (WORKSPACE, HOST):
            with self.subTest(rel=rel):
                self.assertEqual(self.tree({rel: None}), [f'{rel}：找不到這個 package'])

    def test_a_weaker_level_is_red(self) -> None:
        for line in (f'{LINT} = "warn"', f'{LINT} = "allow"', ''):
            with self.subTest(line=line):
                errors = self.changed(WORKSPACE, f'{LINT} = "deny"', line)
                self.assertEqual(len(errors), 1, errors)
                self.assertIn('要是 "deny"', errors[0])

    def test_setting_the_whole_group_in_the_workspace_is_red(self) -> None:
        for line in ('restriction = { level = "allow", priority = 1 }', '"restriction" = "allow"'):
            with self.subTest(line=line):
                errors = self.changed(WORKSPACE, f'{LINT} = "deny"', f'{LINT} = "deny"\n{line}')
                self.assertEqual(len(errors), 1, errors)
                self.assertIn('不能設整組 `restriction`', errors[0])

    def test_other_workspace_lints_may_be_set(self) -> None:
        self.assertEqual(self.changed(WORKSPACE, f'{LINT} = "deny"', f'{LINT} = "deny"\ntodo = "deny"'), [])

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

    def test_a_source_folder_named_target_is_read(self) -> None:
        rel = f'{NATIVE}/sandbox-spawner/host/src/target/mod.rs'
        errors = self.tree({rel: f'#[allow(clippy::{LINT})]\nfn f() {{}}\n'})
        self.assertEqual(len(errors), 1, errors)
        self.assertIn(f'{rel}：不能提到', errors[0])

    def test_silencing_it_in_the_cargo_config_is_red(self) -> None:
        for name in ('config.toml', 'config'):
            for flags in (f'"-Aclippy::{LINT}"', f'"-Aclippy::{LINT.replace("_", "-")}"', '"--cap-lints", "allow"'):
                with self.subTest(name=name, flags=flags):
                    errors = self.tree({f'{NATIVE}/sandbox-spawner/.cargo/{name}': f'[build]\nrustflags = [{flags}]\n'})
                    self.assertEqual(len(errors), 1, errors)
                    self.assertIn(f'.cargo/{name}：不能提到', errors[0])

    def test_an_ordinary_cargo_config_passes(self) -> None:
        self.assertEqual(self.tree({f'{NATIVE}/sandbox-spawner/.cargo/config': '[build]\njobs = 2\n'}), [])

    def test_a_new_package_must_inherit_too(self) -> None:
        errors = self.tree({f'{NATIVE}/sandbox-spawner/third/Cargo.toml': '[package]\nname = "third"\n'})
        self.assertEqual(errors, [f'{NATIVE}/sandbox-spawner/third/Cargo.toml：要寫 `[lints]` 與 `workspace = true`'])

    def test_build_output_is_not_read(self) -> None:
        self.assertEqual(self.tree({f'{NATIVE}/sandbox-spawner/target/debug/build/out.rs': f'#![allow(clippy::{LINT})]\n'}), [])

    def test_other_lints_may_still_be_allowed(self) -> None:
        self.assertEqual(self.tree({LIB: '#[allow(clippy::disallowed_methods)]\nfn f() {}\n'}), [])


if __name__ == '__main__':
    unittest.main()
