"""檢查內核語意文件的「已合併」「設計」標記有沒有指向程式符號，而且還成立。

標記的下一行（表格列是同一行）寫 HTML 註解，路徑從 repo 根起算：

    <!-- 錨點 已合併 <路徑>#<符號> -->       符號要有定義
    <!-- 錨點 設計 還在 <路徑>#<符號> -->    舊做法的符號要有定義；它不見了，標記多半該改
    <!-- 錨點 設計 還沒有 <路徑>#<符號> -->  符號不能有定義；它出現了，標記多半該改
    <!-- 錨點 設計 無符號 <理由> -->         沒有符號可查

- 定義只認宣告的寫法：Rust 的 fn、struct、enum、trait、const、type、mod，TS 的 function、class、interface、type、const。
  註解與字串裡的不算。`Limits.tree` 是 `Limits` 本體最外層的成員 `tree`；方法寫方法名，不寫型別。
- 三種帶路徑的錨點，檔案都要存在：`還沒有` 的路徑打錯了，會永遠是綠的。
- 逐行近似，不是剖析器；符號存在也不等於描述正確。

離線、只用 stdlib，由 `test_check_doc_anchors.py` 對真的文件跑。
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DOC = 'docs/internals/kernel-semantics.md'
MERGED, DESIGN = '已合併', '設計'
MARKERS = {
    MERGED: re.compile(r'（(?:[^（）]*；[^（）；，]*)?已合併[；，）]'),
    DESIGN: re.compile(r'\*\*設計（|還沒做'),
}
COMMENT = re.compile(r'<!--.*?-->')
ANCHOR = re.compile(r'<!--\s*錨點(.*?)-->')
TARGET = re.compile(r'([^\s#]+)#([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)')

RUST_NOISE = re.compile(
    r'//[^\n]*'
    r'|\b(?:b|c)?r(?P<hashes>#*)".*?"(?P=hashes)'
    r'|"(?:\\.|[^"\\])*"'
    r"|'(?:\\.|[^'\\\n])'",
    re.S,
)
# 前面是值的 `/` 是除號，其他的是正規表示式。
TS_REGEX = r'(?<![\w)\]}/<])(?<![\w)\]}] )/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\[\n])+/'
TS_NOISE = re.compile(
    r'//[^\n]*|/\*.*?\*/'
    r"|'(?:\\.|[^'\\\n])*'"
    r'|"(?:\\.|[^"\\\n])*"'
    r'|' + TS_REGEX,
    re.S,
)
RUST_KEYWORDS = r'(?:(?:fn|struct|enum|trait|mod)\s+{0}\b|const\s+{0}\s*:|type\s+{0}\s*[=<:;])'
TS_KEYWORDS = (
    r'(?:function(?:\s+|\s*\*\s*){0}\b|(?:class|interface)\s+{0}\b|const\s+{0}\s*[:=]|(?<!import )type\s+{0}\s*[=<])'
)
MEMBER = r'(?:^|[;,{{}}\n])\s*(?:#\[[^\]]*\]\s*)*(?:(?:pub(?:\([^)]*\))?|readonly|static|async|private|public|protected|fn|const|type)\s+)*{0}\s*(?:[?!]?\s*[:(<=,;{{}}]|$)'


def _blank(text: str) -> str:
    return ''.join(c if c == '\n' else ' ' for c in text)


def _strip_rust(source: str) -> str:
    """註解與字串換成空白；區塊註解可以巢狀，所以不用一條正規表示式。"""
    out: list[str] = []
    i = 0
    while i < len(source):
        if source.startswith('/*', i):
            depth, end = 1, i + 2
            while end < len(source) and depth:
                pair = source[end:end + 2]
                depth += (pair == '/*') - (pair == '*/')
                end += 2 if pair in ('/*', '*/') else 1
        elif (match := RUST_NOISE.match(source, i)) is not None:
            end = match.end()
        else:
            out.append(source[i])
            i += 1
            continue
        out.append(_blank(source[i:end]))
        i = end
    return ''.join(out)


def _strip_ts(source: str) -> str:
    """註解、字串與正規表示式換成空白；樣板字串的 `${…}` 裡是程式碼，留著。"""
    out: list[str] = []
    # 每一層 `${` 裡還沒收掉的大括號數。
    holes: list[int] = []
    in_template = False
    i = 0
    while i < len(source):
        c = source[i]
        if in_template:
            if c == '\\':
                out.append(_blank(source[i:i + 2]))
                i += 2
                continue
            if source.startswith('${', i):
                holes.append(0)
                in_template = False
                out.append('  ')
                i += 2
                continue
            in_template = c != '`'
            out.append(_blank(c))
            i += 1
            continue
        if (match := TS_NOISE.match(source, i)) is not None:
            out.append(_blank(match.group()))
            i = match.end()
            continue
        if c == '`':
            in_template = True
            c = ' '
        elif c == '{' and holes:
            holes[-1] += 1
        elif c == '}' and holes:
            if holes[-1] == 0:
                holes.pop()
                in_template = True
                c = ' '
            else:
                holes[-1] -= 1
        out.append(c)
        i += 1
    return ''.join(out)


def _body(code: str, start: int) -> str:
    """從 `start` 起第一對大括號最外層的內容；更裡面的（泛型參數也算）換成空白。先碰到 `;` 就是沒有本體。"""
    opened = re.compile(r'[{;]').search(code, start)
    if opened is None or opened.group() == ';':
        return ''
    out: list[str] = []
    nested: list[str] = []
    before = ''
    for c in code[opened.end():]:
        if c in ')]}':
            while nested and nested[-1] == '<':
                nested.pop()
            if not nested:
                break
            nested.pop()
        elif c == '>' and before not in '=-' and nested and nested[-1] == '<':
            nested.pop()
        out.append(c if not nested or c == '\n' else ' ')
        # 緊接在名字後面的 `<` 才是泛型，前面有空白的是比較。
        if c in '([{' or c == '<' and (before.isalnum() or before in '_:'):
            nested.append(c)
        before = c
    return ''.join(out)


def defines(path: str, source: str, symbol: str) -> bool:
    """`source` 裡有沒有 `symbol` 的定義；`path` 只用來認語言。"""
    if path.endswith('.rs'):
        code, keywords = _strip_rust(source), RUST_KEYWORDS
    else:
        code, keywords = _strip_ts(source), TS_KEYWORDS
    owner, _, member = symbol.partition('.')
    found = list(re.finditer(r'\b' + keywords.format(re.escape(owner)), code))
    if not member:
        return bool(found)
    pattern = re.compile(MEMBER.format(re.escape(member)))
    return any(pattern.search(_body(code, match.end() - 1)) for match in found)


def _anchor_error(root: Path, text: str) -> str | None:
    """一個錨點（「錨點」之後的部分）哪裡不成立；成立回 None。"""
    if not text[:1].isspace():
        return '「錨點」後面要空一格'
    kind, _, rest = text.strip().partition(' ')
    rest = rest.strip()
    if kind == DESIGN:
        state, _, rest = rest.partition(' ')
        rest = rest.strip()
        if state == '無符號':
            return None if rest else '「無符號」要寫理由'
        if state not in ('還在', '還沒有'):
            return '「設計」後面要接 還在、還沒有 或 無符號'
    elif kind == MERGED:
        state = MERGED
    else:
        return '種類要是 已合併 或 設計'
    match = TARGET.fullmatch(rest)
    if match is None:
        return '要寫成 <路徑>#<符號>'
    path, symbol = match.groups()
    if not path.endswith(('.rs', '.ts', '.tsx')):
        return f'{path} 不是 Rust 或 TypeScript，查不了符號'
    file = root / path
    if not file.is_file():
        return f'{path} 不存在'
    exists = defines(path, file.read_text(encoding='utf-8'), symbol)
    if state == '還沒有':
        return f'{path} 已經有 {symbol} 的定義，這一段可能做好了，核對後改標記' if exists else None
    if exists:
        return None
    if state == '還在':
        return f'{path} 沒有 {symbol} 的定義了，舊做法可能拿掉了，核對後改標記'
    return f'{path} 沒有 {symbol} 的定義'


def markers(line: str) -> set[str]:
    bare = COMMENT.sub('', line)
    return {kind for kind, pattern in MARKERS.items() if pattern.search(bare)}


def marked_lines(source: str) -> dict[str, list[int]]:
    """兩種標記各在哪幾行。"""
    lines = source.splitlines()
    return {kind: [n for n, line in enumerate(lines, 1) if kind in markers(line)] for kind in MARKERS}


def violations(source: str, root: Path) -> list[str]:
    errors: list[str] = []
    lines = source.splitlines()
    i = 0
    while i < len(lines):
        number, line = i + 1, lines[i]
        i += 1
        anchors = [(number, text) for text in ANCHOR.findall(line)]
        if not line.lstrip().startswith('|'):
            while i < len(lines) and COMMENT.sub('', lines[i]).strip() == '' and ANCHOR.search(lines[i]):
                anchors += [(i + 1, text) for text in ANCHOR.findall(lines[i])]
                i += 1
        expected = markers(line)
        kinds = {text.strip().partition(' ')[0] for _, text in anchors}
        for kind in MARKERS:
            if kind in expected and kind not in kinds:
                errors.append(f'第 {number} 行有「{kind}」的標記，沒有「{kind}」的錨點')
            if kind in kinds and kind not in expected:
                errors.append(f'第 {number} 行沒有「{kind}」的標記，卻有「{kind}」的錨點')
        for where, text in anchors:
            error = _anchor_error(root, text)
            if error is not None:
                errors.append(f'第 {where} 行的錨點「{text.strip()}」：{error}')
    return errors


def main() -> int:
    source = (ROOT / DOC).read_text(encoding='utf-8')
    errors = violations(source, ROOT)
    for error in errors:
        print(f'::error::{DOC}：{error}')
    if errors:
        return 1
    found = marked_lines(source)
    print(f'{DOC} 的錨點通過：已合併 {len(found[MERGED])} 行、設計 {len(found[DESIGN])} 行。')
    return 0


if __name__ == '__main__':
    sys.exit(main())
