"""check_release_notes.py 的單元測試（#4516、#4551）：檔名、標題、行數、條數、連結、Blast Radius、上一個 tag、用字。"""

from __future__ import annotations

import contextlib
import io
import itertools
import re
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

import check_release_notes
from check_release_notes import ROOT, collect_violations, main, previous_tag, release_tags
from testsupport import commit, git, write

REPO = 'https://github.com/DemianLi/nexus-agent'
TAGS = {'v0.6.4', 'v0.6.5'}
COMPARE = f'{REPO}/compare/v0.6.5...v0.7.0'
GUIDE_LINK = f'{REPO}/tree/v0.7.0/docs/upgrade-guide/v0.6.5/'
ROLLBACK_LINK = f'{REPO}/blob/v0.7.0/docs/operations.md#升級與回滾'

WHY = f'## Why\n\n這版修好了幾件事。[比較]({COMPARE})\n\n'
WHY_BLAST = f'## Why\n\n升級前先看 Blast Radius。[比較]({COMPARE})\n\n'
CHANGES = '## What changed\n\n- 一件事 (#1)\n\n'
SCOPE = '## Scope\n\n- 一個問題 (#2)\n\n'
BLAST = f'## Blast Radius\n\n- 先讀[升級指南]({GUIDE_LINK})，照[〈升級與回滾〉]({ROLLBACK_LINK})備份。\n\n'
VERIFICATION = '## Verification\n\n- 驗過了\n'
GOOD = WHY + CHANGES + SCOPE + VERIFICATION
UPGRADED = WHY_BLAST + CHANGES + SCOPE + BLAST + VERIFICATION
GUIDE = {'docs/upgrade-guide/v0.6.5/item/guide.md': 'x'}
HEAD = WHY + CHANGES
# `scoped` 放進去的內容從第幾行起。
AT = len(HEAD.splitlines()) + 3


def scoped(content: str) -> str:
    return f'{HEAD}## Scope\n\n{content}\n\n{VERIFICATION}'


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
        self.assertEqual(check(UPGRADED, guide=True), [])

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


class Sections(Base):
    """段落名、順序、必寫哪幾段。期望值照卡 #4551 寫字面值。"""

    NAMES = ('Why', 'What changed', 'Scope', 'Blast Radius', 'Verification')

    def blocks(self) -> dict[str, str]:
        return dict(zip(self.NAMES, (WHY_BLAST, CHANGES, SCOPE, BLAST, VERIFICATION + '\n'), strict=True))

    def test_only_the_written_order_passes(self) -> None:
        blocks = self.blocks()
        for order in itertools.permutations(self.NAMES):
            with self.subTest(order=order):
                violations = check(''.join(blocks[name] for name in order), guide=True)
                if order == self.NAMES:
                    self.assertEqual(violations, [])
                else:
                    self.assertReports(violations, '順序是 Why、What changed、Scope、Blast Radius、Verification')

    def test_required_sections(self) -> None:
        for name in ('Why', 'What changed', 'Verification'):
            with self.subTest(name=name):
                text = ''.join(block for other, block in self.blocks().items() if other != name)
                self.assertReports(check(text, guide=True), f'缺「## {name}」')

    def test_optional_sections(self) -> None:
        for text in (WHY + CHANGES + VERIFICATION, WHY + CHANGES + SCOPE + VERIFICATION):
            with self.subTest(text=text):
                self.assertEqual(check(text), [])
        self.assertEqual(check(WHY_BLAST + CHANGES + BLAST + VERIFICATION, guide=True), [])

    def test_duplicate(self) -> None:
        blocks = self.blocks()
        for name in self.NAMES:
            with self.subTest(name=name):
                text = ''.join(block * (2 if other == name else 1) for other, block in blocks.items())
                self.assertReports(check(text, guide=True), '順序是')

    def test_empty_section(self) -> None:
        for name in self.NAMES:
            with self.subTest(name=name):
                text = ''.join(f'## {other}\n\n' if other == name else block for other, block in self.blocks().items())
                self.assertReports(check(text, guide=True), f'「{name}」沒有內容')

    def test_empty_section_says_what_to_do(self) -> None:
        cases = (
            ('Why', True, '補上內容'),
            ('What changed', True, '補上內容'),
            ('Scope', True, '整段省略'),
            ('Blast Radius', True, '補上內容'),
            ('Blast Radius', False, '整段省略'),
            ('Verification', True, '補上內容'),
        )
        for name, guide, advice in cases:
            with self.subTest(name=name, guide=guide):
                text = ''.join(f'## {other}\n\n' if other == name else block for other, block in self.blocks().items())
                self.assertIn(f'docs/release-notes/v0.7.0.md：「{name}」沒有內容，{advice}', check(text, guide=guide))

    def test_old_and_unknown_headings(self) -> None:
        for heading in ('升級前必讀', '這版改了什麼', '已知問題', '完整清單', 'Tradeoffs', 'why', 'Blast radius'):
            with self.subTest(heading=heading):
                self.assertReports(check(f'{HEAD}## {heading}\n\n{VERIFICATION}'), '第 9 行：標題只能是')


