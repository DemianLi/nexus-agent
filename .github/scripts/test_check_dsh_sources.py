from __future__ import annotations

import contextlib
import io
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import check_dsh_sources as mod
from testsupport import commit, git, write


def row(**over: str) -> dict[str, str]:
    return {'nexus': 'web/a.ts', 'source': 'pkg/a.ts', 'sha': mod.UNKNOWN, 'mode': '照搬', **over}


class CommittedListTest(unittest.TestCase):
    def test_committed_list_is_well_formed_and_every_nexus_path_exists(self) -> None:
        self.assertEqual(mod.problems(mod.ROOT, mod.load(mod.ROOT)), [])


class ProblemsTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        write(self.root, {'web/a.ts': '', 'web/a..b.ts': '', 'web/sub/b.ts': ''})

    def test_accepted_rows(self) -> None:
        for case, rows in (
            ('路徑與 sha 都知道', [row(sha='0123abc')]),
            ('四十位 sha、改寫', [row(sha='a' * 40, mode='改寫')]),
            ('路徑未知', [row(source=mod.UNKNOWN)]),
            ('同一個檔兩個來源', [row(), row(source='pkg/b.ts')]),
            ('目錄', [row(source='pkg')]),
            ('檔名裡有兩個點', [row(nexus='web/a..b.ts')]),
            ('同一個來源、兩個 sha', [row(sha='0123abc'), row(sha='4567def')]),
        ):
            with self.subTest(case):
                self.assertEqual(mod.problems(self.root, rows), [])

    def test_rejected_rows(self) -> None:
        for case, rows in (
            ('nexus 路徑不存在', [row(nexus='web/gone.ts')]),
            ('nexus 路徑是目錄', [row(nexus='web')]),
            ('少一格', [{k: v for k, v in row().items() if k != 'sha'}]),
            ('多一格', [row(note='x')]),
            ('空字串', [row(source='')]),
            ('不是物件', ['web/a.ts']),
            ('四個欄名排成陣列', [list(row())]),
            ('絕對路徑', [row(source='/pkg/a.ts')]),
            ('跳出 repo', [row(source='pkg/../../a.ts')]),
            ('像選項', [row(source='--output=x')]),
            ('pathspec 魔法字', [row(source=':(top)pkg/a.ts')]),
            ('帶行號', [row(source='pkg/a.ts:12')]),
            ('sha 太短', [row(sha='0123ab')]),
            ('sha 是分支名', [row(sha='main')]),
            ('sha 超過 40 位', [row(sha='a' * 41)]),
            ('sha 尾巴有雜字', [row(sha='0123abcz')]),
            ('格子不是字串', [row(source=5)]),
            ('nexus 是絕對路徑', [row(nexus=str(self.root / 'web/a.ts'))]),
            ('nexus 路徑含 ..', [row(nexus='web/sub/../a.ts')]),
            ('搬法不在清單', [row(mode='抄')]),
            ('重複列', [row(), row()]),
        ):
            with self.subTest(case):
                self.assertEqual(len(mod.problems(self.root, rows)), 1)

    def test_check_mode_exit_code(self) -> None:
        for rows, expected in (([row()], 0), ([row(nexus='web/gone.ts')], 1), ([], 1), (5, 1)):
            with self.subTest(rows=rows):
                write(self.root, {mod.DATA: json.dumps({'rows': rows})})
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(mod.main(['--check'], root=self.root), expected)


class ReportTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.clone = Path(tmp.name)
        git(self.clone, 'init', '-q')
        self.first = commit(self.clone, {'pkg/a.ts': '1', 'pkg/b.ts': '1'}, '起點')
        self.fix = commit(self.clone, {'pkg/a.ts': '2'}, 'fix: 甲 | 乙')
        self.last = commit(self.clone, {'other.ts': '1'}, '無關')

    def test_lag_lists_only_commits_after_sha_that_touch_the_path(self) -> None:
        self.assertEqual([s for _, s in mod.lag(self.clone, self.last, 'pkg/a.ts', self.first[:7])], ['fix: 甲 | 乙'])
        self.assertEqual(mod.lag(self.clone, self.last, 'pkg/b.ts', self.first), [])
        self.assertEqual(mod.lag(self.clone, self.last, 'pkg/a.ts', self.fix), [])
        self.assertEqual(len(mod.lag(self.clone, self.last, 'pkg', self.first)), 1)

    def test_deleted_upstream_file_counts_as_lag(self) -> None:
        head = commit(self.clone, {'pkg/b.ts': None}, '刪掉')
        self.assertEqual([s for _, s in mod.lag(self.clone, head, 'pkg/b.ts', self.first)], ['刪掉'])

    def test_report_counts_and_table(self) -> None:
        rows = [
            row(sha=self.first),
            row(source='pkg/b.ts', sha=self.first),
            row(source=mod.UNKNOWN),
            row(source='pkg/c.ts'),
        ]
        table, broken = mod.report(rows, self.clone, 'HEAD')
        self.assertFalse(broken)
        self.assertIn('落後 1、沒落後 1、路徑或 sha 未知而沒比 2、比不出來 0', table)
        self.assertIn(f'| pkg/a.ts | {self.first} | 1 |', table)
        self.assertIn('甲 \\| 乙', table)
        self.assertNotIn('pkg/b.ts', table)

    def test_row_with_unknown_source_and_known_sha_is_not_compared(self) -> None:
        table, broken = mod.report([row(source=mod.UNKNOWN, sha=self.first)], self.clone, 'HEAD')
        self.assertFalse(broken)
        self.assertIn('路徑或 sha 未知而沒比 1、比不出來 0', table)

    def test_every_commit_after_sha_is_listed_newest_first(self) -> None:
        head = commit(self.clone, {'pkg/a.ts': '3'}, '第二次修')
        self.assertEqual([s for _, s in mod.lag(self.clone, head, 'pkg/a.ts', self.first)], ['第二次修', 'fix: 甲 | 乙'])
        table, _ = mod.report([row(sha=self.first)], self.clone, 'HEAD')
        self.assertIn(f'| pkg/a.ts | {self.first} | 2 |', table)

    def test_signature_output_setting_does_not_break_the_log(self) -> None:
        # 簽章行只有簽過的 commit 才印；用假的 gpg 讓 git 對一顆帶簽章的 commit 吐一行。
        write(self.clone, {'pkg/a.ts': '簽'})
        git(self.clone, 'add', 'pkg/a.ts')
        tree = git(self.clone, 'write-tree')
        signed = (
            f'tree {tree}\nparent {self.last}\nauthor t <t@t> 1 +0000\ncommitter t <t@t> 1 +0000\n'
            'gpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\n簽過的\n'
        )
        head = subprocess.run(
            ['git', '-C', str(self.clone), 'hash-object', '-t', 'commit', '-w', '--stdin'],
            input=signed, check=True, capture_output=True, text=True,
        ).stdout.strip()
        with tempfile.TemporaryDirectory() as tmp:
            gpg = Path(tmp) / 'gpg'
            gpg.write_text('#!/bin/sh\necho "gpg: 假簽章" >&2\nexit 1\n')
            gpg.chmod(0o755)
            git(self.clone, 'config', 'gpg.program', str(gpg))
            git(self.clone, 'config', 'log.showSignature', 'true')
            short = git(self.clone, 'rev-parse', '--short', head)
            self.assertEqual(mod.lag(self.clone, head, 'pkg/a.ts', self.fix), [(short, '簽過的')])

    def test_carriage_return_in_subject_stays_in_one_table_row(self) -> None:
        write(self.clone, {'pkg/a.ts': 'q'})
        git(self.clone, 'commit', '-q', '-a', '--cleanup=verbatim', '-m', 'aa\rbb')
        table, broken = mod.report([row(sha=self.fix)], self.clone, 'HEAD')
        self.assertFalse(broken)
        self.assertIn('| 1 |', table)
        self.assertIn('aa bb |', table)
        self.assertNotIn('\r', table)

    def test_brackets_in_path_are_not_a_glob(self) -> None:
        base = commit(self.clone, {'app/[id]/a.ts': '1', 'app/i/a.ts': '1'}, '兩個檔')
        head = commit(self.clone, {'app/i/a.ts': '2'}, '只動 i')
        self.assertEqual(mod.lag(self.clone, head, 'app/[id]/a.ts', base), [])

    def test_shallow_clone_is_refused(self) -> None:
        with tempfile.TemporaryDirectory() as parent:
            shallow = Path(parent) / 'shallow'
            subprocess.run(
                ['git', 'clone', '-q', '--depth', '1', self.clone.as_uri(), str(shallow)],
                check=True, capture_output=True,
            )
            with self.assertRaisesRegex(mod.SourcesError, '淺層'):
                mod.report([row()], shallow, 'HEAD')

    def test_rev_argument_reaches_the_report(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root, {'web/a.ts': '', mod.DATA: json.dumps({'rows': [row(sha=self.first)]})})
            with contextlib.redirect_stdout(io.StringIO()) as out:
                self.assertEqual(mod.main(['--clone', str(self.clone), '--rev', self.first], root=root), 0)
            self.assertIn('落後 0、沒落後 1', out.getvalue())

    def test_report_stops_at_rev(self) -> None:
        table, _ = mod.report([row(sha=self.first)], self.clone, self.first)
        self.assertIn('落後 0、沒落後 1', table)

    def test_report_flags_rows_it_cannot_compare(self) -> None:
        for case, bad in (('沒有這個 commit', row(sha='0' * 40)), ('那個版本沒有這個路徑', row(source='pkg/none.ts', sha=self.first))):
            with self.subTest(case):
                table, broken = mod.report([bad], self.clone, 'HEAD')
                self.assertTrue(broken)
                self.assertIn('比不出來 1', table)

    def test_clone_mode_exit_code(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            write(root, {'web/a.ts': ''})
            for case, rows, expected, printed in (
                ('比得出來', [row(sha=self.first)], 0, '落後 1'),
                ('有比不出來的列', [row(sha='0' * 40)], 1, '比不出來 1'),
                ('清單壞掉時不比', [row(nexus='web/gone.ts')], 1, '::error::web/gone.ts'),
            ):
                with self.subTest(case):
                    write(root, {mod.DATA: json.dumps({'rows': rows})})
                    with contextlib.redirect_stdout(io.StringIO()) as out:
                        self.assertEqual(mod.main(['--clone', str(self.clone)], root=root), expected)
                    self.assertIn(printed, out.getvalue())

    def test_inherited_git_dir_does_not_redirect_the_clone(self) -> None:
        with mock.patch.dict(os.environ, {'GIT_DIR': str(self.clone / 'elsewhere')}):
            self.assertEqual(len(mod.lag(self.clone, self.last, 'pkg/a.ts', self.first)), 1)

    def test_failed_log_is_not_reported_as_up_to_date(self) -> None:
        tree = git(self.clone, 'rev-parse', f'{self.fix}^{{tree}}')
        (self.clone / '.git/objects' / tree[:2] / tree[2:]).unlink()
        with self.assertRaises(mod.SourcesError):
            mod.lag(self.clone, self.last, 'pkg/a.ts', self.first)

    def test_blobless_clone_is_compared_without_fetching(self) -> None:
        with tempfile.TemporaryDirectory() as parent:
            git(self.clone, 'config', 'uploadpack.allowFilter', 'true')
            partial = Path(parent) / 'partial'
            subprocess.run(
                ['git', 'clone', '-q', '--no-checkout', '--filter=blob:none', self.clone.as_uri(), str(partial)],
                check=True, capture_output=True,
            )
            self.assertEqual(len(mod.lag(partial, self.last, 'pkg/a.ts', self.first)), 1)

    def test_bad_clone_or_rev(self) -> None:
        with tempfile.TemporaryDirectory() as empty:
            for clone, rev in ((Path(empty), 'HEAD'), (self.clone, 'nope')):
                with self.subTest(rev=rev), self.assertRaises(mod.SourcesError):
                    mod.report([row()], clone, rev)

    def test_clone_is_left_untouched(self) -> None:
        def snapshot() -> dict[str, tuple[int, bytes]]:
            return {
                str(p.relative_to(self.clone)): (p.stat().st_mtime_ns, p.read_bytes())
                for p in self.clone.rglob('*') if p.is_file()
            }

        before = snapshot()
        mod.report([row(sha=self.first)], self.clone, 'HEAD')
        self.assertEqual(snapshot(), before)

    def test_partial_clone_is_not_fetched(self) -> None:
        with tempfile.TemporaryDirectory() as parent:
            git(self.clone, 'config', 'uploadpack.allowFilter', 'true')
            partial = Path(parent) / 'partial'
            subprocess.run(
                ['git', 'clone', '-q', '--no-checkout', '--filter=tree:0', self.clone.as_uri(), str(partial)],
                check=True, capture_output=True,
            )
            objects = lambda: sorted(p.name for p in (partial / '.git/objects').rglob('*') if p.is_file())
            before = objects()
            _, broken = mod.report([row(sha=self.first)], partial, self.last)
            self.assertTrue(broken)
            self.assertEqual(objects(), before)


if __name__ == '__main__':
    unittest.main()
