from __future__ import annotations

import contextlib
import io
import subprocess
import sys
import tomllib
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

import check_rust_config_reasons as mod
from testsupport import write

ROOT = mod.ROOT
CARGO = 'harness/native/sandbox-spawner/Cargo.toml'
CLIPPY = 'harness/native/sandbox-spawner/host/clippy.toml'
DENY = 'harness/native/sandbox-spawner/deny.toml'

# 手寫的，不從設定檔讀。故意拿掉一條規則時，這裡要一起改。
REQUIRED_DISALLOWED_METHODS = ('libc::wait', 'libc::waitpid', 'libc::wait4', 'libc::waitid', 'libc::signal', 'libc::sigaction')
REQUIRED_PANIC = 'abort'


def missing_rules(root: Path) -> list[str]:
    clippy = tomllib.loads((root / CLIPPY).read_text(encoding='utf-8'))
    cargo = tomllib.loads((root / CARGO).read_text(encoding='utf-8'))
    banned = [m['path'] if isinstance(m, dict) else m for m in clippy.get('disallowed-methods', [])]
    missing = [f'{CLIPPY}：少了 {path}' for path in REQUIRED_DISALLOWED_METHODS if path not in banned]
    panic = cargo.get('profile', {}).get('release', {}).get('panic')
    if panic != REQUIRED_PANIC:
        missing.append(f'{CARGO}：profile.release.panic 要是 {REQUIRED_PANIC!r}，現在是 {panic!r}')
    return missing


def real(rel: str) -> str:
    return (ROOT / rel).read_text(encoding='utf-8')


class RealRepoTest(unittest.TestCase):
    def test_every_required_rule_is_present(self) -> None:
        self.assertEqual(missing_rules(ROOT), [])

    def test_every_rule_has_a_reason(self) -> None:
        self.assertEqual(mod.check(ROOT), [])

    def test_the_rules_are_actually_read(self) -> None:
        """讀不到規則時 `check` 也會是空的；這裡釘住真的檔案各讀出幾條必備規則。"""
        found = [r.name for r in mod.linter_rules(tomllib.loads(real(CLIPPY)), mod.read_source(real(CLIPPY))[0])]
        for path in REQUIRED_DISALLOWED_METHODS:
            self.assertIn(f'disallowed-methods 的 {path}', found)
        found = [r.name for r in mod.cargo_rules(tomllib.loads(real(CARGO)), mod.read_source(real(CARGO))[0])]
        self.assertIn('profile.release.panic', found)
        self.assertIn('profile.release.strip', found)


class RequiredRulesTest(unittest.TestCase):
    def missing(self, methods: tuple[str, ...] = REQUIRED_DISALLOWED_METHODS, panic: str = 'panic = "abort"') -> list[str]:
        items = ''.join(f'  {{ path = "{m}", reason = "為什麼" }},\n' for m in methods)
        with TemporaryDirectory() as tmp:
            write(Path(tmp), {CLIPPY: f'disallowed-methods = [\n{items}]\n', CARGO: f'[profile.release]\n{panic}\n'})
            return missing_rules(Path(tmp))

    def test_all_present_is_green(self) -> None:
        self.assertEqual(self.missing(), [])

    def test_deleting_any_required_method_is_red(self) -> None:
        for path in REQUIRED_DISALLOWED_METHODS:
            with self.subTest(path=path):
                rest = tuple(m for m in REQUIRED_DISALLOWED_METHODS if m != path)
                self.assertEqual(self.missing(methods=rest), [f'{CLIPPY}：少了 {path}'])

    def test_a_different_or_missing_panic_is_red(self) -> None:
        for line in ('panic = "unwind"', ''):
            with self.subTest(line=line):
                errors = self.missing(panic=line)
                self.assertEqual(len(errors), 1, errors)
                self.assertIn('profile.release.panic', errors[0])


