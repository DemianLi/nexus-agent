"""CI 形狀測試（#1546）：釘住 ci.yml 裡改錯了也不會紅的那幾處。

在 static 與輕的模式的 plan 裡跑（`python3 -m unittest discover -s .github/scripts`）。需要 PyYAML。

釘的東西：
- node-compat 的矩陣、依序跑、真的把矩陣版本交給 setup；
- gate 的 needs 列了每一個 job，判斷段也讀了每一個 job 的結果——只列 needs 不判斷，skipped 會被當成通過；
- 兩處釘在下限的 Node（packed-install、node-compat 的 22.19）對得上 `engines`；
- 同時活躍的 job 峰值在上限之內（ci.yml 檔頭的算式）；
- 輕的模式的 plan 永遠不被跳過、讀得到 develop-cache.yml 存的快取；只改 PR 內文不重跑 gate，例外是 develop → main 與清外部對照的 PR（#2090、#3125）；
- test-harness 與 native agent loop 各自的四片讀同一份耗時（兩者分開存）、排隊的完整一輪各片上傳自己那一份、develop-cache.yml 收進 develop 的快取（#2093、#2498、#4101）；
- sandbox-spawner 只在動到它、動到 CI、完整一輪時跑（例外見 plan_ci.py 的 `RUST_RE` 上方），不准自我跳過，出貨的建置不帶 test-hooks（#1946）；
- 沙箱與打包那兩個 job 用得到的 CI 檔，plan_ci.py 沒有一個當成無關（SandboxInputs，#4786）；
- web 的真瀏覽器 e2e：PR 上只跑出貨的 per-thread，先看跑起來的行程再跑；single 只在完整一輪跑，是自己 build 的獨立 job，不在 static 裡（#1602、#2517、#4326）；
  哪一種 PR 在哪裡跑、gate 要什麼結果是一張真值表（E2ePlacement）；
- 輕的模式 plan 成功、rust 為 false、e2e_job 不是 true、其餘全是 skipped 時 gate 不起 job，條件涵蓋 gate 的每一個 needs；plan 也寫輕的模式的摘要（#2334）；
- release 版原生執行檔的快取：只接受完全命中、鍵涵蓋影響執行檔的檔、沒有就當場編、只有 develop-cache.yml 存（#4326）；
- setup 的 node_modules 快取：只接受完全命中、鍵涵蓋影響內容的檔、存取同一組路徑、只有 develop-cache.yml 存（#2334、#4101）；
- 排隊的完整一輪（post-merge.yml）只能 dispatch、不存快取；develop-cache.yml 在 develop 上存快取、收耗時、跑視覺差異（#4101）。
"""

from __future__ import annotations

import ast
import functools
import json
import os
import re
import subprocess
import tempfile
import tomllib
import unittest
from collections.abc import Callable
from pathlib import Path
from unittest import mock

import yaml

import check_native_inputs
import check_rust_paths
from project_paths import actual, tracked
from testsupport import commit, git
import plan_ci
from node_compat import read_list

ROOT = Path(__file__).resolve().parents[2]
CI = ROOT / '.github' / 'workflows' / 'ci.yml'
SETUP = ROOT / '.github' / 'actions' / 'setup' / 'action.yml'
POST_MERGE = ROOT / '.github' / 'workflows' / 'post-merge.yml'
DEVELOP_CACHE = ROOT / '.github' / 'workflows' / 'develop-cache.yml'
QUEUE = ROOT / '.github' / 'workflows' / 'queue.yml'
PLAN_CHECKS = ROOT / '.github' / 'actions' / 'plan-checks' / 'action.yml'
SPAWNER_ACTION = ROOT / '.github' / 'actions' / 'sandbox-spawner' / 'action.yml'
NATIVE_RELEASE = ROOT / '.github' / 'actions' / 'native-release' / 'action.yml'
MUSL_INSTALL = ROOT / '.github' / 'scripts' / 'install-musl-debs.sh'
WARM_MUSL = ROOT / '.github' / 'workflows' / 'warm-musl-debs.yml'

# ci.yml 檔頭：免費額度同時 20 個 job。排隊合併、它等的完整一輪加上一張分片、要跑真瀏覽器 e2e 的功能 PR 同時跑，要在這之內。
JOB_LIMIT = 20
LIGHT_IF = "steps.plan.outputs.mode == 'light'"
TYPECHECK_CACHE = 'node_modules/.cache/nexus-typecheck'
COMPAT_NODES = {'22.19', '26'}
SPAWNER_CRATE = str(check_rust_paths.check_action(ROOT)[0])
SPAWNER_RELEASE = '${{ github.workspace }}/' + SPAWNER_CRATE + '/target/${{ env.SPAWNER_TARGET }}/release/'
PER_THREAD_ENV = {'NEXUS_E2E_PROCESS_MODEL': 'per-thread', 'NEXUS_SUPERVISOR_BIN': SPAWNER_RELEASE + 'nexus-supervisor'}
SHIPPED_PER_THREAD_ENV = {**PER_THREAD_ENV, 'NEXUS_E2E_COMPOSITION': '1'}
WEB_RUN = 'pnpm --filter @nexus/web --fail-if-no-match run '
# 啟動檢查跟瀏覽器測試在同一步：同一份環境，而且 shell 的 `-e` 讓檢查紅了就不往下跑。
SHIPPED_E2E_RUN = [WEB_RUN + 'test:e2e:startup', WEB_RUN + 'test:e2e']
SHIPPED_E2E_STEP = '真瀏覽器 e2e（per-thread）'


PER_THREAD_REPRESENTATIVES = (
    'embed/serve-login',
    'serve-ops-endpoints',
    'serve-browser-auth',
    'serve-plugin-journal',
    'serve-session-references',
    'serve-thread-fork',
    'serve-thread-reread',
    'goal-server-closing-wire',
)


def fixture_start_wait_ms() -> int:
    fixture = (ROOT / 'harness/apps/harness/src/serve-under-test.fixture.ts').read_text(encoding='utf-8')
    return int(re.search(r'^const START_WAIT_SECONDS = (\d+);', fixture, re.MULTILINE).group(1)) * 1000


def load(path: Path) -> dict:
    return yaml.safe_load(path.read_text(encoding='utf-8'))


def engines_lower_bound() -> str:
    """`engines.node` 第一段範圍的下限，例如 `^22.19.0 || >=24.0.0` → `22.19.0`。"""
    spec = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))['engines']['node']
    match = re.match(r'\s*(?:\^|>=)?\s*(\d+\.\d+\.\d+)', spec)
    if match is None:
        raise AssertionError(f'讀不出 engines.node 的下限：{spec!r}')
    return match.group(1)


GATE_FULL = 'if [ "$MODE" = "full" ] && [ "$TS" = "true" ]; then'
GATE_SKIP = 'elif [ "$MODE" = "light" ] || { [ "$MODE" = "full" ] && [ "$TS" = "false" ]; }; then'


def gate_branches(script: str) -> tuple[str, str]:
    """gate 判斷段裡「全跑且要掃」與「輕的模式或不用掃」兩個分支的原文。"""
    full_at = script.index(GATE_FULL)
    skip_at = script.index(GATE_SKIP)
    else_at = script.index('else', skip_at + len('elif'))
    return script[full_at:skip_at], script[skip_at:else_at]


def loop_pairs(branch: str, verdict: str) -> set[str]:
    """分支裡「逐個要求 <verdict>」那個 for 迴圈列的 job 名稱（`"<job>=$<ENV>"`）。"""
    for match in re.finditer(r'for pair in (.*?); do\n\s*\[ "\$\{pair#\*=\}" = "(\w+)" \]', branch):
        if match.group(2) == verdict:
            return set(re.findall(r'"([\w-]+)=\$\w+"', match.group(1)))
    raise AssertionError(f'找不到要求 {verdict} 的迴圈')

INTERNAL_FLAG = '--expose-' + 'internals'
INTERNAL_ADDON = 'node-addon-require-builtin'
INTERNAL_LOADER_SRC = 'harness/vendor/loader/src/'
THIS_FILE = Path(__file__).resolve().relative_to(ROOT).as_posix()


def internal_loader_trigger(root: Path, files: list[str]) -> str | None:
    lock = root / 'pnpm-lock.yaml'
    if lock.is_file() and INTERNAL_ADDON in lock.read_text(encoding='utf-8'):
        return f'pnpm-lock.yaml 裡有 {INTERNAL_ADDON}'
    for f in files:
        if f.startswith(INTERNAL_LOADER_SRC) or f == THIS_FILE or f.lower().endswith(('.md', '.mdx')):
            continue
        path = root / f
        if path.is_file() and INTERNAL_FLAG.encode() in path.read_bytes():
            return f'{f} 帶 {INTERNAL_FLAG}'
    return None


def covers_pre_v2_loader(matrix: list[str]) -> bool:
    """24.12.0 起 Node 內部 loader 是 v2。setup-node 拿到只寫主版本的 `24` 會跑最新的 24，不算。"""
    for node in matrix:
        match = re.fullmatch(r'24\.(\d+)(?:\.\d+)?', str(node))
        if match and int(match.group(1)) < 12:
            return True
    return False


def internal_loader_gap(root: Path, files: list[str], matrix: list[str]) -> str | None:
    trigger = internal_loader_trigger(root, files)
    if trigger is None or covers_pre_v2_loader(matrix):
        return None
    return (
        f'{trigger}，vendor loader 會碰 Node 內部 loader，但 node-compat 的矩陣 {list(matrix)} 沒有落在 >=24.0 <24.12 的格'
        '（24.0–24.11.1 是 v1，24.12.0 起是 v2）。在 .github/workflows/ci.yml 的 node-compat 矩陣補一格，例如 \'24.11\'。'
    )


class NodeCompatShape(unittest.TestCase):
    def setUp(self) -> None:
        self.ci = load(CI)
        self.job = self.ci['jobs']['node-compat']

    def test_matrix_is_lower_bound_and_next(self) -> None:
        nodes = self.job['strategy']['matrix']['node']
        # 一律是字串：沒加引號的 22.10 會被讀成 22.1。
        self.assertTrue(all(isinstance(n, str) for n in nodes), nodes)
        self.assertEqual(set(nodes), COMPAT_NODES)

    def test_runs_one_cell_at_a_time(self) -> None:
        strategy = self.job['strategy']
        self.assertIs(strategy.get('fail-fast'), False)
        self.assertEqual(strategy.get('max-parallel'), 1)

    def test_matrix_version_reaches_setup(self) -> None:
        setup = [s for s in self.job['steps'] if s.get('uses') == './.github/actions/setup']
        self.assertEqual(len(setup), 1)
        self.assertEqual(setup[0].get('with', {}).get('node-version'), '${{ matrix.node }}')
        setup_node = [s for s in load(SETUP)['runs']['steps'] if str(s.get('uses', '')).startswith('actions/setup-node@')]
        self.assertEqual(len(setup_node), 1)
        self.assertEqual(setup_node[0]['with']['node-version'], '${{ inputs.node-version }}')

    def test_checks_version_before_smoke(self) -> None:
        names = [s.get('name') for s in self.job['steps']]
        self.assertLess(names.index('核對 Node 版本'), names.index('相容冒煙'))

    def test_smoke_list_files_exist(self) -> None:
        files = read_list()
        self.assertTrue(files)
        for f in files:
            self.assertTrue((ROOT / actual(f, lambda c: (ROOT / c).exists())).is_file(), f)

    def test_matrix_covers_pre_v2_loader_when_internals_are_reachable(self) -> None:
        gap = internal_loader_gap(ROOT, tracked(ROOT), self.job['strategy']['matrix']['node'])
        self.assertIsNone(gap, gap)


class InternalLoaderRule(unittest.TestCase):
    TODAY = ['22.19', '26']

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def write(self, name: str, text: str) -> None:
        (self.root / name).write_text(text, encoding='utf-8')

    def test_neither_condition_passes(self) -> None:
        self.write('pnpm-lock.yaml', 'lockfileVersion: 9\n')
        self.write('a.ts', 'export {}\n')
        self.assertIsNone(internal_loader_gap(self.root, ['a.ts'], self.TODAY))

    def test_lockfile_addon_without_pre_v2_cell_fails(self) -> None:
        self.write('pnpm-lock.yaml', f'  {INTERNAL_ADDON}@1.0.0:\n')
        gap = internal_loader_gap(self.root, [], self.TODAY)
        self.assertIsNotNone(gap)
        self.assertIn(INTERNAL_ADDON, gap)
        self.assertIn('pnpm-lock.yaml', gap)
        self.assertIn('>=24.0 <24.12', gap)

    def test_flag_in_file_with_pre_v2_cell_passes(self) -> None:
        self.write('run.sh', f'node {INTERNAL_FLAG} x.js\n')
        self.assertIsNone(internal_loader_gap(self.root, ['run.sh'], [*self.TODAY, '24.11']))

    def test_flag_in_file_without_pre_v2_cell_names_the_file(self) -> None:
        self.write('run.sh', f'node {INTERNAL_FLAG} x.js\n')
        gap = internal_loader_gap(self.root, ['run.sh'], self.TODAY)
        self.assertIsNotNone(gap)
        self.assertIn('run.sh', gap)

    def test_loader_source_and_markdown_do_not_count(self) -> None:
        (self.root / 'harness/vendor/loader/src').mkdir(parents=True)
        self.write('harness/vendor/loader/src/internal.ts', INTERNAL_FLAG)
        self.write('README.md', INTERNAL_FLAG)
        files = ['harness/vendor/loader/src/internal.ts', 'README.md']
        self.assertIsNone(internal_loader_gap(self.root, files, self.TODAY))

    def test_major_only_24_does_not_cover(self) -> None:
        self.assertFalse(covers_pre_v2_loader(['24', '26']))
        self.assertFalse(covers_pre_v2_loader(['24.12']))
        self.assertTrue(covers_pre_v2_loader(['24.0']))


class LowerBound(unittest.TestCase):
    def test_packed_install_runs_engines_lower_bound(self) -> None:
        steps = load(CI)['jobs']['packed-install']['steps']
        setup_node = [s for s in steps if str(s.get('uses', '')).startswith('actions/setup-node@')]
        self.assertEqual(len(setup_node), 1)
        self.assertEqual(str(setup_node[0]['with']['node-version']), engines_lower_bound())

    def test_compat_matrix_has_engines_lower_bound(self) -> None:
        major, minor, _ = engines_lower_bound().split('.')
        self.assertIn(f'{major}.{minor}', load(CI)['jobs']['node-compat']['strategy']['matrix']['node'])


class Gate(unittest.TestCase):
    def setUp(self) -> None:
        self.ci = load(CI)
        self.gate = self.ci['jobs']['gate']
        self.step = next(s for s in self.gate['steps'] if s.get('name') == '彙總')

    def test_needs_every_job(self) -> None:
        others = set(self.ci['jobs']) - {'gate'}
        self.assertEqual(set(self.gate['needs']), others)

    def test_judges_every_job(self) -> None:
        """每個 job 的結果都經 env 交給判斷段，並在兩個分支的迴圈裡被要求 success／skipped。"""
        env = self.step['env']
        script = self.step['run']
        on, off = gate_branches(script)
        required, skipped = loop_pairs(on, 'success'), loop_pairs(off, 'skipped')
        for job in set(self.gate['needs']) - {
            'plan',
            'sandbox-spawner',
            'packed-install',
            'test-light',
            'composition-bin',
            'sandbox-spawner-arm64',
            'e2e-single',
            'e2e-native',
            'e2e-per-thread',
        }:
            with self.subTest(job=job):
                keys = [k for k, v in env.items() if v == f'${{{{ needs.{job}.result }}}}']
                self.assertEqual(len(keys), 1, f'{job} 的結果沒有經 env 交給判斷段')
                self.assertIn(job, skipped)
                self.assertIn(job, required)

    def test_judges_these_jobs_by_their_result(self) -> None:
        for job, key in (
            ('sandbox-spawner', 'SANDBOX_SPAWNER'),
            ('sandbox-spawner-arm64', 'SANDBOX_SPAWNER_ARM64'),
            ('e2e-single', 'E2E_SINGLE'),
            ('e2e-per-thread', 'E2E_PER_THREAD'),
        ):
            with self.subTest(job=job):
                self.assertEqual(self.step['env'][key], f'${{{{ needs.{job}.result }}}}')
                self.assertIn(f'[ "${key}" = "success" ] || fail', self.step['run'])
                self.assertIn(f'[ "${key}" = "skipped" ] || fail', self.step['run'])

    def test_skips_only_when_plan_already_decided(self) -> None:
        """plan 成功、輕的模式、rust 為 false、e2e_job 不是 true、其餘全是 skipped 才不起 job，少一個就照跑。"""
        cond = ' '.join(self.gate['if'].split())
        self.assertTrue(cond.startswith('always() && !('), cond)
        for part in (
            "needs.plan.result == 'success'",
            "needs.plan.outputs.mode == 'light'",
            "needs.plan.outputs.rust == 'false'",
            "needs.plan.outputs.e2e_job != 'true'",
        ):
            with self.subTest(part=part):
                self.assertIn(part, cond)
        # 新增 job 沒列進來，它跑起來 gate 照樣會跳過，它的結果就沒人判。
        for job in set(self.gate['needs']) - {'plan'}:
            with self.subTest(job=job):
                self.assertIn(f"needs.{job}.result == 'skipped'", cond)
        self.assertNotIn('||', cond)

    def test_plan_writes_the_light_summary(self) -> None:
        step = next(s for s in self.ci['jobs']['plan']['steps'] if s.get('name') == '輕的模式的摘要')
        self.assertEqual(step['if'], "steps.plan.outputs.mode == 'light'")
        self.assertIn('GITHUB_STEP_SUMMARY', step['run'])

    def test_reads_the_mode_from_plan(self) -> None:
        """全部 skipped 只在 plan 說是輕的模式時才放行；模式判錯成輕的，靠 Mode 那組測試擋。"""
        self.assertEqual(self.step['env']['MODE'], '${{ needs.plan.outputs.mode }}')
        script = self.step['run']
        self.assertIn(GATE_FULL, script)
        self.assertIn(GATE_SKIP, script)


class PackedInstallGate(unittest.TestCase):
    def run_gate(self, **env: str) -> int:
        step = next(s for s in load(CI)['jobs']['gate']['steps'] if s.get('name') == '彙總')
        base = {key: 'skipped' for key in step['env']}
        base.update(PLAN='success', MODE='light', TS='false', RUST='true', PACK='true', FULL='false', SHARDED='false', E2E_JOB='false',
                    SANDBOX_SPAWNER='success', PACKED_INSTALL='success', GITHUB_STEP_SUMMARY=os.devnull, PATH=os.environ['PATH'])
        base.update(env)
        return subprocess.run(['bash', '-c', step['run']], env=base, capture_output=True).returncode

    def test_packed_install_must_succeed_when_pack(self) -> None:
        self.assertEqual(self.run_gate(), 0)
        for result in ('skipped', 'failure', 'cancelled'):
            with self.subTest(result=result):
                self.assertNotEqual(self.run_gate(PACKED_INSTALL=result), 0)

    def test_packed_install_must_be_skipped_otherwise(self) -> None:
        self.assertEqual(self.run_gate(PACK='false', PACKED_INSTALL='skipped'), 0)
        self.assertNotEqual(self.run_gate(PACK='false', PACKED_INSTALL='success'), 0)
        self.assertNotEqual(self.run_gate(PACK='', PACKED_INSTALL='skipped'), 0)

    def test_plan_exposes_pack(self) -> None:
        ci = load(CI)
        self.assertEqual(ci['jobs']['plan']['outputs']['pack'], '${{ steps.plan.outputs.pack }}')
        step = next(s for s in ci['jobs']['gate']['steps'] if s.get('name') == '彙總')
        self.assertEqual(step['env']['PACK'], '${{ needs.plan.outputs.pack }}')



class CheckOnlyGate(unittest.TestCase):
    """CI 檔只動到無關的那些的 PR（#4572、#4786）：全跑、要掃，但沙箱與打包都不跑。"""

    def run_gate(self, **env: str) -> int:
        step = next(s for s in load(CI)['jobs']['gate']['steps'] if s.get('name') == '彙總')
        base = {key: 'skipped' for key in step['env']}
        base.update(PLAN='success', MODE='full', TS='true', RUST='false', PACK='false', FULL='false', SHARDED='false', E2E_JOB='false',
                    STATIC='success', TYPECHECK='success', TEST_PACKAGES='success', TEST_WEB='success',
                    TEST_HARNESS='success', NODE_COMPAT='success', COMPOSITION_BIN='success',
                    GITHUB_STEP_SUMMARY=os.devnull, PATH=os.environ['PATH'])
        base.update(env)
        return subprocess.run(['bash', '-c', step['run']], env=base, capture_output=True).returncode

    def test_passes_only_with_the_spawner_and_packing_skipped(self) -> None:
        self.assertEqual(self.run_gate(), 0)
        for job in ('SANDBOX_SPAWNER', 'PACKED_INSTALL'):
            for result in ('success', 'failure', 'cancelled'):
                with self.subTest(job=job, result=result):
                    self.assertNotEqual(self.run_gate(**{job: result}), 0)


def yaml_code(node: object) -> str:
    """YAML 裡會執行的字串；名稱與說明不算。"""
    if isinstance(node, dict):
        return '\n'.join(yaml_code(v) for k, v in node.items() if k not in ('name', 'description'))
    if isinstance(node, list):
        return '\n'.join(yaml_code(v) for v in node)
    return without_comment_lines(str(node))


def without_comment_lines(text: str) -> str:
    return '\n'.join(line for line in text.splitlines() if not line.lstrip().startswith(('#', '//')))


def python_code(text: str) -> str:
    tree = ast.parse(text)
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and ast.get_docstring(node) is not None:
            node.body[0] = ast.Pass()
    return ast.unparse(tree)


@functools.cache
def code_of(path: str, text: str) -> str:
    if path.endswith('.yml'):
        return yaml_code(yaml.safe_load(text))
    if path.endswith('.py'):
        return python_code(text)
    if path.endswith('.ts'):
        text = re.sub(r'^\s*/\*.*?\*/', '', text, flags=re.S | re.M)
    return without_comment_lines(text)


def name_pattern(path: str) -> str:
    """別的檔提到 `path` 時的寫法。Python 用模組名（`import`、`-m`、檔名都認得），TypeScript 的 import 寫 `.js`。"""
    file = Path(path)
    if path.startswith('.github/actions/') and file.name == 'action.yml':
        name = re.escape(str(file.parent))
    elif file.suffix == '.py':
        name = re.escape(file.stem)
    elif file.suffix == '.ts':
        name = re.escape(file.stem) + r'\.[jt]s'
    else:
        name = re.escape(file.name)
    return rf'(?<![\w-]){name}(?![\w-])'


CI_PATH_RE = re.compile(r'\.github(?![\w-])[^\s"\'`)]*')
# `check_*.py`、`f'check_{name}.py'`、`'check_' + name`，前面有 `test_` 的也算：說不出是哪一支。
CHECK_GLOB_RE = re.compile(r'(?<![\w-])(?:test_)?check_(?!\w)\S*')


