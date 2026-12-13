"""擋沒撤掉的 e2e 診斷改動（#4094）。e2e 只在合併後完整一輪跑，診斷改動合進去之後那一輪照樣綠，只是少跑了。

擋兩件事：
- 探針：`web/e2e/` 底下名字以 `zz-probe` 開頭的檔或資料夾；`.github/workflows/` 與 `.github/actions/` 的 YAML 裡出現 `zz-probe`。
- 認分支名的條件：同一批 YAML 裡，PR 的來源分支（`github.head_ref`、`github.event.pull_request.head.ref`）跟字串字面值比較
  （`==`、`!=`、`startsWith`、`endsWith`、`contains`）。

不擋：
- 跟長駐分支 `develop`、`main` 比。
- 不做比較的取值（`HEAD_REF: ${{ github.head_ref }}`、`github.head_ref || github.ref`），之後在 shell 裡比的也看不到。
- 目的分支與推送的 ref（`github.base_ref`、`github.ref`、`github.ref_name`）。
- 整行註解。
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

from project_paths import tracked

ROOT = Path(__file__).resolve().parents[2]
CI_YAML_RE = re.compile(r'^\.github/(workflows|actions)/.*\.ya?ml$')
PROBE_FILE_RE = re.compile(r'^web/e2e/(.*/)?zz-probe')
PROBE_TEXT_RE = re.compile(r'zz-probe')
LONG_LIVED = frozenset({'develop', 'main'})
_REF = r'github\.(?:head_ref|event\.pull_request\.head\.ref)\b'
_LITERAL = r"'([^']*)'"
BRANCH_RES = [
    re.compile(rx)
    for rx in (
        rf'{_REF}\s*[=!]=\s*{_LITERAL}',
        rf'{_LITERAL}\s*[=!]=\s*{_REF}',
        rf'(?:startsWith|endsWith|contains)\(\s*{_REF}\s*,\s*{_LITERAL}',
    )
]


def text_violations(path: str, text: str) -> list[tuple[int, str]]:
    """回傳 `(行號, 理由)`。整行註解先清成空行，行號不變；比較式可以跨行。"""
    body = '\n'.join('' if line.lstrip().startswith('#') else line for line in text.split('\n'))
    line_of = lambda match: body.count('\n', 0, match.start()) + 1
    found = [(line_of(m), '跑探針') for m in PROBE_TEXT_RE.finditer(body)]
    for rx in BRANCH_RES:
        found += [(line_of(m), f'認分支名 `{m[1]}` 的條件') for m in rx.finditer(body) if m[1] not in LONG_LIVED]
    return sorted(found)


def violations(root: Path, paths: list[str]) -> list[tuple[str, int, str]]:
    found = [(path, 1, '診斷用的探針檔') for path in paths if PROBE_FILE_RE.search(path)]
    for path in paths:
        if CI_YAML_RE.search(path):
            text = (root / path).read_text(encoding='utf-8')
            found += [(path, line, why) for line, why in text_violations(path, text)]
    return found


def main(root: Path = ROOT) -> int:
    found = violations(root, tracked(root))
    for path, line, why in found:
        print(f'::error file={path},line={line}::{path}:{line} {why}。診斷改動合併前要撤掉（#4094）。')
    if found:
        print(f'{len(found)} 處診斷改動沒撤。')
        return 1
    print('沒有探針檔，workflow 與 action 裡也沒有探針或認分支名的條件。')
    return 0


if __name__ == '__main__':
    sys.exit(main())
