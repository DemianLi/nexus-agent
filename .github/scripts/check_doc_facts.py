"""檢查核心文件裡指到自己程式的地方與帶單位的數字，跟程式碼對得上。

一、指到自己的程式寫符號，不寫行號。認得三種寫法，符號都要有定義：

    `<檔>#<符號>`        `<檔>` 的 `<符號>`        [`<符號>`](<檔>)

   第一種也可以寫 `<檔>::<符號>`。別種寫法不查。JS、Python 與 shell 查不了符號：第一種寫法會紅，第二、三種不看。

   行號是 `<檔>:<行>`、`#L<行>`，與「第 <行> 行」「行號 <行>」「L<行>」「line <行>」，以及不帶檔名的 `:<行>`；後五種不看檔名跟它隔了什麼，也不管有沒有檔名。
   前面沒有「第」的是個數（「約 300 行」），不算；說內容的「第一行」改寫成「開頭那一行」。
   `:8080` 跟行號分不出來，也紅：埠號寫 `localhost:8080` 或「8080 埠」。只提到檔名、沒指到哪裡的不管。
   `references/` 底下的參考專案釘在固定的 commit，行號照留：寫 `references/<檔>:<行>`，或那一行提到的檔全在 `references/` 底下。

二、帶大小或時間單位的數字，緊接著（收尾的反引號或星號之後）寫看不見的註解，說出處：

    <!-- 常數 <檔>#<名稱> -->    算出它的值，跟文件寫的不同就紅。一個數字可以接好幾個常數
    <!-- 量測 <說明> -->         量出來的值；說明可以省略
    <!-- 無常數 <理由> -->       程式裡沒有名字可以指

   旗標名字帶單位的也算，像 `--idle-ms 7200000` 與「`--idle-ms` 預設 7200000」；旗標的值是 0 不算，那是「關掉」。
   程式碼區塊裡放不了註解，標記照順序寫在區塊的下一行起，一個數字剛好一個。
   不帶單位的個數不用標，標了常數就查。單位要跟數字相鄰：寫在表頭、自成一欄，或 `1m30s` 這種連寫的看不到。認得的單位見 `UNITS`。

- `<檔>` 從 repo 根、文件所在的目錄起算；都沒有就當成路徑的結尾，對到不只一個檔就紅。符號怎麼找見 `check_doc_anchors.py`。
- 常數只算整數、四則、次方、左移、`Duration::from_*`（認得的見 `DURATIONS`），與同一個檔或 `use`、`import` 進來的別的常數。其他寫法一律紅，不當成通過；
  同一個檔有兩個同名的、只在內層的模組與區塊裡有的、或掛著 `#[cfg]` 的，分不出用的是哪一個，也紅。
- 沒有帶單位的常數，大小當成位元組；時間要名稱以 `_MS`、`_SECS` 這類結尾。
- 反引號、星號、括號、強調用的底線與連結的網址先去掉再比對，所以數字或檔名單獨包起來也看得到。

離線、只用 stdlib，由 `test_check_doc_facts.py` 對真的文件跑。
"""

from __future__ import annotations

import ast
import posixpath
import re
import sys
from collections.abc import Iterator
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path

from check_doc_anchors import COMMENT, MEMBER, _body, defines, definitions
from project_paths import tracked

ROOT = Path(__file__).resolve().parents[2]
DOCS = ('docs/internals/kernel-semantics.md', 'harness/native/sandbox-spawner/README.md')
LANGUAGES = ('.rs', '.ts', '.tsx', '.mts', '.cts')