def sandbox_inputs(read: Callable[[str], str]) -> tuple[set[str], set[str]]:
    """沙箱與打包那兩個 job 用得到的檔，以及說不出是哪個檔的寫法。

    從 ci.yml 的兩個 job 與最上層的 `env` 出發，找到一個就接著讀它。整行註解、docstring、YAML 的 `name` 與 `description` 不算。只認得下面幾種，其他一律看不到：

    - 完整寫出 `.github/` 或 `harness/scripts/` 底下某個檔的檔名（`action.yml` 除外，它認目錄），或 crate 的 `bundle.sh`；Python 也認模組名，TypeScript 也認 `.js`。
    - 完整寫出 `.github/actions/<名字>`。
    - 完整寫出根 `package.json` 某支腳本的名字，不管用什麼指令、字串或陣列呼叫。名字跟常用字一樣時（`build`、`test`）會多抓。
    - 對不到檔案的 `.github` 路徑，與開頭是 `check_` 或 `test_check_`、後面卻接著別的符號的名字（`check_*`、`check_{name}`），列為說不出是哪個檔。

    找到的檔只接著讀 `.yml`、`.py`、`.ts`、`.sh`。
    """
    files = [p for p in tracked(ROOT) if p.startswith(('.github/', 'harness/scripts/')) or p == f'{SPAWNER_CRATE}/bundle.sh']
    # 先用純字串比對篩掉絕大多數，再用規則式看前後有沒有別的字。
    targets = [(p, Path(p).parent.name if Path(p).name == 'action.yml' else Path(p).stem, re.compile(name_pattern(p))) for p in files]
    ci_paths = {p for p in files if p.startswith('.github/')}
    actions = {p.removesuffix('/action.yml') for p in ci_paths if p.startswith('.github/actions/')}
    commands = json.loads(read('package.json'))['scripts']
    ci = yaml.safe_load(read('.github/workflows/ci.yml'))
    jobs = ci['jobs']
    queue = [yaml_code(ci.get('env')), yaml_code(jobs['sandbox-spawner']), yaml_code(jobs['packed-install'])]
    found: set[str] = set()
    unresolved: set[str] = set()
    ran: set[str] = set()
    while queue:
        code = queue.pop()
        unresolved |= {m for m in CI_PATH_RE.findall(code) if m not in ci_paths and m not in actions}
        unresolved |= set(CHECK_GLOB_RE.findall(code))
        for name, command in commands.items():
            if name not in ran and name in code and re.search(rf'(?<![\w:-]){re.escape(name)}(?![\w:-])', code):
                ran.add(name)
                queue.append(command)
        for path, word, pattern in targets:
            if path not in found and word in code and pattern.search(code):
                found.add(path)
                if Path(path).suffix in ('.yml', '.py', '.ts', '.sh'):
                    queue.append(code_of(path, read(path)))
    return found, unresolved


class SandboxInputs(unittest.TestCase):
    """plan_ci.py 的 `SANDBOX_FREE_RE` 說無關的檔，沙箱與打包真的都用不到（#4786）。"""

    # 鏈上每一種連法各一個，字面值：找的程式壞了、什麼都沒找到時不會綠。
    REACHED = {
        '.github/actions/sandbox-spawner/action.yml',
        '.github/actions/setup/action.yml',
        '.github/scripts/install-musl-debs.sh',
        '.github/scripts/cargo_test_parallel.py',
        '.github/scripts/check_native_inputs.py',
        '.github/scripts/docker_check.py',
        '.github/docker/seccomp-no-landlock.json',
        'harness/native/sandbox-spawner/bundle.sh',
        'harness/scripts/release/pack.ts',
        'harness/scripts/release/verify-packed-install.ts',
        'harness/scripts/workspace-packages.ts',
    }

    def problems(self, **extra: str) -> tuple[set[str], set[str]]:
        """`extra` 是 `{檔: 接在後面的文字}`。回傳被當成無關卻用得到的檔，與說不出是哪個檔的寫法。"""
        unused = set(extra)

        def read(path: str) -> str:
            unused.discard(path)
            return (ROOT / path).read_text(encoding='utf-8') + extra.get(path, '')

        found, unresolved = sandbox_inputs(read)
        self.assertEqual(unused, set(), '改了沒讀到的檔，這個壞樣本什麼都沒驗')
        return {p for p in found if plan_ci.SANDBOX_FREE_RE.fullmatch(p)}, unresolved

    def test_reaches_every_kind_of_input(self) -> None:
        found, _ = sandbox_inputs(lambda p: (ROOT / p).read_text(encoding='utf-8'))
        self.assertLessEqual(self.REACHED, found)

    def test_nothing_the_jobs_use_is_called_unrelated(self) -> None:
        self.assertEqual(self.problems(), (set(), set()))

    def test_a_used_check_keeps_its_own_test_related(self) -> None:
        found, _ = sandbox_inputs(lambda p: (ROOT / p).read_text(encoding='utf-8'))
        used = {p for p in found if p.startswith('.github/scripts/check_')}
        self.assertIn('.github/scripts/check_native_inputs.py', used)
        for path in sorted(used):
            with self.subTest(path=path):
                self.assertIsNone(plan_ci.SANDBOX_FREE_RE.fullmatch(path.replace('/check_', '/test_check_')))

    def test_a_sample_in_a_file_nobody_reads_is_refused(self) -> None:
        with self.assertRaises(AssertionError):
            self.problems(**{'.github/scripts/check_pr.py': '\n'})

    def test_one_more_use_is_red(self) -> None:
        check = '.github/scripts/check_pr.py'
        action = '.github/actions/sandbox-spawner/action.yml'
        step = '\n    - shell: bash\n      run: {}\n'
        nested = {'.github/scripts/cargo_test_parallel.py': '\nimport project_paths\n', '.github/scripts/project_paths.py': '\nimport check_pr\n'}
        with self.subTest('隔一層才用到'):
            self.assertIn(check, self.problems(**nested)[0])
        for name, path, text in (
            ('action 多呼叫一支', action, step.format('python3 .github/scripts/check_pr.py')),
            ('action 用 -m 呼叫', action, step.format('cd .github/scripts/fixtures/.. && python3 -m check_pr')),
            ('action 的環境變數', action, step.format('python3 "$CHECK"') + f'      env:\n        CHECK: {check}\n'),
            ('腳本多 import 一支', '.github/scripts/cargo_test_parallel.py', '\nimport check_pr\n'),
            ('腳本用 from import', '.github/scripts/check_native_inputs.py', '\nfrom check_pr import main as other\n'),
            ('腳本呼叫', '.github/scripts/docker_check.py', "\nsubprocess.run(['python3', str(ROOT / 'check_pr.py')])\n"),
            ('shell 腳本呼叫', '.github/scripts/install-musl-debs.sh', f'\npython3 {check}\n'),
            ('bundle.sh 呼叫', 'harness/native/sandbox-spawner/bundle.sh', f'\npython3 ../../../{check}\n'),
            ('打包的腳本呼叫', 'harness/scripts/release/pack.ts', f"\nexecFileSync('python3', ['{check}']);\n"),
        ):
            with self.subTest(name):
                self.assertIn(check, self.problems(**{path: text})[0])

    def changed(self, **files: str) -> set[str]:
        """把整個檔換掉再找一次。"""
        return sandbox_inputs(lambda p: files.get(p) or (ROOT / p).read_text(encoding='utf-8'))[0]

    def test_root_scripts_are_followed_however_they_are_called(self) -> None:
        check = '.github/scripts/check_pr.py'
        ci, package = load(CI), json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))
        package['scripts']['zz'] = f'python3 {check}'
        for command in ('pnpm run zz', 'pnpm zz', 'pnpm --silent run zz', 'pnpm -C . zz', 'pnpm --reporter silent run zz', 'pnpm run "zz"',
                        'pnpm \\\n  run zz', 'npm run zz', 'node --run zz'):
            with self.subTest(command=command):
                jobs = {**ci['jobs'], 'packed-install': {'steps': [{'run': command}]}}
                self.assertIn(check, self.changed(**{'package.json': json.dumps(package), '.github/workflows/ci.yml': yaml.safe_dump({'jobs': jobs})}))
        for command in ('pnpm run zz:other', 'pnpm run other:zz', 'pnpm run zz-other', 'pnpm run zzz'):
            with self.subTest(command=command):
                jobs = {**ci['jobs'], 'packed-install': {'steps': [{'run': command}]}}
                self.assertNotIn(check, self.changed(**{'package.json': json.dumps(package), '.github/workflows/ci.yml': yaml.safe_dump({'jobs': jobs})}))

    def test_every_root_script_the_jobs_run_today_is_followed(self) -> None:
        """`build:lib` 由 pack.ts 用陣列 `['run', 'build:lib']` 呼叫，其餘兩支由 ci.yml 直接跑。"""
        check = '.github/scripts/check_pr.py'
        for name in ('build:lib', 'release:pack', 'release:verify-packed-install'):
            with self.subTest(name=name):
                package = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))
                package['scripts'][name] += f' && python3 {check}'
                self.assertIn(check, self.changed(**{'package.json': json.dumps(package)}))

    def test_the_workflow_env_is_read(self) -> None:
        ci = load(CI)
        ci['env'] = {'CHECK': '.github/scripts/check_pr.py'}
        self.assertIn('.github/scripts/check_pr.py', self.changed(**{'.github/workflows/ci.yml': yaml.safe_dump(ci)}))

    def test_other_kinds_of_files_are_named_by_their_file_name(self) -> None:
        for path in ('.github/workflows/audit.yml', '.github/scripts/fixtures/guardrail_steps.yml'):
            with self.subTest(path=path):
                step = f'\n    - shell: bash\n      run: cat {path}\n'
                self.assertIn(path, self.problems(**{'.github/actions/sandbox-spawner/action.yml': step})[0])

    def test_a_reference_that_names_no_file_is_red(self) -> None:
        for command in (
            'python3 .github/scripts/check_*.py',
            'python3 -m unittest discover -s .github/scripts',
            'python3 .github/scripts/$NAME',
            'cat .github/workflows/*.yml',
            'ls .github/actions',
            'ls .github/**',
            'cd .github',
            'for f in scripts/check_*.py; do python3 $f; done',
        ):
            with self.subTest(command=command):
                step = f'\n    - shell: bash\n      run: {command}\n'
                self.assertNotEqual(self.problems(**{'.github/actions/sandbox-spawner/action.yml': step})[1], set())

    def test_a_script_that_globs_checks_is_red(self) -> None:
        for code in (
            "for path in Path(__file__).parent.glob('check_*.py'):\n    main(path)",
            "for path in Path(__file__).parent.glob('test_check_*.py'):\n    main(path)",
            "open(f'test_check_{name}.py')",
            "importlib.import_module('check_' + 'pr')",
            "importlib.import_module(f'check_{name}')",
        ):
            with self.subTest(code=code):
                self.assertEqual(len(self.problems(**{'.github/scripts/docker_check.py': f'\n{code}\n'})[1]), 1)

    def test_comments_and_descriptions_are_not_uses(self) -> None:
        for path, text in (
            ('.github/actions/sandbox-spawner/action.yml', '\n    # check_pr.py\n    - name: check_pr.py\n      shell: bash\n      run: |\n        # check_pr.py\n        true\n'),
            ('.github/scripts/cargo_test_parallel.py', '\n# check_pr\nclass A:\n    """check_pr.py"""\n    async def b():\n        """check_pr.py"""\n'),
            ('harness/scripts/release/pack.ts', '\n  /** check_pr.py\n   check_pr.py */\n  // check_pr.py\n'),
        ):
            with self.subTest(path=path):
                self.assertEqual(self.problems(**{path: text}), (set(), set()))


class ChangedFiles(unittest.TestCase):
    """plan-checks 算異動清單：搬檔要新舊路徑都列。只列新路徑時，搬進 `docs/` 的檔會讓沙箱與打包跳過（#4572）。"""

    MOVED = 'harness/native/sandbox-spawner/host/tests/fixtures/tls/ca-a.pem'
    LISTED = '.github/scripts/docs_layout.py'
    TARGET = 'docs/fixtures/ca-a.pem'

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        git(self.root, 'init', '-q', '-b', 'develop')
        git(self.root, 'config', 'diff.renames', 'true')
        git(self.root, 'remote', 'add', 'origin', str(self.root))
        self.base = commit(self.root, {self.MOVED: 'cert\n' * 20, self.LISTED: 'a = 1\n'})
        git(self.root, 'checkout', '-q', '-b', 'feature')
        (self.root / self.TARGET).parent.mkdir(parents=True)
        git(self.root, 'mv', self.MOVED, self.TARGET)
        self.head = commit(self.root, {self.LISTED: 'a = 2\n'})

    def test_a_move_lists_both_paths_and_builds_everything(self) -> None:
        step = next(s for s in load(PLAN_CHECKS)['runs']['steps'] if s.get('id') == 'changes')
        for name, event, before in (
            ('pull_request', 'pull_request', ''),
            ('push', 'push', self.base),
            ('push 沒有前一個 commit', 'push', '0' * 40),
        ):
            with self.subTest(name):
                env = {'PATH': os.environ['PATH'], 'EVENT_NAME': event, 'BASE_REF': 'develop', 'BEFORE_SHA': before,
                       'SHA': self.head, 'GITHUB_OUTPUT': os.devnull}
                subprocess.run(['bash', '-c', step['run']], cwd=self.root, env=env, capture_output=True, check=True)
                changed = (self.root / 'changed.txt').read_text(encoding='utf-8').split()
                self.assertEqual(set(changed), {self.MOVED, self.LISTED, self.TARGET})
                built = plan_ci.plan(changed, 'pull_request', 'develop')
                self.assertEqual((built['rust'], built['pack']), ('true', 'true'))


class TestLight(unittest.TestCase):
    def setUp(self) -> None:
        self.ci = load(CI)
        self.job = self.ci['jobs']['test-light']
        self.gate = next(s for s in self.ci['jobs']['gate']['steps'] if s.get('name') == '彙總')

    def run_gate(self, **env: str) -> int:
        base = {key: 'skipped' for key in self.gate['env']}
        if env.get('SHARDED') == 'true':
            base['COMPOSITION_BIN'] = 'success'
        base.update(PLAN='success', MODE='light', TS='false', RUST='false', PACK='false', FULL='false', E2E_JOB='false',
                    GITHUB_STEP_SUMMARY=os.devnull, PATH=os.environ['PATH'])
        base.update(env)
        return subprocess.run(['bash', '-c', self.gate['run']], env=base, capture_output=True).returncode

    def test_one_cell_per_shard_plan_ci_writes(self) -> None:
        cells = self.job['strategy']['matrix']['include']
        self.assertEqual(cells, [{'shard': i + 1, 'index': i} for i in range(plan_ci.SHARD_COUNT)])
        self.assertEqual(self.job['name'], f'test-light (${{{{ matrix.shard }}}}/{plan_ci.SHARD_COUNT})')
        self.assertFalse(self.job['strategy']['fail-fast'])

    def test_runs_its_shard_of_the_plan_list(self) -> None:
        self.assertEqual(self.job['if'], "needs.plan.outputs.sharded == 'true'")
        outputs = self.ci['jobs']['plan']['outputs']
        self.assertEqual(outputs['sharded'], "${{ steps.scope.outputs.sharded || 'false' }}")
        self.assertEqual(outputs['test_shards'], '${{ steps.scope.outputs.test_shards }}')
        step = next(s for s in self.job['steps'] if s.get('name') == 'Test')
        self.assertEqual(step['env']['TESTS'], '${{ fromJSON(needs.plan.outputs.test_shards)[matrix.index] }}')
        self.assertIn('.github/scripts/per_dir.sh "$RUNNER_TEMP/tests.tsv" vitest run', step['run'])
        # 檔名含 `-`（`-` 單獨出現才是沒分到），而且不只一個檔：兩個都要跑到。
        two = 'harness/apps/harness\tsrc/a-b.test.ts\nharness/apps/harness\tsrc/c-d.test.ts\n'
        ran = ['exec vitest run src/a-b.test.ts src/c-d.test.ts']
        self.assertEqual(self.run_step(step, two), (0, ran))
        rc, calls = self.run_step(step, two, vitest=1)
        self.assertNotEqual(rc, 0)
        self.assertEqual(calls, ran)
        self.assertEqual(self.run_step(step, '-'), (0, []))
        rc, calls = self.run_step(step, '')
        self.assertNotEqual(rc, 0)
        self.assertEqual(calls, [])

    def run_step(self, step: dict, tests: str, vitest: int = 0) -> tuple[int, list[str]]:
        with tempfile.TemporaryDirectory() as name:
            tmp = Path(name)
            fake = tmp / 'pnpm'
            fake.write_text(f'#!/bin/sh\necho "$@" >> "{tmp}/calls"\nexit {vitest}\n')
            fake.chmod(0o755)
            env = {**os.environ, 'TESTS': tests, 'RUNNER_TEMP': str(tmp), 'PATH': f'{tmp}:{os.environ["PATH"]}'}
            rc = subprocess.run(['bash', '-c', step['run']], env=env, cwd=ROOT, capture_output=True).returncode
            calls = tmp / 'calls'
            return rc, calls.read_text().splitlines() if calls.exists() else []

    def test_plan_leaves_the_tests_to_it_when_sharded(self) -> None:
        step = next(s for s in self.ci['jobs']['plan']['steps'] if s.get('name') == '型別檢查、format、lint、測試')
        self.assertEqual(step['env']['SHARDED'], '${{ steps.scope.outputs.sharded }}')
        run = step['run']
        start = run.index('tests() {')
        tests = run[start:run.index('\n}\n', start) + 3]
        for sharded, ran in (('true', False), ('false', True)):
            with self.subTest(sharded=sharded), tempfile.TemporaryDirectory() as name:
                tmp = Path(name)
                (tmp / 'light').mkdir()
                (tmp / 'light' / 'tests.tsv').write_text('harness/apps/harness\tsrc/a.test.ts\n')
                script = tmp / '.github' / 'scripts' / 'per_dir.sh'
                script.parent.mkdir(parents=True)
                script.write_text(f'#!/bin/sh\necho "$@" > {tmp}/called\n')
                script.chmod(0o755)
                env = {**os.environ, 'SHARDED': sharded, 'L': str(tmp / 'light')}
                rc = subprocess.run(['bash', '-c', tests + 'tests'], env=env, cwd=tmp, capture_output=True).returncode
                self.assertEqual(rc, 0)
                self.assertEqual((tmp / 'called').exists(), ran)

    def test_gate_judges_it_by_the_sharded_flag(self) -> None:
        self.assertEqual(self.gate['env']['SHARDED'], '${{ needs.plan.outputs.sharded }}')
        self.assertEqual(self.gate['env']['TEST_LIGHT'], '${{ needs.test-light.result }}')
        self.assertEqual(self.run_gate(SHARDED='true', TEST_LIGHT='success'), 0)
        self.assertEqual(self.run_gate(SHARDED='false', TEST_LIGHT='skipped'), 0)
        for result in ('skipped', 'failure', 'cancelled'):
            with self.subTest(result=result):
                self.assertNotEqual(self.run_gate(SHARDED='true', TEST_LIGHT=result), 0)
        self.assertNotEqual(self.run_gate(SHARDED='false', TEST_LIGHT='success'), 0)
        self.assertNotEqual(self.run_gate(SHARDED='', TEST_LIGHT='skipped'), 0)


class PerDir(unittest.TestCase):
    def run_script(self, rows: str, fail_in: str = '') -> tuple[int, list[str]]:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for d in ('a', 'b'):
                (root / d).mkdir()
            bin_dir = root / 'bin'
            bin_dir.mkdir()
            log = root / 'log'
            fake = bin_dir / 'pnpm'
            fake.write_text(f'#!/bin/sh\necho "$(basename "$PWD") $*" >> {log}\n[ "$(basename "$PWD")" != "{fail_in}" ]\n')
            fake.chmod(0o755)
            (root / 'list.tsv').write_text(rows)
            script = ROOT / '.github' / 'scripts' / 'per_dir.sh'
            env = {**os.environ, 'PATH': f'{bin_dir}:{os.environ["PATH"]}'}
            rc = subprocess.run([str(script), 'list.tsv', 'vitest', 'run'], cwd=root, env=env, capture_output=True).returncode
            return rc, log.read_text().splitlines()

    def test_one_call_per_directory(self) -> None:
        rc, calls = self.run_script('a\tx.test.ts\nb\ty.test.ts\na\tz.test.ts\n')
        self.assertEqual(rc, 0)
        self.assertEqual(calls, ['a exec vitest run x.test.ts z.test.ts', 'b exec vitest run y.test.ts'])

    def test_a_list_without_a_trailing_newline_keeps_its_last_row(self) -> None:
        rc, calls = self.run_script('a\tx.test.ts\nb\ty.test.ts')
        self.assertEqual(rc, 0)
        self.assertEqual(calls, ['a exec vitest run x.test.ts', 'b exec vitest run y.test.ts'])

    def test_a_red_directory_fails_but_the_rest_still_run(self) -> None:
        rc, calls = self.run_script('a\tx.test.ts\nb\ty.test.ts\n', fail_in='a')
        self.assertEqual(rc, 1)
        self.assertEqual(len(calls), 2)


# 接在中間那一段某個 job 後面跑的：跟它依序，不另外佔一格。
CHAINED = {'packed-install': 'sandbox-spawner', 'e2e-native': 'e2e-single', 'sandbox-spawner-arm64': 'test-web'}
LIGHT_ONLY = ('test-light',)
FEEDS = {'composition-bin': 'test-harness'}
COMPOSITION_NEEDS = ['plan', 'composition-bin']


def full_peak(jobs: dict) -> int:
    """全跑時 plan 之後、gate 之前那一段同時活躍的 job 數，也就是排隊的完整一輪的峰值。"""
    peak = 0
    for name, job in jobs.items():
        if name in ('plan', 'gate', *LIGHT_ONLY):
            continue
        if name in FEEDS:
            if job.get('needs') != 'plan' or job.get('strategy') is not None or FEEDS[name] not in jobs:
                raise AssertionError(f'{name} 沒有單純餵給 {FEEDS[name]}，算式要重寫')
            continue
        if name in CHAINED:
            if job.get('needs') != ['plan', CHAINED[name]] or job.get('strategy') is not None:
                raise AssertionError(f'{name} 沒有單純接在 {CHAINED[name]} 後面，算式要重寫')
            continue
        if job.get('needs') != ('plan' if name != 'test-harness' else COMPOSITION_NEEDS):
            raise AssertionError(f'{name} 不在中間那一段，算式要重寫')
        strategy = job.get('strategy')
        if strategy is None:
            peak += 1
            continue
        matrix = strategy['matrix']
        cells = len(matrix['include']) if 'include' in matrix else len(next(iter(matrix.values())))
        peak += min(cells, strategy.get('max-parallel', cells))
    return peak


