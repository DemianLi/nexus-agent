/** 帶這個記號的插件命名空間沒有自己的 `apply`，掛法由宿主給。今天只有 `@nexus/plugin-system-prompt`。 */

/** 與定義套件的 `hostMount` 同一個全域符號。 */
export const HOST_MOUNT = Symbol.for('nexus.host-mount.system-prompt');

export function isHostMountModule(namespace: unknown): boolean {
  if (typeof namespace !== 'object' || namespace === null) return false;
  return (namespace as { hostMount?: unknown }).hostMount === HOST_MOUNT;
}
