"""護欄宣稱的時機跟 CI 實際的一致（docs/development/guardrails.md）。

宣稱手寫在 `tools/standard-check/model/ci-triggers.toml`，已建的護欄每條至少一列。這裡用三段算出實際的時機來比：
`plan_ci.plan()` 對那個檔的結果、`ci.yml` 裡那個 job 的 `if`、那個 job 的指令有沒有跑到那支測試。
看不懂的 `if` 與指令、找不到的 job 與步驟一律算錯，不猜。
"""

from __future__ import annotations

import copy
import functools
import json
import os
import re
import shlex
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
STANDARD_CHECK = 'tools/standard-check/'
SCRIPTS = '.github/scripts/'
CRATE = 'harness/native/sandbox-spawner/'
RUST_STEP = '測試（musl）'
SPAWNER_TS_STEP = '真的 spawner 跑整合測試'
SCRIPTS_STEP = 'CI 腳本的測試'
DETECT_STEP = '有沒有改到護欄規範'

TRIGGER_KEYS = {'guardrail': str, 'path': str, 'feature_pr': bool, 'full': bool, 'job': str, 'test': str, 'note': str}
TEST_FILE_RE = re.compile(r'\.test\.tsx?$|/tests/.*\.rs$|/test_\w+\.py$')
RUST_TEST_RE = re.compile(rf'^{re.escape(CRATE)}(host/)?tests/\w+\.rs$')
TOKEN_RE = re.compile(r"\s*(?:(?P<op>\(|\)|&&|\|\|)|(?P<name>[\w.-]+)\s*==\s*'(?P<value>[^']*)')\s*")


class Unreadable(Exception):
    """CI 的寫法這裡看不懂，或要找的 job、步驟、檔案不在。"""


@dataclass
class Workflow:
    ci: dict
    spawner: dict
    checks: dict

    @classmethod
    def real(cls) -> Workflow:
        return cls(load(CI), load(SPAWNER_ACTION), load(PLAN_CHECKS))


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


def step(steps: list[dict], key: str, value: str, conditions: tuple[str | None, ...] | None = (None,)) -> dict:
    """`key` 是 `value` 的那一步，紅了不能被放過。它的 `if` 要是 `conditions` 之一；`conditions` 是 None 時由呼叫端自己算。"""
    found = [s for s in steps if s.get(key) == value]
    if len(found) != 1:
        raise Unreadable(f'步驟〈{value}〉有 {len(found)} 個，要剛好一個')
    if (conditions is not None and found[0].get('if') not in conditions) or 'continue-on-error' in found[0]:
        raise Unreadable(f'步驟〈{value}〉的 if 或 continue-on-error 看不懂')
    return found[0]


def command(run: str, program: str) -> list[str]:
    """`run` 裡提到 `program` 的那一行，拆成參數。只收後面接 `| tee <檔>` 的。"""
    lines = [shlex.split(line, comments=True) for line in run.replace('\\\n', ' ').splitlines() if program in line]
    lines = [tokens for tokens in lines if any(program in token for token in tokens)]
    if len(lines) != 1:
        raise Unreadable(f'提到 {program} 的指令有 {len(lines)} 行，要剛好一行')
    tokens = lines[0]
    if tokens[-3:-1] == ['|', 'tee']:
        tokens = tokens[:-3]
    if any(re.fullmatch(r'[|&;<>]+', token) for token in tokens):
        raise Unreadable(f'看不懂的指令：{shlex.join(tokens)}')
    return tokens


def glob_re(pattern: str) -> str:
    return re.escape(pattern.removeprefix('./')).replace(r'\*\*/', '(.*/)?').replace(r'\*', '[^/]*')


