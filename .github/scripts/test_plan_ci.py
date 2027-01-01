from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import plan_ci
from testsupport import commit, git, write
from project_paths import actual, canonical, tracked, unknown_source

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
        self.assertFalse(unknown_source('tools/standard-check/src/lib.rs'))
        self.assertTrue(unknown_source('tools/other/a.ts'))
        self.assertTrue(unknown_source('tools/standard-check-2/a.rs'))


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

    def test_manual_and_deploy_files_scan_on_the_way_to_main(self) -> None:
        for path in (
            'docs/operations/verify-install.md',
            'docs/operations/shared-host.md',
            'docs/reference/systemd.md',
            'docs/reference/session-log.md',
            'docs/reference/tool-catalog.md',
            'docs/reference/persistence-schema.json',
            'harness/deploy/Dockerfile',
            'harness/deploy/nexus-agent.service',
        ):
            with self.subTest(path=path):
                self.assertEqual(self.plan([path], 'pull_request', 'main')['ts'], 'true')
        for path in ('docs/README.md', 'docs/operationsx.md', 'docs/development/eval.md'):
            with self.subTest(path=path):
                self.assertEqual(self.plan([path], 'pull_request', 'main')['ts'], 'false')

    def test_unrecognized_source_path_runs_everything(self) -> None:
        for path in ('nexus/harness/src/a.ts', 'harness/elsewhere/a.ts', 'brand-new-dir/a.rs'):
            self.assertEqual(self.plan([path]), {'mode': 'full', 'ts': 'true', 'rust': 'true', 'pack': 'true'}, path)

    def test_docker_check_inputs_under_github_run_everything(self) -> None:
        self.assertEqual(self.plan(['.github/docker/seccomp-no-landlock.json'])['mode'], 'full')

    def test_known_source_path_in_a_feature_pr_stays_light(self) -> None:
        for path in ('harness/packages/nexus-core/src/a.ts', 'packages/nexus-core/src/a.ts', 'web/src/a.tsx'):
            self.assertEqual(self.plan([path])['mode'], 'light', path)


class StandardCheckPlanTest(unittest.TestCase):
    def test_the_standard_checker_is_a_known_root_that_stays_light(self) -> None:
        # tools/standard-check 的檢查在 plan 那一步跑（GuardrailsCheck），不必為它全跑，也不編沙箱的 Rust。
        self.assertEqual(
            plan_ci.plan(['tools/standard-check/src/lib.rs'], 'pull_request', 'develop'),
            {'mode': 'light', 'ts': 'false', 'rust': 'false', 'pack': 'false'},
        )


class LightShapesTest(unittest.TestCase):
    def test_real_tree_scope_lands_in_the_real_directories(self) -> None:
        names, dirs = plan_ci.project_names(), plan_ci.project_dirs()
        self.assertEqual(dirs['apps/web'], 'web')
        self.assertEqual(dirs['packages/nexus-core'], 'harness/packages/nexus-core')
        changed = ['harness/packages/nexus-core/src/agent-assembly.test.ts', 'web/src/app/App.test.tsx']
        scope = plan_ci.light(changed, names, lambda p: (plan_ci.ROOT / p).is_file(), None, dirs)
        for key in ('lint', 'tests'):
            with self.subTest(key=key):
                self.assertLessEqual({'harness/packages/nexus-core', 'web'}, set(scope[key]))
                for directory in scope[key]:
                    self.assertTrue((plan_ci.ROOT / directory / 'package.json').is_file(), directory)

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
    'harness/apps/harness/src/docker-check.ts',
    'harness/packages/nexus-core/src/session-filename.ts',
    'harness/deploy/Dockerfile',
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
            'docs/operations/permissions.md',
            'docs/operations/docker.md',
            'harness/deploy/nexus-agent.service',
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
    'composition-inventory', 'lib-manifests', 'switch-gate',
    'release-scripts', 'third-party-notices', 'typecheck-projects',
)
VENDOR_MANIFEST_READERS = guards(
    'composition-inventory', 'lib-manifests', 'release-scripts', 'third-party-notices', 'typecheck-projects',
)
SCRIPT_SCANNERS = guards('session-files-single-owner', 'turn-event-literals')
ESLINT_READERS = guards('switch-gate', f'{SANDBOX}eslint-disable.test.ts')
PACKAGE_TS_WALKERS = guards(
    'interception-index', 'known-event-types', 'no-bare-dispatcher', 'persistence-changes', 'persistence-schema',
    'session-files-single-owner', 'session-resume-doors', 'state-readers', 'tool-error-prefix', 'turn-event-literals',
)
TEST_FILE_SCANNERS = guards('switch-gate', 'no-bare-dispatcher', 'no-group-signal')

