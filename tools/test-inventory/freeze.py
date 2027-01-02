#!/usr/bin/env python3
"""把兩份基線併成凍結名單 `inventory.jsonl` 與 `baseline.jsonl`，並核對原始碼裡每一條測試都對得到名單（#4827）。

`freeze.py --ts <raw.json> --rs <raw.json> --list <vitest list --json 的輸出>`。名單一行一條：id、檔、宣告的起訖行、是不是展開出來的。
Rust 的 `file` 是寫測試的那個原始檔，不是測試目標；檔案路徑（含目錄）帶 `mcp` 的 Rust 不納入。
"""
import argparse
import json
import re
import subprocess
from collections import Counter
from pathlib import Path

import lib

TEST = re.compile(r'^( *)#\[(?:tokio::)?test\b')


def titled(title: str, name: str) -> bool:
    return re.fullmatch('.+'.join(map(re.escape, title.split('\0'))), name.split(' > ')[-1]) is not None


def rust_sources(crate: Path) -> list[dict]:
    """每個 `#[test]`：原始檔、起訖行、函式名、測試目標、模組前綴。"""
    found = []
    for path in sorted([*crate.glob('src/**/*.rs'), *crate.glob('tests/**/*.rs'), *crate.glob('host/src/**/*.rs'), *crate.glob('host/tests/**/*.rs')]):
        rel, lines = str(path.relative_to(crate)), path.read_text().splitlines()
        package, kind, inner = re.fullmatch(r'(host/)?(src|tests)/(.+)\.rs', rel).groups()
        if kind == 'tests':
            target, prefix = (rel, '') if '/' not in inner else ('', '')
        elif inner in ('lib', 'main') or inner.startswith('bin/'):
            target, prefix = rel, ''
        else:
            target, prefix = f'{package or ""}src/lib.rs', inner.removesuffix('/mod').replace('/', '::') + '::'
        for i, text in enumerate(lines):
            if not (m := TEST.match(text)):
                continue
            j = next(k for k in range(i, len(lines)) if re.match(r' *(?:pub )?(?:async )?fn ', lines[k]))
            end = next(k for k in range(j, len(lines)) if lines[k] == m[1] + '}' or (k == j and lines[k].endswith('}')))
            found.append(dict(file=rel, start=i + 1, end=end + 1, fn=re.search(r'fn (\w+)', lines[j])[1], target=target, prefix=prefix))
    return found


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--ts', required=True)
    ap.add_argument('--rs', required=True)
    ap.add_argument('--list', required=True)
    args = ap.parse_args()
    ts, rs = (json.loads(Path(p).read_text()) for p in (args.ts, args.rs))
    items, base, orphans = [], [], []

    files = lib.ts_files(lib.REPO)
    kits = sorted(str(p.relative_to(lib.REPO / lib.APP)) for p in (lib.REPO / lib.APP / 'src').rglob('*.testkit.ts'))
    calls = json.loads(subprocess.run(['node', str(lib.HERE / 'ts_tests.mjs'), lib.APP, *files, *kits], cwd=lib.REPO, capture_output=True, text=True, check=True).stdout)
    listed = Counter(f'ts:{x["file"].split(lib.APP + "/", 1)[1]} > {x["name"]}' for x in json.loads(Path(args.list).read_text()))
    ran = Counter(re.sub(r' #\d+$', '', k) for k in ts['tests'])
    if only := listed - ran:
        orphans += [f'vitest list 有、基線沒有：{x}' for x in only]
    hidden = {k for k, x in ts['tests'].items() if x['state'] != 'skipped'} if ran - listed else set()
    orphans += [f'基線有跑、vitest list 沒有：{x}' for x in (ran - listed) if x in hidden]
    used = Counter()
    for ident, x in ts['tests'].items():
        holders = [(c['end'] - c['start'], i, c) for i, c in enumerate(calls[x['file']]) if x.get('line') and c['start'] <= x['line'] <= c['end']]
        row = dict(id=ident, lang='ts', file=f'{lib.APP}/{x["file"]}')
        if holders:
            _, i, c = min(holders, key=lambda h: h[:2])
            used[x['file'], i] += 1
            row |= dict(start=c['start'], end=c['end'])
        elif len(shared := [(k, i, c) for k in kits for i, c in enumerate(calls[k]) if c['title'] and titled(c['title'], x['name'])]) == 1:
            # 測試寫在共用的 testkit 裡，vitest 只給得出測試檔呼叫它的那一行。
            kit, i, c = shared[0]
            used[kit, i] += 1
            row |= dict(declared=f'{lib.APP}/{kit}', start=c['start'], end=c['end'])
        else:
            orphans.append(f'名單上的對不到原始碼：{ident}（第 {x.get("line")} 行）')
        items.append(row)
    for file, cs in calls.items():
        if file in kits and not any(f == file for f, _ in used):
            continue
        orphans += [f'原始碼裡的對不到名單：{lib.APP}/{file}:{c["start"]}' for i, c in enumerate(cs) if not used[file, i]]

    sources = rust_sources(lib.REPO / lib.CRATE)
    taken = set()
    for ident in rs['tests']:
        target, name = ident.removeprefix('rs:').split(' > ')
        # `src/` 底下的模組掛在 lib 還是執行檔，從檔名看不出來，所以同一個 package 的 `src/` 一起找。
        home = target.split('src/')[0] + 'src/' if 'src/' in target else target
        hits = [s for s in sources if s['file'].startswith(home) and name.startswith(s['prefix']) and name.split('::')[-1] == s['fn']]
        hits = [s for s in hits if len(s['prefix']) == max(len(h['prefix']) for h in hits)]
        if len(hits) != 1:
            orphans.append(f'名單上的對到 {len(hits)} 處原始碼：{ident}')
            continue
        s = hits[0]
        taken.add((s['file'], s['start']))
        if 'mcp' not in s['file']:
            items.append(dict(id=ident, lang='rs', file=f'{lib.CRATE}/{s["file"]}', start=s['start'], end=s['end']))
    orphans += [f'原始碼裡的對不到名單：{lib.CRATE}/{s["file"]}:{s["start"]} {s["fn"]}' for s in sources
                if 'mcp' not in s['file'] and (s['file'], s['start']) not in taken]

    many = Counter((x['file'], x.get('declared'), x.get('start')) for x in items)
    for x in items:
        x['param'] = many[x['file'], x.get('declared'), x.get('start')] > 1 and 'start' in x
    lib.dump(lib.INVENTORY, items)
    for x in items:
        raw = (ts if x['lang'] == 'ts' else rs)['tests'][x['id']]
        row = dict(id=x['id'], state=raw['state'], **({'ms': raw['ms']} if 'ms' in raw else {}))
        if raw['state'] != 'passed':
            row['why'] = raw.get('note') or ' ⏎ '.join(e['message'].split('\n')[0] for e in raw['errors'])[:300]
        elif '跳過' in raw.get('output', ''):
            row |= dict(state='skipped', why=raw['output'][:300])
        base.append(row)
    lib.dump(lib.BASELINE, base)
    (lib.HERE / 'seconds.json').write_text(json.dumps({f'{lib.APP}/{k}': v for k, v in sorted(ts['files'].items())} |
                                                      {f'{lib.CRATE}/{k}': v for k, v in sorted(rs['files'].items())}, ensure_ascii=False, indent=1) + '\n')
    print(f'名單 {len(items)} 條：TypeScript {sum(x["lang"] == "ts" for x in items)}、Rust {sum(x["lang"] == "rs" for x in items)}；展開出來的 {sum(x["param"] for x in items)}')
    print('基線', dict(Counter((x['id'][:2], x['state']) for x in base)))
    (lib.HERE / 'unmatched.txt').write_text('\n'.join(orphans) + '\n')
    print(f'對不到的 {len(orphans)}：')
    print('\n'.join(orphans))


if __name__ == '__main__':
    main()
