"""`nexus-host` 的 `src/` 只有 `sys.rs` 准有 `unsafe`：每次都在真的原始碼的副本裡加壞樣本，期望值由 rustc 給。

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
# 在模組根自己寫的三個；其餘的由 `lib.rs` 寫在 `mod` 那一行。
OWN_ROOT = ('kernel', 'composition', 'session_log')
FORBID_ROOT = '#![forbid(unsafe_code)]\n'
FORBID_MOD = '#[forbid(unsafe_code)]\n'
ALLOW_SYS = '#[allow(unsafe_code)]\nmod sys;\n'
# 第二句分得出 `forbid` 與 `deny`：`deny` 底下的 `allow` 關得掉，`forbid` 底下的是 E0453。
CANARY = ('fn canary_plain() { unsafe {} }', '#[allow(unsafe_code)] fn canary_allowed() { unsafe {} }')
WANT = ('unsafe_code', 'E0453')
LOOSENED = re.compile(r'\b(?:allow|expect|warn)\s*\([^)]*\bunsafe_code\b[^)]*\)\s*\]\s*([^\n]*)')


def diagnostics(src: Path, root: str) -> set[tuple[str, int, str]]:
    """拿 `root` 當 crate 根編一次，回每個錯誤的（檔、行、代號）。測試與 `test-hooks` 才有的模組也編進來。"""
    run = subprocess.run(
        ['rustc', '--edition', '2021', '--test', '--cfg', 'feature="test-hooks"', '--emit', 'metadata', '--error-format', 'json', '-o', 'out.rmeta', root],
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
    return seen


def problems(src: Path) -> list[str]:
    """`src` 是可以改的副本：`sys.rs` 以外的每個 `.rs` 檔尾都加壞樣本，回沒被擋下的。"""
    loosened = LOOSENED.findall((src / 'lib.rs').read_text(encoding='utf-8'))
    errors = [] if loosened == ['mod sys;'] else [f'lib.rs：只准放寬 `mod sys;`，現在放寬的是 {loosened}']
    lines: dict[tuple[str, int], str] = {}
    for path in sorted(src.rglob('*.rs')):
        rel = path.relative_to(src).as_posix()
        if rel == 'sys.rs':
            continue
        text = path.read_text(encoding='utf-8').rstrip('\n') + '\n'
        # `lib.rs` 是 `deny`：`sys` 在同一個 crate，根寫 `forbid` 就放寬不了。
        for offset, code in enumerate(WANT[:1] if rel == 'lib.rs' else WANT, start=text.count('\n') + 1):
            lines[rel, offset] = code
        path.write_text(text + '\n'.join(CANARY) + '\n', encoding='utf-8')
    roots = ['lib.rs', 'main.rs', *(p.relative_to(src).as_posix() for p in sorted((src / 'bin').glob('*.rs')))]
    seen = set().union(*(diagnostics(src, root) for root in roots))
    return errors + [f'{rel}：編譯器沒有用 {code} 擋下壞樣本' for (rel, line), code in lines.items() if (rel, line, code) not in seen]


class ForbidUnsafe(unittest.TestCase):
    def check(self, edit: Callable[[Path], None] = lambda src: None) -> list[str]:
        with TemporaryDirectory() as tmp:
            src = Path(tmp).resolve() / 'src'
            shutil.copytree(SRC, src)
            edit(src)
            return problems(src)

    def replaced(self, rel: str, old: str, new: str, count: int = 1) -> list[str]:
        def edit(src: Path) -> None:
            path = src / rel
            text = path.read_text(encoding='utf-8')
            self.assertEqual(text.count(old), count)
            path.write_text(text.replace(old, new), encoding='utf-8')

        return self.check(edit)

    def test_unsafe_outside_sys_does_not_compile(self) -> None:
        self.assertEqual(self.check(), [])

    def test_a_crate_or_module_root_without_the_forbid_is_red(self) -> None:
        cases = [(f'{module}/mod.rs', '') for module in OWN_ROOT]
        cases += [('main.rs', ''), ('bin/nexus-composition.rs', '')]
        cases += [('kernel/mod.rs', f'// {FORBID_ROOT}'), ('kernel/mod.rs', '#![cfg_attr(any(), forbid(unsafe_code))]\n')]
        for rel, new in cases:
            with self.subTest(rel=rel, new=new):
                errors = self.replaced(rel, FORBID_ROOT, new)
                self.assertIn(f'{rel}：編譯器沒有用 E0453 擋下壞樣本', errors)
                self.assertEqual({re.split('[/：]', e)[0] for e in errors}, {rel.split('/')[0]})

    def test_deny_instead_of_forbid_is_red(self) -> None:
        errors = self.replaced('kernel/mod.rs', FORBID_ROOT, '#![deny(unsafe_code)]\n')
        self.assertIn('kernel/mod.rs：編譯器沒有用 E0453 擋下壞樣本', errors)
        self.assertFalse([e for e in errors if 'unsafe_code' in e])

    def test_every_module_line_in_lib_needs_its_own_forbid(self) -> None:
        text = (SRC / 'lib.rs').read_text(encoding='utf-8')
        modules = set(re.findall(r'^(?:pub )?mod (\w+);', text, re.M)) - {'sys', *OWN_ROOT}
        self.assertTrue(modules)
        errors = self.replaced('lib.rs', FORBID_MOD, '', text.count(FORBID_MOD))
        self.assertEqual({re.split('[/.]', e)[0] for e in errors}, modules)
        self.assertFalse([e for e in errors if 'unsafe_code' in e])

    def test_lib_without_the_deny_is_red(self) -> None:
        self.assertEqual(self.replaced('lib.rs', '#![deny(unsafe_code)]\n', ''), ['lib.rs：編譯器沒有用 unsafe_code 擋下壞樣本'])

    def test_loosening_anything_but_sys_is_red(self) -> None:
        cases = [
            (ALLOW_SYS + '#[allow(unsafe_code)]\nfn sneaky() { unsafe {} }\n', "['mod sys;', 'fn sneaky() { unsafe {} }']"),
            (ALLOW_SYS + '#[expect(dead_code, unsafe_code)] mod inline { fn f() { unsafe {} } }\n', "['mod sys;', 'mod inline { fn f() { unsafe {} } }']"),
        ]
        for new, found in cases:
            with self.subTest(new=new):
                self.assertEqual(self.replaced('lib.rs', ALLOW_SYS, new), [f'lib.rs：只准放寬 `mod sys;`，現在放寬的是 {found}'])

    def test_a_file_the_compiler_never_reads_is_red(self) -> None:
        errors = self.check(lambda src: (src / 'orphan.rs').write_text('', encoding='utf-8'))
        self.assertEqual(errors, [f'orphan.rs：編譯器沒有用 {code} 擋下壞樣本' for code in WANT])


if __name__ == '__main__':
    unittest.main()
