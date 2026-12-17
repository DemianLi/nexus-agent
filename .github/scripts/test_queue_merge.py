from __future__ import annotations

import contextlib
import io
import json
import os
import shlex
import unittest
from unittest import mock
from pathlib import Path

import yaml

from queue_merge import (
    CI_TIMEOUT_SECONDS,
    GATE_TIMEOUT_SECONDS,
    MERGE_REF_TIMEOUT_SECONDS,
    PR_WORST_SECONDS,
    RUN_BUDGET_SECONDS,
    Queue,
    Returned,
    gate_state,
    main,
    notes_problems,
    verdict_of,
)

ROOT = Path(__file__).resolve().parents[2]

HEAD = 'a' * 40
NEW_HEAD = 'b' * 40
BASE_SHA = 'c' * 40
NEW_BASE = 'f' * 40
TREE = '3' * 40
OTHER_TREE = '4' * 40
TEST_MERGE = 'd' * 40
SQUASH = 'e' * 40
PID = '1' * 40
OTHER_PID = '2' * 40
RUN = 101
QUEUE_WORKFLOW = ROOT / '.github' / 'workflows' / 'queue.yml'


def load(path: Path) -> dict:
    return yaml.safe_load(path.read_text())


def strings(node: object, where: str = '') -> list[tuple[str, str]]:
    if isinstance(node, dict):
        found = []
        for key, value in node.items():
            here = f'{where}.{key}' if where else str(key)
            found += [(here, str(key))] + strings(value, here)
        return found
    if isinstance(node, list):
        return [pair for i, value in enumerate(node) for pair in strings(value, f'{where}.{i}')]
    return [(where, node)] if isinstance(node, str) else []


def check(name: str, status: str = 'COMPLETED', conclusion: str | None = 'SUCCESS', started: str = '2026-11-24T10:00:00Z') -> dict:
    return {'name': name, 'status': status, 'conclusion': conclusion, 'startedAt': started}


GREEN = [check('plan'), check('gate')]


def verdict(word: str = 'PASS', pid: str = PID, author: str = 'OWNER', extra: str = '') -> dict:
    return {'body': f'## verifier 判定\n\nverdict: {word}\npatch-id: {pid}\n{extra}', 'authorAssociation': author}


def run_state(status: str = 'completed', conclusion: str | None = 'success', jobs: list[dict] | None = None) -> dict:
    return {'status': status, 'conclusion': conclusion, 'jobs': jobs or [], 'url': f'https://example.test/runs/{RUN}'}


class FakeGh:
    def __init__(self, **pr: object) -> None:
        self.pr: dict = {
            'state': 'OPEN',
            'headRefOid': HEAD,
            'headRefName': 'feat/x',
            'baseRefName': 'develop',
            'labels': [{'name': 'queue'}],
            'comments': [verdict()],
            'statusCheckRollup': GREEN,
            **pr,
        }
        self.calls: list[list[str]] = []
        self.behind_by = 0
        self.queue = [7]
        self.merge_error: str | None = None
        self.views: list[dict] = []
        self.merged_state = 'MERGED'
        self.fail_on: str | None = None
        self.dispatch_error: str | None = None
        self.on: dict[tuple[str, ...], str | Exception] = {}
        self.tips: list[str] = [BASE_SHA]
        self.commits: dict[str, dict] = {
            HEAD: {'tree': TREE, 'parents': [BASE_SHA]},
            TEST_MERGE: {'tree': TREE, 'parents': [BASE_SHA, HEAD]},
            SQUASH: {'tree': TREE, 'parents': [BASE_SHA]},
        }
        self.test_merges: list[str] = [TEST_MERGE]
        self.squash = SQUASH
        self.old_runs: list[dict] = []
        self.run_views: list[dict] = [run_state()]
        self.run_listed = True
        self.new_runs: list[dict] = []
        self.run_views_by_id: dict[str, dict] = {}

    @staticmethod
    def take(answers: list):
        return answers.pop(0) if len(answers) > 1 else answers[0]

    def dispatched(self) -> bool:
        return any(c[:3] == ['workflow', 'run', 'post-merge.yml'] for c in self.calls[:-1])

    def __call__(self, args: list[str]) -> str:
        self.calls.append(args)
        for prefix, answer in self.on.items():
            if args[: len(prefix)] == list(prefix):
                if isinstance(answer, Exception):
                    raise answer
                return answer
        if self.fail_on and args[0] == self.fail_on:
            raise RuntimeError(f'gh {args[0]} 失敗：Resource not accessible by integration')
        if args[:2] == ['workflow', 'run'] and self.dispatch_error:
            raise RuntimeError(self.dispatch_error)
        if args[:2] == ['pr', 'view']:
            if self.views:
                return json.dumps({**self.pr, **self.views.pop(0)})
            state = self.merged_state if self.merged else self.pr['state']
            return json.dumps({**self.pr, 'state': state})
        if args[:2] == ['pr', 'list']:
            return json.dumps([{'number': n} for n in self.queue])
        if args[0] == 'api':
            path = args[1].split('/', 3)[3]
            if path.startswith('compare/'):
                return f'{self.behind_by}\n'
            if path.startswith('git/ref/heads/'):
                return self.take(self.tips) + '\n'
            if path.startswith('git/commits/'):
                return json.dumps(self.commits[path.rsplit('/', 1)[1]])
            if path.startswith('pulls/'):
                return (self.squash if self.merged else self.take(self.test_merges)) + '\n'
            raise AssertionError(f'沒料到的 api：{path}')
        if args[:2] == ['run', 'list']:
            fresh = [{'databaseId': RUN, 'headSha': HEAD}] if self.dispatched() and self.run_listed else []
            return json.dumps(self.old_runs + (self.new_runs if self.dispatched() else []) + fresh)
        if args[:2] == ['run', 'view']:
            if args[2] in self.run_views_by_id:
                return json.dumps(self.run_views_by_id[args[2]])
            return json.dumps(self.take(self.run_views))
        if args[:2] == ['pr', 'merge']:
            if self.merge_error:
                raise RuntimeError(self.merge_error)
            self.merged = True
            return ''
        if args[:2] == ['pr', 'edit']:
            self.queue = [n for n in self.queue if str(n) != args[2]]
        return ''

    merged = False

    def ran(self, *prefix: str) -> list[list[str]]:
        return [c for c in self.calls if c[: len(prefix)] == list(prefix)]


