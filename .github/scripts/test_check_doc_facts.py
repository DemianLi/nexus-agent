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
pub const SAME: usize = 7;
mod one { const SAME: usize = 7; const TWO: usize = 1; }
mod two { const TWO: usize = 2; }
// const ONLY_IN_COMMENT: usize = 4096;

pub struct Kernel { pub tree: usize }
impl Kernel { pub fn run(&self) {} }
'''
FRAMES = 'pub const MAX_FRAME: usize = 256 * 1024;\n'
TS = '''
import { SHARED, type Other } from './shared.js';
import { LIB } from 'library';
export const TICK_MS = 2_000;
export const LARGEST_MS = 2 ** 31 - 1;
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
            'IMPORTED': 1048576, 'NESTED': 3, 'QUALIFIED': 262144, 'VIA_MODULE': 262144, 'BY_PATH': 9, 'SAME': 7,
        }.items():
            with self.subTest(name):
                self.assertEqual(self.value('src/a.rs', name), Value(Fraction(amount)))
        for name, milliseconds in {'WAIT': 1500, 'LONG': 300_000, 'PATHED': 2, 'TWICE': 30_000, 'SUM': 3000, 'DOUBLED': 3000, 'HALF': Fraction(1, 2)}.items():
            with self.subTest(name):
                self.assertEqual(self.value('src/a.rs', name), Value(Fraction(milliseconds), time=True))
        for name, amount in {'TICK_MS': 2000, 'LARGEST_MS': 2147483647, 'SLICE': 65536, 'BORROWED': 1024}.items():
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
            'src/a.rs': ('CAST', 'CALLED', 'OUTSIDE', 'ALIASED', 'LOST', 'BARE', 'ELSEWHERE', 'ZERO', 'NESTED_WAIT', 'WEEK', 'STRANGE', 'FLOATING', 'UNEVEN', 'MIXED', 'TIMED_TWICE', 'LOOP', 'PING', 'HUGE', 'TEXT', 'ARRAY', 'TWO'),
            'web/b.ts': ('FOREIGN', 'DOTTED', 'TABLE'),
        }.items():
            for name in names:
                with self.subTest(name), self.assertRaisesRegex(Mismatch, '算不出來'):
                    self.value(path, name)
        self.assertLess(process_time() - started, 5)

    def test_what_is_not_a_constant_is_red(self) -> None:
        for path, name in (('src/a.rs', 'Kernel'), ('src/a.rs', 'run'), ('src/a.rs', 'ONLY_IN_COMMENT'), ('src/a.rs', 'PLAI'), ('web/b.ts', 'Port')):
            with self.subTest(name), self.assertRaisesRegex(Mismatch, '沒有常數'):
                self.value(path, name)


class Numbers(WithRepo):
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
            '等 1–2 s<!-- 常數 web/b.ts#TICK_MS -->',
            '等 1 到 2 s<!-- 常數 web/b.ts#TICK_MS -->',
            '等 9 秒<!-- 無常數 -->',
            '等 9 秒<!-- 無常數：理由 -->',
            '等 9 秒<!-- 估計 隨便 -->',
            '等 2 s<!-- 常數 web/b.ts#TICK_MS --><!-- 常數 src/a.rs#WAIT -->',
            '1 B<!-- 常數 dup.rs#Dup -->',
        )

    def test_a_mark_that_is_not_next_to_its_number(self) -> None:
        self.assertEqual(len(self.errors('等 9 秒，隔了字<!-- 量測 -->')), 2)

    def test_the_message_names_the_line_and_both_values(self) -> None:
        [error] = self.errors('第一行\n等 2 秒<!-- 常數 src/a.rs#WAIT -->')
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
        self.assertEqual(len(self.errors(f'{block}\n{stall}{tick}')), 3)


class References(WithRepo):
    def test_line_numbers(self) -> None:
        for shown in (
            'src/a.rs:12', '`src/a.rs:12-14`', 'a.rs:12', '../src/a.rs:12', '[x](../src/a.rs#L12)', 'web/b.ts#L1-L3', '`src/a.rs` 第 12 行', '`src/a.rs` 的第 12–14 行',
            '[`a.rs`](../src/a.rs) 第 12 行', '`src/a.rs` L12', '`src/a.rs` line 12', 'ci.yml:3', 'docs/x.md:9', 'Cargo.lock:3', 'deploy/Dockerfile:4', 'a.py:1', 'references/../src/a.rs:12', '<!-- src/a.rs:12 -->',
        ):
            with self.subTest(shown):
                [error] = self.errors(f'\n看 {shown}')
                self.assertIn('第 2 行', error)
                self.assertRegex(error, r'用行號指到自己的程式')
        self.green(
            '`references/cordis/packages/core/src/fiber.ts:90-97`', '[x](../references/rutis/src/a.rs#L12)', '`src/a.rs`', '`src/a.rs`：3 個', '12:30', 'localhost:8080', '第 3 節',
        )

    def test_symbols(self) -> None:
        for symbol in ('run', 'Kernel', 'Kernel.tree', 'Kernel::run', 'PLAIN'):
            self.green(f'`src/a.rs#{symbol}`', f'`a.rs` 的 `{symbol}`', f'[`a.rs`](../src/a.rs) 的 `{symbol}`', f'[`{symbol}`](../src/a.rs)')
        for symbol in ('Run', 'Gone', 'Kernel.gone', 'Kernel::gone', 'Gone::run'):
            self.red(f'`src/a.rs#{symbol}`', f'`a.rs` 的 `{symbol}`', f'[`a.rs`](../src/a.rs) 的 `{symbol}`', f'[`{symbol}`](../src/a.rs)')
        self.red('`src/gone.rs#run`', '`src/a.rs` 的 `run`、`gone`', '`dup.rs#Dup`')
        self.green('`one/dup.rs#Dup`', '`web/b.ts#Port`', '[`a.rs`](../src/a.rs)', '`references/cordis/x.ts` 的 `Gone`', '`a.rs` 的 `--flag`')


class Main(unittest.TestCase):
    def run_main(self, text: str) -> tuple[int, str]:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            git(root, 'init', '-q')
            commit(root, {**FILES, **dict.fromkeys(DOCS, text)})
            with patch('check_doc_facts.ROOT', root), redirect_stdout(StringIO()) as out:
                return main(), out.getvalue()

    def test_exit_code_and_output(self) -> None:
        code, out = self.run_main('1 MiB<!-- 常數 src/a.rs#SHIFTED -->\n')
        self.assertEqual(code, 0)
        self.assertNotIn('::error::', out)
        code, out = self.run_main('1 MiB\n')
        self.assertEqual(code, 1)
        for doc in DOCS:
            self.assertIn(f'::error::{doc}：第 1 行', out)


if __name__ == '__main__':
    unittest.main()
