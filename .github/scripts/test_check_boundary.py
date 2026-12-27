from __future__ import annotations

import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

import check_boundary
from check_boundary import check, check_plugin_imports, empty_scans, main, plugin_values, string_literals
from testsupport import write


def run(files: dict[str, str], exemptions: tuple = ()) -> list[str]:
    original = check_boundary.EXEMPTIONS
    check_boundary.EXEMPTIONS = exemptions
    try:
        with tempfile.TemporaryDirectory() as d:
            write(Path(d), files)
            return check(Path(d))
    finally:
        check_boundary.EXEMPTIONS = original


class EmptyScanTest(unittest.TestCase):
    def scans(self, files: dict[str, str]) -> list[str]:
        with tempfile.TemporaryDirectory() as d:
            write(Path(d), files)
            return empty_scans(Path(d))

    def test_all_three_directories_with_code_pass(self) -> None:
        self.assertEqual(
            self.scans({'web/src/a.ts': '', 'harness/apps/harness/src/a.ts': '', 'harness/scripts/a.ts': ''}), []
        )

    def test_a_moved_directory_is_red_instead_of_unscanned(self) -> None:
        errors = self.scans({'apps/web/src/a.ts': '', 'apps/harness/src/a.ts': '', 'scripts/a.ts': ''})
        self.assertEqual(len(errors), 3)

    def test_one_empty_side_is_red(self) -> None:
        errors = self.scans({'web/src/a.ts': '', 'harness/scripts/a.ts': ''})
        self.assertEqual(len(errors), 1)
        self.assertIn('harness/apps/harness', errors[0])

    def test_missing_scripts_is_red(self) -> None:
        errors = self.scans({'web/src/a.ts': '', 'harness/apps/harness/src/a.ts': ''})
        self.assertEqual(len(errors), 1)
        self.assertIn('harness/scripts', errors[0])

    def test_this_repo_scans_something_on_both_sides(self) -> None:
        self.assertEqual(empty_scans(check_boundary.ROOT), [])


class StringLiteralsTest(unittest.TestCase):
    def values(self, text: str) -> list[str]:
        return [lit.value for lit in string_literals(text)]

    def test_skips_comments(self) -> None:
        self.assertEqual(self.values("// 'a'\n/* 'b' */ const x = 'c';"), ['c'])

    def test_reads_escapes_and_templates(self) -> None:
        self.assertEqual(self.values(r"const x = 'it\'s'; const y = `a${'b'}c`;"), ["it's", 'a', 'b', 'c'])

    def test_regex_is_not_a_string(self) -> None:
        self.assertEqual(self.values("const r = /['\"]x/; const s = 'y';"), ['y'])

    def test_counts_lines(self) -> None:
        lits = string_literals("a\n/* x\n y */\nconst s = 'z';")
        self.assertEqual([lit.line for lit in lits], [4])


class WebTest(unittest.TestCase):
    def test_clean_web_passes(self) -> None:
        self.assertEqual(
            run({'web/src/a.ts': "import { x } from '@nexus/wire';\nimport y from './b';\n"}),
            [],
        )

    def test_import_of_core_fails(self) -> None:
        errors = run({'web/src/a.ts': "import { x } from '@nexus/core';\n"})
        self.assertEqual(len(errors), 1)
        self.assertIn('web/src/a.ts:1', errors[0])
        self.assertIn('@nexus/core', errors[0])

    def test_every_import_shape_fails(self) -> None:
        for line in (
            "import type { T } from '@nexus/plugin-todo';",
            "export * from '@nexus/core/src/todo.ts';",
            "const m = await import('@nexus/core');",
            "const m = require('@nexus/core');",
            "vi.mock('@nexus/core', () => ({}));",
            "import '@nexus/core';",
        ):
            with self.subTest(line=line):
                self.assertEqual(len(run({'web/src/a.ts': line + '\n'})), 1)

    def test_wire_subpath_is_fine(self) -> None:
        self.assertEqual(run({'web/src/a.ts': "import { x } from '@nexus/wire/src/x';\n"}), [])

    def test_name_in_a_fixture_string_is_not_an_import(self) -> None:
        self.assertEqual(run({'web/src/a.ts': "const s = \"declare module '@nexus/core' {}\";\n"}), [])

    def test_relative_path_into_harness_source_fails(self) -> None:
        errors = run({'web/src/features/a.test.ts': "const p = '../../../harness/apps/harness/src/x.ts';\n"})
        self.assertEqual(len(errors), 1)
        self.assertIn('harness/apps/harness/src/x.ts', errors[0])

    def test_relative_path_into_other_package_or_docs_fails(self) -> None:
        for path in ('../../../harness/packages/nexus-core/src/a.ts', '../../../docs/reference/tool-catalog.md'):
            with self.subTest(path=path):
                self.assertEqual(len(run({'web/src/features/a.test.ts': f"new URL('{path}', import.meta.url);\n"})), 1)

    def test_relative_path_into_wire_and_own_files_is_fine(self) -> None:
        self.assertEqual(
            run({'web/src/features/a.ts': "const a = '../../../harness/packages/nexus-wire/src/x.ts'; const b = '../b';\n"}),
            [],
        )

    def test_joined_segments_fail(self) -> None:
        self.assertEqual(len(run({'web/e2e/s.ts': "const s = join(ROOT, 'harness', 'apps', 'harness', 'src', 's.ts');\n"})), 1)
        self.assertEqual(len(run({'web/e2e/s.ts': "const s = join(ROOT, 'harness', 'packages', 'nexus-core');\n"})), 1)
        self.assertEqual(run({'web/e2e/s.ts': "const s = join(ROOT, 'harness', 'packages', 'nexus-wire');\n"}), [])

    def test_manifest_dependency_fails(self) -> None:
        manifest = json.dumps({'devDependencies': {'@nexus/wire': 'workspace:*', '@nexus/core': 'workspace:*'}})
        errors = run({'web/package.json': manifest})
        self.assertEqual(len(errors), 1)
        self.assertIn('@nexus/core', errors[0])

    def test_comments_are_not_checked(self) -> None:
        self.assertEqual(run({'web/src/a.ts': "// import { x } from '@nexus/core';\n/* '../../../harness/x' */\n"}), [])