class Budget(unittest.TestCase):
    def test_peak_matches_header(self) -> None:
        self.assertEqual(full_peak(load(CI)['jobs']), 12)

    def test_queue_full_run_and_a_sharded_light_gate_fit(self) -> None:
        """ci.yml 檔頭的算式：排隊合併自己那一個 job，加上它等的完整一輪的峰值（ci.yml 中間那一段加上 post-merge.yml 的 native agent loop），
        加上一張分片、要跑真瀏覽器 e2e 的功能 PR（#4101）。"""
        jobs = load(CI)['jobs']
        # 輕的一輪先是 plan，中間那一段看 plan 的輸出，gate 等它們跑完才開始。
        self.assertEqual(jobs['sandbox-spawner']['needs'], 'plan')
        self.assertIn('sandbox-spawner', jobs['gate']['needs'])
        # sandbox-spawner-arm64、e2e-native 與 e2e-single 只在完整一輪跑，功能 PR 上不跑。前兩個接在別的 job 後面，
        # if 另外帶 `!cancelled()`（理由見 E2eNative），也要 `inputs.full`。
        post_merge_only = ('sandbox-spawner-arm64', 'e2e-native', 'e2e-single')
        self.assertEqual(jobs['e2e-single']['if'], 'inputs.full')
        for name in ('sandbox-spawner-arm64', 'e2e-native'):
            self.assertIn('&& inputs.full &&', jobs[name]['if'], name)
        for name, job in jobs.items():
            if name not in ('plan', 'gate', 'sandbox-spawner', 'packed-install', 'e2e-per-thread', 'composition-bin', *LIGHT_ONLY, *post_merge_only):
                self.assertTrue(job['if'].startswith("needs.plan.outputs.mode == 'full'"), name)
        self.assertEqual(jobs['test-light']['needs'], COMPOSITION_NEEDS)
        # 功能 PR 上 e2e-per-thread 跟 test-light 同時跑，自己一格。
        self.assertEqual(jobs['e2e-per-thread']['needs'], 'plan')
        self.assertNotIn('strategy', jobs['e2e-per-thread'])
        light = len(jobs['test-light']['strategy']['matrix']['include']) + 1
        post_merge = load(POST_MERGE)['jobs']
        native = post_merge['native-loop']['strategy']['matrix']['shard']
        self.assertEqual(post_merge['native-loop']['needs'], ['native-durations', 'native-composition-bin'])
        self.assertNotIn('needs', post_merge['native-composition-bin'])
        self.assertNotIn('needs', post_merge['native-durations'])
        self.assertEqual(post_merge['report']['needs'], ['full', 'native-loop'])
        self.assertEqual(set(post_merge), {'full', 'native-durations', 'native-composition-bin', 'native-loop', 'report'})
        queue = len(load(QUEUE)['jobs'])
        self.assertEqual(queue, 1)
        self.assertEqual(queue + full_peak(jobs) + len(native) + light, 20)
        self.assertLessEqual(queue + full_peak(jobs) + len(native) + light, JOB_LIMIT)


class HostMcpConformance(unittest.TestCase):
    """宿主的 MCP 符合性測試（#2570）全標 `#[ignore]`：沒帶 `--ignored` 時 cargo 也綠、一支都沒跑，所以那一步要帶 `--ignored`
    並核對實際跑到的數目不是 0；對手是 node 起的 server，所以要排在 setup 之後。"""

    def test_runs_ignored_tests_and_checks_the_count(self) -> None:
        for name in ('sandbox-spawner', 'sandbox-spawner-arm64'):
            with self.subTest(job=name):
                steps = load(CI)['jobs'][name]['steps']
                names = [s.get('name') for s in steps]
                step = steps[names.index('宿主的 MCP 符合性測試')]
                self.assertEqual(step['shell'], 'bash')
                self.assertEqual(step['working-directory'], SPAWNER_CRATE)
                self.assertIn('--test mcp_conformance -- --ignored --nocapture', step['run'])
                self.assertIn("grep -Eq 'test result: ok\\. [1-9][0-9]* passed'", step['run'])
                uses = [s.get('uses') for s in steps]
                self.assertLess(uses.index('./.github/actions/setup'), names.index('宿主的 MCP 符合性測試'))
                self.assertLess(uses.index('./.github/actions/sandbox-spawner'), names.index('宿主的 MCP 符合性測試'))


class PairLeafInterop(unittest.TestCase):
    """橋對 TS 葉子的對接測試（#2583）全標 `#[ignore]`：沒帶 `--ignored` 時 cargo 也綠、一支都沒跑，所以那一步要帶 `--ignored`
    並核對實際跑到的數目不是 0（`grep` 讀的要是這一步 `tee` 寫的那個檔，所以整段 `run` 逐行釘）；葉子是 node 起的，所以要排在 setup 之後。"""

    def test_runs_ignored_tests_and_checks_the_count(self) -> None:
        for name in ('sandbox-spawner', 'sandbox-spawner-arm64'):
            with self.subTest(job=name):
                steps = load(CI)['jobs'][name]['steps']
                names = [s.get('name') for s in steps]
                step = steps[names.index('橋對 TS 葉子的對接測試')]
                self.assertEqual(step['shell'], 'bash')
                self.assertEqual(step['working-directory'], SPAWNER_CRATE)
                self.assertEqual(step['run'].splitlines(), [
                    'cargo test --locked -p nexus-host --features test-hooks --target "$SPAWNER_TARGET"'
                    ' --test pair_leaf -- --ignored --nocapture | tee "$RUNNER_TEMP/pair-leaf.txt"',
                    "grep -Eq 'test result: ok\\. [1-9][0-9]* passed' \"$RUNNER_TEMP/pair-leaf.txt\"",
                ])
                uses = [s.get('uses') for s in steps]
                self.assertLess(uses.index('./.github/actions/setup'), names.index('橋對 TS 葉子的對接測試'))
                self.assertLess(uses.index('./.github/actions/sandbox-spawner'), names.index('橋對 TS 葉子的對接測試'))


class E2ePerThread(unittest.TestCase):
    """真瀏覽器 e2e 用出貨的 per-thread 加組合行程跑（#2341、#4326）：`NEXUS_E2E_PROCESS_MODEL` 沒設時 e2e 照 single 跑、照樣綠，
    所以 env 要釘，瀏覽器測試之前也要先跑啟動檢查。"""

    def setUp(self) -> None:
        self.ci = load(CI)
        self.job = self.ci['jobs']['e2e-per-thread']
        self.steps = {s.get('name'): s for s in self.job['steps']}

    def test_runs_e2e_against_the_built_supervisor(self) -> None:
        step = self.steps[SHIPPED_E2E_STEP]
        self.assertEqual(step['run'].splitlines(), SHIPPED_E2E_RUN)
        self.assertEqual(step['env'], SHIPPED_PER_THREAD_ENV)
        uses = [s.get('uses') for s in self.job['steps']]
        self.assertLess(uses.index('./.github/actions/native-release'), self.job['steps'].index(step))

    def test_the_browser_suite_never_starts_after_a_red_startup_check(self) -> None:
        run = self.steps[SHIPPED_E2E_STEP]['run']
        for red, calls in (('test:e2e:startup', 1), ('test:e2e', 2), ('nothing', 2)):
            with self.subTest(red=red), tempfile.TemporaryDirectory() as tmp:
                fake = Path(tmp) / 'pnpm'
                fake.write_text(f'#!/bin/sh\necho "$*" >> "{tmp}/calls"\ncase "$*" in *" {red}") exit 1;; esac\n')
                fake.chmod(0o755)
                # 沒寫 `shell` 的步驟，GitHub 用 `bash -e` 跑。
                rc = subprocess.run(['bash', '-e', '-c', run], env={'PATH': f'{tmp}:{os.environ["PATH"]}'}).returncode
                self.assertEqual(rc == 0, red == 'nothing')
                self.assertEqual(len((Path(tmp) / 'calls').read_text().splitlines()), calls)

    def test_startup_check_keeps_its_bad_samples(self) -> None:
        scripts = json.loads((ROOT / 'web/package.json').read_text(encoding='utf-8'))['scripts']
        self.assertEqual(scripts['test:e2e:startup'], 'vitest run --config vitest.e2e-startup.config.ts')
        config = (ROOT / 'web/vitest.e2e-startup.config.ts').read_text(encoding='utf-8')
        self.assertIn("include: ['e2e/shipped-processes.startup.ts'],", config)
        # 篩掉測試的設定（例如 `testNamePattern`）會讓它一條都沒跑也綠。
        body = config[config.index('  test: {'):]
        self.assertEqual(re.findall(r'^    (\w+):', body, re.M), ['environment', 'include', 'globalSetup', 'testTimeout', 'execArgv'])
        checks = (ROOT / 'web/e2e/shipped-processes.startup.ts').read_text(encoding='utf-8')
        self.assertEqual(
            re.findall(r"^test\('([^']+)'", checks, re.M),
            ['這份環境起來的是 per-thread 加組合行程', '壞樣本：起來的是 single', '壞樣本：per-thread 但沒有組合行程', '壞樣本：一直沒有對話行程', '壞樣本：出貨的行程是別台 serve 的'],
        )
        self.assertIn("test('這份環境起來的是 per-thread 加組合行程', async () => {\n  expect(await missing()).toEqual([]);\n});\n", checks)

    def test_every_per_thread_step_runs_the_shipped_composition(self) -> None:
        per_thread = [s for s in self.job['steps'] if 'NEXUS_E2E_PROCESS_MODEL' in s.get('env', {})]
        self.assertEqual(len(per_thread), 1 + len(PER_THREAD_REPRESENTATIVES))
        for step in per_thread:
            with self.subTest(step=step['name']):
                self.assertEqual({k: step['env'].get(k) for k in SHIPPED_PER_THREAD_ENV}, SHIPPED_PER_THREAD_ENV)
                self.assertNotIn(' -t ', step['run'])

    def test_builds_like_e2e_single(self) -> None:
        """e2e 起的 serve 供應 web 的 dist；兩種行程模型的前置建置要一樣，差異才只在行程模型。"""
        single = next(s for s in self.ci['jobs']['e2e-single']['steps'] if s.get('name') == '建置 lib 與 web')
        self.assertEqual(self.steps['建置 lib 與 web']['run'], single['run'])

    def test_runs_when_full_or_plan_hands_it_over(self) -> None:
        self.assertEqual(self.job['if'], "inputs.full || needs.plan.outputs.e2e_job == 'true'")
        self.assertEqual(self.job['needs'], 'plan')

    def test_only_the_representatives_are_conditional(self) -> None:
        """gate 只看 job 的結果：某一步帶 `if` 被跳過，或帶 `continue-on-error` 紅了不算，job 照樣是 success，e2e 沒跑也放行。"""
        self.assertNotIn('continue-on-error', self.job)
        for step in self.job['steps']:
            name = step.get('name') or step['uses']
            with self.subTest(step=name):
                self.assertNotIn('continue-on-error', step)
                self.assertEqual(step.get('if'), 'inputs.full && !cancelled()' if name.startswith('per-thread 跑 ') else None)

    def test_light_mode_runs_the_same_steps_in_plan(self) -> None:
        """plan 裡跑的那一條：同樣的前置與指令，只差每一步帶同一個 `if`。"""
        steps = self.ci['jobs']['plan']['steps']
        condition = f"{LIGHT_IF} && steps.scope.outputs.e2e == 'true' && steps.scope.outputs.e2e_job != 'true'"
        mine = [s for s in steps if s.get('if') == condition]
        self.assertEqual(
            [{k: v for k, v in s.items() if k != 'if'} for s in mine],
            [{'uses': './.github/actions/native-release'}, self.steps['建置 lib 與 web'], self.steps[SHIPPED_E2E_STEP]],
        )
        names = [s.get('name') for s in steps]
        self.assertLess(names.index('型別檢查、format、lint、測試'), steps.index(mine[0]))
        self.assertFalse([s for s in steps if 'test:e2e' in str(s.get('run', '')) and s not in mine])


class NativeRelease(unittest.TestCase):
    """release 版原生執行檔（#4326）。鍵漏了會影響執行檔的檔，測到的就是 develop 的而不是這張 PR 的；存與取的路徑不一致，快取靜靜沒效。"""

    BINARIES = ('nexus-sandbox-spawner', 'nexus-supervisor', 'nexus-host', 'nexus-composition')

    def setUp(self) -> None:
        self.steps = load(NATIVE_RELEASE)['runs']['steps']
        self.restore = next(s for s in self.steps if s.get('id') == 'binaries')
        self.build = next(s for s in self.steps if s.get('uses') == './.github/actions/sandbox-spawner')
        self.save = next(s for s in self.steps if str(s.get('uses', '')).startswith('actions/cache/save@'))
        self.check = next(s for s in self.steps if s.get('name') == '核對執行檔都在')

    def test_only_an_exact_hit_counts(self) -> None:
        self.assertTrue(self.restore['uses'].startswith('actions/cache/restore@'))
        self.assertEqual(set(self.restore['with']), {'path', 'key'})
        self.assertEqual(self.restore['if'], "inputs.cache == 'true'")

    def test_key_covers_every_input_of_the_build(self) -> None:
        key = self.restore['with']['key']
        for part in ('runner.os', 'runner.arch', 'steps.image.outputs.version'):
            self.assertIn('${{ ' + part + ' }}', key)
        [hashed] = re.findall(r'hashFiles\(([^)]*)\)', key)
        self.assertEqual(
            re.findall(r"'([^']*)'", hashed),
            [
                f'{SPAWNER_CRATE}/**',
                f'!{SPAWNER_CRATE}/target/**',
                # cargo 從 crate 一路往上讀 `.cargo/config.toml`。
                *((parent / '.cargo/**').as_posix() for parent in Path(SPAWNER_CRATE).parents),
                '.github/actions/native-release/action.yml',
                '.github/actions/sandbox-spawner/action.yml',
                '.github/scripts/install-musl-debs.sh',
            ],
        )

    def test_earlier_steps_cannot_change_the_key(self) -> None:
        """plan 裡排在前面的步驟會寫 GITHUB_ENV（例如 RUSTUP_TOOLCHAIN），develop-cache.yml 沒有那些步驟；兩邊的鍵仍要一樣，不然永遠不命中。"""
        steps = load(CI)['jobs']['plan']['steps']
        before = steps[:next(i for i, s in enumerate(steps) if s.get('uses') == './.github/actions/native-release')]
        scripts = [s.get('run', '') for s in before]
        for step in before:
            if str(step.get('uses', '')).startswith('./'):
                scripts += [s.get('run', '') for s in load(ROOT / step['uses'] / 'action.yml')['runs']['steps']]
        written = set(re.findall(r'echo "(\w+)=[^\n]*GITHUB_ENV', '\n'.join(scripts)))
        self.assertIn('RUSTUP_TOOLCHAIN', written)

        expressions = re.findall(r'\$\{\{ (.*?) \}\}', re.sub(r'hashFiles\([^)]*\)', 'hashFiles', self.restore['with']['key']))
        self.assertEqual(expressions, ['runner.os', 'runner.arch', 'steps.image.outputs.version', 'hashFiles'])
        image = next(s for s in self.steps if s.get('id') == 'image')

        def version(**env: str) -> str:
            with tempfile.TemporaryDirectory() as tmp:
                out = Path(tmp) / 'out'
                subprocess.run(['bash', '-e', '-o', 'pipefail', '-c', image['run']], check=True,
                               env={'PATH': os.environ['PATH'], 'GITHUB_OUTPUT': str(out), 'GITHUB_ENV': os.devnull, **env})
                return out.read_text(encoding='utf-8')

        self.assertEqual(version(ImageVersion='1'), 'version=1\n')
        self.assertEqual(version(ImageVersion='1', **{name: 'x' for name in written}), 'version=1\n')

    def test_the_build_sees_only_a_fixed_environment(self) -> None:
        """鍵裡沒有環境變數，所以外面設的一個都不准進編譯：真的跑那一步，`cargo` 換成假的，把收到的環境印出來。"""
        step = next(s for s in load(SPAWNER_ACTION)['runs']['steps'] if s.get('name') == '編譯')
        self.assertNotIn('env', step)
        cc = f'CC_{os.uname().machine}_unknown_linux_musl'
        with tempfile.TemporaryDirectory() as tmp:
            fake = Path(tmp) / 'cargo'
            fake.write_text(f'#!/bin/sh\n/usr/bin/env > "{tmp}/env"\necho "$@" > "{tmp}/args"\n')
            fake.chmod(0o755)
            outside = {name: 'outside' for name in ('RUSTFLAGS', 'RUSTUP_TOOLCHAIN', 'CARGO_INCREMENTAL', 'CARGO_HOME', 'CFLAGS', 'ANYTHING')}
            env = {**outside, 'PATH': f'{tmp}:{os.environ["PATH"]}', 'HOME': tmp, cc: 'musl-gcc', 'SPAWNER_TARGET': 't'}
            subprocess.run(['bash', '--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', step['run']], env=env, check=True)
            seen = dict(line.split('=', 1) for line in (Path(tmp) / 'env').read_text(encoding='utf-8').splitlines())
            # shell 自己補的。
            for name in ('PWD', 'SHLVL', '_', 'OLDPWD'):
                seen.pop(name, None)
            self.assertEqual(seen, {'PATH': env['PATH'], 'HOME': tmp, cc: 'musl-gcc'})
            self.assertEqual((Path(tmp) / 'args').read_text(encoding='utf-8'), 'build --release --locked --workspace --target t\n')

    def test_every_build_checks_its_inputs(self) -> None:
        """鍵只看 crate 目錄，所以每次編完都要查執行檔有沒有用到外面的檔（test_check_native_inputs.py）。"""
        steps = load(SPAWNER_ACTION)['runs']['steps']
        names = [s.get('name') for s in steps]
        at = names.index('核對只用到 crate 裡的檔')
        self.assertLess(names.index('編譯'), at)
        self.assertEqual(steps[at], {
            'name': names[at], 'shell': 'bash',
            'run': f'python3 .github/scripts/check_native_inputs.py {SPAWNER_CRATE} "$SPAWNER_TARGET"',
        })
        self.assertEqual(check_native_inputs.BINARIES, self.BINARIES)

    def test_says_which_copy_it_used(self) -> None:
        """「沒有編 Rust」的證據就是這一句。"""
        step = next(s for s in self.steps if s.get('name') == '說明用的是哪一份')
        self.assertNotIn('if', step)
        self.assertEqual(step['env'], {'HIT': '${{ steps.binaries.outputs.cache-hit }}'})
        for hit, said in (('true', 'develop 存的那一份'), ('false', '這一輪自己編的'), ('', '這一輪自己編的')):
            with self.subTest(hit=hit), tempfile.TemporaryDirectory() as tmp:
                summary = Path(tmp) / 'summary'
                done = subprocess.run(['bash', '-e', '-o', 'pipefail', '-c', step['run']], check=True, capture_output=True, text=True,
                                      env={'PATH': os.environ['PATH'], 'HIT': hit, 'GITHUB_STEP_SUMMARY': str(summary)})
                self.assertIn(said, done.stdout)
                self.assertEqual(summary.read_text(encoding='utf-8'), done.stdout)

    def test_builds_whenever_there_is_no_hit(self) -> None:
        self.assertEqual(self.build['if'], "steps.binaries.outputs.cache-hit != 'true'")
        self.assertEqual(self.build['with'], {'test': 'false'})
        self.assertLess(self.steps.index(self.restore), self.steps.index(self.build))
        self.assertLess(self.steps.index(self.build), self.steps.index(self.check))
        for step in self.steps:
            self.assertNotIn('continue-on-error', step)

    def test_fails_when_a_binary_is_missing(self) -> None:
        self.assertNotIn('if', self.check)
        for gone in (None, *self.BINARIES):
            with self.subTest(gone=gone), tempfile.TemporaryDirectory() as tmp:
                release = Path(tmp) / 'target/t/release'
                release.mkdir(parents=True)
                for name in self.BINARIES:
                    if name != gone:
                        (release / name).touch(0o755)
                env = {'PATH': os.environ['PATH'], 'SPAWNER_TARGET': 't'}
                rc = subprocess.run(['bash', '-e', '-c', self.check['run']], cwd=tmp, env=env, capture_output=True).returncode
                self.assertEqual(rc == 0, gone is None)

    def test_save_matches_restore_and_skips_the_gcc_fallback(self) -> None:
        paths = self.restore['with']['path'].split()
        self.assertEqual(paths, [f'{SPAWNER_CRATE}/target/*/release/{name}' for name in self.BINARIES])
        self.assertEqual(self.save['with']['path'], self.restore['with']['path'])
        self.assertEqual(self.save['with']['key'], '${{ steps.binaries.outputs.cache-primary-key }}')
        self.assertEqual(
            self.save['if'],
            "inputs.save == 'true' && steps.binaries.outputs.cache-hit != 'true' && env.CC_x86_64_unknown_linux_musl == 'musl-gcc'",
        )

    def test_who_uses_it_and_how(self) -> None:
        """只有 develop-cache.yml 存；完整一輪不讀快取，照樣當場編。"""
        inputs = load(NATIVE_RELEASE)['inputs']
        self.assertEqual((inputs['cache']['default'], inputs['save']['default']), ('true', 'false'))
        users = {}
        for path in sorted((ROOT / '.github/workflows').glob('*.yml')):
            for name, job in load(path)['jobs'].items():
                for step in job.get('steps', []):
                    if step.get('uses') == './.github/actions/native-release':
                        users[f'{path.name}:{name}'] = step.get('with', {})
        self.assertEqual(
            users,
            {
                'ci.yml:plan': {},
                'ci.yml:e2e-per-thread': {'cache': "${{ inputs.full && 'false' || 'true' }}"},
                'develop-cache.yml:cache': {'save': 'true'},
            },
        )
        # 帶 `if` 或 `continue-on-error` 就可能悄悄停存，之後每張 PR 都當場編。
        # 放最後：編不出來時，前面幾份已經存好。
        self.assertEqual(load(DEVELOP_CACHE)['jobs']['cache']['steps'][-1], {'uses': './.github/actions/native-release', 'with': {'save': 'true'}})


