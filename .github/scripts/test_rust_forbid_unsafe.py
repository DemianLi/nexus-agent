"""`nexus-host` 的 `src/` 只有 `sys.rs` 准有 `unsafe`：每次都在真的原始碼的副本裡加壞樣本，期望值由 rustc 給。

只拿 rustc 讀原始碼，不帶相依，所以一定另外有一批「找不到 crate」的錯，照樣報得出 `unsafe`。只看要看的那幾種診斷，不看結束碼。

看得到的範圍是 `CONFIGS` 那四種組態，在跑這支的平台上編（CI 是 Linux x86_64 的 gnu）。只在這以外才編的看不到：
musl、arm64、macOS 的 `cfg`，和同時要兩種組態的條件（例如又是測試又關掉 `debug_assertions`）。相依套件的巨集展開出來的也看不到，編譯器本來就不對它報 `unsafe_code`。
`lib.rs` 裡，自己寫在相依套件巨集參數裡的 `#[allow(unsafe_code)]` 與 `unsafe` 也看不到：不帶相依，巨集不會展開。

編譯用的是機器上的 `rustc`，不是 `rust-toolchain.toml` 鎖定的版本。
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import unittest
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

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
HOOKS = ('--cfg', 'feature="test-hooks"')
CONFIGS = {
    # 照 workspace 的 `[profile.release]`。
    '出貨': ('-C', 'debug-assertions=no', '-C', 'panic=abort'),
    '開發': (),
    'test-hooks': HOOKS,
    '測試': ('--test', *HOOKS),
}
# 只有這幾種組態編得到的檔；其餘的檔四種都要編到。
ONLY_IN = {'test_vectors.rs': ('測試',), 'host/test_plugin.rs': ('test-hooks', '測試')}
# 跟組態無關的反例只編這兩種，省時間。
TWO = ('出貨', '測試')
Seen = set[tuple[str, int, str]]


def copy_source(top: Path) -> Path:
    """在 `top` 擺一份 repo：`src/` 是可以改的副本，其餘是指回原處的連結，所以 `src/` 裡寫的相對路徑指得到 `src/` 外的檔。

    `rust-toolchain.toml` 不擺：`rustup` 讀到它，沒裝那一版就會由同時跑的每個 `rustc` 各自去裝。
    """
    real, copy = ROOT, top
    for part in SRC.relative_to(ROOT).parts:
        for child in real.iterdir():
            if child.name not in (part, 'rust-toolchain.toml'):
                (copy / child.name).symlink_to(child)
        real, copy = real / part, copy / part
        copy.mkdir()
    shutil.copytree(SRC, copy, dirs_exist_ok=True)
    return copy


def diagnostics(src: Path, root: str, flags: tuple[str, ...]) -> Seen:
    """拿 `root` 當 crate 根編一次，回每個錯誤的（檔、行、代號）；沒有代號的放訊息。"""
    with TemporaryDirectory() as out:
        run = subprocess.run(
            ['rustc', '--edition', '2021', *flags, '--emit', 'metadata', '--error-format', 'json', '-o', f'{out}/out.rmeta', root],
            cwd=src, capture_output=True, text=True, env={**os.environ, 'CARGO_MANIFEST_DIR': str(src.parent)},
        )
    if not run.stderr.startswith('{'):
        raise RuntimeError(f'rustc 沒有編：{run.stderr}')
    seen = set()
    for raw in run.stderr.splitlines():
        diagnostic = json.loads(raw)
        if diagnostic.get('level') != 'error':
            continue
        code = (diagnostic.get('code') or {}).get('code') or diagnostic['message']
        seen |= {(s['file_name'], s['line_start'], code) for s in diagnostic['spans'] if s['is_primary']}
    return seen


def problems(src: Path, configs: Iterable[str]) -> list[str]:
    """`src` 是可以改的副本：`sys.rs` 以外的每個 `.rs` 檔尾都加壞樣本，`configs` 的每種組態各編一次，回沒被擋下的。

    `lib.rs` 是 `deny`（`sys` 在同一個 crate，根寫 `forbid` 就放寬不了），裡面的 `allow` 關得掉它。
    所以每種組態另外用 `-F unsafe_code` 編一次，整個 crate 都不准放寬：壞樣本以外，只准 `mod sys;` 那一處放寬、只准 `sys.rs` 裡有 `unsafe`，其餘不管寫在哪個檔都報。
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
    allow_sys = (src / 'lib.rs').read_text(encoding='utf-8').split(ALLOW_SYS)[0].count('\n') + 1
    roots = ['lib.rs', 'main.rs', *(p.relative_to(src).as_posix() for p in sorted((src / 'bin').glob('*.rs')))]
    errors = []
    with ThreadPoolExecutor() as pool:
        runs = {
            name: (
                pool.submit(diagnostics, src, 'lib.rs', (*CONFIGS[name], '-F', 'unsafe_code')),
                [pool.submit(diagnostics, src, root, CONFIGS[name]) for root in roots],
            )
            for name in configs
        }
    for name, (strict_run, plain_runs) in runs.items():
        strict = strict_run.result()
        seen = set().union(*(run.result() for run in plain_runs))
        # 缺相依的錯都有代號；沒有代號的是讀不到 `include!` 的檔、沒有的環境變數、展不開的巨集。
        unread = sorted((rel, line, code) for rel, line, code in seen if ' ' in code)
        errors += [f'{rel}:{line}：{name}組態有一段原始碼編譯器沒看到：{code}' for rel, line, code in unread]
        seen |= {(rel, line, code) for rel, line, code in strict if rel == 'lib.rs' and code == 'E0453'}
        errors += [
            f'{rel}：{name}組態的編譯器沒有用 {code} 擋下壞樣本'
            for (rel, line), code in lines.items()
            if name in ONLY_IN.get(rel, CONFIGS) and (rel, line, code) not in seen
        ]
        errors += [f'{rel}：{name}組態編得到，`ONLY_IN` 卻寫編不到' for rel in ONLY_IN if name not in ONLY_IN[rel] and rel in {r for r, _, _ in seen}]
        loose = {
            (rel, line) for rel, line, code in strict
            if code in WANT and (rel, line) not in lines and (rel, line, code) != ('lib.rs', allow_sys, 'E0453') and (rel, code) != ('sys.rs', 'unsafe_code')
        }
        errors += [f'{rel}:{line}：{name}組態裡，`sys` 以外放寬了 `unsafe_code` 或有 `unsafe`' for rel, line in sorted(loose)]
    return errors


