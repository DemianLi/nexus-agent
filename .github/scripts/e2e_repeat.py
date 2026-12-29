from __future__ import annotations

import json
import os
import re
import signal
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MAX_REPEAT = 50

# 量測用（#4605）：入口只收真的檔名，借這一個當開關，改量整套同時跑 1、2、3 檔。
MEASURE_FILE = 'embed.e2e.ts'
WORKERS = (1, 2, 3)
LIMIT_SECONDS = 330 * 60
FAILURE_LINES = 40
ANSI_RE = re.compile(r'\x1b\[[0-9;]*[A-Za-z]')
FILE_RE = re.compile(r'^\s*\S\s+(?:e2e/)(\S+\.e2e\.ts) \(\d+ tests?[^)]*\)\s+(\d+)\s*ms', re.MULTILINE)
BUILD_RE = re.compile(r'^量測 build:lib=(\d+)$', re.MULTILINE)
START_RE = re.compile(r'^量測 起動 帳號一=(\d+|無) 帳號二=(\d+|無) serve=(\d+)$', re.MULTILINE)


def parse(root: Path, file: str, repeat: str) -> tuple[str, int]:
    # 只收清單裡的完整檔名：vitest 的檔名篩選是子字串比對，給一段名字會中好幾支。
    names = sorted(path.name for path in (root / 'web/e2e').glob('*.e2e.ts'))
    if file not in names:
        raise ValueError(f'web/e2e/ 沒有 {file!r}。有的是：{"、".join(names)}')
    count = int(repeat) if repeat.isdecimal() else 0
    if not 1 <= count <= MAX_REPEAT:
        raise ValueError(f'次數要是 1 到 {MAX_REPEAT} 的整數，收到 {repeat!r}')
    return file, count


def cpu_times() -> tuple[int, int]:
    """整台機器到現在的（忙的、全部的）時間。guest 已經算在 user 裡，不重複加；等磁碟算閒著。"""
    with open('/proc/stat', encoding='ascii') as stat:
        values = [int(value) for value in stat.readline().split()[1:9]]
    return sum(values) - values[3] - values[4], sum(values)


