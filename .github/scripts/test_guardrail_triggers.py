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
CARGO_DENY = '.github/scripts/check_cargo_deny.py'
CARGO_DENY_DETECT_STEP = '有沒有改到 Rust 相依'

TRIGGER_KEYS = {'guardrail': str, 'path': str, 'feature_pr': bool, 'full': bool, 'job': str, 'test': str, 'note': str}
TEST_FILE_RE = re.compile(r'\.test\.tsx?$|\.startup\.ts$|/tests/\w+\.rs$|/(test|check)_\w+\.py$')
TOKEN_RE = re.compile(r"\s*(?:(?P<op>\(|\)|&&|\|\|)|(?P<name>[\w.-]+)(?:\s*==\s*'(?P<value>[^']*)')?)")
TOP_KEYS = {'name', 'on', 'permissions', 'concurrency', 'jobs'}
JOB_KEYS = {'name', 'needs', 'if', 'runs-on', 'timeout-minutes', 'steps', 'strategy', 'outputs'}

SPAWNER_TS_RUN = next(s['run'] for s in EXPECTED['jobs']['sandbox-spawner']['steps'] if s.get('name') == SPAWNER_TS_STEP)
SPAWNER_TS = '|'.join(re.findall(r' src/([\w-]+)\.integration', SPAWNER_TS_RUN))
# `fixtures/guardrail_steps.yml` 裡那幾步跑得到的測試。別的 job 選到 spawner 那幾組也會略過（`spawner-suites.setup.ts`）。
COVERS = {
    'plan': r'tools/standard-check/tests/\w+\.rs|\.github/scripts/check_(docs_layout|crate_age|cargo_deny)\.py',
    'static': r'\.github/scripts/test_\w+\.py',
    'test-packages': r'harness/packages/[^/]+/.*\.test\.tsx?',
    'test-harness': rf'harness/apps/harness/(?!src/({SPAWNER_TS})\.integration).*\.test\.tsx?',
    'sandbox-spawner': rf'{CRATE}(host/)?tests/\w+\.rs|harness/apps/harness/src/({SPAWNER_TS})\.integration.*\.test\.tsx?',
    'e2e-per-thread': r'web/e2e/[\w-]+\.startup\.ts',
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
    """只認 `<名> == '<值>'` 與單獨的 `inputs.full`，用 `&&`、`||` 與括號組成的式子。每一項都查名字，不因為前面已經有結果就略過。"""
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
            if token['value'] is None and token['name'] != 'inputs.full':
                raise Unreadable(f'if 單獨用了 {token["name"]}：{condition}')
            return values[token['name']] == ('true' if token['value'] is None else token['value'])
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
        if s not in steps
    ]
    if got.get('strategy') != want.get('strategy'):
        found.append(f'{where}：strategy 跟 guardrail_steps.yml 不同')
    return found + [
        f'{where}：{key} 跟 guardrail_steps.yml 不同' for key in ('outputs', 'inputs') if not includes(got.get(key), want.get(key, got.get(key)))
    ]


def step_problems(flow: Workflow) -> list[str]:
    # YAML 把 `on` 讀成 True。其他的鍵（`defaults`、`env`）會改掉每一步怎麼跑。
    extra = {'on' if key is True else key for key in flow.ci} - TOP_KEYS
    found = [f'ci.yml 最上層多了 {"、".join(sorted(extra))}'] if extra else []
    for name, want in EXPECTED['jobs'].items():
        job = flow.ci['jobs'].get(name, {'steps': []})
        found += part_problems(name, job, job['steps'], want)
        if extra := set(job) - JOB_KEYS:
            found.append(f'{name}：多了 {"、".join(sorted(extra))}')
    for name, want in EXPECTED['actions'].items():
        found += part_problems(f'action {name}', flow.actions[name], flow.actions[name]['runs']['steps'], want)
    return found


def job_runs(flow: Workflow, name: str, values: dict[str, str]) -> bool:
    job = flow.ci['jobs'][name]
    needs = job.get('needs', [])
    # 每一個都算，看不懂的 `if` 才不會因為別的 job 不跑就略過。
    waits = [job_runs(flow, other, values) for other in ([needs] if isinstance(needs, str) else needs)]
    return ('if' not in job or evaluate(job['if'], values)) and all(waits)


