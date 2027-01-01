"""`check_crate_age.py` 的紅燈。不連網：crates.io 一律是假的回應；時間固定。"""

from __future__ import annotations

import contextlib
import http.client
import io
import json
import subprocess
import sys
import tempfile
import unittest
import urllib.error
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

import check_crate_age
from check_crate_age import EXCEPTIONS, CratesIo, crates, read_exceptions, run
from testsupport import commit, git

NOW = datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc)
INDEX = 'registry+https://github.com/rust-lang/crates.io-index'
# 刻意不是這個 repo 的 1440：門檻寫死在腳本裡的話，這裡的邊界會對不上。
MINUTES = 90
A, B = 'harness/native/sandbox-spawner/Cargo.lock', 'tools/standard-check/Cargo.lock'


def lock(*entries: str, source: str | None = INDEX) -> str:
    body = 'version = 4\n'
    for entry in entries:
        name, _, version = entry.partition('@')
        body += f'\n[[package]]\nname = "{name}"\nversion = "{version}"\n'
        body += f'source = "{source}"\n' if source else ''
    return body


def minutes_ago(minutes: float) -> str:
    return (NOW - timedelta(minutes=minutes)).strftime('%Y-%m-%dT%H:%M:%S.%fZ')


def crate(**versions: object) -> dict:
    """crates.io 的 `GET /api/v1/crates/<name>`，只留用得到的欄位。關鍵字 `v1_0_0` 是版本 1.0.0。"""
    return {'versions': [{'num': key[1:].replace('_', '.'), 'created_at': at} for key, at in versions.items()]}


class FakeCratesIo:
    """站在 `urllib.request.urlopen` 的位置：記下請求，照名稱回 JSON；值是例外就拋。"""

    def __init__(self, answers: dict[str, object]) -> None:
        self.answers = answers
        self.requests: list = []

    def names(self) -> list[str]:
        return [request.full_url.rpartition('/')[2] for request in self.requests]

    def __call__(self, request, timeout: float):
        self.requests.append(request)
        name = request.full_url.rpartition('/')[2]
        answer = self.answers.get(name, urllib.error.HTTPError(request.full_url, 404, 'Not Found', {}, None))
        if isinstance(answer, Exception):
            raise answer
        return io.BytesIO(answer if isinstance(answer, bytes) else json.dumps(answer).encode())


class Repo(unittest.TestCase):
    """真的 git repo：base 一個 commit，head 一個 commit。"""

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        git(self.root, 'init', '-q')
        self.base = commit(
            self.root,
            {
                'pnpm-workspace.yaml': f'minimumReleaseAge: {MINUTES}\nminimumReleaseAgeExclude: []\n',
                EXCEPTIONS: '{"exceptions": []}',
                A: lock('old@1.0.0'),
                B: lock('tool@1.0.0'),
            },
        )
        self.slept: list[float] = []

    def check(self, files: dict[str, str | None], answers: dict[str, object] | None = None) -> tuple[int, str]:
        commit(self.root, files)
        self.site = FakeCratesIo(answers or {})
        out = io.StringIO()
        with mock.patch('urllib.request.urlopen', self.site), contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = run(self.root, self.base, NOW, CratesIo(self.slept.append))
        return code, out.getvalue()

    def assert_red(self, reason: str, answer: object) -> None:
        code, out = self.check({A: lock('old@1.0.0', 'bad@1.0.0')}, {'bad': answer})
        self.assertEqual(code, 1)
        self.assertIn('bad@1.0.0：', out)
        self.assertIn(reason, out)


