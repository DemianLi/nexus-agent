from __future__ import annotations

import copy
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import inventory_direct_deps as mod


def committed() -> dict:
    return json.loads(mod.DATA.read_text(encoding='utf-8'))


def named(data: dict, name: str) -> dict:
    return next(e for e in data['entries'] if e['name'] == name)


SPOILED = (
    ('查到卻沒有 owner', lambda d: d['entries'][0].update(owner=None), '標「查到」但沒有 owner'),
    ('查到卻沒有 owner_source', lambda d: d['entries'][0].update(owner_source=''), '標「查到」但沒有 owner 或 owner_source'),
    ('標「未知」', lambda d: d['entries'][0].update(status='未知'), '標「未知」'),
    ('status 不是那兩個詞', lambda d: d['entries'][0].update(status='大概是'), 'status 要是'),
    ('只在開發用的相依標成會出貨', lambda d: named(d, 'typescript').update(ships=True), 'ships 判錯'),
    ('少列一個用到它的 manifest', lambda d: named(d, 'zod')['uses'].pop(), 'uses 跟 manifest 不同'),
    ('workspace_packages 少一個', lambda d: d['workspace_packages'].pop(), 'workspace_packages'),
)


class InventoryTest(unittest.TestCase):
    def test_committed_list_matches_manifests(self) -> None:
        self.assertEqual(mod.check(committed()), [])

    def test_dropping_an_entry_is_reported(self) -> None:
        data = committed()
        gone = data['entries'].pop(0)
        errors = mod.check(data)
        self.assertEqual(errors, [f"漏了直接相依 {(gone['ecosystem'], gone['name'])}"])

    def test_extra_entry_is_reported(self) -> None:
        data = committed()
        extra = copy.deepcopy(data['entries'][0])
        extra['name'] = 'not-in-any-manifest'
        data['entries'].append(extra)
        self.assertEqual(mod.check(data), [f"清單有、manifest 沒有：{(extra['ecosystem'], extra['name'])}"])

    def test_unknown_status_is_reported(self) -> None:
        data = committed()
        row = data['entries'][0]
        row.update(status='未知', owner=None, owner_source=None)
        errors = mod.check(data)
        self.assertEqual(len(errors), 1)
        self.assertTrue(errors[0].startswith(f"{(row['ecosystem'], row['name'])} 標「未知」"))

    def test_dev_only_dependency_does_not_ship(self) -> None:
        self.assertFalse(named(committed(), 'typescript')['ships'])

    def test_one_wrong_field_is_reported(self) -> None:
        for case, spoil, message in SPOILED:
            with self.subTest(case):
                data = committed()
                spoil(data)
                self.assertTrue(any(message in e for e in mod.check(data)))

    def test_wrong_schema_is_reported(self) -> None:
        data = committed()
        data['schema'] = 2
        self.assertEqual(mod.check(data), ['schema 不是 1：2'])

    def test_duplicate_entry_is_reported(self) -> None:
        data = committed()
        data['entries'].append(copy.deepcopy(data['entries'][0]))
        key = (data['entries'][0]['ecosystem'], data['entries'][0]['name'])
        self.assertEqual(mod.check(data), [f'{key} 重複'])


def write_json(path: Path, value: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value), encoding='utf-8')


class FakeTree:
    def __init__(self, test: unittest.TestCase) -> None:
        tmp = tempfile.TemporaryDirectory()
        test.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        write_json(self.root / 'web/package.json', {'name': '@nexus/web'})
        write_json(self.root / 'harness/apps/a/package.json', {'name': '@nexus/a', 'dependencies': {'left-pad': '^1.0.0'}})
        write_json(self.root / 'harness/packages/b/package.json', {'name': '@nexus/b', 'dependencies': {'left-pad': '^1.0.0'}})
        (self.root / 'harness/native/sandbox-spawner').mkdir(parents=True)
        (self.root / 'harness/native/sandbox-spawner/Cargo.lock').write_text('[[package]]\nname = "x"\nversion = "0.0.0"\n', encoding='utf-8')
        self.install('harness/apps/a', '1.0.0')
        self.install('harness/packages/b', '1.2.0')
        for patcher in (
            mock.patch.object(mod, 'ROOT', self.root),
            mock.patch.object(mod, 'DATA', self.root / 'docs/ownership/direct-deps.json'),
            mock.patch.object(mod, 'README', self.root / 'docs/ownership/README.md'),
        ):
            patcher.start()
            test.addCleanup(patcher.stop)

    def install(self, package_dir: str, version: str) -> None:
        manifest = {'name': 'left-pad', 'version': version, 'license': 'MIT', 'repository': 'github:stevemao/left-pad'}
        write_json(self.root / package_dir / 'node_modules/left-pad/package.json', manifest)

    def edit(self, package_dir: str, change: dict) -> None:
        path = self.root / package_dir / 'package.json'
        write_json(path, json.loads(path.read_text(encoding='utf-8')) | change)


class FakeTreeTest(unittest.TestCase):
    def test_version_comes_from_what_each_manifest_resolves_to(self) -> None:
        FakeTree(self)
        entry = next(e for e in mod.build()['entries'] if e['name'] == 'left-pad')
        self.assertEqual(entry['version'], '1.0.0, 1.2.0')

    def test_version_range_change_does_not_break_the_list(self) -> None:
        tree = FakeTree(self)
        data = mod.build()
        self.assertEqual(mod.check(data), [])
        tree.edit('harness/apps/a', {'dependencies': {'left-pad': '^2.0.0'}})
        self.assertEqual(mod.check(data), [])

    def test_moving_a_dependency_to_dev_breaks_the_list(self) -> None:
        tree = FakeTree(self)
        data = mod.build()
        tree.edit('harness/apps/a', {'dependencies': {}, 'devDependencies': {'left-pad': '^1.0.0'}})
        tree.edit('harness/packages/b', {'dependencies': {}, 'devDependencies': {'left-pad': '^1.0.0'}})
        errors = mod.check(data)
        self.assertTrue(any('uses 跟 manifest 不同' in e for e in errors))
        self.assertTrue(any('ships 判錯' in e for e in errors))


class ReadmeTest(unittest.TestCase):
    def test_committed_readme_matches_the_json(self) -> None:
        self.assertEqual(mod.readme_errors(committed(), mod.README.read_text(encoding='utf-8')), [])

    def test_hand_edited_version_in_readme_is_reported(self) -> None:
        text = mod.README.read_text(encoding='utf-8').replace('| `@langchain/core` | 1.2.9 |', '| `@langchain/core` | 1.2.10 |')
        self.assertEqual(mod.readme_errors(committed(), text), ['README 的 direct-deps:npm-ship 跟 direct-deps.json 不同，跑 --write'])

    def test_missing_marker_is_reported(self) -> None:
        text = mod.README.read_text(encoding='utf-8').replace('<!-- direct-deps:rust:begin -->', '')
        self.assertEqual(mod.readme_errors(committed(), text), ['README 缺 direct-deps:rust 這一塊'])

    def test_sync_rewrites_a_stale_table(self) -> None:
        text = mod.README.read_text(encoding='utf-8').replace('| `@langchain/core` | 1.2.9 |', '| `@langchain/core` | 1.2.10 |')
        self.assertEqual(mod.readme_errors(committed(), mod.sync_readme(committed(), text)), [])


if __name__ == '__main__':
    unittest.main()
