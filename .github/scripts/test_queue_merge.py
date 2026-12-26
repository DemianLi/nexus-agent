from __future__ import annotations

import contextlib
import io
import json
import os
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
OLD_HEAD = '5' * 40
VERIFIER = 'verifier-account'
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


def status(word: str = 'PASS', pid: str = PID, state: str | None = None, creator: str | None = VERIFIER, context: str = 'verifier', description: str | None = None) -> dict:
    return {
        'context': context,
        'state': state or ('failure' if word == 'FAIL' else 'success'),
        'description': description if description is not None else f'{word} patch-id:{pid}',
        'creator': creator,
    }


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
            'statusCheckRollup': GREEN,
            **pr,
        }
        self.calls: list[list[str]] = []
        self.behind_by = 0
        self.queue = [7]
        self.fix_forward: set[int] = set()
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
        self.pr_commits: list[str] = [HEAD]
        self.statuses: dict[str, list[dict]] = {HEAD: [status()]}
        self.permissions: dict[str, str] = {VERIFIER: 'admin'}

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
                view = dict(self.views.pop(0))
                if '_statuses' in view:
                    self.statuses = view.pop('_statuses')
                return json.dumps({**self.pr, **view})
            state = self.merged_state if self.merged else self.pr['state']
            return json.dumps({**self.pr, 'state': state})
        if args[:2] == ['pr', 'list']:
            return json.dumps([{'number': n, 'labels': [{'name': 'queue'}] + ([{'name': 'fix-forward'}] if n in self.fix_forward else [])} for n in self.queue])
        if args[0] == 'api':
            path = args[1].split('/', 3)[3].split('?')[0]
            if path.startswith('pulls/') and path.endswith('/commits'):
                return '\n'.join(self.pr_commits) + '\n'
            if path.startswith('commits/') and path.endswith('/statuses'):
                shown = ({k: s[k] for k in ('context', 'state', 'description', 'creator')} for s in self.statuses.get(path.split('/')[1], []))
                return ''.join(json.dumps(s) + '\n' for s in shown)
            if path.startswith('collaborators/'):
                login = path.split('/')[1]
                if login not in self.permissions:
                    raise RuntimeError('gh api 失敗：HTTP 404 Not Found')
                return self.permissions[login] + '\n'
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

    def test_fix_forward_prs_go_before_the_others_then_by_number(self) -> None:
        gh = FakeGh()
        gh.queue = [5, 12, 7, 30]
        gh.fix_forward = {30, 12}
        self.assertEqual(make(gh).queued(), [12, 30, 5, 7])

    def test_drain_processes_a_fix_forward_pr_first(self) -> None:
        gh = FakeGh()
        gh.queue = [7, 9]
        gh.fix_forward = {9}
        self.assertEqual([n for n, _ in make(gh).drain()], [9, 7])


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
        gh = FakeGh()
        gh.statuses = {}
        self.assert_returned(gh, make(gh), '沒有 `verifier` status')

    def test_verdict_without_patch_id_is_returned(self) -> None:
        gh = FakeGh()
        gh.statuses = {HEAD: [status(description='PASS')]}
        self.assert_returned(gh, make(gh), 'description')

    def test_latest_verdict_fail(self) -> None:
        gh = FakeGh()
        gh.statuses = {HEAD: [status('FAIL'), status('PASS')]}
        self.assert_returned(gh, make(gh), '是 failure')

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
        gh.views = [{}, {}, {}, {'_statuses': {HEAD: [status('FAIL'), status('PASS')]}}]
        self.assert_returned(gh, make(gh), '是 failure')

    def test_verdict_disappears_while_the_full_ci_runs(self) -> None:
        gh = FakeGh()
        gh.views = [{}, {}, {}, {'_statuses': {}}]
        self.assert_returned(gh, make(gh), '沒有 `verifier` status')

    def test_newer_verdict_for_another_patch_is_checked_against_the_current_diff(self) -> None:
        gh = FakeGh()
        gh.views = [{}, {}, {}, {'_statuses': {HEAD: [status('PASS', OTHER_PID), status('PASS')]}}]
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
            if args[0] == 'api' and args[1].endswith('/pulls/7'):
                pulls.append(args)
                if len(pulls) == 2:
                    gh.pr['labels'] = []
            return gh(args)

        queue = make(gh)
        queue.gh = call
        self.assertTrue(queue.process(7).startswith('withdrawn'))
        self.assertEqual(len(pulls), 2, '標籤要在第二次核測試合併 commit 時拿掉')
        self.assertEqual(gh.ran('pr', 'merge'), [])

    def test_label_removed_while_the_status_is_read_the_last_time_is_not_merged(self) -> None:
        for suffix in ('/pulls/7/commits', '/statuses', '/permission'):
            with self.subTest(suffix):
                def reads(gh: FakeGh) -> int:
                    return len([c for c in gh.calls if c[0] == 'api' and c[1].split('?')[0].endswith(suffix)])

                clean = FakeGh()
                self.assertEqual(make(clean).process(7), 'merged')
                last = reads(clean)
                gh = FakeGh()

                def call(args: list[str]) -> str:
                    out = gh(args)
                    if reads(gh) == last:
                        gh.pr['labels'] = []
                    return out

                queue = make(gh)
                queue.gh = call
                result = queue.process(7)
                self.assertTrue(result.startswith('withdrawn'), result)
                self.assertEqual(gh.ran('pr', 'merge'), [])

    def test_a_verdict_posted_while_the_test_merge_is_rechecked_is_read_before_the_merge(self) -> None:
        for newest, needle in ((status('FAIL'), '是 failure'), (status('PASS', OTHER_PID), '換了 patch-id')):
            with self.subTest(needle):
                gh = FakeGh()
                pulls = []

                def call(args: list[str]) -> str:
                    if args[0] == 'api' and args[1].endswith('/pulls/7'):
                        pulls.append(args)
                        if len(pulls) == 2:
                            gh.statuses = {HEAD: [newest, status('PASS')]}
                    return gh(args)

                queue = make(gh)
                queue.gh = call
                result = queue.process(7)
                self.assertTrue(result.startswith('returned'), result)
                self.assertIn(needle, result)
                self.assertEqual(len(pulls), 2, 'status 要在第二次核測試合併 commit 時換掉')
                self.assertEqual(gh.ran('pr', 'merge'), [])

    def test_a_withdrawn_pr_does_not_fail_the_run(self) -> None:
        gh = FakeGh(labels=[])
        gh.views = [{'labels': [{'name': 'queue'}]}]
        out = io.StringIO()
        with mock.patch.dict(os.environ, {'GITHUB_REPOSITORY': 'o/r'}), mock.patch('queue_merge.Queue', lambda repo, **kw: make(gh)), contextlib.redirect_stdout(out):
            self.assertEqual(main(['queue_merge.py', '7']), 0)
        self.assertIn('#7: withdrawn', out.getvalue())


