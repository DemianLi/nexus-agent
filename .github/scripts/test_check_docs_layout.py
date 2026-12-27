"""check_docs_layout.py 的單元測試：每條規則、`known`、位置清單本身。在暫存的 git 儲存庫上跑整支。"""

from __future__ import annotations

import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from check_docs_layout import GENERATED, MAX_LINES, PLANNED, ROOT, main, unused_patterns
from docs_layout import DOC_KINDS, load, translate
from project_paths import tracked
from testsupport import write

PLACES = [
    ('README.md', '地圖'),
    ('docs/README.md', '地圖'),
    ('docs/操作/**/*.md', '操作步驟'),
    ('docs/查閱/*.md', '查閱'),
    ('docs/紀錄/**/*.md', '紀錄'),
    ('docs/layout.json', '設定檔'),
]


def layout(known: dict[str, list[str]] | None = None, places: list[tuple[str, str]] = PLACES) -> str:
    rows = [{'pattern': pattern, 'kind': kind, 'holds': '測試'} for pattern, kind in places]
    return json.dumps({'places': rows, 'known': known or {}}, ensure_ascii=False)


GOOD = {
    'README.md': '[操作](docs/操作/安裝%20步驟.md)、[查閱](<docs/查閱/欄位.md>)、[紀錄](docs/紀錄/)\n',
    'docs/操作/安裝 步驟.md': '# 安裝\n\n1. 執行。\n',
    'docs/查閱/欄位.md': '# 欄位\n\n值是 1。\n',
    'docs/紀錄/v1/舊 指南.md': '1. 改好了（#5）。\n',
}


