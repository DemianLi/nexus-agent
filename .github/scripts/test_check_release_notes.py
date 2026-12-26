"""check_release_notes.py 的單元測試（#4516、#4551）：檔名、標題、行數、條數、連結、升級前必讀、上一個 tag、用字。"""

from __future__ import annotations

import contextlib
import io
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from check_release_notes import ROOT, collect_violations, main, previous_tag, release_tags
from testsupport import commit, git, write

REPO = 'https://github.com/DemianLi/nexus-agent'
TAGS = {'v0.6.4', 'v0.6.5'}
COMPARE = f'{REPO}/compare/v0.6.5...v0.7.0'
GUIDE_LINK = f'{REPO}/tree/v0.7.0/docs/upgrade-guide/v0.6.5/'
ROLLBACK_LINK = f'{REPO}/blob/v0.7.0/docs/operations.md#升級與回滾'

UPGRADE = f'## 升級前必讀\n\n- 先讀[升級指南]({GUIDE_LINK})，照[〈升級與回滾〉]({ROLLBACK_LINK})備份。\n\n'
CHANGES = '## 這版改了什麼\n\n- 一件事 (#1)\n\n'
KNOWN = '## 已知問題\n\n- 一個問題 (#2)\n\n'
FULL = f'## 完整清單\n\n{COMPARE}\n'
GOOD = CHANGES + KNOWN + FULL
GUIDE = {'docs/upgrade-guide/v0.6.5/item/guide.md': 'x'}


# 版號任何一段都不收的字。
PUNCTUATION = (' ', '\u3000', '\n', '_', '+', '.', '*', '/', ':', ',', '|', '[', ']', '(', ')', '<', '>', '`', '\\', '"')


def run(files: dict[str, str], version: str | None = 'v0.7.0', tags: set[str] = TAGS) -> list[str]:
    with tempfile.TemporaryDirectory() as tmp:
        write(Path(tmp), files)
        return collect_violations(Path(tmp), tags, version)


def check(text: str, guide: bool = False) -> list[str]:
    return run({'docs/release-notes/v0.7.0.md': text, **(GUIDE if guide else {})})


class Base(unittest.TestCase):
    def assertReports(self, violations: list[str], needle: str) -> None:
        self.assertTrue(any(needle in v for v in violations), violations)


class Files(Base):
    def test_good_notes_pass(self) -> None:
        self.assertEqual(check(GOOD), [])
        self.assertEqual(check(FULL), [])
        self.assertEqual(check(UPGRADE + GOOD, guide=True), [])

    def test_missing_file(self) -> None:
        self.assertReports(run({}), '沒有 docs/release-notes/v0.7.0.md')

    def test_bad_version_argument(self) -> None:
        for version in (
            '0.7.0', 'v0.7', 'v0.7.0/../x', '', 'v00.7.0', 'v0.07.0', 'v0.7.00', 'v0x7.0', 'v0.7x0',
            'v0.7.0-', 'v0.7.0-rc_1', 'v0.7.0-rc+1', 'v0.7.0-rc.', 'v0.7.0-rc..1',
            'v0.7.0-rc.1_2', 'v0.7.0-rc.1+2', 'v.7.0', 'v0..0', 'v0.7.', 'v067.0', 'v0.730', 'v0.7.0rc', 'vx.7.0', 'v1x.7.0', 'x0.7.0', 'v',
        ):
            with self.subTest(version=version):
                self.assertReports(run({}, version), '版號格式不對')

    def test_version_number_rejects_other_characters(self) -> None:
        for bad in (*PUNCTUATION, '-', 'x', 'A'):
            # 每一段各兩種：整段換成別的字、數字後面多一個字。
            for version in (
                f'v{bad}.0.0', f'v0.{bad}.0', f'v0.0.{bad}', f'v1{bad}.0.0', f'v0.1{bad}.0', f'v0.0.1{bad}',
            ):
                with self.subTest(version=version):
                    self.assertReports(run({}, version), '版號格式不對')
        for version in ('v00.0.0', 'v0.00.0', 'v0.0.00', 'v１.0.0', 'v0.１.0', 'v0.0.１'):
            with self.subTest(version=version):
                self.assertReports(run({}, version), '版號格式不對')

    def test_version_prerelease_rejects_other_characters(self) -> None:
        for bad in (*PUNCTUATION, '１'):
            # 第一個識別字與第二個起的識別字各算。
            for version in (f'v0.0.0-{bad}', f'v0.0.0-a{bad}', f'v0.0.0-a.{bad}', f'v0.0.0-a.b{bad}'):
                with self.subTest(version=version):
                    self.assertReports(run({}, version), '版號格式不對')

    def test_good_version_arguments(self) -> None:
        for version in (
            'v0.0.0', 'v1.0.0', 'v10.20.30', 'v1020.3040.5060', 'v0.0.0-0', 'v0.0.0--', 'v0.0.0-RC-az',
            'v0.0.0-a.RC-az.b.-.d.9',
        ):
            with self.subTest(version=version):
                # 格式過了才會走到找檔。
                self.assertReports(run({}, version), f'沒有 docs/release-notes/{version}.md')

    def test_other_files_in_directory(self) -> None:
        for name in ('README.md', '0.7.0.md', 'v0.7.0', 'v0.7.0.txt', 'v0.7.0.1.md', 'sub/v0.7.0.md'):
            with self.subTest(name=name):
                violations = run({f'docs/release-notes/{name}': GOOD}, None)
                self.assertEqual(len(violations), 1)
                self.assertReports(violations, '底下只放 v<semver>.md')

    def test_absent_directory_passes_without_version(self) -> None:
        self.assertEqual(run({}, None), [])

    def test_every_file_is_checked(self) -> None:
        files = {'docs/release-notes/v0.7.0.md': GOOD, 'docs/release-notes/v0.6.5.md': '壞的\n'}
        violations = run(files, None)
        self.assertTrue(violations)
        self.assertTrue(all('v0.6.5.md' in v for v in violations), violations)