COMMENT_TRAPS = [
    '## verifier 判定：PASS\n\nverdict: PASS\nhead: ' + HEAD + '\npatch-id: ' + PID,
    '## 重判\n\nverdict: FAIL\nhead: ' + HEAD + '\npatch-id: ' + PID,
    '範例：\n```\nverdict: PASS\npatch-id: ' + PID + '\n```',
    'verdict: PASS\npatch-id: ' + PID + '\n- x\n  ```\n  y\nverdict: FAIL\n```',
    '### NOTES\n- 沒結案的一條\n- 要擋 → FAIL',
]


class VerifierStatus(unittest.TestCase):
    def result(self, gh: FakeGh, current: str | None = PID) -> str:
        result = make(gh, current=current).process(7)
        if result != 'merged':
            self.assertEqual(gh.ran('pr', 'merge'), [], result)
        return result

    def test_comments_do_not_decide_the_merge(self) -> None:
        for body in COMMENT_TRAPS:
            for word in ('PASS', 'FAIL'):
                with self.subTest(body, status=word):
                    gh = FakeGh(comments=[{'body': body, 'authorAssociation': 'OWNER'}])
                    gh.statuses = {HEAD: [status(word)]}
                    self.assertEqual(self.result(gh) == 'merged', word == 'PASS')

    def test_the_view_does_not_fetch_comments(self) -> None:
        gh = FakeGh()
        make(gh).process(7)
        for call in gh.ran('pr', 'view'):
            self.assertNotIn('comments', call[-1].split(','))

    def test_a_newer_commit_failure_beats_an_older_commit_success(self) -> None:
        gh = FakeGh()
        gh.pr_commits = [OLD_HEAD, HEAD]
        gh.statuses = {OLD_HEAD: [status('PASS')], HEAD: [status('FAIL')]}
        self.assertIn('是 failure', self.result(gh))

    def test_a_success_on_an_older_commit_stands_after_syncing_develop(self) -> None:
        for current, merged in ((PID, True), (OTHER_PID, False)):
            with self.subTest(current):
                gh = FakeGh()
                gh.pr_commits = [OLD_HEAD, HEAD]
                gh.statuses = {OLD_HEAD: [status('PASS')]}
                result = self.result(gh, current=current)
                self.assertEqual(result == 'merged', merged, result)
                if not merged:
                    self.assertIn('patch-id 變了', result)

    def test_only_the_newest_verifier_status_on_a_commit_counts(self) -> None:
        for statuses, merged in (([status('FAIL'), status('PASS')], False), ([status('PASS'), status('FAIL')], True)):
            with self.subTest(merged=merged):
                gh = FakeGh()
                gh.statuses = {HEAD: statuses}
                self.assertEqual(self.result(gh) == 'merged', merged)

    def test_other_contexts_are_not_the_verdict(self) -> None:
        for context in ('ci', 'Verifier', 'verifier '):
            with self.subTest(context):
                gh = FakeGh()
                gh.statuses = {HEAD: [status('PASS', context=context), status('FAIL')]}
                self.assertIn('是 failure', self.result(gh))
                gh = FakeGh()
                gh.statuses = {HEAD: [status('PASS', context=context)]}
                self.assertIn('沒有 `verifier` status', self.result(gh))

    def test_description_must_carry_a_passing_word_and_a_patch_id(self) -> None:
        for description, merged in (
            (f'PASS+NOTES patch-id:{PID}', True),
            (f'FAIL patch-id:{PID}', False),
            (f'PASS patch-id: {PID}', False),
            (f'PASS patch-id:{PID} ', False),
            (f'pass patch-id:{PID}', False),
            (f'PASS patch-id:{PID[:12]}', False),
            ('', False),
            (None, False),
        ):
            with self.subTest(repr(description)):
                gh = FakeGh()
                gh.statuses = {HEAD: [{**status('PASS'), 'description': description}]}
                result = self.result(gh)
                self.assertEqual(result == 'merged', merged, result)
                if not merged:
                    self.assertIn('description', result)

    def test_the_status_creator_needs_write_access(self) -> None:
        for permission, merged in (('admin', True), ('maintain', True), ('write', True), ('triage', False), ('read', False), ('none', False), (None, False)):
            with self.subTest(permission):
                gh = FakeGh()
                gh.permissions = {VERIFIER: permission} if permission else {}
                result = self.result(gh)
                self.assertEqual(result == 'merged', merged, result)
                if not merged:
                    self.assertIn('寫入權', result)

    def test_a_status_without_a_creator_is_not_trusted(self) -> None:
        gh = FakeGh()
        gh.permissions = {VERIFIER: 'admin', 'None': 'admin', '': 'admin'}
        gh.statuses = {HEAD: [status('PASS', creator=None)]}
        self.assertIn('寫入權', self.result(gh))
        self.assertEqual([c for c in gh.calls if 'collaborators/' in ' '.join(c)], [])

    def test_a_commit_list_that_does_not_end_at_the_head_is_returned(self) -> None:
        for commits in ([OLD_HEAD], [HEAD, OLD_HEAD], []):
            with self.subTest(commits):
                gh = FakeGh()
                gh.pr_commits = commits
                gh.statuses = {OLD_HEAD: [status('PASS')], HEAD: [status('PASS')]}
                self.assertIn('head', self.result(gh))