def make(gh: FakeGh, current: str | None = PID, clock_step: float = 0.0) -> Queue:
    ticks = {'now': 0.0}

    def sleep(seconds: float) -> None:
        ticks['now'] += seconds + clock_step

    return Queue('o/r', gh=gh, patch_id=lambda repo, number: current, sleep=sleep, clock=lambda: ticks['now'], timeout=120, merge_ref_timeout=120, ci_timeout=600)


FULL_CI_DISPATCH = ['workflow', 'run', 'post-merge.yml', '--repo', 'o/r', '--ref', 'feat/x', '-f', 'pr=7']
CACHE_DISPATCH = ['workflow', 'run', 'develop-cache.yml', '--repo', 'o/r', '--ref', 'develop', '-f', f'run={RUN}', '-f', 'pr=7']


class Merges(unittest.TestCase):
    def test_full_ci_on_the_pr_branch_then_squash_merge_pins_head_and_dispatches_the_cache_run(self) -> None:
        gh = FakeGh()
        self.assertEqual(make(gh).process(7), 'merged')
        self.assertEqual(
            gh.ran('pr', 'merge'),
            [['pr', 'merge', '7', '--repo', 'o/r', '--squash', '--match-head-commit', HEAD]],
        )
        self.assertEqual(gh.ran('workflow', 'run'), [FULL_CI_DISPATCH, CACHE_DISPATCH])
        merge_at = gh.calls.index(gh.ran('pr', 'merge')[0])
        self.assertLess(gh.calls.index(FULL_CI_DISPATCH), merge_at, '完整 CI 要在合併之前')
        self.assertEqual(gh.ran('pr', 'edit'), [])
        self.assertEqual(gh.ran('run', 'cancel'), [])

    def test_skipped_gate_counts_when_plan_succeeded(self) -> None:
        gh = FakeGh(statusCheckRollup=[check('plan'), check('gate', conclusion='SKIPPED')])
        self.assertEqual(make(gh).process(7), 'merged')

    def test_waits_for_a_running_gate(self) -> None:
        gh = FakeGh()
        gh.views = [{}, {'statusCheckRollup': [check('plan'), check('gate', status='IN_PROGRESS', conclusion=None)]}, {}, {}]
        self.assertEqual(make(gh).process(7), 'merged')

    def test_drain_takes_oldest_first_and_each_pr_once(self) -> None:
        gh = FakeGh()
        gh.queue = [9, 7]
        results = make(gh).drain()
        self.assertEqual([n for n, _ in results], [7, 9])


class Returns(unittest.TestCase):
    def assert_returned(self, gh: FakeGh, queue: Queue, needle: str, tried_merge: bool = False) -> None:
        result = queue.process(7)
        self.assertTrue(result.startswith('returned'), result)
        if not tried_merge:
            self.assertEqual(gh.ran('pr', 'merge'), [], '退回的 PR 不能被合併')
        self.assertNotIn(CACHE_DISPATCH, gh.ran('workflow', 'run'))
        self.assertEqual(gh.ran('pr', 'edit'), [['pr', 'edit', '7', '--repo', 'o/r', '--remove-label', 'queue']])
        comment = gh.ran('pr', 'comment')
        self.assertEqual(len(comment), 1)
        self.assertIn(needle, comment[0][-1])

    def test_patch_id_changed_since_the_verdict(self) -> None:
        gh = FakeGh()
        self.assert_returned(gh, make(gh, current=OTHER_PID), 'patch-id 變了')

    def test_patch_id_unavailable_counts_as_changed(self) -> None:
        gh = FakeGh()
        self.assert_returned(gh, make(gh, current=None), '算不出 patch-id')

    def test_red_gate(self) -> None:
        gh = FakeGh(statusCheckRollup=[check('plan'), check('gate', conclusion='FAILURE')])
        self.assert_returned(gh, make(gh), 'FAILURE')

    def test_behind_develop_is_returned_not_synced(self) -> None:
        gh = FakeGh()
        gh.behind_by = 2
        self.assert_returned(gh, make(gh), '落後 develop 2')

    def test_only_develop_is_a_valid_base_even_for_a_single_pr_run(self) -> None:
        gh = FakeGh(baseRefName='main')
        self.assert_returned(gh, make(gh), '只合進 develop')

    def test_no_verdict(self) -> None:
        gh = FakeGh(comments=[{'body': '好了'}])
        self.assert_returned(gh, make(gh), '帶 `verdict:` 行')

    def test_verdict_without_patch_id_is_returned(self) -> None:
        gh = FakeGh(comments=[{'body': 'verdict: PASS', 'authorAssociation': 'OWNER'}])
        self.assert_returned(gh, make(gh), '沒有 `patch-id:` 行')

    def test_latest_verdict_fail(self) -> None:
        gh = FakeGh(comments=[verdict('PASS'), verdict('FAIL')])
        self.assert_returned(gh, make(gh), '不是 PASS')

    def test_head_moves_while_waiting(self) -> None:
        gh = FakeGh()
        gh.views = [{}, {'statusCheckRollup': [check('plan'), check('gate', status='IN_PROGRESS', conclusion=None)]}, {'headRefOid': NEW_HEAD}]
        self.assert_returned(gh, make(gh), '變成')

    def test_head_moves_after_the_gate_turned_green(self) -> None:
        gh = FakeGh()
        gh.views = [{}, {}, {'headRefOid': NEW_HEAD}]
        self.assert_returned(gh, make(gh), '變成')

    def test_verdict_turns_fail_while_the_full_ci_runs(self) -> None:
        gh = FakeGh()
        gh.views = [{}, {}, {}, {'comments': [verdict('PASS'), verdict('FAIL')]}]
        self.assert_returned(gh, make(gh), '不是 PASS')

    def test_verdict_disappears_while_the_full_ci_runs(self) -> None:
        gh = FakeGh()
        gh.views = [{}, {}, {}, {'comments': [{'body': '好了'}]}]
        self.assert_returned(gh, make(gh), '帶 `verdict:` 行')

    def test_newer_verdict_for_another_patch_is_checked_against_the_current_diff(self) -> None:
        gh = FakeGh()
        gh.views = [{}, {}, {}, {'comments': [verdict('PASS'), verdict('PASS', OTHER_PID)]}]
        self.assert_returned(gh, make(gh), 'patch-id 變了')

    def test_patch_id_changes_while_gate_runs(self) -> None:
        gh = FakeGh()
        answers = iter([PID, OTHER_PID])
        queue = Queue('o/r', gh=gh, patch_id=lambda repo, number: next(answers), sleep=lambda s: None, clock=lambda: 0.0, timeout=120)
        self.assert_returned(gh, queue, 'patch-id 變了')

    def test_develop_moves_while_gate_runs(self) -> None:
        gh = FakeGh()
        behind = iter([0, 3])
        original = gh

        def call(args: list[str]) -> str:
            if args[0] == 'api' and '/compare/' in args[1]:
                gh.calls.append(args)
                return f'{next(behind)}\n'
            return original(args)

        queue = Queue('o/r', gh=call, patch_id=lambda repo, number: PID, sleep=lambda s: None, clock=lambda: 0.0, timeout=120)
        self.assert_returned(gh, queue, '落後 develop 3')

    def test_gate_never_finishes(self) -> None:
        gh = FakeGh(statusCheckRollup=[check('plan'), check('gate', status='IN_PROGRESS', conclusion=None)])
        self.assert_returned(gh, make(gh), '還沒完成')

    def test_merge_refused_is_returned_with_the_reason(self) -> None:
        gh = FakeGh()
        gh.merge_error = 'Head branch was modified'
        self.assert_returned(gh, make(gh), 'Head branch was modified', tried_merge=True)

    def test_merge_reported_but_pr_not_merged(self) -> None:
        gh = FakeGh()
        gh.merged_state = 'OPEN'
        self.assert_returned(gh, make(gh), '沒有進入 MERGED', tried_merge=True)

    def test_unlabeled_or_closed_pr_is_skipped(self) -> None:
        gh = FakeGh(labels=[])
        self.assertEqual(make(gh).process(7), 'skipped')
        self.assertEqual(gh.ran('pr', 'merge'), [])


