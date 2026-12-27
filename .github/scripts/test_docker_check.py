from __future__ import annotations

import contextlib
import io
import tempfile
import unittest
from pathlib import Path

from docker_check import DOCKERFILE, main


class Dockerfile(unittest.TestCase):
    def test_writes_the_shipped_file_unchanged(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / 'image'
            self.assertEqual(main(['dockerfile', str(out)]), 0)
            self.assertEqual((out / 'Dockerfile').read_bytes(), DOCKERFILE.read_bytes())

    def test_builds_the_shipped_config(self) -> None:
        lines = DOCKERFILE.read_text(encoding='utf-8').splitlines()
        self.assertIn('USER nexus-agent', lines)
        self.assertIn('ENTRYPOINT ["node", "--max-old-space-size=2867", "/opt/nexus-agent/current/lib/serve.js"]', lines)
        self.assertNotIn('--process-model', '\n'.join(lines))

    def test_wrong_arguments_print_usage(self) -> None:
        with contextlib.redirect_stderr(io.StringIO()) as err:
            for argv in ([], ['dockerfile'], ['other', 'x'], ['dockerfile', 'x', 'y']):
                with self.subTest(argv=argv):
                    self.assertEqual(main(argv), 2)
        self.assertIn('dockerfile <目錄>', err.getvalue())


if __name__ == '__main__':
    unittest.main()
