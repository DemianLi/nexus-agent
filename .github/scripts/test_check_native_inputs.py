from __future__ import annotations

import contextlib
import io
import tempfile
import unittest
from pathlib import Path

import check_native_inputs as check


class NativeInputs(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.crate = Path(tmp.name).resolve() / 'na tive' / 'crate'
        for name in check.BINARIES:
            self.depend(name, 'src/a.rs')
        self.write('Cargo.toml', '[package]\nname = "a"\n')
        self.write('host/Cargo.toml', '[package]\nname = "b"\n')

    def write(self, name: str, text: str) -> None:
        path = self.crate / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding='utf-8')

    def depend(self, binary: str, *inputs: str) -> None:
        escaped = [str(self.crate / name).replace(' ', '\\ ') for name in (f'target/t/release/{binary}', *inputs)]
        self.write(f'target/t/release/{binary}.d', f'{escaped[0]}: {" ".join(escaped[1:])}\n')

    def found(self) -> list[str]:
        return check.problems(self.crate, 't')

    def test_everything_inside(self) -> None:
        self.depend('nexus-host', 'src/a.rs', 'host/src/../../spec.json')
        self.assertEqual(self.found(), [])

    def test_a_file_outside_from_any_binary(self) -> None:
        for name in check.BINARIES:
            for outside in ('src/../../cordis.yml', '../crate2/a.rs'):
                with self.subTest(binary=name, outside=outside):
                    self.setUp()
                    self.depend(name, 'src/a.rs', outside)
                    self.assertEqual(self.found(), [f'{name} 用到 crate 目錄外的檔：{(self.crate / outside).resolve()}'])

    def test_a_symlink_that_leaves_the_crate(self) -> None:
        (self.crate / 'link').symlink_to(self.crate.parent / 'cordis.yml')
        self.depend('nexus-host', 'link')
        self.assertEqual(self.found(), [f'nexus-host 用到 crate 目錄外的檔：{self.crate.parent / "cordis.yml"}'])

    def test_a_missing_dependency_file(self) -> None:
        for name in check.BINARIES:
            with self.subTest(binary=name):
                self.setUp()
                (self.crate / f'target/t/release/{name}.d').unlink()
                self.assertEqual(self.found(), [f'沒有 {name} 的相依檔'])

    def test_build_scripts(self) -> None:
        for manifest, script, expected in (
            ('[package]\nname = "b"\n', 'host/build.rs', True),
            ('[package]\nname = "b"\nbuild = "gen.rs"\n', 'host/gen.rs', True),
            ('[package]\nname = "b"\nbuild = false\n', 'host/build.rs', False),
            ('[package]\nname = "b"\n', 'host/src/build.rs', False),
            ('[workspace]\n', 'target/x/build.rs', False),
        ):
            with self.subTest(manifest=manifest, script=script):
                self.setUp()
                self.write('host/Cargo.toml', manifest)
                self.write('target/x/Cargo.toml', '[package]\nname = "c"\n')
                self.write(script, '')
                self.assertEqual(self.found(), ['host/Cargo.toml 的套件有建置腳本'] if expected else [])

    def test_exit_code(self) -> None:
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(check.main(['', str(self.crate), 't']), 0)
            self.write('build.rs', '')
            self.assertEqual(check.main(['', str(self.crate), 't']), 1)


if __name__ == '__main__':
    unittest.main()
