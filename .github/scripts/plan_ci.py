"""決定這一輪 CI 要跑什麼。規範與取捨見 .github/workflows/ci.yml 檔頭與 docs/development/contributing.md。

兩個子指令：

    plan_ci.py plan            讀 changed.txt 與環境變數，把模式（`mode`）、要不要掃（`ts`）、要不要編沙箱 spawner（`rust`）、要不要打包驗證（`pack`）寫到 $GITHUB_OUTPUT
    plan_ci.py light <dir>     輕的模式：讀 changed.txt，把要型別檢查的套件、要 format、lint、測試的檔寫進 <dir>；要不要跑真瀏覽器 e2e（`e2e`）、
                               是不是交給 e2e-per-thread 跑（`e2e_job`，不是就在 plan 裡跑）等寫到 $GITHUB_OUTPUT。讀環境變數 RUST（`plan` 算出的 `rust`）。
                               改動到的套件一個測試檔都沒有就印出它的目錄、以 1 結束

功能分支 → develop 的 PR 走輕的模式，只有動到 CI 自己時全跑；`develop → main` 的 PR、`main` 的 push、
排隊的完整一輪一律全跑（#2088 決議第 5、15 條）。
"""

from __future__ import annotations

import json
import os
import re
import sys
from collections.abc import Callable
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from project_paths import HARNESS_DIR, WEB_DIR, actual, canonical, tracked, unknown_source  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]

# 有這些異動才值得掃 TypeScript。非 TypeScript 的檔名是刻意的窄例外（「測試會讀這個檔」）：
# `docs/operations/`、`docs/reference/`、部署用的 `deploy/`，與 `docs/persistence-changes/`（#1856）、`apps/harness/cordis.yml`、`apps/harness/cordis.serve.yml`、`apps/harness/src/*.patch.yml`，
# 以及 web 的樣式（#1512）：`apps/web` 底下的 `.css`（讀 cascade 的護欄、build 後的 check-built-css 與瀏覽器護欄都量它）、
# 產生顏色 token 的 `tokengen/`、build 後檢查產物的 `scripts/*.mjs`、瀏覽器護欄的測試頁 `guard/`，以及 `apps/web/index.html`
# （內嵌的主題腳本：`src/lib/theme.test.tsx` 讀它、瀏覽器護欄的測試頁照抄它）。少了這幾條，
# 只調 CSS 的 commit 在全跑那一層 static 與 test-web 全部 skipped、gate 照樣綠。
# 別放寬成所有 `.md` 或所有 `.yml`：「純文件的 PR 不會卡住」是設計。
TS_RE = re.compile(
    r'\.(ts|tsx|mts|cts)$'
    r'|^package\.json$|^pnpm-lock\.yaml$|^tsconfig.*\.json$'
    r'|^docs/operations/'
    r'|^docs/reference/'
    r'|^deploy/'
    r'|^docs/persistence-changes/'
    r'|^apps/harness/cordis(\.serve)?\.yml$'
    r'|^apps/harness/src/.*\.patch\.yml$'
    r'|^apps/web/.*\.css$|^apps/web/tokengen/|^apps/web/scripts/.*\.mjs$|^apps/web/guard/'
    r'|^apps/web/index\.html$'
)

# 不是 TypeScript、但在全跑那一層也要觸發掃描的異動。
SCAN_RES = [
    re.compile(rx)
    for rx in (
        # vendor 的 Cordis 是容器本身（#1401）。
        r'^vendor/',
        # 相依、工具鏈、workspace 設定：影響每一個套件。
        r'^(pnpm-workspace\.yaml|\.npmrc|\.prettierignore|\.prettierrc.*|prettier\.config\..*)$',
        r'^(eslint\.config\..*|vitest\..*)$',
        r'^apps/(harness|web)/(package\.json|tsconfig.*\.json|eslint\.config\..*)$',
        # CI 自己。`actions/` 是每個 job 共用的 setup（Node 版本在這裡，#1546）。
        r'^\.github/(workflows|scripts|actions)/',
        # 漏洞掃描的例外清單（#1545）：格式由 `.github/scripts/test_check_audit.py` 驗。
        r'^\.github/audit-exceptions\.json$',
        # 已出貨格式的會話日誌夾具（#1529）：`session-format-fixtures.test.ts` 讀它們，副檔名不是 .ts。
        r'^apps/harness/src/fixtures/session-format/',
        # 重放快照的場景（#1556）：`snapshot/snapshot.test.ts` 讀它們，副檔名是 .jsonl、.json、.yml。
        r'^apps/harness/src/snapshot/',
    )
]


# git 預設把含控制字元、雙引號、反斜線或非 ASCII 的路徑包在雙引號裡，用 C 的跳脫寫（`core.quotePath`）。
QUOTED_RE = re.compile(r'\\([0-7]{3}|.)')
QUOTED_CHARS = dict(zip('abtnvfr', '\a\b\t\n\v\f\r'))


def unquote(path: str) -> str:
    if not path.startswith('"'):
        return path

    def char(match: re.Match[str]) -> str:
        code = match.group(1)
        return chr(int(code, 8)) if len(code) == 3 else QUOTED_CHARS.get(code, code)

    # 八進位是 UTF-8 的位元組：先各自當一個字元，再整串解回來。其餘的字元在 git 的輸出裡都是 ASCII。
    return QUOTED_RE.sub(char, path[1:-1]).encode('latin-1').decode('utf-8', 'surrogateescape')


def read_changed(path: str = 'changed.txt') -> list[str]:
    return [unquote(line.strip()) for line in Path(path).read_text(encoding='utf-8').splitlines() if line.strip()]