class ForbidUnsafe(unittest.TestCase):
    def check(self, edit: Callable[[Path], object] = lambda src: None, configs: Iterable[str] = TWO) -> list[str]:
        with TemporaryDirectory() as tmp:
            src = copy_source(Path(tmp).resolve())
            edit(src)
            return problems(src, configs)

    def replaced(self, rel: str, old: str, new: str, count: int = 1, configs: Iterable[str] = TWO) -> list[str]:
        def edit(src: Path) -> None:
            path = src / rel
            text = path.read_text(encoding='utf-8')
            self.assertEqual(text.count(old), count)
            path.write_text(text.replace(old, new), encoding='utf-8')

        return self.check(edit, configs)

    def test_unsafe_outside_sys_does_not_compile(self) -> None:
        self.assertEqual(self.check(configs=CONFIGS), [])

    def assert_unblocked(self, errors: list[str], rel: str, code: str) -> None:
        for name in TWO:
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
        errors = self.replaced('lib.rs', FORBID_MOD + 'pub mod wake;', '#[cfg_attr(test, forbid(unsafe_code))]\npub mod wake;', configs=CONFIGS)
        self.assertEqual(errors, [f'wake.rs：{name}組態的編譯器沒有用 E0453 擋下壞樣本' for name in CONFIGS if name != '測試'])

    def test_lib_without_the_deny_is_red(self) -> None:
        for new in ('', '#![warn(unsafe_code)]\n'):
            with self.subTest(new=new):
                self.assert_unblocked(self.replaced('lib.rs', DENY, new), 'lib.rs', 'unsafe_code')

    def test_loosening_anything_but_sys_in_lib_is_red(self) -> None:
        first = (SRC / 'lib.rs').read_text(encoding='utf-8').split(ALLOW_SYS)[0].count('\n') + 3
        cases = [
            ('#[allow(unsafe_code)]', set(CONFIGS)),
            ('#[expect(unsafe_code, dead_code)]', set(CONFIGS)),
            ('#[warn(unsafe_code)]', set(CONFIGS)),
            ('#[allow(unsafe_code, reason = "a (b) c")]', set(CONFIGS)),
            ('#[cfg_attr(all(), allow(unsafe_code))]', set(CONFIGS)),
            ('#[cfg(not(test))] #[allow(unsafe_code)]', set(CONFIGS) - {'測試'}),
            ('#[cfg(test)] #[allow(unsafe_code)]', {'測試'}),
            ('#[cfg(not(debug_assertions))] #[allow(unsafe_code)]', {'出貨'}),
            ('#[cfg(panic = "abort")] #[allow(unsafe_code)]', {'出貨'}),
            ('#[cfg(all(debug_assertions, not(feature = "test-hooks")))] #[allow(unsafe_code)]', {'開發'}),
            ('#[cfg(all(feature = "test-hooks", not(test)))] #[allow(unsafe_code)]', {'test-hooks'}),
        ]
        # 裡面沒有 `unsafe`：只放寬也要紅。
        added = ''.join(f'{loosen} pub fn sneaky_{n}() {{}}\n' for n, (loosen, _) in enumerate(cases))
        want = {self.loose(f'lib.rs:{line}', name) for line, (_, names) in enumerate(cases, start=first) for name in names}
        self.assertEqual(set(self.replaced('lib.rs', ALLOW_SYS, ALLOW_SYS + added, configs=CONFIGS)), want)

    def loose(self, where: str, name: str) -> str:
        return f'{where}：{name}組態裡，`sys` 以外放寬了 `unsafe_code` 或有 `unsafe`'

    def test_loosening_written_in_another_file_is_red(self) -> None:
        sneaky = '#[allow(unsafe_code)] pub fn {}() {{ unsafe {{}} }}\n'
        # 檔名 → `lib.rs` 裡把它帶進來的那一行。`.inc` 與 `src/` 外的檔沒有壞樣本。
        files = {
            'included.inc': 'include!("included.inc");',
            'inside.inc': '#[path = "inside.inc"] pub mod inside;',
            '../outside.rs': '#[path = "../outside.rs"] pub mod outside;',
        }
        macros = {'stderr.rs': 'from_stderr', 'sys.rs': 'from_sys'}
        macro_line = {rel: (SRC / rel).read_text(encoding='utf-8').count('\n') + 1 for rel in macros}

        def edit(src: Path) -> None:
            for n, rel in enumerate(files):
                (src / rel).write_text(sneaky.format(f'sneaky_{n}'), encoding='utf-8')
            for rel, name in macros.items():
                with (src / rel).open('a', encoding='utf-8') as file:
                    file.write(f'macro_rules! {name} {{ () => {{ {sneaky.format(name).strip()} }} }} pub(crate) use {name};\n')
            with (src / 'lib.rs').open('a', encoding='utf-8') as file:
                file.write('\n'.join([*files.values(), 'stderr::from_stderr!();', 'sys::from_sys!();']) + '\n')

        where = [*(f'{rel}:1' for rel in files), *(f'{rel}:{line}' for rel, line in macro_line.items())]
        self.assertEqual(set(self.check(edit)), {self.loose(at, name) for at in where for name in TWO})

    def test_sys_read_from_another_file_is_red(self) -> None:
        def edit(src: Path) -> None:
            (src / 'sys.rs').rename(src / 'moved.inc')
            text = (src / 'lib.rs').read_text(encoding='utf-8')
            (src / 'lib.rs').write_text(text.replace(ALLOW_SYS, '#[path = "moved.inc"]\n' + ALLOW_SYS), encoding='utf-8')

        self.assertEqual({e.split(':')[0] for e in self.check(edit)}, {'moved.inc'})

    def test_source_the_compiler_cannot_read_is_red(self) -> None:
        line = (SRC / 'lib.rs').read_text(encoding='utf-8').count('\n') + 1

        def edit(src: Path) -> None:
            with (src / 'lib.rs').open('a', encoding='utf-8') as file:
                file.write('include!(concat!(env!("OUT_DIR"), "/generated.rs"));\n')

        errors = self.check(edit)
        for name in TWO:
            self.assertTrue([e for e in errors if e.startswith(f'lib.rs:{line}：{name}組態有一段原始碼編譯器沒看到')], errors)

    def test_a_file_the_compiler_never_reads_is_red(self) -> None:
        names = {'orphan.rs', 'mcp/sys.rs'}
        errors = self.check(lambda src: [(src / rel).write_text('', encoding='utf-8') for rel in names])
        self.assertEqual({e.split('：')[0] for e in errors}, names)

    def test_the_copy_has_no_toolchain_file(self) -> None:
        name = 'rust-toolchain.toml'
        self.assertTrue([folder for folder in SRC.parents if (folder / name).exists()])
        with TemporaryDirectory() as tmp:
            src = copy_source(Path(tmp).resolve())
            self.assertEqual([folder for folder in src.parents if (folder / name).exists()], [])

    def test_a_rustc_that_does_not_run_is_an_error(self) -> None:
        with TemporaryDirectory() as tmp:
            fake = Path(tmp) / 'rustc'
            fake.write_text('#!/bin/sh\necho "error: no toolchain" >&2\nexit 1\n', encoding='utf-8')
            fake.chmod(0o755)
            with mock.patch.dict(os.environ, {'PATH': f'{tmp}:{os.environ["PATH"]}'}), self.assertRaises(RuntimeError):
                self.check()

    def test_only_in_too_narrow_is_red(self) -> None:
        with mock.patch.dict(ONLY_IN, {'host/test_plugin.rs': ('測試',)}):
            errors = self.check(configs=('test-hooks',))
        self.assertEqual(errors, ['host/test_plugin.rs：test-hooks組態編得到，`ONLY_IN` 卻寫編不到'])


if __name__ == '__main__':
    unittest.main()