TIME, SIZE = '時間', '大小'
# 時間以毫秒、大小以位元組為底。
UNITS: dict[str, tuple[str, Fraction]] = {
    name: (kind, Fraction(scale))
    for kind, scale, names in (
        (TIME, Fraction(1, 10**6), ('ns', 'nanosecond', 'nanoseconds', '奈秒')),
        (TIME, Fraction(1, 1000), ('us', 'µs', 'μs', 'usec', 'microsecond', 'microseconds', '微秒')),
        (TIME, 1, ('ms', 'msec', 'msecs', 'millisecond', 'milliseconds', '毫秒')),
        (TIME, 1000, ('s', 'sec', 'secs', 'second', 'seconds', '秒')),
        (TIME, 60_000, ('min', 'mins', 'minute', 'minutes', '分鐘')),
        (TIME, 3_600_000, ('h', 'hr', 'hrs', 'hour', 'hours', '小時')),
        (TIME, 86_400_000, ('day', 'days', '天')),
        (TIME, 7 * 86_400_000, ('week', 'weeks', '週')),
        (SIZE, 1, ('B', 'byte', 'bytes', '位元組')),
        (SIZE, 1000, ('kB', 'KB')),
        (SIZE, 1000**2, ('MB',)),
        (SIZE, 1000**3, ('GB',)),
        (SIZE, 1000**4, ('TB',)),
        (SIZE, 1 << 10, ('KiB',)),
        (SIZE, 1 << 20, ('MiB',)),
        (SIZE, 1 << 30, ('GiB',)),
        (SIZE, 1 << 40, ('TiB',)),
    )
    for name in names
}
# 常數名稱的結尾，與旗標名稱的結尾（小寫）。`_MB` 照程式裡的用法是 MiB。
NAME_UNITS = {
    'NS': 'ns', 'US': 'us', 'MS': 'ms', 'MILLIS': 'ms', 'SEC': 's', 'SECS': 's', 'SECONDS': 's', 'MINS': 'min', 'MINUTE': 'min', 'MINUTES': 'min',
    'HOUR': 'h', 'HOURS': 'h', 'DAY': 'day', 'DAYS': 'day',
    'BYTES': 'B', 'KB': 'KiB', 'KIB': 'KiB', 'MB': 'MiB', 'MIB': 'MiB', 'GB': 'GiB', 'GIB': 'GiB',
}

# 兩個字母以上的英文單位不分大小寫；單一字母的要分，`S`、`b` 是別的意思。
ANY_CASE = {name.lower(): name for name in UNITS if len(name) > 1}
UNIT = '|'.join(f'(?i:{name})' if name.lower() in ANY_CASE else name for name in sorted(UNITS, key=len, reverse=True))
DIGITS = r'(?:\d{1,3}(?:,\d{3})+(?!\d)|\d+(?:_+\d+)*)(?:\.\d+)?'
ALONE = r'(?<![A-Za-z0-9_])(?<!\d\.)'
NUMBER = rf'{DIGITS}(?:\^\d+(?:[−-]\d+)?)?'
QUANTITY = re.compile(rf'{ALONE}(?P<number>{NUMBER})\s*[+多餘-]?\s*個?\s*(?P<unit>{UNIT})(?![A-Za-z0-9_])')
CHINESE = '一二兩三四五六七八九十百千萬半'
CHINESE_QUANTITY = re.compile(rf'(?<![第統萬下])[{CHINESE}]\s*(?:{UNIT})(?![A-Za-z0-9_])')
FLAG_QUANTITY = re.compile(
    rf'--[a-z0-9-]+-(?P<unit>{"|".join(NAME_UNITS).lower()})(?:[\s:：,，=的預設值是為要超過小大於到]|<[^<>]*>)*(?P<number>{DIGITS})(?![A-Za-z0-9_]|\.\d|\s*[個次條倍輪種年])'
)
COUNT = re.compile(rf'{ALONE}(?P<number>{NUMBER})[^\d，。；、：<>|A-Za-z萬千億\0]{{0,8}}$')
RANGE = re.compile(r'\d\s*(?:[–—~～到至、／/或-]|to|\.\.)\s*$')
MARKS = re.compile(r'[`*）)_~」\]]*(?P<marks>(?:\s*<!--.*?-->)*)')
MARK = re.compile(r'<!--\s*(?P<kind>常數|量測|無常數)(?P<rest>.*?)\s*-->')
CONSTANT = re.compile(r'\s+(?P<path>[^\s#]+)#(?P<name>\w+)')
FENCE = re.compile(r'\s*(```+|~~~+)')

