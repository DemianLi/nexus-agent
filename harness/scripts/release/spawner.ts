/**
 * 原生執行檔（`harness/native/sandbox-spawner/` 這個 cargo workspace）在產物裡的樣子：沙箱 spawner（[#1946](https://github.com/DemianLi/nexus-agent/issues/1946)）、
 * 監督行程、宿主與組合行程（[#3956](https://github.com/DemianLi/nexus-agent/issues/3956)），清單見 {@link NATIVE_BINARIES}。
 *
 * 產物裡的執行檔只由 `.github/actions/sandbox-spawner` 編（ci.yml 與 release.yml 共用），目標是靜態連結 musl 的
 * `<arch>-unknown-linux-musl`。編好的執行檔與連進去的程式碼（crate、標準函式庫、musl、LLVM libunwind）的授權全文打成一份
 * bundle 交給 `pack.ts --spawner`。這裡定 bundle 與產物裡的位置、連進執行檔的 crate 與 C 函式庫清單，以及對執行檔本身的檢查。
 *
 * @module
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { ROOT } from '../workspace-packages.js';

import { SPAWNER_PATH } from '../../apps/harness/src/sandbox-protocol.js';

export { SPAWNER_PATH };

/** 擁有執行檔的兩個 package：授權與 crate 清單是兩者的聯集。 */
export const NATIVE_PACKAGES = ['nexus-sandbox-spawner', 'nexus-host'] as const;

/** `pkg` 是 `Cargo.lock` 裡的 package，版本取自它。 */
export const NATIVE_BINARIES = [
  { path: SPAWNER_PATH, label: '沙箱 spawner', pkg: 'nexus-sandbox-spawner' },
  { path: 'native/nexus-supervisor', label: '監督行程', pkg: 'nexus-sandbox-spawner' },
  { path: 'native/nexus-host', label: '宿主', pkg: 'nexus-host' },
  { path: 'native/nexus-composition', label: '組合行程', pkg: 'nexus-host' },
] as const;

/**
 * 連進執行檔、授權不在 `PERMISSIVE_LICENSES` 上但審過的 crate：名字對到唯一放行的授權字串（#3956）。
 * 兩種都是寬鬆授權（只要附授權全文），不加進共用清單是為了不放寬 npm 那一側。
 */
export const REVIEWED_CRATE_LICENSES: ReadonlyMap<string, string> = new Map([
  ['foldhash', 'Zlib'],
  ...[
    'icu_collections',
    'icu_locale_core',
    'icu_normalizer',
    'icu_normalizer_data',
    'icu_properties',
    'icu_properties_data',
    'icu_provider',
    'litemap',
    'potential_utf',
    'tinystr',
    'writeable',
    'yoke',
    'zerofrom',
    'zerotrie',
    'zerovec',
  ].map((name): [string, string] => [name, 'Unicode-3.0']),
]);

/**
 * 連進執行檔的程式碼的授權全文：每個 crate 與 {@link SPAWNER_NATIVE_LIBS} 各一個 `<名>-<版本>/`，標準函式庫一個 `rust-std/`。
 */
export const SPAWNER_LICENSES_DIR = 'licenses/sandbox-spawner';

/** 標準函式庫的版權說明（工具鏈的 `share/doc/rust/COPYRIGHT-library.html`，列出它自己內附的第三方程式碼與全文）。 */
export const RUST_STD_COPYRIGHT = `${SPAWNER_LICENSES_DIR}/rust-std/COPYRIGHT-library.html`;

/** `Cargo.lock` 的位置。 */
export const SPAWNER_LOCK = 'harness/native/sandbox-spawner/Cargo.lock';

/** 一個 crate：`runtime` 為真的連進執行檔，假的只在編譯期跑（proc-macro 與它的相依）。 */
export interface SpawnerCrate {
  readonly name: string;
  readonly license: string;
  readonly repo: string;
  readonly runtime: boolean;
}

const DUAL = 'MIT OR Apache-2.0';
const GH = 'https://github.com/';

/**
 * `Cargo.lock` 裡這幾支執行檔用得到的每一個外部 crate（{@link spawnerLockedCrates}）。`Cargo.lock` 不帶授權，所以授權與 repository 寫在這裡（取自各 crate 的 `Cargo.toml`），
 * `Cargo.lock` 多一個或少一個都由 {@link spawnerCrateProblems} 擋。`runtime` 要跟 CI 的
 * `cargo tree -p nexus-sandbox-spawner -p nexus-host -e normal,no-proc-macro` 收到的一致，產物裡的授權目錄由 {@link spawnerProblems} 對。
 */
