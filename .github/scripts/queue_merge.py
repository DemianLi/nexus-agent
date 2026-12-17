"""排隊合併（#3194、#4101）：掛了 `queue` 標籤的 PR，一次一張，對「合進去之後的那棵樹」跑完完整 CI、綠了才用 `--match-head-commit` squash 合進它的 base。

    queue_merge.py            PR 號碼小的先，處理掛著標籤、base 是 develop 的 PR；跑滿 190 分鐘就不再開始新的一張
    queue_merge.py <PR 號碼>   只處理這一張

每張 PR 依序核對，任何一項不過就拿掉標籤、在 PR 上留言說原因，交回 engineer：
  1. 沒有落後 base。不自己同步。
  2. 最新的判定（作者是 OWNER、MEMBER 或 COLLABORATOR、有一行看起來是 `verdict:` 行的最新一則留言：行首可以有空白、`>`、
     項目記號或粗體，不分大小寫，零寬字元不算）是 PASS 或 PASS+NOTES，而且記的 patch-id 等於現在 `gh pr diff` 算的。
     判定只從固定位置讀：第一段是一行標題或說明（不含 `verdict:`、`head:`、`patch-id:`，也不以 ```、~~~ 或 < 開頭），
     空一行，第二段恰好三行 `verdict: <PASS|PASS+NOTES|FAIL>`、`head: <40 字 SHA>`、`patch-id: <40 字 hash>`，
     行尾不留空白，之後空一行或留言結束；其他位置的行一律不讀。最新那一則不合這個形狀就退回，不往前讀較舊的判定。
  3. 判定的 NOTES（一到三級、文字是 NOTES（不分大小寫）的標題，到下一個一到三級標題為止；code block 裡的不算，沒關上的 code block 也退回）
     每一條都結案：頂層 `- `、`* `、`+ ` 項目的第一行結尾是 `→ FAIL`、`→ #<卡號>` 或 `不處理：<理由>`；
     PASS 的判定裡不能有 `→ FAIL`。
  4. `gate` 綠（SUCCESS，或 plan 成功時的 SKIPPED）。等的時候 head 變了也退回。
  5. 候選：PR 不落後 base，所以「base 的 tip 加上 PR 的 squash」那棵樹就是 PR head 的樹。記下 base 的 tip、head 與 head 的 tree，
     並核 GitHub 的測試合併 commit（`merge_commit_sha`）父親是 [base tip, head]、tree 等於 head 的 tree。
  6. 在 PR 的分支上 dispatch post-merge.yml（完整 CI：ci.yml 全跑加 native agent loop）並等它跑完。期間 PR 關了、head 變了
     或 base 前進了，就取消那一輪並退回；紅了退回，留言附 run 與紅的 job。
  7. 合併前再核一次 1、2、3、5（gate 不再等；base 的 tip 仍是候選那一個、測試合併 commit 的 tree 仍是跑過的 tree），
     最後再讀一次 PR，`queue` 標籤還在、最新的判定仍是 PASS 或 PASS+NOTES 且 patch-id 沒變，才
     `gh pr merge --squash --match-head-commit <SHA>`。
  8. 合併後核合併 commit 的父親是候選的 base tip、tree 是跑過的 tree。不同（核完到合併之間有人手動合了別的 PR）就整輪失敗、
     在 PR 留言，並對 base dispatch 一次完整 CI，讓實際合進去的樹也跑過。
核對與合併途中 gh 失敗也一樣拿掉標籤並留言。退回本身失敗就記為 failed，繼續下一張，整輪以非零結束。
例外是第 7 項讀到 `queue` 標籤已經被拿掉：當成撤回排隊，不合、只留言寫原因（標籤已經不在，不再拿一次），記為 withdrawn，不算失敗。
列不出排隊的 PR 時沒有對象可以退回，整輪失敗並在輸出寫明原因。
合併後第 8 項核過，才對 base dispatch develop-cache.yml（存給 PR 輕模式讀的快取、收完整 CI 那一輪的耗時）：GITHUB_TOKEN 做的合併不會觸發 push 事件。

權限只靠 workflow 的 GITHUB_TOKEN，不繞過 ruleset：合併不過就是退回。
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
import unicodedata
from typing import Callable

LABEL = 'queue'
BASE = 'develop'
FULL_CI = 'post-merge.yml'
CACHE_RUN = 'develop-cache.yml'
POLL_SECONDS = 30
GATE_TIMEOUT_SECONDS = 60 * 60
MERGE_REF_TIMEOUT_SECONDS = 5 * 60
CI_TIMEOUT_SECONDS = 90 * 60
PR_WORST_SECONDS = GATE_TIMEOUT_SECONDS + 2 * MERGE_REF_TIMEOUT_SECONDS + CI_TIMEOUT_SECONDS
RUN_BUDGET_SECONDS = 190 * 60
TRUSTED_AUTHORS = frozenset({'OWNER', 'MEMBER', 'COLLABORATOR'})
FENCE_RE = re.compile(r'^ {0,3}(`{3,}|~{3,})')
LINE_BREAK_RE = re.compile(r'\r\n|\r|\n')
VERDICT_LIKE_RE = re.compile(r'^(?:[^\w`]|\d)*verdict\s*[:：]', re.IGNORECASE)
VERDICT_SHAPE_RE = re.compile(r'([^\n]*)\n\nverdict: (PASS\+NOTES|PASS|FAIL)\nhead: [0-9a-f]{40}\npatch-id: ([0-9a-f]{40})(?:\n\n|\n?\Z)')
NOT_A_TITLE_RE = re.compile(r'\s*(```|~~~|<)')
MACHINE_KEYS = ('verdict:', 'head:', 'patch-id:')
HEADING_RE = re.compile(r'^ {0,3}(#{1,6})[ \t]+(.*?)[ \t#]*$')
NOTE_ITEM_RE = re.compile(r'^[-*+] ')
NOTE_CLOSED_RE = re.compile(r'(→ FAIL|→ #\d+|不處理：\S.*)$')
RED_JOB_CONCLUSIONS = frozenset({'failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure'})

Gh = Callable[[list[str]], str]


class Returned(Exception):
    pass


class MergedUntested(Exception):
    pass


class Withdrawn(Exception):
    pass


def gh_cli(args: list[str]) -> str:
    done = subprocess.run(['gh', *args], capture_output=True, text=True)
    if done.returncode != 0:
        raise RuntimeError(f'gh {" ".join(args[:3])} 失敗：{done.stderr.strip() or done.stdout.strip()}')
    return done.stdout


def patch_id_cli(repo: str, number: int) -> str | None:
    """`gh pr diff` 算的 patch-id；算不出來（例如超過 300 個檔，API 不給 diff）回 None。"""
    diff = subprocess.run(['gh', 'pr', 'diff', str(number), '--repo', repo], capture_output=True, text=True)
    if diff.returncode != 0:
        return None
    out = subprocess.run(['git', 'patch-id', '--stable'], input=diff.stdout, capture_output=True, text=True)
    return out.stdout.split()[0] if out.returncode == 0 and out.stdout.split() else None


def looks_like_a_verdict(comment: dict) -> bool:
    text = ''.join(ch for ch in comment.get('body', '') if unicodedata.category(ch) != 'Cf')
    return any(VERDICT_LIKE_RE.match(line) for line in LINE_BREAK_RE.split(text))


def verdict_comment(comments: list[dict]) -> dict | None:
    for comment in reversed(comments):
        if comment.get('authorAssociation') in TRUSTED_AUTHORS and looks_like_a_verdict(comment):
            return comment
    return None


def verdict_of(comments: list[dict]) -> tuple[str, str] | None:
    comment = verdict_comment(comments)
    if comment is None:
        return None
    found = VERDICT_SHAPE_RE.match('\n'.join(LINE_BREAK_RE.split(comment.get('body', ''))))
    title = found.group(1) if found else ''
    if not title.strip() or NOT_A_TITLE_RE.match(title) or any(key in title for key in MACHINE_KEYS):
        raise Returned(
            '最新的判定不合判定的形狀：第一段一行標題或說明（不含 `verdict:`、`head:`、`patch-id:`，不以 ```、~~~ 或 < 開頭），'
            '空一行，第二段恰好 `verdict:`、`head:`、`patch-id:` 三行，行尾不留空白，之後空一行或結束。不往前讀較舊的判定，要照形狀重貼判定。'
        )
    return found.group(2), found.group(3)


def notes_problems(body: str, word: str) -> list[str]:
    problems: list[str] = []
    fence: str | None = None
    in_notes = False
    for line in body.splitlines():
        found = FENCE_RE.match(line)
        if fence is not None:
            if found and found.group(1)[0] == fence[0] and len(found.group(1)) >= len(fence) and not line[found.end():].strip():
                fence = None
            continue
        if found:
            fence = found.group(1)
            continue
        heading = HEADING_RE.match(line)
        if heading and len(heading.group(1)) <= 3:
            in_notes = heading.group(2).strip().upper() == 'NOTES'
            continue
        if not in_notes or not NOTE_ITEM_RE.match(line):
            continue
        first = line.rstrip()
        mark = NOTE_CLOSED_RE.search(first)
        if mark is None:
            problems.append(f'沒有結案標記：`{first}`')
        elif mark.group(1) == '→ FAIL' and word != 'FAIL':
            problems.append(f'判定是 {word}，這一條卻標 `→ FAIL`：`{first}`')
    if fence is not None:
        problems.append(f'有一個 `{fence}` 開的 code block 沒關上，讀不準 NOTES 在哪裡')
    return problems


def gate_state(rollup: list[dict]) -> str:
    """`ok`、`pending` 或 `red:<原因>`。"""

    def started(check: dict) -> str:
        at = check.get('startedAt') or ''
        return at if at and not at.startswith('0001') else '9999'

    def newest(name: str) -> dict | None:
        runs = [c for c in rollup if c.get('name') == name]
        return max(runs, key=started) if runs else None

    gate = newest('gate')
    if gate is None or gate.get('status') != 'COMPLETED':
        return 'pending'
    conclusion = gate.get('conclusion')
    if conclusion == 'SUCCESS':
        return 'ok'
    if conclusion == 'SKIPPED':
        plan = newest('plan')
        if plan is not None and plan.get('status') == 'COMPLETED' and plan.get('conclusion') == 'SUCCESS':
            return 'ok'
        return 'red:gate 被跳過，但 plan 沒成功'
    return f'red:gate 的結論是 {conclusion}'


class Queue:
    def __init__(
        self,
        repo: str,
        gh: Gh = gh_cli,
        patch_id: Callable[[str, int], str | None] = patch_id_cli,
        sleep: Callable[[float], None] = time.sleep,
        clock: Callable[[], float] = time.monotonic,
        timeout: float = GATE_TIMEOUT_SECONDS,
        budget: float = RUN_BUDGET_SECONDS,
        merge_ref_timeout: float = MERGE_REF_TIMEOUT_SECONDS,
        ci_timeout: float = CI_TIMEOUT_SECONDS,
    ) -> None:
        self.repo = repo
        self.gh = gh
        self.patch_id = patch_id
        self.sleep = sleep
        self.clock = clock
        self.timeout = timeout
        self.budget = budget
        self.merge_ref_timeout = merge_ref_timeout
        self.ci_timeout = ci_timeout
        self.fatal: str | None = None

    def view(self, number: int) -> dict:
        fields = 'state,headRefOid,headRefName,baseRefName,labels,comments,statusCheckRollup'
        return json.loads(self.gh(['pr', 'view', str(number), '--repo', self.repo, '--json', fields]))

    def api(self, path: str, jq: str) -> str:
        return self.gh(['api', f'repos/{self.repo}/{path}', '--jq', jq]).strip()

    def queued(self) -> list[int]:
        out = self.gh(['pr', 'list', '--repo', self.repo, '--label', LABEL, '--base', BASE, '--state', 'open', '--json', 'number', '--limit', '100'])
        return sorted(item['number'] for item in json.loads(out))

    def behind(self, base: str, head: str) -> int:
        return int(self.api(f'compare/{base}...{head}', '.behind_by'))

    def tip(self, base: str) -> str:
        return self.api(f'git/ref/heads/{base}', '.object.sha')

    def commit(self, sha: str) -> tuple[str, list[str]]:
        found = json.loads(self.api(f'git/commits/{sha}', '{tree: .tree.sha, parents: [.parents[].sha]}'))
        return found['tree'], found['parents']

    def merge_commit_sha(self, number: int) -> str:
        return self.api(f'pulls/{number}', '.merge_commit_sha // ""')

    def check_current(self, number: int, pr: dict, recorded: str) -> None:
        head = pr['headRefOid']
        behind = self.behind(pr['baseRefName'], head)
        if behind > 0:
            raise Returned(f'落後 {pr["baseRefName"]} {behind} 個 commit。排隊合併不自己同步：在本機 merge 後 push，patch-id 變了就重判。')
        current = self.patch_id(self.repo, number)
        if current is None:
            raise Returned('算不出 patch-id（例如 `gh pr diff` 超過 300 個檔案），沒辦法確認判定還涵蓋這份程式碼，要重判。')
        if current != recorded:
            raise Returned(f'patch-id 變了：判定記的是 {recorded}，現在是 {current}。要重判。')

    def require_head(self, pr: dict, head: str) -> None:
        if pr['headRefOid'] != head:
            raise Returned(f'head 從 {head} 變成 {pr["headRefOid"]}，要重判。')

    def require_open(self, pr: dict) -> None:
        if pr['state'] != 'OPEN':
            raise Returned(f'PR 已經是 {pr["state"]}。')

    def require_label(self, pr: dict) -> None:
        if LABEL not in [label['name'] for label in pr['labels']]:
            raise Withdrawn(f'排隊合併沒有合：等的期間 `{LABEL}` 標籤被拿掉，當成撤回排隊。要再排，掛回 `{LABEL}` 後跑 `gh workflow run queue.yml`。')

    def require_base(self, base: str, sha: str) -> None:
        now = self.tip(base)
        if now != sha:
            raise Returned(f'{base} 從候選的 {sha} 前進到 {now}，跑過的樹不再是合進去的樹。在本機同步後 push，再排一次。')

    def wait_for_gate(self, number: int, head: str) -> None:
        deadline = self.clock() + self.timeout
        while True:
            pr = self.view(number)
            self.require_open(pr)
            self.require_head(pr, head)
            state = gate_state(pr['statusCheckRollup'])
            if state == 'ok':
                return
            if state.startswith('red:'):
                raise Returned(state[4:] + '。')
            if self.clock() >= deadline:
                raise Returned(f'等了 {int(self.timeout // 60)} 分鐘 gate 還沒完成。')
            self.sleep(POLL_SECONDS)

    def read_verdict(self, pr: dict) -> tuple[str, str]:
        comment = verdict_comment(pr['comments'])
        verdict = verdict_of(pr['comments'])
        if comment is None or verdict is None:
            raise Returned('PR 上沒有可信作者貼的、帶 `verdict:` 行的 verifier 判定。')
        if verdict[0] == 'FAIL':
            raise Returned('最新的判定不是 PASS 或 PASS+NOTES。')
        problems = notes_problems(comment.get('body', ''), verdict[0])
        if problems:
            raise Returned('判定的 NOTES 沒有全部結案：\n' + '\n'.join(f'- {p}' for p in problems))
        return verdict[0], verdict[1]

    def check_merge_ref(self, number: int, base_sha: str, head: str, tree: str) -> None:
        """GitHub 重算測試合併 commit 有延遲，所以輪詢到對上或逾時。"""
        deadline = self.clock() + self.merge_ref_timeout
        while True:
            sha = self.merge_commit_sha(number)
            if sha:
                merged_tree, parents = self.commit(sha)
                if parents == [base_sha, head]:
                    if merged_tree != tree:
                        raise Returned(f'GitHub 的測試合併 commit {sha} 的 tree 是 {merged_tree}，不是候選的 {tree}。')
                    return
            if self.clock() >= deadline:
                raise Returned(f'等了 {int(self.merge_ref_timeout // 60)} 分鐘，GitHub 的測試合併 commit 還不是 {base_sha} 加 {head}。')
            self.sleep(POLL_SECONDS)

    def runs(self, ref: str) -> list[dict]:
        out = self.gh(['run', 'list', '--repo', self.repo, '--workflow', FULL_CI, '--branch', ref, '--event', 'workflow_dispatch', '--json', 'databaseId,headSha', '--limit', '50'])
        return json.loads(out)

    def run_full_ci(self, number: int, ref: str, head: str, base: str, base_sha: str) -> int:
        """`gh workflow run` 只在拿得到時才回 run 的網址，所以用「dispatch 前沒有、headSha 是 head」認出這一輪。"""
        before = {run['databaseId'] for run in self.runs(ref)}
        self.gh(['workflow', 'run', FULL_CI, '--repo', self.repo, '--ref', ref, '-f', f'pr={number}'])
        deadline = self.clock() + self.ci_timeout
        run_id: int | None = None
        while True:
            self.sleep(POLL_SECONDS)
            if run_id is None:
                fresh = [run['databaseId'] for run in self.runs(ref) if run['databaseId'] not in before and run['headSha'] == head]
                run_id = min(fresh) if fresh else None
            try:
                pr = self.view(number)
                self.require_open(pr)
                self.require_head(pr, head)
                self.require_base(base, base_sha)
            except Returned:
                if run_id is not None:
                    self.gh(['run', 'cancel', str(run_id), '--repo', self.repo])
                raise
            if run_id is not None:
                run = json.loads(self.gh(['run', 'view', str(run_id), '--repo', self.repo, '--json', 'status,conclusion,jobs,url']))
                if run['status'] == 'completed':
                    if run['conclusion'] == 'success':
                        return run_id
                    red = [job['name'] for job in run.get('jobs', []) if job.get('conclusion') in RED_JOB_CONCLUSIONS]
                    raise Returned(f'完整 CI 是 {run["conclusion"]}：{run.get("url", run_id)}\n紅的 job：{"、".join(red) or "（讀不到）"}')
            if self.clock() >= deadline:
                if run_id is not None:
                    self.gh(['run', 'cancel', str(run_id), '--repo', self.repo])
                where = f'run {run_id}' if run_id is not None else '（dispatch 之後一直找不到那一輪）'
                raise Returned(f'等了 {int(self.ci_timeout // 60)} 分鐘完整 CI 還沒跑完：{where}。')

    def process(self, number: int) -> str:
        try:
            pr = self.view(number)
            if pr['state'] != 'OPEN' or LABEL not in [label['name'] for label in pr['labels']]:
                return 'skipped'
            base = pr['baseRefName']
            if base != BASE:
                raise Returned(f'base 是 {base}，排隊合併只合進 {BASE}。')
            _, recorded = self.read_verdict(pr)
            head = pr['headRefOid']
            self.check_current(number, pr, recorded)
            self.wait_for_gate(number, head)
            base_sha = self.tip(base)
            self.check_current(number, pr, recorded)
            tree, _ = self.commit(head)
            self.check_merge_ref(number, base_sha, head, tree)
            run_id = self.run_full_ci(number, pr['headRefName'], head, base, base_sha)
            pr = self.view(number)
            self.require_open(pr)
            self.require_head(pr, head)
            _, recorded = self.read_verdict(pr)
            self.check_current(number, pr, recorded)
            self.require_base(base, base_sha)
            self.check_merge_ref(number, base_sha, head, tree)
            last = self.view(number)
            self.require_label(last)
            if self.read_verdict(last)[1] != recorded:
                raise Returned(f'合併前最後一次讀到的判定換了 patch-id，不是跑過的 {recorded}。要重判。')
            try:
                self.gh(['pr', 'merge', str(number), '--repo', self.repo, '--squash', '--match-head-commit', head])
            except RuntimeError as error:
                raise Returned(f'合併被拒：{error}') from error
            if self.view(number)['state'] != 'MERGED':
                raise Returned('`gh pr merge` 回報成功，但 PR 沒有進入 MERGED。')
        except Withdrawn as reason:
            self.gh(['pr', 'comment', str(number), '--repo', self.repo, '--body', str(reason)])
            return f'withdrawn: {reason}'
        except Returned as reason:
            self.return_to_engineer(number, str(reason))
            return f'returned: {reason}'
        except (RuntimeError, ValueError, KeyError) as error:
            self.return_to_engineer(number, f'排隊合併自己出錯：{error}')
            return f'returned: {error}'
        try:
            self.verify_merged(number, base_sha, tree)
        except MergedUntested as problem:
            return f'failed: {problem}'
        try:
            self.gh(['workflow', 'run', CACHE_RUN, '--repo', self.repo, '--ref', base, '-f', f'run={run_id}', '-f', f'pr={number}'])
        except RuntimeError as error:
            self.gh(['pr', 'comment', str(number), '--repo', self.repo, '--body', f'已合併，但 dispatch {CACHE_RUN} 失敗，請手動 dispatch（`-f run={run_id}`）：{error}'])
        return 'merged'

    def verify_merged(self, number: int, base_sha: str, tree: str) -> None:
        try:
            sha = self.merge_commit_sha(number)
            merged_tree, parents = self.commit(sha)
            problem = None if parents == [base_sha] and merged_tree == tree else (
                f'合併 commit {sha} 的父親是 {parents}、tree 是 {merged_tree}；跑過完整 CI 的是 {base_sha} 上的 {tree}'
            )
        except (RuntimeError, ValueError, KeyError) as error:
            problem = f'核不了合併 commit：{error}'
        if problem is None:
            return
        try:
            self.gh(['workflow', 'run', FULL_CI, '--repo', self.repo, '--ref', BASE])
            rerun = f'已對 {BASE} dispatch {FULL_CI} 補跑完整 CI。'
        except RuntimeError as error:
            rerun = f'對 {BASE} dispatch {FULL_CI} 也失敗了，請手動補跑：{error}'
        self.gh(['pr', 'comment', str(number), '--repo', self.repo, '--body', f'排隊合併：已合併，但合進去的樹不是跑過完整 CI 的那棵。{problem}。{rerun}'])
        raise MergedUntested(problem)

    def return_to_engineer(self, number: int, reason: str) -> None:
        self.gh(['pr', 'edit', str(number), '--repo', self.repo, '--remove-label', LABEL])
        body = f'排隊合併退回：{reason}\n\n標籤已拿掉；在本機同步並重新核對 patch-id（變了就重判），再掛一次 `{LABEL}`，然後跑 `gh workflow run queue.yml`。'
        self.gh(['pr', 'comment', str(number), '--repo', self.repo, '--body', body])

    def drain(self, only: int | None = None) -> list[tuple[int, str]]:
        results: list[tuple[int, str]] = []
        seen: set[int] = set()
        started = self.clock()
        while self.clock() - started < self.budget:
            try:
                pending = [only] if only is not None else self.queued()
            except (RuntimeError, ValueError, KeyError) as error:
                self.fatal = f'列不出排隊的 PR，沒有對象可以退回，整輪中止：{error}'
                break
            fresh = [n for n in pending if n not in seen]
            if not fresh:
                break
            seen.add(fresh[0])
            try:
                results.append((fresh[0], self.process(fresh[0])))
            except RuntimeError as error:
                results.append((fresh[0], f'failed: 退回也失敗，標籤可能還在：{error}'))
        return results


def main(argv: list[str]) -> int:
    repo = os.environ['GITHUB_REPOSITORY']
    only = int(argv[1]) if len(argv) > 1 else None
    queue = Queue(repo)
    results = queue.drain(only)
    for number, result in results:
        print(f'#{number}: {result}')
    if queue.fatal:
        print(f'::error::{queue.fatal}')
        return 1
    failed = [number for number, result in results if result.startswith('failed:')]
    if failed:
        print(f'::error::失敗的 PR：{", ".join(f"#{n}" for n in failed)}')
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