@functools.cache
def light_scope(path: str) -> tuple[frozenset[str], bool]:
    """輕模式選到的測試檔，與它們是不是分片交給 `test-light`。"""
    tests = plan_ci.light_scope([path])['tests']
    return frozenset(f'{d}/{f}' for d, files in tests.items() for f in files), bool(plan_ci.split_tests(tests))


@functools.cache
def light_e2e(path: str) -> bool:
    return plan_ci.light_scope([path])['e2e']


def detects(step: str, path: str) -> bool:
    """真的跑 plan 裡那個偵測步驟：護欄規範那一步除了樣式，還拿模型引用的檔去比。"""
    detect = next(s for s in EXPECTED['jobs']['plan']['steps'] if s.get('name') == step)
    with tempfile.TemporaryDirectory() as name:
        tmp = Path(name)
        (tmp / 'changed.txt').write_text(f'{path}\n', encoding='utf-8')
        (tmp / 'tools').symlink_to(ROOT / 'tools')
        env = {**os.environ, 'GITHUB_OUTPUT': str(tmp / 'out')}
        subprocess.run(['bash', '-ec', detect['run']], env=env, cwd=tmp, check=True)
        return (tmp / 'out').read_text(encoding='utf-8') == 'changed=true\n'


def plan_step(flow: Workflow, file: str) -> dict | None:
    """`plan`（含 `plan-checks`）直接執行這支檢查程式的那一步。"""
    steps = flow.ci['jobs']['plan']['steps'] + flow.actions['plan-checks']['runs']['steps']
    return next((s for s in steps if f'python3 {file}' in s.get('run', '')), None)


def runs(flow: Workflow, row: dict, outputs: dict[str, str], event: str) -> bool:
    job, test, light = row['job'], row['test'], outputs['mode'] == 'light'
    if not re.fullmatch(COVERS.get(job, '(?!)'), test):
        raise Unreadable(f'{job} 跑不到這支測試')
    selected, sharded = light_scope(row['path']) if light else (frozenset(), False)
    values = {f'needs.plan.outputs.{k}': v for k, v in {**outputs, 'sharded': str(sharded).lower()}.items()}
    # 完整一輪是 dispatch 帶 `full: true`（post-merge.yml）。
    values['inputs.full'] = str(event == 'workflow_dispatch').lower()
    if job == 'e2e-per-thread':
        e2e = light and light_e2e(row['path'])
        own_job = plan_ci.e2e_job(e2e, sharded, outputs['rust'] == 'true')
        values['needs.plan.outputs.e2e_job'] = str(own_job).lower()
        # 輕模式不另起 job 時由 plan 的同名步驟跑。
        return job_runs(flow, job, values) or (e2e and not own_job)
    if test.startswith('tools/standard-check/'):
        return not light or detects(DETECT_STEP, row['path'])
    if test == CARGO_DENY:
        # 完整一輪不看異動，功能 PR 的兩種模式都看。
        return event == 'workflow_dispatch' or detects(CARGO_DENY_DETECT_STEP, row['path'])
    if job == 'plan':
        step = plan_step(flow, test)
        return step is not None and ('if' not in step or evaluate(step['if'], {'github.event_name': event}))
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
    for claim, event, outputs in (
        ('feature_pr', 'pull_request', plan_ci.plan([row['path']], 'pull_request', 'develop')),
        ('full', 'workflow_dispatch', plan_ci.plan([row['path']], 'workflow_dispatch', '', force_full=True)),
    ):
        try:
            actual = runs(flow, row, outputs, event)
        except Unreadable as error:
            found.append(f'{where}：{claim} 算不出來：{error}')
            continue
        if actual != row[claim]:
            found.append(f'{where}：{claim} 寫 {row[claim]}，CI 實際是 {actual}')
    return found


def named_files(guardrail: dict) -> set[str]:
    return {entry.split('：')[0] for entry in guardrail['at'] + guardrail.get('canary', [])}


