from __future__ import annotations

import contextlib
import io
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import e2e_repeat


class E2eRepeat(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        (self.root / 'web/e2e').mkdir(parents=True)
        for name in ('embed.e2e.ts', 'login.e2e.ts', 'serve.ts'):
            (self.root / 'web/e2e' / name).write_text('', encoding='utf-8')
        self.summary = self.root / 'summary.md'
        self.calls: list[list[str]] = []

    def run_main(self, file: str, repeat: str, codes: tuple[int, ...] = ()) -> int:
        results = iter(codes)

        def run(command, cwd):
            self.calls.append(command)
            return SimpleNamespace(returncode=next(results, 0))

        env = {'E2E_FILE': file, 'E2E_REPEAT': repeat, 'GITHUB_STEP_SUMMARY': str(self.summary)}
        with contextlib.redirect_stdout(io.StringIO()):
            return e2e_repeat.main(env, root=self.root, run=run)

    def test_all_green(self) -> None:
        self.assertEqual(self.run_main('login.e2e.ts', '2', (0, 0)), 0)
        command = ['pnpm', '--filter', '@nexus/web', '--fail-if-no-match', 'run', 'test:e2e', 'e2e/login.e2e.ts']
        self.assertEqual(self.calls, [command, command])
        self.assertIn('共 2 次：綠 2、紅 0\n', self.summary.read_text(encoding='utf-8'))

    def test_keeps_going_after_red(self) -> None:
        self.assertEqual(self.run_main('login.e2e.ts', '3', (0, 1, 0)), 1)
        self.assertEqual(len(self.calls), 3)
        text = self.summary.read_text(encoding='utf-8')
        self.assertIn('| 2 | 紅（exit 1） |', text)
        self.assertIn('共 3 次：綠 2、紅 1（第 2 次）', text)

    def test_repeat_bounds(self) -> None:
        self.assertEqual(self.run_main('login.e2e.ts', '50', (0,) * 50), 0)
        self.assertEqual(len(self.calls), 50)
        for repeat in ('0', '51', '-1', '2.5', '', 'ten', '1_0', '+3', ' 3'):
            with self.subTest(repeat=repeat):
                self.calls.clear()
                self.assertEqual(self.run_main('login.e2e.ts', repeat), 2)
                self.assertEqual(self.calls, [])

    def test_without_summary_file(self) -> None:
        env = {'E2E_FILE': 'login.e2e.ts', 'E2E_REPEAT': '1'}
        self.addCleanup(os.chdir, os.getcwd())
        os.chdir(self.root)
        before = sorted(self.root.rglob('*'))
        with contextlib.redirect_stdout(io.StringIO()), mock.patch('e2e_repeat.open', create=True) as opened, mock.patch('io.open') as path_opened:
            code = e2e_repeat.main(env, root=self.root, run=lambda command, cwd: SimpleNamespace(returncode=0))
        self.assertEqual(code, 0)
        opened.assert_not_called()
        path_opened.assert_not_called()
        self.assertEqual(sorted(self.root.rglob('*')), before)

    def test_embed_is_the_measuring_switch(self) -> None:
        with mock.patch('measure_e2e.variants', return_value=1) as variants:
            self.assertEqual(self.run_main('embed.e2e.ts', '3'), 1)
        self.assertEqual(variants.call_args.args[0], 3)
        self.assertEqual(self.calls, [])

    def test_only_a_listed_file(self) -> None:
        for file in ('', 'login', 'e2e', 'serve.ts', '../e2e/login.e2e.ts', 'gone.e2e.ts'):
            with self.subTest(file=file):
                self.assertEqual(self.run_main(file, '1'), 2)
                self.assertEqual(self.calls, [])


if __name__ == '__main__':
    unittest.main()
