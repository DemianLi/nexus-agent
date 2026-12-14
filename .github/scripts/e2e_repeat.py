"""對 `web/e2e/` 的一支測試檔重複跑 N 次，給 e2e-manual.yml 查偶發紅用。

`E2E_FILE` 是檔名（例如 `scroll-follow.e2e.ts`），`E2E_REPEAT` 是次數。跑之前要先建好 lib 與 web。
紅一次不停、跑滿次數；每次的結果印出來，有 `GITHUB_STEP_SUMMARY` 時一併寫進摘要。有任何一次紅就 exit 1。
"""

from __future__ import annotations

import os
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MAX_REPEAT = 50


def parse(root: Path, file: str, repeat: str) -> tuple[str, int]:
    # 只收清單裡的完整檔名：vitest 的檔名篩選是子字串比對，給一段名字會中好幾支。
    names = sorted(path.name for path in (root / 'web/e2e').glob('*.e2e.ts'))
    if file not in names:
        raise ValueError(f'web/e2e/ 沒有 {file!r}。有的是：{"、".join(names)}')
    count = int(repeat) if repeat.isdecimal() else 0
    if not 1 <= count <= MAX_REPEAT:
        raise ValueError(f'次數要是 1 到 {MAX_REPEAT} 的整數，收到 {repeat!r}')
    return file, count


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
