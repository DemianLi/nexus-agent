from __future__ import annotations

import contextlib
import io
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import check_pr

DIR = 'harness/apps/harness/src/fixtures/request-baseline/'
CASE = 'log-derived-history.test.ts/兩輪對話.json'
TOOLS = '_tools.json'


def body(section: str) -> str:
    return f'Refs #1\n\n## Summary\n\n說明\n\n{section}\n## Evidence\n\n跑過\n'


WHY = '## Why\n\n原因\n'
CHANGED = '## What changed\n\n改了\n'
SCOPE = '## Scope\n\n範圍\n'
TRADEOFFS = '## Tradeoffs\n\n取捨\n'
BLAST = '## Blast Radius\n\n**Door:** two-way。只影響測試。\n'
VERIFY = '## Verification\n\n跑過\n'


def full(*sections: str, first: str = 'Refs #1', tail: str = '') -> str:
    return '\n'.join([first, '', *(sections or (WHY, CHANGED, BLAST, VERIFY))]) + tail


def errors_of(text: str, base: str = 'develop') -> list[str]:
    check_pr.errors.clear()
    check_pr.check_body(text, base)
    found = list(check_pr.errors)
    check_pr.errors.clear()
    return found


class BodyTest(unittest.TestCase):
    def setUp(self) -> None:
        patcher = mock.patch.object(check_pr, 'is_dsh_cleanup', return_value=False)
        self.cleanup = patcher.start()
        self.addCleanup(patcher.stop)

    def assertBlocked(self, text: str, expected: str, base: str = 'develop') -> None:
        found = errors_of(text, base)
        self.assertEqual(len(found), 1, found)
        self.assertIn(expected, found[0])

    def assertPasses(self, text: str, base: str = 'develop') -> None:
        self.assertEqual(errors_of(text, base), [])

    def test_必寫四段與六段全寫都放行(self) -> None:
        self.assertPasses(full())
        self.assertPasses(full(WHY, CHANGED, SCOPE, TRADEOFFS, BLAST, VERIFY))

    def test_缺任何一個必寫段落就擋(self) -> None:
        for name, rest in (
            ('## Why', (CHANGED, BLAST, VERIFY)),
            ('## What changed', (WHY, BLAST, VERIFY)),
            ('## Blast Radius', (WHY, CHANGED, VERIFY)),
            ('## Verification', (WHY, CHANGED, BLAST)),
        ):
            with self.subTest(name=name):
                self.assertBlocked(full(*rest), f'缺少段落：{name}')

    def test_不認得的二級標題就擋(self) -> None:
        for heading in ('## Summary', '## 變更內容', '  ## Evidence'):
            with self.subTest(heading=heading):
                self.assertBlocked(full(WHY, CHANGED, BLAST, VERIFY, f'{heading}\n\nx\n'), '不收的二級標題')

    def test_三級標題照收(self) -> None:
        self.assertPasses(full(WHY, CHANGED + '\n### 細節\n\nx\n', BLAST, VERIFY))

    def test_順序不對或重複就擋(self) -> None:
        baseline = '## 基準檔變更\n\n`a`\n'
        for label, sections in (
            ('對調', (CHANGED, WHY, BLAST, VERIFY)),
            ('重複', (WHY, CHANGED, CHANGED, BLAST, VERIFY)),
            ('基準檔不在最後', (WHY, CHANGED, BLAST, baseline, VERIFY)),
        ):
            with self.subTest(label=label):
                self.assertBlocked(full(*sections), '順序不對或重複')

    def test_基準檔變更接在最後放行(self) -> None:
        self.assertPasses(full(WHY, CHANGED, BLAST, VERIFY, '## 基準檔變更\n\n`a`\n'))

    def test_空段落與只剩註解的段落就擋(self) -> None:
        for content in ('', '\n\n', '\n<!-- 說明 -->\n', '\n<!--\n## Why\n多行\n-->\n', '\n<!--\n```\n例\n```\n-->\n'):
            with self.subTest(content=content):
                self.assertBlocked(full(WHY, CHANGED, '## Scope\n' + content, BLAST, VERIFY), '## Scope 一節是空的')

    def test_只有程式碼區塊的段落不算空(self) -> None:
        self.assertPasses(full(WHY, '## What changed\n\n```text\n<!-- 樹\n```\n', BLAST, VERIFY))

    def test_行內程式碼裡的註解開頭不吃掉後面的標題(self) -> None:
        self.assertPasses(full('## Why\n\n只剩 `<!--` 也算空\n', CHANGED, BLAST, VERIFY))

    def test_程式碼區塊裡的井號行不算標題(self) -> None:
        self.assertPasses(full(WHY, CHANGED + '\n```md\n## Summary\n## Why\n```\n', BLAST, VERIFY))

    def test_Door兩種值放行(self) -> None:
        for door in ('one-way', 'two-way'):
            with self.subTest(door=door):
                self.assertPasses(full(WHY, CHANGED, f'## Blast Radius\n\n**Door:** {door}（說明）\n', VERIFY))

    def test_沒有Door那一行就擋(self) -> None:
        for content in (
            '很安全', '**Door:** 雙向', '**Door:** two-ways', 'Door: two-way', '- 見 **Door:** two-way',
            '```\n**Door:** two-way\n```', 'x\n<!-- \n**Door:** two-way\n -->',
        ):
            with self.subTest(content=content):
                self.assertBlocked(full(WHY, CHANGED, f'## Blast Radius\n\n{content}\n', VERIFY), '沒有 Door 那一行')

    def test_空內文報缺段落而不是當掉(self) -> None:
        for text in ('', '\n\n', '---\n'):
            with self.subTest(text=text):
                self.assertTrue(any('缺少段落' in e for e in errors_of(text)))

    def test_進develop的第一行要是Refs(self) -> None:
        for first in ('', '說明', 'Refs #', 'Refs #abc', 'refs: #1', '\nRefs #1'):
            with self.subTest(first=first):
                self.assertBlocked(full(first=first), '第一行要是 Refs #N')

    def test_發版PR不要求Refs但要六段(self) -> None:
        self.assertPasses(full(first=''), base='main')
        found = errors_of('## 變更內容\n\nx\n\n## 驗證方式\n\ny\n', base='main')
        self.assertTrue(any('缺少段落' in e for e in found), found)
        self.assertTrue(any('不收的二級標題' in e for e in found), found)

    def test_自動關卡寫法就擋(self) -> None:
        for text in (
            'Closes #12', 'close #1', 'closed #1', 'FIXES #2', 'fix: #3', 'Fixed:#3', 'resolve #4', 'Resolves o/r#5',
            'resolved GH-6', 'closes https://github.com/o/r/issues/7', '順便fixes #8', '```\ncloses #9\n```', '<!-- closes #9 -->',
        ):
            with self.subTest(text=text):
                self.assertBlocked(full(WHY + f'\n{text}\n', CHANGED, BLAST, VERIFY), '自動關卡')
        self.assertBlocked(full(first='', tail='\nCloses #1\n'), '自動關卡', base='main')

    def test_像但不會關卡的寫法放行(self) -> None:
        for text in ('`Closes #N`、`fixes #N`', 'prefix #1', 'fixture #2', 'closes the #3', '修掉 #4', 'fixes#5', 'Refs #6'):
            with self.subTest(text=text):
                self.assertPasses(full(WHY + f'\n{text}\n', CHANGED, BLAST, VERIFY))

    def sized(self, total: int, tail: str = '') -> str:
        base = full()
        padding = total - len(base.splitlines())
        text = full(WHY, CHANGED, BLAST, VERIFY + '列\n' * padding)
        self.assertEqual(len(text.splitlines()), total)
        return text + tail

    def test_40行放行41行擋(self) -> None:
        self.assertPasses(self.sized(40))
        self.assertBlocked(self.sized(41), 'PR 內文 41 行，最多 40 行')

    def test_結尾署名不算行數(self) -> None:
        for tail in (
            '\n---\n_Generated by [Claude Code](https://claude.ai/code)_\n',
            '\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n\nhttps://claude.ai/code/session_01Ab\n\n\n',
        ):
            with self.subTest(tail=tail):
                self.assertPasses(self.sized(40, tail))

    def test_署名後面還有字就全部照算(self) -> None:
        tail = '\n_Generated by [Claude Code](https://claude.ai/code)_\n多寫\n'
        self.assertBlocked(self.sized(39, tail), 'PR 內文 42 行')

    def test_基準檔變更一節不算行數(self) -> None:
        tail = '\n## 基準檔變更\n\n' + '- `a`\n' * 30
        self.assertPasses(self.sized(39, tail))
        self.assertBlocked(self.sized(41, tail), '最多 40 行')

    def test_清外部對照的PR不查行數(self) -> None:
        self.cleanup.return_value = True
        self.assertPasses(self.sized(60))
        self.cleanup.assert_called_once_with('develop')

    def test_發版PR超過行數照擋(self) -> None:
        self.cleanup.return_value = True
        self.assertBlocked(self.sized(41), '最多 40 行', base='main')


