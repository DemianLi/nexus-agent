"""lockfile 年齡檢查（#1545）的單元紅燈，以及釘住 `pnpm-workspace.yaml` 與根 `package.json` 的供應鏈設定。

在 static 跑（`python3 -m unittest discover -s .github/scripts`）。不連網：registry 一律用注入的 fetch。
"""

from __future__ import annotations

import json
import re
import unittest
from datetime import datetime, timedelta, timezone

from check_lockfile_age import ROOT, Policy, check, lockfile_packages, read_policy

NOW = datetime(2026, 10, 19, 12, 0, tzinfo=timezone.utc)
DAY = Policy(1440, frozenset())


def lock(packages: list[str], importer_spec: str = '^1.0.0') -> str:
    """最小的 lockfile v9：一個 importer、`packages` 與 `snapshots` 各列一次。"""
    body = [
        "lockfileVersion: '9.0'",
        '',
        'importers:',
        '',
        '  .:',
        '    dependencies:',
        '      old:',
        f'        specifier: {importer_spec}',
        '        version: 1.0.0',
        '',
        'packages:',
        '',
    ]
    for key in packages:
        body += [f'  {key}:', '    resolution: {integrity: sha512-x}', '']
    body += ['snapshots:', '']
    for key in packages:
        body += [f'  {key}: {{}}', '']
    return '\n'.join(body)


class CountingFetch:
    """注入的 registry：記下被問了哪些套件，回 `time`。"""

    def __init__(self, times: dict[str, dict[str, str]]) -> None:
        self.times = times
        self.calls: list[str] = []

    def __call__(self, name: str) -> dict:
        self.calls.append(name)
        if name not in self.times:
            raise OSError(f'404 {name}')
        return {'name': name, 'time': self.times[name]}


def iso(delta: timedelta) -> str:
    return (NOW - delta).strftime('%Y-%m-%dT%H:%M:%S.000Z')


BASE = lock(['old@1.0.0'])


