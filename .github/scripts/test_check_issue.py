from __future__ import annotations

import contextlib
import io
import json
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import yaml

import check_issue as ci

WORKFLOW = Path(__file__).resolve().parents[1] / 'workflows' / 'issue-format.yml'
# 寫死字面值，不取自被測物：workflow 的留言作者，與 GitHub 的分頁（沒帶 per_page 給 30，最多 100）。
BOT = 'github-actions[bot]'

SIX = ('## Why\n壞了。\n\n## What to change\n修。\n\n## Scope\n- 不做甲\n\n## Tradeoffs\n- 沒選乙\n\n'
       '## Acceptance\n- [ ] 有測試\n\n## Fail if\n- 沒測試\n')


def without(name):
    return re.sub(rf'## {name}\n.*?(?=## |\Z)', '', SIX, flags=re.S)


def put(name, text):
    return re.sub(rf'(## {name}\n).*?(?=\n## |\Z)', lambda m: m[1] + text + '\n', SIX, flags=re.S)


REQUIRED = ('Why', 'What to change', 'Acceptance', 'Fail if')
class Fenced(unittest.TestCase):
    """期望值是手寫的行號（從 0 算），照 CommonMark。"""

    def each(self, *cases):
        for text, found in cases:
            with self.subTest(text=text):
                self.assertEqual(ci.fenced(text.split('\n')), found)

    def test_opening(self):
        self.each(('甲\n```\n乙\n```\n丙', {1, 2, 3}), ('```md\n甲', {0, 1}), ('````\n甲', {0, 1}), ('~~~\n甲', {0, 1}), ('~~~~ a`~~~\n甲', {0, 1}),
                  ('   ```\n甲', {0, 1}), ('``\n甲', set()), ('~~\n甲', set()), ('```一行```\n甲', set()), ('`````\n甲', {0, 1}), ('~~~~~~\n甲', {0, 1}), ('~~~~~~\n甲\n~~~~~\n乙', {0, 1, 2, 3}), ('``````\n甲\n`````\n乙', {0, 1, 2, 3}), ('. ```\n甲', set()), ('甲\n\n    ```\n乙', set()), ('\t```\n甲', set()))

    def test_closing(self):
        self.each(('```\n甲\n```\n乙', {0, 1, 2}), ('```\n甲\n`````\n乙', {0, 1, 2}), ('```\n甲\n   ```  \n乙', {0, 1, 2}), ('~~~\n甲\n~~~\n乙', {0, 1, 2}),
                  ('````\n```\n乙', {0, 1, 2}), ('~~~~\n~~~\n乙', {0, 1, 2}), ('```\n~~~\n乙', {0, 1, 2}), ('```\n```md\n乙', {0, 1, 2}), ('```\n    ```\n乙', {0, 1, 2}), ('```\n\t```\n乙', {0, 1, 2}))

    def test_fence_in_a_list(self):
        self.each(*((f'{mark} ```\n{pad}甲\n\n{pad}乙\n{pad}```\n{pad}丙', {0, 1, 2, 3, 4})
                    for mark, pad in (('-', '  '), ('*', '  '), ('+', '  '), ('1.', '   '), ('2)', '   '), ('123456789.', ' ' * 11))),
                  ('- ```\n甲\n乙', {0}), ('- ```\n  甲\n 乙', {0, 1}), ('- ```\n```\n甲', {0, 1, 2}), ('- 甲\n\n  ```\n  乙', {2, 3}), ('-\n  ```\n甲', {1}), ('-\t```\n    甲', {0, 1}),
                  ('- ```\n     ```\n  甲', {0, 1}), ('- ```\n      ```\n  甲', {0, 1, 2}), ('- 甲\n\n     ```\n乙', {2}), ('- 甲\n\n      ```\n  乙', set()))

    def test_width_of_the_list_marker(self):
        self.each(('-    ```\n     甲', {0, 1}), ('-    ```\n    甲', {0}), ('-     ```\n      甲', set()), ('-  甲\n\n  ```\n甲', {2, 3}), ('-   甲\n\n       ```\n    乙', {2, 3}),
                  ('-     甲\n\n  ```\n  乙', {2, 3}), ('-   \n  ```\n甲', {1}), ('- 甲\n  -     ```\n    待定', set()), ('- 甲  \n\n  ```\n甲', {2}), ('-\n ```\n甲', {1, 2}))

    def test_nested_lists(self):
        self.each(('- - ```\n    甲', {0, 1}), ('- - ```\n  甲', {0}), ('- 1. ```\n     甲', {0, 1}), ('- 甲\n  - 乙\n    - 丙\n\n```\n甲\n```\n乙', {4, 5, 6}), ('- 甲\n  - 乙\n\n  ```\n  丙', {3, 4}),
                  ('- 甲\n     - ```\n       乙', {1, 2}), ('- 甲\n\n      - ```\n        乙', set()))

    def test_not_a_list(self):
        self.each(('-甲\n\n  ```\n甲', {2, 3}), ('-```\n甲', set()), ('1```\n甲', set()), ('1234567890. ```\n甲', set()), ('    - ```\n      甲', set()),
                  *((f'{line}\n  ```\n甲\n  ```\n乙', {1, 2, 3}) for line in ('- - -', '* * *', '-  -  - ', '- - - -', '- - - ', '- - -  ', '- - - - - -', '- --')), ('- -\n\n    ```\n    甲', {2, 3}),
                  ('-  -  -\n   ```\n甲\n   ```\n乙', {1, 2, 3}), ('- - - 甲\n\n      ```\n      乙', {2, 3}),
                  ('+ + +\n      ```', {1}), ('- 甲 - -\n\n  ```\n甲', {2}))


