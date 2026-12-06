from __future__ import annotations

import subprocess
from pathlib import Path


def write(root: Path, files: dict[str, str]) -> list[str]:
    for path, text in files.items():
        p = root / path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding='utf-8')
    return list(files)


def git(root: Path, *args: str) -> str:
    out = subprocess.run(
        ['git', '-c', 'user.name=t', '-c', 'user.email=t@t', *args],
        cwd=root, capture_output=True, text=True, check=True,
    )
    return out.stdout.strip()


def commit(root: Path, files: dict[str, str | None], message: str = 'c') -> str:
    for path, text in files.items():
        if text is None:
            git(root, 'rm', '-q', path)
            continue
        write(root, {path: text})
        git(root, 'add', path)
    git(root, 'commit', '-q', '--allow-empty', '-m', message)
    return git(root, 'rev-parse', 'HEAD')