class Lines(Base):
    """「只准這幾種行」：其餘的行一律擋，訊息指出第幾行。"""

    def test_allowed_lines(self) -> None:
        for line in ('一般文字', 'server', '3 件事', '`nexus` 指令', '（附註）', '「引號」開頭', '『引號』', '《書名》', '[#1](https://example.com)', '- 清單 (#1)', '一行  ', '1.5 倍快', '- 2026 年'):
            with self.subTest(line=line):
                self.assertEqual(check(f'## 已知問題\n\n{line}\n\n{FULL}'), [])

    def test_other_lines_are_rejected(self) -> None:
        for line in (
            '## 其他', '# v0.7.0', '### 小節', '#### 小節', '##', '  ## 已知問題', '##已知問題', '> ## 引言', '- ## 清單',
            '1. ## 小節', '- 1. ## 小節', '10. 有序', '**粗體**開頭', '- 〈括號〉開頭', '- > ## 偷渡標題', '> 引言', '- > 引言', '- - 巢狀', '  - 巢狀', '    npm run x', '  接上一行',
            '\t縮排', '\u3000全形空白', '-  兩個空白', '-     五個空白的程式碼', '-無空白', '* 星號項目', '+ 加號項目', '1. 有序', '2) 有序', '1.\t有序',
            '-', '1.', '---', '===', '***', '* * *', '___', '~~~', '| 表 |', ':-|', '<!-- 註解 -->', '!圖', '_底線開頭',
        ):
            with self.subTest(line=line):
                self.assertReports(check(f'## 已知問題\n\n{line}\n\n{FULL}'), '第 3 行：標題只能是')
        self.assertReports(check(f'## 已知問題\n\n**粗體**\n\n{FULL}'), '開頭要是文字、數字、（「『《、反引號或 [')

    def test_full_list_section_rejects_other_lines(self) -> None:
        self.assertReports(check(f'## 完整清單\n\n> {COMPARE}\n'), '第 3 行：標題只能是')

    def test_order_and_duplicate(self) -> None:
        for text in (KNOWN + CHANGES + FULL, FULL + '\n' + CHANGES, CHANGES + CHANGES + FULL):
            with self.subTest(text=text):
                self.assertReports(check(text), '順序是')

    def test_empty_section(self) -> None:
        self.assertReports(check(f'## 已知問題\n\n{FULL}'), '「已知問題」沒有內容')

    def test_content_before_first_heading(self) -> None:
        self.assertReports(check('前言\n\n' + GOOD), '之前不放內容')

    def test_line_limit(self) -> None:
        def sized(total: int) -> str:
            filler = total - len((KNOWN + FULL).splitlines())
            return KNOWN.rstrip('\n') + '\n' + '- 問題 (#3)\n' * filler + '\n' + FULL

        self.assertEqual(len(sized(40).splitlines()), 40)
        self.assertEqual(check(sized(40)), [])
        self.assertReports(check(sized(41)), '40 行以內，實際 41 行')

    def test_change_limit(self) -> None:
        def changes(count: int) -> str:
            return '## 這版改了什麼\n\n' + '- 事 (#1)\n' * count + '\n' + FULL

        self.assertEqual(check(changes(10)), [])
        self.assertReports(check(changes(11)), '最多 10 條，實際 11 條')

    def test_change_lines_must_be_items(self) -> None:
        self.assertReports(check(f'## 這版改了什麼\n\n- 事 (#1)\n一段話\n\n{FULL}'), '每一行是一條')