# 功能 PR 動到這些時全跑：改壞了 CI 自己，合併前只有全跑驗得出來（#2088 決議第 15 條）。
FULL_RE = re.compile(r'^\.github/(workflows|scripts|actions|docker)/')


# 沙箱 spawner 的 Rust（#1946）在這幾種情況編：動到它、TS 那一側的接縫與 client（含 `nexus-host-bridge`：per-thread 整合測試的對話行程用它連真的 nexus-host）、CI 自己、packed-install 要跑的一輪（包裡的 spawner 是 sandbox-spawner
# 那個 job 編的；`plan()` 讓 `pack` 帶上 `rust`）、排隊的完整一輪（#1827 D55）。跟模式無關，輕的模式也編。
# 例外：功能 PR 動到的 CI 檔全都符合 `SANDBOX_FREE_RE`，其他的檔又沒有一個符合 `RUST_RE`、`PACK_RE` 或是認不出位置的原始碼檔時，不編也不打包（#4786）。
# 功能 PR 只改 crate 目錄底下的 `.md` 時不編，兩處除外：`licenses/` 會進出貨的包；`host/src/` 底下的檔 `host/tests/stderr_lines.rs` 不分副檔名都讀，crate 根的 `src/` 一起照編。
# per-thread 行程模型（#2341）在 TS 那一側的檔也算接縫（清單見下面 regex 的最後一行）：sandbox-spawner 那個 job 拿同一個 crate 編出的監督行程
# 跑 `per-thread.integration.test.ts`。serve.ts 與 wire-handler.ts 刻意不算：這兩支常被碰到（量測：2026-11-07 往前 30 天，origin/develop 上碰
# apps/harness/src 的 434 個 commit 裡 134 個碰到其一），算進來這些 PR 都要編 Rust；只改它們的功能 PR 要等排隊的完整一輪才測得到。
_COMPOSITION_TS = (
    r'^packages/nexus-sdk/src/v2\.ts$'
    r'|^apps/harness/src/(kernel-\S*|pair-leaf\S*|cli-composition\S*|serve-composition\S*|plugin-tree)\.'
)
RUST_RE = re.compile(
    _COMPOSITION_TS +
    r'|^native/sandbox-spawner/(?:licenses/|(?:.*/)?src/|(?!.*\.md$))'
    r'|^packages/nexus-plugin-workspace-changes/src/git\.'
    r'|^packages/nexus-host-bridge/'
    r'|^apps/harness/src/(sandbox-protocol|sandbox-spawner\S*|tool-process|tool-launcher|ripgrep-sandbox|ripgrep-runner|git-sandbox\S*|mcp-sandbox\S*)\.'
    r'|^apps/harness/src/(process-launcher|front-process|front-wire|front-forward|supervisor-client|supervisor-protocol|conversation-process|conversation-control|host-client|peer-socket-auth|forwarded-principal|per-thread\S*)\.'
)


# 打包讀得到的檔：功能 PR 改到時，輕的模式也跑 packed-install（#3480）。來源是 `release:pack` 與 `release:verify-packed-install`
# 兩支腳本：它們相互 import 的 `scripts/`，直接 import 的 `src` 模組（只算第一層，再往下就是整個產品的原始碼），
# 與讀進或複製進產物的資料檔、`pnpm deploy` 讀的 manifest、lockfile 與根目錄 pnpm 設定、pack 跑的 `build:lib` 與 web build 的設定。產品原始碼本身不算。
# `docs/ownership/direct-deps.json` 兩支腳本不讀；它跟著出貨的相依改，所以也算打包輸入。`docker-check.ts` 是 packed-install 在官方映像裡跑的驗證腳本（#4152）。
# 那一步建映像用的是 `deploy/Dockerfile`。
PACK_RE = re.compile(
    r'^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|\.pnpmfile\.cjs|tsconfig[^/]*\.json|tsdown\.config\.ts)$'
    r'|^(packages/[^/]+|apps/harness|apps/web|vendor/[^/]+)/package\.json$'
    r'|^scripts/(release/|workspace-packages\.ts$|gen-third-party-notices\.ts$)'
    r'|^docs/ownership/direct-deps\.json$'
    r'|^(LICENSE|THIRD_PARTY_NOTICES\.md)$|^licenses/'
    r'|^apps/harness/cordis(\.serve)?\.yml$'
    r'|^apps/harness/src/(process-launcher|server-log-line|sandbox-protocol|docker-check)\.ts$'
    r'|^packages/nexus-core/src/session-filename\.ts$'
    r'|^deploy/Dockerfile$'
    r'|^native/sandbox-spawner/(Cargo\.lock$|rust-toolchain\.toml$|bundle\.sh$|licenses/)'
    r'|^apps/web/(index\.html|vite\.config\.ts|vite\.embed\.config\.ts|font-licenses\.ts|embed-shadow-css\.ts|resolve-alias\.ts)$'
    r'|^apps/web/scripts/'
)


# 跟沙箱與打包無關的 CI 檔。其餘的 CI 檔一律算有關，包括認不出來的。`plan_ci.py`、`project_paths.py`、`test_ci_workflow.py` 決定沙箱跑不跑、怎麼跑，也算有關。
# `check_native_inputs.py` 在 sandbox-spawner 的 action 裡跑，它與它的測試排除在外。沙箱或打包的步驟改成用到別支時，
# `test_ci_workflow.py` 的 `SandboxInputs` 會紅，要在這裡一起排除；它看不到的寫法列在 `sandbox_inputs` 的說明。
SANDBOX_FREE_RE = re.compile(
    r'\.github/scripts/(?:(?:test_)?check_(?!native_inputs\.py)[^/]+\.py|test_guardrail_triggers\.py|docs_layout\.py|fixtures/.+)'
    r'|\.github/workflows/(?:issue-format|pr-edited|audit)\.yml'
)
# 進 `main` 的 PR 與 `push` 動到 crate 目錄的任何檔都編，包括 `RUST_RE` 不收的 `.md`。
SPAWNER_DIR = 'native/sandbox-spawner/'


