from __future__ import annotations

import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path

from merge_check import (
    Replayed,
    Sync,
    Verdict,
    check,
    classify,
    compare,
    develop_files,
    first_round,
    line_of,
    main,
    missed,
    post_merge_note,
    replay,
    summary,
    sync_points,
)
from testsupport import commit, git

FIXTURES = json.loads((Path(__file__).parent / 'merge_check_fixtures.json').read_text(encoding='utf-8'))


def sha(letter: str) -> str:
    return letter * 40


class FakeGh:
    """依 `gh api` 的路徑開頭回答；沒登記的路徑直接失敗，免得測試悄悄走到沒預期的請求。"""

    def __init__(self, **pr: object) -> None:
        self.pr: dict = {'state': 'OPEN', 'headRefOid': sha('h'), 'baseRefName': 'develop', 'mergeable': 'MERGEABLE', **pr}
        self.api: dict[str, object] = {}
        self.calls: list[list[str]] = []

    def __call__(self, args: list[str]) -> str:
        self.calls.append(args)
        if args[:2] == ['pr', 'view']:
            return json.dumps(self.pr)
        if args[0] == 'api':
            for prefix, answer in self.api.items():
                if args[1].startswith(f'repos/{{owner}}/{{repo}}/{prefix}'):
                    if isinstance(answer, Exception):
                        raise answer
                    return json.dumps(answer)
        raise RuntimeError(f'gh {" ".join(args[:2])} 失敗：沒登記的請求 {args}')


def files(*names: str, renamed: dict[str, str] | None = None, behind: int = 0) -> dict:
    entries = [{'filename': n} for n in names]
    entries += [{'filename': new, 'previous_filename': old} for new, old in (renamed or {}).items()]
    return {'merge_base_commit': {'sha': sha('m')}, 'behind_by': behind, 'files': entries}


class ClassifyTest(unittest.TestCase):
    def test_conflict_needs_sync_even_without_overlap(self) -> None:
        self.assertTrue(classify(['a.ts'], ['b.ts'], True, 0).sync)

    def test_no_conflict_and_no_overlap_skips(self) -> None:
        self.assertFalse(classify(['a.ts'], ['b.ts'], False, 0).sync)

    def test_code_overlap_needs_sync(self) -> None:
        self.assertTrue(classify(['a.ts', 'x.md'], ['a.ts'], False, 0).sync)

    def test_config_overlap_needs_sync(self) -> None:
        for path in ('pnpm-lock.yaml', 'harness/apps/harness/package.json', 'docs/reference/persistence-schema.json'):
            self.assertTrue(classify([path], [path], False, 0).sync, path)

    def test_md_only_overlap_skips(self) -> None:
        self.assertFalse(classify(['docs/operations/upgrade.md'], ['docs/operations/upgrade.md', 'a.ts'], False, 0).sync)

    def test_md_overlap_plus_code_overlap_needs_sync(self) -> None:
        self.assertTrue(classify(['docs/operations/upgrade.md', 'a.ts'], ['docs/operations/upgrade.md', 'a.ts'], False, 0).sync)

    def test_upper_case_md_is_still_a_doc(self) -> None:
        self.assertFalse(classify(['README.MD'], ['README.MD'], False, 0).sync)

    def test_md_lookalike_extensions_are_code(self) -> None:
        for path in ('a.mdx', 'a.md.ts', 'md'):
            self.assertTrue(classify([path], [path], False, 0).sync, path)

    def test_develop_only_changes_do_not_count(self) -> None:
        self.assertFalse(classify(['a.ts'], ['A.ts', 'a.tsx'], False, 0).sync)

    def test_nothing_changed_on_develop_skips(self) -> None:
        self.assertEqual(Verdict(False, 'develop 異動 0 檔，程式檔交集 0'), classify([], ['a.ts'], False, 0))

    def test_skip_reason_counts_distinct_develop_files(self) -> None:
        self.assertEqual('develop 異動 2 檔，程式檔交集 0', classify(['a.ts', 'a.ts', 'b.md'], ['c.ts'], False, 0).reason)

    def test_sync_reason_lists_overlap_and_cuts_after_five(self) -> None:
        names = [f'f{i}.ts' for i in range(7)]
        self.assertEqual('程式檔交集 3：f0.ts、f1.ts、f2.ts', classify(names, names[:3], False, 0).reason)
        reason = classify(names, names, False, 0).reason
        self.assertEqual('程式檔交集 7：f0.ts、f1.ts、f2.ts、f3.ts、f4.ts…', reason)

    def test_conflict_reason_wins_over_overlap(self) -> None:
        self.assertEqual('GitHub 回報這張 PR 有衝突', classify(['a.ts'], ['a.ts'], True, 0).reason)

    def test_behind_needs_sync_even_without_overlap(self) -> None:
        self.assertEqual(Verdict(True, '落後 develop 1 個 commit，排隊合併不收落後的分支'), classify(['a.ts'], ['b.ts'], False, 1))

    def test_not_behind_keeps_the_overlap_rule(self) -> None:
        self.assertEqual(Verdict(False, 'develop 異動 1 檔，程式檔交集 0'), classify(['a.ts'], ['b.ts'], False, 0))

    def test_behind_reason_counts_commits_and_wins_over_conflict_and_overlap(self) -> None:
        self.assertEqual('落後 develop 12 個 commit，排隊合併不收落後的分支', classify(['a.ts'], ['a.ts'], True, 12).reason)

    def test_line_format(self) -> None:
        self.assertEqual('merge-check: 要同步（x）', line_of(Verdict(True, 'x')))
        self.assertEqual('merge-check: 免同步（y）', line_of(Verdict(False, 'y')))