class Inline(Base):
    """行內只准三種東西接成一行：一般文字、一對單反引號的 code、`[有字](https://…)`。"""

    def rejected(self, content: str, offending: str) -> None:
        self.assertReports(check(f'## 已知問題\n\n- {content}\n\n{FULL}'), f'第 3 行：行內不收 {offending!r}')

    def allowed(self, content: str) -> None:
        self.assertEqual(check(f'## 已知問題\n\n- {content}\n\n{FULL}'), [])

    def test_allowed_content(self) -> None:
        for content in (
            '一般文字，含標點(#1, #2)！*斜體* 甲|乙', '嵌入版 `<nexus-chat>` 多一個屬性', '示範 `[x](../a.md) http://x \\n`',
            '`a` `b`', '[有 字](https://example.com/a?b=1&c=%E5#段落)', '[甲](https://example.com)[乙](https://example.com)',
            '驚嘆號！[甲](https://example.com)', '[甲](https://example.com/a_b?q="x"&r=[1]|2,3+4)',
        ):
            with self.subTest(content=content):
                self.allowed(content)

    def test_every_section_but_the_full_list_is_checked(self) -> None:
        for text, guide in ((CHANGES, False), (KNOWN, False), (UPGRADE, True)):
            with self.subTest(text=text):
                self.assertReports(check(text.rstrip('\n') + '\n- <b>\n\n' + FULL, guide), "行內不收 '<'")

    def test_html_and_angle_autolink(self) -> None:
        for content, offending in (
            ('<h2>標題</h2>', '<'), ('一<BR>二', '<'), ('a > b', '>'), ('<!-- 藏 -->', '<'), ('見 <http://example.com/a>', '<'),
            ('見 <https://a`><h2>其他</h2><https://b`>', '<'),
        ):
            with self.subTest(content=content):
                self.rejected(content, offending)

    def test_backticks(self) -> None:
        for content in ('```', '```bash', '一個 ` 反引號', '``兩個``', '`a``', '``a`', '`a``<h2>`', '`a``b`', '``', 'x `\\` <h2> `'):
            with self.subTest(content=content):
                self.assertReports(check(f'## 已知問題\n\n- {content}\n\n{FULL}'), '第 3 行：行內不收')

    def test_backslash(self) -> None:
        for content in ('a\\b', '\\`x\\`', '[a\\](https://example.com)'):
            with self.subTest(content=content):
                self.assertReports(check(f'## 已知問題\n\n- {content}\n\n{FULL}'), '第 3 行：行內不收')

    def test_bare_url(self) -> None:
        for content, offending in (
            ('見 http://example.com/a', '://'),
            (f'見 {REPO}/blob/v0.7.0/docs/operations.md，先備份', '://'),
            ('見 www.example.com', 'www.'),
            ('見 WWW.example.com', 'WWW.'),
        ):
            with self.subTest(content=content):
                self.rejected(content, offending)

    def test_link_brackets_and_parentheses(self) -> None:
        for content in (
            '[[a](https://example.com)', '[a(https://example.com)', '[a]](https://example.com)', '[a"(https://example.com)',
            '[a (https://example.com)', '[a]https://example.com)', '[a]((https://example.com)', '[a] https://example.com)',
            '[a]"https://example.com)', '[a]()',
        ):
            with self.subTest(content=content):
                self.rejected(content, '[')

    def test_link_scheme_is_exactly_https(self) -> None:
        scheme = 'https://'
        for index, char in enumerate(scheme):
            # 每個字各改一次：拿掉、寫兩次、換成空白、換成別的字。
            for new in ('', char * 2, ' ', 'a'):
                url = f'{scheme[:index]}{new}{scheme[index + 1:]}example.com'
                if url.startswith(scheme):  # 多一個 / 只是路徑的一部分
                    continue
                with self.subTest(url=url):
                    self.rejected(f'[a]({url})', '[')

    def test_other_link_forms(self) -> None:
        for content, offending in (
            ('[](https://example.com)', '['), ('[ ](https://example.com)', '['), ('[  ](https://example.com)', '['), ('[a](https://)', '['),
            ('[\u3000](https://example.com)', '['), ('[a[b](https://example.com)', '['), ('[a](https://example.com)[)', '['), ('![圖](https://example.com)', '!['),
            ('[a](http://example.com)', '['), ('[a](../operations.md)', '['), ('[a](<https://example.com>)', '['),
            ('[a]( https://example.com)', '['), ('[a](https://x.y "`") [b](../c.md) `d', '['), ('[a](https://example.com "標題")', '['),
            ('[a](https://example.com/`)', '['), ('[a](https://example.com/<)', '['), ('[a](https://example.com/>)', '['),
            ('[a](https://example.com/()', '['), ('[a](https://example.com/\\)', '['), ('[a](https://example.com', '['),
            ('[`code`](https://example.com)', '['), ('[<b>](https://example.com)', '['), ('[a[b]](https://example.com)', '['),
            ('[http://x](https://example.com)', '['), ('[指南][g]', '['), ('[g]: ../operations.md', '['), ('多一個 ]', ']'), ('《a](https://example.com)', ']'),
        ):
            with self.subTest(content=content):
                self.rejected(content, offending)