class LockfileAge(unittest.TestCase):
    def test_new_version_ten_minutes_old_fails(self) -> None:
        fetch = CountingFetch({'fresh': {'1.0.0': iso(timedelta(minutes=10))}})
        checked, findings = check(BASE, lock(['old@1.0.0', 'fresh@1.0.0']), DAY, NOW, fetch)
        self.assertEqual(checked, [('fresh', '1.0.0')])
        self.assertEqual([(f.name, f.version) for f in findings], [('fresh', '1.0.0')])
        self.assertIn('未滿 1440 分鐘', findings[0].reason)
        self.assertEqual(fetch.calls, ['fresh'])

    def test_new_version_older_than_threshold_passes(self) -> None:
        fetch = CountingFetch({'ripe': {'1.0.0': iso(timedelta(days=2))}})
        checked, findings = check(BASE, lock(['old@1.0.0', 'ripe@1.0.0']), DAY, NOW, fetch)
        self.assertEqual(checked, [('ripe', '1.0.0')])
        self.assertEqual(findings, [])

    def test_boundary_is_strictly_younger(self) -> None:
        # 剛好滿 1440 分鐘算合格（pnpm 也是「早於 now - minimumReleaseAge」才收），差一分鐘不合格。
        fetch = CountingFetch({'edge': {'1.0.0': iso(timedelta(minutes=1440)), '1.0.1': iso(timedelta(minutes=1439))}})
        _, findings = check(BASE, lock(['old@1.0.0', 'edge@1.0.0', 'edge@1.0.1']), DAY, NOW, fetch)
        self.assertEqual([(f.name, f.version) for f in findings], [('edge', '1.0.1')])

    def test_exact_exclude_passes_without_request(self) -> None:
        fetch = CountingFetch({'fresh': {'1.0.0': iso(timedelta(minutes=10))}})
        policy = Policy(1440, frozenset({'fresh@1.0.0'}))
        checked, findings = check(BASE, lock(['old@1.0.0', 'fresh@1.0.0']), policy, NOW, fetch)
        self.assertEqual((checked, findings, fetch.calls), ([], [], []))

    def test_exclude_is_per_version(self) -> None:
        fetch = CountingFetch({'fresh': {'1.0.1': iso(timedelta(minutes=10))}})
        policy = Policy(1440, frozenset({'fresh@1.0.0'}))
        _, findings = check(BASE, lock(['old@1.0.0', 'fresh@1.0.1']), policy, NOW, fetch)
        self.assertEqual([(f.name, f.version) for f in findings], [('fresh', '1.0.1')])

    def test_version_union_exclude(self) -> None:
        fetch = CountingFetch({})
        policy = Policy(1440, frozenset({'@scope/pkg@1.0.0||1.0.0-linux-x64'}))
        checked, findings = check(BASE, lock(['old@1.0.0', "'@scope/pkg@1.0.0'", "'@scope/pkg@1.0.0-linux-x64'"]), policy, NOW, fetch)
        self.assertEqual((checked, findings, fetch.calls), ([], [], []))

    def test_importers_only_change_sends_no_request(self) -> None:
        fetch = CountingFetch({})
        checked, findings = check(BASE, lock(['old@1.0.0'], importer_spec='~1.0.0'), DAY, NOW, fetch)
        self.assertEqual((checked, findings, fetch.calls), ([], [], []))

    def test_unchanged_lockfile_sends_no_request(self) -> None:
        fetch = CountingFetch({})
        self.assertEqual(check(BASE, BASE, DAY, NOW, fetch), ([], []))
        self.assertEqual(fetch.calls, [])

    def test_removed_package_is_not_checked(self) -> None:
        fetch = CountingFetch({})
        self.assertEqual(check(lock(['old@1.0.0', 'gone@2.0.0']), BASE, DAY, NOW, fetch), ([], []))
        self.assertEqual(fetch.calls, [])

    def test_registry_error_fails_closed(self) -> None:
        fetch = CountingFetch({})
        _, findings = check(BASE, lock(['old@1.0.0', 'missing@1.0.0']), DAY, NOW, fetch)
        self.assertEqual(len(findings), 1)
        self.assertIn('查不到 registry', findings[0].reason)

    def test_missing_time_fails_closed(self) -> None:
        fetch = CountingFetch({'notime': {'0.9.0': iso(timedelta(days=9))}})
        _, findings = check(BASE, lock(['old@1.0.0', 'notime@1.0.0']), DAY, NOW, fetch)
        self.assertIn('沒有這個版本的發布時間', findings[0].reason)

    def test_no_base_lockfile_checks_everything(self) -> None:
        fetch = CountingFetch({'old': {'1.0.0': iso(timedelta(days=9))}})
        checked, findings = check(None, BASE, DAY, NOW, fetch)
        self.assertEqual((checked, findings), ([('old', '1.0.0')], []))

    def test_one_request_per_package_name(self) -> None:
        fetch = CountingFetch({'multi': {'1.0.0': iso(timedelta(days=3)), '2.0.0': iso(timedelta(days=3))}})
        check(BASE, lock(['old@1.0.0', 'multi@1.0.0', 'multi@2.0.0']), DAY, NOW, fetch)
        self.assertEqual(fetch.calls, ['multi'])

    def test_scoped_and_quoted_keys(self) -> None:
        self.assertEqual(
            lockfile_packages(lock(["'@types/node@22.19.0'", 'esbuild@0.28.2'])),
            {('@types/node', '22.19.0'), ('esbuild', '0.28.2')},
        )


class Policy_(unittest.TestCase):
    def test_reads_scalar_and_block_list(self) -> None:
        text = "minimumReleaseAge: 1440\nminimumReleaseAgeExclude:\n  # 理由\n  - 'a@1.0.0'\n  - b@2.0.0||2.0.1\nstrictDepBuilds: true\n"
        self.assertEqual(read_policy(text), Policy(1440, frozenset({'a@1.0.0', 'b@2.0.0||2.0.1'})))

    def test_bare_name_exclude_is_rejected(self) -> None:
        with self.assertRaisesRegex(ValueError, '只收精確版本'):
            read_policy('minimumReleaseAge: 1440\nminimumReleaseAgeExclude:\n  - lodash\n')
        with self.assertRaisesRegex(ValueError, '只收精確版本'):
            read_policy('minimumReleaseAge: 1440\nminimumReleaseAgeExclude:\n  - lodash@^4\n')

    def test_missing_threshold_is_an_error(self) -> None:
        with self.assertRaisesRegex(ValueError, '沒有 minimumReleaseAge'):
            read_policy('strictDepBuilds: true\n')


