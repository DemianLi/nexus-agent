from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

import plan_ci
from project_paths import actual, canonical, unknown_source

NAMES = {
    'packages/nexus-core': '@nexus/core',
    'packages/nexus-wire': '@nexus/wire',
    'apps/harness': '@nexus/harness',
    'apps/web': '@nexus/web',
}
DIRS_MOVED = {
    'packages/nexus-core': 'harness/packages/nexus-core',
    'packages/nexus-wire': 'harness/packages/nexus-wire',
    'apps/harness': 'harness/apps/harness',
    'apps/web': 'web',
}

PAIRS = [
    ('packages/nexus-core/src/a.ts', 'harness/packages/nexus-core/src/a.ts'),
    ('apps/harness/src/sandbox-protocol.ts', 'harness/apps/harness/src/sandbox-protocol.ts'),
    ('apps/harness/src/snapshot/scenarios/a.json', 'harness/apps/harness/src/snapshot/scenarios/a.json'),
    ('apps/web/src/App.tsx', 'web/src/App.tsx'),
    ('apps/web/src/styles/theme.css', 'web/src/styles/theme.css'),
    ('apps/web/index.html', 'web/index.html'),
    ('native/sandbox-spawner/src/main.rs', 'harness/native/sandbox-spawner/src/main.rs'),
    ('vendor/cordis/src/a.ts', 'harness/vendor/cordis/src/a.ts'),
    ('scripts/release/pack.ts', 'harness/scripts/release/pack.ts'),
]


class CanonicalTest(unittest.TestCase):
    def test_new_paths_map_back_to_the_old_ones(self) -> None:
        for old, new in PAIRS:
            self.assertEqual(canonical(new), old)
            self.assertEqual(canonical(old), old)

    def test_actual_prefers_what_is_on_disk(self) -> None:
        for old, new in PAIRS:
            self.assertEqual(actual(old, lambda p, hit=new: p == hit), new)
            self.assertEqual(actual(old, lambda p, hit=old: p == hit), old)
            self.assertEqual(actual(old, lambda p: False), old)

    def test_unrecognized_source_paths(self) -> None:
        self.assertTrue(unknown_source('nexus/harness/src/a.ts'))
        self.assertTrue(unknown_source('harness/other/src/a.ts'))
        self.assertTrue(unknown_source('somewhere/a.rs'))
        self.assertFalse(unknown_source('eslint.config.js'))
        self.assertFalse(unknown_source('.github/scripts/a.py'))
        self.assertFalse(unknown_source('harness/packages/nexus-core/src/a.ts'))
        self.assertFalse(unknown_source('web/src/a.tsx'))
        self.assertFalse(unknown_source('docs/a.md'))


class PlanShapesTest(unittest.TestCase):
    def plan(self, changed: list[str], event: str = 'pull_request', base: str = 'develop') -> dict[str, str]:
        return plan_ci.plan(changed, event, base)

    def test_old_and_new_paths_give_the_same_plan(self) -> None:
        for old, new in PAIRS:
            for event, base in (('pull_request', 'develop'), ('pull_request', 'main'), ('push', '')):
                self.assertEqual(self.plan([old], event, base), self.plan([new], event, base), (old, new, event))

    def test_new_shape_still_triggers_each_scan_and_rust_rule(self) -> None:
        self.assertEqual(self.plan(['harness/native/sandbox-spawner/src/main.rs'])['rust'], 'true')
        self.assertEqual(self.plan(['harness/packages/nexus-host-bridge/src/a.ts'])['rust'], 'true')
        self.assertEqual(self.plan(['harness/apps/harness/src/tool-process.ts'])['rust'], 'true')
        self.assertEqual(self.plan(['web/src/a.css'], 'pull_request', 'main')['ts'], 'true')
        self.assertEqual(self.plan(['harness/vendor/cordis/README.md'], 'pull_request', 'main')['ts'], 'true')
        self.assertEqual(self.plan(['docs/a.md'], 'pull_request', 'main')['ts'], 'false')

    def test_unrecognized_source_path_runs_everything(self) -> None:
        for path in ('nexus/harness/src/a.ts', 'harness/elsewhere/a.ts', 'brand-new-dir/a.rs'):
            self.assertEqual(self.plan([path]), {'mode': 'full', 'ts': 'true', 'rust': 'true', 'pack': 'true'}, path)

    def test_known_source_path_in_a_feature_pr_stays_light(self) -> None:
        for path in ('harness/packages/nexus-core/src/a.ts', 'packages/nexus-core/src/a.ts', 'web/src/a.tsx'):
            self.assertEqual(self.plan([path])['mode'], 'light', path)


