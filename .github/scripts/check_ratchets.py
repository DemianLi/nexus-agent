from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from project_paths import canonical, tracked  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
BASELINE_DIR = '.github/ratchets'
LEGACY_BASELINE = '.github/ratchets.json'
SCRIPT = '.github/scripts/check_ratchets.py'
REGULAR_MODES = ('100644', '100755')
EXTENSIONS = ('.ts', '.tsx', '.js', '.mjs', '.cjs', '.rs', '.py', '.sh', '.yml', '.yaml', '.css', '.toml')
EXCLUDED_PREFIXES = ('references/', 'vendor/', 'apps/web/src/vendor/', 'docs/')
EXCLUDED_PARTS = ('/fixtures/', '/__snapshots__/')
EXEMPT = {'.github/scripts/check_ratchets.py', '.github/scripts/test_check_ratchets.py'}

DSH = re.compile(r'(?i)(?<![a-z0-9_])dsh(?![a-z0-9_])|deepseek[-_ ]?harness')
COMMENT_OR_INLINE_SLASHES = re.compile(r'^\s*(?://|/\*|\*|#)|\s//\s')
NARRATIVE = re.compile(r'這張 ?PR|這張卡|本 ?PR|原本寫|(?<!還)原先')
CORDIS_IMPORT = re.compile(
    r"""(?:\bfrom|\bimport\s*\(?|\brequire\s*\(|\bdeclare\s+module)\s*['"]@nexus/cordis(?:[-/][^'"]*)?['"]"""
)
SCRIPT_SOURCES = ('.ts', '.tsx', '.js', '.mjs', '.cjs')
TEST_FILE = re.compile(r'\.(?:test|fixture)\.[cm]?[jt]sx?$')


def imports_cordis(path: str, text: str) -> bool:
    if not path.startswith('harness/') or not path.endswith(SCRIPT_SOURCES) or TEST_FILE.search(path):
        return False
    return any(
        CORDIS_IMPORT.search(line) for line in text.split('\n') if not line.lstrip().startswith(('*', '//', '/*'))
    )


def reference_lines(text: str) -> int:
    return sum(1 for line in text.split('\n') if DSH.search(line))


# 行程內起服務的測試：清單在這個檔，一檔一筆 `"路徑": "理由"`；改名（原檔不在了）寫成 `{"reason": 理由, "from": base 清單上已經拿掉的那一筆}`。
SERVE_LIST = '.github/serve-in-process-tests.json'
SERVE_DIR = 'apps/harness/'
SERVE_ENTRY = re.compile(
    r'\b(?:runServe|startServeUnderTest|startScriptedServe|runServePhases|runServeDriver|startReplayServe|refreshScenario'
    r'|startBenchServe|startEmbedServe(?:From)?|startMeasuredServe(?:From)?|runEmbedEval'
    r'|startServeComposition|serveMain|EMBED_SERVE_ENTRY|MEASURED_SERVE_ENTRY|serveEntryArgv)\b'
)
# `per-thread.fixture` 的 `start` 收 `single`：起行程內那一台。
SERVE_SINGLE = re.compile(r'''\bsingle\b\s*[:,}]|['"]single['"]\s*:''')
SERVE_SINGLE_OWNER = re.compile(r'per-thread\.fixture')
# 起行程內那一台的子行程入口與 fixture，用檔名引用，寫在字串裡。
SERVE_MODULE = re.compile(r'serve-in-process|checkpoint-depth-cold\.fixture|serve-composition\.fixture')
# 入口自己、包一層的 fixture、產品與量測工具。不在這裡也不在清單上的檔用到入口就紅，所以新包一層的 fixture 也擋得住。
SERVE_ENTRY_OWNERS = frozenset(f'{SERVE_DIR}{name}' for name in (
    'bench/bench-serve.ts',
    'src/checkpoint-depth-cold.fixture.ts',
    'src/conversation-process.ts',
    'src/eval/citation/citation-cli.ts',
    'src/eval/embed-context/embed-context-cli.ts',
    'src/eval/embed-serve.ts',
    'src/eval/honesty/honesty-cli.ts',
    'src/eval/host-tools/host-tools-cli.ts',
    'src/front-process.ts',
    'src/log-derived-history.fixture.ts',
    'src/measure/mcp-pool-driver.ts',
    'src/measure/switch-footprint-3980-driver.ts',
    'src/measure/switch-footprint-3980.ts',
    'src/measure/ws-deflate-cli.ts',
    'src/measure/ws-deflate.ts',
    'src/per-thread.fixture.ts',
    'src/scripted-serve.ts',
    'src/serve-composition.fixture.ts',
    'src/serve-composition.ts',
    'src/serve-in-process.ts',
    'src/serve-run.ts',
    'src/serve-spawn-lint.mjs',
    'src/serve-under-test.fixture.ts',
    'src/serve.ts',
    'src/snapshot/harness.ts',
    'src/snapshot/record.ts',
    'src/snapshot/refresh.ts',
))
TOKEN = re.compile(
    r'''(?P<quoted>'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*")|(?P<template>`(?:\\.|[^`\\])*`)|(?P<comment>/\*.*?\*/|//[^\n]*)''',
    re.DOTALL,
)