class Withdrawn(unittest.TestCase):
    def assert_withdrawn(self, gh: FakeGh) -> None:
        result = make(gh).process(7)
        self.assertTrue(result.startswith('withdrawn'), result)
        self.assertEqual(gh.ran('pr', 'merge'), [])
        self.assertEqual(gh.ran('pr', 'edit'), [])
        comment = gh.ran('pr', 'comment')
        self.assertEqual(len(comment), 1)
        self.assertIn('`queue` 標籤被拿掉', comment[0][-1])

    def test_label_removed_while_the_gate_runs_is_not_merged(self) -> None:
        gh = FakeGh(labels=[])
        gh.views = [{'labels': [{'name': 'queue'}], 'statusCheckRollup': [check('plan'), check('gate', status='IN_PROGRESS', conclusion=None)]}]
        self.assert_withdrawn(gh)

    def test_label_removed_just_before_the_merge_is_not_merged(self) -> None:
        gh = FakeGh()
        gh.views = [{}, {}, {}, {}, {'labels': []}]
        self.assert_withdrawn(gh)

    def test_label_removed_while_the_test_merge_is_rechecked_is_not_merged(self) -> None:
        gh = FakeGh()
        pulls = []

        def call(args: list[str]) -> str:
            if args[0] == 'api' and '/pulls/' in args[1]:
                pulls.append(args)
                if len(pulls) == 2:
                    gh.pr['labels'] = []
            return gh(args)

        queue = make(gh)
        queue.gh = call
        self.assertTrue(queue.process(7).startswith('withdrawn'))
        self.assertEqual(len(pulls), 2, '標籤要在第二次核測試合併 commit 時拿掉')
        self.assertEqual(gh.ran('pr', 'merge'), [])

    def test_a_withdrawn_pr_does_not_fail_the_run(self) -> None:
        gh = FakeGh(labels=[])
        gh.views = [{'labels': [{'name': 'queue'}]}]
        out = io.StringIO()
        with mock.patch.dict(os.environ, {'GITHUB_REPOSITORY': 'o/r'}), mock.patch('queue_merge.Queue', lambda repo: make(gh)), contextlib.redirect_stdout(out):
            self.assertEqual(main(['queue_merge.py', '7']), 0)
        self.assertIn('#7: withdrawn', out.getvalue())


