#!/usr/bin/env python3
"""第二段的專門改壞（#4827）：照測試要守的行為各改壞一次，跑第 1 批測試，寫 results/stage2-targeted.jsonl。

跟 run.py 的差別：一處改壞可以動好幾個檔（含已提交的資料檔），也可以改完再重生資料檔。一樣只改 `--copies`
底下的副本，跑完逐位元組還原；已在結果檔裡的 id 會跳過。每一處寫明對到哪條測試（`test`），`hit` 是那條有沒有紅。
"""
from __future__ import annotations

import argparse
import json
import shutil
import time
from pathlib import Path

import run

APP = 'harness/apps/harness/src/'
CORE = 'harness/packages/nexus-core/src/'
BRIDGE = 'harness/packages/nexus-host-bridge/src/'
SPAWNER = 'harness/native/sandbox-spawner/'
HOST = SPAWNER + 'host/src/'
GENERATED = [CORE + 'known-event-types.ts', *(SPAWNER + f'session-log-{x}.json' for x in
                                            ('spec', 'closers-vectors', 'closers-table'))]

CLOSERS = 'session-log-closers-vectors.test.ts › 和 Rust 補結共用的向量 › '
DURABILITY = 'session-log-durability.test.ts › '
READ = 'session-log-vectors.test.ts › 讀盤判定向量 › '
PROTOCOL = 'lib.rs › pair_protocol::tests::'
AGAIN = '：補完再算一次是空的'

TABLE_SLOTS = CLOSERS + '展開表每一種事件、每一個欄位都還在（縮表後重生也要紅）'
TABLE_OMIT = CLOSERS + '展開表裡沒有省略不掉的缺欄位記號'
LIMITS = PROTOCOL + 'limits_and_version_match_the_vector_file'
REJECTS = PROTOCOL + 'reject_codes_match_the_vector_file'
FRAMES = PROTOCOL + 'invalid_frames_are_errors_or_wait_for_more'
DUPLICATES = PROTOCOL + 'duplicate_keys_decode_to_the_last_one'
DECIMAL = PROTOCOL + 'an_integer_written_as_a_decimal_is_not_an_id'
USAGE = 'pair_leaf.rs › 拒絕探針的第三個參數打錯就以_2_退出'
OLDEST = 'pair.rs › refused_connections_beyond_the_cap_push_out_the_oldest'
NO_FD = 'pair_fds.rs › a_connection_that_cannot_be_duplicated_is_closed_and_reported'

# 最外層的物件有重複的鍵時取前者。
FIRST_WINS = '''pub fn parse(input: &[u8]) -> Result<Value, JsonError> {
    let mut parts: Vec<Vec<u8>> = vec![Vec::new()];
    let (mut level, mut quoted, mut escaped) = (0, false, false);
    for &b in input {
        let inside = quoted;
        if escaped {
            escaped = false;
        } else if quoted {
            escaped = b == b'\\\\';
            quoted = b != b'"';
        } else {
            quoted = b == b'"';
            level += i32::from(b == b'{' || b == b'[') - i32::from(b == b'}' || b == b']');
        }
        if !inside && b == b',' && level == 1 {
            parts.push(Vec::new());
        } else if let Some(last) = parts.last_mut() {
            last.push(b);
        }
    }
    let key = |part: &Vec<u8>| {
        let text = String::from_utf8_lossy(part).into_owned();
        text.trim_start_matches('{').split(':').next().unwrap_or("").to_string()
    };
    if parts.len() > 1 && input.starts_with(b"{") && parse_last_wins(input).is_ok() {
        let mut seen: Vec<String> = Vec::new();
        let mut kept: Vec<String> = Vec::new();
        for part in &parts {
            if !seen.contains(&key(part)) {
                seen.push(key(part));
                let text = String::from_utf8_lossy(part).into_owned();
                kept.push(text);
            }
        }
        if kept.len() < parts.len() {
            let mut joined = kept.join(",");
            if !joined.trim_end().ends_with('}') {
                joined.push('}');
            }
            return parse_last_wins(joined.as_bytes());
        }
    }
    parse_last_wins(input)
}

fn parse_last_wins(input: &[u8]) -> Result<Value, JsonError> {'''

