#!/usr/bin/env python3
"""照規格檔一處一處改壞，跑目標測試所在的檔，把每一次嘗試（綠的也算）接在 `proofs/<批>.jsonl` 後面（#4827）。

`prove.py specs/<批>.toml`。規格檔要先 commit；只改 `--copies` 底下的副本，跑完逐位元組還原。欄位與做法見 README。
"""
from __future__ import annotations

import argparse
import datetime
import json
import queue
import re
import subprocess
import threading
import time
from pathlib import Path

import lib

GENERATE = ['node_modules/.bin/tsx', '--tsconfig', '../../../tsconfig.runtime.json', 'src/gen-known-event-types.ts']


class Tree:
    """一份副本。`control` 記得每個測試檔沒改壞時的結果。"""

    def __init__(self, root: Path, rust: bool, target: Path, timeout: int):
        lib.copy_tree(lib.REPO, root, rust)
        self.root, self.target, self.timeout, self.control = root, target, timeout, {}

    def run(self, lang: str, group: tuple) -> dict:
        """跑一個測試檔。回 `{tests, problems}`；編不過時 tests 是空的、problems 是編譯錯誤。"""
        if lang == 'ts':
            return lib.run_ts(self.root, [group[0]], self.timeout, self.target, group[1], dict(group[2]))
        key, prefix, extra, names, hooks = group
        bins, error = lib.rust_build(self.root, [key], hooks=hooks)
        if error:
            return dict(tests={}, problems=['編不過：' + error], seconds=0)
        self.exe = bins[key]
        return lib.run_rust(self.root, key, *bins[key], self.timeout, *(['--exact', *names] if names else [prefix] if prefix else []), *extra)

    def build_native(self) -> str:
        """TypeScript 的測試配 Rust 的改壞：在副本裡編出改壞的執行檔、改用它。回錯誤訊息。"""
        self.target = self.root / lib.CRATE / 'target'
        for extra in (['--release'], ['--features', 'test-hooks']):
            code, out = lib.sh(['cargo', 'build', '--locked', '--workspace', *extra], self.root / lib.CRATE, 900, lib.base_env())
            if code != 0:
                return lib.errors_of(out, self.root)
        return ''

    def clean_run(self, lang: str, group: tuple) -> dict:
        if group not in self.control:
            self.control[group] = self.run(lang, group)
        return self.control[group]


def family(item: dict, items: dict) -> list[str]:
    """同一個宣告展開出來的全部案例。"""
    return [i for i, x in items.items() if all(x.get(k) == item.get(k) for k in ('file', 'declared', 'start'))]


def group_of(item: dict, names: tuple = ()) -> tuple:
    """目標測試所在的檔。`src/` 裡的單元測試都編在同一支執行檔，只跑同一個模組。names 是 `--narrow` 時只跑的那幾條。名單上的 `run` 是基線沒跑到的那幾條要的環境變數、參數或編法。"""
    special = item.get('run', {})
    if item['lang'] == 'ts':
        return item['file'].removeprefix(lib.APP + '/'), names, tuple(special.get('env', {}).items())
    key, name = item['id'].removeprefix('rs:').split(' > ')
    prefix = name.rsplit('::', 1)[0] + '::' if key.endswith('src/lib.rs') else ''
    ignored = Path(key).stem == 'pair_leaf' or special.get('ignored')
    return key, prefix, ('--ignored',) if ignored else (), names, special.get('hooks', True)


def apply(root: Path, mutation: dict) -> tuple[dict[Path, bytes], list[tuple[str, int, int]]]:
    """套上改壞。回原本的內容，與每處 `(檔, 改完之後的結尾行, 多出來的行數)`，用來把紅的行號換回原本的。"""
    saved, shifts = {}, []
    for e in mutation['edits']:
        path = root / e['path']
        saved.setdefault(path, path.read_bytes())
        text = path.read_text()
        if text.count(e['old']) != 1:
            restore(saved)
            raise SystemExit(f'{mutation["id"]}：{e["path"]} 裡的原文有 {text.count(e["old"])} 處，要剛好一處')
        begin = text[:text.index(e['old'])].count('\n') + 1
        path.write_text(text.replace(e['old'], e['new']))
        shifts.append((e['path'], begin + e['new'].count('\n'), e['new'].count('\n') - e['old'].count('\n')))
    return saved, shifts