def plan(changed: list[str], event: str, base_ref: str, force_full: bool = False) -> dict[str, str]:
    """`force_full` 是完整一輪（`post-merge.yml` 呼叫 ci.yml 時帶 `full: true`）：不看異動，一律全跑。"""
    unrecognized = any(unknown_source(p) for p in changed)
    changed = [canonical(p) for p in changed]
    feature_pr = event == 'pull_request' and base_ref == 'develop'
    ci_files = [p for p in changed if FULL_RE.search(p)]
    pack = force_full or unrecognized or any(PACK_RE.search(p) for p in changed)
    rust = pack or any(RUST_RE.search(p) or (not feature_pr and p.startswith(SPAWNER_DIR)) for p in changed)
    if feature_pr and not force_full and not ci_files and not unrecognized:
        mode, scan = 'light', False
    else:
        mode = 'full'
        scan = force_full or unrecognized or any(TS_RE.search(p) or any(rx.search(p) for rx in SCAN_RES) for p in changed)
        # 其他的檔要編沙箱（`rust` 已經是真）時，照動到 CI 的 PR 連打包一起跑。
        if rust or not feature_pr or not all(SANDBOX_FREE_RE.fullmatch(p) for p in ci_files):
            pack, rust = pack or scan, rust or scan or bool(ci_files)
    flag = {True: 'true', False: 'false'}
    return {'mode': mode, 'ts': flag[scan], 'rust': flag[rust], 'pack': flag[pack]}


# 輕的模式只型別檢查受影響的套件：改到的，加上它的下游（由 pnpm 的 `...` 算）。
# 這些異動影響每一個套件，一律全查：相依與工具鏈、根的 tsconfig（paths 也在這裡）、vendor 的 Cordis。
TYPECHECK_ALL_RE = re.compile(r'^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|tsconfig[^/]*\.json)$|^vendor/')

TYPECHECK_ALL_FILTERS = ('--filter=./**/packages/*', '--filter=./**/apps/*', '--filter=./web')
# 型別檢查的範圍是 `packages/*` 與 `apps/*`，跟全跑那一層的 typecheck job 一樣。
PROJECT_RE = re.compile(r'^((?:packages|apps)/[^/]+)/')
# 套件裡會改變型別檢查結果的檔：原始碼、`package.json`、`tsconfig*.json`、可被 import 的 JSON。只改 README 不查。
TYPECHECK_FILE_RE = re.compile(r'\.(ts|tsx|mts|cts|json)$')
LINT_RE = re.compile(r'\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$')
TEST_RE = re.compile(r'\.test\.tsx?$')
SOURCE_RE = re.compile(r'^(.*)\.(ts|tsx|mts|cts)$')
# 瀏覽器護欄有自己的 vitest 設定，在全跑那一層跑（#2088 決議第 5 條）。
TEST_EXCLUDE_RE = re.compile(r'^apps/web/guard/')
# `*.md` 全在 `.prettierignore`：只改文件的 PR 不必為了 format 安裝相依。
FORMAT_SKIP_RE = re.compile(r'\.md$')

# 重放快照（#1556）在真的 serve 上重放、比對落盤日誌，同名規則排不到它：改到這些時輕的模式也跑 `SNAPSHOT_TEST`。
# `snapshot/` 整個目錄（場景、夾具、重放 harness）、重放模型（`llm-replay.ts`、`settings/replay-model.ts`）、真模型提供者與
# 它的設定列（`live-model.ts`、`live-model-config.ts` 與 `@nexus/plugin-model-live`，錄製走它們）、wire、會話日誌的寫法與格式，以及組裝 serve 的 `cordis(.serve).yml`
# （加一列，session header 的 `plugins` 就跟夾具不同，#3768）。
SNAPSHOT_TEST = 'apps/harness/src/snapshot/snapshot.test.ts'
SNAPSHOT_TRIGGER_RE = re.compile(
    r'^apps/harness/src/snapshot/'
    r'|^apps/harness/cordis(\.serve)?\.yml$'
    r'|^apps/harness/src/(llm-replay|live-model|live-model-config|jsonl-session-store|session-log-[\w-]+)\.ts$'
    r'|^apps/harness/src/settings/replay-model\.ts$'
    r'|^packages/nexus-plugin-model-live/src/(?!.*\.test\.ts$)'
    r'|^packages/nexus-model/src/live/(?!.*\.test\.ts$)'
    r'|^packages/nexus-wire/src/(?!.*\.test\.ts$)'
    r'|^packages/nexus-core/src/(session-log|session-store|session-format|session-persistence|logged-message)\.ts$'
)

# web 的設計護欄（#2757）：掃原始碼與樣式的測試，改到的檔的同名規則排不到它們。動到 `apps/web/src` 的 tsx、css（測試檔除外）
# 或顏色 token 的產生器時，輕的模式也跑 `web_design_guards()` 那幾檔；真瀏覽器的 `guard/` 留在全跑那一層。
WEB = 'apps/web'
WEB_DESIGN_TRIGGER_RE = re.compile(r'^apps/web/src/(?!.*\.test\.tsx$).*\.(tsx|css)$|^apps/web/tokengen/')

