"""合併前機械判斷要不要同步 develop（#3842）。只讀，不改任何東西；先不接進 queue_merge.py。

    merge_check.py <PR>               算 PR 的 merge-base 到 origin/develop 之間 develop 改了哪些檔，印一行結論
    merge_check.py --replay <PR>...   對已合併的 PR，逐次重算「每一次實際同步當下會說什麼」，並列出那次同步後第一輪 CI 的結論

結論只有兩種：
  merge-check: 要同步（<理由>）：分支落後 develop（排隊合併不收落後的分支，#4295），或 develop 的異動跟 PR 的檔交在 `.md` 以外的檔，或 GitHub 回報這張 PR 有衝突。
  merge-check: 免同步（develop 異動 N 檔，程式檔交集 0）：其餘情況，包括只交在 `.md`。
落後數是本機 origin/develop 有、PR head 沒有的 commit 數；本機 origin/develop 舊了會少算，所以先 `git fetch origin develop` 再跑。
不落後時 merge-base 就是 develop 的頂端，develop 異動是 0 檔，所以開著的 PR 不落後時只剩衝突會判要同步；交集那條在 --replay 落後數為 0 的同步才用得到。
結論那行之後另印 develop 最新一輪「合併後完整一輪」的結論與 run id，只是告知，查不到也不影響前面那行。

用 `gh api`（compare、commits、runs）與本機 git；develop 那邊的檔案清單用本機 `git diff`，所以 origin/develop 要在本機（這支不 fetch）。
"""

from __future__ import annotations

import json
import subprocess
import sys
from typing import Callable, NamedTuple

BASE = 'develop'
POST_MERGE_WORKFLOW = 'post-merge.yml'
CI_WORKFLOW = 'CI'
REASON_FILES = 5

Run = Callable[[list[str]], str]


class Verdict(NamedTuple):
    sync: bool
    reason: str


class Sync(NamedTuple):
    old_base: str
    new_base: str
    commit: str
    pr_side: str
    later: list[str]


def gh_cli(args: list[str]) -> str:
    done = subprocess.run(['gh', *args], capture_output=True, text=True)
    if done.returncode != 0:
        raise RuntimeError(f'gh {" ".join(args[:2])} 失敗：{done.stderr.strip() or done.stdout.strip()}')
    return done.stdout


def git_cli(args: list[str]) -> str:
    done = subprocess.run(['git', *args], capture_output=True, text=True)
    if done.returncode != 0:
        raise RuntimeError(f'git {" ".join(args[:2])} 失敗：{done.stderr.strip() or done.stdout.strip()}')
    return done.stdout


def is_doc(path: str) -> bool:
    return path.lower().endswith('.md')


def classify(develop_files: list[str], pr_files: list[str], conflict: bool, behind: int) -> Verdict:
    if behind > 0:
        return Verdict(True, f'落後 {BASE} {behind} 個 commit，排隊合併不收落後的分支')
    if conflict:
        return Verdict(True, 'GitHub 回報這張 PR 有衝突')
    mine = set(pr_files)
    code = sorted(f for f in set(develop_files) if f in mine and not is_doc(f))
    if code:
        shown = '、'.join(code[:REASON_FILES]) + ('…' if len(code) > REASON_FILES else '')
        return Verdict(True, f'程式檔交集 {len(code)}：{shown}')
    return Verdict(False, f'develop 異動 {len(set(develop_files))} 檔，程式檔交集 0')


def line_of(verdict: Verdict) -> str:
    return f'merge-check: {"要同步" if verdict.sync else "免同步"}（{verdict.reason}）'


def compare(gh: Run, base: str, head: str) -> tuple[str, list[str], int]:
    """GitHub 的 `base...head`：回 (merge-base, head 這一側動過的檔，改名的新舊兩個名字都算, head 落後 base 幾個 commit)。"""
    files: list[str] = []
    merge_base = ''
    behind = 0
    page = 1
    while True:
        data = json.loads(gh(['api', f'repos/{{owner}}/{{repo}}/compare/{base}...{head}?per_page=100&page={page}']))
        merge_base = data['merge_base_commit']['sha']
        behind = int(data['behind_by'])
        batch = data.get('files') or []
        for entry in batch:
            files.append(entry['filename'])
            if entry.get('previous_filename'):
                files.append(entry['previous_filename'])
        if len(batch) < 100:
            return merge_base, files, behind
        page += 1


def develop_files(git: Run, old: str, new: str) -> list[str]:
    out = git(['diff', '--name-only', '--no-renames', old, new])
    return [line for line in out.splitlines() if line]


def check(number: int, gh: Run = gh_cli, git: Run = git_cli) -> str:
    pr = json.loads(gh(['pr', 'view', str(number), '--json', 'state,headRefOid,baseRefName,mergeable']))
    if pr['state'] != 'OPEN':
        raise RuntimeError(f'#{number} 不是開著的 PR（{pr["state"]}），已合併的用 --replay')
    if pr['baseRefName'] != BASE:
        raise RuntimeError(f'#{number} 的 base 是 {pr["baseRefName"]}，這支只管 {BASE}')
    tip = git(['rev-parse', f'origin/{BASE}']).strip()
    merge_base, pr_files, behind = compare(gh, tip, pr['headRefOid'])
    changed = develop_files(git, merge_base, tip)
    return line_of(classify(changed, pr_files, pr['mergeable'] == 'CONFLICTING', behind))


