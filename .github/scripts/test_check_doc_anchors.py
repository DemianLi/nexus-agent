"""check_doc_anchors.py 的單元測試：真的文件要綠，壞樣本每次重跑都要紅。"""

from __future__ import annotations

import tempfile
import unittest
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from time import process_time
from unittest.mock import patch

from check_doc_anchors import DESIGN, DOC, MERGED, ROOT, defines, main, marked_lines, violations
from testsupport import write

# 手寫的：加、刪標記時跟著改。標記寫成認不出的樣子，數目就對不上。
MERGED_LINES = 34
DESIGN_LINES = 14

RS = '''
// struct OnlyInComment {}
/* 外 /* struct OnlyInComment {} */ struct OnlyInComment {} */
const TEXT: &str = "struct InString {} \\" struct InString {}";
const RAW: &str = r#"struct InString {} " struct InString {}"#;
const QUOTE: char = '"';
pub struct Limits {
    // comment_only: u8,
    pub apply: Duration,
    #[serde(default)]
    pub(crate) tree: Duration,
}
pub struct Unit;
pub struct Generic<'a> { inner: &'a str }
pub(crate) enum State { Pending, Active(u8), Inline { depth: u8 } }
pub trait Event: Any { const NAME: &'static str; type Out; fn record(&self) -> String; }
pub const MAX: usize = 1;
type Alias<T> = Vec<T>;
mod fiber;
impl Limits {
    pub const fn build(p: *const Pointee) -> Limits { Limits { later: 1 } }
}
'''

TS = '''
import type Imported from './x.js';
import { type Named, other } from './x.js';
// interface OnlyInComment {}
const text = 'interface InString {}';
const quote = /["'`]/;
const tpl = `interface InString {} ${((): string => { const inHole = `}`; return inHole; })()} interface InString {}`;
export interface RowScope {
  readonly plugin: string;
  /** hidden: 只在註解裡 */
  readonly signal: AbortSignal;
  optional?: number;
  nested: { deep: string };
  run(): void;
}
export const FIBER_STATE = { PENDING: 0 } as const;
export type Name<T> = T;
export async function apply(): Promise<void> { return used; }
export class Leaf { static readonly era = 1; }
'''


class RealDocument(unittest.TestCase):
    source = (ROOT / DOC).read_text(encoding='utf-8')

    def test_every_marker_has_an_anchor_that_holds(self) -> None:
        self.assertEqual(violations(self.source, ROOT), [])

    def test_marker_counts_match_the_hand_written_ones(self) -> None:
        found = marked_lines(self.source)
        self.assertEqual(len(found[MERGED]), MERGED_LINES, found[MERGED])
        self.assertEqual(len(found[DESIGN]), DESIGN_LINES, found[DESIGN])

    def test_renaming_the_anchored_symbol_is_caught(self) -> None:
        path = 'harness/native/sandbox-spawner/host/src/kernel/service.rs'
        source = (ROOT / path).read_text(encoding='utf-8')
        self.assertTrue(defines(path, source, 'ServiceKey'))
        self.assertFalse(defines(path, source.replace('ServiceKey', 'ContractKey'), 'ServiceKey'))


class Markers(unittest.TestCase):
    def check(self, kind: str, line: str, expected: bool) -> None:
        with self.subTest(line=line):
            self.assertEqual(marked_lines(line)[kind], [1] if expected else [])

    def test_merged(self) -> None:
        for line in ('## 1. 推進（已合併）', '（已合併；列 A1）', '（已合併，#3402）', '（A10、C19；已合併，程式在 x）', '（A13；元件與內核重載已合併，程式在 x）'):
            self.check(MERGED, line, True)
        for line in ('描述已合併的內核', '「已合併」指現在的行為', '（各條標明已合併或尚未）', '（已合併或設計）', '(已合併)', '（元件，內核已合併）', '（甲）乙；已合併）', '（甲；乙）已合併，', '（甲；乙，已合併）'):
            self.check(MERGED, line, False)

    def test_design(self) -> None:
        for line in ('**設計（A1）**：', '- **設計（C1–C3，K9）**', '索引還沒做', '**還沒做**：'):
            self.check(DESIGN, line, True)
        for line in ('以及設計（[x](y)）要它長成的樣子', '（設計：emit 不等回覆）', '**設計**'):
            self.check(DESIGN, line, False)

    def test_words_inside_a_comment_are_not_markers(self) -> None:
        self.check(DESIGN, '一段 <!-- 錨點 設計 無符號 還沒做 -->', False)
        self.check(MERGED, '一段 <!-- （已合併） -->', False)


