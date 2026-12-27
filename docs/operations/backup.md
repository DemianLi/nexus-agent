# 備份與還原

這一頁給主機管理者。會話日誌、附件、每條對話的檔案、帳號和刪除紀錄要對得上，所以整個資料目錄一起備份，不要只挑 `sessions/`。

- `<日期>` 換成實際的值，例如 `20261228`。同一天備份第二次就用別的，例如 `20261228-2`。還原時填當初備份用的那個。
- `<版本>` 只有 Docker 用得到，換成主機上有的任何一版映像。
- 備份裡有密碼雜湊和 API key，不要放到別人讀得到的地方。
- 工作區和 `--patch` 檔不在資料目錄，這一頁不處理，要自己備份。

## 要備份哪些目錄

資料目錄一定要。用設定把日誌、刪掉的對話或其他檔搬到別處的，那些也要，見[不在資料目錄裡的檔](../reference/home-files.md#不在資料目錄裡的檔)。每一個各做一次，指令只有第一行不一樣：

| 變數 | 填什麼 | 資料目錄 | 例：日誌搬到別處 |
| --- | --- | --- | --- |
| `d` | 目錄或檔案的絕對路徑。Docker 填容器裡的路徑 | `/var/lib/nexus-agent` | `/srv/nexus-agent/session-logs` |
| `n` | 備份檔的名字，每個目錄要不一樣 | `home` | `session-logs` |
| `s` | 只有 Docker 要填，掛在 `d` 的 volume 名稱或主機目錄 | `nexus-home` | `nexus-logs` |

Docker 用 `docker inspect --format '{{json .Mounts}}' nexus-agent` 看掛了哪些。

## 備份

1. 停掉 serve。

   systemd 部署，要印 `沒有 serve`：

   ```bash
   sudo systemctl stop nexus-agent
   sudo -u nexus-agent flock -n /var/lib/nexus-agent/serve.lock true && echo 沒有 serve
   ```

   Docker 部署：

   ```bash
   docker stop -t 45 nexus-agent
   ```

2. 打包，再跟原本的內容比一次。每個目錄都要印 `備份好了 root 600`。

   systemd 部署：

   ```bash
   d=/var/lib/nexus-agent n=home
   sudo mkdir -p /var/backups
   sudo sh -c 'umask 077; p=$(dirname "$1"); f=/var/backups/nexus-agent-$2-<日期>.tar
     test ! -e "$f" || { echo "已經有 $f"; exit 1; }
     tar -cpf "$f.part" -C "$p" "$(basename "$1")" && tar -df "$f.part" -C "$p" \
       && mv "$f.part" "$f" && stat -c "備份好了 %U %a %n" "$f"' sh "$d" "$n"
   ```

   Docker 部署：

   ```bash
   s=nexus-home d=/var/lib/nexus-agent n=home
   docker run --rm --user 0 --entrypoint sh \
     -v "$s:$d:ro" -v /var/backups:/var/backups nexus-agent:<版本> \
     -c 'umask 077; p=$(dirname "$1"); f=/var/backups/nexus-agent-$2-<日期>.tar
     test ! -e "$f" || { echo "已經有 $f"; exit 1; }
     tar -cpf "$f.part" -C "$p" "$(basename "$1")" && tar -df "$f.part" -C "$p" \
       && mv "$f.part" "$f" && stat -c "備份好了 %U %a %n" "$f"' sh "$d" "$n"
   ```

   沒印就是沒有備份，不要往下做。原本的資料沒有動過。

   - 印 `已經有`：換一個 `<日期>` 再做。那一份是以前的備份，不要刪。
   - 其他訊息，例如 `No space left on device`：處理好原因，用 `sudo rm` 刪掉結尾是 `.part` 的檔，再做一次。它沒寫完，不能拿來還原。
   - 現在處理不了：刪掉 `.part`，照第 3 步啟動原本的版本，改天再做。

3. 啟動 serve。

   systemd 部署：

   ```bash
   sudo systemctl start nexus-agent
   ```

   Docker 部署：

   ```bash
   docker start nexus-agent
   ```

## 還原

**備份之後新寫的對話、帳號和設定都會換回舊的。** 只想救回刪掉的對話，照[復原刪掉的對話](session-log.md#復原刪掉的對話)。程式要跟備份時同一版，不同版的照[退回舊版](upgrade.md#退回舊版)。

1. 照[備份](#備份)第 1 步停掉 serve。
2. 還原。它先把現在的內容另外打包留著，確認完整了才清空，再解開備份。當時備份了幾個目錄，就每一個都做一次，少一個就會有對話不見。每次都要印 `留好了` 和 `還原好了`。

   目錄整個不見了的，先用 `sudo mkdir -p` 建一個空的。

   systemd 部署：

   ```bash
   d=/var/lib/nexus-agent n=home
   sudo sh -c 'umask 077; p=$(dirname "$1"); f=/var/backups/nexus-agent-$2-<日期>.tar
     k=/var/backups/nexus-agent-$2-before-restore-$(date +%Y%m%d-%H%M%S).tar
     test ! -e "$k" && tar -tf "$f" >/dev/null && tar -cpf "$k.part" -C "$p" "$(basename "$1")" && tar -df "$k.part" -C "$p" \
       && mv "$k.part" "$k" && echo "留好了 $k" && find "$1" -mindepth 1 -delete \
       && tar -xpf "$f" -C "$p" && stat -c "還原好了 %U %a %n" "$1"' sh "$d" "$n"
   ```

   Docker 部署：

   ```bash
   s=nexus-home d=/var/lib/nexus-agent n=home
   docker run --rm --user 0 --entrypoint sh \
     -v "$s:$d" -v /var/backups:/var/backups nexus-agent:<版本> \
     -c 'umask 077; p=$(dirname "$1"); f=/var/backups/nexus-agent-$2-<日期>.tar
     k=/var/backups/nexus-agent-$2-before-restore-$(date +%Y%m%d-%H%M%S).tar
     test ! -e "$k" && tar -tf "$f" >/dev/null && tar -cpf "$k.part" -C "$p" "$(basename "$1")" && tar -df "$k.part" -C "$p" \
       && mv "$k.part" "$k" && echo "留好了 $k" && find "$1" -mindepth 1 -delete \
       && tar -xpf "$f" -C "$p" && stat -c "還原好了 %U %a %n" "$1"' sh "$d" "$n"
   ```

   資料目錄要印 `還原好了 nexus-agent 700`。沒印 `還原好了`，就先不要啟動：

   - 沒印 `留好了`：現在的資料沒有動過。處理好原因，用 `sudo rm` 刪掉結尾是 `.part` 的檔，再做一次。
   - 印了 `留好了` 才失敗：目錄裡只有一部分。處理好原因，再做一次。原本的資料在第一次印的那個 `before-restore` 檔裡，不要刪。

3. 照[備份](#備份)第 3 步啟動 serve。打開一條備份之前的對話，內容要在，送一句話要有回覆。

確定不用再換回來之後，才刪掉 `before-restore` 檔。