class LightShapesTest(unittest.TestCase):
    def scope(self, changed: list[str], present: set[str], dirs: dict[str, str] | None) -> dict:
        return plan_ci.light(changed, NAMES, lambda p: p in present, None, dirs)

    def canonical_scope(self, scope: dict) -> dict:
        def fix_dirs(rows: dict[str, list[str]]) -> dict[str, list[str]]:
            return {canonical(d): files for d, files in rows.items()}

        return {
            'typecheck': scope['typecheck'],
            'format': sorted(canonical(p) for p in scope['format']),
            'lint': fix_dirs(scope['lint']),
            'tests': fix_dirs(scope['tests']),
        }

    def test_same_change_gives_an_equivalent_scope(self) -> None:
        old_changed = [
            'packages/nexus-core/src/a.ts',
            'apps/web/src/App.tsx',
            'apps/harness/src/llm-replay.ts',
            'packages/nexus-wire/src/frame.ts',
            'docs/a.md',
        ]
        old_present = set(old_changed) | {
            'packages/nexus-core/src/a.test.ts',
            'apps/web/src/App.test.tsx',
            plan_ci.SNAPSHOT_TEST,
            *plan_ci.WEB_STRUCTURE_GUARDS,
        }
        new_changed = [canonical_to_new(p) for p in old_changed]
        new_present = {canonical_to_new(p) for p in old_present}
        before = self.scope(old_changed, old_present, None)
        after = self.scope(new_changed, new_present, DIRS_MOVED)
        self.assertEqual(self.canonical_scope(before), self.canonical_scope(after))
        self.assertIn('harness/packages/nexus-core', after['lint'])
        self.assertIn('web', after['tests'])
        self.assertTrue(before['tests'] and before['lint'])

    def test_both_spellings_of_one_file_are_scanned_once_on_either_tree(self) -> None:
        pairs = [
            ('apps/harness/src/e.ts', 'harness/apps/harness/src/e.ts', 'apps/harness', 'harness/apps/harness'),
            ('apps/web/src/main.tsx', 'web/src/main.tsx', 'apps/web', 'web'),
        ]
        for old, new, old_dir, new_dir in pairs:
            for order in ((old, new), (new, old)):
                for on_disk, directory, dirs in ((old, old_dir, None), (new, new_dir, DIRS_MOVED)):
                    scope = self.scope(list(order), {on_disk}, dirs)
                    self.assertEqual(scope['format'], [on_disk], (order, on_disk))
                    rest = on_disk[len(directory) + 1:]
                    self.assertEqual(scope['lint'], {directory: [rest]}, (order, on_disk))

    def test_typecheck_all_filters_match_both_shapes(self) -> None:
        with tempfile.TemporaryDirectory() as out:
            plan_ci.write_light({'typecheck': 'all', 'format': [], 'lint': {}, 'tests': {}}, Path(out))
            args = (Path(out) / 'typecheck.txt').read_text(encoding='utf-8').split()
        self.assertEqual(args, ['--filter=./**/packages/*', '--filter=./**/apps/*', '--filter=./web'])


PACK_PATHS = [
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    '.npmrc',
    '.pnpmfile.cjs',
    'tsconfig.base.json',
    'tsdown.config.ts',
    'harness/packages/nexus-plugin-echo/package.json',
    'harness/apps/harness/package.json',
    'web/package.json',
    'harness/vendor/loader/package.json',
    'harness/scripts/release/verify-packed-install.ts',
    'harness/scripts/workspace-packages.ts',
    'harness/scripts/gen-third-party-notices.ts',
    'docs/ownership/direct-deps.json',
    'LICENSE',
    'THIRD_PARTY_NOTICES.md',
    'licenses/GPL-3.0.txt',
    'harness/apps/harness/cordis.yml',
    'harness/apps/harness/cordis.serve.yml',
    'harness/apps/harness/src/process-launcher.ts',
    'harness/apps/harness/src/server-log-line.ts',
    'harness/apps/harness/src/sandbox-protocol.ts',
    'harness/packages/nexus-core/src/session-filename.ts',
    'harness/native/sandbox-spawner/Cargo.lock',
    'harness/native/sandbox-spawner/rust-toolchain.toml',
    'harness/native/sandbox-spawner/bundle.sh',
    'harness/native/sandbox-spawner/licenses/musl-1.2.5/COPYRIGHT',
    'web/index.html',
    'web/vite.config.ts',
    'web/vite.embed.config.ts',
    'web/font-licenses.ts',
    'web/embed-shadow-css.ts',
    'web/resolve-alias.ts',
    'web/scripts/check-built-css.mjs',
]