EXTENSION = r'(?:rs|tsx?|mts|cts|jsx?|mjs|cjs|py|sh|toml|ya?ml|jsonl?|lock|md|css|html|service|txt|c|h)'
FILE = rf'(?P<path>[A-Za-z0-9_@.+/-]*(?:[A-Za-z0-9_]\.{EXTENSION}|Dockerfile))(?![A-Za-z0-9_/])'
# 前面要有「第」：「約 300 行」「一行一筆」是個數。「第一行程」這類的「行」是別的詞。
# 不帶檔名的 `:467`、`:1292-1294`。緊接在英數或 `"鍵"` 後面的是時間、比例、埠號或 JSON；緊接在中文後面、再接中文的是個數（「注意:3 個」）。
BARE_LINE = r':\d+(?:\s*[–-]\s*:?\d+)?(?![A-Za-z0-9_]|\.\d)'
LINE_WORDS = re.compile(
    rf'第\s*[\d{CHINESE}][\d{CHINESE}\s–—~～到至、第與和及跟或/,，-]*行(?!程(?!式)|[動政業])'
    r'|行號\s*[:：是為]?\s*\d+|(?<![A-Za-z0-9_])(?:L|(?:line|Line|LINE)s?[\s:#]*)\d+(?![A-Za-z0-9_])'
    rf'|(?<![A-Za-z0-9_:一-鿿])(?<![A-Za-z0-9_]["\'])' + BARE_LINE + r'|(?<=[一-鿿])' + BARE_LINE + r'(?!\s*(?![是的那在])[一-鿿])'
)
# 冒號後面空一格或是全形時，接著中文的多半是個數（「`a.rs`：3 個」）；「17 是」「17 的」這種仍是行號。
FILE_LINE = re.compile(rf'{FILE}(?:(?:::?|(?:\?[\w=&]*)?#L)\d[\dL,–-]*|[:：]\s*\d+(?!\d|\s*(?![是的那在])[一-鿿]))')
LINK = re.compile(r'\[[^\]]*\]\(([^()\s]*)\)')
TAG = re.compile(r'</?[a-z]+>')
LINK_TARGET = re.compile(r'(?<=\])\([^()\s]*\)')
# 強調用的底線貼著字的外側，名稱裡的底線兩邊都是字；`~~` 是刪除線。
EMPHASIS = re.compile(r'(?<![A-Za-z0-9_])_+|_+(?![A-Za-z0-9_])|~~')
MARKUP = str.maketrans(dict.fromkeys('`*（）()[]「」', ' '))
WRAPPERS = str.maketrans('', '', '`*"\'')
NAME = r'\w+(?:(?:\.|::)\w+)*'
SOURCE = r'[\w@.+/-]*\w\.(?:rs|tsx?|[mc]ts)'
CODE = r'[\w@.+/-]*\w\.(?:rs|tsx?|[mc]ts|jsx?|[mc]js|py|sh)'
QUOTED = rf'\**`{NAME}(?:\([^()`]*\))?`\**'
SYMBOL_REFERENCES = (
    re.compile(rf'(?P<path>{CODE})(?:#(?!L\d)|::(?!\d))(?P<names>{NAME})'),
    re.compile(rf'`(?P<path>{SOURCE})`(?:\]\([^)]*\))?\s*[裡中]?的[^`，。；、：（）|\0]{{0,8}}(?P<names>{QUOTED}(?:\s*[、與和及或]\s*{QUOTED})*)'),
    re.compile(rf'\[(?P<names>{QUOTED})\]\((?P<path>{SOURCE})\)'),
)


class Mismatch(Exception):
    """文件跟程式碼對不上，或查不了；訊息說哪裡不對。"""


