"""check_doc_facts.py 的單元測試：真的文件要綠，壞樣本每次重跑都要紅。"""

from __future__ import annotations

import re
import tempfile
import unittest
from contextlib import redirect_stdout
from fractions import Fraction
from io import StringIO
from pathlib import Path
from time import process_time
from unittest.mock import patch

from check_doc_facts import DOCS, MARK, ROOT, Checker, Mismatch, Repo, Value, main
from project_paths import tracked
from testsupport import commit, git, write

RS = '''
use std::time::Duration;
use crate::frames::{self, MAX_FRAME, deep::{Unused, DEEP}};
use crate::other::HIDDEN as RENAMED;
use crate::missing::ABSENT;
use LONELY;

pub const PLAIN: usize = 4096;
pub const TYPED: u64 = 4_096u64;
pub const PRODUCT: usize = 2 * 1024 * 1024;
pub const SHIFTED: usize = 1 << 20;
pub const GROUPED: usize = (1 << 20) - 24 + 4 / 2;
pub const LATER: usize = 2 * PRODUCT;
pub const IMPORTED: usize = 4 * MAX_FRAME;
pub const NESTED: usize = DEEP;
pub const QUALIFIED: usize = crate::frames::MAX_FRAME;
pub const VIA_MODULE: usize = frames::MAX_FRAME;
pub const WAIT: Duration = Duration::from_millis(1_500);
pub const LONG: Duration = Duration::from_secs(5 * 60);
pub const PATHED: std::time::Duration =
    std::time::Duration::from_micros(
        2_000,
    );
pub const TWICE: Duration = Duration::from_secs(PLAIN_SECS) * 2;
pub const PLAIN_SECS: u64 = 15;
pub const SUM: Duration = WAIT + WAIT;
pub const DOUBLED: Duration = 2 * WAIT;
pub const HALF: Duration = Duration::from_millis(1) / 2;
pub const BY_PATH: usize = crate::other::HIDDEN;
pub const PER_MIB: u64 = 209;
pub const STALL_MS: u64 = 250;

pub const CAST: u64 = PLAIN as u64;
pub const CALLED: usize = size_of::<u64>();
pub const OUTSIDE: u64 = u64::MAX;
pub const ALIASED: usize = RENAMED;
pub const LOST: usize = ABSENT;
pub const BARE: usize = LONELY;
pub const ELSEWHERE: usize = gone::PLAIN;
pub const ZERO: usize = 4 / 0;
pub const NESTED_WAIT: Duration = Duration::from_millis(WAIT);
pub const WEEK: Duration = Duration::from_weeks(1);
pub const STRANGE: Duration = Instant::from_secs(1);
pub const FLOATING: f64 = 0.9;
pub const UNEVEN: usize = 10 / 4;
pub const MIXED: Duration = WAIT + 5;
pub const TIMED_TWICE: Duration = WAIT * WAIT;
pub const LOOP: usize = LOOP;
pub const PING: usize = PONG;
pub const PONG: usize = PING;
pub const HUGE: u64 = 1 << 99999999999;
pub const TEXT: &str = "4096";
pub const ARRAY: [u8; 2] = [1, 2];
pub const OF_SELF: usize = self::PLAIN;
pub const SAME: usize = 7;
pub const TWICE_SAME: usize = 2 * SAME;
mod one { const SAME: usize = 7; const TWO: usize = 1; }
mod two { const TWO: usize = 2; }
impl Port { const SIZE: usize = 6; pub const OF_TYPE: usize = Self::SIZE; }
// const ONLY_IN_COMMENT: usize = 4096;

pub struct Kernel { pub tree: usize }
impl Kernel { pub fn run(&self) {} }
pub struct Wide<T>(T);
impl<T> Trait for Wide<T>
where
    T: Copy,
{
    fn narrow(&self) {}
}
'''
FRAMES = 'pub const MAX_FRAME: usize = 256 * 1024;\n'
TS = '''
import { SHARED, type Other } from './shared.js';
import { LIB } from 'library';
export const TICK_MS = 2_000;
export const LARGEST_MS = 2 ** 31 - 1;
export const TOP_BIT = 1 << 30;
export const SIGN_BIT = 1 << 31;
export const SLICE = 64 * 1024;
export const BORROWED = SHARED * 2;
export const FOREIGN = LIB;
export const DOTTED = Lib.SHARED;
export const TABLE = { a: 1 } as const;
export class Port {}
'''
FILES = {
    'src/a.rs': RS,
    'src/frames.rs': FRAMES,
    'src/extra/frames.rs': 'pub const UNRELATED: usize = 1;\n',
    'src/other.rs': 'pub const MAX_FRAME: usize = 1;\npub const HIDDEN: usize = 9;\n',
    'src/frames/deep.rs': 'pub const DEEP: usize = 3;\n',
    'web/b.ts': TS,
    'web/shared.ts': 'export const SHARED = 512;\n',
    'one/dup.rs': 'pub struct Dup;\n',
    'two/dup.rs': 'pub struct Dup;\n',
    'docs/near.rs': 'pub const NEAR: usize = 8;\n',
    'web/x.mts': 'export const MTS = 1;\n',
    'web/x.cts': 'export const CTS = 1;\n',
    'web/x.tsx': '',
    'web/@x/a+b-c.ts': '',
    'web/a.test.ts': 'export const A = 1;\n',
    'web/a+b.ts': 'export const A = 1;\n',
    'web/@x/a.ts': 'export const A = 1;\n',
    'docs/note.py': 'X = 1\n',
    'docs/code.txt': 'const X = 1;\n',
}
DOC = 'docs/x.md'


