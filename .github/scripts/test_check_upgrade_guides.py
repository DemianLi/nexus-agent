"""check_upgrade_guides.py 的單元測試（#1537）：路徑、frontmatter、段落，以及版本目錄要是已存在的 tag。"""

from __future__ import annotations

import re
import shlex
import tempfile
import unittest
from pathlib import Path

from check_upgrade_guides import ROOT, collect_violations
from testsupport import commit, git, write

TAGS = {'v0.5.19'}

GOOD = """---
kind: upgrade-guide
description: 舊的 cordis.patch.yml 第一次啟動時遷進變更紀錄。
---

# 插件設定改存在變更紀錄

## 變更

舊版讀 home 的 `cordis.patch.yml`。

## 遷移

1. 停 serve。
2. 起新版，確認啟動輸出有遷移那一行：

   ```bash
   # 這行在 code block 裡，不是標題
   grep 遷進 serve.log
   ```

### 補充

三級標題不算。
"""


def tree(files: dict[str, str], tags: set[str] = TAGS) -> list[str]:
    """files 放在 docs/upgrade-guide 底下。"""
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        write(root / 'docs/upgrade-guide', files)
        return collect_violations(root, tags)


def guide(text: str) -> list[str]:
    return tree({'v0.5.19/plugin-journal-migration/guide.md': text})


class Paths(unittest.TestCase):
    def test_good_sample_passes(self) -> None:
        self.assertEqual(guide(GOOD), [])

    def test_no_version_directory_fails_and_says_how_to_restore(self) -> None:
        expected = [
            'docs/upgrade-guide 底下一個版本目錄都沒有。撤回的是唯一一份指南時，在同一張 PR 把上一版的目錄放回來。'
            '`v<上一版>` 是剛刪掉的那個版本目錄的前一個目錄，不是最近一個 tag：'
            '`git log -1 --diff-filter=D --format=%H -- docs/upgrade-guide/v<上一版>` 找出刪掉它的 commit，'
            '再 `git checkout <那個 commit>^ -- docs/upgrade-guide/v<上一版>/`。不要從標籤取，標籤裡那份的連結是舊的'
        ]
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(collect_violations(Path(tmp), TAGS), expected)
        self.assertEqual(tree({}), expected)
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / 'docs/upgrade-guide/v0.5.19').mkdir(parents=True)
            self.assertEqual(collect_violations(Path(tmp), TAGS), expected)

    def test_only_misnamed_files_do_not_ask_to_restore(self) -> None:
        violations = tree({'v0.5.19/New_Item/guide.md': GOOD})
        self.assertEqual(len(violations), 1, violations)
        self.assertIn('只放 v<semver>', violations[0])

    def test_bad_path_shapes(self) -> None:
        for rel in (
            '0.5.19/item/guide.md',
            'v0.5/item/guide.md',
            'v0.5.19/Item_Name/guide.md',
            'v0.5.19/item/README.md',
            'v0.5.19/guide.md',
            'v0.5.19/item/sub/guide.md',
        ):
            with self.subTest(rel=rel):
                self.assertTrue(any('只放 v<semver>' in v for v in tree({rel: GOOD})))

    def test_extra_file_beside_guide(self) -> None:
        violations = tree({'v0.5.19/item/guide.md': GOOD, 'v0.5.19/item/notes.md': '筆記'})
        self.assertEqual(len(violations), 1)
        self.assertIn('v0.5.19/item/notes.md', violations[0])

    def test_version_directory_must_be_existing_tag(self) -> None:
        violations = tree({'v0.0.0/item/guide.md': GOOD})
        self.assertEqual(len(violations), 1)
        self.assertIn('沒有這個 tag', violations[0])


