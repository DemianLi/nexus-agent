# 第 1 批第二段：判定與抽驗（#4827）

## 結論

- **可疑的 12 條都歸「有效」，一條都不移除。** 照它們守的行為專門改壞，12 條全紅。「有效」在這裡只表示不是無效；能不能由別條取代（多餘）照 operator 的決定沒判。
- **抽驗沒過：10 條裡 9 條第一次紅的原因跟它守的行為無關。** 這 9 條再照宣稱的行為專門改壞，9 條都紅。所以這 10 條都不是無效，但第一段的「紅過」不能當成有效的證據。
- 照正文第 7 步停下，沒開移除的 PR。就算抽驗過關，這一批也沒有東西可移除。

## 1. 可疑名單 12 條

「別條」是同一處改壞時，第 1 批裡另外紅的條數。紅的訊息節錄自結果檔。

| 測試 | 守的行為與出處 | 專門改壞 | 結果（訊息） | 別條 | 歸類 |
| --- | --- | --- | --- | --: | --- |
| closers-vectors › 展開表每一種事件、每一個欄位都還在 | 展開表縮水後重生也要被擋。表由 Rust 的 `closers_match_the_generated_table` 讀，守補結兩邊一致（guardrails FM-I1、FM-I3）。「表不能縮」這一層文件沒寫，只在測試檔 `TABLE_SLOTS` 的註解 | t01a：產生器少 `output_version` 一欄，重生 | 紅：`expected [ …(39) ] to deeply equal [ …(40) ]` | 0 | 有效 |
| 同上 | 同上 | t01b：「待結時來了」少 `tool/result`，重生 | 紅：`to include '待結時來了 tool/result'` | 0 | 同上 |
| closers-vectors › 展開表裡沒有省略不掉的缺欄位記號 | 送給 Rust 比對的日誌本文不能夾產生器的內部記號 `@OMIT`（`session-log-closers-table.ts` 的 `omittable`；文件沒寫） | t02a：「呼叫一格」標成可省略，重生 | 紅：`expected [ { name: '呼叫一格 = @OMIT' } ] to deeply equal []` | 0 | 有效 |
| durability › --session-log 沒給 › 預設值指到 --workspace 底下時當場拒絕 | 日誌目錄不能在 `--workspace` 底下，否則啟動失敗（`docs/reference/session-log.md:23`） | t03a：預設的根不跟 `--workspace` 比 | 紅：`expected [Function] to throw an error` | 1 | 有效 |
| durability › 工作區本身也算在底下 | 同上；`outsideWorkspace` | t04a：日誌目錄等於工作區時放行 | 紅：`expected [Function] to throw an error` | 0 | 有效 |
| durability › 沒有 --workspace 時不擋 | 同上，只在有給 `--workspace` 時比；`outsideWorkspace` | t05a：沒給時拿目前資料夾當工作區 | 紅：`--session-log 不能在 --workspace 底下（/base/logs 在 /base 之內）` | 4 | 有效 |
| durability › 清單把落盤關掉 › --session-log 當場拒絕 | 落盤關掉時給 `--session-log` 會啟動失敗（`docs/reference/session-log.md:51`） | t06a：不擋 `--session-log` | 紅：`promise resolved … instead of rejecting` | 0 | 有效 |
| pair_protocol › an_integer_written_as_a_decimal_is_not_an_id | `id` 是不超過 `MAX_ID` 的整數，型別不對算違反協定（`pair_protocol.rs` 檔頭〈上限與違反協定〉） | t07a：`id` 收 `1.0` | 紅：左 `Ok(Cancel { … id: 1 })`，右 `Err("id 不在範圍內")` | 2 | 有效 |
| pair_protocol › duplicate_keys_decode_to_the_last_one | 重複的鍵取後者，跟 `JSON.parse` 一致（`json.rs` 檔頭；guardrails `pair-vectors.json`） | t08a：最外層重複的鍵取前者 | 紅：左 `version: 1`，右 `version: 2` | 0 | 有效 |
| pair_protocol › invalid_frames_are_errors_or_wait_for_more | 框超過 `MAX_FRAME` 算違反協定，剛好等於上限的要收（同上〈上限與違反協定〉） | t09a：超過上限不報錯 | 紅：`長度欄位超過上限` | 6 | 有效 |
| 同上 | 同上 | t09b：剛好等於上限也報錯 | 紅：`長度欄位剛好等於上限，內容還沒到` | 1 | 同上 |
| pair_protocol › limits_and_version_match_the_vector_file | 兩種語言的上限照同一份 `pair-vectors.json`（檔頭；guardrails FM-I6） | t10a：`STALL_TIMEOUT` 30 秒改 31 秒 | 紅：左 `Some(30000)`，右 `Some(31000)` | 0 | 有效 |
| 同上 | 同上 | t10b：向量檔 `maxCalls` 64 改 65 | 紅：`left == right` | 0 | 同上 |
| pair_protocol › reject_codes_match_the_vector_file | `rejected` 只有四個 `code`，兩邊一樣（檔頭〈連線與 hello〉） | t11a：`identity` 寫成 `identify` | 紅：左 `"identity"`，右 `"identify"` | 1 | 有效 |
| pair_leaf › 拒絕探針的第三個參數打錯就以_2_退出 | 探針用法錯要以 2 結束（`pair-reject-probe.ts` 檔頭〈用法〉）。守的是測試用的探針，不是產品 | t12a：結束碼 2 改 3 | 紅：`left == right` | 0 | 有效 |
| 同上 | 同上 | t12b：不查第三個參數 | 紅：左 `Some(0)`，右 `Some(2)` | 0 | 同上 |

