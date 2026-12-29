"""先用 cargo 編好測試，再最多四支測試執行檔同時跑（#4624），`ALONE` 那幾支單獨跑。沙箱 spawner 的 action 用它跑 musl 那一輪。

用法：在 crate 目錄跑 `cargo_test_parallel.py <cargo test 的參數…>`，參數原封不動交給 `cargo test --no-run` 與 `cargo test --doc`。

跟 `cargo test --no-fail-fast` 一樣：每支都跑完才結束，任一支紅整步就紅。輸出照執行檔分組，跑完一支印一支。

這一遍綠了之後再跑 `ROUNDS` 那幾遍，量 `ALONE` 那幾支跟別支並排能省多少、會紅哪幾條（#4605）：每遍印一行 `量測 …`，不影響這一步的紅綠。
"""

from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import NamedTuple

JOBS = 4
# 最久的先開，不然它最後才開始，整輪就等它一支。名字過時只會變慢，不會少跑。
SLOWEST_FIRST = ('host', 'mcp_sse_resume')
# 旁邊沒有別支時才跑。`supervisor` 的 `the_leaf_is_refilled_after_the_old_one_is_reaped` 不等待就斷言孫行程已經死了，搶 CPU 時會偶發紅（#3140）。
ALONE = ('supervisor',)
# 只量測、不合併。並排：`ALONE` 那幾支最先開始，跟其他支一起最多四支；單獨：`run_all` 的做法。
ROUNDS = ('並排', '單獨', '並排', '單獨', '並排', '單獨', '並排')
ROUNDS_LIMIT = 12 * 60.0
TIMED_OUT = '到了時間上限，被停掉'
FAILURE_LINES = 30
# libtest 的結尾行；執行檔中途以 0 結束時沒有這一行。
RESULT = re.compile(r'^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored;', re.M)


class Binary(NamedTuple):
    name: str
    path: str
    cwd: str

    @property
    def target(self) -> str:
        return self.name.rsplit('/', 1)[1]


class Outcome(NamedTuple):
    output: str
    seconds: float
    error: str | None


def test_binaries(messages: str) -> list[Binary]:
    """examples 與一般執行檔也有 `executable`，但 `profile.test` 是 false。"""
    found = []
    for line in messages.splitlines():
        if not line.startswith('{'):
            continue
        message = json.loads(line)
        if message.get('reason') != 'compiler-artifact' or not message['profile']['test'] or not message.get('executable'):
            continue
        target = message['target']
        # cargo test 的工作目錄是 package 根目錄。
        cwd = str(Path(message['manifest_path']).parent)
        found.append(Binary(f'{Path(cwd).name}/{target["kind"][0]}/{target["name"]}', message['executable'], cwd))
    rank = {name: index for index, name in enumerate(SLOWEST_FIRST)}
    return sorted(found, key=lambda b: rank.get(b.target, len(rank)))


def say(text: str) -> None:
    # 換行跟內容一次寫出去：`print` 分兩次寫，別條執行緒插進來時 `::group::` 就不在行首，GitHub 不認。
    sys.stdout.write(text + '\n')
    sys.stdout.flush()


def descendants(root: int) -> list[int]:
    children: dict[int, list[int]] = {}
    for stat in Path('/proc').glob('[0-9]*/stat'):
        try:
            parent = int(stat.read_text(encoding='utf-8', errors='replace').rsplit(')', 1)[1].split()[1])
        except (OSError, IndexError, ValueError):
            continue
        children.setdefault(parent, []).append(int(stat.parent.name))
    found = [root]
    for pid in found:
        found += children.get(pid, [])
    return found


def wait_or_kill(process: subprocess.Popen[bytes], deadline: float | None) -> str | None:
    """過了 `deadline` 就連子孫一起殺：留著會拖慢這一步之後的測試。"""
    try:
        code = process.wait(None if deadline is None else max(0.0, deadline - time.monotonic()))
        return f'exit {code}' if code else None
    except subprocess.TimeoutExpired:
        for pid in descendants(process.pid):
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        process.wait()
        return TIMED_OUT


def execute(binary: Binary, deadline: float | None = None) -> Outcome:
    start = time.monotonic()
    # 寫進檔案而不是 pipe：測試留下的子行程握著 pipe 時會等不到 EOF。
    with tempfile.TemporaryFile() as log:
        try:
            error = wait_or_kill(subprocess.Popen([binary.path], cwd=binary.cwd, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT), deadline)
        except OSError as failure:
            error = f'起不來：{failure}'
        log.seek(0)
        output = log.read().decode('utf-8', errors='replace')
    if error is None and not RESULT.search(output):
        error = '沒有印 test result，測試沒跑完'
    return Outcome(output, time.monotonic() - start, error)


def run_binary(binary: Binary) -> Outcome:
    say(f'開始 {binary.name}')
    return execute(binary)