class Frontmatter(unittest.TestCase):
    def test_missing(self) -> None:
        self.assertTrue(any('frontmatter' in v for v in guide(GOOD.split('---\n', 2)[2])))

    def test_extra_key(self) -> None:
        bad = GOOD.replace('kind: upgrade-guide\n', 'kind: upgrade-guide\nversion: v0.5.19\n')
        self.assertTrue(any('鍵要恰好是' in v for v in guide(bad)))

    def test_wrong_kind(self) -> None:
        self.assertTrue(any('kind 要是' in v for v in guide(GOOD.replace('kind: upgrade-guide', 'kind: guide'))))

    def test_empty_or_non_string_description(self) -> None:
        line = 'description: 舊的 cordis.patch.yml 第一次啟動時遷進變更紀錄。'
        for value in ('description:', "description: ''", 'description: 42', 'description: true'):
            with self.subTest(value=value):
                self.assertTrue(any('description' in v for v in guide(GOOD.replace(line, value))))

    def test_duplicate_key(self) -> None:
        bad = GOOD.replace('kind: upgrade-guide\n', 'kind: upgrade-guide\nkind: upgrade-guide\n')
        self.assertTrue(any('重複' in v for v in guide(bad)))

    def test_multi_line_value(self) -> None:
        bad = GOOD.replace('kind: upgrade-guide\n', 'kind: upgrade-guide\n  continued\n')
        self.assertTrue(any('單行' in v for v in guide(bad)))

    def test_plain_value_yaml_would_not_read_as_this_string(self) -> None:
        line = 'description: 舊的 cordis.patch.yml 第一次啟動時遷進變更紀錄。'
        for value in ('[a, b]', '{a: b}', '&x 錨點', '*x', '!!str 標籤', '| 區塊', '> 摺疊', '- 清單', '舊的: 新的', '結尾冒號:', '說明 #註解', '`反引號'):
            with self.subTest(value=value):
                self.assertTrue(any('請加引號' in v for v in guide(GOOD.replace(line, f'description: {value}'))))

    def test_plain_value_that_yaml_reads_as_is(self) -> None:
        line = 'description: 舊的 cordis.patch.yml 第一次啟動時遷進變更紀錄。'
        for value in ('a:b 沒有空白的冒號', 'C# 前面沒有空白的井號', '-1 天', "'舊的: 新的'", '"說明 #不是註解"'):
            with self.subTest(value=value):
                self.assertEqual(guide(GOOD.replace(line, f'description: {value}')), [])


class OnlyLatest(unittest.TestCase):
    def test_two_version_directories_fail_and_name_the_older_one(self) -> None:
        violations = tree({'v0.6.4/item/guide.md': GOOD, 'v0.5.19/item/guide.md': GOOD}, {'v0.5.19', 'v0.6.4'})
        self.assertEqual(
            violations,
            [
                'docs/upgrade-guide 只留最新一版，現在有 v0.5.19、v0.6.4：在同一張 PR 刪掉較舊的 docs/upgrade-guide/v0.5.19/。'
                '刪之前跑 `git diff --stat v0.6.4 -- :/docs/upgrade-guide/v0.5.19/`：沒有輸出就照刪；'
                '列出的檔是跟 `v0.6.4` 標籤不一樣的，標籤裡沒有的指南與內容搬進 docs/upgrade-guide/v0.6.4/，只有連結不同的不用搬。'
                '舊的指南到 Release 的 tag 裡看'
            ],
        )

    def test_compare_command_lists_every_older_directory(self) -> None:
        files = {f'{v}/item/guide.md': GOOD for v in ('v0.6.3', 'v0.6.4', 'v0.6.5')}
        violations = tree(files, {'v0.6.3', 'v0.6.4', 'v0.6.5'})
        self.assertEqual(len(violations), 1, violations)
        self.assertIn('`git diff --stat v0.6.5 -- :/docs/upgrade-guide/v0.6.3/ :/docs/upgrade-guide/v0.6.4/`', violations[0])

    def test_compare_command_typed_inside_docs_lists_what_the_tag_lacks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            git(root, 'init', '-q')
            commit(root, {'docs/upgrade-guide/v0.5.19/old/guide.md': GOOD})
            git(root, 'tag', 'v0.6.4')
            commit(root, {'docs/upgrade-guide/v0.5.19/late/guide.md': GOOD, 'docs/upgrade-guide/v0.6.4/item/guide.md': GOOD})
            violations = collect_violations(root, {'v0.5.19', 'v0.6.4'})
            command = re.search(r'`(git diff --stat [^`]*)`', violations[0]).group(1)
            listed = git(root / 'docs', *shlex.split(command)[1:])
        self.assertIn('late/guide.md', listed)
        self.assertNotIn('old/guide.md', listed)

    def test_release_doc_gives_the_same_advice(self) -> None:
        text = (ROOT / 'docs/development/release.md').read_text(encoding='utf-8')
        self.assertIn('-- :/docs/upgrade-guide/<舊目錄>/`', text)
        self.assertIn('只有連結不同的不用搬', text)

    def test_older_is_by_version_not_by_text(self) -> None:
        violations = tree({'v0.6.9/item/guide.md': GOOD, 'v0.6.10/item/guide.md': GOOD}, {'v0.6.9', 'v0.6.10'})
        self.assertEqual(len(violations), 1)
        self.assertIn('刪掉較舊的 docs/upgrade-guide/v0.6.9/。', violations[0])

    def test_stray_file_does_not_count_as_a_version(self) -> None:
        violations = tree({'v0.5.19/item/guide.md': GOOD, 'v0.5/item/guide.md': GOOD})
        self.assertFalse(any('只留最新一版' in v for v in violations), violations)

    def test_one_version_with_several_guides_passes(self) -> None:
        self.assertEqual(tree({'v0.5.19/one/guide.md': GOOD, 'v0.5.19/two/guide.md': GOOD}), [])


