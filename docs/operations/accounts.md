# 管理帳號

這一頁給主機管理者和網頁管理員。角色權限、端點和設定值見[帳號查閱表](../reference/accounts.md)。

## 建第一個帳號

serve 開著或停著都能建，建好不用重啟。serve 開著時，先挑沒有人在登入的時候做。

1. 在主機上執行指令。`admin` 換成你要的帳號。

   用 systemd 部署：

   ```bash
   sudo -u nexus-agent env NEXUS_AGENT_HOME=/var/lib/nexus-agent node /opt/nexus-agent/current/lib/account-cli.js add --id admin --role developer-admin
   ```

   用 Docker 部署：

   ```bash
   docker exec -it nexus-agent node /opt/nexus-agent/current/lib/account-cli.js add --id admin --role developer-admin
   ```

   在原始碼目錄開發：

   ```bash
   pnpm --filter @nexus/harness account add --id admin --role developer-admin
   ```

2. 照提示輸入兩次密碼。畫面不會顯示密碼。預設最少 12 個字。
3. 看到 `已建帳號 admin（developer-admin）。` 之後，到網頁登入一次。登不進去就回到第 1 步再建一次。

serve 啟動時帶了 `--patch`，這個指令也要帶同一組 `--patch`，才會用到同一套密碼規則。

用腳本建帳號時，把密碼從標準輸入送進去。Docker 要改用 `docker exec -i`，不加 `-t`。指令不收密碼參數，因為同一台主機的人用 `ps` 看得到。

能寫 `NEXUS_AGENT_HOME` 的人，用這個指令就能建任何角色的帳號。不要把這個資料夾開放給別人。

## 建其他人的帳號

1. 用管理員帳號登入，按頂列的**帳號管理**。
2. 按**建立帳號**，填帳號、角色和初始密碼，再按**建立**。
3. 把帳號和初始密碼交給使用的人。那個人第一次登入時，要先換密碼。

買方管理員只能建一般使用者。開發者管理員只能建兩種管理員。

## 有人忘記密碼

1. 在**帳號管理**找到那個帳號，按**發重設符記**。
2. 按**複製**，把符記交給帳號的主人。符記只顯示一次，關掉就要重發。
3. 請對方在登入頁按**改用重設符記登入**，登入後設新密碼。

符記只能用一次，預設 24 小時後過期。重發之後，舊的符記就不能用。符記也能解開鎖定。

帳號旁邊沒有按鈕，表示那個帳號不歸你管。買方管理員管一般使用者，開發者管理員管兩種管理員。

唯一的開發者管理員忘記密碼時，照[建第一個帳號](#建第一個帳號)另建一個開發者管理員，再用新帳號發符記給舊帳號。

## 帳號被鎖住

預設連續輸錯 5 次會鎖 15 分鐘，時間到自動解開。不能等的話，照[有人忘記密碼](#有人忘記密碼)發符記。

登入頁不會說帳號被鎖。要確認原因，見[查誰做了什麼](#查誰做了什麼)。

## 停用帳號

在**帳號管理**找到那個帳號，按**停用**。那個帳號的所有登入會立刻失效，開著的對話頁會回到登入頁。

按**啟用**可以恢復。停用之前的登入不會回來，要重新登入。

沒有刪除帳號的功能。不再用的帳號，停用就好。

## 恢復閒置過久的帳號

帳號預設超過 90 天沒登入就不能登入，清單上標**閒置過久，登入不了**。按**啟用**或發符記都沒有用。

1. 先把不該再用的帳號停用。下一步調高天數之後，其他閒置帳號也能登入。
2. 把 `account-policy` 的 `idleDisableDays` 調到比閒置天數大，做法見[改密碼和登入規則](#改密碼和登入規則)。
3. 請帳號的主人登入一次。
4. 把 `idleDisableDays` 改回原值，再重啟一次。

## 改密碼和登入規則

重啟會斷開進行中的對話，所有人也要重新登入。先挑沒有人在用的時候做。

1. 在 serve 的 `--patch` 檔加上要改的那一列。沒寫的欄位會回到出廠值，所以之前改過的欄位也要寫。

   ```yaml
   - id: account-policy
     config:
       idleDisableDays: 180
   ```

   還沒有 `--patch` 檔，就建一個，再把 `--patch <檔>` 加到 serve 的啟動指令。檔案的擁有者要是執行 serve 的帳號，也不能放在 `--workspace` 的資料夾裡。

2. 重啟 serve。

   用 systemd 部署：

   ```bash
   sudo systemctl restart nexus-agent
   ```

   用 Docker 部署：

   ```bash
   docker restart nexus-agent
   ```

可以改的欄位見[設定](../reference/accounts.md#設定)。欄位寫錯時，serve 會起不來。

## 查誰做了什麼

稽核紀錄在 `$NEXUS_AGENT_HOME/account-audit.jsonl`，一行一筆。

1. 查一個帳號最近的紀錄。`amy` 換成你要查的帳號。

   ```bash
   sudo -u nexus-agent grep '"id":"amy"' /var/lib/nexus-agent/account-audit.jsonl | tail -n 20
   ```

2. 看 `event` 是哪一種事件。登入失敗的原因在 `reason`。

每種事件記什麼，見[稽核事件](../reference/accounts.md#稽核事件)。帳號打錯而不存在時，紀錄裡不會有那個帳號，所以這個指令查不到。
