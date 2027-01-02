#!/usr/bin/env python3
"""把規格寫的行為跟出處那一行的原文並排印出來，交件前逐條看那一行有沒有真的寫了這件事（#4827）。

`origins.py specs/<批>.toml`：出處讀凍結的 commit；一行註解常常不完整，連後面兩行一起印。
沒有文字的出處（空行、只有括號、註解開頭）標 `!!`，有的話以 1 結束。
"""
from __future__ import annotations

import re
import sys
import tomllib
from pathlib import Path

import check

HAS_TEXT = re.compile(r'[^\W\d_]')


def rows(spec: dict) -> list[tuple[bool, str]]:
    out = []
    for p in spec.get('proof', []):
        origin = p.get('origin', '')
        path, _, line = origin.rpartition(':')
        if not line.isdigit():
            out.append((False, f'{p["id"]}｜{p.get("behavior", "")}\n    {origin}：{p.get("origin_note", "")}'))
            continue
        text = check.frozen(path).splitlines()[int(line) - 1:int(line) + 2]
        empty = not text or not HAS_TEXT.search(text[0])
        body = '\n'.join(f'    {t.strip()}' for t in text)
        out.append((empty, f'{"!! " if empty else ""}{p["id"]}｜{p.get("behavior", "")}\n    {origin}\n{body}'))
    return out


if __name__ == '__main__':
    got = rows(tomllib.loads(Path(sys.argv[1]).read_text(encoding='utf-8')))
    print('\n'.join(t for _, t in got))
    sys.exit(any(empty for empty, _ in got))
