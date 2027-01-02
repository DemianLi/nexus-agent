"""`run.py --reach` 的選處規則（開跑前定好，#4827）。

1. 紅過的測試 = `--prior` 與 `--results` 裡任何一處讓它紅過（只有 `status: red` 的列有紅）。
2. 候選 = 還沒跑過、且所在函式被某條還沒紅過的測試跑到的改壞。
3. 每次挑分數最高的：Σ（跑得到它、還沒紅過的測試 t）1 / |t 跑得到的函式數|，再除以 1 + 這個函式已跑過幾處。
   前一項讓專屬那條測試的函式先改，後一項讓嘗試散到不同函式。同分照 `--seed` 洗出的順序。
4. 函式裡的改壞都用完了，才跑函式外（模組頂層）的，照洗出的順序；它們算每一條都跑得到。
5. 沒有任何函式記錄的測試（子行程沒帶到環境變數之類）視為每個函式都跑得到。
"""
from __future__ import annotations

import json
import random
from collections import Counter
from pathlib import Path


def load_rows(paths):
    return [json.loads(x) for p in paths if Path(p).exists() for x in Path(p).read_text().splitlines()]


class Picker:
    def __init__(self, todo, reach_path, prior, results, seed):
        data = json.loads(Path(reach_path).read_text())
        self.fn = data['mutant_fn']
        every = {f for f in self.fn.values() if f}
        self.reach = {t: set(r) or every for t, r in data['reach'].items()}
        rows = load_rows([*prior, *results])
        done = {r['id'] for r in rows}
        self.red = {t for r in rows for t in r['red']}
        self.tried = Counter(self.fn.get(r['id']) for r in rows)
        pool = sorted(todo, key=lambda x: x['id'])
        random.Random(seed).shuffle(pool)
        self.pool = [x for x in pool if x['id'] not in done]

    def next(self):
        unred = [t for t in self.reach if t not in self.red]
        if not unred:
            return None
        weight: Counter = Counter()
        for t in unred:
            for f in self.reach[t]:
                weight[f] += 1 / len(self.reach[t])
        best, score = None, 0.0
        for x in self.pool:
            f = self.fn[x['id']]
            if f and (s := weight[f] / (1 + self.tried[f])) > score:
                best, score = x, s
        if best is None:
            best = next((x for x in self.pool if not self.fn[x['id']]), None)
        if best is not None:
            self.pool.remove(best)
            self.tried[self.fn[best['id']]] += 1
        return best

    def saw(self, red):
        self.red.update(red)