export const SPAWNER_CRATES: readonly SpawnerCrate[] = [
  {
    name: 'android_system_properties',
    license: DUAL,
    repo: `${GH}nical/android_system_properties`,
    runtime: false,
  },
  { name: 'arraydeque', license: DUAL, repo: `${GH}andylokandy/arraydeque`, runtime: true },
  {
    name: 'atomic-waker',
    license: 'Apache-2.0 OR MIT',
    repo: `${GH}smol-rs/atomic-waker`,
    runtime: true,
  },
  { name: 'autocfg', license: 'Apache-2.0 OR MIT', repo: `${GH}cuviper/autocfg`, runtime: false },
  { name: 'base64', license: DUAL, repo: `${GH}marshallpierce/rust-base64`, runtime: true },
  { name: 'bitflags', license: DUAL, repo: `${GH}bitflags/bitflags`, runtime: true },
  { name: 'block-buffer', license: DUAL, repo: `${GH}RustCrypto/utils`, runtime: true },
  { name: 'bumpalo', license: DUAL, repo: `${GH}fitzgen/bumpalo`, runtime: false },
  { name: 'bytes', license: 'MIT', repo: `${GH}tokio-rs/bytes`, runtime: true },
  { name: 'cc', license: DUAL, repo: `${GH}rust-lang/cc-rs`, runtime: false },
  { name: 'cfg-if', license: DUAL, repo: `${GH}rust-lang/cfg-if`, runtime: true },
  { name: 'chrono', license: DUAL, repo: `${GH}chronotope/chrono`, runtime: true },
  { name: 'combine', license: 'MIT', repo: `${GH}Marwes/combine`, runtime: false },
  {
    name: 'const-oid',
    license: 'Apache-2.0 OR MIT',
    repo: `${GH}RustCrypto/formats`,
    runtime: true,
  },
  { name: 'core-foundation', license: DUAL, repo: `${GH}servo/core-foundation-rs`, runtime: false },
  {
    name: 'core-foundation-sys',
    license: DUAL,
    repo: `${GH}servo/core-foundation-rs`,
    runtime: false,
  },
  { name: 'cpufeatures', license: DUAL, repo: `${GH}RustCrypto/utils`, runtime: true },
  { name: 'crypto-common', license: DUAL, repo: `${GH}RustCrypto/traits`, runtime: true },
  { name: 'digest', license: DUAL, repo: `${GH}RustCrypto/traits`, runtime: true },
  { name: 'displaydoc', license: DUAL, repo: `${GH}yaahc/displaydoc`, runtime: false },
  { name: 'enumflags2', license: DUAL, repo: `${GH}meithecatte/enumflags2`, runtime: true },
  { name: 'enumflags2_derive', license: DUAL, repo: `${GH}meithecatte/enumflags2`, runtime: false },
  {
    name: 'equivalent',
    license: 'Apache-2.0 OR MIT',
    repo: `${GH}indexmap-rs/equivalent`,
    runtime: true,
  },
  { name: 'errno', license: DUAL, repo: `${GH}lambda-fairy/rust-errno`, runtime: false },
  { name: 'find-msvc-tools', license: DUAL, repo: `${GH}rust-lang/cc-rs`, runtime: false },
  { name: 'foldhash', license: 'Zlib', repo: `${GH}orlp/foldhash`, runtime: true },
  { name: 'form_urlencoded', license: DUAL, repo: `${GH}servo/rust-url`, runtime: true },
  { name: 'futures', license: DUAL, repo: `${GH}rust-lang/futures-rs`, runtime: true },
  { name: 'futures-channel', license: DUAL, repo: `${GH}rust-lang/futures-rs`, runtime: true },
  { name: 'futures-core', license: DUAL, repo: `${GH}rust-lang/futures-rs`, runtime: true },
  { name: 'futures-executor', license: DUAL, repo: `${GH}rust-lang/futures-rs`, runtime: true },
  { name: 'futures-io', license: DUAL, repo: `${GH}rust-lang/futures-rs`, runtime: true },
  { name: 'futures-macro', license: DUAL, repo: `${GH}rust-lang/futures-rs`, runtime: false },
  { name: 'futures-sink', license: DUAL, repo: `${GH}rust-lang/futures-rs`, runtime: true },
  { name: 'futures-task', license: DUAL, repo: `${GH}rust-lang/futures-rs`, runtime: true },
  { name: 'futures-util', license: DUAL, repo: `${GH}rust-lang/futures-rs`, runtime: true },
  { name: 'getrandom', license: DUAL, repo: `${GH}rust-random/getrandom`, runtime: true },
  { name: 'hashbrown', license: DUAL, repo: `${GH}rust-lang/hashbrown`, runtime: true },
  { name: 'http', license: DUAL, repo: `${GH}hyperium/http`, runtime: true },
  { name: 'http-body', license: 'MIT', repo: `${GH}hyperium/http-body`, runtime: true },
  { name: 'http-body-util', license: 'MIT', repo: `${GH}hyperium/http-body`, runtime: true },
  { name: 'httparse', license: DUAL, repo: `${GH}seanmonstar/httparse`, runtime: true },
  { name: 'hybrid-array', license: DUAL, repo: `${GH}RustCrypto/hybrid-array`, runtime: true },
  { name: 'hyper', license: 'MIT', repo: `${GH}hyperium/hyper`, runtime: true },
  {
    name: 'hyper-rustls',
    license: 'Apache-2.0 OR ISC OR MIT',
    repo: `${GH}rustls/hyper-rustls`,
    runtime: true,
  },
  { name: 'hyper-util', license: 'MIT', repo: `${GH}hyperium/hyper-util`, runtime: true },
  { name: 'iana-time-zone', license: DUAL, repo: `${GH}strawlab/iana-time-zone`, runtime: false },
  {
    name: 'iana-time-zone-haiku',
    license: DUAL,
    repo: `${GH}strawlab/iana-time-zone`,
    runtime: false,
  },
  {
    name: 'icu_collections',
    license: 'Unicode-3.0',
    repo: `${GH}unicode-org/icu4x`,
    runtime: true,
  },
  {
    name: 'icu_locale_core',
    license: 'Unicode-3.0',
    repo: `${GH}unicode-org/icu4x`,
    runtime: true,
  },
  { name: 'icu_normalizer', license: 'Unicode-3.0', repo: `${GH}unicode-org/icu4x`, runtime: true },
  {
    name: 'icu_normalizer_data',
    license: 'Unicode-3.0',
    repo: `${GH}unicode-org/icu4x`,
    runtime: true,
  },
  { name: 'icu_properties', license: 'Unicode-3.0', repo: `${GH}unicode-org/icu4x`, runtime: true },
  {
    name: 'icu_properties_data',
    license: 'Unicode-3.0',
    repo: `${GH}unicode-org/icu4x`,
    runtime: true,
  },
  { name: 'icu_provider', license: 'Unicode-3.0', repo: `${GH}unicode-org/icu4x`, runtime: true },
  { name: 'idna', license: DUAL, repo: `${GH}servo/rust-url`, runtime: true },
  {
    name: 'idna_adapter',
    license: 'Apache-2.0 OR MIT',
    repo: `${GH}hsivonen/idna_adapter`,
    runtime: true,
  },
  {
    name: 'indexmap',
    license: 'Apache-2.0 OR MIT',
    repo: `${GH}indexmap-rs/indexmap`,
    runtime: true,
  },
  { name: 'ipnet', license: DUAL, repo: `${GH}krisprice/ipnet`, runtime: true },
  { name: 'itoa', license: DUAL, repo: `${GH}dtolnay/itoa`, runtime: true },
  { name: 'jni', license: DUAL, repo: `${GH}jni-rs/jni-rs`, runtime: false },
  { name: 'jni-macros', license: DUAL, repo: `${GH}jni-rs/jni-rs`, runtime: false },
  { name: 'jni-sys', license: DUAL, repo: `${GH}jni-rs/jni-sys`, runtime: false },
  { name: 'jni-sys-macros', license: DUAL, repo: `${GH}jni-rs/jni-sys`, runtime: false },
  {
    name: 'js-sys',
    license: DUAL,
    repo: `${GH}wasm-bindgen/wasm-bindgen/tree/master/crates/js-sys`,
    runtime: false,
  },
  { name: 'landlock', license: DUAL, repo: `${GH}landlock-lsm/rust-landlock`, runtime: true },
  { name: 'libc', license: DUAL, repo: `${GH}rust-lang/libc`, runtime: true },
  {
    name: 'linux-raw-sys',
    license: 'Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT',
    repo: `${GH}sunfishcode/linux-raw-sys`,
    runtime: true,
  },
  { name: 'litemap', license: 'Unicode-3.0', repo: `${GH}unicode-org/icu4x`, runtime: true },
  { name: 'log', license: DUAL, repo: `${GH}rust-lang/log`, runtime: true },
  { name: 'memchr', license: 'Unlicense OR MIT', repo: `${GH}BurntSushi/memchr`, runtime: true },
  { name: 'mio', license: 'MIT', repo: `${GH}tokio-rs/mio`, runtime: true },
  { name: 'num-traits', license: DUAL, repo: `${GH}rust-num/num-traits`, runtime: true },
  { name: 'once_cell', license: DUAL, repo: `${GH}matklad/once_cell`, runtime: true },
  { name: 'openssl-probe', license: DUAL, repo: `${GH}rustls/openssl-probe`, runtime: true },
  { name: 'percent-encoding', license: DUAL, repo: `${GH}servo/rust-url`, runtime: true },
  {
    name: 'pin-project-lite',
    license: 'Apache-2.0 OR MIT',
    repo: `${GH}taiki-e/pin-project-lite`,
    runtime: true,
  },
  { name: 'potential_utf', license: 'Unicode-3.0', repo: `${GH}unicode-org/icu4x`, runtime: true },
  { name: 'proc-macro2', license: DUAL, repo: `${GH}dtolnay/proc-macro2`, runtime: false },
  { name: 'quote', license: DUAL, repo: `${GH}dtolnay/quote`, runtime: false },
  { name: 'reqwest', license: DUAL, repo: `${GH}seanmonstar/reqwest`, runtime: true },
  { name: 'ring', license: 'Apache-2.0 AND ISC', repo: `${GH}briansmith/ring`, runtime: true },
  {
    name: 'rmcp',
    license: 'Apache-2.0',
    repo: `${GH}modelcontextprotocol/rust-sdk`,
    runtime: true,
  },
  { name: 'rustc_version', license: DUAL, repo: `${GH}djc/rustc-version-rs`, runtime: false },
  {
    name: 'rustix',
    license: 'Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT',
    repo: `${GH}bytecodealliance/rustix`,
    runtime: true,
  },
  {
    name: 'rustls',
    license: 'Apache-2.0 OR ISC OR MIT',
    repo: `${GH}rustls/rustls`,
    runtime: true,
  },
  {
    name: 'rustls-native-certs',
    license: 'Apache-2.0 OR ISC OR MIT',
    repo: `${GH}rustls/rustls-native-certs`,
    runtime: true,
  },
  { name: 'rustls-pki-types', license: DUAL, repo: `${GH}rustls/pki-types`, runtime: true },
  {
    name: 'rustls-platform-verifier',
    license: DUAL,
    repo: `${GH}rustls/rustls-platform-verifier`,
    runtime: true,
  },
  {
    name: 'rustls-platform-verifier-android',
    license: DUAL,
    repo: `${GH}rustls/rustls-platform-verifier`,
    runtime: false,
  },
  { name: 'rustls-webpki', license: 'ISC', repo: `${GH}rustls/webpki`, runtime: true },
  { name: 'rustversion', license: DUAL, repo: `${GH}dtolnay/rustversion`, runtime: false },
  {
    name: 'same-file',
    license: 'Unlicense OR MIT',
    repo: `${GH}BurntSushi/same-file`,
    runtime: false,
  },
  { name: 'saphyr-parser', license: DUAL, repo: `${GH}saphyr-rs/saphyr`, runtime: true },
  { name: 'schannel', license: 'MIT', repo: `${GH}steffengy/schannel-rs`, runtime: false },
  {
    name: 'security-framework',
    license: DUAL,
    repo: `${GH}kornelski/rust-security-framework`,
    runtime: false,
  },
  {
    name: 'security-framework-sys',
    license: DUAL,
    repo: `${GH}kornelski/rust-security-framework`,
    runtime: false,
  },
  { name: 'semver', license: DUAL, repo: `${GH}dtolnay/semver`, runtime: false },
  { name: 'serde', license: DUAL, repo: `${GH}serde-rs/serde`, runtime: true },
  { name: 'serde_core', license: DUAL, repo: `${GH}serde-rs/serde`, runtime: true },
  { name: 'serde_derive', license: DUAL, repo: `${GH}serde-rs/serde`, runtime: false },
  { name: 'serde_json', license: DUAL, repo: `${GH}serde-rs/json`, runtime: true },
  { name: 'sha2', license: DUAL, repo: `${GH}RustCrypto/hashes`, runtime: true },
  { name: 'shlex', license: DUAL, repo: `${GH}comex/rust-shlex`, runtime: false },
  {
    name: 'simd_cesu8',
    license: 'Apache-2.0 OR MIT',
    repo: `${GH}seancroach/simd_cesu8`,
    runtime: false,
  },
  { name: 'simdutf8', license: DUAL, repo: `${GH}rusticstuff/simdutf8`, runtime: false },
  { name: 'slab', license: 'MIT', repo: `${GH}tokio-rs/slab`, runtime: true },
  { name: 'smallvec', license: DUAL, repo: `${GH}servo/rust-smallvec`, runtime: true },
  { name: 'socket2', license: DUAL, repo: `${GH}rust-lang/socket2`, runtime: true },
  { name: 'sse-stream', license: DUAL, repo: `${GH}4t145/sse-stream`, runtime: true },
  {
    name: 'stable_deref_trait',
    license: DUAL,
    repo: `${GH}storyyeller/stable_deref_trait`,
    runtime: true,
  },
  {
    name: 'subtle',
    license: 'BSD-3-Clause',
    repo: `${GH}dalek-cryptography/subtle`,
    runtime: true,
  },
  { name: 'syn', license: DUAL, repo: `${GH}dtolnay/syn`, runtime: false },
  { name: 'sync_wrapper', license: 'Apache-2.0', repo: `${GH}Actyx/sync_wrapper`, runtime: true },
  { name: 'synstructure', license: 'MIT', repo: `${GH}mystor/synstructure`, runtime: false },
  { name: 'thiserror', license: DUAL, repo: `${GH}dtolnay/thiserror`, runtime: true },
  { name: 'thiserror-impl', license: DUAL, repo: `${GH}dtolnay/thiserror`, runtime: false },
  { name: 'tinystr', license: 'Unicode-3.0', repo: `${GH}unicode-org/icu4x`, runtime: true },
  { name: 'tokio', license: 'MIT', repo: `${GH}tokio-rs/tokio`, runtime: true },
  { name: 'tokio-macros', license: 'MIT', repo: `${GH}tokio-rs/tokio`, runtime: false },
  { name: 'tokio-rustls', license: DUAL, repo: `${GH}rustls/tokio-rustls`, runtime: true },
  { name: 'tokio-stream', license: 'MIT', repo: `${GH}tokio-rs/tokio`, runtime: true },
  { name: 'tokio-util', license: 'MIT', repo: `${GH}tokio-rs/tokio`, runtime: true },
  { name: 'tower', license: 'MIT', repo: `${GH}tower-rs/tower`, runtime: true },
  { name: 'tower-http', license: 'MIT', repo: `${GH}tower-rs/tower-http`, runtime: true },
  { name: 'tower-layer', license: 'MIT', repo: `${GH}tower-rs/tower`, runtime: true },
  { name: 'tower-service', license: 'MIT', repo: `${GH}tower-rs/tower`, runtime: true },
  { name: 'tracing', license: 'MIT', repo: `${GH}tokio-rs/tracing`, runtime: true },
  { name: 'tracing-attributes', license: 'MIT', repo: `${GH}tokio-rs/tracing`, runtime: false },
  { name: 'tracing-core', license: 'MIT', repo: `${GH}tokio-rs/tracing`, runtime: true },
  { name: 'try-lock', license: 'MIT', repo: `${GH}seanmonstar/try-lock`, runtime: true },
  { name: 'typenum', license: DUAL, repo: `${GH}paholg/typenum`, runtime: true },
  {
    name: 'unicode-ident',
    license: '(MIT OR Apache-2.0) AND Unicode-3.0',
    repo: `${GH}dtolnay/unicode-ident`,
    runtime: false,
  },
  { name: 'untrusted', license: 'ISC', repo: `${GH}briansmith/untrusted`, runtime: true },
  { name: 'url', license: DUAL, repo: `${GH}servo/rust-url`, runtime: true },
  {
    name: 'utf8_iter',
    license: 'Apache-2.0 OR MIT',
    repo: `${GH}hsivonen/utf8_iter`,
    runtime: true,
  },
  {
    name: 'utf_types',
    license: 'Apache-2.0 OR MIT',
    repo: `${GH}hsivonen/utf_types`,
    runtime: true,
  },
  { name: 'walkdir', license: 'Unlicense OR MIT', repo: `${GH}BurntSushi/walkdir`, runtime: false },
  { name: 'want', license: 'MIT', repo: `${GH}seanmonstar/want`, runtime: true },
  {
    name: 'wasi',
    license: 'Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT',
    repo: `${GH}bytecodealliance/wasi`,
    runtime: false,
  },
  { name: 'wasm-bindgen', license: DUAL, repo: `${GH}wasm-bindgen/wasm-bindgen`, runtime: false },
  {
    name: 'wasm-bindgen-futures',
    license: DUAL,
    repo: `${GH}wasm-bindgen/wasm-bindgen/tree/master/crates/futures`,
    runtime: false,
  },
  {
    name: 'wasm-bindgen-macro',
    license: DUAL,
    repo: `${GH}wasm-bindgen/wasm-bindgen/tree/master/crates/macro`,
    runtime: false,
  },
  {
    name: 'wasm-bindgen-macro-support',
    license: DUAL,
    repo: `${GH}wasm-bindgen/wasm-bindgen/tree/main/crates/macro-support`,
    runtime: false,
  },
  {
    name: 'wasm-bindgen-shared',
    license: DUAL,
    repo: `${GH}wasm-bindgen/wasm-bindgen/tree/master/crates/shared`,
    runtime: false,
  },
  { name: 'wasm-streams', license: DUAL, repo: `${GH}MattiasBuelens/wasm-streams`, runtime: false },
  {
    name: 'web-sys',
    license: DUAL,
    repo: `${GH}wasm-bindgen/wasm-bindgen/tree/master/crates/web-sys`,
    runtime: false,
  },
  {
    name: 'webpki-root-certs',
    license: 'CDLA-Permissive-2.0',
    repo: `${GH}rustls/webpki-roots`,
    runtime: false,
  },
  {
    name: 'winapi-util',
    license: 'Unlicense OR MIT',
    repo: `${GH}BurntSushi/winapi-util`,
    runtime: false,
  },
  { name: 'windows-core', license: DUAL, repo: `${GH}microsoft/windows-rs`, runtime: false },
  { name: 'windows-implement', license: DUAL, repo: `${GH}microsoft/windows-rs`, runtime: false },
  { name: 'windows-interface', license: DUAL, repo: `${GH}microsoft/windows-rs`, runtime: false },
  { name: 'windows-link', license: DUAL, repo: `${GH}microsoft/windows-rs`, runtime: false },
  { name: 'windows-result', license: DUAL, repo: `${GH}microsoft/windows-rs`, runtime: false },
  { name: 'windows-strings', license: DUAL, repo: `${GH}microsoft/windows-rs`, runtime: false },
  { name: 'windows-sys', license: DUAL, repo: `${GH}microsoft/windows-rs`, runtime: false },
  { name: 'windows-targets', license: DUAL, repo: `${GH}microsoft/windows-rs`, runtime: false },
  {
    name: 'windows_aarch64_gnullvm',
    license: DUAL,
    repo: `${GH}microsoft/windows-rs`,
    runtime: false,
  },
  {
    name: 'windows_aarch64_msvc',
    license: DUAL,
    repo: `${GH}microsoft/windows-rs`,
    runtime: false,
  },
  { name: 'windows_i686_gnu', license: DUAL, repo: `${GH}microsoft/windows-rs`, runtime: false },
  {
    name: 'windows_i686_gnullvm',
    license: DUAL,
    repo: `${GH}microsoft/windows-rs`,
    runtime: false,
  },
  { name: 'windows_i686_msvc', license: DUAL, repo: `${GH}microsoft/windows-rs`, runtime: false },
  { name: 'windows_x86_64_gnu', license: DUAL, repo: `${GH}microsoft/windows-rs`, runtime: false },
  {
    name: 'windows_x86_64_gnullvm',
    license: DUAL,
    repo: `${GH}microsoft/windows-rs`,
    runtime: false,
  },
  { name: 'windows_x86_64_msvc', license: DUAL, repo: `${GH}microsoft/windows-rs`, runtime: false },
  { name: 'writeable', license: 'Unicode-3.0', repo: `${GH}unicode-org/icu4x`, runtime: true },
  { name: 'yoke', license: 'Unicode-3.0', repo: `${GH}unicode-org/icu4x`, runtime: true },
  { name: 'yoke-derive', license: 'Unicode-3.0', repo: `${GH}unicode-org/icu4x`, runtime: false },
  { name: 'zerofrom', license: 'Unicode-3.0', repo: `${GH}unicode-org/icu4x`, runtime: true },
  {
    name: 'zerofrom-derive',
    license: 'Unicode-3.0',
    repo: `${GH}unicode-org/icu4x`,
    runtime: false,
  },
  { name: 'zeroize', license: 'Apache-2.0 OR MIT', repo: `${GH}RustCrypto/utils`, runtime: true },
  { name: 'zerotrie', license: 'Unicode-3.0', repo: `${GH}unicode-org/icu4x`, runtime: true },
  { name: 'zerovec', license: 'Unicode-3.0', repo: `${GH}unicode-org/icu4x`, runtime: true },
  {
    name: 'zerovec-derive',
    license: 'Unicode-3.0',
    repo: `${GH}unicode-org/icu4x`,
    runtime: false,
  },
  { name: 'zmij', license: 'MIT', repo: `${GH}dtolnay/zmij`, runtime: true },
];

