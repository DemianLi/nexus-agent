"""官方映像在 CI 上跑驗證腳本（#4152）：ci.yml 的 packed-install 用它。

    docker_check.py dockerfile <目錄>    把 harness/deploy/Dockerfile 原樣放進 <目錄>/Dockerfile

CI 建的映像就是文件叫人用的那一份，不另寫一份。
"""

from __future__ import annotations

import shutil
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DOCKERFILE = ROOT / 'harness' / 'deploy' / 'Dockerfile'


def main(argv: list[str]) -> int:
    if len(argv) != 2 or argv[0] != 'dockerfile':
        print(__doc__, file=sys.stderr)
        return 2
    out = Path(argv[1])
    out.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(DOCKERFILE, out / 'Dockerfile')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