class Age(Repo):
    def test_fresh_crate_is_red(self) -> None:
        self.assert_red(f'未滿 {MINUTES} 分鐘', crate(v1_0_0=minutes_ago(10)))
        self.assertEqual(self.site.names(), ['bad'])

    def test_boundary(self) -> None:
        answers = {'edge': crate(v1_0_0=minutes_ago(MINUTES), v1_0_1=minutes_ago(MINUTES - 1))}
        self.assertEqual(self.check({A: lock('old@1.0.0', 'edge@1.0.0')}, answers)[0], 0)
        self.assertEqual(self.site.names(), ['edge'])
        code, out = self.check({A: lock('old@1.0.0', 'edge@1.0.0', 'edge@1.0.1')}, answers)
        self.assertEqual(code, 1)
        self.assertIn('edge@1.0.1：', out)
        self.assertNotIn('edge@1.0.0：', out)

    def test_upgrade_of_a_crate_the_base_has(self) -> None:
        answers = {'old': crate(v1_0_0=minutes_ago(9999), v1_0_1=minutes_ago(1))}
        code, out = self.check({A: lock('old@1.0.1')}, answers)
        self.assertEqual(code, 1)
        self.assertIn('old@1.0.1：', out)

    def test_every_lockfile_is_read(self) -> None:
        # 第三份是 head 才有的：不用登記就納入。
        for path in (A, B, 'new/place/Cargo.lock', 'Cargo.lock'):
            with self.subTest(path=path):
                code, out = self.check({path: lock('fresh@1.0.0')}, {'fresh': crate(v1_0_0=minutes_ago(1))})
                self.assertEqual(code, 1)
                self.assertIn('fresh@1.0.0：', out)
                git(self.root, 'reset', '-q', '--hard', self.base)

    def test_version_with_build_metadata(self) -> None:
        answer = {'versions': [{'num': '1.0.0+spec-1.1.0', 'created_at': minutes_ago(1)}]}
        code, out = self.check({A: lock('old@1.0.0', 'meta@1.0.0+spec-1.1.0')}, {'meta': answer})
        self.assertEqual(code, 1)
        self.assertIn('meta@1.0.0+spec-1.1.0：', out)


class FailClosed(Repo):
    def test_network_error(self) -> None:
        self.assert_red('connection refused', urllib.error.URLError('connection refused'))

    def test_connection_cut_halfway(self) -> None:
        self.assert_red('IncompleteRead', http.client.IncompleteRead(b'{'))

    def test_not_found(self) -> None:
        self.assert_red('404', urllib.error.HTTPError('u', 404, 'Not Found', {}, None))

    def test_answer_that_is_not_json(self) -> None:
        self.assert_red('查不到 registry', b'<html>')

    def test_answer_of_another_shape(self) -> None:
        for answer in ([], {}, {'versions': None}, {'versions': [{}]}, {'versions': ['1.0.0']}):
            with self.subTest(answer=answer):
                self.assert_red('回應的形狀不對', answer)

    def test_answer_without_the_time(self) -> None:
        for answer in (crate(v0_9_0=minutes_ago(9999)), crate(v1_0_0=None), {'versions': [{'num': '1.0.0'}]}):
            with self.subTest(answer=answer):
                self.assert_red('沒有這個版本的發布時間', answer)

    def test_time_nobody_can_read(self) -> None:
        for at in ('yesterday', 5, '2020-01-01T00:00:00'):
            with self.subTest(at=at):
                self.assert_red('發布時間讀不懂', crate(v1_0_0=at))

    def test_one_failure_does_not_hide_the_next(self) -> None:
        answers = {'aa': urllib.error.URLError('down'), 'bb': crate(v1_0_0=minutes_ago(1))}
        _, out = self.check({A: lock('aa@1.0.0', 'bb@1.0.0')}, answers)
        self.assertIn('aa@1.0.0：', out)
        self.assertIn('bb@1.0.0：', out)