/** 工具鏈自帶、跟著標準函式庫連進執行檔的 C 函式庫。`Cargo.lock` 不列它們，版本跟著工具鏈，記在 {@link SPAWNER_NATIVE_LIBS}。 */
export interface SpawnerNativeLib {
  readonly name: string;
  readonly version: string;
  /** SPDX 運算式；SBOM 照抄，`licenseProblems` 的審過例外照字串比對。 */
  readonly license: string;
  /** 聲明檔表格裡的連結。 */
  readonly repo: string;
}

/**
 * Rust 的 musl target 自帶的 C 函式庫：musl 本身，以及標準函式庫的 unwind 用的 LLVM libunwind（`panic = "abort"` 也連）。
 * 授權原文放在 {@link NATIVE_LICENSES_SOURCE} 的 `<名>-<版本>/`，兩邊由測試對；LLVM 的版本另由 `bundle.sh` 對 `rustc -vV`。
 */
export const SPAWNER_NATIVE_LIBS: readonly SpawnerNativeLib[] = [
  {
    name: 'llvm-libunwind',
    version: '22.1.8',
    license: 'Apache-2.0 WITH LLVM-exception',
    repo: 'https://github.com/llvm/llvm-project',
  },
  { name: 'musl', version: '1.2.5', license: 'MIT', repo: 'https://musl.libc.org/' },
];

