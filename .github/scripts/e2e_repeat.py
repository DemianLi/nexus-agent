"""整套真瀏覽器 e2e 重複跑（#4640 合併前的確認，不合併）。

`e2e-manual.yml` 的兩個輸入在這條分支借來用：`repeat` 是整套跑幾遍；`file` 選行程模型，
`login.e2e.ts` 是 single，`embed.e2e.ts` 是 per-thread（先編 release 的監督行程，環境照 `ci.yml` 的 e2e-per-thread）。
每遍印一行秒數與紅的測試名，有紅也跑完其餘遍數。
"""

from __future__ import annotations

import json
import os
import platform
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MAX_REPEAT = 50
MODES = {'login.e2e.ts': 'single', 'embed.e2e.ts': 'per-thread'}
SPAWNER = 'harness/native/sandbox-spawner'


def parse(file: str, repeat: str) -> tuple[str, int]:
    if file not in MODES:
        raise ValueError(f'file 要是 {"、".join(MODES)}（single、per-thread），收到 {file!r}')
    count = int(repeat) if repeat.isdecimal() else 0
    if not 1 <= count <= MAX_REPEAT:
        raise ValueError(f'次數要是 1 到 {MAX_REPEAT} 的整數，收到 {repeat!r}')
    return MODES[file], count


def build_supervisor(env: dict[str, str], root: Path, run) -> dict[str, str]:
    """照 `.github/actions/sandbox-spawner`（`test: 'false'`）編 release 版，回傳 e2e 要的環境。"""
    spawner = root / SPAWNER
    channel = re.search(r'^channel = "(.*)"$', (spawner / 'rust-toolchain.toml').read_text(encoding='utf-8'), re.MULTILINE)[1]
    target = f'{platform.machine()}-unknown-linux-musl'

    def step(command: list[str], cwd: Path, extra: dict[str, str]) -> None:
        if run(command, cwd=cwd, env={**env, **extra}).returncode != 0:
            raise RuntimeError(f'編監督行程失敗：{" ".join(command)}')

    step(['rustup', 'toolchain', 'install', channel, '--profile', 'minimal', '--target', target], spawner, {})
    with tempfile.TemporaryDirectory() as folder:
        # 安裝腳本用 `GITHUB_ENV` 交出 musl 的 C 編譯器，同一步裡要自己讀回來。
        exported = Path(folder) / 'env'
        exported.write_text('', encoding='utf-8')
        step([str(root / '.github/scripts/install-musl-debs.sh')], root, {'GITHUB_ENV': str(exported), 'ALLOW_GCC_FALLBACK': 'true'})
        compiler = dict(line.split('=', 1) for line in exported.read_text(encoding='utf-8').splitlines() if '=' in line)
    step(['cargo', 'build', '--release', '--locked', '--workspace', '--target', target], spawner, compiler)
    return {
        'NEXUS_E2E_PROCESS_MODEL': 'per-thread',
        'NEXUS_E2E_COMPOSITION': '1',
        'NEXUS_SUPERVISOR_BIN': str(spawner / 'target' / target / 'release/nexus-supervisor'),
    }


def read_results(path: Path, code: int) -> tuple[int, list[str]]:
    """vitest 的 JSON 報告 → 通過幾條、紅的名字。"""
    passed, red = 0, []
    files = json.loads(path.read_text(encoding='utf-8'))['testResults'] if path.exists() else []
    for file in files:
        name = Path(file['name']).name
        tests = file['assertionResults']
        passed += sum(test['status'] == 'passed' for test in tests)
        failed = [f'{name} > {test["fullName"]}' for test in tests if test['status'] == 'failed']
        if file['status'] == 'failed' and not failed:
            failed = [f'{name}（整檔）']
        red += failed
    if code != 0 and not red:
        red = [f'整遍（exit {code}）']
    return passed, red


def main(env: dict[str, str], root: Path = ROOT, run=subprocess.run) -> int:
    try:
        mode, count = parse(env.get('E2E_FILE', ''), env.get('E2E_REPEAT', ''))
    except ValueError as error:
        print(f'::error::{error}', flush=True)
        return 2

    def report(line: str) -> None:
        print(line, flush=True)
        if env.get('GITHUB_STEP_SUMMARY'):
            with open(env['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as summary:
                summary.write(line + '\n\n')

    extra: dict[str, str] = {}
    if mode == 'per-thread':
        try:
            extra = build_supervisor(env, root, run)
        except RuntimeError as error:
            print(f'::error::{error}', flush=True)
            return 2
    report(f'### 整套 e2e（{mode}）跑 {count} 遍')
    bad = []
    for number in range(1, count + 1):
        # vitest 照上一遍記下的秒數排檔案先後；清掉，每一遍都跟 CI 上第一次跑一樣。
        for cache in (root / 'web/node_modules/.vite').glob('vitest/**/results.json'):
            cache.unlink()
        with tempfile.TemporaryDirectory() as folder:
            results = Path(folder) / 'results.json'
            command = ['pnpm', '--filter', '@nexus/web', '--fail-if-no-match', 'run', 'test:e2e',
                       '--reporter=default', '--reporter=json', f'--outputFile.json={results}']
            print(f'::group::第 {number} 遍', flush=True)
            start = time.monotonic()
            code = run(command, cwd=root, env={**env, **extra}).returncode
            seconds = time.monotonic() - start
            print('::endgroup::', flush=True)
            passed, red = read_results(results, code)
        if red:
            bad.append(number)
        report(f'第 {number} 遍 {seconds:.0f} 秒 通過={passed} 紅={"｜".join(red) or "無"}')
    report(f'共 {count} 遍：綠 {count - len(bad)}、紅 {len(bad)}' + (f'（第 {"、".join(map(str, bad))} 遍）' if bad else ''))
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main(dict(os.environ)))