class HarnessTest(unittest.TestCase):
    def test_bare_web_as_call_argument_fails(self) -> None:
        for line in (
            "walk(join(root, 'web'));",
            "walk(resolve(ROOT, 'web'));",
            "const p = join(\n  root,\n  'web',\n);",
            "const p = join(root, 'web', ...rest);",
            "const p = join(root, `web`);",
            "const p = resolve('web');",
            "const p = join(root, 'web' as const);",
            "const p = join(root, ...['web']);",
            "const p = path.resolve('web');",
            "dirs.push('web');",
        ):
            with self.subTest(line=line):
                self.assertEqual(len(run({'harness/scripts/a.ts': line + '\n'})), 1)

    def test_bare_web_that_is_not_a_path_argument_is_fine(self) -> None:
        for line in (
            "const kind = 'web';",
            "const o = { type: 'web' };",
            "const k = pick(items, 'web');",
            "const p = Promise.resolve('web');",
            "const s = arr.join('web');",
            "const s = x.join(', ', 'web');",
            "const s = path.join('web');",
        ):
            with self.subTest(line=line):
                self.assertEqual(run({'harness/scripts/a.ts': line + '\n'}), [])

    def test_clean_harness_passes(self) -> None:
        self.assertEqual(run({'harness/apps/harness/src/a.ts': "import { x } from '@nexus/wire';\n"}), [])

    def test_scanning_web_source_fails(self) -> None:
        for line in (
            "const roots = ['harness/apps/harness/src', 'web/src'];",
            "const p = '../../../../web/package.json';",
            "const p = join(root, 'web', 'src');",
            "const p = '../../../../web/src';",
        ):
            with self.subTest(line=line):
                self.assertEqual(len(run({'harness/apps/harness/src/a.test.ts': line + '\n'})), 1)

    def test_import_of_web_fails(self) -> None:
        self.assertEqual(len(run({'harness/apps/harness/src/a.ts': "import x from '@nexus/web/src/x';\n"})), 1)
        self.assertEqual(len(run({'harness/apps/harness/src/a.ts': "require.resolve('@nexus/web/package.json');\n"})), 1)

    def test_manifest_dependency_on_web_fails(self) -> None:
        self.assertEqual(len(run({'harness/apps/harness/package.json': json.dumps({'dependencies': {'@nexus/web': 'workspace:*'}})})), 1)

    def test_comments_are_not_checked(self) -> None:
        self.assertEqual(run({'harness/apps/harness/src/a.ts': "/** 掃 `web/src` */\n// '../web'\n"}), [])

    def test_own_directory_and_other_harness_paths_are_fine(self) -> None:
        self.assertEqual(
            run({'harness/apps/harness/src/a.ts': "const d = join(repo, 'harness', 'apps', 'harness', 'src');\n"}),
            [],
        )

    def test_install_path_and_stream_module_are_not_web_source(self) -> None:
        self.assertEqual(
            run({'harness/apps/harness/src/a.ts': "import { ReadableStream } from 'node:stream/web';\nconst d = 'node_modules/@nexus/web/dist/index.html';\n"}),
            [],
        )