class E2eNative(unittest.TestCase):
    """真瀏覽器 e2e 用 native agent loop 再跑一輪（#2358）：`NEXUS_E2E_AGENT_LOOP` 沒設時 e2e 照 langgraph 跑、照樣綠，所以 env 要釘。"""

    STEP = '真瀏覽器 e2e（native）'

    def setUp(self) -> None:
        self.ci = load(CI)
        self.job = self.ci['jobs']['e2e-native']
        self.names = [s.get('name') for s in self.job['steps']]
        self.steps = {s.get('name'): s for s in self.job['steps']}

    def test_runs_e2e_on_the_native_loop(self) -> None:
        step = self.steps[self.STEP]
        self.assertEqual(step['run'], 'pnpm --filter @nexus/web --fail-if-no-match run test:e2e')
        self.assertEqual(step['env']['NEXUS_E2E_AGENT_LOOP'], 'native')
        # 不跟 per-thread 交叉：帶了它，single 下的 native 就沒人測。
        self.assertNotIn('NEXUS_E2E_PROCESS_MODEL', step['env'])

    def test_builds_like_e2e_single(self) -> None:
        single = next(s for s in self.ci['jobs']['e2e-single']['steps'] if s.get('name') == '建置 lib 與 web')
        self.assertEqual(self.steps['建置 lib 與 web']['run'], single['run'])

    def test_uploads_screenshots_even_when_red(self) -> None:
        """截圖是交審的證據，紅的那一輪更要看得到：e2e 存到 `NEXUS_E2E_SHOTS`，之後那一步不管成敗都上傳。"""
        shots = self.steps[self.STEP]['env']['NEXUS_E2E_SHOTS']
        upload = next(s for s in self.job['steps'] if str(s.get('uses', '')).startswith('actions/upload-artifact@'))
        self.assertLess(self.names.index(self.STEP), self.job['steps'].index(upload))
        self.assertEqual(upload['if'], 'always()')
        self.assertEqual(upload['with']['path'], shots)
        self.assertEqual(upload['with']['retention-days'], 7)
        # 大版號釘在跟 checkout 同一代（#2358 的派工）。
        checkout = next(s['uses'] for s in self.job['steps'] if str(s.get('uses', '')).startswith('actions/checkout@'))
        self.assertEqual(upload['uses'].split('@')[1], checkout.split('@')[1])

    def test_chained_after_e2e_single_but_runs_when_it_is_red(self) -> None:
        """接在 e2e-single 後面不另佔一格；needs 預設要前一個成功才跑，single 紅了 native 會被 skip，這一輪就看不到 native 本身過不過。
        所以 if 用 `!cancelled()` 換掉預設，plan 沒成功仍不跑。"""
        self.assertEqual(self.job['needs'], ['plan', 'e2e-single'])
        cond = self.job['if'].removeprefix('${{').removesuffix('}}').strip()
        self.assertEqual(cond, "!cancelled() && inputs.full && needs.plan.result == 'success'")

    def test_judged_by_gate(self) -> None:
        step = next(s for s in self.ci['jobs']['gate']['steps'] if s.get('name') == '彙總')
        self.assertEqual(step['env']['E2E_NATIVE'], '${{ needs.e2e-native.result }}')
        self.assertIn('[ "$E2E_NATIVE" = "success" ] || fail', step['run'])
        self.assertIn('[ "$E2E_NATIVE" = "skipped" ] || fail', step['run'])


class UpgradeGuideGate(unittest.TestCase):
    """升級指南與 Markdown 連結的檢查掛在 plan-checks，兩種模式的 plan 都無條件跑，checkout 要帶 tags（#1537）。"""

    def setUp(self) -> None:
        self.steps = load(PLAN_CHECKS)['runs']['steps']
        self.jobs = load(CI)['jobs']

    def test_runs_without_condition(self) -> None:
        for script in ('check_upgrade_guides.py', 'check_md_links.py', 'check_adrs.py', 'check_boundary.py', 'check_e2e_diagnostics.py'):
            with self.subTest(script=script):
                steps = [s for s in self.steps if s.get('run') == f'python3 .github/scripts/{script}']
                self.assertEqual(len(steps), 1)
                self.assertNotIn('if', steps[0])

    def test_ratchets_run_without_condition_and_compare_base_on_prs(self) -> None:
        steps = [s for s in self.steps if 'check_ratchets.py' in str(s.get('run', ''))]
        self.assertEqual(len(steps), 1)
        self.assertNotIn('if', steps[0])
        self.assertIn('check_ratchets.py --base "$(git merge-base "origin/$BASE_REF" HEAD)"', steps[0]['run'])

    def run_docs_layout(self, event: str, checker_exit: int) -> tuple[int, list[str]]:
        """真的跑那段 shell：`python3` 換成假的，記下收到的參數；`git` 換成假的，只認分歧點那一問。"""
        [step] = [s for s in self.steps if 'check_docs_layout.py' in str(s.get('run', ''))]
        with tempfile.TemporaryDirectory() as tmp:
            log = Path(tmp, 'args')
            fakes = {
                'python3': f'printf "%s\\n" "$*" >> "{log}"\nexit {checker_exit}',
                'git': '[ "$*" = "merge-base origin/trunk HEAD" ] && echo abc123',
            }
            for name, body in fakes.items():
                Path(tmp, name).write_text(f'#!/bin/sh\n{body}\n', encoding='utf-8')
                Path(tmp, name).chmod(0o755)
            env = {'PATH': f'{tmp}:{os.environ["PATH"]}', 'EVENT_NAME': event, 'BASE_REF': 'trunk'}
            rc = subprocess.run(['bash', '-c', step['run']], env=env, cwd=tmp, capture_output=True).returncode
            return rc, log.read_text(encoding='utf-8').splitlines() if log.exists() else []

    def test_docs_layout_runs_without_condition_and_compares_base_on_prs(self) -> None:
        [step] = [s for s in self.steps if 'check_docs_layout.py' in str(s.get('run', ''))]
        self.assertNotIn('if', step)
        self.assertNotIn('continue-on-error', step)
        self.assertEqual(step['shell'], 'bash')
        self.assertEqual(step['env'], {'EVENT_NAME': '${{ github.event_name }}', 'BASE_REF': '${{ github.base_ref }}'})
        script = '.github/scripts/check_docs_layout.py'
        for event, args in (('pull_request', f'{script} --base abc123'), ('push', script)):
            for checker_exit in (0, 1):
                with self.subTest(event=event, checker_exit=checker_exit):
                    self.assertEqual(self.run_docs_layout(event, checker_exit), (checker_exit, [args]))

    def test_plan_runs_it_after_full_checkout(self) -> None:
        steps = self.jobs['plan']['steps']
        self.assertNotIn('if', self.jobs['plan'])
        uses = [str(s.get('uses', '')) for s in steps]
        at = next(i for i, u in enumerate(uses) if u.startswith('actions/checkout@'))
        self.assertEqual(steps[at].get('with', {}).get('fetch-depth'), 0)
        self.assertLess(at, uses.index('./.github/actions/plan-checks'))
        self.assertNotIn('if', steps[uses.index('./.github/actions/plan-checks')])


class ReleaseNotesWiring(unittest.TestCase):
    """發版說明（#4516）：release.yml 不在 PR 上跑，拿掉檢查或換回自動生成不會有別的東西紅。"""

    def setUp(self) -> None:
        self.steps = load(CI.with_name('release.yml'))['jobs']['release']['steps']
        self.names = [s.get('name') for s in self.steps]

    def test_check_runs_before_scan_and_pack(self) -> None:
        at = self.names.index('檢查發版說明')
        step = self.steps[at]
        self.assertEqual(step['run'], 'python3 .github/scripts/check_release_notes.py "$VERSION"')
        self.assertEqual(step['env'], {'VERSION': '${{ inputs.version }}'})
        self.assertNotIn('if', step)
        self.assertNotIn('continue-on-error', step)
        self.assertEqual(at, self.names.index('驗證版號格式與重複') + 1)
        self.assertLess(at, self.names.index('漏洞掃描'))
        self.assertLess(at, self.names.index('打包'))

    def test_checkout_brings_tags(self) -> None:
        # 檢查腳本從 tags 算上一版。
        checkout = [s for s in self.steps if str(s.get('uses', '')).startswith('actions/checkout@')]
        self.assertEqual(checkout[0].get('with', {}).get('fetch-depth'), 0)

    def test_release_body_is_the_checked_file(self) -> None:
        run = next(s['run'] for s in self.steps if 'gh release create' in str(s.get('run', '')))
        self.assertIn('--notes-file "docs/release-notes/$VERSION.md"', run)
        self.assertNotIn('--generate-notes', run)
        self.assertNotRegex(run, r'--notes(?!-file)')


class GuardrailsCheck(unittest.TestCase):
    """護欄規範的形式化檢查（docs/development/guardrails.md）：在 plan 裡跑、不另起 job，發版流程不碰它。"""

    ACTION = './.github/actions/standard-check'

    def setUp(self) -> None:
        self.steps = load(CI)['jobs']['plan']['steps']
        self.names = [s.get('name') for s in self.steps]

    def detect(self, changed: str) -> str:
        step = self.steps[self.names.index('有沒有改到護欄規範')]
        with tempfile.TemporaryDirectory() as name:
            tmp = Path(name)
            (tmp / 'changed.txt').write_text(changed)
            (tmp / 'tools').symlink_to(ROOT / 'tools')
            out = tmp / 'out'
            env = {**os.environ, 'GITHUB_OUTPUT': str(out)}
            subprocess.run(['bash', '-c', step['run']], env=env, cwd=tmp, check=True)
            return out.read_text().strip()

    @staticmethod
    def evaluate(condition: str, base: str, changed: str, mode: str) -> bool:
        values = {
            'github.base_ref': base,
            'steps.guardrails.outputs.changed': changed,
            'steps.plan.outputs.mode': mode,
        }
        for name, value in values.items():
            condition = condition.replace(name, repr(value))
        return eval(condition.replace('&&', ' and ').replace('||', ' or '), {'__builtins__': {}})

    def test_runs_in_plan_on_changes_and_full_runs_but_never_on_the_way_to_main(self) -> None:
        check = self.steps[self.names.index('護欄規範')]
        self.assertEqual(set(check), {'name', 'if', 'uses'})
        self.assertEqual(check['uses'], self.ACTION)
        # 偵測那一步沒跑或改了名，輸出就是空的，檢查跟著不跑而且不紅。
        detect = self.steps[self.names.index('有沒有改到護欄規範')]
        self.assertEqual(set(detect), {'name', 'id', 'run'})
        self.assertEqual(detect['id'], 'guardrails')
        # (目標分支, 改到了, 模式) → 跑不跑。目標分支只有 PR 才有值；完整一輪與 push 是空字串。
        for base, changed, mode, runs in (
            ('develop', 'true', 'light', True),
            ('develop', 'false', 'light', False),
            ('develop', 'false', 'full', True),
            ('', 'false', 'full', True),
            ('main', 'false', 'full', False),
            ('main', 'true', 'full', False),
        ):
            with self.subTest(base=base, changed=changed, mode=mode):
                self.assertEqual(self.evaluate(check['if'], base, changed, mode), runs)
        plan = [s.get('id') for s in self.steps].index('plan')
        self.assertLess(plan, self.names.index('護欄規範'))
        self.assertLess(self.names.index('有沒有改到護欄規範'), self.names.index('護欄規範'))
        self.assertNotIn('standard-check', load(CI)['jobs'])

    def test_detects_the_standard_its_model_the_tool_and_its_action(self) -> None:
        for path in (
            'tools/standard-check/model/nexus-core.toml',
            'tools/standard-check/src/lib.rs',
            'docs/development/guardrails.md',
            '.github/actions/standard-check/action.yml',
            'harness/native/sandbox-spawner/rust-toolchain.toml',
        ):
            with self.subTest(path=path):
                self.assertEqual(self.detect(f'web/src/a.tsx\n{path}\n'), 'changed=true')
        self.assertEqual(self.detect(''), 'changed=false')
        for path in ('web/src/a.tsx', 'docs/development/standards.md', 'docs/development/guardrails.md.bak', 'tools/other/a.rs', 'a/tools/standard-check/x'):
            with self.subTest(path=path):
                self.assertEqual(self.detect(f'{path}\n'), 'changed=false')

    def test_detects_every_file_the_model_points_at(self) -> None:
        # 改到、刪掉或改名這些檔的 PR 要自己跑這項檢查，不能等到全跑。changed.txt 用 --no-renames，改名會列出舊路徑。
        model = tomllib.loads((ROOT / 'tools/standard-check/model/nexus-core.toml').read_text(encoding='utf-8'))
        paths = {
            entry.split('：')[0]
            for g in model['guardrail']
            for entry in g['at'] + g.get('canary', [])
            if g['status'] == '已建' or (ROOT / entry.split('：')[0]).is_file()
        }
        self.assertIn('harness/native/sandbox-spawner/host/tests/kernel_permission_sim.rs', paths)
        # 規則的 `at` 是「<路徑> 的 X」「<路徑>〈節〉」，程式碼的前面多一個 `code: `；「定義」不指到檔案。
        rules = [r['at'] for r in model['rule'] if r['at'] != '定義']
        self.assertTrue(any(at.startswith('code: ') for at in rules))
        for at in rules:
            path = re.split('[ 〈]', at.removeprefix('code: '))[0]
            self.assertTrue((ROOT / path).is_file(), at)
            paths.add(path)
        for path in sorted(paths):
            with self.subTest(path=path):
                self.assertEqual(self.detect(f'web/src/a.tsx\n{path}\n'), 'changed=true')

    def test_action_runs_every_check_and_lets_each_one_fail(self) -> None:
        # 逐字比對：多一個 `if`、`continue-on-error`、`|| true` 或 `--no-run`，檢查就等於沒跑。
        action = load(ROOT / '.github' / 'actions' / 'standard-check' / 'action.yml')
        self.assertEqual(set(action), {'name', 'description', 'runs'})
        install, cache, *checks = action['runs']['steps']
        self.assertEqual(set(install), {'name', 'shell', 'run'})
        self.assertIn('harness/native/sandbox-spawner/rust-toolchain.toml', install['run'])
        self.assertEqual(set(cache), {'uses', 'with'})
        for step in checks:
            self.assertEqual(set(step), {'name', 'shell', 'working-directory', 'run'}, step['name'])
            self.assertEqual((step['shell'], step['working-directory']), ('bash', 'tools/standard-check'))
        self.assertEqual(
            [step['run'].strip().split('\n') for step in checks],
            [
                ['cargo fmt --check', 'cargo clippy --locked --all-targets -- -D warnings'],
                ['cargo test --locked'],
                ['cargo run --locked -- --ratchet ratchet.toml --summary "$GITHUB_STEP_SUMMARY" model/nexus-core.toml'],
            ],
        )

    @staticmethod
    def local_uses(path: Path) -> set[Path]:
        """這份 workflow 或 action 用到的本地 action 與 workflow，一路展開，含自己。"""
        seen: set[Path] = set()
        todo = [path]
        while todo:
            page = todo.pop()
            if page in seen:
                continue
            seen.add(page)
            for target in re.findall(r"""uses['"]?:\s*['"]?\./([^\s'"#,}]+)""", page.read_text(encoding='utf-8')):
                found = ROOT / target
                todo.append(found if found.is_file() else found / 'action.yml')
        return seen

    def test_release_never_reaches_the_standard_check(self) -> None:
        reached = self.local_uses(CI.with_name('release.yml'))
        self.assertIn(ROOT / '.github/actions/sandbox-spawner/action.yml', reached)
        self.assertEqual({p.name for p in reached if 'standard-check' in p.read_text(encoding='utf-8')}, set())
        # 同一套走法從 ci.yml 出發找得到它，所以上面的空集合不是走法壞了。
        self.assertIn(ROOT / '.github/actions/standard-check/action.yml', self.local_uses(CI))

    def test_only_ci_uses_the_standard_check(self) -> None:
        pages = [*CI.parent.glob('*.y*ml'), *(ROOT / '.github/actions').glob('*/action.y*ml')]
        users = {str(p.relative_to(ROOT)) for p in pages if 'standard-check' in p.read_text(encoding='utf-8')}
        self.assertEqual(users, {'.github/workflows/ci.yml', '.github/actions/standard-check/action.yml'})


class AuditWiring(unittest.TestCase):
    """漏洞掃描（#1545 步驟 5）接在發版與每日排程上。兩份 workflow 都不在 PR 上跑，拿掉那一步不會有別的東西紅。"""

    SCRIPT = 'python3 .github/scripts/check_audit.py'

    def test_release_scans_before_pack_and_attaches_report(self) -> None:
        steps = load(CI.with_name('release.yml'))['jobs']['release']['steps']
        names = [s.get('name') for s in steps]
        scan = steps[names.index('漏洞掃描')]
        self.assertNotIn('if', scan)
        self.assertIn(f'{self.SCRIPT} --out ".release-out/$report"', scan['run'])
        self.assertIn('report="nexus-agent-${VERSION#v}-audit.json"', scan['run'])
        self.assertIn('sha256sum "$report" > "$report.sha256"', scan['run'])
        self.assertLess(names.index('漏洞掃描'), names.index('打包'))
        run = next(s['run'] for s in steps if 'gh release create' in str(s.get('run', '')))
        self.assertIn('.release-out/*-audit.json', run)

    def test_daily_schedule_runs_the_scan(self) -> None:
        workflow = load(CI.with_name('audit.yml'))
        # PyYAML 把 `on` 讀成 True。
        triggers = workflow[True]
        self.assertEqual(len(triggers['schedule']), 1)
        self.assertNotIn('pull_request', triggers)
        steps = workflow['jobs']['audit']['steps']
        scans = [s for s in steps if s.get('run') == self.SCRIPT]
        self.assertEqual(len(scans), 1)
        self.assertNotIn('if', scans[0])

    CARGO = 'python3 .github/scripts/check_cargo_deny.py'

    def test_release_scans_rust_before_pack_even_when_npm_is_red(self) -> None:
        steps = load(CI.with_name('release.yml'))['jobs']['release']['steps']
        names = [s.get('name') for s in steps]
        scan = steps[names.index('Rust 漏洞掃描')]
        self.assertEqual(scan, {'name': 'Rust 漏洞掃描', 'if': '${{ !cancelled() }}', 'run': f'{self.CARGO} advisories'})
        self.assertLess(names.index('漏洞掃描'), names.index('Rust 漏洞掃描'))
        self.assertLess(names.index('Rust 漏洞掃描'), names.index('打包'))
        # 帶條件的步驟在 Rust 那一步紅了之後可能照跑，打包與發版不能有。
        for step in steps[names.index('Rust 漏洞掃描') + 1:]:
            self.assertNotIn('if', step)

    def test_daily_rust_scan_does_not_wait_for_npm(self) -> None:
        jobs = load(CI.with_name('audit.yml'))['jobs']
        self.assertEqual(set(jobs), {'audit', 'cargo-audit'})
        for job in jobs.values():
            self.assertEqual(set(job), {'name', 'runs-on', 'timeout-minutes', 'steps'})
        self.assertEqual(jobs['cargo-audit']['steps'][-1], {'name': 'Rust 漏洞掃描', 'run': f'{self.CARGO} advisories'})

    def test_a_red_scan_is_never_let_through(self) -> None:
        for name in ('audit.yml', 'release.yml'):
            for job_name, job in load(CI.with_name(name))['jobs'].items():
                for part in (job, *job['steps']):
                    with self.subTest(workflow=name, job=job_name, step=part.get('name')):
                        self.assertNotIn('continue-on-error', part)

    def test_pull_requests_never_scan_rust_vulnerabilities(self) -> None:
        text = CI.read_text(encoding='utf-8')
        self.assertIn(f'{self.CARGO} policy', text)
        self.assertNotIn('check_cargo_deny.py advisories', text)


if __name__ == '__main__':
    unittest.main()


class NonCodeTestInputs(unittest.TestCase):
    """不是 .ts 的測試輸入：只改它的 commit 在全跑那一層要觸發掃描，拿掉對到它的那一條規則，讀它的測試就靜靜不跑。"""

    PATHS = (
        'apps/harness/src/fixtures/session-format/v14/cli.jsonl',
        'apps/harness/src/snapshot/scenarios/plain-reply/snapshot/session.v52.jsonl',
        'apps/harness/src/snapshot/scenarios/plain-reply/recorded.json',
        'apps/harness/src/snapshot/scenarios/approval-resume/patch.yml',
        'docs/reference/persistence-schema.json',
        'docs/reference/persistence-catalog.md',
        'docs/persistence-changes/README.md',
        'docs/persistence-changes/2026-10-23-initial.schema.json',
    )

    def test_a_change_to_only_this_file_scans(self) -> None:
        for path in self.PATHS:
            with self.subTest(path=path):
                self.assertEqual(plan_ci.plan([path], 'push', '')['ts'], 'true')


def assert_nothing_named_gate(test: unittest.TestCase, wf: dict) -> None:
    test.assertNotIn('gate', wf['name'].lower())
    for job_id, job in wf['jobs'].items():
        with test.subTest(job=job_id):
            test.assertNotIn('gate', job_id.lower())
            test.assertNotIn('gate', job.get('name', '').lower())


class E2eManual(unittest.TestCase):
    def setUp(self) -> None:
        self.wf = load(CI.with_name('e2e-manual.yml'))
        self.steps = self.wf['jobs']['repeat']['steps']

    def test_dispatch_only(self) -> None:
        triggers = self.wf[True]
        self.assertEqual(set(triggers), {'workflow_dispatch'})
        self.assertEqual(set(triggers['workflow_dispatch']['inputs']), {'file', 'repeat'})
        assert_nothing_named_gate(self, self.wf)

    def test_builds_then_repeats_with_inputs_in_env(self) -> None:
        checkout, build, repeat = self.steps[0], self.steps[-2], self.steps[-1]
        self.assertEqual(self.wf['permissions'], {'contents': 'read'})
        self.assertEqual(checkout['with'], {'persist-credentials': False})
        e2e_build = next(s for s in load(CI)['jobs']['e2e-single']['steps'] if s.get('name') == '建置 lib 與 web')
        self.assertEqual(build['run'], e2e_build['run'])
        self.assertEqual(repeat['run'], 'python3 .github/scripts/e2e_repeat.py')
        self.assertEqual(repeat['env'], {'E2E_FILE': '${{ inputs.file }}', 'E2E_REPEAT': '${{ inputs.repeat }}'})
        self.assertTrue((ROOT / '.github/scripts/e2e_repeat.py').is_file())


