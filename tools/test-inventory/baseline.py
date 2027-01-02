#!/usr/bin/env python3
"""不改壞，把名單跑一次（#4827）。`baseline.py <rs|ts> -o <raw.json>`；Rust 照 CI 的 `cargo_test_parallel.py`：最多四支同時跑，`supervisor` 單獨跑。"""
import argparse
import json
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import lib

ap = argparse.ArgumentParser()
ap.add_argument('lang', choices=['ts', 'rs'])
ap.add_argument('-o', required=True)
ap.add_argument('--root', required=True, help='副本（沒有就複製一份）；測試用一般使用者跑，原本的 checkout 可能寫不進去')
ap.add_argument('--target', default=str(lib.REPO / lib.CRATE / 'target'), help='TypeScript 用的 Rust 執行檔在哪')
ap.add_argument('--timeout', type=int, default=3600)
ap.add_argument('--only', nargs='*', help='只重跑這幾個檔（Rust 是測試目標），併回 -o 已有的結果')
args = ap.parse_args()
root = Path(args.root).resolve()
lib.copy_tree(lib.REPO, root, args.lang == 'rs')
began = time.time()
out: dict = dict(tests={}, files={}, problems=[])
if args.lang == 'ts':
    out = lib.run_ts(root, args.only or lib.ts_files(root), args.timeout, Path(args.target))
    if args.only:
        old = json.loads(Path(args.o).read_text())
        out['tests'] = {k: x for k, x in old['tests'].items() if x['file'] not in args.only} | out['tests']
        out['files'] = old['files'] | out['files']
else:
    bins, error = lib.rust_build(root, args.only)
    if error:
        raise SystemExit(error)
    if args.only:
        out = json.loads(Path(args.o).read_text())

    def one(key: str) -> tuple[str, dict]:
        # pair_leaf 與 mcp_conformance 整檔標 #[ignore]，CI 另外帶 --ignored 跑。
        extra = ['--ignored'] if Path(key).stem in ('pair_leaf', 'mcp_conformance') else []
        res = lib.run_rust(root, key, *bins[key], args.timeout, *extra)
        print(key, len(res['tests']), res['seconds'], res['problems'], flush=True)
        return key, res

    alone = [k for k in bins if Path(k).stem == 'supervisor']
    rest = [k for k in bins if 'mcp' not in Path(k).name and k not in alone]
    with ThreadPoolExecutor(4) as pool:
        done = [one(k) for k in alone] + list(pool.map(one, sorted(rest, key=lambda k: k != 'host/tests/host.rs')))
    for key, res in done:
        out['tests'] |= res['tests']
        out['files'][key] = res['seconds']
        out['problems'] += [f'{key}：{p}' for p in res['problems']]
out['wall'] = round(time.time() - began, 1)
Path(args.o).write_text(json.dumps(out, ensure_ascii=False))
states = [x['state'] for x in out['tests'].values()]
print({s: states.count(s) for s in set(states)}, out['problems'][:10], out['wall'], '秒')