class Layout(unittest.TestCase):
    ORDER = '格式：六段各至多一次，順序是 Why、What to change、Scope、Tradeoffs、Acceptance、Fail if；實際是 '

    def test_all_six(self):
        self.assertEqual(ci.layout(SIX), [])
        self.assertEqual(ci.layout('Refs #1\r\n\r\n' + SIX.replace('\n', '\r\n')), [])

    def test_optional_sections_can_be_left_out(self):
        for name in ('Scope', 'Tradeoffs'):
            with self.subTest(name=name):
                self.assertEqual(ci.layout(without(name)), [])

    def test_required_sections(self):
        for name in ('Why', 'What to change', 'Acceptance', 'Fail if'):
            with self.subTest(name=name):
                self.assertEqual(ci.layout(without(name)), [f'格式：缺「## {name}」'])
        for body in (None, '', '只有一段話。'):
            with self.subTest(body=body):
                self.assertEqual(ci.layout(body), [f'格式：缺「## {x}」' for x in ('Why', 'What to change', 'Acceptance', 'Fail if')])

    def test_order_and_repeats(self):
        swapped = without('Scope') + '\n## Scope\n- 不做甲\n'
        self.assertEqual(ci.layout(swapped), [self.ORDER + 'Why、What to change、Tradeoffs、Acceptance、Fail if、Scope'])
        self.assertEqual(ci.layout(SIX + '\n## Fail if\n- 又一段\n'),
                         [self.ORDER + 'Why、What to change、Scope、Tradeoffs、Acceptance、Fail if、Fail if'])

    def test_other_headings(self):
        for head in ('現況', '完成的樣子', '怎樣算 FAIL', 'why', 'Why：壞了', 'Why#', 'Fail  if', 'Failif', 'What changed', 'Verification'):
            for mark in (f'## {head}', f'   ## {head}  ', f'## {head} ##'):
                with self.subTest(mark=mark):
                    found = ci.layout(f'{SIX}\n{mark}\n內容')
                    self.assertEqual(found, [f'格式：第 19 行「## {head}」不在六段裡（見 check_issue.py -h）'])

        self.assertEqual(ci.layout(SIX + '\n##\n甲'), ['格式：第 19 行「## 」不在六段裡（見 check_issue.py -h）'])

    def test_empty_section(self):
        for text in ('', '\n', '  \n', '\t\n', '<!-- 之後寫 -->\n', '🤖 Generated with x\n', '### 甲\n', '  ### 甲\n', '   #### 甲\n', '###\n'):
            with self.subTest(text=text):
                self.assertEqual(ci.layout(SIX.replace('- 不做甲\n', text)), ['格式：第 7 行「## Scope」沒有內容，寫上或整段刪掉'])
        self.assertEqual(ci.layout(SIX.replace('- 沒測試\n', '')), ['格式：第 16 行「## Fail if」沒有內容，寫上或整段刪掉'])
        indented = SIX.replace('## Scope\n- 不做甲\n', '   ## Scope\n')
        self.assertEqual(ci.layout(indented), ['格式：第 7 行「## Scope」沒有內容，寫上或整段刪掉'])
        for text in ('    ### 甲', '```\n# 指令\n```', '```\n```', '###甲'):
            with self.subTest(text=text):
                self.assertEqual(ci.layout(SIX.replace('- 不做甲', text)), [])

    def test_placeholder_or_subheading_only(self):
        for name in REQUIRED:
            for head in ('', '### 現況\n', '  ### 現況\n', '   ### 現況：壞了\n'):
                with self.subTest(name=name, head=head):
                    self.assertEqual(ci.layout(put(name, head + '待補')), [])
            with self.subTest(name=name):
                body = put(name, '  ### 現況')
                line = body.split(f'## {name}')[0].count('\n') + 1
                self.assertEqual(ci.layout(body), [f'格式：第 {line} 行「## {name}」沒有內容，寫上或整段刪掉'])
                for text in ('壞了。\n待補', '壞了。\nRefs #12'):
                    self.assertEqual(ci.layout(put(name, text)), [], text)

    def test_a_dependency_is_content(self):
        for line in ('〈依〉#12', '〈依〉#12 先合，它改同一個檔', 'Refs #12 的第 2 步'):
            with self.subTest(line=line):
                self.assertEqual(ci.layout(SIX.replace('- 不做甲', line)), [])

    def test_ways_to_write_a_section_heading(self):
        for head in ('##  Why', '##\tWhy', '   ## Why', '## Why  ', '## Why ##', '## Why  ##', '## Why\t', '## Why\t##', '## Why ##\t', '## Why ## '):
            with self.subTest(head=head):
                self.assertEqual(ci.layout(SIX.replace('## Why', head)), [])
        for head in ('##Why', '# Why', '### Why', '    ## Why', '> ## Why', '- ## Why'):
            with self.subTest(head=head):
                self.assertEqual(ci.layout(SIX.replace('## Why', head)), ['格式：缺「## Why」'])

    def test_heading_after_or_inside_a_fence(self):
        for text, at in (('- ```md\n  ## 現況\n  ```', None), ('```\n    ```\n## 現況\n```', None), ('- ```\n  甲\n  ```\n## 現況', 6)):
            with self.subTest(text=text):
                found = [f'格式：第 {at} 行「## 現況」不在六段裡（見 check_issue.py -h）'] if at else []
                self.assertEqual(ci.layout(SIX.replace('壞了。', f'壞了。\n{text}\n')), found)

    def test_not_a_section_heading(self):
        for text in ('```\n## 現況\n```', '~~~\n## 現況\n~~~', '<!--\n## 現況\n-->', '### 現況', '#### 現況', '    ## 現況', '看 ## 現況', '**現況**'):
            with self.subTest(text=text):
                self.assertEqual(ci.layout(SIX.replace('壞了。', f'壞了。\n{text}\n')), [])

    def test_code_lines_are_section_content(self):
        _, _, sections = ci.parse('## Why\n```\n# 指令\n```\n### 小標')
        self.assertEqual(sections[0].body, [1, 2, 3])

    def test_help_lists_the_sections_in_order(self):
        rows = re.findall(r'^  ## (.+?)（(必寫|沒有就省略)）', ci.DESCRIPTION, re.M)
        self.assertEqual(rows, [('Why', '必寫'), ('What to change', '必寫'), ('Scope', '沒有就省略'),
                                ('Tradeoffs', '沒有就省略'), ('Acceptance', '必寫'), ('Fail if', '必寫')])