def serves_in_process(text: str) -> bool:
    code = TOKEN.sub(lambda m: m[0] if m['template'] else ' ', text)
    uncommented = TOKEN.sub(lambda m: ' ' if m['comment'] else m[0], text)
    return bool(
        SERVE_ENTRY.search(code)
        or SERVE_MODULE.search(uncommented)
        or SERVE_SINGLE_OWNER.search(uncommented) and SERVE_SINGLE.search(uncommented)
    )


def serve_users(root: Path, files: list[str]) -> set[str]:
    found = set()
    for path in files:
        name = canonical(path)
        if not name.startswith(SERVE_DIR) or not name.endswith(SCRIPT_SOURCES) or name in SERVE_ENTRY_OWNERS:
            continue
        try:
            text = (root / path).read_text(encoding='utf-8')
        except (OSError, UnicodeDecodeError):
            continue
        if serves_in_process(text):
            found.add(path)
    return found


RULES = {
    'dsh': '程式碼裡的 dsh 引用',
    'narrative': '註解裡的變更敘事用語',
    'cordis': 'harness 非測試檔 import @nexus/cordis* 的檔',
}
LATER_RULES = ('cordis',)
Counts = dict[str, dict[str, int]]


class BaselineError(Exception):
    pass


def directory(path: str) -> str:
    parts = canonical(path).split('/')
    if parts[0] in ('apps', 'packages') and len(parts) > 2:
        return '/'.join(parts[:2])
    return parts[0] if len(parts) > 1 else '.'


def scanned(path: str) -> bool:
    path = canonical(path)
    if not path.endswith(EXTENSIONS) or path in EXEMPT:
        return False
    if path.startswith(EXCLUDED_PREFIXES):
        return False
    return not any(part in f'/{path}' for part in EXCLUDED_PARTS)


def measure(root: Path, files: list[str]) -> dict[str, dict[str, int]]:
    counts = {rule: Counter() for rule in RULES}
    for path in files:
        if not scanned(path):
            continue
        try:
            text = (root / path).read_text(encoding='utf-8')
        except (OSError, UnicodeDecodeError):
            continue
        key = directory(path)
        if imports_cordis(path, text):
            counts['cordis'][key] += 1
        for line in text.split('\n'):
            if DSH.search(line):
                counts['dsh'][key] += 1
            if COMMENT_OR_INLINE_SLASHES.search(line) and NARRATIVE.search(line):
                counts['narrative'][key] += 1
    return {rule: dict(sorted(c.items())) for rule, c in counts.items()}


