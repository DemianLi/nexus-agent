"""讀 `docs/layout.json`：`check_docs_layout.py` 與 `check_md_links.py` 共用的位置清單。

樣式對的是相對於根目錄的完整路徑：`*` 不跨 `/`，`**/` 是零層以上的目錄，結尾的 `**` 收底下全部。一個檔對到多項時取清單裡的第一項。
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from pathlib import Path

LAYOUT = 'docs/layout.json'
FIXTURE_KIND = '夾具'
DOC_KINDS = ('地圖', '操作步驟', '查閱', '內部說明', '開發規則', '決策', '設計', '紀錄')
KINDS = (*DOC_KINDS, '程式會讀的文字', '設定檔', FIXTURE_KIND, '授權', '第三方')
# 這幾類的 Markdown 是原樣搬來的或刻意造的，連結不查。
UNCHECKED_LINK_KINDS = (FIXTURE_KIND, '授權', '第三方')


class LayoutError(Exception):
    pass


@dataclass(frozen=True)
class Place:
    pattern: str
    kind: str
    regex: re.Pattern[str]


@dataclass(frozen=True)
class Layout:
    places: tuple[Place, ...]
    known: dict[str, list[str]]

    def place_of(self, path: str) -> Place | None:
        return next((place for place in self.places if place.regex.fullmatch(path)), None)

    def kind_of(self, path: str) -> str | None:
        place = self.place_of(path)
        return place.kind if place else None


def translate(pattern: str) -> re.Pattern[str]:
    parts = re.split(r'(\*\*/|\*\*|\*)', pattern)
    wildcards = {'**/': '(?:[^/]+/)*', '**': '.*', '*': '[^/]*'}
    return re.compile(''.join(wildcards.get(part, re.escape(part)) for part in parts))


def catches_everything(pattern: str, kind: str) -> bool:
    """最後一段全是萬用字元（夾具資料夾除外），或整條沒有固定目錄而最後一段只限副檔名。"""
    *folders, name = pattern.split('/')
    literal_folder = any('*' not in folder for folder in folders)
    if re.fullmatch(r'(\*+(\.\*+)*)?', name):
        return not (kind == FIXTURE_KIND and literal_folder)
    return not literal_folder and re.fullmatch(r'\*+\.[^.*]+', name) is not None


def parse_known(data: object, label: str) -> dict[str, list[str]]:
    known = data.get('known') if isinstance(data, dict) else None
    if not isinstance(known, dict) or not all(
        isinstance(paths, list) and all(isinstance(p, str) for p in paths) for paths in known.values()
    ):
        raise LayoutError(f'{label} 的 `known` 要是「規則 → 路徑清單」。')
    return known


def load_json(text: str, label: str) -> object:
    try:
        return json.loads(text)
    except json.JSONDecodeError as e:
        raise LayoutError(f'{label} 不是合法的 JSON：{e}') from e


def parse(text: str, label: str) -> Layout:
    data = load_json(text, label)
    known = parse_known(data, label)
    places = data.get('places')
    if not isinstance(places, list):
        raise LayoutError(f'{label} 的 `places` 要是清單。')
    parsed = []
    for row in places:
        if not isinstance(row, dict) or set(row) != {'pattern', 'kind', 'holds'} or not all(
            isinstance(v, str) and v.strip() for v in row.values()
        ):
            raise LayoutError(f'{label} 的 `places` 每一項要有非空的 pattern、kind、holds：{row!r}')
        if row['kind'] not in KINDS:
            raise LayoutError(f'{label} 的 {row["pattern"]} 種類 {row["kind"]} 不認得，要是：{"、".join(KINDS)}。')
        if catches_everything(row['pattern'], row['kind']):
            raise LayoutError(f'{label} 的 {row["pattern"]} 什麼都收，要寫出固定的目錄或檔名。')
        parsed.append(Place(row['pattern'], row['kind'], translate(row['pattern'])))
    return Layout(tuple(parsed), known)


def load(root: Path) -> Layout:
    try:
        text = (root / LAYOUT).read_text(encoding='utf-8')
    except OSError as e:
        raise LayoutError(f'讀不到 {LAYOUT}：{e}') from e
    return parse(text, LAYOUT)