/** {@link SPAWNER_NATIVE_LIBS} 授權原文在 repo 裡的位置，`bundle.sh` 從這裡複製。 */
export const NATIVE_LICENSES_SOURCE = 'harness/native/sandbox-spawner/licenses';

/** {@link SPAWNER_NATIVE_LIBS} 的授權目錄名（`<名>-<版本>`）。 */
export function nativeLicenseDirs(): string[] {
  return SPAWNER_NATIVE_LIBS.map((entry) => `${entry.name}-${entry.version}`).sort();
}

/** `Cargo.lock` 的一個 `[[package]]`。`checksum` 是 registry 上 `.crate` 檔的 SHA-256（十六進位），自己的 crate 沒有。 */
export interface LockedCrate {
  readonly name: string;
  readonly version: string;
  readonly checksum?: string;
}

/**
 * `Cargo.lock` 的 `[[package]]`，同名多版本各一列。
 *
 * @param text - `Cargo.lock` 全文。
 * @returns 依出現順序。
 */
export function lockedCrates(text: string): LockedCrate[] {
  const crates: LockedCrate[] = [];
  for (const block of text.split(/^\[\[package\]\]$/mu).slice(1)) {
    const name = /^name = "([^"]+)"$/mu.exec(block)?.[1];
    const version = /^version = "([^"]+)"$/mu.exec(block)?.[1];
    if (name === undefined || version === undefined) {
      throw new Error(`Cargo.lock 有一個 [[package]] 讀不出 name 或 version：${block.trim()}`);
    }
    const checksum = /^checksum = "([0-9a-f]{64})"$/mu.exec(block)?.[1];
    crates.push({ name, version, ...(checksum === undefined ? {} : { checksum }) });
  }
  return crates;
}