## 2. 抽驗 10 條

種子 4827，規則與名單在跑之前就推上去（`f618f70`，`sample.py`）。

- **第一個數字：第一次紅的原因對不上 9 條，對得上 1 條。** 「只靠整批亂掉」的 7 條全部對不上，其餘 3 條有 2 條對不上。
- **第二個數字：對不上的 9 條，照宣稱的行為專門改壞，紅 9 條、綠 0 條。**

| # | 測試 | 第一段紅的原因 | 對得上 | 專門改壞 | 結果 |
| --: | --- | --- | --- | --- | --- |
| 1 | closers-vectors › contentBlocks 是單一物件：補完再算一次是空的 | ts1831：每一行都被當成不是物件，還沒算到補結就拋 | 否 | s01：補上的 `turn/end`（interrupted）不算收尾 | 紅 |
| 2 | closers-vectors › v1 的 content 是字串：不讀 contentBlocks：同上 | ts1831，同上 | 否 | s01 | 紅 |
| 3 | closers-vectors › 舊格式參數是 null 與溢位數字：同上 | ts1831，同上 | 否 | s01 | 紅 |
| 4 | vectors › seq 是 -0 | ts1831：什麼日誌都收到 0 筆，跟 `-0` 無關 | 否 | s04：`-0` 不當成 0 | 紅，只有它 |
| 5 | vectors › data 裡的超大數 | ts1831，同上 | 否 | s05：行裡有溢位的數就當壞行 | 紅 |
| 6 | pair_fds › a_connection_that_cannot_be_duplicated_is_closed_and_reported | rs0155：一條連線都不收，沒走到複製 fd | 否 | s06：複製不出 fd 時不回報 | 紅，只有它 |
| 7 | pair › refused_connections_beyond_the_cap_push_out_the_oldest | rs0047：自己的 uid 被當成別人，第一條就斷言失敗，沒走到「擠掉最舊」 | 否 | s07：滿了時擠掉最新的 | 紅，只有它 |
| 8 | budget › 越過額度講一行，之後再寫不重複 | ts0110：什麼都不寫，準備資料那一步就找不到檔 | 否 | s08：每次寫都講 | 紅：`length of 1 but got 3` |
| 9 | vectors › 一行兩個值 | ts0464：壞行被當成收尾事件，整份拒絕，不是丟掉那一行 | 是 | 不用 | — |
| 10 | durability › header 行帶格式版本與身分 | ts0167：關檔那一步拋錯，還沒讀 header | 否 | s10：header 行不寫 `cwd` | 紅：`expected undefined to be …` |

s01 一處讓 88 條一起紅，照第一段的定義也是「整批亂掉」，但原因是對的。**所以不能只用紅的條數判斷有沒有關。** 它證明的是「補完再算是空的」這個共同行為，不是每個案例各自的形狀。

## 3. 第一段的做法要怎麼改（等 root）

第一段是「紅過一次就不再為它跑」，不管紅在哪。改成：