def vitest_covers(run: str, job: dict, test: str) -> bool:
    """這行 pnpm 指令有沒有跑到 `test`：篩選有選到它的套件，而且沒給檔名，或有一段檔名是它路徑的一部分。"""
    tokens = command(run, 'pnpm')
    directory = next((d for d in plan_ci.project_dirs().values() if test.startswith(f'{d}/')), None)
    if directory is None or not plan_ci.TEST_RE.search(test):
        raise Unreadable(f'{test} 不是套件裡的測試檔')
    manifest = json.loads((ROOT / directory / 'package.json').read_text(encoding='utf-8'))
    selected, rest = False, tokens[1:]
    while rest and rest[0].startswith('-'):
        option = rest.pop(0)
        if option == '--fail-if-no-match':
            continue
        name, _, value = option.partition('=')
        if name != '--filter' or not (value or rest):
            raise Unreadable(f'看不懂的 pnpm 參數：{option}')
        value = value or rest.pop(0)
        if value.startswith('./'):
            selected |= bool(re.fullmatch(glob_re(value), directory))
        elif re.fullmatch(r'@?[\w./-]+', value):
            selected |= value == manifest['name']
        else:
            raise Unreadable(f'看不懂的 pnpm 篩選：{value}')
    if rest == ['run', 'test']:
        rest = ['exec', *shlex.split(manifest['scripts']['test'])]
    if tokens[0] != 'pnpm' or rest[:3] != ['exec', 'vitest', 'run']:
        raise Unreadable(f'看不懂的測試指令：{shlex.join(tokens)}')
    parts = []
    for token in rest[3:]:
        if shard := re.fullmatch(r'--shard=\$\{\{ matrix\.shard \}\}/(\d+)', token):
            if job['strategy']['matrix'] != {'shard': [*range(1, int(shard[1]) + 1)]}:
                raise Unreadable(f'矩陣沒有涵蓋每一片：{token}')
        elif token.startswith('-'):
            raise Unreadable(f'看不懂的 vitest 參數：{token}')
        else:
            parts.append(token)
    return selected and (not parts or any(part in test[len(directory) + 1:] for part in parts))


def job_of(flow: Workflow, name: str) -> dict:
    job = flow.ci['jobs'].get(name)
    if job is None or 'continue-on-error' in job:
        raise Unreadable(f'ci.yml 沒有 job {name}，或它紅了會被放過')
    return job


def job_runs(flow: Workflow, name: str, outputs: dict[str, str]) -> bool:
    job = job_of(flow, name)
    wired = flow.ci['jobs']['plan']['outputs']
    values = {f'needs.plan.outputs.{k}': v for k, v in outputs.items() if wired.get(k) == f'${{{{ steps.plan.outputs.{k} }}}}'}
    if outputs['mode'] == 'full':
        values['needs.plan.outputs.sharded'] = 'false'
    runs = evaluate(job['if'], values) if 'if' in job else True
    needs = job.get('needs', [])
    for other in [needs] if isinstance(needs, str) else needs:
        if other != 'plan':
            runs = job_runs(flow, other, outputs) and runs
    return runs


def spawner_rust_runs(flow: Workflow, test: str) -> bool:
    if not RUST_TEST_RE.match(test):
        raise Unreadable(f'{test} 不是 workspace 裡會被編成測試的檔')
    used = step(job_of(flow, 'sandbox-spawner')['steps'], 'uses', './.github/actions/sandbox-spawner')
    if used.get('with', {}).get('test', flow.spawner['inputs']['test']['default']) != 'true':
        return False
    run = step(flow.spawner['runs']['steps'], 'name', RUST_STEP, (None, "inputs.test == 'true'"))['run']
    program, *args = command(run, 'cargo_test_parallel.py')[1:]
    # 多出認不得的參數（`--test`、`--exclude`、`|| true`）時，不能確定還是每一支都跑。
    known = {'--locked', '--workspace', '--no-fail-fast', '--features', 'test-hooks', '--target', '$SPAWNER_TARGET'}
    if not program.endswith('/cargo_test_parallel.py') or set(args) - known:
        raise Unreadable(f'看不懂的 cargo 測試指令：{run}')
    return '--workspace' in args


