"""護欄宣稱的時機跟 CI 實際的一致（docs/development/guardrails.md）。

宣稱手寫在 `tools/standard-check/model/ci-triggers.toml`。這裡用三段算出實際的時機來比：

1. `plan_ci.plan()` 與 `light_scope()` 對那個檔的結果；
2. `ci.yml` 裡那個 job 的 `if` 與它等的 job，只認簡單的式子，看不懂就紅；
3. 跑測試的步驟跟 `fixtures/guardrail_steps.yml` 逐字相同。指令不解析：差一個字就紅，由人看它還跑不跑得到。
"""

from __future__ import annotations

import copy
import functools
import os
import re
import subprocess
import tempfile
import tomllib
import unittest
from dataclasses import dataclass
from pathlib import Path
from unittest import mock

import plan_ci
from test_ci_workflow import CI, PLAN_CHECKS, ROOT, SPAWNER_ACTION, load

MODEL_DIR = ROOT / 'tools/standard-check/model'
EXPECTED = load(ROOT / '.github/scripts/fixtures/guardrail_steps.yml')
CRATE = 'harness/native/sandbox-spawner/'
SPAWNER_TS_STEP = '真的 spawner 跑整合測試'
DETECT_STEP = '有沒有改到護欄規範'

TRIGGER_KEYS = {'guardrail': str, 'path': str, 'feature_pr': bool, 'full': bool, 'job': str, 'test': str, 'note': str}
TEST_FILE_RE = re.compile(r'\.test\.tsx?$|/tests/\w+\.rs$|/(test|check)_\w+\.py$')
TOKEN_RE = re.compile(r"\s*(?:(?P<op>\(|\)|&&|\|\|)|(?P<name>[\w.-]+)\s*==\s*'(?P<value>[^']*)')\s*")
JOB_KEYS = {'name', 'needs', 'if', 'runs-on', 'timeout-minutes', 'steps', 'strategy', 'outputs'}

SPAWNER_TS_RUN = next(s['run'] for s in EXPECTED['jobs']['sandbox-spawner']['steps'] if s.get('name') == SPAWNER_TS_STEP)
SPAWNER_TS = '|'.join(re.findall(r' src/([\w-]+)\.integration', SPAWNER_TS_RUN))
# `fixtures/guardrail_steps.yml` 裡那幾步跑得到的測試。別的 job 選到 spawner 那幾組也會略過（`spawner-suites.setup.ts`）。
COVERS = {
    'plan': r'tools/standard-check/tests/\w+\.rs|\.github/scripts/check_docs_layout\.py',
    'static': r'\.github/scripts/test_\w+\.py',
    'test-packages': r'harness/packages/[^/]+/.*\.test\.tsx?',
    'test-harness': rf'harness/apps/harness/(?!src/({SPAWNER_TS})\.integration).*\.test\.tsx?',
    'sandbox-spawner': rf'{CRATE}(host/)?tests/\w+\.rs|harness/apps/harness/src/({SPAWNER_TS})\.integration.*\.test\.tsx?',
}


class Unreadable(Exception):
    """CI 的寫法這裡看不懂，或宣稱的 job 跑不到那支測試。"""


@dataclass
class Workflow:
    ci: dict
    actions: dict[str, dict]

    @classmethod
    def real(cls) -> Workflow:
        return cls(load(CI), {'sandbox-spawner': load(SPAWNER_ACTION), 'plan-checks': load(PLAN_CHECKS)})


def evaluate(condition: object, values: dict[str, str]) -> bool:
    """只認 `<名> == '<值>'` 用 `&&`、`||` 與括號組成的式子。每一項都查名字，不因為前面已經有結果就略過。"""
    if not isinstance(condition, str):
        raise Unreadable(f'看不懂的 if：{condition!r}')
    tokens, at = [], 0
    while at < len(condition):
        match = TOKEN_RE.match(condition, at)
        if match is None:
            raise Unreadable(f'看不懂的 if：{condition}')
        tokens.append(match)
        at = match.end()

    def peek() -> str | None:
        return tokens[0]['op'] if tokens else None

    def term() -> bool:
        if not tokens:
            raise Unreadable(f'看不懂的 if：{condition}')
        token = tokens.pop(0)
        if token['name']:
            if token['name'] not in values:
                raise Unreadable(f'if 用了不認得的 {token["name"]}：{condition}')
            return values[token['name']] == token['value']
        if token['op'] != '(':
            raise Unreadable(f'看不懂的 if：{condition}')
        result = either()
        if peek() != ')':
            raise Unreadable(f'看不懂的 if：{condition}')
        tokens.pop(0)
        return result

    def both() -> bool:
        result = term()
        while peek() == '&&':
            tokens.pop(0)
            result = term() and result
        return result

    def either() -> bool:
        result = both()
        while peek() == '||':
            tokens.pop(0)
            result = both() or result
        return result

    result = either()
    if tokens:
        raise Unreadable(f'看不懂的 if：{condition}')
    return result