# (id, 語言, 測試, 怎麼改, [(檔, 原文, 換成)], 改完重生資料檔)
SPECS = [
    ('t01a', 'ts', [TABLE_SLOTS], '產生器少一個欄位（output_version），重生',
     [(APP + 'session-log-closers-table.ts', """  output_version: {
    at: (v) => reply(`{"response_metadata":{"output_version":${v}},"content":[${CALL}]}`),
  },
""", '')], True),
    ('t01b', 'ts', [TABLE_SLOTS], '產生器的「待結時來了」少一種事件（tool/result），重生',
     [(APP + 'session-log-closers-table.ts', 'return knownEventTypes.map((type) =>\n    tableCase(`待結時來了',
       "return knownEventTypes.filter((t) => t !== 'tool/result').map((type) =>\n    tableCase(`待結時來了")], True),
    ('t02a', 'ts', [TABLE_OMIT], '「呼叫一格」這個省略不掉的欄位標成可省略，重生',
     [(APP + 'session-log-closers-table.ts', 'reply(`{"tool_calls":[${v},${CALL}]}`), omittable: false }',
       'reply(`{"tool_calls":[${v},${CALL}]}`) }')], True),
    ('t03a', 'ts', [DURABILITY + '--session-log 沒給 › 預設值指到 --workspace 底下時當場拒絕，訊息講得出路徑從哪來、怎麼繞'],
     '預設的日誌根不跟 --workspace 比',
     [(APP + 'assembly-root.ts', 'harnessSessionsDir(env),\n    invocation.workspace,', 'harnessSessionsDir(env),\n    undefined,')], False),
    ('t04a', 'ts', [DURABILITY + '日誌不落在 agent 的工作區裡 › 工作區本身也算在底下'], '日誌目錄就是工作區本身時放行',
     [(APP + 'assembly-root.ts', 'if (isWithin(workspace, directory)) {\n    throw new Error(\n      `${subject} 不能在',
       'if (isWithin(workspace, directory) && workspace !== directory) {\n    throw new Error(\n      `${subject} 不能在')], False),
    ('t05a', 'ts', [DURABILITY + '日誌不落在 agent 的工作區裡 › 沒有 --workspace 時不擋——沒有圍籬就沒有「在裡面」'],
     '沒給 --workspace 時拿目前資料夾當工作區',
     [(APP + 'assembly-root.ts', 'const workspace = resolveWorkspaceRoot(workspacePath, cwd);\n  if (workspace === undefined) return directory;',
       "const workspace = resolveWorkspaceRoot(workspacePath ?? '.', cwd);\n  if (workspace === undefined) return directory;")], False),
    ('t06a', 'ts', [DURABILITY + '清單把落盤關掉 › --session-log 當場拒絕，那個目錄沒被建出來'], '落盤關掉時不擋 --session-log',
     [(APP + 'assembly-root.ts', 'if (invocation.sessionLog !== undefined) {\n    throw new Error(\n      `--session-log 跟設定矛盾',
       'if (invocation.sessionLog === null) {\n    throw new Error(\n      `--session-log 跟設定矛盾')], False),
    ('t07a', 'rs', [DECIMAL], 'id 收寫成小數的整數（1.0）',
     [(HOST + 'host_protocol.rs', 'value\n        .as_u64()\n        .filter(|&n| n <= MAX_ID)\n        .ok_or(DecodeError("id 不在範圍內"))',
       'value\n        .as_u64()\n        .or_else(|| value.as_f64().filter(|n| *n >= 0.0 && n.fract() == 0.0).map(|n| n as u64))\n'
       '        .filter(|&n| n <= MAX_ID)\n        .ok_or(DecodeError("id 不在範圍內"))')], False),
    ('t08a', 'rs', [DUPLICATES], '最外層有重複的鍵時取前者',
     [(HOST + 'json.rs', 'pub fn parse(input: &[u8]) -> Result<Value, JsonError> {', FIRST_WINS)], False),
    ('t09a', 'rs', [FRAMES], '長度超過上限的框不報錯，等內容到齊',
     [(SPAWNER + 'src/protocol.rs', 'if len > max {\n        return Err(DecodeError("框太大"));', 'if len > max {\n        return Ok(None);')], False),
    ('t09b', 'rs', [FRAMES], '長度剛好等於上限的框也報錯',
     [(SPAWNER + 'src/protocol.rs', 'if len > max {\n        return Err(DecodeError("框太大"));', 'if len >= max {\n        return Err(DecodeError("框太大"));')], False),
    ('t10a', 'rs', [LIMITS], 'STALL_TIMEOUT 從 30 秒改成 31 秒',
     [(HOST + 'pair_protocol.rs', 'STALL_TIMEOUT: Duration = Duration::from_secs(30)', 'STALL_TIMEOUT: Duration = Duration::from_secs(31)')], False),
    ('t10b', 'rs', [LIMITS], '向量檔的 maxCalls 從 64 改成 65',
     [(SPAWNER + 'pair-vectors.json', '"maxCalls": 64', '"maxCalls": 65')], False),
    ('t11a', 'rs', [REJECTS], '拒絕碼 identity 送出去寫成 identify',
     [(HOST + 'pair_protocol.rs', 'RejectCode::Identity => "identity"', 'RejectCode::Identity => "identify"')], False),
    ('t12a', 'rs', [USAGE], '探針用法錯的結束碼從 2 改成 3',
     [(BRIDGE + 'pair-reject-probe.ts', 'process.exit(2)', 'process.exit(3)')], False),
    ('t12b', 'rs', [USAGE], '探針不查第三個參數',
     [(BRIDGE + 'pair-reject-probe.ts', "count < 1 ||\n  (mode ?? 'oversized') !== 'oversized'", 'count < 1')], False),
    # 抽驗裡原因對不上的，再照宣稱的行為改壞。
    ('s01', 'ts', [CLOSERS + f"'{x}'" + AGAIN for x in (
        'contentBlocks 是單一物件', 'v1 的 content 是字串：不讀 contentBlocks', '舊格式參數是 null 與溢位數字')],
     '補上的 turn/end（interrupted）不算收尾，補完再算還會補',
     [(CORE + 'interrupted-turn.ts', '  for (const event of events) {\n    turn = foldTurn(turn, event);',
       "  for (const event of events) {\n    if (event.type === 'turn/end' && event.data.reason?.kind === 'interrupted') continue;\n    turn = foldTurn(turn, event);")], False),
    ('s04', 'ts', [READ + "'seq 是 -0'"], 'seq 寫成 -0 時不當成 0',
     [(APP + 'jsonl-session-store.ts', "if (problem === undefined && (value as Record<string, unknown>)['seq'] !== events.length) {",
       "if (problem === undefined && !Object.is((value as Record<string, unknown>)['seq'], events.length)) {")], False),
    ('s05', 'ts', [READ + "'data 裡的超大數'"], '行裡有溢位成無限大的數就當壞行',
     [(APP + 'jsonl-session-store.ts', 'value = JSON.parse(line);\n    } catch {\n      problem = `第',
       "value = JSON.parse(line, (_key, x: unknown) => {\n        if (x === Infinity) throw new Error('溢位');\n        return x;\n      });\n    } catch {\n      problem = `第")], False),
    ('s06', 'rs', [NO_FD], '複製不出 fd 時不回報',
     [(HOST + 'pair.rs', '''                self.events.push(PairEvent::Refused {
                    pid,
                    reason: "開不了 fd".to_string(),
                });
''', '                let _ = pid;\n')], False),
    ('s07', 'rs', [OLDEST], '留著的滿了時擠掉最新的，不是最舊的',
     [(HOST + 'pair.rs', 'self.closing.remove(0);', 'self.closing.pop();')], False),
    ('s08', 'ts', ['session-log-budget.test.ts › JSONL 存放處 › 開著的日誌長過額度（#2215） › 越過額度講一行，之後再寫不重複；說的是「以現在的額度」，而重開真的被拒收'],
     '越過額度之後每次寫都講',
     [(APP + 'jsonl-session-store.ts', 'this.#overBudgetWarned = true;', '')], False),
    ('s10', 'ts', [DURABILITY + '--session-log 給了 › header 行帶格式版本與身分'], 'header 行不寫 cwd',
     [(APP + 'jsonl-session-store.ts', "const line: JsonlHeaderLine = { type: 'session', ...header };",
       "const line: JsonlHeaderLine = { type: 'session', ...header, cwd: undefined };")], False),
]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('lang', choices=['ts', 'rs'])
    ap.add_argument('--results', required=True)
    ap.add_argument('--copies', required=True, help='放副本的目錄；<copies>/<lang> 不存在就從 --root 複製')
    ap.add_argument('--root', default='.')
    ap.add_argument('--timeout', type=int, default=240)
    ap.add_argument('--ids', help='只跑這幾個（逗號分隔）')
    args = ap.parse_args()
    runner = run.run_ts if args.lang == 'ts' else run.run_rs
    root = Path(args.copies, args.lang).resolve()
    if not root.exists():
        shutil.copytree(args.root, root, symlinks=True, ignore=shutil.ignore_patterns('.git', 'target', 'target-*'))
    results = Path(args.results)
    done = {json.loads(x)['id'] for x in results.read_text().splitlines()} if results.exists() else set()
    todo = [s for s in SPECS if s[1] == args.lang and s[0] not in done and (not args.ids or s[0] in args.ids.split(','))]
    began = time.time()

    def baseline() -> None:
        res = runner(str(root), args.timeout)
        print(f'基線：{res["status"]} {res["total"]} 條', flush=True)
        if res['status'] != 'green':
            raise SystemExit(json.dumps(res, ensure_ascii=False)[:2000])

    baseline()
    for ident, _, tests, how, edits, regenerate in todo:
        paths = {root / p for p, _, _ in edits} | ({root / p for p in GENERATED} if regenerate else set())
        clean = {p: p.read_bytes() for p in paths}
        started = time.time()
        try:
            for p, old, new in edits:
                text = (root / p).read_text()
                assert text.count(old) == 1, f'{ident}：{p} 裡的原文有 {text.count(old)} 處'
                (root / p).write_text(text.replace(old, new))
            if regenerate:
                code, out = run.sh(['node_modules/.bin/tsx', '--tsconfig', '../../../tsconfig.runtime.json',
                                    'src/gen-known-event-types.ts'], root / run.APP, 120)
                assert code == 0, out[-1500:]
            res = runner(str(root), args.timeout)
        finally:
            for p, data in clean.items():
                p.write_bytes(data)
        row = {'id': ident, 'tests': tests, 'how': how, 'paths': [p for p, _, _ in edits], 'regenerated': regenerate,
               'hit': {t: t in res['red'] for t in tests}, **res, 'seconds': round(time.time() - started, 1)}
        with open(results, 'a') as f:
            f.write(json.dumps(row, ensure_ascii=False) + '\n')
        print(ident, res['status'], f'{len(res["red"])} 條紅', row['seconds'], 's')
        for t in tests:
            print('   ', '紅' if t in res['red'] else '綠', t, '|', res['red'].get(t, ''), flush=True)
    baseline()
    print(f'花 {round(time.time() - began)} 秒')


if __name__ == '__main__':
    main()
