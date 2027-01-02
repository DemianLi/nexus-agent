#!/usr/bin/env python3
"""第 1 批（#4827）的改壞清單產生器。一處改壞 = 一個檔裡一段 [start, end) 換成 text。

TS 的條件類沿用 operator 外層 repo 的 `mutate_judgments.py`（`--outer` 指到它的 `.claude/scripts`）；
刪呼叫與換回傳值、以及整套 Rust 的運算子在這裡。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

HARNESS = 'harness/apps/harness/src/'
CORE = 'harness/packages/nexus-core/src/'
SPAWNER = 'harness/native/sandbox-spawner/host/src/'
TS_FILES = [HARNESS + f for f in (
    'pair-leaf.ts', 'session-log-budget.ts', 'session-log-validation.ts', 'session-log-spec.ts',
    'session-log-closers-vectors.ts', 'session-log-closers-table.ts', 'session-lease.ts',
    'jsonl-session-store.ts')] + [CORE + f for f in (
    'session-format.ts', 'session-filename.ts', 'session-relationships.ts', 'session-persistence.ts',
    'session-log.ts')]
RS_FILES = [SPAWNER + f for f in (
    'session_log/scan.rs', 'session_log/closers.rs', 'session_log/writer.rs', 'session_log/spec.rs',
    'pair.rs', 'pair_protocol.rs')]


def mask(text: str, rust: bool) -> str:
    """註解與字串內容換成空白，長度與換行不變。"""
    out = list(text)
    i, n = 0, len(text)

    def blank(a: int, b: int) -> None:
        for k in range(a, min(b, n)):
            if out[k] != '\n':
                out[k] = ' '
    while i < n:
        c = text[i]
        if text.startswith('//', i):
            j = text.find('\n', i)
            j = n if j < 0 else j
            blank(i, j)
        elif text.startswith('/*', i):
            j = text.find('*/', i + 2)
            j = n if j < 0 else j + 2
            blank(i, j)
        elif rust and (m := re.compile(r'b?r(#*)"').match(text, i)) and (i == 0 or not (text[i - 1].isalnum() or text[i - 1] == '_')):
            j = text.find('"' + m.group(1), m.end())
            j = n if j < 0 else j + 1 + len(m.group(1))
            blank(m.end(), j - 1 - len(m.group(1)))
        elif rust and c == "'":
            m = re.compile(r"'(\\[^']+|[^\\'])'").match(text, i)
            if not m:
                i += 1
                continue
            j = m.end()
            blank(i + 1, j - 1)
        elif c == '"' or (not rust and c in "'`"):
            j = i + 1
            while j < n and text[j] != c:
                j += 2 if text[j] == '\\' else 1
            blank(i + 1, j)
            j += 1
        else:
            i += 1
            continue
        i = j
    return ''.join(out)


def close_of(m: str, i: int) -> int:
    depth = 0
    for j in range(i, len(m)):
        if m[j] in '([{':
            depth += 1
        elif m[j] in ')]}':
            depth -= 1
            if not depth:
                return j
    return -1


def statement_end(m: str, i: int) -> int:
    """從 i 起到同一層的 `;`；碰到外層的收括號回 -1。"""
    depth = 0
    for j in range(i, len(m)):
        if m[j] in '([{':
            depth += 1
        elif m[j] in ')]}':
            depth -= 1
            if depth < 0:
                return -1
        elif m[j] == ';' and not depth:
            return j
    return -1


def line_of(text: str, i: int) -> int:
    return text.count('\n', 0, i) + 1


def short(s: str) -> str:
    one = ' '.join(s.split())
    return one if len(one) <= 60 else one[:59] + '…'


def make(path, text, a, b, new, op, how):
    return dict(path=path, line=line_of(text, a), op=op, how=how, start=a, end=b,
                text=new + '\n' * (text[a:b].count('\n') - new.count('\n')))


TS_CALL = re.compile(r'(?m)^[ \t]*((?:await |void )?(?:this\.|super\.)?#?[A-Za-z_$][\w$]*(?:(?:\?\.|\.|!\.)#?[\w$]+)*(?:<[^>()\n]*>)?\()')
RS_CALL = re.compile(r'(?m)^[ \t]*((?:let _ = )?(?:[a-z_]\w*(?:(?:\.|::)\w+)*)!?\()')
NOT_CALLS = {'if', 'for', 'while', 'switch', 'return', 'catch', 'function', 'constructor', 'super', 'match'}


def drop_calls(path, text, m, rx):
    for hit in rx.finditer(m):
        a = hit.start(1)
        head = re.sub(r'^(await |void |let _ = )', '', hit.group(1))
        if re.split(r'[^\w!]', head)[0] in NOT_CALLS or head.startswith(('assert', 'debug_assert')):
            continue
        prev = m[:a].rstrip()[-1:]
        if prev not in ('', ';', '{', '}'):
            continue
        end = statement_end(m, a)
        if end < 0:
            continue
        yield make(path, text, a, end + 1, ';' if rx is TS_CALL else '();', 'drop-call', f'拿掉呼叫「{short(text[a:end])}」')


def ts_returns(path, text, m):
    for hit in re.finditer(r'\breturn\b[ \t]*', m):
        a = hit.end()
        if a >= len(m) or m[a] in ';\n}':
            continue
        end = statement_end(m, a)
        if end < 0:
            continue
        value = text[a:end].strip()
        swaps = {'true': 'false', 'false': 'true', 'undefined': 'null', '[]': '[undefined as never]', '0': '1'}
        new = swaps.get(value, 'undefined as never')
        yield make(path, text, a, end, new, 'return', f'回傳值「{short(value)}」換成 {new}')
    for hit in re.finditer(r'\bthrow new ', m):
        end = statement_end(m, hit.start())
        if end >= 0:
            yield make(path, text, hit.start(), end + 1, ';', 'drop-throw', f'拿掉「{short(text[hit.start():end])}」')


def ts_mutants(path, text, judgments_mod):
    m = mask(text, False)
    lines = text.split('\n')
    mlines = m.split('\n')
    for number, line in enumerate(mlines, 1):
        if not re.search(r'\b(if|while)\s*\(|\?|&&|\|\||[+\-]', line) and '/' not in line:
            continue
        if re.match(r'\s*(import\b|export\s+(type|interface)\b|interface\b|type\b)', line):
            continue
        for x in judgments_mod.ts_mutations(path, number, text):
            yield dict(path=path, line=number, op='cond', how=x.how, start=x.start, end=x.end,
                       text=x.text + '\n' * (text[x.start:x.end].count('\n') - x.text.count('\n')))
    yield from drop_calls(path, text, m, TS_CALL)
    yield from ts_returns(path, text, m)


def rs_operands(m, a, b):
    depth, start, i, parts = 0, a, a, []
    while i < b:
        if m[i] in '([{':
            depth += 1
        elif m[i] in ')]}':
            depth -= 1
        elif not depth and m[i:i + 2] in ('&&', '||'):
            parts.append((start, i))
            i += 2
            start = i
            continue
        i += 1
    parts.append((start, b))
    out = []
    for x, y in parts:
        while x < y and m[x].isspace():
            x += 1
        while y > x and m[y - 1].isspace():
            y -= 1
        out.append((x, y))
    return out


def rs_mutants(path, text):
    cut = re.search(r'(?m)^#\[cfg\(test\)\]\s*\n(pub(\(crate\))? )?mod \w+ \{', text)
    body = text[:cut.start()] if cut else text
    m = mask(body, True)
    for hit in re.finditer(r'\b(if|while)\b\s+(?!let\b)', m):
        a = hit.end()
        depth = 0
        for j in range(a, len(m)):
            if m[j] in '([':
                depth += 1
            elif m[j] in ')]':
                depth -= 1
            elif m[j] == '{' and not depth:
                break
            elif m.startswith('=>', j) and not depth:
                break
        else:
            continue
        b = j
        while b > a and m[b - 1].isspace():
            b -= 1
        if b <= a:
            continue
        src = text[a:b]
        for new, word in ((f'!({src})', '取反'), ('true', '→ 恆真'), ('false', '→ 恆假')):
            yield make(path, text, a, b, new, 'cond', f'條件「{short(src)}」{word}')
        parts = rs_operands(m, a, b)
        if len(parts) > 1:
            for x, y in parts:
                if re.match(r'let\b', m[x:y]):
                    continue
                for new in ('true', 'false'):
                    yield make(path, text, x, y, new, 'cond', f'子條件「{short(text[x:y])}」→ {new}')
    for hit in re.finditer(r'(?<![<>=\-+!])(==|!=|<=|>=| < | > )', m):
        op = hit.group(1)
        new = {'==': '!=', '!=': '==', '<=': '<', '>=': '>', ' < ': ' <= ', ' > ': ' >= '}[op]
        ln = line_of(text, hit.start())
        yield make(path, text, hit.start(1), hit.end(1), new, 'compare',
                   f'比較「{short(text.split(chr(10))[ln - 1])}」：{op.strip()} 換成 {new.strip()}')
    yield from drop_calls(path, text, m, RS_CALL)
    for hit in re.finditer(r'\?;', m):
        # `foo()?;` 整句拿掉由 drop-call 管；這裡不另外做。
        pass
    for hit in re.finditer(r'\b(true|false)\b', m):
        before = m[:hit.start()].rstrip()
        after = m[hit.end():].lstrip()
        if before.endswith(('return', '=>', '{', ';', 'Ok(', 'Some(', ':', '=')) and after[:1] in (';', ',', '}', ')'):
            new = 'false' if hit.group(1) == 'true' else 'true'
            ln = line_of(text, hit.start())
            yield make(path, text, hit.start(), hit.end(), new, 'return',
                       f'值「{short(text.split(chr(10))[ln - 1])}」：{hit.group(1)} 換成 {new}')
    for hit in re.finditer(r'\breturn (Err\()', m):
        end = statement_end(m, hit.start())
        if end >= 0:
            yield make(path, text, hit.start(), end + 1, '();', 'drop-throw', f'拿掉「{short(text[hit.start():end])}」')


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('lang', choices=['ts', 'rs'])
    ap.add_argument('--root', default='.')
    ap.add_argument('--outer', help='外層 repo 的 .claude/scripts（ts 需要）')
    ap.add_argument('-o', '--out', required=True)
    args = ap.parse_args()
    judgments_mod = None
    if args.lang == 'ts':
        sys.path.insert(0, args.outer)
        import mutate_judgments as judgments_mod
    found, seen = [], set()
    for path in (TS_FILES if args.lang == 'ts' else RS_FILES):
        text = Path(args.root, path).read_text()
        gen = ts_mutants(path, text, judgments_mod) if args.lang == 'ts' else rs_mutants(path, text)
        for x in gen:
            key = (path, x['start'], x['end'], x['text'])
            if key in seen or text[x['start']:x['end']] == x['text']:
                continue
            seen.add(key)
            x['original'] = text[x['start']:x['end']]
            found.append(x)
    found.sort(key=lambda x: (x['path'], x['start'], x['end'], x['text']))
    for i, x in enumerate(found):
        x['id'] = f'{args.lang}{i:04d}'
    Path(args.out).write_text(''.join(json.dumps(x, ensure_ascii=False) + '\n' for x in found))
    by: dict = {}
    for x in found:
        by[x['path'].rsplit('/src/', 1)[1]] = by.get(x['path'].rsplit('/src/', 1)[1], 0) + 1
    print(len(found), by)


if __name__ == '__main__':
    main()
