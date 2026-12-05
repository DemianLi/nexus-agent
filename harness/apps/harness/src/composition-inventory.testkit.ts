/**
 * 量不到的：經 `as unknown` 之類的轉型存取的成員（型別上已經看不出是宿主的東西），跨套件 import 進來的程式取用的能力（只沿插件套件的相對 import 走），以及跨行程的行為差異。
 *
 * @module
 */

import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { defineHandle } from '@nexus/sdk/v2';
import ts from 'typescript';
import { z } from 'zod';

import { treeModule } from './cordis-system-prompt.js';
import { createKernelLeaf, LEAF_HANDLE_NAMES } from './kernel-leaf-host.js';
import type { LeafReportBody } from './kernel-leaf.js';
import {
  KERNEL_DURABLE_HOST_SERVICES,
  KERNEL_HOST_SERVICES,
  KERNEL_HOST_SERVICE_GAPS,
  kernelManifestOf,
} from './kernel-tree.js';
import { loadPluginNamespaces, pluginPackages, v2Packages } from './switch-gate.js';
import { repositoryRoot } from './repository-root.js';
import { isFunctionPluginModule } from './plugin-tree.js';
import type { PluginTree } from './plugin-tree.js';

const ROOT = repositoryRoot();
const HARNESS = resolve(ROOT, 'harness');

const RUST_HOST_SERVICES = resolve(
  HARNESS,
  'native/sandbox-spawner/host/src/composition/kernel_host.rs',
);

export function rustHostServices(
  source: string = readFileSync(RUST_HOST_SERVICES, 'utf8'),
): string[] {
  const start = source.indexOf('pub const HOST_SERVICES');
  const end = source.indexOf('];', start);
  if (start < 0 || end < 0) throw new Error('kernel_host.rs 裡找不到 HOST_SERVICES');
  const names = [...source.slice(start, end).matchAll(/\("([A-Za-z]+)",\s*provider::</g)].map(
    (found) => found[1]!,
  );
  if (names.length === 0) throw new Error('HOST_SERVICES 一個名字都沒讀到');
  return names;
}

export interface Target {
  readonly id: string;
  /** 掃哪些原始檔（絕對路徑）。 */
  readonly files: readonly string[];
  /** 讀 manifest 的入口模組（絕對路徑）。 */
  readonly entries: readonly string[];
}

/**
 * #3029 點名要變成插件、但今天還是清單上的設定列的七列（五顆 `@nexus/core/*`、兩顆模型供應端），
 * 清單依 `docs/design/base-scope-and-row-destinations.md`（#3382）。能力照樣從檔案讀。
 */
export const ROW_TARGETS: Readonly<Record<string, string>> = {
  '@nexus/core/repeat-reminder': 'harness/packages/nexus-core/src/repeat-reminder.ts',
  '@nexus/core/tool-result-pruner': 'harness/packages/nexus-core/src/tool-result-pruner.ts',
  '@nexus/core/summarization': 'harness/packages/nexus-core/src/summarization.ts',
  '@nexus/core/observation-policy': 'harness/packages/nexus-core/src/observation.ts',
  '@nexus/core/model-usage': 'harness/packages/nexus-core/src/model-usage.ts',
  '#settings/live-model': 'harness/apps/harness/src/settings/live-model.ts',
  '#settings/scripted-model': 'harness/apps/harness/src/settings/scripted-model.ts',
};

function reachable(entries: readonly string[]): string[] {
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const info = ts.preProcessFile(readFileSync(file, 'utf8'), true, true);
    for (const { fileName } of info.importedFiles) {
      if (!fileName.startsWith('.')) continue;
      queue.push(resolve(dirname(file), fileName.replace(/\.js$/u, '.ts')));
    }
  }
  return [...seen].sort();
}

