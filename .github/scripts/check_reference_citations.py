#!/usr/bin/env python3
"""引用 Cordis、rutis 的檔案與行號，在 `docs/ownership/provenance.json` 的 `refs` 固定的版本裡都存在。

    python3 .github/scripts/check_reference_citations.py
        離線檢查：拿 `docs/` 的引用對進版控的索引 `docs/ownership/reference-files.json`，不需要 clone。
    python3 .github/scripts/check_reference_citations.py --write --clone cordis=<路徑> --clone rutis=<路徑>
        從本機 clone 裡固定的版本重寫索引，再跑一次離線檢查。只讀 clone，不 fetch。

索引記 `sha` 與 `paths`：檔案記行數，資料夾記「資料夾」。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from dataclasses import dataclass
from pathlib import Path

from check_dsh_sources import git

ROOT = Path(__file__).resolve().parents[2]
INDEX = 'docs/ownership/reference-files.json'
PROVENANCE = 'docs/ownership/provenance.json'
KERNEL = 'docs/internals/kernel-semantics.md'
PROJECTS = ('cordis', 'rutis')
FOLDER = '資料夾'

FULL_SHA = re.compile(r'[0-9a-f]{40}')
RANGE = r'\d+(?:-\d+)?'
CITATION = re.compile(
    r'references/(?P<project>cordis|rutis)/(?P<path>\.?[A-Za-z0-9_][A-Za-z0-9_./-]*)'
    rf'(?::(?P<lines>{RANGE}(?:(?:[、,]\s*:?|`、`:){RANGE})*))?'
)
# 引用後面看起來還有行號，但 CITATION 沒讀到。放過去的話那幾行就沒人查。
# 出了反引號的數字要帶冒號或 `#` 才算行號；遇到括號、句號、直線或其他文字就停。
GAP = r'(?:[^\w（）()。|]|[至到及與和])'
UNREAD_LINES = re.compile(rf'(?:(?!`){GAP})*L?\d|{GAP}*[:：#]\s*L?\d')
# 路徑裡有 CITATION 不認的寫法：整處掃不到，或只讀到前面的資料夾。
UNREAD_PATH = re.compile(r'references/(?:cordis|rutis)/(?:\.\.?/|[A-Za-z0-9_./-]*(?:[@+{[]|(?<=/)[/*]))')
BARE_SHA = re.compile(
    r'references/(?P<project>cordis|rutis)(?!/\w)(?:\W|的)*(?P<sha>[0-9a-fA-F]{7,})(?![0-9A-Za-z_])'
)
SHORTHAND = re.compile(r'[\w./-]+\.(?:ts|rs):\d+')
CELL = re.compile(r'(?<!\\)\|')


class CitationError(Exception):
    pass


@dataclass(frozen=True)
class Citation:
    where: str
    project: str
    path: str
    ranges: tuple[tuple[int, int], ...] = ()


def read_json(root: Path, path: str) -> dict:
    try:
        data = json.loads((root / path).read_text(encoding='utf-8'))
    except (OSError, ValueError) as e:
        raise CitationError(f'讀不到 {path}：{e!r}') from e
    if not isinstance(data, dict):
        raise CitationError(f'{path} 要是一個物件。')
    return data


def load_refs(provenance: dict) -> dict[str, str]:
    refs = provenance.get('refs')
    if not isinstance(refs, dict) or set(refs) != set(PROJECTS):
        raise CitationError(f'{PROVENANCE} 的 refs 要剛好有 {"、".join(PROJECTS)}。')
    for project, sha in refs.items():
        if not isinstance(sha, str) or not FULL_SHA.fullmatch(sha):
            raise CitationError(f'{PROVENANCE} 的 refs.{project} 要是 40 位小寫十六進位：{sha}')
    return refs


def docs(root: Path) -> list[tuple[str, str]]:
    return [
        (p.relative_to(root).as_posix(), p.read_text(encoding='utf-8'))
        for p in sorted((root / 'docs').rglob('*.md'))
    ]


def parse_ranges(text: str | None) -> tuple[tuple[int, int], ...]:
    pairs = (r.split('-') for r in re.findall(RANGE, text or ''))
    return tuple((int(p[0]), int(p[-1])) for p in pairs)


def scan(path: str, text: str, refs: dict[str, str]) -> tuple[list[Citation], list[str]]:
    citations: list[Citation] = []
    errors: list[str] = []
    for number, line in enumerate(text.splitlines(), 1):
        where = f'{path}:{number}'
        for m in CITATION.finditer(line):
            # 句點與斜線可能是句尾或資料夾的寫法，不屬於路徑。
            citations.append(Citation(where, m['project'], m['path'].rstrip('./'), parse_ranges(m['lines'])))
            if UNREAD_LINES.match(line, m.end()):
                errors.append(f'{where}：{m[0]} 後面的行號認不得。寫成 `:行`、`:行-行`，多段用「、」接；不是行號就把引用放進反引號，或改用括號、換個寫法。')
        for m in UNREAD_PATH.finditer(line):
            errors.append(f'{where}：{m[0]} 這個路徑認不得。一處寫一個完整的路徑，不用 `//`、`./`、萬用字元或 `{{a,b}}`。')
        for m in BARE_SHA.finditer(line):
            if not refs[m['project']].startswith(m['sha'].lower()):
                errors.append(f'{where}：references/{m["project"]} 寫的 SHA 是 {m["sha"]}，refs 是 {refs[m["project"]]}。')
    return citations, errors


def provenance_citations(provenance: dict) -> list[Citation]:
    found: list[Citation] = []
    try:
        for i, entry in enumerate(provenance['entries'], 1):
            for place in entry['source_locations']:
                start, end = place['lines']
                found.append(Citation(f'{PROVENANCE} 第 {i} 筆', entry['source'], place['path'], ((int(start), int(end)),)))
    except (KeyError, TypeError, ValueError) as e:
        raise CitationError(f'{PROVENANCE} 的 source_locations 形狀不對：{e!r}') from e
    return found


def collect(root: Path, provenance: dict, refs: dict[str, str]) -> tuple[list[Citation], list[str]]:
    citations: list[Citation] = []
    errors: list[str] = []
    for path, text in docs(root):
        found, bad = scan(path, text, refs)
        citations += found
        errors += bad
    if not citations:
        raise CitationError('docs/ 底下一處 references/ 引用都沒掃到。')
    return citations + provenance_citations(provenance), errors


def index_problems(index: dict, refs: dict[str, str]) -> list[str]:
    if set(index) != set(PROJECTS):
        return [f'{INDEX} 要剛好有 {"、".join(PROJECTS)}。']
    errors: list[str] = []
    for project, entry in index.items():
        if not isinstance(entry, dict) or set(entry) != {'sha', 'paths'} or not isinstance(entry['paths'], dict):
            errors.append(f'{INDEX} 的 {project} 要剛好有 sha 與 paths。')
            continue
        if entry['sha'] != refs[project]:
            errors.append(f'{INDEX} 的 {project} 是 {entry["sha"]}，refs 是 {refs[project]}。用 --write 重寫。')
        for path, size in entry['paths'].items():
            if size != FOLDER and type(size) is not int:
                errors.append(f'{INDEX} 的 {project}/{path} 要是行數或「{FOLDER}」：{size}')
    return errors


def citation_problems(citation: Citation, index: dict) -> list[str]:
    if citation.project not in index:
        return [f'{citation.where}：不認得的來源專案 {citation.project}。']
    name = f'references/{citation.project}/{citation.path}'
    size = index[citation.project]['paths'].get(citation.path)
    if size is None:
        return [f'{citation.where}：{name} 不在索引裡。確認路徑沒寫錯，再用 --write 重寫 {INDEX}。']
    if size == FOLDER:
        return [f'{citation.where}：{name} 是資料夾，不能帶行號。'] if citation.ranges else []
    errors: list[str] = []
    for start, end in citation.ranges:
        if not 1 <= start <= end:
            errors.append(f'{citation.where}：{name}:{start}-{end} 的行號要從 1 起，而且起點不大於終點。')
        elif end > size:
            errors.append(f'{citation.where}：{name}:{start}-{end} 超過那個檔的 {size} 行。')
    return errors


def table_problems(text: str) -> list[str]:
    """內核文件的對照表裡，Cordis 與 rutis 兩欄的位置都要帶專案，才分得出不是 nexus 自己的檔。"""
    errors: list[str] = []
    columns: list[int] = []
    tables = 0
    for number, line in enumerate(text.splitlines(), 1):
        row = line.strip()
        if not row:
            columns = []
            continue
        # 列首的縮排與直線都可以省略，Markdown 照樣當成表格的列。
        cells = [c.strip() for c in CELL.split(row.removeprefix('|'))]
        if {'Cordis', 'rutis'} <= set(cells):
            columns = [cells.index('Cordis'), cells.index('rutis')]
            tables += 1
            continue
        for column in columns:
            rest = CITATION.sub('', cells[column]) if column < len(cells) else ''
            for short in SHORTHAND.findall(rest):
                errors.append(f'{KERNEL}:{number}：{short} 沒寫是哪個專案，改成 references/<專案>/<路徑>:<行>。')
    if not tables:
        errors.append(f'{KERNEL} 裡找不到有 Cordis、rutis 兩欄的對照表。')
    return errors


def check(root: Path) -> tuple[list[str], int]:
    provenance = read_json(root, PROVENANCE)
    refs = load_refs(provenance)
    citations, errors = collect(root, provenance, refs)
    try:
        errors += table_problems((root / KERNEL).read_text(encoding='utf-8'))
    except OSError as e:
        raise CitationError(f'讀不到 {KERNEL}：{e!r}') from e
    index = read_json(root, INDEX)
    broken = index_problems(index, refs)
    if broken:
        return errors + broken, len(citations)
    for citation in citations:
        errors += citation_problems(citation, index)
    cited = {(c.project, c.path) for c in citations}
    for project in PROJECTS:
        for path in index[project]['paths']:
            if (project, path) not in cited:
                errors.append(f'{INDEX} 的 {project}/{path} 已經沒人引用。用 --write 重寫。')
    return errors, len(citations)


def measure(clone: Path, sha: str, path: str) -> int | str:
    """`path` 在 `sha` 那個版本的行數；是資料夾就回「資料夾」。"""
    spec = f'{sha}:{path}'
    if git(clone, 'cat-file', '-t', spec).stdout.strip() == 'tree':
        return FOLDER
    shown = git(clone, 'show', '--no-textconv', spec)
    if shown.returncode != 0:
        raise CitationError(f'{sha[:8]} 沒有 {path}，或 clone 缺它的物件')
    text = shown.stdout
    return text.count('\n') + (1 if text and not text.endswith('\n') else 0)


def write_index(root: Path, clones: dict[str, Path]) -> None:
    provenance = read_json(root, PROVENANCE)
    refs = load_refs(provenance)
    for project in PROJECTS:
        if git(clones[project], 'cat-file', '-e', f'{refs[project]}^{{commit}}').returncode != 0:
            raise CitationError(f'{project} 的 clone 裡沒有 commit {refs[project]}。')
    citations, _ = collect(root, provenance, refs)
    index = {project: {'sha': refs[project], 'paths': {}} for project in PROJECTS}
    missing: list[str] = []
    for citation in sorted(citations, key=lambda c: (c.project, c.path)):
        project, path = citation.project, citation.path
        if project not in index:
            raise CitationError(f'{citation.where}：不認得的來源專案 {project}。')
        if path in index[project]['paths']:
            continue
        try:
            index[project]['paths'][path] = measure(clones[project], refs[project], path)
        except CitationError as e:
            missing.append(f'{citation.where}：{project} {e}')
    if missing:
        raise CitationError('\n'.join(missing))
    (root / INDEX).write_text(json.dumps(index, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def parse_clones(values: list[str]) -> dict[str, Path]:
    clones = {name: Path(path) for name, _, path in (v.partition('=') for v in values) if path}
    if len(values) != len(PROJECTS) or set(clones) != set(PROJECTS):
        raise CitationError('--write 要帶 --clone cordis=<路徑> 與 --clone rutis=<路徑> 各一次。')
    return clones


def main(argv: list[str] | None = None, root: Path = ROOT) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--write', action='store_true', help='從本機 clone 重寫索引')
    parser.add_argument('--clone', action='append', default=[], metavar='專案=路徑', help='搭配 --write')
    args = parser.parse_args(argv)
    if args.clone and not args.write:
        parser.error('--clone 要跟 --write 一起用。')
    try:
        if args.write:
            write_index(root, parse_clones(args.clone))
        errors, count = check(root)
    except CitationError as e:
        errors, count = str(e).splitlines(), 0
    for error in errors:
        print(f'::error::{error}')
    if errors:
        return 1
    print(f'參考實作的引用通過：{count} 處。')
    return 0


if __name__ == '__main__':
    sys.exit(main())