@dataclass(frozen=True)
class Value:
    """常數算出來的值。`time` 為真時 `amount` 是毫秒（`Duration`），不然就是程式裡寫的那個數。"""

    amount: Fraction
    time: bool = False


DURATIONS = {
    'from_nanos': 'ns', 'from_micros': 'us', 'from_millis': 'ms', 'from_secs': 's',
    'from_mins': 'min', 'from_hours': 'h',
}


class Repo:
    def __init__(self, root: Path, files: list[str]) -> None:
        self.root = root
        self.files = files
        self._texts: dict[str, str] = {}

    def text(self, path: str) -> str:
        if path not in self._texts:
            try:
                self._texts[path] = (self.root / path).read_text(encoding='utf-8')
            except FileNotFoundError:
                raise Mismatch(f'{path} 還在版控裡，但檔不見了') from None
        return self._texts[path]

    def resolve(self, doc: str, path: str) -> str:
        for candidate in (path, posixpath.join(posixpath.dirname(doc), path)):
            candidate = posixpath.normpath(candidate)
            if candidate in self.files:
                return candidate
        found = [f for f in self.files if f.endswith(f'/{path}')]
        if len(found) > 1:
            raise Mismatch(f'{path} 對到 {len(found)} 個檔（{"、".join(found[:3])}），路徑寫長一點')
        if not found:
            raise Mismatch(f'{path} 不存在')
        return found[0]

    def check_symbol(self, doc: str, path: str, symbol: str) -> None:
        if not path.endswith(LANGUAGES):
            raise Mismatch(f'{path} 不是 {"、".join(LANGUAGES)}，查不了符號')
        file = self.resolve(doc, path)
        *_, owner, member = ['', *symbol.split('::')]
        source = self.text(file)
        if defines(file, source, f'{owner}.{member}' if owner else member):
            return
        # `Kernel::run` 是方法，不在 `Kernel` 的本體裡，在它的 `impl` 裡。
        code, _ = definitions(file, source, member)
        blocks = re.finditer(rf'\bimpl\b[^{{]*\b{owner}\b[^{{]*', code)
        if any(re.search(MEMBER.format(member), _body(code, block.end())) for block in blocks):
            return
        raise Mismatch(f'{file} 沒有 {symbol} 的定義。改名或搬走了就改文件')

    def constant(self, doc: str, path: str, name: str) -> Value:
        if not path.endswith(LANGUAGES):
            raise Mismatch(f'{path} 不是 {"、".join(LANGUAGES)}，查不了常數')
        return self._constant(self.resolve(doc, path), name, ())

    def _constant(self, file: str, name: str, above: tuple[tuple[str, str], ...]) -> Value:
        here = f'{file}#{name}'
        if (file, name) in above:
            raise Mismatch(f'{here} 算不出來：自己引用自己')
        code, found = self._outermost(file, name, here)
        constants = [match for match in found if match.group().startswith('const')]
        if not constants:
            raise Mismatch(f'{file} 沒有常數 {name} 的定義。改名或搬走了就改文件')
        others = re.findall(rf'\bstatic (?:mut )?{name}\b', code) + _used(code, name) * file.endswith('.rs')
        if len(constants) + len(others) > 1:
            raise Mismatch(f'{here} 算不出來：同一個檔有好幾個同名的')
        if re.search(r'#\[cfg[^\n]*\]\s*(?:#\[[^\n]*\]\s*)*(?:pub(?:\([^)]*\))? )?$', code[: constants[0].start()]):
            raise Mismatch(f'{here} 算不出來：掛著 #[cfg]，不一定編得進去')
        body = re.compile(r'const \w+[^=;{]*=\s*([^;]+);').match(code, constants[0].start())
        if body is None:
            raise Mismatch(f'{here} 算不出來：看不懂它的寫法')
        return self._evaluate(file, body.group(1), (*above, (file, name)))

    def _outermost(self, file: str, name: str, here: str) -> tuple[str, list[re.Match[str]]]:
        """同 `definitions`，但有一個在大括號裡就丟 Mismatch：分不出用的是不是它。"""
        code, found = definitions(file, self.text(file), name)
        if any(code.count('{', 0, match.start()) != code.count('}', 0, match.start()) for match in found):
            raise Mismatch(f'{here} 算不出來：{file} 內層的模組或區塊裡也有 {name}')
        return code, found

    def _evaluate(self, file: str, expression: str, above: tuple[tuple[str, str], ...]) -> Value:
        here = '#'.join(above[-1])
        unknown = Mismatch(f'{here} 算不出來：{" ".join(expression.split())}')
        python = re.sub(r'\b(\d[\d_]*?)_?[ui](?:8|16|32|64|128|size)\b', r'\1', expression).replace('::', '.')
        try:
            tree = ast.parse(f'({python})', mode='eval').body
        except SyntaxError:
            raise unknown from None

        def number(node: ast.expr) -> Fraction:
            value = walk(node)
            if value.time:
                raise unknown
            return value.amount

        def walk(node: ast.expr) -> Value:
            match node:
                case ast.Constant(value=int() as value):
                    return Value(Fraction(value))
                case ast.Name(id=name):
                    return self._constant(self._owner(file, [], name, unknown), name, above)
                case ast.Attribute():
                    *modules, name = ast.unparse(node).split('.')
                    return self._constant(self._owner(file, modules, name, unknown), name, above)
                case ast.Call(func=ast.Attribute(value=owner, attr=unit), args=[argument], keywords=[]) if (
                    unit in DURATIONS and ast.unparse(owner) in ('Duration', 'time.Duration', 'std.time.Duration')
                ):
                    return Value(number(argument) * UNITS[DURATIONS[unit]][1], time=True)
                case ast.BinOp(left=left, op=ast.Add() | ast.Sub() as op, right=right):
                    a, b = walk(left), walk(right)
                    if a.time != b.time:
                        raise unknown
                    return Value(a.amount + b.amount if isinstance(op, ast.Add) else a.amount - b.amount, a.time)
                case ast.BinOp(left=left, op=ast.Mult(), right=right):
                    a, b = walk(left), walk(right)
                    if a.time and b.time:
                        raise unknown
                    return Value(a.amount * b.amount, a.time or b.time)
                case ast.BinOp(left=left, op=ast.Div(), right=right):
                    a, b = walk(left), number(right)
                    # Rust 的整數除法會捨去，TS 不會：除不盡的不猜。
                    if b == 0 or not a.time and (a.amount / b).denominator != 1:
                        raise unknown
                    return Value(a.amount / b, a.time)
                case ast.BinOp(left=left, op=ast.LShift() | ast.Pow() as op, right=right):
                    a, b = number(left), number(right)
                    if not 0 <= b <= 128:
                        raise unknown
                    result = a * 2**b if isinstance(op, ast.LShift) else a**b
                    # TS 的位移是 32 位元有號數，超過就不是這個值。
                    if isinstance(op, ast.LShift) and not file.endswith('.rs') and result >= 1 << 31:
                        raise unknown
                    return Value(result)
            raise unknown

        return walk(tree)

    def _owner(self, file: str, modules: list[str], name: str, unknown: Mismatch) -> str:
        """`file` 裡寫的 `name`（前面帶 `modules`）定義在哪個檔；不能確定是哪一個就丟 `unknown`。"""
        code, here = self._outermost(file, name, f'{file} 用到的 {name}')
        if modules in ([], ['self']) and here:
            return file
        if file.endswith('.rs'):
            paths = [modules] if modules else _used(code, name)
            candidates = [f for path in paths for f in self._module(file, code, path)]
        else:
            imports = re.findall(r"^import \{([^}]*)\} from '(\.[^']+)\.js'", self.text(file), re.M)
            sources = [source for names, source in imports if name in [n.strip() for n in names.split(',')] and not modules]
            bases = [posixpath.normpath(posixpath.join(posixpath.dirname(file), source)) for source in sources]
            candidates = [base + end for base in bases for end in ('.ts', '.tsx')]
        found = [f for f in candidates if f in self.files and self._outermost(f, name, f'{file} 用到的 {name}')[1]]
        if len(found) != 1:
            raise unknown
        return found[0]

    def _module(self, file: str, code: str, path: list[str]) -> list[str]:
        """Rust 的模組路徑 `path` 可能在哪些檔。只認 `crate::…`、`use` 進來的模組與自己的子模組；別的 crate、改過名的不找。"""
        source, _, inside = file.rpartition('src/')
        if not path or inside.startswith('bin/'):
            return []
        if path[0] != 'crate':
            used = _used(code, path[0])
            if re.search(rf'\bas {path[0]}\b', code) or len(used) > 1 or used and used[0][:1] != ['crate']:
                return []
            own = inside.removesuffix('.rs').split('/')
            path = [*(used[0] if used else ['crate', *(own[:-1] if own[-1] in ('mod', 'lib', 'main') else own)]), *path]
        module = '/'.join(path[1:])
        return [f'{source}src/{module}{end}' for end in ('.rs', '/mod.rs')]