class BodyFile(unittest.TestCase):
    def check(self, body):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'card.md'
            if body is not None:
                path.write_bytes(body if isinstance(body, bytes) else body.encode())
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = ci.main(['--body-file', str(path)], run=lambda *args: self.fail(f'不該連 GitHub：{args}'))
            return code, out.getvalue().splitlines(), err.getvalue()

    def test_exit_codes(self):
        self.assertEqual(self.check(SIX), (0, ['格式沒有問題'], ''))
        self.assertEqual(self.check(without('Fail if')), (1, ['格式：缺「## Fail if」'], ''))
        for body in (None, b'\xff\xfe'):
            with self.subTest(body=body):
                code, out, err = self.check(body)
                self.assertEqual((code, out), (2, []))
                self.assertIn('讀不到', err)

    def test_arguments(self):
        for argv in ([], ['--sync', '7'], ['--sync', '7', '--body-file', 'x']):
            with self.subTest(argv=argv), contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as stop:
                ci.main(argv, run=lambda *args: self.fail(f'不該連 GitHub：{args}'))
            self.assertEqual(stop.exception.code, 2)

    def test_help_has_every_rule(self):
        done = subprocess.run([sys.executable, ci.__file__, '-h'], capture_output=True, text=True, encoding='utf-8')
        self.assertEqual(done.returncode, 0)
        for name, _, what in ci.SECTIONS:
            self.assertIn(f'## {name}', done.stdout)
            self.assertIn(what, done.stdout)


