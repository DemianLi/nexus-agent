"""檢查內核語意文件的「已合併」「設計」標記有沒有指向程式符號，而且還成立。

標記的下一行（表格列是同一行）寫 HTML 註解，路徑從 repo 根起算：

    <!-- 錨點 已合併 <路徑>#<符號> -->       符號要有定義
    <!-- 錨點 設計 還在 <路徑>#<符號> -->    舊做法的符號要有定義；它不見了，標記多半該改
    <!-- 錨點 設計 還沒有 <路徑>#<符號> -->  符號不能有定義；它出現了，標記多半該改
    <!-- 錨點 設計 無符號 <理由> -->         沒有符號可查

- 定義只認宣告的寫法：Rust 的 fn、struct、enum、trait、const、type、mod，TS 的 function、class、interface、type、const。
  註解與字串裡的不算。`Limits.tree` 是 `Limits` 本體最外層的成員 `tree`；方法寫方法名，不寫型別。
- 三種帶路徑的錨點，檔案都要存在：`還沒有` 的路徑打錯了，會永遠是綠的。
- 近似，不是剖析器：空白照 rustfmt 與 prettier 排出來的樣子認；符號存在也不等於描述正確。

離線、只用 stdlib，由 `test_check_doc_anchors.py` 對真的文件跑。
"""

from __future__ import annotations

import functools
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
ANCHOR = re.compile(r'<!--\s*(錨點.*?)\s*-->')
TARGET = re.compile(r'([^#]+)#(\w+(?:\.\w+)?)')

# 有 `\\.` 的地方，旁邊的字元類都排除 `\`：兩邊都收的話，配不到收尾時回溯是指數成長。
RUST_NOISE = re.compile(
    r'//[^\n]*'
    r'|r(?P<hashes>#*)".*?"(?P=hashes)'
    r'|"(?:\\.|[^"\\])*"'
    r"|'\\?.'",
    re.S,
)
BLOCK_COMMENT_EDGE = re.compile(r'/\*|\*/')
# 緊接在值後面（中間至多一個空白）的 `/` 是除號，其他的是正規表示式的開頭。
TS_REGEX = r'(?<![\w)\]])(?<![\w)\]] )/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n])+/'
TS_NOISE = re.compile(
    r'//[^\n]*|/\*.*?\*/'
    r"|'(?:\\.|[^'\\\n])*'"
    r'|"(?:\\.|[^"\\\n])*"'
    r'|' + TS_REGEX,
    re.S,
)
# 樣板字串的一段文字，到收尾的反引號或下一個 `${` 為止。
TEMPLATE_TEXT = re.compile(r'(?:\\.|(?!\$\{)[^`\\])*(`|\$\{)', re.S)
# 空白照 rustfmt 與 prettier 排出來的樣子認。
RUST_DEFINITION = r'(?:fn|struct|enum|trait|mod) {0}\b|const {0}:|type {0}[ <:;]'
TS_DEFINITION = r'(?:function\*?|class|interface) {0}\b|const {0}(?::| =)|(?<!import )type {0}(?:<| =)'
MEMBER = (
    r'(?:^|[;,}}\n]) *(?:#\[[^\]]*\] )*'
    r'(?:(?:pub(?:\([^)]*\))?|readonly|static|async|private|public|protected|fn|const|type) )*'
    r'{0}(?:[?!]?[:(<]|[,;\n]| [={{]| ?$)'
)


def _strip_rust(source: str) -> str:
    """拿掉註解與字串；區塊註解可以巢狀，所以不用一條正規表示式。"""
    out: list[str] = []
    i = 0
    while i < len(source):
        end = i + 1
        if source.startswith('/*', i):
            depth = 0
            for edge in BLOCK_COMMENT_EDGE.finditer(source, i):
                depth += 1 if edge.group() == '/*' else -1
                end = edge.end()
                if depth == 0:
                    break
        elif (match := RUST_NOISE.match(source, i)) is not None:
            end = match.end()
        else:
            out.append(source[i])
        i = end
    return ''.join(out)