class FixtureTest(unittest.TestCase):
    """真實的兩次「合起來才壞」的同步（#3785 run 47755779347、#3760 run 47661263496）與只交在 docs/operations.md 的一次。"""

    def verdict(self, name: str) -> Verdict:
        case = FIXTURES[name]
        return classify(case['develop'], case['pr'], False, 0)

    def test_3785_sync_that_broke_together_needs_sync(self) -> None:
        self.assertTrue(self.verdict('3785-47755779347').sync)

    def test_3760_sync_that_broke_together_needs_sync(self) -> None:
        self.assertTrue(self.verdict('3760-47661263496').sync)

    def test_operations_md_only_overlap_skips(self) -> None:
        verdict = self.verdict('operations-md-only')
        self.assertFalse(verdict.sync)
        case = FIXTURES['operations-md-only']
        self.assertEqual(['docs/operations.md'], sorted(set(case['develop']) & set(case['pr'])))


class CompareTest(unittest.TestCase):
    def test_returns_merge_base_and_both_names_of_a_rename(self) -> None:
        gh = FakeGh()
        gh.api['compare/'] = files('a.ts', renamed={'new.ts': 'old.ts'})
        self.assertEqual((sha('m'), ['a.ts', 'new.ts', 'old.ts'], 0), compare(gh, 'x', 'y'))

    def test_returns_how_far_head_is_behind_base(self) -> None:
        gh = FakeGh()
        gh.api['compare/'] = files('a.ts', behind=3)
        self.assertEqual(3, compare(gh, 'x', 'y')[2])

    def test_reads_every_page(self) -> None:
        gh = FakeGh()
        pages = [files(*[f'p{i}.ts' for i in range(100)]), files('last.ts')]
        def answer(args: list[str]) -> str:
            return json.dumps(pages[int(args[1].rsplit('page=', 1)[1]) - 1])

        merge_base, names, _ = compare(answer, 'x', 'y')
        self.assertEqual(101, len(names))
        self.assertEqual('last.ts', names[-1])
        self.assertEqual(sha('m'), merge_base)

    def test_pr_without_files(self) -> None:
        gh = FakeGh()
        gh.api['compare/'] = {'merge_base_commit': {'sha': sha('m')}, 'behind_by': 0}
        self.assertEqual((sha('m'), [], 0), compare(gh, 'x', 'y'))