class ReasonsTest(unittest.TestCase):
    def check(self, files: dict[str, str]) -> list[str]:
        with TemporaryDirectory() as tmp:
            write(Path(tmp), files)
            return mod.check(Path(tmp))

    def assert_green(self, rel: str, text: str) -> None:
        self.assertEqual(self.check({rel: text}), [])

    def assert_red(self, rel: str, text: str, *rules: tuple[int, str]) -> None:
        errors = self.check({rel: text})
        self.assertEqual(len(errors), len(rules), errors)
        for error, (line, name) in zip(errors, rules):
            self.assertTrue(error.startswith(f'{rel}:{line}：{name} 沒有理由'), error)

    def test_an_item_reason_must_not_be_empty(self) -> None:
        self.assert_green(CLIPPY, 'disallowed-methods = [\n  { path = "a", reason = "為什麼" },\n]\n')
        for item in ('{ path = "a" }', '{ path = "a", reason = "" }', '{ path = "a", reason = "  " }'):
            with self.subTest(item=item):
                self.assert_red(CLIPPY, f'disallowed-methods = [\n  {item},\n]\n', (2, 'disallowed-methods 的 a'))

    def test_a_comment_directly_above_counts(self) -> None:
        self.assert_green(CLIPPY, '# 為什麼\nmsrv = "1.80"\n')
        self.assert_green(CLIPPY, 'disallowed-methods = [\n  # 為什麼\n  { path = "a" },\n]\n')

    def test_a_comment_at_the_end_of_the_line_counts(self) -> None:
        self.assert_green(CLIPPY, 'msrv = "1.80" # 為什麼\n')
        self.assert_green(CLIPPY, 'disallowed-methods = [\n  { path = "a" }, # 為什麼\n]\n')

    def test_an_empty_comment_does_not_count(self) -> None:
        self.assert_red(CLIPPY, '#\nmsrv = "1.80"\n', (2, 'msrv'))
        self.assert_red(CLIPPY, '##  \nmsrv = "1.80"\n', (2, 'msrv'))
        self.assert_red(CLIPPY, 'msrv = "1.80" # \n', (1, 'msrv'))

    def test_a_comment_that_is_not_adjacent_does_not_count(self) -> None:
        self.assert_red(CLIPPY, '# 為什麼\n\nmsrv = "1.80"\n', (3, 'msrv'))

    def test_the_previous_rules_comment_does_not_count(self) -> None:
        self.assert_red(CLIPPY, 'a = 1 # 為什麼\nb = 2\n', (2, 'b'))
        self.assert_red(CLIPPY, '# 為什麼\na = 1\nb = 2\n', (3, 'b'))

    def test_a_hash_inside_a_string_is_not_a_comment(self) -> None:
        self.assert_red(CLIPPY, 'a = "# 不是註解"\n', (1, 'a'))
        self.assert_red(CLIPPY, "a = '''\n# 不是註解\n''' # 屬於 a 的結尾\nb = 2\n", (1, 'a'), (4, 'b'))
        self.assert_red(CLIPPY, 'a = 1 # 為什麼\nb = "\\" # 不是註解"\n', (2, 'b'))

    def test_a_comment_above_the_array_does_not_cover_its_items(self) -> None:
        self.assert_red(CLIPPY, '# 為什麼\ndisallowed-methods = [\n  { path = "a" },\n]\n', (3, 'disallowed-methods 的 a'))

    def test_a_bare_item_next_to_table_items_is_a_rule(self) -> None:
        text = 'disallowed-methods = [\n  { path = "a", reason = "為什麼" },\n  "b",\n]\n'
        self.assert_red(CLIPPY, text, (3, 'disallowed-methods 的 b'))

    def test_a_nested_value_inside_an_item_does_not_shift_the_next_item(self) -> None:
        text = 'x = [\n  { path = "a", reason = "為什麼", more = [1, { b = 2 }] },\n  { path = "c" },\n]\n'
        self.assert_red(CLIPPY, text, (3, 'x 的 c'))

    def test_items_belong_to_their_own_array(self) -> None:
        text = 'x = [\n  { path = "a", reason = "為什麼" },\n]\ny = [\n  { path = "b" },\n]\n'
        self.assert_red(CLIPPY, text, (5, 'y 的 b'))
        self.assert_green(CLIPPY, 'x = [] # 為什麼\ny = [\n  { path = "b", reason = "為什麼" },\n]\n')

    def test_an_item_without_a_path_is_named_by_its_index(self) -> None:
        self.assert_red(CLIPPY, 'x = [{ path = "a", reason = "為什麼" }, { b = 1 }]\n', (1, 'x 的 1'))

    def test_an_array_of_plain_values_is_one_rule(self) -> None:
        self.assert_green(CLIPPY, '# 為什麼\nallowed = [\n  "a",\n  "b",\n]\n')
        self.assert_red(CLIPPY, 'allowed = [\n  "a",\n  "b",\n]\n', (1, 'allowed'))

    def test_an_array_written_as_repeated_headers(self) -> None:
        text = '[[disallowed-methods]]\npath = "a"\nreason = "為什麼"\n\n[[disallowed-methods]]\npath = "b"\n'
        self.assert_red(CLIPPY, text, (5, 'disallowed-methods 的 b'))
        self.assert_green(CLIPPY, text.replace('\n\n[[', '\n\n# 為什麼\n[['))

    def test_deny_toml_and_the_dotted_clippy_name_are_read(self) -> None:
        self.assert_green(DENY, '# 為什麼\n[bans]\nmultiple-versions = "deny"\n')
        self.assert_red(DENY, '[bans]\nmultiple-versions = "deny"\n', (1, 'bans'))
        dotted = CLIPPY.replace('clippy.toml', '.clippy.toml')
        self.assert_red(dotted, 'msrv = "1.80"\n', (1, 'msrv'))

    def test_a_table_that_only_has_a_nested_header(self) -> None:
        self.assert_red(DENY, '# 為什麼\n[bans]\n\n[licenses.private]\nignore = true\n', (4, 'licenses'))

    def test_every_key_of_the_cargo_tables_is_a_rule(self) -> None:
        for table in ('profile.release', 'lints.clippy', 'workspace.lints.rust'):
            with self.subTest(table=table):
                self.assert_green(CARGO, f'[{table}]\n# 為什麼\na = 1\nb = 2 # 為什麼\n')
                self.assert_red(CARGO, f'# 為什麼\n[{table}]\na = 1\nb = 2\n', (3, f'{table}.a'), (4, f'{table}.b'))

    def test_other_ways_to_write_a_cargo_rule(self) -> None:
        for text, line in (
            ('[lints]\nclippy.a = "deny"\n', 2),
            ('[lints]\nclippy = { a = "deny" }\n', 2),
            ('lints.clippy.a = "deny"\n', 1),
            ('[lints.clippy]\n"a" = "deny"\n', 2),
            ('[lints.clippy]\na = { level = "deny", priority = -1 }\n', 2),
            ('[lints.clippy.a]\nlevel = "deny"\n', 1),
        ):
            with self.subTest(text=text):
                self.assert_red(CARGO, text, (line, 'lints.clippy.a'))

    def test_an_inline_table_with_a_comment_is_green(self) -> None:
        self.assert_green(CARGO, '[lints]\n# 為什麼\nclippy = { a = "deny" }\n')

    def test_every_file_and_every_rule_is_checked(self) -> None:
        errors = self.check({CARGO: '[lints.clippy]\na = 1\nb = 2\nc = 3\n', CLIPPY: 'd = 4\n'})
        self.assertEqual([e.split('：')[1].split(' ')[0] for e in errors], ['lints.clippy.a', 'lints.clippy.b', 'lints.clippy.c', 'd'])

    def test_an_inline_table_is_located_by_its_own_key(self) -> None:
        self.assert_red(CARGO, '[package]\n# 套件名\nname = "x"\n\n[lints]\nclippy = { a = "deny" }\n', (6, 'lints.clippy.a'))

    def test_inheriting_lints_needs_no_reason(self) -> None:
        self.assert_green(CARGO, '[lints]\nworkspace = true\n')
        self.assert_green(CARGO, 'lints.workspace = true\n')

    def test_other_cargo_tables_are_not_rules(self) -> None:
        self.assert_green(CARGO, '[package]\nname = "a"\n\n[dependencies]\nlibc = "1"\n')

    def test_a_group_that_is_not_a_table_is_a_rule(self) -> None:
        self.assert_red(CARGO, '[lints]\nclippy = "deny"\n', (2, 'lints.clippy'))

    def test_a_rule_that_cannot_be_located_is_red(self) -> None:
        for rel, text in ((CLIPPY, '# 為什麼\nmsrv = "1.80"\n'), (CLIPPY, 'x = [{ path = "a", reason = "為什麼" }]\n'), (CARGO, '[lints.clippy]\na = 1 # 為什麼\n')):
            with self.subTest(text=text), mock.patch.object(mod, 'read_source', return_value=([], {}, set())):
                errors = self.check({rel: text})
                self.assertEqual(len(errors), 1, errors)
                self.assertIn('在原文找不到對應的行', errors[0])

    def test_no_config_file_at_all_is_red(self) -> None:
        for files in ({}, {'harness/native/a/src/lib.rs': ''}, {'Cargo.toml': ''}, {'harness/native/a/target/x/Cargo.toml': ''}):
            with self.subTest(files=files):
                errors = self.check(files)
                self.assertEqual(len(errors), 1, errors)
                self.assertIn('一份 Rust 設定檔都沒有', errors[0])

    def test_build_output_is_not_read(self) -> None:
        self.assertEqual(self.check({CLIPPY: '', 'harness/native/sandbox-spawner/target/package/Cargo.toml': '[lints.clippy]\na = 1\n'}), [])

    def test_the_command_fails_only_when_there_are_errors(self) -> None:
        for errors, code in (([], 0), (['x'], 1)):
            with self.subTest(errors=errors), mock.patch.object(mod, 'check', return_value=errors), contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(mod.main(), code)

    def test_running_the_file_reports_the_result(self) -> None:
        out = subprocess.run([sys.executable, mod.__file__], capture_output=True, text=True, env={'PYTHONUTF8': '1'})
        self.assertEqual((out.returncode, out.stdout), (0, 'Rust 設定檔的每條規則都有理由。\n'))


if __name__ == '__main__':
    unittest.main()