class Lines(Base):
    """「只准這幾種行」：其餘的行一律擋，訊息指出第幾行。"""

    def test_allowed_lines(self) -> None:
        for line in ('一般文字', 'server', '3 件事', '`nexus` 指令', '（附註）', '「引號」開頭', '『引號』', '《書名》', '[#1](https://example.com)', '- 清單 (#1)', '一行  ', '1.5 倍快', '- 2026 年'):
            with self.subTest(line=line):
                self.assertEqual(check(scoped(line)), [])

    def test_other_lines_are_rejected(self) -> None:
        for line in (
            '## 其他', '# v0.7.0', '### 小節', '#### 小節', '##', '  ## Scope', '##Scope', '> ## 引言', '- ## 清單',
            '1. ## 小節', '- 1. ## 小節', '10. 有序', '**粗體**開頭', '- 〈括號〉開頭', '- > ## 偷渡標題', '> 引言', '- > 引言', '- - 巢狀', '  - 巢狀', '    npm run x', '  接上一行',
            '\t縮排', '\u3000全形空白', '-  兩個空白', '-     五個空白的程式碼', '-無空白', '* 星號項目', '+ 加號項目', '1. 有序', '2) 有序', '1.\t有序',
            '-', '1.', '---', '===', '***', '* * *', '___', '~~~', '| 表 |', ':-|', '<!-- 註解 -->', '!圖', '_底線開頭',
        ):
            with self.subTest(line=line):
                self.assertReports(check(scoped(line)), f'第 {AT} 行：標題只能是')
        self.assertReports(check(scoped('**粗體**')), '開頭要是文字、數字、（「『《、反引號或 [')

    def test_content_before_first_heading(self) -> None:
        self.assertReports(check('前言\n\n' + GOOD), '之前不放內容')

    def test_line_limit(self) -> None:
        def sized(total: int) -> str:
            filler = total - len(scoped('- 問題 (#3)').splitlines()) + 1
            return scoped('\n'.join(['- 問題 (#3)'] * filler))

        self.assertEqual(len(sized(40).splitlines()), 40)
        self.assertEqual(check(sized(40)), [])
        self.assertReports(check(sized(41)), '40 行以內，實際 41 行')

    def test_change_limit(self) -> None:
        def changes(count: int) -> str:
            return WHY + '## What changed\n\n' + '- 事 (#1)\n' * count + '\n' + VERIFICATION

        self.assertEqual(check(changes(10)), [])
        self.assertReports(check(changes(11)), '最多 10 條，實際 11 條')

    def test_change_lines_must_be_items(self) -> None:
        self.assertReports(check(f'{WHY}## What changed\n\n- 事 (#1)\n\n一段話\n\n{VERIFICATION}'), '每一行是一條')