class LongBodies(unittest.TestCase):
    """GitHub 正文上限 65536 字。另起行程跑，太慢的寫法會在時限到時紅，不會卡住整輪。"""

    def test_every_long_body_finishes(self):
        bodies = {
            '空行、圍欄、空行': '\n' * 32000 + '```\n' + '\n' * 32000,
            '沒關的兩種圍欄後很多空行': '```\n~~~\n' + '\n' * 65000,
            '標題中間很多空白': '## a' + ' ' * 65531 + 'b',
            '很多清單記號': '- ' * 32767 + 'x',
        }
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'card.md'
            for name, body in bodies.items():
                with self.subTest(name=name):
                    self.assertLessEqual(len(body), 65536)
                    path.write_bytes(body.encode())
                    done = subprocess.run([sys.executable, ci.__file__, '--body-file', str(path)],
                                          capture_output=True, timeout=10)
                    self.assertEqual(done.returncode, 1)


class Fake:
    """一張卡的 GitHub：照 REST 路徑讀寫，記下每一次寫入。"""

    def __init__(self, body, state='open', labels=(), comments=(), pull_request=False):
        self.issue = {'body': body, 'state': state}
        if pull_request:
            self.issue['pull_request'] = {}
        self.labels = list(labels)
        self.comments = [{'id': n, 'body': text, 'user': {'login': who}} for n, (who, text) in enumerate(comments, 1)]
        self.writes = []
        self.broken = ()

    def __call__(self, method, path, payload=None):
        if any(method == m and part in path for m, part in self.broken):
            raise RuntimeError(f'gh api {method} {path} 失敗')
        if method != 'GET':
            self.writes.append((method, path))
        route, _, query = path.removeprefix('repos/o/r/issues/').partition('?')
        if query:
            asked = dict(x.split('=', 1) for x in query.split('&'))
            size, page = min(int(asked.get('per_page', 30)), 100), int(asked.get('page', 1))
            rows = [{'name': x} for x in self.labels] if route == '7/labels' else self.comments
            return [dict(x) for x in rows[(page - 1) * size:page * size]]
        if (method, route) == ('GET', '7'):
            return self.issue
        if (method, route) == ('POST', '7/labels'):
            self.labels += payload['labels']
        elif method == 'DELETE' and route.startswith('7/labels/'):
            self.labels.remove(route.removeprefix('7/labels/'))
        elif (method, route) == ('POST', '7/comments'):
            number = max([x['id'] for x in self.comments], default=0) + 1
            self.comments.append({'id': number, 'body': payload['body'], 'user': {'login': BOT}})
        elif method in ('PATCH', 'DELETE') and route.startswith('comments/'):
            found = next(x for x in self.comments if x['id'] == int(route.removeprefix('comments/')))
            if method == 'PATCH':
                found['body'] = payload['body']
            else:
                self.comments.remove(found)
        else:
            raise AssertionError((method, path))