class SingleSourceTest(unittest.TestCase):
    def test_範本的標題就是程式裡的六段(self) -> None:
        template = Path(__file__).resolve().parents[1] / 'pull_request_template.md'
        text = template.read_text(encoding='utf-8')
        self.assertEqual(
            [name for _, name in check_pr.headings(text.splitlines())],
            ['Why', 'What changed', 'Scope', 'Tradeoffs', 'Blast Radius', 'Verification'],
        )
        self.assertEqual([name for name, _ in check_pr.SECTIONS], [name for _, name in check_pr.headings(text.splitlines())])

    def test_沒填的範本過不了(self) -> None:
        template = Path(__file__).resolve().parents[1] / 'pull_request_template.md'
        self.assertTrue(errors_of(template.read_text(encoding='utf-8')))

    def test_說明印出標題與內文的規則(self) -> None:
        out = io.StringIO()
        with contextlib.redirect_stdout(out), self.assertRaises(SystemExit) as stop:
            check_pr.main(['-h'])
        self.assertEqual(stop.exception.code, 0)
        for word in ('feat、fix', '8 到 50 字', '## Why（必寫）', '## Scope\n', 'Refs #N', '**Door:** one-way', '40 行以內', '## 基準檔變更'):
            self.assertIn(word, out.getvalue())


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

    def run_local(self, *args: str) -> subprocess.CompletedProcess[str]:
        script = Path(__file__).with_name('check_pr.py')
        env = {k: v for k, v in self.env.items() if k not in ('TITLE', 'BODY', 'BASE', 'ACTOR')}
        return subprocess.run([sys.executable, str(script), *args], cwd=self.repo, env=env, capture_output=True, text=True)

    def test_本機用檔案與標題查(self) -> None:
        self.write('body.md', full().replace('\n', '\r\n'))
        result = self.run_local('--body-file', 'body.md', '--title', 'ci: 基準檔變更要在內文點名')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.write('body.md', 'x')
        result = self.run_local('--body-file', 'body.md', '--title', '壞標題')
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn('PR 標題不符格式', result.stdout)
        self.assertIn('缺少段落', result.stdout)

    def test_本機的base給main就不要求Refs(self) -> None:
        self.write('body.md', full(first=''))
        args = ('--body-file', 'body.md', '--title', 'ci: 基準檔變更要在內文點名')
        self.assertEqual(self.run_local(*args).returncode, 1)
        result = self.run_local(*args, '--base', 'main')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_算不出分歧點就不當清理PR(self) -> None:
        self.assertFalse(check_pr.is_dsh_cleanup('nope'))

    def test_本機兩個參數要一起給(self) -> None:
        for args in (('--body-file', 'body.md'), ('--title', 'x'), ('--base', 'main')):
            with self.subTest(args=args):
                self.assertEqual(self.run_local(*args).returncode, 2)

    def test_bot不查標題與內文格式但照查基準檔與路徑(self) -> None:
        env = {**self.env, 'TITLE': 'Bump vite from 7.1.12 to 7.1.13', 'BODY': 'Bumps vite.\n\n## Release notes\n\nfixes #1\n' + 'x\n' * 60,
               'BASE': 'develop', 'ACTOR': 'dependabot[bot]'}
        script = str(Path(__file__).with_name('check_pr.py'))

        def run() -> subprocess.CompletedProcess[str]:
            return subprocess.run([sys.executable, script], cwd=self.repo, env=env, capture_output=True, text=True)

        self.assertEqual(run().returncode, 0)
        env['BODY'] = '/home/' + 'somebody/x'
        self.assertEqual(run().returncode, 1)
        env['BODY'] = 'Bumps vite.'
        self.write(DIR + TOOLS, '[1]')
        self.commit()
        self.assertIn(TOOLS, run().stdout)

    def test_清外部對照的PR超過行數照放行(self) -> None:
        # check_dsh_cleanup 拿自己所在的 repo 當根，所以把腳本抄進暫存 repo 跑。
        for source in Path(__file__).parent.glob('*.py'):
            self.write(f'.github/scripts/{source.name}', source.read_text(encoding='utf-8'))
        word = 'd' + 'sh'
        self.write('harness/a.ts', f'// 照 {word} 的做法。\nexport const a = 1;\n')
        self.commit()
        self.git('update-ref', 'refs/remotes/origin/develop', 'HEAD')
        long = full(WHY, CHANGED, BLAST, VERIFY + '列\n' * 60)
        env = {**self.env, 'TITLE': 'ci: 基準檔變更要在內文點名', 'BODY': long, 'BASE': 'develop', 'ACTOR': '',
               'PYTHONDONTWRITEBYTECODE': '1'}
        script = str(self.repo / '.github/scripts/check_pr.py')

        def run() -> subprocess.CompletedProcess[str]:
            return subprocess.run([sys.executable, script], cwd=self.repo, env=env, capture_output=True, text=True)

        self.assertIn('最多 40 行', run().stdout)
        self.write('harness/a.ts', 'export const a = 1;\n')
        self.commit()
        result = run()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_git預設會跳脫中文檔名(self) -> None:
        self.write(DIR + CASE, '{"a": 1}')
        self.commit()
        self.assertTrue(self.git('diff', '--name-only', 'origin/develop...HEAD').startswith('"'))

    def test_改了中文檔名的基準檔而內文沒點名就紅(self) -> None:
        self.write(DIR + CASE, '{"a": 1}')
        self.commit()
        result = self.run_main(full())
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn(CASE, result.stdout)

    def test_點名了就綠(self) -> None:
        self.write(DIR + CASE, '{"a": 1}')
        self.commit()
        result = self.run_main(full(tail=f'\n## 基準檔變更\n\n- `{CASE}`：原因\n'))
        self.assertEqual(result.returncode, 0, result.stdout)

    def test_把基準檔搬出目錄也要點名(self) -> None:
        (self.repo / 'old').mkdir()
        self.git('mv', DIR + TOOLS, 'old/' + TOOLS)
        self.commit()
        result = self.run_main(full())
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn(TOOLS, result.stdout)

    def test_算不出異動檔就紅不靜默放行(self) -> None:
        result = self.run_main(full(), base='nope')
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn('origin/nope...HEAD', result.stdout)

    def test_develop到main不看基準檔(self) -> None:
        self.write(DIR + CASE, '{"a": 1}')
        self.commit()
        result = self.run_main(full(), base='main')
        self.assertEqual(result.returncode, 0, result.stdout)


if __name__ == '__main__':
    unittest.main()
