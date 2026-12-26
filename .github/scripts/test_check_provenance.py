from __future__ import annotations

import contextlib
import copy
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import check_provenance as mod

CORDIS_FIBER = 'export const enum FiberState {\n  PENDING,\n  LOADING,\n  ACTIVE,\n  FAILED,\n  DISPOSED,\n  UNLOADING,\n}\n'
CORDIS_LOGGER = 'export const enum LoggerLevel {\n  ERROR = 0,\n  WARN = 1,\n  INFO = 2,\n  DEBUG = 3,\n}\n'


def committed() -> dict:
    return json.loads(mod.DATA.read_text(encoding='utf-8'))


def only(path: str, text: str) -> mod.Table:
    tables = mod.tables_in(path, text)
    assert len(tables) == 1, tables
    return tables[0]


def registered(what_prefix: str) -> dict:
    return next(e for e in committed()['entries'] if e['what'].startswith(what_prefix))


class FingerprintTest(unittest.TestCase):
    def test_committed_fingerprints_match_the_cordis_tables(self) -> None:
        self.assertEqual(registered('FIBER_STATE')['fingerprint'], only('fiber.ts', CORDIS_FIBER).fingerprint)
        self.assertEqual(registered('STATE')['fingerprint'], only('fiber.ts', CORDIS_FIBER).fingerprint)
        self.assertEqual(registered('LOG_LEVEL_NUMBERS')['fingerprint'], only('logger.ts', CORDIS_LOGGER).fingerprint)

    def test_rewritten_forms_keep_the_fingerprint(self) -> None:
        cordis = only('fiber.ts', CORDIS_FIBER).fingerprint
        for case, text in (
            ('物件、明寫值', 'const S = {\n  PENDING: 0,\n  LOADING: 1,\n  ACTIVE: 2,\n  FAILED: 3,\n  DISPOSED: 4,\n  UNLOADING: 5,\n} as const;'),
            ('一行、帶引號、小寫', "const s = { 'pending': 0, \"loading\": 1, active: 2, failed: 3, disposed: 4, unloading: 5 };"),
            ('換順序', 'const s = { UNLOADING: 5, PENDING: 0, DISPOSED: 4, LOADING: 1, FAILED: 3, ACTIVE: 2 };'),
            ('Rust enum 明寫值', 'enum State {\n    Pending = 0,\n    Loading = 1,\n    Active = 2,\n    Failed = 3,\n    Disposed = 4,\n    Unloading = 5,\n}'),
            ('Rust enum 隱含值、帶屬性與註解', 'pub enum State {\n    #[default]\n    Pending, // 起點\n    Loading,\n    Active,\n    Failed,\n    Disposed,\n    Unloading,\n}'),
        ):
            with self.subTest(case):
                self.assertEqual(only('x.ts', text).fingerprint, cordis)

    def test_reordered_enum_is_a_different_table(self) -> None:
        nexus_kernel = 'pub enum FiberState {\n    Pending,\n    Loading,\n    Active,\n    Failed,\n    Unloading,\n    Disposed,\n}'
        self.assertNotEqual(only('mod.rs', nexus_kernel).fingerprint, only('fiber.ts', CORDIS_FIBER).fingerprint)

    def test_not_a_table(self) -> None:
        for case, text in (
            ('不到三項', 'const a = { x: 0, y: 1 };'),
            ('有一項不是整數', 'const a = { x: 0, y: 1, z: "2" };'),
            ('不是 enum 的裸名字', 'function f({ a, b, c }) {}'),
            ('有巢狀大括號的外層', 'const a = { x: 0, y: 1, z: { w: 2 } };'),
            ('enum 裡有帶資料的變體', 'enum E {\n    A,\n    B(u32),\n    C,\n}'),
        ):
            with self.subTest(case):
                self.assertEqual(mod.tables_in('x.ts', text), [])

    def test_tests_vendor_and_references_are_not_scanned(self) -> None:
        for path in (
            'harness/apps/harness/src/server-log.test.ts',
            'web/src/a.spec.tsx',
            'harness/native/sandbox-spawner/host/tests/common/a.rs',
            'harness/vendor/cordis/src/fiber.ts',
            'references/cordis/packages/core/src/fiber.ts',
            '.github/scripts/check_provenance.py',
        ):
            with self.subTest(path):
                self.assertFalse(mod.scanned(path))
        self.assertTrue(mod.scanned('harness/packages/nexus-sdk/src/fiber.ts'))
        self.assertTrue(mod.scanned('harness/native/sandbox-spawner/host/src/kernel/mod.rs'))


