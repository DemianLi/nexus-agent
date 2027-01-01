from __future__ import annotations

import contextlib
import io
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from check_exact_pins import ROOT, check, main
from testsupport import write

# 寫成字面值：從被測模組匯入的話，掃描範圍縮小時期望值會跟著縮。
NATIVE = 'harness/native'
CRATE = f'{NATIVE}/a/Cargo.toml'
CLEAN = '[dependencies]\nserde = "=1.2.3"\n'
LOOSE = '[dependencies]\nserde = "1.2.3"\n'


class Base(unittest.TestCase):
    def tree(self, files: dict[str, str]) -> Path:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        write(root, files)
        return root

    def errors(self, text: str) -> list[str]:
        return check(self.tree({CRATE: text}))[1]

    def assert_red(self, text: str, *needles: str, crate: str = 'serde') -> None:
        errors = self.errors(text)
        self.assertEqual(len(errors), 1, errors)
        for needle in (CRATE, f'的 {crate}：', *needles):
            self.assertIn(needle, errors[0])

    def assert_green(self, text: str) -> None:
        self.assertEqual(self.errors(text), [])


class VersionTest(Base):
    def test_exact_string_passes(self) -> None:
        self.assert_green(CLEAN)

    def test_bare_version_is_red(self) -> None:
        self.assert_red(LOOSE, '[dependencies]', '"1.2.3"')

    def test_caret_is_red(self) -> None:
        self.assert_red('[dependencies]\nserde = "^1"\n', '"^1"')

    def test_two_segments_is_red(self) -> None:
        self.assert_red('[dependencies]\nserde = "=1.2"\n', '"=1.2"')

    def test_star_is_red(self) -> None:
        self.assert_red('[dependencies]\nserde = "*"\n', '"*"')

    def test_trailing_requirement_is_red(self) -> None:
        self.assert_red('[dependencies]\nserde = "=1.2.3, <2"\n')

    def test_non_ascii_digits_are_red(self) -> None:
        self.assert_red('[dependencies]\nserde = "=1.2.٣"\n')

    def test_prerelease_and_build_pass(self) -> None:
        for version in ('=1.2.3-rc.1', '=1.2.3+build.5', '=1.2.3-alpha-2+b-1'):
            with self.subTest(version):
                self.assert_green(f'[dependencies]\nserde = "{version}"\n')

    def test_empty_suffix_is_red(self) -> None:
        for version in ('=1.2.3-', '=1.2.3+', '=1.2.3-a..b'):
            with self.subTest(version):
                self.assert_red(f'[dependencies]\nserde = "{version}"\n')


class SpecShapeTest(Base):
    def test_table_with_exact_version_passes(self) -> None:
        self.assert_green('[dependencies]\nserde = { version = "=1.2.3", features = ["derive"] }\n')

    def test_table_without_equals_is_red(self) -> None:
        self.assert_red('[dependencies]\nserde = { version = "1.2.3" }\n', '"version": "1.2.3"')

    def test_table_without_version_is_red(self) -> None:
        self.assert_red('[dependencies]\nserde = { features = ["derive"] }\n', '沒寫 version')

    def test_non_string_version_is_red(self) -> None:
        self.assert_red('[dependencies]\nserde = { version = 1 }\n')

    def test_neither_string_nor_table_is_red(self) -> None:
        self.assert_red('[dependencies]\nserde = 1\n', '不是字串也不是表格')

    def test_git_is_red_even_with_an_exact_version(self) -> None:
        self.assert_red('[dependencies]\nserde = { git = "https://example.invalid/s", version = "=1.2.3" }\n', 'git')

    def test_git_wins_over_path_and_workspace(self) -> None:
        for extra in ('path = ".."', 'workspace = true'):
            with self.subTest(extra):
                self.assert_red(f'[dependencies]\nserde = {{ git = "https://example.invalid/s", {extra} }}\n', 'git')

    def test_path_only_passes(self) -> None:
        self.assert_green('[dependencies]\nserde = { path = ".." }\n')

    def test_path_with_loose_version_is_red(self) -> None:
        self.assert_red('[dependencies]\nserde = { path = "..", version = "1.2.3" }\n')

    def test_path_with_exact_version_passes(self) -> None:
        self.assert_green('[dependencies]\nserde = { path = "..", version = "=1.2.3" }\n')

    def test_workspace_true_passes(self) -> None:
        self.assert_green('[dependencies]\nserde = { workspace = true }\n')

    def test_workspace_false_is_red(self) -> None:
        self.assert_red('[dependencies]\nserde = { workspace = false }\n')


