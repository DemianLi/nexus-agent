#!/usr/bin/env python3
"""拿凍結名單比對每一條測試的證明，缺一樣就不算（#4827）。標準見 README。

`check.py`：整份名單，逐條列出沒完成的；全部完成才以 0 結束。
`check.py specs/<批>.toml`：只看這份規格檔寫到的；`batches.json` 有同名的批時，那一批每一條都要有著落。
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from collections import Counter
from functools import cache
from pathlib import Path

import lib
import prove

STATES = ('已證明', '只有共同行為', '只證明共同行為', '無效候選', '不確定', '未證明')
TESTISH = re.compile(r'\.test\.tsx?$|\.fixture\.ts$|/tests/|/examples/|^tools/')
ASSERTS = {'ts': re.compile(r'\bexpect\b|\bassert|\.(?:to[A-Z]|rejects|resolves)'), 'rs': re.compile(r'\b(?:assert\w*|panic|unreachable)!')}
LITERAL = re.compile(r"""'((?:[^'\\\n]|\\.){2,})'|"((?:[^"\\\n]|\\.){2,})"|`([^`$]{2,})`|\b(\d{2,})\b""")


@cache
def frozen(path: str) -> str:
    """凍結的那個 commit 裡這個檔的內容；沒有這個檔回空字串。"""
    got = subprocess.run(['git', 'show', f'{lib.FROZEN}:{path}'], cwd=lib.REPO, capture_output=True, text=True)
    return got.stdout if got.returncode == 0 else ''


@cache
def committed(commit: str, path: str) -> str | None:
    """那個 commit 裡的檔；commit 不在 HEAD 的歷史裡就是 None。"""
    if subprocess.run(['git', 'merge-base', '--is-ancestor', commit, 'HEAD'], cwd=lib.REPO, capture_output=True).returncode:
        return None
    got = subprocess.run(['git', 'show', f'{commit}:{path}'], cwd=lib.REPO, capture_output=True, text=True)
    return got.stdout if got.returncode == 0 else ''


def literals(text: str) -> set[str]:
    return {next(g for g in m.groups() if g) for m in LITERAL.finditer(text)}


def statement(item: dict, at: str) -> str:
    """`at` 那一行，往上接到這個敘述的開頭（最多六行）。"""
    path, _, line = at.rpartition(':')
    lines = frozen(f'{lib.source_root(item["lang"])}/{path}').splitlines()
    n = int(line)
    if n > len(lines):
        return ''
    first = n
    while first > max(1, n - 6) and not re.search(r'[;{}]\s*$', lines[first - 2]):
        first -= 1
    return '\n'.join(lines[first - 1:n])


def green(p: dict) -> bool:
    """這一份預期改壞後還是綠的：無效候選，或「只有共同行為」裡逐個特徵改壞的那幾份。"""
    return p.get('verdict') == 'ineffective' or p.get('verdict') == 'common-only' and p.get('scope') != 'common'