# web 的結構護欄（#2883）：掃整個 `apps/web/src` 的 import 與檔案配置，改到的檔的同名規則排不到它們。切片的 import 方向、公開入口、循環、
# `features/tool/` 的檔不按工具名分支、`styles/` 的檔名不重複資料夾名，任何 `.ts`、`.tsx` 的新增、搬動、刪除都可能違反，所以只看 `changed`、
# 不看檔還在不在（刪檔也會弄壞 import）。測試檔與 `.d.ts` 不觸發。
WEB_STRUCTURE_GUARDS = [
    'apps/web/src/architecture.test.ts',
    'apps/web/src/features/tool/adapter.test.ts',
    'apps/web/src/styles/naming-deprecation.test.ts',
]
WEB_STRUCTURE_TRIGGER_RE = re.compile(r'^apps/web/src/(?!.*\.(test\.tsx?|d\.ts)$).*\.tsx?$')


# harness 的全樹掃描守衛（#3480）：讀整個 `src/`、`packages/` 或整棵樹的測試，改到的檔的同名規則排不到它們。
HARNESS_SCAN_GUARDS: list[str] = [
    'apps/harness/src/composition-inventory.test.ts',
    'apps/harness/src/eval/assembly.test.ts',
    'apps/harness/src/event-table.test.ts',
    'apps/harness/src/history-source-log-default.test.ts',
    'apps/harness/src/interception-index.test.ts',
    'apps/harness/src/known-event-types.test.ts',
    'apps/harness/src/lib-manifests.test.ts',
    'apps/harness/src/switch-gate.test.ts',
    'apps/harness/src/systemd-unit.test.ts',
    'apps/harness/src/no-bare-dispatcher.test.ts',
    'apps/harness/src/no-group-signal.test.ts',
    'apps/harness/src/peer-socket-auth.test.ts',
    'apps/harness/src/persistence-changes.test.ts',
    'apps/harness/src/persistence-schema.test.ts',
    'apps/harness/src/release-scripts.test.ts',
    'apps/harness/src/session-files-single-owner.test.ts',
    'apps/harness/src/session-resume-doors.test.ts',
    'apps/harness/src/state-readers.test.ts',
    'apps/harness/src/third-party-notices.test.ts',
    'apps/harness/src/tool-catalog.test.ts',
    'apps/harness/src/tool-error-prefix.test.ts',
    'apps/harness/src/turn-event-literals.test.ts',
    'apps/harness/src/typecheck-projects.test.ts',
    'packages/nexus-host-bridge/src/pair-client.test.ts',
    'packages/nexus-plugin-sandbox-policy/src/boundary.test.ts',
    'packages/nexus-plugin-sandbox-policy/src/eslint-disable.test.ts',
    'packages/nexus-plugin-system-prompt/src/boundary.test.ts',
    'packages/nexus-plugin-trajectory/src/index.test.ts',
]
HARNESS_SCAN_TRIGGER_RE = re.compile(r'^(apps/harness|packages/[^/]+)/src/(?!.*\.(test\.tsx?|d\.[cm]?ts)$).*\.(ts|tsx|mts|cts)$')

_PACKAGE_MANIFEST = r'^packages/[^/]+/package\.json$'
_VENDOR_MANIFEST = r'^vendor/[^/]+/package\.json$'
_HARNESS_MANIFEST = r'^apps/harness/package\.json$'
_WEB_MANIFEST = r'^apps/web/package\.json$'
_CORDIS_YML = r'^apps/harness/cordis\.yml$'
_CORDIS_SERVE_YML = r'^apps/harness/cordis\.serve\.yml$'
_ROOT_ESLINT = r'^eslint\.config\.js$'
_PACKAGE_ESLINT = r'^packages/[^/]+/eslint\.config\.js$'
_SCRIPTS_SOURCE = r'^scripts/(?!.*\.(test\.[cm]?[jt]sx?|d\.[cm]?ts)$).*\.(tsx?|mts|cts|[cm]?js)$'
_HARNESS_TESTS = r'^(apps/harness|packages/[^/]+)/src/.*\.test\.tsx?$'
_PACKAGE_CONFIG_TS = r'^packages/[^/]+/(?!src/).*\.tsx?$'
_PACKAGE_CONFIG_SOURCE = r'^packages/[^/]+/(?!src/).*\.(tsx?|mts|cts|[cm]?js)$'
_PERSISTENCE_SCHEMA = r'^docs/reference/persistence-schema\.json$'
_PERSISTENCE_CATALOG = r'^docs/reference/persistence-catalog\.md$'
_TOOL_CATALOG = r'^docs/reference/tool-catalog\.md$'
_SPAWNER_CARGO_LOCK = r'^native/sandbox-spawner/Cargo\.lock$'
_SPAWNER_LICENSES = r'^native/sandbox-spawner/licenses/'
_MANUAL = r'^docs/(operations/.*|reference/(docker|home-files|release-files|systemd))\.md$'