def timed_by(flow: Workflow, file: str) -> str:
    """這個檔的時機寫在哪支測試那一列。`plan` 不直接跑的檢查程式由它自己的測試執行，寫在 `test_check_*.py`。"""
    if plan_step(flow, file):
        return file
    return file.replace('/check_', '/test_check_')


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
            found += [f'{name}：模型列的 {file} 沒有寫時機' for file in sorted(tests) if timed_by(flow, file) not in claimed]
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
        ('plan', '計算分歧點'),
        ('plan', 'Rust crate 新版本的發布年齡'),
        ('plan', DETECT_STEP),
        ('plan', '護欄規範'),
        ('plan', CARGO_DENY_DETECT_STEP),
        ('plan', 'Rust 相依的授權、來源與禁用清單'),
        ('plan', 'CI 腳本的測試'),
        ('plan', '決定輕的範圍'),
        ('plan', '型別檢查、format、lint、測試'),
        ('plan', './.github/actions/native-release'),
        ('plan', '真瀏覽器 e2e（per-thread）'),
        ('static', 'CI 腳本的測試'),
        ('test-packages', 'Test'),
        ('test-harness', 'Test'),
        ('test-light', 'Test'),
        ('sandbox-spawner', './.github/actions/sandbox-spawner'),
        ('sandbox-spawner', SPAWNER_TS_STEP),
        ('e2e-per-thread', './.github/actions/native-release'),
        ('e2e-per-thread', '真瀏覽器 e2e（per-thread）'),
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

    def not_in_full(self) -> list[str]:
        return sorted(line.split('（')[0] + ' ' + line.split('）')[0].rpartition('/')[2] for line in self.reds() if 'full 寫 True，CI 實際是 False' in line)

    def test_plan_step_that_only_runs_on_pull_requests(self) -> None:
        step = plan_step(self.flow, '.github/scripts/check_crate_age.py')
        del step['if']
        self.assert_red('check_crate_age.py）：full 寫 False，CI 實際是 True')
        step['if'] = "github.event_name == 'push'"
        self.assert_red('check_crate_age.py）：feature_pr 寫 True，CI 實際是 False')
        step['if'] = 'always()'
        self.assert_red('check_crate_age.py）：feature_pr 算不出來', 'check_crate_age.py）：full 算不出來')
        step['run'] = 'true'
        self.assert_red('check_crate_age.py）：feature_pr 寫 True，CI 實際是 False')

    def test_job_that_waits_for_one_that_does_not_run(self) -> None:
        harness = [
            'G-dev-per-thread process-launcher.test.ts',
            'G-dev-per-thread serve-from-source.test.ts',
            'G-fmt-checks persistence-changes.test.ts',
            'G-fmt-checks session-format-fixtures.test.ts',
            'G-fmt-checks session-log-spec.test.ts',
            'G-fmt-checks session-log-spec.test.ts',
            'G-vec-session-log session-log-vectors.test.ts',
        ]
        self.jobs['composition-bin']['if'] = "needs.plan.outputs.sharded == 'true'"
        self.assertEqual(self.not_in_full(), harness)
        packages = [
            'G-fmt-checks session-format.test.ts',
            'G-ts-closers conversation-replay.test.ts',
            'G-ts-closers interrupted-turn.test.ts',
            'G-vec-approval gate-rules.test.ts',
            'G-vec-pair pair-protocol.test.ts',
        ]
        del self.jobs['test-packages']['if']
        # `needs` 可以是一個名字，也可以是一串。
        for needs in ('composition-bin', ['plan', 'composition-bin']):
            with self.subTest(needs=needs):
                self.jobs['test-packages']['needs'] = needs
                self.assertEqual(self.not_in_full(), sorted(harness + packages))

    def test_unreadable_job_that_a_skipped_one_waits_for(self) -> None:
        self.jobs['test-harness']['if'] = "needs.plan.outputs.mode == 'light'"
        self.jobs['composition-bin']['if'] = 'always()'
        self.assert_red('session-log-vectors.test.ts）：full 算不出來')

    def test_top_level_keys_that_change_how_steps_run(self) -> None:
        for key in ('defaults', 'env'):
            with self.subTest(key=key):
                self.flow = copy.deepcopy(REAL)
                self.flow.ci[key] = {}
                self.assertEqual(self.reds(), [f'ci.yml 最上層多了 {key}'])

    def test_job_without_a_condition_always_runs(self) -> None:
        del self.jobs['sandbox-spawner']['if']
        # 宣稱「功能 PR 不跑」的那一列變成錯的，其餘照綠。
        (red,) = self.reds()
        self.assertIn('interrupted-write.test.ts）：feature_pr 寫 False，CI 實際是 True', red)

    def test_job_condition_nobody_can_read(self) -> None:
        for condition in (
            '${{ !cancelled() }}',
            "needs.plan.outputs.rust != 'true'",
            "needs.plan.outputs.rust == 'true' && github.actor == 'a'",
            "needs.plan.outputs.rust == 'true' needs.plan.outputs.rust == 'true'",
            "(needs.plan.outputs.rust == 'true'",
            'needs.plan.outputs.rust',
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

    def test_path_that_does_not_trigger_the_browser_tests(self) -> None:
        self.row('G-e2e-per-thread-pr')['path'] = 'harness/packages/nexus-core/src/gate-rules.ts'
        found = self.reds()
        self.assertEqual(len(found), 1)
        self.assertIn('startup.ts）：feature_pr 寫 True，CI 實際是 False', found[0])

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
            ['session-log-vectors.test.ts 沒有寫時機', 'gate-rules.test.ts 沒有寫時機', 'pair-protocol.test.ts 沒有寫時機', 'serve-from-source.test.ts 沒有寫時機'],
        )

    def test_dropping_the_row_of_a_check_that_plan_runs(self) -> None:
        self.claims['trigger'].remove(self.row('G-docs-layout', '/check_docs_layout.py'))
        self.assertEqual(self.reds(), ['G-docs-layout：模型列的 .github/scripts/check_docs_layout.py 沒有寫時機'])

    def test_check_script_added_to_a_guardrail_without_a_row(self) -> None:
        # 前兩支 plan 直接跑（一支在 ci.yml，一支在 action），最後一支只有它的測試會跑。
        for script in ('check_lockfile_age.py', 'check_adrs.py', 'check_exact_pins.py'):
            with self.subTest(script=script):
                self.setUp()
                self.guardrail('G-vec-approval')['at'].append(f'.github/scripts/{script}')
                expected = [f'G-vec-approval：模型列的 .github/scripts/{script} 沒有寫時機']
                self.assertEqual(self.reds(), expected)
                own = f'.github/scripts/test_{script}'
                self.guardrail('G-vec-approval')['at'].append(own)
                self.claims['trigger'].append({**self.row('G-ci-plan-model'), 'guardrail': 'G-vec-approval', 'test': own})
                self.assertEqual(self.reds(), [] if script == 'check_exact_pins.py' else expected)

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
        for name in ('G-nothing', 'G-tool-replay'):
            self.claims['not_in_ci'] = [{'guardrail': 'G-lease', 'why': '靠審查'}, {'guardrail': name, 'why': '靠審查'}]
            self.guardrail('G-tool-replay')['status'] = '計畫'
            self.assertEqual(self.reds(), [f'{name}：模型裡沒有這條護欄，或還是計畫'])
        self.claims['not_in_ci'] = [{'guardrail': 'G-vec-pair', 'why': '靠審查'}]
        self.assert_red('G-vec-pair：不能同時有 trigger 與 not_in_ci')