class Repo(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.git('init', '-q')
        self.put({**GOOD, 'docs/layout.json': layout()})

    def git(self, *args: str) -> str:
        identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false']
        return subprocess.run(['git', *identity, *args], cwd=self.root, check=True, capture_output=True, text=True).stdout

    def put(self, files: dict[str, str]) -> None:
        write(self.root, files)
        self.git('add', '-A')

    def remove(self, path: str) -> None:
        self.git('rm', '-qf', path)

    def commit(self) -> str:
        self.git('commit', '-qm', 'x')
        return self.git('rev-parse', 'HEAD').strip()

    def check(self, *args: str) -> tuple[int, str]:
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = main(['--root', str(self.root), *args])
        return code, out.getvalue()

    def assert_green(self, *args: str) -> None:
        code, out = self.check(*args)
        self.assertEqual(code, 0, out)

    def assert_red(self, path: str, label: str, *args: str) -> None:
        code, out = self.check(*args)
        self.assertEqual(code, 1, out)
        errors = [line for line in out.splitlines() if line.startswith('::error::')]
        self.assertTrue(any(path in line and label in line for line in errors), out)


class Rules(Repo):
    def test_the_starting_tree_is_green_and_claims_only_places_and_format(self) -> None:
        code, out = self.check()
        self.assertEqual(code, 0, out)
        self.assertIn('不代表內容', out)

    def test_a_file_without_a_place(self) -> None:
        self.put({'雜 項/筆記.txt': ''})
        self.assert_red('雜 項/筆記.txt', '每個檔都有位置')
        self.remove('雜 項/筆記.txt')
        self.assert_green()

    def test_code_needs_no_place_except_under_docs(self) -> None:
        self.put({'src/a.ts': ''})
        self.assert_green()
        self.put({'docs/查閱/a.py': ''})
        self.assert_red('docs/查閱/a.py', '每個檔都有位置')
        self.remove('docs/查閱/a.py')
        self.assert_green()

    def test_an_unreachable_document(self) -> None:
        self.put({'docs/查閱/沒人 連.md': '# x\n'})
        self.assert_red('docs/查閱/沒人 連.md', '每份文件都走得到')
        self.put({'docs/查閱/欄位.md': '[另一份](沒人%20連.md#x)\n'})
        self.assert_green()

    def test_a_folder_link_stops_at_its_readme(self) -> None:
        self.put({'docs/紀錄/README.md': '# 紀錄\n'})
        self.assert_red('docs/紀錄/v1/舊 指南.md', '每份文件都走得到')
        self.put({'docs/紀錄/README.md': '[舊](v1/舊%20指南.md)\n'})
        self.assert_green()

    def test_a_folder_link_without_readme_reaches_only_records(self) -> None:
        self.put({'README.md': '[操作](docs/操作/)、[查閱](<docs/查閱/欄位.md>)、[紀錄](docs/紀錄)\n'})
        self.assert_red('docs/操作/安裝 步驟.md', '每份文件都走得到')

    def test_what_the_walk_does_not_follow(self) -> None:
        self.put({'docs/查閱/沒人.md': '# x\n'})
        for link in ('[a](/docs/查閱/沒人.md)', '[a](https://example.com/docs/查閱/沒人.md)', '[a](#docs/查閱/沒人.md)', ''):
            with self.subTest(link=link):
                self.put({'docs/查閱/欄位.md': f'{link}\n'})
                self.assert_red('docs/查閱/沒人.md', '每份文件都走得到')

    def test_cycles_and_links_to_code_end_the_walk(self) -> None:
        (self.root / 'src').mkdir()
        (self.root / 'src/a.ts').write_bytes(b'\xff\xfe')
        self.put({'docs/查閱/欄位.md': '[回去](../../README.md)、[碼](../../src/a.ts)\n'})
        self.assert_green()

    def test_an_anchor_only_link_does_not_reach_the_folder_it_is_in(self) -> None:
        self.put({'README.md': GOOD['README.md'].replace('(docs/紀錄/)', '(docs/紀錄/v1/舊%20指南.md)'),
                  'docs/紀錄/v1/舊 指南.md': '[本頁](#x)\n', 'docs/紀錄/v1/沒人.md': '# x\n'})
        self.assert_red('docs/紀錄/v1/沒人.md', '每份文件都走得到')

    def test_only_markdown_is_a_document(self) -> None:
        self.put({'docs/紀錄/型別.schema.json': '{}',
                  'docs/layout.json': layout(places=[*PLACES, ('docs/紀錄/*.json', '紀錄')])})
        self.put({'README.md': GOOD['README.md'].replace('(docs/紀錄/)', '(docs/紀錄/v1/舊%20指南.md)')})
        self.assert_green()

    def test_without_a_root_readme_nothing_is_reachable(self) -> None:
        self.remove('README.md')
        self.assert_red('docs/查閱/欄位.md', '每份文件都走得到')

    def test_an_unplaced_document_waived_by_known(self) -> None:
        self.put({'雜項.md': '#12\n', 'docs/layout.json': layout({'place': ['雜項.md']})})
        self.assert_green()

    def test_markdown_that_is_not_a_document_is_only_placed(self) -> None:
        self.put({'提示/a.md': '1. #12\n', 'docs/layout.json': layout(places=[*PLACES, ('提示/*.md', '程式會讀的文字')])})
        self.assert_green()

    def test_a_tracked_file_deleted_from_the_working_tree_is_skipped(self) -> None:
        self.put({'雜項.txt': ''})
        (self.root / '雜項.txt').unlink()
        self.assert_green()

    def test_a_tracked_symlink_is_red_wherever_it_points(self) -> None:
        cases = {'手冊': 'docs', 'docs/斷.md': '不存在', 'docs/查閱/別名.md': '欄位.md'}
        for path, target in cases.items():
            with self.subTest(path=path):
                os.symlink(target, self.root / path)
                self.put({'docs/layout.json': layout({'place': [path], 'reachable': [path]})})
                self.assert_red(path, '符號連結')
                self.remove(path)
                self.put({'docs/layout.json': layout()})
                self.assert_green()

    def test_which_kinds_are_documents(self) -> None:
        documents = ('地圖', '操作步驟', '查閱', '內部說明', '開發規則', '決策', '設計', '紀錄')
        others = ('程式會讀的文字', '設定檔', '夾具', '授權', '第三方')
        for kind in (*documents, *others):
            with self.subTest(kind=kind):
                self.put({'別處/沒人.md': '1. 做\n' if kind == '操作步驟' else '# x\n',
                          'docs/layout.json': layout(places=[*PLACES, ('別處/*.md', kind)])})
                if kind in documents:
                    self.assert_red('別處/沒人.md', '每份文件都走得到')
                else:
                    self.assert_green()

    def test_which_suffixes_are_code(self) -> None:
        for suffix in ('ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'rs', 'py', 'sh', 'css', 'html', 'vue'):
            with self.subTest(suffix=suffix):
                self.put({f'src/a.{suffix}': '', f'docs/查閱/a.{suffix}': ''})
                code, out = self.check()
                self.assertEqual(code, 1, out)
                self.assertIn(f'docs/查閱/a.{suffix}', out)
                self.assertNotIn(f'src/a.{suffix}', out)
                self.remove(f'docs/查閱/a.{suffix}')
                self.assert_green()

    def test_top_level(self) -> None:
        self.put({'docs/散.md': '# 散\n', 'README.md': GOOD['README.md'] + '[散](docs/散.md)\n',
                  'docs/layout.json': layout(places=[*PLACES, ('docs/*.md', '內部說明')])})
        self.assert_red('docs/散.md', '最上層只有地圖')
        self.remove('docs/散.md')
        self.put({'docs/layout.json': layout(), 'docs/README.md': '# 地圖\n'})
        self.put({'README.md': GOOD['README.md'] + '[地圖](docs/README.md)\n'})
        self.assert_green()

    def test_history(self) -> None:
        for line in (
            '照 #12 改的。', '見#12。', '- （#12、#13）', '[#12](x.md)', '[這裡](https://github.com/o/r/issues/12)',
            '<https://github.com/o/r/pull/12>', '> #12', '## 已知問題\n\n## 別節\n\n#12',
            '（見 https://docs.example.com）（#12）', '見 https://example.com。#12', '見 https://example.com，#12',
            '「https://example.com」#12', '見 https://example.com…#12', '[a](x.md)（#12）', '#12345', '#1', '!#12',
            '<http://github.com/o/r/issues/12>', '見 https://example.com #12', '#12改的',
        ):
            for path in ('docs/查閱/欄位.md', 'docs/操作/安裝 步驟.md'):
                with self.subTest(line=line, path=path):
                    self.put({path: f'1. 步驟\n\n{line}\n' if '操作' in path else f'{line}\n'})
                    self.assert_red(path, '不寫經過')
                    self.put({path: GOOD[path]})
                    self.assert_green()

    def test_what_is_not_history(self) -> None:
        for line in (
            '```\n#12\n```', '`#3=` 標記', '[節](#12-標題)', '[節](欄位.md#1)', '見 https://example.com/a#12。', '見 https://example.com/頁面#12',
            '[節](欄位.md "x #12")', '  [標籤]: 欄位.md#1', '``a #12``', '見 https://github.com/o/r/issues',
            '#123456', 'o/r#12abc', '#12_a', '#12A', '見 http://example.com/a#12。',
            '見 https://example.com 的 a/pull/3。',
            '## 已知問題\n\n### 已知問題\n\n### 別節\n\n#12', '##\n\n文字', '色碼 #000000、#0d0d0d、&#12;', '<!-- #12 -->', '## 已知問題\n\n#12\n\n### 細節\n\n#13', '# #標題',
        ):
            with self.subTest(line=line):
                self.put({'docs/查閱/欄位.md': f'{line}\n'})
                self.assert_green()

    def test_history_is_only_for_procedures_and_lookups(self) -> None:
        self.put({'docs/紀錄/v1/舊 指南.md': '#12 https://github.com/o/r/issues/12\n'})
        self.assert_green()

    def test_numbered_steps_in_a_lookup(self) -> None:
        for line in ('1. 做', '  2) 做', '> 1. 做', '12. 做', '100. 做'):
            with self.subTest(line=line):
                self.put({'docs/查閱/欄位.md': f'{line}\n'})
                self.assert_red('docs/查閱/欄位.md', '種類不混')
        self.put({'docs/查閱/欄位.md': '```\n1. 做\n```\n版本 1.5 起。\n1.5 版起。\n2. \n'})
        self.assert_green()

    def test_a_procedure_without_numbered_steps(self) -> None:
        self.put({'docs/操作/安裝 步驟.md': '- 做\n\n```\n1. 做\n```\n'})
        self.assert_red('docs/操作/安裝 步驟.md', '種類不混')
        self.put({'docs/操作/安裝 步驟.md': '1. 做\n'})
        self.assert_green()

    def test_every_kind_has_its_own_line_limit(self) -> None:
        self.assertEqual(set(MAX_LINES), set(DOC_KINDS))
        for kind, limit in MAX_LINES.items():
            with self.subTest(kind=kind):
                path = 'docs/長/檔.md'
                self.put({'docs/layout.json': layout(places=[*PLACES, ('docs/長/*.md', kind)]),
                          'README.md': GOOD['README.md'] + f'[長]({path})\n'})
                first = '1. 做\n' if kind == '操作步驟' else '字\n'
                self.put({path: first + '\n' * (limit - 1)})
                self.assert_green()
                self.put({path: first + '\n' * limit})
                self.assert_red(path, '單份不過長')

    def test_code_blocks_count_and_files_that_are_not_documents_do_not(self) -> None:
        long = '```\n' + 'x\n' * MAX_LINES['查閱'] + '```\n'
        self.put({'docs/查閱/欄位.md': long})
        self.assert_red('docs/查閱/欄位.md', '單份不過長')
        self.put({'docs/查閱/欄位.md': GOOD['docs/查閱/欄位.md'], 'src/長.py': 'x\n' * 2000})
        self.assert_green()

    def test_generated_documents_have_no_line_limit(self) -> None:
        long = '字\n' * (MAX_LINES['查閱'] + 1)
        links = ''.join(f'[x]({path})\n' for path in GENERATED)
        places = [*PLACES, ('docs/reference/*.md', '查閱')]
        listed = ''.join(f'[x]({path.removeprefix("docs/")})\n' for path in GENERATED)
        self.put({**dict.fromkeys(GENERATED, long), 'docs/README.md': listed,
                  'README.md': GOOD['README.md'] + links + '[地圖](docs/README.md)\n', 'docs/layout.json': layout(places=places)})
        self.assert_green()


class Mapped(Repo):
    PAGE = 'docs/operations/a.md'

    def setUp(self) -> None:
        super().setUp()
        places = [*PLACES, ('docs/operations/**/*.md', '操作步驟'), ('docs/reference/**/*.md', '查閱')]
        self.put({
            'docs/layout.json': layout(places=places),
            'README.md': GOOD['README.md'] + '[地圖](docs/README.md)\n',
            'docs/README.md': '[甲](operations/a.md#步驟)、[乙](<reference/子/b.md>)\n',
            self.PAGE: '1. 執行。\n',
            'docs/reference/子/b.md': '值是 1。\n',
        })

    def test_every_page_listed_in_the_map_is_green(self) -> None:
        self.assert_green()

    def test_a_missing_row_in_either_folder(self) -> None:
        for gone, path in (('[甲](operations/a.md#步驟)', self.PAGE), ('[乙](<reference/子/b.md>)', 'docs/reference/子/b.md')):
            with self.subTest(path):
                original = (self.root / 'docs/README.md').read_text(encoding='utf-8')
                self.put({'docs/README.md': original.replace(gone, '')})
                self.assert_red(path, '地圖直接列出')
                self.put({'docs/README.md': original})

    def test_a_link_from_another_document_is_not_enough(self) -> None:
        self.put({'docs/README.md': '[乙](<reference/子/b.md>)\n', 'docs/reference/子/b.md': '[甲](../../operations/a.md)\n',
                  'README.md': GOOD['README.md'] + '[地圖](docs/README.md)、[甲](docs/operations/a.md)\n'})
        self.assert_red(self.PAGE, '地圖直接列出')

    def test_a_file_that_is_not_markdown_need_not_be_listed(self) -> None:
        places = [*PLACES, ('docs/operations/**/*.md', '操作步驟'), ('docs/reference/**/*.md', '查閱'),
                  ('docs/reference/**/*.json', '設定檔')]
        self.put({'docs/layout.json': layout(places=places), 'docs/reference/子/c.json': '{}\n'})
        self.assert_green()

    def test_markdown_that_is_not_a_document_must_be_listed_too(self) -> None:
        places = [*PLACES, ('docs/reference/夾/*.md', '夾具'), ('docs/operations/**/*.md', '操作步驟'),
                  ('docs/reference/**/*.md', '查閱')]
        self.put({'docs/layout.json': layout(places=places), 'docs/reference/夾/d.md': '字\n'})
        self.assert_red('docs/reference/夾/d.md', '地圖直接列出')

    def test_links_with_an_anchor_or_brackets_list_only_their_own_target(self) -> None:
        self.put({'docs/README.md': '[乙](<reference/子/b.md>)、[乙](reference/子/b.md#值)、[乙](<reference/子/b.md#值>)\n'})
        self.assert_red(self.PAGE, '地圖直接列出')

    def test_a_folder_link_is_not_enough(self) -> None:
        self.put({'docs/README.md': '[操作](operations/)、[乙](<reference/子/b.md>)\n'})
        self.assert_red(self.PAGE, '地圖直接列出')

    def test_links_in_code_and_comments_do_not_count(self) -> None:
        link = '[甲](operations/a.md)'
        for hidden in (f'```\n{link}\n```\n', f'`{link}`\n', f'<!-- {link} -->\n'):
            with self.subTest(hidden):
                self.put({'docs/README.md': f'[乙](<reference/子/b.md>)\n\n{hidden}'})
                self.assert_red(self.PAGE, '地圖直接列出')

    def test_without_a_map_every_page_is_red(self) -> None:
        self.remove('docs/README.md')
        self.assert_red(self.PAGE, '地圖直接列出')


class Known(Repo):
    BAD = 'docs/查閱/欄位.md'

    def test_it_waives_only_the_rule_it_is_listed_under(self) -> None:
        self.put({self.BAD: '#12\n', 'docs/layout.json': layout({'history': [self.BAD]})})
        self.assert_green()
        self.put({self.BAD: '1. #12\n'})
        self.assert_red(self.BAD, '種類不混')

    def test_a_fixed_entry_must_be_removed(self) -> None:
        for rule in ('place', 'reachable', 'top_level', 'history', 'mixed', 'length'):
            with self.subTest(rule=rule):
                self.put({'docs/layout.json': layout({rule: [self.BAD]})})
                self.assert_red(self.BAD, f'known.{rule}')
                self.put({'docs/layout.json': layout()})
                self.assert_green()

    def test_an_unknown_rule_is_red(self) -> None:
        self.put({'docs/layout.json': layout({'histroy': []})})
        self.assert_red('histroy', '不認得')

    def test_adding_an_entry_against_the_base_is_red(self) -> None:
        base = self.commit()
        self.put({self.BAD: '#12\n', 'docs/layout.json': layout({'history': [self.BAD]})})
        self.assert_green()
        self.assert_red(self.BAD, '比分歧點多了', '--base', base)
        self.put({self.BAD: GOOD[self.BAD], 'docs/layout.json': layout()})
        self.assert_green('--base', base)

    def test_a_base_from_before_a_rule_existed_still_compares(self) -> None:
        base = self.commit()
        self.put({self.BAD: '字\n' * (MAX_LINES['查閱'] + 1), 'docs/layout.json': layout({'length': []})})
        self.assert_red(self.BAD, '單份不過長', '--base', base)
        self.put({'docs/layout.json': layout({'length': [self.BAD]})})
        self.assert_red(self.BAD, '比分歧點多了', '--base', base)
        self.put({self.BAD: GOOD[self.BAD], 'docs/layout.json': layout({'length': []})})
        self.assert_green('--base', base)

    def test_swapping_one_entry_for_another_is_red(self) -> None:
        other = 'docs/操作/安裝 步驟.md'
        self.put({self.BAD: '#12\n', 'docs/layout.json': layout({'history': [self.BAD]})})
        base = self.commit()
        self.put({self.BAD: GOOD[self.BAD], other: '1. #12\n', 'docs/layout.json': layout({'history': [other]})})
        self.assert_red(other, '比分歧點多了', '--base', base)

    def test_only_the_known_list_of_the_base_has_to_parse(self) -> None:
        old = json.loads(layout())
        old['places'] = [{'pattern': 'a', 'kind': '以前的種類'}]
        self.put({'docs/layout.json': json.dumps(old, ensure_ascii=False)})
        base = self.commit()
        self.put({'docs/layout.json': layout()})
        self.assert_green('--base', base)

    def test_a_base_whose_known_list_is_broken_is_red(self) -> None:
        for text in ('{', '{"known": []}'):
            with self.subTest(text=text):
                self.put({'docs/layout.json': text})
                base = self.commit()
                self.put({'docs/layout.json': layout()})
                code, out = self.check('--base', base)
                self.assertEqual(code, 1, out)
                self.assertIn('::error::', out)

    def test_a_base_without_the_layout_is_not_compared(self) -> None:
        self.remove('docs/layout.json')
        base = self.commit()
        self.put({self.BAD: '#12\n', 'docs/layout.json': layout({'history': [self.BAD]})})
        self.assert_green('--base', base)

    def test_an_unreadable_base_is_red(self) -> None:
        self.commit()
        for rev in ('', 'no-such-rev'):
            with self.subTest(rev=rev):
                self.assertEqual(self.check('--base', rev)[0], 1)


class Patterns(unittest.TestCase):
    def test_wildcards(self) -> None:
        cases = {
            'd/*.md': (['d/a.md', 'd/.md'], ['d/sub/a.md', 'd/a.mdx', 'e/d/a.md', 'd/aXmd']),
            'd/**/g.md': (['d/g.md', 'd/a/g.md', 'd/a/b/g.md'], ['d/xg.md', 'g.md', 'd/a/g.mdx']),
            'd/**': (['d/a', 'd/a/b.c'], ['d', 'e/a']),
            'd/x**': (['d/x', 'd/xy/z'], ['d/y']),
            'a+(b).md': (['a+(b).md'], ['aab.md']),
        }
        for pattern, (hits, misses) in cases.items():
            for path in hits:
                with self.subTest(pattern=pattern, path=path):
                    self.assertTrue(translate(pattern).fullmatch(path))
            for path in misses:
                with self.subTest(pattern=pattern, path=path):
                    self.assertFalse(translate(pattern).fullmatch(path))


class Places(Repo):
    def test_a_pattern_nothing_uses(self) -> None:
        self.put({'docs/layout.json': layout(places=[*PLACES, ('沒有/*.md', '紀錄')])})
        self.assert_red('沒有/*.md', '沒有任何檔用到')
        self.put({'docs/layout.json': layout(places=[*PLACES, ('docs/development/**/*.md', '開發規則')])})
        self.assert_green()
        self.put({'src/a.ts': '', 'docs/layout.json': layout(places=[*PLACES, ('src/*.ts', '設定檔')])})
        self.assert_red('src/*.ts', '沒有任何檔用到')

    def test_catch_all_patterns(self) -> None:
        cases = [(p, '紀錄') for p in (
            '**', '**/*', '*', '**/*.md', '*.md', 'docs/**', 'docs/*', '**/*.*', '*.*', 'docs/*.*', '*/*.md',
        )]
        for pattern, kind in [*cases, ('**', '夾具'), ('docs/**', '紀錄')]:
            with self.subTest(pattern=pattern, kind=kind):
                self.put({'docs/layout.json': layout(places=[*PLACES, (pattern, kind)])})
                self.assert_red(pattern, '什麼都收')

    def test_a_bad_layout_is_red_for_its_own_reason(self) -> None:
        good = json.loads(layout())
        row = good['places'][0]
        cases: list[tuple[object, str]] = [
            ([], '`known`'),
            ({'places': good['places']}, '`known`'),
            *(({**good, 'known': known}, '`known`') for known in ([], {'history': 'a'}, {'history': [1]})),
            ({**good, 'places': {}}, '`places` 要是清單'),
            *(({**good, 'places': [*good['places'], bad]}, 'pattern、kind、holds') for bad in (
                1, {'pattern': 'a', 'kind': '紀錄'}, {**row, 'extra': 'x'}, {**row, 'holds': ' '}, {**row, 'holds': 1},
            )),
            ({**good, 'places': [*good['places'], {**row, 'kind': '其他'}]}, '不認得'),
        ]
        for data, why in [('{', '合法的 JSON'), *((json.dumps(d, ensure_ascii=False), why) for d, why in cases)]:
            with self.subTest(data=data):
                self.put({'docs/layout.json': data})
                code, out = self.check()
                self.assertEqual(code, 1, out)
                self.assertIn(why, out)

    def test_the_script_fails_when_run_from_the_command_line(self) -> None:
        self.put({'雜項.txt': ''})
        done = subprocess.run([sys.executable, str(ROOT / '.github/scripts/check_docs_layout.py'), '--root', str(self.root)],
                              capture_output=True)
        self.assertEqual(done.returncode, 1)


class Shipped(unittest.TestCase):
    # 主卡 #4547〈做完的位置〉的整張表。
    TABLE = ('docs/README.md', 'docs/operations/', 'docs/reference/', 'docs/internals/', 'docs/development/', 'docs/adr/',
             'docs/design/', 'docs/upgrade-guide/', 'docs/release-notes/', 'docs/persistence-changes/', 'docs/ownership/')

    def test_planned_is_exactly_the_places_in_the_table(self) -> None:
        listed = {place.pattern for place in load(ROOT).places if place.pattern.startswith(self.TABLE)}
        self.assertEqual(set(PLANNED), listed)

    def test_nothing_is_waived(self) -> None:
        self.assertEqual({path for paths in load(ROOT).known.values() for path in paths}, set())

    def test_generated_documents_are_the_ones_over_the_limit(self) -> None:
        for path in GENERATED:
            with self.subTest(path=path):
                lines = len((ROOT / path).read_text(encoding='utf-8').splitlines())
                self.assertGreater(lines, MAX_LINES[load(ROOT).kind_of(path)])

    def test_every_folder_in_the_table_may_be_empty(self) -> None:
        layout = load(ROOT)
        for folder in self.TABLE:
            with self.subTest(folder=folder):
                files = [p for p in tracked(ROOT) if not p.startswith(folder)]
                self.assertEqual(unused_patterns(layout, files), [])


if __name__ == '__main__':
    unittest.main()
