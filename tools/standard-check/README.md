# standard-check

把護欄規範（[`docs/guardrails.md`](../../docs/guardrails.md)）寫成模型，做形式化檢查。全部用 Rust。

## 檢查什麼

| 檢查 | 問題 | 工具 |
| --- | --- | --- |
| `schema` | 模型本身寫得對不對：編號重複、指向不存在的東西、一條條文有兩種去向 | Rust |
| `coverage` | 每個失效模式有沒有**已建**的護欄；後果不可撤銷的，有沒有兩個視角不同的已建護欄 | ascent（Datalog） |
| `clauses` | 每條原條文有沒有去向：護欄或要求、撤回（附理由）、範圍外（附理由） | ascent |
| `mece` | 兩條護欄的目標相同，又沒有登記為刻意重疊 | ascent |
| `canary` | 擋不可撤銷後果的護欄有沒有壞樣本 | ascent |
| `oracle` | 每條護欄有沒有寫期望值從哪裡來，而且不是被測物 | Rust |
| `plan` | 計畫中的護欄有沒有 issue 與期限；擋不可撤銷後果的，期限必須是「發布前」；有日期的，過期就紅 | Rust |
| `consistency` | 文件與程式碼斷言的規則能不能同時成立；不能時列出每一組最小衝突 | rustsat + BatSat（SAT） |

## 怎麼跑

```
# PR 與完整一輪（ci.yml 的 plan）：計數只准下降
cargo run --release -- --ratchet ratchet.toml model/nexus-core.toml

# 計數下降後，寫回較低的計數（不會調高）
cargo run --release -- --ratchet ratchet.toml --write-ratchet model/nexus-core.toml

# 發布流程：還有期限是「發布前」的計畫護欄就擋下
cargo run --release -- --release --ratchet ratchet.toml model/nexus-core.toml
```

| 結束碼 | 意思 |
| --- | --- |
| 0 | 通過 |
| 1 | 有計數超過 ratchet、模型寫錯（`schema`），或發布模式下還有沒建好的計畫護欄 |
| 2 | 用法錯誤或讀不到檔案 |

今天的日期取自系統時間（UTC）；設 `STANDARD_CHECK_TODAY=YYYY-MM-DD` 可以指定。

`model/learning/` 是從別的專案學到的例子（rutis 質量規範內部的矛盾），不進 gate。

## 它自己也要證明會紅

```
cargo test
```

`canaries/` 裡每個檔名的開頭，是它必須弄紅的那一項檢查：

- `ok-` 是對照組，平常與發布模式都必須全部通過；
- `release-` 在發布模式下必須讓 `plan` 變紅，平常模式下不可以。

另外三個測試用手寫的期望值檢查：最小衝突組合、ratchet 不會自己調高、日期換算。

## 模型怎麼寫

- `[[failure_mode]]`：`source` 是 `設計`、`實作`、`護欄`、`環境`；`reversible` 是後果能不能撤銷。
- `[[guardrail]]`：
  - `status` 是 `已建` 或 `計畫`；計畫的要有 `issue` 與 `due`（`發布前` 或 `YYYY-MM-DD`）。
  - `covers` 列出它擋的失效模式；`view` 是視角；`goal` 相同就算重複。
  - `canary` 是壞樣本的位置；`oracle` 是期望值從哪裡來。
- `[[requirement]]`：對護欄的要求，`enforced_by` 寫由誰執行。
- `[[clause]]`：原條文。`maps_to`（護欄或要求）、`withdrawn`（理由）、`out_of_scope`（理由）、`pending` 四選一。
- `[[overlap]]`：刻意的重疊，要寫理由。
- `[[var]]` 與 `[[rule]]`：規則寫成合取範式，`clauses` 每一項是一個子句，例如 `"!p0 | all_os"`。程式碼的事實寫成規則，`at` 以 `code:` 開頭。標有 snapshot 的文件不寫進規則。

## 依賴

全部精確鎖版本：`ascent =0.8.1`、`rustsat =0.7.5`、`rustsat-batsat =0.7.5`、`serde =1.0.230`、`toml =0.8.23`。
理由：`ascent` 讓覆蓋與互斥寫成幾行 Datalog 規則，反例是有名字的列；`rustsat` 加 BatSat 是純 Rust 的 SAT 求解器，能給出最小衝突組合，不需要 C++ 工具鏈。
需要算術限制的矛盾出現時，再為那一項加入 `z3`，並寫明理由。