class ScriptsTest(unittest.TestCase):
    def test_scripts_are_scanned_as_harness_side(self) -> None:
        for line in (
            "const p = join(root, 'web', 'src', 'tsconfig.json');",
            "const p = '../../web/package.json';",
            "import x from '@nexus/web/src/x';",
        ):
            with self.subTest(line=line):
                self.assertEqual(len(run({'harness/scripts/gen.ts': line + '\n'})), 1)

    def test_clean_scripts_pass(self) -> None:
        self.assertEqual(run({'harness/scripts/gen.ts': "import { x } from '@nexus/wire';\nconst p = join(root, 'harness', 'packages');\n"}), [])

    def test_scripts_exemption_is_listed_and_used(self) -> None:
        item = check_boundary.Exemption('harness/scripts/gen.ts', 'harness-path', '留給拆倉那張卡的例外')
        self.assertEqual(run({'harness/scripts/gen.ts': "join(root, 'web', 'src');\n"}, (item,)), [])
        errors = run({'harness/scripts/gen.ts': 'const x = 1;\n'}, (item,))
        self.assertIn('沒有任何命中', errors[0])

    def test_exemptions_for_scripts_are_exactly_the_known_two(self) -> None:
        listed = sorted(item.path for item in check_boundary.EXEMPTIONS if item.path.startswith('harness/scripts/'))
        self.assertEqual(
            listed,
            [
                'harness/scripts/gen-third-party-notices.ts',
                'harness/scripts/gen-tsconfig-paths.ts',
            ],
        )


class ExemptionTest(unittest.TestCase):
    ITEM = check_boundary.Exemption('web/e2e/*', 'web-path', '測試要對著真 harness 跑')

    def test_exemption_covers_its_rule_only(self) -> None:
        files = {'web/e2e/s.ts': "const s = join(ROOT, 'harness', 'apps', 'harness');\nimport x from '@nexus/core';\n"}
        errors = run(files, (self.ITEM,))
        self.assertEqual(len(errors), 1)
        self.assertIn('@nexus/core', errors[0])

    def test_exemption_without_a_hit_fails(self) -> None:
        errors = run({'web/e2e/s.ts': 'const x = 1;\n'}, (self.ITEM,))
        self.assertEqual(len(errors), 1)
        self.assertIn('沒有任何命中', errors[0])

    def test_every_exemption_has_a_reason(self) -> None:
        for item in check_boundary.EXEMPTIONS:
            self.assertGreater(len(item.reason.strip()), 10, item.path)