def restore(saved: dict[Path, bytes]) -> None:
    for path, data in saved.items():
        path.write_bytes(data)
        assert path.read_bytes() == data, '沒還原'


def unshift(at: str, lang: str, shifts: list) -> str:
    path, _, line = at.rpartition(':')
    n = int(line)
    for p, end, delta in reversed(shifts):
        if p == f'{lib.source_root(lang)}/{path}' and n >= end:
            n -= delta
    return f'{path}:{n}'


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('spec')
    ap.add_argument('--copies', default='/var/tmp/nexus-inventory', help='放副本的目錄；測試用一般使用者跑，要它進得去的地方')
    ap.add_argument('--target', default=str(lib.REPO / lib.CRATE / 'target'), help='TypeScript 的測試用的 Rust 執行檔在哪')
    ap.add_argument('--jobs', type=int, default=2, help='TypeScript 同時幾份；Rust 一律一份（編譯自己會用滿核心）')
    ap.add_argument('--timeout', type=int, default=300)
    ap.add_argument('--ids', help='只跑這幾條證明（逗號分隔）；點名的就算跑過也再跑一次')
    ap.add_argument('--narrow', action='store_true', help='只跑目標測試與同一個宣告展開的案例，不跑整檔；給很慢的檔用')
    ap.add_argument('--recheck', metavar='測試檔', help='移除測試之前、之後用：重跑這份規格裡所有對到這個測試檔的改壞，只印結果不寫紀錄')
    args = ap.parse_args()

    spec_path = Path(args.spec).resolve()
    rel = str(spec_path.relative_to(lib.REPO))
    if lib.git('status', '--porcelain', '--', rel):
        raise SystemExit(f'{rel} 還沒 commit：預期要先寫好才能跑')
    commit = lib.git('log', '-1', '--format=%H', '--', rel).strip()
    spec = lib.load_spec(spec_path.read_text())
    items = {x['id']: x for x in lib.rows(lib.INVENTORY)}
    results = lib.PROOFS / f'{spec_path.stem}.jsonl'
    results.parent.mkdir(exist_ok=True)
    done = {x['entry'] for x in lib.rows(results)}

    jobs: dict[tuple, list] = {}
    for p in spec['proofs']:
        if 'mutation' not in p or args.ids and p['id'] not in args.ids.split(','):
            continue
        item, mutation = items[p['test']], spec['mutations'][p['mutation']]
        if args.recheck:
            if item['file'] != args.recheck:
                continue
        elif not args.ids and lib.fingerprint(p, mutation) in done:
            continue
        names = tuple(sorted({re.sub(r' #\d+$', '', i.split(' > ', 1)[1]) for i in family(item, items)})) if args.narrow else ()
        jobs.setdefault((item['lang'], p['mutation'], group_of(item, names)), []).append((p, item, mutation))
    # 同一個測試檔排在一起，沒改壞的那一次只跑一遍。
    queues = {'ts': queue.Queue(), 'rs': queue.Queue()}
    for (lang, _, group), todo in sorted(jobs.items(), key=lambda j: (j[0][2], j[0][1])):
        queues[lang].put((group, todo))
    lock, began, failures = threading.Lock(), time.time(), []

    def record(row: dict) -> None:
        with lock:
            if not args.recheck:
                row = {'run': f'{spec_path.stem}-{len(lib.rows(results)) + 1:04d}'} | row
                with open(results, 'a') as f:
                    f.write(json.dumps(row, ensure_ascii=False) + '\n')
            print(row.get('run', ''), row['proof'], row['state'], row.get('at', ''), (row.get('message') or '').split('\n')[0][:120], f'{row["seconds"]} 秒', flush=True)

    def work(lang: str, name: str) -> None:
        tree = None
        while True:
            try:
                group, todo = queues[lang].get_nowait()
            except queue.Empty:
                return
            tree = tree or Tree(Path(args.copies, name).resolve(), lang == 'rs', Path(args.target), args.timeout)
            mutation = todo[0][2]
            control = tree.clean_run(lang, group)
            started, clock = datetime.datetime.now(datetime.UTC).isoformat(timespec='seconds'), time.time()
            probes = {i: {'clean': probe(tree, p)} for i, (p, _, _) in enumerate(todo) if 'probe' in p}
            saved, shifts = apply(tree.root, mutation)
            target = tree.target
            try:
                if mutation.get('regenerate'):
                    for path in lib_generated(tree.root):
                        saved.setdefault(path, path.read_bytes())
                    code, out = lib.sh(GENERATE, tree.root / lib.APP, 120, lib.base_env())
                    assert code == 0, out[-1500:]
                if lang == 'ts' and any(e['path'].startswith(lib.CRATE) for e in mutation['edits']):
                    error = tree.build_native()
                    res = dict(tests={}, problems=['編不過：' + error]) if error else tree.run(lang, group)
                else:
                    res = tree.run(lang, group)
                found = []
                for i, (p, item, _) in enumerate(todo):
                    found.append(judge(tree, lang, p, item, control, res, shifts, items))
                    if i in probes:
                        probes[i]['mutated'] = probe(tree, p)
                        found[-1]['probe'] = probes[i]
            finally:
                restore(saved)
                tree.target = target
            seconds = round((time.time() - clock) / len(todo), 1)
            for p, item, _ in todo:
                row = found.pop(0)
                record(dict(proof=p['id'], test=p['test'], mutation=p['mutation'], entry=lib.fingerprint(p, mutation), spec_commit=commit, started=started, **row, **({'narrow': True} if args.narrow else {}), seconds=seconds))
                if row['state'] != 'failed' and (not p.get('verdict') or p.get('scope') == 'common'):
                    failures.append(p['id'])

    names = [('ts', f'ts{n}') for n in range(args.jobs)] + [('rs', 'rs0')]
    errors = []

    def guarded(*a) -> None:
        try:
            work(*a)
        except BaseException as e:  # 執行緒裡的錯要讓整支以非零結束
            errors.append(f'{type(e).__name__}：{e}')

    threads = [threading.Thread(target=guarded, args=a) for a in names]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    print(f'花 {round(time.time() - began)} 秒；沒紅的：{failures or "沒有"}')
    if errors:
        raise SystemExit('\n'.join(errors))


