#!/usr/bin/env python3
"""第二段抽驗的 10 條（#4827）。規則與種子在跑之前就固定，只讀 results/batch1-red-first.tsv。

種子 4827；每一層先照測試名排序再抽：
- TypeScript「只靠整批亂掉」5 條：closers-vectors 抽 3、vectors 抽 2（只有這兩檔有這種測試）。
- Rust「只靠整批亂掉」2 條。
- 其餘紅過的 3 條，TypeScript 與 Rust 合在一起抽。
"""
from __future__ import annotations

import csv
import random
from pathlib import Path

SEED = 4827
MASS = '只靠整批亂掉'


def main() -> None:
    with open(Path(__file__).parent / 'results/batch1-red-first.tsv') as f:
        rows = list(csv.DictReader(f, delimiter='\t', quoting=csv.QUOTE_NONE))
    rng = random.Random(SEED)

    def draw(n: int, keep) -> list[dict]:
        return rng.sample(sorted((r for r in rows if keep(r)), key=lambda r: (r['語言'], r['測試'])), n)

    picked = [
        *draw(3, lambda r: r['整批亂掉'] == MASS and r['測試'].startswith('session-log-closers-vectors.test.ts')),
        *draw(2, lambda r: r['整批亂掉'] == MASS and r['測試'].startswith('session-log-vectors.test.ts')),
        *draw(2, lambda r: r['整批亂掉'] == MASS and r['語言'] == 'Rust'),
        *draw(3, lambda r: r['整批亂掉'] != MASS),
    ]
    for n, r in enumerate(picked, 1):
        print('\t'.join([str(n), r['語言'], r['測試'], r['改壞'], r['位置'], r['改法'], r['紅的訊息'], r['整批亂掉']]))


if __name__ == '__main__':
    main()
