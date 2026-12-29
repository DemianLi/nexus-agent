from __future__ import annotations

import contextlib
import io
import re
import unittest
from unittest import mock

import measure_e2e

NAMES = [f't{n:02}' for n in range(measure_e2e.VARIANT_TESTS)]


class Clock:
    def __init__(self) -> None:
        self.now = 0.0

    def __call__(self) -> float:
        return self.now


class FakeRun:
    """假的 `measure`：每遍花固定秒數，超過給的時限就算逾時。"""

    def __init__(self, clock: Clock, seconds: float, code: int = 0, names=lambda name: NAMES) -> None:
        self.clock, self.seconds, self.code, self.names = clock, seconds, code, names
        self.calls: list[tuple[str, tuple[str, ...], dict[str, str]]] = []

    def __call__(self, name, cwd, args, timeout, env):
        self.calls.append((name, args, env))
        self.clock.now += min(self.seconds, timeout)
        code = None if self.seconds > timeout else self.code
        return measure_e2e.Result(min(self.seconds, timeout), code, self.names(name))


def quietly(call):
    with contextlib.redirect_stdout(io.StringIO()) as out:
        value = call()
    return value, out.getvalue()


class Extras(unittest.TestCase):
    def run_extras(self, seconds: float, code: int = 0):
        clock = Clock()
        run = FakeRun(clock, seconds, code)
        _, out = quietly(lambda: measure_e2e.extras({}, run=run, clock=clock))
        return run, clock, out

    def test_order(self) -> None:
        run, _, _ = self.run_extras(60)
        self.assertEqual([name[:7] for name, _, _ in run.calls], ['harness'] * 2 + ['per-thr'] * 2 + ['harness'] * 2)
        self.assertEqual([env.get('NEXUS_MEASURE_WORKERS') for _, _, env in run.calls], [None, None, '3', '2', None, None])
        self.assertEqual(['--maxWorkers=2' in args for _, args, _ in run.calls], [False, True, False, False, False, True])

    def test_red_does_not_stop_the_rest(self) -> None:
        self.assertEqual(len(self.run_extras(60, code=1)[0].calls), 6)

    def test_never_past_the_cap(self) -> None:
        for seconds in (300, 420, 1000, 5000):
            with self.subTest(seconds=seconds):
                _, clock, out = self.run_extras(seconds)
                self.assertLessEqual(clock.now, measure_e2e.EXTRA_SECONDS - measure_e2e.GRACE)
                self.assertIn('量測-停', out)

    def test_harness_files_match_the_workflow(self) -> None:
        text = (measure_e2e.ROOT / '.github/workflows/ci.yml').read_text(encoding='utf-8')
        job = text[text.index('\n  e2e-per-thread:') : text.index('\n  e2e-native:')]
        steps = re.findall(r'exec vitest run (\S+) (--testTimeout=\d+)', job)
        self.assertEqual([file for file, _ in steps], list(measure_e2e.HARNESS_FILES))
        self.assertEqual({timeout for _, timeout in steps}, {measure_e2e.HARNESS_ARGS[-1]})


class Variants(unittest.TestCase):
    def run_variants(self, rounds: int, seconds: float = 60, **options):
        clock = Clock()
        run = FakeRun(clock, seconds, **options)
        code, out = quietly(lambda: measure_e2e.variants(rounds, {}, run=run, clock=clock))
        return code, run, clock, out

    def test_alternates_the_order(self) -> None:
        code, run, _, _ = self.run_variants(2)
        self.assertEqual(code, 0)
        order = [name.split()[0] for name, _, _ in run.calls]
        self.assertEqual(order[:4], list(measure_e2e.VARIANTS))
        self.assertEqual(order[4:], order[:4][::-1])
        self.assertEqual({env['NEXUS_MEASURE_WORKERS'] for _, _, env in run.calls}, {'3'})

    def test_red(self) -> None:
        code, run, _, _ = self.run_variants(1, code=1)
        self.assertEqual((code, len(run.calls)), (1, 4))

    def test_other_tests_ran(self) -> None:
        for names in (NAMES[:-1], [*NAMES[:-1], '別條']):
            with self.subTest(count=len(names)):
                code, _, _, out = self.run_variants(1, names=lambda name, names=names: names if '拆檔' in name else NAMES)
                self.assertEqual(code, 1)
                self.assertIn('不一樣', out)

    def test_never_past_the_cap(self) -> None:
        _, _, clock, out = self.run_variants(50, seconds=700)
        self.assertLessEqual(clock.now, measure_e2e.VARIANT_SECONDS - measure_e2e.GRACE)
        self.assertIn('量測-停', out)


class Main(unittest.TestCase):
    PER_THREAD = {'NEXUS_E2E_PROCESS_MODEL': 'per-thread'}

    def test_other_jobs_just_exec_vitest(self) -> None:
        for args, env in (([], {}), ([], {'NEXUS_E2E_AGENT_LOOP': 'native'}), (['e2e/login.e2e.ts'], self.PER_THREAD)):
            with self.subTest(args=args, env=env), mock.patch('os.execvpe', side_effect=SystemExit) as execute:
                with self.assertRaises(SystemExit):
                    measure_e2e.main(args, env)
                execute.assert_called_once_with('vitest', ['vitest', 'run', '--config', 'vitest.e2e.config.ts', *args], env)

    def run_main(self, code: int, extras):
        result = measure_e2e.Result(1, code)
        with mock.patch.object(measure_e2e, 'measure', return_value=result), mock.patch.object(measure_e2e, 'extras', extras):
            return quietly(lambda: measure_e2e.main([], self.PER_THREAD))[0]

    def test_red_baseline_measures_nothing(self) -> None:
        extras = mock.Mock()
        self.assertEqual(self.run_main(1, extras), 1)
        extras.assert_not_called()

    def test_broken_extras_stay_green(self) -> None:
        extras = mock.Mock(side_effect=OSError('起不來'))
        self.assertEqual(self.run_main(0, extras), 0)
        extras.assert_called_once()


class Summary(unittest.TestCase):
    def line(self, code: int | None, result: dict) -> str:
        return measure_e2e.summary('現況', 12.4, code, result, 93.6)

    def test_line(self) -> None:
        result = {
            'tests': [{'name': 'a', 'state': 'passed'}, {'name': 'b', 'state': 'skipped'}, {'name': 'c > d', 'state': 'failed'}],
            'files': {'e2e/x.e2e.ts': 3.2, 'e2e/y.e2e.ts': 9.0},
        }
        self.assertEqual(self.line(1, result), '量測 現況 12 通過=1 skip=1 紅=c > d 逐檔=e2e/y.e2e.ts:9,e2e/x.e2e.ts:3 CPU=94%')
        self.assertIn(' 紅=無 ', self.line(0, {}))

    def test_never_looks_green_when_it_is_not(self) -> None:
        self.assertIn('沒跑完', self.line(None, {}))
        self.assertIn('exit 1', self.line(1, {}))
        self.assertIn('e2e/x（檔層）', self.line(1, {'errors': [{'where': 'e2e/x（檔層）', 'text': ''}]}))


if __name__ == '__main__':
    unittest.main()