def post_merge_note(gh: Run = gh_cli) -> str:
    try:
        path = f'repos/{{owner}}/{{repo}}/actions/workflows/{POST_MERGE_WORKFLOW}/runs?branch={BASE}&per_page=1'
        runs = json.loads(gh(['api', path]))['workflow_runs']
        if not runs:
            return '合併後完整一輪：查不到（沒有任何一輪）'
        run = runs[0]
        state = run.get('conclusion') or run.get('status') or '未知'
        return f'合併後完整一輪：{state}，run {run["id"]}（{run["head_sha"][:8]}）'
    except Exception as err:
        return f'合併後完整一輪：查不到（{err}）'


def pr_commits(gh: Run, number: int) -> list[dict]:
    commits: list[dict] = []
    page = 1
    while True:
        batch = json.loads(gh(['api', f'repos/{{owner}}/{{repo}}/pulls/{number}/commits?per_page=100&page={page}']))
        commits += batch
        if len(batch) < 100:
            return commits
        page += 1


def sync_points(commits: list[dict]) -> list[Sync]:
    """PR 的 commit 裡，帶進 develop 的合併 commit：每個不在 PR 裡的 parent 是一個新的 base，相鄰兩個 base 之間是一次同步。"""
    own = {c['sha'] for c in commits}
    bases: list[tuple[str, str, str, list[str]]] = []
    for index, commit in enumerate(commits):
        parents = [p['sha'] for p in commit['parents']]
        outside = [p for p in parents if p not in own]
        inside = [p for p in parents if p in own]
        if outside and (inside or not bases):
            later = [c['sha'] for c in commits[index:]]
            bases.append((outside[0], commit['sha'], inside[0] if inside else '', later))
    return [
        Sync(old[0], new[0], new[1], new[2], new[3])
        for old, new in zip(bases, bases[1:])
    ]


def first_round(gh: Run, sync: Sync) -> str:
    """同步 commit（或它之後第一個有跑完的 commit）的第一輪 CI：`<結論> run <id>（head <sha8>）`。"""
    for sha in sync.later:
        data = json.loads(gh(['api', f'repos/{{owner}}/{{repo}}/actions/runs?head_sha={sha}&per_page=100']))
        runs = sorted(
            (r for r in data['workflow_runs'] if r['name'] == CI_WORKFLOW and r['event'] == 'pull_request'),
            key=lambda r: r['created_at'],
        )
        for run in runs:
            conclusion = run.get('conclusion')
            attempt = run.get('run_attempt') or 1
            if attempt > 1:
                first = json.loads(gh(['api', f'repos/{{owner}}/{{repo}}/actions/runs/{run["id"]}/attempts/1']))
                conclusion = first.get('conclusion')
            if conclusion == 'cancelled':
                continue
            return f'{conclusion or run.get("status") or "未知"} run {run["id"]}（head {sha[:8]}）'
    return '查不到（沒有跑完的 CI run）'


class Replayed(NamedTuple):
    number: int
    index: int
    sync: Sync
    verdict: Verdict
    round: str


def replay(number: int, gh: Run = gh_cli, git: Run = git_cli) -> list[Replayed]:
    pr = json.loads(gh(['pr', 'view', str(number), '--json', 'state,baseRefName']))
    if pr['state'] != 'MERGED':
        raise RuntimeError(f'#{number} 還沒合併（{pr["state"]}），--replay 只對已合併的 PR')
    if pr['baseRefName'] != BASE:
        raise RuntimeError(f'#{number} 的 base 是 {pr["baseRefName"]}，這支只管 {BASE}')
    out = []
    for index, sync in enumerate(sync_points(pr_commits(gh, number)), 1):
        _, pr_files, _ = compare(gh, sync.old_base, sync.pr_side)
        changed = develop_files(git, sync.old_base, sync.new_base)
        behind = int(git(['rev-list', '--count', f'{sync.old_base}..{sync.new_base}']))
        out.append(Replayed(number, index, sync, classify(changed, pr_files, False, behind), first_round(gh, sync)))
    return out


def replay_line(row: Replayed) -> str:
    sync = row.sync
    return (
        f'#{row.number} 第 {row.index} 次同步 {sync.old_base[:8]}..{sync.new_base[:8]} '
        f'{line_of(row.verdict)} | 同步後第一輪 CI：{row.round}'
    )


def missed(row: Replayed) -> bool:
    return not row.verdict.sync and row.round.startswith('failure')


def summary(rows: list[Replayed]) -> list[str]:
    need = sum(1 for r in rows if r.verdict.sync)
    lines = [f'replay: 同步 {len(rows)} 次，要同步 {need}，免同步 {len(rows) - need}']
    gone = [r for r in rows if missed(r)]
    lines.append(f'replay: 判免同步、但同步後第一輪就紅 {len(gone)} 筆')
    lines += [f'  - {replay_line(r)}' for r in gone]
    return lines


def main(argv: list[str], gh: Run = gh_cli, git: Run = git_cli) -> int:
    try:
        if argv[:1] == ['--replay'] and len(argv) > 1 and all(a.isdigit() for a in argv[1:]):
            rows: list[Replayed] = []
            failed = 0
            for number in map(int, argv[1:]):
                try:
                    done = replay(number, gh, git)
                except RuntimeError as err:
                    print(f'#{number} 略過：{err}')
                    failed += 1
                    continue
                rows += done
                for row in done:
                    print(replay_line(row))
                if not done:
                    print(f'#{number} 沒有同步過')
            print('\n'.join(summary(rows)))
            return 1 if failed else 0
        if len(argv) == 1 and argv[0].isdigit():
            print(check(int(argv[0]), gh, git))
            print(post_merge_note(gh))
            return 0
    except RuntimeError as err:
        print(f'merge-check: 算不出來（{err}）', file=sys.stderr)
        return 1
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