def run_batch(binaries: list[Binary], jobs: int) -> dict[Binary, Outcome]:
    outcomes = {}
    with ThreadPoolExecutor(jobs) as pool:
        futures = {pool.submit(run_binary, binary): binary for binary in binaries}
        for future in as_completed(futures):
            binary, outcome = futures[future], future.result()
            outcomes[binary] = outcome
            if outcome.error:
                say(f'紅 {binary.name}（{outcome.error}，{outcome.seconds:.1f} 秒）\n{outcome.output}')
            else:
                say(f'::group::綠 {binary.name}（{outcome.seconds:.1f} 秒）\n{outcome.output}\n::endgroup::')
    return outcomes


def run_all(binaries: list[Binary]) -> dict[Binary, Outcome]:
    alone = [b for b in binaries if b.target in ALONE]
    return run_batch(alone, 1) | run_batch([b for b in binaries if b not in alone], JOBS)


def problems(binaries: list[Binary], outcomes: dict[Binary, Outcome]) -> list[str]:
    if not binaries:
        return ['cargo 沒有列出任何測試執行檔']
    missing = [f'{b.name} 沒跑到' for b in binaries if b not in outcomes]
    return missing + [f'{b.name}：{o.error}' for b, o in outcomes.items() if o.error]


def red_tests(output: str) -> dict[str, str]:
    """紅的測試名對它的失敗訊息。名單取自結尾 `failures:` 那一段：`test … FAILED` 那行會被子行程直接寫出的字插斷。"""
    listed = re.findall(r'^failures:\n((?:    \S.*\n)+)', output, re.M)
    names = [line.strip() for block in listed for line in block.splitlines()]
    found = {}
    for name in names:
        message = re.search(rf'^---- {re.escape(name)} stdout ----\n(.*?)(?=^---- .* stdout ----$|^failures:$)', output, re.M | re.S)
        found[name] = message[1] if message else ''
    return found


def measure_round(binaries: list[Binary], mode: str, deadline: float) -> dict[Binary, Outcome]:
    alone = [b for b in binaries if b.target in ALONE]
    others = [b for b in binaries if b not in alone]
    batches = [(alone + others, JOBS)] if mode == '並排' else [(alone, 1), (others, JOBS)]
    outcomes: dict[Binary, Outcome] = {}
    for batch, jobs in batches:
        with ThreadPoolExecutor(jobs) as pool:
            outcomes |= zip(batch, pool.map(lambda b: execute(b, deadline), batch))
    return outcomes


def measure(binaries: list[Binary], limit: float = ROUNDS_LIMIT) -> None:
    deadline = time.monotonic() + limit
    for index, mode in enumerate(ROUNDS, 1):
        start = time.monotonic()
        outcomes = measure_round(binaries, mode, deadline)
        seconds = time.monotonic() - start
        reds: list[str] = []
        details: list[str] = []
        for binary, outcome in outcomes.items():
            tests = red_tests(outcome.output)
            if outcome.error and not tests:
                tests = {f'（{outcome.error}）': '\n'.join(outcome.output.splitlines()[-FAILURE_LINES:])}
            for name, message in tests.items():
                reds.append(f'{binary.target}::{name}')
                details.append('\n'.join([f'量測紅 {mode} {index} {reds[-1]}', *message.splitlines()[:FAILURE_LINES]]))
        alone = [f'{o.seconds:.1f}' for b, o in outcomes.items() if b.target in ALONE]
        say(f'量測 {mode} {index} {seconds:.1f} supervisor={"+".join(alone) or "無"} 紅={"、".join(reds) or "無"}')
        for detail in details:
            say(detail)
        if time.monotonic() >= deadline:
            say(f'量測停：{limit:.0f} 秒的總上限到了，第 {index} 遍（{mode}）的秒數不算數，後面的不跑')
            return


def main(args: list[str]) -> int:
    build = subprocess.run(['cargo', 'test', '--no-run', '--message-format=json-render-diagnostics', *args], stdout=subprocess.PIPE, text=True)
    if build.returncode:
        say('::error::測試編不過')
        return 1
    binaries = test_binaries(build.stdout)
    start = time.monotonic()
    outcomes = run_all(binaries)
    seconds = time.monotonic() - start
    errors = problems(binaries, outcomes)
    # doctest 不在執行檔裡。
    if subprocess.run(['cargo', 'test', '--doc', *args]).returncode:
        errors.append('doctest 紅')
    passed, failed, ignored = (sum(int(m[i]) for o in outcomes.values() for m in RESULT.findall(o.output)) for i in range(3))
    say(f'{len(outcomes)}/{len(binaries)} 支執行檔，{passed} passed、{failed} failed、{ignored} ignored（不含 doctest），{seconds:.1f} 秒')
    for error in errors:
        say(f'::error::{error}')
    if errors:
        return 1
    try:
        measure(binaries)
    except Exception as failure:  # 量測壞掉不能讓這一步紅。
        say(f'量測停：{failure!r}')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
