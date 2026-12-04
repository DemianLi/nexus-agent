/**
 * `@nexus/plugin-commands`——`command/run`／`command/done` 的不變量配套入口（`./invariant`）。
 *
 * 命令的解析與執行在底座 `@nexus/commands/executor`，兩顆事件的型別宣告在 `@nexus/commands`。
 * 配套入口在組合模式怎麼掛見 [#3537](https://github.com/DemianLi/nexus-agent/issues/3537)。
 *
 * 這個主入口刻意什麼都不匯出：插件套件的掃描（`apps/harness` 的 `pluginPackages`）要求每顆套件有 `exports["."]`。
 *
 * @module
 */

export {};
