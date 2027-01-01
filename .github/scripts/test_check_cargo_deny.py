"""`check_cargo_deny.py` 不用下載 cargo-deny 的那一半。會不會真的擋下壞相依，由 `cargo_deny_samples.py` 每次用真的 cargo-deny 驗。"""

from __future__ import annotations

import contextlib
import hashlib
import http.client
import io
import json
import tarfile
import tempfile
import tomllib
import unittest
from pathlib import Path
from unittest import mock

import cargo_deny_samples
import check_cargo_deny as deny
from testsupport import commit, git

ID = 'RUSTSEC-2021-0003'
OTHER = 'RUSTSEC-2020-0001'


def line(kind: str, **fields: object) -> str:
    return json.dumps({'type': kind, 'fields': fields})


def diagnostic(severity: str, code: str, span: str = 'x') -> str:
    return line('diagnostic', severity=severity, code=code, message='m', labels=[{'span': span}])


CLEAN = line('summary', advisories={'errors': 0})


def judge(*lines: str, code: int = 0) -> deny.Result:
    return deny.judge('\n'.join(lines), code, ('advisories',))


class Judge(unittest.TestCase):
    def test_clean(self) -> None:
        self.assertEqual(judge(CLEAN), deny.Result())

    def test_error_is_red_even_when_the_exit_code_is_zero(self) -> None:
        self.assertEqual(judge(diagnostic('error', 'vulnerability'), CLEAN).problems, ['vulnerability；m；x'])

    def test_warning_is_only_listed(self) -> None:
        result = judge(diagnostic('warning', 'unmaintained'), CLEAN)
        self.assertEqual((result.problems, result.notices), ([], ['unmaintained；m；x']))

    def test_unused_exception_is_collected(self) -> None:
        result = judge(diagnostic('warning', 'advisory-not-detected', ID), CLEAN)
        self.assertEqual(result, deny.Result(unused={ID}))

    def test_logged_error_is_red(self) -> None:
        self.assertEqual(judge(line('log', level='ERROR', message='抓不到'), CLEAN, code=1).problems, ['抓不到'])

    def test_logged_warning_is_only_listed(self) -> None:
        result = judge(line('log', level='WARN', message='慢'), CLEAN)
        self.assertEqual((result.problems, result.notices), ([], ['慢']))

    def test_unreadable_output_is_red(self) -> None:
        for bad in ('panicked at', '[]', '{}', '{"type": "diagnostic", "fields": {}}'):
            with self.subTest(output=bad):
                (problem,) = judge(bad, CLEAN).problems
                self.assertIn('解不出來', problem)

    def test_missing_summary_is_red(self) -> None:
        for output in ('', line('summary', licenses={})):
            with self.subTest(output=output):
                (problem,) = judge(output).problems
                self.assertIn('沒有跑完', problem)

    def test_unexplained_exit_code_is_red(self) -> None:
        (problem,) = judge(CLEAN, code=1).problems
        self.assertIn('結束碼是 1', problem)


class Ignores(unittest.TestCase):
    def read(self, entry: str) -> tuple[set[str], list[str]]:
        return deny.read_ignores(f'[advisories]\nignore = [{entry}]\n')

    def test_id_and_reason(self) -> None:
        self.assertEqual(self.read(f'{{ id = "{ID}", reason = "沒用到" }}'), ({ID}, []))
        self.assertEqual(self.read(''), (set(), []))

    def test_without_reason(self) -> None:
        for entry in (f'"{ID}"', f'{{ id = "{ID}" }}', f'{{ id = "{ID}", reason = " " }}'):
            with self.subTest(entry=entry):
                found, (problem,) = self.read(entry)
                self.assertEqual(found, set())
                self.assertIn('沒寫理由', problem)

    def test_without_advisory_id(self) -> None:
        for entry in ('"serde"', '{ crate = "serde@1.0.0", reason = "r" }', f'{{ id = "{ID}x", reason = "r" }}'):
            with self.subTest(entry=entry):
                found, (problem,) = self.read(entry)
                self.assertEqual(found, set())
                self.assertIn('要寫公告編號', problem)