/**
 * 執行檔用得到的外部 crate：從 {@link NATIVE_PACKAGES} 沿 `Cargo.lock` 的 `dependencies` 走到的每一個 `[[package]]`。
 *
 * @param text - `Cargo.lock` 全文。
 * @returns 依 `Cargo.lock` 的順序，同名多版本各一列，不含 {@link NATIVE_PACKAGES}。
 * @throws 有讀不出 name 或 version 的 `[[package]]`、{@link NATIVE_PACKAGES} 缺一個，或 `dependencies` 指到 `Cargo.lock` 裡找不到的 crate。
 */
export function spawnerLockedCrates(text: string): LockedCrate[] {
  const blocks = text.split(/^\[\[package\]\]$/mu).slice(1);
  const crates = lockedCrates(text);
  const deps = blocks.map((block) =>
    [
      ...(/^dependencies = \[\n([^\]]*)\]$/mu.exec(block)?.[1] ?? '').matchAll(/^ "([^"]+)",$/gmu),
    ].map((match) => match[1] ?? ''),
  );
  const resolve = (dep: string): number => {
    const [name, version] = dep.split(' ');
    const found = crates.findIndex(
      (entry) => entry.name === name && (version === undefined || entry.version === version),
    );
    if (found === -1)
      throw new Error(`${SPAWNER_LOCK} 的 dependencies 有 ${dep}，找不到這個 [[package]]`);
    return found;
  };
  const roots = NATIVE_PACKAGES.map((name) => {
    const found = crates.findIndex((entry) => entry.name === name);
    if (found === -1) throw new Error(`${SPAWNER_LOCK} 沒有 ${name}`);
    return found;
  });
  const seen = new Set(roots);
  const queue = [...roots];
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    for (const dep of deps[next] ?? []) {
      const index = resolve(dep);
      if (!seen.has(index)) {
        seen.add(index);
        queue.push(index);
      }
    }
  }
  return crates.filter((_, index) => !roots.includes(index) && seen.has(index));
}