class Covers(unittest.TestCase):
    def test_which_job_runs_which_test(self) -> None:
        app, crate = 'harness/apps/harness/', CRATE
        suites = (
            'sandbox-spawner', 'git-sandbox', 'mcp-sandbox', 'kernel-file-lock', 'kernel-leaf',
            'kernel-tree-commit', 'kernel-conformance', 'per-thread', 'cli-composition', 'serve-composition',
        )
        for test, expected in (
            ('tools/standard-check/tests/canaries.rs', ['plan']),
            ('tools/standard-check/tests/common/a.rs', []),
            ('tools/standard-check/tests/canaries_rs', []),
            ('.github/scripts/check_docs_layout.py', ['plan']),
            ('.github/scripts/check_docs_layout_py', []),
            ('.github/scripts/check_crate_age.py', ['plan']),
            ('.github/scripts/check_md_links.py', []),
            ('_github/scripts/check_docs_layout.py', []),
            ('.github/scripts/test_a.py', ['static']),
            ('.github/scripts/test_a_py', []),
            ('_github/scripts/test_a.py', []),
            ('.github/scripts/test_a/b.py', []),
            ('harness/packages/a/src/b.test.ts', ['test-packages']),
            ('harness/packages/a/src/b.test.tsx', ['test-packages']),
            ('harness/packages/a/src/b.ts', []),
            ('harness/packages/a/src/b_test.ts', []),
            ('harness/packages/a/src/b.test_ts', []),
            ('harness/packages/b.test.ts', []),
            ('harness/packages//b.test.ts', []),
            (f'{app}src/a.test.ts', ['test-harness']),
            (f'{app}src/a.test.tsx', ['test-harness']),
            (f'{app}src/a.ts', []),
            (f'{app}src/a_test.ts', []),
            (f'{app}src/a.test_ts', []),
            (f'{app}src/kernel-leaf.test.ts', ['test-harness']),
            (f'{app}src/kernel-leaf_integration.test.ts', ['test-harness']),
            (f'{app}src/a/kernel-leaf.integration.test.ts', ['test-harness']),
            *((f'{app}src/{suite}.integration.test.ts', ['sandbox-spawner']) for suite in suites),
            (f'{app}src/kernel-leaf.integration.approval.test.tsx', ['sandbox-spawner']),
            (f'{app}src/kernel-leaf.integration.fixture.ts', []),
            (f'{app}src/kernel-leaf.integration.a_test.ts', []),
            (f'{app}src/kernel-leaf.integration.test_ts', []),
            ('web/e2e/a-b.startup.ts', ['e2e-per-thread']),
            ('web/e2e/a-b.startup_ts', []),
            ('web/e2e/a-b.e2e.ts', []),
            ('web/src/a-b.startup.ts', []),
            (f'{crate}host/tests/a.rs', ['sandbox-spawner']),
            (f'{crate}tests/a.rs', ['sandbox-spawner']),
            (f'{crate}tests/a_rs', []),
            (f'{crate}host/tests/common/a.rs', []),
            (f'{crate}host/src/a.rs', []),
        ):
            with self.subTest(test=test):
                self.assertEqual([job for job, pattern in COVERS.items() if re.fullmatch(pattern, test)], expected)

    def test_what_counts_as_a_test_file(self) -> None:
        for path, expected in (
            ('a/b.test.ts', True), ('a/b.test.tsx', True), ('a/tests/b.rs', True), ('a/test_b.py', True), ('a/check_b.py', True),
            ('a/b.startup.ts', True), ('a/b.startup_ts', False), ('a/startup.ts', False),
            ('a/b.ts', False), ('a/b_test.ts', False), ('a/b.test_ts', False), ('a/b.test.ts.md', False), ('a/tests/common/b.rs', False),
            ('a/src/b.rs', False), ('a/tests/b_rs', False), ('a/tests/b.rs.md', False), ('a/my_test_b.py', False), ('a/test_b_py', False),
            ('a/test_b/c.py', False), ('a/test_b.py.md', False),
        ):
            with self.subTest(path=path):
                self.assertEqual(bool(TEST_FILE_RE.search(path)), expected)