HARNESS_SCAN_INPUTS: dict[str, tuple[str, ...]] = {
    'apps/harness/src/composition-inventory.test.ts': (
        r'^native/sandbox-spawner/host/src/composition/kernel_host\.rs$',
        _CORDIS_YML,
        _PACKAGE_MANIFEST,
        _VENDOR_MANIFEST,
        r'^apps/harness/(package|tsconfig)\.json$',
        r'^tsconfig\.base\.json$',
    ),
    'apps/harness/src/eval/assembly.test.ts': (_CORDIS_YML, _CORDIS_SERVE_YML),
    'apps/harness/src/history-source-log-default.test.ts': (
        _CORDIS_YML,
        _CORDIS_SERVE_YML,
        r'^apps/harness/src/fixtures/session-format/',
    ),
    'apps/harness/src/interception-index.test.ts': (_PACKAGE_CONFIG_TS,),
    'apps/harness/src/known-event-types.test.ts': (_PACKAGE_CONFIG_TS,),
    'apps/harness/src/lib-manifests.test.ts': (
        _HARNESS_MANIFEST,
        _PACKAGE_MANIFEST,
        _VENDOR_MANIFEST,
        r'^scripts/(verify-lib-manifests|workspace-packages)\.ts$',
    ),
    'apps/harness/src/switch-gate.test.ts': (
        _CORDIS_YML,
        _CORDIS_SERVE_YML,
        _ROOT_ESLINT,
        _PACKAGE_ESLINT,
        _PACKAGE_MANIFEST,
        _HARNESS_TESTS,
    ),
    'apps/harness/src/no-bare-dispatcher.test.ts': (_HARNESS_TESTS, _PACKAGE_CONFIG_TS),
    'apps/harness/src/no-group-signal.test.ts': (_HARNESS_TESTS,),
    'apps/harness/src/persistence-changes.test.ts': (_PERSISTENCE_SCHEMA, r'^docs/persistence-changes/', _PACKAGE_CONFIG_TS),
    'apps/harness/src/persistence-schema.test.ts': (_PERSISTENCE_SCHEMA, _PERSISTENCE_CATALOG, _PACKAGE_CONFIG_TS),
    'apps/harness/src/release-scripts.test.ts': (
        r'^(package\.json|pnpm-workspace\.yaml|LICENSE)$',
        r'^licenses/',
        _MANUAL,
        r'^deploy/',
        _CORDIS_YML,
        _CORDIS_SERVE_YML,
        _HARNESS_MANIFEST,
        _WEB_MANIFEST,
        _PACKAGE_MANIFEST,
        _VENDOR_MANIFEST,
        _SPAWNER_CARGO_LOCK,
        _SPAWNER_LICENSES,
        r'^scripts/(release/|workspace-packages\.ts$)',
    ),
    'apps/harness/src/session-files-single-owner.test.ts': (_SCRIPTS_SOURCE, _PACKAGE_CONFIG_SOURCE),
    'apps/harness/src/session-resume-doors.test.ts': (_PACKAGE_CONFIG_TS,),
    'apps/harness/src/state-readers.test.ts': (_PACKAGE_CONFIG_TS,),
    'apps/harness/src/systemd-unit.test.ts': (r'^deploy/nexus-agent\.service$',),
    'apps/harness/src/third-party-notices.test.ts': (
        r'^(package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|THIRD_PARTY_NOTICES\.md)$',
        r'^licenses/',
        _HARNESS_MANIFEST,
        _WEB_MANIFEST,
        _PACKAGE_MANIFEST,
        _VENDOR_MANIFEST,
        r'^vendor/README\.md$',
        _SPAWNER_CARGO_LOCK,
        r'^native/sandbox-spawner/rust-toolchain\.toml$',
        _SPAWNER_LICENSES,
        r'^scripts/(gen-third-party-notices|workspace-packages|release/spawner)\.ts$',
        r'^apps/web/(index\.html|vite\.config\.ts|font-licenses\.ts|resolve-alias\.ts)$',
        r'^apps/web/src/.*\.css$',
        r'^apps/web/src/vendor/',
    ),
    'apps/harness/src/tool-catalog.test.ts': (_TOOL_CATALOG, _CORDIS_YML),
    'apps/harness/src/tool-error-prefix.test.ts': (_PACKAGE_CONFIG_TS,),
    'apps/harness/src/turn-event-literals.test.ts': (
        _SCRIPTS_SOURCE,
        _PACKAGE_CONFIG_SOURCE,
        r'^apps/harness/[^/]+\.(ts|js|mjs)$',
    ),
    'apps/harness/src/typecheck-projects.test.ts': (
        _HARNESS_MANIFEST,
        _WEB_MANIFEST,
        _PACKAGE_MANIFEST,
        _VENDOR_MANIFEST,
        r'^scripts/(gen-typecheck-projects|workspace-packages)\.ts$',
    ),
    'packages/nexus-host-bridge/src/pair-client.test.ts': (r'^packages/nexus-host-bridge/package\.json$',),
    'packages/nexus-plugin-sandbox-policy/src/boundary.test.ts': (
        r'^packages/nexus-plugin-sandbox-policy/src/[^/]+\.test\.ts$',
    ),
    'packages/nexus-plugin-sandbox-policy/src/eslint-disable.test.ts': (_ROOT_ESLINT, _PACKAGE_ESLINT),
    'packages/nexus-plugin-system-prompt/src/boundary.test.ts': (
        r'^packages/nexus-plugin-system-prompt/src/[^/]+\.test\.ts$',
    ),
}

# 讀某一份文件、但不是全樹守衛的測試：只在那份文件改了才由這張表選到。文件換位置時，這裡跟測試裡的路徑一起改。
_PERMISSIONS_DOC = r'^docs/operations/permissions\.md$'
DOC_READERS: dict[str, tuple[str, ...]] = {
    'apps/harness/src/cli.test.ts': (_PERMISSIONS_DOC,),
    'apps/harness/src/documented-fixture.test.ts': (_PERMISSIONS_DOC,),
    'apps/harness/src/operations-mcp-container.test.ts': (r'^docs/operations/shared-host\.md$',),
    'apps/harness/src/prompt-translations.test.ts': (r'^docs/reference/tool-catalog(\.zh)?\.md$',),
    'apps/harness/src/serve.test.ts': (_PERMISSIONS_DOC,),
    'apps/harness/src/wire-harness-facts.test.ts': (_TOOL_CATALOG,),
    'packages/nexus-core/src/injection-budget.test.ts': (r'^docs/reference/session-log\.md$',),
}