/**
 * 連進執行檔的 crate：{@link spawnerLockedCrates} 裡 {@link SPAWNER_CRATES} 標了 `runtime` 的，版本與 checksum 取自 `Cargo.lock`。
 *
 * @param lockText - `Cargo.lock` 全文。
 * @returns 依 `Cargo.lock` 的順序，同名多版本各一列。
 * @throws `Cargo.lock` 有讀不出 name 或 version 的 `[[package]]`。
 */
export function runtimeCrates(lockText: string): (LockedCrate & { license: string })[] {
  const runtime = new Map(
    SPAWNER_CRATES.filter((entry) => entry.runtime).map((entry) => [entry.name, entry.license]),
  );
  return spawnerLockedCrates(lockText).flatMap((entry) => {
    const license = runtime.get(entry.name);
    return license === undefined ? [] : [{ ...entry, license }];
  });
}

/**
 * 產物（或 bundle）裡附了授權全文的 crate：{@link SPAWNER_LICENSES_DIR} 底下除了 `rust-std/` 與 {@link SPAWNER_NATIVE_LIBS}
 * 之外的每個 `<名>-<版本>/`。跟 {@link runtimeCrates}
 * 是兩種獨立的列法：這一份來自 CI 的 `cargo tree`，那一份來自 {@link SPAWNER_CRATES} 與 `Cargo.lock`。
 *
 * @param root - 產物根。
 * @returns 依目錄名排序；目錄名拆不出版本的回 `version: ''`，讓核對報出來。
 */