class Parsing(unittest.TestCase):
    def test_reads_only_the_machine_lines(self) -> None:
        body = '## PASS+NOTES\n\n上一輪 FAIL 的理由都修了。\nverdict: PASS+NOTES\npatch-id: ' + PID
        self.assertEqual(verdict_of([{'body': body, 'authorAssociation': 'MEMBER'}]), ('PASS+NOTES', PID))

    def test_a_verdict_only_inside_a_code_fence_is_unreadable_not_an_older_one(self) -> None:
        example = {'body': f'格式範例：\n```\nverdict: PASS\npatch-id: {OTHER_PID}\n```\n', 'authorAssociation': 'OWNER'}
        tilde = {'body': f'~~~~\nverdict: PASS\npatch-id: {OTHER_PID}\n~~~~', 'authorAssociation': 'OWNER'}
        for older in ('FAIL', 'PASS'):
            for newest in (example, tilde):
                with self.assertRaisesRegex(Returned, '都在 code block 裡'):
                    verdict_of([verdict(older), newest])

    def test_a_fenced_example_after_a_fail_is_returned_not_merged(self) -> None:
        example = {'body': f'格式範例：\n```\nverdict: PASS\npatch-id: {PID}\n```\n', 'authorAssociation': 'OWNER'}
        gh = FakeGh(comments=[verdict('FAIL'), example])
        self.assertTrue(make(gh).process(7).startswith('returned'))
        self.assertEqual(gh.ran('pr', 'merge'), [])

    def test_fence_lines_that_commonmark_does_not_treat_as_a_fence_do_not_hide_a_fail(self) -> None:
        fail = f'verdict: FAIL\nhead: {HEAD}\npatch-id: {PID}'
        bodies = {
            'info string 含反引號': f'## 重判\n```verdict: PASS``` 這種範例行現在不算\n{fail}',
            'info string 結尾是反引號': f'## 重判\n```bash`\n{fail}',
            '\\x85 在反引號前': f'## 重判 見下\x85```\n{fail}',
            '\\u2028 在句中': f'{fail}\n說明：舊格式寫成\u2028verdict: PASS\u2028這種',
            '關閉 fence 後接全形空白': f'{fail}\n範例：\n```\n```\u3000\nverdict: PASS\n```\n```',
            '行內 code 開頭的行': f'{fail}\n```x` 是行內 code\n```\nverdict: PASS\n```\n```',
        }
        for name, body in bodies.items():
            with self.subTest(name):
                comments = [verdict('PASS'), {'body': body, 'authorAssociation': 'OWNER'}]
                if 'verdict: PASS\n' not in body:
                    self.assertEqual(verdict_of(comments), ('FAIL', PID))
                gh = FakeGh(comments=comments)
                self.assertTrue(make(gh).process(7).startswith('returned'))
                self.assertEqual(gh.ran('pr', 'merge'), [])

    def test_a_fence_opened_in_a_list_item_is_returned_not_merged(self) -> None:
        body = f'## 重判\n- 重現：\n  ```\n  $ python3 x.py\nverdict: FAIL\nhead: {HEAD}\npatch-id: {PID}'
        gh = FakeGh(comments=[verdict('PASS'), {'body': body, 'authorAssociation': 'OWNER'}])
        self.assertTrue(make(gh).process(7).startswith('returned'))
        self.assertEqual(gh.ran('pr', 'merge'), [])

    def test_disagreeing_verdict_or_patch_id_lines_in_one_comment_are_unreadable(self) -> None:
        for body in (f'verdict: FAIL\npatch-id: {PID}\nverdict: PASS', f'verdict: PASS\npatch-id: {PID}\npatch-id: {OTHER_PID}'):
            with self.subTest(body), self.assertRaisesRegex(Returned, '不一致'):
                verdict_of([{'body': body, 'authorAssociation': 'OWNER'}])

    def test_repeated_agreeing_lines_are_read(self) -> None:
        body = f'verdict: PASS\npatch-id: {PID}\n\n摘要：\nverdict: PASS\npatch-id: {PID}'
        self.assertEqual(verdict_of([{'body': body, 'authorAssociation': 'OWNER'}]), ('PASS', PID))

    def test_patch_id_only_inside_a_code_fence_is_missing(self) -> None:
        body = f'verdict: PASS\n```text\npatch-id: {PID}\n```'
        self.assertEqual(verdict_of([{'body': body, 'authorAssociation': 'OWNER'}]), ('PASS', None))

    def test_a_tilde_fence_info_string_may_contain_backticks(self) -> None:
        body = f'verdict: PASS\npatch-id: {PID}\n~~~ `x`\npatch-id: {OTHER_PID}\n~~~'
        self.assertEqual(verdict_of([{'body': body, 'authorAssociation': 'OWNER'}]), ('PASS', PID))

    def test_verdict_after_an_unclosed_fence_is_not_read(self) -> None:
        body = f'```\nverdict: PASS\npatch-id: {OTHER_PID}'
        with self.assertRaisesRegex(Returned, '都在 code block 裡'):
            verdict_of([verdict('FAIL'), {'body': body, 'authorAssociation': 'OWNER'}])

    def test_lines_after_a_closed_fence_are_read(self) -> None:
        body = f'```\n$ python3 x.py\n```\nverdict: PASS\npatch-id: {PID}'
        self.assertEqual(verdict_of([{'body': body, 'authorAssociation': 'OWNER'}]), ('PASS', PID))

    def test_a_fenced_verdict_line_that_disagrees_is_unreadable(self) -> None:
        body = f'上一輪：\n```\nverdict: FAIL\n```\nverdict: PASS\npatch-id: {PID}'
        with self.assertRaisesRegex(Returned, '不一致'):
            verdict_of([{'body': body, 'authorAssociation': 'OWNER'}])

    def test_a_fail_hidden_by_a_list_item_fence_is_returned_not_merged(self) -> None:
        body = f'verdict: PASS\npatch-id: {PID}\n- x\n  ```\n  y\nverdict: FAIL\n```'
        gh = FakeGh(comments=[{'body': body, 'authorAssociation': 'OWNER'}])
        self.assertTrue(make(gh).process(7).startswith('returned'))
        self.assertEqual(gh.ran('pr', 'merge'), [])

    def test_a_newest_verdict_with_only_cr_line_breaks_is_not_skipped(self) -> None:
        newest = {'body': f'x\rverdict: FAIL\rpatch-id: {OTHER_PID}', 'authorAssociation': 'OWNER'}
        self.assertEqual(verdict_of([verdict('PASS'), newest]), ('FAIL', OTHER_PID))
        gh = FakeGh(comments=[verdict('PASS'), newest])
        self.assertTrue(make(gh).process(7).startswith('returned'))
        self.assertEqual(gh.ran('pr', 'merge'), [])

    def test_newest_comment_with_a_verdict_line_wins(self) -> None:
        self.assertEqual(verdict_of([verdict('PASS', OTHER_PID), {'body': '閒聊'}, verdict('FAIL')]), ('FAIL', PID))

    def test_an_engineer_posting_a_patch_id_is_not_a_verdict(self) -> None:
        sync = {'body': f'同步完，patch-id: {OTHER_PID}', 'authorAssociation': 'OWNER'}
        self.assertEqual(verdict_of([verdict('PASS'), sync]), ('PASS', PID))

    def test_comment_from_an_untrusted_author_is_ignored(self) -> None:
        self.assertEqual(verdict_of([verdict('FAIL'), verdict('PASS', author='NONE')]), ('FAIL', PID))
        self.assertIsNone(verdict_of([verdict('PASS', author='CONTRIBUTOR')]))

    def test_old_format_verdict_without_the_machine_line_is_not_readable(self) -> None:
        self.assertIsNone(verdict_of([{'body': f'## verifier 判定：PASS\npatch-id: {PID}', 'authorAssociation': 'OWNER'}]))

    def test_no_comments_means_no_verdict(self) -> None:
        self.assertIsNone(verdict_of([]))

    def test_verdict_without_patch_id(self) -> None:
        self.assertEqual(verdict_of([{'body': 'verdict: PASS', 'authorAssociation': 'OWNER'}]), ('PASS', None))

    def test_newest_gate_run_decides(self) -> None:
        rollup = [check('gate', conclusion='FAILURE', started='2026-11-24T10:00:00Z'), check('gate', started='2026-11-24T11:00:00Z')]
        self.assertEqual(gate_state(rollup), 'ok')
        self.assertEqual(gate_state(list(reversed(rollup))), 'ok')

    def test_a_rerun_that_has_not_started_counts_as_newest(self) -> None:
        rerun = check('gate', status='QUEUED', conclusion=None, started='0001-01-01T00:00:00Z')
        self.assertEqual(gate_state([check('gate', conclusion='FAILURE'), rerun]), 'pending')
        self.assertEqual(gate_state([check('gate'), {**rerun, 'startedAt': None}]), 'pending')

    def test_skipped_gate_without_a_green_plan_is_red(self) -> None:
        self.assertTrue(gate_state([check('plan', conclusion='FAILURE'), check('gate', conclusion='SKIPPED')]).startswith('red:'))

    def test_missing_gate_is_pending(self) -> None:
        self.assertEqual(gate_state([check('plan')]), 'pending')

    def test_waits_fit_inside_the_job_timeout(self) -> None:
        self.assertEqual(GATE_TIMEOUT_SECONDS, 60 * 60)
        self.assertEqual(CI_TIMEOUT_SECONDS, 90 * 60)
        self.assertEqual(PR_WORST_SECONDS, GATE_TIMEOUT_SECONDS + 2 * MERGE_REF_TIMEOUT_SECONDS + CI_TIMEOUT_SECONDS)
        self.assertLess(RUN_BUDGET_SECONDS + PR_WORST_SECONDS, 360 * 60)