GUARD_INPUT_CASES: dict[str, set[str]] = {
    'harness/native/sandbox-spawner/host/src/composition/kernel_host.rs': guards('composition-inventory'),
    'harness/apps/harness/cordis.yml': guards(
        'composition-inventory', 'eval/assembly', 'history-source-log-default', 'release-scripts', 'switch-gate',
        'tool-catalog', 'snapshot/snapshot',
    ),
    'harness/apps/harness/cordis.serve.yml': guards(
        'eval/assembly', 'history-source-log-default', 'release-scripts', 'switch-gate', 'snapshot/snapshot',
    ),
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
    'docs/operations/docker.md': guards('release-scripts'),
    'docs/operations/permissions.md': guards('release-scripts', 'cli', 'documented-fixture', 'serve'),
    'docs/operations/shared-host.md': guards('release-scripts', 'operations-mcp-container'),
    'docs/operations/systemd.md': guards('release-scripts'),
    'docs/operations/upgrade.md': guards('release-scripts'),
    'docs/operations/verify-install.md': guards('release-scripts'),
    'docs/reference/docker.md': guards('release-scripts'),
    'docs/reference/home-files.md': guards('release-scripts'),
    'docs/reference/release-files.md': guards('release-scripts'),
    'docs/reference/systemd.md': guards('release-scripts'),
    'harness/deploy/nexus-agent.service': guards('release-scripts', 'systemd-unit'),
    'harness/deploy/Dockerfile': guards('release-scripts'),
    'docs/reference/session-log.md': guards('packages/nexus-core/src/injection-budget.test.ts'),
    'docs/reference/tool-catalog.md': guards('tool-catalog', 'prompt-translations', 'wire-harness-facts'),
    'docs/reference/tool-catalog.zh.md': guards('prompt-translations'),
    'docs/reference/limits.md': set(),
    'docs/reference/persistence-catalog.md': guards('persistence-schema'),
    'docs/reference/persistence-schema.json': guards('persistence-changes', 'persistence-schema'),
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
        for name in ('composition-inventory', 'session-files-single-owner', 'switch-gate'):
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
                self.assertIn('apps/harness/src/switch-gate.test.ts', found)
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

    def test_document_readers_and_their_documents_exist(self) -> None:
        for test, inputs in plan_ci.DOC_READERS.items():
            with self.subTest(test=test):
                self.assertTrue((plan_ci.ROOT / actual(test, lambda p: (plan_ci.ROOT / p).is_file())).is_file())
                for rx in inputs:
                    self.assertTrue(any(re.search(rx, p) for p in tracked(plan_ci.ROOT)), rx)

    def test_a_document_reader_is_selected_only_for_its_document_and_while_it_exists(self) -> None:
        document = 'docs/reference/session-log.md'
        for changed, exists, selected in (
            (document, lambda p: True, True),
            (document, lambda p: p == document, False),
            ('docs/a.md', lambda p: True, False),
        ):
            with self.subTest(changed=changed, selected=selected):
                scope = plan_ci.light([changed], self.names, exists, None, self.dirs)
                self.assertEqual('injection-budget.test.ts' in json.dumps(scope), selected)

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


CHECKS = '.github/scripts/'
CRATE = 'harness/native/sandbox-spawner/'
# 期望寫成字面值：拿 `SANDBOX_FREE_RE` 自己當輸入，多放或少放一個檔都看不出來。
UNRELATED = (
    CHECKS + 'check_doc_anchors.py',
    CHECKS + 'test_check_doc_anchors.py',
    CHECKS + 'check_exact_pins.py',
    CHECKS + 'check_pr.py',
    CHECKS + 'check_audit.py',
    CHECKS + 'check_brand_new.py',
    CHECKS + 'test_guardrail_triggers.py',
    CHECKS + 'docs_layout.py',
    CHECKS + 'fixtures/guardrail_steps.yml',
    CHECKS + 'fixtures/nested/a.json',
    '.github/workflows/issue-format.yml',
    '.github/workflows/pr-edited.yml',
    '.github/workflows/audit.yml',
)
RELATED = (
    CHECKS + 'plan_ci.py',
    CHECKS + 'test_plan_ci.py',
    CHECKS + 'project_paths.py',
    CHECKS + 'test_ci_workflow.py',
    CHECKS + 'check_native_inputs.py',
    CHECKS + 'test_check_native_inputs.py',
    CHECKS + 'cargo_test_parallel.py',
    CHECKS + 'install-musl-debs.sh',
    CHECKS + 'docker_check.py',
    CHECKS + 'test_docs_layout.py',
    CHECKS + 'brand_new.py',
    CHECKS + 'fixtures.py',
    CHECKS + 'test_guardrail_steps.py',
    CHECKS + 'test_guardrail_triggersXpy',
    CHECKS + 'docs_layoutXpy',
    CHECKS + 'check_prXpy',
    CHECKS + 'check_pr.py.bak',
    CHECKS + 'check_pr.sh',
    CHECKS + 'check_pr/a.py',
    CHECKS + 'my_check_pr.py',
    CHECKS + 'sub/check_pr.py',
    CHECKS + 'sub/fixtures/a.json',
    '.github/workflows/ci.yml',
    '.github/workflows/post-merge.yml',
    '.github/workflows/brand-new.yml',
    '.github/workflows/my-audit.yml',
    '.github/workflows/audit.yml.bak',
    '.github/workflows/auditXyml',
    '.github/actions/sandbox-spawner/action.yml',
    '.github/actions/native-release/action.yml',
    '.github/actions/check_pr.py',
)
SKIPPED_BUILD = {'mode': 'full', 'ts': 'true', 'rust': 'false', 'pack': 'false'}
EVERYTHING = {'mode': 'full', 'ts': 'true', 'rust': 'true', 'pack': 'true'}
ANCHORS = [CHECKS + 'check_doc_anchors.py', CHECKS + 'test_check_doc_anchors.py']


class SandboxFreeTest(unittest.TestCase):
    """CI 檔全都跟沙箱無關的功能 PR（#4786）：`mode` 與 `ts` 照樣全跑，其他的檔也用不到時不編、不打包。"""

    def test_unrelated_files_build_nothing(self) -> None:
        for path in UNRELATED:
            with self.subTest(path=path):
                self.assertEqual(feature([path]), SKIPPED_BUILD)
        self.assertEqual(feature(list(UNRELATED)), SKIPPED_BUILD)

    def test_only_these_workflows_are_unrelated(self) -> None:
        found = {p for p in tracked(plan_ci.ROOT) if p.startswith('.github/workflows/') and feature([p]) == SKIPPED_BUILD}
        self.assertEqual(found, {f'.github/workflows/{name}.yml' for name in ('issue-format', 'pr-edited', 'audit')})

    def test_any_related_file_keeps_everything(self) -> None:
        for path in RELATED:
            with self.subTest(path=path):
                self.assertEqual(feature([path]), EVERYTHING)
                self.assertEqual(feature([*ANCHORS, path]), EVERYTHING)
                self.assertEqual(feature([path, *ANCHORS]), EVERYTHING)

    def test_other_files_do_not_bring_the_build_back(self) -> None:
        for other in (
            'docs/a.md',
            'README.md',
            'harness/packages/nexus-core/src/index.ts',
            'web/src/App.tsx',
            'unknown.bin',
            '.github/audit-exceptions.json',
            CRATE + 'README.md',
        ):
            with self.subTest(other=other):
                self.assertEqual(feature([*ANCHORS, other]), SKIPPED_BUILD)

    def test_files_the_build_reads_keep_everything(self) -> None:
        for other in (
            CRATE + 'src/main.rs',
            CRATE + 'licenses/a.md',
            'harness/apps/harness/src/tool-process.ts',
            'THIRD_PARTY_NOTICES.md',
            'docs/ownership/direct-deps.json',
            'pnpm-lock.yaml',
            'web/vite.config.ts',
        ):
            with self.subTest(other=other):
                self.assertEqual(feature([*ANCHORS, other]), EVERYTHING)

    def test_a_source_at_an_unknown_place_keeps_everything(self) -> None:
        for other in ('nexus/harness/src/a.ts', 'brand-new-dir/a.rs'):
            with self.subTest(other=other):
                self.assertEqual(feature([*ANCHORS, other]), EVERYTHING)

    def test_docker_inputs_still_build_the_spawner(self) -> None:
        self.assertEqual(
            feature(['.github/docker/seccomp-no-landlock.json']),
            {'mode': 'full', 'ts': 'false', 'rust': 'true', 'pack': 'false'},
        )

    def test_other_runs_keep_everything(self) -> None:
        self.assertEqual(plan_ci.plan(ANCHORS, 'pull_request', 'develop', force_full=True), EVERYTHING)
        self.assertEqual(plan_ci.plan(['docs/a.md'], 'pull_request', 'develop', force_full=True), EVERYTHING)
        self.assertEqual(plan_ci.plan(ANCHORS, 'pull_request', 'main'), EVERYTHING)
        self.assertEqual(plan_ci.plan(ANCHORS, 'push', ''), EVERYTHING)


class SpawnerDocumentsTest(unittest.TestCase):
    def test_documents_in_the_crate_do_not_build_it(self) -> None:
        for path in (CRATE + 'README.md', CRATE + 'host/tests/fixtures/tls/README.md', CRATE + 'notsrc/a.md'):
            with self.subTest(path=path):
                self.assertEqual(feature([path]), {'mode': 'light', 'ts': 'false', 'rust': 'false', 'pack': 'false'})

    def test_everything_else_in_the_crate_still_builds_it(self) -> None:
        for path in ('src/main.rs', 'session-log-vectors.json', 'Cargo.toml', 'host/Cargo.toml', 'licenses/a.md', 'a.md.rs', 'README.mdx', 'tests/cmd',
                     'src/a.md', 'host/src/mcp/fixtures/README.md'):
            with self.subTest(path=path):
                self.assertEqual(feature([CRATE + path])['rust'], 'true')
                self.assertEqual(feature([CRATE + 'README.md', CRATE + path])['rust'], 'true')

    def test_runs_on_the_way_to_main_still_build_for_documents(self) -> None:
        for event, base in (('pull_request', 'main'), ('push', '')):
            with self.subTest(event=event):
                self.assertEqual(
                    plan_ci.plan([CRATE + 'README.md'], event, base),
                    {'mode': 'full', 'ts': 'false', 'rust': 'true', 'pack': 'false'},
                )


# #3821 表上前四例：PR head 的異動清單（`gh pr diff --name-only`），與合併後那一輪紅在哪些檔。圖是在這一版的樹上建的，不是各自的 head：
# 之後重構切斷了 import 鏈，這裡會紅，要重新核那個例子還選不選得到。
EXAMPLES = json.loads((Path(__file__).with_name('plan_ci_examples.json')).read_text(encoding='utf-8'))
RED_AFTER_MERGE = {
    '3768': {f'{A}snapshot/snapshot.test.ts'},
    '3776': {f'{A}composition-approval.test.ts'},
    '3787': {
        f'{A}cli.test.ts',
        f'{A}serve-session-list.test.ts',
        f'{A}serve-session-references.test.ts',
        f'{A}serve-subagent-ownership.test.ts',
    },
    '3793': {f'{A}request-snapshot.test.ts'},
}


def selected_tests(scope: dict) -> set[str]:
    return {canonical(f'{d}/{f}') for d, files in scope['tests'].items() for f in files}


def selected_tests_of(tests: dict) -> set[str]:
    return selected_tests({'tests': tests})


class SplitTestsTest(unittest.TestCase):
    def selection(self, n: int) -> dict[str, list[str]]:
        return {'harness/apps/harness': [f'src/t{i:04}.test.ts' for i in range(n - 1)], 'web': ['src/w.test.ts']}

    def test_below_the_threshold_stays_in_plan(self) -> None:
        other = {'harness/packages/nexus-core': [f'src/t{i:04}.test.ts' for i in range(plan_ci.SHARD_THRESHOLD - 1)]}
        self.assertEqual(plan_ci.split_tests(other), [])
        self.assertEqual(plan_ci.split_tests({}), [])

    def test_other_packages_are_sharded_from_the_threshold_on(self) -> None:
        other = {'harness/packages/nexus-core': [f'src/t{i:04}.test.ts' for i in range(plan_ci.SHARD_THRESHOLD)]}
        self.assertEqual(len(plan_ci.split_tests(other)), plan_ci.SHARD_COUNT)

    def test_harness_tests_are_sharded_however_few(self) -> None:
        shards = plan_ci.split_tests({plan_ci.NEEDS_COMPOSITION_DIR: ['src/a.test.ts']})
        self.assertEqual(shards, [{plan_ci.NEEDS_COMPOSITION_DIR: ['src/a.test.ts']}, {}])

    def test_an_empty_shard_is_marked_so_the_job_does_not_fail(self) -> None:
        scope = {'typecheck': [], 'format': [], 'lint': {}, 'tests': {plan_ci.NEEDS_COMPOSITION_DIR: ['src/a.test.ts']}, 'e2e': False}
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / 'output'
            with mock.patch.object(plan_ci, 'light_scope', return_value=scope), \
                    mock.patch.object(plan_ci, 'read_changed', return_value=[]), \
                    mock.patch.dict(os.environ, {'GITHUB_OUTPUT': str(output)}), \
                    mock.patch('sys.stdout'):
                self.assertEqual(plan_ci.main(['plan_ci.py', 'light', str(Path(tmp) / 'light')]), 0)
            lines = dict(line.split('=', 1) for line in output.read_text().splitlines())
        self.assertEqual(json.loads(lines['test_shards']), ['harness/apps/harness\tsrc/a.test.ts\n', '-'])

    def test_shards_partition_the_selection(self) -> None:
        tests = self.selection(plan_ci.SHARD_THRESHOLD)
        shards = plan_ci.split_tests(tests)
        self.assertEqual(len(shards), plan_ci.SHARD_COUNT)
        rows = [{(d, f) for d, files in shard.items() for f in files} for shard in shards]
        self.assertTrue(all(rows))
        self.assertEqual(sum(map(len, rows)), plan_ci.SHARD_THRESHOLD)
        self.assertEqual(set().union(*rows), {(d, f) for d, files in tests.items() for f in files})
        sizes = [len(r) for r in rows]
        self.assertLessEqual(max(sizes) - min(sizes), 1)

    def test_sharded_plan_runs_no_tests_itself(self) -> None:
        scope = {'typecheck': [], 'format': [], 'lint': {}, 'tests': self.selection(plan_ci.SHARD_THRESHOLD), 'e2e': False}
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            plan_ci.write_light(scope, out, plan_ci.split_tests(scope['tests']))
            self.assertEqual((out / 'tests.tsv').read_text(), '')
            plan_ci.write_light(scope, out)
            self.assertEqual(len((out / 'tests.tsv').read_text().splitlines()), plan_ci.SHARD_THRESHOLD)

    def test_main_hands_the_shards_to_test_light(self) -> None:
        tests = self.selection(plan_ci.SHARD_THRESHOLD)
        scope = {'typecheck': [], 'format': [], 'lint': {}, 'tests': tests, 'e2e': False}
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / 'output'
            with mock.patch.object(plan_ci, 'light_scope', return_value=scope), \
                    mock.patch.object(plan_ci, 'read_changed', return_value=[]), \
                    mock.patch.dict(os.environ, {'GITHUB_OUTPUT': str(output)}), \
                    mock.patch('sys.stdout'):
                self.assertEqual(plan_ci.main(['plan_ci.py', 'light', str(Path(tmp) / 'light')]), 0)
            lines = dict(line.split('=', 1) for line in output.read_text().splitlines())
        self.assertEqual(lines['sharded'], 'true')
        shards = json.loads(lines['test_shards'])
        self.assertEqual(len(shards), plan_ci.SHARD_COUNT)
        self.assertEqual(''.join(shards).count('\n'), plan_ci.SHARD_THRESHOLD)


class RelatedTestsTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        try:
            graph = plan_ci.importers_by_target()
        except SystemExit as stop:
            raise RuntimeError(stop.code) from None
        cls.patch = mock.patch.object(plan_ci, 'importers_by_target', return_value=graph)
        cls.patch.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.patch.stop()

    def test_examples_select_the_files_that_went_red_after_merge(self) -> None:
        self.assertEqual(set(EXAMPLES), set(RED_AFTER_MERGE))
        for pr, changed in EXAMPLES.items():
            with self.subTest(pr=pr):
                self.assertLessEqual(RED_AFTER_MERGE[pr], selected_tests(plan_ci.light_scope(changed)))

    def test_the_same_name_rule_alone_misses_them(self) -> None:
        names, dirs = plan_ci.project_names(), plan_ci.project_dirs()
        for pr in ('3776', '3787', '3793'):
            with self.subTest(pr=pr):
                old = plan_ci.light(EXAMPLES[pr], names, lambda p: (plan_ci.ROOT / p).is_file(), None, dirs)
                self.assertFalse(RED_AFTER_MERGE[pr] <= selected_tests(old))

    def test_related_tests_only_add(self) -> None:
        names, dirs = plan_ci.project_names(), plan_ci.project_dirs()
        exists = lambda p: (plan_ci.ROOT / p).is_file()
        guards = plan_ci.web_design_guards()
        for pr, changed in EXAMPLES.items():
            with self.subTest(pr=pr):
                old = plan_ci.light(changed, names, exists, guards, dirs)
                new = plan_ci.light_scope(changed)
                self.assertLessEqual(selected_tests(old), selected_tests(new))
                self.assertEqual({k: v for k, v in old.items() if k not in ('tests', 'e2e')},
                                 {k: v for k, v in new.items() if k not in ('tests', 'e2e')})

    def test_examples_are_sharded_and_every_red_file_lands_in_a_shard(self) -> None:
        for pr, changed in EXAMPLES.items():
            with self.subTest(pr=pr):
                shards = plan_ci.split_tests(plan_ci.light_scope(changed)['tests'])
                self.assertEqual(len(shards), plan_ci.SHARD_COUNT)
                self.assertLessEqual(RED_AFTER_MERGE[pr], set().union(*map(selected_tests_of, shards)))

    def test_cordis_yml_alone_runs_the_snapshot_replay(self) -> None:
        for path in ('harness/apps/harness/cordis.yml', 'harness/apps/harness/cordis.serve.yml'):
            with self.subTest(path=path):
                scope = plan_ci.light([path], plan_ci.project_names(), lambda p: (plan_ci.ROOT / p).is_file(), None,
                                      plan_ci.project_dirs())
                self.assertIn(plan_ci.SNAPSHOT_TEST, selected_tests(scope))
        for path in ('harness/apps/harness/cordis.local.yml', 'harness/apps/harness/src/cordis.yml'):
            with self.subTest(path=path):
                scope = plan_ci.light([path], plan_ci.project_names(), lambda p: (plan_ci.ROOT / p).is_file(), None,
                                      plan_ci.project_dirs())
                self.assertNotIn(plan_ci.SNAPSHOT_TEST, selected_tests(scope))

    def test_documentation_only_builds_no_graph_and_installs_nothing(self) -> None:
        with mock.patch.object(plan_ci, 'importers_by_target', side_effect=AssertionError('建了 import 圖')):
            scope = plan_ci.light_scope(['docs/a.md', 'README.md', 'docs/upgrade-guide/v1/a/guide.md'])
        self.assertFalse(plan_ci.needs_node(scope))
        self.assertEqual(scope, {'typecheck': [], 'format': [], 'lint': {}, 'tests': {}, 'e2e': False})


TSCONFIGS = ('tsconfig.runtime.json', 'web/tsconfig.json', 'tsconfig.base.json')


class ImportGraphTest(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp())
        git(self.root, 'init', '-q')
        commit(self.root, {
            'tsconfig.runtime.json': '{\n  // 註解\n  "compilerOptions": {"paths": {\n'
            '    "@nexus/core": ["./harness/packages/nexus-core/src/index.ts"],\n'
            '    "#settings/*": ["./harness/apps/harness/src/settings/*.ts"],\n  }}\n}\n',
            'tsconfig.base.json': '{"compilerOptions": {"paths": {"@nexus/core": ["./harness/packages/nexus-core/src/index.ts"]}}}\n',
            'web/tsconfig.json': '{"compilerOptions": {"paths": {"@/*": ["./src/*"]}}}\n',
            'harness/packages/nexus-core/src/index.ts': "export * from './log.js';\n",
            'harness/packages/nexus-core/src/log.ts': 'export const log = 1;\n',
            'harness/packages/nexus-core/src/shape.ts': 'export type Shape = 1;\n',
            'harness/apps/harness/src/settings/row.ts': "import { log } from '@nexus/core';\n",
            'harness/apps/harness/src/serve.ts': "import '#settings/row';\n",
            'harness/apps/harness/src/serve.test.ts': "const p = new URL('./serve.ts', import.meta.url);\n",
            'harness/apps/harness/src/types.test.ts': "import type { Shape } from '@nexus/core/shape';\n"
            "import type {\n  Shape,\n} from '../../../packages/nexus-core/src/shape.js';\n",
            'harness/apps/harness/src/lazy.test.ts': "const m = await import(\n  './settings/row.js'\n);\n",
            'web/src/view.tsx': "import { log } from '@nexus/core';\n",
            'web/src/view.test.tsx': "import {\n  View,\n} from '@/view';\n",
            'harness/packages/nexus-core/src/kinds/a.ts': 'export type A = 1;\n',
            'harness/packages/nexus-core/src/kinds/b.ts': 'export type B = 1;\n',
            'harness/packages/nexus-core/src/kinds/c.ts': 'export type C = 1;\n',
            'harness/packages/nexus-core/src/kinds/d.ts': 'export type D = 1;\n',
            'harness/apps/harness/src/kinds.test.ts': "import type * as A from '../../../packages/nexus-core/src/kinds/a.js';\n"
            "import type B from '../../../packages/nexus-core/src/kinds/b.js';\n"
            "export type { C } from '../../../packages/nexus-core/src/kinds/c.js';\n"
            "export type * from '../../../packages/nexus-core/src/kinds/d.js';\n",
            'harness/packages/nexus-core/src/folder/index.ts': 'export const f = 1;\n',
            'harness/packages/nexus-core/src/mod.mts': 'export const m = 1;\n',
            'harness/apps/harness/src/folder.test.ts': "import { f } from '../../../packages/nexus-core/src/folder';\n"
            "import { m } from '../../../packages/nexus-core/src/mod.mjs';\n",
            'harness/apps/harness/src/outside.ts': "import { readFileSync } from 'node:fs';\nimport { it } from 'vitest';\n"
            "import { x } from '@nexus/missing';\nimport { y } from './missing.js';\n",
            'tools/script.ts': "import { log } from '../harness/packages/nexus-core/src/log.js';\n",
            'harness/apps/harness/src/plain.test.js': "import { log } from '../../../packages/nexus-core/src/log.js';\n",
        })

    def test_walks_the_import_chain_up_to_test_files(self) -> None:
        graph = plan_ci.importers_by_target(self.root)
        self.assertEqual(
            plan_ci.related_tests(['harness/packages/nexus-core/src/log.ts'], graph),
            ['harness/apps/harness/src/lazy.test.ts', 'harness/apps/harness/src/serve.test.ts', 'web/src/view.test.tsx'],
        )

    def test_type_only_imports_are_not_edges(self) -> None:
        graph = plan_ci.importers_by_target(self.root)
        for target in ('shape', 'kinds/a', 'kinds/b', 'kinds/c', 'kinds/d'):
            with self.subTest(target=target):
                self.assertEqual(plan_ci.related_tests([f'harness/packages/nexus-core/src/{target}.ts'], graph), [])

    def test_directory_and_mts_imports_resolve(self) -> None:
        graph = plan_ci.importers_by_target(self.root)
        for target in ('folder/index.ts', 'mod.mts'):
            with self.subTest(target=target):
                self.assertEqual(plan_ci.related_tests([f'harness/packages/nexus-core/src/{target}'], graph),
                                 ['harness/apps/harness/src/folder.test.ts'])

    def test_unresolved_specifiers_make_no_edge(self) -> None:
        graph = plan_ci.importers_by_target(self.root)
        self.assertNotIn('harness/apps/harness/src/outside.ts', set().union(*graph.values()))
        files = set(plan_ci.tracked(self.root))
        self.assertTrue(all(target in files for target in graph))

    def test_only_harness_and_web_typescript_is_scanned(self) -> None:
        importers = plan_ci.importers_by_target(self.root)['harness/packages/nexus-core/src/log.ts']
        self.assertNotIn('tools/script.ts', importers)
        self.assertNotIn('harness/apps/harness/src/plain.test.js', importers)
        self.assertIn('harness/packages/nexus-core/src/index.ts', importers)

    def test_a_changed_test_selects_itself(self) -> None:
        graph = plan_ci.importers_by_target(self.root)
        self.assertEqual(plan_ci.related_tests(['harness/apps/harness/src/types.test.ts'], graph),
                         ['harness/apps/harness/src/types.test.ts'])

    def test_a_missing_tsconfig_fails_and_names_the_file(self) -> None:
        for name in TSCONFIGS:
            with self.subTest(name=name):
                path = self.root / name
                saved = path.read_text(encoding='utf-8')
                path.rename(path.with_name(path.name + '.moved'))
                try:
                    with self.assertRaises(SystemExit) as raised:
                        plan_ci.importers_by_target(self.root)
                    self.assertIn(name, str(raised.exception.code))
                finally:
                    path.with_name(path.name + '.moved').rename(path)
                self.assertEqual(path.read_text(encoding='utf-8'), saved)

    def test_a_tsconfig_without_paths_fails_and_names_the_file(self) -> None:
        for name in TSCONFIGS:
            with self.subTest(name=name):
                path = self.root / name
                saved = path.read_text(encoding='utf-8')
                path.write_text('{"compilerOptions": {}}\n', encoding='utf-8')
                try:
                    with self.assertRaises(SystemExit) as raised:
                        plan_ci.importers_by_target(self.root)
                    self.assertIn(name, str(raised.exception.code))
                finally:
                    path.write_text(saved, encoding='utf-8')

    def test_the_real_tsconfigs_all_have_aliases(self) -> None:
        for name in TSCONFIGS:
            with self.subTest(name=name):
                self.assertTrue(plan_ci.tsconfig_paths(plan_ci.ROOT, name))


class PackageTestPresenceTest(unittest.TestCase):
    """在臨時的 repo 裡真的執行 `plan_ci.py light`，看結束碼與印出的目錄。"""

    PKG = 'harness/packages/nexus-a'

    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        scripts = self.root / '.github/scripts'
        scripts.mkdir(parents=True)
        for name in ('plan_ci.py', 'project_paths.py'):
            shutil.copy(Path(plan_ci.__file__).with_name(name), scripts / name)
        paths = json.dumps({'compilerOptions': {'paths': {'@nexus/a': ['./a.ts']}}})
        write(self.root, {f: paths for f in ('tsconfig.runtime.json', 'tsconfig.base.json', 'web/tsconfig.json')})
        git(self.root, 'init', '-q')

    def package(self, directory: str, *files: str) -> None:
        write(self.root, {f'{directory}/package.json': json.dumps({'name': f'@nexus/{Path(directory).name}'})})
        write(self.root, {f'{directory}/{f}': '' for f in files})

    def run_light(self, *changed: str) -> subprocess.CompletedProcess[str]:
        write(self.root, {'changed.txt': ''.join(f'{p}\n' for p in changed)})
        return self.light()

    def light(self) -> subprocess.CompletedProcess[str]:
        env = {k: v for k, v in os.environ.items() if k not in ('GITHUB_OUTPUT', 'RUST')}
        return subprocess.run(
            [sys.executable, '.github/scripts/plan_ci.py', 'light', 'out'],
            cwd=self.root, env=env, capture_output=True, text=True,
        )

    def assert_red(self, run: subprocess.CompletedProcess[str], *directories: str) -> None:
        self.assertEqual(run.returncode, 1, run.stderr)
        self.assertEqual(re.findall(r'^  (\S+?)：至少補一個 \*\.test\.ts 或 \*\.test\.tsx$', run.stderr, re.M), list(directories))
        self.assertFalse((self.root / 'out').exists())

    def assert_green(self, run: subprocess.CompletedProcess[str]) -> None:
        self.assertEqual((run.returncode, run.stderr), (0, ''))
        self.assertTrue((self.root / 'out/tests.tsv').is_file())

    def test_each_kind_of_project_is_red_until_it_has_a_test(self) -> None:
        for directory, test in (
            (self.PKG, 'src/b.test.ts'),
            ('harness/apps/harness', 'src/deep/b.test.ts'),
            ('web', 'src/lib/B.test.tsx'),
        ):
            with self.subTest(directory):
                self.package(directory, 'src/a.ts')
                self.assert_red(self.run_light(f'{directory}/src/a.ts'), directory)
                self.package(directory, test)
                self.assert_green(self.run_light(f'{directory}/src/a.ts'))
                shutil.rmtree(self.root / 'out')

    def test_a_readme_only_change_still_checks_the_package(self) -> None:
        self.package(self.PKG, 'README.md')
        self.assert_red(self.run_light(f'{self.PKG}/README.md'), self.PKG)

    def test_deleting_the_last_test_is_red_and_deleting_one_of_two_is_not(self) -> None:
        self.package(self.PKG, 'src/a.ts')
        self.assert_red(self.run_light(f'{self.PKG}/src/a.test.ts'), self.PKG)
        self.package(self.PKG, 'src/b.test.ts')
        self.assert_green(self.run_light(f'{self.PKG}/src/a.test.ts'))

    def test_deleting_the_only_test_is_red_when_git_quotes_its_name(self) -> None:
        for name in ('品牌.test.ts', 'a b.test.ts', 'a"b.test.ts', 'a\\b.test.ts', 'a\tb.test.ts'):
            with self.subTest(name):
                self.package(self.PKG, 'src/a.ts')
                test = f'{self.PKG}/src/{name}'
                commit(self.root, {test: ''})
                commit(self.root, {test: None})
                # 跟 .github/actions/plan-checks/action.yml 產生 changed.txt 的指令一樣。
                write(self.root, {'changed.txt': git(self.root, 'diff', '--no-renames', '--name-only', 'HEAD^...HEAD') + '\n'})
                self.assert_red(self.light(), self.PKG)

    def test_changed_paths_are_read_as_their_real_names(self) -> None:
        names = ['品牌.ts', 'a b.ts', 'a"b.ts', 'a\\b.ts', 'a\tb.ts', 'a\\303.ts', 'plain.ts']
        commit(self.root, {})
        commit(self.root, {name: '' for name in names})
        write(self.root, {'changed.txt': git(self.root, 'diff', '--no-renames', '--name-only', 'HEAD^...HEAD') + '\n'})
        self.assertEqual(sorted(plan_ci.read_changed(str(self.root / 'changed.txt'))), sorted(names))

    def test_deleting_the_whole_package_is_not_red(self) -> None:
        write(self.root, {f'{self.PKG}/node_modules/left.js': ''})
        self.assert_green(self.run_light(f'{self.PKG}/package.json', f'{self.PKG}/src/a.test.ts'))

    def test_dependencies_build_output_and_browser_guards_do_not_count(self) -> None:
        for directory, test in (
            (self.PKG, 'node_modules/x/a.test.ts'),
            (self.PKG, 'src/node_modules/x/a.test.ts'),
            (self.PKG, 'src/dist/a.test.ts'),
            (self.PKG, 'src/dist-mock/a.test.ts'),
            (self.PKG, 'src/build/a.test.ts'),
            (self.PKG, 'src/coverage/a.test.ts'),
            (self.PKG, 'lib/a.test.ts'),
            (self.PKG, 'dist/a.test.ts'),
            (self.PKG, 'build/a.test.ts'),
            (self.PKG, 'coverage/a.test.ts'),
            ('web', 'dist-mock/a.test.ts'),
            ('web', 'guard/a.test.ts'),
        ):
            with self.subTest(test):
                self.package(directory, 'src/a.ts', test)
                self.assert_red(self.run_light(f'{directory}/src/a.ts'), directory)
                shutil.rmtree(self.root / directory / test.split('/')[0])

    def test_only_test_file_names_count(self) -> None:
        self.package(self.PKG, 'src/a.ts', 'src/test.ts', 'src/a.test.js', 'src/a.test.ts.snap', 'src/a.test.helper.ts')
        self.assert_red(self.run_light(f'{self.PKG}/src/a.ts'), self.PKG)

    def test_untouched_packages_vendor_and_documents_are_not_checked(self) -> None:
        self.package(self.PKG, 'src/a.ts')
        self.package('harness/vendor/cordis', 'src/a.ts')
        self.package('harness/packages/nexus-b', 'src/b.test.ts')
        self.assert_green(self.run_light('harness/packages/nexus-b/src/b.test.ts', 'harness/vendor/cordis/src/a.ts', 'docs/a.md'))

    def test_every_untested_package_is_listed(self) -> None:
        self.package('web', 'src/a.ts')
        self.package(self.PKG, 'src/a.ts')
        self.assert_red(self.run_light('web/src/a.ts', f'{self.PKG}/src/a.ts'), self.PKG, 'web')


class RelatedTestFilterTest(unittest.TestCase):
    """import 鏈走到的測試檔只收各套件預設 vitest 設定收得到的位置。"""

    def selected(self, related: list[str]) -> set[str]:
        return selected_tests(plan_ci.light([], plan_ci.project_names(), lambda p: True, None, plan_ci.project_dirs(), related))

    def test_keeps_tests_vitest_collects(self) -> None:
        for path in ('harness/apps/harness/src/a.test.ts', 'harness/packages/nexus-core/src/b.test.ts',
                     'web/src/c.test.tsx', 'web/e2e/d.test.ts'):
            with self.subTest(path=path):
                self.assertEqual(self.selected([path]), {canonical(path)})

    def test_drops_tests_outside_them(self) -> None:
        for path in ('harness/apps/harness/scripts/a.test.ts', 'web/guard/guard.test.ts', 'harness/apps/harness/src/a.ts',
                     'harness/packages/nexus-core/test/b.test.ts'):
            with self.subTest(path=path):
                self.assertEqual(self.selected([path]), set())


class E2eTriggerTest(unittest.TestCase):
    def e2e(self, path: str) -> bool:
        return plan_ci.light([path], plan_ci.project_names(), lambda p: False, None, plan_ci.project_dirs())['e2e']

    def test_web_wire_and_serve_login_and_routes_run_e2e(self) -> None:
        for path in (
            'web/src/App.tsx',
            'web/src/styles/theme.css',
            'web/e2e/figure.e2e.ts',
            'web/index.html',
            'web/login.html',
            'web/vite.config.ts',
            'web/vitest.e2e.config.ts',
            'harness/packages/nexus-wire/src/conversation.ts',
            'harness/apps/harness/src/accounts/login-sessions.ts',
            *(f'harness/apps/harness/src/{name}.ts' for name in (
                'serve', 'serve-run', 'web-static', 'wire-server', 'wire-mux', 'wire-handler', 'wire-principal',
                'forwarded-principal', 'attachment-route', 'browser-session-secret', 'account-cli')),
            *(f'harness/apps/harness/src/settings/{name}.ts' for name in (
                'account-policy', 'account-session', 'browser-session', 'embed-login')),
            'harness/apps/harness/src/embed/login.ts',
            'harness/apps/harness/src/embed/http.ts',
        ):
            with self.subTest(path=path):
                self.assertTrue(self.e2e(path))

    def test_other_changes_do_not(self) -> None:
        for path in (
            'docs/a.md',
            'web/src/App.test.tsx',
            'web/guard/guard.test.ts',
            'harness/packages/nexus-wire/src/index.test.ts',
            'harness/apps/harness/src/accounts/account-store.test.ts',
            'harness/apps/harness/src/accounts/account.fixture.ts',
            'harness/apps/harness/src/eval/runner.ts',
            'harness/packages/nexus-core/src/index.ts',
            'harness/apps/harness/cordis.yml',
            'web/vite.config.mts',
            'web/README.md',
            'harness/apps/harness/src/serve-thread-search.ts',
            'harness/apps/harness/src/serve.test.ts',
            'harness/apps/harness/src/settings/model.ts',
            'harness/apps/harness/src/embed/thread-owner.ts',
        ):
            with self.subTest(path=path):
                self.assertFalse(self.e2e(path))

    def test_needs_web_in_the_workspace(self) -> None:
        names = {k: v for k, v in plan_ci.project_names().items() if k != plan_ci.WEB and v != plan_ci.WEB}
        scope = plan_ci.light(['web/src/App.tsx'], names, lambda p: False, None, plan_ci.project_dirs())
        self.assertFalse(scope['e2e'])

    def test_e2e_alone_installs_dependencies(self) -> None:
        self.assertTrue(plan_ci.needs_node({'typecheck': [], 'format': [], 'lint': {}, 'tests': {}, 'e2e': True}))


if __name__ == '__main__':
    unittest.main()