def compare(
    actual: dict[str, dict[str, int]],
    baseline: dict[str, dict[str, int]],
    base: dict[str, dict[str, int]] | None,
) -> list[str]:
    errors: list[str] = []
    for rule, label in RULES.items():
        have = actual.get(rule, {})
        want = baseline.get(rule, {})
        for key in sorted(set(have) | set(want)):
            n, b = have.get(key, 0), want.get(key, 0)
            if n > b:
                errors.append(f'{label}：{key} 有 {n} 處，基準是 {b}。新增的要拿掉。')
            elif n < b:
                errors.append(f'{label}：{key} 降到 {n} 處，把 {baseline_path(key)} 的基準從 {b} 調成 {n}（check_ratchets.py --write）。')
        if base is None or rule not in base:
            continue
        before = base.get(rule, {})
        for key, b in sorted(want.items()):
            if b > before.get(key, 0):
                errors.append(f'{label}：{key} 的基準從 {before.get(key, 0)} 調高到 {b}。基準只能降。')
    return errors


def unique_keys(pairs: list[tuple[str, object]]) -> dict[str, object]:
    seen = dict(pairs)
    if len(seen) != len(pairs):
        raise BaselineError(f'{SERVE_LIST} 有重複的檔名。')
    return seen


def parse_serve_list(text: str, label: str) -> dict[str, str | None]:
    """每一筆的檔名對它的 `from`；沒寫就是 None。"""
    try:
        data = json.loads(text, object_pairs_hook=unique_keys)
    except json.JSONDecodeError as e:
        raise BaselineError(f'{label} 不是合法的 JSON：{e}') from e
    if not isinstance(data, dict):
        raise BaselineError(f'{label} 要是檔名對理由的物件。')
    origins: dict[str, str | None] = {}
    for path, entry in data.items():
        fields = entry if isinstance(entry, dict) else {'reason': entry}
        reason, origin = fields.get('reason'), fields.get('from')
        if not isinstance(reason, str) or not reason.strip():
            raise BaselineError(f'{label} 的 {path} 沒寫理由。')
        if not set(fields) <= {'reason', 'from'} or not isinstance(origin, str | None):
            raise BaselineError(f'{label} 的 {path} 只收 reason 與 from，兩個都是字串。')
        origins[path] = origin
    return origins


def read_serve_list(root: Path) -> dict[str, str | None]:
    path = root / SERVE_LIST
    if path.is_symlink() or not path.is_file():
        raise BaselineError(f'{SERVE_LIST} 不在或不是一般檔。')
    return parse_serve_list(path.read_text(encoding='utf-8'), SERVE_LIST)


def serve_list_at(root: Path, rev: str) -> dict[str, str | None] | None:
    entries = tree_entries(root, rev, SERVE_LIST)
    if not entries:
        print(f'{rev} 還沒有 {SERVE_LIST}，略過「清單只能變少」的比對。')
        return None
    return parse_serve_list(regular_blob(root, rev, entries[0]), f'{rev}:{SERVE_LIST}')


def compare_serve_list(
    users: set[str], listed: dict[str, str | None], base: dict[str, str | None] | None
) -> list[str]:
    errors = [
        f'{path} 用了行程內起服務的入口。測試改用 `startShippedServe`（shipped-serve.fixture.ts）；'
        f'產品或工具才加進 {SCRIPT} 的 SERVE_ENTRY_OWNERS。'
        for path in sorted(users - set(listed))
    ]
    errors += [f'{path} 沒有用到行程內的入口，從 {SERVE_LIST} 拿掉。' for path in sorted(set(listed) - users)]
    if base is None:
        return errors
    spent: set[str] = set()
    for path in sorted(set(listed) - set(base)):
        origin = listed[path]
        if origin is None:
            errors.append(f'{SERVE_LIST} 多了 {path}。清單只能變少；改名就寫 from，指向拿掉的那一筆。')
        elif origin not in base or origin in listed or origin in spent:
            errors.append(f'{SERVE_LIST} 的 {path}：from 的 {origin} 要在 base 的清單上、這一版已經拿掉，而且只能用一次。')
        else:
            spent.add(origin)
    return errors