def _used(code: str, name: str) -> list[list[str]]:
    """Rust 的 `use` 把 `name` 從哪些模組帶進來；每一個是模組路徑的各段。改名帶進來的、`*`、內層的 `use` 都不算。"""

    def leaves(prefix: list[str], tree: str) -> Iterator[list[str]]:
        depth, part = 0, ''
        for c in tree + ',':
            if c == ',' and depth == 0:
                head, brace, inner = part.partition('{')
                path = prefix + [segment.strip() for segment in head.split('::') if segment.strip()]
                if brace:
                    yield from leaves(path, inner.rpartition('}')[0])
                else:
                    yield path
                part = ''
                continue
            depth += (c == '{') - (c == '}')
            part += c

    found = []
    for statement in re.finditer(r'\buse ([^;]+);', code):
        if code.count('{', 0, statement.start()) == code.count('}', 0, statement.start()):
            paths = [path[:-1] if path[-1] == 'self' else path for path in leaves([], statement[1])]
            found += [path[:-1] for path in paths if path[-1:] == [name]]
    return found


def _amount(number: str) -> Fraction:
    base, power, rest = number.replace(',', '').replace('_', '').partition('^')
    if not power:
        return Fraction(base)
    exponent, _, less = rest.replace('−', '-').partition('-')
    if int(exponent) > 128:
        raise Mismatch(f'{number} 的次方太大')
    return Fraction(base) ** int(exponent) - int(less or 0)