class PluginImportTest(unittest.TestCase):
    HOST = 'harness/apps/harness/src'

    def values(self, text: str) -> list[tuple[str, str]]:
        return [(specifier, name) for _, specifier, name in plugin_values(text)]

    def check_with(self, files: dict[str, str]) -> list[str]:
        with tempfile.TemporaryDirectory() as d:
            write(Path(d), files)
            return check_plugin_imports(Path(d))

    def test_value_forms_are_found(self) -> None:
        cases = {
            "import { a } from '@nexus/plugin-x';": ['a'],
            "import {\n  type T,\n  a as b, // 註解裡的 ' 引號\n} from '@nexus/plugin-x';": ['a'],
            "import d from '@nexus/plugin-x';": ['default'],
            "import d, { type T } from '@nexus/plugin-x';": ['default'],
            "import type, { a } from '@nexus/plugin-x';": ['default', 'a'],
            "import * as ns from '@nexus/plugin-x';": ['*'],
            "export { a, b } from '@nexus/plugin-x';": ['a', 'b'],
            "export * from '@nexus/plugin-x';": ['*'],
            "import '@nexus/plugin-x';": ['（只為副作用）'],
            "import {} from '@nexus/plugin-x';": ['（只為副作用）'],
            "const m = await import('@nexus/plugin-x');": ['（動態 import）'],
            "const m = await import(\n  /* c */ '@nexus/plugin-x'\n);": ['（動態 import）'],
            "const m = await import(`@nexus/plugin-x`);": ['（動態 import）'],
            "const m = require('@nexus/plugin-x');": ['（require）'],
        }
        for text, names in cases.items():
            with self.subTest(text=text):
                self.assertEqual(self.values(text + '\n'), [('@nexus/plugin-x', name) for name in names])

    def test_comment_markers_inside_strings_do_not_hide_an_import(self) -> None:
        cases = {
            "const u = 'https://x'; import { a } from '@nexus/plugin-x';": 'a',
            "Promise.all([fetch('https://x'), import('@nexus/plugin-x')]);": '（動態 import）',
            "const g = 'src/*'; import(/* c */ '@nexus/plugin-x');": '（動態 import）',
            "const h = total! / 2; // see src/*\nimport(/* c */ '@nexus/plugin-x');": '（動態 import）',
            "const h = a[0]! / 2; // see src/*\nimport(/* c */ '@nexus/plugin-x');": '（動態 import）',
            "const h = f()!! / 2; // see src/*\nimport(/* c */ '@nexus/plugin-x');": '（動態 import）',
            "const h = n++ / 2; // see src/*\nimport(/* c */ '@nexus/plugin-x');": '（動態 import）',
            "const h = n-- / 2; // see src/*\nimport(/* c */ '@nexus/plugin-x');": '（動態 import）',
            "f(n! / 2, import('@nexus/plugin-x'));": '（動態 import）',
            "f(n_! / 2, import('@nexus/plugin-x'));": '（動態 import）',
            "f(n$! / 2, import('@nexus/plugin-x'));": '（動態 import）',
            "const t = a + /[/*]/.source;\nimport('@nexus/plugin-x');": '（動態 import）',
            "const t = a - /[/*]/.source;\nimport('@nexus/plugin-x');": '（動態 import）',
            "const t = !/'/.test(s); // see src/*\nimport(/* c */ '@nexus/plugin-x');": '（動態 import）',
            "const t = ok && !/[/*]/.test(s);\nimport('@nexus/plugin-x');": '（動態 import）',
            "// header\nimport(/* c */ '@nexus/plugin-x'); // tail": '（動態 import）',
        }
        for text, name in cases.items():
            with self.subTest(text=text):
                self.assertEqual(self.values(text + '\n'), [('@nexus/plugin-x', name)])

    def test_regex_after_a_keyword_or_statement_head_does_not_hide_an_import(self) -> None:
        heads = [
            f'{word} ' for word in 'return typeof case in of do else void delete throw new yield await instanceof'.split()
        ]
        heads += ['return /* c */ ', 'export default ', 'if (ok) ', 'while (ok) ', 'for (;;) ', 'with (o) ', 'if (f(a)) ', 'if (s) !']
        for head in heads:
            with self.subTest(head=head):
                regex = head + "/'/.test(s);"
                hidden = regex + " // it's under src/*\nimport(/* c */ '@nexus/plugin-x');\n"
                self.assertEqual(self.values(hidden), [('@nexus/plugin-x', '（動態 import）')])
                self.assertEqual(self.values(regex + " // don't import { a } from '@nexus/plugin-x'\n"), [])

    def test_names_that_look_like_keywords_are_still_divided(self) -> None:
        for value in (
            'o.return',
            'o?.in',
            'this.#in',
            'returned',
            'a_in',
            'a$in',
            'x1in',
            'o.if(a)',
            'f(a)',
            'if ((a)',
            'if (ok) f(a)',
            '_in',
            '$of',
            'a)',
            'total/(count)',
        ):
            with self.subTest(value=value):
                text = value + " / 2; // see src/*\nimport(/* c */ '@nexus/plugin-x');\n"
                self.assertEqual(self.values(text), [('@nexus/plugin-x', '（動態 import）')])
        self.assertEqual(self.values("import('@nexus/plugin-x'); done"), [('@nexus/plugin-x', '（動態 import）')])

    def test_type_only_forms_and_plain_strings_pass(self) -> None:
        for text in (
            "import type { a } from '@nexus/plugin-x';",
            "import type * as ns from '@nexus/plugin-x';",
            "import { type a, type b } from '@nexus/plugin-x';",
            "export type { a } from '@nexus/plugin-x';",
            "type M = typeof import('@nexus/plugin-x');",
            "declare module '@nexus/plugin-x' {}",
            "const grants = { '@nexus/plugin-x': [] };",
            "// import { a } from '@nexus/plugin-x';",
            "const u = 'https://x'; // import { a } from '@nexus/plugin-x';",
            "/*\n import { a } from '@nexus/plugin-x';\n*/",
            "const h = total! / 2; // import { a } from '@nexus/plugin-x';",
            "const h = n++ / 2; // import { a } from '@nexus/plugin-x';",
            "import { a } from '@nexus/core';",
        ):
            with self.subTest(text=text):
                self.assertEqual(self.values(text + '\n'), [])

    def test_only_product_files_of_the_host_are_checked(self) -> None:
        line = "import { a } from '@nexus/plugin-x';\n"
        files = {
            f'{self.HOST}/{name}': line for name in ('a.test.ts', 'a.fixture.ts', 'fixtures.ts', 'eval/b.test.ts')
        }
        self.assertEqual(self.check_with(files), [])
        files = {f'{self.HOST}/{name}': line for name in ('a.ts', 'eval/b.ts', 'my-fixtures.ts')}
        self.assertEqual(len(self.check_with(files)), 3)

class RepositoryTest(unittest.TestCase):
    def test_real_tree_passes(self) -> None:
        out = io.StringIO()
        with redirect_stdout(out):
            code = main([])
        self.assertEqual(code, 0, out.getvalue())


if __name__ == '__main__':
    unittest.main()
