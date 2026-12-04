import type { ToolThread } from '@nexus/tools';
import { describe, expect, it } from 'vitest';

import {
  CONTAINED_FILESYSTEM,
  mountSandboxPolicy,
  plugin,
  SANDBOX_POLICY_HOST_SERVICES,
  SANDBOX_POLICY_SERVICE,
} from './index.js';

/** 一條假的 thread：服務照 `services` 給，沒有 `on`／`join`／`provide`（契約 2.7.0 以前的宿主）。 */
function threadWithout(services: Record<string, unknown>): ToolThread {
  return {
    services: { get: (name) => services[name] },
    register: () => () => {},
    gate: () => () => {},
    admit: () => () => {},
    section: () => () => {},
    onDispose: () => {},
    logger: { warn: () => {} },
    shared: {},
  };
}

type Handles = Parameters<typeof plugin.apply>[0];

describe('apply（行程級）', () => {
  it('宿主的工具接縫沒有 threadSource：拋', () => {
    const handles = { log: { info: () => {} }, tools: {} } as unknown as Handles;
    expect(() => {
      plugin.apply(handles, {}, new AbortController().signal);
    }).toThrow('sandbox-policy 要宿主的 tools.threadSource()');
  });

  it('登記一個逐條 thread 的來源，宣告要讀的五個宿主服務', () => {
    const registered: unknown[] = [];
    const handles = {
      log: { info: () => {} },
      tools: {
        threadSource: (source: unknown, options: unknown) => {
          registered.push([source, options]);
          return () => {};
        },
      },
    } as unknown as Handles;
    plugin.apply(handles, {}, new AbortController().signal);
    expect(registered).toEqual([
      [expect.any(Function), { services: SANDBOX_POLICY_HOST_SERVICES }],
    ]);
  });

  it('signal 已經 abort：什麼都不登記', () => {
    const controller = new AbortController();
    controller.abort();
    const registered: unknown[] = [];
    const handles = {
      log: { info: () => {} },
      tools: { threadSource: (source: unknown) => registered.push(source) },
    } as unknown as Handles;
    const provided = plugin.apply(handles, {}, controller.signal);
    expect(registered).toEqual([]);
    // manifest 宣告了 `provides`，abort 也要交出來。
    expect(provided).toHaveProperty('sandboxMode');
  });
});

describe('mountSandboxPolicy：宿主的 ToolThread 沒有 on、join、provide', () => {
  it('有圍堵：當場拋，指名要 2.7.0', () => {
    const thread = threadWithout({
      fsContainment: CONTAINED_FILESYSTEM,
      [SANDBOX_POLICY_SERVICE]: { thread: {}, initialMode: 'read-only', rootDir: '/w' },
    });
    expect(() => {
      mountSandboxPolicy(thread, new WeakMap());
    }).toThrow('@nexus/tools 2.7.0');
  });

  it('沒有圍堵：用不到那三個方法，照樣只登記那一段', () => {
    const sections: string[] = [];
    const thread = {
      ...threadWithout({}),
      section(section: { name: string }) {
        sections.push(section.name);
        return () => {};
      },
    };
    mountSandboxPolicy(thread, new WeakMap());
    expect(sections).toEqual(['sandbox:policy']);
  });
});