class Anchors(unittest.TestCase):
    def errors(self, doc: str) -> list[str]:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root, {'a.rs': RS, 'b.ts': TS, 'c.py': 'class x: pass\n'})
            return violations(doc, root)

    def test_good(self) -> None:
        for doc in (
            '## 標題（已合併）\n<!-- 錨點 已合併 a.rs#Limits -->\n',
            '- 項目（已合併）\n  <!-- 錨點 已合併 a.rs#Limits.tree -->\n  <!-- 錨點 已合併 b.ts#RowScope.signal -->\n',
            '| 甲（已合併） <!-- 錨點 已合併 a.rs#MAX --> | 還沒做 <!-- 錨點 設計 還在 a.rs#Alias --> |\n',
            '**設計（A1）**\n<!-- 錨點 設計 還沒有 a.rs#Future -->\n',
            '**設計（A1）**\n<!-- 錨點 設計 還沒有 a.rs#Limits.future -->\n',
            '還沒做\n<!-- 錨點 設計 無符號 沒有名字可查 -->\n',
            '（已合併）\n<!--錨點 已合併 a.rs#Limits-->\n',
            '（已合併）\n<!--  錨點 已合併 a.rs#Limits  -->\n',
            '沒有標記的一段\n<!-- 普通的註解 -->\n',
        ):
            with self.subTest(doc=doc):
                self.assertEqual(self.errors(doc), [])

    def test_bad(self) -> None:
        cases = {
            '已合併沒有錨點': '（已合併）\n',
            '設計沒有錨點': '還沒做\n',
            '兩種標記只有一種錨點': '（已合併）還沒做\n<!-- 錨點 已合併 a.rs#Limits -->\n',
            '隔了空行就不是下一行': '（已合併）\n\n<!-- 錨點 已合併 a.rs#Limits -->\n',
            '下一行不只有註解': '（已合併）\n另一段 <!-- 錨點 已合併 a.rs#Limits -->\n',
            '表格的錨點寫到下一行': '| （已合併） |\n<!-- 錨點 已合併 a.rs#Limits -->\n',
            '縮排的表格也一樣': '  | （已合併） |\n  <!-- 錨點 已合併 a.rs#Limits -->\n',
            '已合併的檔案不存在': '（已合併）\n<!-- 錨點 已合併 gone.rs#Limits -->\n',
            '還在的檔案不存在': '還沒做\n<!-- 錨點 設計 還在 gone.rs#Limits -->\n',
            '還沒有的檔案不存在': '還沒做\n<!-- 錨點 設計 還沒有 gone.rs#Future -->\n',
            '符號只在註解裡': '（已合併）\n<!-- 錨點 已合併 a.rs#OnlyInComment -->\n',
            '還沒有的已經有了': '還沒做\n<!-- 錨點 設計 還沒有 a.rs#Limits -->\n',
            '還在的不見了': '還沒做\n<!-- 錨點 設計 還在 a.rs#Removed -->\n',
            '無符號沒寫理由': '還沒做\n<!-- 錨點 設計 無符號 -->\n',
            '設計沒寫狀態': '還沒做\n<!-- 錨點 設計 a.rs#Limits -->\n',
            '不認得的狀態': '還沒做\n<!-- 錨點 設計 已經 a.rs#Limits -->\n',
            '已合併的標記寫了設計的錨點': '（已合併）\n<!-- 錨點 設計 還在 a.rs#Limits -->\n',
            '設計的標記寫了已合併的錨點': '還沒做\n<!-- 錨點 已合併 a.rs#Limits -->\n',
            '多一個種類不同的錨點': '（已合併）\n<!-- 錨點 已合併 a.rs#Limits -->\n<!-- 錨點 設計 還在 a.rs#Limits -->\n',
            '第二個錨點壞了': '（已合併）\n<!-- 錨點 已合併 a.rs#Limits -->\n<!-- 錨點 已合併 a.rs#Removed -->\n',
            '沒有標記卻有錨點': '一段話\n<!-- 錨點 已合併 a.rs#Limits -->\n',
            '不認得的種類': '（已合併）\n<!-- 錨點 已合併 a.rs#Limits -->\n<!-- 錨點 完成 a.rs#Limits -->\n',
            '錨點後面不是空白': '（已合併）\n<!-- 錨點 已合併 a.rs#Limits -->\n<!-- 錨點：已合併 a.rs#Limits -->\n',
            '錨點後面不是空白，再空一格': '（已合併）\n<!-- 錨點： 已合併 a.rs#Limits -->\n',
            '錨點後面沒有空白': '（已合併）\n<!-- 錨點已合併 a.rs#Limits -->\n',
            '井號後面是空的': '（已合併）\n<!-- 錨點 已合併 a.rs# -->\n',
            '沒寫符號': '（已合併）\n<!-- 錨點 已合併 a.rs -->\n',
            '查不了的語言': '（已合併）\n<!-- 錨點 已合併 c.py#x -->\n',
        }
        for name, doc in cases.items():
            with self.subTest(name):
                self.assertNotEqual(self.errors(doc), [])


