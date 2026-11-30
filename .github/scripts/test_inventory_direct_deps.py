from __future__ import annotations

import copy
import json
import unittest

import inventory_direct_deps as mod


def committed() -> dict:
    return json.loads(mod.DATA.read_text(encoding='utf-8'))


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

    def test_found_status_needs_owner_and_source(self) -> None:
        data = committed()
        data['entries'][0]['owner'] = None
        self.assertTrue(any('標「查到」但沒有 owner' in e for e in mod.check(data)))

    def test_unknown_status_must_not_carry_an_owner(self) -> None:
        data = committed()
        data['entries'][0]['status'] = '未知'
        self.assertTrue(any('標「未知」卻有 owner' in e for e in mod.check(data)))

    def test_status_is_one_of_two_words(self) -> None:
        data = committed()
        data['entries'][0]['status'] = '大概是'
        self.assertTrue(any('status 要是' in e for e in mod.check(data)))

    def test_dev_only_dependency_does_not_ship(self) -> None:
        data = committed()
        typescript = next(e for e in data['entries'] if e['name'] == 'typescript')
        self.assertFalse(typescript['ships'])
        typescript['ships'] = True
        self.assertTrue(any('ships 判錯' in e for e in mod.check(data)))

    def test_unlisted_manifest_use_is_reported(self) -> None:
        data = committed()
        zod = next(e for e in data['entries'] if e['name'] == 'zod')
        zod['uses'].pop()
        self.assertTrue(any('uses 跟 manifest 不同' in e for e in mod.check(data)))

    def test_wrong_schema_is_reported(self) -> None:
        data = committed()
        data['schema'] = 2
        self.assertEqual(mod.check(data), ['schema 不是 1：2'])

    def test_workspace_packages_must_match_manifest_names(self) -> None:
        data = committed()
        data['workspace_packages'].pop()
        self.assertTrue(any('workspace_packages' in e for e in mod.check(data)))

    def test_duplicate_entry_is_reported(self) -> None:
        data = committed()
        data['entries'].append(copy.deepcopy(data['entries'][0]))
        key = (data['entries'][0]['ecosystem'], data['entries'][0]['name'])
        self.assertEqual(mod.check(data), [f'{key} 重複'])

    def test_found_status_needs_owner_source_too(self) -> None:
        data = committed()
        data['entries'][0]['owner_source'] = ''
        self.assertTrue(any('標「查到」但沒有 owner 或 owner_source' in e for e in mod.check(data)))

    def test_version_range_change_does_not_break_the_list(self) -> None:
        data = committed()
        zod = next(e for e in data['entries'] if e['name'] == 'zod')
        self.assertTrue(all(set(u) == {'manifest', 'section'} for u in zod['uses']))
        self.assertEqual(mod.check(data), [])

    def test_two_installed_versions_use_the_one_the_manifest_resolves_to(self) -> None:
        data = committed()
        protocol = next(e for e in data['entries'] if e['name'] == '@langchain/protocol')
        self.assertEqual(protocol['version'], '0.0.18')


if __name__ == '__main__':
    unittest.main()