export function bundledCrates(root: string): { name: string; version: string }[] {
  const dir = join(root, SPAWNER_LICENSES_DIR);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((entry) => entry !== 'rust-std' && !nativeLicenseDirs().includes(entry))
    .sort()
    .map((entry) => {
      const match = /^(.+)-(\d+\.\d+\.\d+\S*)$/u.exec(entry);
      return match === null
        ? { name: entry, version: '' }
        : { name: match[1] ?? entry, version: match[2] ?? '' };
    });
}

/**
 * 標準函式庫的版本：`rust-toolchain.toml` 釘住的 channel。
 *
 * @param text - `rust-toolchain.toml` 全文；省略即讀 repo 的。
 * @throws 讀不出 channel。
 */
export function rustChannel(
  text: string = readFileSync(
    join(ROOT, 'harness/native/sandbox-spawner/rust-toolchain.toml'),
    'utf8',
  ),
): string {
  const channel = /^channel = "([^"]+)"$/mu.exec(text)?.[1];
  if (channel === undefined)
    throw new Error('harness/native/sandbox-spawner/rust-toolchain.toml 讀不出 channel');
  return channel;
}

/**
 * {@link SPAWNER_CRATES} 跟 `Cargo.lock` 兩個方向都要對上。
 *
 * @param lockText - `Cargo.lock` 全文。
 * @returns 問題清單；空代表對上。
 */
export function spawnerCrateProblems(lockText: string): string[] {
  const locked = new Set(spawnerLockedCrates(lockText).map((entry) => entry.name));
  const listed = new Set(SPAWNER_CRATES.map((entry) => entry.name));
  return [
    ...[...locked]
      .filter((name) => !listed.has(name))
      .map(
        (name) =>
          `${SPAWNER_LOCK} 有 ${name}，SPAWNER_CRATES 沒有：補上它的授權、repository 與是不是連進執行檔`,
      ),
    ...[...listed]
      .filter((name) => !locked.has(name))
      .map((name) => `SPAWNER_CRATES 有 ${name}，${SPAWNER_LOCK} 沒有：拿掉這一列`),
  ];
}

/**
 * 連進執行檔的 crate 在 bundle 裡的授權目錄名（`<名>-<版本>`），版本取自 `Cargo.lock`。
 *
 * @param lockText - `Cargo.lock` 全文。
 */
export function runtimeLicenseDirs(lockText: string): string[] {
  return runtimeCrates(lockText)
    .map((entry) => `${entry.name}-${entry.version}`)
    .sort();
}

/** ELF 的 `e_machine`，鍵是 `process.arch`。 */
const ELF_MACHINE: Readonly<Record<string, number>> = { x64: 62, arm64: 183 };

