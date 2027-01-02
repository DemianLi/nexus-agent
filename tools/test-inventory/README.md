# 底座測試盤點（#4827）第 1 批

一處一處改壞產品程式，記下哪幾條測試紅。只改自己複製出來的副本。第 1 批第一段已跑完，名單在 `results/batch1.md`，每條第一次紅在哪在 `results/batch1-red-first.tsv`。

| 檔 | 做什麼 |
| --- | --- |
| `mutants.py` | 產生改壞清單。TS 的條件類沿用外層 repo 的 `mutate_judgments.py`（`--outer` 指到它的 `.claude/scripts`），刪呼叫、換回傳值、拿掉 `throw` 在這裡；Rust 全部在這裡 |
| `analyze_ts.mjs` | `check` 丟掉剖不過的改壞；`probe`/`reach` 查改壞所在的函式有沒有被測試呼叫 |
| `reach.py` | 量每一條測試跑得到哪些函式（在副本上插記錄） |
| `pick.py` | `run.py --reach` 的選處規則（開跑前固定，種子 4827） |
| `summarize.py` | 從結果檔產生 `results/batch1.md` 與 `batch1-red-first.tsv` |
| `sample.py` | 第二段抽驗的 10 條，種子固定，輸出是 `results/stage2-sample.tsv` |
| `targeted.py` | 第二段的專門改壞，每處寫明對到哪條測試，輸出是 `results/stage2-targeted.jsonl` |
| `run.py` | 複製副本、跑基線、逐處改壞、跑第 1 批測試、還原；每 50 處再跑一次基線，不綠就停。結果檔裡有的 id 會跳過 |

清單的 `id` 照原始碼排序編號，原始碼一變就會移位，只跟同一個 commit 的結果對得上。

## 重跑

在 repo 根目錄；需要 `pnpm install --frozen-lockfile` 與 `rust-toolchain.toml` 鎖定的 Rust。`W` 是任一個 repo 外的暫存目錄。

```bash
python3 tools/test-inventory/mutants.py ts --outer <外層>/.claude/scripts -o $W/ts.jsonl
python3 tools/test-inventory/mutants.py rs -o $W/rs.jsonl
node tools/test-inventory/analyze_ts.mjs check $W/ts.jsonl x .

# 可省：哪些改壞所在的函式從沒被呼叫
cp -a . $W/probe
(cd $W/probe && node tools/test-inventory/analyze_ts.mjs probe $W/ts.jsonl $W/hits.txt &&
  cd harness/apps/harness && node_modules/.bin/vitest run src/session-log- src/pair-leaf)
node tools/test-inventory/analyze_ts.mjs reach $W/ts.jsonl $W/hits.txt . > $W/reach.jsonl

python3 tools/test-inventory/run.py ts --mutants $W/ts.jsonl --results $W/ts-results.jsonl --copies $W/ts --jobs 2
python3 tools/test-inventory/run.py rs --mutants $W/rs.jsonl --results $W/rs-results.jsonl --copies $W/rs --jobs 1 --timeout 120
```

`--ids ts0020,ts1227` 只跑指定幾處；`--budget <秒>` 到時間就不再開新的。

## 只為沒紅過的測試挑改壞（第 1 批實際的跑法）

規則寫在 `pick.py` 開頭。跑的仍是第 1 批全部測試，紅的全記。`W` 裡的兩份清單照上面產生（含 `check`）。

```bash
R=tools/test-inventory/results
python3 tools/test-inventory/reach.py ts --mutants $W/ts.jsonl --copy $W/probe-ts -o $R/reach-ts.json
python3 tools/test-inventory/reach.py rs --mutants $W/rs.jsonl --copy $W/probe-rs -o $R/reach-rs.json
python3 tools/test-inventory/run.py ts --mutants $W/ts.jsonl --results $R/ts-hunt.jsonl --reach $R/reach-ts.json \
  --prior $R/ts-sample-48-jobs2.jsonl --prior $R/ts-sample-48-jobs4.jsonl --prior $R/ts-trial-3.jsonl --copies $W/ts --jobs 2 --budget 6000
python3 tools/test-inventory/run.py rs --mutants $W/rs.jsonl --results $R/rs-hunt.jsonl --reach $R/reach-rs.json \
  --prior $R/rs-sample-12.jsonl --prior $R/rs-trial-3.jsonl --copies $W/rs --jobs 1 --timeout 120 --budget 9000
python3 tools/test-inventory/summarize.py
```

兩邊都在預算內把候選用完。`--jobs 2` 下哪一處先跑完會影響下一處挑誰，所以重跑的順序可能不同。`*-confirm.jsonl` 是用 `--ids` 把「第一次紅」的那幾處再跑一次。

## 第二段：專門改壞

判定、抽驗與第一段做法要改的地方在 `results/stage2.md`。

```bash
python3 tools/test-inventory/sample.py
python3 tools/test-inventory/targeted.py ts --results $W/stage2-ts.jsonl --copies $W/copies
python3 tools/test-inventory/targeted.py rs --results $W/stage2-rs.jsonl --copies $W/copies --timeout 300
```

## 結果欄

`status`：`red`（`red` 裡是測試與第一行訊息）、`green`、`load`（整檔載不起來）、`compile`、`timeout`、`unhandled`（測試全過但行程非零）、`broken`（沒產出報告）。只有 `red` 算紅。

## 限制

- **紅過不等於有效**：第二段抽驗 10 條，9 條第一次紅的原因跟它守的行為無關。
- 可達只查到函式層，只算清單裡那幾個檔的函式；子行程沒繼承到環境變數的呼叫記不到。
- 缺口清單只有碰到的，不完整。
- `results/ts-trial-3.jsonl` 裡 `ts1093` 是語法改壞，之後才加 `check` 濾掉這一類，清單的 id 不受影響。