class Robustness(unittest.TestCase):
    def test_gh_failure_returns_the_pr_instead_of_leaving_the_label(self) -> None:
        gh = FakeGh()
        gh.fail_on = 'api'
        result = make(gh).process(7)
        self.assertTrue(result.startswith('returned'))
        self.assertEqual(gh.ran('pr', 'edit'), [['pr', 'edit', '7', '--repo', 'o/r', '--remove-label', 'queue']])
        self.assertIn('排隊合併自己出錯', gh.ran('pr', 'comment')[0][-1])

    def test_unreadable_pr_is_returned_and_the_next_one_is_processed(self) -> None:
        gh = FakeGh()
        gh.queue = [7, 9]
        gh.on[('pr', 'view', '7')] = RuntimeError('gh pr view 失敗：HTTP 502')
        results = make(gh).drain()
        self.assertEqual([n for n, _ in results], [7, 9])
        self.assertTrue(results[0][1].startswith('returned'))
        self.assertEqual(results[1][1], 'merged')
        self.assertEqual(gh.ran('pr', 'edit')[0], ['pr', 'edit', '7', '--repo', 'o/r', '--remove-label', 'queue'])
        self.assertIn('HTTP 502', gh.ran('pr', 'comment')[0][-1])

    def test_unparseable_pr_json_is_returned(self) -> None:
        gh = FakeGh()
        gh.on[('pr', 'view', '7')] = '<html>'
        self.assertTrue(make(gh).process(7).startswith('returned'))
        self.assertEqual(len(gh.ran('pr', 'edit')), 1)

    def test_unlistable_queue_fails_the_run_with_the_reason(self) -> None:
        gh = FakeGh()
        gh.fail_on = 'pr'
        queue = make(gh)
        self.assertEqual(queue.drain(), [])
        self.assertIn('列不出排隊的 PR', queue.fatal or '')
        self.assertIn('Resource not accessible', queue.fatal or '')
        self.assertEqual(gh.ran('pr', 'edit'), [])

    def test_failed_return_does_not_stop_the_next_pr(self) -> None:
        gh = FakeGh()
        gh.queue = [7, 9]
        gh.on[('pr', 'edit', '7')] = RuntimeError('gh pr edit 失敗：403')
        gh.on[('pr', 'view', '7')] = RuntimeError('gh pr view 失敗：502')
        results = make(gh).drain()
        self.assertTrue(results[0][1].startswith('failed:'))
        self.assertEqual(results[1], (9, 'merged'))

    def test_main_exits_nonzero_when_a_return_itself_fails(self) -> None:
        gh = FakeGh()
        gh.fail_on = 'pr'
        gh.queue = [7]
        out = io.StringIO()
        with mock.patch.dict(os.environ, {'GITHUB_REPOSITORY': 'o/r'}), mock.patch('queue_merge.Queue', lambda repo: Queue(repo, gh=gh)), contextlib.redirect_stdout(out):
            self.assertEqual(main(['queue_merge.py', '7']), 1)
        self.assertIn('::error::', out.getvalue())

    def test_main_exits_nonzero_and_names_the_reason_when_the_queue_cannot_be_listed(self) -> None:
        gh = FakeGh()
        gh.fail_on = 'pr'
        out = io.StringIO()
        with mock.patch.dict(os.environ, {'GITHUB_REPOSITORY': 'o/r'}), mock.patch('queue_merge.Queue', lambda repo: Queue(repo, gh=gh)), contextlib.redirect_stdout(out):
            self.assertEqual(main(['queue_merge.py']), 1)
        self.assertIn('::error::列不出排隊的 PR', out.getvalue())

    def test_cache_dispatch_failure_after_merge_is_reported_on_the_pr(self) -> None:
        gh = FakeGh()
        gh.on[('workflow', 'run', 'develop-cache.yml')] = RuntimeError('HTTP 403')
        self.assertEqual(make(gh).process(7), 'merged')
        self.assertIn('dispatch develop-cache.yml 失敗', gh.ran('pr', 'comment')[0][-1])
        self.assertIn(f'run={RUN}', gh.ran('pr', 'comment')[0][-1])
        self.assertEqual(gh.ran('pr', 'edit'), [])

    def test_only_develop_prs_are_listed(self) -> None:
        gh = FakeGh()
        make(gh).queued()
        listing = gh.ran('pr', 'list')[0]
        self.assertEqual(listing[listing.index('--base') + 1], 'develop')

    def test_run_stops_starting_new_prs_after_the_budget(self) -> None:
        gh = FakeGh()
        gh.queue = [7, 9]
        ticks = [0.0, 0.0]
        queue = Queue('o/r', gh=gh, patch_id=lambda repo, number: PID, sleep=lambda s: None, clock=lambda: ticks.pop(0) if ticks else 10.0, budget=5, ci_timeout=600)
        self.assertEqual([n for n, _ in queue.drain()], [7])


