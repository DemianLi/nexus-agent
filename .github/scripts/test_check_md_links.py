"""check_md_links.py 的單元測試（#1537）：掃哪些檔、目標與錨點怎麼判。"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

from check_md_links import collect, github_slug, main
from testsupport import write

OPS = """# 操作

## 升級與回滾

```bash
# 不是標題
```

### 後台改清單：`plugin` 寫入口與變更紀錄

## 重複

## 重複

<a id="手寫錨點"></a>

> ## 引言標題

段落

    ## 縮排程式碼

>     # 引言裡的縮排程式碼
"""

BAD = '見 [沒有](nope.md)。\n'


def layout(places: dict[str, str]) -> str:
    rows = [{'pattern': pattern, 'kind': kind, 'holds': '測試'} for pattern, kind in places.items()]
    return json.dumps({'places': rows, 'known': {}}, ensure_ascii=False)


PLACES = {'third/*/*.md': '第三方', 'data/fixtures/**': '夾具', 'licenses/*.md': '授權'}


def build(test: unittest.TestCase, files: dict[str, str], links: dict[str, str] | None = None) -> Path:
    """files 相對於 repo 根；links 是「符號連結 → 它指的檔」，同樣相對於 repo 根。"""
    tmp = tempfile.TemporaryDirectory()
    test.addCleanup(tmp.cleanup)
    root = Path(tmp.name)
    write(root, {'docs/layout.json': layout(PLACES), **files})
    for rel, target in (links or {}).items():
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        os.symlink(os.path.relpath(root / target, path.parent), path)
    subprocess.run(['git', 'init', '-q'], cwd=root, check=True)
    subprocess.run(['git', 'add', '-A'], cwd=root, check=True)
    return root


def linked(link: str) -> list[str]:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        write(root, {'docs/a.md': f'# A\n\n## 變更\n\n見 {link}。\n', 'docs/ops.md': OPS, 'src/a.ts': ''})
        return collect(root, [Path('docs/a.md'), Path('docs/ops.md')])[2]


class Scope(unittest.TestCase):
    def scan(self, files: dict[str, str], links: dict[str, str] | None = None) -> tuple[list[str], list[str]]:
        root = build(self, files, links)
        paths, _, violations = collect(root)
        return [p.relative_to(root).as_posix() for p in paths], violations

    def test_every_tracked_markdown_is_scanned(self) -> None:
        files = {name: BAD for name in ('CONTRIBUTING.md', 'docs/.hidden/a.md', 'a/b/c/d/e.md', '文件 夾/中 文.md')}
        paths, violations = self.scan(files)
        self.assertEqual(paths, sorted(files))
        self.assertEqual(len(violations), len(files))

    def test_copied_and_made_up_markdown_is_not_scanned(self) -> None:
        files = {'README.md': '', 'third/lib/README.md': BAD, 'data/fixtures/x/a.md': BAD, 'licenses/L.md': BAD}
        self.assertEqual(self.scan(files), (['README.md'], []))

    def test_untracked_markdown_is_not_scanned(self) -> None:
        root = build(self, {'README.md': ''})
        write(root, {'references/up/a.md': BAD})
        self.assertEqual(collect(root)[2], [])

    def test_a_tracked_file_deleted_from_the_working_tree_is_skipped(self) -> None:
        root = build(self, {'README.md': '', 'gone.md': BAD})
        (root / 'gone.md').unlink()
        self.assertEqual(collect(root)[2], [])

    def test_symlink_to_same_file_is_scanned_once(self) -> None:
        paths, violations = self.scan({'README.md': BAD}, {'docs/README.md': 'README.md'})
        self.assertEqual(len(paths), 1)
        self.assertEqual(len(violations), 1)


class CommandLine(unittest.TestCase):
    def test_takes_a_root_and_a_file_scope(self) -> None:
        root = build(self, {'docs/a.md': '', 'docs/b.md': '[x](missing.md)\n'})
        self.assertEqual(main(['--root', str(root)]), 1)
        self.assertEqual(main(['--root', str(root), '--files', 'docs/a.md']), 0)
        self.assertEqual(main(['--root', str(root), '--files', 'docs/b.md']), 1)
        self.assertEqual(main(['--root', str(root), '--files', 'docs/none.md']), 1)

    def test_a_file_scope_needs_no_layout(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root, {'outer.md': '[x](nexus/docs/a.md)\n', 'nexus/docs/a.md': ''})
            self.assertEqual(main(['--root', str(root), '--files', 'outer.md']), 0)
            (root / 'nexus/docs/a.md').unlink()
            self.assertEqual(main(['--root', str(root), '--files', 'outer.md']), 1)

    def test_scanning_nothing_is_red(self) -> None:
        self.assertEqual(main(['--root', str(build(self, {'a.txt': ''}))]), 1)
        self.assertEqual(main(['--root', str(build(self, {'a.md': ''}))]), 0)

    def test_a_missing_layout_is_red(self) -> None:
        root = build(self, {'a.md': ''})
        (root / 'docs/layout.json').unlink()
        self.assertEqual(main(['--root', str(root)]), 1)


class Links(unittest.TestCase):
    def test_github_slug(self) -> None:
        self.assertEqual(github_slug('後台改清單：plugin 寫入口與變更紀錄'), '後台改清單plugin-寫入口與變更紀錄')
        self.assertEqual(github_slug('Showcase: web_fetch'), 'showcase-web_fetch')

    def test_resolving_links_pass(self) -> None:
        for link in (
            '[升級](ops.md#升級與回滾)',
            '[改清單](ops.md#後台改清單plugin-寫入口與變更紀錄)',
            '[第二個重複](ops.md#重複-1)',
            '[手寫](ops.md#手寫錨點)',
            '[引言裡的標題](ops.md#引言標題)',
            '[編碼](ops.md#%E5%8D%87%E7%B4%9A%E8%88%87%E5%9B%9E%E6%BB%BE)',
            '[查詢字串](ops.md?plain=1#升級與回滾)',
            '[原始碼](../src/a.ts#L1)',
            '[外部](https://example.com/x.md#nope)',
            '[根](/docs/nope.md)',
            '[協定相對](//example.com/nope.md)',
            '[本檔](#變更)',
            '`[程式碼裡](nope.md)`',
        ):
            with self.subTest(link=link):
                self.assertEqual(linked(link), [])

    def test_missing_target(self) -> None:
        violations = linked('[沒有](nope.md)')
        self.assertEqual(len(violations), 1)
        self.assertIn('docs/a.md：', violations[0])
        self.assertIn('不存在的檔案', violations[0])

    def test_missing_anchor(self) -> None:
        for link in (
            '[沒有](ops.md#不存在)',
            '[fence 裡的](ops.md#不是標題)',
            '[第三個重複](ops.md#重複-2)',
            '[縮排程式碼](ops.md#縮排程式碼)',
            '[引言裡的縮排程式碼](ops.md#引言裡的縮排程式碼)',
            '[本檔](#沒有這段)',
        ):
            with self.subTest(link=link):
                self.assertTrue(any('沒有這個錨點' in v for v in linked(link)))

    def test_link_definition_is_checked(self) -> None:
        self.assertTrue(any('不存在的檔案' in v for v in linked('[參考]\n\n[參考]: nope.md')))

    def test_references_is_checked_like_any_other_directory(self) -> None:
        for link in ('[dsh](../references/dsh/a.ts)', '[dsh](../references/dsh/README.md#nope)'):
            with self.subTest(link=link):
                self.assertTrue(any('不存在的檔案' in v for v in linked(link)))

    def test_link_inside_fence_is_not_checked(self) -> None:
        self.assertEqual(linked('下面\n\n```\n[不查](nope.md)\n```\n'), [])


if __name__ == '__main__':
    unittest.main()