class LightTests(unittest.TestCase):
    def test_selected_and_sharded(self) -> None:
        # 真的樹上選得到這些測試時都有分片，沒分片的情況只有這裡看得到。
        row = {'job': 'test-packages', 'path': 'a', 'test': 'harness/packages/a/b.test.ts'}
        outputs = plan_ci.plan(['harness/packages/a/b.ts'], 'pull_request', 'develop')
        stopped = copy.deepcopy(REAL)
        stopped.ci['jobs']['test-light']['if'] = "needs.plan.outputs.sharded == 'no'"
        for tests, sharded, flow, expected in (
            ({row['test']}, False, stopped, True),
            ({row['test']}, True, stopped, False),
            ({row['test']}, True, REAL, True),
            (set(), False, REAL, False),
        ):
            with self.subTest(tests=tests, sharded=sharded), mock.patch(f'{__name__}.light_scope', return_value=(tests, sharded)):
                self.assertEqual(runs(flow, row, outputs, 'pull_request'), expected)

    def test_browser_startup_check(self) -> None:
        row = {'job': 'e2e-per-thread', 'path': 'a', 'test': 'web/e2e/a.startup.ts'}
        stopped = copy.deepcopy(REAL)
        stopped.ci['jobs']['e2e-per-thread']['if'] = 'inputs.full'
        light = {'mode': 'light', 'rust': 'false'}
        for flow, outputs, e2e, sharded, event, expected in (
            (REAL, light, True, False, 'pull_request', True),
            (stopped, light, True, False, 'pull_request', True),
            (REAL, light, True, True, 'pull_request', True),
            (stopped, light, True, True, 'pull_request', False),
            (stopped, {**light, 'rust': 'true'}, True, False, 'pull_request', False),
            (REAL, light, False, True, 'pull_request', False),
            (REAL, {'mode': 'full', 'rust': 'true'}, True, False, 'pull_request', False),
            (REAL, {'mode': 'full', 'rust': 'true'}, False, False, 'workflow_dispatch', True),
        ):
            with (
                self.subTest(outputs=outputs, e2e=e2e, sharded=sharded, event=event),
                mock.patch(f'{__name__}.light_scope', return_value=(set(), sharded)),
                mock.patch(f'{__name__}.light_e2e', return_value=e2e),
            ):
                self.assertEqual(runs(flow, row, outputs, event), expected)

    def test_scope_says_whether_it_is_sharded(self) -> None:
        for tests, sharded in (({'harness/packages/a': ['b.test.ts']}, False), ({'harness/apps/harness': ['b.test.ts']}, True)):
            with self.subTest(tests=tests), mock.patch.object(plan_ci, 'light_scope', return_value={'tests': tests}):
                (directory, _), = tests.items()
                self.assertEqual(light_scope.__wrapped__('a'), ({f'{directory}/b.test.ts'}, sharded))