def baseline_path(key: str) -> str:
    return f'{BASELINE_DIR}/{"_root" if key == "." else key.replace("/", "__")}.json'


def key_of(path: str) -> str:
    name = path.rsplit('/', 1)[-1].removesuffix('.json')
    if name == '_root':
        return '.'
    head, sep, rest = name.partition('__')
    return f'{head}/{rest}' if sep and rest and head in ('apps', 'packages') else name


def parse_file(text: str, label: str) -> dict[str, int]:
    try:
        data = json.loads(text)
    except json.JSONDecodeError as e:
        raise BaselineError(f'{label} 不是合法的 JSON：{e}') from e
    required = set(RULES) - set(LATER_RULES)
    if not isinstance(data, dict) or not required <= set(data) <= set(RULES) or not all(
        isinstance(v, int) and not isinstance(v, bool) and v >= 0 for v in data.values()
    ):
        raise BaselineError(f'{label} 的內容要是 {sorted(RULES)} 的非負整數（{list(LATER_RULES)} 可省略）。')
    return data


def assemble(files: dict[str, str]) -> Counts:
    counts: Counts = {rule: {} for rule in RULES}
    keys = [key_of(path) for path in files]
    if len(set(keys)) != len(keys):
        raise BaselineError(f'有兩個基準檔對到同一個目錄：{sorted(files)}')
    for path, text in sorted(files.items()):
        data = parse_file(text, path)
        for rule in RULES:
            if data.get(rule):
                counts[rule][key_of(path)] = data[rule]
    return {rule: c for rule, c in counts.items() if c or rule not in LATER_RULES}


def read_baseline(root: Path) -> Counts:
    folder = root / BASELINE_DIR
    legacy = root / LEGACY_BASELINE
    if legacy.exists() or legacy.is_symlink():
        raise BaselineError(f'{LEGACY_BASELINE} 是舊格式的基準，要刪掉，只留 {BASELINE_DIR}/。')
    if folder.is_symlink():
        raise BaselineError(f'{BASELINE_DIR} 是連結，基準只收一般資料夾。')
    files = {}
    for p in sorted(folder.glob('*.json')):
        if p.is_symlink() or not p.is_file():
            raise BaselineError(f'{BASELINE_DIR}/{p.name} 不是一般檔，基準只收一般檔。')
        files[f'{BASELINE_DIR}/{p.name}'] = p.read_text(encoding='utf-8')
    return assemble(files)


def write_baseline(root: Path, actual: Counts) -> list[str]:
    folder = root / BASELINE_DIR
    folder.mkdir(parents=True, exist_ok=True)
    keys = {k for rule in RULES for k in actual.get(rule, {})}
    changed: list[str] = []
    for key in sorted(keys):
        path = root / baseline_path(key)
        row = {rule: actual.get(rule, {}).get(key, 0) for rule in RULES}
        for rule in LATER_RULES:
            if not row[rule]:
                del row[rule]
        text = json.dumps(row, ensure_ascii=False, indent=2) + '\n'
        if not path.exists() or path.read_text(encoding='utf-8') != text:
            path.write_text(text, encoding='utf-8')
            changed.append(baseline_path(key))
    for path in sorted(folder.glob('*.json')):
        if f'{BASELINE_DIR}/{path.name}' not in {baseline_path(k) for k in keys}:
            path.unlink()
            changed.append(f'{BASELINE_DIR}/{path.name}（已刪）')
    return changed


def git(root: Path, *args: str) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(['git', *args], cwd=root, capture_output=True)


