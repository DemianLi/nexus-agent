from __future__ import annotations

import contextlib
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

import cargo_test_parallel as mod

SCRIPT = Path(mod.__file__).resolve()
GREEN = 'echo "test result: ok. 2 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out"\n'
RED = 'echo "assertion exploded"\necho "test result: FAILED. 1 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out"\nexit 101\n'
ARGS = ['--locked', '--workspace', '--no-fail-fast', '--features', 'test-hooks', '--target', 'some-musl']


class CargoTestParallel(unittest.TestCase):
    """拿假的 `cargo` 與 shell 寫的測試執行檔，從外面跑整支腳本。"""

    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.messages: list[dict] = []
        for name in ('bin', 'exe', 'ran', 'pkg', 'pkg/host'):
            (self.root / name).mkdir()

    def script(self, path: Path, body: str) -> Path:
        path.write_text('#!/bin/sh\n' + body, encoding='utf-8')
        path.chmod(0o755)
        return path

    def add(self, name: str, body: str = GREEN, package: str = 'pkg', test: bool = True, kind: str = 'test', target: str = '') -> None:
        exe = self.script(self.root / 'exe' / name, f'pwd > "{self.root}/ran/{name}"\n' + body)
        self.messages.append({
            'reason': 'compiler-artifact',
            'manifest_path': str(self.root / package / 'Cargo.toml'),
            'target': {'kind': [kind], 'name': target or name},
            'profile': {'test': test},
            'executable': str(exe),
        })

    def run_script(self, build: int = 0, doc: int = 0, noise: str = '') -> tuple[int, str]:
        listing = self.root / 'messages.json'
        listing.write_text(noise + ''.join(json.dumps(m) + '\n' for m in self.messages), encoding='utf-8')
        self.script(self.root / 'bin' / 'cargo', (
            f'echo "$*" >> "{self.root}/calls"\n'
            f'case "$2" in\n--no-run) cat "{listing}"; exit {build};;\n--doc) exit {doc};;\nesac\nexit 99\n'
        ))
        env = {**os.environ, 'PATH': f'{self.root}/bin:{os.environ["PATH"]}', 'PYTHONUTF8': '1', 'PYTHONUNBUFFERED': '1'}
        done = subprocess.run([sys.executable, str(SCRIPT), *ARGS], env=env, cwd=self.root, text=True, capture_output=True, timeout=60)
        return done.returncode, done.stdout + done.stderr

    def ran(self) -> set[str]:
        return {path.name for path in (self.root / 'ran').iterdir()}

    def test_green_run_reports_binaries_and_tests(self) -> None:
        for name in ('a', 'b', 'c', 'd', 'e', 'f'):
            self.add(name)
        code, output = self.run_script()
        self.assertEqual(code, 0, output)
        self.assertEqual(self.ran(), {'a', 'b', 'c', 'd', 'e', 'f'})
        self.assertIn('6/6 支執行檔，12 passed、0 failed、6 ignored', output)

    def test_both_cargo_calls_get_the_same_arguments(self) -> None:
        self.add('a')
        self.run_script()
        rest = ' '.join(ARGS)
        self.assertEqual(
            (self.root / 'calls').read_text(encoding='utf-8').splitlines(),
            [f'test --no-run --message-format=json-render-diagnostics {rest}', f'test --doc {rest}'],
        )

    def test_a_failing_test_is_red_prints_its_output_and_the_rest_still_run(self) -> None:
        self.add('bad', RED)
        for name in ('b', 'c', 'd', 'e', 'f'):
            self.add(name, 'sleep 0.2\n' + GREEN)
        code, output = self.run_script()
        self.assertEqual(code, 1, output)
        self.assertIn('assertion exploded', output)
        self.assertIn('::error::pkg/test/bad：exit 101', output)
        self.assertEqual(self.ran(), {'bad', 'b', 'c', 'd', 'e', 'f'})
        self.assertIn('test --doc', (self.root / 'calls').read_text(encoding='utf-8'), 'doctest 也照跑')

    def test_a_crashing_binary_is_red(self) -> None:
        crashes = {
            'signal': 'echo partial output\nkill -9 $$\n',
            'killed_after_the_result_line': GREEN + 'kill -9 $$\n',
            'exit_zero_without_a_result': 'echo partial output\nexit 0\n',
        }
        for name, body in crashes.items():
            with self.subTest(name):
                self.messages.clear()
                self.add(name, body)
                self.add('fine')
                code, output = self.run_script()
                self.assertEqual(code, 1, output)
                self.assertIn(f'::error::pkg/test/{name}：', output)
                self.assertNotIn('::error::pkg/test/fine', output)

    def test_a_binary_that_cannot_start_is_red_and_the_rest_still_run(self) -> None:
        self.add('gone')
        (self.root / 'exe' / 'gone').unlink()
        self.add('fine')
        code, output = self.run_script()
        self.assertEqual(code, 1, output)
        self.assertIn('::error::pkg/test/gone：起不來', output)
        self.assertEqual(self.ran(), {'fine'})

    def test_an_empty_list_is_red(self) -> None:
        self.add('fake_front', test=False, kind='example')
        code, output = self.run_script()
        self.assertEqual(code, 1, output)
        self.assertIn('沒有列出任何測試執行檔', output)
        self.assertEqual(self.ran(), set())

    def test_a_listed_binary_without_an_outcome_is_red(self) -> None:
        a, b = mod.Binary('a', '/a', '/'), mod.Binary('b', '/b', '/')
        outcome = mod.Outcome('', 0.0, None)
        self.assertEqual(mod.problems([a, b], {a: outcome}), ['b 沒跑到'])
        self.assertEqual(mod.problems([a, b], {a: outcome, b: outcome}), [])

    def test_a_failed_build_is_red_even_with_a_partial_list(self) -> None:
        self.add('a')
        code, output = self.run_script(build=101)
        self.assertEqual(code, 1, output)
        self.assertEqual(self.ran(), set())

    def test_a_failing_doctest_is_red(self) -> None:
        self.add('a')
        code, output = self.run_script(doc=101)
        self.assertEqual(code, 1, output)
        self.assertIn('::error::doctest 紅', output)

    def test_only_test_profile_executables_run(self) -> None:
        self.add('unit', kind='lib')
        self.add('fake_front', test=False, kind='example')
        self.add('nexus-host', test=False, kind='bin')
        self.add('library', kind='lib')
        self.messages[-1]['executable'] = None
        self.messages.append({'reason': 'build-finished', 'success': True})
        code, output = self.run_script(noise='proc macro 印的一行\n')
        self.assertEqual(code, 0, output)
        self.assertEqual(self.ran(), {'unit'})

    def test_each_binary_runs_in_its_package_root(self) -> None:
        self.add('spawner')
        self.add('tls', package='pkg/host')
        self.run_script()
        where = {path.name: path.read_text(encoding='utf-8').strip() for path in (self.root / 'ran').iterdir()}
        self.assertEqual(where, {'spawner': f'{self.root}/pkg', 'tls': f'{self.root}/pkg/host'})

    def test_four_run_at_once_and_never_five(self) -> None:
        """每支等到另外三支都開始才結束；第五支開始時，前面至少有一支已經結束。"""
        started, ended = self.root / 'started', self.root / 'ended'
        started.mkdir()
        ended.mkdir()
        body = (
            f'touch "{started}/$$"\n'
            f's=$(ls "{started}" | wc -l); e=$(ls "{ended}" | wc -l)\n'
            f'[ $((s - e)) -le 4 ] || echo OVERLAP\n'
            f'i=0; while [ "$(ls "{started}" | wc -l)" -lt 4 ]; do i=$((i+1)); [ $i -lt 100 ] || {{ echo ALONE; exit 1; }}; sleep 0.05; done\n'
            f'sleep 0.2\n{GREEN}touch "{ended}/$$"\n'
        )
        for index in range(9):
            self.add(f't{index}', body)
        code, output = self.run_script()
        self.assertEqual(code, 0, output)
        self.assertNotIn('OVERLAP', output)

    def test_supervisor_runs_with_nothing_beside_it(self) -> None:
        running = self.root / 'running'
        running.mkdir()
        body = f'touch "{running}/$$"\nsleep 0.2\n%s{GREEN}rm "{running}/$$"\n'
        for index in range(5):
            self.add(f't{index}', body % '')
        crowded = f'[ "$(ls "{running}" | wc -l)" = 1 ] || {{ echo CROWDED; exit 1; }}\n'
        self.add('supervisor', body % crowded)
        self.add('other', body % crowded, package='pkg/host', target='supervisor')
        self.add('t5', body % '')
        code, output = self.run_script()
        self.assertEqual(code, 0, output)
        self.assertIn('8/8 支執行檔', output)

    def rounds(self, limit: float = 60.0) -> list[str]:
        binaries = mod.test_binaries(''.join(json.dumps(m) + '\n' for m in self.messages))
        with contextlib.redirect_stdout(io.StringIO()) as out:
            mod.measure(binaries, limit)
        return out.getvalue().splitlines()

    def test_seven_more_rounds_alternate_and_never_change_the_result(self) -> None:
        """`supervisor` 旁邊有別支就紅：並排那四遍紅，單獨那三遍與決定紅綠的那一遍綠。"""
        running = self.root / 'running'
        running.mkdir()
        body = f'touch "{running}/$$"\n%srm "{running}/$$"\n%s'
        failure = '\n'.join(['---- crowded_test stdout ----', *(f'line {i}' for i in range(40)), '', '', 'failures:', '    crowded_test', '', 'test result: FAILED. 0 passed; 1 failed; 0 ignored;'])
        # 一直看到別支出現為止，最多 1 秒：兩支誰先開始都會撞上。
        crowded = (
            f'i=0; while [ $i -lt 20 ]; do i=$((i+1)); sleep 0.05\n'
            f'[ "$(ls "{running}" | wc -l)" = 1 ] || {{ rm "{running}/$$"; cat <<X\nfailures:\n\n{failure}\nX\nexit 101; }}\ndone\n'
        )
        self.add('t0', body % ('sleep 0.5\n', GREEN))
        self.add('supervisor', body % (crowded, GREEN))
        code, output = self.run_script()
        self.assertEqual(code, 0, output)
        self.assertNotIn('::error::', output)
        rows = [line for line in output.splitlines() if line.startswith('量測 ')]
        for index, (row, mode) in enumerate(zip(rows, mod.ROUNDS, strict=True), 1):
            red = 'supervisor::crowded_test' if mode == '並排' else '無'
            self.assertRegex(row, rf'^量測 {mode} {index} \d+\.\d supervisor=\d+\.\d 紅={red}$')
        self.assertEqual(output.count('\nline 29\n'), 4)
        self.assertNotIn('line 30', output)

    def test_a_red_run_is_not_measured(self) -> None:
        self.add('bad', RED)
        code, output = self.run_script()
        self.assertEqual(code, 1, output)
        self.assertNotIn('量測', output)

    def test_supervisor_starts_first_when_side_by_side(self) -> None:
        for name in ('host', 'a', 'b', 'c', 'd', 'supervisor'):
            self.add(name, f'echo {name} >> "{self.root}/order"\nsleep 0.2\n{GREEN}')
        order = self.root / 'order'
        self.assertEqual(len(self.rounds()), 7)
        first = order.read_text(encoding='utf-8').split()[:6]
        self.assertIn('supervisor', first[:4])
        self.assertEqual(set(first[4:]), {'c', 'd'})

    def test_a_binary_that_cannot_start_is_only_printed(self) -> None:
        self.add('gone')
        (self.root / 'exe' / 'gone').unlink()
        rows = [line for line in self.rounds() if line.startswith('量測 ')]
        self.assertEqual(len(rows), 7)
        self.assertRegex(rows[0], r' supervisor=無 紅=gone::（起不來：')

    def test_the_limit_stops_the_round_and_its_descendants(self) -> None:
        self.add('supervisor', f'sleep 321 &\necho $! > "{self.root}/child"\nwait\n')
        start = time.monotonic()
        lines = self.rounds(limit=1.0)
        self.assertLess(time.monotonic() - start, 20)
        self.assertRegex(lines[0], r'^量測 並排 1 \d+\.\d supervisor=\d+\.\d 紅=supervisor::（到了時間上限')
        self.assertTrue(lines[-1].startswith('量測停：'), lines)
        self.assertEqual(sum(line.startswith('量測 ') for line in lines), 1)
        child = (self.root / 'child').read_text(encoding='utf-8').strip()
        state = Path(f'/proc/{child}/stat')
        if Path('/proc/self/stat').exists():
            # 被 init 收走，或還是殭屍。
            self.assertTrue(not state.exists() or re.search(r'\) Z ', state.read_text(encoding='utf-8')), child)

    def test_named_binaries_exist(self) -> None:
        """改了測試檔名而沒改清單，`ALONE` 那支會悄悄回到同時跑。"""
        crate = SCRIPT.parents[2] / 'harness/native/sandbox-spawner'
        for name in (*mod.ALONE, *mod.SLOWEST_FIRST):
            self.assertTrue(any((crate / folder / f'{name}.rs').is_file() for folder in ('tests', 'host/tests')), name)

    def test_a_leftover_child_does_not_hold_the_run(self) -> None:
        self.add('leaky', 'sleep 90 &\n' + GREEN)
        code, output = self.run_script()
        self.assertEqual(code, 0, output)
        self.assertIn('1/1 支執行檔', output)

    def test_every_line_stays_whole_while_four_print(self) -> None:
        for index in range(120):
            self.add(f't{index}')
        code, output = self.run_script()
        self.assertEqual(code, 0, output)
        lines = output.splitlines()
        self.assertEqual(sum(line.startswith('開始 ') for line in lines), 120)
        self.assertEqual(sum(line.startswith('::group::綠 ') for line in lines), 120)
        self.assertEqual(lines.count('::endgroup::'), 120)

    def test_the_slowest_start_first(self) -> None:
        for name in ('a', 'mcp_sse_resume', 'host'):
            self.add(name)
        listing = ''.join(json.dumps(m) + '\n' for m in self.messages)
        self.assertEqual([b.name for b in mod.test_binaries(listing)], ['pkg/test/host', 'pkg/test/mcp_sse_resume', 'pkg/test/a'])


if __name__ == '__main__':
    unittest.main()