def includes(got: object, want: object) -> bool:
    if isinstance(want, dict):
        return isinstance(got, dict) and all(includes(got.get(key), value) for key, value in want.items())
    return got == want


def part_problems(where: str, got: dict, steps: list[dict], want: dict) -> list[str]:
    found = [
        f'{where}：步驟〈{s.get("name", s.get("uses"))}〉跟 guardrail_steps.yml 不同'
        for s in want['steps']
        if steps.count(s) != 1
    ]
    if got.get('strategy') != want.get('strategy'):
        found.append(f'{where}：strategy 跟 guardrail_steps.yml 不同')
    return found + [
        f'{where}：{key} 跟 guardrail_steps.yml 不同' for key in ('outputs', 'inputs') if not includes(got.get(key), want.get(key, got.get(key)))
    ]


def step_problems(flow: Workflow) -> list[str]:
    found = []
    for name, want in EXPECTED['jobs'].items():
        job = flow.ci['jobs'].get(name, {'steps': []})
        found += part_problems(name, job, job['steps'], want)
        if set(job) - JOB_KEYS:
            found.append(f'{name}：多了 {"、".join(sorted(set(job) - JOB_KEYS))}')
    for name, want in EXPECTED['actions'].items():
        found += part_problems(f'action {name}', flow.actions[name], flow.actions[name]['runs']['steps'], want)
    return found


def job_runs(flow: Workflow, name: str, values: dict[str, str]) -> bool:
    job = flow.ci['jobs'][name]
    needs = job.get('needs', [])
    # 每一個都算，看不懂的 `if` 才不會因為別的 job 不跑就略過。
    waits = [job_runs(flow, other, values) for other in ([needs] if isinstance(needs, str) else needs) if other != 'plan']
    return ('if' not in job or evaluate(job['if'], values)) and all(waits)


@functools.cache
def light_scope(path: str) -> tuple[frozenset[str], bool]:
    """輕模式選到的測試檔，與它們是不是分片交給 `test-light`。"""
    tests = plan_ci.light_scope([path])['tests']
    return frozenset(f'{d}/{f}' for d, files in tests.items() for f in files), bool(plan_ci.split_tests(tests))


def standard_check_detects(path: str) -> bool:
    """真的跑那一步：它除了樣式，還拿模型引用的檔去比。"""
    detect = next(s for s in EXPECTED['jobs']['plan']['steps'] if s.get('name') == DETECT_STEP)
    with tempfile.TemporaryDirectory() as name:
        tmp = Path(name)
        (tmp / 'changed.txt').write_text(f'{path}\n', encoding='utf-8')
        (tmp / 'tools').symlink_to(ROOT / 'tools')
        env = {**os.environ, 'GITHUB_OUTPUT': str(tmp / 'out')}
        subprocess.run(['bash', '-ec', detect['run']], env=env, cwd=tmp, check=True)
        return (tmp / 'out').read_text(encoding='utf-8') == 'changed=true\n'


def runs(flow: Workflow, row: dict, outputs: dict[str, str]) -> bool:
    job, test, light = row['job'], row['test'], outputs['mode'] == 'light'
    if not re.fullmatch(COVERS.get(job, '(?!)'), test):
        raise Unreadable(f'{job} 跑不到這支測試')
    selected, sharded = light_scope(row['path']) if light else (frozenset(), False)
    values = {f'needs.plan.outputs.{k}': v for k, v in {**outputs, 'sharded': str(sharded).lower()}.items()}
    if test.startswith('tools/standard-check/'):
        return not light or standard_check_detects(row['path'])
    if job == 'plan':
        return True
    if not light or job == 'sandbox-spawner':
        return job_runs(flow, job, values)
    if job == 'static':
        # 輕模式由 plan 的同名步驟跑。
        return True
    return test in selected and (not sharded or job_runs(flow, 'test-light', values))


