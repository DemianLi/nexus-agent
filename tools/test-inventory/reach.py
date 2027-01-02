#!/usr/bin/env python3
"""量每一條第 1 批測試跑得到哪些函式，寫 reach-<lang>.json：{tests, reach: {測試: [函式]}, mutant_fn: {id: 函式或 null}}。

在 `--copy` 這份副本上每個函式開頭插一行記錄，量完不還原（副本丟掉就好）。TS 整批跑一次，靠 setup 檔把
「現在哪一條」寫進 INV_TEST；Rust 一條測試跑一個行程。子行程沒繼承到環境變數的記不到。
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
from pathlib import Path

import mutants
import run

SETUP = """import { basename } from 'node:path';
import { beforeEach, expect } from 'vitest';
process.env['INV_TEST'] = basename(expect.getState().testPath ?? '');
beforeEach(({ task }) => {
  const names = [task.name];
  for (let s = task.suite; s && !('filepath' in s); s = s.suite) names.unshift(s.name);
  process.env['INV_TEST'] = `${basename(task.file.filepath)} › ${names.join(' › ')}`;
});
"""


def copy_of(root: str, copy: str) -> str:
    shutil.copytree(root, copy, symlinks=True, ignore=shutil.ignore_patterns('.git', 'target', 'target-*'))
    return str(Path(copy).resolve())


def ts(args) -> dict:
    root = copy_of(args.root, args.copy)
    hits = Path(root, '.inv-hits')
    tool = Path(__file__).parent.resolve() / 'analyze_ts.mjs'
    mutants_path = str(Path(args.mutants).resolve())
    rows = subprocess.run(['node', str(tool), 'reach', mutants_path, '/dev/null', '.'], cwd=root,
                          capture_output=True, text=True, check=True).stdout.splitlines()
    mutant_fn = {r['id']: r['fn'] for r in map(json.loads, rows)}
    subprocess.run(['node', str(tool), 'probe', mutants_path, str(hits)], cwd=root, check=True)
    Path(root, run.APP, 'src/inv-probe.setup.ts').write_text(SETUP)
    config = Path(root, run.APP, 'vitest.config.ts')
    config.write_text(config.read_text().replace('setupFiles: [', "setupFiles: ['./src/inv-probe.setup.ts', "))
    res = run.run_ts(root, 900)
    print('插了記錄的那一版:', res['status'], res['total'], '條', json.dumps(res['red'], ensure_ascii=False)[:600])
    names = []
    data = json.loads(Path(root, '.inventory-report.json').read_text())
    for f in data['testResults']:
        for a in f['assertionResults']:
            names.append(f'{Path(f["name"]).name} › {" › ".join([*a["ancestorTitles"], a["title"]])}')
    by: dict = {}
    for line in hits.read_text().splitlines():
        fn, _, who = line.partition('\t')
        by.setdefault(who, set()).add(fn)
    reach = {}
    for i, name in enumerate(names):
        # 重名的照 run_ts 加序號；beforeAll 與模組載入記在檔名底下，算給整檔。
        seen = names[:i].count(name)
        key = f'{name} #{seen + 1}' if seen else name
        reach[key] = sorted(by.get(name, set()) | by.get(name.split(' › ')[0], set()))
    return dict(tests=sorted(reach), reach=reach, mutant_fn=mutant_fn)


def rs_functions(text: str):
    m = mutants.mask(text, True)
    for hit in re.finditer(r'\bfn\s+\w+', m):
        if re.search(r'\bconst\s+(unsafe\s+)?$', m[:hit.start()]):
            continue
        depth = 0
        for j in range(hit.end(), len(m)):
            if m[j] in '([':
                depth += 1
            elif m[j] in ')]':
                depth -= 1
            elif m[j] == ';' and not depth:
                break
            elif m[j] == '{' and not depth:
                yield j, mutants.close_of(m, j)
                break


def rs(args) -> dict:
    root = copy_of(args.root, args.copy)
    hits = Path(root, '.inv-hits')
    rows = [json.loads(x) for x in Path(args.mutants).read_text().splitlines()]
    mutant_fn = {}
    for path in sorted({x['path'] for x in rows}):
        text = Path(root, path).read_text()
        spans = list(rs_functions(text))
        for x in rows:
            if x['path'] == path:
                inner = [a for a, b in spans if a < x['start'] and x['end'] <= b]
                mutant_fn[x['id']] = f'{path}:{max(inner)}' if inner else None
        for a, _ in sorted(spans, reverse=True):
            probe = (f' {{ if let Ok(t) = ::std::env::var("INV_TEST") {{ use ::std::io::Write as _; '
                     f'if let Ok(mut f) = ::std::fs::OpenOptions::new().create(true).append(true).open("{hits}") '
                     f'{{ let _ = f.write_all(format!("{path}:{a}\\t{{t}}\\n").as_bytes()); }} }} }}')
            text = text[:a + 1] + probe + text[a + 1:]
        Path(root, path).write_text(text)
    build = [x for x in run.RS_BASE if x != '--no-fail-fast'] + ['--lib']
    for t in ('session_log', 'pair', 'pair_fds', 'pair_leaf'):
        build += ['--test', t]
    env = run.rs_env(root)
    done = subprocess.run([*build, '--no-run', '--message-format=json'], cwd=Path(root, run.CRATE), env=env,
                          capture_output=True, text=True)
    if done.returncode:
        raise SystemExit(done.stderr[-3000:])
    reach = {}
    for msg in map(json.loads, done.stdout.splitlines()):
        if msg.get('reason') != 'compiler-artifact' or not msg.get('executable') or not msg['profile']['test']:
            continue
        target = 'lib' if 'lib' in msg['target']['kind'] else msg['target']['name']
        exe, cwd = msg['executable'], Path(msg['manifest_path']).parent
        run_env = {**env, 'CARGO_MANIFEST_DIR': str(cwd)}
        listed = subprocess.run([exe, '--list', '--format=terse'], cwd=cwd, env=run_env, capture_output=True, text=True).stdout
        for name in (x.removesuffix(': test') for x in listed.splitlines() if x.endswith(': test')):
            if target == 'lib' and not name.startswith(('session_log::', 'pair_protocol::', 'pair::')):
                continue
            hits.unlink(missing_ok=True)
            code, _ = run.sh([exe, '--exact', name, '--include-ignored'], cwd, 120, {**run_env, 'INV_TEST': name})
            if code != 0:
                print('單獨跑沒過:', target, name, code)
            got = hits.read_text().splitlines() if hits.exists() else []
            reach[f'{target}.rs › {name}'] = sorted({x.partition('\t')[0] for x in got})
    return dict(tests=sorted(reach), reach=reach, mutant_fn=mutant_fn)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('lang', choices=['ts', 'rs'])
    ap.add_argument('--mutants', required=True)
    ap.add_argument('--copy', required=True, help='副本目錄，必須還不存在')
    ap.add_argument('--root', default='.')
    ap.add_argument('-o', '--out', required=True)
    args = ap.parse_args()
    data = (ts if args.lang == 'ts' else rs)(args)
    Path(args.out).write_text(json.dumps(data, ensure_ascii=False, indent=0) + '\n')
    empty = [t for t, r in data['reach'].items() if not r]
    print(len(data['tests']), '條；量不到任何函式', len(empty), '條', empty[:20])


if __name__ == '__main__':
    main()