class DevelopFilesTest(unittest.TestCase):
    def test_lists_added_changed_deleted_and_both_sides_of_a_rename(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            git(root, 'init', '-q')
            first = commit(root, {'keep.ts': '1\n', 'gone.ts': 'g\n', 'old.ts': 'same content\n' * 20})
            git(root, 'mv', 'old.ts', 'new.ts')
            commit(root, {'keep.ts': '2\n', 'gone.ts': None, 'added.md': 'a\n'})
            tip = git(root, 'rev-parse', 'HEAD')

            def run(args: list[str]) -> str:
                return git(root, *args) + '\n'

            self.assertEqual(['added.md', 'gone.ts', 'keep.ts', 'new.ts', 'old.ts'], sorted(develop_files(run, first, tip)))

    def test_same_commit_has_no_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            git(root, 'init', '-q')
            only = commit(root, {'a.ts': '1\n'})
            self.assertEqual([], develop_files(lambda args: git(root, *args), only, only))


class CheckTest(unittest.TestCase):
    def setUp(self) -> None:
        self.gh = FakeGh()
        self.gh.api['compare/'] = files('a.ts', 'docs/x.md')
        self.git_calls: list[list[str]] = []
        self.develop = 'b.ts\ndocs/x.md\n'

    def git(self, args: list[str]) -> str:
        self.git_calls.append(args)
        return sha('t') + '\n' if args[0] == 'rev-parse' else self.develop

    def test_no_code_overlap_skips(self) -> None:
        self.assertEqual('merge-check: 免同步（develop 異動 2 檔，程式檔交集 0）', check(7, self.gh, self.git))

    def test_code_overlap_needs_sync(self) -> None:
        self.develop = 'a.ts\n'
        self.assertEqual('merge-check: 要同步（程式檔交集 1：a.ts）', check(7, self.gh, self.git))

    def test_conflicting_needs_sync_without_overlap(self) -> None:
        self.gh.pr['mergeable'] = 'CONFLICTING'
        self.assertEqual('merge-check: 要同步（GitHub 回報這張 PR 有衝突）', check(7, self.gh, self.git))

    def test_behind_develop_needs_sync_without_overlap(self) -> None:
        self.gh.api['compare/'] = files('a.ts', 'docs/x.md', behind=1)
        self.assertEqual('merge-check: 要同步（落後 develop 1 個 commit，排隊合併不收落後的分支）', check(7, self.gh, self.git))

    def test_unknown_mergeable_is_not_a_conflict(self) -> None:
        self.gh.pr['mergeable'] = 'UNKNOWN'
        self.assertTrue(check(7, self.gh, self.git).startswith('merge-check: 免同步'))

    def test_diffs_from_merge_base_to_local_origin_develop(self) -> None:
        check(7, self.gh, self.git)
        self.assertEqual(['rev-parse', 'origin/develop'], self.git_calls[0])
        self.assertEqual(['diff', '--name-only', '--no-renames', sha('m'), sha('t')], self.git_calls[1])
        self.assertIn(f'compare/{sha("t")}...{sha("h")}', self.gh.calls[-1][1])

    def test_merged_pr_is_refused(self) -> None:
        self.gh.pr['state'] = 'MERGED'
        with self.assertRaisesRegex(RuntimeError, '--replay'):
            check(7, self.gh, self.git)

    def test_closed_pr_is_refused(self) -> None:
        self.gh.pr['state'] = 'CLOSED'
        with self.assertRaises(RuntimeError):
            check(7, self.gh, self.git)

    def test_other_base_is_refused(self) -> None:
        self.gh.pr['baseRefName'] = 'main'
        with self.assertRaisesRegex(RuntimeError, 'main'):
            check(7, self.gh, self.git)

    def test_only_reads(self) -> None:
        check(7, self.gh, self.git)
        self.assertTrue(all(c[0] in ('pr', 'api') and c[:2] != ['pr', 'merge'] and '-X' not in c for c in self.gh.calls))
        self.assertEqual({'rev-parse', 'diff'}, {c[0] for c in self.git_calls})


class PostMergeNoteTest(unittest.TestCase):
    def test_reports_newest_run(self) -> None:
        gh = FakeGh()
        gh.api['actions/workflows/post-merge.yml/runs'] = {'workflow_runs': [{'id': 9, 'conclusion': 'failure', 'status': 'completed', 'head_sha': sha('c')}]}
        self.assertEqual('合併後完整一輪：failure，run 9（cccccccc）', post_merge_note(gh))

    def test_unfinished_run_shows_status(self) -> None:
        gh = FakeGh()
        gh.api['actions/workflows/'] = {'workflow_runs': [{'id': 9, 'conclusion': None, 'status': 'in_progress', 'head_sha': sha('c')}]}
        self.assertEqual('合併後完整一輪：in_progress，run 9（cccccccc）', post_merge_note(gh))

    def test_no_run(self) -> None:
        gh = FakeGh()
        gh.api['actions/workflows/'] = {'workflow_runs': []}
        self.assertEqual('合併後完整一輪：查不到（沒有任何一輪）', post_merge_note(gh))

    def test_lookup_failure_does_not_raise(self) -> None:
        gh = FakeGh()
        gh.api['actions/workflows/'] = RuntimeError('gh api 失敗：rate limited')
        self.assertIn('查不到（gh api 失敗：rate limited）', post_merge_note(gh))


def commit_of(letter: str, *parents: str) -> dict:
    return {'sha': sha(letter), 'parents': [{'sha': sha(p)} for p in parents]}


class SyncPointsTest(unittest.TestCase):
    def test_pr_that_never_synced_has_no_sync_point(self) -> None:
        self.assertEqual([], sync_points([commit_of('1', 'a'), commit_of('2', '1')]))

    def test_one_merge_is_one_sync_between_two_bases(self) -> None:
        commits = [commit_of('1', 'a'), commit_of('2', '1'), commit_of('3', '2', 'b'), commit_of('4', '3')]
        points = sync_points(commits)
        self.assertEqual([Sync(sha('a'), sha('b'), sha('3'), sha('2'), [sha('3'), sha('4')])], points)

    def test_two_merges_chain_their_bases(self) -> None:
        commits = [commit_of('1', 'a'), commit_of('2', '1', 'b'), commit_of('3', '2', 'c')]
        points = sync_points(commits)
        self.assertEqual([(sha('a'), sha('b')), (sha('b'), sha('c'))], [(p.old_base, p.new_base) for p in points])

    def test_empty_pr(self) -> None:
        self.assertEqual([], sync_points([]))


def run(run_id: int, conclusion: str | None, created: str, attempt: int = 1, name: str = 'CI', event: str = 'pull_request') -> dict:
    return {'id': run_id, 'name': name, 'event': event, 'conclusion': conclusion, 'status': 'completed', 'created_at': created, 'run_attempt': attempt}


class FirstRoundTest(unittest.TestCase):
    def sync(self, *later: str) -> Sync:
        return Sync(sha('a'), sha('b'), sha('1'), sha('0'), [sha(c) for c in later])

    def gh(self, by_sha: dict[str, list[dict]], attempts: dict[int, str] | None = None) -> FakeGh:
        gh = FakeGh()
        for letter, runs in by_sha.items():
            gh.api[f'actions/runs?head_sha={sha(letter)}'] = {'workflow_runs': runs}
        for run_id, conclusion in (attempts or {}).items():
            gh.api[f'actions/runs/{run_id}/attempts/1'] = {'conclusion': conclusion}
        return gh

    def test_reports_conclusion_run_id_and_head(self) -> None:
        gh = self.gh({'1': [run(5, 'failure', '2026-12-01T00:00:00Z')]})
        self.assertEqual(f'failure run 5（head {"1" * 8}）', first_round(gh, self.sync('1')))

    def test_earliest_run_of_the_sha_is_the_first_round(self) -> None:
        gh = self.gh({'1': [run(6, 'success', '2026-12-01T02:00:00Z'), run(5, 'failure', '2026-12-01T01:00:00Z')]})
        self.assertTrue(first_round(gh, self.sync('1')).startswith('failure run 5'))

    def test_rerun_reads_attempt_one_not_the_final_green(self) -> None:
        gh = self.gh({'1': [run(5, 'success', '2026-12-01T00:00:00Z', attempt=2)]}, {5: 'failure'})
        self.assertTrue(first_round(gh, self.sync('1')).startswith('failure run 5'))

    def test_cancelled_run_is_skipped_for_the_next_commit(self) -> None:
        gh = self.gh({'1': [run(5, 'cancelled', '2026-12-01T00:00:00Z')], '2': [run(6, 'success', '2026-12-01T01:00:00Z')]})
        self.assertEqual(f'success run 6（head {"2" * 8}）', first_round(gh, self.sync('1', '2')))

    def test_commit_without_ci_run_falls_through_to_the_next(self) -> None:
        gh = self.gh({'1': [], '2': [run(6, 'failure', '2026-12-01T01:00:00Z')]})
        self.assertTrue(first_round(gh, self.sync('1', '2')).startswith('failure run 6'))

    def test_other_workflows_and_events_do_not_count(self) -> None:
        gh = self.gh({'1': [run(5, 'failure', '2026-12-01T00:00:00Z', name='lint'), run(6, 'failure', '2026-12-01T00:00:00Z', event='push')]})
        self.assertIn('查不到', first_round(gh, self.sync('1')))

    def test_unfinished_run_shows_status(self) -> None:
        pending = {**run(5, None, '2026-12-01T00:00:00Z'), 'status': 'in_progress'}
        gh = self.gh({'1': [pending]})
        self.assertTrue(first_round(gh, self.sync('1')).startswith('in_progress run 5'))


def replayed(sync: bool, round_: str) -> Replayed:
    return Replayed(1, 1, Sync(sha('a'), sha('b'), sha('c'), sha('d'), []), Verdict(sync, 'r'), round_)


class MissedTest(unittest.TestCase):
    def test_skip_then_red_is_missed(self) -> None:
        self.assertTrue(missed(replayed(False, 'failure run 1（head x）')))

    def test_skip_then_green_is_not_missed(self) -> None:
        self.assertFalse(missed(replayed(False, 'success run 1（head x）')))

    def test_sync_then_red_is_not_missed(self) -> None:
        self.assertFalse(missed(replayed(True, 'failure run 1（head x）')))

    def test_skip_then_unknown_is_not_missed(self) -> None:
        self.assertFalse(missed(replayed(False, '查不到（沒有跑完的 CI run）')))


class ReplayTest(unittest.TestCase):
    def setUp(self) -> None:
        self.gh = FakeGh(state='MERGED')
        commits = [commit_of('1', 'a'), commit_of('2', '1', 'b'), commit_of('3', '2', 'c')]
        self.gh.api['pulls/5/commits'] = commits
        self.gh.api['compare/'] = files('app.ts')
        self.gh.api[f'actions/runs?head_sha={sha("2")}'] = {'workflow_runs': [run(11, 'failure', '2026-12-01T00:00:00Z')]}
        self.gh.api[f'actions/runs?head_sha={sha("3")}'] = {'workflow_runs': [run(12, 'success', '2026-12-01T00:00:00Z')]}
        self.changed = {('a', 'b'): 'app.ts\n', ('b', 'c'): 'other.ts\n'}
        self.behind = {('a', 'b'): '0\n', ('b', 'c'): '0\n'}
        self.git_calls: list[list[str]] = []

    def git(self, args: list[str]) -> str:
        self.git_calls.append(args)
        if args[0] == 'rev-list':
            old, new = args[-1].split('..')
            return self.behind[(old[0], new[0])]
        return self.changed[(args[-2][0], args[-1][0])]

    def test_each_sync_is_judged_with_the_files_at_that_time(self) -> None:
        rows = replay(5, self.gh, self.git)
        self.assertEqual([True, False], [r.verdict.sync for r in rows])
        self.assertEqual(['failure run 11（head 22222222）', 'success run 12（head 33333333）'], [r.round for r in rows])

    def test_pr_files_are_what_the_pr_side_had_changed_since_the_old_base(self) -> None:
        replay(5, self.gh, self.git)
        paths = [c[1] for c in self.gh.calls if c[0] == 'api' and 'compare/' in c[1]]
        self.assertIn(f'compare/{sha("a")}...{sha("1")}?', paths[0])
        self.assertIn(f'compare/{sha("b")}...{sha("2")}?', paths[1])

    def test_sync_that_was_behind_develop_is_judged_need_sync(self) -> None:
        self.behind[('b', 'c')] = '4\n'
        rows = replay(5, self.gh, self.git)
        self.assertEqual([True, True], [r.verdict.sync for r in rows])
        self.assertEqual('落後 develop 4 個 commit，排隊合併不收落後的分支', rows[1].verdict.reason)

    def test_behind_count_is_develop_commits_between_the_two_bases(self) -> None:
        replay(5, self.gh, self.git)
        counts = [c for c in self.git_calls if c[0] == 'rev-list']
        self.assertEqual([['rev-list', '--count', f'{sha("a")}..{sha("b")}'], ['rev-list', '--count', f'{sha("b")}..{sha("c")}']], counts)

    def test_open_pr_is_refused(self) -> None:
        self.gh.pr['state'] = 'OPEN'
        with self.assertRaisesRegex(RuntimeError, '還沒合併'):
            replay(5, self.gh, self.git)

    def test_other_base_is_refused(self) -> None:
        self.gh.pr['baseRefName'] = 'main'
        with self.assertRaises(RuntimeError):
            replay(5, self.gh, self.git)

    def test_summary_counts_and_lists_missed_ones(self) -> None:
        self.changed[('a', 'b')] = 'other.ts\n'
        lines = summary(replay(5, self.gh, self.git))
        self.assertEqual('replay: 同步 2 次，要同步 0，免同步 2', lines[0])
        self.assertEqual('replay: 判免同步、但同步後第一輪就紅 1 筆', lines[1])
        self.assertIn('run 11', lines[2])

    def test_summary_counts_behind_syncs_as_need_sync(self) -> None:
        self.changed[('a', 'b')] = 'other.ts\n'
        self.behind = {('a', 'b'): '2\n', ('b', 'c'): '1\n'}
        lines = summary(replay(5, self.gh, self.git))
        self.assertEqual(['replay: 同步 2 次，要同步 2，免同步 0', 'replay: 判免同步、但同步後第一輪就紅 0 筆'], lines)

    def test_summary_without_missed_ones(self) -> None:
        lines = summary(replay(5, self.gh, self.git))
        self.assertEqual(['replay: 同步 2 次，要同步 1，免同步 1', 'replay: 判免同步、但同步後第一輪就紅 0 筆'], lines)


class MainTest(unittest.TestCase):
    def run_main(self, argv: list[str], gh: FakeGh, git_out: str = 'x.ts\n') -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()

        def fake_git(args: list[str]) -> str:
            if args[0] == 'rev-list':
                return '0\n'
            return sha('t') + '\n' if args[0] == 'rev-parse' else git_out

        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = main(argv, gh, fake_git)
        return code, out.getvalue(), err.getvalue()

    def test_check_prints_verdict_then_post_merge_note(self) -> None:
        gh = FakeGh()
        gh.api['compare/'] = files('x.ts')
        gh.api['actions/workflows/'] = {'workflow_runs': [{'id': 9, 'conclusion': 'success', 'head_sha': sha('c')}]}
        code, out, _ = self.run_main(['7'], gh)
        self.assertEqual(0, code)
        first, second = out.splitlines()
        self.assertTrue(first.startswith('merge-check: 要同步'))
        self.assertEqual('合併後完整一輪：success，run 9（cccccccc）', second)

    def test_check_prints_the_behind_line(self) -> None:
        gh = FakeGh()
        gh.api['compare/'] = files('y.ts', behind=1)
        gh.api['actions/workflows/'] = {'workflow_runs': []}
        code, out, _ = self.run_main(['7'], gh)
        self.assertEqual(0, code)
        self.assertEqual('merge-check: 要同步（落後 develop 1 個 commit，排隊合併不收落後的分支）', out.splitlines()[0])

    def test_post_merge_failure_does_not_change_verdict_line_or_exit_code(self) -> None:
        gh = FakeGh()
        gh.api['compare/'] = files('y.ts')
        gh.api['actions/workflows/'] = RuntimeError('boom')
        code, out, _ = self.run_main(['7'], gh)
        self.assertEqual(0, code)
        self.assertTrue(out.splitlines()[0].startswith('merge-check: 免同步'))

    def test_check_failure_exits_one_without_a_verdict(self) -> None:
        gh = FakeGh(state='MERGED')
        code, out, err = self.run_main(['7'], gh)
        self.assertEqual((1, ''), (code, out))
        self.assertIn('算不出來', err)

    def test_replay_prints_every_sync_and_the_summary(self) -> None:
        gh = FakeGh(state='MERGED')
        gh.api['pulls/5/commits'] = [commit_of('1', 'a'), commit_of('2', '1', 'b'), commit_of('3', '2')]
        gh.api['compare/'] = files('x.ts')
        gh.api['actions/runs?head_sha='] = {'workflow_runs': [run(11, 'success', '2026-12-01T00:00:00Z')]}
        code, out, _ = self.run_main(['--replay', '5'], gh)
        self.assertEqual(0, code)
        self.assertIn('#5 第 1 次同步', out)
        self.assertIn('同步後第一輪 CI：success run 11', out)
        self.assertIn('replay: 同步 1 次，要同步 1，免同步 0', out)

    def test_replay_of_a_pr_that_never_synced(self) -> None:
        gh = FakeGh(state='MERGED')
        gh.api['pulls/5/commits'] = [commit_of('1', 'a')]
        code, out, _ = self.run_main(['--replay', '5'], gh)
        self.assertEqual(0, code)
        self.assertIn('#5 沒有同步過', out)

    def test_replay_skips_a_bad_pr_and_keeps_going_but_exits_nonzero(self) -> None:
        gh = FakeGh(state='OPEN')
        code, out, _ = self.run_main(['--replay', '5', '6'], gh)
        self.assertEqual(1, code)
        self.assertIn('#5 略過', out)
        self.assertIn('#6 略過', out)
        self.assertIn('replay: 同步 0 次', out)

    def test_bad_arguments_print_usage(self) -> None:
        for argv in ([], ['abc'], ['--replay'], ['--replay', 'x'], ['1', '2']):
            code, out, err = self.run_main(argv, FakeGh())
            self.assertEqual((2, ''), (code, out), argv)
            self.assertIn('merge_check.py', err)


if __name__ == '__main__':
    unittest.main()