def row_problems(flow: Workflow, row: dict) -> list[str]:
    where = f'{row.get("guardrail")}（{row.get("path")} → {row.get("test")}）'
    if set(row) | {'note'} != set(TRIGGER_KEYS) or any(type(v) is not TRIGGER_KEYS[k] for k, v in row.items()):
        return [f'{where}：欄位不對，要有 {"、".join(TRIGGER_KEYS)}，note 可以省略']
    missing = [f'{where}：{key} 的檔不存在' for key in ('path', 'test') if not (ROOT / row[key]).is_file()]
    if missing:
        return missing
    found = []
    for claim, outputs in (
        ('feature_pr', plan_ci.plan([row['path']], 'pull_request', 'develop')),
        ('full', plan_ci.plan([row['path']], 'workflow_dispatch', '', force_full=True)),
    ):
        try:
            actual = runs(flow, row, outputs)
        except Unreadable as error:
            found.append(f'{where}：{claim} 算不出來：{error}')
            continue
        if actual != row[claim]:
            found.append(f'{where}：{claim} 寫 {row[claim]}，CI 實際是 {actual}')
    return found


def named_files(guardrail: dict) -> set[str]:
    return {entry.split('：')[0] for entry in guardrail['at'] + guardrail.get('canary', [])}


def problems(claims: dict, model: dict, flow: Workflow) -> list[str]:
    built = {g['id']: named_files(g) for g in model['guardrail'] if g['status'] == '已建'}
    triggers, excluded = claims.get('trigger', []), claims.get('not_in_ci', [])
    timed, untimed = ({str(row.get('guardrail')) for row in rows} for rows in (triggers, excluded))
    found = step_problems(flow)
    found += [f'{name}：已建，但沒有寫時機' for name in sorted(set(built) - timed - untimed)]
    found += [f'{name}：模型裡沒有這條護欄，或還是計畫' for name in sorted((timed | untimed) - set(built))]
    found += [f'{name}：不能同時有 trigger 與 not_in_ci' for name in sorted(timed & untimed)]
    if any(set(row) != {'guardrail', 'why'} or not str(row['why']).strip() for row in excluded):
        found.append('not_in_ci 每一列要有 guardrail 與 why')
    for name, files in built.items():
        claimed = {row.get('test') for row in triggers if row.get('guardrail') == name}
        tests = {file for file in files if TEST_FILE_RE.search(file)}
        if name in untimed and tests:
            found.append(f'{name}：有測試（{min(tests)}），不能寫 not_in_ci')
        if name in timed:
            found += [f'{name}：模型列的 {file} 沒有寫時機' for file in sorted(tests - claimed)]
            found += [f'{name}：{file} 不在模型的 at 或 canary 裡' for file in sorted(map(str, claimed - files))]
    for row in triggers:
        found += row_problems(flow, row)
    return found


def toml(name: str) -> dict:
    return tomllib.loads((MODEL_DIR / name).read_text(encoding='utf-8'))


class GuardrailTriggers(unittest.TestCase):
    def test_every_built_guardrail_runs_when_it_says(self) -> None:
        self.assertEqual(problems(toml('ci-triggers.toml'), toml('nexus-core.toml'), Workflow.real()), [])


class BadSample(unittest.TestCase):
    """弄壞一處，就要說出哪裡錯。"""

    def setUp(self) -> None:
        self.claims = toml('ci-triggers.toml')
        self.model = toml('nexus-core.toml')
        self.flow = copy.deepcopy(REAL)
        self.jobs = self.flow.ci['jobs']

    def reds(self) -> list[str]:
        return problems(self.claims, self.model, self.flow)

    def assert_red(self, *expected: str) -> None:
        found = self.reds()
        for text in expected:
            self.assertTrue(any(text in line for line in found), f'沒有一條含「{text}」：{found}')

    def row(self, guardrail: str, test: str = '') -> dict:
        return next(r for r in self.claims['trigger'] if r['guardrail'] == guardrail and test in r['test'])

    def guardrail(self, name: str) -> dict:
        return next(g for g in self.model['guardrail'] if g['id'] == name)