class PostMerge(unittest.TestCase):
    """排隊的完整一輪（#2089、#4101）：排隊合併在合併前對 PR 的分支 dispatch，全跑、不被取消、不是 gate。post-merge.yml 不在 PR 的
    pull_request 上跑，這幾處改錯了只有這組測試會紅。"""

    def setUp(self) -> None:
        self.wf = load(POST_MERGE)
        self.ci = load(CI)

    def test_only_dispatch_starts_it(self) -> None:
        # PyYAML 把 `on` 讀成 True。
        triggers = self.wf[True]
        self.assertEqual(set(triggers), {'workflow_dispatch'})
        self.assertEqual(set(triggers['workflow_dispatch']['inputs']), {'pr'})
        self.assertIs(triggers['workflow_dispatch']['inputs']['pr']['required'], False)

    def test_queue_dispatches_it_and_the_cache_run(self) -> None:
        script = (ROOT / '.github' / 'scripts' / 'queue_merge.py').read_text(encoding='utf-8')
        self.assertIn("FULL_CI = 'post-merge.yml'", script)
        self.assertIn("CACHE_RUN = 'develop-cache.yml'", script)

    def test_saves_no_cache(self) -> None:
        """跑在 PR 的分支上，存進的快取別的分支讀不到，只會佔總額把 develop 的擠掉。"""
        for name, job in self.wf['jobs'].items():
            for step in job.get('steps', []):
                with self.subTest(job=name, step=step.get('name') or step.get('uses')):
                    self.assertFalse(str(step.get('uses', '')).startswith('actions/cache/save@'))
                    self.assertNotIn('save-cache', step.get('with', {}))

    def test_nothing_is_named_gate(self) -> None:
        """required check 比對的是 job 的 name；這支若有 job 叫 gate，它在 develop sha 上的結果會被 develop → main 的 PR 當成 gate。"""
        assert_nothing_named_gate(self, self.wf)

    def test_calls_ci_with_full(self) -> None:
        full = self.wf['jobs']['full']
        self.assertEqual(full['uses'], './.github/workflows/ci.yml')
        self.assertIs(full['with']['full'], True)
        self.assertEqual(self.ci[True]['workflow_call']['inputs']['full']['type'], 'boolean')

    def test_called_run_is_never_cancelled(self) -> None:
        """被呼叫時 group 每個 commit 一個、不取消；呼叫端不另設 concurrency（設成同一個 group 會跟被呼叫端搶同一組）。"""
        self.assertNotIn('concurrency', self.wf)
        concurrency = self.ci['concurrency']
        self.assertIn('(inputs.full && github.sha)', concurrency['group'])
        self.assertEqual(concurrency['cancel-in-progress'], '${{ !inputs.full }}')

    def test_plan_receives_force_full(self) -> None:
        step = next(s for s in self.ci['jobs']['plan']['steps'] if s.get('id') == 'plan')
        self.assertEqual(step['env']['FORCE_FULL'], '${{ inputs.full }}')
        self.assertEqual(step['env']['EVENT_NAME'], '${{ github.event_name }}')
        self.assertEqual(step['env']['BASE_REF'], '${{ github.base_ref }}')

    def test_force_full_ignores_changes(self) -> None:
        self.assertEqual(plan_ci.plan(['README.md'], 'push', '')['ts'], 'false')
        self.assertEqual(plan_ci.plan(['README.md'], 'push', '', force_full=True), {'mode': 'full', 'ts': 'true', 'rust': 'true', 'pack': 'true'})

    def test_grants_what_ci_asks(self) -> None:
        """被呼叫的 workflow 要的權限不能多過呼叫端給的，否則排隊的完整一輪一開始就失敗。"""
        for scope, level in self.ci['permissions'].items():
            with self.subTest(scope=scope):
                self.assertEqual(self.wf['permissions'].get(scope), level)

    def test_report_turns_red_with_the_run(self) -> None:
        report = self.wf['jobs']['report']
        self.assertEqual(report['needs'], ['full', 'native-loop'])
        self.assertEqual(report['if'], 'always()')
        step = report['steps'][0]
        self.assertEqual(step['env']['RESULT'], '${{ needs.full.result }}')
        self.assertEqual(step['env']['NATIVE_RESULT'], '${{ needs.native-loop.result }}')
        self.assertEqual(step['env']['PR'], '${{ inputs.pr }}')
        self.assertNotIn('${{', step['run'])
        self.assertIn('if [ "$RESULT" != "success" ] || [ "$NATIVE_RESULT" != "success" ]', step['run'])
        self.assertNotIn('permissions', report)


    def test_native_loop_runs_the_native_config(self) -> None:
        """native agent loop 的全套（#2356）只在這裡跑：四片都跑 native 的設定，不靠完整一輪。"""
        job = self.wf['jobs']['native-loop']
        self.assertEqual(job['needs'], ['native-durations', 'native-composition-bin'])
        self.assertEqual(job['strategy']['matrix']['shard'], [1, 2, 3, 4])
        run = next(s for s in job['steps'] if s.get('name') == 'Test')['run']
        self.assertIn('--config vitest.native.config.ts', run)
        self.assertIn('--shard="${{ matrix.shard }}/4"', run)

class DevelopCache(unittest.TestCase):
    """develop-cache.yml 不在 PR 上跑，改錯了只有這組測試會紅。"""

    def setUp(self) -> None:
        self.wf = load(DEVELOP_CACHE)
        self.cache = self.wf['jobs']['cache']
        self.steps = {s.get('name') or s.get('uses'): s for s in self.cache['steps']}

    def test_runs_on_develop_push_and_dispatch(self) -> None:
        triggers = self.wf[True]
        self.assertEqual(set(triggers), {'push', 'workflow_dispatch'})
        self.assertEqual(triggers['push'], {'branches': ['develop']})
        self.assertEqual(set(triggers['workflow_dispatch']['inputs']), {'run', 'pr'})

    def test_nothing_is_named_gate(self) -> None:
        assert_nothing_named_gate(self, self.wf)

    def test_jobs_run_one_after_the_other(self) -> None:
        """同時只佔一個 job（ci.yml 檔頭的算式把它當成排隊等空位的那一個）。"""
        self.assertEqual(set(self.wf['jobs']), {'cache', 'visual-diff'})
        self.assertNotIn('needs', self.cache)
        self.assertEqual(self.wf['jobs']['visual-diff']['needs'], 'cache')

    def test_permissions(self) -> None:
        self.assertEqual(self.wf['permissions'], {'contents': 'read'})
        self.assertEqual(self.cache['permissions'], {'contents': 'read', 'actions': 'read'})

    def test_collects_every_shard_from_the_tested_run(self) -> None:
        for kind in ('harness', 'native'):
            fetch = next(s for s in self.cache['steps'] if s.get('with', {}).get('pattern') == f'{kind}-durations-*')
            with self.subTest(kind=kind):
                self.assertTrue(fetch['uses'].startswith('actions/download-artifact@'))
                self.assertEqual(fetch['if'], "inputs.run != ''")
                self.assertIs(fetch['continue-on-error'], True)
                self.assertEqual(fetch['with']['run-id'], '${{ inputs.run }}')
                self.assertEqual(fetch['with']['path'], f'.{kind}-durations')
                self.assertIs(fetch['with']['merge-multiple'], True)
                saves = [s for s in self.cache['steps'] if str(s.get('with', {}).get('key', '')).startswith(f'{kind}-durations-')]
                self.assertEqual(
                    [(s['with']['path'], s['with']['key'], s['if']) for s in saves],
                    [
                        (f'.{kind}-durations/results-{n}.json', f'{kind}-durations-{n}-${{{{ github.sha }}}}', f"hashFiles('.{kind}-durations/results-{n}.json') != ''")
                        for n in (1, 2, 3, 4)
                    ],
                )
                for save in saves:
                    self.assertLess(self.cache['steps'].index(fetch), self.cache['steps'].index(save))

    def test_uploaded_names_match_what_is_collected(self) -> None:
        """上傳的 artifact 名要落在下載的 pattern 裡，不然收不到、靜靜退回舊的耗時。"""
        ci_upload = next(s for s in load(CI)['jobs']['test-harness']['steps'] if s.get('name') == '上傳這一片的耗時')
        native_upload = next(s for s in load(POST_MERGE)['jobs']['native-loop']['steps'] if s.get('name') == '上傳這一片的耗時')
        for upload, kind in ((ci_upload, 'harness'), (native_upload, 'native')):
            with self.subTest(kind=kind):
                self.assertTrue(upload['uses'].startswith('actions/upload-artifact@'))
                self.assertEqual(upload['with']['name'], f'{kind}-durations-${{{{ matrix.shard }}}}')
                self.assertEqual(upload['with']['path'], f'.{kind}-durations/results-${{{{ matrix.shard }}}}.json')

    def test_visual_diff_only_reports(self) -> None:
        """視覺差異（#2766）只報告：自己紅了不讓這一輪紅；排在 cache 後面，不多佔一個同時跑的 job；拿得到上一個 commit。"""
        job = self.wf['jobs']['visual-diff']
        self.assertIs(job['continue-on-error'], True)
        self.assertEqual(job['needs'], 'cache')
        self.assertEqual(job['if'], '${{ !cancelled() }}')
        self.assertEqual(job['steps'][0]['with']['fetch-depth'], 2)
        runs = '\n'.join(step.get('run', '') for step in job['steps'])
        self.assertIn('git worktree add --detach "$RUNNER_TEMP/prev" HEAD^', runs)
        self.assertIn('web/visual/compare.ts', runs)

    def test_visual_diff_comments_on_the_pr(self) -> None:
        """有差時在對應的 PR 留言請作者確認：寫 PR 的權限只給這一個 job，commit 訊息經環境變數傳，沒有留言檔或沒有 PR 號就不留。"""
        job = self.wf['jobs']['visual-diff']
        self.assertEqual(job['permissions'], {'contents': 'read', 'pull-requests': 'write'})
        self.assertNotIn('pull-requests', self.wf['permissions'])
        for name, other in self.wf['jobs'].items():
            if name != 'visual-diff':
                with self.subTest(job=name):
                    self.assertNotIn('pull-requests', other.get('permissions', {}))
        step = next(step for step in job['steps'] if step.get('name') == '有差時在 PR 留言')
        self.assertEqual(step['env']['MESSAGE'], '${{ github.event.head_commit.message }}')
        self.assertEqual(step['env']['PR_INPUT'], '${{ inputs.pr }}')
        self.assertNotIn('${{', step['run'])
        self.assertIn('[ -f "$comment" ] || exit 0', step['run'])
        self.assertIn('gh pr comment "$pr"', step['run'])
        names = [step.get('name') for step in job['steps']]
        self.assertLess(names.index('比對'), names.index('有差時在 PR 留言'))


class LightMode(unittest.TestCase):
    """輕的模式（#2090）：擋合併所需的檢查都在 plan 裡跑，中間那一段 skipped。"""

    def setUp(self) -> None:
        self.plan = load(CI)['jobs']['plan']
        self.light_steps = [s for s in self.plan['steps'] if str(s.get('if', '')).startswith(LIGHT_IF)]

    def test_runs_the_listed_checks(self) -> None:
        runs = '\n'.join(str(s.get('run', '')) + str(s.get('uses', '')) for s in self.light_steps)
        for needle in (
            'python3 -m unittest discover -s .github/scripts',
            'check_lockfile_age.py',
            'plan_ci.py light',
            '.github/scripts/typecheck.sh',
            'prettier --check',
            'eslint',
            'vitest run',
        ):
            with self.subTest(needle=needle):
                self.assertIn(needle, runs)

    def test_lockfile_age_runs_before_install(self) -> None:
        names = [s.get('name') or s.get('uses') for s in self.light_steps]
        self.assertLess(names.index('lockfile 新版本的發布年齡'), names.index('./.github/actions/setup'))

    def test_crate_age_runs_in_both_modes_before_any_rust_build(self) -> None:
        steps = [s.get('name') or s.get('uses') for s in self.plan['steps']]
        at = steps.index('Rust crate 新版本的發布年齡')
        self.assertEqual(self.plan['steps'][at]['if'], "github.event_name == 'pull_request'")
        self.assertLess(steps.index('計算分歧點'), at)
        self.assertLess(at, steps.index('護欄規範'))
        self.assertEqual(load(CI)['jobs']['sandbox-spawner']['needs'], 'plan')


