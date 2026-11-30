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


if __name__ == '__main__':
    unittest.main()