def _strip_ts(source: str) -> str:
    """拿掉註解、字串與正規表示式；樣板字串的 `${…}` 裡是程式碼，留著。"""
    out: list[str] = []
    # 每一層 `${` 裡還沒收掉的大括號數。
    holes: list[int] = []
    i = 0
    while i < len(source):
        c = source[i]
        if c == '`' or c == '}' and holes and holes[-1] == 0:
            if c == '}':
                holes.pop()
            text = TEMPLATE_TEXT.match(source, i + 1)
            assert text is not None, '樣板字串沒有收尾'
            if text.group(1) == '${':
                holes.append(0)
            i = text.end()
        elif (match := TS_NOISE.match(source, i)) is not None:
            i = match.end()
        else:
            out.append(c)
            i += 1
            if holes:
                holes[-1] += (c == '{') - (c == '}')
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
        out.append(' ' if nested else c)
        # 緊接在名字後面的 `<` 才是泛型，前面有空白的是比較。
        if c in '([{' or c == '<' and (before.isalnum() or before in '_:'):
            nested.append(c)
        before = c
    return ''.join(out)


@functools.lru_cache(maxsize=None)
def _strip(rust: bool, source: str) -> str:
    return _strip_rust(source) if rust else _strip_ts(source)


def definitions(path: str, source: str, name: str) -> tuple[str, list[re.Match[str]]]:
    """去掉註解與字串的 `source`，與裡面 `name` 的每一處定義；`path` 只用來認語言。"""
    rust = path.endswith('.rs')
    code = _strip(rust, source)
    return code, list(re.finditer((RUST_DEFINITION if rust else TS_DEFINITION).format(name), code))


def defines(path: str, source: str, symbol: str) -> bool:
    """`source` 裡有沒有 `symbol` 的定義；`path` 只用來認語言。"""
    owner, _, member = symbol.partition('.')
    code, found = definitions(path, source, owner)
    if not member:
        return bool(found)
    pattern = re.compile(MEMBER.format(member))
    return any(pattern.search(_body(code, match.end() - 1)) for match in found)


def _anchor_error(root: Path, text: str) -> str | None:
    """一個錨點（從「錨點」起）哪裡不成立；成立回 None。"""
    word, _, text = text.partition(' ')
    if word != '錨點':
        return '「錨點」後面要空一格'
    state, _, rest = text.partition(' ')
    if state == DESIGN:
        state, _, rest = rest.partition(' ')
        if state == '無符號':
            return None if rest else '「無符號」要寫理由'
        if state not in ('還在', '還沒有'):
            return '「設計」後面要接 還在、還沒有 或 無符號'
    elif state != MERGED:
        return '種類要是 已合併 或 設計'
    match = TARGET.fullmatch(rest)
    if match is None:
        return '要寫成 <路徑>#<符號>'
    path, symbol = match.groups()
    if not path.endswith(('.rs', '.ts')):
        return f'{path} 不是 .rs 或 .ts，查不了符號'
    file = root / path
    if not file.is_file():
        return f'{path} 不存在'
    exists = defines(path, file.read_text(encoding='utf-8'), symbol)
    if state == '還沒有':
        return f'{path} 已經有 {symbol} 的定義，這一段可能做好了，核對後改標記' if exists else None
    return None if exists else f'{path} 沒有 {symbol} 的定義。只是搬走或改名就改錨點，做法換了就改標記'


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
        kinds = {word for _, text in anchors for word in text.split(' ')[1:2]}
        for kind in MARKERS:
            if kind in expected and kind not in kinds:
                errors.append(f'第 {number} 行有「{kind}」的標記，沒有「{kind}」的錨點')
            if kind in kinds and kind not in expected:
                errors.append(f'第 {number} 行沒有「{kind}」的標記，卻有「{kind}」的錨點')
        for where, text in anchors:
            error = _anchor_error(root, text)
            if error is not None:
                errors.append(f'第 {where} 行的錨點「{text}」：{error}')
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