class Sections(unittest.TestCase):
    def test_reversed_order(self) -> None:
        bad = GOOD.replace('## 變更', '## TMP').replace('## 遷移', '## 變更').replace('## TMP', '## 遷移')
        self.assertTrue(any('標題要是' in v for v in guide(bad)))

    def test_extra_second_level(self) -> None:
        self.assertTrue(any('標題要是' in v for v in guide(GOOD + '\n## 備註\n\n多一段。\n')))

    def test_missing_section(self) -> None:
        self.assertTrue(any('標題要是' in v for v in guide(GOOD.replace('## 遷移', '### 遷移'))))

    def test_title_must_come_first(self) -> None:
        self.assertTrue(any('標題要是' in v for v in guide(GOOD.replace('# 插件設定改存在變更紀錄\n', ''))))

    def test_setext_heading_counts(self) -> None:
        self.assertTrue(any('標題要是' in v for v in guide(GOOD + '\n備註\n---\n')))

    def test_heading_inside_fence_or_quote_is_not_heading(self) -> None:
        self.assertEqual(guide(GOOD + '\n~~~\n## 不是標題\n~~~\n\n> ## 引言裡的也不是\n'), [])

    def test_heading_inside_html_comment_is_not_heading(self) -> None:
        self.assertEqual(guide(GOOD + '\n<!--\n## 註解裡的不是標題\n-->\n'), [])
        self.assertEqual(guide(GOOD + '\n<!-- 同一行開頭\n## 註解裡的不是標題 -->\n'), [])

    def test_heading_inside_list_item_is_not_top_level(self) -> None:
        for item in ('- 項目\n\n  ## 項目裡的\n', '3. 項目\n\n   ## 項目裡的\n', '- 項目\n  ## 項目裡的\n', '-\n  ## 空項目裡的\n'):
            with self.subTest(item=item):
                self.assertEqual(guide(GOOD + '\n' + item), [])

    def test_list_ends_before_unindented_heading(self) -> None:
        for tail in ('- 項目\n## 備註\n', '- 項目\n\n## 備註\n', '- 項目\n延續行\n\n備註\n===\n', '1. 項目\n\n   續\n\n## 備註\n'):
            with self.subTest(tail=tail):
                self.assertTrue(any('標題要是' in v for v in guide(GOOD + '\n' + tail)))

    def test_thematic_break_is_not_heading(self) -> None:
        self.assertEqual(guide(GOOD + '\n***\n\n- - -\n'), [])
        # `- - -` 是分隔線、不開清單，下一行縮兩格的 `##` 仍是頂層標題。
        self.assertTrue(any('標題要是' in v for v in guide(GOOD + '\n- - -\n  ## 備註\n')))


if __name__ == '__main__':
    unittest.main()