def tree_entries(root: Path, rev: str, spec: str) -> list[tuple[str, str, str]]:
    listed = git(root, 'ls-tree', '-z', rev, '--', spec)
    if listed.returncode != 0:
        raise BaselineError(f'讀不到 {rev}：{listed.stderr.decode("utf-8", "replace").strip()}')
    try:
        records = listed.stdout.decode('utf-8').split('\0')
    except UnicodeDecodeError as e:
        raise BaselineError(f'{rev} 的 {spec} 底下有不是 UTF-8 的檔名。') from e
    entries = []
    for record in records:
        if record:
            meta, path = record.split('\t', 1)
            mode, kind, _ = meta.split(' ')
            entries.append((mode, kind, path))
    return entries


def regular_blob(root: Path, rev: str, entry: tuple[str, str, str]) -> str:
    mode, kind, path = entry
    if kind != 'blob' or mode not in REGULAR_MODES:
        raise BaselineError(f'{rev}:{path} 不是一般檔（模式 {mode}），基準只收一般檔。')
    shown = git(root, 'show', f'{rev}:{path}')
    if shown.returncode != 0:
        raise BaselineError(f'讀不到 {rev}:{path}')
    try:
        return shown.stdout.decode('utf-8')
    except UnicodeDecodeError as e:
        raise BaselineError(f'{rev}:{path} 不是 UTF-8。') from e


def baseline_at(root: Path, rev: str) -> Counts | None:
    counts = _baseline_at(root, rev)
    if counts is None:
        return None
    shown = git(root, 'show', f'{rev}:{SCRIPT}')
    source = shown.stdout.decode('utf-8', 'replace') if shown.returncode == 0 else ''
    for rule in LATER_RULES:
        if f"'{rule}'" in source:
            counts.setdefault(rule, {})
        else:
            counts.pop(rule, None)
    return counts


def _baseline_at(root: Path, rev: str) -> Counts | None:
    folder = tree_entries(root, rev, BASELINE_DIR)
    script = git(root, 'show', f'{rev}:{SCRIPT}')
    if folder and (folder[0][1] != 'tree' or folder[0][0] != '040000'):
        raise BaselineError(f'{rev}:{BASELINE_DIR} 不是資料夾（模式 {folder[0][0]}），基準只收一般資料夾。')
    if folder:
        entries = [e for e in tree_entries(root, rev, f'{BASELINE_DIR}/') if e[2].endswith('.json')]
        return assemble({path: regular_blob(root, rev, (mode, kind, path)) for mode, kind, path in entries})
    if script.returncode == 0:
        return {rule: {} for rule in RULES}
    print(f'{rev} 還沒有 {SCRIPT}，略過「基準只能降」的比對。')
    return None


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--write', action='store_true', help='照現況重寫基準')
    parser.add_argument('--base', help='基準不能比這一版高')
    args = parser.parse_args()

    files = tracked(ROOT)
    actual = measure(ROOT, files)
    if args.write:
        changed = write_baseline(ROOT, actual)
        print(f'已更新 {len(changed)} 個基準檔。' + ''.join(f'\n  {c}' for c in changed))
        return 0

    try:
        baseline = read_baseline(ROOT)
        listed = read_serve_list(ROOT)
        base = None
        base_list = None
        if args.base is not None:
            if not args.base.strip():
                raise BaselineError('--base 是空字串，沒有可比的版本。')
            base = baseline_at(ROOT, args.base)
            base_list = serve_list_at(ROOT, args.base)
    except BaselineError as e:
        print(f'::error::{e}')
        return 1
    errors = compare(actual, baseline, base) + compare_serve_list(serve_users(ROOT, files), listed, base_list)
    for e in errors:
        print(f'::error::{e}')
    if errors:
        return 1
    totals = '、'.join(f'{label} {sum(actual[rule].values())} 處' for rule, label in RULES.items())
    print(f'只降不升的計數通過：{totals}、行程內起服務的測試 {len(listed)} 檔。')
    return 0


if __name__ == '__main__':
    sys.exit(main())