class SandboxSpawner(unittest.TestCase):
    """沙箱 spawner 的 Rust（#1946，D55）：只有該編時編；編了就要真的在有 Landlock 的核心上測，跳過不算綠。"""

    def setUp(self) -> None:
        self.ci = load(CI)
        self.job = self.ci['jobs']['sandbox-spawner']
        self.steps = {s.get('name'): s for s in load(SPAWNER_ACTION)['runs']['steps']}

    def rust(self, changed: list[str], event: str = 'pull_request', base: str = 'develop', full: bool = False) -> str:
        return plan_ci.plan(changed, event, base, force_full=full)['rust']

    def test_builds_only_when_the_spawner_or_ci_changes(self) -> None:
        self.assertEqual(self.rust([f'{SPAWNER_CRATE}/src/main.rs']), 'true')
        self.assertEqual(self.rust([f'{SPAWNER_CRATE}/Cargo.lock']), 'true')
        self.assertEqual(self.rust(['.github/workflows/ci.yml']), 'true')
        self.assertEqual(self.rust(['apps/harness/src/a.ts', 'docs/a.md']), 'false')
        self.assertEqual(self.rust(['apps/harness/src/sandbox-protocol.ts']), 'true')
        self.assertEqual(self.rust(['apps/harness/src/sandbox-spawner-client.ts']), 'true')
        self.assertEqual(self.rust(['apps/harness/src/git-sandbox.ts']), 'true')
        self.assertEqual(self.rust(['apps/harness/src/mcp-sandbox.ts']), 'true')
        self.assertEqual(self.rust(['apps/harness/src/kernel-file-lock.ts']), 'true')
        self.assertEqual(self.rust(['apps/harness/src/kernel-file-lock.integration.test.ts']), 'true')
        self.assertEqual(self.rust(['packages/nexus-plugin-workspace-changes/src/git.ts']), 'true')
        self.assertEqual(self.rust(['apps/harness/src/tool-process.ts']), 'true')
        self.assertEqual(self.rust(['apps/harness/src/ripgrep-sandbox.ts']), 'true')
        self.assertEqual(self.rust(['packages/nexus-host-bridge/src/protocol.ts']), 'true')
        self.assertEqual(self.rust(['packages/nexus-host-bridge/package.json']), 'true')
        for seam in ('process-launcher', 'front-process', 'front-wire', 'front-forward', 'supervisor-client',
                     'supervisor-protocol', 'conversation-process', 'conversation-control', 'host-client', 'peer-socket-auth',
                     'forwarded-principal', 'per-thread.integration.test', 'pair-leaf', 'pair-leaf.test', 'pair-leaf.process.test',
                     'kernel-leaf', 'kernel-leaf-host', 'kernel-tree', 'kernel-leaf.integration.test', 'kernel-tree-commit.integration.test', 'kernel-v2.fixture',
                     'kernel-conformance', 'kernel-conformance.integration.test', 'kernel-composition-testkit',
                     'cli-composition', 'cli-composition.integration.test', 'serve-composition', 'serve-composition.integration.test',
                     'serve-composition.fixture'):
            self.assertEqual(self.rust([f'apps/harness/src/{seam}.ts']), 'true', seam)
        # 這兩支常被碰到，刻意不編 Rust，理由見 plan_ci.py 的 RUST_RE 上方（#2341）。
        self.assertEqual(self.rust(['apps/harness/src/serve.ts']), 'false')
        self.assertEqual(self.rust(['apps/harness/src/wire-handler.ts']), 'false')
        self.assertEqual(self.rust(['docs/a.md'], event='push', base=''), 'false')
        self.assertEqual(self.rust(['README.md'], event='push', base='', full=True), 'true')

    def test_runs_thread_search_under_per_thread(self) -> None:
        """內容搜尋在 per-thread 下搜之前先排空（#2689）：`NEXUS_E2E_PROCESS_MODEL` 沒設時那一檔照 single 跑、照樣綠，所以 env 要釘。"""
        step = next(s for s in self.job['steps'] if s.get('name') == 'per-thread 跑內容搜尋')
        self.assertEqual(
            step['run'],
            "pnpm --filter @nexus/harness --fail-if-no-match exec vitest run src/serve-thread-search -t '批次窗口裡的那一句都搜得到' --testTimeout=60000",
        )
        self.assertEqual({k: step['env'].get(k) for k in PER_THREAD_ENV}, PER_THREAD_ENV)

    def test_runs_fork_deletion_under_per_thread(self) -> None:
        """刪除碰到分叉在 per-thread 下再跑一次（#2957）：env 沒設時照 single 跑、照樣綠，所以 env 要釘。"""
        step = next(s for s in self.job['steps'] if s.get('name') == 'per-thread 跑刪除碰到分叉')
        self.assertEqual(
            step['run'],
            'pnpm --filter @nexus/harness --fail-if-no-match exec vitest run src/serve-thread-fork-deletion src/serve-fork-stash-deleted --testTimeout=60000',
        )
        self.assertEqual({k: step['env'].get(k) for k in PER_THREAD_ENV}, PER_THREAD_ENV)

    def test_runs_thread_log_download_under_per_thread(self) -> None:
        """會話日誌下載在 per-thread 下再跑一次（#3946）：`/log` 由前台答，env 沒設時照 single 跑、照樣綠，所以 env 要釘。"""
        step = next(s for s in self.job['steps'] if s.get('name') == 'per-thread 跑會話日誌下載')
        self.assertEqual(
            step['run'],
            'pnpm --filter @nexus/harness --fail-if-no-match exec vitest run src/thread-log-serve --testTimeout=90000',
        )
        self.assertEqual({k: step['env'].get(k) for k in PER_THREAD_ENV}, PER_THREAD_ENV)

    def test_runs_startup_config_errors_under_per_thread(self) -> None:
        """設定錯在 per-thread 下也要起不來（#3851）：env 沒設時照 single 跑、照樣綠，所以 env 要釘；`-t` 對到的支數也釘，改名後不會靜靜變少。"""
        step = next(s for s in self.job['steps'] if s.get('name') == 'per-thread 跑設定錯起不來')
        self.assertEqual({k: step['env'].get(k) for k in PER_THREAD_ENV}, PER_THREAD_ENV)
        match = re.fullmatch(
            r"pnpm --filter @nexus/harness --fail-if-no-match exec vitest run ((?:src/\S+ )+)-t '([^']+)' --testTimeout=(\d+)",
            step['run'],
        )
        self.assertIsNotNone(match, step['run'])
        # fixture 等滿也帶整段 stderr 拒絕，斷言照樣對得上：逾時不比它短，serve 卡住不結束也會綠。
        self.assertLess(int(match.group(3)), fixture_start_wait_ms())
        files = match.group(1).split()
        pattern = re.compile(match.group(2))
        counts = {}
        for file in files:
            source = (ROOT / 'harness/apps/harness' / f'{file}.test.ts').read_text(encoding='utf-8')
            titles = re.findall(r"^\s*(?:it|describe)(?:\.skipIf\([^)]*\))?\(\s*'([^']*)'", source, re.MULTILINE)
            counts[file] = len([title for title in titles if pattern.search(title)])
        self.assertEqual(
            counts,
            {'src/embed/serve-login': 6, 'src/serve-ops-endpoints': 1, 'src/serve-browser-auth': 2, 'src/permission-wire': 1},
        )

    def test_representative_files_run_under_per_thread_only_in_the_full_run(self) -> None:
        steps = {s.get('name'): s for s in self.ci['jobs']['e2e-per-thread']['steps']}
        for path in PER_THREAD_REPRESENTATIVES:
            with self.subTest(path=path):
                # 留在 sandbox-spawner 的話那個 job 會撞到逾時。
                self.assertNotIn(f'per-thread 跑 {path}', [s.get('name') for s in self.job['steps']])
                step = steps[f'per-thread 跑 {path}']
                self.assertEqual(step['run'], f'pnpm --filter @nexus/harness --fail-if-no-match exec vitest run src/{path}.test.ts --testTimeout=60000')
                self.assertEqual(step.get('if'), 'inputs.full && !cancelled()')
                self.assertEqual({k: step['env'].get(k) for k in SHIPPED_PER_THREAD_ENV}, SHIPPED_PER_THREAD_ENV)
                self.assertTrue((ROOT / f'harness/apps/harness/src/{path}.test.ts').is_file())

    def test_per_thread_timeouts_are_shorter_than_the_fixture_start_wait(self) -> None:
        """逐支的逾時蓋過 `--testTimeout`，兩種都要比 fixture 等起好的時間短，否則 serve 卡住時啟動失敗的斷言照樣對得上。"""
        timeouts = {}
        for step in [*self.job['steps'], *self.ci['jobs']['e2e-per-thread']['steps']]:
            if '--testTimeout' not in step.get('run', '') or step.get('env', {}).get('NEXUS_E2E_PROCESS_MODEL') != 'per-thread':
                continue
            timeouts[step['name']] = int(re.search(r'--testTimeout=(\d+)', step['run']).group(1))
            for file in re.findall(r'src/[\w/-]+', step['run']):
                for path in (ROOT / 'harness/apps/harness').glob(f'{file}*.test.ts'):
                    for value in re.findall(r'^\s*\}, ([\d_]+)\);', path.read_text(encoding='utf-8'), re.MULTILINE):
                        timeouts[f'{path.name}:{value}'] = int(value)
        self.assertEqual({k: v for k, v in timeouts.items() if v >= fixture_start_wait_ms()}, {})

    def test_per_thread_thread_search_filter_matches_one_test(self) -> None:
        """`-t` 篩不到任何一支時 vitest 4 回 exit 0（全部 skipped），測試改名後這一步會靜靜變綠：名字要恰好對到一支 it。"""
        step = next(s for s in self.job['steps'] if s.get('name') == 'per-thread 跑內容搜尋')
        name = re.search(r"-t '([^']+)'", step['run']).group(1)
        source = (ROOT / 'harness/apps/harness/src/serve-thread-search.test.ts').read_text(encoding='utf-8')
        titles = re.findall(r"^\s*it\(\s*'([^']*)'", source, re.MULTILINE)
        matched = [title for title in titles if name in title]
        self.assertEqual(len(matched), 1, matched)

    def test_builds_whenever_packed_install_runs(self) -> None:
        """包裡的 spawner 是這個 job 編的：develop → main 的 PR 只改 TypeScript 也要編。"""
        result = plan_ci.plan(['apps/harness/src/a.ts'], 'pull_request', 'main')
        self.assertEqual((result['mode'], result['ts'], result['rust']), ('full', 'true', 'true'))
        self.assertEqual(self.rust(['docs/a.md'], base='main'), 'false')

    def test_packed_install_packs_the_bundle_this_job_built(self) -> None:
        job = self.ci['jobs']['packed-install']
        self.assertEqual(job['needs'], ['plan', 'sandbox-spawner'])
        use = next(s for s in self.job['steps'] if s.get('uses') == './.github/actions/sandbox-spawner')
        self.assertEqual(
            use['with']['bundle'],
            "${{ needs.plan.outputs.pack == 'true' && 'sandbox-spawner-linux-x64' || '' }}",
        )
        self.assertEqual(job['if'], "needs.plan.outputs.pack == 'true'")
        download = next(s for s in job['steps'] if str(s.get('uses', '')).startswith('actions/download-artifact@'))
        self.assertEqual(download['with']['name'], 'sandbox-spawner-linux-x64')
        steps = {s.get('name'): s for s in job['steps']}
        self.assertIn('--spawner "$RUNNER_TEMP/spawner"', steps['打包']['run'])

    def test_packed_install_verifies_with_the_shipped_supervisor(self) -> None:
        steps = {s.get('name'): s for s in self.ci['jobs']['packed-install']['steps']}
        self.assertNotIn('--supervisor', steps['在 repo 外解開並驗證']['run'])

    def test_bundle_ships_every_native_binary(self) -> None:
        script = (ROOT / SPAWNER_CRATE / 'bundle.sh').read_text()
        self.assertIn('for binary in nexus-sandbox-spawner nexus-supervisor nexus-host nexus-composition; do', script)
        self.assertIn('-p nexus-sandbox-spawner -p nexus-host', script)

    def test_cache_can_be_turned_off(self) -> None:
        """發版傳 cache: 'false'：快取那一步要真的看這個 input。"""
        action = load(SPAWNER_ACTION)
        self.assertEqual(action['inputs']['cache']['default'], 'true')
        caches = [s for s in action['runs']['steps'] if '~/.cargo/registry' in str(s.get('with', {}).get('path', ''))]
        self.assertEqual(len(caches), 2, '存得了的一份與只還原的一份')
        for cache in caches:
            self.assertTrue(cache['if'].startswith("inputs.cache == 'true' && "), cache['if'])

    def test_lints_with_the_pinned_toolchain(self) -> None:
        """fmt 與 clippy 用安裝那一步裝的元件；fmt 紅了 clippy 照樣跑，clippy 警告即錯（#2620）。"""
        self.assertIn('--component clippy --component rustfmt', self.steps['安裝釘住的 Rust']['run'])
        self.assertEqual(self.steps['格式']['run'], 'cargo fmt --all --check')
        self.assertEqual(self.steps['clippy']['if'], "${{ !cancelled() && inputs.test == 'true' }}")
        self.assertEqual(self.steps['clippy']['run'], 'cargo clippy --locked --workspace --all-targets --features test-hooks -- -D warnings')
        names = list(self.steps)
        self.assertLess(names.index('clippy'), names.index('編譯'))

    def test_only_the_jobs_that_just_need_binaries_skip_lint_and_tests(self) -> None:
        """只要 release 執行檔的（#2809）帶 `test: 'false'`：略過的是 fmt、clippy 與兩步測試，編譯不略過、快取只還原不存；
        瀏覽器 e2e 經 native-release 用它（NativeRelease）。其餘用到 action 的 job（含發版）不帶，照舊跑測試。"""
        action = load(SPAWNER_ACTION)
        self.assertEqual(action['inputs']['test']['default'], 'true')
        skipped = sorted(s['name'] for s in action['runs']['steps'] if 'name' in s and "inputs.test == 'true'" in str(s.get('if', '')))
        self.assertEqual(skipped, sorted(['格式', 'clippy', '測試（musl）', '測試（glibc 的子行程）']))
        self.assertNotIn('if', self.steps['編譯'])
        caches = [s for s in action['runs']['steps'] if str(s.get('uses', '')).startswith('actions/cache')]
        self.assertEqual(
            sorted((s['uses'], s['if']) for s in caches if 'target' in s['with']['path']),
            [
                ('actions/cache/restore@v6', "inputs.cache == 'true' && inputs.test != 'true'"),
                ('actions/cache@v6', "inputs.cache == 'true' && inputs.test == 'true'"),
            ],
        )
        users = {}
        for path in (CI, ROOT / '.github' / 'workflows' / 'release.yml', POST_MERGE):
            for name, job in load(path)['jobs'].items():
                for step in job.get('steps', []):
                    if step.get('uses') == './.github/actions/sandbox-spawner':
                        users[(path.name, name)] = step.get('with', {}).get('test', 'true')
        self.assertEqual(
            {key for key, value in users.items() if value != 'true'},
            {('ci.yml', 'composition-bin'), ('post-merge.yml', 'native-composition-bin')},
        )

    def test_bundle_keeps_the_exec_bit(self) -> None:
        """upload-artifact 不保留執行權限，所以先包成 tar。"""
        self.assertIn('tar -cf', self.steps['打 bundle']['run'])
        self.assertIn('./bundle.sh', self.steps['打 bundle']['run'])

    def test_arm64_builds_and_tests_only_in_the_post_merge_run(self) -> None:
        job = self.ci['jobs']['sandbox-spawner-arm64']
        # 接在 test-web 後面不另佔一格；預設要 test-web 成功才跑，所以用 `!cancelled()` 換掉，plan 沒成功仍不跑。
        self.assertEqual(job['needs'], ['plan', 'test-web'])
        cond = job['if'].removeprefix('${{').removesuffix('}}').strip()
        self.assertEqual(cond, "!cancelled() && inputs.full && needs.plan.result == 'success'")
        self.assertEqual(job['runs-on'], 'ubuntu-24.04-arm')
        use = next(s for s in job['steps'] if s.get('uses') == './.github/actions/sandbox-spawner')
        self.assertNotIn('with', use, 'arm64 不出貨，不打 bundle')
        step = next(s for s in self.ci['jobs']['gate']['steps'] if s.get('name') == '彙總')
        self.assertEqual(step['env']['FULL'], '${{ inputs.full }}')

    def test_release_packs_the_x64_bundle_and_only_builds_arm64(self) -> None:
        jobs = load(CI.with_name('release.yml'))['jobs']
        self.assertEqual(jobs['release']['needs'], ['branch', 'sandbox-spawner', 'sandbox-spawner-arm64'])
        # 選錯分支時，spawner 的建置不先跑：兩個都等分支檢查。
        self.assertEqual(jobs['sandbox-spawner']['needs'], 'branch')
        self.assertEqual(jobs['sandbox-spawner-arm64']['needs'], 'branch')
        check = next(s for s in jobs['branch']['steps'] if s.get('name') == '確認執行分支為 main')
        self.assertIn('"refs/heads/main"', check['run'])
        x64 = next(s for s in jobs['sandbox-spawner']['steps'] if s.get('uses') == './.github/actions/sandbox-spawner')
        self.assertEqual(x64['with']['bundle'], 'sandbox-spawner-linux-x64')
        self.assertEqual(x64['with']['cache'], 'false')
        self.assertEqual(jobs['sandbox-spawner-arm64']['runs-on'], 'ubuntu-24.04-arm')
        arm = next(s for s in jobs['sandbox-spawner-arm64']['steps'] if s.get('uses') == './.github/actions/sandbox-spawner')
        self.assertEqual(arm['with'], {'cache': 'false'}, 'arm64 不出貨、不打 bundle；發版不用快取')
        steps = jobs['release']['steps']
        download = next(s for s in steps if str(s.get('uses', '')).startswith('actions/download-artifact@'))
        self.assertEqual(download['with']['name'], 'sandbox-spawner-linux-x64')
        names = [s.get('name') for s in steps]
        self.assertIn('--spawner "$RUNNER_TEMP/spawner"', steps[names.index('打包')]['run'])

    def test_integration_runs_against_the_built_binaries(self) -> None:
        """兩種架構都拿編好的 spawner 與監督行程跑整合測試；env 沒設時測試整支跳過，CI 照樣綠，所以 env 與清單都要釘（#2341）。"""
        release = SPAWNER_RELEASE
        for job in ('sandbox-spawner', 'sandbox-spawner-arm64'):
            step = next(s for s in self.ci['jobs'][job]['steps'] if s.get('name') == '真的 spawner 跑整合測試')
            for suite in ('sandbox-spawner', 'git-sandbox', 'mcp-sandbox', 'kernel-file-lock', 'per-thread', 'serve-composition'):
                self.assertIn(f' src/{suite}.integration', step['run'], (job, suite))
            self.assertEqual(step['env']['NEXUS_SPAWNER_BIN'], release + 'nexus-sandbox-spawner', job)
            self.assertEqual(step['env']['NEXUS_SUPERVISOR_BIN'], release + 'nexus-supervisor', job)
            self.assertEqual(step['env']['NEXUS_COMPOSITION_BIN'], release + 'nexus-composition', job)
            hooks = release.replace('/release/', '/debug/') + 'nexus-composition'
            self.assertEqual(step['env']['NEXUS_COMPOSITION_HOOKS_BIN'], hooks, job)

    def test_light_mode_still_builds(self) -> None:
        result = plan_ci.plan([f'{SPAWNER_CRATE}/src/main.rs'], 'pull_request', 'develop')
        self.assertEqual((result['mode'], result['rust']), ('light', 'true'))

    def test_runs_on_the_plan_flag_not_the_mode(self) -> None:
        self.assertEqual(self.job['if'], "needs.plan.outputs.rust == 'true'")
        self.assertEqual(self.ci['jobs']['plan']['outputs']['rust'], '${{ steps.plan.outputs.rust }}')

    def test_gate_judges_it_by_the_rust_flag(self) -> None:
        step = next(s for s in self.ci['jobs']['gate']['steps'] if s.get('name') == '彙總')
        self.assertEqual(step['env']['RUST'], '${{ needs.plan.outputs.rust }}')

    def test_shipped_build_has_no_test_hooks_and_tests_require_landlock(self) -> None:
        build = self.steps['編譯']['run']
        self.assertIn('--release', build)
        self.assertNotIn('--features', build)
        for name in ('測試（musl）', '測試（glibc 的子行程）'):
            test = self.steps[name]
            self.assertIn('--features test-hooks', test['run'])
            self.assertEqual(test['env']['NEXUS_REQUIRE_LANDLOCK'], '1')

    def test_the_two_test_steps_are_exactly_these(self) -> None:
        """musl 那一輪跑整個 workspace（#4624）；glibc 那一步用 musl 的 spawner 對一支 glibc 的 probe 跑 `tests/spawner.rs`（#4630）。
        整步比對：多一個 `continue-on-error`、少一個參數、拿掉 env 或改掉 `if` 都要紅。"""
        built = '${{ github.workspace }}/' + SPAWNER_CRATE + '/target/debug/examples/probe'
        expected = {
            '測試（musl）': (
                {'NEXUS_REQUIRE_LANDLOCK': '1'},
                'python3 "${{ github.workspace }}/.github/scripts/cargo_test_parallel.py" '
                '--locked --workspace --no-fail-fast --features test-hooks --target "$SPAWNER_TARGET"',
            ),
            '測試（glibc 的子行程）': (
                {'NEXUS_REQUIRE_LANDLOCK': '1', 'NEXUS_SPAWNER_TEST_PROBE': built},
                'cargo build --locked --example probe\n'
                'cargo test --locked --workspace --features test-hooks --target "$SPAWNER_TARGET" --test spawner'
                ' 2>&1 | tee "$RUNNER_TEMP/spawner-glibc-probe.txt"\n'
                "grep -q 'probe：.*（glibc，' \"$RUNNER_TEMP/spawner-glibc-probe.txt\"\n"
                "grep -Eq 'test result: ok\\. [1-9][0-9]* passed' \"$RUNNER_TEMP/spawner-glibc-probe.txt\"\n",
            ),
        }
        for name, (env, run) in expected.items():
            with self.subTest(name):
                self.assertEqual(self.steps[name], {
                    'name': name,
                    'if': "inputs.test == 'true'",
                    'shell': 'bash',
                    'working-directory': SPAWNER_CRATE,
                    'env': env,
                    'run': run,
                })
        names = list(self.steps)
        at = names.index('編譯')
        self.assertEqual(names[at:at + 3], ['編譯', *expected])

    def test_ships_and_tests_the_static_musl_build(self) -> None:
        """出貨的是 musl 版（#1827 D61 a）：編與兩步測試的 spawner 都帶 musl target，target 由安裝那一步依架構裝好。"""
        install = self.steps['安裝釘住的 Rust']['run']
        self.assertIn('--target "$(uname -m)-unknown-linux-musl"', install)
        self.assertIn('SPAWNER_TARGET=$(uname -m)-unknown-linux-musl', install)
        self.assertIn('--target "$SPAWNER_TARGET"', self.steps['編譯']['run'])
        self.assertIn('--target "$SPAWNER_TARGET"', self.steps['測試（musl）']['run'])
        probe, test = self.steps['測試（glibc 的子行程）']['run'].splitlines()[:2]
        self.assertNotIn('--target', probe, 'probe 不帶 target，才是 glibc 版')
        self.assertIn('--target "$SPAWNER_TARGET"', test)
        bundle = (ROOT / 'harness' / 'native' / 'sandbox-spawner' / 'bundle.sh').read_text(encoding='utf-8')
        self.assertIn('target="$(uname -m)-unknown-linux-musl"', bundle)

    def test_musl_gcc_is_installed_before_anything_compiles(self) -> None:
        """宿主的 TLS 用 ring（#2570），ring 有 C 要編：musl target 的 C 編譯器指到 musl-gcc，裝在第一個 cargo 步驟之前。"""
        install = MUSL_INSTALL.read_text(encoding='utf-8')
        self.assertIn('install -y --no-install-recommends musl-tools', install)
        self.assertIn('CC_$(uname -m)_unknown_linux_musl=${fallback:-musl-gcc}', install)
        names = list(self.steps)
        self.assertLess(names.index('還原 musl 的 .deb 快取'), names.index('安裝 musl-gcc'))
        self.assertLess(names.index('安裝 musl-gcc'), names.index('clippy'))
        self.assertLess(names.index('安裝 musl-gcc'), names.index('編譯'))

    def test_musl_gcc_install_survives_a_package_mirror_outage(self) -> None:
        """套件站一時連不到不該整輪紅（#2702）：.deb 存快取、鍵含架構與 runner image 版本；命中就離線裝，裝不起來或沒命中退回 apt，三次、每次 120 秒封頂，三次都失敗才紅。"""
        cache = self.steps['還原 musl 的 .deb 快取']
        self.assertTrue(cache['uses'].startswith('actions/cache@'))
        for part in ('runner.os', 'runner.arch', 'steps.image.outputs.version'):
            self.assertIn(part, cache['with']['key'])
        self.assertNotIn('env.ImageVersion', cache['with']['key'], 'env context 讀不到 runner 行程的環境變數')
        image = self.steps['讀 runner image 版本']
        self.assertIn('ImageVersion', image['run'])
        self.assertIn('$GITHUB_OUTPUT', image['run'])
        for step in (image, cache):
            self.assertEqual(step['if'], "inputs.cache == 'true'", '發版傳 cache: false，.deb 快取不還原、不存')
        install = self.steps['安裝 musl-gcc']
        self.assertEqual(install['env']['CACHE_HIT'], '${{ steps.musl-debs.outputs.cache-hit }}')
        self.assertEqual(install['run'], '${{ github.workspace }}/.github/scripts/install-musl-debs.sh', '裝法只有一份，預熱排程共用')
        run = MUSL_INSTALL.read_text(encoding='utf-8')
        self.assertIn('dpkg -i', run)
        self.assertIn('for attempt in 1 2 3', run)
        self.assertIn('timeout 120', run)
        self.assertIn('Dir::Cache::archives', run)
        self.assertIn('exit 1', run)
        self.assertIn('rm -rf "$debs/lock" "$debs/partial"', run, 'root 留下的 lock 與 partial 讓 post 步驟存不了快取')
        self.assertIn('chown -R', run)
        self.assertIn('compgen -G "$debs/*.deb"', run, '沒有 .deb 就刪目錄，不存空快取')
        self.assertLess(run.index('compgen -G'), run.index('chown -R'))
        self.assertIn('rm -rf "$debs"', run)
        self.assertEqual(install['env']['ALLOW_GCC_FALLBACK'], '${{ inputs.cache }}', '發版（cache: false）不准退回 gcc')
        self.assertIn('[ "$ALLOW_GCC_FALLBACK" = "true" ] && command -v gcc', run)
        self.assertIn('::warning::', run)
        self.assertIn('CC_$(uname -m)_unknown_linux_musl=${fallback:-musl-gcc}', run)

    def test_warm_schedule_fills_the_same_cache_the_action_reads(self) -> None:
        """預熱排程（#2702 方案 P）：鍵與 action 同一把、兩個架構各原生跑、共用同一支安裝 shell、不准退回 gcc，只在預設分支排程。"""
        warm = load(WARM_MUSL)
        triggers = warm.get('on', warm.get(True))
        self.assertIn('schedule', triggers)
        self.assertIn('workflow_dispatch', triggers)
        self.assertEqual(
            sorted(triggers['pull_request']['paths']),
            ['.github/scripts/install-musl-debs.sh', '.github/workflows/warm-musl-debs.yml'],
        )
        job = warm['jobs']['warm']
        runners = {m['arch']: m['runner'] for m in job['strategy']['matrix']['include']}
        spawner = {'x64': self.ci['jobs']['sandbox-spawner']['runs-on'], 'arm64': self.ci['jobs']['sandbox-spawner-arm64']['runs-on']}
        self.assertEqual(runners, spawner, '預熱跑在 CI 讀它的同一種 runner 上，鍵裡的 image 版本才對得上')
        steps = {s.get('name'): s for s in job['steps']}
        self.assertEqual(steps['還原 musl 的 .deb 快取']['with'], self.steps['還原 musl 的 .deb 快取']['with'], '鍵與路徑要跟 action 一致')
        install = steps['安裝 musl-gcc']
        self.assertEqual(install['run'], self.steps['安裝 musl-gcc']['run'])
        self.assertEqual(install['env']['ALLOW_GCC_FALLBACK'], 'false', '預熱的工作是裝到真的 .deb，裝不到就紅')
        self.assertEqual(install['env']['CACHE_HIT'], '${{ steps.musl-debs.outputs.cache-hit }}')
        self.assertEqual(steps['讀 runner image 版本']['run'].strip(), self.steps['讀 runner image 版本']['run'].strip())

    def test_the_host_is_its_own_package_and_the_spawner_keeps_two_dependencies(self) -> None:
        native = ROOT / 'harness' / 'native' / 'sandbox-spawner'
        root = (native / 'Cargo.toml').read_text(encoding='utf-8')
        self.assertIn('[workspace]\nmembers = ["host"]\n', root)
        names = []
        for table in re.finditer(r'(?ms)^\[(?:target\.[^\]]+\.)?dependencies\]\n(.*?)(?=^\[|\Z)', root):
            names += re.findall(r'(?m)^([a-z0-9_-]+) =', table.group(1))
        self.assertEqual(sorted(names), ['landlock', 'libc'])
        host = (native / 'host' / 'Cargo.toml').read_text(encoding='utf-8')
        self.assertIn('name = "nexus-host"', host)
        self.assertNotIn('[profile', host, 'profile 只在 workspace 的根有效')
        bundle = (native / 'bundle.sh').read_text(encoding='utf-8')
        self.assertIn('cargo tree --locked -p nexus-sandbox-spawner ', bundle)
        for name in ('clippy', '編譯', '測試（musl）', '測試（glibc 的子行程）'):
            self.assertIn(' --workspace ', self.steps[name]['run'], name)

    def test_toolchain_is_pinned(self) -> None:
        toolchain = (ROOT / 'harness' / 'native' / 'sandbox-spawner' / 'rust-toolchain.toml').read_text(encoding='utf-8')
        self.assertRegex(toolchain, r'(?m)^channel = "\d+\.\d+\.\d+"$')
        self.assertIn('rust-toolchain.toml', self.steps['安裝釘住的 Rust']['run'])


class Mode(unittest.TestCase):
    """功能 PR 只有動到 CI 自己時全跑（#2088 決議第 15 條）；判錯成輕的，gate 會照輕的放行。"""

    def mode(self, changed: list[str], base: str = 'develop') -> str:
        return plan_ci.plan(changed, 'pull_request', base)['mode']

    def test_feature_pr_is_light(self) -> None:
        for path in ('packages/nexus-core/src/a.ts', 'pnpm-lock.yaml', 'vendor/cordis/src/x.ts', 'docs/a.md'):
            with self.subTest(path=path):
                self.assertEqual(self.mode([path]), 'light')

    def test_ci_changes_run_full(self) -> None:
        for path in ('.github/workflows/ci.yml', '.github/scripts/plan_ci.py', '.github/actions/setup/action.yml'):
            with self.subTest(path=path):
                self.assertEqual(self.mode(['packages/nexus-core/src/a.ts', path]), 'full')

    def test_other_events_run_full(self) -> None:
        self.assertEqual(self.mode(['packages/nexus-core/src/a.ts'], base='main'), 'full')
        self.assertEqual(plan_ci.plan(['packages/nexus-core/src/a.ts'], 'push', '')['mode'], 'full')


class WebE2e(unittest.TestCase):
    """single 行程模型的真瀏覽器 e2e（#1602）只在完整一輪跑：沒有 `if` 就進了 PR 的全跑，排到 build 前面就開不到 dist。
    PR 上跑的是 per-thread（E2ePerThread），哪一種 PR 在哪裡跑見 E2ePlacement。
    它是跟 static 平行的獨立 job（#2517）：放進 static 就跟護欄依序跑，static 成了整輪最長的那一段。"""

    def setUp(self) -> None:
        self.ci = load(CI)
        self.job = self.ci['jobs']['e2e-single']
        self.names = [step.get('name') for step in self.job['steps']]

    def test_runs_in_the_full_round_after_build(self) -> None:
        self.assertEqual(self.job['if'], 'inputs.full')
        self.assertEqual(self.job['needs'], 'plan')
        e2e = self.job['steps'][self.names.index('真瀏覽器 e2e')]
        self.assertEqual(e2e['run'], 'pnpm --filter @nexus/web --fail-if-no-match run test:e2e')
        # 這裡帶了 NEXUS_E2E_PROCESS_MODEL，兩個 job 都跑 per-thread，single 沒人測也照樣綠。
        self.assertNotIn('env', e2e)
        build = self.job['steps'][self.names.index('建置 lib 與 web')]['run'].split('\n')
        self.assertLess(build.index('pnpm run build:lib'), build.index('pnpm --filter @nexus/web --fail-if-no-match run build'))
        self.assertLess(self.names.index('建置 lib 與 web'), self.names.index('真瀏覽器 e2e'))

    def test_every_step_runs_and_counts_wherever_the_job_runs(self) -> None:
        """gate 只看 job 的結果：某一步帶 `if` 被跳過，或帶 `continue-on-error` 紅了不算，job 照樣是 success，e2e 沒跑也放行。"""
        self.assertNotIn('continue-on-error', self.job)
        for step in self.job['steps']:
            with self.subTest(step=step.get('name') or step.get('uses')):
                self.assertFalse({'if', 'continue-on-error'} & set(step))

    def test_not_serialized_in_static(self) -> None:
        runs = [step.get('run', '') for step in self.ci['jobs']['static']['steps']]
        self.assertFalse(any('test:e2e' in run for run in runs))


def evaluate(expression: str, context: dict[str, object]) -> object:
    """算 ci.yml 的運算式。只認這支檔用到的寫法：`&&`、`||`、`!`、`==`、`!=`、括號、字串、狀態函式與 context；沒給的 context 是空字串，同 GitHub。"""
    text = expression.strip().removeprefix('${{').removesuffix('}}')

    def convert(match: re.Match[str]) -> str:
        token = match.group(0)
        if token.startswith("'") or token == '!=':
            return token
        if token in ('&&', '||', '!'):
            return {'&&': ' and ', '||': ' or ', '!': ' not '}[token]
        return {'always()': 'True', 'cancelled()': 'False'}.get(token) or repr(context.get(token, ''))

    code = re.sub(r"'[^']*'|!=|&&|\|\||!|(?:always|cancelled)\(\)|[A-Za-z_][\w-]*(?:\.[\w-]+)+", convert, text)
    return eval(' '.join(code.split()), {'__builtins__': {}})


def as_env(value: object) -> str:
    return {True: 'true', False: 'false'}.get(value, value) if isinstance(value, bool) else str(value)