REVIEWED_TOP_LEVEL_KEYS = frozenset(
    {
        'packages',
        'strictPeerDependencies',
        'minimumReleaseAge',
        'minimumReleaseAgeExclude',
        'strictDepBuilds',
        'allowBuilds',
        'overrides',
        'patchedDependencies',
        'verifyDepsBeforeRun',
        'permissions',
    }
)
PLAIN_TOP_LEVEL_LINE = re.compile(r"""(?:([A-Za-z][A-Za-z0-9]*)|'([^'\\]*)'|"([^"\\]*)")\s*:(\s+\S.*)?$""")
ALLOWED_PACKAGE_LINE = re.compile(r"""  (?!['"]?(?:rules|unused)['"]?:)('[^']+'|"[^"\\]+"|[A-Za-z0-9@][^\s:{]*):$""")
ALLOWED_SKILLS_LINE = re.compile(r' {4}skills:( true| false| \[[^\[\]{}:]*\])?$')
ALLOWED_SKILL_ITEM = re.compile(r' {4,}- [^{}:]+$')


def top_level_key(match: re.Match[str] | None) -> str | None:
    return next((name for name in match.groups()[:3] if name is not None), None) if match else None


def unreviewed_workspace_lines(workspace: str) -> list[str]:
    bad: list[str] = []
    top_key = None
    in_skills_list = False
    for line in re.split(r'\r\n|\r|\n', workspace):
        text = re.sub(r'\s+#.*$', '', line).rstrip()
        if not text or text.lstrip().startswith('#'):
            continue
        if not text.startswith(' '):
            match = PLAIN_TOP_LEVEL_LINE.match(text)
            top_key = top_level_key(match)
            in_skills_list = False
            if top_key not in REVIEWED_TOP_LEVEL_KEYS or (top_key == 'permissions' and match.group(4)):
                bad.append(line)
            continue
        if top_key is None:
            bad.append(line)
            continue
        if top_key != 'permissions':
            continue
        if in_skills_list and ALLOWED_SKILL_ITEM.match(text):
            continue
        in_skills_list = False
        if ALLOWED_PACKAGE_LINE.match(text):
            continue
        skills = ALLOWED_SKILLS_LINE.match(text)
        if skills:
            in_skills_list = skills.group(1) is None
            continue
        bad.append(line)
    return bad


def duplicate_workspace_keys(workspace: str) -> list[str]:
    seen: dict[str, list[int]] = {}
    top_key = None
    for number, line in enumerate(re.split(r'\r\n|\r|\n', workspace), 1):
        text = re.sub(r'\s+#.*$', '', line).rstrip()
        if not text or text.lstrip().startswith('#'):
            continue
        if not text.startswith(' '):
            match = PLAIN_TOP_LEVEL_LINE.match(text)
            top_key = top_level_key(match)
            if top_key is not None:
                seen.setdefault(top_key, []).append(number)
        elif top_key == 'allowBuilds':
            name = text.split(':', 1)[0].strip().strip('\'"')
            seen.setdefault(f'allowBuilds.{name}', []).append(number)
    return [f'{key}（第 {"、".join(map(str, numbers))} 行）' for key, numbers in seen.items() if len(numbers) > 1]