class Links(Base):
    def test_full_list_required(self) -> None:
        self.assertReports(check(CHANGES), '缺「## 完整清單」')

    def test_full_list_wrong_or_extra(self) -> None:
        for body in (
            f'{REPO}/compare/v0.6.4...v0.7.0',
            f'{REPO}/compare/v0.6.5...v0.7.1',
            f'{COMPARE}x',
            f'- {COMPARE} 與更多',
            f'{COMPARE}\n{COMPARE}',
            f'看這裡：{COMPARE}',
            f'[]({COMPARE})',
            f'<{COMPARE}>',
            f'[完整清單]({COMPARE})',
            f'    {COMPARE}',
        ):
            with self.subTest(body=body):
                self.assertReports(check(f'## 完整清單\n\n{body}\n'), '整段就是這一行網址')

    def test_version_ref_ends_at_url_punctuation(self) -> None:
        for url in (f'{REPO}/blob/v0.7.0?plain=1', f'{REPO}/tree/v0.7.0#readme', f'{REPO}/tree/v0.7.0'):
            with self.subTest(url=url):
                self.assertEqual(check(f'## 已知問題\n\n- [甲]({url})\n\n{FULL}'), [])

    def test_repo_file_links_pinned_to_this_version(self) -> None:
        other = 'https://github.com/demianli/Nexus-Agent'
        for url in (
            f'{REPO}/blob/develop/docs/a.md', f'{REPO}/tree/v0.6.5/docs', f'{REPO}/blob/main/a.md', f'{REPO}/raw/develop/docs/a.md',
            f'{REPO}/blame/develop/docs/a.md', f'{REPO}/edit/develop/docs/a.md', f'{REPO}/commits/develop', f'{other}/blob/develop/a.md',
            'https://www.github.com/DemianLi/nexus-agent/blob/develop/a.md', 'https://github.com:443/DemianLi/nexus-agent/blob/develop/a.md',
            'https://raw.githubusercontent.com/DemianLi/nexus-agent/develop/a.md', f'{REPO}/blob/develop?plain=1',
            f'{REPO}/blob/v0.7.0-rc.1/docs/a.md', f'{REPO}/blob//develop/docs/a.md',
            'https://github.com:80/DemianLi/nexus-agent/blob/develop/a.md',
            f'{REPO}/blob/v0.7.0/a.md?next={REPO}/blob/develop/a.md',
        ):
            with self.subTest(url=url):
                self.assertReports(check(f'## 已知問題\n\n- [a]({url})\n\n{FULL}'), '固定在 v0.7.0')
        pinned = f'[甲]({REPO}/blob/v0.7.0/docs/a.md)'
        self.assertEqual(check(f'## 已知問題\n\n- {pinned}\n\n{FULL}'), [])
        second = f'{pinned} [b]({REPO}/blob/develop/docs/a.md)'
        self.assertReports(check(f'## 已知問題\n\n- {second}\n\n{FULL}'), '固定在 v0.7.0')


