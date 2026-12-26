"""照 `docs/layout.json` 檢查每個進版控的檔放的位置、文件走不走得到、文件的格式。只看位置與格式，不判內容對不對。

`known` 列現在已經違反的：一項只免掉它那一條規則，沒違反了要拿掉，`--base` 給分歧點時每條規則只准少。

寫成 stdlib 的 Python，跑在 `ci.yml` 的 `plan` job，沒有 Markdown 解析器，逐行近似（讀行的方式同 `check_md_links.py`）：
縮排 4 格的程式碼區塊不當成區塊，裡面的卡號與編號照算。
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
from pathlib import Path
from urllib.parse import unquote

sys.path.insert(0, str(Path(__file__).resolve().parent))
import docs_layout  # noqa: E402
from check_md_links import ATX_HEADING, INLINE_CODE, _prose_lines, link_targets  # noqa: E402
from docs_layout import DOC_KINDS, LAYOUT, Layout, LayoutError  # noqa: E402
from project_paths import tracked  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
RULES = {
    'place': '每個檔都有位置',
    'reachable': '每份文件都走得到',
    'top_level': '最上層只有地圖',
    'history': '不寫經過',
    'mixed': '種類不混',
}
CODE_SUFFIXES = ('.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.rs', '.py', '.sh', '.css', '.html', '.vue')
TOP_LEVEL = ('docs/README.md', LAYOUT)
# 整理後才會有檔的位置，清單裡可以先列著。
PLANNED = (
    'docs/README.md',
    'docs/operations/**/*.md',
    'docs/reference/**/*.md',
    'docs/internals/**/*.md',
    'docs/development/**/*.md',
)
PROCEDURE, LOOKUP = '操作步驟', '查閱'
KNOWN_ISSUES = '已知問題'
ISSUE_URL = re.compile(r'https?://[^\s)>\]]+/(?:issues|pull)/\d+')
# 連結目標與裸網址整段拿掉，錨點裡的 `#1` 才不會算成卡號。
DESTINATION = re.compile(r'\]\([^)]*\)|^\s*\[[^\]]+\]:\s*\S+|https?://\S+')
# 6 位以上的是色碼，不是卡號。
CARD = re.compile(r'(?<!&)#\d{1,5}(?![A-Za-z0-9_])')
STEP = re.compile(r'^\s*\d{1,3}[.)]\s+\S')
Violations = dict[str, dict[str, str]]


def is_document(layout: Layout, path: str) -> bool:
    return path.endswith('.md') and layout.kind_of(path) in DOC_KINDS


def reachable(root: Path, layout: Layout, files: set[str]) -> set[str]:
    folders: dict[str, list[str]] = {}
    for path in files:
        parts = path.split('/')
        for i in range(1, len(parts)):
            folders.setdefault('/'.join(parts[:i]), []).append(path)
    seen: set[str] = set()
    todo = ['README.md'] if 'README.md' in files else []
    while todo:
        page = todo.pop()
        if page in seen:
            continue
        seen.add(page)
        if not page.endswith('.md'):
            continue
        for _, url in link_targets((root / page).read_text(encoding='utf-8')):
            raw = re.sub(r'[#?].*$', '', url)
            if not raw or url.startswith('/') or re.match(r'^[A-Za-z][A-Za-z0-9+.-]*:', url):
                continue
            target = os.path.normpath(os.path.join(os.path.dirname(page), unquote(raw))).replace(os.sep, '/')
            if target in files:
                todo.append(target)
            elif f'{target}/README.md' in files:
                todo.append(f'{target}/README.md')
            else:
                todo.extend(p for p in folders.get(target, []) if layout.kind_of(p) == '紀錄')
    return seen


def history_line(source: str) -> int | None:
    """第一個寫了卡號或 issue、PR 網址的行號；程式碼（區塊與行內）與〈已知問題〉那一節不算。"""
    skipping = 0
    for number, _, quoted in _prose_lines(source):
        heading = ATX_HEADING.match(quoted)
        if heading:
            level = len(quoted.lstrip()) - len(quoted.lstrip().lstrip('#'))
            if skipping and level <= skipping:
                skipping = 0
            if not skipping and (heading.group(1) or '').strip() == KNOWN_ISSUES:
                skipping = level
        text = INLINE_CODE.sub('', quoted)
        if not skipping and (ISSUE_URL.search(text) or CARD.search(DESTINATION.sub('', text))):
            return number
    return None


def step_line(source: str) -> int | None:
    return next((number for number, _, quoted in _prose_lines(source) if STEP.match(quoted)), None)


def measure(root: Path, layout: Layout, files: list[str]) -> Violations:
    found: Violations = {rule: {} for rule in RULES}
    walked = reachable(root, layout, set(files))
    for path in files:
        code = path.endswith(CODE_SUFFIXES)
        if code and path.startswith('docs/'):
            found['place'][path] = '`docs/` 底下不放程式檔，搬到程式旁邊。'
        elif not code and layout.place_of(path) is None:
            found['place'][path] = f'沒有對到任何位置。搬到 {LAYOUT} 的 `places` 列的位置，或在那裡加一項。'
        parent, _, _ = path.rpartition('/')
        if parent == 'docs' and path not in TOP_LEVEL:
            found['top_level'][path] = '`docs/` 最上層只放 README.md 與 layout.json，搬進子資料夾。'
        if not is_document(layout, path):
            continue
        if path not in walked:
            found['reachable'][path] = '從根目錄 README.md 沿著相對連結走不到，在地圖或上一層文件加連結。'
        kind = layout.kind_of(path)
        if kind not in (PROCEDURE, LOOKUP):
            continue
        source = (root / path).read_text(encoding='utf-8')
        card = history_line(source)
        if card is not None:
            found['history'][path] = f'第 {card} 行寫了卡號或 issue、PR 網址。{kind}類只寫現況，拿掉，或移到〈{KNOWN_ISSUES}〉那一節。'
        step = step_line(source)
        if kind == LOOKUP and step is not None:
            found['mixed'][path] = f'第 {step} 行是編號步驟。查閱類不寫步驟，搬到操作步驟類的文件。'
        if kind == PROCEDURE and step is None:
            found['mixed'][path] = '沒有任何編號步驟。操作步驟類要寫成編號步驟，不是步驟的內容搬到別類。'
    return found


def unused_patterns(layout: Layout, files: list[str]) -> list[str]:
    used = {layout.place_of(path) for path in files if not path.endswith(CODE_SUFFIXES)}
    return [p.pattern for p in layout.places if p not in used and p.pattern not in PLANNED]


def compare(found: Violations, known: dict[str, list[str]], base: dict[str, list[str]] | None) -> list[str]:
    errors = [f'{LAYOUT} 的 `known` 有不認得的規則 {rule}。' for rule in sorted(set(known) - set(RULES))]
    for rule, label in RULES.items():
        listed = set(known.get(rule, []))
        errors += [f'{path}：違反「{label}」。{why}' for path, why in sorted(found[rule].items()) if path not in listed]
        errors += [f'{path}：已經沒有違反「{label}」，把它從 {LAYOUT} 的 `known.{rule}` 拿掉。'
                   for path in sorted(listed - set(found[rule]))]
        if base is not None:
            errors += [f'{path}：`known.{rule}` 比分歧點多了這一項。清單只准少，改檔讓它符合「{label}」。'
                       for path in sorted(listed - set(base.get(rule, [])))]
    return errors


def git(root: Path, *args: str) -> str:
    done = subprocess.run(['git', *args], cwd=root, capture_output=True)
    if done.returncode != 0:
        raise LayoutError(f'git {" ".join(args)} 失敗：{done.stderr.decode("utf-8", "replace").strip()}')
    return done.stdout.decode('utf-8')


def known_at(root: Path, rev: str) -> dict[str, list[str]] | None:
    if not rev.strip():
        raise LayoutError('--base 是空字串，沒有可比的版本。')
    if not git(root, 'ls-tree', rev, '--', LAYOUT):
        print(f'{rev} 還沒有 {LAYOUT}，略過「清單只准少」的比對。')
        return None
    return docs_layout.parse(git(root, 'show', f'{rev}:{LAYOUT}'), f'{rev}:{LAYOUT}').known


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='檢查文件位置。')
    parser.add_argument('--root', type=Path, default=ROOT, help='要檢查的 git 工作目錄')
    parser.add_argument('--base', help='`known` 不能比這一版多')
    args = parser.parse_args(argv)
    root = args.root.resolve()
    try:
        layout = docs_layout.load(root)
        base = None if args.base is None else known_at(root, args.base)
    except LayoutError as e:
        print(f'::error::{e}')
        return 1
    files = [p for p in tracked(root) if (root / p).is_file()]
    errors = [f'{LAYOUT}：樣式 {p} 沒有任何檔用到，拿掉。' for p in unused_patterns(layout, files)]
    errors += compare(measure(root, layout, files), layout.known, base)
    for error in errors:
        print(f'::error::{error}')
    if errors:
        return 1
    left = '、'.join(f'{label} {len(layout.known.get(rule, []))} 項' for rule, label in RULES.items())
    print(f'文件位置與格式通過（不代表內容）：{len(files)} 個檔。已知清單：{left}。')
    return 0


if __name__ == '__main__':
    sys.exit(main())
