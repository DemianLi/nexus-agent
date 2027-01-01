# standard-check

把護欄規範（[`guardrails.md`](../../docs/development/guardrails.md)）寫成模型，做形式化檢查。全部用 Rust。

## 檢查什麼

| 檢查 | 問題 | 工具 |
| --- | --- | --- |
| `schema` | 模型本身寫得對不對：編號重複、指向不存在的東西、一條條文有兩種去向 | Rust |
| `files` | **已建**的護欄，`at` 與 `canary` 寫的檔案存不存在 | Rust |
| `coverage` | 每個失效模式有沒有**已建**的護欄 | ascent（Datalog） |
| `views` | 後果不可撤銷、已經有護欄的失效模式，有沒有兩個視角不同的已建護欄 | ascent |
| `clauses` | 每條原條文有沒有去向：護欄或要求、撤回（附理由）、範圍外（附理由） | ascent |
| `mece` | 兩條護欄的目標相同，又沒有登記為刻意重疊 | ascent |
| `canary` | 擋不可撤銷後果的護欄有沒有壞樣本 | ascent |
| `oracle` | 每條護欄有沒有寫期望值從哪裡來，而且不是被測物 | Rust |
| `plan` | 計畫中的護欄有沒有 issue 與期限；擋不可撤銷後果的寫「發布前」，其餘寫日期 | Rust |
| `consistency` | 文件與程式碼斷言的規則能不能同時成立；不能時列出每一組最小衝突 | rustsat + BatSat（SAT） |

`coverage` 與 `views` 分開計數。合在一起的話，失去最後一條護欄時「只有一個視角」少一項、「沒有護欄」多一項，總數不變，看不出來。

過了期限的計畫護欄不是發現：只列出來，不影響結束碼。

## 怎麼跑

在這個資料夾裡：

```sh
# CI 跑的那一種：已建的護欄只准增加，計數只准下降
cargo run --locked -- --ratchet ratchet.toml model/nexus-core.toml

# 護欄建好或計數下降後寫回（不會調高計數，也不會拿掉護欄）
cargo run --locked -- --ratchet ratchet.toml --write-ratchet model/nexus-core.toml
```

`--summary <檔>` 把過期的計畫護欄接在那個檔後面，CI 用它寫那一輪的摘要。

| 結束碼 | 意思 |
| --- | --- |
| 0 | 通過 |
| 1 | 計數超過 ratchet、ratchet 記為已建的護欄不是已建、新建好的還沒記，或模型寫錯（`schema`）。沒給 `--ratchet` 時，有任何發現 |
| 2 | 用法錯誤，或有檔案讀不到、寫不進去 |

今天的日期取自系統時間（UTC）；設 `STANDARD_CHECK_TODAY=YYYY-MM-DD` 可以指定。

`model/ci-triggers.toml` 是已建護欄在 CI 的時機，這支工具不讀，由 [`test_guardrail_triggers.py`](../../.github/scripts/test_guardrail_triggers.py) 檢查。

`model/learning/` 是從別的專案學到的例子（rutis 質量規範內部的矛盾），CI 不跑。

## 它自己也要證明會紅

```sh
cargo test --locked
```

`canaries/` 裡每個檔名的開頭，是它必須弄紅的那一項檢查，而且剛好多一項；每一項檢查至少要有一個壞樣本。另外兩種開頭都必須全部通過：

- `ok-` 是對照組；
- `overdue-` 是過期的計畫護欄，要列進過期清單。

`tests/cli.rs` 直接執行編好的程式，核對結束碼與摘要。

## 模型怎麼寫

- `[[failure_mode]]`：`source` 是 `設計`、`實作`、`護欄`、`環境`；`reversible` 是後果能不能撤銷。
- `[[guardrail]]`：
  - `status` 是 `已建` 或 `計畫`；計畫的要有 `issue` 與 `due`（`發布前` 或 `YYYY-MM-DD`）。
  - `covers` 列出它擋的失效模式；`view` 是視角；`goal` 相同就算重複。
  - `at` 是護欄在哪裡、`canary` 是壞樣本的位置。每一項寫「檔案路徑：說明」，路徑從 repo 根目錄算，不能跑出去，說明可以省略；計畫中的可以只寫說明。
  - `oracle` 是期望值從哪裡來。
- `[[requirement]]`：對護欄的要求，`enforced_by` 寫由誰執行。
- `[[clause]]`：原條文。`maps_to`（護欄或要求）、`withdrawn`（理由）、`out_of_scope`（理由）、`pending` 四選一。
- `[[overlap]]`：刻意的重疊，要寫理由。
- `[[var]]` 與 `[[rule]]`：規則寫成合取範式，`clauses` 每一項是一個子句，例如 `"!p0 | all_os"`。程式碼的事實寫成規則，`at` 以 `code:` 開頭。設計與 ADR 寫的是當時，不寫進規則；決策後面的「偏離」寫的是現況，可以寫進規則。

## 依賴

只有這支工具用，不進產品。全部精確鎖版本，寫在 `Cargo.toml`。

- `ascent`：覆蓋與互斥寫成幾行 Datalog 規則，反例是有名字的列。
- `rustsat` 加 BatSat：純 Rust 的 SAT 求解器，能給出最小衝突組合，不需要 C++ 工具鏈。
- `serde`、`toml`：讀模型與 ratchet。