class Requests(Repo):
    def assert_silent(self, files: dict[str, str | None]) -> None:
        code, out = self.check(files)
        self.assertEqual((code, self.site.requests, self.slept), (0, [], []))
        self.assertIn('沒有要查的新版本', out)

    def test_untouched_lockfiles(self) -> None:
        self.assert_silent({'README.md': 'x'})

    def test_lockfile_changed_without_a_new_version(self) -> None:
        self.assert_silent({A: '# 重排\n' + lock('old@1.0.0')})

    def test_removed_or_moved_lockfile(self) -> None:
        self.assert_silent({A: None, 'moved/Cargo.lock': lock('old@1.0.0')})

    def test_version_the_base_has_in_another_lockfile(self) -> None:
        self.assert_silent({A: lock('old@1.0.0', 'tool@1.0.0')})

    def test_other_files_are_not_lockfiles(self) -> None:
        self.assert_silent({'a/NotCargo.lock': lock('fresh@1.0.0'), 'a/Cargo.lock.orig': lock('fresh@1.0.0')})

    def test_one_a_second_with_a_user_agent(self) -> None:
        old = minutes_ago(9999)
        answers = {name: crate(v1_0_0=old, v2_0_0=old) for name in ('aa', 'bb', 'cc')}
        code, _ = self.check({A: lock('aa@1.0.0', 'aa@2.0.0', 'bb@1.0.0'), B: lock('aa@1.0.0', 'cc@1.0.0')}, answers)
        self.assertEqual(code, 0)
        self.assertEqual(self.site.names(), ['aa', 'bb', 'cc'])
        self.assertEqual(self.slept, [1, 1])
        self.assertEqual({r.get_header('User-agent') for r in self.site.requests}, {'crate-age-check'})
        self.assertEqual(self.site.requests[0].full_url, 'https://crates.io/api/v1/crates/aa')


class Exceptions(Repo):
    def entry(self, crate_: object, reason: object = '等不了') -> str:
        return json.dumps({'exceptions': [{'crate': crate_, 'reason': reason}]})

    def test_exact_version_is_let_through_without_a_request(self) -> None:
        code, out = self.check({A: lock('hot@1.0.0'), EXCEPTIONS: self.entry('hot@1.0.0')})
        self.assertEqual((code, self.site.requests), (0, []))
        self.assertIn('例外放行，不查：hot@1.0.0', out)

    def test_only_that_version(self) -> None:
        fresh = minutes_ago(1)
        code, out = self.check(
            {A: lock('hot@1.0.0', 'hot@1.0.1', 'hotter@1.0.0'), EXCEPTIONS: self.entry('hot@1.0.0')},
            {'hot': crate(v1_0_0=fresh, v1_0_1=fresh), 'hotter': crate(v1_0_0=fresh)},
        )
        self.assertEqual(code, 1)
        self.assertNotIn('hot@1.0.0：', out)
        self.assertNotIn('例外放行，不查：hot@1.0.1', out)
        self.assertIn('hot@1.0.1：', out)
        self.assertIn('hotter@1.0.0：', out)

    def test_not_an_exact_version(self) -> None:
        for name in ('hot', 'hot@', 'hot@1', 'hot@^1.0.0', 'hot@=1.0.0', 'hot@*', 'hot@1.0.0||1.0.1', '@1.0.0', ''):
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, '只收精確版本'):
                read_exceptions(self.entry(name))

    def test_no_reason(self) -> None:
        for reason in ('', ' \n'):
            with self.subTest(reason=reason), self.assertRaisesRegex(ValueError, '要寫理由'):
                read_exceptions(self.entry('hot@1.0.0', reason))
        for text in ('{"exceptions": [{"crate": "hot@1.0.0"}]}', self.entry('hot@1.0.0', None), self.entry(1), '{"exceptions": ["hot@1.0.0"]}', '{"exceptions": [["crate", "reason"]]}'):
            with self.subTest(text=text), self.assertRaisesRegex(ValueError, 'crate 與 reason'):
                read_exceptions(text)

    def test_list_of_another_shape(self) -> None:
        for text in ('[]', '{}', '{"exceptions": {}}', '{"exceptions": [], "more": 1}', 'x'):
            with self.subTest(text=text), self.assertRaises(ValueError):
                read_exceptions(text)

    def test_bad_list_is_red_even_without_a_new_version(self) -> None:
        commit(self.root, {EXCEPTIONS: self.entry('hot')})
        err = io.StringIO()
        with mock.patch.object(check_crate_age, 'ROOT', self.root), contextlib.redirect_stderr(err):
            self.assertEqual(check_crate_age.main(['x', self.base]), 1)
        self.assertIn('::error::', err.getvalue())


