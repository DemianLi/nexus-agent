#!/usr/bin/env python3
"""把 mutants.py 的清單一處一處套到副本上跑第 1 批測試，寫 results.jsonl，跑完還原。

只改 `--copies` 底下自己複製出來的樹，不碰原本的 checkout。已在結果檔裡的 id 會跳過（可以中斷再接）。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import queue
import re
import shutil
import signal
import subprocess
import threading
import time
from pathlib import Path

APP = 'harness/apps/harness'
CRATE = 'harness/native/sandbox-spawner'
RECHECK = 50


def sh(argv, cwd, timeout, env=None):
    p = subprocess.Popen(argv, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                         errors='replace', env=env, start_new_session=True)
    try:
        out, _ = p.communicate(timeout=timeout)
        code = p.returncode
    except subprocess.TimeoutExpired:
        code = None
    finally:
        # 自己開的行程群組：改壞的那一版可能留下子行程。
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    if code is None:
        out, _ = p.communicate()
    return code, out


def first_line(s: str, root: str) -> str:
    one = re.sub(r'\x1b\[[0-9;]*m', '', s).replace(root, '<repo>').strip()
    return ' ⏎ '.join(one.split('\n')[:3])[:300]


def run_ts(root: str, timeout: int) -> dict:
    app = Path(root, APP)
    tests = sorted(glob.glob('src/session-log-*.test.ts', root_dir=app) + glob.glob('src/pair-leaf*.test.ts', root_dir=app))
    report = Path(root, '.inventory-report.json')
    report.unlink(missing_ok=True)
    code, out = sh(['node_modules/.bin/vitest', 'run', *tests, '--reporter=json', f'--outputFile={report}',
                    '--testTimeout=15000', '--hookTimeout=20000'], app, timeout)
    if code is None:
        return dict(status='timeout', red={}, total=0)
    if not report.exists():
        return dict(status='broken', red={}, total=0, note=first_line(out[-1500:], root))
    data = json.loads(report.read_text())
    red, load, total, seen = {}, [], 0, {}
    for f in data['testResults']:
        name = Path(f['name']).name
        if not f['assertionResults'] and f['status'] == 'failed':
            load.append(f'{name}: {first_line(f.get("message", ""), root)}')
        for a in f['assertionResults']:
            total += 1
            key = f'{name} › {" › ".join([*a["ancestorTitles"], a["title"]])}'
            seen[key] = seen.get(key, 0) + 1
            if seen[key] > 1:
                key += f' #{seen[key]}'
            if a['status'] == 'failed':
                red[key] = first_line((a['failureMessages'] or [''])[0], root)
    status = 'red' if red else 'load' if load else 'green' if code == 0 else 'unhandled'
    res = dict(status=status, red=red, total=total)
    if load:
        res['load'] = load
    if status == 'unhandled':
        res['note'] = first_line(out[-1500:], root)
    return res


def rs_env(root: str) -> dict:
    return {**os.environ, 'CARGO_TARGET_DIR': str(Path(root, 'target-inventory')), 'CARGO_TERM_COLOR': 'never'}


RS_BASE = ['cargo', 'test', '--locked', '-p', 'nexus-host', '--features', 'test-hooks', '--no-fail-fast']
RS_STEPS = [
    ('lib', ['--lib', '--', 'session_log::', 'pair_protocol::', 'pair::']),
    ('', ['--test', 'session_log', '--test', 'pair', '--test', 'pair_fds', '--test', 'pair_leaf', '--', '--include-ignored']),
]


def run_rs(root: str, timeout: int) -> dict:
    red, total, notes = {}, 0, []
    cwd = Path(root, CRATE)
    build = [*RS_BASE, '--lib', '--test', 'session_log', '--test', 'pair', '--test', 'pair_fds', '--test', 'pair_leaf', '--no-run']
    build.remove('--no-fail-fast')
    code, out = sh(build, cwd, 900, rs_env(root))
    if code != 0:
        errors = [x for x in out.splitlines() if x.startswith('error')]
        return dict(status='compile' if code is not None else 'timeout', red={}, total=0, note=(errors or [''])[0][:300])
    for label, extra in RS_STEPS:
        code, out = sh([*RS_BASE, *extra], cwd, timeout, rs_env(root))
        target = 'lib'
        messages = dict(re.findall(r"^thread '([^']+)'[^\n]*panicked at [^\n]*\n([^\n]*)", out, re.M))
        for line in out.splitlines():
            if hit := re.match(r'\s+Running (?:unittests src/lib\.rs|tests/(\S+)\.rs)', line):
                target = hit.group(1) or 'lib'
            if hit := re.match(r'test (\S+)(?: - should panic)? \.\.\. (ok|FAILED)', line):
                total += 1
                if hit.group(2) == 'FAILED':
                    red[f'{target}.rs › {hit.group(1)}'] = messages.get(hit.group(1), '')[:300]
        if code is None:
            return dict(status='red' if red else 'timeout', red=red, total=total, timeout=True)
        if code != 0 and 'test result: FAILED' not in out:
            notes.append(first_line(out[-600:], root))
    status = 'red' if red else 'unhandled' if notes else 'green'
    return dict(status=status, red=red, total=total, **({'note': notes[0]} if notes else {}))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('lang', choices=['ts', 'rs'])
    ap.add_argument('--mutants', required=True)
    ap.add_argument('--results', required=True)
    ap.add_argument('--copies', required=True, help='放副本的目錄（不存在的 w0、w1… 會從 --root 複製）')
    ap.add_argument('--root', default='.')
    ap.add_argument('--jobs', type=int, default=2)
    ap.add_argument('--timeout', type=int, default=150)
    ap.add_argument('--ids', help='只跑這幾個（逗號分隔）')
    ap.add_argument('--budget', type=int, default=0, help='秒；到了就不再開新的')
    ap.add_argument('--reach', help='reach.py 的輸出；給了就只為還沒紅過的測試挑改壞（規則在 pick.py）')
    ap.add_argument('--prior', action='append', default=[], help='之前的結果檔：裡面紅過的算紅過（可重複）')
    ap.add_argument('--seed', type=int, default=4827)
    args = ap.parse_args()
    run = run_ts if args.lang == 'ts' else run_rs

    todo = [json.loads(x) for x in Path(args.mutants).read_text().splitlines()]
    done = set()
    if Path(args.results).exists():
        done = {json.loads(x)['id'] for x in Path(args.results).read_text().splitlines()}
    if args.ids:
        todo = [x for x in todo if x['id'] in args.ids.split(',')]
    todo = [x for x in todo if x['id'] not in done]
    jobs: queue.Queue = queue.Queue()
    for x in todo:
        jobs.put(x)
    picker = None
    if args.reach:
        from pick import Picker
        picker = Picker(todo, args.reach, args.prior, [args.results], args.seed)
        print(f'還沒紅過 {len(set(picker.reach) - picker.red)} / {len(picker.reach)} 條', flush=True)

    lock, stop, began = threading.Lock(), threading.Event(), time.time()

    def baseline(root: str) -> None:
        res = run(root, args.timeout)
        print(f'基線 {root}: {res["status"]} {res["total"]} 條', flush=True)
        if res['status'] != 'green':
            stop.set()
            raise SystemExit(f'基線不綠，停：{json.dumps(res, ensure_ascii=False)[:2000]}')

    def worker(n: int) -> None:
        root = str(Path(args.copies, f'w{n}').resolve())
        if not Path(root).exists():
            shutil.copytree(args.root, root, symlinks=True, ignore=shutil.ignore_patterns('.git', 'target', 'target-*'))
        baseline(root)
        count = 0
        while not stop.is_set() and (not args.budget or time.time() - began < args.budget):
            if picker:
                with lock:
                    x = picker.next()
                if x is None:
                    break
            else:
                try:
                    x = jobs.get_nowait()
                except queue.Empty:
                    break
            path = Path(root, x['path'])
            clean = path.read_bytes()
            text = clean.decode()
            assert text[x['start']:x['end']] == x['original'], f'{x["id"]} 對不上原始碼'
            started = time.time()
            try:
                path.write_text(text[:x['start']] + x['text'] + text[x['end']:])
                res = run(root, args.timeout)
            finally:
                path.write_bytes(clean)
            assert path.read_bytes() == clean, '沒還原'
            row = {k: x[k] for k in ('id', 'path', 'line', 'op', 'how')} | res | {'seconds': round(time.time() - started, 1)}
            with lock, open(args.results, 'a') as f:
                f.write(json.dumps(row, ensure_ascii=False) + '\n')
                if picker:
                    picker.saw(row['red'])
            count += 1
            if count % RECHECK == 0:
                baseline(root)
        baseline(root)

    threads = [threading.Thread(target=worker, args=(n,)) for n in range(args.jobs)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    rows = Path(args.results).read_text().splitlines() if Path(args.results).exists() else []
    print(f'{len(rows)} 處有結果，花 {round(time.time() - began)} 秒')
    if stop.is_set():
        raise SystemExit(1)


if __name__ == '__main__':
    main()
