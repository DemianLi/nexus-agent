from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import check_pr

DIR = 'harness/apps/harness/src/fixtures/request-baseline/'
CASE = 'log-derived-history.test.ts/兩輪對話.json'
TOOLS = '_tools.json'


def body(section: str) -> str:
    return f'Refs #1\n\n## Summary\n\n說明\n\n{section}\n## Evidence\n\n跑過\n'


class RequestBaselineTest(unittest.TestCase):
    def setUp(self) -> None:
        check_pr.errors.clear()
        self.addCleanup(check_pr.errors.clear)

    def test_沒動基準檔不要求小節(self) -> None:
        check_pr.check_request_baseline(['harness/apps/harness/src/cli.ts'], 'Refs #1')
        self.assertEqual(check_pr.errors, [])

    def test_只動README不算基準檔(self) -> None:
        check_pr.check_request_baseline([DIR + 'README.md'], 'Refs #1')
        self.assertEqual(check_pr.errors, [])

    def test_動了基準檔而內文沒有小節就擋(self) -> None:
        check_pr.check_request_baseline([DIR + CASE], body(f'`{CASE}`：工具表多一個工具'))
        self.assertEqual(len(check_pr.errors), 1)
        self.assertIn('內文沒有 ## 基準檔變更 一節', check_pr.errors[0])
        self.assertIn(CASE, check_pr.errors[0])

    def test_小節沒點名動到的檔就擋並列出漏的(self) -> None:
        section = f'## 基準檔變更\n\n- `{CASE}`：工具表多一個工具\n'
        check_pr.check_request_baseline([DIR + CASE, DIR + TOOLS], body(section))
        self.assertEqual(len(check_pr.errors), 1)
        self.assertIn('## 基準檔變更 一節沒點名', check_pr.errors[0])
        self.assertIn(TOOLS, check_pr.errors[0])
        self.assertNotIn(CASE, check_pr.errors[0].split('\n')[0])

    def test_點名寫在小節外面不算(self) -> None:
        section = '## 基準檔變更\n\n工具表變了\n'
        text = body(section) + f'\n`{CASE}`\n'
        check_pr.check_request_baseline([DIR + CASE], text)
        self.assertEqual(len(check_pr.errors), 1)

    def test_點名要整個檔名在反引號裡_較長的檔名不算(self) -> None:
        section = f'## 基準檔變更\n\n- `x{TOOLS}`：別的檔\n- {TOOLS} 沒括反引號\n'
        check_pr.check_request_baseline([DIR + TOOLS], body(section))
        self.assertEqual(len(check_pr.errors), 1)

    def test_小節逐一點名就放行(self) -> None:
        section = f'## 基準檔變更\n\n- `{CASE}`：工具表多一個工具\n- `{TOOLS}`：同上\n'
        check_pr.check_request_baseline([DIR + CASE, DIR + TOOLS], body(section))
        self.assertEqual(check_pr.errors, [])

    def test_小節是最後一節也讀得到(self) -> None:
        text = f'Refs #1\n\n## 基準檔變更\n\n- `{CASE}`：刪掉的案例\n'
        check_pr.check_request_baseline([DIR + CASE], text)
        self.assertEqual(check_pr.errors, [])

    def test_小節裡程式碼區塊的井號行不截斷小節(self) -> None:
        section = f'## 基準檔變更\n\n```bash\n# 重錄\ngit diff --stat\n```\n\n- `{TOOLS}`：多一個工具\n'
        check_pr.check_request_baseline([DIR + TOOLS], body(section))
        self.assertEqual(check_pr.errors, [])

    def test_波浪號與較長的圍欄也算程式碼區塊(self) -> None:
        section = f'## 基準檔變更\n\n~~~\n~~~text\n# 重錄\n~~~\n````md\n```\n## 不是標題\n````\n- `{TOOLS}`：多一個工具\n'
        check_pr.check_request_baseline([DIR + TOOLS], body(section))
        self.assertEqual(check_pr.errors, [])

    def test_程式碼區塊收尾之後的標題照常結束小節(self) -> None:
        section = '## 基準檔變更\n\n```\nx\n```\n'
        text = body(section) + f'\n`{TOOLS}`\n'
        check_pr.check_request_baseline([DIR + TOOLS], text)
        self.assertEqual(len(check_pr.errors), 1)
        self.assertIn('一節沒點名', check_pr.errors[0])

    def test_只出現在程式碼區塊裡的標題不算小節(self) -> None:
        text = f'Refs #1\n\n## Summary\n\n```md\n## 基準檔變更\n`{TOOLS}`\n```\n'
        check_pr.check_request_baseline([DIR + TOOLS], text)
        self.assertEqual(len(check_pr.errors), 1)
        self.assertIn('內文沒有 ## 基準檔變更 一節', check_pr.errors[0])


class MainTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name)
        self.env = {**os.environ, 'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_CONFIG_NOSYSTEM': '1',
                    'GIT_AUTHOR_NAME': 't', 'GIT_AUTHOR_EMAIL': 't@example.invalid',
                    'GIT_COMMITTER_NAME': 't', 'GIT_COMMITTER_EMAIL': 't@example.invalid'}
        self.git('init', '-q')
        self.write(DIR + CASE, '{}')
        self.write(DIR + TOOLS, '[]')
        self.git('add', '-A')
        self.git('commit', '-qm', 'base')
        self.git('update-ref', 'refs/remotes/origin/develop', 'HEAD')

    def git(self, *args: str) -> str:
        return subprocess.run(['git', *args], cwd=self.repo, env=self.env, check=True, capture_output=True, text=True).stdout

    def write(self, path: str, text: str) -> None:
        target = self.repo / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding='utf-8')

    def commit(self) -> None:
        self.git('add', '-A')
        self.git('commit', '-qm', 'change')

    def run_main(self, text: str, base: str = 'develop') -> subprocess.CompletedProcess[str]:
        env = {**self.env, 'TITLE': 'ci: 基準檔變更要在內文點名', 'BODY': text, 'BASE': base, 'ACTOR': 'someone'}
        script = Path(__file__).with_name('check_pr.py')
        return subprocess.run([sys.executable, str(script)], cwd=self.repo, env=env, capture_output=True, text=True)

    def test_git預設會跳脫中文檔名(self) -> None:
        self.write(DIR + CASE, '{"a": 1}')
        self.commit()
        self.assertTrue(self.git('diff', '--name-only', 'origin/develop...HEAD').startswith('"'))

    def test_改了中文檔名的基準檔而內文沒點名就紅(self) -> None:
        self.write(DIR + CASE, '{"a": 1}')
        self.commit()
        result = self.run_main('Refs #1')
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn(CASE, result.stdout)

    def test_點名了就綠(self) -> None:
        self.write(DIR + CASE, '{"a": 1}')
        self.commit()
        result = self.run_main(f'Refs #1\n\n## 基準檔變更\n\n- `{CASE}`：原因\n')
        self.assertEqual(result.returncode, 0, result.stdout)

    def test_把基準檔搬出目錄也要點名(self) -> None:
        (self.repo / 'old').mkdir()
        self.git('mv', DIR + TOOLS, 'old/' + TOOLS)
        self.commit()
        result = self.run_main('Refs #1')
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn(TOOLS, result.stdout)

    def test_算不出異動檔就紅不靜默放行(self) -> None:
        result = self.run_main('Refs #1', base='nope')
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn('origin/nope...HEAD', result.stdout)

    def test_develop到main不看基準檔(self) -> None:
        self.write(DIR + CASE, '{"a": 1}')
        self.commit()
        text = 'Refs #1\n\n## 變更內容\n\nx\n\n## 驗證方式\n\ny\n'
        result = self.run_main(text, base='main')
        self.assertEqual(result.returncode, 0, result.stdout)


if __name__ == '__main__':
    unittest.main()
