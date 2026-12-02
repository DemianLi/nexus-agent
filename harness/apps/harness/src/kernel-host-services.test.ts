import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { LEAF_HANDLE_NAMES } from './kernel-leaf-host.js';
import {
  KERNEL_HOST_SERVICES,
  KERNEL_HOST_SERVICE_GAPS,
  TREE_HOST_SERVICE_NAMES,
} from './kernel-tree.js';

const RUST = fileURLToPath(
  new URL('../../../native/sandbox-spawner/host/src/composition/kernel_host.rs', import.meta.url),
);

/** Rust `HOST_SERVICES` 表裡的每個服務名：從原始碼讀，期望值不取自被測的 TS 常數。 */
function rustHostServices(): string[] {
  const source = readFileSync(RUST, 'utf8');
  const start = source.indexOf('pub const HOST_SERVICES');
  const end = source.indexOf('];', start);
  expect(start).toBeGreaterThan(-1);
  const names = [...source.slice(start, end).matchAll(/\("([A-Za-z]+)",\s*provider::</g)].map(
    (found) => found[1]!,
  );
  expect(names.length).toBeGreaterThan(0);
  return names;
}

describe('宿主服務表兩邊對得上（#3459）', () => {
  it('Rust HOST_SERVICES 的每個名字：葉子接得到 handle，或在缺口名單上', () => {
    const missing = rustHostServices().filter(
      (name) => !LEAF_HANDLE_NAMES.includes(name) && !(name in KERNEL_HOST_SERVICE_GAPS),
    );
    expect(missing).toEqual([]);
  });

  it('缺口名單上的名字：Rust 還有、葉子還接不到；補上之後這一格要拿掉', () => {
    const rust = rustHostServices();
    for (const name of Object.keys(KERNEL_HOST_SERVICE_GAPS)) {
      expect(rust, `${name} 在 Rust 側已經沒有`).toContain(name);
      expect(LEAF_HANDLE_NAMES, `${name} 葉子已經接得到，缺口名單要拿掉它`).not.toContain(name);
    }
  });

  it('今天的缺口只有 memory，交 #3415', () => {
    expect(Object.keys(KERNEL_HOST_SERVICE_GAPS)).toEqual(['memory']);
    expect(KERNEL_HOST_SERVICE_GAPS.memory).toContain('#3415');
  });

  it('TS 這一側宣告提供給內核的服務，Rust 都認得、葉子也都接得到', () => {
    const rust = rustHostServices();
    for (const { name } of KERNEL_HOST_SERVICES) {
      expect(rust, `${name} 不在 Rust HOST_SERVICES`).toContain(name);
      expect(LEAF_HANDLE_NAMES, `${name} 葉子接不到`).toContain(name);
    }
    for (const name of TREE_HOST_SERVICE_NAMES) {
      expect(rust, `${name} 不在 Rust HOST_SERVICES`).toContain(name);
    }
  });
});
