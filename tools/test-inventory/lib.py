"""盤點共用的執行程式（#4827）：列測試、跑測試、把紅的位置拆成「檔:行」。做分批的人不用改這一檔。

測試的 id：TypeScript 是 `ts:<app 底下的檔> > <describe> > <it>`（同名的第二條起加 ` #2`），
Rust 是 `rs:<crate 底下的測試目標> > <模組::測試>`。
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import tempfile
import threading
import time
import tomllib
from collections import Counter
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
APP = 'harness/apps/harness'
CRATE = 'harness/native/sandbox-spawner'
FROZEN = 'f801959a261e60fc273f16692fdde49394cd0a6f'
INVENTORY = HERE / 'inventory.jsonl'
BASELINE = HERE / 'baseline.jsonl'
SPECS = HERE / 'specs'
PROOFS = HERE / 'proofs'
TS_PREFIXES = ('kernel-', 'pair-leaf', 'cli-composition', 'serve-composition', 'plugin-tree', 'sandbox-', 'process-launcher', 'front-',
               'supervisor-', 'conversation-process', 'conversation-control', 'host-client', 'peer-socket-auth', 'forwarded-principal',
               'per-thread', 'session-log', 'leaf-')
UID = 1000
HOME_LOCK = threading.Lock()
LOCKED = ['--locked', '--workspace']
HOOKS = ['--features', 'test-hooks']
# 規格裡只給人看的欄位：不影響怎麼跑、也不是跑之前的預期，補寫或更正不用重跑。
COUNTED = ('asserts', 'rows', 'proved')


def rows(path: Path) -> list[dict]:
    return [json.loads(x) for x in Path(path).read_text().splitlines()] if Path(path).exists() else []


def dump(path: Path, items: list[dict]) -> None:
    Path(path).write_text(''.join(json.dumps(x, ensure_ascii=False) + '\n' for x in items))


def base_env(**extra: str) -> dict[str, str]:
    """只留幾個變數，不讓這台機器的代理、金鑰之類的設定影響測試；其餘照 CI 的「真的 spawner 跑整合測試」。"""
    keep = {k: os.environ[k] for k in ('PATH', 'HOME', 'LANG', 'CARGO_HOME', 'RUSTUP_HOME', 'RUSTUP_TOOLCHAIN') if k in os.environ}
    return keep | {'NO_COLOR': '1', 'CARGO_TERM_COLOR': 'never', 'NEXUS_REQUIRE_LANDLOCK': '1'} | extra


def ts_env(target: Path) -> dict[str, str]:
    return {'NEXUS_SPAWNER_BIN': str(target / 'release/nexus-sandbox-spawner'), 'NEXUS_SUPERVISOR_BIN': str(target / 'release/nexus-supervisor'),
            'NEXUS_COMPOSITION_BIN': str(target / 'release/nexus-composition'),
            'NEXUS_COMPOSITION_HOOKS_BIN': str(target / 'debug/nexus-composition')}


def own(path: Path) -> None:
    """交給跑測試的使用者；不是 root 就不用。"""
    if os.geteuid() == 0:
        subprocess.run(['chown', '-Rh', f'{UID}:{UID}', str(path)], check=True)


def user_sh(argv: list[str], cwd: Path, timeout: float, env: dict) -> tuple[int | None, str]:
    """跑測試一律用一般使用者，跟 CI 一樣：root 擋不住（`chmod 0400` 的檔照寫），有幾條測試遇到 root 就跳過或紅。"""
    if os.geteuid() == 0:
        home = Path('/var/tmp/nexus-inventory-home')
        with HOME_LOCK:  # 同時跑的兩份會一起來建
            if not home.exists():
                home.mkdir()
                # 幾個測試會叫 `pnpm run build:lib`；pnpm 在新的家目錄找不到 `packageManager` 釘住的那一版就會去下載。
                tools = Path.home() / '.local/share/pnpm/.tools'
                if tools.exists():
                    subprocess.run(['cp', '-a', '--parents', '.local/share/pnpm/.tools', str(home)], cwd=Path.home(), check=True)
                own(home)
        argv = ['setpriv', f'--reuid={UID}', f'--regid={UID}', '--clear-groups', *argv]
        env = env | {'HOME': str(home)}
    return sh(argv, cwd, timeout, env)


def reset_tree(source: Path, root: Path) -> list[str]:
    """進版控的檔跟 `source` 不一樣就換回來，回換了哪些。上一次跑到一半被殺掉，副本裡會留著改壞的程式。"""
    names = subprocess.run(['git', 'ls-files', '-z'], cwd=source, capture_output=True, text=True, check=True).stdout.split('\0')
    changed = []
    for name in filter(None, names):
        mine, theirs = root / name, source / name
        if theirs.is_symlink() or not theirs.is_file() or mine.is_file() and mine.read_bytes() == theirs.read_bytes():
            continue
        new = [d for d in mine.parents if not d.exists()]
        mine.parent.mkdir(parents=True, exist_ok=True)
        mine.write_bytes(theirs.read_bytes())
        mine.chmod(theirs.stat().st_mode)
        own(new[-1] if new else mine)
        changed.append(name)
    return changed


def copy_tree(source: Path, root: Path, rust: bool) -> None:
    """複製一份可以改壞的樹；Rust 的編譯產物一起帶，省掉重編相依套件。"""
    if root.exists():
        reset_tree(source, root)
        return
    root.parent.mkdir(parents=True, exist_ok=True)
    if os.geteuid() == 0:
        # 產品不讀「上層是 sticky、自己又不擁有」的目錄裡的設定，放在 `/var/tmp` 底下就要連這一層都交出去。
        os.chown(root.parent, UID, UID)
    skip = ['--exclude=./.git', f'--exclude=./{CRATE}/target/release', f'--exclude=./{CRATE}/target/debug/incremental',
            *([] if rust else [f'--exclude=./{CRATE}/target'])]
    half = root.with_name(root.name + '.half')
    half.mkdir()
    with subprocess.Popen(['tar', '-C', str(source), *skip, '-cf', '-', '.'], stdout=subprocess.PIPE) as tar:
        subprocess.run(['tar', '-C', str(half), '-xpf', '-'], stdin=tar.stdout, check=True)
    own(half)
    half.rename(root)
    if rust:
        # 測試用 `env!` 編進去的路徑（起哪支執行檔、暫存放哪）還指著原本的 checkout，cargo 卻當成沒變：不清掉，改壞副本時跑的是沒改壞的執行檔。
        code, log = sh(['cargo', 'clean', '-p', 'nexus-host', '-p', 'nexus-sandbox-spawner'], root / CRATE, 120, base_env())
        assert code == 0, log


def sh(argv: list[str], cwd: Path, timeout: float, env: dict) -> tuple[int | None, str]:
    """輸出寫進檔案，不用 pipe：測試留下的子行程握著 pipe 時會等不到 EOF。逾時回 None。結束後收掉整個行程群組。"""
    with tempfile.TemporaryFile() as log:
        p = subprocess.Popen(argv, cwd=cwd, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, env=env, start_new_session=True)
        try:
            code = p.wait(timeout)
        except subprocess.TimeoutExpired:
            code = None
        try:
            os.killpg(p.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        p.wait()
        log.seek(0)
        return code, log.read().decode('utf-8', errors='replace')


def clean(text: str, root: Path, limit: int = 1500) -> str:
    return re.sub(r'\x1b\[[0-9;]*m', '', text).replace(str(root), '<repo>').strip()[:limit]


# ── TypeScript ──

def ts_files(root: Path) -> list[str]:
    app = root / APP
    return sorted(str(p.relative_to(app)) for p in (app / 'src').rglob('*.test.ts*') if p.name.startswith(TS_PREFIXES))


def number(items: list[dict]) -> list[dict]:
    seen: dict[str, int] = {}
    for x in items:
        n = seen[x['id']] = seen.get(x['id'], 0) + 1
        if n > 1:
            x['id'] += f' #{n}'
    return items


def run_ts(root: Path, files: list[str], timeout: float, target: Path, names: tuple[str, ...] = (), env: dict | None = None) -> dict:
    """`{tests: {id: {state, line, ms, errors}}, files: {檔: 秒}, problems, seconds}`；errors 的 stacks 由上到下，已扣掉 node_modules。給了 names 就只跑這幾條。"""
    with tempfile.TemporaryDirectory() as tmp:
        own(Path(tmp))
        # vitest 拿「describe 與標題用空格接起來」的全名比對。
        pick = ['-t', '^(?:' + '|'.join(re.sub(r'([\\^$.*+?()\[\]{}|/])', r'\\\1', n.replace(' > ', ' ')) for n in names) + ')$'] if names else []
        out = Path(tmp, 'report.json')
        for name in ('vitest.inventory.config.ts', 'wait-site.setup.ts'):
            shutil.copyfile(HERE / name, root / APP / name)
        began = time.time()
        code, log = user_sh(['node_modules/.bin/vitest', 'run', *files, '--config', 'vitest.inventory.config.ts', f'--reporter={root / HERE.relative_to(REPO) / "reporter.mjs"}', '--includeTaskLocation', *pick],
                       root / APP, timeout, base_env(INVENTORY_REPORT=str(out), **ts_env(target), **(env or {})))
        seconds = round(time.time() - began, 1)
        if not out.exists():
            return dict(tests={}, files={}, problems=['逾時' if code is None else clean(log[-1500:], root)], seconds=seconds)
        data = json.loads(out.read_text())
        if not data['finished']:
            data['problems'].append(f'沒跑完，只有跑完的 {len(data["files"])} 檔')
    for x in data['tests']:
        x['id'] = f'ts:{x["file"]} > {x["name"]}'
        for e in x['errors']:
            e['message'] = clean(e['message'], root)
    number(data['tests'])
    return dict(tests={x['id']: x for x in data['tests']}, files=data['files'], problems=[clean(x, root) for x in data['problems']], seconds=seconds)


# ── Rust ──

def rust_build(root: Path, targets: list[str] | None = None, timeout: float = 900, hooks: bool = True) -> tuple[dict[str, tuple[str, Path]], str]:
    """編測試執行檔，回 `{目標的原始檔: (執行檔, 工作目錄)}` 與錯誤訊息（空的表示編過）。targets 是 None 就全部編。

    整合測試會起別的 package 的執行檔與 examples，`--test` 不編它們，所以先編好。"""
    cwd, env = root / CRATE, base_env()
    cargo = [*LOCKED, *(HOOKS if hooks else [])]
    pick: list[str] = []
    for t in targets or []:
        pick += ['--lib'] if t.endswith('src/lib.rs') else ['--test', Path(t).stem] if '/tests/' in f'/{t}' else ['--bins']
    if targets and any('/tests/' in f'/{t}' for t in targets):
        code, log = sh(['cargo', 'build', *cargo, '--bins', '--examples'], cwd, timeout, env)
        if code != 0:
            return {}, errors_of(log, root)
    code, log = sh(['cargo', 'test', '--no-run', '--message-format=json-render-diagnostics', *cargo, *pick], cwd, timeout, env)
    if code != 0:
        return {}, errors_of(log, root)
    found = {}
    for line in log.splitlines():
        if line.startswith('{'):
            m = json.loads(line)
            if m.get('reason') == 'compiler-artifact' and m['profile']['test'] and m.get('executable'):
                key = str(Path(m['target']['src_path']).relative_to(cwd))
                if targets is None or key in targets:
                    found[key] = (m['executable'], Path(m['manifest_path']).parent)
    for key, (exe, _) in found.items():
        if root != REPO and f'{REPO / CRATE}/'.encode() in Path(exe).read_bytes():
            return {}, f'{key} 編進去的路徑還是原本的 checkout，改壞副本不會生效；刪掉副本重來'
    (cwd / 'target/tmp').mkdir(parents=True, exist_ok=True)  # 只編 `--lib` 時 cargo 不建它
    own(cwd / 'target/tmp')  # cargo 用 root 重建的 `CARGO_TARGET_TMPDIR`，測試要寫得進去
    return found, ''


def errors_of(log: str, root: Path) -> str:
    at = re.search(r'^error', log, re.M)
    return clean(log[at.start():] if at else log[-1500:], root) or '編譯逾時'


PANIC = re.compile(r"^thread '([^']*)'(?: \(\d+\))? panicked at (.+?):(\d+):\d+:\n(.*?)(?=^note: |^stack backtrace:|^thread '|\Z)", re.M | re.S)
NO_PANIC = re.compile(r'^note: (test did not panic as expected) at (.+?):(\d+):\d+$', re.M)
FRAME = re.compile(r'^\s+\d+: (.+)\n\s+at (\S+?):(\d+)(?::\d+)?$', re.M)


def rust_where(path: str, root: Path) -> str:
    """panic 與回溯印的路徑換成 crate 底下的相對路徑；不在 crate 裡的回空字串。"""
    p = path.removeprefix(str(root / CRATE) + '/').removeprefix('./')
    return '' if p.startswith('/') else p


def frame_where(path: str, root: Path, cwd: Path) -> str:
    """回溯印的相對路徑從執行時的目錄（package 那一層）算，panic 那一行印的從 workspace 算。"""
    return rust_where(path if path.startswith('/') else str(cwd / path.removeprefix('./')), root)


def panics_of(section: str, root: Path, cwd: Path) -> list[dict]:
    marks = list(PANIC.finditer(section))
    found = []
    for i, m in enumerate(marks):
        tail = section[m.end():marks[i + 1].start() if i + 1 < len(marks) else len(section)]
        frames = [f'{w}:{f[3]}' for f in FRAME.finditer(tail) if (w := frame_where(f[2], root, cwd))]
        found.append({'thread': m[1], 'message': clean(m[4], root), 'stacks': frames or [f'{rust_where(m[2], root) or m[2]}:{m[3]}'],
                      'at': f'{rust_where(m[2], root) or m[2]}:{m[3]}'})
    if not found and (m := NO_PANIC.search(section)):  # `should_panic` 沒 panic：libtest 指的是測試函式那一行
        at = f'{rust_where(m[2], root)}:{m[3]}'
        found.append({'thread': '', 'message': m[1], 'stacks': [at], 'at': at})
    return found


def rust_list(exe: str, cwd: Path, env: dict, *args: str) -> list[str]:
    _, out = user_sh([exe, '--list', *args], cwd, 60, env)
    return [x.removesuffix(': test') for x in out.splitlines() if x.endswith(': test')]


def run_rust(root: Path, key: str, exe: str, cwd: Path, timeout: float, *args: str, backtrace: bool = False) -> dict:
    """跑一支測試執行檔。結果照結尾的 `failures:` 清單與 `test result` 的條數判，不看逐行的 `... ok`（子行程的輸出會插進去）。"""
    env = base_env(**({'RUST_BACKTRACE': '1'} if backtrace else {}))
    names = rust_list(exe, cwd, env, *args)
    skip = set(rust_list(exe, cwd, env, '--ignored', *args)) if '--ignored' not in args else set()
    began = time.time()
    code, out = user_sh([exe, '--show-output', *args], cwd, timeout, env)
    seconds = round(time.time() - began, 1)
    result = re.findall(r'^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored;', out, re.M)
    if code is None or not result:
        return dict(tests={}, seconds=seconds, problems=['逾時' if code is None else clean(out[-1500:], root)])
    passed, failed, ignored = map(int, result[-1])
    block = re.findall(r'^failures:\n((?:    \S+\n)+)', out, re.M)
    red = set(block[-1].split()) if block and failed else set()
    parts = re.split(r'^---- (\S+) stdout ----$', out, flags=re.M)
    sections = dict(zip(parts[1::2], parts[2::2]))
    problems = []
    if failed != len(red) or ignored != len(skip) or passed + failed + ignored != len(names):
        problems.append(f'條數對不上：列出 {len(names)}，過 {passed}、紅 {failed}、略過 {ignored}')
    tests = {}
    for n in names:
        state = 'skipped' if n in skip else 'failed' if n in red else 'passed'
        row = {'state': state, 'errors': panics_of(sections.get(n, ''), root, cwd) if n in red else []}
        if state == 'passed' and n in sections:
            row['output'] = clean(sections[n], root, 400)
        tests[f'rs:{key} > {n}'] = row
    return dict(tests=tests, seconds=seconds, problems=problems)


# ── 規格檔 ──

def load_spec(text: str) -> dict:
    data = tomllib.loads(text)
    return dict(mutations={m['id']: m for m in data.get('mutation', [])}, proofs=data.get('proof', []), notes={n['run']: n['why'] for n in data.get('note', [])},
                duplicates=[k for k, n in Counter([m['id'] for m in data.get('mutation', [])] + [p['id'] for p in data.get('proof', [])]).items() if n > 1])


def fingerprint(proof: dict, mutation: dict | None) -> str:
    """跑之前寫好的那一份長什麼樣：證明與改壞的每一個欄位，`COUNTED` 除外。改了任何一個就要重跑。"""
    proof = {k: v for k, v in proof.items() if k not in COUNTED}
    return hashlib.sha256(json.dumps([proof, mutation], ensure_ascii=False, sort_keys=True).encode()).hexdigest()[:16]


def git(*args: str) -> str:
    return subprocess.run(['git', *args], cwd=REPO, capture_output=True, text=True, check=True).stdout


def source_root(lang: str) -> str:
    return APP if lang == 'ts' else CRATE


def own_line(item: dict, stacks: list[str]) -> str:
    """呼叫堆疊裡最上面、落在這條測試自己那幾行的位置。"""
    short = item.get('declared', item['file']).removeprefix(source_root(item['lang']) + '/')
    for s in stacks:
        path, _, line = s.rpartition(':')
        if path == short and item.get('start', 0) <= int(line) <= item.get('end', 0):
            return s
    return ''