BAD = without('Fail if')
OTHERS = (('someone', ci.COMMENT_MARKER + '\n別人貼了同樣的標記'), (BOT, '另一支 workflow 的留言'),
          (BOT, '引用 ' + ci.COMMENT_MARKER), ('someone', '一般留言'))


class Sync(unittest.TestCase):
    def run_sync(self, fake):
        fake.writes.clear()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = ci.main(['--sync', '7', '--repo', 'o/r'], run=fake)
        self.assertEqual(code, 0)
        return [method for method, _ in fake.writes]

    def mine(self, fake):
        others = [text for _, text in OTHERS]
        return [x['body'] for x in fake.comments if x['body'] not in others]

    def untouched(self, fake):
        self.assertEqual([(x['user']['login'], x['body']) for x in fake.comments][:len(OTHERS)], list(OTHERS))
        self.assertIn('needs-triage', fake.labels)

    def test_bad_then_still_bad_then_fixed(self):
        fake = Fake(BAD, labels=('needs-triage',), comments=OTHERS)
        self.assertEqual(self.run_sync(fake), ['POST', 'POST'])
        self.assertEqual(fake.labels, ['needs-triage', 'format-invalid'])
        (first,) = self.mine(fake)
        self.assertIn('格式：缺「## Fail if」', first)
        self.assertIn('check_issue.py -h', first)
        self.assertEqual(self.run_sync(fake), [])

        fake.issue['body'] = without('Why')
        self.assertEqual(self.run_sync(fake), ['PATCH'])
        (second,) = self.mine(fake)
        self.assertIn('格式：缺「## Why」', second)
        self.assertNotIn('Fail if」', second)

        fake.issue['body'] = SIX
        self.assertEqual(self.run_sync(fake), ['DELETE', 'DELETE'])
        self.assertEqual((fake.labels, self.mine(fake)), (['needs-triage'], []))
        self.untouched(fake)
        self.assertEqual(self.run_sync(fake), [])

    def test_good_from_the_start(self):
        fake = Fake(SIX, labels=('needs-triage',), comments=OTHERS)
        self.assertEqual(self.run_sync(fake), [])
        self.untouched(fake)

    def test_log_says_what_it_found(self):
        for body, expected in ((BAD, ['#7 格式不對 1 處']), (without('Why') + '\n## 甲\n乙', ['#7 格式不對 2 處']),
                               (SIX, ['#7 格式沒有問題'])):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                ci.main(['--sync', '7', '--repo', 'o/r'], run=Fake(body))
            self.assertEqual(out.getvalue().splitlines(), expected)

    def test_log_has_no_text_from_the_body(self):
        for head in ('a ##[error]x', '::error::x'):
            with self.subTest(head=head):
                out = io.StringIO()
                with contextlib.redirect_stdout(out):
                    ci.main(['--sync', '7', '--repo', 'o/r'], run=Fake(f'{SIX}\n## {head}\n內容'))
                self.assertEqual(out.getvalue(), '#7 格式不對 1 處\n')

    def test_closed_issues_and_pull_requests_are_left_alone(self):
        for fake in (Fake(BAD, state='closed'), Fake(BAD, pull_request=True),
                     Fake(SIX, state='closed', labels=('format-invalid',), comments=((BOT, ci.COMMENT_MARKER),))):
            with self.subTest(issue=fake.issue):
                self.assertEqual(self.run_sync(fake), [])

    def test_converges_from_a_half_done_run(self):
        fake = Fake(BAD, labels=('format-invalid',))
        self.assertEqual(self.run_sync(fake), ['POST'])
        fake = Fake(BAD, comments=((BOT, ci.comment_body(ci.layout(BAD)).replace('\n', '\r\n')),))
        self.assertEqual(self.run_sync(fake), ['POST'])
        self.assertEqual(len(fake.comments), 1)
        fake = Fake(BAD, comments=((BOT, ci.COMMENT_MARKER + '\n舊'), (BOT, ci.COMMENT_MARKER + '\n重複')))
        self.run_sync(fake)
        self.assertEqual([x['body'] for x in fake.comments], [ci.comment_body(ci.layout(BAD))])

    def test_a_fixed_card_loses_every_comment_of_mine(self):
        fake = Fake(SIX, comments=((BOT, ci.COMMENT_MARKER + '\n舊'), (BOT, ci.COMMENT_MARKER + '\n重複')))
        self.assertEqual(self.run_sync(fake), ['DELETE', 'DELETE'])
        self.assertEqual(fake.comments, [])

    def test_reads_every_page(self):
        filler = tuple(('someone', f'第 {n} 則') for n in range(100))
        fake = Fake(BAD, labels=(*(f'l{n}' for n in range(100)), 'format-invalid'),
                    comments=(*filler, (BOT, ci.COMMENT_MARKER + '\n舊')))
        self.assertEqual(self.run_sync(fake), ['PATCH'])

    def test_an_api_error_is_not_a_pass(self):
        for body, broken in ((BAD, ('GET', 'issues/7')), (BAD, ('GET', '/labels')), (BAD, ('GET', '/comments')),
                             (BAD, ('POST', '/labels')), (BAD, ('POST', '/comments')), (SIX, ('DELETE', '/labels')),
                             (SIX, ('DELETE', '/comments'))):
            with self.subTest(broken=broken):
                fake = Fake(body, labels=('format-invalid',) if body == SIX or broken[0] != 'POST' else (),
                            comments=((BOT, ci.COMMENT_MARKER),) if body == SIX else ())
                fake.broken = (broken,)
                with self.assertRaises(RuntimeError), contextlib.redirect_stdout(io.StringIO()):
                    ci.main(['--sync', '7', '--repo', 'o/r'], run=fake)

    def test_gh_failure_raises(self):
        for code, out, expected in ((0, '{"a": 1}', {'a': 1}), (0, '', None)):
            done = subprocess.CompletedProcess([], code, out, '')
            with mock.patch.object(ci.subprocess, 'run', return_value=done):
                self.assertEqual(ci.gh('GET', 'x'), expected)
        done = subprocess.CompletedProcess([], 1, '{"message": "no"}', 'HTTP 403')
        with mock.patch.object(ci.subprocess, 'run', return_value=done), self.assertRaises(RuntimeError):
            ci.gh('GET', 'x')

    def test_no_payload_sends_no_stdin(self):
        done = subprocess.CompletedProcess([], 0, '', '')
        with mock.patch.object(ci.subprocess, 'run', return_value=done) as run:
            ci.gh('GET', 'x')
        self.assertEqual((run.call_args.args[0], run.call_args.kwargs['input']), (['gh', 'api', '--method', 'GET', 'x'], None))

    def test_a_comment_without_a_body_is_not_mine(self):
        fake = Fake(SIX, comments=((BOT, None),))
        self.assertEqual(self.run_sync(fake), [])

    def test_a_comment_without_a_user_is_not_mine(self):
        fake = Fake(BAD, comments=(('someone', ci.COMMENT_MARKER + '\n無主'),))
        fake.comments[0]['user'] = None
        self.assertEqual(self.run_sync(fake), ['POST', 'POST'])
        self.assertEqual(fake.comments[0]['body'], ci.COMMENT_MARKER + '\n無主')

    def test_payload_goes_through_stdin(self):
        done = subprocess.CompletedProcess([], 0, '', '')
        with mock.patch.object(ci.subprocess, 'run', return_value=done) as run:
            ci.gh('POST', 'x', {'body': '$(id) `id`'})
        self.assertEqual(run.call_args.args[0], ['gh', 'api', '--method', 'POST', 'x', '--input', '-'])
        self.assertEqual(json.loads(run.call_args.kwargs['input']), {'body': '$(id) `id`'})