function sourceEntries(dir: string): string[] {
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
    exports?: Record<string, unknown>;
  };
  return Object.values(manifest.exports ?? {})
    .filter((to): to is string => typeof to === 'string' && /^\.\/lib\/[^*]+\.js$/u.test(to))
    .map((to) => join(dir, to.replace(/^\.\/lib\//u, 'src/').replace(/\.js$/u, '.ts')));
}

export async function unmigratedTargets(): Promise<Target[]> {
  const packages = pluginPackages(ROOT);
  const loaded = await loadPluginNamespaces(packages);
  const broken = [...loaded].filter(([, result]) => result.kind === 'failed');
  if (broken.length > 0)
    throw new Error(`插件入口載不進來：${broken.map(([dir]) => dir).join('、')}`);
  const migrated = new Set(v2Packages(packages, loaded).map((pkg) => pkg.name));
  const plugins = packages
    .filter((pkg) => !migrated.has(pkg.name))
    .map((pkg) => {
      const result = loaded.get(pkg.dir);
      // 上樹那一份在 harness 的套件，掃它取了什麼要連那個檔一起掃；排在前面，突變那一條改的是它。
      const adapter =
        result?.kind === 'loaded' && result.namespace === treeModule
          ? [resolve(ROOT, 'harness/apps/harness/src/cordis-system-prompt.ts')]
          : [];
      const entries = [...adapter, ...sourceEntries(resolve(ROOT, pkg.dir))];
      return { id: pkg.name, entries, files: reachable(entries) };
    });
  const rows = Object.entries(ROW_TARGETS).map(([id, path]) => {
    const file = resolve(ROOT, path);
    return { id, entries: [file], files: [file] };
  });
  return [...plugins, ...rows];
}

export type Uses = ReadonlyMap<string, readonly string[]>;

interface Declared {
  readonly consumes?: readonly { token: string; optional?: boolean }[];
  readonly provides?: readonly { token: string }[];
}

function manifestsOf(namespace: Record<string, unknown>): Declared[] {
  const found = new Set<Declared>();
  for (const value of [namespace, namespace.default]) {
    if (isFunctionPluginModule(value)) found.add(value.manifest as Declared);
  }
  return [...found];
}

function compilerOptions(): ts.CompilerOptions {
  const config = ts.readConfigFile(resolve(HARNESS, 'apps/harness/tsconfig.json'), (path) =>
    ts.sys.readFile(path),
  );
  return ts.parseJsonConfigFileContent(config.config, ts.sys, resolve(HARNESS, 'apps/harness'))
    .options;
}

/**
 * @param overrides - 以另一份內容代替磁碟上的原始檔（突變測試用），鍵是絕對路徑。
 * @returns 插件 id → 能力鍵 → 出處（`相對路徑:行`，manifest 的寫 `manifest`）。
 */
export async function usesOf(
  targets: readonly Target[],
  overrides: Readonly<Record<string, string>> = {},
): Promise<Map<string, Map<string, string[]>>> {
  const options = compilerOptions();
  const host = ts.createCompilerHost(options);
  const read = host.readFile.bind(host);
  host.readFile = (path) => overrides[path] ?? read(path);
  const files = targets.flatMap((target) => target.files);
  // 下面要讀這兩個介面，不靠 targets 的 import 順帶載到。
  const interfaces = ['nexus-core/src/registry.ts', 'nexus-tools/src/index.ts'].map((path) =>
    resolve(HARNESS, 'packages', path),
  );
  const program = ts.createProgram([...files, ...interfaces], options, host);
  const checker = program.getTypeChecker();

  const sourceOf = (suffix: string): ts.SourceFile => {
    const found = program.getSourceFiles().find((file) => file.fileName.endsWith(suffix));
    if (found === undefined) throw new Error(`型別檢查器沒載到 ${suffix}`);
    return found;
  };
  const interfaceIn = (file: ts.SourceFile, name: string): ts.Type => {
    let found: ts.InterfaceDeclaration | undefined;
    file.forEachChild((node) => {
      if (ts.isInterfaceDeclaration(node) && node.name.text === name) found = node;
    });
    if (found === undefined) throw new Error(`${file.fileName} 裡找不到介面 ${name}`);
    return checker.getTypeAtLocation(found.name);
  };

  const members = new Map<ts.Declaration, string>();
  const register = (type: ts.Type, prefix: string): void => {
    for (const property of checker.getPropertiesOfType(type)) {
      for (const declaration of property.declarations ?? []) {
        if (!declaration.getSourceFile().fileName.includes('/node_modules/typescript/')) {
          members.set(declaration, `${prefix}.${property.name}`);
        }
      }
    }
  };

  const registry = interfaceIn(sourceOf('nexus-core/src/registry.ts'), 'PluginRegistry');
  register(registry, 'registry');
  for (const property of checker.getPropertiesOfType(registry)) {
    const declaration = property.declarations?.[0];
    if (declaration === undefined) continue;
    const point = checker.getTypeOfSymbolAtLocation(property, declaration);
    if (point.getSymbol()?.name.endsWith('Point')) register(point, `registry.${property.name}`);
  }
  register(interfaceIn(sourceOf('nexus-tools/src/index.ts'), 'ToolThread'), 'thread');

  const literal = (node: ts.Expression | undefined): string => {
    if (node === undefined) return '?';
    const type = checker.getTypeAtLocation(node);
    return type.isStringLiteral() ? type.value : '?';
  };

  const isSdkCall = (node: ts.CallExpression, names: readonly string[]): string | undefined => {
    if (!ts.isIdentifier(node.expression)) return undefined;
    let symbol = checker.getSymbolAtLocation(node.expression);
    if (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias) {
      symbol = checker.getAliasedSymbol(symbol);
    }
    const declaration = symbol?.declarations?.[0];
    if (declaration === undefined) return undefined;
    if (!declaration.getSourceFile().fileName.endsWith('nexus-sdk/src/token.ts')) return undefined;
    return names.includes(symbol!.name) ? symbol!.name : undefined;
  };

  const tokenName = (token: ts.Expression): string => {
    let symbol = checker.getSymbolAtLocation(token);
    if (symbol !== undefined && symbol.flags & ts.SymbolFlags.Alias) {
      symbol = checker.getAliasedSymbol(symbol);
    }
    const declaration = symbol?.valueDeclaration;
    const init =
      declaration !== undefined && ts.isVariableDeclaration(declaration)
        ? declaration.initializer
        : ts.isCallExpression(token)
          ? token
          : undefined;
    const name =
      init !== undefined && ts.isCallExpression(init) ? literal(init.arguments[0]) : undefined;
    if (name === undefined || name === '?') {
      throw new Error(`讀不出這個 token 的服務名：${token.getText()}`);
    }
    return name;
  };

  const walk = (node: ts.Node, visit: (node: ts.Node) => void): void => {
    visit(node);
    ts.forEachChild(node, (child) => walk(child, visit));
  };

  for (const file of files) {
    walk(program.getSourceFile(file)!, (node) => {
      if (!ts.isCallExpression(node) || !isSdkCall(node, ['service', 'optionalService'])) return;
      const token = node.arguments[1]!;
      const type = checker.getTypeAtLocation(token);
      const [value] = checker.getTypeArguments(type as ts.TypeReference);
      const args = value === undefined ? type.aliasTypeArguments : [value];
      if (args?.[0] !== undefined) register(args[0], tokenName(token));
    });
  }

  const result = new Map<string, Map<string, string[]>>();
  for (const target of targets) {
    const uses = new Map<string, string[]>();
    result.set(target.id, uses);
    const note = (key: string, where: string): void => {
      const list = uses.get(key) ?? [];
      if (!list.includes(where)) list.push(where);
      uses.set(key, list);
    };

    for (const entry of target.entries) {
      const namespace = (await import(pathToFileURL(entry).href)) as Record<string, unknown>;
      for (const manifest of manifestsOf(namespace)) {
        for (const consume of manifest.consumes ?? []) {
          note(`服務 ${consume.token}`, 'manifest');
          if (consume.optional === true) note(`選配 ${consume.token}`, 'manifest');
        }
        for (const provide of manifest.provides ?? []) note(`提供 ${provide.token}`, 'manifest');
      }
    }

    for (const path of target.files) {
      const source = program.getSourceFile(path)!;
      const at = (node: ts.Node): string =>
        `${relative(ROOT, path)}:${String(source.getLineAndCharacterOfPosition(node.getStart()).line + 1)}`;

      const used = (key: string, node: ts.Node): void => {
        const call =
          ts.isPropertyAccessExpression(node) && ts.isCallExpression(node.parent)
            ? node.parent
            : undefined;
        if (key === 'thread.services') return;
        if (
          key === 'registry.services.get' ||
          key === 'registry.services.provide' ||
          key === 'registry.events.on' ||
          key === 'thread.on'
        ) {
          const first = literal(call?.arguments[0]);
          note(first === '?' ? key : `${key}(${first})`, at(node));
          return;
        }
        note(key, at(node));
      };

      const memberKey = (symbol: ts.Symbol | undefined): string | undefined => {
        for (const declaration of symbol?.declarations ?? []) {
          const key = members.get(declaration);
          if (key !== undefined) return key;
        }
        return undefined;
      };

      const isInnerSegment = (node: ts.PropertyAccessExpression, key: string): boolean =>
        ts.isPropertyAccessExpression(node.parent) &&
        (memberKey(checker.getSymbolAtLocation(node.parent.name))?.startsWith(`${key}.`) ?? false);

      walk(source, (node) => {
        if (ts.isCallExpression(node)) {
          const called = isSdkCall(node, ['service', 'optionalService']);
          if (called !== undefined) {
            const name = tokenName(node.arguments[1]!);
            note(`服務 ${name}`, at(node));
            if (called === 'optionalService') note(`選配 ${name}`, at(node));
          }
        }
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.arguments[1] !== undefined
        ) {
          const callee = memberKey(checker.getSymbolAtLocation(node.expression.name));
          if (callee === 'tools.register' || callee === 'thread.register') {
            const options = checker.getNonNullableType(
              checker.getTypeAtLocation(node.arguments[1]),
            );
            for (const option of checker.getPropertiesOfType(options)) {
              note(`${callee} 選項 ${option.name}`, at(node.arguments[1]));
            }
          }
        }
        if (ts.isPropertyAccessExpression(node)) {
          const inner = node.expression;
          if (
            node.name.text === 'get' &&
            ts.isPropertyAccessExpression(inner) &&
            memberKey(checker.getSymbolAtLocation(inner.name)) === 'thread.services' &&
            ts.isCallExpression(node.parent)
          ) {
            note(`thread.services.get(${literal(node.parent.arguments[0])})`, at(node));
            return;
          }
          const key = memberKey(checker.getSymbolAtLocation(node.name));
          if (key !== undefined && !isInnerSegment(node, key)) used(key, node);
          const receiver = checker.getTypeAtLocation(inner).getSymbol();
          if (
            receiver?.name === 'Context' &&
            receiver.declarations?.some((declaration) =>
              declaration.getSourceFile().fileName.includes('/vendor/'),
            )
          ) {
            note(`ctx.${node.name.text}`, at(node));
          }
        }
        if (
          ts.isBindingElement(node) &&
          ts.isObjectBindingPattern(node.parent) &&
          ts.isVariableDeclaration(node.parent.parent) &&
          node.parent.parent.initializer !== undefined
        ) {
          const owner = checker.getTypeAtLocation(node.parent.parent.initializer);
          const key = memberKey(
            owner.getProperty((node.propertyName ?? node.name).getText(source)),
          );
          if (key !== undefined) used(key, node);
        }
      });
    }
  }
  return result;
}

/** 葉子給的一個 handle：原物件整個交出去是 `'raw'`，否則是它上面有的方法。 */
export type HandleSurface = 'raw' | readonly string[];

export interface Supply {
  /** 組合模式有的宿主服務（Rust、TS、葉子三邊都有，且不在缺口名單上）。 */
  readonly services: ReadonlySet<string>;
  readonly handles: ReadonlyMap<string, HandleSurface>;
  /** manifest 的 `provides`：葉子收不收提供的服務。 */
  readonly provides: boolean;
  /** manifest 的 `optional`：有沒有傳到內核。 */
  readonly optional: boolean;
}

const RAW = Symbol('raw');

async function probeLeaf(): Promise<{
  handles: Map<string, HandleSurface>;
  provides: boolean;
}> {
  const reports: LeafReportBody[] = [];
  let seen: Record<string, unknown> = {};
  const probe = {
    manifest: {
      contract: 'v2',
      id: 'probe',
      consumes: [],
      provides: [{ token: 'probeService', version: '1.0.0' }],
      config: z.strictObject({}),
      subscribes: ['probe/event'],
    },
    apply: (handles: Record<string, unknown>) => {
      seen = handles;
      return { probeService: {} };
    },
  };
  const tree = new Proxy(
    {
      bindKernelSink: () => undefined,
      kernelModuleOf: () => probe,
      hostService: () => ({ [RAW]: true }),
      markKernelRow: () => undefined,
      failKernelRow: () => undefined,
    },
    { get: (target, key) => (key in target ? Reflect.get(target, key) : () => () => undefined) },
  ) as unknown as PluginTree;
  const leaf = createKernelLeaf(
    tree,
    (body) => {
      reports.push(body);
      return Promise.resolve();
    },
    () => Promise.resolve(),
    () => undefined,
  );
  leaf.apply({
    row: 0,
    era: 0,
    seq: 0,
    plugin: 'probe',
    config: {},
    handles: [...LEAF_HANDLE_NAMES],
  });
  for (let waited = 0; reports.length === 0; waited += 5) {
    if (waited > 5_000) throw new Error('探針那一列沒有回報');
    await new Promise((done) => setTimeout(done, 5));
  }
  const handles = new Map<string, HandleSurface>();
  for (const name of LEAF_HANDLE_NAMES) {
    const handle = seen[name] as Record<string | symbol, unknown> | undefined;
    if (handle === undefined) throw new Error(`探針沒拿到 ${name} 這個 handle`);
    handles.set(name, handle[RAW] === true ? 'raw' : Object.keys(handle));
  }
  return { handles, provides: reports[0]!.outcome === 'applied' };
}

export async function currentSupply(
  rustSource?: string,
): Promise<Supply & { readonly rust: readonly string[] }> {
  const rust = rustHostServices(rustSource);
  const { handles, provides } = await probeLeaf();
  const declared = new Set(
    [...KERNEL_HOST_SERVICES, ...KERNEL_DURABLE_HOST_SERVICES].map((one) => one.name),
  );
  const services = new Set(
    rust.filter(
      (name) => declared.has(name) && handles.has(name) && !(name in KERNEL_HOST_SERVICE_GAPS),
    ),
  );
  const optional = JSON.stringify(
    kernelManifestOf({
      id: 'probe',
      consumes: [defineHandle<object>()('probeService', '^1.0.0', { optional: true })],
      provides: [],
    } as never),
  ).includes('optional');
  return { rust, services, handles, provides, optional };
}

const LEGACY_EQUIVALENT: readonly (readonly [RegExp, string])[] = [
  [/^registry\.services\.provide\((.*)\)$/u, '提供 $1'],
  [/^registry\.events\.on\((.*)\)$/u, '事件 $1'],
  [/^registry\.approvals\.gate$/u, 'tools.gate'],
  [/^registry\.approvals\.rules$/u, 'tools.gateRules'],
];

function equivalentOf(key: string): string {
  for (const [pattern, to] of LEGACY_EQUIVALENT) {
    if (pattern.test(key)) return key.replace(pattern, to);
  }
  return key;
}

/**
 * 這一項能力在組合模式有沒有。認不得的鍵一律算沒有。
 *
 * `thread.*` 的各項沒辦法在 `threadSource` 還不存在時量，照 #3466 的寫法判：葉子有 `tools.threadSource` 就逐項接上，
 * 唯 `gate` 與 `gateRules` 另看葉子的 `tools` 有沒有同名方法。
 */
export function supplied(supply: Supply, key: string): boolean {
  const use = equivalentOf(key);
  const member = (handle: string, method: string): boolean => {
    if (handle !== 'log' && !supply.services.has(handle)) return false;
    const surface = supply.handles.get(handle);
    return surface === 'raw' || (surface?.includes(method) ?? false);
  };
  if (use.startsWith('服務 ')) return supply.services.has(use.slice('服務 '.length));
  if (use.startsWith('選配 ')) return supply.optional;
  if (use.startsWith('提供 ')) return supply.provides;
  if (use.startsWith('事件 ')) return supply.handles.has('events');
  if (use.startsWith('tools.register 選項 ')) return member('tools', 'register');
  if (use.startsWith('thread.')) {
    if (!member('tools', 'threadSource')) return false;
    const gate = /^thread\.(gate|gateRules)$/u.exec(use);
    return gate === null || member('tools', gate[1]!);
  }
  const found = /^([A-Za-z]+)\.([A-Za-z]+)$/u.exec(use);
  return found !== null && member(found[1]!, found[2]!);
}

export function gapsOf(uses: ReadonlyMap<string, Uses>, supply: Supply): string[] {
  return [...uses]
    .flatMap(([id, list]) =>
      [...list.keys()].filter((key) => !supplied(supply, key)).map((key) => `${id}｜${key}`),
    )
    .sort();
}
