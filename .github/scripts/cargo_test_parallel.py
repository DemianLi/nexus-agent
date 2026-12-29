"""先用 cargo 編好測試，再最多四支測試執行檔同時跑（#4624），`ALONE` 那幾支單獨跑。沙箱 spawner 的 action 兩輪測試（musl、glibc）共用。

用法：在 crate 目錄跑 `cargo_test_parallel.py <cargo test 的參數…>`，參數原封不動交給 `cargo test --no-run` 與 `cargo test --doc`。

跟 `cargo test --no-fail-fast` 一樣：每支都跑完才結束，任一支紅整步就紅。輸出照執行檔分組，跑完一支印一支。
"""

from __future__ import annotations

import json
import re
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


def run_binary(binary: Binary) -> Outcome:
    say(f'開始 {binary.name}')
    start = time.monotonic()
    # 寫進檔案而不是 pipe：測試留下的子行程握著 pipe 時會等不到 EOF。
    with tempfile.TemporaryFile() as log:
        try:
            code = subprocess.run([binary.path], cwd=binary.cwd, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT).returncode
            error = f'exit {code}' if code else None
        except OSError as failure:
            error = f'起不來：{failure}'
        log.seek(0)
        output = log.read().decode('utf-8', errors='replace')
    if error is None and not RESULT.search(output):
        error = '沒有印 test result，測試沒跑完'
    return Outcome(output, time.monotonic() - start, error)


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
    return 1 if errors else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
