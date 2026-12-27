from __future__ import annotations

import contextlib
import io
import subprocess
import tempfile
import unittest
from pathlib import Path

from check_e2e_diagnostics import ROOT, main, text_violations, violations
from project_paths import tracked

DIAGNOSTIC = """\
  e2e-single:
    needs: plan
    # 診斷用（#4066），量完即撤。
    if: inputs.full || github.head_ref == 'test/scroll-follow-poll-wait'
    steps:
      - name: 真瀏覽器 e2e
        run: pnpm --filter @nexus/web --fail-if-no-match run test:e2e zz-probe
"""


def lines(text: str) -> list[int]:
    return [line for line, _ in text_violations('ci.yml', text)]


class BranchConditionTest(unittest.TestCase):
    def test_the_diagnostic_commit_is_reported_on_both_lines(self) -> None:
        self.assertEqual(lines(DIAGNOSTIC), [4, 7])

    def test_every_way_of_comparing_the_source_branch_is_reported(self) -> None:
        for expression in (
            "github.head_ref == 'test/x'",
            "github.head_ref != 'test/x'",
            "'test/x' == github.head_ref",
            "github.event.pull_request.head.ref == 'test/x'",
            "startsWith(github.head_ref, 'test/')",
            "endsWith(github.head_ref, '-probe')",
            "contains(github.head_ref, 'diag')",
            "github.head_ref\n      == 'test/x'",
        ):
            with self.subTest(expression=expression):
                self.assertEqual(lines(f'    if: {expression}\n'), [1])

    def test_the_probe_is_reported_in_any_case(self) -> None:
        for text in ('run: pnpm run test:e2e ZZ-Probe', 'run: pnpm run test:e2e ZZ-PROBE-1'):
            with self.subTest(text=text):
                self.assertEqual(lines(text), [1])

    def test_conditions_a_normal_change_writes_pass(self) -> None:
        for text in (
            "if: github.base_ref == 'main'",
            "if: github.event_name == 'pull_request' && github.base_ref != 'main'",
            "if: github.head_ref == 'develop'",
            "if: github.head_ref != 'main'",
            "if: github.head_ref != ''",
            "if: github.head_ref == ''",
            "if: '' != github.head_ref",
            "if: github.event.pull_request.head.ref != ''",
            "if: github.ref == 'refs/heads/main'",
            "if: github.ref_name == 'develop'",
            'HEAD_REF: ${{ github.head_ref }}',
            'group: ci-${{ github.head_ref || github.ref }}',
            'if [ "$HEAD_REF" != "develop" ]; then',
            'if [ "$HEAD_REF" == "test/x" ]; then',
            "  # 不要寫 github.head_ref == 'test/x'，也不要留 zz-probe。",
        ):
            with self.subTest(text=text):
                self.assertEqual(text_violations('ci.yml', text), [])


class TreeTest(unittest.TestCase):
    def test_a_probe_file_under_web_e2e_is_reported(self) -> None:
        for path in (
            'web/e2e/zz-probe-4066.e2e.ts',
            'web/e2e/zz-probe/a.ts',
            'web/e2e/a/zz-probe.ts',
            'web/e2e/ZZ-PROBE-1.e2e.ts',
            'web/e2e/a/Zz-Probe.ts',
        ):
            with self.subTest(path=path):
                self.assertEqual([p for p, _, _ in violations(ROOT, [path])], [path])

    def test_other_places_may_mention_the_probe(self) -> None:
        for path in (
            'web/e2e/scroll-follow.e2e.ts',
            'web/e2e/my-zz-probe.ts',
            'web/src/zz-probe.ts',
            'docs/operations/upgrade.md',
            '.github/scripts/test_check_e2e_diagnostics.py',
        ):
            with self.subTest(path=path):
                self.assertEqual(violations(ROOT, [path]), [])

    def test_the_tree_as_it_is_passes(self) -> None:
        self.assertEqual(violations(ROOT, tracked(ROOT)), [])

    def run_main(self, files: dict[str, str]) -> tuple[int, str]:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, text in files.items():
                path = root / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(text, encoding='utf-8')
            subprocess.run(['git', 'init', '-q'], cwd=root, check=True)
            subprocess.run(['git', 'add', '-A'], cwd=root, check=True)
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = main(root)
            return code, out.getvalue()

    def test_main_is_red_and_names_each_file_and_line(self) -> None:
        code, out = self.run_main(
            {
                '.github/workflows/ci.yml': DIAGNOSTIC,
                '.github/actions/a/action.yaml': "if: github.head_ref == 'test/x'\n",
                'web/e2e/zz-probe-1.e2e.ts': '',
            }
        )
        self.assertEqual(code, 1)
        for place in (
            '.github/workflows/ci.yml,line=4::',
            '.github/workflows/ci.yml,line=7::',
            '.github/actions/a/action.yaml,line=1::',
            'web/e2e/zz-probe-1.e2e.ts,line=1::',
        ):
            self.assertIn(place, out)

    def test_main_is_green_without_diagnostics(self) -> None:
        code, _ = self.run_main({'.github/workflows/ci.yml': 'if: inputs.full\n'})
        self.assertEqual(code, 0)


if __name__ == '__main__':
    unittest.main()