def spawner_ts_covers(flow: Workflow, test: str) -> bool:
    job = job_of(flow, 'sandbox-spawner')
    return vitest_covers(step(job['steps'], 'name', SPAWNER_TS_STEP)['run'], job, test)


@functools.cache
def light_tests(path: str) -> frozenset[str]:
    return frozenset(f'{d}/{f}' for d, files in plan_ci.light_scope([path])['tests'].items() for f in files)


def scripts_run(flow: Workflow, mode: str, outputs: dict[str, str]) -> bool:
    if mode == 'light':
        found = step(job_of(flow, 'plan')['steps'], 'name', SCRIPTS_STEP, None)
        runs = 'if' not in found or evaluate(found['if'], {'steps.plan.outputs.mode': mode})
    else:
        found = step(job_of(flow, 'static')['steps'], 'name', SCRIPTS_STEP)
        runs = job_runs(flow, 'static', outputs)
    if command(found['run'], 'unittest')[:6] != ['python3', '-m', 'unittest', 'discover', '-s', '.github/scripts']:
        raise Unreadable(f'看不懂的指令：{found["run"]}')
    return runs


def standard_check_runs(flow: Workflow, path: str, mode: str) -> bool:
    steps = job_of(flow, 'plan')['steps']
    detect = step(steps, 'name', DETECT_STEP)
    if not re.search(r"grep -Eq '[^']+' changed\.txt", detect['run']):
        raise Unreadable(f'〈{DETECT_STEP}〉取不到樣式')
    check = step(steps, 'uses', './.github/actions/standard-check', None)
    # 目標是 main 的 PR 不跑；這裡只看進 develop 的 PR 與完整一輪，這一段一定成立。
    prefix = "github.base_ref != 'main' && "
    # 真的跑那一步：它除了樣式，還拿模型引用的檔去比。
    with tempfile.TemporaryDirectory() as name:
        tmp = Path(name)
        (tmp / 'changed.txt').write_text(f'{path}\n', encoding='utf-8')
        (tmp / 'tools').symlink_to(ROOT / 'tools')
        env = {**os.environ, 'GITHUB_OUTPUT': str(tmp / 'out')}
        subprocess.run(['bash', '-ec', detect['run']], env=env, cwd=tmp, check=True)
        changed = (tmp / 'out').read_text(encoding='utf-8').strip().removeprefix('changed=')
    return evaluate(
        check.get('if', '').removeprefix(prefix),
        {f'steps.{detect.get("id")}.outputs.changed': changed, 'steps.plan.outputs.mode': mode},
    )


def runs(flow: Workflow, row: dict, outputs: dict[str, str]) -> bool:
    job, test, mode = row['job'], row['test'], outputs['mode']

    def only(expected: str) -> None:
        if job != expected:
            raise Unreadable(f'{test} 由 {expected} 跑，不是 {job}')

    if test.startswith(STANDARD_CHECK):
        only('plan')
        return standard_check_runs(flow, row['path'], mode)
    if test.startswith(f'{SCRIPTS}test_'):
        only('static')
        return scripts_run(flow, mode, outputs)
    if test.startswith(SCRIPTS):
        only('plan')
        step(job_of(flow, 'plan')['steps'], 'uses', './.github/actions/plan-checks')
        found = [s for s in flow.checks['runs']['steps'] if f'python3 {test}' in s.get('run', '')]
        if len(found) != 1:
            raise Unreadable(f'plan-checks 裡跑 {test} 的步驟有 {len(found)} 個，要剛好一個')
        step(found, 'name', found[0]['name'])
        return True
    if test.endswith('.rs'):
        only('sandbox-spawner')
        return spawner_rust_runs(flow, test) and job_runs(flow, job, outputs)
    if job == 'sandbox-spawner':
        return spawner_ts_covers(flow, test) and job_runs(flow, job, outputs)
    if test.startswith('harness/apps/harness/') and spawner_ts_covers(flow, test):
        # 別的 job 選到這幾組也會略過（`spawner-suites.setup.ts`）。
        only('sandbox-spawner')
    # 完整一輪的 job 每次都查，功能 PR 走輕模式時也一樣，寫錯的 job 才不會沒人看。
    covered = vitest_covers(step(job_of(flow, job)['steps'], 'name', 'Test')['run'], job_of(flow, job), test)
    if mode == 'light':
        return test in light_tests(row['path'])
    return covered and job_runs(flow, job, outputs)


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


