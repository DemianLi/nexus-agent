"""Rust 設定檔（clippy.toml、deny.toml、Cargo.toml 的 profile 與 lints）的每條規則旁邊都要有理由。

規則從 tomllib 解析的結果來，再回原文找它在哪一行；找不到就是錯，不略過。
有理由是下面任一種：陣列項目的 `reason` 不是空的、正上方緊鄰一行是不空的註解、同一行尾有不空的註解。
必備的規則還在不在，由 test_check_rust_config_reasons.py 手寫的清單查。
"""
from __future__ import annotations

import os
import re
import sys
import tomllib
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
NATIVE = 'harness/native'
LINTER_CONFIGS = ('clippy.toml', '.clippy.toml', 'deny.toml')
CARGO = 'Cargo.toml'
CARGO_TABLES = (('profile',), ('lints',), ('workspace', 'lints'))

# 只切已經通過 tomllib 的原文，所以不用認不合法的寫法。
TOKEN = re.compile(
    r'"""(?:\\.|[^\\])*?"{3,5}' r"|'''.*?'{3,5}" r'|"(?:\\.|[^"\\\n])*"' r"|'[^'\n]*'" r'|#[^\n]*|\n|[^\S\n]+|.',
    re.S,
)

KeyPath = tuple[str, ...]


@dataclass
class Statement:
    """原文的一個 `[表頭]` 或一個 `鍵 = 值`。"""

    line: int
    source: str = ''
    path: KeyPath = ()
    has_value: bool = False
    element_lines: list[int] = field(default_factory=list)

    @property
    def is_header(self) -> bool:
        return self.source.startswith('[')


@dataclass(frozen=True)
class Rule:
    name: str
    line: int | None
    reason: str = ''


def key_path(source: str) -> KeyPath:
    node: Any = tomllib.loads(source)
    path: list[str] = []
    while isinstance(node, dict) and node:
        ((key, node),) = node.items()
        path.append(key)
    return tuple(path)


def read_source(text: str) -> tuple[list[Statement], dict[int, str], set[int]]:
    """回傳每個敘述、每一行的註解內容，與有程式碼的行號。"""
    statements: list[Statement] = []
    comments: dict[int, str] = {}
    code_lines: set[int] = set()
    table: KeyPath = ()
    current: Statement | None = None
    line, depth, element_next = 1, 0, False

    for token in TOKEN.findall(text + '\n'):
        if token == '\n':
            if current and depth == 0:
                if current.is_header:
                    table = current.path = key_path(current.source)
                else:
                    current.path = table + key_path(f'{current.source} = 0')
                statements.append(current)
                current = None
            line += 1
            continue
        if token.startswith('#'):
            comments[line] = token.strip('# \t')
            continue
        if token.isspace():
            continue
        if current is None:
            current = Statement(line)
        if token == '=':
            current.has_value = True
        elif not current.has_value:
            current.source += token
        if element_next and depth == 1 and token != ']':
            current.element_lines.append(line)
            element_next = False
        if token in '[{':
            depth += 1
            element_next = depth == 1
        elif token in ']}':
            depth -= 1
        elif token == ',' and depth == 1:
            element_next = True
        last = line + token.count('\n')
        code_lines.update(range(line, last + 1))
        line = last
    return statements, comments, code_lines


def line_of(statements: list[Statement], path: KeyPath) -> int | None:
    for s in statements:
        if s.path[: len(path)] == path:
            return s.line
    for s in statements:
        if s.has_value and path[: len(s.path)] == s.path:
            return s.line
    return None


def linter_rules(data: dict[str, Any], statements: list[Statement]) -> list[Rule]:
    rules: list[Rule] = []
    for key, value in data.items():
        if not (isinstance(value, list) and any(isinstance(item, dict) for item in value)):
            rules.append(Rule(key, line_of(statements, (key,))))
            continue
        # `[[鍵]]` 的內層括號也記成一項，所以兩種寫法讀法相同。
        lines: list[int | None] = []
        for s in statements:
            if s.path == (key,):
                lines += s.element_lines
        if len(lines) != len(value):
            lines = [None] * len(value)
        for index, (item, line) in enumerate(zip(value, lines)):
            table = item if isinstance(item, dict) else {'path': item}
            reason = table.get('reason')
            label = table.get('path') or index
            rules.append(Rule(f'{key} 的 {label}', line, reason.strip() if isinstance(reason, str) else ''))
    return rules


def cargo_rules(data: dict[str, Any], statements: list[Statement]) -> list[Rule]:
    paths: list[KeyPath] = []
    for prefix in CARGO_TABLES:
        node = data
        for part in prefix:
            node = node.get(part, {})
        for group, settings in node.items():
            if isinstance(settings, dict):
                paths += [(*prefix, group, key) for key in settings]
            elif (*prefix, group) != ('lints', 'workspace'):
                paths.append((*prefix, group))
    return [Rule('.'.join(path), line_of(statements, path)) for path in paths]


def config_files(root: Path) -> list[Path]:
    out: list[Path] = []
    for folder, dirs, names in os.walk(root / NATIVE):
        dirs[:] = [d for d in dirs if d != 'target']
        out += [Path(folder) / name for name in names if name in (*LINTER_CONFIGS, CARGO)]
    return sorted(out)


def check_file(rel: str, text: str) -> list[str]:
    data = tomllib.loads(text)
    statements, comments, code_lines = read_source(text)
    rules = (cargo_rules if Path(rel).name == CARGO else linter_rules)(data, statements)
    errors: list[str] = []
    for rule in rules:
        if rule.line is None:
            errors.append(f'{rel}：{rule.name} 在原文找不到對應的行，判不了有沒有理由。')
            continue
        above = rule.line - 1
        comment_above = '' if above in code_lines else comments.get(above, '')
        if not (rule.reason or comment_above or comments.get(rule.line)):
            errors.append(f'{rel}:{rule.line}：{rule.name} 沒有理由。在正上方一行或同一行尾用註解寫為什麼要有它；陣列項目也可以寫在 reason。')
    return errors


def check(root: Path) -> list[str]:
    files = config_files(root)
    if not files:
        return [f'{NATIVE}/ 底下一份 Rust 設定檔都沒有：掃錯地方，或檔案搬走了。']
    return [e for path in files for e in check_file(path.relative_to(root).as_posix(), path.read_text(encoding='utf-8'))]


def main() -> int:
    errors = check(ROOT)
    for e in errors:
        print(f'::error::{e}')
    if errors:
        return 1
    print('Rust 設定檔的每條規則都有理由。')
    return 0


if __name__ == '__main__':
    sys.exit(main())
