#!/usr/bin/env python3
"""`check.py` 自己的壞樣本：拿示範的規格與紀錄，一次弄壞一樣，都要不算數。`python3 tools/test-inventory/test_check.py`"""
import copy
import subprocess
import tempfile
import unittest
from pathlib import Path

import check
import lib
import origins

ITEMS = {x['id']: x for x in lib.rows(lib.INVENTORY)}
SPEC = lib.load_spec((lib.SPECS / 'demo.toml').read_text())
RUNS = lib.rows(lib.PROOFS / 'demo.jsonl')
REL = str((lib.SPECS / 'demo.toml').relative_to(lib.REPO))

KIN = [f'ts:src/peer-socket-auth.test.ts > openPeerSocketAuth > 權限 {mode}：起不來' for mode in (488, 504)]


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
        found = check.spec_problems(p, m, ITEMS.get(p['test']), ITEMS)
        self.assertTrue(any(say in x for x in found), found)

    def test_good(self):
        for ident in ('ts-p1', 'ts-p4', 'ts-1', 'rs-4', 'rs-15', 's01-3a', 's01-3c'):
            p, m, r = sample(ident)
            self.assertEqual(check.spec_problems(p, m, ITEMS[p['test']], ITEMS) + check.run_problems(p, r), [], ident)

    def test_missing_fields(self):
        for k in ('origin', 'behavior', 'why', 'at', 'asserts', 'proved'):
            self.bad('ts-1', f'沒寫 {k}', **{k: None})
        self.bad('ts-p1', '要寫 feature', feature=None)
        self.bad('s01-3a', '要有 probe', probe=None)
        self.bad('ts-1', '沒寫 asserts', rows='五筆')
        self.bad('s01-3a', '沒寫 features', features=None)
        self.bad('s01-3a', '不在 features 裡', feature='參數是空字串')
        self.bad('s01-3c', '沒寫 at', at=None)
        self.bad('ts-1', '沒寫 how', edit=lambda m: m.pop('how'))
        self.bad('ts-1', '不在凍結名單', test='ts:沒有這一條')

    def test_also_red(self):
        other = ITEMS[KIN[1]]['id']
        self.bad('ts-p4', 'also_red_why', also_red=[other])
        self.bad('ts-p4', '不是同一個宣告', also_red=[sample('ts-p4')[0]['test']], also_red_why='x')
        self.bad('ts-p4', '不是同一個宣告', also_red=[sample('ts-1')[0]['test']], also_red_why='x')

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
        self.bad('s01-3a', '說改壞後還是綠的', state='failed')
        self.bad('s01-3a', '前後一樣', probe={'clean': 'x', 'mutated': 'x'})
        self.bad('s01-3c', '改壞後是 passed', state='passed')
        self.bad('s01-3c', '只有它紅', family={'red': 1, 'total': 102, 'cases': []})
        p, _, _ = sample('ts-1')
        self.assertIn('還沒照現在這份規格跑過', check.run_problems(p, None))

    def test_whole_family_red_is_common(self):
        p, _, r = sample('ts-p1')
        self.assertEqual(check.classify(p, r), '已證明')
        r['family']['red'] = r['family']['total']
        self.assertEqual(check.classify(p, r), '只證明共同行為')
        self.assertEqual(check.classify(p | {'scope': 'common'}, sample('ts-p1')[2]), '只證明共同行為')

    def test_other_red_cases_must_be_declared(self):
        both = {'red': 2, 'total': 5, 'cases': KIN}
        self.bad('ts-p4', f'also_red 沒寫：{KIN[1]}', family=both)
        self.bad('ts-p4', '沒有是哪幾條', family={'red': 2, 'total': 5})
        p, _, r = sample('ts-p4')
        said = p | {'also_red': [KIN[1]]}
        self.assertEqual(check.run_problems(said, r | {'family': both}), [])
        self.assertTrue(any('實際沒紅' in x for x in check.run_problems(said, r)))
        # 第三段的那一次：0o770 也紅，當時放行了。
        first = next(x for x in RUNS if x['proof'] == 'ts-p4')
        self.assertEqual(first['family']['red'], 2)
        self.assertTrue(any('沒有是哪幾條' in x for x in check.run_problems(p, first)))

    def test_common_only_needs_every_part(self):
        parts = {i: (sample(i)[0], []) for i in ('s01-3a', 's01-3b', 's01-3c')}

        def bad(say: str, **change) -> None:
            claims = [v for v in (parts | change).values() if v]
            found = check.common_only_problems(claims)
            self.assertTrue(any(say in x for x in found), found)

        self.assertEqual(check.common_only_problems(list(parts.values())), [])
        bad('少了這個特徵改壞還是綠的證據：參數是 null', **{'s01-3b': None})
        bad('少了共同的行為', **{'s01-3c': None})
        bad('s01-3a：改壞後是 x', **{'s01-3a': (parts['s01-3a'][0], ['改壞後是 x'])})
        bad('不能混著別的結論', **{'s01-3b': (parts['s01-3b'][0] | {'verdict': 'ineffective'}, [])})
        bad('features 要一樣', **{'s01-3c': (parts['s01-3c'][0] | {'features': ['參數是 null']}, [])})
        bad('不能共用同一處', **{'s01-3b': (parts['s01-3b'][0] | {'mutation': parts['s01-3a'][0]['mutation']}, [])})

    def test_counts_do_not_force_a_rerun(self):
        p, m, _ = sample('ts-1')
        self.assertEqual(lib.fingerprint(p | {'asserts': 9, 'rows': 9, 'proved': 'x'}, m), lib.fingerprint(p, m))
        self.assertNotEqual(lib.fingerprint(p | {'also_red': ['x']}, m), lib.fingerprint(p, m))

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


