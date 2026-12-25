#!/usr/bin/env python3
"""上游出處清單：`docs/ownership/upstream-sources.json`。

`--check` 只查清單本身（形狀、每個 nexus 路徑都還在）。`--clone <本機 clone>` 另外列出每一列從記錄的
commit 之後動到那個上游路徑的 commit。只讀 clone，不 fetch。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DATA = 'docs/ownership/upstream-sources.json'
KEYS = {'nexus', 'source', 'sha', 'mode'}
MODES = ('照搬', '改寫')
UNKNOWN = '未知'
SHA = re.compile(r'[0-9a-f]{7,40}')
LINE_SUFFIX = re.compile(r':\d+')


class SourcesError(Exception):
    pass


def load(root: Path) -> list[dict[str, str]]:
    try:
        rows = json.loads((root / DATA).read_text(encoding='utf-8'))['rows']
    except (OSError, ValueError, KeyError, TypeError) as e:
        raise SourcesError(f'讀不到 {DATA}：{e!r}') from e
    if not isinstance(rows, list) or not rows:
        raise SourcesError(f'{DATA} 的 rows 要是非空陣列。')
    return rows


def problems(root: Path, rows: list[dict[str, str]]) -> list[str]:
    errors: list[str] = []
    seen: set[tuple[str, str, str]] = set()
    for i, row in enumerate(rows):
        if not isinstance(row, dict) or set(row) != KEYS or not all(isinstance(v, str) and v for v in row.values()):
            errors.append(f'第 {i + 1} 列要剛好有 {sorted(KEYS)} 四格非空字串。')
            continue
        nexus, source, sha, mode = row['nexus'], row['source'], row['sha'], row['mode']
        if nexus.startswith('/') or '..' in nexus.split('/'):
            errors.append(f'{nexus}：nexus 路徑要寫 repo 根起算、不能指到 repo 外。')
        elif not (root / nexus).is_file():
            errors.append(f'{nexus}：清單上的 nexus 路徑不存在。檔搬走或刪掉時，同一張 PR 改清單。')
        if source.startswith(('/', ':', '-')) or '..' in source.split('/') or LINE_SUFFIX.search(source):
            errors.append(f'{nexus}：上游路徑要寫 repo 根起算、不帶行號：{source}')
        if sha != UNKNOWN and not SHA.fullmatch(sha):
            errors.append(f'{nexus}：sha 要是 7 到 40 位小寫十六進位或「{UNKNOWN}」：{sha}')
        if mode not in MODES:
            errors.append(f'{nexus}：搬法只能是 {"／".join(MODES)}：{mode}')
        if (nexus, source, sha) in seen:
            errors.append(f'{nexus}：同一個上游路徑與 sha 列了兩次：{source}')
        seen.add((nexus, source, sha))
    return errors


def git(clone: Path, *args: str) -> subprocess.CompletedProcess[str]:
    env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
    # 部分 clone 缺物件時 git 會自己向遠端抓；關掉，缺就失敗。
    env['GIT_NO_LAZY_FETCH'] = '1'
    # `source` 照字面比，`[id]` 這種目錄名不當萬用字元。
    cmd = ['git', '--literal-pathspecs', '-C', str(clone), *args]
    out = subprocess.run(cmd, capture_output=True, env=env)
    # 不用 text=True：它會把標題裡的 `\r` 當成換行。
    return subprocess.CompletedProcess(cmd, out.returncode, out.stdout.decode(errors='replace'), out.stderr.decode(errors='replace'))


def resolve(clone: Path, rev: str) -> str | None:
    out = git(clone, 'rev-parse', '--verify', '--quiet', '--end-of-options', f'{rev}^{{commit}}')
    return out.stdout.strip() if out.returncode == 0 else None


def lag(clone: Path, head: str, source: str, sha: str) -> list[tuple[str, str]]:
    """`sha` 之後、到 `head` 為止動到 `source` 的 commit，新的在前。"""
    base = resolve(clone, sha)
    if base is None:
        raise SourcesError(f'clone 裡沒有 commit {sha}')
    # ls-tree 只看 tree，缺 blob 的部分 clone 也比得出來。
    if not git(clone, 'ls-tree', '--name-only', base, '--', source).stdout:
        raise SourcesError(f'{sha} 沒有這個路徑，或 clone 缺它的物件')
    # 使用者的 log.showSignature 會在每筆前面多印簽章行。
    out = git(clone, 'log', '-z', '--no-show-signature', '--format=%h%x09%s', f'{base}..{head}', '--', source)
    if out.returncode != 0:
        raise SourcesError(out.stderr.strip())
    return [tuple(entry.split('\t', 1)) for entry in out.stdout.split('\0') if entry]


def cell(text: str) -> str:
    return text.replace('\r', ' ').replace('|', '\\|')


def report(rows: list[dict[str, str]], clone: Path, rev: str) -> tuple[str, bool]:
    """回傳（markdown 表, 有沒有比不出來的列）。"""
    head = resolve(clone, rev)
    if head is None:
        raise SourcesError(f'{clone} 不是 git clone，或裡面沒有 {rev}。')
    if git(clone, 'rev-parse', '--is-shallow-repository').stdout.strip() == 'true':
        raise SourcesError(f'{clone} 是淺層 clone，落後數會少算。先在 clone 裡 `git fetch --unshallow`。')
    behind, broken = [], []
    current = unknown = 0
    for row in rows:
        nexus, source, sha = row['nexus'], row['source'], row['sha']
        if UNKNOWN in (source, sha):
            unknown += 1
            continue
        try:
            commits = lag(clone, head, source, sha)
        except SourcesError as e:
            broken.append(f'| {cell(nexus)} | {cell(source)} | {sha} | {cell(str(e))} |')
            continue
        if not commits:
            current += 1
            continue
        titles = '<br>'.join(f'{h} {cell(s)}' for h, s in commits)
        behind.append(f'| {cell(nexus)} | {cell(source)} | {sha} | {len(commits)} | {titles} |')
    lines = [
        f'對 {head[:9]}：{len(rows)} 列，落後 {len(behind)}、沒落後 {current}、'
        f'路徑或 sha 未知而沒比 {unknown}、比不出來 {len(broken)}。'
    ]
    if behind:
        lines += ['', '| nexus | 上游路徑 | sha | 落後 | commit |', '| --- | --- | --- | --- | --- |', *behind]
    if broken:
        lines += ['', '| nexus | 上游路徑 | sha | 比不出來的原因 |', '| --- | --- | --- | --- |', *broken]
    return '\n'.join(lines), bool(broken)


def main(argv: list[str] | None = None, root: Path = ROOT) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--check', action='store_true', help='只查清單本身')
    mode.add_argument('--clone', type=Path, help='上游的本機 clone')
    parser.add_argument('--rev', default='HEAD', help='比到 clone 的哪個版本（預設 HEAD）')
    args = parser.parse_args(argv)
    try:
        rows = load(root)
        errors = problems(root, rows)
        if errors:
            for e in errors:
                print(f'::error::{e}')
            return 1
        if args.check:
            print(f'上游出處清單通過：{len(rows)} 列。')
            return 0
        table, broken = report(rows, args.clone, args.rev)
    except SourcesError as e:
        print(f'::error::{e}')
        return 1
    print(table)
    return 1 if broken else 0


if __name__ == '__main__':
    sys.exit(main())
