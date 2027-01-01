from __future__ import annotations

import io
import json
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

from check_ratchets import (
    BASELINE_DIR,
    LEGACY_BASELINE,
    SCRIPT,
    SERVE_ENTRY_OWNERS,
    SERVE_LIST,
    BaselineError,
    assemble,
    baseline_at,
    baseline_path,
    compare,
    directory,
    key_of,
    measure,
    parse_serve_list,
    scanned,
    read_baseline,
    serves_in_process,
    write_baseline,
)
from testsupport import commit, git, write


class MeasureTest(unittest.TestCase):
    def test_counts_dsh_lines_per_directory(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            files = write(root, {
                'apps/harness/src/a.ts': '// 照 dsh 的做法\nconst x = 1; // deepseek-harness\nconst dshell = 2;\n',
                'packages/nexus-core/src/b.ts': '/** DSH 也算 */\n',
                'scripts/c.sh': '# dsh\n',
                'root.ts': '// dsh\n',
            })
            self.assertEqual(measure(root, files)['dsh'], {
                '.': 1, 'apps/harness': 2, 'packages/nexus-core': 1, 'scripts': 1,
            })

    def test_skips_excluded_paths_and_markdown(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            files = write(root, {
                'references/x/a.ts': '// dsh\n',
                'vendor/y/a.ts': '// dsh\n',
                'apps/web/src/vendor/z/a.ts': '// dsh\n',
                'docs/a.ts': '// dsh\n',
                'apps/harness/src/fixtures/a.ts': '// dsh\n',
                'apps/harness/README.md': 'dsh\n',
                '.github/scripts/check_ratchets.py': '# dsh\n',
            })
            self.assertEqual(measure(root, files)['dsh'], {})

    def test_counts_files_importing_cordis_under_harness_once_each(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            files = write(root, {
                'harness/apps/harness/src/a.ts': (
                    "import type { Context } from '@nexus/cordis';\n"
                    "import Loader from '@nexus/cordis-plugin-loader';\n"
                ),
                'harness/apps/harness/src/b.ts': "export {\n  Context,\n} from '@nexus/cordis';\n",
                'harness/apps/harness/src/c.ts': "const m = await import('@nexus/cordis/src/x');\n",
                'harness/packages/nexus-core/src/d.ts': "declare module '@nexus/cordis' {}\n",
                'harness/packages/nexus-core/src/e.ts': "import '@nexus/cordis-plugin-include';\n",
                'harness/packages/nexus-core/src/f.mjs': "const c = require('@nexus/cordis');\n",
                'harness/apps/harness/src/g.test.ts': "import { Context } from '@nexus/cordis';\n",
                'harness/apps/harness/src/h.fixture.ts': "import { Context } from '@nexus/cordis';\n",
                'harness/apps/harness/src/i.ts': (
                    " * import { Context } from '@nexus/cordis';\n"
                    "// from '@nexus/cordis'\n"
                    "const name = '@nexus/cordis';\n"
                    "import x from '@nexus/cordisx';\n"
                ),
                'harness/vendor/loader/src/j.ts': "import { Context } from '@nexus/cordis';\n",
                '.github/scripts/k.mjs': "import { Context } from '@nexus/cordis';\n",
                'harness/apps/harness/src/l.sh': "echo from '@nexus/cordis'\n",
            })
            self.assertEqual(measure(root, files)['cordis'], {'apps/harness': 3, 'packages/nexus-core': 3})

    def test_counts_narrative_only_in_comments(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            files = write(root, {
                'apps/web/src/a.ts': (
                    '// 這張 PR 把它拿掉\n'
                    ' * 這張卡不改語意\n'
                    'const s = "這張 PR";\n'
                    '// 還原先前的派送器\n'
                    'f(); // 原先維持預設\n'
                ),
            })
            self.assertEqual(measure(root, files)['narrative'], {'apps/web': 3})

    def test_inline_slashes_in_string_count_as_comment(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            files = write(root, {'apps/web/src/a.ts': 'const u = "a // 這張卡";\n'})
            self.assertEqual(measure(root, files)['narrative'], {'apps/web': 1})

    def test_directory_key(self) -> None:
        self.assertEqual(directory('apps/harness/src/a.ts'), 'apps/harness')
        self.assertEqual(directory('packages/nexus-core/a.ts'), 'packages/nexus-core')
        self.assertEqual(directory('.github/workflows/ci.yml'), '.github')
        self.assertEqual(directory('vitest.config.ts'), '.')


class MovedLayoutTest(unittest.TestCase):
    EXCLUDED = ['vendor/y/a.ts', 'apps/web/src/vendor/z/a.ts', 'docs/a.ts', 'apps/harness/src/fixtures/a.ts', 'apps/harness/src/__snapshots__/a.ts']

    def test_excluded_paths_stay_excluded_in_the_new_layout(self) -> None:
        for path in self.EXCLUDED:
            self.assertFalse(scanned(path), path)
            self.assertFalse(scanned(canonical_new(path)), canonical_new(path))
        self.assertTrue(scanned('harness/apps/harness/src/a.ts'))
        self.assertTrue(scanned('web/src/a.ts'))

    def test_directory_key_is_the_old_one(self) -> None:
        self.assertEqual(directory('harness/apps/harness/src/a.ts'), 'apps/harness')
        self.assertEqual(directory('harness/packages/nexus-core/a.ts'), 'packages/nexus-core')
        self.assertEqual(directory('web/src/a.tsx'), 'apps/web')
        self.assertEqual(directory('harness/native/x/a.rs'), 'native')
        self.assertEqual(baseline_path(directory('web/src/a.tsx')), '.github/ratchets/apps__web.json')

    def test_an_extra_reference_in_the_new_layout_is_still_caught(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            files = write(root, {'web/src/a.ts': '// dsh\n// dsh\n'})
            errors = compare(measure(root, files), {'dsh': {'apps/web': 1}, 'narrative': {}}, None)
            self.assertEqual(len(errors), 1)
            self.assertIn('新增的要拿掉', errors[0])


def canonical_new(path: str) -> str:
    if path.startswith('apps/web/'):
        return 'web/' + path[len('apps/web/'):]
    head = path.split('/', 1)[0]
    return 'harness/' + path if head in ('apps', 'packages', 'native', 'vendor', 'scripts') else path


def entry(dsh: int, narrative: int = 0) -> str:
    return json.dumps({'dsh': dsh, 'narrative': narrative})


class RepoTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        git(self.root, 'init', '-q', '-b', 'main')

    def tearDown(self) -> None:
        self.tmp.cleanup()


class LaterRuleTest(RepoTest):
    def test_base_without_the_rule_is_not_compared(self) -> None:
        rev = commit(self.root, {baseline_path('apps/web'): entry(3), SCRIPT: "RULES = ('dsh', 'narrative')\n"})
        base = baseline_at(self.root, rev)
        self.assertNotIn('cordis', base)
        self.assertEqual(compare({'cordis': {'apps/web': 2}}, {'cordis': {'apps/web': 2}}, base), [])

    def test_base_with_the_rule_blocks_a_raise(self) -> None:
        rev = commit(self.root, {
            baseline_path('apps/web'): json.dumps({'dsh': 0, 'narrative': 0, 'cordis': 1}),
            SCRIPT: "RULES = ('dsh', 'narrative', 'cordis')\n",
        })
        base = baseline_at(self.root, rev)
        self.assertEqual(base['cordis'], {'apps/web': 1})
        errors = compare({'cordis': {'apps/web': 2}}, {'cordis': {'apps/web': 2}}, base)
        self.assertEqual(len(errors), 1)
        self.assertIn('調高到 2', errors[0])

    def test_base_with_the_rule_and_no_entries_counts_as_zero(self) -> None:
        rev = commit(self.root, {baseline_path('apps/web'): entry(3), SCRIPT: "RULES = ('cordis',)\n"})
        errors = compare({'cordis': {'apps/web': 1}}, {'cordis': {'apps/web': 1}}, baseline_at(self.root, rev))
        self.assertEqual(len(errors), 1)

    def test_zero_is_left_out_of_the_written_file(self) -> None:
        write_baseline(self.root, {'dsh': {'apps/web': 1}, 'narrative': {}, 'cordis': {}})
        self.assertEqual(
            json.loads((self.root / baseline_path('apps/web')).read_text(encoding='utf-8')),
            {'dsh': 1, 'narrative': 0},
        )


class BaselineFilesTest(unittest.TestCase):
    def test_path_and_key_round_trip(self) -> None:
        for key, path in {
            '.': '.github/ratchets/_root.json',
            '.github': '.github/ratchets/.github.json',
            'apps/web': '.github/ratchets/apps__web.json',
            'packages/nexus-core': '.github/ratchets/packages__nexus-core.json',
        }.items():
            self.assertEqual(baseline_path(key), path)
            self.assertEqual(key_of(path), key)

    def test_write_then_read_round_trips_and_skips_unchanged_files(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            counts = {'dsh': {'apps/web': 3, '.': 1}, 'narrative': {'apps/web': 2}}
            self.assertEqual(len(write_baseline(root, counts)), 2)
            self.assertEqual(read_baseline(root), counts)
            self.assertEqual(
                json.loads((root / baseline_path('.')).read_text(encoding='utf-8')),
                {'dsh': 1, 'narrative': 0},
            )
            self.assertEqual(write_baseline(root, counts), [])
            changed = write_baseline(root, {'dsh': {'apps/web': 2, '.': 1}, 'narrative': {'apps/web': 2}})
            self.assertEqual(changed, [baseline_path('apps/web')])

    def test_write_deletes_file_of_a_directory_that_reached_zero(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            write_baseline(root, {'dsh': {'apps/web': 1}, 'narrative': {}})
            write_baseline(root, {'dsh': {}, 'narrative': {}})
            self.assertFalse((root / baseline_path('apps/web')).exists())

    def test_two_files_for_the_same_directory_are_rejected(self) -> None:
        with self.assertRaises(BaselineError):
            assemble({f'{BASELINE_DIR}/apps__web.json': entry(1), f'{BASELINE_DIR}/z/apps__web.json': entry(2)})

    def test_broken_file_is_an_error(self) -> None:
        for text in ('{', '[]', '{"dsh": 1}', '{"dsh": -1, "narrative": 0}', '{"dsh": true, "narrative": 0}', '{"dsh": 0, "narrative": 0, "other": 1}'):
            with tempfile.TemporaryDirectory() as d:
                root = Path(d)
                write(root, {baseline_path('apps/web'): text})
                with self.assertRaises(BaselineError):
                    read_baseline(root)


class BaselineAtTest(RepoTest):
    def test_new_folder_missing_directory_counts_as_zero(self) -> None:
        rev = commit(self.root, {baseline_path('apps/web'): entry(3), SCRIPT: ''})
        self.assertEqual(baseline_at(self.root, rev), {'dsh': {'apps/web': 3}, 'narrative': {}})

    def test_a_baseline_equal_to_the_base_passes(self) -> None:
        rev = commit(self.root, {baseline_path('apps/web'): entry(3), SCRIPT: ''})
        same = {'dsh': {'apps/web': 3}, 'narrative': {}}
        self.assertEqual(compare(same, same, baseline_at(self.root, rev)), [])

    def test_script_with_every_baseline_at_zero_counts_as_zero(self) -> None:
        rev = commit(self.root, {SCRIPT: 'BASELINE_DIR = 1\n'})
        self.assertEqual(baseline_at(self.root, rev), {'dsh': {}, 'narrative': {}})

    def test_non_ascii_directory_names_are_read(self) -> None:
        rev = commit(self.root, {baseline_path('apps/測試'): entry(3), SCRIPT: ''})
        self.assertEqual(baseline_at(self.root, rev), {'dsh': {'apps/測試': 3}, 'narrative': {}})

    def test_double_underscore_inside_a_directory_name_is_kept(self) -> None:
        self.assertEqual(key_of(baseline_path('packages/a__b')), 'packages/a__b')
        rev = commit(self.root, {baseline_path('packages/a__b'): entry(3), SCRIPT: ''})
        self.assertEqual(baseline_at(self.root, rev), {'dsh': {'packages/a__b': 3}, 'narrative': {}})

    def test_symlinked_baseline_file_is_an_error(self) -> None:
        commit(self.root, {SCRIPT: ''})
        (self.root / BASELINE_DIR).mkdir(parents=True)
        (self.root / baseline_path('apps/web')).symlink_to(entry(999))
        git(self.root, 'add', '-A')
        git(self.root, 'commit', '-q', '-m', 'link')
        with self.assertRaises(BaselineError):
            baseline_at(self.root, 'HEAD')

    def test_symlinked_baseline_folder_is_an_error(self) -> None:
        commit(self.root, {'elsewhere/apps__web.json': entry(999), SCRIPT: ''})
        (self.root / BASELINE_DIR).symlink_to('../elsewhere')
        git(self.root, 'add', '-A')
        git(self.root, 'commit', '-q', '-m', 'link')
        with self.assertRaises(BaselineError):
            baseline_at(self.root, 'HEAD')

    def test_symlinked_baseline_in_the_working_tree_is_an_error(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            write(root, {'target.json': entry(999)})
            (root / BASELINE_DIR).mkdir(parents=True)
            (root / baseline_path('apps/web')).symlink_to('../../target.json')
            with self.assertRaises(BaselineError):
                read_baseline(root)
            (root / baseline_path('apps/web')).unlink()
            write(root, {LEGACY_BASELINE: entry(1)})
            with self.assertRaises(BaselineError):
                read_baseline(root)

    def test_symlinked_baseline_folder_in_the_working_tree_is_an_error(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            write(root, {'elsewhere/apps__web.json': entry(0)})
            (root / '.github').mkdir()
            (root / BASELINE_DIR).symlink_to('../elsewhere')
            with self.assertRaises(BaselineError):
                read_baseline(root)

    def test_broken_baseline_is_an_error(self) -> None:
        commit(self.root, {SCRIPT: ''})
        rev = commit(self.root, {baseline_path('apps/web'): '{'})
        with self.assertRaises(BaselineError):
            baseline_at(self.root, rev)

    def test_no_script_skips_and_says_why(self) -> None:
        rev = commit(self.root, {'README.md': 'x'})
        with redirect_stdout(io.StringIO()) as out:
            self.assertIsNone(baseline_at(self.root, rev))
        self.assertIn(SCRIPT, out.getvalue())

    def test_file_in_a_subdirectory_does_not_override_the_baseline(self) -> None:
        rev = commit(self.root, {
            baseline_path('apps/web'): entry(3),
            f'{BASELINE_DIR}/z/apps__web.json': entry(999),
            SCRIPT: '',
        })
        self.assertEqual(baseline_at(self.root, rev), {'dsh': {'apps/web': 3}, 'narrative': {}})

    def test_unknown_revision_is_an_error(self) -> None:
        commit(self.root, {'README.md': 'x'})
        with self.assertRaises(BaselineError):
            baseline_at(self.root, 'no-such-rev')


class MainEntryRepo(RepoTest):
    def setUp(self) -> None:
        super().setUp()
        scripts = Path(__file__).resolve().parent
        self.script = {
            f'.github/scripts/{name}': (scripts / name).read_text(encoding='utf-8')
            for name in ('check_ratchets.py', 'project_paths.py')
        }
        # 每個 case 預設沒有行程內起服務的測試；要的自己蓋掉。
        self.script[SERVE_LIST] = '{}'

    def run_main(self, *args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, '.github/scripts/check_ratchets.py', *args],
            cwd=self.root, capture_output=True, text=True,
        )

    def land(self, files: dict[str, str | None]) -> str:
        return commit(self.root, {**self.script, **files})


class MainEntryTest(MainEntryRepo):
    def test_equal_to_the_baseline_passes(self) -> None:
        self.land({'apps/web/a.ts': '// dsh\n', baseline_path('apps/web'): entry(1)})
        result = self.run_main()
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn('只降不升的計數通過', result.stdout)

    def test_more_than_the_baseline_fails(self) -> None:
        self.land({'apps/web/a.ts': '// dsh\n// dsh\n', baseline_path('apps/web'): entry(1)})
        result = self.run_main()
        self.assertEqual(result.returncode, 1)
        self.assertIn('::error::', result.stdout)
        self.assertIn('新增的要拿掉', result.stdout)

    def test_a_directory_without_a_baseline_file_counts_from_zero(self) -> None:
        self.land({'apps/web/a.ts': '// dsh\n', baseline_path('apps/harness'): entry(0)})
        result = self.run_main()
        self.assertEqual(result.returncode, 1)
        self.assertIn('apps/web 有 1 處，基準是 0', result.stdout)

    def test_more_narrative_than_the_baseline_fails(self) -> None:
        self.land({'apps/web/a.ts': '// 這張卡\n// 這張卡\n', baseline_path('apps/web'): entry(0, 1)})
        result = self.run_main()
        self.assertEqual(result.returncode, 1)
        self.assertIn('註解裡的變更敘事用語：apps/web 有 2 處，基準是 1', result.stdout)

    def test_lower_than_the_baseline_asks_to_lower_it(self) -> None:
        self.land({'apps/web/a.ts': '// dsh\n', baseline_path('apps/web'): entry(2)})
        result = self.run_main()
        self.assertEqual(result.returncode, 1)
        self.assertIn('調成 1', result.stdout)

    def test_broken_baseline_file_fails(self) -> None:
        for text in ('{', '[]', '{"dsh": 1}'):
            self.land({baseline_path('apps/web'): text})
            result = self.run_main()
            self.assertEqual(result.returncode, 1, text)
            self.assertIn('::error::', result.stdout)

    def test_raising_a_baseline_against_base_fails(self) -> None:
        base = self.land({'apps/web/a.ts': '// dsh\n', baseline_path('apps/web'): entry(1)})
        self.land({'apps/web/b.ts': '// dsh\n', baseline_path('apps/web'): entry(2)})
        self.assertEqual(self.run_main().returncode, 0)
        result = self.run_main('--base', base)
        self.assertEqual(result.returncode, 1)
        self.assertIn('基準只能降', result.stdout)

    def test_a_new_directory_baseline_against_base_fails(self) -> None:
        base = self.land({'apps/web/a.ts': '// dsh\n', baseline_path('apps/web'): entry(1)})
        self.land({'apps/harness/a.ts': '// dsh\n', baseline_path('apps/harness'): entry(1), baseline_path('apps/web'): entry(1)})
        result = self.run_main('--base', base)
        self.assertEqual(result.returncode, 1)
        self.assertIn('apps/harness 的基準從 0 調高到 1', result.stdout)

    def test_lowering_against_base_passes(self) -> None:
        base = self.land({'apps/web/a.ts': '// dsh\n// dsh\n', baseline_path('apps/web'): entry(2)})
        self.land({'apps/web/a.ts': '// dsh\n', baseline_path('apps/web'): entry(1)})
        result = self.run_main('--base', base)
        self.assertEqual(result.returncode, 0, result.stdout)

    def test_unknown_base_fails_instead_of_skipping(self) -> None:
        self.land({baseline_path('apps/web'): entry(0)})
        result = self.run_main('--base', 'no-such-rev')
        self.assertEqual(result.returncode, 1)
        self.assertIn('讀不到 no-such-rev', result.stdout)

    def test_empty_base_fails_instead_of_skipping(self) -> None:
        self.land({'apps/web/a.ts': '// dsh\n', baseline_path('apps/web'): entry(1)})
        for empty in ('', '  '):
            result = self.run_main('--base', empty)
            self.assertEqual(result.returncode, 1, repr(empty))
            self.assertIn('--base 是空字串', result.stdout)

    def test_broken_baseline_at_base_fails(self) -> None:
        base = self.land({baseline_path('apps/web'): '{'})
        self.land({baseline_path('apps/web'): entry(0)})
        result = self.run_main('--base', base)
        self.assertEqual(result.returncode, 1)
        self.assertIn('::error::', result.stdout)
        self.assertNotIn('Traceback', result.stderr)

    def test_symlinked_baseline_folder_in_the_working_tree_fails(self) -> None:
        self.land({'elsewhere/apps__web.json': entry(0)})
        git(self.root, 'rm', '-rq', '--ignore-unmatch', '.github/ratchets')
        (self.root / BASELINE_DIR).symlink_to('../elsewhere')
        git(self.root, 'add', '-A')
        git(self.root, 'commit', '-q', '-m', 'link')
        result = self.run_main()
        self.assertEqual(result.returncode, 1)
        self.assertIn('是連結', result.stdout)
        self.assertNotIn('Traceback', result.stderr)

    def test_missing_baseline_object_at_base_fails(self) -> None:
        base = self.land({baseline_path('apps/web'): entry(0)})
        blob = git(self.root, 'rev-parse', f'{base}:{baseline_path("apps/web")}')
        (self.root / '.git' / 'objects' / blob[:2] / blob[2:]).unlink()
        self.assertEqual(
            subprocess.run(['git', 'cat-file', '-e', blob], cwd=self.root).returncode, 1,
        )
        result = self.run_main('--base', base)
        self.assertEqual(result.returncode, 1)

    def test_everything_at_zero_at_base_is_not_an_error(self) -> None:
        base = self.land({'apps/web/a.ts': '// 無\n'})
        result = self.run_main('--base', base)
        self.assertEqual(result.returncode, 0, result.stdout)

    def test_legacy_file_in_the_tree_fails(self) -> None:
        self.land({LEGACY_BASELINE: entry(1), baseline_path('apps/web'): entry(0)})
        result = self.run_main()
        self.assertEqual(result.returncode, 1)
        self.assertIn(LEGACY_BASELINE, result.stdout)


SRC = 'harness/apps/harness/src'
OLD = f'{SRC}/old.test.ts'
NEW = f'{SRC}/new.test.ts'
CALLS = "import { runServe } from './serve-run.js';\nawait runServe({});\n"


def serve_list(*paths: str, **extra: object) -> str:
    return json.dumps({**{path: '理由' for path in paths}, **extra}, ensure_ascii=False)


class ServeInProcessListTest(MainEntryRepo):
    """行程內起服務的測試清單：經 CI 跑的那個入口判。"""

    def assert_red(self, expected: str, *args: str) -> None:
        result = self.run_main(*args)
        self.assertEqual(result.returncode, 1, result.stdout)
        self.assertIn(expected, result.stdout)
        self.assertNotIn('Traceback', result.stderr)

    def assert_green(self, *args: str) -> None:
        result = self.run_main(*args)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def base(self) -> str:
        rev = self.land({OLD: CALLS, SERVE_LIST: serve_list(OLD)})
        self.assert_green('--base', rev)
        return rev

    def test_a_new_file_calling_run_serve_is_red(self) -> None:
        self.base()
        self.land({NEW: CALLS, SERVE_LIST: serve_list(OLD)})
        self.assert_red(f'{NEW} 用了行程內起服務的入口')

    def test_a_new_file_through_scripted_serve_is_red(self) -> None:
        self.base()
        self.land({
            NEW: "import { startScriptedServe } from './scripted-serve.js';\nawait startScriptedServe([]);\n",
            SERVE_LIST: serve_list(OLD),
        })
        self.assert_red(f'{NEW} 用了行程內起服務的入口')

    def test_removing_one_and_adding_one_is_red(self) -> None:
        rev = self.base()
        self.land({OLD: None, NEW: CALLS, SERVE_LIST: serve_list(NEW)})
        self.assert_green()
        self.assert_red(f'多了 {NEW}', '--base', rev)

    def test_a_blank_reason_is_red(self) -> None:
        self.land({OLD: CALLS})
        for blank in ('', '  ', None, {'from': NEW}, {'reason': ' '}):
            self.land({SERVE_LIST: json.dumps({OLD: blank})})
            self.assert_red(f'{OLD} 沒寫理由')

    def test_a_listed_file_that_stopped_using_it_is_red(self) -> None:
        self.land({OLD: '// 註解提到 runServe 不算\n', SERVE_LIST: serve_list(OLD)})
        self.assert_red(f'{OLD} 沒有用到行程內的入口')

    def test_shrinking_is_green(self) -> None:
        rev = self.base()
        self.land({OLD: None})
        self.assert_green('--base', rev)

    def test_a_rename_says_where_it_came_from(self) -> None:
        rev = self.base()
        renamed = {NEW: {'reason': '理由', 'from': OLD}}
        self.land({OLD: None, NEW: CALLS, SERVE_LIST: serve_list(**renamed)})
        self.assert_green('--base', rev)

    def test_from_must_name_one_that_is_gone_and_only_once(self) -> None:
        rev = self.base()
        entry_from = {'reason': '理由', 'from': OLD}
        # 原來的還在清單上。
        self.land({NEW: CALLS, SERVE_LIST: serve_list(OLD, **{NEW: entry_from})})
        self.assert_red(f'from 的 {OLD}', '--base', rev)
        # 一筆換兩筆。
        other = f'{SRC}/other.test.ts'
        self.land({OLD: None, other: CALLS, SERVE_LIST: serve_list(**{NEW: entry_from, other: entry_from})})
        self.assert_red(f'from 的 {OLD}', '--base', rev)
        # base 清單上沒有的。
        unknown = {'reason': '理由', 'from': f'{SRC}/nobody.test.ts'}
        self.land({other: None, SERVE_LIST: serve_list(**{NEW: unknown})})
        self.assert_red('nobody.test.ts 要在 base 的清單上', '--base', rev)

    def test_an_old_from_is_ignored_once_it_is_on_the_base(self) -> None:
        listed = serve_list(**{NEW: {'reason': '理由', 'from': OLD}})
        rev = self.land({NEW: CALLS, SERVE_LIST: listed})
        self.assert_green('--base', rev)

    def test_a_new_fixture_wrapping_the_entry_is_red(self) -> None:
        for name in ('start-mine.fixture.ts', 'start-mine.ts'):
            self.land({f'{SRC}/{name}': CALLS})
            self.assert_red(f'{name} 用了行程內起服務的入口')
            self.land({f'{SRC}/{name}': None})

    def test_owners_and_other_packages_are_not_users(self) -> None:
        self.assertIn('apps/harness/src/scripted-serve.ts', SERVE_ENTRY_OWNERS)
        self.land({f'{SRC}/scripted-serve.ts': CALLS, 'harness/packages/nexus-core/src/a.test.ts': CALLS, f'{SRC}/a.md': CALLS})
        self.assert_green()

    def test_a_missing_or_broken_list_is_red(self) -> None:
        self.land({SERVE_LIST: '{'})
        self.assert_red('不是合法的 JSON')
        self.land({SERVE_LIST: '[]'})
        self.assert_red('檔名對理由的物件')
        self.land({SERVE_LIST: f'{{"{OLD}": "a", "{OLD}": "b"}}'})
        self.assert_red('有重複的檔名')
        self.land({SERVE_LIST: json.dumps({OLD: {'reason': 'a', 'form': NEW}})})
        self.assert_red('只收 reason 與 from')
        self.land({SERVE_LIST: json.dumps({OLD: {'reason': 'a', 'from': 1}})})
        self.assert_red('只收 reason 與 from')
        (self.root / SERVE_LIST).unlink()
        self.assert_red(f'{SERVE_LIST} 不在')
        (self.root / SERVE_LIST).symlink_to('elsewhere.json')
        (self.root / '.github' / 'elsewhere.json').write_text('{}', encoding='utf-8')
        self.assert_red(f'{SERVE_LIST} 不在或不是一般檔')

    def test_a_linked_list_on_the_base_is_red(self) -> None:
        self.land({OLD: CALLS, SERVE_LIST: serve_list(OLD)})
        (self.root / SERVE_LIST).unlink()
        (self.root / SERVE_LIST).symlink_to('elsewhere.json')
        git(self.root, 'add', '-A')
        git(self.root, 'commit', '-q', '-m', 'link')
        linked = git(self.root, 'rev-parse', 'HEAD')
        (self.root / SERVE_LIST).unlink()
        self.land({})
        self.land({SERVE_LIST: serve_list(OLD)})
        self.assert_red('不是一般檔', '--base', linked)

    def test_unreadable_files_are_not_users(self) -> None:
        self.land({OLD: CALLS})
        (self.root / OLD).unlink()
        self.assert_green()
        (self.root / OLD).write_bytes(b'runServe \xff')
        self.assert_green()

    def test_a_base_without_the_list_is_not_compared(self) -> None:
        rev = self.land({OLD: CALLS, SERVE_LIST: serve_list(OLD)})
        git(self.root, 'rm', '-q', SERVE_LIST)
        git(self.root, 'commit', '-q', '-m', 'no list')
        without = git(self.root, 'rev-parse', 'HEAD')
        git(self.root, 'checkout', '-q', rev)
        self.assert_green('--base', without)


class ServesInProcessTest(unittest.TestCase):
    def test_every_way_in_counts(self) -> None:
        for text in (
            'await runServe({});',
            'const start = runServe;',
            'await startServeUnderTest({});',
            'await startScriptedServe([]);',
            'await runServePhases([]);',
            'await runServeDriver(d, s);',
            'await startReplayServe(scenario);',
            'await refreshScenario(scenario);',
            "import { usePerThread } from './per-thread.fixture.js';\nawait start([], '', f, [], { single: true });",
            "import { usePerThread } from './per-thread.fixture.js';\nawait start([], '', f, [], { single });",
            "import { usePerThread } from './per-thread.fixture.js';\nawait start([], '', f, [], { single: !composition });",
            "import { usePerThread } from './per-thread.fixture.js';\nawait start([], '', f, [], { 'single': true });",
            'await startBenchServe({});',
            'await startEmbedServe({});',
            'await startEmbedServeFrom({});',
            'await startMeasuredServe({});',
            'await startMeasuredServeFrom({});',
            'await runEmbedEval({});',
            'await startServeComposition({});',
            'await serveMain();',
            'spawnServe([EMBED_SERVE_ENTRY], {});',
            'spawnServe([MEASURED_SERVE_ENTRY], {});',
            "spawnServe(serveEntryArgv('single'), {});",
            "const entry = new URL('./serve-in-process.ts', import.meta.url);",
            "fork('./checkpoint-depth-cold.fixture.ts');",
            "spawnServe(['./serve-composition.fixture.ts']);",
            "const url = 'http://x'; await runServe({});",
            '`${await runServe({})}`;',
        ):
            self.assertTrue(serves_in_process(text), text)

    def test_mentions_do_not_count(self) -> None:
        for text in (
            '// await runServe({});',
            '/**\n * {@link startScriptedServe}、`serve-in-process.ts`\n */',
            "it('真的 runServe 在別的檔', () => {});",
            'import type { RunServeOptions } from "./serve-run.js";',
            'await startShippedServe({});',
            'it("真的 runServe 在別的檔", () => {});',
            'it("a \\" runServe", () => {});',
            "it('a \\' runServe', () => {});",
            'await runServeLater(); await myrunServe();',
            'options({ single: true });',
            "// { single: true }\nimport { childrenRunning } from './per-thread.fixture.js';",
            'await driveServes(start, drivers, script);',
        ):
            self.assertFalse(serves_in_process(text), text)

    def test_the_origin_is_kept_per_file(self) -> None:
        self.assertEqual(
            parse_serve_list(serve_list(OLD, **{NEW: {'reason': '理由', 'from': OLD}}), 'x'), {OLD: None, NEW: OLD},
        )


class ParallelMergeTest(RepoTest):
    def patch_id(self, base: str, head: str) -> str:
        diff = subprocess.run(
            ['git', 'diff', f'{base}..{head}'], cwd=self.root, capture_output=True, text=True, check=True,
        ).stdout
        return subprocess.run(
            ['git', 'patch-id', '--stable'], cwd=self.root, input=diff, capture_output=True, text=True, check=True,
        ).stdout.split()[0]

    def test_two_branches_lowering_different_directories_merge_cleanly_with_same_patch_id(self) -> None:
        base = commit(self.root, {baseline_path(k): entry(5) for k in ('apps/web', 'apps/harness', '.github')})
        git(self.root, 'checkout', '-q', '-b', 'a')
        head_a = commit(self.root, {baseline_path('apps/web'): entry(4)})
        git(self.root, 'checkout', '-q', 'main')
        git(self.root, 'checkout', '-q', '-b', 'b')
        head_b = commit(self.root, {baseline_path('apps/harness'): entry(4)})
        git(self.root, 'checkout', '-q', 'main')
        git(self.root, 'merge', '-q', '--ff-only', 'b')
        before = self.patch_id(base, head_a)
        git(self.root, 'checkout', '-q', 'a')
        git(self.root, 'merge', '-q', '--no-edit', 'main')
        self.assertEqual(self.patch_id(head_b, 'HEAD'), before)


if __name__ == '__main__':
    unittest.main()