def _plain(value: Fraction) -> str:
    return str(value.numerator) if value.denominator == 1 else f'{float(value):g}'


def _compare(number: str, unit: str | None, name: str, value: Value) -> None:
    """文件寫的 `number`（單位 `unit`）跟常數 `name` 的值 `value` 不同就丟 Mismatch。"""
    # 整個名稱就是單位的（`GIB = 1 << 30`）寫的是換算，不是「幾個 GiB」。
    suffix = NAME_UNITS.get(name.rpartition('_')[2]) if '_' in name and '_PER_' not in name else None
    if unit is None:
        if value.time or suffix not in (None, 'B'):
            raise Mismatch(f'{name} 帶單位，文件的 {number} 要寫單位')
        actual, scale, shown = value.amount, Fraction(1), ''
    else:
        kind, scale = UNITS[unit]
        own = ('ms' if value.time else suffix) or ('B' if kind == SIZE else None)
        if own is None:
            raise Mismatch(f'{name} 是 {_plain(value.amount)}，看不出時間單位')
        if UNITS[own][0] != kind:
            raise Mismatch(f'{name} 是{UNITS[own][0]}，文件寫的是{kind}')
        actual, shown = value.amount * UNITS[own][1], f' {unit}'
    if _amount(number) * scale != actual:
        raise Mismatch(f'文件寫 {number}{shown}，{name} 是 {_plain(actual / scale)}{shown}')