def run_pass(command: list[str], cwd: Path, env: dict[str, str], log: Path, timeout: float) -> int | None:
    """跑一遍，輸出寫進 `log`。時間到就收掉整組行程，回 None。"""
    with log.open('wb') as out:
        child = subprocess.Popen(command, cwd=cwd, env=env, stdout=out, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            return child.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            for sig in (signal.SIGTERM, signal.SIGKILL):
                try:
                    os.killpg(child.pid, sig)
                    child.wait(timeout=20)
                except ProcessLookupError:
                    break
                except subprocess.TimeoutExpired:
                    continue
            return None


def read_results(path: Path, text: str) -> tuple[int, list[tuple[str, str]]]:
    """vitest 的 JSON 報告：通過幾條，與每一條紅的（全名、失敗訊息）。紅的檔裡沒跑到的（`beforeAll` 掛了）也算紅。
    整檔的錯誤用檔名當全名；報告沒寫訊息（`describe` 裡的 `beforeAll` 掛了）就從輸出 `text` 拿。"""
    suites = text[text.index(' Failed Suites '):] if ' Failed Suites ' in text else ''
    passed, red = 0, []
    for file in json.loads(path.read_text(encoding='utf-8'))['testResults']:
        name = Path(file['name']).name
        failed = [test for test in file['assertionResults'] if test['status'] == 'failed']
        passed += sum(test['status'] == 'passed' for test in file['assertionResults'])
        red += [(f'{name} > {test["fullName"]}', '\n'.join(test['failureMessages'])) for test in failed]
        if file['status'] != 'failed':
            continue
        unrun = [test for test in file['assertionResults'] if test['status'] not in ('passed', 'failed')]
        red += [(f'{name} > {test["fullName"]}（沒跑到）', suites) for test in unrun]
        if file['message'] or not (failed or unrun):
            red.append((f'{name}（整檔）', file['message'] or suites))
    return passed, red


def median(values: list[str]) -> str:
    numbers = [int(value) for value in values if value != '無']
    return f'{statistics.median(numbers):.0f}（{len(numbers)} 次）' if numbers else '無（0 次）'


def measure(env: dict[str, str], count: int, report, root: Path = ROOT, run=run_pass, files: tuple[str, ...] = (), limit: float = LIMIT_SECONDS) -> int:
    begin = time.monotonic()
    done, bad = 0, 0
    for turn in range(1, count + 1):
        for workers in WORKERS if turn % 2 else reversed(WORKERS):
            head = f'{workers} 第{turn}回'
            # vitest 照上一遍記下的秒數排檔案先後；清掉，每一遍都跟 CI 上第一次跑一樣照檔案大小排。
            for cache in (root / 'web/node_modules/.vite').glob('vitest/**/results.json'):
                cache.unlink()
            with tempfile.TemporaryDirectory() as folder:
                log, results = Path(folder) / 'log', Path(folder) / 'results.json'
                command = ['pnpm', '--filter', '@nexus/web', '--fail-if-no-match', 'run', 'test:e2e', *files]
                command += ['--reporter=default', '--reporter=json', f'--outputFile.json={results}']
                busy, total = cpu_times()
                start = time.monotonic()
                left = limit - (start - begin)
                code = run(command, root, {**env, 'NEXUS_MEASURE_WORKERS': str(workers), 'NO_COLOR': '1'}, log, left) if left > 0 else None
                seconds = time.monotonic() - start
                busy_after, total_after = cpu_times()
                if code is None:
                    report(f'量測 到了 {limit / 60:g} 分鐘上限，停在 {head}（這一遍跑了 {max(seconds, 0):.1f} 秒，不算）；跑完 {done} 遍，其中 {bad} 遍有紅的')
                    return 1
                text = ANSI_RE.sub('', log.read_text(encoding='utf-8', errors='replace'))
                passed, red = read_results(results, text) if results.exists() else (0, [])
            if code != 0 and not red:
                # 沒有哪一條紅，整遍卻失敗：globalSetup 掛了、有沒接住的錯誤。
                red = [(f'整遍（exit {code}）', '\n'.join(text.rstrip().split('\n')[-FAILURE_LINES:]))]
            done += 1
            bad += bool(red)
            by_file = ','.join(f'{name}:{int(ms) / 1000:.1f}' for name, ms in FILE_RE.findall(text))
            cpu = 100 * (busy_after - busy) / max(total_after - total, 1)
            names = '、'.join(name for name, _ in red) or '無'
            report(f'量測 e2e {head} {seconds:.1f} 通過={passed} 紅={names} 逐檔={by_file} CPU={cpu:.0f}%')
            build = BUILD_RE.search(text)
            if build:
                spent = int(build[1]) / 1000
                report(f'量測 建置 {head} build:lib={spent:.1f} 扣掉後={seconds - spent:.1f}')
            else:
                report(f'量測 建置 {head} build:lib=量不到')
            starts = START_RE.findall(text)
            first, second, serve = ([row[column] for row in starts] for column in range(3))
            report(f'量測 起動中位數（毫秒） {head} 帳號一={median(first)} 帳號二={median(second)} serve={median(serve)}')
            for name, message in red:
                lines = ANSI_RE.sub('', message).split('\n')
                print(f'::group::紅 {head} {name}', flush=True)
                print('\n'.join(lines[:FAILURE_LINES]), flush=True)
                print('::endgroup::', flush=True)
    report(f'量測 跑完 {done} 遍，其中 {bad} 遍有紅的')
    return 1 if bad else 0


def main(env: dict[str, str], root: Path = ROOT, run=subprocess.run) -> int:
    try:
        file, count = parse(root, env.get('E2E_FILE', ''), env.get('E2E_REPEAT', ''))
    except ValueError as error:
        print(f'::error::{error}', flush=True)
        return 2
    command = ['pnpm', '--filter', '@nexus/web', '--fail-if-no-match', 'run', 'test:e2e', f'e2e/{file}']

    def report(line: str) -> None:
        print(line, flush=True)
        if env.get('GITHUB_STEP_SUMMARY'):
            with open(env['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as summary:
                summary.write(line + '\n')

    if file == MEASURE_FILE:
        report('```text')
        return measure(env, count, report, root=root)

    report(f'### `{file}` 重複 {count} 次\n\n| 第幾次 | 結果 | 秒 |\n| --- | --- | --- |')
    red = []
    for number in range(1, count + 1):
        print(f'::group::第 {number} 次', flush=True)
        start = time.monotonic()
        code = run(command, cwd=root).returncode
        print('::endgroup::', flush=True)
        if code != 0:
            red.append(number)
        report(f'| {number} | {"綠" if code == 0 else f"紅（exit {code}）"} | {time.monotonic() - start:.0f} |')
    report(f'\n共 {count} 次：綠 {count - len(red)}、紅 {len(red)}' + (f'（第 {"、".join(map(str, red))} 次）' if red else ''))
    return 1 if red else 0


if __name__ == '__main__':
    sys.exit(main(dict(os.environ)))
