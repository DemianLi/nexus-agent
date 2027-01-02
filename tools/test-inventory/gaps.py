#!/usr/bin/env python3
"""第一次基線沒跑到的 4 條：補進凍結名單，並照各自要的編法、參數或環境變數不改壞跑一次，寫進 `baseline.jsonl`（#4827）。

`gaps.py [關鍵字 …]`：只跑 id 含關鍵字的。換平台才跑得到的，在那個平台上跑這支才有基線。`freeze.py` 重產名單之後要再跑。
"""
import argparse
import sys
from pathlib import Path

import freeze
import lib
import prove

# run 是 prove.py 的 group_of 讀的；only 是這一條編得進來的平台（`sys.platform`），說明給人看。
GAPS = {
    'rs:tests/spawner.rs > the_child_panic_switch_is_inert_without_test_hooks': dict(run={'hooks': False}, how='不帶 test-hooks 另外編一份'),
    'rs:tests/supervisor.rs > model_request_round_trip_and_supervisor_cpu': dict(run={'ignored': True}, how='--ignored'),
    'ts:src/per-thread.integration.test.ts > per-thread：前台併發量測 > 每輪約 2400 顆、開到指定條數：前台 CPU 與每顆經前台多出來的時間':
        dict(run={'env': {'NEXUS_MEASURE_FRONT': '2'}}, how='NEXUS_MEASURE_FRONT=2'),
    'rs:host/src/lib.rs > composition::tests::other_platforms_say_there_is_no_kernel_file_confinement':
        dict(run={}, only='darwin', how='只在非 Linux 才編進來，要在 macOS 跑'),
}

ap = argparse.ArgumentParser()
ap.add_argument('only', nargs='*')
ap.add_argument('--copies', default='/var/tmp/nexus-inventory')
ap.add_argument('--target', default=str(lib.REPO / lib.CRATE / 'target'))
args = ap.parse_args()

items = {x['id']: x for x in lib.rows(lib.INVENTORY)}
base = {x['id']: x for x in lib.rows(lib.BASELINE)}
sources = {s['fn']: s for s in freeze.rust_sources(lib.REPO / lib.CRATE)}
trees: dict[str, prove.Tree] = {}
for ident, gap in GAPS.items():
    if ident not in items:
        s = sources[ident.split('::')[-1].split(' > ')[-1]]
        items[ident] = dict(id=ident, lang='rs', file=f'{lib.CRATE}/{s["file"]}', start=s['start'], end=s['end'], param=False)
    item = items[ident]
    if gap['run']:
        item['run'] = gap['run']
    if gap.get('only', sys.platform) != sys.platform:
        base[ident] = base.get(ident) or dict(id=ident, state='not-built', why=gap['how'])
        continue
    if args.only and not any(x in ident for x in args.only):
        continue
    lang = item['lang']
    if lang not in trees:
        trees[lang] = prove.Tree(Path(args.copies, f'{lang}0').resolve(), lang == 'rs', Path(args.target), 600)
    res = trees[lang].run(lang, prove.group_of(item, (ident.split(' > ', 1)[1],)))
    got = res['tests'].get(ident) or dict(state='no-result', why=' ⏎ '.join(res['problems'])[:600])
    base[ident] = dict(id=ident, **{k: got[k] for k in ('state', 'ms', 'why', 'output') if k in got}, seconds=res['seconds'], how=gap['how'])
    print(base[ident], flush=True)
lib.dump(lib.INVENTORY, list(items.values()))
lib.dump(lib.BASELINE, list(base.values()))