def feature(changed: list[str]) -> dict[str, str]:
    return plan_ci.plan(changed, 'pull_request', 'develop')


class PackTest(unittest.TestCase):
    def test_packing_inputs_run_packed_install_with_the_spawner(self) -> None:
        for path in PACK_PATHS:
            with self.subTest(path=path):
                self.assertEqual(feature([path]), {'mode': 'light', 'ts': 'false', 'rust': 'true', 'pack': 'true'})

    def test_other_changes_do_not_pack(self) -> None:
        for path in (
            'README.md',
            'docs/operations.md',
            'docs/ownership/README.md',
            'harness/apps/harness/src/eval/runner.ts',
            'harness/apps/harness/src/process-launcher.test.ts',
            'harness/packages/nexus-core/src/session-filename.test.ts',
            'harness/packages/nexus-core/src/index.ts',
            'web/src/App.tsx',
            'web/vitest.config.ts',
        ):
            with self.subTest(path=path):
                self.assertEqual(feature([path])['pack'], 'false')

    def test_full_runs_pack_whenever_they_scan(self) -> None:
        self.assertEqual(plan_ci.plan(['harness/apps/harness/src/a.ts'], 'pull_request', 'main')['pack'], 'true')
        self.assertEqual(plan_ci.plan(['docs/a.md'], 'pull_request', 'main')['pack'], 'false')
        self.assertEqual(plan_ci.plan(['README.md'], 'push', '', force_full=True)['pack'], 'true')


A = 'apps/harness/src/'
SANDBOX = 'packages/nexus-plugin-sandbox-policy/src/'
PROMPT = 'packages/nexus-plugin-system-prompt/src/'


def guards(*names: str) -> set[str]:
    return {n if n.startswith('packages/') else f'{A}{n}.test.ts' for n in names}


PACKAGE_MANIFEST_READERS = guards(
    'composition-inventory', 'invariant-companions', 'lib-manifests', 'migrated-plugin-gate',
    'package-invariants', 'release-scripts', 'third-party-notices', 'typecheck-projects',
)
VENDOR_MANIFEST_READERS = guards(
    'composition-inventory', 'lib-manifests', 'release-scripts', 'third-party-notices', 'typecheck-projects',
)
SCRIPT_SCANNERS = guards('session-files-single-owner', 'turn-event-literals')
ESLINT_READERS = guards('migrated-plugin-gate', f'{SANDBOX}eslint-exclusion.test.ts')
PACKAGE_TS_WALKERS = guards(
    'interception-index', 'known-event-types', 'no-bare-dispatcher', 'persistence-changes', 'persistence-schema',
    'session-files-single-owner', 'session-resume-doors', 'state-readers', 'tool-error-prefix', 'turn-event-literals',
)
TEST_FILE_SCANNERS = guards('migrated-plugin-gate', 'no-bare-dispatcher', 'no-group-signal')

