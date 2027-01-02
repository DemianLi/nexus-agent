#!/usr/bin/env python3
"""把示範以外的測試切成每批約 120 條，寫 `batches.json`（#4827）。同一個檔不拆開；超過 200 條的檔照最外層的 `describe` 或模組切，都沒有就照原始碼的先後切。

`batches.py --ts-overhead <秒> --rs-overhead <秒>`：每處改壞除了跑測試檔以外的時間，取示範量到的。
"""
import argparse
import json
import math
from collections import defaultdict

import lib

TARGET, MOST, SPLIT = 120, 150, 200


def outer(item: dict) -> str:
    """最外層的 `describe`；Rust 是 `tests` 以外最裡面的模組。"""
    name = item['id'].split(' > ', 1)[1]
    return name.split(' > ')[0] if item['lang'] == 'ts' and ' > ' in name else ''


def pieces(name: str, tests: list[dict]) -> list[tuple[str, list[dict]]]:
    if len(tests) <= SPLIT:
        return [(name, tests)]
    groups = defaultdict(list)
    for x in tests:
        groups[outer(x)].append(x)
    if max(map(len, groups.values())) <= SPLIT:
        return [(f'{name}（{k}）', v) for k, v in groups.items()]
    tests = sorted(tests, key=lambda x: x['start'])
    size = math.ceil(len(tests) / math.ceil(len(tests) / TARGET))
    return [(f'{name}（第 {part[0]["start"]}–{part[-1]["end"]} 行）', part) for part in (tests[i:i + size] for i in range(0, len(tests), size))]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--ts-overhead', type=float, required=True)
    ap.add_argument('--rs-overhead', type=float, required=True)
    args = ap.parse_args()
    base = {x['id']: x['state'] for x in lib.rows(lib.BASELINE)}
    seconds = json.loads((lib.HERE / 'seconds.json').read_text())
    shown = {p['test'] for p in lib.load_spec((lib.SPECS / 'demo.toml').read_text())['proofs']}
    files: dict[tuple, list[dict]] = defaultdict(list)
    blocked = []
    for x in lib.rows(lib.INVENTORY):
        if x['id'] in shown:
            continue
        if base[x['id']] != 'passed':
            blocked.append(x['id'])
        else:
            files[x['lang'], x['file']].append(x)

    def cost(x: dict) -> float:
        # `src/` 的單元測試只跑自己那個模組，不到一秒。
        return (args.ts_overhead if x['lang'] == 'ts' else args.rs_overhead) + seconds.get(x['file'], 0)

    batches: list[dict] = []
    for lang in ('ts', 'rs'):
        now: list[tuple[str, list[dict]]] = []
        todo = [p for (kind, name), tests in sorted(files.items()) if kind == lang for p in pieces(name, tests)]
        for i, piece in enumerate(todo):
            now.append(piece)
            count = sum(len(t) for _, t in now)
            after = len(todo[i + 1][1]) if i + 1 < len(todo) else 0
            if not after or count >= TARGET or count + after > MOST:
                tests = [x for _, t in now for x in t]
                batches.append(dict(id=f'{lang}-{sum(b["lang"] == lang for b in batches) + 1:02d}', lang=lang, count=len(tests),
                                    minutes=round(sum(map(cost, tests)) / 60), files={n: len(t) for n, t in now}, tests=[x['id'] for x in tests]))
                now = []
    (lib.HERE / 'batches.json').write_text(json.dumps(dict(
        note='minutes 是每條各改壞一次、一份一份跑的機器時間；同一處改壞證明好幾條會更少。blocked 是基線不是綠的，先別做。',
        overhead=dict(ts=args.ts_overhead, rs=args.rs_overhead), batches=batches, blocked=blocked), ensure_ascii=False, indent=1) + '\n')
    for b in batches:
        print(f'| {b["id"]} | {b["count"]} | {len(b["files"])} | {b["minutes"]} |')
    print(len(batches), '批', sum(b['count'] for b in batches), '條', sum(b['minutes'] for b in batches), '分；blocked', len(blocked))


if __name__ == '__main__':
    main()