class StandardCheckDetects(unittest.TestCase):
    def test_reads_the_model_too(self) -> None:
        for path, expected in (
            ('docs/development/guardrails.md', True),
            # 不在樣式裡，只有模型引用它。
            ('harness/apps/harness/cordis.serve.yml', True),
            ('LICENSE', False),
        ):
            with self.subTest(path=path):
                self.assertEqual(detects(DETECT_STEP, path), expected)


class CargoDenyDetects(unittest.TestCase):
    def test_only_rust_dependency_files_and_the_check_itself(self) -> None:
        for path, expected in (
            ('harness/native/sandbox-spawner/Cargo.lock', True),
            ('harness/native/sandbox-spawner/host/Cargo.toml', True),
            ('tools/standard-check/Cargo.lock', True),
            ('Cargo.toml', True),
            ('deny.toml', True),
            # git 替非 ASCII 的路徑加引號。
            ('"tools/\\346\\226\\260/Cargo.lock"', True),
            ('tools/standard-check/.deny.exceptions.toml', True),
            (CARGO_DENY, True),
            ('.github/scripts/cargo_deny_samples.py', True),
            ('.github/scripts/test_check_cargo_deny.py', True),
            ('.github/workflows/ci.yml', False),
            ('.github/scripts/plan_ci.py', False),
            ('harness/native/sandbox-spawner/host/src/lib.rs', False),
            ('docs/Cargo.toml.md', False),
            ('pnpm-lock.yaml', False),
        ):
            with self.subTest(path=path):
                self.assertEqual(detects(CARGO_DENY_DETECT_STEP, path), expected)


class Conditions(unittest.TestCase):
    def test_precedence_and_parentheses(self) -> None:
        values = {'a': '1', 'b': '0', 'inputs.full': 'true'}
        for condition, expected in (
            ("a == '1'", True),
            ("b == '1'", False),
            ("a == '1' || b == '1' && b == '1'", True),
            ("(a == '1' || b == '1') && b == '1'", False),
            ("b == '1' || a == '1'", True),
            ("a == '1' && b == '0'", True),
            ("b == '1' && a == '1'", False),
            ("a == ''", False),
            ("a == '1 2'", False),
            ("a=='1'&&b=='0'", True),
            ("inputs.full || b == '1'", True),
            ("inputs.full && b == '1'", False),
        ):
            with self.subTest(condition=condition):
                self.assertEqual(evaluate(condition, values), expected)


REAL = Workflow.real()


if __name__ == '__main__':
    unittest.main()