def spec_problems(p: dict, m: dict | None, item: dict | None, items: dict) -> list[str]:
    """跑之前就要寫好的部分。"""
    if item is None:
        return ['測試不在凍結名單上']
    bad = [f'沒寫 {k}' for k in ('origin', 'behavior', 'why', 'proved') if not p.get(k)]
    if not isinstance(p.get('asserts'), int) or not isinstance(p.get('rows', 1), int):
        bad.append('沒寫 asserts：這條測試裡共有幾個斷言；用迴圈或表格驗的再寫 rows：幾筆')
    origin = re.fullmatch(r'(\S+):(\d+)', p.get('origin', ''))
    if origin:
        lines = frozen(origin[1]).splitlines()
        if int(origin[2]) > len(lines) or not lines[int(origin[2]) - 1].strip():
            bad.append(f'出處 {p["origin"]} 在凍結的 commit 裡沒有這一行')
        if TESTISH.search(origin[1]) and not p.get('origin_note'):
            bad.append('出處是測試檔，要在 origin_note 寫明文件沒寫')
    elif p.get('origin') == 'none':
        if not p.get('origin_note'):
            bad.append('文件沒寫的，要在 origin_note 照實說')
    elif p.get('origin'):
        bad.append('origin 要是 `path:line` 或 none')
    if p.get('verdict') == 'uncertain' and not p.get('mutation'):
        return bad
    common = p.get('scope') == 'common'
    if item['param'] and not p.get('feature') and not common:
        bad.append('展開出來的案例要寫 feature：名稱講的是哪個特徵')
    if m is None:
        return [*bad, '改壞不存在']
    if not m.get('how') or not m.get('edits'):
        bad.append('改壞沒寫 how 或 edits')
    source = '\n'.join(frozen(item.get('declared', item['file'])).splitlines()[item.get('start', 1) - 1:item.get('end', 0)])
    for e in m.get('edits', []):
        text = frozen(e['path'])
        if text.count(e['old']) != 1:
            bad.append(f'{e["path"]} 裡改壞的原文有 {text.count(e["old"])} 處')
            continue
        tests_from = re.search(r'^#\[cfg\(test\)\]\nmod ', text, re.M)
        if TESTISH.search(e['path']) or tests_from and text.index(e['old']) > tests_from.start():
            bad.append(f'改到測試自己：{e["path"]}')
        same = sorted(x for x in literals(e['new']) - literals(e['old']) if x in item['id'] or x in source)
        if same and not p.get('literal_note'):
            bad.append(f'改壞多了測試裡也有的字面值 {same}：不准只認這個案例，不是的話在 literal_note 寫理由')
    if p.get('verdict') == 'common-only':
        if not p.get('features'):
            bad.append('沒寫 features：名稱講的全部特徵')
        elif not common and p.get('feature') not in p['features']:
            bad.append(f'feature「{p.get("feature")}」不在 features 裡')
    if green(p):
        return bad if p.get('probe') else [*bad, '改壞後預期是綠的，要有 probe：另一段輸出證明產品行為變了']
    if p.get('verdict') == 'uncertain':
        return bad
    if not p.get('at'):
        bad.append('沒寫 at：預期哪一行的斷言會紅')
    elif not ASSERTS[item['lang']].search(statement(item, p['at'])) and not p.get('at_note'):
        bad.append(f'{p["at"]} 不是斷言；紅在這裡就是它要驗的，要在 at_note 寫理由')
    if p.get('also_red'):
        kin = prove.family(item, items)
        bad += [f'also_red 不是同一個宣告的別的案例：{x}' for x in p['also_red'] if x not in kin or x == item['id']]
        if not p.get('also_red_why'):
            bad.append('寫了 also_red，要在 also_red_why 寫為什麼還是證明得到這一條自己的特徵')
    return bad


def run_problems(p: dict, run: dict | None) -> list[str]:
    if run is None:
        return ['還沒照現在這份規格跑過']
    bad = []
    if run['control'] != 'passed':
        bad.append(f'沒改壞時不是綠的（{run["control"]}）')
    if green(p):
        if run['state'] != 'passed':
            bad.append(f'說改壞後還是綠的，實際是 {run["state"]}')
        if run.get('probe', {}).get('clean') == run.get('probe', {}).get('mutated'):
            bad.append('probe 改壞前後一樣，沒證明產品行為變了')
        return bad
    if p.get('verdict') == 'uncertain':
        return bad  # 紅或綠都留著，為什麼不確定寫在 why
    if run['state'] != 'failed':
        return [*bad, f'改壞後是 {run["state"]}']
    if run.get('at') != p['at']:
        bad.append(f'預期紅在 {p["at"]}，實際 {run.get("at") or "不在這條測試裡"}')
    if run.get('top') not in (p['at'], p.get('top')):
        bad.append(f'斷言在別的地方：{run.get("top")}，規格沒寫 top')
    return bad + family_problems(p, run['family'])


def family_problems(p: dict, family: dict) -> list[str]:
    """同一個宣告展開的案例裡，實際紅的跟跑之前寫的要一模一樣。"""
    if p.get('scope') == 'common':
        return [] if family['red'] > 1 else ['說是共同的行為，但同一個宣告只有它紅']
    if 'cases' not in family and family['red'] > 1:
        return ['紀錄只有紅的數量，沒有是哪幾條：重跑']
    others, said = set(family.get('cases', [])) - {p['test']}, set(p.get('also_red', []))
    return [f'同一個宣告的這條也紅，also_red 沒寫：{x}' for x in sorted(others - said)] + [f'also_red 寫了，實際沒紅：{x}' for x in sorted(said - others)]