GUARD_INPUT_CASES: dict[str, set[str]] = {
    'harness/native/sandbox-spawner/host/src/composition/kernel_host.rs': guards('composition-inventory'),
    'harness/apps/harness/cordis.yml': guards(
        'composition-inventory', 'eval/assembly', 'history-source-log-default', 'release-scripts', 'tool-catalog',
    ),
    'harness/apps/harness/cordis.serve.yml': guards('eval/assembly', 'history-source-log-default', 'release-scripts'),
    'harness/packages/nexus-plugin-echo/package.json': PACKAGE_MANIFEST_READERS,
    'harness/packages/nexus-host-bridge/package.json': PACKAGE_MANIFEST_READERS
    | guards('packages/nexus-host-bridge/src/pair-client.test.ts'),
    'harness/vendor/loader/package.json': VENDOR_MANIFEST_READERS,
    'harness/apps/harness/package.json': VENDOR_MANIFEST_READERS,
    'harness/apps/harness/tsconfig.json': guards('composition-inventory'),
    'tsconfig.base.json': guards('composition-inventory'),
    'web/package.json': guards('release-scripts', 'third-party-notices', 'typecheck-projects'),
    'package.json': guards('release-scripts', 'third-party-notices'),
    'pnpm-workspace.yaml': guards('release-scripts', 'third-party-notices'),
    'pnpm-lock.yaml': guards('third-party-notices'),
    'LICENSE': guards('release-scripts'),
    'THIRD_PARTY_NOTICES.md': guards('third-party-notices'),
    'licenses/cordis-MIT.txt': guards('release-scripts', 'third-party-notices'),
    'harness/vendor/README.md': guards('third-party-notices'),
    'harness/native/sandbox-spawner/Cargo.lock': guards('release-scripts', 'third-party-notices'),
    'harness/native/sandbox-spawner/rust-toolchain.toml': guards('third-party-notices'),
    'harness/native/sandbox-spawner/licenses/musl-1.2.5/COPYRIGHT': guards('release-scripts', 'third-party-notices'),
    'docs/operations.md': guards('release-scripts'),
    'docs/tool-catalog.md': guards('tool-catalog'),
    'docs/persistence-schema.json': guards('persistence-changes', 'persistence-schema'),
    'docs/persistence-changes/2026-10-23-initial.md': guards('persistence-changes'),
    'harness/apps/harness/src/fixtures/session-format/v2/expected.json': guards('history-source-log-default'),
    'eslint.config.js': ESLINT_READERS,
    'harness/packages/nexus-plugin-echo/eslint.config.js': ESLINT_READERS | SCRIPT_SCANNERS,
    'harness/packages/nexus-plugin-echo/vitest.config.ts': PACKAGE_TS_WALKERS,
    'harness/scripts/session-format-fixtures/generate.ts': SCRIPT_SCANNERS,
    'harness/scripts/verify-lib-manifests.ts': SCRIPT_SCANNERS | guards('lib-manifests'),
    'harness/scripts/gen-typecheck-projects.ts': SCRIPT_SCANNERS | guards('typecheck-projects'),
    'harness/scripts/gen-third-party-notices.ts': SCRIPT_SCANNERS | guards('third-party-notices'),
    'harness/scripts/release/bump.ts': SCRIPT_SCANNERS | guards('release-scripts'),
    'harness/scripts/release/spawner.ts': SCRIPT_SCANNERS | guards('release-scripts', 'third-party-notices'),
    'harness/scripts/workspace-packages.ts': SCRIPT_SCANNERS
    | guards('lib-manifests', 'release-scripts', 'third-party-notices', 'typecheck-projects'),
    'harness/apps/harness/native-loop.runner.ts': guards('turn-event-literals'),
    'web/index.html': guards('third-party-notices'),
    'web/vite.config.ts': guards('third-party-notices'),
    'web/src/styles/zz-new.css': guards('third-party-notices'),
    'web/src/vendor/solid-glass/manifest.json': guards('third-party-notices'),
    'harness/packages/nexus-core/src/zz-new.test.ts': TEST_FILE_SCANNERS,
    f'harness/{SANDBOX}zz-new.test.ts': TEST_FILE_SCANNERS | guards(f'{SANDBOX}boundary.test.ts'),
    f'harness/{PROMPT}zz-new.test.ts': TEST_FILE_SCANNERS | guards(f'{PROMPT}boundary.test.ts'),
}


