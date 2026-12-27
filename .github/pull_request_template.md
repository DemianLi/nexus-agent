Refs #

## Why

<!-- 使用者或系統遇到什麼、為什麼要改，一兩句。 -->

## What changed

<!-- 一張最小的圖（文字樹、呼叫樹或 diff 草圖）配一兩句話。 -->

## Scope

<!-- 刻意沒做的、只做到哪、動到別人目錄的理由。 -->

## Tradeoffs

<!-- 沒選的做法裡評審會問的那幾個。有技術實現就寫「對照 dsh」：dsh 怎麼做與為什麼（path:line＋SHA）、選了哪個與好在哪；做法跟 dsh 一樣的寫一行出處；寫成 ADR 的只放一行連結。 -->

## Blast Radius

<!-- **Door:** one-way 或 two-way（one-way：合了很難回頭，例如資料格式、落盤內容、出廠設定、對外協定）。寫誰會受影響；有外部看得到的不相容變更，附 docs/upgrade-guide/… 的路徑（docs/development/release.md〈升級指南〉）。 -->

## Verification

<!-- 實際跑過的改前與改後結果，沒跑過就寫沒跑過。判斷表、突變表、長輸出放 PR 留言，這裡放連結。空的段落整段刪掉，整份 40 行以內（docs/development/contributing.md〈PR 內文〉）。 -->

<!-- 這份只給 feature → develop 的 PR。develop → main 的發版 PR 不用它：內文要有變更內容與驗證方式兩個二級標題，見 docs/development/contributing.md〈PR 內文〉。 -->