def history_problems(stem: str, runs: list[dict], spec: dict) -> list[str]:
    """紀錄只能往後加，編號要連續；沒成功的每一次都要寫為什麼。"""
    bad = [f'編號斷了：第 {i + 1} 筆是 {r["run"]}' for i, r in enumerate(runs) if r['run'] != f'{stem}-{i + 1:04d}']
    path = str((lib.PROOFS / f'{stem}.jsonl').relative_to(lib.REPO))
    now = (lib.REPO / path).read_text() if runs else ''
    for commit in lib.git('log', '--format=%H', '--', path).split():
        if not now.startswith(committed(commit, path) or ''):
            bad.append(f'{commit[:9]} 裡的紀錄後來被改過或刪掉')
    proofs = {p['id']: p for p in spec['proofs']}
    for r in runs:
        p = proofs.get(r['proof'])
        good = p and r['entry'] == lib.fingerprint(p, spec['mutations'].get(p.get('mutation'))) and not run_problems(p, r)
        if not good and not spec['notes'].get(r['run']):
            bad.append(f'{r["run"]}（{r["proof"]}，{r["state"]}）沒成功，規格檔沒有 note 說明為什麼')
    return bad


def commit_problems(rel: str, stem: str, p: dict, run: dict) -> list[str]:
    """規格要先 commit 才跑：那個 commit 裡已經有一模一樣的這一條，而且還沒有這次的紀錄。"""
    text = committed(run['spec_commit'], rel)
    if text is None:
        return [f'規格的 commit {run["spec_commit"][:9]} 不在這個分支']
    then = lib.load_spec(text)
    if not any(lib.fingerprint(q, then['mutations'].get(q.get('mutation'))) == run['entry'] for q in then['proofs']):
        return ['跑的時候 commit 裡的規格跟這一條不一樣']
    path = str((lib.PROOFS / f'{stem}.jsonl').relative_to(lib.REPO))
    if f'"{run["run"]}"' in (committed(run['spec_commit'], path) or ''):
        return ['規格的 commit 裡已經有這次的結果']
    return []


def classify(p: dict, run: dict | None) -> str:
    if p.get('verdict') == 'uncertain':
        return '不確定'
    if p.get('verdict') == 'ineffective':
        return '無效候選'
    family = (run or {}).get('family', {})
    # 同一行展開的案例全都一起紅，分不出是這個案例的特徵還是共同行為。
    if p.get('scope') == 'common' or family.get('total', 0) > 1 and family['red'] == family['total']:
        return '只證明共同行為'
    return '已證明'


def common_only_problems(claims: list[tuple[dict, list[str]]]) -> list[str]:
    """「只有共同行為」要好幾份合起來才成立：名稱講的每個特徵各一份綠的，加一份共同行為改壞會紅的。"""
    bad = [f'{p["id"]}：{x}' for p, problems in claims for x in problems]
    if any(p.get('verdict') != 'common-only' for p, _ in claims):
        bad.append('同一條測試的每一份都要標 common-only，不能混著別的結論')
    named = {tuple(p.get('features', [])) for p, _ in claims}
    if len(named) > 1:
        bad.append('每一份的 features 要一樣')
    greens = [p for p, _ in claims if green(p)]
    bad += [f'少了這個特徵改壞還是綠的證據：{x}' for x in sorted({x for f in named for x in f} - {p.get('feature') for p in greens})]
    if len({p['mutation'] for p in greens if 'mutation' in p}) < len({p.get('feature') for p in greens}):
        bad.append('每個特徵要各自改壞一次，不能共用同一處改壞')
    if not any(p.get('scope') == 'common' for p, _ in claims):
        bad.append('少了共同的行為改壞會紅的證據（scope = "common"）')
    return bad