class CheckTest(unittest.TestCase):
    def test_repo_matches_provenance(self) -> None:
        self.assertEqual(mod.check(committed(), mod.repo_tables()), [])

    def test_unregistered_copy_is_reported(self) -> None:
        copied = mod.tables_in('harness/apps/harness/src/new-copy.ts', 'export const LEVEL = { ERROR: 0, WARN: 1, INFO: 2, DEBUG: 3 };')
        errors = mod.check(committed(), mod.repo_tables() + copied)
        self.assertEqual(len(errors), 1)
        self.assertIn('harness/apps/harness/src/new-copy.ts:1：', errors[0])
        self.assertIn('LOG_LEVEL_NUMBERS', errors[0])

    def test_registration_without_the_table_is_reported(self) -> None:
        tables = [t for t in mod.repo_tables() if t.path != 'harness/apps/harness/src/server-log.ts']
        errors = mod.check(committed(), tables)
        self.assertEqual(len(errors), 1)
        self.assertIn('harness/apps/harness/src/server-log.ts，那個檔裡找不到', errors[0])

    def test_verbatim_entry_without_fingerprint_is_reported(self) -> None:
        data = copy.deepcopy(committed())
        entry = next(e for e in data['entries'] if e['what'].startswith('LOG_LEVEL_NUMBERS'))
        del entry['fingerprint']
        errors = mod.check(data, mod.repo_tables())
        self.assertIn('provenance.json 的「LOG_LEVEL_NUMBERS', errors[0])
        self.assertIn('沒有 fingerprint', errors[0])

    def test_fingerprint_that_is_not_64_hex_is_reported(self) -> None:
        data = copy.deepcopy(committed())
        entry = next(e for e in data['entries'] if e['what'].startswith('LOG_LEVEL_NUMBERS'))
        entry['fingerprint'] = entry['fingerprint'].upper()
        errors = mod.check(data, mod.repo_tables())
        self.assertTrue(any('LOG_LEVEL_NUMBERS' in e and '沒有 fingerprint' in e for e in errors))

    def test_semantic_correspondence_needs_no_fingerprint(self) -> None:
        kinds = {e['kind'] for e in committed()['entries'] if 'fingerprint' not in e}
        self.assertEqual(kinds, {'semantic-correspondence'})


class RepoTablesTest(unittest.TestCase):
    def test_tracked_file_deleted_from_the_worktree_is_skipped(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            subprocess.run(['git', 'init', '-q'], cwd=root, check=True)
            (root / 'kept.ts').write_text('const a = { x: 0, y: 1, z: 2 };', encoding='utf-8')
            (root / 'gone.ts').write_text('const b = { p: 0, q: 1, r: 2 };', encoding='utf-8')
            subprocess.run(['git', 'add', 'kept.ts', 'gone.ts'], cwd=root, check=True)
            (root / 'gone.ts').unlink()
            self.assertEqual([t.path for t in mod.repo_tables(root)], ['kept.ts'])


class MainTest(unittest.TestCase):
    def run_main(self, argv: list[str], tables: list[mod.Table]) -> tuple[int, str, str]:
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(mod, 'repo_tables', return_value=tables), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = mod.main(argv)
        return code, out.getvalue(), err.getvalue()

    def test_unregistered_copy_exits_1(self) -> None:
        copied = mod.tables_in('harness/apps/harness/src/new-copy.ts', 'export const LEVEL = { ERROR: 0, WARN: 1, INFO: 2, DEBUG: 3 };')
        code, out, err = self.run_main(['check_provenance.py'], mod.repo_tables() + copied)
        self.assertEqual(code, 1)
        self.assertEqual(out, '')
        self.assertIn('new-copy.ts', err)

    def test_print_lists_tables_without_checking(self) -> None:
        copied = mod.tables_in('harness/apps/harness/src/new-copy.ts', 'export const LEVEL = { ERROR: 0, WARN: 1, INFO: 2, DEBUG: 3 };')
        code, out, err = self.run_main(['check_provenance.py', '--print'], copied)
        self.assertEqual(code, 0)
        self.assertEqual(err, '')
        self.assertEqual(out.splitlines(), [f'{copied[0].fingerprint} harness/apps/harness/src/new-copy.ts:1 {dict(copied[0].pairs)}'])

    def test_script_exits_0_on_the_repo(self) -> None:
        result = subprocess.run([sys.executable, str(Path(mod.__file__))], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('都對得上 provenance.json', result.stdout)


if __name__ == '__main__':
    unittest.main()
