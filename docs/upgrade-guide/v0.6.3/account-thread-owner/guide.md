---
kind: upgrade-guide
description: 帳號登入不再看得到所有人的對話，只看得到自己開的；會話日誌格式升到 57，新版碰過的對話舊版讀不了。
---

# 帳號只看得到自己開的對話，會話日誌格式升到 57

## 變更

- **對話按帳號隔離**（[#3755](https://github.com/DemianLi/nexus-agent/issues/3755)）：
  - 舊行為：用帳號密碼登入的人，不論角色，對話列表看得到所有對話，每一條都打得開。
  - 新行為：帳號開的新對話記下開它的帳號，只有那個帳號看得到、打得開；開發者管理員（`developer-admin`）也打不開別人的。
    沒記開它的帳號的舊對話（帳號上線前開的），帳號裡只有開發者管理員看得到、打得開。嵌入版不變：換票登入的身分照舊只打得開自己開的，
    帳號打不開嵌入版的對話。
- **會話日誌格式升到 57**：帳號開的對話，header 寫 `"owner":{"userId":"<帳號 id>"}`，不帶 `embedOrigin` 與 `profile`。
  格式 56 的讀方會把這種 header 當成壞檔，所以升版讓舊版在讀之前就以格式太新停下。每一版改了什麼，紀錄在
  [`packages/nexus-core/src/session-store.ts`](../../../../harness/packages/nexus-core/src/session-store.ts) 裡 `SESSION_LOG_FORMAT_VERSION` 的說明（〈57〉那一段）。
  續接與遷移同 [53](../../v0.6.0/session-log-format-53/guide.md) 那一份、單向：世代檔換成 `session.v57.jsonl`，續接不補擁有者。
  新版續接過或新開的對話，退回格式 56 以前的版本之後都讀不了；新版沒碰過的照常讀得到。

受影響的：靠帳號登入看全部對話的人（之後只看得到自己的，舊對話要用開發者管理員的帳號看）；之後可能要退回舊版的主機；自己解析會話日誌、讀 header 的 `owner` 的程式。

## 遷移

1. 往前升不用改設定。帳號上線前開的舊對話要繼續看的，用開發者管理員的帳號登入；還沒有的話先建：
   `pnpm --filter @nexus/harness account add --id <帳號> --role developer-admin`（發佈包裡是 `nexus-account`，見 [`operations.md`〈帳號密碼登入〉](../../../operations.md#帳號密碼登入)）。
2. 可能要退回的話，同 [53](../../v0.6.0/session-log-format-53/guide.md) 那一份的第 2 步：升級前備份整個 home（給了 `--session-log` 的話連那個目錄），退回時還原備份，不要只把程式換回去。
3. 自己解析會話日誌的程式：header 有 `owner` 而沒有 `embedOrigin` 的，是帳號開的對話，`owner.userId` 是帳號 id；有 `embedOrigin` 的照舊是嵌入版的。
4. 確認：用一般帳號登入、開一條新對話送一句話，那條對話的目錄裡是 `session.v57.jsonl`，header 有 `"owner":{"userId":"<那個帳號>"}`、沒有 `embedOrigin`；
   換另一個帳號登入（開發者管理員也一樣），對話列表裡沒有那一條。