class ScanGuardTest(unittest.TestCase):
    names = plan_ci.project_names()
    dirs = plan_ci.project_dirs()

    def selected(self, changed: list[str]) -> set[str]:
        scope = plan_ci.light(changed, self.names, lambda p: (plan_ci.ROOT / p).is_file(), None, self.dirs)
        return {canonical(f'{d}/{f}') for d, files in scope['tests'].items() for f in files}

    def test_list_names_existing_tests(self) -> None:
        for guard in plan_ci.HARNESS_SCAN_GUARDS:
            with self.subTest(guard=guard):
                self.assertTrue((plan_ci.ROOT / actual(guard, lambda p: (plan_ci.ROOT / p).is_file())).is_file())
        for name in ('composition-inventory', 'session-files-single-owner', 'migrated-plugin-gate'):
            self.assertIn(f'apps/harness/src/{name}.test.ts', plan_ci.HARNESS_SCAN_GUARDS)

    def test_harness_sources_run_every_guard(self) -> None:
        for path in (
            'harness/apps/harness/src/eval/runner.ts',
            'harness/apps/harness/src/composition-inventory.testkit.ts',
            'harness/packages/nexus-core/src/injection-sources.ts',
            'harness/packages/nexus-core/src/deleted-in-this-pr.ts',
        ):
            with self.subTest(path=path):
                found = self.selected([path])
                self.assertLessEqual(set(plan_ci.HARNESS_SCAN_GUARDS), found)
                self.assertIn('apps/harness/src/composition-inventory.test.ts', found)
                self.assertIn('apps/harness/src/migrated-plugin-gate.test.ts', found)
                self.assertIn('apps/harness/src/session-files-single-owner.test.ts', found)

    def test_other_changes_do_not_run_them(self) -> None:
        for path in (
            'docs/a.md',
            'README.md',
            'harness/apps/harness/src/a.test.ts',
            'harness/apps/harness/src/a.d.ts',
            'harness/apps/harness/package.json',
            'web/src/App.tsx',
        ):
            with self.subTest(path=path):
                self.assertNotIn('apps/harness/src/session-files-single-owner.test.ts', self.selected([path]))

    def test_non_source_inputs_run_the_guards_that_read_them(self) -> None:
        for path, expected in GUARD_INPUT_CASES.items():
            with self.subTest(path=path):
                self.assertEqual(self.selected([path]), expected)

    def test_inputs_are_listed_only_for_listed_guards(self) -> None:
        self.assertLessEqual(set(plan_ci.HARNESS_SCAN_INPUTS), set(plan_ci.HARNESS_SCAN_GUARDS))

    def test_judgement_table_for_a_documentation_only_change(self) -> None:
        self.assertEqual(feature(['docs/a.md']), {'mode': 'light', 'ts': 'false', 'rust': 'false', 'pack': 'false'})
        scope = plan_ci.light(['docs/a.md'], self.names, lambda p: p == 'docs/a.md', None, self.dirs)
        self.assertFalse(plan_ci.needs_node(scope))

    def test_judgement_table_for_a_source_that_does_not_pack(self) -> None:
        path = 'harness/apps/harness/src/eval/runner.ts'
        self.assertEqual(feature([path]), {'mode': 'light', 'ts': 'false', 'rust': 'false', 'pack': 'false'})
        self.assertIn('apps/harness/src/session-files-single-owner.test.ts', self.selected([path]))


COMPOSITION_PATHS = [
    'harness/apps/harness/src/plugin-tree.ts',
    'harness/packages/nexus-sdk/src/v2.ts',
    'harness/apps/harness/src/kernel-paired.testkit.ts',
    'harness/apps/harness/src/kernel-host-uses.fixture.ts',
    'harness/apps/harness/src/kernel-service-consumer.fixture.ts',
    'harness/apps/harness/src/kernel-service-provider.fixture.ts',
    'harness/apps/harness/src/kernel-service-rival.fixture.ts',
    'harness/apps/harness/src/kernel-optional-durability.fixture.ts',
]


class CompositionTest(unittest.TestCase):
    def test_composition_mode_paths_build_the_spawner_without_packing(self) -> None:
        for path in COMPOSITION_PATHS:
            with self.subTest(path=path):
                self.assertEqual(feature([path]), {'mode': 'light', 'ts': 'false', 'rust': 'true', 'pack': 'false'})

    def test_composition_inventory_testkit_does_not_build_the_spawner(self) -> None:
        path = 'harness/apps/harness/src/composition-inventory.testkit.ts'
        self.assertEqual(feature([path]), {'mode': 'light', 'ts': 'false', 'rust': 'false', 'pack': 'false'})


class ProjectDirsTest(unittest.TestCase):
    def make(self, root: Path, dirs: list[str]) -> None:
        for d in dirs:
            (root / d).mkdir(parents=True, exist_ok=True)
            name = '@nexus/' + d.rsplit('/', 1)[-1]
            (root / d / 'package.json').write_text('{"name": "%s"}' % name, encoding='utf-8')

    def test_both_shapes_give_the_same_names(self) -> None:
        with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b:
            self.make(Path(a), ['packages/x', 'apps/harness', 'apps/web'])
            self.make(Path(b), ['harness/packages/x', 'harness/apps/harness', 'web'])
            self.assertEqual(plan_ci.project_names(Path(a)), {'apps/harness': '@nexus/harness', 'apps/web': '@nexus/web', 'packages/x': '@nexus/x'})
            self.assertEqual(plan_ci.project_names(Path(a)).keys(), plan_ci.project_names(Path(b)).keys())
            self.assertEqual(plan_ci.project_dirs(Path(b))['apps/web'], 'web')
            self.assertEqual(plan_ci.project_dirs(Path(b))['packages/x'], 'harness/packages/x')


def canonical_to_new(path: str) -> str:
    head, _, rest = path.partition('/')
    if path.startswith('apps/web/'):
        return 'web/' + path[len('apps/web/'):]
    if head in ('apps', 'packages', 'native', 'vendor', 'scripts'):
        return 'harness/' + path
    return path


if __name__ == '__main__':
    unittest.main()