class Clock:
    """站在 `check_crate_age.datetime` 的位置：現在是 `NOW`，本地時間是 UTC+8。"""

    @staticmethod
    def now(tz: timezone | None = None) -> datetime:
        return NOW.astimezone(tz) if tz else (NOW + timedelta(hours=8)).replace(tzinfo=None)


class Main(Repo):
    """CI 跑的是 `main()`：base、現在的時間、結束碼都從那裡接進去。"""

    def main(self) -> tuple[int, str]:
        out = io.StringIO()
        with (
            mock.patch.object(check_crate_age, 'ROOT', self.root),
            mock.patch.object(check_crate_age, 'datetime', Clock),
            mock.patch.object(check_crate_age.time, 'sleep'),
            mock.patch('urllib.request.urlopen', self.site),
            contextlib.redirect_stdout(out),
            contextlib.redirect_stderr(out),
        ):
            return check_crate_age.main(['x', self.base]), out.getvalue()

    def test_age_decides_the_exit_code(self) -> None:
        for minutes, expected in ((MINUTES - 1, 1), (MINUTES, 0)):
            with self.subTest(minutes=minutes):
                git(self.root, 'reset', '-q', '--hard', self.base)
                commit(self.root, {A: lock('old@1.0.0', 'new@1.0.0')})
                # 新版本不在最後一個 commit：base 接成 HEAD 或它的前一個都會漏掉。
                commit(self.root, {'a': 'x'})
                commit(self.root, {'b': 'x'})
                self.site = FakeCratesIo({'new': crate(v1_0_0=minutes_ago(minutes))})
                code, out = self.main()
                self.assertEqual(code, expected, out)
                self.assertEqual(self.site.names(), ['new'])

    def test_broken_lockfile_is_red_and_named(self) -> None:
        commit(self.root, {B: '<<<<<<< HEAD\n'})
        self.site = FakeCratesIo({})
        code, out = self.main()
        self.assertEqual(code, 1)
        self.assertIn(f'::error::{B} 不是合法的 TOML', out)


class Script(unittest.TestCase):
    def test_exit_codes(self) -> None:
        for args, expected in (([], 2), (['HEAD', 'x'], 2)):
            with self.subTest(args=args):
                done = subprocess.run([sys.executable, str(Path(check_crate_age.__file__)), *args], capture_output=True, text=True)
                self.assertEqual(done.returncode, expected, done.stderr)


class Sources(unittest.TestCase):
    def test_only_crates_io(self) -> None:
        for source, expected in (
            (INDEX, {('a', '1.0.0')}),
            ('sparse+https://index.crates.io/', {('a', '1.0.0')}),
            (None, set()),
            ('git+https://example.com/a#0123', set()),
            ('registry+https://example.com/index', set()),
        ):
            with self.subTest(source=source):
                self.assertEqual(crates(lock('a@1.0.0', source=source), A), expected)

    def test_lockfile_without_packages(self) -> None:
        self.assertEqual(crates('version = 4\n', A), set())

    def test_this_repo(self) -> None:
        # 兩份都真的讀得到 crate，例外清單合格：格式變了會變成「什麼都沒查」的綠燈。
        for path in (A, B):
            with self.subTest(path=path):
                self.assertGreater(len(crates((check_crate_age.ROOT / path).read_text(encoding='utf-8'), path)), 50)
        read_exceptions((check_crate_age.ROOT / EXCEPTIONS).read_text(encoding='utf-8'))


if __name__ == '__main__':
    unittest.main()