class FullCi(unittest.TestCase):
    def assert_returned(self, gh: FakeGh, result: str, needle: str) -> None:
        self.assertTrue(result.startswith('returned'), result)
        self.assertEqual(gh.ran('pr', 'merge'), [], '退回的 PR 不能被合併')
        self.assertNotIn(CACHE_DISPATCH, gh.ran('workflow', 'run'))
        self.assertEqual(gh.ran('pr', 'edit'), [['pr', 'edit', '7', '--repo', 'o/r', '--remove-label', 'queue']])
        self.assertIn(needle, gh.ran('pr', 'comment')[-1][-1])

    def test_red_full_ci_is_returned_with_the_run_and_the_red_jobs(self) -> None:
        gh = FakeGh()
        jobs = [{'name': '完整一輪 / e2e-per-thread', 'conclusion': 'failure'}, {'name': '完整一輪 / static', 'conclusion': 'success'}]
        gh.run_views = [run_state(conclusion='failure', jobs=jobs)]
        self.assert_returned(gh, make(gh).process(7), f'https://example.test/runs/{RUN}')
        comment = gh.ran('pr', 'comment')[-1][-1]
        self.assertIn('e2e-per-thread', comment)
        self.assertNotIn('static', comment)

    def test_waits_for_the_run_to_finish(self) -> None:
        gh = FakeGh()
        gh.run_views = [run_state('queued', None), run_state('in_progress', None), run_state()]
        self.assertEqual(make(gh).process(7), 'merged')
        self.assertEqual(len(gh.ran('run', 'view')), 3)

    def test_an_older_run_on_the_same_head_is_not_taken_for_this_one(self) -> None:
        gh = FakeGh()
        gh.old_runs = [{'databaseId': 99, 'headSha': HEAD}]
        self.assertEqual(make(gh).process(7), 'merged')
        self.assertEqual({c[2] for c in gh.ran('run', 'view')}, {str(RUN)})

    def test_develop_moving_during_the_run_cancels_it_and_returns(self) -> None:
        gh = FakeGh()
        gh.tips = [BASE_SHA, NEW_BASE]
        self.assert_returned(gh, make(gh).process(7), f'從候選的 {BASE_SHA} 前進到 {NEW_BASE}')
        self.assertEqual(gh.ran('run', 'cancel'), [['run', 'cancel', str(RUN), '--repo', 'o/r']])

    def test_head_moving_during_the_run_cancels_it_and_returns(self) -> None:
        gh = FakeGh()
        gh.views = [{}, {}, {'headRefOid': NEW_HEAD}]
        self.assert_returned(gh, make(gh).process(7), '變成')
        self.assertEqual(len(gh.ran('run', 'cancel')), 1)

    def test_pr_closed_during_the_run_cancels_it_and_returns(self) -> None:
        gh = FakeGh()
        gh.views = [{}, {}, {'state': 'CLOSED'}]
        self.assert_returned(gh, make(gh).process(7), '已經是 CLOSED')
        self.assertEqual(len(gh.ran('run', 'cancel')), 1)

    def test_run_that_never_finishes_is_cancelled_and_returned(self) -> None:
        gh = FakeGh()
        gh.run_views = [run_state('in_progress', None)]
        self.assert_returned(gh, make(gh).process(7), '完整 CI 還沒跑完')
        self.assertEqual(len(gh.ran('run', 'cancel')), 1)

    def test_a_green_run_on_another_sha_is_not_taken_for_this_one(self) -> None:
        gh = FakeGh()
        gh.new_runs = [{'databaseId': RUN - 1, 'headSha': NEW_HEAD}]
        gh.run_views_by_id = {str(RUN - 1): run_state()}
        gh.run_views = [run_state(conclusion='failure')]
        self.assert_returned(gh, make(gh).process(7), '完整 CI 是 failure')
        self.assertEqual({c[2] for c in gh.ran('run', 'view')}, {str(RUN)})

    def test_only_a_success_conclusion_counts_as_green(self) -> None:
        for conclusion in ('cancelled', 'timed_out', 'skipped', 'neutral', 'action_required', 'stale', 'startup_failure'):
            with self.subTest(conclusion=conclusion):
                gh = FakeGh()
                gh.run_views = [run_state(conclusion=conclusion)]
                self.assert_returned(gh, make(gh).process(7), f'完整 CI 是 {conclusion}')

    def test_head_moving_after_the_run_but_before_the_merge_is_returned(self) -> None:
        gh = FakeGh()
        gh.views = [{}, {}, {}, {'headRefOid': NEW_HEAD}]
        self.assert_returned(gh, make(gh).process(7), f'head 從 {HEAD} 變成 {NEW_HEAD}')
        self.assertEqual(len(gh.ran('run', 'view')), 1)

    def test_pr_closed_after_the_run_but_before_the_merge_is_returned(self) -> None:
        gh = FakeGh()
        gh.views = [{}, {}, {}, {'state': 'CLOSED'}]
        result = make(gh).process(7)
        self.assertTrue(result.startswith('returned'), result)
        self.assertEqual(gh.ran('pr', 'merge'), [])
        self.assertIn('已經是 CLOSED', gh.ran('pr', 'comment')[-1][-1])
        self.assertEqual(len(gh.ran('run', 'view')), 1)

    def test_run_that_never_shows_up_is_returned_without_a_cancel(self) -> None:
        gh = FakeGh()
        gh.run_listed = False
        self.assert_returned(gh, make(gh).process(7), '一直找不到那一輪')
        self.assertEqual(gh.ran('run', 'cancel'), [])

    def test_develop_moving_before_the_run_shows_up_returns_without_a_cancel(self) -> None:
        gh = FakeGh()
        gh.run_listed = False
        gh.tips = [BASE_SHA, NEW_BASE]
        self.assert_returned(gh, make(gh).process(7), f'從候選的 {BASE_SHA} 前進到 {NEW_BASE}')
        self.assertEqual(gh.ran('run', 'cancel'), [])

    def test_develop_moving_after_the_run_but_before_the_merge_is_returned(self) -> None:
        gh = FakeGh()
        calls = {'n': 0}
        original = gh.take

        def take(answers: list):
            if answers is gh.tips:
                calls['n'] += 1
                return BASE_SHA if calls['n'] <= 2 else NEW_BASE
            return original(answers)

        gh.take = take
        self.assert_returned(gh, make(gh).process(7), f'前進到 {NEW_BASE}')

    def test_test_merge_with_another_tree_before_the_run_is_returned(self) -> None:
        gh = FakeGh()
        gh.commits[TEST_MERGE] = {'tree': OTHER_TREE, 'parents': [BASE_SHA, HEAD]}
        self.assert_returned(gh, make(gh).process(7), f'不是候選的 {TREE}')
        self.assertEqual(gh.ran('workflow', 'run'), [])

    def test_test_merge_with_another_tree_after_the_run_is_returned(self) -> None:
        gh = FakeGh()
        later = '9' * 40
        gh.commits[later] = {'tree': OTHER_TREE, 'parents': [BASE_SHA, HEAD]}
        gh.test_merges = [TEST_MERGE, later]
        self.assert_returned(gh, make(gh).process(7), f'不是候選的 {TREE}')
        self.assertIn(FULL_CI_DISPATCH, gh.ran('workflow', 'run'))

    def test_waits_for_github_to_recompute_the_test_merge(self) -> None:
        gh = FakeGh()
        stale = '8' * 40
        gh.commits[stale] = {'tree': OTHER_TREE, 'parents': ['7' * 40, HEAD]}
        gh.test_merges = ['', stale, TEST_MERGE]
        self.assertEqual(make(gh).process(7), 'merged')

    def test_test_merge_that_never_matches_is_returned(self) -> None:
        gh = FakeGh()
        gh.test_merges = ['']
        self.assert_returned(gh, make(gh).process(7), '測試合併 commit 還不是')


