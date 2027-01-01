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
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[2]
SRC = ROOT / 'harness/native/sandbox-spawner/host/src'
# 在模組根自己寫的三個；其餘的由 `lib.rs` 寫在 `mod` 那一行。
OWN_ROOT = ('kernel', 'composition', 'session_log')
FORBID_ROOT = '#![forbid(unsafe_code)]\n'
DENY = '#![deny(unsafe_code)]\n'
FORBID_MOD = '#[forbid(unsafe_code)]\n'
ALLOW_SYS = '#[allow(unsafe_code)]\nmod sys;\n'
# 第二句分得出 `forbid` 與 `deny`：`deny` 底下的 `allow` 關得掉，`forbid` 底下的是 E0453。
CANARY = ('fn canary_plain() { unsafe {} }', '#[allow(unsafe_code)] fn canary_allowed() { unsafe {} }')
WANT = ('unsafe_code', 'E0453')
# 出貨的組態編不到這兩個檔。
TEST_ONLY = ('test_vectors.rs', 'host/test_plugin.rs')
TEST_FLAGS = ('--test', '--cfg', 'feature="test-hooks"')
Seen = set[tuple[str, int, str]]


def diagnostics(src: Path, root: str, flags: tuple[str, ...]) -> Seen:
    """拿 `root` 當 crate 根編一次，回每個錯誤的（檔、行、代號）。"""
    kind = () if flags or root != 'lib.rs' else ('--crate-type', 'lib')
    with TemporaryDirectory() as out:
        run = subprocess.run(
            ['rustc', '--edition', '2021', *kind, *flags, '--emit', 'metadata', '--error-format', 'json', '-o', f'{out}/out.rmeta', root],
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
    """`src` 是可以改的副本：`sys.rs` 以外的每個 `.rs` 檔尾都加壞樣本，出貨與測試兩種組態各編一次，回沒被擋下的。

    `lib.rs` 是 `deny`（`sys` 在同一個 crate，根寫 `forbid` 就放寬不了），裡面的 `allow` 關得掉它。
    所以另外編一份拿掉 `mod sys;`、`lib.rs` 改成 `forbid` 的：`lib.rs` 還有別的放寬，就多出 E0453。
    """
    lines: dict[tuple[str, int], str] = {}
    for path in sorted(src.rglob('*.rs')):
        rel = path.relative_to(src).as_posix()
        if rel == 'sys.rs':
            continue
        text = path.read_text(encoding='utf-8').rstrip('\n') + '\n'
        for offset, code in enumerate(WANT, start=text.count('\n') + 1):
            lines[rel, offset] = code
        path.write_text(text + '\n'.join(CANARY) + '\n', encoding='utf-8')
    lib = (src / 'lib.rs').read_text(encoding='utf-8')
    strict = src.with_name('strict')
    shutil.copytree(src, strict)
    # 換成一樣多行的註解，行號才不會跑掉。
    (strict / 'lib.rs').write_text(lib.replace(DENY, FORBID_ROOT).replace(ALLOW_SYS, '//\n//\n'), encoding='utf-8')
    roots = ['lib.rs', 'main.rs', *(p.relative_to(src).as_posix() for p in sorted((src / 'bin').glob('*.rs')))]
    errors = []
    for name, flags in (('出貨', ()), ('測試', TEST_FLAGS)):
        with ThreadPoolExecutor() as pool:
            in_strict = pool.submit(diagnostics, strict, 'lib.rs', flags)
            seen = set().union(*pool.map(lambda root: diagnostics(src, root, flags), roots))
        want = {key: code for key, code in lines.items() if flags or key[0] not in TEST_ONLY}
        allowed = {(line, code) for rel, line, code in in_strict.result() if rel == 'lib.rs' and code == 'E0453'}
        seen |= {('lib.rs', line, code) for line, code in allowed}
        errors += [f'{rel}：{name}組態的編譯器沒有用 {code} 擋下壞樣本' for (rel, line), code in want.items() if (rel, line, code) not in seen]
        errors += [f'lib.rs:{line}：{name}組態裡放寬了 `mod sys;` 以外的東西' for line, _ in sorted(allowed) if ('lib.rs', line) not in lines]
    return errors


class ForbidUnsafe(unittest.TestCase):
    def check(self, edit: Callable[[Path], object] = lambda src: None) -> list[str]:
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

    def assert_unblocked(self, errors: list[str], rel: str, code: str) -> None:
        for name in ('出貨', '測試'):
            self.assertIn(f'{rel}：{name}組態的編譯器沒有用 {code} 擋下壞樣本', errors)

    def test_a_crate_or_module_root_without_the_forbid_is_red(self) -> None:
        roots = {*(f'{module}/mod.rs' for module in OWN_ROOT), 'main.rs', 'bin/nexus-composition.rs'}

        def strip(src: Path) -> None:
            for rel in roots:
                text = (src / rel).read_text(encoding='utf-8')
                self.assertEqual(text.count(FORBID_ROOT), 1)
                (src / rel).write_text(text.replace(FORBID_ROOT, ''), encoding='utf-8')

        errors = self.check(strip)
        for rel in roots:
            self.assert_unblocked(errors, rel, 'E0453')
        self.assertEqual({re.split('[/：]', e)[0] for e in errors}, {rel.split('/')[0] for rel in roots})

    def test_a_forbid_the_compiler_does_not_see_is_red(self) -> None:
        for new in (f'// {FORBID_ROOT}', '#![cfg_attr(any(), forbid(unsafe_code))]\n'):
            with self.subTest(new=new):
                self.assert_unblocked(self.replaced('kernel/mod.rs', FORBID_ROOT, new), 'kernel/mod.rs', 'E0453')

    def test_deny_instead_of_forbid_is_red(self) -> None:
        errors = self.replaced('kernel/mod.rs', FORBID_ROOT, DENY)
        self.assert_unblocked(errors, 'kernel/mod.rs', 'E0453')
        self.assertFalse([e for e in errors if 'unsafe_code' in e])

    def test_every_module_line_in_lib_needs_its_own_forbid(self) -> None:
        text = (SRC / 'lib.rs').read_text(encoding='utf-8')
        modules = set(re.findall(r'^(?:pub )?mod (\w+);', text, re.M)) - {'sys', *OWN_ROOT}
        self.assertTrue(modules)
        errors = self.replaced('lib.rs', FORBID_MOD, '', text.count(FORBID_MOD))
        self.assertEqual({re.split('[/.]', e)[0] for e in errors}, modules)
        self.assertFalse([e for e in errors if 'unsafe_code' in e])

    def test_a_forbid_only_in_the_test_build_is_red(self) -> None:
        errors = self.replaced('lib.rs', FORBID_MOD + 'pub mod wake;', '#[cfg_attr(test, forbid(unsafe_code))]\npub mod wake;')
        self.assertEqual(errors, ['wake.rs：出貨組態的編譯器沒有用 E0453 擋下壞樣本'])

    def test_lib_without_the_deny_is_red(self) -> None:
        self.assert_unblocked(self.replaced('lib.rs', DENY, ''), 'lib.rs', 'unsafe_code')

    def test_loosening_anything_but_sys_in_lib_is_red(self) -> None:
        first = (SRC / 'lib.rs').read_text(encoding='utf-8').split(ALLOW_SYS)[0].count('\n') + 3
        both = ('出貨', '測試')
        cases = [
            ('#[allow(unsafe_code)]', both),
            ('#[expect(unsafe_code, dead_code)]', both),
            ('#[warn(unsafe_code)]', both),
            ('#[allow(unsafe_code, reason = "a (b) c")]', both),
            ('#[cfg_attr(all(), allow(unsafe_code))]', both),
            ('#[cfg(not(test))] #[allow(unsafe_code)]', ('出貨',)),
            ('#[cfg(test)] #[allow(unsafe_code)]', ('測試',)),
        ]
        added = ''.join(f'{loosen} pub fn sneaky_{n}() {{ unsafe {{}} }}\n' for n, (loosen, _) in enumerate(cases))
        want = {f'lib.rs:{line}：{name}組態裡放寬了 `mod sys;` 以外的東西' for line, (_, names) in enumerate(cases, start=first) for name in names}
        self.assertEqual(set(self.replaced('lib.rs', ALLOW_SYS, ALLOW_SYS + added)), want)

    def test_a_file_the_compiler_never_reads_is_red(self) -> None:
        names = {'orphan.rs', 'mcp/sys.rs'}
        errors = self.check(lambda src: [(src / rel).write_text('', encoding='utf-8') for rel in names])
        self.assertEqual({e.split('：')[0] for e in errors}, names)


if __name__ == '__main__':
    unittest.main()
