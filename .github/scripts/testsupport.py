"""測試共用的暫存檔案樹。"""

from __future__ import annotations

from pathlib import Path


def write(root: Path, files: dict[str, str]) -> list[str]:
    for path, text in files.items():
        p = root / path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding='utf-8')
    return list(files)