class Inline(Base):
    """行內只准三種東西接成一行：一般文字、一對單反引號的 code、`[有字](https://…)`。"""

    def rejected(self, content: str, offending: str) -> None:
        self.assertReports(check(scoped(f'- {content}')), f'第 {AT} 行：行內不收 {offending!r}')

    def allowed(self, content: str) -> None:
        self.assertEqual(check(scoped(f'- {content}')), [])

    def test_allowed_content(self) -> None:
        for content in (
            '一般文字，含標點(#1, #2)！*斜體* 甲|乙', '嵌入版 `<nexus-chat>` 多一個屬性', '示範 `[x](../a.md) http://x \\n`',
            '`a` `b`', '[有 字](https://example.com/a?b=1&c=%E5#段落)', '[甲](https://example.com)[乙](https://example.com)',
            '驚嘆號！[甲](https://example.com)', '[甲](https://example.com/a_b?q="x"&r=[1]|2,3+4)',
        ):
            with self.subTest(content=content):
                self.allowed(content)

    def test_every_section_is_checked(self) -> None:
        for block in (WHY_BLAST, CHANGES, SCOPE, BLAST, VERIFICATION):
            with self.subTest(block=block):
                text = UPGRADED.replace(block, block.rstrip('\n') + '\n- <b>\n\n')
                self.assertReports(check(text, guide=True), "行內不收 '<'")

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
                self.assertReports(check(scoped(f'- {content}')), f'第 {AT} 行：行內不收')

    def test_backslash(self) -> None:
        for content in ('a\\b', '\\`x\\`', '[a\\](https://example.com)'):
            with self.subTest(content=content):
                self.assertReports(check(scoped(f'- {content}')), f'第 {AT} 行：行內不收')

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
            ('[a](http://example.com)', '['), ('[a](../operations/upgrade.md)', '['), ('[a](<https://example.com>)', '['),
            ('[a]( https://example.com)', '['), ('[a](https://x.y "`") [b](../c.md) `d', '['), ('[a](https://example.com "標題")', '['),
            ('[a](https://example.com/`)', '['), ('[a](https://example.com/<)', '['), ('[a](https://example.com/>)', '['),
            ('[a](https://example.com/()', '['), ('[a](https://example.com/\\)', '['), ('[a](https://example.com', '['),
            ('[`code`](https://example.com)', '['), ('[<b>](https://example.com)', '['), ('[a[b]](https://example.com)', '['),
            ('[http://x](https://example.com)', '['), ('[指南][g]', '['), ('[g]: ../operations/upgrade.md', '['), ('多一個 ]', ']'), ('《a](https://example.com)', ']'),
        ):
            with self.subTest(content=content):
                self.rejected(content, offending)


class Links(Base):
    def test_compare_link_must_be_a_whole_link_in_why(self) -> None:
        link = f'[比較]({COMPARE})'
        for body in (
            '沒有連結', f'[比較]({REPO}/compare/v0.6.4...v0.7.0)', f'[比較]({REPO}/compare/v0.6.5...v0.7.1)',
            f'[比較]({COMPARE}x)', f'[比較]({COMPARE}?w=1)', f'[比較]({COMPARE}#diff)', f'[比較](https://example.com/?u={COMPARE})',
            COMPARE, f'`{link}`',
        ):
            with self.subTest(body=body):
                self.assertReports(check(GOOD.replace(link, body)), f'網址整條是 {COMPARE}')
        elsewhere = GOOD.replace(link, '沒有連結').replace('一個問題', link)
        self.assertReports(check(elsewhere), f'網址整條是 {COMPARE}')

    def test_version_ref_ends_at_url_punctuation(self) -> None:
        for url in (f'{REPO}/blob/v0.7.0?plain=1', f'{REPO}/tree/v0.7.0#readme', f'{REPO}/tree/v0.7.0'):
            with self.subTest(url=url):
                self.assertEqual(check(scoped(f'- [甲]({url})')), [])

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
                self.assertReports(check(scoped(f'- [a]({url})')), '固定在 v0.7.0')
        pinned = f'[甲]({REPO}/blob/v0.7.0/docs/a.md)'
        self.assertEqual(check(scoped(f'- {pinned}')), [])
        second = f'{pinned} [b]({REPO}/blob/develop/docs/a.md)'
        self.assertReports(check(scoped(f'- {second}')), '固定在 v0.7.0')