class WithRepo(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Repo(Path(tmp.name), write(Path(tmp.name), FILES))

    def errors(self, doc: str) -> list[str]:
        return Checker(self.repo, DOC).run(doc)

    def green(self, *docs: str) -> None:
        for doc in docs:
            with self.subTest(doc=doc):
                self.assertEqual(self.errors(doc), [])

    def red(self, *docs: str) -> None:
        for doc in docs:
            with self.subTest(doc=doc):
                self.assertEqual(len(self.errors(doc)), 1, self.errors(doc))


class RealDocs(unittest.TestCase):
    def setUp(self) -> None:
        self.repo = Repo(ROOT, tracked(ROOT))

    def errors(self, doc: str, source: str | None = None) -> list[str]:
        return Checker(self.repo, doc).run(source or self.repo.text(doc))

    def test_green_and_fast(self) -> None:
        started = process_time()
        for doc in DOCS:
            with self.subTest(doc):
                self.assertEqual(self.errors(doc), [])
        self.assertLess(process_time() - started, 60)

    def test_every_mark_is_needed(self) -> None:
        for doc in DOCS:
            source = self.repo.text(doc)
            bare = MARK.sub('', source)
            self.assertNotEqual(bare, source)
            # 程式碼區塊的標記各佔一行，缺了只報一次；其餘每一行有標記的都要紅。
            lines = {n for n, line in enumerate(source.splitlines(), 1) if MARK.search(line) and MARK.sub('', line).strip()}
            red = {int(number) for error in self.errors(doc, bare) for number in re.findall(r'^第 (\d+) 行', error)}
            self.assertLessEqual(lines, red)

    def test_a_changed_constant_is_red_everywhere_it_is_quoted(self) -> None:
        path = 'harness/native/sandbox-spawner/src/supervisor/args.rs'
        old = 'BACKOFF_FLOOR: Duration = Duration::from_millis(100)'
        source = self.repo.text(path)
        self.assertIn(old, source)
        self.repo._texts[path] = source.replace(old, old.replace('100', '200'))
        errors = self.errors(DOCS[1])
        self.assertEqual(len(errors), self.repo.text(DOCS[1]).count('args.rs#BACKOFF_FLOOR'))
        for error in errors:
            self.assertRegex(error, r'^第 \d+ 行.*文件寫 100 毫秒，BACKOFF_FLOOR 是 200 毫秒')


class Evaluate(WithRepo):
    def value(self, path: str, name: str) -> Value:
        return self.repo.constant(DOC, path, name)

    def test_known_forms(self) -> None:
        for name, amount in {
            'PLAIN': 4096, 'TYPED': 4096, 'PRODUCT': 2097152, 'SHIFTED': 1048576, 'GROUPED': 1048554, 'LATER': 4194304,
            'IMPORTED': 1048576, 'NESTED': 3, 'QUALIFIED': 262144, 'VIA_MODULE': 262144, 'BY_PATH': 9, 'OF_SELF': 4096,
        }.items():
            with self.subTest(name):
                self.assertEqual(self.value('src/a.rs', name), Value(Fraction(amount)))
        for name, milliseconds in {'WAIT': 1500, 'LONG': 300_000, 'PATHED': 2, 'TWICE': 30_000, 'SUM': 3000, 'DOUBLED': 3000, 'HALF': Fraction(1, 2)}.items():
            with self.subTest(name):
                self.assertEqual(self.value('src/a.rs', name), Value(Fraction(milliseconds), time=True))
        for name, amount in {'TOP_BIT': 1 << 30, 'TICK_MS': 2000, 'LARGEST_MS': 2147483647, 'SLICE': 65536, 'BORROWED': 1024}.items():
            with self.subTest(name):
                self.assertEqual(self.value('web/b.ts', name), Value(Fraction(amount)))

    def test_every_duration_constructor(self) -> None:
        for unit, milliseconds in {
            'from_nanos(1_000_000)': 1, 'from_micros(1000)': 1, 'from_millis(1)': 1, 'from_secs(1)': 1000, 'from_mins(1)': 60_000, 'from_hours(1)': 3_600_000,
        }.items():
            self.repo._texts['src/a.rs'] = f'const A: Duration = Duration::{unit};'
            with self.subTest(unit):
                self.assertEqual(self.value('src/a.rs', 'A'), Value(Fraction(milliseconds), time=True))

    def test_what_cannot_be_computed_is_red(self) -> None:
        started = process_time()
        for path, names in {
            'src/a.rs': ('CAST', 'CALLED', 'OUTSIDE', 'ALIASED', 'LOST', 'BARE', 'ELSEWHERE', 'ZERO', 'NESTED_WAIT', 'WEEK', 'STRANGE', 'FLOATING', 'UNEVEN', 'MIXED', 'TIMED_TWICE', 'LOOP', 'PING', 'HUGE', 'TEXT', 'ARRAY', 'SAME', 'TWICE_SAME', 'TWO', 'OF_TYPE'),
            'web/b.ts': ('FOREIGN', 'DOTTED', 'TABLE', 'SIGN_BIT'),
        }.items():
            for name in names:
                with self.subTest(name), self.assertRaisesRegex(Mismatch, '算不出來'):
                    self.value(path, name)
        self.assertLess(process_time() - started, 5)

    def test_a_name_defined_in_an_inner_block_is_not_guessed(self) -> None:
        inner = '#[cfg(test)]\nmod tests {\n    const MAX: usize = 8;\n}\n'
        frames = 'pub const MAX: usize = 256;\n'
        for source, other, expected in (
            ('use crate::frames::MAX;\n', frames, 1024),
            ('use crate::frames::MAX;\n' + inner, frames, None),
            ('use crate::frames::*;\n' + inner, frames, None),
            ('use crate::frames::MAX;\n', 'pub use crate::deep::MAX;\n' + inner, None),
            (frames, '', 1024),
            (frames + inner, '', None),
        ):
            repo = Repo(Path('/'), ['x/src/a.rs', 'x/src/frames.rs'])
            repo._texts = {'x/src/a.rs': source + 'pub const LIMIT: usize = 4 * MAX;\n', 'x/src/frames.rs': other}
            with self.subTest(source=source, other=other):
                if expected is None:
                    with self.assertRaisesRegex(Mismatch, '算不出來'):
                        repo.constant(DOC, 'x/src/a.rs', 'LIMIT')
                else:
                    self.assertEqual(repo.constant(DOC, 'x/src/a.rs', 'LIMIT'), Value(Fraction(expected)))

    def test_imports(self) -> None:
        cap = 'export const CAP = 7;\nexport const LIMIT = 9;\n'
        for line, name, expected in (
            ("import { LIMIT } from './c.js';", 'LIMIT', 9), ("import { CAP, LIMIT } from './c.js';", 'LIMIT', 9), ("import {\n  CAP,\n  LIMIT,\n} from './c.js';", 'CAP', 7),
            ("import { LIMIT } from './d.js';", 'LIMIT', 5), ("import { CAP as LIMIT } from './c.js';", 'LIMIT', None), ("// import { LIMIT } from './c.js';", 'LIMIT', None),
        ):
            repo = Repo(Path('/'), ['w/a.ts', 'w/c.ts', 'w/d.tsx'])
            repo._texts = {'w/a.ts': f'{line}\nexport const OUT = {name};\n', 'w/c.ts': cap, 'w/d.tsx': 'export const LIMIT = 5;\n'}
            self.check(repo, 'w/a.ts', 'OUT', expected, line)

    def test_modules(self) -> None:
        texts = {'one/src/frames.rs': 'pub const MAX: usize = 1;\n', 'two/src/frames.rs': 'pub const MAX: usize = 2;\n', 'one/src/deep/mod.rs': 'pub const MAX: usize = 3;\n', 'two/src/only.rs': 'pub const MAX: usize = 4;\n',
                 'one/src/moved.rs': 'pub use crate::deep::MAX;\n', 'one/src/old/moved.rs': 'pub const MAX: usize = 8;\n', 'one/src/both.rs': 'pub const MAX: usize = 5;\n', 'one/src/both/mod.rs': 'pub const MAX: usize = 5;\n'}
        for use, expected in (
            ('use crate::frames::MAX;', 1), ('use frames::MAX;', None), ('use two::frames::MAX;', None), ('use crate::deep::MAX;', 3), ('use two::only::MAX;', None), ('use crate::only::MAX;', None), ('use one::deep::MAX;', None), ('use super::frames::MAX;', None), ('use tokio::frames::MAX;', None),
            ('use crate::frames;\nuse frames::MAX;', 1), ('use crate::deep as frames;\nuse frames::MAX;', None), ('use tokio::frames;\nuse frames::MAX;', None), ('use crate::frames;\nuse crate::deep::frames;\nuse frames::MAX;', None),
            ('mod inner { use crate::frames::MAX; }', None), ('use tokio as frames;\npub const USED: usize = 1;\nmod frames;\nuse frames::MAX;', None), ('use crate::{frames::{self, MAX}};', 1), ('use crate::moved::MAX;', None), ('use crate::both::MAX;', None), ('use crate::{\n    a::Other,\n    frames::{\n        MAX,\n    },\n};', 1),
            ('mod frames { pub const MAX: usize = 9; }\nuse frames::MAX;', None),
        ):
            repo = Repo(Path('/'), ['one/src/a.rs', *texts])
            repo._texts = {**texts, 'one/src/a.rs': f'{use}\npub const OUT: usize = MAX;\n'}
            self.check(repo, 'one/src/a.rs', 'OUT', expected, use)

    def test_a_child_module_is_found_next_to_its_parent(self) -> None:
        for file, child, expected in (
            ('x/src/lib.rs', 'x/src/frames.rs', 6), ('x/src/main.rs', 'x/src/frames.rs', 6), ('x/src/host/mod.rs', 'x/src/host/frames.rs', 6), ('x/src/host.rs', 'x/src/host/frames/mod.rs', 6),
            ('x/src/host.rs', 'x/src/frames.rs', None), ('x/src/bin/tool.rs', 'x/src/bin/tool/frames.rs', None), ('x/tests/a.rs', 'x/tests/a/frames.rs', None),
        ):
            repo = Repo(Path('/'), [file, child])
            repo._texts = {file: 'mod frames;\npub const OUT: usize = frames::MAX;\n', child: 'pub const MAX: usize = 6;\n'}
            self.check(repo, file, 'OUT', expected, f'{file} {child}')
        repo = Repo(Path('/'), ['x/src/a.rs', 'x/src/a/frames.rs'])
        repo._texts = {'x/src/a.rs': 'use tokio as frames;\npub const OUT: usize = frames::MAX;\n', 'x/src/a/frames.rs': 'pub const MAX: usize = 6;\n'}
        self.check(repo, 'x/src/a.rs', 'OUT', None, '改過名的模組')

    def check(self, repo: Repo, path: str, name: str, expected: int | None, why: str) -> None:
        with self.subTest(why):
            if expected is None:
                with self.assertRaisesRegex(Mismatch, '算不出來'):
                    repo.constant(DOC, path, name)
            else:
                self.assertEqual(repo.constant(DOC, path, name), Value(Fraction(expected)))

    def test_declarations_that_do_not_say_one_value(self) -> None:
        for path, source, why in (
            ('src/a.rs', '#[cfg(unix)]\nconst A: u8 = 1;\n#[cfg(windows)]\nconst A: u8 = 1;\n', '好幾個同名'),
            ('src/a.rs', '#[cfg(test)]\nconst A: u8 = 1;\n', 'cfg'),
            ('src/a.rs', '#[cfg(test)]\n#[allow(dead_code)]\npub(crate) const A: u8 = 1;\n', 'cfg'),
            ('src/a.rs', 'const A: u8 = 1;\npub static A: u8 = 2;\n', '好幾個同名'),
            ('src/a.rs', 'const A: u8 = 1;\npub use crate::limits::A;\n', '好幾個同名'),
            ('src/a.rs', 'fn f<const A: usize>() { let x = 5; }\n', '看不懂'),
            ('web/b.ts', 'declare const A: number;\nconst B = 5;\n', '看不懂'),
        ):
            self.repo._texts[path] = source
            with self.subTest(source), self.assertRaisesRegex(Mismatch, why):
                self.value(path, 'A')
        self.repo._texts['src/a.rs'] = '#[cfg(test)]\nuse x::Y;\nconst LONG_NAME: u8 =\n    5;\nconst TIGHT: u8=5;\n'
        for name in ('LONG_NAME', 'TIGHT'):
            self.assertEqual(self.value('src/a.rs', name), Value(Fraction(5)))

    def test_what_is_not_a_constant_is_red(self) -> None:
        for path, name in (('src/a.rs', 'Kernel'), ('src/a.rs', 'run'), ('src/a.rs', 'ONLY_IN_COMMENT'), ('src/a.rs', 'PLAI'), ('web/b.ts', 'Port')):
            with self.subTest(name), self.assertRaisesRegex(Mismatch, '沒有常數|內層'):
                self.value(path, name)


class Numbers(WithRepo):
    def compare(self, number: str, constant: str) -> list[str]:
        self.repo._texts['src/a.rs'] = f'pub const {constant};\n'
        return self.errors(f'{number}<!-- 常數 src/a.rs#{constant.partition(":")[0]} -->')

    def test_every_size_unit(self) -> None:
        for unit, size in {
            'B': 1, 'byte': 1, 'bytes': 1, '位元組': 1, 'kB': 1000, 'KB': 1000, 'MB': 1_000_000, 'GB': 1_000_000_000, 'TB': 1_000_000_000_000,
            'KiB': 1024, 'MiB': 1_048_576, 'GiB': 1_073_741_824, 'TiB': 1_099_511_627_776,
        }.items():
            with self.subTest(unit):
                self.assertEqual(self.compare(f'1 {unit}', f'A: u64 = {size}'), [])
                self.assertEqual(len(self.compare(f'1 {unit}', f'A: u64 = {size + 1}')), 1)
                self.red(f'1 {unit}')

    def test_every_time_unit(self) -> None:
        for units, nanos in {
            ('ns', 'nanosecond', 'nanoseconds', '奈秒'): 1, ('us', 'µs', 'μs', 'usec', 'microsecond', 'microseconds', '微秒'): 1000, ('ms', 'msec', 'msecs', 'millisecond', 'milliseconds', '毫秒'): 1_000_000, ('s', 'sec', 'secs', 'second', 'seconds', '秒'): 10**9,
            ('min', 'mins', 'minute', 'minutes', '分鐘'): 60 * 10**9, ('h', 'hr', 'hrs', 'hour', 'hours', '小時'): 3600 * 10**9, ('day', 'days', '天'): 86400 * 10**9, ('week', 'weeks', '週'): 604800 * 10**9,
        }.items():
            for unit in units:
                with self.subTest(unit):
                    self.assertEqual(self.compare(f'1 {unit}', f'A: Duration = Duration::from_nanos({nanos})'), [])
                    self.assertEqual(len(self.compare(f'1 {unit}', f'A: Duration = Duration::from_nanos({nanos + 1})')), 1)
                    self.red(f'1 {unit}')

    def test_every_constant_suffix(self) -> None:
        for suffix, shown in {
            'NS': '1 ns', 'US': '1 us', 'MS': '1 ms', 'MILLIS': '1 ms', 'SEC': '1 s', 'SECS': '1 s', 'SECONDS': '1 s', 'MINS': '60 s', 'MINUTE': '60 s', 'MINUTES': '60 s',
            'HOUR': '60 min', 'HOURS': '60 min', 'DAY': '24 h', 'DAYS': '24 h',
            'BYTES': '1 B', 'KB': '1024 B', 'KIB': '1024 B', 'MB': '1024 KiB', 'MIB': '1024 KiB', 'GB': '1024 MiB', 'GIB': '1024 MiB',
        }.items():
            with self.subTest(suffix):
                self.assertEqual(self.compare(shown, f'A_{suffix}: u64 = 1'), [])
                self.assertEqual(len(self.compare(shown, f'A_{suffix}: u64 = 2')), 1)
                self.red(f'--a-{suffix.lower()} 7')

    def test_a_constant_named_after_a_unit_is_a_plain_number(self) -> None:
        self.assertEqual(self.compare('1 GiB', 'GIB: u64 = 1 << 30'), [])
        self.assertEqual(len(self.compare('1073741824 GiB', 'GIB: u64 = 1 << 30')), 1)

    def test_a_rate_or_a_minimum_is_not_a_duration(self) -> None:
        self.assertEqual(len(self.compare('5 秒', 'BYTES_PER_SEC: u64 = 5')), 1)
        self.assertEqual(len(self.compare('5 分鐘', 'WAIT_MIN: u64 = 5')), 1)
        self.assertEqual(self.compare('1 KiB', 'FRAME_MIN: u64 = 1024'), [])

    def test_a_count_may_cite_a_constant_in_bytes(self) -> None:
        self.assertEqual(self.compare('前 64', 'ECHO_BYTES: usize = 64'), [])
        self.assertEqual(len(self.compare('前 65', 'ECHO_BYTES: usize = 64')), 1)

    def test_literals(self) -> None:
        self.assertEqual(self.compare('1,234,567 bytes', 'A: usize = 1_234_567'), [])
        self.assertEqual(self.compare('1_234_567 bytes', 'A: usize = 1_234_567'), [])
        for literal in ('7u8', '7i16', '7_u32', '7_i64', '7u128', '7_usize', '7isize', '0x7', '14 / 2', '7 << 0', '7 * 1'):
            with self.subTest(literal):
                self.assertEqual(self.compare('最多 7', f'A: usize = {literal}'), [])
        self.assertEqual(self.compare('最多 2^128', 'A: u128 = 1 << 128'), [])
        self.assertIn('算不出來', self.compare('最多 2^128', 'A: u128 = 1 << 129')[0])
        self.assertEqual(self.compare('2147483648 bytes', 'A: u64 = 1 << 31'), [])
        for path in ('Duration', 'time::Duration', 'std::time::Duration'):
            self.assertEqual(self.compare('1 s', f'A: Duration = {path}::from_secs(1)'), [])

    def test_where_a_number_starts_and_ends(self) -> None:
        self.red('1_000 ms', '30  個  位元組', '30-second', '30-ms', '30+ 秒', '30 多秒', '30 餘秒', '三 ms', '半 s', '三十 bytes', '3 萬 ms', '30 MS', '64 Kib', '30 Seconds', '`--idle-ms <毫秒>` 9999', '100 ms<!-- 量測 -->,30 秒', '1..30 秒', '[30](ab) 秒', '--a-ms的預設30', '--http2-idle-ms 50', '--wait-secs 1.5')
        self.green('v1.30 秒', 'a3 秒', 'A3 秒', 'a_3 秒', '3 secret', '30 s1', '30 sX', '30 s_x', '30 S', '--a-ms 30x', '--a-ms 30 個', '--a-ms-x 30', '--a-ms 30 次', '--a-ms 2 輪', '--a-ms（2 種', '--a-ms 到 2026 年', '64 b', '三 step', '三 sX', '三 s1', '第一天', '統一天數', '萬一秒數', '下一週期', '第二週', '--a-ms 30條', '--a-ms 30  倍', '--a-ms 30X', '--a-ms 30_a', '--a-ms 30.5.1', '(等 2 s)<!-- 常數 web/b.ts#TICK_MS -->')
        self.red('v2.4096<!-- 常數 src/a.rs#PLAIN -->', 'a4096<!-- 常數 src/a.rs#PLAIN -->')
        self.red(*(f'4096 {unit}<!-- 常數 src/a.rs#PLAIN -->' for unit in ('KBytes', 'K', 'frames', '萬筆', '千條', '億')), '1–4096 條<!-- 常數 src/a.rs#PLAIN -->', '1,5 bytes<!-- 常數 docs/near.rs#NEAR -->')
        self.green('4 Kib<!-- 常數 src/a.rs#PLAIN -->', '4 kib<!-- 常數 src/a.rs#PLAIN -->')
        self.green('`4096_`<!-- 常數 src/a.rs#PLAIN -->', '_一次讀 4096_<!-- 常數 src/a.rs#PLAIN -->', '_4096_ 條<!-- 常數 src/a.rs#PLAIN -->', '4_096 條<!-- 常數 src/a.rs#PLAIN -->', '4__096 條<!-- 常數 src/a.rs#PLAIN -->',
                   *(f'{left}4 KiB{right}<!-- 常數 src/a.rs#PLAIN -->' for left, right in (('_', '_'), ('~~', '~~'), ('「', '」'), ('[', ']'), ('（', '）'), ('(', ')'), ('**', '**'), ('`', '`'))),
                   '最多 4096 條<!-- 常數 src/a.rs#PLAIN --><!-- 常數 src/a.rs#TYPED -->')
        self.red('4096 個 5<!-- 常數 src/a.rs#PLAIN -->', '等 2 s<!-- 常數 web/b.ts# TICK_MS -->', '等 2 s<!-- 常數 web b.ts#TICK_MS -->', '等 2 s<!-- 常數 web/b.ts#x#TICK_MS -->')
        self.green('等 2 s  <!-- 常數 web/b.ts#TICK_MS -->  <!-- 量測 -->', '等 2^11-48 ms<!-- 常數 web/b.ts#TICK_MS -->', '等 2^11−48 ms<!-- 常數 web/b.ts#TICK_MS -->')
        for stop in '，。；、：<>|':
            self.red(f'4096 個{stop}甲<!-- 常數 src/a.rs#PLAIN -->')
        self.green('4096 個一二三四五六<!-- 常數 src/a.rs#PLAIN -->')
        self.red('4096 個一二三四五六七八<!-- 常數 src/a.rs#PLAIN -->')
        self.green('等 2 s<!--量測-->', '等 2 s<!--  常數   web/b.ts#TICK_MS  -->')

    def test_marked_up_numbers(self) -> None:
        for shown in ('`30` 秒', '**30** 秒', '*30* 秒', '`30`秒', '30（秒）', '30 (s)', '[30](x) 秒', '（30）秒', '30&nbsp;秒', '「30」秒', '`--idle-ms` 預設 9999', '`--idle-ms`（預設 9999）', '`--idle-ms` 的預設是 9999', '`--idle-ms` 預設值為 9999', '`--idle-ms` 預設 9999 ms',
            '_30 秒_', '__30 秒__', '_30_ 秒', '_30 s_', '__30 s__', '**30 秒**', '[30]() 秒', '`--idle-ms`: 9999', '`--idle-ms=`9999', '`--idle-ms` 要小於 4000', '`--idle-ms` 到 4000', '`--idle-ms`，預設 9999', '`--idle-ms`, 9999', '`--idle-ms <毫秒>`（預設 9999）', '等 (30) 秒', '等 [30] 秒', '~~30~~ 秒', '`--idle-ms` 預設：9999', '`--idle-ms`（9999）', '`--idle-ms` 是 9999', '`--idle-ms` 要超過 4000', '`--idle-ms` 要大於 4000'):
            self.red(f'最多 {shown}，再說')
        self.green('等 `1500` ms<!-- 常數 src/a.rs#WAIT -->', '等 **1500** ms<!-- 常數 src/a.rs#WAIT -->', '等 30（秒）<!-- 量測 -->', '`--idle-ms` 預設 1500<!-- 常數 src/a.rs#WAIT -->', '`x`（3）step')

    def test_a_list_or_range_needs_more_than_one_constant(self) -> None:
        for separator in ('–', '—', '~', '～', '-', '到', '至', '、', '／', '/', '或', ' 至 ', ' - ', ' to ', '..', '  至  '):
            self.red(f'等 1{separator}2 s<!-- 常數 web/b.ts#TICK_MS -->')
        self.red('等 `1`–`2` s<!-- 常數 web/b.ts#TICK_MS -->')
        self.red('```\n等 1–2 s\n```\n<!-- 常數 web/b.ts#TICK_MS -->')
        self.green('回 6，2 s<!-- 常數 web/b.ts#TICK_MS -->後再起', 'ABI 6 和 2 s<!-- 常數 web/b.ts#TICK_MS -->', '第 1 次 2 s<!-- 常數 web/b.ts#TICK_MS -->', '約 1、2 s<!-- 量測 -->')

    def test_every_chinese_number(self) -> None:
        for digit in '一二兩三四五六七八九十百千萬半':
            self.red(f'等{digit}秒')
        self.red('```\n等三秒\n```')
        for unit in ('毫秒', '微秒', '秒', '分鐘', '小時', '天', '週', '位元組', 'KiB', 'MiB', 'GiB', 'TiB', 'KB'):
            self.red(f'最多三 {unit}')

    def test_good(self) -> None:
        self.green(
            '等 1.5 秒<!-- 常數 src/a.rs#WAIT -->',
            '等1500ms<!-- 常數 src/a.rs#WAIT -->就停',
            '等 1,500 毫秒 <!-- 常數 src/a.rs#WAIT -->',
            '等 `1500 ms`<!-- 常數 src/a.rs#WAIT -->',
            '等 **1500 ms**<!-- 常數 src/a.rs#WAIT -->',
            '等 5 分鐘<!-- 常數 src/a.rs#LONG -->',
            '等 250 ms<!-- 常數 src/a.rs#STALL_MS -->',
            '等 15 s<!-- 常數 src/a.rs#PLAIN_SECS -->',
            '一框 4 KiB<!-- 常數 src/a.rs#PLAIN -->',
            '一框 4096 個位元組<!-- 常數 src/a.rs#PLAIN -->',
            '每條 209 MiB<!-- 常數 src/a.rs#PER_MIB -->',
            '最多 2^31−1 ms<!-- 常數 web/b.ts#LARGEST_MS -->',
            '等 2 s<!-- 常數 web/b.ts#TICK_MS --><!-- 無常數 另一側是字面值 -->',
            '| 1 MiB<!-- 常數 src/a.rs#SHIFTED --> | 2 MiB<!-- 常數 src/a.rs#PRODUCT --> |',
            '留 8 bytes<!-- 常數 near.rs#NEAR -->，留 8 bytes<!-- 常數 docs/near.rs#NEAR -->',
            '約 1–3 KiB<!-- 量測 -->',
            '約 3 KiB<!-- 量測 node v22 -->',
            '寫滿 64 KiB<!-- 無常數 Linux 管線的容量，30 秒 -->',
        )

    def test_numbers_without_a_unit_are_optional_but_checked(self) -> None:
        self.green(
            '最多 4096 條', '[t23] 表、s20、x64、v5s', '關掉是 `--idle-ms 0`',
            '最多 4096 條<!-- 常數 src/a.rs#PLAIN -->', '最多 4096<!-- 常數 src/a.rs#PLAIN -->', '最多 2^12 條<!-- 常數 src/a.rs#PLAIN -->', '一次 3 個呼叫<!-- 常數 src/a.rs#NESTED -->',
        )
        self.red(
            '最多 4095 條<!-- 常數 src/a.rs#PLAIN -->', '最多 250 次<!-- 常數 src/a.rs#STALL_MS -->', '最多 1500<!-- 常數 src/a.rs#WAIT -->',
            '沒有數字<!-- 常數 src/a.rs#PLAIN -->', '4096 條，離得遠<!-- 常數 src/a.rs#PLAIN -->', '沒有數字<!-- 量測 -->',
        )

    def test_unmarked_is_red(self) -> None:
        for shown in (
            '30 秒', '30秒', '30 s', '30 ms', '30 毫秒', '30 µs', '5 分鐘', '2 小時', '3 天', '1 min', '2 hours',
            '1 MiB', '64KiB', '2 GiB', '8 kB', '108 bytes', '64 位元組', '64 個位元組', '0.2 秒', '1,000 ms', '2^31−1 ms', '`5 s`',
        ):
            self.red(f'最多{shown}', f'最多 {shown}，再說', f'| {shown} |', f'{shown}<!-- 普通的註解 -->')
        self.red('最多三十秒', '等半秒', '--idle-ms 7200000', '`--idle-ms=7200000`', '`--rss-limit-mb 512`')
        self.assertEqual(len(self.errors('1 秒到 30 秒')), 2)

    def test_marks_that_do_not_hold(self) -> None:
        self.red(
            '等 2 秒<!-- 常數 src/a.rs#WAIT -->',
            '等 1.5 秒<!-- 常數 src/a.rs#WAITS -->',
            '等 1.5 秒<!-- 常數 src/gone.rs#WAIT -->',
            '等 1.5 秒<!-- 常數 src/a.rs -->',
            '等 1.5 秒<!-- 常數：src/a.rs#WAIT -->',
            '等 1.5 秒<!-- 常數 -->',
            '等 1.5 秒<!-- 常數 note.py#X -->',
            '留 1 B<!-- 常數 code.txt#X -->',
            '等 4096 ms<!-- 常數 src/a.rs#PLAIN -->',
            '一框 1500 bytes<!-- 常數 src/a.rs#WAIT -->',
            '一框 250 bytes<!-- 常數 src/a.rs#STALL_MS -->',
            '一框 4 KB<!-- 常數 src/a.rs#PLAIN -->',
            '等 9 秒<!-- 無常數 -->',
            '等 9 秒<!-- 無常數：理由 -->',
            '等 9 秒<!-- 估計 隨便 -->',
            '等 2 s<!-- 常數 web/b.ts#TICK_MS --><!-- 常數 src/a.rs#WAIT -->',
            '1 B<!-- 常數 dup.rs#Dup -->',
        )

    def test_a_mark_that_is_not_next_to_its_number(self) -> None:
        self.assertEqual(len(self.errors('等 9 秒，隔了字<!-- 量測 -->')), 2)

    def test_the_message_names_the_line_and_both_values(self) -> None:
        [error] = self.errors('開頭\n等 2 秒<!-- 常數 src/a.rs#WAIT -->')
        for part in ('第 2 行', '文件寫 2 秒', 'WAIT 是 1.5 秒'):
            self.assertIn(part, error)
        for doc, part in {
            '等 2 秒<!-- 常數 src/a.rs#WAIT -->': '「2 秒」的標記',
            '最多 9 條<!-- 常數 src/a.rs#LATER -->': '「9」的標記',
            '最多 8 條<!-- 常數 src/a.rs#LATER -->': 'LATER 是 4194304',
            '等 4096 ms<!-- 常數 src/a.rs#PLAIN -->': '看不出時間單位',
            '等 2^200 ms<!-- 常數 src/a.rs#WAIT -->': '次方太大',
        }.items():
            with self.subTest(doc):
                self.assertIn(part, self.errors(doc)[0])
        [error] = self.errors('\n\n等 2 秒')
        self.assertIn('第 3 行：「2 秒」沒有標出處', error)

    def test_code_blocks(self) -> None:
        block = '```text\nx [--stall-ms 250] [--idle-ms 0]\n  # 等 2 s\n```\n'
        stall, tick = '<!-- 常數 src/a.rs#STALL_MS -->', '<!-- 常數 web/b.ts#TICK_MS -->'
        self.green(f'{block}{stall}\n{tick}\n', f'{block}{stall}{tick}', '```\nx\n```\n', '````\n```\n````\n', '```\n```x\n```\n', '```\nx\n```\n最多 4096 條<!-- 常數 src/a.rs#PLAIN -->')
        self.red(block, f'{block}{stall}', f'{block}{stall}\n{tick}\n{tick}', '```\n沒有收尾')
        self.assertEqual(len(self.errors(f'{block}{tick}\n{stall}')), 2)
        self.assertTrue(self.errors(f'{block}{stall}\n{stall}')[0].startswith('第 6 行'))
        self.green('~~~\n等 2 s\n~~~\n<!-- 量測 -->', '~~~~\nx\n~~~\n~~~~\n', '    ```\n    x\n    ```\n', '~~~\nx\n~~~\n', '  ```\n  留 4096 B\n  ```\n  <!-- 常數 src/a.rs#PLAIN -->', '  ```\n  x\n  ```  \n', f'{block}  {stall}  \n{tick}')
        self.red('~~~\n等 2 s\n~~~', f'{block}<!-- 常數 src/a.rs#WAIT -->')
        self.assertEqual(len(self.errors(f'{block}\n{stall}{tick}')), 3)


class References(WithRepo):
    def test_line_numbers(self) -> None:
        for shown in (
            'src/a.rs:12', '`src/a.rs:12-14`', 'a.rs:12', 'a.rs:12,14', 'a.rs:12–14', '../src/a.rs:12', '[x](../src/a.rs#L12)', 'web/b.ts#L1-L3', '<!-- src/a.rs:12 -->', '`a.rs：17`', '`a.rs`：17', '`a.rs`:543', '`a.rs`:`12`',
            '**a.rs**:12', '"a.rs":12', "'a.rs':12", '<code>a.rs</code>:12', '見src/a.rs:12', 'ci.yml:3', 'docs/x.md:9', 'Cargo.lock:3', 'deploy/Dockerfile:4', 'a.py:1', 'references/../src/a.rs:12', 'SRC/A.rs:12',
            'src/a.rs:12 處的迴圈', 'src/a.rs:12 則排進待做', 'src/a.rs:12–14 條件', 'a.rs: 12', 'a.rs：17 是入口', 'a.rs：17 的', 'a.rs：17 那段', 'a.rs：17 在', 'a.rs::12', 'a.rs?plain=1#L12', '[x](../src/a.rs?plain=1&x=2#L12)', 'src/a1.rs:12', 'src/a_.rs:12',
        ):
            with self.subTest(shown):
                [error] = self.errors(f'\n看 {shown}，這裡')
                self.assertIn('第 2 行', error)
                self.assertIn('用行號指到自己的程式', error)
        self.assertIn('「a.rs:12,14-L16」', self.errors('a.rs:12,14-L16')[0])
        self.green(
            '`references/cordis/packages/core/src/fiber.ts:90-97`', '見references/x/a.rs:12', '`references/x/a.rs`:12', 'Ctx（`references/x/a.rs:12`）', '[x](../references/rutis/src/a.rs#L12)', 'references/deploy/Dockerfile:3',
            '`src/a.rs`', '12:30', 'localhost:8080', '第 3 節', 'a.rstrip:12', 'a.rs2:12', *(f'`src/a.rs`：30 {counter}' for counter in '個種條支層年'), '`src/a.rs`: 3 個', *(f'references/{path}:12' for path in ('Foo/a.rs', 'v2/a.rs', 'my_x/a.rs', '@x/a.rs', 'a+b/a.rs')), 'a.rs：3個',
        )

    def test_line_numbers_in_words(self) -> None:
        words = ('第 12 行', '第12行', '第  12  行', '第 12 到 14 行', '第 12 到第 14 行', '第 12、14 行', '第十二行', *(f'第 1{dash}3 行' for dash in '–—~～到至、-與和及跟或/,，'), 'LINE 12', 'line: 12', 'line #12', '行號 12', '行號12', '行號：12', '行號: 12', '行號是 12', '行號為 12',
                 'L12', 'L543', 'line 12', 'Line 12', 'lines 3-4', 'Lines 3', 'line12', '行號  12', '行號 : 12', '行號:  12', 'line  12', 'line 345')
        for word in words:
            self.red(f'`a.rs` 的 `run`（{word}）', f'看{word}', f'{word}的 `a.rs`', f'| `a.rs` | {word} |', f'`a.rs`——{word}，再說')
            self.green(f'`references/x/a.rs`（{word}）', f'{word}，見 [`a.rs`](../../references/x/a.rs)')
            self.red(f'`references/x/a.rs` 與 `a.rs` 的{word}')
        self.green('`references/x/a.rs` 第 12 行<!-- 對應 src/a.rs -->')
        for other in ('a.rst', 'a.rsX', 'a.rs2', 'a.rs_x', 'a.rs/x'):
            self.green(f'`references/x/a.rs`（第 12 行），{other}')
        for between in ('大約在', '從', ' - ', '；', '：', '，', '<br>', ' <!-- x --> ', ' <!-- references/x/a.rs --> ', '（見', '中', '裡約', '"', '起，到'):
            self.red(f'`a.rs`{between}第 12 行', f'第 12 行{between}`a.rs`')
        for shown in ('第 12 行（見 `a.rs`）', '第 12 行「a.rs」', '第 12 行 [a.rs](x)', '<code>a.rs</code> 第 12 行', '"a.rs" 第 12 行', '[第 14 行](../src/a.rs)', '第`12`行', '第 **12** 行', '第（12）行', '第「12」行', '第 [12](x) 行', '`Kernel::run`（第 12 行）', '`a.rs` 第 12 行程式碼', '`a.rs` 第 12 行為什麼'):
            self.red(shown)
        for digit in '一二兩三四五六七八九十百千萬':
            self.red(f'`a.rs` 第{digit}行')
        self.assertIn('「第 12 到第 14 行」', self.errors('`a.rs` 第 12 到第 14 行')[0])

    def test_line_numbers_without_a_file_name(self) -> None:
        for shown in (
            '`src/a.rs` 的 `Kernel`（`:467`）', '`settle`（`:1292-1294`）', '（:467）', '(:467)', '`:467`', '見`:467`，再說', '見:467', '見:467 的迴圈', '見:467 是入口', '見:467 那段', '見:467 在', '`:76`–`:78`', ':467 起', '`:467` 起', ':12–14', ':12 - 14', ':12-:14', '、:467、', '「:467」',
            '":467"', '看 :467。', '| `settle` | `:412-423` |', '**:467**', '[:467](x)', '`:12:5`', '聽 `:8080`',
        ):
            self.red(shown)
            self.green(f'`references/x/a.rs:3`，{shown}'.replace('src/a.rs', 'references/x/b.rs'))
        self.assertIn('「:1292-1294」', self.errors('`:1292-1294`')[0])
        self.assertEqual(len(self.errors('`src/a.rs:467`、`:512`')), 2)
        self.red('```\n看 :467\n```', '`src/a.rs#run`、`:512`')
        self.green(
            '12:30', '12:30:45', '時間 12:30–13:45', '比例 3:4', '16:9', 'localhost:3000', '`localhost:3000`', '127.0.0.1:80', '127.0.0.1:80:80', 'http://h:80/x', '8080 埠', 'a:12', 'a_b:12', 'X:12', 'A_B:12', ':3X', ':3.5', '鍵: 12', ':3x', ':3_a', '::1',
            '注意:3 個', '注意:3個', '`{"a":12}`', '`{"A":12}`', '`{"a1":12}`', "{'a':12}", '```yaml\nport: 3000\na:\n  - 12\nports: ["3000:3000"]\n```', '```json\n{"port":3000}\n```', '```\nx -p 80:80 --at 12:30\n```',
        )

    def test_counts_of_lines_are_not_line_numbers(self) -> None:
        self.green(
            '稽核寫在 `<run-dir>/audit.jsonl`，一行一筆', '`a.rs` 約 300 行', '`a.rs` 裡 3 行註解', '`a.rs` 在兩行之間', '`a.rs`（12 行）', '`a.rs` 第 3 條，一行一筆', '`a.rs` 第二種 3 行情', '`a.rs` 第 3 執行緒',
            '`a.rs` 的第 1 行程', '第一行動', '第一行政', '第一行業', 'XL12', 'L1b', 'a_L12', 'deadline 5', 'line 3rd', 'line 3X', 'line 3_a', 'L1_a', 'L1B', '3L12', 'L12b', 'line 12b', 'outline', '行號不寫', '`a.rs` 逐行讀',
        )

    def test_every_file_extension(self) -> None:
        for extension in 'rs ts tsx mts cts js jsx mjs cjs py sh toml yml yaml json jsonl lock md css html service txt c h'.split():
            self.red(f'x.{extension}:12')

    def test_symbols(self) -> None:
        for symbol in ('run', 'Kernel', 'Kernel.tree', 'Kernel::run', 'PLAIN'):
            self.green(f'`src/a.rs#{symbol}`', f'`a.rs` 的 `{symbol}`', f'[`a.rs`](../src/a.rs) 的 `{symbol}`', f'[`{symbol}`](../src/a.rs)')
        for symbol in ('Run', 'Gone', 'Kernel.gone', 'Kernel::gone', 'Gone::run'):
            self.red(f'`src/a.rs#{symbol}`', f'`a.rs` 的 `{symbol}`', f'[`a.rs`](../src/a.rs) 的 `{symbol}`', f'[`{symbol}`](../src/a.rs)')
        self.red('`src/gone.rs#run`', '`src/a.rs` 的 `run`、`gone`', '`dup.rs#Dup`')
        self.red(
            '`web/b.ts#gone`', '`web/b.ts` 的 `gone`', '`src/a.rs` 的 `run`、`PLAIN`、`gone`', '`a.rs` 的 `gone()`', '[`gone()`](../src/a.rs)', '`a.rs` 的 `PLAIN` 與 `gone`', '`a.rs` 的 `PLAIN` 和 `gone()`',
            '`a.rs` 裡的 `gone`', '`a.rs` 的 **`gone`**', '`a.rs` 的函式 `gone`', '`src/a.rs#State::run`', '`src/a.rs#x::Kernel::gone`', '`src/a.rs#Port::run`', '`src/a.rs::GONE`', '`a.rs` 的 `PLAIN` 或 `gone`', '`a.rs` 的 `gone(3)`', '`web/x.mts#gone`', '`web/x.cts#gone`', '`web/x.mts` 的 `gone`', '`web/x.cts` 的 `gone`', '`web/x.tsx#gone`', '`web/x.tsx` 的 `gone`',
            '`web/@x/a+b-c.ts` 的 `gone`', '`web/@x/a+b-c.ts#gone`', '`a.rs` 中的 `gone`', '`a.rs`  的  `gone`', '`a.rs` 的 `run` 及 `gone`', '`a.rs` 的 `run`  、  `gone`', '`a.rs` 的 `run`、**`gone`**', '[`a.rs`]() 的 `gone`',
            '`src/a.rs#Kernel::Kernel`',
        )
        for extension in ('py', 'sh', 'js', 'jsx', 'mjs', 'cjs'):
            with self.subTest(extension):
                self.assertIn('查不了符號', self.errors(f'`x.{extension}#gone`')[0])
        for stop in '，。；、：（）|':
            self.green(f'`a.rs` 的用途{stop}`gone`')
        self.green('`a.rs` 的用途<!-- x -->`gone`', '`a.rs` 的 `--x` `gone`', '`src/a.rs#Wide::narrow`')
        self.green('`src/a.rs::run`', '`a.rs` 的 `run(3)`', *(f'`web/{name}#A`' for name in ('a.test.ts', 'a+b.ts', '@x/a.ts')))
        self.green('`a.rs` 的 `run()`', '`a.rs` 的 `run()`、`PLAIN`', '[`run()`](../src/a.rs)', '`src/a.rs#kernel::Kernel::run`', '`note.py` 的 `gone`', '[`Gone`](../../references/cordis/x.ts)', '`a.rs` 的用途，見 `gone`', '[`c.tsx`](../src/a.rs)')
        self.green('`web/x.mts#MTS`', '`web/x.cts#CTS`', '1 B<!-- 常數 web/x.mts#MTS -->')
        self.green('`one/dup.rs#Dup`', '`web/b.ts#Port`', '[`a.rs`](../src/a.rs)', '`references/cordis/x.ts` 的 `Gone`', '`a.rs` 的 `--flag`')


class Main(unittest.TestCase):
    def test_a_file_that_is_gone_is_an_error_not_a_crash(self) -> None:
        errors = Checker(Repo(Path('/nowhere'), ['src/a.rs']), DOC).run('開頭\n`src/a.rs#run`')
        self.assertEqual(len(errors), 1)
        self.assertIn('檔不見了', errors[0])

    def run_main(self, text: str) -> tuple[int, str]:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            git(root, 'init', '-q')
            commit(root, {**FILES, **dict.fromkeys(DOCS, text)})
            with patch('check_doc_facts.ROOT', root), redirect_stdout(StringIO()) as out:
                return main(), out.getvalue()

    def test_exit_code_and_output(self) -> None:
        code, out = self.run_main('1 MiB<!-- 常數 src/a.rs#SHIFTED -->，`src/a.rs#run`\n')
        self.assertEqual(code, 0)
        self.assertNotIn('::error::', out)
        self.assertIn(f'{DOCS[0]}：常數 1 處、量測 0 處、無常數 0 處、符號 1 處', out)
        code, out = self.run_main('1 MiB\n')
        self.assertEqual(code, 1)
        for doc in DOCS:
            self.assertIn(f'::error::{doc}：第 1 行', out)


if __name__ == '__main__':
    unittest.main()