class Upgrade(Base):
    def test_required_when_previous_tag_has_guide(self) -> None:
        self.assertReports(check(GOOD, guide=True), '要寫「## 升級前必讀」')

    def test_guide_of_another_version_does_not_require_it(self) -> None:
        files = {'docs/release-notes/v0.7.0.md': GOOD, 'docs/upgrade-guide/v0.6.4/item/guide.md': 'x'}
        self.assertEqual(run(files), [])

    def test_section_without_guide(self) -> None:
        self.assertReports(check(UPGRADE + GOOD), '不相容變更要先寫升級指南')

    def test_links_must_be_in_the_section_and_outside_code(self) -> None:
        elsewhere = f'## 已知問題\n\n- [a]({GUIDE_LINK}) [b]({ROLLBACK_LINK})\n\n'
        bare = '## 升級前必讀\n\n- 有不相容變更。\n\n' + CHANGES + elsewhere + FULL
        coded = f'## 升級前必讀\n\n- `[指南]({GUIDE_LINK})` `[回滾]({ROLLBACK_LINK})`\n\n' + FULL
        empty = f'## 升級前必讀\n\n- 先讀[]({GUIDE_LINK})，照[]({ROLLBACK_LINK})備份\n\n' + FULL
        image = f'## 升級前必讀\n\n- 先讀![指南]({GUIDE_LINK})\n\n' + FULL
        for text in (empty, image):
            with self.subTest(text=text):
                self.assertReports(check(text, guide=True), '行內不收')
        for text in (bare, coded):
            with self.subTest(text=text):
                self.assertReports(check(text, guide=True), '要連到升級指南')
                self.assertReports(check(text, guide=True), '要連到〈升級與回滾〉')

    def test_guide_link_without_trailing_slash(self) -> None:
        self.assertEqual(check(UPGRADE.replace(GUIDE_LINK, GUIDE_LINK.removesuffix('/')) + GOOD, guide=True), [])

    def test_links_must_be_exactly_those_pages(self) -> None:
        for url in (f'{GUIDE_LINK}item/guide.md', f'{GUIDE_LINK.removesuffix("/")}0'):
            with self.subTest(url=url):
                self.assertReports(check(UPGRADE.replace(GUIDE_LINK, url) + GOOD, guide=True), '要連到升級指南')
        page = ROLLBACK_LINK.partition('#')[0]
        for url in (page, f'{page}#別段', f'{ROLLBACK_LINK}x'):
            with self.subTest(url=url):
                self.assertReports(check(UPGRADE.replace(ROLLBACK_LINK, url) + GOOD, guide=True), '要連到〈升級與回滾〉')

    def test_both_links_required(self) -> None:
        self.assertReports(check(UPGRADE.replace(GUIDE_LINK, COMPARE) + GOOD, guide=True), '要連到升級指南')
        self.assertReports(check(UPGRADE.replace(ROLLBACK_LINK, COMPARE) + GOOD, guide=True), '要連到〈升級與回滾〉')


