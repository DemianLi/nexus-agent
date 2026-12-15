"""docker_check.py 的單元測試（#4152）：從文件抽 Dockerfile。"""

from __future__ import annotations

import unittest

from docker_check import OPERATIONS, dockerfile_from_docs

FENCE = '```'


def doc(*blocks: str, after: str = '') -> str:
    body = ''.join(f'{FENCE}dockerfile\n{block}{FENCE}\n\n' for block in blocks)
    return f'# 營運\n\n## 前一節\n\n{FENCE}dockerfile\nFROM other\n{FENCE}\n\n## 在 Docker 裡跑\n\n{body}## 下一節\n\n{after}'


class DockerfileFromDocs(unittest.TestCase):
    def test_returns_the_only_block_in_the_section(self) -> None:
        self.assertEqual(dockerfile_from_docs(doc('FROM a\nUSER b\n')), 'FROM a\nUSER b\n')

    def test_blocks_outside_the_section_do_not_count(self) -> None:
        text = doc('FROM a\n', after=f'{FENCE}dockerfile\nFROM later\n{FENCE}\n')
        self.assertEqual(dockerfile_from_docs(text), 'FROM a\n')

    def test_no_block_stops(self) -> None:
        with self.assertRaisesRegex(ValueError, '實際 0 段'):
            dockerfile_from_docs(doc())

    def test_two_blocks_stop(self) -> None:
        with self.assertRaisesRegex(ValueError, '實際 2 段'):
            dockerfile_from_docs(doc('FROM a\n', 'FROM b\n'))

    def test_missing_section_stops(self) -> None:
        with self.assertRaisesRegex(ValueError, '找不到'):
            dockerfile_from_docs('# 營運\n')

    def test_the_real_docs_build_the_shipped_config(self) -> None:
        dockerfile = dockerfile_from_docs(OPERATIONS.read_text(encoding='utf-8'))
        self.assertIn('USER nexus-agent', dockerfile)
        self.assertNotIn('--process-model', dockerfile)


if __name__ == '__main__':
    unittest.main()
