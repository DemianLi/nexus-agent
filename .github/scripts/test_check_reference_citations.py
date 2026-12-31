from __future__ import annotations

import contextlib
import copy
import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

import check_reference_citations as mod
from testsupport import commit, git, write

CORDIS = 'a1b2c3d4' + '0' * 32
RUTIS = 'e5f6a7b8' + '1' * 32
TABLE = (
    '| nexus | Cordis | rutis | 理由 |\n| --- | --- | --- | --- |\n'
    '| `kernel/fiber.rs:1` | 同（`references/cordis/src/fiber.ts:3-9`） | 沒有 | `kernel/mod.rs:7` |\n'
)
INDEX = {
    'cordis': {'sha': CORDIS, 'paths': {'src/fiber.ts': 10, 'src': mod.FOLDER}},
    'rutis': {'sha': RUTIS, 'paths': {'crates/ctx.rs': 20}},
}
PROVENANCE = {
    'refs': {'cordis': CORDIS, 'rutis': RUTIS},
    'entries': [{'source': 'cordis', 'source_locations': [{'path': 'src/fiber.ts', 'lines': [1, 10]}]}],
}
DOC = '看 `references/cordis/src/`、`references/rutis/crates/ctx.rs:1、5-20`。\n'


def run(root: Path, *args: str) -> tuple[int, str]:
    with contextlib.redirect_stdout(io.StringIO()) as out:
        code = mod.main(list(args), root=root)
    return code, out.getvalue()


class CommittedDocsTest(unittest.TestCase):
    def test_every_citation_in_the_committed_docs_is_in_the_index(self) -> None:
        errors, count = mod.check(mod.ROOT)
        self.assertEqual(errors, [])
        self.assertGreater(count, 300)

    def test_index_holds_only_paths_and_numbers(self) -> None:
        index = json.loads((mod.ROOT / mod.INDEX).read_text(encoding='utf-8'))
        for project, entry in index.items():
            self.assertEqual(set(entry), {'sha', 'paths'})
            for path, size in entry['paths'].items():
                with self.subTest(project=project, path=path):
                    self.assertRegex(path, r'\A[\w@+./-]+\Z')
                    self.assertTrue(type(size) is int or size == '資料夾')


