# 底座測試盤點（#4827）第 1 批

一處一處改壞產品程式，記下哪幾條測試紅。只改自己複製出來的副本。**全部還沒跑完**，`results/` 只有試跑與抽樣。

| 檔 | 做什麼 |
| --- | --- |
| `mutants.py` | 產生改壞清單。TS 的條件類沿用外層 repo 的 `mutate_judgments.py`（`--outer` 指到它的 `.claude/scripts`），刪呼叫、換回傳值、拿掉 `throw` 在這裡；Rust 全部在這裡 |
| `analyze_ts.mjs` | `check` 丟掉剖不過的改壞；`probe`/`reach` 查改壞所在的函式有沒有被測試呼叫 |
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

## 結果欄

`status`：`red`（`red` 裡是測試與第一行訊息）、`green`、`load`（整檔載不起來）、`compile`、`timeout`、`unhandled`（測試全過但行程非零）、`broken`（沒產出報告）。只有 `red` 算紅。

## 還沒做的

- 對照表、「可能無效／可能多餘」兩份名單與缺口清單的彙整腳本。
- `可能無效` 要的是「跑得到的都改壞過」。`reach` 只查到函式層，而且只有 TS。
- `results/ts-trial-3.jsonl` 裡 `ts1093` 是語法改壞（`mutate_judgments.py` 把 `pair-leaf.ts:97` 的可選方法 `call?(` 當成三元式），之後才加 `check` 濾掉這一類，清單的 id 不受影響。