class Parsing(unittest.TestCase):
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
        with mock.patch.dict(os.environ, {'GITHUB_REPOSITORY': 'o/r'}), mock.patch('queue_merge.Queue', lambda repo, **kw: Queue(repo, gh=gh, **kw)), contextlib.redirect_stdout(out):
            self.assertEqual(main(['queue_merge.py', '7']), 1)
        self.assertIn('::error::', out.getvalue())

    def test_main_exits_nonzero_and_names_the_reason_when_the_queue_cannot_be_listed(self) -> None:
        gh = FakeGh()
        gh.fail_on = 'pr'
        out = io.StringIO()
        with mock.patch.dict(os.environ, {'GITHUB_REPOSITORY': 'o/r'}), mock.patch('queue_merge.Queue', lambda repo, **kw: Queue(repo, gh=gh, **kw)), contextlib.redirect_stdout(out):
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

    def budget_queue(self, gh: FakeGh, run_url: str | None = 'https://example.test/o/r/actions/runs/55') -> Queue:
        ticks = [1000.0, 1000.0]
        return Queue('o/r', gh=gh, patch_id=lambda repo, number: PID, sleep=lambda s: None, clock=lambda: ticks.pop(0) if ticks else 1010.0, run_url=run_url, budget=5, ci_timeout=600)

    def test_run_stops_starting_new_prs_after_the_budget(self) -> None:
        gh = FakeGh()
        gh.queue = [7, 9]
        results = self.budget_queue(gh).drain()
        self.assertEqual(results[0], (7, 'merged'))
        self.assertEqual(results[1][0], 9)
        self.assertTrue(results[1][1].startswith('unprocessed:'))
        self.assertEqual(len(gh.ran('pr', 'merge')), 1)

    def test_prs_left_when_the_budget_runs_out_get_a_comment_and_keep_the_label(self) -> None:
        gh = FakeGh()
        gh.queue = [7, 9, 11]
        self.budget_queue(gh).drain()
        comments = gh.ran('pr', 'comment')
        self.assertEqual([c[2] for c in comments], ['9', '11'])
        for comment in comments:
            self.assertIn('時間上限', comment[-1])
            self.assertIn('標籤保留', comment[-1])
            self.assertIn('https://example.test/o/r/actions/runs/55', comment[-1])
            self.assertIn('gh workflow run queue.yml', comment[-1])
        self.assertEqual(gh.ran('pr', 'edit'), [])

    def test_a_pr_unlabeled_before_the_budget_runs_out_gets_no_comment(self) -> None:
        gh = FakeGh()
        gh.queue = [7, 9]
        queue = self.budget_queue(gh)
        queue.process = lambda number: (gh.queue.remove(9), 'merged')[1]
        self.assertEqual(queue.drain(), [(7, 'merged')])
        self.assertEqual(gh.ran('pr', 'comment'), [])

    def test_an_out_of_time_comment_outside_actions_says_there_is_no_run_link(self) -> None:
        gh = FakeGh()
        gh.queue = [7, 9]
        self.budget_queue(gh, run_url=None).drain()
        self.assertIn('沒有 run 連結', gh.ran('pr', 'comment')[0][-1])

    def test_a_run_that_finishes_inside_the_budget_comments_nothing(self) -> None:
        gh = FakeGh()
        gh.queue = [7, 9]
        make(gh).drain()
        self.assertEqual(gh.ran('pr', 'comment'), [])

    def test_a_failed_out_of_time_comment_fails_the_run(self) -> None:
        gh = FakeGh()
        gh.queue = [7, 9]
        gh.on[('pr', 'comment', '9')] = RuntimeError('gh pr comment 失敗：502')
        results = self.budget_queue(gh).drain()
        self.assertTrue(results[1][1].startswith('failed:'))

    def test_main_links_the_actions_run_in_the_out_of_time_comment(self) -> None:
        gh = FakeGh()
        gh.queue = [7, 9]
        ticks = [0.0, 0.0]
        env = {'GITHUB_REPOSITORY': 'o/r', 'GITHUB_SERVER_URL': 'https://gh.example', 'GITHUB_RUN_ID': '4242'}

        def build(repo: str, **kw: object) -> Queue:
            return Queue(repo, gh=gh, patch_id=lambda r, n: PID, sleep=lambda s: None, clock=lambda: ticks.pop(0) if ticks else 10.0, budget=5, ci_timeout=600, **kw)

        out = io.StringIO()
        with mock.patch.dict(os.environ, env), mock.patch('queue_merge.Queue', build), contextlib.redirect_stdout(out):
            self.assertEqual(main(['queue_merge.py']), 0)
        self.assertIn('https://gh.example/o/r/actions/runs/4242', gh.ran('pr', 'comment')[0][-1])
        self.assertIn('#9: unprocessed:', out.getvalue())

    def test_main_outside_actions_gives_no_run_link(self) -> None:
        gh = FakeGh()
        gh.queue = [7, 9]
        ticks = [0.0, 0.0]

        def build(repo: str, **kw: object) -> Queue:
            return Queue(repo, gh=gh, patch_id=lambda r, n: PID, sleep=lambda s: None, clock=lambda: ticks.pop(0) if ticks else 10.0, budget=5, ci_timeout=600, **kw)

        with mock.patch.dict(os.environ, {'GITHUB_REPOSITORY': 'o/r'}), mock.patch('queue_merge.Queue', build), contextlib.redirect_stdout(io.StringIO()):
            os.environ.pop('GITHUB_RUN_ID', None)
            main(['queue_merge.py'])
        self.assertIn('沒有 run 連結', gh.ran('pr', 'comment')[0][-1])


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
        with mock.patch.dict(os.environ, {'GITHUB_REPOSITORY': 'o/r'}), mock.patch('queue_merge.Queue', lambda repo, **kw: make(gh)), contextlib.redirect_stdout(out):
            self.assertEqual(main(['queue_merge.py', '7']), 1)
        self.assertIn('::error::', out.getvalue())