IMPORT_SPEC_RE = re.compile(r'''(?:\bfrom|\bimport)\s*\(?\s*['"]([^'"\n]+)['"]''')
SPAWNED_FILE_RE = re.compile(r'''\bnew\s+URL\(\s*['"](\.{1,2}/[^'"\n]+)['"]\s*,\s*import\.meta\.url''')
TYPE_ONLY_RE = re.compile(
    r'''\b(?:import|export)\s+type\s+(?:\{[^}]*\}|\*(?:\s+as\s+\w+)?|\w+)\s*from\s*['"][^'"\n]+['"]'''
)
GRAPH_SOURCE_RE = re.compile(r'^(harness|web)/.*\.(ts|tsx|mts|cts)$')
RESOLVE_SUFFIXES = ('.ts', '.tsx', '.mts', '.cts', '/index.ts', '/index.tsx')
RELATED_TEST_RE = re.compile(r'^(apps/harness|packages/[^/]+)/src/.*\.test\.tsx?$|^apps/web/(src|e2e)/.*\.test\.tsx?$')


def tsconfig_paths(root: Path, tsconfig: str) -> list[tuple[str, str]]:
    path = root / tsconfig
    if not path.is_file():
        raise SystemExit(f'plan_ci: 讀不到 {tsconfig}，裸名 import 的別名表會變空、輕的模式會少選測試；檔案搬了就改 importers_by_target()')
    text = re.sub(r'(?m)^\s*//.*$', '', path.read_text(encoding='utf-8'))
    text = re.sub(r',(\s*[}\]])', r'\1', text)
    paths = json.loads(text).get('compilerOptions', {}).get('paths', {})
    if not paths:
        raise SystemExit(f'plan_ci: {tsconfig} 沒有 compilerOptions.paths，裸名 import 的別名表會變空、輕的模式會少選測試')
    base = path.parent
    return [(alias, os.path.relpath(base / targets[0], root).replace(os.sep, '/')) for alias, targets in paths.items()]


def importers_by_target(root: Path = ROOT) -> dict[str, set[str]]:
    files = set(tracked(root))
    harness = tsconfig_paths(root, 'tsconfig.runtime.json')
    web = tsconfig_paths(root, f'{WEB_DIR}/tsconfig.json') + tsconfig_paths(root, 'tsconfig.base.json')

    def resolve(importer: str, spec: str) -> str | None:
        if spec.startswith('.'):
            target = os.path.normpath(os.path.join(os.path.dirname(importer), spec)).replace(os.sep, '/')
        else:
            target = None
            for alias, to in web if importer.startswith(f'{WEB_DIR}/') else harness:
                if alias.endswith('/*') and spec.startswith(alias[:-1]):
                    target = to.replace('*', spec[len(alias) - 1:], 1)
                    break
                if alias == spec:
                    target = to
                    break
            if target is None:
                return None
        stem = re.sub(r'\.[cm]?js$', '', target)
        for candidate in (target, *(stem + s for s in RESOLVE_SUFFIXES)):
            if candidate in files:
                return candidate
        return None

    importers: dict[str, set[str]] = {}
    for f in sorted(files):
        if not GRAPH_SOURCE_RE.match(f) or not (root / f).is_file():
            continue
        text = TYPE_ONLY_RE.sub('', (root / f).read_text(encoding='utf-8', errors='replace'))
        for spec in [*IMPORT_SPEC_RE.findall(text), *SPAWNED_FILE_RE.findall(text)]:
            if (target := resolve(f, spec)) and target != f:
                importers.setdefault(target, set()).add(f)
    return importers


def related_tests(changed: list[str], importers: dict[str, set[str]]) -> list[str]:
    seen = set(changed)
    queue = list(changed)
    while queue:
        for importer in importers.get(queue.pop(), ()):
            if importer not in seen:
                seen.add(importer)
                queue.append(importer)
    return sorted(p for p in seen if TEST_RE.search(p))


E2E_TRIGGER_RE = re.compile(
    r'^apps/web/(src|e2e)/(?!.*\.test\.tsx?$)'
    r'|^apps/web/(index\.html|login\.html|vite\.config\.ts|vitest\.e2e\.config\.ts)$'
    r'|^packages/nexus-wire/src/(?!.*\.test\.ts$)'
    r'|^apps/harness/src/accounts/(?!.*\.(test|fixture)\.ts$)'
    r'|^apps/harness/src/(serve|serve-run|web-static|wire-server|wire-mux|wire-handler|wire-principal|forwarded-principal'
    r'|attachment-route|browser-session-secret|account-cli)\.ts$'
    r'|^apps/harness/src/settings/(account-policy|account-session|browser-session|embed-login)\.ts$'
    r'|^apps/harness/src/embed/(login|http)\.ts$'
)


def web_design_guards(root: Path = ROOT) -> list[str]:
    base = root / actual(WEB, lambda p: (root / p).is_dir())
    found = [*(base / 'src/styles').glob('*.test.ts'), base / 'src/components/ui/local-edits.test.ts']
    return sorted(f'{WEB}/{f.relative_to(base).as_posix()}' for f in found if f.is_file())