class DuplicateKeys(unittest.TestCase):
    def test_duplicate_top_level_key_is_reported_with_lines(self) -> None:
        for again in ('strictDepBuilds', "'strictDepBuilds'", '"strictDepBuilds"'):
            with self.subTest(again=again):
                workspace = f'strictDepBuilds: true\n# 說明\n\n{again}: false  # 蓋掉\n'
                self.assertEqual(duplicate_workspace_keys(workspace), ['strictDepBuilds（第 1、4 行）'])
        self.assertEqual(
            duplicate_workspace_keys('allowBuilds:\n  esbuild: true\nallowBuilds:\n  sharp: true\n'),
            ['allowBuilds（第 1、3 行）'],
        )

    def test_duplicate_allow_builds_package_is_reported_with_lines(self) -> None:
        for again in ('esbuild', "'esbuild'", '"esbuild"'):
            with self.subTest(again=again):
                workspace = f'allowBuilds:\n  esbuild: true\n  # 說明\n  {again}: false\n'
                self.assertEqual(duplicate_workspace_keys(workspace), ['allowBuilds.esbuild（第 2、4 行）'])

    def test_column_zero_comment_does_not_hide_duplicate_allow_builds_package(self) -> None:
        workspace = 'allowBuilds:\n  esbuild: true\n# 說明\n  esbuild: false\n'
        self.assertEqual(duplicate_workspace_keys(workspace), ['allowBuilds.esbuild（第 2、4 行）'])

    def test_same_name_under_different_blocks_passes(self) -> None:
        workspace = "allowBuilds:\n  esbuild: true\noverrides:\n  esbuild: '1'\n"
        self.assertEqual(duplicate_workspace_keys(workspace), [])


class Permissions(unittest.TestCase):
    PACKAGE = "permissions:\n  '@scope/pkg':\n"

    def assert_rejected(self, workspace: str, line: str) -> None:
        self.assertIn(line, unreviewed_workspace_lines(workspace))

    def test_skills_values_pass(self) -> None:
        for value in (' false', ' true', ' [guide, migrate]', '\n      - guide\n      - migrate', '\n    - guide'):
            with self.subTest(value=value):
                self.assertEqual(unreviewed_workspace_lines(f'{self.PACKAGE}    skills:{value}\n'), [])

    def test_no_permissions_passes(self) -> None:
        self.assertEqual(unreviewed_workspace_lines('allowBuilds:\n  esbuild: true\n'), [])

    def test_lines_after_the_block_are_not_read(self) -> None:
        self.assertEqual(unreviewed_workspace_lines(self.PACKAGE + '    skills: false\nallowBuilds:\n  esbuild: true\n'), [])

    def test_build_next_to_skills_is_rejected(self) -> None:
        self.assert_rejected(self.PACKAGE + '    skills: false\n    build: true\n', '    build: true')

    def test_other_key_is_rejected(self) -> None:
        self.assert_rejected(self.PACKAGE + '    scripts: true\n', '    scripts: true')

    def test_inline_package_mapping_is_rejected(self) -> None:
        self.assert_rejected("permissions:\n  'native': {build: true}\n", "  'native': {build: true}")

    def test_inline_permissions_mapping_is_rejected(self) -> None:
        self.assert_rejected('permissions: {native: {build: true}}\n', 'permissions: {native: {build: true}}')

    def test_grouped_rules_form_is_rejected(self) -> None:
        self.assert_rejected('permissions:\n  rules:\n    native:\n      build: true\n', '      build: true')
        self.assert_rejected('permissions:\n  rules:\n    skills: {build: true}\n', '    skills: {build: true}')
        self.assert_rejected('permissions:\n  rules:\n    skills:\n      build: true\n', '      build: true')

    def test_grouped_or_escaped_package_key_is_rejected(self) -> None:
        for key in ('rules', "'rules'", 'unused', '"\\u0072ules"'):
            for value in (' true', ' [build]', '\n      - build'):
                with self.subTest(key=key, value=value):
                    self.assert_rejected(f'permissions:\n  {key}:\n    skills:{value}\n', f'  {key}:')

    def test_commented_or_quoted_key_is_still_read(self) -> None:
        for head in ('permissions:  # 說明', "'permissions':", '"permissions" :'):
            with self.subTest(head=head):
                self.assert_rejected(f'{head}\n  native:\n    build: true\n', '    build: true')

    def test_top_level_line_other_than_plain_key_is_rejected(self) -> None:
        nested = '\n  native:\n    build: true\n'
        cases = {
            '雙引號跳脫鍵': ('"\\u0070ermissions":' + nested, '"\\u0070ermissions":'),
            '顯式鍵': ('? permissions\n: native:\n    build: true\n', '? permissions'),
            'BOM': ('\ufeffpermissions:' + nested, '\ufeffpermissions:'),
            '整份 flow': ('{permissions: {native: {build: true}}}\n', '{permissions: {native: {build: true}}}'),
            '合併鍵': ('<<: *a\n', '<<: *a'),
            '文件標記': ('--- {permissions: {native: {build: true}}}\n', '--- {permissions: {native: {build: true}}}'),
        }
        for name, (workspace, line) in cases.items():
            with self.subTest(name=name):
                self.assert_rejected(workspace, line)

    def test_unreviewed_top_level_key_is_rejected(self) -> None:
        for key in ('dangerouslyAllowAllBuilds', "'dangerouslyAllowAllBuilds'", '"dangerouslyAllowAllBuilds"'):
            for value in ('true', 'false'):
                line = f'{key}: {value}'
                with self.subTest(line=line):
                    self.assert_rejected(f'allowBuilds:\n  esbuild: true\n{line}\n', line)

    def test_indented_root_is_rejected(self) -> None:
        self.assert_rejected('  permissions:\n    native:\n      build: true\n', '  permissions:')

    def test_unicode_line_separator_does_not_end_the_block(self) -> None:
        self.assert_rejected(self.PACKAGE + '    skills: false  # a\u2028b:\n    build: true\n', '    build: true')

    def test_list_item_outside_skills_is_rejected(self) -> None:
        self.assert_rejected(self.PACKAGE + '    - build\n', '    - build')
        self.assert_rejected(self.PACKAGE + '    skills: false\n    - build\n', '    - build')

    def test_comment_inside_the_block_does_not_end_it(self) -> None:
        workspace = self.PACKAGE + '# 說明\n\n    build: true\n'
        self.assertEqual(unreviewed_workspace_lines(workspace), ['    build: true'])


