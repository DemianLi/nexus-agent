"""`kernel/`、`composition/`、`session_log/` 不准有 `unsafe`：每次都在真的原始碼的副本裡加壞樣本，期望值由 rustc 給。

只拿 rustc 讀原始碼，不帶相依，所以一定另外有一批「找不到 crate」的錯，照樣報得出 `unsafe`。只看壞樣本那幾行的診斷，不看結束碼。
"""
from __future__ import annotations

import json
import re
import shutil
import subprocess
import unittest
from collections.abc import Callable
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[2]
SRC = ROOT / 'harness/native/sandbox-spawner/host/src'
MODULES = ('kernel', 'composition', 'session_log')
FORBID = '#![forbid(unsafe_code)]\n'
# 第二句分得出 `forbid` 與 `deny`：`deny` 底下的 `allow` 關得掉，`forbid` 底下的是 E0453。
CANARY = ('fn canary_plain() { unsafe {} }', '#[allow(unsafe_code)] fn canary_allowed() { unsafe {} }')
WANT = ('unsafe_code', 'E0453')


def problems(src: Path) -> list[str]:
    """`src` 是可以改的副本：三個模組的每個 `.rs` 檔尾都加壞樣本，回沒被擋下的。"""
    lines: dict[tuple[str, int], str] = {}
    files = sorted(p for module in MODULES for p in (src / module).rglob('*.rs'))
    errors = [f'{module}/mod.rs：找不到' for module in MODULES if src / module / 'mod.rs' not in files]
    for path in files:
        text = path.read_text(encoding='utf-8').rstrip('\n') + '\n'
        rel = path.relative_to(src).as_posix()
        for offset, code in enumerate(WANT, start=text.count('\n') + 1):
            lines[rel, offset] = code
        path.write_text(text + '\n'.join(CANARY) + '\n', encoding='utf-8')
    run = subprocess.run(
        ['rustc', '--edition', '2021', '--crate-type', 'lib', '--emit', 'metadata', '--error-format', 'json', '-o', 'out.rmeta', 'lib.rs'],
        cwd=src, capture_output=True, text=True,
    )
    seen = set()
    for raw in run.stderr.splitlines():
        if not raw.startswith('{'):
            continue
        diagnostic = json.loads(raw)
        if diagnostic.get('level') != 'error' or not diagnostic.get('code'):
            continue
        seen |= {(s['file_name'], s['line_start'], diagnostic['code']['code']) for s in diagnostic['spans'] if s['is_primary']}
    return errors + [f'{rel}：編譯器沒有用 {code} 擋下壞樣本' for (rel, line), code in lines.items() if (rel, line, code) not in seen]


class ForbidUnsafe(unittest.TestCase):
    def check(self, edit: Callable[[Path], None] = lambda src: None) -> list[str]:
        with TemporaryDirectory() as tmp:
            src = Path(tmp).resolve() / 'src'
            shutil.copytree(SRC, src)
            edit(src)
            return problems(src)

    def with_root(self, module: str, new: str) -> list[str]:
        def edit(src: Path) -> None:
            path = src / module / 'mod.rs'
            text = path.read_text(encoding='utf-8')
            self.assertEqual(text.count(FORBID), 1)
            path.write_text(text.replace(FORBID, new), encoding='utf-8')

        return self.check(edit)

    def test_unsafe_in_any_file_of_the_three_modules_does_not_compile(self) -> None:
        self.assertEqual(self.check(), [])

    def test_a_module_root_without_the_forbid_is_red(self) -> None:
        cases = [(module, '') for module in MODULES]
        cases += [('kernel', f'// {FORBID}'), ('kernel', '#![cfg_attr(any(), forbid(unsafe_code))]\n')]
        for module, new in cases:
            with self.subTest(module=module, new=new):
                errors = self.with_root(module, new)
                self.assertIn(f'{module}/mod.rs：編譯器沒有用 unsafe_code 擋下壞樣本', errors)
                self.assertEqual({re.split('[/：]', e)[0] for e in errors}, {module})

    def test_deny_instead_of_forbid_is_red(self) -> None:
        for module in MODULES:
            with self.subTest(module=module):
                errors = self.with_root(module, '#![deny(unsafe_code)]\n')
                self.assertIn(f'{module}/mod.rs：編譯器沒有用 E0453 擋下壞樣本', errors)
                self.assertFalse([e for e in errors if 'unsafe_code' in e])

    def test_a_missing_module_is_red(self) -> None:
        errors = self.check(lambda src: (src / 'session_log/mod.rs').unlink())
        self.assertIn('session_log/mod.rs：找不到', errors)


if __name__ == '__main__':
    unittest.main()
