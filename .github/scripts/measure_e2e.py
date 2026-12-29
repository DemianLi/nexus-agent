"""量測用（#4605），不合併。

- `web/package.json` 的 `test:e2e` 跑 `main`：先照原本的指令跑一遍，退出碼就是它的；只有 per-thread 而且那一遍綠了，才接著在同一台機器多量幾遍。
- `e2e_repeat.py` 收到 `embed.e2e.ts` 時叫 `variants`：single 的四種各跑 N 回。

每遍的測試結果由 `measure_reporter.mjs` 寫成檔，這裡只讀那個檔，不解析 vitest 的輸出。
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
WEB = ROOT / 'web'
HARNESS = ROOT / 'harness/apps/harness'
REPORTER = Path(__file__).resolve().parent / 'measure_reporter.mjs'
WEB_ARGS = ('run', '--config', 'vitest.e2e.config.ts')
# `ci.yml` 的 `e2e-per-thread` 在瀏覽器測試後面逐步跑的檔與 `--testTimeout`。
HARNESS_FILES = tuple(
    f'src/{name}.test.ts'
    for name in (
        'embed/serve-login',
        'serve-ops-endpoints',
        'serve-browser-auth',
        'serve-plugin-journal',
        'serve-session-references',
        'serve-thread-fork',
        'serve-thread-reread',
        'goal-server-closing-wire',
    )
)
HARNESS_ARGS = ('run', *HARNESS_FILES, '--testTimeout=60000')
EXTRA_SECONDS = 28 * 60
VARIANT_SECONDS = 330 * 60
# 逾時後收行程用的時間，算在上限裡。
GRACE = 20
MIN_RUN_SECONDS = 30
VARIANTS = {
    '現況': {},
    '拆檔': {'NEXUS_MEASURE_SPLIT': '1'},
    '少建帳號': {'NEXUS_MEASURE_FEWER_ACCOUNTS': '1'},
    '兩個都做': {'NEXUS_MEASURE_SPLIT': '1', 'NEXUS_MEASURE_FEWER_ACCOUNTS': '1'},
}
VARIANT_TESTS = 90


@dataclass
class Result:
    seconds: float
    code: int | None  # None 是逾時或起不來
    names: list[str] = field(default_factory=list)

    @property
    def green(self) -> bool:
        return self.code == 0


def say(line: str) -> None:
    print(line, flush=True)


def cpu_times() -> tuple[int, int]:
    """`/proc/stat` 第一行的（忙、全部）。guest 已經算在 user 裡，不重複加。"""
    with open('/proc/stat', encoding='ascii') as stat:
        values = [int(value) for value in stat.readline().split()[1:9]]
    total = sum(values)
    return total - values[3] - values[4], total


def stop(process: subprocess.Popen) -> None:
    # 只停 vitest 主行程：worker 看到它不在了會自己結束，Chrome 與 serve 跟著收（`vitest.orphan-exit.mjs`）。整組殺的話 Chrome 會留下。
    process.terminate()
    try:
        process.wait(GRACE / 2)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()


def summary(name: str, seconds: float, code: int | None, result: dict, cpu: float) -> str:
    tests = result.get('tests', [])
    red = [test['name'] for test in tests if test['state'] == 'failed']
    red += [error['where'] for error in result.get('errors', [])]
    if code is None:
        red.append('（逾時或起不來，沒跑完）')
    elif code != 0 and not red:
        red.append(f'（exit {code}，沒有測試紅）')
    files = sorted(result.get('files', {}).items(), key=lambda item: -item[1])
    return (
        f'量測 {name} {seconds:.0f}'
        f' 通過={sum(test["state"] == "passed" for test in tests)}'
        f' skip={sum(test["state"] == "skipped" for test in tests)}'
        f' 紅={"｜".join(red) or "無"}'
        f' 逐檔={",".join(f"{file}:{spent:.0f}" for file, spent in files)}'
        f' CPU={cpu:.0f}%'
    )


def failures(result: dict) -> list[str]:
    lines: list[str] = []
    for test in result.get('tests', []):
        if test['state'] == 'failed':
            lines += [f'紅 {test["file"]} > {test["name"]}', *'\n'.join(test['errors']).splitlines()]
    for error in result.get('errors', []):
        lines += [f'紅 {error["where"]}', *error['text'].splitlines()]
    return lines


def measure(
    name: str, cwd: Path, args: tuple[str, ...], timeout: float | None, env: dict[str, str], *, quiet: bool = True
) -> Result:
    """跑一遍 vitest 並印 `量測` 那一行。`quiet` 時輸出寫到檔，不進 CI 日誌，紅了才印前 40 行。"""
    with tempfile.TemporaryDirectory(prefix='nexus-measure-') as folder:
        out, build, log = (Path(folder) / name for name in ('result.json', 'build', 'log'))
        bin_dir = cwd / 'node_modules/.bin'
        reporters = ['default', *(['github-actions'] if env.get('GITHUB_ACTIONS') and not quiet else []), str(REPORTER)]
        # 不讀寫耗時快取：CI 的機器是乾淨的，前一遍的耗時不能改到這一遍的檔案順序。
        command = [str(bin_dir / 'vitest'), *args, '--no-cache', *(f'--reporter={each}' for each in reporters)]
        child_env = {
            **env,
            'PATH': f'{bin_dir}{os.pathsep}{env.get("PATH", "")}',
            'NEXUS_MEASURE_RESULT': str(out),
            'NEXUS_MEASURE_BUILD_FILE': str(build),
        }
        if quiet:
            # 重跑的紅不能寫進這一步的註記與摘要。
            for key in ('GITHUB_ACTIONS', 'GITHUB_STEP_SUMMARY'):
                child_env.pop(key, None)
        busy, total = cpu_times()
        start = time.monotonic()
        code: int | None
        with open(log, 'wb') as sink:
            process = subprocess.Popen(
                command,
                cwd=cwd,
                env=child_env,
                stdin=subprocess.DEVNULL,
                stdout=sink if quiet else None,
                stderr=subprocess.STDOUT if quiet else None,
            )
            try:
                code = process.wait(timeout)
            except subprocess.TimeoutExpired:
                code = None
            seconds = time.monotonic() - start
            busy_after, total_after = cpu_times()
            if code is None:
                stop(process)
        try:
            result = json.loads(out.read_text(encoding='utf-8'))
        except (OSError, ValueError):  # 沒寫出來，或砍掉時正寫到一半
            result = {}
        cpu = 100 * (busy_after - busy) / max(1, total_after - total)
        say(summary(name, seconds, code, result, cpu))
        say(f'量測-worker {name} 同時最多 {result.get("peak", 0)} 檔（這台 {os.cpu_count()} 核）')
        if build.exists():
            say(f'量測-build:lib {name} {float(build.read_text(encoding="ascii")):.1f}（含在總秒數裡）')
        if quiet and code != 0:
            lines = failures(result) or log.read_text(encoding='utf-8', errors='replace').splitlines()[-40:]
            say('\n'.join(['--- 失敗訊息前 40 行', *lines[:40], '---']))
        return Result(seconds, code, sorted(test['name'] for test in result.get('tests', [])))


def extras(env: dict[str, str], run=measure, budget: float = EXTRA_SECONDS, clock=time.monotonic) -> None:
    deadline = clock() + budget - GRACE
    harness_seconds: list[float] = []

    def one(name: str, cwd: Path, args: tuple[str, ...], extra_env: dict[str, str]) -> Result | None:
        left = deadline - clock()
        if left < MIN_RUN_SECONDS:
            say(f'量測-停 {name} 沒跑：多量的部分到了 {budget / 60:.0f} 分鐘上限')
            return None
        result = run(name, cwd, args, left, {**env, **extra_env})
        if deadline - clock() <= 0:
            say(f'量測-停 {name} 跑到一半：多量的部分到了 {budget / 60:.0f} 分鐘上限')
        return result

    def harness(label: str) -> None:
        for name, more in ((f'harness 8 檔併一次（預設）{label}', ()), (f'harness 8 檔併一次（2 檔同時）{label}', ('--maxWorkers=2',))):
            result = one(name, HARNESS, (*HARNESS_ARGS, *more), {})
            if result is not None:
                harness_seconds.append(result.seconds)

    harness('第一次')
    for workers in ('3', '2'):
        one(f'per-thread 瀏覽器（{workers} 檔同時）', WEB, WEB_ARGS, {'NEXUS_MEASURE_WORKERS': workers})
    if deadline - clock() > sum(harness_seconds) * 1.2 + MIN_RUN_SECONDS:
        harness('第二次')
    else:
        say('量測-停 harness 8 檔第二次沒跑：剩下的時間不夠')


def variants(
    rounds: int, env: dict[str, str], run=measure, budget: float = VARIANT_SECONDS, clock=time.monotonic
) -> int:
    """每一回跑四種，下一回順序反過來。有紅、逾時，或跑到的測試不是同一批就回 1。"""
    deadline = clock() + budget - GRACE
    bad = False
    names: list[str] | None = None
    for number in range(1, rounds + 1):
        order = list(VARIANTS) if number % 2 else list(reversed(VARIANTS))
        for variant in order:
            left = deadline - clock()
            if left < MIN_RUN_SECONDS:
                say(f'量測-停 第 {number} 回 {variant} 起沒跑：到了 {budget / 60:.0f} 分鐘上限')
                return 1 if bad else 0
            name = f'{variant} 第{number}回'
            result = run(name, WEB, WEB_ARGS, left, {**env, 'NEXUS_MEASURE_WORKERS': '3', **VARIANTS[variant]})
            bad = bad or not result.green
            if result.code is None:
                continue
            names = names or result.names
            same = len(result.names) == VARIANT_TESTS and result.names == names
            bad = bad or not same
            verdict = '同一批' if same else '不一樣'
            say(f'量測-名稱 {name} 共 {len(result.names)} 條，跟第一遍比：{verdict}')
            if result.names != names:
                say(f'  多：{sorted(set(result.names) - set(names))} 少：{sorted(set(names) - set(result.names))}')
    return 1 if bad else 0


def main(args: list[str], env: dict[str, str]) -> int:
    if env.get('NEXUS_E2E_PROCESS_MODEL') != 'per-thread' or args:
        os.execvpe('vitest', ['vitest', *WEB_ARGS, *args], env)
    baseline = measure('per-thread 瀏覽器（現在的一次一檔）', WEB, WEB_ARGS, None, env, quiet=False)
    if baseline.green:
        try:
            extras(env)
        except Exception as error:  # 多量的部分不能讓這一步紅
            say(f'量測-停 量測程式自己出錯：{error!r}')
    return baseline.code or 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:], dict(os.environ)))