class SupplyChainSettings(unittest.TestCase):
    """驗收 1：拿掉任何一個設定都要紅。"""

    def setUp(self) -> None:
        self.workspace = (ROOT / 'pnpm-workspace.yaml').read_text(encoding='utf-8')

    def top_level(self, key: str) -> str | None:
        for line in self.workspace.splitlines():
            if line.startswith(f'{key}:'):
                return line.split(':', 1)[1].split('#', 1)[0].strip()
        return None

    def test_release_age_is_one_day(self) -> None:
        self.assertEqual(read_policy(self.workspace).minutes, 1440)

    def test_strict_dep_builds(self) -> None:
        self.assertEqual(self.top_level('strictDepBuilds'), 'true')

    def test_allow_builds_is_the_reviewed_set(self) -> None:
        # 新增一項要先審過它的 install script，再改這裡與 pnpm-workspace.yaml 的理由註解。
        lines = self.workspace.splitlines()
        start = lines.index('allowBuilds:')
        entries = {}
        for line in lines[start + 1 :]:
            if line.strip().startswith('#') or not line.strip():
                continue
            if not line.startswith('  '):
                break
            key, value = line.strip().split(':', 1)
            entries[key.strip("'\"")] = value.strip()
        self.assertEqual(entries, {'esbuild': 'true'})

    def test_only_reviewed_top_level_keys_and_skills_only_permissions(self) -> None:
        self.assertEqual(unreviewed_workspace_lines(self.workspace), [], '新增頂層鍵要先看它放寬了什麼，再加進白名單')

    def test_no_duplicate_keys(self) -> None:
        self.assertEqual(duplicate_workspace_keys(self.workspace), [], '同一個鍵只能寫一次；上面幾條只讀第一次出現的位置')

    def test_root_manifest_has_no_only_built_dependencies(self) -> None:
        manifest = json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))
        self.assertNotIn('onlyBuiltDependencies', manifest.get('pnpm', {}))
        self.assertNotIn('neverBuiltDependencies', manifest.get('pnpm', {}))


if __name__ == '__main__':
    unittest.main()