class BadWorkflow(BadSample):
    # 寫死一份，`guardrail_steps.yml` 少了哪一步這裡會紅。
    STEPS = (
        ('plan', './.github/actions/plan-checks'),
        ('plan', '決定模式與範圍'),
        ('plan', DETECT_STEP),
        ('plan', '護欄規範'),
        ('plan', 'CI 腳本的測試'),
        ('plan', '決定輕的範圍'),
        ('plan', '型別檢查、format、lint、測試'),
        ('static', 'CI 腳本的測試'),
        ('test-packages', 'Test'),
        ('test-harness', 'Test'),
        ('test-light', 'Test'),
        ('sandbox-spawner', './.github/actions/sandbox-spawner'),
        ('sandbox-spawner', SPAWNER_TS_STEP),
        ('action sandbox-spawner', '測試（musl）'),
        ('action plan-checks', '檢查文件位置'),
    )

    def steps(self, where: str) -> list[dict]:
        action = where.removeprefix('action ')
        return self.flow.actions[action]['runs']['steps'] if action != where else self.jobs[where]['steps']

    def test_any_change_to_a_step_that_runs_tests(self) -> None:
        for where, name in self.STEPS:
            steps = self.steps(where)
            at = next(i for i, s in enumerate(steps) if name in (s.get('name'), s.get('uses')))
            original = steps[at]
            changes = [{'if': "github.actor == 'a'"}, {'continue-on-error': True}, {'env': {'A': 'b'}}]
            if 'run' in original:
                run = original['run']
                changes += [{'run': text} for text in (f'exit 0\n{run}', f'set +e\n{run}\ntrue', f'{run} || true', f'{run} -k plan_ci')]
            for change in changes:
                with self.subTest(where=where, name=name, change=change):
                    steps[at] = {**original, **change}
                    self.assertEqual(step_problems(self.flow), [f'{where}：步驟〈{name}〉跟 guardrail_steps.yml 不同'])
            with self.subTest(where=where, name=name, change='拿掉'):
                del steps[at]
                self.assertEqual(step_problems(self.flow), [f'{where}：步驟〈{name}〉跟 guardrail_steps.yml 不同'])
            steps.insert(at, original)
        self.assertEqual(step_problems(self.flow), [])
        self.assertEqual(sum(len(p['steps']) for kind in EXPECTED.values() for p in kind.values()), len(self.STEPS))

    def test_integration_step_without_the_leaf_suites(self) -> None:
        found = next(s for s in self.steps('sandbox-spawner') if s.get('name') == SPAWNER_TS_STEP)
        self.assertIn(' src/kernel-leaf.integration', found['run'])
        found['run'] = found['run'].replace(' src/kernel-leaf.integration', '')
        self.assertEqual(self.reds(), [f'sandbox-spawner：步驟〈{SPAWNER_TS_STEP}〉跟 guardrail_steps.yml 不同'])

    def test_the_rest_of_the_job(self) -> None:
        self.jobs['test-harness']['strategy']['matrix']['shard'].pop()
        self.jobs['test-packages']['strategy'] = {'matrix': {'a': []}}
        self.jobs['plan']['outputs']['rust'] = '${{ steps.plan.outputs.pack }}'
        self.jobs['test-light']['continue-on-error'] = True
        self.flow.actions['sandbox-spawner']['inputs']['test']['default'] = 'false'
        del self.jobs['static']
        del self.flow.actions['plan-checks']['runs']['steps'][:]
        found = step_problems(self.flow)
        for text in (
            'test-harness：strategy', 'test-packages：strategy', 'plan：outputs', 'test-light：多了 continue-on-error',
            'action sandbox-spawner：inputs', 'static：步驟〈CI 腳本的測試〉', 'action plan-checks：步驟〈檢查文件位置〉',
        ):
            self.assertTrue(any(line.startswith(text) for line in found), f'{text}：{found}')
        self.assertEqual(len(found), 7)
        del self.jobs['plan']['outputs']
        self.assertIn('plan：outputs 跟 guardrail_steps.yml 不同', step_problems(self.flow))

    def test_rust_re_without_the_crate(self) -> None:
        pattern = plan_ci.RUST_RE.pattern.replace('|^native/sandbox-spawner/', '')
        self.assertNotEqual(pattern, plan_ci.RUST_RE.pattern)
        with mock.patch.object(plan_ci, 'RUST_RE', re.compile(pattern)):
            self.assert_red('session_log.rs）：feature_pr 寫 True，CI 實際是 False')

    def test_spawner_only_in_full_runs(self) -> None:
        self.jobs['sandbox-spawner']['if'] = "needs.plan.outputs.mode == 'full'"
        self.assert_red('kernel_grant.rs）：feature_pr 寫 True，CI 實際是 False', 'approval.test.ts）：feature_pr 寫 True')

    def test_light_shards_that_do_not_run(self) -> None:
        self.jobs['test-light']['if'] = "needs.plan.outputs.mode == 'full'"
        self.assert_red('G-ts-closers（', 'session-format.test.ts）：feature_pr 寫 True，CI 實際是 False')

    def test_full_job_that_does_not_run(self) -> None:
        self.jobs['static']['if'] = "needs.plan.outputs.mode == 'light'"
        self.assert_red('test_guardrail_triggers.py）：full 寫 True，CI 實際是 False')

    def test_job_that_waits_for_one_that_does_not_run(self) -> None:
        self.jobs['composition-bin']['if'] = "needs.plan.outputs.sharded == 'true'"
        self.assert_red('session-log-vectors.test.ts）：full 寫 True，CI 實際是 False')

    def test_job_without_a_condition_always_runs(self) -> None:
        del self.jobs['sandbox-spawner']['if']
        self.assertEqual(self.reds(), [])

    def test_job_condition_nobody_can_read(self) -> None:
        for condition in (
            '${{ !cancelled() }}',
            "needs.plan.outputs.rust != 'true'",
            "needs.plan.outputs.rust == 'true' && github.actor == 'a'",
            "needs.plan.outputs.rust == 'true' needs.plan.outputs.rust == 'true'",
            "(needs.plan.outputs.rust == 'true'",
            "needs.plan.outputs.rust == 'true' ||",
            ") needs.plan.outputs.rust == 'true')",
            '',
            True,
        ):
            with self.subTest(condition=condition):
                self.jobs['sandbox-spawner']['if'] = condition
                self.assert_red('kernel_grant.rs）：feature_pr 算不出來', 'kernel_grant.rs）：full 算不出來')