def problems(claims: dict, model: dict, flow: Workflow) -> list[str]:
    guardrails = {g['id']: g for g in model['guardrail']}
    built = {name for name, g in guardrails.items() if g['status'] == '已建'}
    triggers, excluded = claims.get('trigger', []), claims.get('not_in_ci', [])
    timed, untimed = ({row.get('guardrail') for row in rows} for rows in (triggers, excluded))
    found = [f'{name}：已建，但沒有寫時機' for name in sorted(built - timed - untimed)]
    found += [f'{name}：模型裡沒有這條護欄，或還是計畫' for name in sorted(map(str, (timed | untimed) - built))]
    found += [f'{name}：不能同時有 trigger 與 not_in_ci' for name in sorted(map(str, timed & untimed))]
    for row in excluded:
        name = row.get('guardrail')
        if set(row) != {'guardrail', 'why'} or not str(row['why']).strip():
            found.append(f'{name}：not_in_ci 要有 guardrail 與 why')
        tests = [at for at in guardrails.get(name, {}).get('at', []) if TEST_FILE_RE.search(at.split('：')[0])]
        if tests:
            found.append(f'{name}：有測試（{tests[0]}），不能寫 not_in_ci')
    for row in triggers:
        found += row_problems(flow, row)
    return found


def toml(name: str) -> dict:
    return tomllib.loads((MODEL_DIR / name).read_text(encoding='utf-8'))


class GuardrailTriggers(unittest.TestCase):
    def test_every_built_guardrail_runs_when_it_says(self) -> None:
        self.assertEqual(problems(toml('ci-triggers.toml'), toml('nexus-core.toml'), Workflow.real()), [])


