/**
 * 抽出來的登記處本體，不經 Cordis 直接量（#3622）：撤銷函式只撤自己那一筆，以及形狀在 `prepare` 當下就驗、不等到寫入。
 *
 * @module
 */

import { AgentLoopRegistry } from '@nexus/agent-loop/provider';
import { CommandRegistrations } from '@nexus/commands/provider';
import { SystemPromptRegistrations } from '@nexus/plugin-system-prompt';
import { SessionRegistrations } from '@nexus/session/provider';
import { SkillSourceRegistrations } from '@nexus/skills/provider';
import { ToolRegistrations } from '@nexus/tools/provider';
import { describe, expect, it } from 'vitest';

const listener = () => undefined;
const command = { name: 'go', description: '測試用', handler: () => undefined } as never;

describe('撤銷函式叫第二次不動別人的登記', () => {
  it('agentLoop', () => {
    const registry = new AgentLoopRegistry();
    const remove = registry.adopt('row', 'a', listener);
    registry.adopt('row', 'b', listener);
    remove();
    remove();
    expect(registry.preSteps().map((entry) => entry.name)).toEqual(['b']);
  });

  it('sessionLookup', () => {
    const registry = new SessionRegistrations(() => ({ kind: 'not-attached' }) as never);
    const remove = registry.adopt('row-a', () => undefined);
    registry.adopt('row-b', () => undefined);
    remove();
    remove();
    expect(registry.participants().map((entry) => entry.source)).toEqual(['row-b']);
  });

  it('systemPrompt 的段與變數', () => {
    const registry = new SystemPromptRegistrations();
    const section = (name: string) => registry.prepareSection({ name, order: -100, text: name })();
    const removeSection = section('a');
    section('b');
    const removeVariable = registry.prepareVariable('model')();
    registry.prepareVariable('cwd')();
    removeSection();
    removeSection();
    removeVariable();
    removeVariable();
    const assembly = registry.assemble();
    expect(assembly.sections.map((each) => each.name)).toEqual(['b']);
    expect(assembly.variables).toEqual(['cwd']);
  });

  it('commands：撤掉後同名重新登記，舊的撤銷函式不會拿掉新的那一筆', () => {
    const registry = new CommandRegistrations();
    const stale = registry.adopt('row-a', command);
    stale();
    registry.adopt('row-b', command);
    stale();
    expect(registry.entries().map((entry) => entry.source)).toEqual(['row-b']);
  });

  it('skillSources：撤掉後同一目錄重新登記，舊的撤銷函式不會拿掉新的那一筆', () => {
    const registry = new SkillSourceRegistrations();
    const stale = registry.adopt('row-a', '/skills/');
    stale();
    registry.adopt('row-b', '/skills/');
    stale();
    expect(registry.entries().map((entry) => entry.source)).toEqual(['row-b']);
  });
});

describe('形狀不合在 prepare 當下就拋，不等寫入', () => {
  it('commands、skillSources、threadSource、systemPrompt 的段', () => {
    expect(() => new CommandRegistrations().prepare('row', {} as never)).toThrow();
    expect(() => new SkillSourceRegistrations().prepare('row', 'relative')).toThrow();
    expect(() =>
      new ToolRegistrations().prepareThreadSource('row', () => undefined, { services: ['fs'] }),
    ).toThrow();
    expect(() =>
      new SystemPromptRegistrations().prepareSection({
        name: 'x',
        order: 5,
        text: () => '',
      } as never),
    ).toThrow();
  });
});
