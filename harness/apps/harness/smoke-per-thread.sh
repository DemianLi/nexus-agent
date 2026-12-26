#!/usr/bin/env bash
# 暫時分支專用：讓現有的 smoke.yml 跑一輪 per-thread 加組合模式。不合併。
set -euo pipefail

root="$(git rev-parse --show-toplevel)"
# 編譯與安裝一律不帶金鑰。
clean=(env -u NVIDIA_API_KEY)

cd "$root/harness/native/sandbox-spawner"
target="$(uname -m)-unknown-linux-musl"
"${clean[@]}" rustup toolchain install "$(sed -n 's/^channel = "\(.*\)"$/\1/p' rust-toolchain.toml)" --profile minimal --target "$target"
cc_env="$(mktemp)"
"${clean[@]}" CACHE_HIT=false ALLOW_GCC_FALLBACK=true GITHUB_ENV="$cc_env" "$root/.github/scripts/install-musl-debs.sh"
set -a
. "$cc_env"
set +a
"${clean[@]}" cargo build --release --locked --workspace --target "$target"

bin="$PWD/target/$target/release"
for name in nexus-supervisor nexus-host nexus-composition; do
  test -x "$bin/$name"
done

cd "$root/harness/apps/harness"
NEXUS_E2E_PROCESS_MODEL=per-thread NEXUS_E2E_COMPOSITION=1 NEXUS_SUPERVISOR_BIN="$bin/nexus-supervisor" \
  exec pnpm exec vitest run --config vitest.smoke.config.ts --reporter=default
