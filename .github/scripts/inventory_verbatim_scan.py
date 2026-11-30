"""逐字照抄的掃描（#3025）：兩種證據，都只讀本機。

    python3.12 .github/scripts/inventory_verbatim_scan.py refs <cordis clone> <rutis clone> [--window N]
    python3.12 .github/scripts/inventory_verbatim_scan.py declared [--source=<標籤>=<regex>]...

`refs`：把 repo 裡的程式碼（vendor 以外）跟 Cordis、rutis 兩份本機 clone 的原始碼比，連續 N 行（預設 3）正規化後
完全相同就列出。正規化：空白收成一個、只留英數至少 8 個字的行、略過註解行。印 JSON。
`declared`：內建的來源是 @langchain/*、deepagents、cordis、rutis；其他來源用 `--source=<標籤>=<regex>` 加。找自己寫明「逐字／照搬／照抄／抄自」又點名外部來源的行（不限註解行）。印 JSON。

兩種都只是候選：相同的幾行是不是實質段落、有沒有授權問題，由人判，這裡不下結論。
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SELF = '.github/scripts/inventory_verbatim_scan.py'
CODE_EXT = ('.ts', '.tsx', '.rs', '.mjs', '.js')
DECLARED_EXT = CODE_EXT + ('.py', '.sh')
VERBATIM = re.compile(r'逐字|照搬|照抄|抄自|搬自|抄而不是|verbatim|copied from|ported from')
NOISE = re.compile(r'原樣(交|轉|拋|傳|留|送|往)')
SOURCES = (
    ('@langchain/openai', re.compile(r'@langchain/openai')),
    ('@langchain/core', re.compile(r'@langchain/core')),
    ('@langchain/langgraph', re.compile(r'@langchain/langgraph|langgraph')),
    ('deepagents', re.compile(r'deepagents|基座')),
    ('cordis', re.compile(r'cordis(?!(\.serve)?\.yml)', re.I)),
    ('rutis', re.compile(r'rutis', re.I)),
)


def tracked_files(exts: tuple[str, ...]) -> list[str]:
    out = subprocess.check_output(['git', 'ls-files'], cwd=ROOT, text=True).split('\n')
    return [f for f in out if f.endswith(exts) and not f.startswith('harness/vendor/')]


def read_lines(path: Path) -> list[str]:
    try:
        return path.read_text(encoding='utf-8').split('\n')
    except (OSError, UnicodeDecodeError):
        return []


def significant(lines: list[str]) -> list[tuple[int, str]]:
    out = []
    for number, line in enumerate(lines, 1):
        text = re.sub(r'\s+', ' ', line.strip())
        if len(re.sub(r'[^A-Za-z0-9]', '', text)) >= 8 and not text.startswith(('//', '/*', '*', '#')):
            out.append((number, text))
    return out


def scan_refs(clones: dict[str, Path], window: int) -> list[dict]:
    index: dict[tuple[str, ...], tuple[str, str, int]] = {}
    for name, root in clones.items():
        for dirpath, dirnames, filenames in os.walk(root):
            dirnames[:] = [d for d in dirnames if d not in ('node_modules', '.git', 'target')]
            for filename in filenames:
                if not filename.endswith(CODE_EXT):
                    continue
                path = Path(dirpath) / filename
                seq = significant(read_lines(path))
                for i in range(len(seq) - window + 1):
                    key = tuple(t for _, t in seq[i:i + window])
                    index.setdefault(key, (name, str(path.relative_to(root)), seq[i][0]))
    hits = []
    for rel in tracked_files(CODE_EXT):
        seq = significant(read_lines(ROOT / rel))
        current: dict | None = None
        for i in range(len(seq) - window + 1):
            key = tuple(t for _, t in seq[i:i + window])
            if key not in index:
                continue
            start, end = seq[i][0], seq[i + window - 1][0]
            if current and start <= current['lines'][1]:
                current['lines'][1] = end
            else:
                current = {'file': rel, 'lines': [start, end], 'ref': dict(zip(('source', 'file', 'line'), index[key]))}
                hits.append(current)
    return hits


def scan_declared(extra: tuple[tuple[str, re.Pattern[str]], ...] = ()) -> list[dict]:
    out = []
    for rel in tracked_files(DECLARED_EXT):
        if rel == SELF:
            continue
        for number, line in enumerate(read_lines(ROOT / rel), 1):
            if not VERBATIM.search(line) or NOISE.search(line):
                continue
            labels = [name for name, pattern in SOURCES + extra if pattern.search(line)]
            if labels:
                out.append({'file': rel, 'line': number, 'sources': labels, 'text': line.strip()[:160]})
    return out


def main(argv: list[str]) -> int:
    if argv[:1] == ['refs'] and len(argv) in (3, 5):
        window = int(argv[4]) if len(argv) == 5 and argv[3] == '--window' else 3
        print(json.dumps(scan_refs({'cordis': Path(argv[1]), 'rutis': Path(argv[2])}, window), ensure_ascii=False, indent=1))
        return 0
    if argv[:1] == ['declared'] and all(a.startswith('--source=') and '=' in a[9:] for a in argv[1:]):
        extra = tuple((a[9:].split('=', 1)[0], re.compile(a[9:].split('=', 1)[1], re.I)) for a in argv[1:])
        print(json.dumps(scan_declared(extra), ensure_ascii=False, indent=1))
        return 0
    print(__doc__)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