class RepoCase(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.put()

    def put(self, doc: str = DOC, table: str = TABLE, index: object = INDEX, provenance: object = PROVENANCE) -> None:
        write(self.root, {
            'docs/design/a.md': doc,
            mod.KERNEL: table,
            mod.INDEX: json.dumps(index),
            mod.PROVENANCE: json.dumps(provenance),
        })


class CheckTest(RepoCase):
    def assert_red(self, expected: str) -> None:
        code, out = run(self.root)
        self.assertEqual(code, 1, out)
        self.assertEqual(out.count('::error::'), 1, out)
        self.assertIn(expected, out)

    def test_accepted_docs(self) -> None:
        for case, extra in (
            ('沒有多的引用', ''),
            ('剛好最後一行', '`references/cordis/src/fiber.ts:10`'),
            ('半形逗號接的行號', '`references/cordis/src/fiber.ts:1-2, 4`'),
            ('每段都帶冒號', '`references/cordis/src/fiber.ts:1-2、:4-5`'),
            ('每段各自加反引號', '`references/cordis/src/fiber.ts:1`、`:4-5`、`:10`'),
            ('三段都在範圍內', '`references/cordis/src/fiber.ts:1、2、10`'),
            ('反引號外的數字不是行號', '`references/cordis/src/fiber.ts:3`，12 處；`references/cordis/src/fiber.ts` 只有 10 行'),
            ('括號裡的數字', 'references/cordis/src/fiber.ts:3（99）、references/cordis/src/fiber.ts:3 (99)、（references/cordis/src/fiber.ts:3），99 處、(references/cordis/src/fiber.ts:3), 99 處'),
            ('句號之後的數字', 'references/cordis/src/fiber.ts:3。99 處'),
            ('下一欄的數字', '| references/cordis/src/fiber.ts:3 | 99 | `references/cordis/src/fiber.ts` | :99 |'),
            ('粗體', '**references/cordis/src/fiber.ts**'),
            ('句尾的句點', 'See references/cordis/src/fiber.ts.'),
            ('頓號後面是下一處引用', 'references/cordis/src/fiber.ts:3、references/rutis/crates/ctx.rs:20'),
            ('短 SHA 對得上', '`references/cordis`，`a1b2c3d4`（`v4`）；`references/rutis/` 的 E5F6A7B'),
            ('完整 SHA', f'references/cordis@{CORDIS}'),
            ('同一行更後面的 SHA 不是它的', '`references/cordis` `a1b2c3d4`；nexus 是 `9c1f7018`'),
            ('中間隔了別的字', '`references/cordis` 對 nexus `9c1f7018`'),
            ('後面的英文字不是 SHA', '`references/cordis` feedback'),
            ('下一行的 SHA 不是它的', '`references/cordis`\n`9c1f7018`'),
            ('別的專案', '`references/other-project/a.ts:999`、`references/cordis-old` `9c1f7018`'),
        ):
            with self.subTest(case):
                self.put(doc=DOC + extra + '\n')
                self.assertEqual(run(self.root)[0], 0, run(self.root)[1])

    def test_rejected_docs(self) -> None:
        for case, extra, expected in (
            ('路徑不在索引', '`references/cordis/src/gone.ts:1`', 'src/gone.ts 不在索引裡'),
            ('點開頭的路徑不在索引', '`references/cordis/.github/ci.yml`', '.github/ci.yml 不在索引裡'),
            ('另一個專案的檔', '`references/rutis/src/fiber.ts:1`', '不在索引裡'),
            ('行號超過', '`references/cordis/src/fiber.ts:11`', '超過那個檔的 10 行'),
            ('範圍的終點超過', '`references/cordis/src/fiber.ts:9-11`', '超過那個檔的 10 行'),
            ('第二段超過', '`references/cordis/src/fiber.ts:1-2、4-11`', '4-11 超過'),
            ('半形逗號後的第二段超過', '`references/cordis/src/fiber.ts:1, 11`', '11-11 超過'),
            ('帶冒號的第二段超過', '`references/cordis/src/fiber.ts:1、:11`', '11-11 超過'),
            ('第三段超過', '`references/cordis/src/fiber.ts:1、2、99`', '99-99 超過'),
            ('各自加反引號的第二段超過', '`references/cordis/src/fiber.ts:1`、`:99`', '99-99 超過'),
            ('各自加反引號的第三段超過', '`references/cordis/src/fiber.ts:1`、`:2`、`:99`', '99-99 超過'),
            ('起點大於終點', '`references/cordis/src/fiber.ts:9-3`', '起點不大於終點'),
            ('第 0 行', '`references/cordis/src/fiber.ts:0-3`', '從 1 起'),
            ('資料夾帶行號', '`references/cordis/src:3`', '是資料夾'),
            ('短 SHA 不同', '`references/cordis` 的 `9c1f7018`', '寫的 SHA 是 9c1f7018'),
            ('7 碼的 SHA 不同', '`references/cordis` `9c1f701`', '寫的 SHA 是 9c1f701'),
            ('大寫的 SHA 不同', '`references/cordis` `9C1F7018`', '寫的 SHA 是 9C1F7018'),
            ('拿到另一個專案的 SHA', '`references/rutis`（`a1b2c3d4`）', '寫的 SHA 是 a1b2c3d4'),
            ('SHA 後面多一碼', f'references/cordis {CORDIS}0', '寫的 SHA 是'),
        ):
            with self.subTest(case):
                self.put(doc=DOC + extra + '\n')
                self.assert_red(expected)

    def test_path_that_looks_like_a_sha_is_a_path(self) -> None:
        index = copy.deepcopy(INDEX)
        index['cordis']['paths']['20270101.md'] = 5
        self.put(doc=DOC + '`references/cordis/20270101.md:5`\n', index=index)
        self.assertEqual(run(self.root)[0], 0, run(self.root)[1])

    def test_unread_line_numbers(self) -> None:
        for after in (
            ':3–99', ':3—99', ':3~99', ':3～99', ':3－99', ':3−99', ':3 - 99', ':3..99', ':3-L99', ':3、L99', ':3:99',
            ':3，99', ':3；99', ':3;99', ':3/99', ':3 99', ':3 至 99', ':3到99', ':3及99', ':3與99', ':3和99',
            ':L99', ': 99', '：99', '#L99', '#99',
            '`:99', '` :99', '`: 99', '`：99', '`#L99', '`#99', ':3` 與 `:99', ':3`；`:99', ':3`、`:L99', '**:99',
        ):
            with self.subTest(after):
                self.put(doc=DOC + f'`references/cordis/src/fiber.ts{after}`\n')
                self.assert_red('行號認不得')

    def test_unread_paths(self) -> None:
        for path in (
            'src@gone/a.ts:99', 'src+gone/a.ts:99', 'src/{fiber,gone}.ts:99', 'src/[id].ts:99', 'src/*.ts:99',
            '/src/gone.ts:9', './src/gone.ts:9', '../src/gone.ts:9', '{src,gone}/a.ts:99', '[id]/a.ts:99', '*/a.ts:99',
        ):
            with self.subTest(path):
                self.put(doc=DOC + f'`references/cordis/{path}`\n')
                self.assert_red('路徑認不得')

    def test_error_names_the_line(self) -> None:
        self.put(doc=DOC + '\n`references/cordis/src/gone.ts`\n')
        self.assert_red('docs/design/a.md:3：')

    def test_rejected_index(self) -> None:
        def changed(project: str, **paths: object) -> dict:
            index = copy.deepcopy(INDEX)
            index[project]['paths'].update(paths)
            return index

        stale = copy.deepcopy(INDEX)
        stale['rutis']['sha'] = '2' * 40
        for case, index, expected in (
            ('SHA 跟 refs 不同', stale, f'refs 是 {RUTIS}'),
            ('多餘的檔', changed('rutis', extra=3), 'rutis/extra 已經沒人引用'),
            ('行數不是數字', changed('cordis', src='10'), '要是行數'),
            ('行數是布林', changed('cordis', src=True), '要是行數'),
            ('少一個專案', {'cordis': INDEX['cordis']}, '要剛好有 cordis、rutis'),
            ('專案的形狀不對', {**INDEX, 'rutis': {'sha': RUTIS}}, '要剛好有 sha 與 paths'),
            ('專案不是物件', {**INDEX, 'rutis': 5}, '要剛好有 sha 與 paths'),
            ('paths 不是物件', {**INDEX, 'rutis': {'sha': RUTIS, 'paths': []}}, '要剛好有 sha 與 paths'),
            ('不是物件', [], '要是一個物件'),
        ):
            with self.subTest(case):
                self.put(index=index)
                self.assert_red(expected)

    def test_missing_index_is_red(self) -> None:
        (self.root / mod.INDEX).unlink()
        self.assert_red(f'讀不到 {mod.INDEX}')

    def test_rejected_provenance(self) -> None:
        def located(source: str = 'cordis', **place: object) -> dict:
            return {**PROVENANCE, 'entries': [{'source': source, 'source_locations': [place]}]}

        for case, provenance, expected in (
            ('位置不在索引', located(path='src/gone.ts', lines=[1, 2]), 'src/gone.ts 不在索引裡'),
            ('位置的行號超過', located(path='src/fiber.ts', lines=[1, 11]), '超過那個檔的 10 行'),
            ('不認得的來源', located('other', path='src/fiber.ts', lines=[1, 2]), '不認得的來源專案 other'),
            ('位置沒有行號', located(path='src/fiber.ts'), '形狀不對'),
            ('refs 不是完整 SHA', {**PROVENANCE, 'refs': {'cordis': CORDIS[:8], 'rutis': RUTIS}}, '40 位'),
            ('refs 的 SHA 不是字串', {**PROVENANCE, 'refs': {'cordis': 5, 'rutis': RUTIS}}, '40 位'),
            ('refs 不是物件', {**PROVENANCE, 'refs': 5}, 'refs 要剛好有'),
            ('refs 少一個專案', {**PROVENANCE, 'refs': {'cordis': CORDIS}}, 'refs 要剛好有'),
        ):
            with self.subTest(case):
                self.put(provenance=provenance)
                self.assert_red(expected)

    def test_no_citation_at_all_is_red(self) -> None:
        self.put(doc='沒有引用，只提到 `references/cordis`。\n', table='| Cordis | rutis |\n| --- | --- |\n| 有 | 沒有 |\n')
        self.assert_red('一處 references/ 引用都沒掃到')

    def test_shorthand_in_the_comparison_table(self) -> None:
        row = '| `kernel/fiber.rs:1` | {} | {} | `kernel/mod.rs:7` |\n'
        for case, cells, expected in (
            ('Cordis 欄', ('`fiber.ts:3-9`', '沒有'), 'fiber.ts:3'),
            ('rutis 欄', ('沒有', '`session/rpc.rs:3`'), 'session/rpc.rs:3'),
            ('完整寫法旁邊', ('`references/cordis/src/fiber.ts:3`、`fiber.ts:5`', '沒有'), 'fiber.ts:5'),
            ('跳脫的直線之後', ('甲 \\| 乙', '`ctx.rs:9`'), 'ctx.rs:9'),
        ):
            with self.subTest(case):
                self.put(table=TABLE + row.format(*cells))
                self.assert_red(f'{mod.KERNEL}:4：{expected} 沒寫是哪個專案')

    def test_shorthand_in_every_way_to_write_a_row(self) -> None:
        for case, row in (
            ('列首縮排', '   | x | 沒有 | `ctx.rs:9` | y |'),
            ('列首沒有直線', 'x | `ctx.rs:9` | 沒有 | y'),
        ):
            with self.subTest(case):
                self.put(table=TABLE + row + '\n')
                self.assert_red(f'{mod.KERNEL}:4：ctx.rs:9 沒寫是哪個專案')
        with self.subTest('整張表縮排，表頭也是'):
            self.put(table=''.join(f'  {line}\n' for line in (TABLE + '| x | 沒有 | `ctx.rs:9` | y |').splitlines()))
            self.assert_red(f'{mod.KERNEL}:4：ctx.rs:9 沒寫是哪個專案')

    def test_shorthand_outside_the_comparison_table_is_allowed(self) -> None:
        self.put(table=TABLE + '| `fiber.rs:3` |\n\n`fiber.rs:3`\n\n| 甲 | 乙 |\n| --- | --- |\n| 丙 | `fiber.rs:3` |\n')
        self.assertEqual(run(self.root)[0], 0)

    def test_missing_comparison_table_is_red(self) -> None:
        self.put(table='沒有表。\n')
        self.assert_red('找不到有 Cordis、rutis 兩欄的對照表')
        (self.root / mod.KERNEL).unlink()
        self.assert_red(f'讀不到 {mod.KERNEL}')


class WriteTest(RepoCase):
    def setUp(self) -> None:
        super().setUp()
        self.clones: dict[str, Path] = {}
        for project in mod.PROJECTS:
            self.clones[project] = self.root / 'clones' / project
            self.clones[project].mkdir(parents=True)
            git(self.clones[project], 'init', '-q')
        self.refs = {
            'cordis': commit(self.clones['cordis'], {'src/fiber.ts': 'x\n' * 9 + '沒有換行結尾'}),
            'rutis': commit(self.clones['rutis'], {'crates/ctx.rs': 'y\n' * 20}),
        }
        self.put(index={}, provenance={**PROVENANCE, 'refs': self.refs})
        self.expected = {
            'cordis': {'sha': self.refs['cordis'], 'paths': {'src': '資料夾', 'src/fiber.ts': 10}},
            'rutis': {'sha': self.refs['rutis'], 'paths': {'crates/ctx.rs': 20}},
        }

    def rewrite(self, **clones: Path) -> tuple[int, str]:
        pairs = {**self.clones, **clones}
        return run(self.root, '--write', *(a for k, v in pairs.items() for a in ('--clone', f'{k}={v}')))

    def index(self) -> dict:
        return json.loads((self.root / mod.INDEX).read_text(encoding='utf-8'))

    def test_index_is_read_from_the_pinned_commit_wherever_the_clone_is(self) -> None:
        code, out = self.rewrite()
        self.assertEqual(code, 0, out)
        self.assertEqual(self.index(), self.expected)
        before = (self.root / mod.INDEX).read_bytes()
        commit(self.clones['cordis'], {'src/fiber.ts': '改短了\n'})
        commit(self.clones['rutis'], {'crates/ctx.rs': None})
        self.assertEqual(self.rewrite()[0], 0)
        self.assertEqual((self.root / mod.INDEX).read_bytes(), before)

    def test_empty_file_has_no_lines(self) -> None:
        sha = commit(self.clones['rutis'], {'crates/empty.rs': ''})
        refs = {**self.refs, 'rutis': sha}
        self.put(doc=DOC + '`references/rutis/crates/empty.rs`\n', index={}, provenance={**PROVENANCE, 'refs': refs})
        self.assertEqual(self.rewrite()[0], 0)
        self.assertEqual(self.index()['rutis']['paths']['crates/empty.rs'], 0)

    def test_bad_line_number_is_red_after_writing(self) -> None:
        self.put(doc=DOC + '`references/cordis/src/fiber.ts:11`\n', index={}, provenance={**PROVENANCE, 'refs': self.refs})
        code, out = self.rewrite()
        self.assertEqual(code, 1)
        self.assertIn('超過那個檔的 10 行', out)

    def test_refused_writes_leave_the_index_alone(self) -> None:
        provenance = {**PROVENANCE, 'refs': self.refs}
        gone = {**provenance, 'refs': {**self.refs, 'rutis': '3' * 40}}
        other = {**provenance, 'entries': [{**PROVENANCE['entries'][0], 'source': 'other'}]}
        for case, doc, source, expected in (
            ('SHA 不在 clone 裡', DOC, gone, f'rutis 的 clone 裡沒有 commit {"3" * 40}'),
            ('那個版本沒有這個檔', DOC + '`references/cordis/src/gone.ts`\n', provenance, 'a.md:2：cordis'),
            ('不認得的來源', DOC, other, '不認得的來源專案 other'),
        ):
            with self.subTest(case):
                self.put(doc=doc, index={}, provenance=source)
                code, out = self.rewrite()
                self.assertEqual(code, 1)
                self.assertIn(expected, out)
                self.assertEqual(self.index(), {})

    def test_partial_clone_is_not_fetched(self) -> None:
        origin = self.clones['cordis']
        git(origin, 'config', 'uploadpack.allowFilter', 'true')
        partial = self.root / 'clones/partial'
        subprocess.run(
            ['git', 'clone', '-q', '--no-checkout', '--filter=blob:none', origin.as_uri(), str(partial)],
            check=True, capture_output=True,
        )
        code, out = self.rewrite(cordis=partial)
        self.assertEqual(code, 1)
        self.assertIn('缺它的物件', out)
        self.assertEqual(self.index(), {})

    def test_clone_arguments(self) -> None:
        both = ['--clone', f'cordis={self.clones["cordis"]}', '--clone', f'rutis={self.clones["rutis"]}']
        for case, args in (
            ('少一個', both[:2]),
            ('沒寫專案', ['--clone', str(self.clones['cordis']), *both[2:]]),
            ('沒寫路徑', ['--clone', 'cordis=', *both[2:]]),
            ('不認得的專案', [*both, '--clone', 'other=x']),
            ('重複', [*both, *both[:2]]),
        ):
            with self.subTest(case):
                code, out = run(self.root, '--write', *args)
                self.assertEqual(code, 1)
                self.assertIn('各一次', out)
        with self.assertRaises(SystemExit), contextlib.redirect_stderr(io.StringIO()):
            run(self.root, *both)


if __name__ == '__main__':
    unittest.main()