def check(spec_path: Path, items: dict, base: dict) -> tuple[dict[str, tuple[str, str]], list[str]]:
    """回 `{測試: (狀態, 說明)}` 與整份規格檔的問題。"""
    stem, rel = spec_path.stem, str(spec_path.resolve().relative_to(lib.REPO))
    spec, runs = lib.load_spec(spec_path.read_text()), lib.rows(lib.PROOFS / f'{stem}.jsonl')
    broken = [f'id 重複：{x}' for x in spec['duplicates']] + history_problems(stem, runs, spec)
    found: dict[str, tuple[str, str]] = {}
    claims: dict[str, list[tuple[dict, list[str]]]] = {}
    for p in spec['proofs']:
        item, mutation = items.get(p['test']), spec['mutations'].get(p.get('mutation'))
        bad = spec_problems(p, mutation, item, items)
        run = next((r for r in reversed(runs) if r['proof'] == p['id'] and r['entry'] == lib.fingerprint(p, mutation)), None)
        if item and p.get('mutation'):
            bad += run_problems(p, run) if p.get('at') or p.get('verdict') else []
            bad += commit_problems(rel, stem, p, run) if run else []
        if item and base[p['test']]['state'] != 'passed':
            bad.append(f'基線不是綠的（{base[p["test"]]["state"]}）')
        claims.setdefault(p['test'], []).append((p, bad))
        state = ('未證明', '；'.join(bad)) if bad else (classify(p, run), p.get('why', ''))
        if p['test'] not in found or STATES.index(state[0]) < STATES.index(found[p['test']][0]):
            found[p['test']] = state
    for test, mine in claims.items():
        if any(p.get('verdict') == 'common-only' for p, _ in mine):
            bad = common_only_problems(mine)
            found[test] = ('未證明', '；'.join(bad)) if bad else ('只有共同行為', next(p['why'] for p, _ in mine if p.get('scope') == 'common'))
    return found, [f'{rel}：{b}' for b in broken]


def coverage(proofs: list[dict], found: dict[str, tuple[str, str]]) -> str:
    """「已證明」只證明到一處；沒證明到的有多少，印出來給人看。"""
    size = {p['test']: (p.get('asserts', 0), p.get('rows', 0)) for p in proofs}
    line = []
    for name, tests in (('規格寫到的', set(size)), ('其中已證明的', {t for t in size if found[t][0] == '已證明'})):
        line.append(f'{name} {len(tests)} 條共 {sum(size[t][0] for t in tests)} 個斷言、迴圈或表格 {sum(size[t][1] for t in tests)} 筆')
    spots = {(p['test'], p['proved']) for p in proofs if p.get('proved') and not p.get('verdict') and found[p['test']][0] == '已證明'}
    return '，'.join(line) + f'，證明到 {len(spots)} 處'


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('spec', nargs='*')
    ap.add_argument('--brief', action='store_true', help='不逐條列出沒完成的')
    args = ap.parse_args()
    items = {x['id']: x for x in lib.rows(lib.INVENTORY)}
    base = {x['id']: x for x in lib.rows(lib.BASELINE)}
    changed = lib.git('diff', '--name-only', lib.FROZEN, 'HEAD', '--', ':!tools/test-inventory').split()
    broken = [f'跟凍結的 commit 不同：{x}' for x in changed]
    found: dict[str, tuple[str, str]] = {}
    paths = [Path(s) for s in args.spec] or sorted(lib.SPECS.glob('*.toml'))
    proofs: list[dict] = []
    for path in paths:
        proofs += lib.load_spec(path.read_text())['proofs']
        got, bad = check(path, items, base)
        broken += bad
        for test, state in got.items():
            if test not in found or STATES.index(state[0]) < STATES.index(found[test][0]):
                found[test] = state
    wanted = set(items)
    if args.spec:
        plan = json.loads((lib.HERE / 'batches.json').read_text())['batches'] if (lib.HERE / 'batches.json').exists() else []
        wanted = set(found) | {t for b in plan if b['id'] in {p.stem for p in paths} for t in b['tests']}
    for test in wanted - set(found):
        b = base.get(test, {})
        found[test] = ('未證明', '還沒有證明' if b.get('state') == 'passed' else f'基線 {b.get("state")}：{b.get("why", "")}')
    counts = Counter(state for test, (state, _) in found.items())
    print('／'.join(f'{s} {counts[s]}' for s in STATES), f'（共 {len(found)} 條）')
    print(coverage(proofs, found))
    for test in sorted(t for t in found if found[t][0] == '只有共同行為'):
        print(f'只有共同行為（可能多餘，留給 operator 決定，不移除）\t{test}\t{found[test][1]}')
    todo = sorted((t, *found[t]) for t in found if found[t][0] in ('只證明共同行為', '未證明'))
    for test, state, why in [] if args.brief else todo:
        print(f'{state}\t{test}\t{why}')
    for b in broken:
        print('紀錄有問題\t' + b)
    sys.exit(1 if todo or broken else 0)


if __name__ == '__main__':
    main()