def project_dirs(root: Path = ROOT) -> dict[str, str]:
    found: dict[str, str] = {}
    for kind in ('packages', 'apps'):
        for manifest in sorted(root.glob(f'{HARNESS_DIR}/{kind}/*/package.json')):
            real = manifest.parent.relative_to(root).as_posix()
            found.setdefault(canonical(real), real)
    if (root / WEB_DIR / 'package.json').is_file():
        found.setdefault('apps/web', WEB_DIR)
    return found


def project_names(root: Path = ROOT) -> dict[str, str]:
    return {
        d: json.loads((root / real / 'package.json').read_text(encoding='utf-8'))['name']
        for d, real in sorted(project_dirs(root).items())
    }


# 套件裡不算原始碼的目錄：相依與編譯輸出，跟 `.gitignore` 一致。`lib/` 只有套件根目錄那一層是輸出（`web/src/lib/` 是原始碼）。
NOT_SOURCE_DIRS = frozenset({'node_modules', 'dist', 'dist-mock', 'build', 'coverage'})


def has_test_file(root: Path, project: str) -> bool:
    top = root / project
    for folder, subdirs, files in os.walk(top):
        skip = NOT_SOURCE_DIRS | {'lib'} if Path(folder) == top else NOT_SOURCE_DIRS
        subdirs[:] = [d for d in subdirs if d not in skip]
        for name in files:
            path = canonical((Path(folder) / name).relative_to(root).as_posix())
            if TEST_RE.search(path) and not TEST_EXCLUDE_RE.search(path):
                return True
    return False


def untested_projects(changed: list[str], root: Path = ROOT) -> list[str]:
    """改動到（含刪檔）、還有 `package.json`，卻一個測試檔都沒有的套件目錄。

    數磁碟上的檔，不看 `light()` 選了什麼：沒選到測試時 vitest 不會跑，也就不會因為找不到測試檔而失敗。
    """
    dirs = project_dirs(root)
    touched = {match.group(1) for p in changed if (match := PROJECT_RE.match(canonical(p)))}
    return sorted(dirs[d] for d in touched & dirs.keys() if not has_test_file(root, dirs[d]))


def light(
    changed: list[str],
    names: dict[str, str],
    exists: Callable[[str], bool],
    design_guards: list[str] | None = None,
    dirs: dict[str, str] | None = None,
    related: list[str] | None = None,
) -> dict:
    """輕的模式的範圍（#2088 決議第 5、7 條）。`exists` 判斷檔案在這一版還在不在：刪掉的檔不 format、不 lint、不測。

    `design_guards` 是 web 的設計護欄測試檔（`web_design_guards()`）。`names` 與判斷用的路徑都是舊形狀；
    `dirs` 把舊形狀的專案目錄對到磁碟上的真目錄，format 的檔與 lint、測試的目錄輸出真路徑。
    `related` 是用到改動的測試檔（`related_tests()`，真路徑），加在同名規則選到的之上。
    """
    dirs = dirs or {d: d for d in names}
    present: list[str] = []
    seen: set[str] = set()
    for path in changed:
        if exists(path) and canonical(path) not in seen:
            seen.add(canonical(path))
            present.append(path)
    changed = [canonical(p) for p in changed]
    def is_present(path: str) -> bool:
        return exists(actual(path, exists))

    def project(path: str) -> str | None:
        match = PROJECT_RE.match(path)
        return match.group(1) if match and match.group(1) in names else None

    if any(TYPECHECK_ALL_RE.search(p) for p in changed):
        typecheck: str | list[str] = 'all'
    else:
        typecheck = sorted({names[d] for p in changed if (d := project(p)) and TYPECHECK_FILE_RE.search(p)})

    lint: dict[str, list[str]] = {}
    for p in present:
        if (d := project(canonical(p))) and LINT_RE.search(p):
            lint.setdefault(dirs[d], []).append(canonical(p)[len(d) + 1:])

    # 這次改到的測試檔，加上改到的原始檔在同一目錄下的同名測試檔（`foo.ts` → `foo.test.ts`、`foo.test.tsx`）。
    tests: dict[str, set[str]] = {}
    for p in changed:
        d = project(p)
        if d is None or TEST_EXCLUDE_RE.search(p):
            continue
        if TEST_RE.search(p):
            candidates = [p]
        elif (match := SOURCE_RE.match(p)) and not p.endswith('.d.ts'):
            candidates = [f'{match.group(1)}.test.ts', f'{match.group(1)}.test.tsx']
        else:
            continue
        for c in candidates:
            if is_present(c):
                tests.setdefault(d, set()).add(c[len(d) + 1:])
    for p in map(canonical, related or ()):
        if RELATED_TEST_RE.search(p) and (d := project(p)) and is_present(p):
            tests.setdefault(d, set()).add(p[len(d) + 1:])
    if any(SNAPSHOT_TRIGGER_RE.search(p) for p in changed) and is_present(SNAPSHOT_TEST):
        d = 'apps/harness'
        tests.setdefault(d, set()).add(SNAPSHOT_TEST[len(d) + 1:])
    every_guard = any(HARNESS_SCAN_TRIGGER_RE.search(p) for p in changed)
    for guard in HARNESS_SCAN_GUARDS:
        reads_changed = any(re.search(rx, p) for rx in HARNESS_SCAN_INPUTS.get(guard, ()) for p in changed)
        if (every_guard or reads_changed) and (d := project(guard)) and is_present(guard):
            tests.setdefault(d, set()).add(guard[len(d) + 1:])
    for test, inputs in DOC_READERS.items():
        if any(re.search(rx, p) for rx in inputs for p in changed) and (d := project(test)) and is_present(test):
            tests.setdefault(d, set()).add(test[len(d) + 1:])
    if design_guards and WEB in names and any(WEB_DESIGN_TRIGGER_RE.search(p) for p in changed):
        tests.setdefault(WEB, set()).update(g[len(WEB) + 1:] for g in design_guards)
    if WEB in names and any(WEB_STRUCTURE_TRIGGER_RE.search(p) for p in changed):
        found = [g[len(WEB) + 1:] for g in WEB_STRUCTURE_GUARDS if is_present(g)]
        if found:
            tests.setdefault(WEB, set()).update(found)

    return {
        'typecheck': typecheck,
        'format': [p for p in present if not FORMAT_SKIP_RE.search(p)],
        'lint': lint,
        'tests': {dirs.get(d, d): sorted(files) for d, files in tests.items()},
        'e2e': WEB in names and any(E2E_TRIGGER_RE.search(p) for p in changed),
    }