1. **「紅過」加一個條件：紅的原因跟它守的行為有關。** 紅在準備資料、讀檔、連線建立這些前置步驟，或還沒走到它的斷言就拋的，不算。
2. **每一組「改壞 × 測試群」判一次。** 這一批第一次紅的共 72 組（TypeScript 53、Rust 19；TypeScript 照檔案加第一層 `describe` 分，Rust 照檔案分），不用逐條看 314 條。
3. **判成無關的，直接照守的行為專門改壞，不再用機械改壞碰運氣。** 這一段 21 條測試都這樣改到，23 處一次就成。
4. 改壞範圍加上守的程式所在的檔：這次要改的 `assembly-root.ts`、`host_protocol.rs`、`json.rs`、`protocol.rs`、`interrupted-turn.ts`、`pair-reject-probe.ts` 都不在第一段的清單裡。

「只靠整批亂掉」的 126 條裡，這次核對了 7 條，還有 119 條沒有原因對得上的證據；其餘紅過的 188 條裡核對了 3 條。要不要照新做法補完由 root 定。到目前專門改壞過的 21 條沒有一條無效，但樣本小，不能推論其餘都有效。

## 4. 名單

- **拿不準（不確定）的**：沒有。
- **登記成護欄卻無效的**：沒有。查了 `tools/standard-check/model/`：12 條所在的檔都沒列在護欄的 `at` 或 `canary`。`pair_protocol.rs` 裡有 3 條讀已登記的 `pair-vectors.json`（G-vec-pair），但那條護欄只列了 `tests/pair.rs` 與 TypeScript 那一側。
- **缺口**：這一段沒有新增；專門改壞的 23 處都有測試紅。第一段碰到的 77 處附在下面，**沒有逐一排除行為沒變的等價改壞**，也不完整。

<details><summary>第一段碰到的 77 處</summary>