class Check(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        git(self.root, 'init', '-q')
        commit(self.root, {'deny.toml': '', 'a/Cargo.lock': '', 'b/c/Cargo.lock': ''})

    def check(self, mode: str, *results: deny.Result) -> tuple[list[str], list[str]]:
        self.scanned: list[str] = []
        pending = iter(results)

        def scan(manifest: Path, config: Path, checks: tuple[str, ...]) -> deny.Result:
            self.scanned.append(manifest.relative_to(self.root).as_posix())
            self.assertEqual((config, checks), (self.root / 'deny.toml', deny.CHECKS[mode]))
            return next(pending, deny.Result())

        return deny.check(self.root, mode, scan)

    def test_every_tracked_lockfile_is_scanned(self) -> None:
        commit(self.root, {'new/Cargo.lock': ''})
        self.assertEqual(self.check('policy'), ([], []))
        self.assertEqual(self.scanned, ['a/Cargo.toml', 'b/c/Cargo.toml', 'new/Cargo.toml'])

    def test_one_red_lockfile_is_red(self) -> None:
        found = self.check('policy', deny.Result(), deny.Result(['壞'], ['注意']))
        self.assertEqual(found, (['b/c/Cargo.lock：壞'], ['b/c/Cargo.lock：注意']))

    def test_no_lockfile_is_red(self) -> None:
        commit(self.root, {'a/Cargo.lock': None, 'b/c/Cargo.lock': None})
        for mode in deny.CHECKS:
            with self.subTest(mode=mode):
                self.assertEqual(self.check(mode)[0], ['版控裡找不到 Cargo.lock'])

    def test_exception_is_stale_only_when_no_lockfile_uses_it(self) -> None:
        entries = ', '.join(f'{{ id = "{i}", reason = "r" }}' for i in (ID, OTHER))
        commit(self.root, {'deny.toml': f'[advisories]\nignore = [{entries}]\n'})
        problems, _ = self.check('advisories', deny.Result(unused={ID, OTHER}), deny.Result(unused={ID}))
        (problem,) = problems
        self.assertIn(f'{ID} 在每一份 Cargo.lock 都用不到', problem)

    def test_bad_exception_is_red_in_both_modes(self) -> None:
        commit(self.root, {'deny.toml': f'[advisories]\nignore = ["{ID}"]\n'})
        for mode in deny.CHECKS:
            with self.subTest(mode=mode):
                self.assertEqual(self.check(mode)[0], [f'漏洞例外 {ID} 沒寫理由'])

    def test_exception_file_next_to_a_manifest_is_red(self) -> None:
        for path in ('a/deny.exceptions.toml', 'a/.deny.exceptions.toml', 'a/.cargo/deny.exceptions.toml'):
            with self.subTest(path=path):
                commit(self.root, {path: ''})
                self.assertEqual(self.check('policy')[0], [f'{path}：例外只准寫在 deny.toml'])
                commit(self.root, {path: None})


class Install(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.into = Path(tmp.name)
        buffer = io.BytesIO()
        with tarfile.open(fileobj=buffer, mode='w:gz') as tar:
            info = tarfile.TarInfo(f'{deny.BUILD}/cargo-deny')
            info.size = 3
            tar.addfile(info, io.BytesIO(b'bin'))
        self.archive = buffer.getvalue()
        for name, value in (('system', 'Linux'), ('machine', 'x86_64')):
            patch = mock.patch.object(deny.platform, name, return_value=value)
            patch.start()
            self.addCleanup(patch.stop)

    def test_matching_digest(self) -> None:
        with mock.patch.object(deny, 'SHA256', hashlib.sha256(self.archive).hexdigest()):
            binary = deny.install(self.into, lambda url: self.archive)
        self.assertEqual(binary.read_bytes(), b'bin')

    def test_wrong_digest_writes_nothing(self) -> None:
        with self.assertRaisesRegex(SystemExit, 'SHA-256 不對'):
            deny.install(self.into, lambda url: self.archive)
        self.assertEqual(list(self.into.iterdir()), [])

    def test_failed_download(self) -> None:
        for error in (OSError('斷線'), http.client.IncompleteRead(b'')):
            with self.subTest(error=error), self.assertRaisesRegex(SystemExit, '下載失敗'):
                deny.install(self.into, mock.Mock(side_effect=error))

    def test_other_platform(self) -> None:
        with mock.patch.object(deny.platform, 'machine', return_value='arm64'), self.assertRaisesRegex(SystemExit, '只釘了'):
            deny.install(self.into, lambda url: self.archive)


class Main(unittest.TestCase):
    def run_main(self, wrong: list[str], problems: list[str]) -> tuple[int, str, mock.Mock]:
        out = io.StringIO()
        with (
            mock.patch.object(deny, 'install'),
            mock.patch.object(cargo_deny_samples, 'failures', return_value=wrong),
            mock.patch.object(deny, 'check', return_value=(problems, [])) as check,
            contextlib.redirect_stdout(out),
        ):
            return deny.main(['x', 'policy']), out.getvalue(), check

    def test_green(self) -> None:
        self.assertEqual(self.run_main([], [])[0], 0)

    def test_problem_is_red_on_one_line(self) -> None:
        code, out, _ = self.run_main([], ['第一行\n第二行'])
        self.assertEqual(code, 1)
        self.assertIn('::error::第一行%0A第二行\n', out)

    def test_wrong_sample_stops_before_the_real_lockfiles(self) -> None:
        code, out, check = self.run_main(['樣本沒紅'], [])
        self.assertEqual(code, 1)
        self.assertIn('樣本沒紅', out)
        check.assert_not_called()

    def test_unknown_mode(self) -> None:
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(deny.main(['x', 'all']), 2)


class Config(unittest.TestCase):
    """`deny.toml` 裡能整批放行的設定，改了要連這裡一起改。"""

    def setUp(self) -> None:
        self.config = tomllib.loads((deny.ROOT / 'deny.toml').read_text(encoding='utf-8'))

    def test_only_crates_io(self) -> None:
        self.assertEqual(
            self.config['sources'],
            {
                'unknown-registry': 'deny',
                'unknown-git': 'deny',
                'allow-registry': ['https://github.com/rust-lang/crates.io-index'],
                'allow-git': [],
            },
        )

    def test_only_these_licenses(self) -> None:
        self.assertEqual(
            self.config['licenses'],
            {
                'allow': ['MIT', 'Apache-2.0', 'BSD-3-Clause', 'ISC', 'Zlib', 'Unicode-3.0', 'CDLA-Permissive-2.0'],
                'include-dev': True,
                'unused-allowed-license': 'allow',
            },
        )

    def test_these_crates_are_banned_everywhere(self) -> None:
        bans = self.config['bans']
        self.assertEqual([ban['crate'] for ban in bans['deny']], ['openssl-sys', 'native-tls', 'aws-lc-sys'])
        for ban in bans['deny']:
            # 別的鍵（`wrappers`）會讓某些 crate 照樣用它。
            self.assertEqual(set(ban), {'crate', 'reason'})
            self.assertTrue(ban['reason'].strip(), ban)
        self.assertEqual({key: bans[key] for key in bans if key != 'deny'}, {'multiple-versions': 'allow', 'wildcards': 'allow'})

    def test_every_kind_of_advisory_is_reported(self) -> None:
        advisories = {key: value for key, value in self.config['advisories'].items() if key != 'ignore'}
        self.assertEqual(
            advisories,
            {
                'db-urls': [cargo_deny_samples.DB_URL],
                'unmaintained': 'all',
                'unsound': 'all',
                'yanked': 'warn',
                'unused-ignored-advisory': 'warn',
            },
        )

    def test_no_other_section(self) -> None:
        self.assertEqual(self.config['graph'], {'all-features': True})
        self.assertEqual(set(self.config), {'graph', 'advisories', 'licenses', 'bans', 'sources'})


class SampleConfig(unittest.TestCase):
    def test_replaces_any_way_of_writing_the_exceptions(self) -> None:
        real = (deny.ROOT / 'deny.toml').read_text(encoding='utf-8')
        entry = f'{{ id = "{OTHER}", reason = "r" }}'
        for written in ('[] # 註解', f'[{entry}]', f'[\n    # 註解 [x]\n    {entry}, # 見 [y]\n]'):
            with self.subTest(written=written), tempfile.TemporaryDirectory() as tmp:
                text = real.replace('ignore = []', f'ignore = {written}')
                Path(tmp, 'deny.toml').write_text(text, encoding='utf-8')
                with mock.patch.object(deny, 'ROOT', Path(tmp)):
                    got = tomllib.loads(cargo_deny_samples.config(f'"{ID}"', Path('/db')))
                want = tomllib.loads(real)
                want['advisories'] |= {'ignore': [ID], 'db-path': '/db'}
                self.assertEqual(got, want)


if __name__ == '__main__':
    unittest.main()