class RustWhereTest(unittest.TestCase):
    """回溯的路徑從 package 那一層算，panic 那一行從 workspace 算：都要換成同一種。"""
    ROOT = lib.Path('/r')
    SECTION = '''
thread 'a::b' (12) panicked at {at}:434:9:
等不到
stack backtrace:
   0: std::panicking::begin
             at /rustc/abc/library/std/src/panicking.rs:1:2
   1: nexus::pump
             at ./{frame}:434:9
   2: nexus::test
             at ./{frame}:858:9
'''

    def stacks(self, at: str, frame: str, package: str) -> list[str]:
        found = lib.panics_of(self.SECTION.format(at=at, frame=frame), self.ROOT, self.ROOT / lib.CRATE / package)
        return found[0]['stacks']

    def test_member_package(self):
        self.assertEqual(self.stacks('host/src/x.rs', 'src/x.rs', 'host'), ['host/src/x.rs:434', 'host/src/x.rs:858'])

    def test_root_package(self):
        self.assertEqual(self.stacks('src/x.rs', 'src/x.rs', ''), ['src/x.rs:434', 'src/x.rs:858'])

    def test_should_panic_did_not(self):
        section = 'note: test did not panic as expected at src/supervisor/mod.rs:4184:8\n'
        found = lib.panics_of(section, self.ROOT, self.ROOT / lib.CRATE)
        self.assertEqual([x['stacks'] for x in found], [['src/supervisor/mod.rs:4184']])


class OriginsTest(unittest.TestCase):
    def test_marks_origins_without_text(self):
        real, check.frozen = check.frozen, lambda _path: '/**\n * 關機時收掉\n */\n}\n'
        self.addCleanup(setattr, check, 'frozen', real)
        spec = {'proof': [{'id': i, 'behavior': 'b', 'origin': o} for i, o in (('a', 'x.ts:1'), ('b', 'x.ts:2'), ('c', 'x.ts:4'), ('d', 'none'))]}
        self.assertEqual([empty for empty, _ in origins.rows(spec)], [True, False, True, False])


class ResetTreeTest(unittest.TestCase):
    def test_puts_back_what_a_killed_run_left_behind(self):
        with tempfile.TemporaryDirectory() as tmp:
            source, root = Path(tmp, 'source'), Path(tmp, 'copy')
            for top in (source, root):
                (top / 'src').mkdir(parents=True)
                (top / 'src/a.rs').write_text('好的')
                (top / 'same').write_text('一樣')
            subprocess.run('git init -q && git add .', shell=True, cwd=source, check=True)
            (root / 'src/a.rs').write_text('改壞的')
            (root / 'built').write_text('編譯產物')
            kept = (root / 'same').stat().st_mtime_ns
            self.assertEqual(lib.reset_tree(source, root), ['src/a.rs'])
            self.assertEqual((root / 'src/a.rs').read_text(), '好的')
            self.assertEqual((root / 'same').stat().st_mtime_ns, kept)
            self.assertTrue((root / 'built').exists())
            self.assertEqual(lib.reset_tree(source, root), [])


if __name__ == '__main__':
    unittest.main()
