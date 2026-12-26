"""檢查 `docs/release-notes/` 的發版說明（#4516）。規則與範本見 docs/release.md〈發版說明〉。

用法：

- `check_release_notes.py v<版號>`：發版用。那一版的檔要在、格式要對，上一個 tag 取版本順序上比它小的最大 `v*` tag，
  一個都沒有就失敗。
- `check_release_notes.py`：檢查目錄裡現有的每一份。checkout 沒帶 tags 時（CI 的淺 clone），上一個 tag 改取
  檔裡「完整清單」連結寫的那一個，只驗它比這一版小；發版那一步有 tags，以 tags 為準。

規則：

- 目錄裡只放 `v<semver>.md`；整份 40 行以內；
- `##` 標題只有 `SECTIONS` 那四個、照順序、各至多一次、段落不留空，「完整清單」一定要有；第一個標題之前沒有內容；
- 行只收這幾種，其餘一律擋：四個 `## ` 標題、空行、頂格的文字行、頂格「- 」開頭的清單項（一層），以及「完整清單」的
  `<網址>` 行。文字行與清單項的內容以文字、數字、`（「『《`、反引號或 `[` 開頭，不是有序清單；
- 「這版改了什麼」每個非空行是一條清單項，最多 10 條；
- 「完整清單」只放 `compare/v<上一個 tag>...v<版號>` 這一個連結；
- 上一個 tag 有升級指南目錄就要有「升級前必讀」，有寫這一段就要在段內、行內 code 之外連到那個目錄與〈升級與回滾〉；
- 行內 code 在同一行成對，不收跳脫反引號、HTML、參照式連結定義；
- 連結一律是 `https://` 完整網址，指到本 repo 檔案的（`blob`、`tree`、`raw`、`blame` 等）固定在這一版的 tag。

只用標準函式庫。
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
NOTES_ROOT = 'docs/release-notes'
GUIDE_ROOT = 'docs/upgrade-guide'
REPO_URL = 'https://github.com/DemianLi/nexus-agent'
UPGRADE, CHANGES, KNOWN, FULL = '升級前必讀', '這版改了什麼', '已知問題', '完整清單'
SECTIONS = [UPGRADE, CHANGES, KNOWN, FULL]
MAX_LINES = 40
MAX_CHANGES = 10
SEMVER = r'(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?'
VERSION = re.compile(rf'v{SEMVER}')

HEADINGS = [f'## {name}' for name in SECTIONS]
# 文字行與清單項內容的開頭。`>`、`#`、`-`、`*`、`|`、`~`、`<` 與空白不在內，引言、標題、巢狀清單、表格、縮排程式碼都起不了頭。
TEXT_START = re.compile(r'(?!\d+[.)](?:\s|$))(?:[^\W_]|[（「『《`\[])')
AUTOLINK_LINE = re.compile(r'<https://[^<>\s]+>')
CODE_RUN = re.compile(r'`+')
HTML = re.compile(r'<(?!https://)[A-Za-z!/?]')
LINK_TARGET = re.compile(r'\]\(\s*<?([^)\s>]*)')
REPO_REF = re.compile(
    r'(?:github\.com(?::\d+)?/DemianLi/nexus-agent/(?:blob|tree|raw|blame|edit|commits)'
    r'|raw\.githubusercontent\.com/DemianLi/nexus-agent)/([^/\s)>#?"]*)',
    re.IGNORECASE,
)


def version_key(version: str) -> tuple:
    """semver 的先後：預發版排在同號正式版之前，識別字裡數字比大小、而且小於文字。"""
    core, _, pre = version.removeprefix('v').partition('-')
    identifiers = tuple((0, int(part), '') if part.isdigit() else (1, 0, part) for part in pre.split('.'))
    return (tuple(int(part) for part in core.split('.')), 0 if pre else 1, identifiers)


def previous_tag(version: str, tags: set[str]) -> str | None:
    older = [t for t in tags if VERSION.fullmatch(t) and version_key(t) < version_key(version)]
    return max(older, key=version_key, default=None)


def compare_url(prev: str, version: str) -> str:
    return f'{REPO_URL}/compare/{prev}...{version}'


def linked_previous(text: str, version: str) -> str | None:
    """沒有 tags 可查時，取「完整清單」連結寫的上一版。"""
    match = re.search(rf'{re.escape(REPO_URL)}/compare/(v{SEMVER})\.\.\.{re.escape(version)}(?![0-9A-Za-z.-])', text)
    if match and version_key(match.group(1)) < version_key(version):
        return match.group(1)
    return None


def strip_code(line: str) -> tuple[str, bool]:
    # 回傳 (行內 code 換成空白後的行, 有沒有不成對的反引號)。成對照 CommonMark：下一個一樣長的反引號串。
    runs = list(CODE_RUN.finditer(line))
    prose, end, unpaired, at = '', 0, False, 0
    while at < len(runs):
        opener = runs[at]
        closer = next((i for i in range(at + 1, len(runs)) if len(runs[i].group()) == len(opener.group())), None)
        if closer is None:
            unpaired, at = True, at + 1
            continue
        prose += line[end:opener.start()] + ' '
        end, at = runs[closer].end(), closer + 1
    return prose + line[end:], unpaired


def inline_violations(line: str, prose: str, unpaired: bool, version: str) -> list[str]:
    violations: list[str] = []
    if unpaired:
        violations.append('行內 code 的反引號要在同一行成對')
    if '\\`' in line:
        violations.append('不收跳脫反引號')
    if HTML.search(prose):
        violations.append('不收 HTML')
    if ']:' in prose:
        violations.append('不收參照式連結定義，網址直接寫在連結裡')
    for target in LINK_TARGET.findall(prose):
        if not target.startswith('https://'):
            violations.append(f'連結要用 https:// 開頭的完整網址：{target!r}')
    for ref in REPO_REF.findall(prose):
        if ref != version:
            violations.append(f'指到本 repo 檔案的連結要固定在 {version}，不是 {ref}')
    return violations


def split_sections(lines: list[str], version: str) -> tuple[list[tuple[str, list[tuple[str, str]]]], list[str]]:
    # 回傳 (各段的名稱與非空行, 違規)。每一行是 (原文, 拿掉行內 code 的文字)。
    sections: list[tuple[str, list[tuple[str, str]]]] = []
    violations: list[str] = []
    for number, line in enumerate(lines, 1):
        text = line.rstrip()
        if text in HEADINGS:
            sections.append((text.removeprefix('## '), []))
            continue
        if not text:
            continue
        if not sections:
            violations.append(f'第 {number} 行：第一個「##」標題之前不放內容')
            continue
        name, body = sections[-1]
        prose, unpaired = strip_code(text)
        body.append((text, prose))
        autolink = name == FULL and AUTOLINK_LINE.fullmatch(text)
        if not (TEXT_START.match(text.removeprefix('- ')) or autolink):
            violations.append(
                f'第 {number} 行：標題只能是「{"」「".join(HEADINGS)}」，其餘只收空行、頂格的文字行與「- 」清單項；'
                f'這行是 {text!r}'
            )
        violations.extend(f'第 {number} 行：{v}' for v in inline_violations(text, prose, unpaired, version))
    return sections, violations


def note_violations(text: str, version: str, prev: str, has_guide: bool) -> list[str]:
    lines = text.splitlines()
    sections, violations = split_sections(lines, version)
    if len(lines) > MAX_LINES:
        violations.append(f'整份要在 {MAX_LINES} 行以內，實際 {len(lines)} 行')

    names = [name for name, _ in sections]
    if names != [s for s in SECTIONS if s in names]:
        violations.append(f'「##」標題各至多一次，順序是 {"、".join(SECTIONS)}；實際是 {"、".join(names)}')
    for name, body in sections:
        if not body:
            violations.append(f'「{name}」沒有內容，整段省略')
    bodies = dict(sections)

    changes = bodies.get(CHANGES, [])
    if any(not line.startswith('- ') for line, _ in changes):
        violations.append(f'「{CHANGES}」每一行是一條「- 」清單項，不分行、不巢狀')
    if len(changes) > MAX_CHANGES:
        violations.append(f'「{CHANGES}」最多 {MAX_CHANGES} 條，實際 {len(changes)} 條')

    url = compare_url(prev, version)
    if FULL not in bodies:
        violations.append(f'缺「## {FULL}」')
    else:
        full = [line for line, _ in bodies[FULL]]
        forms = rf'(?:\[[^\]]+\]\({re.escape(url)}\)|<{re.escape(url)}>|{re.escape(url)})'
        if len(full) != 1 or not re.fullmatch(forms, full[0]):
            violations.append(f'「{FULL}」只放一個連結：{url}')

    if UPGRADE in bodies:
        targets = {t for _, prose in bodies[UPGRADE] for t in LINK_TARGET.findall(prose)}
        guide = f'{REPO_URL}/tree/{version}/{GUIDE_ROOT}/{prev}'
        rollback = f'{REPO_URL}/blob/{version}/docs/operations.md#升級與回滾'
        if not has_guide:
            violations.append(f'寫了「{UPGRADE}」，但沒有 {GUIDE_ROOT}/{prev}/：不相容變更要先寫升級指南')
        if not targets & {guide, f'{guide}/'}:
            violations.append(f'「{UPGRADE}」要連到升級指南：{guide}/')
        if rollback not in targets:
            violations.append(f'「{UPGRADE}」要連到〈升級與回滾〉：{rollback}')
    if UPGRADE not in bodies and has_guide:
        violations.append(f'有 {GUIDE_ROOT}/{prev}/，要寫「## {UPGRADE}」')
    return violations


def file_violations(root: Path, version: str, tags: set[str], require_tags: bool) -> list[str]:
    path = f'{NOTES_ROOT}/{version}.md'
    if not (root / path).is_file():
        return [f'沒有 {path}：版號 PR 要一起寫這一版的說明']
    text = (root / path).read_text(encoding='utf-8')
    if tags or require_tags:
        prev = previous_tag(version, tags)
        missing = f'找不到比 {version} 舊的 v* tag；checkout 要帶 tags'
    else:
        prev = linked_previous(text, version)
        missing = f'「{FULL}」要有 {REPO_URL}/compare/v<上一個 tag>...{version}'
    if prev is None:
        return [f'{path}：{missing}']
    has_guide = (root / GUIDE_ROOT / prev).is_dir()
    return [f'{path}：{v}' for v in note_violations(text, version, prev, has_guide)]


def collect_violations(root: Path, tags: set[str], version: str | None = None) -> list[str]:
    """給 version 就只驗那一版（而且一定要在、要有 tags），不給就驗目錄裡的每一份。"""
    if version is not None:
        if not VERSION.fullmatch(version):
            return [f'版號格式不對：{version!r}（要是 vX.Y.Z，可帶預發版識別字）']
        return file_violations(root, version, tags, require_tags=True)
    directory = root / NOTES_ROOT
    violations: list[str] = []
    for path in sorted(directory.rglob('*')):
        if path.is_dir():
            continue
        name = path.relative_to(directory).as_posix()
        if not (name.endswith('.md') and VERSION.fullmatch(name.removesuffix('.md'))):
            violations.append(f'{NOTES_ROOT}/{name}：{NOTES_ROOT} 底下只放 v<semver>.md')
            continue
        violations.extend(file_violations(root, name.removesuffix('.md'), tags, require_tags=False))
    return violations


def release_tags(root: Path) -> set[str]:
    out = subprocess.run(['git', 'tag', '--list', 'v*'], cwd=root, check=True, capture_output=True, text=True).stdout
    return set(out.split())


def main(argv: list[str]) -> int:
    if len(argv) > 1:
        print('用法：check_release_notes.py [v<版號>]')
        return 2
    violations = collect_violations(ROOT, release_tags(ROOT), argv[0] if argv else None)
    for violation in violations:
        print(f'::error::{violation}')
    if violations:
        print('發版說明的格式不對，規則見 docs/release.md〈發版說明〉。')
        return 1
    print('發版說明格式通過。')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