def lib_generated(root: Path) -> list[Path]:
    return [root / 'harness/packages/nexus-core/src/known-event-types.ts',
            *(root / lib.CRATE / f'session-log-{x}.json' for x in ('spec', 'closers-vectors', 'closers-table'))]


def probe(tree: Tree, p: dict) -> str:
    code, out = lib.user_sh(['bash', '-c', p['probe']], tree.root, 120, lib.base_env(**lib.ts_env(tree.target)))
    return lib.clean(f'exit {code}\n{out}', tree.root, 3000)


def judge(tree: Tree, lang: str, p: dict, item: dict, control: dict, res: dict, shifts: list, items: dict) -> dict:
    row: dict = {'control': control['tests'].get(p['test'], {}).get('state', 'missing')}
    got = res['tests'].get(p['test'])
    if got is None:
        return row | {'state': 'no-result', 'message': ' ⏎ '.join(res['problems'])[:600]}
    row['state'] = got['state']
    if got['errors']:
        stacks = [unshift(s, lang, shifts) for s in got['errors'][0]['stacks']]
        if lang == 'rs' and not lib.own_line(item, stacks):
            # panic 在輔助函式裡：單獨再跑這一條，從回溯找它是從測試的哪一行走進去的。
            key, _, extra, *_ = group_of(item)
            again = lib.run_rust(tree.root, key, *tree.exe, tree.timeout, item['id'].split(' > ')[1], '--exact', *extra, backtrace=True)
            errors = again['tests'].get(p['test'], {}).get('errors') or [{'stacks': []}]
            deep = [unshift(s, lang, shifts) for s in errors[0]['stacks']]
            row['again'] = bool(deep)
            stacks = stacks[:1] + [s for s in deep if s not in stacks[:1]]
        row |= {'at': lib.own_line(item, stacks), 'top': stacks[0] if stacks else '', 'stacks': stacks[:12], 'message': got['errors'][0]['message'],
                'errors': len(got['errors'])}
    kin = family(item, items)
    red = {i for i, x in res['tests'].items() if x['state'] == 'failed'}
    cases = [i for i in kin if i in red]
    return row | {'family': {'red': len(cases), 'total': len(kin), 'cases': cases}, 'red_in_file': len(red)}


if __name__ == '__main__':
    main()