@dataclass(frozen=True)
class Quantity:
    line: int
    start: int
    end: int
    number: str
    unit: str
    ranged: bool

    @property
    def shown(self) -> str:
        return f'{self.number} {self.unit}'


def _bare(line: str) -> str:
    """標記符號與連結的網址換成空白的 `line`，長度不變；註解換成 NUL，隔開兩邊的字。"""
    text = COMMENT.sub(lambda match: '\0' * len(match.group()), line).replace('&nbsp;', ' ' * 6)
    text = LINK_TARGET.sub(lambda match: ' ' * len(match.group()), text).translate(MARKUP)
    return EMPHASIS.sub(lambda match: ' ' * len(match.group()), text)


def _quantities(number: int, line: str) -> list[Quantity]:
    """這一行裡帶單位的數字；註解裡的不算。"""
    text = _bare(line)
    found: dict[int, Quantity] = {}
    for m in FLAG_QUANTITY.finditer(text):
        if _amount(m['number']):
            start = m.start('number')
            found[start] = Quantity(number, start, m.end(), m['number'], NAME_UNITS[m['unit'].upper()], False)
    for m in QUANTITY.finditer(text):
        unit = m['unit'] if m['unit'] in UNITS else ANY_CASE[m['unit'].lower()]
        found[m.start()] = Quantity(number, *m.span(), m['number'], unit, RANGE.search(text[: m.start()]) is not None)
    return [found[start] for start in sorted(found)]


def _is_reference(path: str) -> bool:
    return re.sub(r'^(?:\.\./)+', '', posixpath.normpath(path)).startswith('references/')