class BlastRadius(Base):
    def test_required_when_previous_tag_has_guide(self) -> None:
        self.assertReports(check(GOOD, guide=True), '要寫「## Blast Radius」')

    def test_guide_of_another_version_does_not_require_it(self) -> None:
        files = {'docs/release-notes/v0.7.0.md': GOOD, 'docs/upgrade-guide/v0.6.4/item/guide.md': 'x'}
        self.assertEqual(run(files), [])

    def test_section_without_guide(self) -> None:
        self.assertReports(check(UPGRADED), '不相容變更要先寫升級指南')

    def test_why_must_mention_it(self) -> None:
        lead = '升級前先看 Blast Radius。'
        needle = '「Why」要提到 Blast Radius'
        for body in ('升級前先看下面。', '升級前先看 `Blast Radius`。', '見[這裡](https://example.com/Blast-Radius)。', 'blast radius。'):
            with self.subTest(body=body):
                self.assertReports(check(UPGRADED.replace(lead, body), guide=True), needle)
        for body in ('先看[Blast Radius](https://example.com)。', '先看「Blast Radius」。', '甲。\n\n- 先看 Blast Radius。'):
            with self.subTest(body=body):
                self.assertEqual(check(UPGRADED.replace(lead, body), guide=True), [])
        # 只在別段提到不算。
        elsewhere = UPGRADED.replace(lead, '甲。').replace('一個問題', '先看 Blast Radius')
        self.assertReports(check(elsewhere, guide=True), needle)

    def test_links_must_be_in_the_section_and_outside_code(self) -> None:
        def blast(content: str) -> str:
            return UPGRADED.replace(BLAST, f'## Blast Radius\n\n- {content}\n\n')

        elsewhere = f'[a]({GUIDE_LINK}) [b]({ROLLBACK_LINK})'
        for content in (f'先讀[]({GUIDE_LINK})，照[]({ROLLBACK_LINK})備份', f'先讀![指南]({GUIDE_LINK})'):
            with self.subTest(content=content):
                self.assertReports(check(blast(content), guide=True), '行內不收')
        for text in (
            blast('有不相容變更。').replace('一個問題', elsewhere),
            blast(f'`[指南]({GUIDE_LINK})` `[回滾]({ROLLBACK_LINK})`'),
        ):
            with self.subTest(text=text):
                self.assertReports(check(text, guide=True), '要連到升級指南')
                self.assertReports(check(text, guide=True), '要連到〈升級與回滾〉')

    def test_guide_link_without_trailing_slash(self) -> None:
        self.assertEqual(check(UPGRADED.replace(GUIDE_LINK, GUIDE_LINK.removesuffix('/')), guide=True), [])

    def test_links_must_be_exactly_those_pages(self) -> None:
        for url in (f'{GUIDE_LINK}item/guide.md', f'{GUIDE_LINK.removesuffix("/")}0'):
            with self.subTest(url=url):
                self.assertReports(check(UPGRADED.replace(GUIDE_LINK, url), guide=True), '要連到升級指南')
        page = ROLLBACK_LINK.partition('#')[0]
        for url in (page, f'{page}#別段', f'{ROLLBACK_LINK}x'):
            with self.subTest(url=url):
                self.assertReports(check(UPGRADED.replace(ROLLBACK_LINK, url), guide=True), '要連到〈升級與回滾〉')

    def test_both_links_required(self) -> None:
        self.assertReports(check(UPGRADED.replace(GUIDE_LINK, COMPARE), guide=True), '要連到升級指南')
        self.assertReports(check(UPGRADED.replace(ROLLBACK_LINK, COMPARE), guide=True), '要連到〈升級與回滾〉')

    def test_rollback_link_follows_the_manual_of_that_version(self) -> None:
        old, new = 'docs/operations.md#升級與回滾', 'docs/operations/upgrade.md'
        for version, right, wrong in (
            ('v0.6.6', old, new), ('v0.7.0-rc.1', old, new), ('v0.7.0', old, new),
            ('v0.7.1', new, old), ('v0.8.0-rc.1', new, old), ('v0.8.0', new, old),
        ):
            for link, reported in ((right, False), (wrong, True)):
                with self.subTest(version=version, link=link):
                    text = UPGRADED.replace('v0.7.0', version).replace(old, link)
                    found = run({f'docs/release-notes/{version}.md': text, **GUIDE}, version)
                    self.assertEqual(any('要連到〈升級與回滾〉' in v for v in found), reported, found)
                    self.assertEqual(len(found), int(reported), found)


