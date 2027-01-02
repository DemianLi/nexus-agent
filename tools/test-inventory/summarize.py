#!/usr/bin/env python3
"""把結果檔彙整成 results/batch1.md（名單與缺口）與 results/batch1-red-first.tsv（每條第一次紅在哪）。

只讀 results/。順序是試跑、抽樣、選處（*-hunt），同一個 id 只取第一次；*-confirm 只拿來核對重跑。
"""
from __future__ import annotations

import glob
import json
import re
from collections import Counter
from pathlib import Path

HERE = Path(__file__).parent
R = HERE / 'results'
LANGS = {'ts': 'TypeScript', 'rs': 'Rust'}
# 一處紅超過全部測試的四分之一，算「整批亂掉」。
MASS = 0.25
NOTES = {
    'session-log-durability.test.ts': '守的程式沒改到（cli.ts／assembly-root.ts／thread-pump.ts 不在範圍）',
    'session-log-paths.test.ts': '守的程式沒改到（cli.ts／assembly-root.ts／thread-pump.ts 不在範圍）',
    'session-log-closers-vectors.test.ts': '讀的是已提交的展開表與事件目錄，這兩樣不在改壞範圍',
}


def rows_of(paths):
    return [json.loads(x) for p in paths for x in Path(p).read_text().splitlines()]


def cell(s: str) -> str:
    return re.sub(r'\s+', ' ', s).replace('|', '\\|')


def main() -> None:
    md, tsv = [], ['語言\t測試\t改壞\t位置\t改法\t紅的訊息\t整批亂掉']
    for lang, label in LANGS.items():
        order = sorted(glob.glob(f'{R}/{lang}-trial*.jsonl')) + sorted(glob.glob(f'{R}/{lang}-sample*.jsonl')) + [f'{R}/{lang}-hunt.jsonl']
        rows: dict = {}
        for r in rows_of(order):
            rows.setdefault(r['id'], r)
        data = json.loads((R / f'reach-{lang}.json').read_text())
        tests, fn_of = data['tests'], data['mutant_fn']
        mass = {i for i, r in rows.items() if len(r['red']) > MASS * len(tests)}
        red_by: dict = {}
        for i, r in rows.items():
            for t in r['red']:
                red_by.setdefault(t, []).append(i)
        for t in tests:
            if t in red_by:
                i = red_by[t][0]
                r = rows[i]
                flag = '只靠整批亂掉' if all(x in mass for x in red_by[t]) else ('第一次是整批亂掉' if i in mass else '')
                tsv.append('\t'.join([label, t, i, f'{r["path"]}:{r["line"]}', r['how'], re.sub(r'\s+', ' ', r['red'][t]), flag]))
        unred = [t for t in tests if t not in red_by]
        only_mass = [t for t in tests if t in red_by and all(x in mass for x in red_by[t])]
        module = [i for i, f in fn_of.items() if not f]
        confirm = {r['id']: r for r in rows_of(glob.glob(f'{R}/{lang}-confirm.jsonl'))}
        first = {red_by[t][0] for t in tests if t in red_by}
        again = [t for t in tests if t in red_by and red_by[t][0] in confirm and t not in confirm[red_by[t][0]]['red']]

        md += [f'## {label}', '', f'- 測試 {len(tests)} 條：紅過 {len(tests) - len(unred)}，沒紅過 {len(unred)}。',
               f'- 改壞清單 {len(fn_of)} 處，跑過 {len(rows)} 處（含試跑與抽樣）：'
               + '、'.join(f'{k} {v}' for k, v in sorted(Counter(r['status'] for r in rows.values()).items())) + '。',
               f'- 第一次紅的那 {len(first)} 處重跑一次：跑了 {len(first & set(confirm))} 處，沒有重現的測試 {len(again)} 條。', '']
        md += [f'  - 沒重現：{t}（{red_by[t][0]}）' for t in again]
        md += ['### 可能無效', '', f'「跑得到」＝它呼叫到的函式裡的改壞，加上函式外的 {len(module)} 處（算每一條都跑得到）。'
               '「沒結果可看」是跑了但載不起來、編不過、逾時或 unhandled，對這條測試什麼都沒證明。', '',
               '| 測試 | 跑得到 | 改了 | 其中綠 | 沒結果可看 | 還沒改 | 註記 |', '| --- | --: | --: | --: | --: | --: | --- |']
        for t in unred:
            fns = set(data['reach'][t])
            ids = [i for i, f in fn_of.items() if not f or f in fns]
            done = [i for i in ids if i in rows]
            green = sum(rows[i]['status'] in ('green', 'red') for i in done)
            note = NOTES.get(t.split(' › ')[0], '')
            md.append(f'| {cell(t)} | {len(ids)} | {len(done)} | {green} | {len(done) - green} | {len(ids) - len(done)} | {note} |')
        md += ['', f'### 只靠「整批亂掉」紅過（第二段抽驗優先看）', '',
               f'一處紅超過 {int(MASS * len(tests))} 條算整批亂掉，這種有 {len(mass)} 處。這樣的測試 {len(only_mass)} 條。', '']
        md += [f'- {cell(t)}（{", ".join(red_by[t])}）' for t in only_mass]
        gaps = sorted(i for i, r in rows.items() if r['status'] == 'green')
        md += ['', '### 缺口（不完整）', '',
               f'跑過而第 1 批沒有任何測試紅的改壞，{len(gaps)} 處。只有碰到的這些，沒跑的不在內；裡面可能有行為沒變的等價改壞，沒逐一看。', '',
               '<details><summary>清單</summary>', '', '| 改壞 | 位置 | 改法 |', '| --- | --- | --- |']
        md += [f'| {i} | {rows[i]["path"].split("/src/")[1]}:{rows[i]["line"]} | {cell(rows[i]["how"])} |' for i in gaps]
        md += ['', '</details>', '']
    (R / 'batch1.md').write_text('\n'.join(md))
    (R / 'batch1-red-first.tsv').write_text('\n'.join(tsv) + '\n')


if __name__ == '__main__':
    main()