class E2ePlacement(unittest.TestCase):
    """真瀏覽器 e2e 在哪裡跑的真值表：拿 ci.yml 的 if 與輸出、plan_ci.py 的 light、gate 的 if 與判斷段實際算一輪。

    該跑的 e2e-per-thread 沒跑而 gate 照樣過，就是漏跑的 PR 合得進去；required check 的 skipped 算通過，所以 gate 不起 job 也算過。
    """

    # （哪一輪, 要跑 e2e, 分片, rust）→（e2e-per-thread 跑不跑, plan 那一步跑不跑, gate 要 e2e-per-thread 的結果）。
    # 全跑沒有輕的範圍，e2e 與分片兩欄不該有影響。
    TABLE = {
        ('完整一輪', False, False, False): (True, False, 'success'),
        ('完整一輪', False, False, True): (True, False, 'success'),
        ('完整一輪', False, True, False): (True, False, 'success'),
        ('完整一輪', False, True, True): (True, False, 'success'),
        ('完整一輪', True, False, False): (True, False, 'success'),
        ('完整一輪', True, False, True): (True, False, 'success'),
        ('完整一輪', True, True, False): (True, False, 'success'),
        ('完整一輪', True, True, True): (True, False, 'success'),
        ('全跑', False, False, False): (False, False, 'skipped'),
        ('全跑', False, False, True): (False, False, 'skipped'),
        ('全跑', False, True, False): (False, False, 'skipped'),
        ('全跑', False, True, True): (False, False, 'skipped'),
        ('全跑', True, False, False): (False, False, 'skipped'),
        ('全跑', True, False, True): (False, False, 'skipped'),
        ('全跑', True, True, False): (False, False, 'skipped'),
        ('全跑', True, True, True): (False, False, 'skipped'),
        ('輕的', False, False, False): (False, False, 'skipped'),
        ('輕的', False, False, True): (False, False, 'skipped'),
        ('輕的', False, True, False): (False, False, 'skipped'),
        ('輕的', False, True, True): (False, False, 'skipped'),
        ('輕的', True, False, False): (False, True, 'skipped'),
        ('輕的', True, False, True): (True, False, 'success'),
        ('輕的', True, True, False): (True, False, 'success'),
        ('輕的', True, True, True): (True, False, 'success'),
    }
    RESULTS = ('success', 'failure', 'cancelled', 'skipped')

    @classmethod
    def setUpClass(cls) -> None:
        cls.jobs = load(CI)['jobs']
        cls.plan_steps = {s.get('id') or s.get('name'): s for s in cls.jobs['plan']['steps']}

    def plan(self, kind: str, e2e: bool, sharded: bool, rust: bool) -> tuple[dict[str, object], bool]:
        """plan 跑完之後的 context，以及它自己那一步 e2e 跑不跑。"""
        context: dict[str, object] = {
            'inputs.full': kind == '完整一輪',
            'steps.plan.outputs.mode': 'light' if kind == '輕的' else 'full',
            'steps.plan.outputs.ts': as_env(kind != '輕的'),
            'steps.plan.outputs.rust': as_env(rust),
            'steps.plan.outputs.pack': 'false',
        }
        scope = self.plan_steps['scope']
        if evaluate(scope['if'], context):
            tests = {plan_ci.NEEDS_COMPOSITION_DIR: ['src/a.test.ts']} if sharded else {}
            selected = {'typecheck': [], 'format': [], 'lint': {}, 'tests': tests, 'e2e': e2e}
            with tempfile.TemporaryDirectory() as tmp:
                output = Path(tmp) / 'output'
                env = {key: as_env(evaluate(value, context)) for key, value in scope['env'].items()}
                with mock.patch.object(plan_ci, 'light_scope', return_value=selected), \
                        mock.patch.object(plan_ci, 'read_changed', return_value=[]), \
                        mock.patch.dict(os.environ, {**env, 'GITHUB_OUTPUT': str(output)}), \
                        mock.patch('sys.stdout'):
                    self.assertEqual(plan_ci.main(['plan_ci.py', 'light', str(Path(tmp) / 'light')]), 0)
                for line in output.read_text(encoding='utf-8').splitlines():
                    key, value = line.split('=', 1)
                    context[f'steps.scope.outputs.{key}'] = value
        for key, value in self.jobs['plan']['outputs'].items():
            context[f'needs.plan.outputs.{key}'] = as_env(evaluate(value, context))
        return context, bool(evaluate(self.plan_steps[SHIPPED_E2E_STEP]['if'], context))

    def run_jobs(self, context: dict[str, object], forced: dict[str, str]) -> dict[str, str]:
        """每個 job 的結果。`forced` 蓋掉算出來的；if 沒有狀態函式時，needs 有一個不是 success 就 skipped，同 GitHub。"""
        results = {'plan': forced.get('plan', 'success')}

        def resolve(name: str) -> str:
            if name not in results:
                job = self.jobs[name]
                needs = [job['needs']] if isinstance(job['needs'], str) else job['needs']
                seen = dict(context)
                for need in needs:
                    seen[f'needs.{need}.result'] = resolve(need)
                own_status = re.search(r'\b(always|cancelled)\(\)', job['if'])
                ready = own_status or all(results[need] == 'success' for need in needs)
                results[name] = forced.get(name) or ('success' if ready and evaluate(job['if'], seen) else 'skipped')
            return results[name]

        for name in self.jobs:
            if name != 'gate':
                resolve(name)
        return results

    def gate_passes(self, context: dict[str, object], results: dict[str, str]) -> bool:
        seen = {**context, **{f'needs.{name}.result': result for name, result in results.items()}}
        gate = self.jobs['gate']
        if not evaluate(gate['if'], seen):
            return True
        step = next(s for s in gate['steps'] if s.get('name') == '彙總')
        env = {key: as_env(evaluate(value, seen)) for key, value in step['env'].items()}
        env.update(GITHUB_STEP_SUMMARY=os.devnull, PATH=os.environ['PATH'])
        return subprocess.run(['bash', '-c', step['run']], env=env, capture_output=True).returncode == 0

    def test_table_covers_every_combination(self) -> None:
        flags = (False, True)
        self.assertEqual(set(self.TABLE), {(k, e, s, r) for k in ('完整一輪', '全跑', '輕的') for e in flags for s in flags for r in flags})

    def test_every_cell(self) -> None:
        for cell, (own_job, in_plan, wanted) in self.TABLE.items():
            context, step_runs = self.plan(*cell)
            results = self.run_jobs(context, {})
            with self.subTest(cell=cell):
                self.assertEqual((results['e2e-per-thread'] == 'success', step_runs), (own_job, in_plan))
            for result in self.RESULTS:
                with self.subTest(cell=cell, e2e_per_thread=result):
                    passed = self.gate_passes(context, {**results, 'e2e-per-thread': result})
                    self.assertEqual(passed, result == wanted)

    def test_full_round_needs_every_kind(self) -> None:
        """完整一輪三種照跑，少一種 gate 就紅；PR 上 single 與 native 都不跑。"""
        for kind in ('完整一輪', '全跑', '輕的'):
            context, _ = self.plan(kind, True, True, True)
            results = self.run_jobs(context, {})
            for name in ('e2e-single', 'e2e-native'):
                wanted = 'success' if kind == '完整一輪' else 'skipped'
                self.assertEqual(results[name], wanted)
                for result in self.RESULTS:
                    with self.subTest(kind=kind, job=name, result=result):
                        self.assertEqual(self.gate_passes(context, {**results, name: result}), result == wanted)

    def test_red_browser_tests_in_plan_block_the_gate(self) -> None:
        """在 plan 裡跑的那一條紅了或被取消，plan 就不是 success，gate 要紅。"""
        context, in_plan = self.plan('輕的', True, False, False)
        self.assertTrue(in_plan)
        for result in self.RESULTS:
            with self.subTest(plan=result):
                self.assertEqual(self.gate_passes(context, self.run_jobs(context, {'plan': result})), result == 'success')

    def test_gate_still_judges_when_every_job_was_skipped_by_mistake(self) -> None:
        """該跑 e2e-per-thread 的一輪連同分片整排 skipped：gate 不起 job 就算通過，所以 e2e_job 為 true 時一定要起。"""
        context, _ = self.plan('輕的', True, True, False)
        results = {name: 'skipped' for name in self.jobs if name not in ('plan', 'gate')} | {'plan': 'success'}
        self.assertFalse(self.gate_passes(context, results))

    def test_gate_rejects_an_unknown_flag(self) -> None:
        context, _ = self.plan('全跑', False, False, True)
        results = self.run_jobs(context, {})
        self.assertTrue(self.gate_passes(context, results))
        self.assertFalse(self.gate_passes({**context, 'needs.plan.outputs.e2e_job': ''}, results))

    def test_arm64_runs_whatever_test_web_did(self) -> None:
        context, _ = self.plan('完整一輪', False, False, True)
        for result in self.RESULTS:
            with self.subTest(test_web=result):
                self.assertEqual(self.run_jobs(context, {'test-web': result})['sandbox-spawner-arm64'], 'success')
        self.assertEqual(self.run_jobs(context, {'plan': 'failure'})['sandbox-spawner-arm64'], 'skipped')
        for kind in ('全跑', '輕的'):
            with self.subTest(kind=kind):
                context, _ = self.plan(kind, True, True, True)
                self.assertEqual(self.run_jobs(context, {})['sandbox-spawner-arm64'], 'skipped')


class TypecheckCache(unittest.TestCase):
    """develop-cache.yml 在 develop 上存、輕的模式的 plan 讀（#4101）。兩邊的路徑對不上時快取靜靜沒效，gate 照樣綠，只是慢。"""

    def setUp(self) -> None:
        jobs = load(CI)['jobs']
        self.typecheck = jobs['typecheck']
        self.cache_job = load(DEVELOP_CACHE)['jobs']['cache']
        self.save = next(s for s in self.cache_job['steps'] if s.get('name') == '存型別檢查快取')
        self.restore = next(
            s
            for s in jobs['plan']['steps']
            if str(s.get('uses', '')).startswith('actions/cache/restore@') and TYPECHECK_CACHE in s['with']['path']
        )

    def test_only_develop_cache_saves(self) -> None:
        self.assertNotIn('if', self.save)
        self.assertTrue(self.save['uses'].startswith('actions/cache/save@'))
        self.assertEqual(self.save['with']['key'], 'typecheck-${{ github.sha }}')
        for name, job in load(CI)['jobs'].items():
            for step in job.get('steps', []):
                with self.subTest(job=name, step=step.get('name') or step.get('uses')):
                    self.assertFalse(str(step.get('uses', '')).startswith('actions/cache/save@'))

    def test_develop_cache_checks_like_the_full_layer(self) -> None:
        ci_run = next(s['run'] for s in self.typecheck['steps'] if s.get('name') == 'Typecheck')
        names = [s.get('name') or s.get('uses') for s in self.cache_job['steps']]
        self.assertEqual(self.cache_job['steps'][names.index('Typecheck')]['run'], ci_run)
        self.assertLess(names.index('Typecheck'), names.index('存型別檢查快取'))
        uses = [str(s.get('uses', '')) for s in self.cache_job['steps']]
        self.assertFalse(any(u.startswith(('actions/cache/restore@', 'actions/cache@')) for u in uses))

    def test_gate_reads_its_merge_base(self) -> None:
        self.assertEqual(self.restore['with']['key'], 'typecheck-${{ steps.base.outputs.sha }}')
        self.assertEqual(self.restore['with']['restore-keys'], 'typecheck-')

    def test_paths_match_typecheck_script(self) -> None:
        self.assertEqual(self.save['with']['path'], self.restore['with']['path'])
        script = (ROOT / '.github' / 'scripts' / 'typecheck.sh').read_text(encoding='utf-8')
        self.assertIn(f'cache={TYPECHECK_CACHE}\n', script)
        generator = (ROOT / 'harness' / 'scripts' / 'gen-typecheck-projects.ts').read_text(encoding='utf-8')
        self.assertIn(f"CACHE_DIR = '{TYPECHECK_CACHE}'", generator)
        # 整個目錄：產生的設定、out/（宣告檔與 buildinfo）、沒人引用的套件的 buildinfo，少了哪一份都要從頭查。
        self.assertEqual(
            self.save['with']['path'].split(),
            [f'harness/packages/*/{TYPECHECK_CACHE}', f'harness/apps/*/{TYPECHECK_CACHE}', f'web/{TYPECHECK_CACHE}'],
        )

    def test_full_layer_checks_every_package_from_scratch(self) -> None:
        uses = [str(s.get('uses', '')) for s in self.typecheck['steps']]
        self.assertFalse(any(u.startswith(('actions/cache/restore@', 'actions/cache@')) for u in uses))
        run = next(s['run'] for s in self.typecheck['steps'] if s.get('name') == 'Typecheck')
        self.assertEqual(run, ".github/scripts/typecheck.sh '--filter=./**/packages/*' '--filter=./**/apps/*' '--filter=./web'")

    def test_root_script_matches_full_layer(self) -> None:
        # 開發時的 `pnpm typecheck` 跟全跑同一支、同一組篩選：宣告檔輸出才有的錯，本機與 CI 一起紅。
        manifest = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))
        self.assertEqual(
            manifest['scripts']['typecheck'], ".github/scripts/typecheck.sh '--filter=./**/packages/*' '--filter=./**/apps/*' '--filter=./web'"
        )


class CompositionBinaries(unittest.TestCase):
    CONSUMERS = (
        (CI, 'test-harness', 'composition-bin-linux-x64', 'composition-bin'),
        (CI, 'test-light', 'composition-bin-linux-x64', 'composition-bin'),
        (POST_MERGE, 'native-loop', 'composition-bin-native-linux-x64', 'native-composition-bin'),
    )

    def test_each_consumer_downloads_what_its_builder_uploads(self) -> None:
        for path, name, artifact, builder in self.CONSUMERS:
            with self.subTest(job=name):
                jobs = load(path)['jobs']
                self.assertIn(builder, jobs[name]['needs'])
                use = next(s for s in jobs[builder]['steps'] if s.get('uses') == './.github/actions/sandbox-spawner')
                self.assertEqual(use['with'], {'test': 'false', 'binaries': artifact})
                steps = jobs[name]['steps']
                download = next(s for s in steps if str(s.get('uses', '')).startswith('actions/download-artifact@'))
                self.assertEqual(download['with']['name'], artifact)
                point = next(s for s in steps if s.get('name') == '指到組合行程')
                self.assertIn('NEXUS_COMPOSITION_BIN=', point['run'])
                self.assertIn('NEXUS_TEST_SPAWNER_SUITES=skip', point['run'])
                test = next(i for i, s in enumerate(steps) if s.get('name') == 'Test')
                self.assertLess(steps.index(point), test)

    def test_action_packs_both_binaries_side_by_side(self) -> None:
        action = load(SPAWNER_ACTION)
        pack = next(s for s in action['runs']['steps'] if s.get('name') == '打包組合行程與宿主')
        self.assertEqual(pack['if'], "inputs.binaries != ''")
        upload = action['runs']['steps'][action['runs']['steps'].index(pack) + 1]
        self.assertEqual((upload['if'], upload['with']['name']), ("inputs.binaries != ''", '${{ inputs.binaries }}'))
        self.assertIn('nexus-composition nexus-host', pack['run'])

    def test_builder_runs_whenever_a_consumer_does(self) -> None:
        job = load(CI)['jobs']['composition-bin']
        self.assertEqual(
            job['if'],
            "(needs.plan.outputs.mode == 'full' && needs.plan.outputs.ts == 'true') || needs.plan.outputs.sharded == 'true'",
        )

    def test_gate_requires_it_exactly_when_it_runs(self) -> None:
        step = next(s for s in load(CI)['jobs']['gate']['steps'] if s.get('name') == '彙總')
        self.assertEqual(step['env']['COMPOSITION_BIN'], '${{ needs.composition-bin.result }}')

        def run(**env: str) -> int:
            base = {key: 'skipped' for key in step['env']}
            base.update(PLAN='success', MODE='light', TS='false', RUST='false', PACK='false', FULL='false',
                        SHARDED='false', E2E_JOB='false', GITHUB_STEP_SUMMARY=os.devnull, PATH=os.environ['PATH'])
            base.update(env)
            return subprocess.run(['bash', '-c', step['run']], env=base, capture_output=True).returncode

        self.assertEqual(run(), 0)
        self.assertNotEqual(run(COMPOSITION_BIN='success'), 0)
        self.assertEqual(run(SHARDED='true', TEST_LIGHT='success', COMPOSITION_BIN='success'), 0)
        for result in ('skipped', 'failure', 'cancelled'):
            with self.subTest(result=result):
                self.assertNotEqual(run(SHARDED='true', TEST_LIGHT='success', COMPOSITION_BIN=result), 0)

    def test_gate_requires_it_in_a_full_run_that_scans(self) -> None:
        step = next(s for s in load(CI)['jobs']['gate']['steps'] if s.get('name') == '彙總')

        def run(composition_bin: str) -> int:
            base = {key: 'skipped' for key in step['env']}
            base.update(PLAN='success', MODE='full', TS='true', RUST='true', PACK='true', FULL='false', SHARDED='false', E2E_JOB='false',
                        STATIC='success', TYPECHECK='success', TEST_PACKAGES='success', TEST_WEB='success',
                        TEST_HARNESS='success', NODE_COMPAT='success', SANDBOX_SPAWNER='success', PACKED_INSTALL='success',
                        COMPOSITION_BIN=composition_bin, GITHUB_STEP_SUMMARY=os.devnull, PATH=os.environ['PATH'])
            return subprocess.run(['bash', '-c', step['run']], env=base, capture_output=True).returncode

        self.assertEqual(run('success'), 0)
        for result in ('skipped', 'failure', 'cancelled'):
            with self.subTest(result=result):
                self.assertNotEqual(run(result), 0)

    def test_the_spawner_job_never_skips_its_own_suites(self) -> None:
        self.assertNotIn('NEXUS_TEST_SPAWNER_SUITES', str(load(CI)['jobs']['sandbox-spawner']))

    def test_the_skip_setup_is_wired_to_the_real_environment(self) -> None:
        app = ROOT / 'harness/apps/harness'
        self.assertIn("'./src/spawner-suites.setup.ts',", (app / 'vitest.config.ts').read_text(encoding='utf-8'))
        self.assertIn('\ndropCompositionForSpawnerSuites(process.env, expect.getState().testPath);\n',
                      (app / 'src/spawner-suites.setup.ts').read_text(encoding='utf-8'))

    def test_skip_list_matches_the_spawner_step(self) -> None:
        setup = (ROOT / 'harness/apps/harness/src/spawner-suites.setup.ts').read_text(encoding='utf-8')
        block = setup[setup.index('SPAWNER_STEP_SUITES = [') : setup.index('];')]
        listed = re.findall(r"'([^']+)'", block)
        step = next(s for s in load(CI)['jobs']['sandbox-spawner']['steps'] if s.get('name') == '真的 spawner 跑整合測試')
        self.assertEqual(listed, re.findall(r'src/([\w.-]+)', step['run'].split('| tee')[0]))


class HarnessDurations(unittest.TestCase):
    """test-harness 分片看的耗時（#2093、#2498）。路徑或鍵對不上時快取靜靜沒效、退回雜湊切法，gate 照樣綠，只是各片又不均；
    各片取到的不是同一份時切法不一致，會有檔哪一片都沒跑。"""

    SHARDS = (1, 2, 3, 4)

    def setUp(self) -> None:
        jobs = load(CI)['jobs']
        self.plan = jobs['plan']
        self.harness = jobs['test-harness']
        self.lookups = {s['id']: s for s in self.plan['steps'] if str(s.get('id', '')).startswith('durations-')}
        harness_steps = self.harness['steps']
        self.restores = [s for s in harness_steps if str(s.get('uses', '')).startswith('actions/cache/restore@')]
        self.upload = next(s for s in harness_steps if s.get('name') == '上傳這一片的耗時')
        self.collect = next(s for s in harness_steps if s.get('name') == '收這一片的耗時')
        self.test = next(s for s in harness_steps if s.get('name') == 'Test')

    def path(self, shard: int | str) -> str:
        return f'.harness-durations/results-{shard}.json'

    def test_plan_only_looks_up_in_full_mode(self) -> None:
        self.assertEqual(sorted(self.lookups), [f'durations-{n}' for n in self.SHARDS])
        for n in self.SHARDS:
            with self.subTest(shard=n):
                step = self.lookups[f'durations-{n}']
                self.assertEqual(step['if'], "steps.plan.outputs.mode == 'full'")
                self.assertIs(step['with']['lookup-only'], True)
                self.assertEqual(step['with']['path'], self.path(n))
                self.assertEqual(step['with']['key'], f'harness-durations-{n}-${{{{ steps.base.outputs.sha || github.sha }}}}')
                self.assertEqual(step['with']['restore-keys'], f'harness-durations-{n}-')
                self.assertEqual(
                    self.plan['outputs'][f'durations_key_{n}'],
                    f'${{{{ steps.durations-{n}.outputs.cache-matched-key }}}}',
                )

    def test_every_shard_restores_exactly_what_plan_found(self) -> None:
        # 每一片都取 plan 查到的每一份；鍵是 plan 查到的那一組、取不到就紅，所以各片看到的資料相同。
        self.assertEqual(len(self.restores), len(self.SHARDS))
        for n, step in zip(self.SHARDS, self.restores):
            with self.subTest(shard=n):
                self.assertEqual(step['if'], f"needs.plan.outputs.durations_key_{n} != ''")
                self.assertEqual(step['with']['key'], f'${{{{ needs.plan.outputs.durations_key_{n} }}}}')
                self.assertEqual(step['with']['path'], self.path(n))
                self.assertIs(step['with']['fail-on-cache-miss'], True)
                self.assertNotIn('restore-keys', step['with'])
        names = [s.get('name') or s.get('uses') for s in self.harness['steps']]
        self.assertLess(names.index(self.restores[-1]['uses']), names.index('Test'))

    def test_sequencer_reads_the_restored_dir(self) -> None:
        source = (ROOT / 'harness' / 'apps' / 'harness' / 'src' / 'test-shard-sequencer.ts').read_text(encoding='utf-8')
        env = re.search(r"DURATIONS_DIR_ENV = '([A-Z_]+)'", source)
        assert env is not None
        self.assertEqual(self.test['env'], {env.group(1): '${{ github.workspace }}/.harness-durations'})
        config = (ROOT / 'harness' / 'apps' / 'harness' / 'vitest.config.ts').read_text(encoding='utf-8')
        self.assertIn('sequence: { sequencer: DurationSequencer }', config)

    def test_only_the_queue_full_run_uploads_its_own_shard(self) -> None:
        for step in (self.collect, self.upload):
            self.assertEqual(step['if'], 'inputs.full && !cancelled()')
        self.assertEqual(self.upload['with']['path'], self.path('${{ matrix.shard }}'))
        self.assertEqual(self.upload['with']['name'], 'harness-durations-${{ matrix.shard }}')
        self.assertLess(self.harness['steps'].index(self.collect), self.harness['steps'].index(self.upload))
        self.assertIn(f'"{self.path("${{ matrix.shard }}")}"', self.collect['run'])
        self.assertEqual(self.harness['strategy']['matrix']['shard'], list(self.SHARDS))
        self.assertIn(f'--shard="${{{{ matrix.shard }}}}/{len(self.SHARDS)}"', self.test['run'])

    def test_a_failed_upload_does_not_turn_the_shard_red(self) -> None:
        """artifact 服務抖動不能讓排隊的完整一輪紅：耗時只影響分片均不均（run 49218814215）。"""
        self.assertIs(self.upload.get('continue-on-error'), True)
        self.assertNotIn('continue-on-error', self.test)