class GuideDirectoryRemovedAfterRelease(Base):
    NEEDLE = '不相容變更要先寫升級指南'
    FILES = {'docs/release-notes/v0.7.0.md': UPGRADED}

    def test_released_version_may_lose_its_guide_directory(self) -> None:
        files = {**self.FILES, 'docs/upgrade-guide/v0.7.0/item/guide.md': 'x'}
        for tags in (TAGS | {'v0.7.0'}, set()):
            with self.subTest(tags=tags):
                self.assertEqual(run(files, None, tags), [])
        self.assertEqual(run(self.FILES, None, TAGS | {'v0.7.0'}), [])

    def test_unreleased_version_still_needs_it(self) -> None:
        self.assertReports(run(self.FILES, None, TAGS), self.NEEDLE)
        self.assertReports(run(self.FILES, 'v0.7.0', TAGS), self.NEEDLE)
        self.assertReports(run(self.FILES, None, set()), self.NEEDLE)

    def test_tags_decide_when_present(self) -> None:
        files = {**self.FILES, 'docs/upgrade-guide/v0.7.0/item/guide.md': 'x'}
        self.assertReports(run(files, None, TAGS), self.NEEDLE)

    def test_without_tags_only_a_directory_not_older_than_this_version_counts(self) -> None:
        for name, passes in (('v0.6.4', False), ('v0.7.0-rc.1', False), ('v0.7.0', True), ('v0.7.1', True), ('v0.10.0', True), ('notes', False)):
            with self.subTest(name=name):
                violations = run({**self.FILES, f'docs/upgrade-guide/{name}/item/guide.md': 'x'}, None, set())
                self.assertEqual(not any(self.NEEDLE in v for v in violations), passes, violations)

    def test_without_tags_a_plain_file_is_not_a_guide_directory(self) -> None:
        files = {**self.FILES, 'docs/upgrade-guide/v0.8.0': 'x'}
        self.assertReports(run(files, None, set()), self.NEEDLE)

    def test_released_version_still_needs_the_links(self) -> None:
        text = UPGRADED.replace(GUIDE_LINK, COMPARE)
        self.assertReports(run({'docs/release-notes/v0.7.0.md': text}, None, TAGS | {'v0.7.0'}), '要連到升級指南')