class Workflow(unittest.TestCase):
    """`issue-format.yml` 改錯了不會有別的東西紅。"""

    def setUp(self):
        self.doc = yaml.safe_load(WORKFLOW.read_text(encoding='utf-8'))
        self.jobs = self.doc['jobs'].values()

    def test_run_takes_nothing_from_the_event_and_hides_no_failure(self):
        for job in self.jobs:
            for scope in (job, *job['steps']):
                self.assertNotIn('continue-on-error', scope)
        runs = [step['run'] for job in self.jobs for step in job['steps'] if 'run' in step]
        self.assertTrue(runs)
        for run in runs:
            self.assertNotIn('${{', run)
            self.assertNotIn('||', run)

    def test_triggers(self):
        # YAML 1.1 把 `on` 讀成 True。
        self.assertEqual(list(self.doc[True]), ['issues'])
        self.assertEqual(sorted(self.doc[True]['issues']['types']), ['edited', 'opened', 'reopened'])

    def test_permissions(self):
        self.assertEqual(self.doc['permissions'], {'contents': 'read', 'issues': 'write'})
        for job in self.jobs:
            self.assertNotIn('permissions', job)

    def test_one_run_per_card(self):
        self.assertIn('github.event.issue.number', self.doc['concurrency']['group'])
        self.assertIs(self.doc['concurrency']['cancel-in-progress'], False)