const ET_EXEC = 2;
const ET_DYN = 3;
const PT_INTERP = 3;

/**
 * 對執行檔本身的檢查：64 位元小端的 ELF、架構對、靜態連結（沒有 PT_INTERP，檔內也沒有 `GLIBC_<版本>` 字串），擋下動態連結的
 * gnu 版。x64 出貨，另外要是 static-pie（`ET_DYN`），位址才會隨機化；其他架構 `ET_EXEC` 與 `ET_DYN` 都收（aarch64 的 musl
 * target 不出 static-pie）。
 *
 * @param bytes - 執行檔內容。
 * @param arch - 目標的 `process.arch`。
 * @returns 問題清單；空代表通過。
 */
export function elfProblems(bytes: Buffer, arch: string): string[] {
  if (bytes.length < 64 || bytes.readUInt32BE(0) !== 0x7f454c46) return ['不是 ELF'];
  if (bytes[4] !== 2 || bytes[5] !== 1) return ['不是 64 位元小端的 ELF'];
  const problems: string[] = [];
  const type = bytes.readUInt16LE(16);
  const types = arch === 'x64' ? [ET_DYN] : [ET_EXEC, ET_DYN];
  if (!types.includes(type)) {
    problems.push(
      arch === 'x64'
        ? `ELF 型別是 ${String(type)}，x64 要是 static-pie（${String(ET_DYN)}）`
        : `ELF 型別是 ${String(type)}，不是執行檔`,
    );
  }
  const machine = bytes.readUInt16LE(18);
  const expected = ELF_MACHINE[arch];
  if (expected === undefined) problems.push(`不認得目標架構 ${arch}`);
  else if (machine !== expected) {
    problems.push(`ELF 的架構是 ${String(machine)}，${arch} 應為 ${String(expected)}`);
  }
  const phoff = Number(bytes.readBigUInt64LE(32));
  const phentsize = bytes.readUInt16LE(54);
  const phnum = bytes.readUInt16LE(56);
  for (let index = 0; index < phnum; index += 1) {
    const at = phoff + index * phentsize;
    if (at + 4 > bytes.length) return [...problems, 'program header 超出檔案'];
    if (bytes.readUInt32LE(at) === PT_INTERP)
      problems.push('是動態連結（有 PT_INTERP），要靜態連結 musl');
  }
  const glibc = new Set(
    [...bytes.toString('latin1').matchAll(/GLIBC_[\d.]+/gu)].map((match) => match[0]),
  );
  if (glibc.size > 0)
    problems.push(`帶 glibc 的符號版本 ${[...glibc].sort().join('、')}，不是 musl 版`);
  return problems;
}

/**
 * 產物（或 bundle）裡的原生執行檔：{@link NATIVE_BINARIES} 每一支都在、有執行權限、{@link elfProblems} 通過，連進去的每個 crate、
 * {@link SPAWNER_NATIVE_LIBS} 與標準函式庫都附了授權全文，而且授權目錄不多不少。
 *
 * @param root - 產物根或 bundle 根。
 * @param arch - 目標的 `process.arch`。
 * @param lockText - `Cargo.lock` 全文；省略即讀 repo 的。
 * @returns 問題清單，路徑相對於 `root`。
 */
export function spawnerProblems(
  root: string,
  arch: string,
  lockText: string = readFileSync(join(ROOT, SPAWNER_LOCK), 'utf8'),
): { path: string; message: string }[] {
  const problems: { path: string; message: string }[] = [];
  for (const { path, label } of NATIVE_BINARIES) {
    const binary = join(root, path);
    if (!existsSync(binary)) {
      problems.push({ path, message: `${label} 的執行檔不在` });
      continue;
    }
    if ((statSync(binary).mode & 0o111) === 0) {
      problems.push({ path, message: `${label} 沒有執行權限` });
    }
    for (const message of elfProblems(readFileSync(binary), arch)) {
      problems.push({ path, message: `${label} ${message}` });
    }
  }
  if (!existsSync(join(root, RUST_STD_COPYRIGHT))) {
    problems.push({ path: RUST_STD_COPYRIGHT, message: '缺 Rust 標準函式庫的版權說明' });
  }
  const crates = runtimeLicenseDirs(lockText);
  const expected = [...crates, ...nativeLicenseDirs()];
  const dir = join(root, SPAWNER_LICENSES_DIR);
  const present = existsSync(dir) ? readdirSync(dir).filter((name) => name !== 'rust-std') : [];
  for (const name of expected) {
    const path = join(dir, name);
    if (!existsSync(path) || readdirSync(path).length === 0) {
      problems.push({
        path: `${SPAWNER_LICENSES_DIR}/${name}`,
        message: crates.includes(name)
          ? '連進執行檔的 crate 缺授權全文'
          : '連進執行檔的 C 函式庫缺授權全文',
      });
    }
  }
  for (const name of present.filter((entry) => !expected.includes(entry))) {
    problems.push({
      path: `${SPAWNER_LICENSES_DIR}/${name}`,
      message: 'SPAWNER_CRATES 沒把它標成連進執行檔（或 Cargo.lock 的版本不同）',
    });
  }
  return problems;
}