class NativeDurations(unittest.TestCase):
    """native agent loop 分片看的耗時（#2498），作法同 `HarnessDurations`：post-merge.yml 沒有 plan，另起一個只查鍵的 job；
    四片取同一組鍵、取不到就紅；跟 test-harness 分開存，各片上傳、develop-cache.yml 收（#4101）。"""

    SHARDS = (1, 2, 3, 4)

    def setUp(self) -> None:
        jobs = load(POST_MERGE)['jobs']
        self.lookup = jobs['native-durations']
        self.native = jobs['native-loop']
        steps = self.native['steps']
        self.restores = [s for s in steps if str(s.get('uses', '')).startswith('actions/cache/restore@')]
        self.upload = next(s for s in steps if s.get('name') == '上傳這一片的耗時')
        self.collect = next(s for s in steps if s.get('name') == '收這一片的耗時')
        self.test = next(s for s in steps if s.get('name') == 'Test')

    def path(self, shard: int | str) -> str:
        return f'.native-durations/results-{shard}.json'

    def test_lookup_only_finds_keys(self) -> None:
        steps = self.lookup['steps']
        self.assertEqual([s['id'] for s in steps], [f'durations-{n}' for n in self.SHARDS])
        for n, step in zip(self.SHARDS, steps):
            with self.subTest(shard=n):
                self.assertNotIn('if', step)
                self.assertIs(step['with']['lookup-only'], True)
                self.assertEqual(step['with']['path'], self.path(n))
                self.assertEqual(step['with']['key'], f'native-durations-{n}-${{{{ github.sha }}}}')
                self.assertEqual(step['with']['restore-keys'], f'native-durations-{n}-')
                self.assertEqual(
                    self.lookup['outputs'][f'key_{n}'], f'${{{{ steps.durations-{n}.outputs.cache-matched-key }}}}'
                )

    def test_every_shard_restores_exactly_what_was_found(self) -> None:
        self.assertEqual(len(self.restores), len(self.SHARDS))
        for n, step in zip(self.SHARDS, self.restores):
            with self.subTest(shard=n):
                self.assertEqual(step['if'], f"needs.native-durations.outputs.key_{n} != ''")
                self.assertEqual(step['with']['key'], f'${{{{ needs.native-durations.outputs.key_{n} }}}}')
                self.assertEqual(step['with']['path'], self.path(n))
                self.assertIs(step['with']['fail-on-cache-miss'], True)
                self.assertNotIn('restore-keys', step['with'])
        steps = self.native['steps']
        self.assertLess(steps.index(self.restores[-1]), steps.index(self.test))

    def test_sequencer_reads_the_restored_dir(self) -> None:
        self.assertEqual(self.test['env'], {'NEXUS_TEST_DURATIONS_DIR': '${{ github.workspace }}/.native-durations'})
        config = (ROOT / 'harness' / 'apps' / 'harness' / 'vitest.native.config.ts').read_text(encoding='utf-8')
        self.assertIn("mergeConfig(base", config)

    def test_uploads_its_own_shard(self) -> None:
        for step in (self.collect, self.upload):
            self.assertEqual(step['if'], '${{ !cancelled() }}')
        self.assertEqual(self.upload['with']['path'], self.path('${{ matrix.shard }}'))
        self.assertEqual(self.upload['with']['name'], 'native-durations-${{ matrix.shard }}')
        steps = self.native['steps']
        self.assertLess(steps.index(self.collect), steps.index(self.upload))
        self.assertIn(f'"{self.path("${{ matrix.shard }}")}"', self.collect['run'])
        self.assertEqual(self.native['strategy']['matrix']['shard'], list(self.SHARDS))

    def test_a_failed_upload_does_not_turn_the_shard_red(self) -> None:
        self.assertIs(self.upload.get('continue-on-error'), True)
        self.assertNotIn('continue-on-error', self.test)


class LightScopeStep(unittest.TestCase):
    def test_a_failing_light_scope_fails_the_plan(self) -> None:
        # 逐字比對：這一步以非 0 結束就是擋下沒有測試檔的套件，多一個 `|| true` 或 `continue-on-error` 就擋不住。
        plan = load(CI)['jobs']['plan']
        self.assertNotIn('continue-on-error', plan)
        steps = [s for s in plan['steps'] if 'plan_ci.py light' in str(s.get('run', ''))]
        self.assertEqual(
            steps,
            [
                {
                    'name': '決定輕的範圍',
                    'id': 'scope',
                    'if': LIGHT_IF,
                    'env': {'RUST': '${{ steps.plan.outputs.rust }}'},
                    'run': 'python3 .github/scripts/plan_ci.py light "$RUNNER_TEMP/light"',
                }
            ],
        )


class LightScope(unittest.TestCase):
    """`plan_ci.light` 的範圍（#2088 決議第 5、7 條）。"""

    NAMES = {
        'packages/nexus-core': '@nexus/core',
        'packages/nexus-plugin-todo': '@nexus/plugin-todo',
        'apps/web': '@nexus/web',
    }

    def scope(self, changed: list[str], existing: set[str] | None = None) -> dict:
        present = set(changed) if existing is None else existing
        return plan_ci.light(changed, self.NAMES, lambda p: p in present)

    def test_typecheck_changed_packages_with_downstream(self) -> None:
        scope = self.scope(['packages/nexus-plugin-todo/src/index.ts', 'packages/nexus-core/src/a.ts'])
        self.assertEqual(scope['typecheck'], ['@nexus/core', '@nexus/plugin-todo'])
        with tempfile.TemporaryDirectory() as out:
            plan_ci.write_light(scope, Path(out))
            self.assertEqual(
                (Path(out) / 'typecheck.txt').read_text(encoding='utf-8').split(),
                ['--filter=...@nexus/core', '--filter=...@nexus/plugin-todo'],
            )

    def test_root_toolchain_checks_everything(self) -> None:
        for path in ('pnpm-lock.yaml', 'package.json', 'tsconfig.base.json', 'vendor/cordis/src/x.ts', 'pnpm-workspace.yaml'):
            with self.subTest(path=path):
                self.assertEqual(self.scope([path])['typecheck'], 'all')

    def test_non_type_files_skip_typecheck(self) -> None:
        self.assertEqual(self.scope(['packages/nexus-core/README.md', 'docs/x.md'])['typecheck'], [])

    def test_tests_are_changed_tests_and_same_name(self) -> None:
        changed = ['packages/nexus-core/src/a.ts', 'packages/nexus-core/src/b.test.ts', 'apps/web/src/c.tsx']
        existing = set(changed) | {'packages/nexus-core/src/a.test.ts', 'apps/web/src/c.test.tsx', 'apps/web/src/d.test.tsx'}
        self.assertEqual(
            self.scope(changed, existing)['tests'],
            {'packages/nexus-core': ['src/a.test.ts', 'src/b.test.ts'], 'apps/web': ['src/c.test.tsx']},
        )

    def test_browser_guard_and_deleted_tests_are_left_out(self) -> None:
        changed = ['apps/web/guard/guard.test.ts', 'packages/nexus-core/src/gone.test.ts']
        self.assertEqual(self.scope(changed, {'apps/web/guard/guard.test.ts'})['tests'], {})

    def test_format_and_lint_only_existing_files(self) -> None:
        changed = ['packages/nexus-core/src/a.ts', 'packages/nexus-core/src/gone.ts', 'README.md', '.github/workflows/ci.yml']
        scope = self.scope(changed, {'packages/nexus-core/src/a.ts', 'README.md', '.github/workflows/ci.yml'})
        self.assertEqual(scope['format'], ['packages/nexus-core/src/a.ts', '.github/workflows/ci.yml'])
        self.assertEqual(scope['lint'], {'packages/nexus-core': ['src/a.ts']})

    def test_snapshot_runs_for_its_inputs(self) -> None:
        """重放快照（#1556）不是改到的檔的同名測試：`snapshot/` 目錄、重放模型、真模型提供者與它的設定列、wire、會話日誌的寫法改了都要排到它。"""
        snapshot = {'apps/harness': ['src/snapshot/snapshot.test.ts']}
        for path in (
            'apps/harness/src/snapshot/scenarios/tool-round-trip/input.json',
            'apps/harness/src/snapshot/scenarios/tool-round-trip/recorded.json',
            'apps/harness/src/snapshot/scenarios/tool-round-trip/snapshot/session.v52.jsonl',
            'apps/harness/src/snapshot/scenarios/approval-resume/patch.yml',
            'apps/harness/src/snapshot/harness.ts',
            'apps/harness/src/llm-replay.ts',
            'apps/harness/src/live-model.ts',
            'apps/harness/src/jsonl-session-store.ts',
            'apps/harness/src/session-log-budget.ts',
            'apps/harness/src/settings/replay-model.ts',
            'apps/harness/src/live-model-config.ts',
            'packages/nexus-plugin-model-live/src/index.ts',
            'packages/nexus-model/src/live/config.ts',
            'packages/nexus-model/src/live/defaults.ts',
            'packages/nexus-model/src/live/catalog.ts',
            'packages/nexus-wire/src/index.ts',
            'packages/nexus-core/src/session-log.ts',
            'packages/nexus-core/src/session-store.ts',
        ):
            with self.subTest(path=path):
                tests = self.scope([path], {path, plan_ci.SNAPSHOT_TEST})['tests']
                self.assertIn('src/snapshot/snapshot.test.ts', tests.get('apps/harness', []))

        # `snapshot/` 以外，觸發路徑旁的測試檔或無關的檔不排快照。
        for path in (
            'apps/harness/src/live-model.test.ts',
            'packages/nexus-wire/src/a.test.ts',
            'packages/nexus-model/src/live/a.test.ts',
            'apps/harness/src/other.ts',
        ):
            with self.subTest(path=path):
                tests = self.scope([path], {path, plan_ci.SNAPSHOT_TEST})['tests']
                self.assertNotIn('src/snapshot/snapshot.test.ts', tests.get('apps/harness', []))

        # 快照測試這一版不在了（例如搬走）就不排，跟同名規則一樣只排存在的檔。
        self.assertEqual(self.scope(['apps/harness/src/llm-replay.ts'], {'apps/harness/src/llm-replay.ts'})['tests'], {})
        self.assertEqual(
            self.scope(['apps/harness/src/snapshot/scenarios/a/input.json'], {plan_ci.SNAPSHOT_TEST})['tests'],
            snapshot,
        )

    def test_web_design_guards_run_for_web_source_and_styles(self) -> None:
        """web 的設計護欄（#2757）不是改到的檔的同名測試：動到 `apps/web/src` 的 tsx、css 或顏色 token 的產生器都要排到它們。"""
        guards = ['apps/web/src/components/ui/local-edits.test.ts', 'apps/web/src/styles/design-system.test.ts']
        expected = ['src/components/ui/local-edits.test.ts', 'src/styles/design-system.test.ts']

        def tests(path: str) -> dict:
            return plan_ci.light([path], self.NAMES, lambda p: p == path, guards)['tests']

        for path in (
            'apps/web/src/components/composer.tsx',
            'apps/web/src/vendor/solid-glass/components/ui/button.tsx',
            'apps/web/src/styles/theme.css',
            'apps/web/src/index.css',
            'apps/web/tokengen/generate.mjs',
        ):
            with self.subTest(path=path):
                self.assertEqual(tests(path), {'apps/web': expected})

        # 測試檔、不畫畫面的 ts、web 以外的 tsx 與說明文件不排。
        for path in (
            'apps/web/src/components/composer.test.tsx',
            'apps/web/src/lib/thread-title.ts',
            'apps/web/COMPONENTS.md',
            'apps/web/guard/main.tsx',
            'packages/nexus-core/src/a.tsx',
        ):
            with self.subTest(path=path):
                self.assertNotIn('src/styles/design-system.test.ts', tests(path).get('apps/web', []))

        # 跟同名規則排到的測試併在一起，不重複。
        changed = ['apps/web/src/styles/design-system.test.ts', 'apps/web/src/c.tsx']
        existing = {*changed, 'apps/web/src/c.test.tsx'}
        self.assertEqual(
            plan_ci.light(changed, self.NAMES, lambda p: p in existing, guards)['tests'],
            {'apps/web': ['src/c.test.tsx', *expected]},
        )

    def test_web_structure_guards_run_for_web_ts_sources(self) -> None:
        """web 的結構護欄（#2883）掃整個 `apps/web/src`：只改 `.ts` 也要排到，新增、搬動、刪除都算。"""
        guards = plan_ci.WEB_STRUCTURE_GUARDS
        expected = sorted(g[len('apps/web/') :] for g in guards)

        def tests(changed: list[str], existing: set[str] | None = None) -> dict:
            present = set(guards) if existing is None else existing
            return plan_ci.light(changed, self.NAMES, lambda p: p in present)['tests']

        for path in ('apps/web/src/features/x/foo.ts', 'apps/web/src/features/x/foo.tsx', 'apps/web/src/lib/a.ts'):
            with self.subTest(path=path):
                self.assertEqual(tests([path], {path, *guards}), {'apps/web': expected})

        # 刪檔：檔已不在，護欄照排（刪檔也會弄壞 import）。
        self.assertEqual(tests(['apps/web/src/features/x/gone.ts']), {'apps/web': expected})

        # 只改測試檔、`.d.ts`、css、web 以外的 ts 都不因此排結構護欄。
        for path in (
            'apps/web/src/features/x/foo.test.ts',
            'apps/web/src/features/x/foo.test.tsx',
            'apps/web/src/env.d.ts',
            'apps/web/src/styles/theme.css',
            'apps/harness/src/a.ts',
        ):
            with self.subTest(path=path):
                result = tests([path], {path, *guards}).get('apps/web', [])
                self.assertFalse(set(expected) & set(result), result)

        # 護欄檔不存在就不排。
        self.assertEqual(tests(['apps/web/src/a.ts'], {'apps/web/src/a.ts'}), {})
        self.assertEqual(
            tests(['apps/web/src/a.ts'], {'apps/web/src/a.ts', guards[0]}), {'apps/web': ['src/architecture.test.ts']}
        )

    def test_web_structure_guards_merge_with_design_guards(self) -> None:
        design = ['apps/web/src/styles/design-system.test.ts']
        existing = {'apps/web/src/styles/theme.css', *design, *plan_ci.WEB_STRUCTURE_GUARDS}
        # css 只排設計護欄。
        self.assertEqual(
            plan_ci.light(['apps/web/src/styles/theme.css'], self.NAMES, lambda p: p in existing, design)['tests'],
            {'apps/web': ['src/styles/design-system.test.ts']},
        )
        # tsx 兩組都排。
        existing.add('apps/web/src/c.tsx')
        tests = plan_ci.light(['apps/web/src/c.tsx'], self.NAMES, lambda p: p in existing, design)['tests']
        self.assertEqual(
            tests,
            {
                'apps/web': sorted(
                    g[len('apps/web/') :] for g in [*design, *plan_ci.WEB_STRUCTURE_GUARDS]
                )
            },
        )

    def test_web_structure_guards_exist_on_disk(self) -> None:
        for g in plan_ci.WEB_STRUCTURE_GUARDS:
            with self.subTest(guard=g):
                self.assertTrue((plan_ci.ROOT / actual(g, lambda c: (plan_ci.ROOT / c).exists())).is_file())

    def test_web_design_guards_are_the_style_tests_on_disk(self) -> None:
        guards = plan_ci.web_design_guards()
        self.assertIn('apps/web/src/styles/design-system.test.ts', guards)
        self.assertIn('apps/web/src/components/ui/local-edits.test.ts', guards)
        self.assertTrue(all(g.startswith('apps/web/src/') and g.endswith('.test.ts') for g in guards))

    def test_docs_only_needs_no_install(self) -> None:
        self.assertFalse(plan_ci.needs_node(self.scope(['docs/a.md', 'AGENTS.md'])))
        self.assertTrue(plan_ci.needs_node(self.scope(['.github/workflows/ci.yml'])))


class EditedPullRequest(unittest.TestCase):
    """只改 PR 內文不重跑 gate、不取消正在跑的那一輪，例外是 develop → main 與清外部對照的 PR（#2090 第 7 條、#3125）。"""

    def setUp(self) -> None:
        self.ci = load(CI)
        self.wf = load(CI.with_name('pr-edited.yml'))

    def test_ci_does_not_listen_to_edits(self) -> None:
        # PyYAML 把 `on` 讀成 True。沒寫 types 時是預設的 opened、synchronize、reopened。
        self.assertNotIn('types', self.ci[True]['pull_request'])

    def test_edited_workflow_has_no_gate(self) -> None:
        """這支的 job 或步驟在不用重跑時會被跳過；叫 gate 的話，跳過的 required check 算成通過。"""
        self.assertEqual(self.wf[True]['pull_request']['types'], ['edited'])
        assert_nothing_named_gate(self, self.wf)

    def test_reruns_only_for_what_gate_reads(self) -> None:
        job = self.wf['jobs']['rerun']
        self.assertEqual(job['if'], 'github.event.changes.title || github.event.changes.base || github.event.changes.body')
        self.assertEqual(
            job['env']['SCOPE_FIRST'],
            "${{ github.event.changes.body && !github.event.changes.title && !github.event.changes.base && github.base_ref != 'main' }}",
        )

    def test_body_only_edit_of_a_feature_pr_reruns_only_when_in_scope(self) -> None:
        """只改內文的功能 PR：先用 check_dsh_cleanup.py 判範圍，範圍外不重跑（#3125）。"""
        steps = self.wf['jobs']['rerun']['steps']
        checkout = steps[0]
        self.assertTrue(checkout['uses'].startswith('actions/checkout@'))
        self.assertEqual(checkout['if'], "env.SCOPE_FIRST == 'true'")
        self.assertEqual(checkout['with']['fetch-depth'], 0)
        scope = next(s for s in steps if s.get('id') == 'scope')
        self.assertEqual(scope['if'], "env.SCOPE_FIRST == 'true'")
        self.assertIn('check_dsh_cleanup.py --in-scope', scope['run'])
        rerun = next(s for s in steps if 'rerun' in s.get('name', ''))
        self.assertEqual(rerun['if'], "env.SCOPE_FIRST != 'true' || steps.scope.outputs.in_scope == 'true'")

    def test_scope_failure_is_not_swallowed_and_output_name_matches(self) -> None:
        steps = self.wf['jobs']['rerun']['steps']
        scope = next(s for s in steps if s.get('id') == 'scope')
        self.assertIn('scope=$(python3 .github/scripts/check_dsh_cleanup.py --in-scope', scope['run'])
        self.assertIn('echo "in_scope=$scope" >> "$GITHUB_OUTPUT"', scope['run'])
        self.assertNotIn('|| true', scope['run'])
        self.assertTrue(scope['run'].startswith('set -euo pipefail'))

    def test_gate_checks_the_cleanup_evidence_on_feature_prs(self) -> None:
        step = next(s for s in load(PLAN_CHECKS)['runs']['steps'] if 'check_dsh_cleanup.py' in str(s.get('run', '')))
        self.assertEqual(step['if'], "github.event_name == 'pull_request' && github.base_ref != 'main'")
        self.assertIn('jq -r \'.body // ""\' "$RUNNER_TEMP/pr.json"', step['run'])
        self.assertIn('check_dsh_cleanup.py --base "$(git merge-base "origin/$BASE_REF" HEAD)"', step['run'])
        self.assertNotIn('BODY', step.get('env', {}))
        self.assertNotIn('|| true', step['run'])
        self.assertIn('set -euo pipefail', step['run'])
        names = [s.get('name') for s in load(PLAN_CHECKS)['runs']['steps']]
        self.assertLess(names.index('檢查 PR 標題與內文'), names.index(step['name']))

    def test_gate_reads_title_body_and_base_from_api(self) -> None:
        """rerun 沿用觸發時的事件；從事件讀的話，改了標題重跑還是驗舊的。"""
        step = next(s for s in load(PLAN_CHECKS)['runs']['steps'] if s.get('name') == '檢查 PR 標題與內文')
        self.assertNotIn('TITLE', step['env'])
        self.assertNotIn('BODY', step['env'])
        self.assertIn('gh api "$PR_URL"', step['run'])
        self.assertIn('[ "$live_base" != "$BASE" ]', step['run'])
        self.assertEqual(self.ci['permissions'].get('pull-requests'), 'read')


class NodeModulesCache(unittest.TestCase):
    """setup 的 node_modules 快取（#2334）。鍵漏了會影響內容的檔，命中的就是別的相依；存與取的路徑不一致，快取靜靜沒效。"""

    def setUp(self) -> None:
        self.steps = load(SETUP)['runs']['steps']
        self.restore = next(s for s in self.steps if s.get('id') == 'modules')
        self.save = next(s for s in self.steps if str(s.get('uses', '')).startswith('actions/cache/save@'))

    def test_key_covers_what_shapes_node_modules(self) -> None:
        key = self.restore['with']['key']
        self.assertNotIn('restore-keys', self.restore['with'])
        for part in ('runner.os', 'runner.arch', 'inputs.node-version', "'pnpm-lock.yaml'", "'pnpm-workspace.yaml'"):
            with self.subTest(part=part):
                self.assertIn(part, key)
        for manifest in ("'package.json'", "'harness/packages/*/package.json'", "'harness/apps/*/package.json'", "'web/package.json'", "'harness/vendor/*/package.json'"):
            with self.subTest(manifest=manifest):
                self.assertIn(manifest, key)

    def test_save_matches_restore(self) -> None:
        self.assertEqual(self.save['with']['path'], self.restore['with']['path'])
        self.assertEqual(self.save['with']['key'], '${{ steps.modules.outputs.cache-primary-key }}')
        # 型別檢查的快取由 ci.yml 另外存取，混進來會讓它跟著 lockfile 的鍵走。
        self.assertIn('!harness/packages/*/node_modules/.cache', self.save['with']['path'].split())

    def test_install_runs_on_both_paths(self) -> None:
        install = next(s for s in self.steps if s.get('name') == '安裝相依套件')
        self.assertNotIn('if', install)
        # 命中時只多帶 --ignore-scripts；沒命中時照常跑 vendor 的 prepare。
        self.assertEqual(
            install['run'],
            "pnpm install --frozen-lockfile ${{ steps.modules.outputs.cache-hit == 'true' && '--ignore-scripts' || '' }}",
        )

    def test_vendor_declarations_follow_their_source(self) -> None:
        # 命中時不跑 prepare，宣告檔只能從快取來；鍵若不含 vendor 的 src 與 tsconfig，改了它們仍會命中舊的宣告檔。
        self.assertIn('harness/vendor/*/lib/types', self.restore['with']['path'].split())
        for part in ("'harness/vendor/*/tsconfig.json'", "'harness/vendor/*/src/**'"):
            with self.subTest(part=part):
                self.assertIn(part, self.restore['with']['key'])

    def test_only_the_develop_cache_run_saves(self) -> None:
        self.assertEqual(self.save['if'], "inputs.save-cache == 'true' && steps.modules.outputs.cache-hit != 'true'")
        callers = {
            name: next(s for s in job['steps'] if s.get('uses') == './.github/actions/setup')
            for name, job in load(CI)['jobs'].items()
            if any(s.get('uses') == './.github/actions/setup' for s in job.get('steps', []))
        }
        saving = {name for name, step in callers.items() if 'save-cache' in step.get('with', {})}
        self.assertEqual(saving, set())
        for path in (POST_MERGE, DEVELOP_CACHE):
            for name, job in load(path)['jobs'].items():
                for step in job.get('steps', []):
                    if step.get('uses') == './.github/actions/setup' and 'save-cache' in step.get('with', {}):
                        saving.add(f'{path.name}:{name}')
        self.assertEqual(saving, {'develop-cache.yml:cache'})
        setup = next(s for s in load(DEVELOP_CACHE)['jobs']['cache']['steps'] if s.get('uses') == './.github/actions/setup')
        self.assertEqual(setup['with']['save-cache'], 'true')
