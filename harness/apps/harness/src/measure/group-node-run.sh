#!/bin/sh
# 用法：group-node-run.sh <src/measure 底下的入口> ；環境變數見入口檔頭。先編 lib：
#   node_modules/.bin/tsdown --config harness/apps/harness/src/measure/group-node.tsdown.config.mjs
# 驅動用另外拷貝的一份 node 跑：同一個 inode 的程式碼頁會攤到驅動頭上，被量的 Pss 就少算。
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../../../.." && pwd)
export ROOT_DIR="${ROOT_DIR:-/tmp/gn}"
mkdir -p "$ROOT_DIR"
MEASURED_NODE=$(readlink -f "$(command -v node)")
export MEASURED_NODE
cp -f "$MEASURED_NODE" "$ROOT_DIR/node-driver.$$"
trap 'rm -f "$ROOT_DIR/node-driver.$$"' EXIT
cd "$here/../.."
TSX_TSCONFIG_PATH="$root/tsconfig.runtime.json" "$ROOT_DIR/node-driver.$$" --import tsx "src/measure/$1"
