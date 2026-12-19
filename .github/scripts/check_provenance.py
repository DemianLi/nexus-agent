"""逐字照抄的值表要登記：repo 裡跟 `docs/ownership/provenance.json` 登記過的值表同一組「名字＝值」的，都要登記在那裡。

    python3.12 .github/scripts/check_provenance.py            # 掃 repo，印違規；有違規 exit 1
    python3.12 .github/scripts/check_provenance.py --print     # 印每一處認得出的值表與它的指紋

值表是一對大括號裡全是 `名字: 整數`、`名字 = 整數` 的項目，至少三項；`enum` 的大括號裡可以只寫名字，值從 0 起逐項加一。
指紋是 sha256：每一項的名字轉小寫、拿掉 `_`，寫成 `名字=值`，排序後以換行接起來。改大小寫、改宣告的寫法、換順序，指紋都不變。
`provenance.json` 裡 `kind` 是 `verbatim-value` 的每一筆帶 `fingerprint`；掃到同一個指紋的值表，所在檔要列在那一筆的 `nexus` 裡，
沒列就紅。登記了而那個檔裡找不到同一個指紋，也紅。只比檔，不比行號。不 clone Cordis、rutis：指紋已經 commit 在清單裡。
掃的是 git 追蹤的程式碼檔，測試檔、`harness/vendor/`、`references/` 不掃（它們不進出貨閉包，vendor 本身就是上游）。
"""

from __future__ import annotations

import hashlib
import json
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DATA = ROOT / 'docs/ownership/provenance.json'
CODE_SUFFIXES = ('.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.rs')
SKIPPED_PREFIXES = ('harness/vendor/', 'references/')
TEST_MARKERS = re.compile(r'\.(test|spec)\.[^/]+$|(^|/)(tests?|__tests__)/')
MIN_ITEMS = 3

BLOCK = re.compile(r'\{([^{}]*)\}')
ENUM_OPENER = re.compile(r'\benum\s+[A-Za-z_$][\w$]*\s*$')
EXPLICIT = re.compile(r'''^['"]?([A-Za-z_$][\w$]*)['"]?\s*[:=]\s*(-?\d+)$''')
IMPLICIT = re.compile(r'^([A-Za-z_]\w*)$')
COMMENTS = re.compile(r'/\*.*?\*/|//[^\n]*', re.S)
ATTRIBUTES = re.compile(r'#\[[^\]]*\]')


@dataclass(frozen=True)
class Table:
    path: str
    line: int
    pairs: tuple[tuple[str, int], ...]

    @property
    def fingerprint(self) -> str:
        return fingerprint(self.pairs)


def fingerprint(pairs: tuple[tuple[str, int], ...] | list[tuple[str, int]]) -> str:
    items = sorted(f'{name.lower().replace("_", "")}={value}' for name, value in pairs)
    return hashlib.sha256('\n'.join(items).encode('utf-8')).hexdigest()


def table_pairs(body: str, is_enum: bool) -> tuple[tuple[str, int], ...] | None:
    items = [item.strip() for item in ATTRIBUTES.sub(' ', COMMENTS.sub(' ', body)).split(',')]
    pairs: list[tuple[str, int]] = []
    following = 0
    for item in items:
        if not item:
            continue
        explicit = EXPLICIT.match(item)
        if explicit:
            following = int(explicit.group(2))
            pairs.append((explicit.group(1), following))
            following += 1
        elif is_enum and IMPLICIT.match(item):
            pairs.append((item, following))
            following += 1
        else:
            return None
    return tuple(pairs) if len(pairs) >= MIN_ITEMS else None


def tables_in(path: str, text: str) -> list[Table]:
    found: list[Table] = []
    for block in BLOCK.finditer(text):
        opener = COMMENTS.sub(' ', text[max(0, block.start() - 200) : block.start()]).rstrip()
        pairs = table_pairs(block.group(1), bool(ENUM_OPENER.search(opener)))
        if pairs is not None:
            found.append(Table(path, text.count('\n', 0, block.start()) + 1, pairs))
    return found


def scanned(path: str) -> bool:
    return path.endswith(CODE_SUFFIXES) and not path.startswith(SKIPPED_PREFIXES) and not TEST_MARKERS.search(path)


def repo_tables(root: Path = ROOT) -> list[Table]:
    listed = subprocess.run(['git', 'ls-files', '-z'], cwd=root, capture_output=True, check=True).stdout
    found: list[Table] = []
    for path in sorted(p for p in listed.decode('utf-8').split('\0') if p and scanned(p)):
        file = root / path
        if file.is_file():
            found.extend(tables_in(path, file.read_text(encoding='utf-8', errors='replace')))
    return found


def check(data: dict, tables: list[Table]) -> list[str]:
    errors: list[str] = []
    registered: dict[str, list[dict]] = {}
    for entry in data.get('entries', []):
        if entry.get('kind') != 'verbatim-value':
            continue
        value = entry.get('fingerprint')
        if not isinstance(value, str) or not re.fullmatch(r'[0-9a-f]{64}', value):
            errors.append(f'provenance.json 的「{entry.get("what")}」沒有 fingerprint（64 位小寫十六進位）')
            continue
        registered.setdefault(value, []).append(entry)
    hits: dict[str, set[str]] = {}
    for table in tables:
        entries = registered.get(table.fingerprint)
        if entries is None:
            continue
        hits.setdefault(table.fingerprint, set()).add(table.path)
        if not any(table.path in {n.get('path') for n in e.get('nexus', [])} for e in entries):
            errors.append(
                f'{table.path}:{table.line}：這個值表跟登記過的「{entries[0].get("what")}」同一組名字與值'
                f'（來源 {entries[0].get("source")}），沒登記在 docs/ownership/provenance.json。'
                '真的是照抄就把這個檔加進那一筆的 nexus；不是照抄就換掉這組值。'
            )
    for value, entries in registered.items():
        for entry in entries:
            for place in entry.get('nexus', []):
                if place.get('path') not in hits.get(value, set()):
                    errors.append(
                        f'provenance.json 登記「{entry.get("what")}」在 {place.get("path")}，那個檔裡找不到同一個指紋的值表：'
                        '值表搬走了就改登記的位置，拿掉了就刪掉這一筆的這個位置。'
                    )
    return errors


def main(argv: list[str]) -> int:
    tables = repo_tables()
    if argv[1:] == ['--print']:
        for table in tables:
            print(f'{table.fingerprint} {table.path}:{table.line} {dict(table.pairs)}')
        return 0
    errors = check(json.loads(DATA.read_text(encoding='utf-8')), tables)
    for error in errors:
        print(error, file=sys.stderr)
    if errors:
        return 1
    print(f'逐字照抄的值表：掃了 {len(tables)} 個值表，都對得上 provenance.json。')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