| 改壞 | 位置 | 改法 |
| --- | --- | --- |
| ts0020 | jsonl-session-store.ts:368 | 拿掉呼叫「this.#entries.delete(id)」 |
| ts0038 | jsonl-session-store.ts:402 | 拿掉呼叫「context.unavailable(outcome)」 |
| ts0113 | jsonl-session-store.ts:651 | 拿掉呼叫「this.#context.written(this.#header.id)」 |
| ts0165 | jsonl-session-store.ts:749 | 拿掉呼叫「failures.push(error)」 |
| ts0399 | jsonl-session-store.ts:1245 | 子條件「1」→ 恆真 |
| ts0404 | jsonl-session-store.ts:1261 | 子條件「problem === undefined」→ 恆真 |
| ts0406 | jsonl-session-store.ts:1261 | 子條件「isRecord(value)」→ 恆真 |
| ts0408 | jsonl-session-store.ts:1261 | 子條件「typeof value['type'] === 'string'」→ 恆真 |
| ts0417 | jsonl-session-store.ts:1265 | 子條件「!(options.acceptUnknownEvents === true …」→ 恆真 |
| ts0419 | jsonl-session-store.ts:1273 | 子條件「problem === undefined」→ 恆真 |
| ts0423 | jsonl-session-store.ts:1273 | 子條件「!eventLike」→ 恆假 |
| ts0424 | jsonl-session-store.ts:1273 | 子條件「!eventLike」→ 恆真 |
| ts0429 | jsonl-session-store.ts:1278 | 拿掉守衛「problem !== undefined」 |
| ts0431 | jsonl-session-store.ts:1278 | 拿掉「throw new SessionCorruptionError(id, problem)」 |
| ts0509 | jsonl-session-store.ts:1418 | 條件「attempt === 1」→ 恆真 |
| ts0518 | jsonl-session-store.ts:1452 | 條件「vanished !== undefined」→ 恆真 |
| ts0964 | jsonl-session-store.ts:2612 | 子條件「char === ':'」→ 恆假 |
| ts1060 | jsonl-session-store.ts:2798 | regex「/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\…」拿掉 ^ |
| ts1061 | jsonl-session-store.ts:2798 | regex「/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\…」拿掉 $ |
| ts1062 | jsonl-session-store.ts:2800 | regex「/^--.+--$/u」拿掉 ^ |
| ts1063 | jsonl-session-store.ts:2800 | regex「/^--.+--$/u」拿掉 $ |
| ts1094 | pair-leaf.ts:97 | 條件「call」→ 恆假 |
| ts1095 | pair-leaf.ts:97 | 條件「call」→ 恆真 |
| ts1115 | pair-leaf.ts:107 | 子條件「client.call !== undefined」→ 恆真 |
| ts1118 | pair-leaf.ts:107 | 子條件「client.writable !== undefined」→ 恆真 |
| ts1148 | pair-leaf.ts:172 | 條件「error instanceof PairConnectError」取反 |
| ts1150 | pair-leaf.ts:172 | 條件「error instanceof PairConnectError」→ 恆真 |
| ts1153 | pair-leaf.ts:174 | 條件「error instanceof Error」→ 恆真 |
| ts1156 | pair-leaf.ts:180 | 拿掉呼叫「clientReady(client)」 |
| ts1227 | session-log-budget.ts:82 | 子條件「constrained > 0」→ 恆假 |
| ts1490 | session-log-validation.ts:145 | regex「/^[0-9a-f]{64}$/u」拿掉 ^ |
| ts1491 | session-log-validation.ts:145 | regex「/^[0-9a-f]{64}$/u」拿掉 $ |
| ts1560 | session-log-validation.ts:219 | 子條件「header.isSeeded !== true」→ 恆假 |
| ts1604 | session-log-validation.ts:284 | 拿掉守衛「children.has(childId)」 |
| ts1675 | session-log-validation.ts:377 | 拿掉「throw new SessionCorruptionError(id, errorMessage(error))」 |
| ts1713 | session-filename.ts:133 | regex「/^session(?:\.v([1-9][0-9]*))?\.jsonl$/u」拿掉 ^ |
| ts1714 | session-filename.ts:133 | regex「/^session(?:\.v([1-9][0-9]*))?\.jsonl$/u」拿掉 $ |
| ts1741 | session-format.ts:92 | 子條件「!Number.isSafeInteger(current)」→ 恆假 |
| ts1744 | session-format.ts:92 | 拿掉守衛「!Number.isSafeInteger(current) \\|\\| cur…」 |
| ts1746 | session-format.ts:92 | 子條件「current < 1」→ 恆假 |
| ts1748 | session-format.ts:93 | 拿掉「throw new Error(`會話格式目錄：目前版本 ${String(current)} 不是正整數。`)」 |
| ts1749 | session-format.ts:97 | 子條件「!Number.isSafeInteger(edge.from)」→ 恆假 |
| ts1752 | session-format.ts:97 | 拿掉守衛「!Number.isSafeInteger(edge.from) \\|\\| e…」 |
| ts1754 | session-format.ts:97 | 子條件「edge.from < 1」→ 恆假 |
| ts1756 | session-format.ts:97 | 子條件「edge.to !== edge.from + 1」→ 恆假 |
| ts1759 | session-format.ts:98 | 拿掉「throw new Error( `會話格式目錄：邊 ${String(edge.from)}→${String(ed…」 |
| ts1761 | session-format.ts:102 | 拿掉守衛「byFrom.has(edge.from)」 |
| ts1763 | session-format.ts:103 | 拿掉「throw new Error(`會話格式目錄：邊 ${String(edge.from)}→${String(edg…」 |
| ts1767 | session-format.ts:108 | 拿掉守衛「!byFrom.has(from)」 |
| ts1769 | session-format.ts:109 | 拿掉「throw new Error( `會話格式目錄：缺 ${String(from)}→${String(from + …」 |
| ts1770 | session-format.ts:110 | 算術「'會話格式目錄：缺 ${String(from)}→${String(from…」：+ 換成 - |
| ts1772 | session-format.ts:115 | 條件「byFrom.size !== current - 1」→ 恆假 |
| ts1775 | session-format.ts:116 | 算術「a - b」：- 換成 + |
| ts1776 | session-format.ts:117 | 拿掉「throw new Error( `會話格式目錄：有比目前版本 ${String(current)} 新的邊（from…」 |
| ts1777 | session-format.ts:121 | 算術「a.from - b.from」：- 換成 + |
| ts1866 | session-log.ts:1747 | 拿掉「throw new TypeError(`${subject} 帶了 data.error，data.isError …」 |
| ts2027 | session-log.ts:1904 | 子條件「typeof time !== 'number'」→ 恆假 |
| ts2215 | session-log.ts:2347 | 拿掉呼叫「pending.push({ kind: 'visit', node: task.source[task.key] })」 |
| ts2263 | session-log.ts:2431 | 算術「depth + 1」：+ 換成 - |
| ts2342 | session-log.ts:2689 | 條件「!active」取反 |
| ts2416 | session-persistence.ts:163 | 拿掉呼叫「await this.#deliver()」 |
| ts2453 | session-persistence.ts:233 | 拿掉守衛「this.#timer !== undefined \\|\\| this.#pe…」 |
| ts2454 | session-persistence.ts:233 | 條件「this.#timer !== undefined \\|\\| this.#pe…」→ 恆真 |
| ts2667 | session-relationships.ts:180 | 拿掉呼叫「pendingCalls.clear()」 |
| ts2714 | session-relationships.ts:240 | 拿掉呼叫「report('request-outside-turn', `${event.type}（seq ${seq}）落在…」 |
| ts2729 | session-relationships.ts:251 | 條件「typeof modelCall === 'number' && startS…」取反 |
| ts2871 | session-relationships.ts:367 | 子條件「!synthetic」→ 恆假 |
| rs0064 | pair.rs:383 | 拿掉呼叫「fds.push(pollfd(write, libc::POLLOUT))」 |
| rs0074 | pair.rs:434 | 拿掉呼叫「self.step_pending(now)」 |
| rs0096 | pair.rs:506 | 拿掉「return Err(SendError::NotRunning)」 |
| rs0137 | pair.rs:631 | 拿掉呼叫「closing.flush()」 |
| rs0171 | pair.rs:689 | 條件「self.leaf.is_some_and(\|leaf\| leaf != pid)」→ 恆假 |
| rs0298 | pair_protocol.rs:122 | 比較「const _: () = assert!(PID_WAIT.as_millis() < HELLO_TIMEOUT.…」：< 換成 <= |
| rs0302 | pair_protocol.rs:154 | 比較「const _: () = assert!(MAX_CHUNK_BYTES * 6 + ENVELOPE_BYTES …」：<= 換成 < |
| rs0303 | pair_protocol.rs:156 | 比較「const _: () = assert!(OUTBOX_PAUSE + MAX_FRAME + 4 <= OUTBO…」：<= 換成 < |
| rs0611 | session_log/scan.rs:149 | 拿掉呼叫「self.ws()」 |
| rs0659 | session_log/writer.rs:102 | 條件「!body.contains(&b'\n')」→ 恆真 |

</details>

## 5. 機器時間

| | 分鐘 |
| --- | --: |
| 第一段（上次回報） | 約 70 |
| 第二段：TypeScript 12 處加兩次基線 | 6.9 |
| 第二段：Rust 11 處加兩次基線 | 4.2 |
| 第二段：單獨重跑 5 處，取左右兩邊的值 | 約 1 |
| 合計 | 約 82（上限 180） |

第二段的上限是 110 分鐘，用了約 12。TypeScript 與 Rust 同時跑，表裡是各自的時間相加。

**做完全部底座測試的估計**（卡上的數：TypeScript 1,015 條、Rust 1,334 條；這一批是 88 條與 101 條原始測試）：

- 照這次的做法：TypeScript 約 51 分 ÷ 88 × 1,015 ≈ 9.8 小時；Rust 約 44 分 ÷ 101 × 1,334 ≈ 9.6 小時。**合計約 19 小時。** 這裡把第一段沒算進 70 分的抽樣（約 11＋3 分）也加進去了，因為選處時用了它的結果。
- 每條原始測試各做一次專門改壞：TypeScript 每處平均 30 秒（中位數 21）、Rust 15 秒，約 8.5＋5.6 ≈ **14 小時**。這是上限，同一個行為的測試可以共用一處。
- 兩個都假設後面的批次跟這一批差不多大、差不多快。要起整個服務的測試會更慢，沒量過。設計改壞與讀程式的時間不在內，可能比機器時間更貴。

## 6. 重跑

```bash
python3 tools/test-inventory/sample.py
python3 tools/test-inventory/targeted.py ts --results $W/ts.jsonl --copies $W/copies
python3 tools/test-inventory/targeted.py rs --results $W/rs.jsonl --copies $W/copies --timeout 300
```

前後基線都綠（TypeScript 225 條、Rust 101 條），跑完副本跟原始碼比對相同。Rust 用鎖定的 1.98.1。沒帶 `--live`，沒打真模型，沒加相依，沒改產品與測試。