class ReturnComment(unittest.TestCase):
    def test_tells_the_engineer_to_dispatch_again(self) -> None:
        gh = FakeGh()
        gh.statuses = {HEAD: [status('FAIL')]}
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
        self.assertEqual(set(self.wf), {'name', True, 'permissions', 'jobs'})
        self.assertEqual(set(self.wf['jobs']), {'merge'})
        self.assertEqual(set(self.job), {'name', 'runs-on', 'timeout-minutes', 'concurrency', 'permissions', 'steps'})
        checkout, merge = self.job['steps']
        self.assertEqual(set(checkout), {'uses', 'with'})
        self.assertTrue(checkout['uses'].startswith('actions/checkout@'), checkout['uses'])
        self.assertEqual(checkout['with'], {'ref': 'develop', 'persist-credentials': False})
        self.assertEqual(set(merge), {'name', 'env', 'run'})
        self.assertEqual(
            merge['env'],
            {'GH_TOKEN': '${{ github.token }}', 'GITHUB_REPOSITORY': '${{ github.repository }}', 'ONLY_PR': '${{ github.event.inputs.pr }}'},
        )
        self.assertEqual(merge['run'], 'python3 .github/scripts/queue_merge.py ${ONLY_PR:+"$ONLY_PR"}')
        expressions = {where: text for where, text in strings(self.wf) if '${{' in text}
        self.assertEqual(set(expressions), {f'jobs.merge.steps.1.env.{name}' for name in merge['env']}, '整份 workflow 只准 env 這三處 `${{ }}`')

    def test_script_does_not_sync_or_bypass_the_ruleset(self) -> None:
        script = (ROOT / '.github' / 'scripts' / 'queue_merge.py').read_text()
        self.assertNotIn("'update-branch'", script)
        self.assertNotIn('--admin', script)
        self.assertNotIn('--auto', script)


if __name__ == '__main__':
    unittest.main()
