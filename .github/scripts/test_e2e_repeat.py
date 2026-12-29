from __future__ import annotations

import contextlib
import io
import json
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

    def test_only_a_listed_file(self) -> None:
        for file in ('', 'login', 'e2e', 'serve.ts', '../e2e/login.e2e.ts', 'gone.e2e.ts'):
            with self.subTest(file=file):
                self.assertEqual(self.run_main(file, '1'), 2)
                self.assertEqual(self.calls, [])


class Measure(unittest.TestCase):
    """embed.e2e.ts 借來當量測整套的開關（#4605）。假的 run 寫出 vitest 會寫的輸出與 JSON 報告。"""

    LOG = (
        '量測 build:lib=2000\n'
        'stdout | e2e/login.e2e.ts > 登入頁\n量測 起動 帳號一=100 帳號二=200 serve=900\n'
        '量測 起動 帳號一=300 帳號二=400 serve=1100\n量測 起動 帳號一=無 帳號二=無 serve=1000\n'
        ' \x1b[32m✓\x1b[39m e2e/login.e2e.ts \x1b[2m(9 tests)\x1b[22m 41234\x1b[2mms\x1b[22m\n'
        ' ❯ e2e/figure.e2e.ts (3 tests | 1 failed) 5000ms\n'
    )

    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.workers: list[str] = []
        self.lines: list[str] = []

    def measure(self, count: int, outcomes=(), **options) -> tuple[int, str]:
        planned = iter(outcomes)

        def run(command, cwd, env, log, timeout):
            self.workers.append(env['NEXUS_MEASURE_WORKERS'])
            code, failures = next(planned, (0, []))
            log.write_text(self.LOG, encoding='utf-8')
            if failures is not None:
                tests = [{'status': 'passed', 'fullName': '好的', 'failureMessages': []}]
                tests += [{'status': 'failed', 'fullName': name, 'failureMessages': [text]} for name, text in failures]
                results = [{'name': '/r/web/e2e/login.e2e.ts', 'status': 'failed' if failures else 'passed', 'message': '', 'assertionResults': tests}]
                path = next(part for part in command if part.startswith('--outputFile.json=')).split('=', 1)[1]
                Path(path).write_text(json.dumps({'testResults': results}), encoding='utf-8')
            return code

        with contextlib.redirect_stdout(io.StringIO()) as out:
            code = e2e_repeat.measure({}, count, self.lines.append, root=self.root, run=run, **options)
        return code, out.getvalue()

    def test_order_flips_each_round(self) -> None:
        self.assertEqual(self.measure(3)[0], 0)
        self.assertEqual(self.workers, list('123321123'))

    def test_lines(self) -> None:
        self.measure(1)
        self.assertRegex(self.lines[0], r'^量測 e2e 1 第1回 \d+\.\d 通過=1 紅=無 逐檔=login\.e2e\.ts:41\.2,figure\.e2e\.ts:5\.0 CPU=\d+%$')
        self.assertRegex(self.lines[1], r'^量測 建置 1 第1回 build:lib=2\.0 扣掉後=-?\d+\.\d$')
        self.assertEqual(self.lines[2], '量測 起動中位數（毫秒） 1 第1回 帳號一=200（2 次） 帳號二=300（2 次） serve=1000（3 次）')

    def test_red_keeps_going_and_prints_forty_lines(self) -> None:
        message = '\n'.join(f'行{number}' for number in range(1, 60))
        code, out = self.measure(1, [(0, []), (1, [('壞的', message)]), (0, [])])
        self.assertEqual(code, 1)
        self.assertEqual(self.workers, list('123'))
        self.assertIn('通過=1 紅=login.e2e.ts > 壞的 逐檔=', self.lines[3])
        self.assertIn('行40\n', out)
        self.assertNotIn('行41', out)

    def test_failure_without_a_red_test(self) -> None:
        """globalSetup 掛了，或 vitest 有沒接住的錯誤：沒有哪一條紅，也不能算綠。"""
        for failures in (None, []):
            with self.subTest(failures=failures):
                self.lines.clear()
                self.assertEqual(self.measure(1, [(1, failures)])[0], 1)
                self.assertIn('紅=整遍（exit 1）', self.lines[0])

    def test_tests_not_run_in_a_red_file_are_red(self) -> None:
        path = self.root / 'results.json'
        tests = [
            {'status': 'failed', 'fullName': '紅的', 'failureMessages': ['訊息']},
            {'status': 'skipped', 'fullName': '前置掛掉 沒跑到', 'failureMessages': []},
        ]
        file = {'name': '/r/a.e2e.ts', 'status': 'failed', 'message': '', 'assertionResults': tests}
        path.write_text(json.dumps({'testResults': [file]}), encoding='utf-8')
        passed, red = e2e_repeat.read_results(path, '前面\n⎯⎯ Failed Suites 1 ⎯⎯\nError: 前置錯誤')
        self.assertEqual(passed, 0)
        self.assertEqual([name for name, _ in red], ['a.e2e.ts > 紅的', 'a.e2e.ts > 前置掛掉 沒跑到（沒跑到）'])
        self.assertIn('前置錯誤', red[1][1])

    def test_stops_at_the_limit(self) -> None:
        code, _ = self.measure(2, [(0, []), (None, None)])
        self.assertEqual(code, 1)
        self.assertEqual(self.workers, list('12'))
        self.assertIn('停在 2 第1回', self.lines[-1])
        self.assertIn('跑完 1 遍', self.lines[-1])

    def test_no_time_left_starts_nothing(self) -> None:
        self.assertEqual(self.measure(1, limit=0)[0], 1)
        self.assertEqual(self.workers, [])

    def test_kills_the_whole_group_on_timeout(self) -> None:
        log = self.root / 'log'
        command = ['sh', '-c', 'sleep 60 & echo $!; wait']
        self.assertIsNone(e2e_repeat.run_pass(command, self.root, dict(os.environ), log, 0.5))
        pid = int(log.read_text(encoding='utf-8'))
        state = Path(f'/proc/{pid}/stat')
        self.assertTrue(not state.exists() or state.read_text().split()[2] == 'Z')

    def test_embed_file_switches_to_measuring(self) -> None:
        (self.root / 'web/e2e').mkdir(parents=True)
        (self.root / 'web/e2e/embed.e2e.ts').write_text('', encoding='utf-8')
        env = {'E2E_FILE': 'embed.e2e.ts', 'E2E_REPEAT': '4'}
        with contextlib.redirect_stdout(io.StringIO()), mock.patch('e2e_repeat.measure', return_value=0) as measure:
            self.assertEqual(e2e_repeat.main(env, root=self.root), 0)
        self.assertEqual(measure.call_args.args[1], 4)


if __name__ == '__main__':
    unittest.main()