class BadClaims(BadSample):
    def test_job_that_cannot_run_the_test(self) -> None:
        for guardrail, test, job in (
            ('G-vec-session-log', '.test.ts', 'test-nothing'),
            ('G-vec-session-log', '.test.ts', 'test-packages'),
            ('G-vec-approval', 'integration', 'test-harness'),
            ('G-vec-approval', 'gate-rules', 'sandbox-spawner'),
            ('G-lease', '', 'static'),
            ('G-ci-plan-model', '', 'plan'),
            ('G-standard-check', 'canaries.rs', 'static'),
            ('G-docs-layout', '/check_', 'static'),
        ):
            with self.subTest(guardrail=guardrail, job=job):
                self.setUp()
                row = self.row(guardrail, test)
                row['job'] = job
                self.assert_red(f'{row["test"]}）：feature_pr 算不出來：{job} 跑不到這支測試', f'full 算不出來：{job} 跑不到這支測試')

    def test_built_guardrail_without_a_row(self) -> None:
        self.claims['trigger'] = [r for r in self.claims['trigger'] if r['guardrail'] != 'G-lease']
        self.assertEqual(self.reds(), ['G-lease：已建，但沒有寫時機'])

    def test_row_for_a_planned_or_unknown_guardrail(self) -> None:
        self.guardrail('G-lease')['status'] = '計畫'
        self.row('G-perm-sim')['guardrail'] = 'G-nothing'
        self.assertEqual(
            self.reds(),
            ['G-perm-sim：已建，但沒有寫時機', 'G-lease：模型裡沒有這條護欄，或還是計畫', 'G-nothing：模型裡沒有這條護欄，或還是計畫'],
        )

    def test_claim_written_backwards(self) -> None:
        for guardrail, test in (('G-lease', ''), ('G-vec-pair', '.test.ts'), ('G-ts-closers', ''), ('G-standard-check', 'canaries')):
            for claim in ('feature_pr', 'full'):
                with self.subTest(guardrail=guardrail, claim=claim):
                    self.setUp()
                    row = self.row(guardrail, test)
                    row[claim] = not row[claim]
                    found = self.reds()
                    self.assertEqual(len(found), 1)
                    self.assertIn(f'{claim} 寫 {row[claim]}，CI 實際是 {not row[claim]}', found[0])

    def test_standard_check_does_not_see_the_file(self) -> None:
        self.row('G-standard-check', 'canaries')['path'] = 'LICENSE'
        found = self.reds()
        self.assertEqual(len(found), 1)
        self.assertIn('canaries.rs）：feature_pr 寫 True，CI 實際是 False', found[0])

    def test_test_file_the_model_does_not_name(self) -> None:
        self.row('G-vec-pair', 'pair.rs')['test'] = CRATE + 'host/tests/pair_leaf.rs'
        self.assertEqual(
            self.reds(),
            [f'G-vec-pair：模型列的 {CRATE}host/tests/pair.rs 沒有寫時機', f'G-vec-pair：{CRATE}host/tests/pair_leaf.rs 不在模型的 at 或 canary 裡'],
        )

    def test_dropping_the_rows_that_wait_for_the_full_run(self) -> None:
        self.claims['trigger'] = [r for r in self.claims['trigger'] if r['feature_pr']]
        self.assertEqual(
            [line.rpartition('/')[2] for line in self.reds()],
            ['session-log-vectors.test.ts 沒有寫時機', 'gate-rules.test.ts 沒有寫時機', 'pair-protocol.test.ts 沒有寫時機'],
        )

    def test_missing_file_and_wrong_fields(self) -> None:
        self.row('G-lease')['path'] = CRATE + 'host/src/nothing.rs'
        self.row('G-perm-sim')['test'] = CRATE + 'host/tests/nothing.rs'
        self.row('G-kernel-tests')['full'] = 'true'
        del self.row('G-kernel-sim')['job']
        self.assert_red('path 的檔不存在', 'test 的檔不存在', 'G-kernel-tests（', 'G-kernel-sim（')
        self.assertEqual(sum('欄位不對' in line for line in self.reds()), 2)

    def test_not_in_ci_with_a_test(self) -> None:
        for name in sorted({r['guardrail'] for r in self.claims['trigger']}):
            with self.subTest(name=name):
                self.setUp()
                self.claims['trigger'] = [r for r in self.claims['trigger'] if r['guardrail'] != name]
                self.claims['not_in_ci'] = [{'guardrail': name, 'why': '靠審查'}]
                found = self.reds()
                self.assertEqual(len(found), 1)
                self.assertTrue(found[0].startswith(f'{name}：有測試（'), found)

    def test_not_in_ci(self) -> None:
        self.claims['trigger'] = [r for r in self.claims['trigger'] if r['guardrail'] != 'G-lease']
        lease = self.guardrail('G-lease')
        del lease['canary']
        for at, expected in (
            ('docs/a.md：寫法', []),
            ('harness/a.test.ts：有說明', ['G-lease：有測試（harness/a.test.ts），不能寫 not_in_ci']),
            ('a/tests/b.rs', ['G-lease：有測試（a/tests/b.rs），不能寫 not_in_ci']),
            ('.github/scripts/test_a.py', ['G-lease：有測試（.github/scripts/test_a.py），不能寫 not_in_ci']),
            ('.github/scripts/check_a.py', ['G-lease：有測試（.github/scripts/check_a.py），不能寫 not_in_ci']),
        ):
            with self.subTest(at=at):
                lease['at'] = [at]
                self.claims['not_in_ci'] = [{'guardrail': 'G-lease', 'why': '靠審查'}]
                self.assertEqual(self.reds(), expected)
        lease['at'] = ['docs/a.md']
        for row in ({'why': ' '}, {'why': 'a', 'path': 'a'}):
            with self.subTest(row=row):
                self.claims['not_in_ci'] = [{'guardrail': 'G-lease', **row}]
                self.assertEqual(self.reds(), ['not_in_ci 每一列要有 guardrail 與 why'])
        self.claims['not_in_ci'] = [{'guardrail': 'G-vec-pair', 'why': '靠審查'}]
        self.assert_red('G-vec-pair：不能同時有 trigger 與 not_in_ci')


class Conditions(unittest.TestCase):
    def test_precedence_and_parentheses(self) -> None:
        values = {'a': '1', 'b': '0'}
        for condition, expected in (
            ("a == '1'", True),
            ("b == '1'", False),
            ("a == '1' || b == '1' && b == '1'", True),
            ("(a == '1' || b == '1') && b == '1'", False),
            ("b == '1' || a == '1'", True),
            ("a == '1' && b == '0'", True),
        ):
            with self.subTest(condition=condition):
                self.assertEqual(evaluate(condition, values), expected)


REAL = Workflow.real()


if __name__ == '__main__':
    unittest.main()
