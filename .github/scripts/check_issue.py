#!/usr/bin/env python3
"""issue 正文的格式檢查；`.github/workflows/issue-format.yml` 用它標出格式不對的卡。

匯入時不做任何事，只用標準函式庫，Python 3.9 可以匯入。
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Callable, NamedTuple

LABEL = 'format-invalid'
# 認自己的留言：固定標記加上作者，兩個都對才動。
COMMENT_MARKER = '<!-- check-issue -->'
BOT = 'github-actions[bot]'
PAGE = 100
# 留言裡引用的行數與每行字數上限；正文是外部輸入，不能讓留言超過 GitHub 的長度上限。
QUOTED_LINES = 50
QUOTED_WIDTH = 200

# (段落, 必寫, 寫什麼)，照順序。
SECTIONS = (
    ('Why', True, '遇到什麼、為什麼要做，附現況與證據；修 bug 的重現步驟也在這裡'),
    ('What to change', True, '決定好的做法'),
    ('Scope', False, '不做什麼、依哪張卡、排在誰後面、派工條件'),
    ('Tradeoffs', False, '沒選的做法與理由、已拍板的取捨'),
    ('Acceptance', True, '逐項可勾、寫得出怎麼驗的完成條件'),
    ('Fail if', True, '出現就判 FAIL 的情況'),
)

RULES = f'''格式：二級標題（## 開頭）只有下面六個，照順序、各至多一次、不留空，內文用中文；要再分就用 ###。
必寫的還沒有內容就寫「待補」。

{chr(10).join(f"  ## {name}（{'必寫' if required else '沒有就省略'}）：{what}" for name, required, what in SECTIONS)}'''

DESCRIPTION = f'''判斷 issue 正文的格式。

開卡前用 --body-file <檔> 查草稿，不連 GitHub：格式不對 1，對 0，檔案讀不到 2。
--sync <卡號> 給 workflow 用（要 gh 與 --repo）：開著的卡格式不對就貼 {LABEL} 標籤並留言，改對了收回；
檢查本身出錯才是非 0。

{RULES}'''

# 樣式要在整份長正文上跑得快，test_check_issue.py 有耗時測試。
# H2 只吃去掉行尾空白的行。
H2 = re.compile(r' {0,3}##(?:[ \t]+(.*?))?(?:(?<![ \t])[ \t]+#+)?$')
ANY_HEADING = re.compile(r' {0,3}#{1,6}(?:[ \t]|$)')
OPENING = re.compile(r'(`{3,}(?!.*`)|~{3,})')
MARKER = re.compile(r'(?:[-*+]|\d{1,9}[.)])(?=\s|$)')
# 圍欄那一行前面可以有的東西：引用記號與同一行的空白。
PREFIX = r'^(?:[^\S\n]|>)*'


def normalize(body: str | None) -> list[str]:
    text = '\n'.join((body or '').splitlines())
    spans = rf'<!--.*?-->|{PREFIX}(```|~~~).*?{PREFIX}\1|`[^`\n]*`'
    for found in reversed(list(re.finditer(spans, text, flags=re.S | re.M))):
        if found[0].startswith('<!--'):
            text = text[:found.start()] + '\n' * found[0].count('\n') + text[found.end():]
    return text.split('\n')


def rule_starts(line: str) -> range:
    """分隔線（`- - -`、`***`）可以從哪些位置起算；那些位置的記號不是清單記號。"""
    text = line.rstrip()
    mark = text[-1:]
    if mark not in ('-', '*'):
        return range(0)
    start, third, count = len(text), -1, 0
    while start and (text[start - 1] == mark or text[start - 1].isspace()):
        start -= 1
        if text[start] == mark:
            count += 1
            if count == 3:
                third = start
    return range(start, third + 1)


def fenced(lines: list[str]) -> set[int]:
    """程式碼區塊的行號，連圍欄那兩行。縮排、清單與收尾照 CommonMark。"""
    opened, items, found = '', [0], set()
    for at, line in enumerate(lines):
        line = line.expandtabs(4)
        text = line.lstrip()
        column = len(line) - len(text)
        if opened and (not text or column >= items[-1]):
            found.add(at)
            if column < items[-1] + 4 and text.startswith(opened) and not text.strip(opened[0] + ' '):
                opened = ''
            continue
        opened = ''
        while text and column < items[-1]:
            items.pop()
        rules = rule_starts(line)
        while column < items[-1] + 4 and column not in rules and (m := MARKER.match(text)):
            rest = text[m.end():].lstrip()
            space = len(text) - m.end() - len(rest)
            items.append(column + m.end() + (space if rest and space < 5 else 1))
            column, text = column + m.end() + space, rest
        if column < items[-1] + 4 and (m := OPENING.match(text)):
            found.add(at)
            opened = m[1]
    return found


class Section(NamedTuple):
    at: int
    name: str
    body: list[int]


def parse(body: str | None) -> tuple[list[str], set[int], list[Section]]:
    """(行, 程式碼區塊的行號, 二級標題各自的段落)。段落的行不含空行、署名行與小標。"""
    lines = normalize(body)
    code = fenced(lines)
    heads = [(at, m[1] or '') for at, line in enumerate(lines) if at not in code and (m := H2.match(line.rstrip(' \t')))]
    ends = [at for at, _ in heads[1:]] + [len(lines)]
    return lines, code, [
        Section(at, name, [x for x in range(at + 1, end) if lines[x].strip() and 'Generated with' not in lines[x]
                           and (x in code or not ANY_HEADING.match(lines[x]))])
        for (at, name), end in zip(heads, ends)]


def layout(body: str | None) -> list[str]:
    """格式不對的地方；空清單就是對的。"""
    _, _, sections = parse(body)
    names = [name for name, _, _ in SECTIONS]
    found = [f'格式：第 {x.at + 1} 行「## {x.name}」不在六段裡（見 check_issue.py -h）' for x in sections if x.name not in names]
    known = [x.name for x in sections if x.name in names]
    found += [f'格式：缺「## {name}」' for name, required, _ in SECTIONS if required and name not in known]
    if known != [name for name in names if name in known]:
        found.append(f'格式：六段各至多一次，順序是 {"、".join(names)}；實際是 {"、".join(known)}')
    found += [f'格式：第 {x.at + 1} 行「## {x.name}」沒有內容，寫上或整段刪掉' for x in sections if x.name in names and not x.body]
    return found


def quote(lines: list[str]) -> str:
    """整段放進程式碼區塊：裡面的 @、連結、HTML 與 Markdown 都不生效。圍欄比內容裡最長的一串反引號長。"""
    shown = [x if len(x) <= QUOTED_WIDTH else x[:QUOTED_WIDTH] + '…' for x in lines[:QUOTED_LINES]]
    if len(lines) > QUOTED_LINES:
        shown.append(f'另有 {len(lines) - QUOTED_LINES} 行沒列')
    text = '\n'.join(shown)
    fence = '`' * max([3] + [len(run) + 1 for run in re.findall(r'`+', text)])
    return f'{fence}text\n{text}\n{fence}'


def comment_body(found: list[str]) -> str:
    return (f'{COMMENT_MARKER}\n這張卡的正文格式不對：\n\n{quote(found)}\n\n'
            '規則用 `python3 .github/scripts/check_issue.py -h` 看。改好正文存檔就會重查，改對了這則留言與標籤會收掉。')


def gh(method: str, path: str, payload: dict | None = None):
    args = ['gh', 'api', '--method', method, path]
    if payload is not None:
        args += ['--input', '-']
    done = subprocess.run(args, input=None if payload is None else json.dumps(payload),
                          capture_output=True, text=True)
    if done.returncode:
        raise RuntimeError(f'gh api {method} {path} 失敗：{done.stderr.strip()}')
    return json.loads(done.stdout) if done.stdout.strip() else None


def read_all(run: Callable, path: str) -> list[dict]:
    found: list[dict] = []
    page = 1
    while True:
        batch = run('GET', f'{path}?per_page={PAGE}&page={page}')
        found += batch
        if len(batch) < PAGE:
            return found
        page += 1


def sync(number: int, repo: str, run: Callable) -> str:
    """讓卡上的標籤與留言符合當下的正文，回傳做了什麼。已經符合的不寫。"""
    base = f'repos/{repo}/issues'
    issue = run('GET', f'{base}/{number}')
    if 'pull_request' in issue or issue['state'] != 'open':
        return f'#{number} 不是開著的 issue，不處理'
    found = layout(issue['body'])
    labeled = any(x['name'] == LABEL for x in read_all(run, f'{base}/{number}/labels'))
    own = [x for x in read_all(run, f'{base}/{number}/comments')
           if (x['user'] or {}).get('login') == BOT and (x['body'] or '').startswith(COMMENT_MARKER)]
    if found:
        if not labeled:
            run('POST', f'{base}/{number}/labels', {'labels': [LABEL]})
        text = comment_body(found)
        if not own:
            run('POST', f'{base}/{number}/comments', {'body': text})
        elif own[0]['body'].replace('\r\n', '\n') != text:
            run('PATCH', f"{base}/comments/{own[0]['id']}", {'body': text})
        extra = own[1:]
    else:
        if labeled:
            run('DELETE', f'{base}/{number}/labels/{LABEL}')
        extra = own
    for comment in extra:
        run('DELETE', f"{base}/comments/{comment['id']}")
    return f'#{number} ' + (f'格式不對 {len(found)} 處' if found else '格式沒有問題')


def main(argv: list[str] | None = None, run: Callable = gh) -> int:
    parser = argparse.ArgumentParser(description=DESCRIPTION, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--body-file', type=Path, metavar='檔', help='查草稿檔的正文')
    mode.add_argument('--sync', type=int, metavar='卡號', help='照當下的正文貼或收標籤與留言')
    parser.add_argument('--repo', metavar='owner/name', help='--sync 要給')
    args = parser.parse_args(argv)
    if args.body_file:
        try:
            body = args.body_file.read_text(encoding='utf-8')
        except (OSError, ValueError) as error:
            print(f'check_issue: 讀不到 {args.body_file}：{error}', file=sys.stderr)
            return 2
        found = layout(body)
        for line in found or ['格式沒有問題']:
            print(line)
        return 1 if found else 0
    if not args.repo:
        parser.error('--sync 要加 --repo')
    print(sync(args.sync, args.repo, run))
    return 0


if __name__ == '__main__':
    sys.exit(main())