class PreviousTag(Base):
    def test_semver_order(self) -> None:
        tags = {'v0.6.9', 'v0.6.10', 'v0.6.10.1', 'v0.7.0-rc.2', 'v0.7.0-rc.10', 'v0.7.0', 'nightly'}
        for version, expected in (
            ('v0.7.0-rc.1', 'v0.6.10'),
            ('v0.7.0-rc.3', 'v0.7.0-rc.2'),
            ('v0.7.0', 'v0.7.0-rc.10'),
            ('v0.7.1', 'v0.7.0'),
            ('v0.6.9', None),
        ):
            with self.subTest(version=version):
                self.assertEqual(previous_tag(version, tags), expected)

    def test_prerelease_notes(self) -> None:
        text = f'## 完整清單\n\n{REPO}/compare/v0.6.5...v0.7.0-rc.1\n'
        files = {'docs/release-notes/v0.7.0-rc.1.md': text}
        self.assertEqual(run(files, 'v0.7.0-rc.1'), [])
        self.assertEqual(run(files, None, set()), [])

    def test_tags_win_over_the_link_when_present(self) -> None:
        text = f'## 完整清單\n\n{REPO}/compare/v0.6.4...v0.7.0\n'
        self.assertReports(run({'docs/release-notes/v0.7.0.md': text}, None), '整段就是這一行網址')

    def test_release_fails_without_tags(self) -> None:
        self.assertReports(run({'docs/release-notes/v0.7.0.md': GOOD}, tags=set()), 'checkout 要帶 tags')

    def test_without_tags_the_listing_takes_previous_from_the_link(self) -> None:
        files = {'docs/release-notes/v0.7.0.md': GOOD}
        self.assertEqual(run(files, None, set()), [])
        self.assertReports(run({**files, **GUIDE}, None, set()), '要寫「## 升級前必讀」')
        for pair in (
            'v0.8.0...v0.7.0', 'v0.7.0...v0.7.0', 'v0.06.5...v0.7.0', 'v0.6.5...v0.7.0-rc.1', 'v0.6.5...v0.7.0.1',
            'v0.6.5...v0.7.0x',
        ):
            with self.subTest(pair=pair):
                text = f'## 完整清單\n\n{REPO}/compare/{pair}\n'
                self.assertReports(run({'docs/release-notes/v0.7.0.md': text}, None, set()), '要有')
        self.assertReports(run({'docs/release-notes/v0.7.0.md': CHANGES}, None, set()), '要有')


ORIGINAL = Path(__file__).parent / 'fixtures/release_notes_original_v0.7.0.md'
REWRITE = ROOT / 'docs/release-notes/v0.7.0.md'
RULES = ('一條最多三句', '一句最多 50 字', '一句一件事', '不用內部詞', '英文詞要登記')
# (規則, 插進去的字, 訊息要有的開頭)。每一行的行首、行中、行尾各插一次。
INJECTIONS = (
    ('一條最多三句', '。甲。乙。丙。丁。', '這行有'),
    ('一句最多 50 字', '。' + '長' * 51 + '。', ''),
    ('一句一件事', '；甲', '有分號'),
    ('一句一件事', ';甲', '有分號'),
    ('一句一件事', '：甲', '「：」'),
    ('一句一件事', ':甲', '「：」'),
    ('不用內部詞', '起動', ''),
    ('英文詞要登記', ' session ', ''),
)
# 卡 #4551 的第一批內部詞與改寫。照卡抄，不從腳本拿。
INTERNAL_WORDS = (
    ('起動', '啟動'),
    ('出廠', '預設'),
    ('出貨', '預設'),
    ('收掉', '關閉'),
    ('黏著', '固定連到同一台'),
    ('續傳', '重新連上後接著收'),
    ('接回', '重新連上'),
    ('現起', '當場啟動'),
    ('起得', '啟動得'),
    ('名額', '能同時開幾條'),
    ('落地', '寫進檔案'),
    ('對話行程', '每條對話自己的行程'),
    ('監督行程', '主程式'),
    ('組合行程', '服務程式'),
    ('組合模式', '啟動方式'),
)
# 不套用字規則的片段：「」、行內 code、連結、網址、編號。
UNJUDGED = re.compile(r'「[^」]*」|`[^`]*`|\[[^\]]*\]\([^)]*\)|https://\S+|[（(]#[^)）]*[)）]')