class BlastMention(Base):
    REMOVE = 'docs/release-notes/v0.7.0.md：沒有「## Blast Radius」，「Why」裡提到 Blast Radius 的那句要拿掉'

    def test_mention_without_the_section_is_rejected(self) -> None:
        link = f'[Blast Radius]({COMPARE})'
        for text in (
            WHY_BLAST + CHANGES + VERIFICATION,
            GOOD.replace(f'[比較]({COMPARE})', link),
        ):
            with self.subTest(text=text):
                self.assertEqual(check(text), [self.REMOVE])

    def test_mention_that_does_not_count_passes(self) -> None:
        for mention in ('`Blast Radius`', '[說明](https://example.com/Blast%20Radius)'):
            with self.subTest(mention=mention):
                self.assertEqual(check(GOOD.replace('幾件事。', f'幾件事。見{mention}。')), [])
        # 別段提到不管。
        self.assertEqual(check(WHY + '## What changed\n\n- 見 Blast Radius\n\n' + VERIFICATION), [])

    def test_section_present_without_a_guide_keeps_the_mention(self) -> None:
        violations = check(UPGRADED)
        self.assertNotIn(self.REMOVE, violations)
        self.assertReports(violations, '不相容變更要先寫升級指南')

    def test_missing_section_with_a_guide_only_asks_to_write_it(self) -> None:
        violations = check(WHY_BLAST + CHANGES + VERIFICATION, guide=True)
        self.assertEqual(
            violations, ['docs/release-notes/v0.7.0.md：有 docs/upgrade-guide/v0.6.5/，要寫「## Blast Radius」']
        )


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
        text = GOOD.replace(COMPARE, f'{REPO}/compare/v0.6.5...v0.7.0-rc.1')
        files = {'docs/release-notes/v0.7.0-rc.1.md': text}
        self.assertEqual(run(files, 'v0.7.0-rc.1'), [])
        self.assertEqual(run(files, None, set()), [])

    def test_tags_win_over_the_link_when_present(self) -> None:
        text = GOOD.replace(COMPARE, f'{REPO}/compare/v0.6.4...v0.7.0')
        self.assertReports(run({'docs/release-notes/v0.7.0.md': text}, None), f'網址整條是 {COMPARE}')

    def test_release_fails_without_tags(self) -> None:
        self.assertReports(run({'docs/release-notes/v0.7.0.md': GOOD}, tags=set()), 'checkout 要帶 tags')

    def test_without_tags_the_listing_takes_previous_from_the_link(self) -> None:
        files = {'docs/release-notes/v0.7.0.md': GOOD}
        self.assertEqual(run(files, None, set()), [])
        self.assertReports(run({**files, **GUIDE}, None, set()), '要寫「## Blast Radius」')
        for pair in (
            'v0.8.0...v0.7.0', 'v0.7.0...v0.7.0', 'v0.06.5...v0.7.0', 'v0.6.5...v0.7.0-rc.1', 'v0.6.5...v0.7.0.1',
            'v0.6.5...v0.7.0x',
        ):
            with self.subTest(pair=pair):
                text = GOOD.replace(COMPARE, f'{REPO}/compare/{pair}')
                self.assertReports(run({'docs/release-notes/v0.7.0.md': text}, None, set()), '要有行內連結')
        link = f'[比較]({COMPARE})'
        for text in (CHANGES, GOOD.replace(link, '沒有連結').replace('一個問題', link)):
            with self.subTest(text=text):
                self.assertReports(run({'docs/release-notes/v0.7.0.md': text}, None, set()), '要有行內連結')


