from __future__ import annotations

import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import e2e_repeat


class E2eRepeat(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        (self.root / e2e_repeat.SPAWNER).mkdir(parents=True)
        (self.root / e2e_repeat.SPAWNER / 'rust-toolchain.toml').write_text('[toolchain]\nchannel = "1.0.0"\n', encoding='utf-8')
        self.calls: list[tuple[list[str], dict[str, str]]] = []

    def run_main(self, file: str, repeat: str, passes: tuple = (), fail: str = '') -> tuple[int, str]:
        planned = iter(passes)

        def run(command, cwd, env):
            self.calls.append((command, env))
            if command[0].endswith('install-musl-debs.sh'):
                Path(env['GITHUB_ENV']).write_text('CC_x=musl-gcc\n', encoding='utf-8')
            if command[0] != 'pnpm':
                return SimpleNamespace(returncode=int(command[0] == fail))
            code, files = next(planned, (0, []))
            if files is not None:
                path = command[-1].split('=', 1)[1]
                Path(path).write_text(json.dumps({'testResults': files}), encoding='utf-8')
            return SimpleNamespace(returncode=code)

        with contextlib.redirect_stdout(io.StringIO()) as out:
            code = e2e_repeat.main({'E2E_FILE': file, 'E2E_REPEAT': repeat}, root=self.root, run=run)
        return code, out.getvalue()

    def test_single_runs_the_whole_suite_and_keeps_going(self) -> None:
        green = {'name': '/r/a.e2e.ts', 'status': 'passed', 'assertionResults': [{'status': 'passed', 'fullName': '好'}]}
        red = {'name': '/r/b.e2e.ts', 'status': 'failed', 'assertionResults': [{'status': 'failed', 'fullName': '壞'}]}
        hook = {'name': '/r/c.e2e.ts', 'status': 'failed', 'assertionResults': []}
        code, out = self.run_main('login.e2e.ts', '4', ((0, [green]), (1, [green, red, hook]), (1, None), (0, [green])))
        self.assertEqual(code, 1)
        self.assertEqual(len(self.calls), 4)
        command, env = self.calls[0]
        self.assertEqual(command[:7], ['pnpm', '--filter', '@nexus/web', '--fail-if-no-match', 'run', 'test:e2e', '--reporter=default'])
        self.assertNotIn('NEXUS_E2E_PROCESS_MODEL', env)
        self.assertRegex(out, r'第 1 遍 \d+ 秒 通過=1 紅=無')
        self.assertRegex(out, r'第 2 遍 \d+ 秒 通過=1 紅=b\.e2e\.ts > 壞｜c\.e2e\.ts（整檔）')
        self.assertRegex(out, r'第 3 遍 \d+ 秒 通過=0 紅=整遍（exit 1）')
        self.assertIn('共 4 遍：綠 2、紅 2（第 2、3 遍）', out)

    def test_per_thread_builds_the_supervisor_first(self) -> None:
        self.assertEqual(self.run_main('embed.e2e.ts', '2')[0], 0)
        self.assertEqual([command[0].split('/')[-1] for command, _ in self.calls], ['rustup', 'install-musl-debs.sh', 'cargo', 'pnpm', 'pnpm'])
        self.assertEqual(self.calls[2][1]['CC_x'], 'musl-gcc')
        env = self.calls[-1][1]
        self.assertEqual(env['NEXUS_E2E_PROCESS_MODEL'], 'per-thread')
        self.assertEqual(env['NEXUS_E2E_COMPOSITION'], '1')
        self.assertTrue(env['NEXUS_SUPERVISOR_BIN'].endswith('-unknown-linux-musl/release/nexus-supervisor'))

    def test_build_failure_runs_nothing(self) -> None:
        self.assertEqual(self.run_main('embed.e2e.ts', '2', fail='cargo')[0], 2)
        self.assertNotIn('pnpm', [command[0] for command, _ in self.calls])

    def test_bad_input(self) -> None:
        for file, repeat in (('figure.e2e.ts', '1'), ('', '1'), ('login.e2e.ts', '0'), ('login.e2e.ts', '51'), ('login.e2e.ts', 'x')):
            with self.subTest(file=file, repeat=repeat):
                self.assertEqual(self.run_main(file, repeat)[0], 2)
                self.assertEqual(self.calls, [])


if __name__ == '__main__':
    unittest.main()
