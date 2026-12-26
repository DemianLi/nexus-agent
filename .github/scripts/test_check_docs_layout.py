"""check_docs_layout.py 的單元測試：每條規則、`known`、位置清單本身。在暫存的 git 儲存庫上跑整支。"""

from __future__ import annotations

import contextlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from check_docs_layout import PLANNED, ROOT, main
from docs_layout import load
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
        ):
            for path in ('docs/查閱/欄位.md', 'docs/操作/安裝 步驟.md'):
                with self.subTest(line=line, path=path):
                    self.put({path: f'1. 步驟\n\n{line}\n' if '操作' in path else f'{line}\n'})
                    self.assert_red(path, '不寫經過')
                    self.put({path: GOOD[path]})
                    self.assert_green()

    def test_what_is_not_history(self) -> None:
        for line in (
            '```\n#12\n```', '`#3=` 標記', '[節](#12-標題)', '[節](欄位.md#1)', '見 https://example.com/a#12。',
            '## 已知問題\n\n### 已知問題\n\n### 別節\n\n#12', '##\n\n文字', '色碼 #000000、#0d0d0d、&#12;', '<!-- #12 -->', '## 已知問題\n\n#12\n\n### 細節\n\n#13', '# #標題',
        ):
            with self.subTest(line=line):
                self.put({'docs/查閱/欄位.md': f'{line}\n'})
                self.assert_green()

    def test_history_is_only_for_procedures_and_lookups(self) -> None:
        self.put({'docs/紀錄/v1/舊 指南.md': '#12 https://github.com/o/r/issues/12\n'})
        self.assert_green()

    def test_numbered_steps_in_a_lookup(self) -> None:
        for line in ('1. 做', '  2) 做', '> 1. 做'):
            with self.subTest(line=line):
                self.put({'docs/查閱/欄位.md': f'{line}\n'})
                self.assert_red('docs/查閱/欄位.md', '種類不混')
        self.put({'docs/查閱/欄位.md': '```\n1. 做\n```\n版本 1.5 起。\n'})
        self.assert_green()

    def test_a_procedure_without_numbered_steps(self) -> None:
        self.put({'docs/操作/安裝 步驟.md': '- 做\n\n```\n1. 做\n```\n'})
        self.assert_red('docs/操作/安裝 步驟.md', '種類不混')
        self.put({'docs/操作/安裝 步驟.md': '1. 做\n'})
        self.assert_green()


class Known(Repo):
    BAD = 'docs/查閱/欄位.md'

    def test_it_waives_only_the_rule_it_is_listed_under(self) -> None:
        self.put({self.BAD: '#12\n', 'docs/layout.json': layout({'history': [self.BAD]})})
        self.assert_green()
        self.put({self.BAD: '1. #12\n'})
        self.assert_red(self.BAD, '種類不混')

    def test_a_fixed_entry_must_be_removed(self) -> None:
        for rule in ('place', 'reachable', 'top_level', 'history', 'mixed'):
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

    def test_swapping_one_entry_for_another_is_red(self) -> None:
        other = 'docs/操作/安裝 步驟.md'
        self.put({self.BAD: '#12\n', 'docs/layout.json': layout({'history': [self.BAD]})})
        base = self.commit()
        self.put({self.BAD: GOOD[self.BAD], other: '1. #12\n', 'docs/layout.json': layout({'history': [other]})})
        self.assert_red(other, '比分歧點多了', '--base', base)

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


class Places(Repo):
    def test_a_pattern_nothing_uses(self) -> None:
        self.put({'docs/layout.json': layout(places=[*PLACES, ('沒有/*.md', '紀錄')])})
        self.assert_red('沒有/*.md', '沒有任何檔用到')
        self.put({'docs/layout.json': layout(places=[*PLACES, ('docs/development/**/*.md', '開發規則')])})
        self.assert_green()
        self.put({'src/a.ts': '', 'docs/layout.json': layout(places=[*PLACES, ('src/*.ts', '設定檔')])})
        self.assert_red('src/*.ts', '沒有任何檔用到')

    def test_catch_all_patterns(self) -> None:
        cases = [(p, '紀錄') for p in ('**', '**/*', '*', '**/*.md', '*.md', 'docs/**', 'docs/*')]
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
    def test_planned_patterns_are_listed(self) -> None:
        self.assertLessEqual(set(PLANNED), {place.pattern for place in load(ROOT).places})


if __name__ == '__main__':
    unittest.main()