ORIGINAL = Path(__file__).parent / 'fixtures/release_notes_original_v0.7.0.md'
REWRITE = ROOT / 'docs/release-notes/v0.7.0.md'
RULES = ('一條最多 3 句', '一句最多 50 字', '一句一件事', '不用內部詞', '英文詞要登記')
# (規則, 插進去的字, 訊息要有的開頭)。每一行的行首、行中、行尾各插一次。
INJECTIONS = (
    ('一條最多 3 句', '。甲。乙。丙。丁。', '這行有'),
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
    return check(scoped(content))


class Wording(Base):
    def test_original_v070_is_rejected(self) -> None:
        violations = check(ORIGINAL.read_text(encoding='utf-8'), guide=True)
        for rule in RULES[1:]:
            with self.subTest(rule=rule):
                self.assertReports(violations, f'違反「{rule}」')
        words = {re.search(r"'([^']+)'", v).group(1) for v in violations if '英文詞要登記' in v}
        self.assertEqual(words, {'home', 'session'})

    def test_rewrite_passes(self) -> None:
        self.assertEqual(check(REWRITE.read_text(encoding='utf-8'), guide=True), [])

    def test_every_line_of_the_rewrite_is_checked_by_every_rule(self) -> None:
        lines = REWRITE.read_text(encoding='utf-8').splitlines()
        # 帶比較連結的 `Why` 那一行也在裡面。
        self.assertIn(COMPARE, lines[2])
        self.assertEqual({rule for rule, _, _ in INJECTIONS}, set(RULES))
        for number, line in enumerate(lines, 1):
            for where, at in positions(line).items():
                for rule, injected, detail in INJECTIONS:
                    with self.subTest(number=number, where=where, injected=injected):
                        changed = [*lines[: number - 1], line[:at] + injected + line[at:], *lines[number:]]
                        violations = check('\n'.join(changed) + '\n', guide=True)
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
                self.assertReports(known(f'- 對話變少了{colon} 能開 4 條'), f'第 {AT} 行：違反「一句一件事」：「：」')

    def test_text_line_cannot_continue_the_line_above(self) -> None:
        folded = '違反「一條最多 3 句」：這行接在上一行後面'
        for content in ('- 甲。乙。丙。\n丁。', '甲\n乙', '- 甲\n乙  '):
            with self.subTest(content=content):
                self.assertReports(known(content), f'第 {AT + 1} 行：{folded}')
        for content in ('- 甲\n- 乙', '甲\n\n乙', '- 甲\n\n乙', '甲\n- 乙', '甲\n \n乙'):
            with self.subTest(content=content):
                self.assertEqual(known(content), [])
        # 緊接在標題後面不算折行。
        self.assertEqual(check(f'{HEAD}## Scope\n甲\n\n{VERIFICATION}'), [])
        for block in (WHY_BLAST, SCOPE, BLAST, VERIFICATION):
            with self.subTest(block=block):
                text = UPGRADED.replace(block, block.rstrip('\n') + '\n接上一行\n\n')
                self.assertReports(check(text, guide=True), folded)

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
                self.assertReports(known(f'- 甲{word}乙'), f'第 {AT} 行：違反「不用內部詞」：{word!r} 改寫成「{better}」')

    def test_english_words(self) -> None:
        for content in ('v0.6.5 和 v0.7.0-rc.1', '4GiB 的 Linux 主機', 'MCP server', 'Blast、Docker、GiB、Linux、MCP、Radius', 'cgroup、server、systemd、v1'):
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
        # 直接寫的網址不判（格式規則另外擋），後面接的中文照判。
        violations = known('見 https://example.com/home起動')
        self.assertReports(violations, "'起動'")
        self.assertFalse(any('英文詞要登記' in v for v in violations), violations)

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


def printed_help(flag: str = '-h') -> str:
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        assert main([flag]) == 0
    return out.getvalue()


class Help(unittest.TestCase):
    def test_sections_in_order_with_required_mark(self) -> None:
        for flag in ('-h', '--help'):
            with self.subTest(flag=flag):
                self.assertEqual(
                    re.findall(r'^  ## (.+?)（(.+?)）$', printed_help(flag), re.M),
                    [
                        ('Why', '一定要有'),
                        ('What changed', '一定要有'),
                        ('Scope', '沒內容就整段省略'),
                        ('Blast Radius', '沒內容就整段省略'),
                        ('Verification', '一定要有'),
                    ],
                )

    def test_wording_lists(self) -> None:
        text = printed_help()
        self.assertEqual(tuple(re.findall(r'^      (\S+) → (\S+)$', text, re.M)), INTERNAL_WORDS)
        self.assertIn('常見中文剛好含到的不算：直接回、繼續傳、持續傳、一起動、一起得。', text)
        self.assertIn('\n      Blast、cgroup、Docker、GiB、Linux、MCP、Radius、server、systemd、v1\n', text)

    def test_change_limit_follows_the_constant(self) -> None:
        # 段落表在載入時就組好字串，所以改原始碼裡的常數、另外載入一份。
        source = Path(check_release_notes.__file__).read_text(encoding='utf-8')
        self.assertIn('\nMAX_CHANGES = 10\n', source)
        module = types.ModuleType('changed')
        module.__file__ = check_release_notes.__file__
        exec(compile(source.replace('\nMAX_CHANGES = 10\n', '\nMAX_CHANGES = 74\n'), 'changed', 'exec'), module.__dict__)
        self.assertIn('最多 74 條', module.help_text())

    def test_removed_section_takes_its_mention_with_it(self) -> None:
        self.assertIn('沒有「## Blast Radius」時，Why 不能提到 Blast Radius', printed_help())

    def test_missing_guide_blocks_only_unreleased_versions_and_says_so(self) -> None:
        text = printed_help()
        for needle in (
            '沒有那個目錄時，還沒發出的版本不能寫。',
            '已經發出的版本照樣可以寫',
            '沒有 tags 時看 docs/upgrade-guide/ 有沒有版號不小於這一版的目錄。',
        ):
            with self.subTest(needle=needle):
                self.assertIn(needle, text)
        self.assertNotIn('沒有那個目錄就不能寫', text)

    def test_link_placeholders_match_the_tag_definition(self) -> None:
        text = printed_help()
        self.assertIn('/compare/<上一個 tag>...v<版號>', text)
        self.assertNotIn('v<上一個 tag>', text)

    def test_mention_in_code_does_not_count_and_both_places_say_so(self) -> None:
        violations = check(UPGRADED.replace('先看 Blast Radius', '先看 `Blast Radius`'), guide=True)
        self.assertEqual(len(violations), 1, violations)
        self.assertIn('行內 code 與連結網址裡的不算', violations[0])
        self.assertIn('行內 code 與連結網址裡的不算', printed_help())

    def test_marks_what_the_program_does_not_check(self) -> None:
        text = printed_help()
        self.assertIn('標「（人看）」的程式不擋', text)
        for needle in ('句尾附 PR 號', '附卡號', '內文用中文'):
            with self.subTest(needle=needle):
                line = next(line for line in text.splitlines() if needle in line)
                self.assertIn('（人看）', line)
        line = next(line for line in text.splitlines() if '不能提到 Blast Radius' in line)
        self.assertNotIn('（人看）', line)

    def test_follows_the_tables(self) -> None:
        module = check_release_notes
        with (
            mock.patch.object(module, 'SECTION_TABLE', (('Extra', False, ('新的一段。',)),)),
            mock.patch.object(module, 'BANNED', {'甲詞': '乙詞'}),
            mock.patch.object(module, 'ENGLISH', frozenset({'zzz'})),
            mock.patch.object(module, 'COMMON_PHRASES', ('丙丁',)),
            mock.patch.object(module, 'MAX_LINES', 71),
            mock.patch.object(module, 'MAX_SENTENCES', 72),
            mock.patch.object(module, 'MAX_SENTENCE_CHARS', 73),
        ):
            text = printed_help()
        for needle in (
            '  ## Extra（沒內容就整段省略）\n      新的一段。\n', '甲詞 → 乙詞', '\n      zzz\n', '不算：丙丁。',
            '71 行以內', '一條最多 72 句：一行最多 72 句', '一句最多 73 字',
        ):
            with self.subTest(needle=needle):
                self.assertIn(needle, text)
        self.assertNotIn('## Why', text)
        self.assertNotIn('起動', text)

    def test_failure_message_points_to_help(self) -> None:
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            self.assertEqual(main(['v999.0.0']), 1)
        self.assertIn('check_release_notes.py -h', out.getvalue())


class Repo(unittest.TestCase):
    def test_existing_notes(self) -> None:
        self.assertEqual(collect_violations(ROOT, release_tags(ROOT)), [])

    def test_handwritten_example(self) -> None:
        example = f'''## Why

這版讓對話清單好整理了，也修好附件沒有提示的問題。升級前先看 Blast Radius。完整清單見[v0.6.5 到 v0.7.0 的比較]({COMPARE})。

## What changed

- 對話清單可以依資料夾分組 (#1201, #1207)
- 修好附件超過上限時畫面沒有提示 (#1215)

## Scope

- 舊分頁要重新整理才看得到新的分組 (#1220)

## Blast Radius

- 先備份資料目錄，再照[升級指南]({GUIDE_LINK})和[〈升級與回滾〉]({ROLLBACK_LINK})升級。

## Verification

- 在測試機升級再退回過一次。沒有用 Docker 部署的主機試過。
'''
        self.assertEqual(check(example, guide=True), [])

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