class TablesTest(Base):
    def test_every_table_name_is_checked(self) -> None:
        tables = ('dependencies', 'dev-dependencies', 'build-dependencies', 'dev_dependencies', 'build_dependencies')
        for prefix in ('', "target.'cfg(unix)'."):
            for table in tables:
                with self.subTest(prefix + table):
                    header = f'[{prefix}{table}]\n'
                    self.assert_red(header + 'serde = "1.2.3"\n', f'[{prefix}{table}]')
                    self.assert_green(header + 'serde = "=1.2.3"\n')

    def test_every_crate_in_every_table_of_one_manifest_is_checked(self) -> None:
        tables = (
            'dependencies',
            'dev-dependencies',
            "target.'cfg(unix)'.dependencies",
            "target.'cfg(windows)'.dependencies",
            'workspace.dependencies',
        )
        crates = 'first = "=1.0.0"\nsecond = "1"\nthird = "2"\nlast = "=1.0.0"\n'
        text = '[package]\nname = "a"\n' + ''.join(f'[{table}]\n{crates}' for table in tables)
        errors = self.errors(text)
        self.assertEqual(len(errors), 10, errors)
        for table in tables:
            for crate in ('second', 'third'):
                with self.subTest(table=table, crate=crate):
                    self.assertEqual(sum(f'[{table}] 的 {crate}：' in e for e in errors), 1, errors)

    def test_target_cfg_with_quotes_is_named(self) -> None:
        header = '[target.\'cfg(target_os = "linux")\'.dependencies]\n'
        self.assert_red(header + 'serde = "1"\n', 'target.\'cfg(target_os = "linux")\'.dependencies')
        self.assert_green(header + 'serde = "=1.0.0"\n')

    def test_dev_dependencies_is_red(self) -> None:
        self.assert_red('[dev-dependencies]\nserde = "1.2.3"\n', '[dev-dependencies]')

    def test_workspace_dependencies(self) -> None:
        header = '[workspace.dependencies]\n'
        self.assert_red(header + 'serde = "1.2.3"\n', '[workspace.dependencies]')
        self.assert_green(header + 'serde = "=1.2.3"\n')

    def test_workspace_without_dependencies_passes(self) -> None:
        self.assert_green('[workspace]\nmembers = []\n')

    def test_other_tables_are_not_read_as_dependencies(self) -> None:
        self.assert_green('[package]\nname = "a"\nversion = "0.0.0"\n[features]\nx = []\n')


class ManifestsTest(Base):
    def test_new_nested_manifest_is_found(self) -> None:
        nested = f'{NATIVE}/a/deep/er/Cargo.toml'
        found, errors = check(self.tree({CRATE: CLEAN, nested: LOOSE}))
        self.assertEqual(found, [CRATE, nested])
        self.assertEqual(len(errors), 1)
        self.assertIn(nested, errors[0])

    def test_zero_manifests_is_red(self) -> None:
        for files in ({f'{NATIVE}/README.md': ''}, {'Cargo.toml': CLEAN}):
            with self.subTest(files):
                found, errors = check(self.tree(files))
                self.assertEqual(found, [])
                self.assertEqual(len(errors), 1)
                self.assertIn('0 份', errors[0])

    def test_build_output_is_skipped(self) -> None:
        files = {
            CRATE: CLEAN,
            f'{NATIVE}/a/target/CACHEDIR.TAG': '',
            f'{NATIVE}/a/target/package/x/Cargo.toml': LOOSE,
        }
        self.assertEqual(check(self.tree(files)), ([CRATE], []))

    def test_target_without_the_tag_is_scanned(self) -> None:
        path = f'{NATIVE}/a/target/Cargo.toml'
        found, errors = check(self.tree({path: LOOSE}))
        self.assertEqual(found, [path])
        self.assertEqual(len(errors), 1)

    def test_tag_outside_a_target_directory_is_scanned(self) -> None:
        found, errors = check(self.tree({f'{NATIVE}/a/CACHEDIR.TAG': '', CRATE: LOOSE}))
        self.assertEqual(found, [CRATE])
        self.assertEqual(len(errors), 1)

    def test_unparseable_toml_names_the_file_and_the_rest_is_still_checked(self) -> None:
        other = f'{NATIVE}/b/Cargo.toml'
        _, errors = check(self.tree({CRATE: '[dependencies\n', other: LOOSE}))
        self.assertEqual(len(errors), 2, errors)
        self.assertIn(CRATE, errors[0])
        self.assertIn('TOML', errors[0])
        self.assertIn(other, errors[1])

    def test_non_utf8_names_the_file(self) -> None:
        root = self.tree({CRATE: ''})
        (root / CRATE).write_bytes(b'\xff')
        _, errors = check(root)
        self.assertEqual(len(errors), 1)
        self.assertIn(CRATE, errors[0])


class CliTest(Base):
    def run_main(self, text: str) -> tuple[int, str]:
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = main(self.tree({CRATE: text}))
        return code, out.getvalue()

    def test_errors_exit_1_and_are_printed(self) -> None:
        code, out = self.run_main(LOOSE)
        self.assertEqual(code, 1)
        self.assertIn('::error::' + CRATE, out)

    def test_clean_exits_0(self) -> None:
        code, out = self.run_main(CLEAN)
        self.assertEqual(code, 0)
        self.assertNotIn('::error::', out)

    def test_script_exits_1_on_a_loose_version(self) -> None:
        name = 'check_exact_pins.py'
        source = Path(__file__).with_name(name).read_text(encoding='utf-8')
        root = self.tree({CRATE: LOOSE, f'.github/scripts/{name}': source})
        done = subprocess.run([sys.executable, str(root / '.github/scripts' / name)], capture_output=True, text=True)
        self.assertEqual(done.returncode, 1, done.stdout + done.stderr)
        self.assertIn('::error::' + CRATE, done.stdout)


class RepoTest(unittest.TestCase):
    def test_this_repo_passes(self) -> None:
        found, errors = check(ROOT)
        self.assertEqual(errors, [])
        self.assertIn('harness/native/sandbox-spawner/Cargo.toml', found)
        self.assertIn('harness/native/sandbox-spawner/host/Cargo.toml', found)

    def test_script_exits_0_on_this_repo(self) -> None:
        script = Path(__file__).with_name('check_exact_pins.py')
        done = subprocess.run([sys.executable, str(script)], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)


if __name__ == '__main__':
    unittest.main()
