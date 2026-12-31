import { describe, expect, it } from 'vitest';

import { rustHostServices } from './composition-inventory.testkit.js';
import { LEAF_HANDLE_NAMES } from './kernel-leaf-host.js';
import {
  KERNEL_DURABLE_HOST_SERVICES,
  KERNEL_HOST_SERVICES,
  KERNEL_HOST_SERVICE_GAPS,
  KERNEL_HOST_SERVICE_NAMES,
  TREE_HOST_SERVICE_NAMES,
} from './kernel-tree.js';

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

  it('今天沒有缺口', () => {
    expect(Object.keys(KERNEL_HOST_SERVICE_GAPS)).toEqual([]);
  });

  it('TS 這一側宣告提供給內核的服務，Rust 都認得、葉子也都接得到', () => {
    const rust = rustHostServices();
    for (const { name } of [...KERNEL_HOST_SERVICES, ...KERNEL_DURABLE_HOST_SERVICES]) {
      expect(rust, `${name} 不在 Rust HOST_SERVICES`).toContain(name);
      expect(LEAF_HANDLE_NAMES, `${name} 葉子接不到`).toContain(name);
    }
    for (const name of TREE_HOST_SERVICE_NAMES) {
      expect(rust, `${name} 不在 Rust HOST_SERVICES`).toContain(name);
    }
  });

  it("`provider: 'host'` 收的名字跟 Rust HOST_SERVICES 一樣多：少了會擋掉能用的，多了內核會退回整份", () => {
    expect([...KERNEL_HOST_SERVICE_NAMES].sort()).toEqual([...rustHostServices()].sort());
  });
});