class Checker:
    def __init__(self, repo: Repo, doc: str) -> None:
        self.repo = repo
        self.doc = doc
        self.errors: list[str] = []
        self.counts = dict.fromkeys(('常數', '量測', '無常數', '符號'), 0)

    def error(self, line: int, message: object) -> None:
        self.errors.append(f'第 {line} 行：{message}')

    def mark(self, line: int, mark: re.Match[str], number: str, unit: str | None, ranged: bool) -> None:
        kind, rest = mark['kind'], mark['rest']
        where = f'「{number}{f" {unit}" if unit else ""}」的標記「{kind}{rest}」'
        self.counts[kind] += 1
        if kind != '常數':
            if rest and not rest[0].isspace():
                self.error(line, f'{where}：「{kind}」後面要空一格')
            elif kind == '無常數' and not rest:
                self.error(line, f'{where}：要寫理由')
            return
        target = CONSTANT.fullmatch(rest)
        if target is None:
            self.error(line, f'{where}：要寫成 常數 <檔>#<名稱>')
        elif ranged:
            self.error(line, f'{where}：是一段範圍，一個常數對不上兩個數字，分開寫')
        else:
            try:
                _compare(number, unit, target['name'], self.repo.constant(self.doc, target['path'], target['name']))
            except Mismatch as error:
                self.error(line, f'{where}：{error}')

    def numbers(self, number: int, line: str) -> None:
        used: set[int] = set()
        for quantity in _quantities(number, line):
            trail = MARKS.match(line, quantity.end)
            assert trail is not None
            marks = list(MARK.finditer(line, trail.start('marks'), trail.end('marks')))
            if not marks:
                self.error(number, f'「{quantity.shown}」沒有標出處：緊接著寫 <!-- 常數 <檔>#<名稱> -->、<!-- 量測 --> 或 <!-- 無常數 <理由> -->')
            for mark in marks:
                used.add(mark.start())
                self.mark(number, mark, quantity.number, quantity.unit, quantity.ranged)
        for mark in MARK.finditer(line):
            if mark.start() in used:
                continue
            before = _bare(COMMENT.sub('', line[: mark.start()]))
            count = COUNT.search(before)
            if count is None:
                self.error(number, f'標記「{mark["kind"]}{mark["rest"]}」前面沒有緊接著的數字')
            else:
                self.mark(number, mark, count['number'], None, RANGE.search(before[: count.start()]) is not None)

    def references(self, number: int, line: str) -> None:
        # 連結的網址與註解只有原文看得到；檔名與冒號各自包起來的，只有去掉標記看得到。
        tight = TAG.sub('', line).translate(WRAPPERS)
        found = {match.group() for text in (line, tight) for match in FILE_LINE.finditer(text) if not _is_reference(match['path'])}
        text = _bare(line)
        words = {match.group() for match in LINE_WORDS.finditer(text)}
        files = [match['path'] for match in re.finditer(FILE, LINK.sub(r' \1 ', COMMENT.sub(' ', line)))]
        # 不看行號跟檔名隔了什麼：這一行提到的檔全是參考專案的，才當成指到那裡。
        if not files or not all(_is_reference(path) for path in files):
            found |= {word for word in words if not any(word in shown for shown in found)}
        for shown in sorted(found):
            self.error(number, f'「{shown}」用行號指到自己的程式，改寫 `<檔>#<符號>`；說的是內容就改寫成「開頭那一行」，埠號寫成 `localhost:<埠>`')
        text = COMMENT.sub(lambda match: '\0' * len(match.group()), line)
        for pattern in SYMBOL_REFERENCES:
            for match in pattern.finditer(text):
                if _is_reference(match['path']):
                    continue
                for symbol in re.findall(NAME, re.sub(r'\([^)]*\)', '', match['names']), re.A):
                    if symbol.endswith(LANGUAGES):
                        continue
                    self.counts['符號'] += 1
                    try:
                        self.repo.check_symbol(self.doc, match['path'], symbol)
                    except Mismatch as error:
                        self.error(number, f'「{match.group()}」：{error}')

    def run(self, source: str) -> list[str]:
        lines = source.splitlines()
        i = 0
        fence: str | None = None
        fenced: list[Quantity] = []
        while i < len(lines):
            number, line = i + 1, lines[i]
            i += 1
            self.references(number, line)
            for written in CHINESE_QUANTITY.finditer(_bare(line)):
                self.error(number, f'「{written.group()}」改用阿拉伯數字寫，才查得到')
            opened = FENCE.match(line)
            if fence is None:
                if opened is None:
                    self.numbers(number, line)
                else:
                    fence, fenced = opened[1], []
                continue
            if opened is None or not opened[1].startswith(fence) or line.strip() != opened[1]:
                fenced += _quantities(number, line)
                continue
            fence = None
            marks: list[tuple[int, re.Match[str]]] = []
            while i < len(lines) and MARK.search(lines[i]) and not COMMENT.sub('', lines[i]).strip():
                marks += [(i + 1, mark) for mark in MARK.finditer(lines[i])]
                i += 1
            if len(marks) != len(fenced):
                shown = '、'.join(quantity.shown for quantity in fenced)
                self.error(number, f'上面的程式碼區塊有 {len(fenced)} 個帶單位的數字（{shown}），下一行起的標記有 {len(marks)} 個，要照順序一對一')
                continue
            for quantity, (where, mark) in zip(fenced, marks):
                self.mark(where, mark, quantity.number, quantity.unit, quantity.ranged)
        if fence is not None:
            self.error(len(lines), '程式碼區塊沒有收尾')
        return self.errors


def main() -> int:
    repo = Repo(ROOT, tracked(ROOT))
    failed = False
    for doc in DOCS:
        checker = Checker(repo, doc)
        for error in checker.run(repo.text(doc)):
            failed = True
            print(f'::error::{doc}：{error}')
        print(f'{doc}：' + '、'.join(f'{kind} {count} 處' for kind, count in checker.counts.items()))
    return int(failed)


if __name__ == '__main__':
    sys.exit(main())
