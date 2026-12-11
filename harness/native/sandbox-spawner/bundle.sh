#!/bin/sh
# 把四支 release 執行檔（spawner、監督行程、宿主、組合行程）與連進去的程式碼的授權全文打成 bundle，交給 `pnpm run release:pack --spawner`。
# bundle 的形狀與產物裡的檢查在 harness/scripts/release/spawner.ts。
#
# 用法：在這個目錄、`cargo build --release --locked --workspace --target "$(uname -m)-unknown-linux-musl"` 之後跑 `./bundle.sh <輸出目錄>`。
# 連進執行檔的 crate 用 `cargo tree -p nexus-sandbox-spawner -p nexus-host -e normal,no-proc-macro` 收（兩個 package 的聯集），授權檔從 cargo 的 registry 原始碼複製；
# 標準函式庫的版權說明從工具鏈複製；musl 與 LLVM libunwind 的授權原文從 licenses/ 複製。
set -eu

out=$1
target="$(uname -m)-unknown-linux-musl"
licenses="$out/licenses/sandbox-spawner"
rm -rf "$out"
mkdir -p "$out/native" "$licenses/rust-std"
for binary in nexus-sandbox-spawner nexus-supervisor nexus-host nexus-composition; do
  install -m 0755 "target/$target/release/$binary" "$out/native/$binary"
done
cp "$(rustc --print sysroot)/share/doc/rust/COPYRIGHT-library.html" "$licenses/rust-std/"

# licenses/ 底下的 LLVM 版本要跟工具鏈的一致，換了工具鏈就要換授權原文。
llvm=$(rustc -vV | sed -n 's/^LLVM version: //p')
if [ ! -d "licenses/llvm-libunwind-$llvm" ]; then
  echo "bundle.sh：工具鏈的 LLVM 是 $llvm，licenses/ 沒有 llvm-libunwind-$llvm" >&2
  exit 1
fi
cp -R licenses/. "$licenses/"

cargo tree --locked -p nexus-sandbox-spawner -p nexus-host --target "$target" -e normal,no-proc-macro --prefix none --format '{p}' |
  awk 'NF { print $1, $2 }' | sort -u |
  while read -r name version; do
    case "$name" in nexus-sandbox-spawner | nexus-host) continue ;; esac
    version=${version#v}
    src=$(ls -d "${CARGO_HOME:-$HOME/.cargo}"/registry/src/*/"$name-$version" | head -n 1)
    dst="$licenses/$name-$version"
    mkdir -p "$dst"
    find "$src" -maxdepth 1 -type f \( -iname 'LICENSE*' -o -iname 'COPYING*' -o -iname 'COPYRIGHT*' -o -iname 'NOTICE*' \) \
      -exec cp {} "$dst/" \;
    if [ -z "$(ls "$dst")" ]; then
      echo "bundle.sh：$name $version 的原始碼裡找不到授權檔" >&2
      exit 1
    fi
  done
