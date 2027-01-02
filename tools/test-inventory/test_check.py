#!/usr/bin/env python3
"""`check.py` 自己的壞樣本：拿示範的規格與紀錄，一次弄壞一樣，都要不算數。`python3 tools/test-inventory/test_check.py`"""
import copy
import unittest

import check
import lib

ITEMS = {x['id']: x for x in lib.rows(lib.INVENTORY)}
SPEC = lib.load_spec((lib.SPECS / 'demo.toml').read_text())
RUNS = lib.rows(lib.PROOFS / 'demo.jsonl')
REL = str((lib.SPECS / 'demo.toml').relative_to(lib.REPO))


def sample(ident: str) -> tuple[dict, dict, dict]:
    p = next(p for p in SPEC['proofs'] if p['id'] == ident)
    m = SPEC['mutations'][p['mutation']]
    r = next(r for r in reversed(RUNS) if r['proof'] == ident and r['entry'] == lib.fingerprint(p, m))
    return copy.deepcopy(p), copy.deepcopy(m), copy.deepcopy(r)


class SpecTest(unittest.TestCase):
    def bad(self, ident: str, say: str, **change) -> None:
        p, m, _ = sample(ident)
        edit = change.pop('edit', None)
        for k, v in change.items():
            p.pop(k) if v is None else p.update({k: v})
        if edit:
            edit(m)
        found = check.spec_problems(p, m, ITEMS.get(p['test']))
        self.assertTrue(any(say in x for x in found), found)

    def test_good(self):
        for ident in ('ts-p1', 'ts-1', 'rs-4', 'rs-15', 's01-3a'):
            p, m, r = sample(ident)
            self.assertEqual(check.spec_problems(p, m, ITEMS[p['test']]) + check.run_problems(p, r), [], ident)

    def test_missing_fields(self):
        for k in ('origin', 'behavior', 'why', 'at'):
            self.bad('ts-1', f'沒寫 {k}', **{k: None})
        self.bad('ts-p1', '要寫 feature', feature=None)
        self.bad('s01-3a', '要有 probe', probe=None)
        self.bad('ts-1', '沒寫 how', edit=lambda m: m.pop('how'))
        self.bad('ts-1', '不在凍結名單', test='ts:沒有這一條')

    def test_origin(self):
        self.bad('ts-1', '沒有這一行', origin='docs/internals/session-log.md:99999')
        self.bad('ts-1', '沒有這一行', origin='docs/沒有.md:1')
        self.bad('ts-1', 'origin_note', origin='none')
        self.bad('ts-1', 'origin_note', origin='harness/apps/harness/src/forwarded-principal.test.ts:29')

    def test_line_must_be_an_assertion(self):
        self.bad('ts-2', '不是斷言', at='src/supervisor-request-gate.test.ts:66')
        self.bad('ts-6', '不是斷言', at_note=None)

    def test_mutation(self):
        self.bad('ts-1', '原文有 0 處', edit=lambda m: m['edits'][0].update(old='這裡沒有這句'))
        self.bad('ts-1', '改到測試自己', edit=lambda m: m['edits'][0].update(path='harness/apps/harness/src/forwarded-principal.test.ts', old='const bad = [\n      \'not-json\','))
        self.bad('rs-4', '改到測試自己', edit=lambda m: m['edits'][0].update(old='assert_eq!(parsed.pid, 42);'))
        self.bad('ts-p5', '字面值', edit=lambda m: m['edits'][0].update(new="if (mode !== 0o700 && directory !== '起不來') {"))


class RunTest(unittest.TestCase):
    def bad(self, ident: str, say: str, **change) -> None:
        p, _, r = sample(ident)
        r.update(change)
        found = check.run_problems(p, r)
        self.assertTrue(any(say in x for x in found), found)

    def test_runs(self):
        self.bad('ts-1', '改壞後是 passed', state='passed')
        self.bad('ts-1', '改壞後是 no-result', state='no-result')
        self.bad('ts-1', '沒改壞時不是綠的', control='failed')
        self.bad('ts-1', '預期紅在', at='src/forwarded-principal.test.ts:30')
        self.bad('rs-15', '斷言在別的地方', top='tests/supervisor.rs:425')
        self.bad('s01-3a', '說無效', state='failed')
        self.bad('s01-3a', '前後一樣', probe={'clean': 'x', 'mutated': 'x'})
        p, _, _ = sample('ts-1')
        self.assertIn('還沒照現在這份規格跑過', check.run_problems(p, None))

    def test_whole_family_red_is_common(self):
        p, _, r = sample('ts-p1')
        self.assertEqual(check.classify(p, r), '已證明')
        r['family']['red'] = r['family']['total']
        self.assertEqual(check.classify(p, r), '只證明共同行為')
        self.assertEqual(check.classify(p | {'scope': 'common'}, sample('ts-p1')[2]), '只證明共同行為')

    def test_commit_before_run(self):
        p, _, r = sample('ts-1')
        self.assertEqual(check.commit_problems(REL, 'demo', p, r), [])
        self.assertTrue(check.commit_problems(REL, 'demo', p, r | {'spec_commit': '0' * 40}))
        self.assertTrue(check.commit_problems(REL, 'demo', p, r | {'entry': 'x'}))
        later = lib.git('log', '-1', '--format=%H', '--', str((lib.PROOFS / 'demo.jsonl').relative_to(lib.REPO))).strip()
        self.assertTrue(check.commit_problems(REL, 'demo', p, r | {'spec_commit': later}))

    def test_history(self):
        self.assertEqual(check.history_problems('demo', RUNS, SPEC), [])
        self.assertTrue(check.history_problems('demo', RUNS[1:], SPEC))
        green = [r | {'state': 'passed'} if r['proof'] == 'ts-1' else r for r in RUNS]
        self.assertTrue(check.history_problems('demo', green, SPEC | {'notes': {}}))


if __name__ == '__main__':
    unittest.main()
