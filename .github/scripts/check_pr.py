"""檢查 PR 標題與內文格式。規範見 docs/development/contributing.md。

標題與內文是外部輸入，一律從環境變數讀取，不經 shell 展開。
"""

from __future__ import annotations

import os
import re
import subprocess
import sys

from check_personal_paths import text_violations

TYPES = ('feat', 'fix', 'refactor', 'perf', 'test', 'docs', 'ci', 'chore', 'release')

# Dependabot 的 PR 標題由 GitHub 產生（例如 Bump vite from 7.1.12 to 7.1.13），
# 不可能符合中文描述規範，而 ruleset 的 bypass_actors 為空，無人能繞過 gate。
# 不豁免的話 security 更新與 .github/dependabot.yml 的版本更新會全部卡死在紅燈。
BOT_ACTORS = ('dependabot[bot]',)

TITLE_RE = re.compile(r'^(?:%s): (.+)$' % '|'.join(TYPES))
CJK_RE = re.compile(r'[一-鿿]')

# 只擋整句都是填充詞的描述。帶了具體資訊的長描述不受影響。
VAGUE_RE = re.compile(
    r'^(更新|修改|調整|優化|修正|重構|整理|處理)(了)?'
    r'(一下|一些|些許|部分|若干)?(的)?'
    r'(程式碼|內容|檔案|東西|問題|設定|地方|bug|BUG)*$'
)

MIN_LEN, MAX_LEN = 8, 50
REQUIRED_SECTIONS = ('## 變更內容', '## 驗證方式')

REQUEST_BASELINE_DIR = 'harness/apps/harness/src/fixtures/request-baseline/'
REQUEST_BASELINE_DOCS = frozenset({'README.md'})
REQUEST_BASELINE_HEADING = '## 基準檔變更'
FENCE_RE = re.compile(r' {0,3}(`{3,}|~{3,})')

errors: list[str] = []


def fail(message: str, hint: str = '') -> None:
    errors.append(message if not hint else f'{message}\n{hint}')


def check_title(title: str) -> None:
    match = TITLE_RE.match(title)
    if not match:
        fail(
            f'PR 標題不符格式：{title}',
            f'格式為 <type>: <中文描述>，type 可用：{"、".join(TYPES)}',
        )
        return

    desc = match.group(1).strip()
    stripped = re.sub(r'[\s，。、,.!?！？]', '', desc)

    if len(desc) < MIN_LEN:
        fail(f'描述只有 {len(desc)} 字，至少要 {MIN_LEN} 字：{desc}')
    if len(desc) > MAX_LEN:
        fail(f'描述有 {len(desc)} 字，最多 {MAX_LEN} 字：{desc}')
    if not CJK_RE.search(desc):
        fail(f'描述要有中文：{desc}', '套件名、指令名保留原文即可，整句英文不行。')
    if VAGUE_RE.match(stripped):
        fail(f'描述沒有資訊量：{desc}', '寫「做了什麼」，不要只寫「更新」「調整」。')


def check_body(body: str) -> None:
    missing = [s for s in REQUIRED_SECTIONS if s not in body]
    if missing:
        fail(
            f'develop → main 的 PR 內文缺少段落：{"、".join(missing)}',
            '這種 PR 的內文會成為 main 上的 commit message，見 docs/development/contributing.md〈PR 內文〉',
        )


def check_personal_paths(body: str) -> None:
    for violation in text_violations(body, 'PR 內文'):
        fail(violation, '規則與佔位名清單見 .github/scripts/check_personal_paths.py，docs/development/contributing.md〈PR 內文〉。')


def code_lines(lines: list[str]) -> list[bool]:
    fence = ''
    flags = []
    for line in lines:
        mark = FENCE_RE.match(line)
        if not fence:
            flags.append(bool(mark))
            if mark:
                fence = mark.group(1)
        else:
            flags.append(True)
            if mark and mark.group(1).startswith(fence) and not line[mark.end():].strip():
                fence = ''
    return flags


def section(body: str, heading: str) -> str | None:
    lines = body.splitlines()
    prose = [not code for code in code_lines(lines)]
    for start, line in enumerate(lines):
        if prose[start] and line.strip() == heading:
            end = next((i for i in range(start + 1, len(lines)) if prose[i] and re.match(r'#{1,2} ', lines[i])), len(lines))
            return '\n'.join(lines[start + 1:end])
    return None


def check_request_baseline(changed: list[str], body: str) -> None:
    touched = [
        path.removeprefix(REQUEST_BASELINE_DIR)
        for path in changed
        if path.startswith(REQUEST_BASELINE_DIR)
        and path.removeprefix(REQUEST_BASELINE_DIR) not in REQUEST_BASELINE_DOCS
    ]
    text = section(body, REQUEST_BASELINE_HEADING)
    missing = touched if text is None else [name for name in touched if f'`{name}`' not in text]
    if not missing:
        return
    where = f'內文沒有 {REQUEST_BASELINE_HEADING} 一節' if text is None else f'{REQUEST_BASELINE_HEADING} 一節沒點名'
    fail(
        f'動到請求基準檔，{where}：{"、".join(missing)}',
        f'在內文加 {REQUEST_BASELINE_HEADING} 一節，逐一用反引號寫出動到的檔（{REQUEST_BASELINE_DIR} 底下的相對路徑，例如 `_tools.json`）與為什麼變；'
        '規則見 docs/development/contributing.md〈PR 內文〉。改內文不會重跑 CI，改完要推一個 commit。',
    )


def changed_files(base: str) -> list[str] | None:
    result = subprocess.run(
        ['git', 'diff', '--no-renames', '-z', '--name-only', f'origin/{base}...HEAD'],
        capture_output=True, text=True, encoding='utf-8',
    )
    if result.returncode != 0:
        return None
    return result.stdout.split('\0')[:-1]


def main() -> int:
    actor = os.environ.get('ACTOR', '')
    if actor in BOT_ACTORS:
        print(f'PR 由 {actor} 開啟，略過標題格式檢查。')
    else:
        check_title(os.environ.get('TITLE', ''))

    body = os.environ.get('BODY') or ''
    base = os.environ.get('BASE', '')
    if base == 'main':
        check_body(body)
    else:
        changed = changed_files(base)
        if changed is None:
            fail(f'算不出 origin/{base}...HEAD 的異動檔，判不了這張 PR 有沒有動到請求基準檔', '這支要在 checkout 帶 fetch-depth: 0、且已 fetch base 分支的工作目錄跑。')
        else:
            check_request_baseline(changed, body)
    check_personal_paths(body)

    for error in errors:
        head, _, rest = error.partition('\n')
        print(f'::error::{head}')
        if rest:
            print(rest)

    if errors:
        return 1

    print('標題與內文格式通過。')
    return 0


if __name__ == '__main__':
    sys.exit(main())
