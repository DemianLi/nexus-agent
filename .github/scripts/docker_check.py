"""官方映像在 CI 上跑驗證腳本（#4152）：ci.yml 的 packed-install 用它。

    docker_check.py dockerfile <目錄>    把 docs/operations.md〈在 Docker 裡跑〉的 Dockerfile 原樣寫進 <目錄>/Dockerfile

CI 建的映像就是文件裡那一份：抽出來建，不另寫一份。那一節要剛好一段 dockerfile，多了少了都停下。
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
OPERATIONS = ROOT / 'docs' / 'operations.md'
SECTION = '## 在 Docker 裡跑'


def dockerfile_from_docs(text: str) -> str:
    """〈在 Docker 裡跑〉那一節唯一一段 ```dockerfile 的內容。"""
    start = text.find(f'\n{SECTION}\n')
    if start == -1:
        raise ValueError(f'找不到〈{SECTION[3:]}〉那一節')
    rest = text[start + 1 + len(SECTION):]
    end = re.search(r'^## ', rest, re.MULTILINE)
    section = rest if end is None else rest[: end.start()]
    blocks = re.findall(r'^```dockerfile\n(.*?)^```$', section, re.MULTILINE | re.DOTALL)
    if len(blocks) != 1:
        raise ValueError(f'〈{SECTION[3:]}〉要剛好一段 dockerfile，實際 {len(blocks)} 段')
    return blocks[0]


def main(argv: list[str]) -> int:
    if len(argv) != 2 or argv[0] != 'dockerfile':
        print(__doc__, file=sys.stderr)
        return 2
    out = Path(argv[1])
    out.mkdir(parents=True, exist_ok=True)
    (out / 'Dockerfile').write_text(dockerfile_from_docs(OPERATIONS.read_text(encoding='utf-8')), encoding='utf-8')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