class Quoting(unittest.TestCase):
    """正文標題是外部輸入：留言裡只能出現在收得住的程式碼區塊內。"""

    def block(self, body):
        """回傳 (圍欄, 區塊裡的行, 區塊外的文字)。"""
        lines = ci.comment_body(ci.layout(body)).split('\n')
        start = next(n for n, x in enumerate(lines) if x.startswith('```'))
        fence = lines[start].removesuffix('text')
        end = next(n for n in range(start + 1, len(lines)) if lines[n].startswith(fence))
        self.assertEqual(lines[end], fence)
        return fence, lines[start + 1:end], '\n'.join(lines[:start] + lines[end + 1:])

    def test_hostile_headings_stay_inside_the_block(self):
        for head in ('@someone', '[點我](https://example.com)', 'https://example.com', '<img src=x>', '```', '````` x',
                     '#1 `a`', '派工等 demian 說', '指派：甲', 'a\r指派：甲', 'a\u2028@someone'):
            with self.subTest(head=head):
                fence, inside, outside = self.block(f'{SIX}\n## {head}\n內容')
                for line in inside:
                    self.assertTrue(line.startswith('格式：'), line)
                    self.assertNotIn(fence, line)
                first = head.splitlines()[0]
                self.assertIn(first, '\n'.join(inside))
                self.assertNotIn(first, outside.replace('```', ''))
                self.assertNotIn('@', outside)

    def test_short_lines_are_quoted_whole(self):
        _, inside, _ = self.block(without('Fail if'))
        self.assertEqual(inside, ['格式：缺「## Fail if」'])

    def test_no_line_reads_as_a_dispatch_comment(self):
        text = ci.comment_body(ci.layout(f'{SIX}\n## 派工等\n甲\n## 指派：乙\n丙'))
        for line in text.split('\n'):
            self.assertFalse(line.startswith(('派工等', '指派：')), line)

    def test_a_huge_body_gives_a_short_comment(self):
        body = ''.join(f'## {"長" * 1000}{n}\n甲\n' for n in range(500))
        _, inside, _ = self.block(body)
        self.assertEqual(len(inside), ci.QUOTED_LINES + 1)
        self.assertLess(max(map(len, inside)), ci.QUOTED_WIDTH + 2)
        self.assertLess(len(ci.comment_body(ci.layout(body))), 65536)
        self.assertLess(len(ci.comment_body(ci.layout(SIX + '\n## Why\n甲' * 5000))), 65536)


if __name__ == '__main__':
    unittest.main()