class BadSamples(unittest.TestCase):
    """弄壞一處，就要說出是哪一列的哪一段錯。"""

    def setUp(self) -> None:
        self.claims = toml('ci-triggers.toml')
        self.model = toml('nexus-core.toml')
        self.flow = copy.deepcopy(REAL)

    def reds(self) -> list[str]:
        return problems(self.claims, self.model, self.flow)

    def assert_red(self, *expected: str) -> None:
        found = self.reds()
        for text in expected:
            self.assertTrue(any(text in line for line in found), f'沒有一條含「{text}」：{found}')

    def row(self, guardrail: str, test: str = '') -> dict:
        return next(r for r in self.claims['trigger'] if r['guardrail'] == guardrail and test in r['test'])

    def spawner(self) -> dict:
        return self.flow.ci['jobs']['sandbox-spawner']

    def edit(self, steps: list[dict], name: str, old: str, new: str) -> None:
        found = next(s for s in steps if s.get('name') == name)
        self.assertIn(old, found['run'])
        found['run'] = found['run'].replace(old, new)

    def test_rust_re_without_the_crate(self) -> None:
        pattern = plan_ci.RUST_RE.pattern.replace('|^native/sandbox-spawner/', '')
        self.assertNotEqual(pattern, plan_ci.RUST_RE.pattern)
        with mock.patch.object(plan_ci, 'RUST_RE', re.compile(pattern)):
            self.assert_red('session_log.rs）：feature_pr 寫 True，CI 實際是 False')

    def test_spawner_only_in_full_runs(self) -> None:
        self.spawner()['if'] = "needs.plan.outputs.mode == 'full'"
        self.assert_red('kernel_grant.rs）：feature_pr 寫 True，CI 實際是 False', 'approval.test.ts）：feature_pr 寫 True')

    def test_rust_step(self) -> None:
        steps = self.flow.spawner['runs']['steps']
        self.edit(steps, RUST_STEP, ' --workspace', '')
        self.assert_red('kernel_grant.rs）：full 寫 True，CI 實際是 False')
        self.edit(steps, RUST_STEP, '--no-fail-fast', '--workspace --test spawner')
        self.assert_red('kernel_grant.rs）：full 算不出來：看不懂的 cargo 測試指令')
        steps.remove(next(s for s in steps if s.get('name') == RUST_STEP))
        self.assert_red('kernel_grant.rs）：full 算不出來：步驟〈測試（musl）〉有 0 個')

    def test_spawner_action_told_not_to_test(self) -> None:
        used = next(s for s in self.spawner()['steps'] if s.get('uses') == './.github/actions/sandbox-spawner')
        used['with']['test'] = 'false'
        self.assert_red('kernel_grant.rs）：full 寫 True，CI 實際是 False')

    def test_integration_step(self) -> None:
        steps = self.spawner()['steps']
        self.edit(steps, SPAWNER_TS_STEP, ' src/kernel-leaf.integration', '')
        self.assert_red('approval.test.ts）：feature_pr 寫 True，CI 實際是 False')
        steps.remove(next(s for s in steps if s.get('name') == SPAWNER_TS_STEP))
        self.assert_red('approval.test.ts）：feature_pr 算不出來：步驟〈真的 spawner 跑整合測試〉有 0 個')

    def test_step_that_may_be_skipped_or_ignored(self) -> None:
        for extra in ({'if': 'inputs.full'}, {'continue-on-error': True}):
            with self.subTest(extra=extra):
                self.flow = copy.deepcopy(REAL)
                next(s for s in self.spawner()['steps'] if s.get('name') == SPAWNER_TS_STEP).update(extra)
                self.assert_red('approval.test.ts）：full 算不出來')

    def test_full_job_that_misses_the_package(self) -> None:
        jobs = self.flow.ci['jobs']
        self.edit(jobs['test-packages']['steps'], 'Test', './**/packages/*', './**/apps/*')
        self.assert_red('pair-protocol.test.ts）：full 寫 True，CI 實際是 False')
        jobs['test-harness']['strategy']['matrix']['shard'].pop()
        self.assert_red('session-log-vectors.test.ts）：full 算不出來：矩陣沒有涵蓋每一片')

    def test_job_that_waits_for_one_that_does_not_run(self) -> None:
        self.flow.ci['jobs']['composition-bin']['if'] = "needs.plan.outputs.sharded == 'true'"
        self.assert_red('session-log-vectors.test.ts）：full 寫 True，CI 實際是 False')

    def test_scripts_in_both_modes(self) -> None:
        plan = self.flow.ci['jobs']['plan']['steps']
        next(s for s in plan if s.get('name') == SCRIPTS_STEP)['if'] = "steps.plan.outputs.mode == 'full'"
        self.assert_red('test_check_docs_layout.py）：feature_pr 寫 True，CI 實際是 False')
        self.edit(self.flow.ci['jobs']['static']['steps'], SCRIPTS_STEP, '-s .github/scripts', '-s .github/actions')
        self.assert_red('test_guardrail_triggers.py）：full 算不出來：看不懂的指令')
        self.flow = copy.deepcopy(REAL)
        self.flow.ci['jobs']['static']['if'] = "needs.plan.outputs.mode == 'light'"
        self.assert_red('test_guardrail_triggers.py）：full 寫 True，CI 實際是 False')

    def test_check_script_dropped_from_plan_checks(self) -> None:
        found = next(s for s in self.flow.checks['runs']['steps'] if s.get('name') == '檢查文件位置')
        found['if'] = "github.base_ref == 'main'"
        self.assert_red('/check_docs_layout.py）：full 算不出來：步驟〈檢查文件位置〉的 if')
        self.edit(self.flow.checks['runs']['steps'], '檢查文件位置', 'check_docs_layout.py', 'x.py')
        self.assert_red('/check_docs_layout.py）：full 算不出來：plan-checks 裡跑')

    def test_standard_check_detection(self) -> None:
        steps = self.flow.ci['jobs']['plan']['steps']
        self.edit(steps, DETECT_STEP, r'|docs/development/guardrails\.md$', '')
        self.assert_red('G-standard-check（docs/development/guardrails.md → tools/standard-check/tests/canaries.rs）：feature_pr 寫 True，CI 實際是 False')
        self.edit(steps, DETECT_STEP, 'grep -Eq', 'grep -q')
        self.assert_red('canaries.rs）：full 算不出來：〈有沒有改到護欄規範〉取不到樣式')

    def test_standard_check_condition(self) -> None:
        steps = self.flow.ci['jobs']['plan']['steps']
        check = next(s for s in steps if s.get('uses') == './.github/actions/standard-check')
        condition = check['if']
        check['if'] = condition.replace(" || steps.plan.outputs.mode == 'full'", '')
        self.assertNotEqual(check['if'], condition)
        # 這個檔有改到，所以完整一輪照樣會跑；拿沒改到的檔才看得出少了那一段。
        self.row('G-standard-check')['path'] = 'LICENSE'
        self.assert_red('canaries.rs）：full 寫 True，CI 實際是 False')
        check['if'] = condition.replace('github.base_ref', 'github.head_ref')
        self.assert_red('canaries.rs）：full 算不出來：看不懂的 if')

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
                self.spawner()['if'] = condition
                self.assert_red('kernel_grant.rs）：feature_pr 算不出來', 'kernel_grant.rs）：full 算不出來')

    def test_job_condition_on_the_light_shards(self) -> None:
        # 輕模式分不分片由選到的測試決定，這裡不算，不能當成 false。
        self.spawner()['if'] += " || needs.plan.outputs.sharded == 'true'"
        self.assert_red('kernel_grant.rs）：feature_pr 算不出來：if 用了不認得的 needs.plan.outputs.sharded')

    def test_plan_output_wired_to_something_else(self) -> None:
        self.flow.ci['jobs']['plan']['outputs']['rust'] = '${{ steps.plan.outputs.pack }}'
        self.assert_red('kernel_grant.rs）：feature_pr 算不出來：if 用了不認得的 needs.plan.outputs.rust')

    def test_job_whose_failure_is_ignored(self) -> None:
        self.spawner()['continue-on-error'] = True
        self.assert_red('kernel_grant.rs）：full 算不出來')

    def test_rust_file_that_is_not_a_test_target(self) -> None:
        self.row('G-kernel-sim')['test'] = CRATE + 'host/tests/common/leaf_sim.rs'
        self.assert_red('leaf_sim.rs）：full 算不出來')

    def test_job_missing_or_wrong(self) -> None:
        self.row('G-vec-session-log', '.test.ts')['job'] = 'test-nothing'
        self.row('G-vec-approval', 'integration')['job'] = 'test-harness'
        self.row('G-lease')['job'] = 'static'
        self.assert_red(
            'session-log-vectors.test.ts）：feature_pr 算不出來：ci.yml 沒有 job test-nothing',
            'approval.test.ts）：full 算不出來：',
            'session_log.rs）：full 算不出來：',
        )

    def test_built_guardrail_without_a_row(self) -> None:
        self.claims['trigger'] = [r for r in self.claims['trigger'] if r['guardrail'] != 'G-lease']
        self.assertEqual(self.reds(), ['G-lease：已建，但沒有寫時機'])

    def test_row_for_a_planned_or_unknown_guardrail(self) -> None:
        next(g for g in self.model['guardrail'] if g['id'] == 'G-lease')['status'] = '計畫'
        self.row('G-perm-sim')['guardrail'] = 'G-nothing'
        self.assert_red('G-lease：模型裡沒有這條護欄，或還是計畫', 'G-nothing：模型裡沒有', 'G-perm-sim：已建，但沒有寫時機')

    def test_claim_written_backwards(self) -> None:
        for guardrail, test in (('G-lease', ''), ('G-vec-pair', '.test.ts')):
            for claim in ('feature_pr', 'full'):
                with self.subTest(guardrail=guardrail, claim=claim):
                    self.claims = toml('ci-triggers.toml')
                    row = self.row(guardrail, test)
                    row[claim] = not row[claim]
                    found = self.reds()
                    self.assertEqual(len(found), 1)
                    self.assertIn(f'{claim} 寫 {row[claim]}，CI 實際是 {not row[claim]}', found[0])

    def test_missing_file_and_wrong_fields(self) -> None:
        self.row('G-lease')['path'] = 'harness/native/sandbox-spawner/host/src/nothing.rs'
        self.row('G-perm-sim')['test'] = 'harness/native/sandbox-spawner/host/tests/nothing.rs'
        self.row('G-kernel-tests')['full'] = 'true'
        del self.row('G-kernel-sim')['job']
        self.assert_red('path 的檔不存在', 'test 的檔不存在', 'G-kernel-tests（', 'G-kernel-sim（')
        self.assertEqual(sum('欄位不對' in line for line in self.reds()), 2)

    def test_not_in_ci(self) -> None:
        self.claims['trigger'] = [r for r in self.claims['trigger'] if r['guardrail'] != 'G-ts-closers']
        self.claims['not_in_ci'] = [{'guardrail': 'G-ts-closers', 'why': '靠審查'}]
        self.assertEqual(self.reds(), [])
        self.claims['not_in_ci'][0]['why'] = ' '
        self.assertEqual(self.reds(), ['G-ts-closers：not_in_ci 要有 guardrail 與 why'])
        self.claims['not_in_ci'] = [{'guardrail': 'G-ts-closers', 'why': '靠審查', 'path': 'a'}]
        self.assertEqual(self.reds(), ['G-ts-closers：not_in_ci 要有 guardrail 與 why'])
        self.claims['not_in_ci'] = [{'guardrail': 'G-ts-closers', 'why': '靠審查'}, {'guardrail': 'G-lease', 'why': '靠審查'}]
        self.assert_red('G-lease：不能同時有 trigger 與 not_in_ci', 'G-lease：有測試（')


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