class Definitions(unittest.TestCase):
    def check(self, path: str, source: str, present: tuple[str, ...], absent: tuple[str, ...]) -> None:
        for symbol in present:
            with self.subTest(symbol=symbol):
                self.assertTrue(defines(path, source, symbol))
        for symbol in absent:
            with self.subTest(symbol=symbol):
                self.assertFalse(defines(path, source, symbol))

    def test_rust(self) -> None:
        self.check(
            'a.rs', RS,
            ('Limits', 'Unit', 'Generic', 'State', 'Event', 'MAX', 'Alias', 'fiber', 'build', 'Generic.inner',
             'Limits.apply', 'Limits.tree', 'State.Pending', 'State.Active', 'State.Inline', 'Event.NAME', 'Event.Out', 'Event.record'),
            ('OnlyInComment', 'InString', 'Pointee', 'Duration', 'Limit',
             'Limits.comment_only', 'Limits.later', 'Limits.Duration', 'State.depth', 'Unit.inner', 'Unit.MAX', 'Gone.tree'),
        )

    def test_typescript(self) -> None:
        self.check(
            'b.ts', TS,
            ('RowScope', 'FIBER_STATE', 'Name', 'apply', 'Leaf', 'text', 'inHole', 'RowScope.signal', 'RowScope.optional',
             'RowScope.nested', 'RowScope.run', 'FIBER_STATE.PENDING', 'Leaf.era'),
            ('Imported', 'Named', 'OnlyInComment', 'InString', 'used', 'RowScope.hidden', 'RowScope.deep', 'RowScope.AbortSignal'),
        )

    def test_every_rust_comment_and_string_form_is_skipped(self) -> None:
        for source in (
            '// struct Gone;\n',
            '/* struct Gone; */',
            '/* 外 /* 內 */ struct Gone; */',
            'const A: &str = "struct Gone;";',
            'const A: &str = "\n struct Gone;\n";',
            'const A: &str = r#"" struct Gone;"#;',
            'const A: &str = r##""# struct Gone;"##;',
            'const A: &str = r#"\n" struct Gone;\n"#;',
            'const A: &[u8] = br#"" struct Gone;"#;',
            'const A: &CStr = cr#"" struct Gone;"#;',
        ):
            self.check('a.rs', source + '\nstruct Real;', ('Real',), ('Gone',))

    def test_rust_noise_ends_where_it_should(self) -> None:
        for noise in ('"\\""', '"\\\\"', 'r"\\"', 'r"a"', 'r#"""#', "'\"'", "'\\\"'", "'\\''", "'\\\\'", "b'\"'", "'\\u{22}'", '/* " */'):
            source = f'const Q: X = {noise}; struct Real; const R: X = {noise}; const S: &str = "";'
            self.check('a.rs', source, ('Real', 'S'), ())
        self.check('a.rs', "fn f<'a>(x: &'a str) {} struct Real;", ('Real', 'f'), ())

    def test_every_typescript_comment_and_string_form_is_skipped(self) -> None:
        for source in (
            '// class Gone {}\n',
            '/* class Gone {} */',
            '/*\n class Gone {}\n*/',
            'const a = "class Gone {}";',
            "const a = 'class Gone {}';",
            'const a = `class Gone {}`;',
            'const a = `\n class Gone {}\n`;',
            'const a = `${{ b: 1 }.b} class Gone {}`;',
            'const a = `${{ b: 1 }.b + "`"} class Gone {}`;',
            'const a = `${`${b}`} class Gone {}`;',
            'const a = `${f({ b: `${c}` }, "`")} class Gone {}`;',
            'const a = `$ class Gone {}`;',
            'const a = /class Gone {}/;',
            'const a = /[/] class Gone {}/;',
        ):
            self.check('b.ts', source + '\nclass Real {}', ('Real',), ('Gone',))

    def test_typescript_noise_ends_where_it_should(self) -> None:
        for noise in (
            '"\\""', '"\\\\"', "'\\''", "'\\\\'", "'\"'", '"\'"', '`"`', '`\\``', '`\\\n`', '`\\\\`', '`\\${`', '`${b}"`', '`${"`"}"`',
            '/"/', '/\\//', '/[/"]/', '/[\\]/"]/', '/* " */ 1', '/**/ 1',
        ):
            source = f'const q = {noise}; class Real {{}} const r = {noise}; const s = "";'
            self.check('b.ts', source, ('Real', 's'), ())

    def test_an_unpaired_quote_or_slash_only_costs_one_line(self) -> None:
        # `return` 後面的正規表示式會被當成除號，裡面的引號就落單。
        for quote in ('"', "'"):
            self.check('b.ts', f'return /{quote}/;\nclass Real {{}}\nconst b = {quote}{quote};', ('Real', 'b'), ())
        self.check('b.ts', 'const a = b\n  / c;\nclass Real {} const d = e / 2;', ('Real',), ())
        self.check('b.ts', 'const a = b\n  / c[\n0]; class Real {} const d = e / 2;', ('Real',), ())

    def test_backslashes_without_a_closing_mark_do_not_blow_up(self) -> None:
        tail = '\\d' * 25
        started = process_time()
        self.check('a.rs', f'struct Real; "{tail}', ('Real',), ())
        for opening in ('/', '/[', "return /'", 'return /"'):
            self.check('b.ts', f'class Real {{}}\n{opening}{tail}\nclass After {{}}', ('Real', 'After'), ())
        with self.assertRaises(AssertionError):
            defines('b.ts', f'`{tail}', 'Real')
        # 回溯失控時，每一個都要好幾秒。
        self.assertLess(process_time() - started, 1)

    def test_division_does_not_open_a_regular_expression(self) -> None:
        for value in ('b', 'f(b)', 'b[0]'):
            for slash in ('/', ' / '):
                self.check('b.ts', f'const a = {value}{slash}2; class Real {{}} const c = {value}{slash}2;', ('Real',), ())

    def test_every_rust_definition_form(self) -> None:
        for source in ('fn One() {}', 'struct One;', 'enum One {}', 'trait One {}', 'mod one_; mod One;', 'const One: u8 = 1;',
                       'type One = u8;', 'type One<T> = T;', 'type One: Copy;', 'type One;'):
            self.check('a.rs', source, ('One',), ('On',))

    def test_every_typescript_definition_form(self) -> None:
        for source in ('function One() {}', 'function* One() {}', 'class One {}', 'interface One {}', 'const One = 1;', 'const One: T = 1;',
                       'type One = T;', 'type One<T> = T;'):
            self.check('b.ts', source, ('One',), ('On',))
        for source in ("import type One = require('x');", 'import type One from "x";', 'import { type One } from "x";', 'functionOne();'):
            self.check('b.ts', source, (), ('One',))

    def test_type_arguments_are_not_members(self) -> None:
        self.check(
            'a.rs', 'struct Limits { apply: HashMap<K, Gone, V>, f: Box<dyn Fn(u8) -> X, Lost, X>, after: u8 }',
            ('Limits.apply', 'Limits.f', 'Limits.after'), ('Limits.Gone', 'Limits.Lost'),
        )
        self.check(
            'b.ts', 'interface Row { a: Map<string, Gone, X>; f: P<() => void, Lost, X>; after: number } const T = { a: b < c, after: 1 };',
            ('Row.a', 'Row.f', 'Row.after', 'T.after'), ('Row.Gone', 'Row.Lost'),
        )

    def test_every_member_form(self) -> None:
        for member in ('one: u8', '#[a] one: u8', '#[a] #[b(c)] one: u8', '#[a]\n    one: u8', 'pub one: u8', 'pub(crate) one: u8', 'one', 'one, two', 'one(u8)', 'one { a: u8 }',
                       'one = 1', 'const one: u8;', 'type one;', 'fn one();', 'fn one<T>();', 'two, one', 'fn two() {} fn one() {}', '\n    one,\n', 'two,\n    one\n'):
            self.check('a.rs', f'enum Row {{ {member} }}', ('Row.one',), ('Row.on', 'Row.ne'))
        self.check('a.rs', 'enum Row {two, one}', ('Row.one', 'Row.two'), ())
        for member in ('one: T', 'one?: T', 'one!: T', 'one;', 'one = 1;', 'one() {}', 'one?(): T', 'one\n  two', 'two: T\n  one: T', 'one<T>() {}', 'one?<T>(): T', 'readonly one: T', 'static one = 1',
                       'async one() {}', 'private one = 1', 'public one = 1', 'protected one = 1', 'private static one = 1', 'two: T; one: T'):
            self.check('b.ts', f'class Row {{ {member} }}', ('Row.one',), ('Row.on', 'Row.ne'))

    def test_body_edges(self) -> None:
        self.check('a.rs', 'struct Limits { apply: u8 }\nstruct Unit;\npub const tree: u8 = 1;', ('Limits.apply',), ('Limits.tree',))
        self.check('a.rs', 'struct Row { a: Map_<K, Gone, V>, after: u8 }', ('Row.after',), ('Row.Gone',))
        self.check('a.rs', 'enum Row { A = f::<K, Gone, V>(), After }', ('Row.After',), ('Row.Gone',))
        self.check('b.ts', 'const Row = { a: [b > c, Gone, 1], after: 1 };', ('Row.after',), ('Row.Gone',))
        self.check('b.ts', 'const Row = { a: (b<c), after: 1 };', ('Row.after',), ())
        self.check('b.ts', 'const Row = { a: f(b<c, d<e), after: 1 };', ('Row.after',), ())
        self.check('b.ts', 'const Row = { a: b > c, after: 1 };', ('Row.after',), ())
        self.check('b.ts', 'const Row = 1', ('Row',), ('Row.after',))
        self.check('a.rs', 'mod a { struct Row { two: u8 } } struct Row { one: u8 }', ('Row.one', 'Row.two'), ())
        self.check('a.rs', 'trait T { type Out; } struct Row { one: u8 }', ('T.Out', 'Row.one'), ('Out.one',))


class Main(unittest.TestCase):
    def run_main(self, doc: str) -> tuple[int, str]:
        with tempfile.TemporaryDirectory() as tmp:
            write(Path(tmp), {DOC: doc, 'a.rs': RS})
            with patch('check_doc_anchors.ROOT', Path(tmp)), redirect_stdout(StringIO()) as out:
                return main(), out.getvalue()

    def test_exit_code_and_output(self) -> None:
        code, out = self.run_main('（已合併）\n<!-- 錨點 已合併 a.rs#Limits -->\n')
        self.assertEqual(code, 0)
        self.assertIn('已合併 1 行、設計 0 行', out)
        code, out = self.run_main('（已合併）\n')
        self.assertEqual(code, 1)
        self.assertIn(f'::error::{DOC}', out)


if __name__ == '__main__':
    unittest.main()