class MergedTree(unittest.TestCase):
    def assert_untested(self, gh: FakeGh) -> None:
        result = make(gh).process(7)
        self.assertTrue(result.startswith('failed:'), result)
        self.assertEqual(gh.ran('workflow', 'run'), [FULL_CI_DISPATCH, ['workflow', 'run', 'post-merge.yml', '--repo', 'o/r', '--ref', 'develop']])
        self.assertIn('不是跑過完整 CI 的那棵', gh.ran('pr', 'comment')[-1][-1])
        self.assertEqual(gh.ran('pr', 'edit'), [])

    def test_merged_tree_differs_from_the_tested_tree(self) -> None:
        gh = FakeGh()
        gh.commits[SQUASH] = {'tree': OTHER_TREE, 'parents': [BASE_SHA]}
        self.assert_untested(gh)

    def test_merged_onto_another_develop_commit(self) -> None:
        gh = FakeGh()
        gh.commits[SQUASH] = {'tree': TREE, 'parents': [NEW_BASE]}
        self.assert_untested(gh)

    def test_unreadable_merge_commit_counts_as_untested(self) -> None:
        gh = FakeGh()
        gh.squash = '0' * 40
        gh.commits['0' * 40] = {'parents': [BASE_SHA]}
        self.assert_untested(gh)

    def test_main_exits_nonzero_when_the_merged_tree_was_not_tested(self) -> None:
        gh = FakeGh()
        gh.commits[SQUASH] = {'tree': OTHER_TREE, 'parents': [BASE_SHA]}
        out = io.StringIO()
        with mock.patch.dict(os.environ, {'GITHUB_REPOSITORY': 'o/r'}), mock.patch('queue_merge.Queue', lambda repo: make(gh)), contextlib.redirect_stdout(out):
            self.assertEqual(main(['queue_merge.py', '7']), 1)
        self.assertIn('::error::', out.getvalue())


NOTES_OK = """
### NOTES

- 命名可以再短 不處理：不影響行為
  第二行不用標。
- 少一支邊界測試 → #4122
"""