def light_scope(changed: list[str], root: Path = ROOT) -> dict:
    related = None
    if any(PROJECT_RE.match(canonical(p)) for p in changed):
        related = related_tests(changed, importers_by_target(root))
    return light(changed, project_names(root), lambda p: (root / p).is_file(), web_design_guards(root), project_dirs(root), related)


# 選到的檔數是兩極的（近 30 天要跑測試的 485 張 PR，248 張到 200 個，其中 227 張在 400 以上；150～199 個的只有 5 張）；
# 200 個 harness 測試依序跑約 5 分鐘。
SHARD_THRESHOLD = 200
SHARD_COUNT = 2
NEEDS_COMPOSITION_DIR = 'harness/apps/harness'


def split_tests(tests: dict[str, list[str]], count: int = SHARD_COUNT, threshold: int = SHARD_THRESHOLD) -> list[dict[str, list[str]]]:
    rows = [(d, f) for d, files in sorted(tests.items()) for f in files]
    if len(rows) < threshold and not tests.get(NEEDS_COMPOSITION_DIR):
        return []
    shards: list[dict[str, list[str]]] = [{} for _ in range(count)]
    for i, (d, f) in enumerate(rows):
        shards[i % count].setdefault(d, []).append(f)
    return shards


def tsv(tests: dict[str, list[str]]) -> str:
    return ''.join(f'{d}\t{f}\n' for d, files in sorted(tests.items()) for f in files)


def write_light(scope: dict, out: Path, shards: list[dict[str, list[str]]] = ()) -> None:
    """寫成 shell 好讀的檔：`typecheck.txt` 是 pnpm 的參數，`lint.tsv`、`tests.tsv` 一行是「目錄<TAB>檔」。"""
    out.mkdir(parents=True, exist_ok=True)
    if scope['typecheck'] == 'all':
        args = list(TYPECHECK_ALL_FILTERS)
    else:
        args = [f'--filter=...{name}' for name in scope['typecheck']]
    (out / 'typecheck.txt').write_text(''.join(f'{a}\n' for a in args), encoding='utf-8')
    (out / 'format.txt').write_text(''.join(f'{p}\n' for p in scope['format']), encoding='utf-8')
    (out / 'lint.tsv').write_text(tsv(scope['lint']), encoding='utf-8')
    (out / 'tests.tsv').write_text('' if shards else tsv(scope['tests']), encoding='utf-8')


def needs_node(scope: dict) -> bool:
    return bool(scope['typecheck'] or scope['format'] or scope['lint'] or scope['tests'] or scope['e2e'])


def e2e_job(e2e: bool, sharded: bool, rust: bool) -> bool:
    """真瀏覽器 e2e 要不要交給 e2e-per-thread 那個 job：後面有 job（測試分片、spawner）可以一起跑才搬，否則只是多付一次安裝。"""
    return e2e and (sharded or rust)


def main(argv: list[str]) -> int:
    cmd = argv[1] if len(argv) > 1 else ''
    if cmd == 'plan':
        result = plan(
            read_changed(),
            os.environ.get('EVENT_NAME', ''),
            os.environ.get('BASE_REF', ''),
            os.environ.get('FORCE_FULL', '') == 'true',
        )
        print(json.dumps(result, ensure_ascii=False, indent=2))
        target = os.environ.get('GITHUB_OUTPUT')
        if target:
            with open(target, 'a', encoding='utf-8') as fh:
                for key, value in result.items():
                    fh.write(f'{key}={value}\n')
        return 0
    if cmd == 'light' and len(argv) > 2:
        changed = read_changed()
        if untested := untested_projects(changed):
            print('plan_ci: 這次改動到的套件沒有測試檔（docs/development/standards.md〈測試〉）：', file=sys.stderr)
            for d in untested:
                print(f'  {d}：至少補一個 *.test.ts 或 *.test.tsx', file=sys.stderr)
            return 1
        scope = light_scope(changed)
        shards = split_tests(scope['tests'])
        print(json.dumps(scope, ensure_ascii=False, indent=2))
        write_light(scope, Path(argv[2]), shards)
        target = os.environ.get('GITHUB_OUTPUT')
        if target:
            with open(target, 'a', encoding='utf-8') as fh:
                fh.write(f"node={'true' if needs_node(scope) else 'false'}\n")
                fh.write(f"typecheck={'true' if scope['typecheck'] else 'false'}\n")
                fh.write(f"e2e={'true' if scope['e2e'] else 'false'}\n")
                separate = e2e_job(scope['e2e'], bool(shards), os.environ.get('RUST') == 'true')
                fh.write(f"e2e_job={'true' if separate else 'false'}\n")
                fh.write(f"sharded={'true' if shards else 'false'}\n")
                fh.write(f'test_shards={json.dumps([tsv(shard) or "-" for shard in shards])}\n')
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv))
