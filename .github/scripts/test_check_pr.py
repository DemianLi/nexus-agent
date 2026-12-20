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


class MainTest(unittest.TestCase):
    def run_main(self, changed: str | None, text: str, base: str = 'develop') -> subprocess.CompletedProcess[str]:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        if changed is not None:
            Path(tmp.name, 'changed.txt').write_text(changed, encoding='utf-8')
        env = {**os.environ, 'TITLE': 'ci: 基準檔變更要在內文點名', 'BODY': text, 'BASE': base, 'ACTOR': 'someone'}
        script = Path(__file__).with_name('check_pr.py')
        return subprocess.run([sys.executable, str(script)], cwd=tmp.name, env=env, capture_output=True, text=True)

    def test_changed_txt裡有基準檔而內文沒點名就紅(self) -> None:
        result = self.run_main(DIR + CASE + '\n', 'Refs #1')
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn('基準檔變更', result.stdout)

    def test_點名了就綠(self) -> None:
        result = self.run_main(DIR + CASE + '\n', f'Refs #1\n\n## 基準檔變更\n\n- `{CASE}`：原因\n')
        self.assertEqual(result.returncode, 0, result.stdout)

    def test_沒有changed_txt就紅不靜默放行(self) -> None:
        result = self.run_main(None, 'Refs #1')
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn('changed.txt', result.stdout)

    def test_develop到main不看基準檔(self) -> None:
        text = 'Refs #1\n\n## 變更內容\n\nx\n\n## 驗證方式\n\ny\n'
        result = self.run_main(DIR + CASE + '\n', text, base='main')
        self.assertEqual(result.returncode, 0, result.stdout)


if __name__ == '__main__':
    unittest.main()
