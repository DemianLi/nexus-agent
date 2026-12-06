/**
 * `serve --host` 的位址判斷：只收具體的 IP 字面值，wildcard 一律拒，非 loopback 要配 TLS。
 *
 * 位址用 `node:net` 的 `BlockList` 按值判斷（IPv4-mapped 的寫法照它指名的 IPv4 位址歸類），不另引套件。
 *
 * 不收帶 `%zone` 的位址：zone 是本機介面選擇器，不是位址文字，URL 帶不了它；而登入網址是 serve 啟動時印的唯一入口，
 * 印不出來等於起不來，所以在解析旗標時就拒絕。
 */

import { BlockList, isIP } from 'node:net';

const WILDCARD = new BlockList();
WILDCARD.addAddress('0.0.0.0', 'ipv4');
WILDCARD.addAddress('::', 'ipv6');

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');

/** 一個 `--host` 值的歸類。 */
export type BindHostKind = 'wildcard' | 'loopback' | 'network';

/**
 * 判斷 `--host` 的值。
 *
 * @param host - 旗標原文。
 * @returns 歸類；不是具體的 IPv4／IPv6 字面值（主機名、空字串、帶 `%zone`）回 `undefined`。
 */
export function classifyBindHost(host: string): BindHostKind | undefined {
  const family = isIP(host);
  if (family === 0 || host.includes('%')) return undefined;
  const type = family === 6 ? 'ipv6' : 'ipv4';
  if (WILDCARD.check(host, type)) return 'wildcard';
  return LOOPBACK.check(host, type) ? 'loopback' : 'network';
}

/** 放進網址裡的 host 寫法：IPv6 加方括號。 */
export function bindUrlHost(host: string): string {
  return isIP(host) === 6 ? `[${host}]` : host;
}
