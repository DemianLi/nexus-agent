"""檢查 `docs/release-notes/` 的發版說明（#4516）。規則與範本見 docs/release.md〈發版說明〉。

用法：

- `check_release_notes.py v<版號>`：發版用。那一版的檔要在、格式要對，上一個 tag 取版本順序上比它小的最大 `v*` tag，
  一個都沒有就失敗。
- `check_release_notes.py`：檢查目錄裡現有的每一份。checkout 沒帶 tags 時（CI 的淺 clone），上一個 tag 改取
  檔裡 `Why` 段的比較連結寫的那一個，只驗它比這一版小；發版那一步有 tags，以 tags 為準。

規則：

- 目錄裡只放 `v<semver>.md`；整份 40 行以內；
- `##` 標題只有 `SECTIONS` 那五個、照順序、各至多一次、段落不留空，`REQUIRED` 那三個一定要有；第一個標題之前沒有內容；
- 行只收這幾種，其餘一律擋：五個 `## ` 標題、空行、頂格的文字行、頂格「- 」開頭的清單項（一層）。文字行與清單項的
  內容以文字、數字、`（「『《`、反引號或 `[` 開頭，不是有序清單；
- 行內只准三種東西接成整行：一對單反引號的 code；`[有字](https://…)`（文字不含反引號與方括號，網址不含空白、反引號、
  `<>`、圓括號與反斜線，沒有標題）；一般文字（不含反引號、`<>`、方括號、反斜線、`://`、`www.`、圖片的 `![`）；
- `What changed` 每個非空行是一條清單項，最多 10 條；
- `Why` 要有一個行內連結，網址整條是 `compare/v<上一個 tag>...v<版號>`；有 `Blast Radius` 段時，`Why` 去掉行內 code
  與連結網址後要出現 `Blast Radius`；
- 上一個 tag 有升級指南目錄就要有 `Blast Radius`，有寫這一段就要在段內連到那個目錄與〈升級與回滾〉；
- 寫了 `Blast Radius` 卻沒有那個目錄：還沒發出的版本擋；已經發出的不擋，它的指南目錄會在日後換成新版的。
  「已經發出」看這一版的 tag 在不在。沒有 tags 時看 `docs/upgrade-guide/` 有沒有版號不小於這一版的目錄：
  目錄名是已發出的 tag（`check_upgrade_guides.py` 擋），有那樣的目錄就代表這一版發出過；沒有就當還沒發出；
- 指到本 repo 檔案的連結（`blob`、`tree`、`raw`、`blame` 等）固定在這一版的 tag。

用字規則，套用在 `##` 標題以外的每一行。先拿掉行內 code、連結網址、「」連同裡面的字、句尾的編號再判：

- 一行最多 `MAX_SENTENCES` 句，一句最多 `MAX_SENTENCE_CHARS` 個字元，句子以「。」分；
- 文字行不接在另一個非空、不是標題的行後面（一條不折成兩行）；
- 不用分號；冒號（全形、半形）只能在行尾；
- 不用 `BANNED` 裡的內部詞，`COMMON` 裡的常見中文剛好含到的不算；
- 英文詞要在 `ENGLISH` 裡，版號（`v0.6.5`）不用登記。

通過只代表格式與用字，不代表內容正確或好讀。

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
SECTIONS = ['Why', 'What changed', 'Scope', 'Blast Radius', 'Verification']
WHY, CHANGES, SCOPE, BLAST, VERIFICATION = SECTIONS
REQUIRED = [WHY, CHANGES, VERIFICATION]
MAX_LINES = 40
MAX_CHANGES = 10
SEMVER = r'(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?'
VERSION = re.compile(rf'v{SEMVER}')

MAX_SENTENCES = 3
MAX_SENTENCE_CHARS = 50
# 內部詞與該改寫成什麼。
BANNED = {
    '起動': '啟動',
    '出廠': '預設',
    '出貨': '預設',
    '收掉': '關閉',
    '黏著': '固定連到同一台',
    '續傳': '重新連上後接著收',
    '接回': '重新連上',
    '現起': '當場啟動',
    '起得': '啟動得',
    '名額': '能同時開幾條',
    '落地': '寫進檔案',
    '對話行程': '每條對話自己的行程',
    '監督行程': '主程式',
    '組合行程': '服務程式',
    '組合模式': '啟動方式',
}
# 說明裡准用的英文詞。要用新的，在版號 PR 裡加進來。
ENGLISH = frozenset({'Blast', 'Docker', 'GiB', 'Linux', 'MCP', 'Radius', 'cgroup', 'server', 'systemd', 'v1'})
# 剛好含到內部詞的常見中文。
COMMON = re.compile('直接回|繼續傳|持續傳|一起動|一起得')
QUOTED = re.compile(r'「[^「」]*」')
ISSUES = re.compile(r'\s*[（(]\s*#\d+(?:\s*[,，、]\s*#\d+)*\s*[)）](?=\s*(?:。|$))')
WORD = re.compile(r'[A-Za-z][A-Za-z0-9]*(?:[._/+-][A-Za-z0-9]+)*')
# 直接寫的網址。格式規則本來就擋，用字規則也不判；只吃 ASCII，後面接的中文照判。
BARE_URL = re.compile(r'https?://[!-~]+')

HEADINGS = [f'## {name}' for name in SECTIONS]
# 文字行與清單項內容的開頭。`>`、`#`、`-`、`*`、`|`、`~`、`<` 與空白不在內，引言、標題、巢狀清單、表格、縮排程式碼都起不了頭。
TEXT_START = re.compile(r'(?!\d+[.)](?:\s|$))(?:[^\W_]|[（「『《`\[])')
TEXT_CHAR = r'(?:(?!://|[Ww]{3}\.|!\[)[^`<>\[\]\\])'
# 前面不接反引號：連著的反引號串一律不收，跟 CommonMark 的配對就不會錯開。
CODE = r'(?<!`)`[^`]+`'
LINK = rf'\[(?!\s*\]){TEXT_CHAR}+\]\((?P<url>https://[^\s`<>()\\]+)\)'
TOKEN = re.compile(rf'{CODE}|{LINK}|{TEXT_CHAR}')
LINE = re.compile(rf'(?:{TOKEN.pattern})*')
# 訊息裡指名不收的是什麼：比對停下來的那個字，三種多字的寫法整個列出。
OFFENDING = re.compile(r'!\[|://|[Ww]{3}\.|.')
REPO_REF = re.compile(
    r'(?:github\.com(?::\d+)?/DemianLi/nexus-agent/(?:blob|tree|raw|blame|edit|commits)'
    r'|raw\.githubusercontent\.com/DemianLi/nexus-agent)/([^/?#]*)',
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


def is_released(root: Path, version: str, tags: set[str]) -> bool:
    """有 tags 看這一版的 tag；沒有就看有沒有版號不小於它的指南目錄。"""
    if tags:
        return version in tags
    directory = root / GUIDE_ROOT
    return directory.is_dir() and any(
        p.is_dir() and VERSION.fullmatch(p.name) is not None and version_key(p.name) >= version_key(version)
        for p in directory.iterdir()
    )


def compare_url(prev: str, version: str) -> str:
    return f'{REPO_URL}/compare/{prev}...{version}'


def linked_previous(text: str, version: str) -> str | None:
    """沒有 tags 可查時，取 `Why` 段比較連結寫的上一版。"""
    sections, _ = split_sections(text.splitlines(), version)
    for line in dict(sections).get(WHY, []):
        for url in links(line):
            match = re.fullmatch(rf'{re.escape(REPO_URL)}/compare/(v{SEMVER})\.\.\.{re.escape(version)}', url)
            if match and version_key(match.group(1)) < version_key(version):
                return match.group(1)
    return None


def links(line: str) -> list[str]:
    return [m.group('url') for m in TOKEN.finditer(line) if m.group('url')]


def inline_violations(line: str, version: str) -> list[str]:
    violations: list[str] = []
    stop = LINE.match(line).end()
    if stop < len(line):
        violations.append(
            f'行內不收 {OFFENDING.match(line, stop).group()!r}（從 {line[stop:stop + 30]!r} 起）；只准一般文字、'
            '一對單反引號的 code、[有字](https://…)，一般文字不含 ` < > [ ] \\、直接寫的網址與圖片'
        )
    for url in links(line):
        for ref in REPO_REF.findall(url):
            if ref != version:
                violations.append(f'指到本 repo 檔案的連結要固定在 {version}，不是 {ref}')
    return violations


def shown(line: str) -> str:
    """清單與標題記號、行內 code、連結網址拿掉之後的字。"""

    def visible(match: re.Match[str]) -> str:
        if match.group('url'):
            return match.group()[1 : match.group().index('](')]
        return '' if len(match.group()) > 1 else match.group()

    content = line.rstrip().removeprefix('## ').removeprefix('- ')
    return BARE_URL.sub('', TOKEN.sub(visible, content))


def prose(line: str) -> str:
    """用字規則看的內容：`shown` 再拿掉「」與句尾編號。"""
    return ISSUES.sub('', QUOTED.sub('', shown(line))).strip()


def prose_violations(line: str) -> list[str]:
    text = prose(line)
    sentences = [s.strip() for s in text.split('。') if s.strip()]
    violations: list[str] = []
    if len(sentences) > MAX_SENTENCES:
        violations.append(f'違反「一條最多三句」：這行有 {len(sentences)} 句，拆成多條或刪掉次要的')
    for sentence in sentences:
        if len(sentence) > MAX_SENTENCE_CHARS:
            violations.append(
                f'違反「一句最多 {MAX_SENTENCE_CHARS} 字」：{len(sentence)} 字的 {sentence!r}，拆成幾句短的'
            )
    if '；' in text or ';' in text:
        violations.append('違反「一句一件事」：有分號，改成「。」分開的兩句')
    if '：' in text[:-1] or ':' in text[:-1]:
        violations.append('違反「一句一件事」：「：」只能在行尾，改成兩句')
    # 換成別的字而不是刪掉，前後的字才不會湊成內部詞。
    uncommon = COMMON.sub('\0', text)
    for word, better in BANNED.items():
        if word in uncommon:
            violations.append(f'違反「不用內部詞」：{word!r} 改寫成「{better}」')
    for word in dict.fromkeys(WORD.findall(text)):
        if word not in ENGLISH and not VERSION.fullmatch(word):
            violations.append(
                f'違反「英文詞要登記」：{word!r} 改用中文，非用不可就加進 check_release_notes.py 的 ENGLISH'
            )
    return violations


def wording_violations(lines: list[str]) -> list[str]:
    violations: list[str] = []
    previous = ''
    for number, line in enumerate(lines, 1):
        text = line.rstrip()
        above, previous = previous, text
        if text in HEADINGS:
            continue
        if text and not text.startswith('- ') and above and above not in HEADINGS:
            violations.append(f'第 {number} 行：違反「一條最多三句」：這行接在上一行後面，併成一行或中間空一行')
        violations.extend(f'第 {number} 行：{v}' for v in prose_violations(line))
    return violations


def split_sections(lines: list[str], version: str) -> tuple[list[tuple[str, list[str]]], list[str]]:
    # 回傳 (各段的名稱與非空行, 違規)。
    sections: list[tuple[str, list[str]]] = []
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
        sections[-1][1].append(text)
        content = text.removeprefix('- ')
        if not TEXT_START.match(content):
            violations.append(
                f'第 {number} 行：標題只能是「{"」「".join(HEADINGS)}」，其餘只收空行、頂格的文字行與「- 」清單項，'
                f'開頭要是文字、數字、（「『《、反引號或 [，不是有序清單；這行是 {text!r}'
            )
        violations.extend(f'第 {number} 行：{v}' for v in inline_violations(content, version))
    return sections, violations


def note_violations(text: str, version: str, prev: str, has_guide: bool, released: bool) -> list[str]:
    lines = text.splitlines()
    sections, violations = split_sections(lines, version)
    violations.extend(wording_violations(lines))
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
    if any(not line.startswith('- ') for line in changes):
        violations.append(f'「{CHANGES}」每一行是一條「- 」清單項，不分行、不巢狀')
    if len(changes) > MAX_CHANGES:
        violations.append(f'「{CHANGES}」最多 {MAX_CHANGES} 條，實際 {len(changes)} 條')

    violations.extend(f'缺「## {name}」' for name in REQUIRED if name not in bodies)
    if WHY in bodies:
        url = compare_url(prev, version)
        if url not in {target for line in bodies[WHY] for target in links(line)}:
            violations.append(f'「{WHY}」要有連到完整清單的行內連結，網址整條是 {url}')
        if BLAST in bodies and not any(BLAST in shown(line) for line in bodies[WHY]):
            violations.append(f'有「## {BLAST}」，「{WHY}」要提到 {BLAST}，提醒先看那一段')

    if BLAST in bodies:
        targets = {url for line in bodies[BLAST] for url in links(line)}
        guide = f'{REPO_URL}/tree/{version}/{GUIDE_ROOT}/{prev}'
        rollback = f'{REPO_URL}/blob/{version}/docs/operations.md#升級與回滾'
        if not has_guide and not released:
            violations.append(f'寫了「{BLAST}」，但沒有 {GUIDE_ROOT}/{prev}/：不相容變更要先寫升級指南')
        if not targets & {guide, f'{guide}/'}:
            violations.append(f'「{BLAST}」要連到升級指南：{guide}/')
        if rollback not in targets:
            violations.append(f'「{BLAST}」要連到〈升級與回滾〉：{rollback}')
    if BLAST not in bodies and has_guide:
        violations.append(f'有 {GUIDE_ROOT}/{prev}/，要寫「## {BLAST}」')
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
        missing = f'「{WHY}」要有行內連結 [有字]({REPO_URL}/compare/v<上一個 tag>...{version})'
    if prev is None:
        return [f'{path}：{missing}']
    has_guide = (root / GUIDE_ROOT / prev).is_dir()
    released = is_released(root, version, tags)
    return [f'{path}：{v}' for v in note_violations(text, version, prev, has_guide, released)]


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
        print('發版說明的格式或用字不對，規則見 docs/release.md〈發版說明〉。')
        return 1
    print('發版說明的格式與用字通過。這只代表格式與用字，不代表內容正確或好讀。')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