class Notes(unittest.TestCase):
    def test_closed_notes_pass(self) -> None:
        self.assertEqual(notes_problems(NOTES_OK, 'PASS+NOTES'), [])

    def test_unmarked_note_is_named(self) -> None:
        body = NOTES_OK + '- 這一條忘了標\n'
        self.assertEqual(notes_problems(body, 'PASS+NOTES'), ['沒有結案標記：`- 這一條忘了標`'])

    def test_marker_must_end_the_first_line(self) -> None:
        self.assertEqual(len(notes_problems('### NOTES\n- → #12 之後還有字\n', 'PASS+NOTES')), 1)
        self.assertEqual(len(notes_problems('### NOTES\n- 理由是空的 不處理：\n', 'PASS+NOTES')), 1)

    def test_fail_mark_in_a_pass_verdict_is_a_problem(self) -> None:
        self.assertEqual(len(notes_problems('### NOTES\n- 會壞 → FAIL\n', 'PASS+NOTES')), 1)
        self.assertEqual(notes_problems('### NOTES\n- 會壞 → FAIL\n', 'FAIL'), [])

    def test_items_in_a_code_fence_and_other_sections_are_not_notes(self) -> None:
        body = '### 攻擊紀錄\n- 不是 NOTE\n### NOTES\n```text\n- 範例\n```\n- 真的 → #1\n## 下一節\n- 也不是\n'
        self.assertEqual(notes_problems(body, 'PASS+NOTES'), [])

    def test_subheadings_and_hash_lines_do_not_end_the_section(self) -> None:
        body = '### NOTES\n#### 次要\n- 沒標的一條\n#4100 定義的標記\n- 又一條沒標\n### 走圖紀錄\n- 不是 NOTE\n'
        self.assertEqual(notes_problems(body, 'PASS+NOTES'), ['沒有結案標記：`- 沒標的一條`', '沒有結案標記：`- 又一條沒標`'])

    def test_a_fence_closes_only_with_its_own_marker(self) -> None:
        body = '~~~text\n```\n~~~\n### NOTES\n- 沒標\n'
        self.assertEqual(notes_problems(body, 'PASS+NOTES'), ['沒有結案標記：`- 沒標`'])
        body = '### NOTES\n````\n```\n- 範例\n````\n- 真的沒標\n'
        self.assertEqual(notes_problems(body, 'PASS+NOTES'), ['沒有結案標記：`- 真的沒標`'])

    def test_a_fence_line_with_an_info_string_does_not_close_it(self) -> None:
        body = '### NOTES\n- a → #1\n```\n```js\n```\n- 沒標\n```\n```js\n```\n'
        self.assertEqual(notes_problems(body, 'PASS+NOTES'), ['沒有結案標記：`- 沒標`'])

    def test_a_fence_indented_four_spaces_is_not_a_fence(self) -> None:
        body = '### NOTES\n- a → #1\n    ```\n- 沒標\n    ```\n'
        self.assertEqual(notes_problems(body, 'PASS+NOTES'), ['沒有結案標記：`- 沒標`'])

    def test_an_unclosed_fence_is_a_problem(self) -> None:
        problems = notes_problems('```\n### NOTES\n- 沒標\n', 'PASS+NOTES')
        self.assertEqual(len(problems), 1)
        self.assertIn('沒關上', problems[0])

    def test_other_heading_levels_and_bullets_still_count(self) -> None:
        self.assertEqual(len(notes_problems('## NOTES\n* 沒標\n+ 也沒標\n', 'PASS+NOTES')), 2)
        self.assertEqual(len(notes_problems('### Notes\n- 沒標\n', 'PASS+NOTES')), 1)

    def test_unmarked_note_under_a_subheading_is_returned_not_merged(self) -> None:
        gh = FakeGh(comments=[verdict('PASS+NOTES', extra='### NOTES\n#### 次要\n- 忘了標\n')])
        result = make(gh).process(7)
        self.assertTrue(result.startswith('returned'), result)
        self.assertEqual(gh.ran('pr', 'merge'), [])
        self.assertEqual(gh.ran('pr', 'edit'), [['pr', 'edit', '7', '--repo', 'o/r', '--remove-label', 'queue']])
        self.assertIn('`- 忘了標`', gh.ran('pr', 'comment')[0][-1])

    def test_verdict_with_an_unmarked_note_is_returned(self) -> None:
        gh = FakeGh(comments=[verdict('PASS+NOTES', extra='### NOTES\n- 這一條忘了標\n')])
        result = make(gh).process(7)
        self.assertTrue(result.startswith('returned'))
        self.assertEqual(gh.ran('pr', 'merge'), [])
        self.assertEqual(gh.ran('workflow', 'run'), [])
        self.assertIn('`- 這一條忘了標`', gh.ran('pr', 'comment')[0][-1])

    def test_verdict_with_closed_notes_is_merged(self) -> None:
        gh = FakeGh(comments=[verdict('PASS+NOTES', extra=NOTES_OK)])
        self.assertEqual(make(gh).process(7), 'merged')

    def test_unmarked_note_added_while_the_full_ci_runs_is_returned(self) -> None:
        gh = FakeGh()
        gh.views = [{}, {}, {}, {'comments': [verdict('PASS+NOTES', extra='### NOTES\n- 新的沒標\n')]}]
        result = make(gh).process(7)
        self.assertTrue(result.startswith('returned'))
        self.assertEqual(gh.ran('pr', 'merge'), [])


class ReturnComment(unittest.TestCase):
    def test_tells_the_engineer_to_dispatch_again(self) -> None:
        gh = FakeGh(comments=[verdict('FAIL')])
        make(gh).process(7)
        self.assertIn('gh workflow run queue.yml', gh.ran('pr', 'comment')[0][-1])


class WorkflowShape(unittest.TestCase):
    def setUp(self) -> None:
        self.wf = load(QUEUE_WORKFLOW)
        self.job = self.wf['jobs']['merge']

    def trigger(self) -> dict:
        return self.wf.get('on') or self.wf[True]

    def test_only_a_manual_dispatch_starts_it(self) -> None:
        self.assertEqual(set(self.trigger()), {'workflow_dispatch'})
        self.assertNotIn('if', self.job)

    def test_checks_out_develop_only(self) -> None:
        checkout = self.job['steps'][0]
        self.assertEqual(checkout['with']['ref'], 'develop')
        self.assertIs(checkout['with']['persist-credentials'], False)
        for step in self.job['steps']:
            self.assertNotIn('head', str(step.get('with', {})).lower())

    def test_runs_do_not_cancel_the_one_in_progress(self) -> None:
        self.assertNotIn('concurrency', self.wf)
        self.assertEqual(self.job['concurrency'], {'group': 'queue-merge', 'cancel-in-progress': False})

    def test_token_permissions_are_the_ones_the_script_needs(self) -> None:
        self.assertEqual(self.wf['permissions'], {'contents': 'read'})
        self.assertEqual(
            self.job['permissions'],
            {'contents': 'write', 'pull-requests': 'write', 'actions': 'write', 'checks': 'read', 'statuses': 'read'},
        )

    def test_job_timeout_covers_the_run_budget_and_one_whole_pr(self) -> None:
        self.assertGreater(self.job['timeout-minutes'], (RUN_BUDGET_SECONDS + PR_WORST_SECONDS) // 60)

    def test_pr_number_input_reaches_the_script_only_through_a_quoted_env_var(self) -> None:
        steps = [step for step in self.job['steps'] if 'ONLY_PR' in step.get('env', {})]
        self.assertEqual(len(steps), 1)
        self.assertEqual(steps[0]['env']['ONLY_PR'], '${{ github.event.inputs.pr }}')
        step = self.job['steps'].index(steps[0])
        expressions = {where: text for where, text in strings(self.wf) if '${{' in text}
        self.assertEqual(
            expressions,
            {
                f'jobs.merge.steps.{step}.env.GH_TOKEN': '${{ github.token }}',
                f'jobs.merge.steps.{step}.env.GITHUB_REPOSITORY': '${{ github.repository }}',
                f'jobs.merge.steps.{step}.env.ONLY_PR': '${{ github.event.inputs.pr }}',
            },
            '整份 workflow 只准這三處 `${{ }}`：pr 輸入只能經 env.ONLY_PR 進來',
        )
        command = shlex.split(steps[0]['run'], posix=False)
        self.assertEqual(command[:2], ['python3', '.github/scripts/queue_merge.py'])
        self.assertEqual(command[2:], ['${ONLY_PR:+"$ONLY_PR"}'])

    def test_script_does_not_sync_or_bypass_the_ruleset(self) -> None:
        script = (ROOT / '.github' / 'scripts' / 'queue_merge.py').read_text()
        self.assertNotIn("'update-branch'", script)
        self.assertNotIn('--admin', script)
        self.assertNotIn('--auto', script)


if __name__ == '__main__':
    unittest.main()