class VitestCommands(unittest.TestCase):
    TEST = 'harness/apps/harness/src/session-log-vectors.test.ts'
    RUN = 'pnpm --filter @nexus/harness --fail-if-no-match exec vitest run'

    def test_selects_by_package_and_file(self) -> None:
        for run, expected in (
            (self.RUN, True),
            (f'{self.RUN} src/a src/session-log | tee "$RUNNER_TEMP/out.txt"', True),
            (f'{self.RUN} src/a', False),
            ('pnpm --filter=@nexus/harness run test', True),
            ('pnpm --filter @nexus/web run test', False),
            ("pnpm '--filter=./**/apps/*' run test", True),
            ("pnpm '--filter=./**/packages/*' run test", False),
        ):
            with self.subTest(run=run):
                self.assertEqual(vitest_covers(run, {}, self.TEST), expected)

    def test_anything_else_is_unreadable(self) -> None:
        for run in (
            'echo ok',
            f'# {self.RUN}',
            f'{self.RUN}\n{self.RUN}',
            f'{self.RUN} || true',
            f'{self.RUN} -t 名字',
            f'pnpm --dir=web {self.RUN[5:]}',
            'pnpm --filter ...@nexus/web... run test',
            'pnpm --filter @nexus/harness run lint',
        ):
            with self.subTest(run=run), self.assertRaises(Unreadable):
                vitest_covers(run, {}, self.TEST)
        for test in ('harness/apps/harness/src/serve.ts', 'docs/a.test.ts'):
            with self.subTest(test=test), self.assertRaises(Unreadable):
                vitest_covers(self.RUN, {}, test)


REAL = Workflow.real()


if __name__ == '__main__':
    unittest.main()