def positions(line: str) -> dict[str, int]:
    """行首（清單與標題記號之後）、行中（離中點最近、不在不判片段裡的位置）、行尾。"""
    start = len(re.match(r'(?:- |## )?', line).group())
    spans = [match.span() for match in UNJUDGED.finditer(line)]
    free = [i for i in range(start, len(line) + 1) if not any(a < i < b for a, b in spans)]
    return {'行首': start, '行中': min(free, key=lambda i: abs(i - (start + len(line)) // 2)), '行尾': len(line)}


def known(content: str) -> list[str]:
    return check(f'## 已知問題\n\n{content}\n\n{FULL}')


class Wording(Base):
    def test_original_v070_is_rejected(self) -> None:
        violations = check(ORIGINAL.read_text(encoding='utf-8'), guide=True)
        for rule in RULES[1:]:
            with self.subTest(rule=rule):
                self.assertReports(violations, f'違反「{rule}」')
        self.assertTrue(all('違反「' in v for v in violations), violations)
        words = {re.search(r"'([^']+)'", v).group(1) for v in violations if '英文詞要登記' in v}
        self.assertEqual(words, {'home', 'session'})

    def test_rewrite_passes(self) -> None:
        self.assertEqual(check(REWRITE.read_text(encoding='utf-8'), guide=True), [])

    def test_every_line_of_the_rewrite_is_checked_by_every_rule(self) -> None:
        lines = REWRITE.read_text(encoding='utf-8').splitlines()
        full = lines.index('## 完整清單')
        self.assertEqual({rule for rule, _, _ in INJECTIONS}, set(RULES))
        for number, line in enumerate(lines, 1):
            for where, at in positions(line).items():
                for rule, injected, detail in INJECTIONS:
                    with self.subTest(number=number, where=where, injected=injected):
                        changed = [*lines[: number - 1], line[:at] + injected + line[at:], *lines[number:]]
                        violations = check('\n'.join(changed) + '\n', guide=True)
                        if number > full + 1:
                            # 「完整清單」的內容不套用字規則，由固定網址那條擋。
                            self.assertReports(violations, '整段就是這一行網址')
                        else:
                            self.assertReports(violations, f'第 {number} 行：違反「{rule}」：{detail}')

    def test_limits(self) -> None:
        for content in ('甲。乙。丙。', '甲。乙。丙', '長' * 50, f'{"長" * 50}。{"長" * 50}。', '請先檢查這幾項：', '請先檢查這幾項:'):
            with self.subTest(content=content):
                self.assertEqual(known(content), [])
        self.assertReports(known('甲。乙。丙。丁。'), '這行有 4 句')
        self.assertReports(known('短句。' + '長' * 51), '51 字')
        self.assertReports(known('長' * 51 + '。短句。'), '51 字')

    def test_colon_of_either_width_only_at_line_end(self) -> None:
        for colon in ('：', ':'):
            with self.subTest(colon=colon):
                self.assertEqual(known(f'檢查這幾項{colon}'), [])
                self.assertReports(known(f'- 對話變少了{colon} 能開 4 條'), '第 3 行：違反「一句一件事」：「：」')

    def test_text_line_cannot_continue_the_line_above(self) -> None:
        folded = '違反「一條最多三句」：這行接在上一行後面'
        for content in ('- 甲。乙。丙。\n丁。', '甲\n乙', '- 甲\n乙  '):
            with self.subTest(content=content):
                self.assertReports(known(content), f'第 4 行：{folded}')
        for content in ('- 甲\n- 乙', '甲\n\n乙', '- 甲\n\n乙', '甲\n- 乙', '甲\n \n乙'):
            with self.subTest(content=content):
                self.assertEqual(known(content), [])
        # 緊接在標題後面不算折行。
        self.assertEqual(check(f'## 已知問題\n甲\n\n{FULL}'), [])
        for text in (UPGRADE, KNOWN):
            with self.subTest(text=text):
                violations = check(text.rstrip('\n') + '\n接上一行\n\n' + FULL, guide=text == UPGRADE)
                self.assertReports(violations, f'第 4 行：{folded}')

    def test_common_phrases_that_contain_internal_words_pass(self) -> None:
        for content in ('直接回報錯誤', '直接回答', '繼續傳送', '持續傳送', '一起動手', '一起得到'):
            with self.subTest(content=content):
                self.assertEqual(known(content), [])
        for content, word in (
            ('直接回報起動失敗', '起動'),
            ('直接回報後接回', '接回'),
            ('繼續傳送後續傳', '續傳'),
            ('持續傳送後續傳', '續傳'),
            ('一起動手起動', '起動'),
            ('一起得到起得來', '起得'),
            ('直接回收掉', '收掉'),
        ):
            with self.subTest(content=content):
                self.assertReports(known(content), f'違反「不用內部詞」：{word!r}')
        # 常見詞拿掉之後，前後的字不能湊成內部詞。
        self.assertEqual(known('起直接回動'), [])

    def test_every_banned_word_names_its_replacement(self) -> None:
        for word, better in INTERNAL_WORDS:
            with self.subTest(word=word):
                self.assertReports(known(f'- 甲{word}乙'), f'第 3 行：違反「不用內部詞」：{word!r} 改寫成「{better}」')

    def test_english_words(self) -> None:
        for content in ('v0.6.5 和 v0.7.0-rc.1', '4GiB 的 Linux 主機', 'MCP server', 'GiB、Linux、MCP、cgroup、server、systemd、v1'):
            with self.subTest(content=content):
                self.assertEqual(known(content), [])
        for content, word in (('linux', 'linux'), ('v2', 'v2'), ('v0.6', 'v0.6'), ('用home目錄', 'home'), ('servers', 'servers')):
            with self.subTest(content=content):
                self.assertReports(known(content), f'違反「英文詞要登記」：{word!r}')

    def test_inline_code_is_not_judged(self) -> None:
        self.assertEqual(known(f'改用 `起動；home：{"x" * 60}。。。。` 這個值'), [])

    def test_link_url_is_not_judged_but_link_text_is(self) -> None:
        url = f'https://example.com/home;session/{"x" * 60}'
        self.assertEqual(known(f'[說明]({url})'), [])
        self.assertReports(known(f'[home]({url})'), "'home'")

    def test_quoted_output_is_not_judged(self) -> None:
        self.assertEqual(known(f'會印出「session 起動失敗；原因：{"長" * 60}。。。。」這行'), [])
        self.assertReports(known('「輸出」之後起動'), "'起動'")
        self.assertReports(known('「甲」起動「乙」'), "'起動'")

    def test_trailing_issue_numbers_do_not_count(self) -> None:
        for numbers in (' (#1)', ' (#1, #2)', '（#1、#2）', ' (#1)。'):
            with self.subTest(numbers=numbers):
                self.assertEqual(known('長' * 50 + numbers), [])
        self.assertReports(known('長' * 45 + ' (#1234) 之後'), '一句最多 50 字')

    def test_message_says_what_passing_means(self) -> None:
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(main([]), 0)
        self.assertIn('不代表內容正確或好讀', out.getvalue())


class Repo(unittest.TestCase):
    def test_existing_notes(self) -> None:
        self.assertEqual(collect_violations(ROOT, release_tags(ROOT)), [])

    def test_template_in_release_doc(self) -> None:
        doc = (ROOT / 'docs/release.md').read_text(encoding='utf-8')
        blocks = re.findall(r'^```markdown\n(## 升級前必讀\n.*?)^```$', doc, re.M | re.S)
        self.assertEqual(len(blocks), 1)
        self.assertEqual(run({'docs/release-notes/v0.7.0.md': blocks[0], **GUIDE}), [])

    def test_release_tags_lists_v_tags_only(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            git(root, 'init', '-q')
            commit(root, {'a': 'x'})
            self.assertEqual(release_tags(root), set())
            git(root, 'tag', 'v0.1.0')
            git(root, 'tag', 'nightly')
            self.assertEqual(release_tags(root), {'v0.1.0'})

    def test_exit_codes(self) -> None:
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(main([]), 0)
            self.assertEqual(main(['v999.0.0']), 1)
            self.assertEqual(main(['a', 'b']), 2)
        self.assertIn('沒有 docs/release-notes/v999.0.0.md', out.getvalue())

    def test_script_exit_code(self) -> None:
        # release.yml 靠行程的結束碼擋下發版。
        script = str(ROOT / '.github/scripts/check_release_notes.py')
        done = subprocess.run([sys.executable, script, 'v999.0.0'], capture_output=True, check=False)
        self.assertEqual(done.returncode, 1)


if __name__ == '__main__':
    unittest.main()
