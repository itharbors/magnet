import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';

import {
  DEFAULT_LEGACY_PLUGIN_MANIFEST_KEYS,
  DEFAULT_PLUGIN_DELEGATE_OWNERS,
  DEFAULT_PLUGIN_MANIFEST_KEYS,
  PluginModule,
  defineApplicationPlugin,
  definePlugin,
  defineSessionPlugin,
  parsePluginPackageManifest,
  type ApplicationPluginRuntime,
  type ApplicationPluginRuntimeHost,
  type PluginPathRoots,
  type PluginRuntime,
  type PluginRuntimeHost,
} from '../src/index.js';
import {
  defineApplicationPlugin as subpathDefineApplicationPlugin,
  definePlugin as subpathDefinePlugin,
  defineSessionPlugin as subpathDefineSessionPlugin,
} from '../src/plugin-api.js';

declare module '../src/index.js' {
  interface PluginServiceRegistry {
    'typed.cache': {
      readonly ttlMs: number;
      get(key: string): string | undefined;
    };
  }

  interface PluginMethodRegistry {
    '@example/typed-math': {
      add(a: number, b: number): number;
      asyncFormat(prefix: string, count: number): Promise<string>;
    };
  }
}

declare module '../src/plugin-api.js' {
  interface PluginServiceRegistry {
    'subpath.auth': {
      readonly principal: string;
    };
  }
}

const temporaryDirectories: string[] = [];
const globalStateKeys: string[] = [];

afterEach(() => {
  for (const key of globalStateKeys.splice(0)) {
    Reflect.deleteProperty(globalThis, key);
  }
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

function temporaryDirectory(prefix = 'magnet-adr0004-'): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function registerGlobalState<T>(value: T): { key: string; value: T } {
  const key = `__magnetAdr4_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  (globalThis as Record<string, unknown>)[key] = value;
  globalStateKeys.push(key);
  return { key, value };
}

function roots(root: string): PluginPathRoots {
  fs.mkdirSync(root, { recursive: true });
  return {
    applicationData: root,
    data: path.join(root, 'plugins', 'data'),
    cache: path.join(root, 'plugins', 'cache'),
    temp: path.join(root, 'plugins', 'temp'),
  };
}

function sessionHost(module: PluginModule): PluginRuntimeHost {
  return {
    sessionId: 'adr4-session',
    application: { request: vi.fn(async () => 'ok') },
    plugin: {
      define: vi.fn(),
      getInfo: (name) => module.getInfo(name),
      listLoaded: () => module.listLoaded(),
      listRegistered: () => module.listRegistered(),
      callPlugin: (name, method, ...args) => module.callPlugin(name, method, ...args),
    },
    panel: {
      register: vi.fn(),
      unregister: vi.fn(),
      getInfo: vi.fn(),
      getRegistration: vi.fn(),
      list: vi.fn(() => []),
    },
    menu: {
      attach: vi.fn(),
      detach: vi.fn(),
      setDefaults: vi.fn(),
      clearDefaults: vi.fn(),
      reset: vi.fn(),
      getState: vi.fn(() => ({ tree: [] })),
    },
    message: {
      registerRequest: vi.fn(),
      registerBroadcast: vi.fn(),
      unregisterRequest: vi.fn(),
      unregisterBroadcast: vi.fn(),
      request: vi.fn(async () => undefined),
      broadcast: vi.fn(),
    },
  };
}

function applicationHost(module: PluginModule): ApplicationPluginRuntimeHost {
  const services = new Map<string, unknown>();
  return {
    plugin: {
      define: vi.fn(),
      getInfo: (name) => module.getInfo(name),
      listLoaded: () => module.listLoaded(),
      listRegistered: () => module.listRegistered(),
      callPlugin: (name, method, ...args) => module.callPlugin(name, method, ...args),
    },
    menu: {
      attach: vi.fn(),
      detach: vi.fn(),
      getState: vi.fn(() => ({ tree: [] })),
    },
    message: {
      registerRequest: vi.fn(),
      registerBroadcast: vi.fn(),
      unregisterRequest: vi.fn(),
      unregisterBroadcast: vi.fn(),
      request: vi.fn(async () => undefined),
      broadcast: vi.fn(),
    },
    service: {
      register: vi.fn((_owner, name, val) => {
        services.set(name, val);
      }),
      unregister: vi.fn((_owner, name) => {
        services.delete(name);
      }),
      get: vi.fn((name) => services.get(name)) as ApplicationPluginRuntimeHost['service']['get'],
    },
    host: {
      mode: 'desktop',
      notifications: {
        create: vi.fn(),
        list: vi.fn(),
        markRead: vi.fn(),
        markAllRead: vi.fn(),
        remove: vi.fn(),
      },
    },
  };
}

function createPackagePlugin(
  root: string,
  dirName: string,
  pkg: Record<string, unknown>,
  code: string,
): string {
  const dir = path.join(root, dirName);
  fs.mkdirSync(path.join(dir, 'main', 'dist'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: `@example/${dirName}`,
      version: '1.0.0',
      type: 'module',
      main: './main/dist/index.js',
      ...pkg,
    }),
  );
  fs.writeFileSync(path.join(dir, 'main', 'dist', 'index.js'), code);
  return dir;
}

describe('ADR-0004 dual-track manifest keys, panel entry unification, and JSON Schema', () => {
  it('distinguishes esm vs legacy-bridge tracks, rejects dual-key ambiguity, and supports custom manifestKeys', () => {
    expect(DEFAULT_PLUGIN_MANIFEST_KEYS).toEqual(['magnet', 'ce-editor']);
    expect(DEFAULT_LEGACY_PLUGIN_MANIFEST_KEYS).toEqual(['ce-editor']);
    expect(DEFAULT_PLUGIN_DELEGATE_OWNERS).toEqual({
      message: '@itharbors/message',
      menu: '@itharbors/menu',
      panel: '@itharbors/panel',
    });

    const modern = parsePluginPackageManifest({
      name: '@example/modern',
      version: '1.0.0',
      main: './dist/index.js',
      magnet: {
        schemaVersion: 1,
        contribute: {
          panel: { inspector: { entry: './panel/dist/index.html' } },
        },
      },
    });
    expect(modern.manifestKey).toBe('magnet');
    expect(modern.definitionFormat).toBe('esm');

    const legacy = parsePluginPackageManifest({
      name: '@example/legacy',
      version: '1.0.0',
      main: './dist/index.js',
      'ce-editor': { schemaVersion: 1 },
    });
    expect(legacy.manifestKey).toBe('ce-editor');
    expect(legacy.definitionFormat).toBe('legacy-bridge');

    // Dual-key ambiguity rejected
    expect(() =>
      parsePluginPackageManifest({
        name: '@example/both',
        version: '1.0.0',
        main: './dist/index.js',
        magnet: { schemaVersion: 1 },
        'ce-editor': { schemaVersion: 1 },
      }),
    ).toThrow(/multiple manifest keys/);

    // Missing manifest key rejected
    expect(() =>
      parsePluginPackageManifest({
        name: '@example/none',
        version: '1.0.0',
        main: './dist/index.js',
      }),
    ).toThrow(/must declare a manifest object/);

    // Non-backtracking dist panel entry validation unified in manifest.ts
    const repeatedPanel = `${'dist/'.repeat(5_000)}view.html`;
    expect(() =>
      parsePluginPackageManifest({
        name: '@example/bad-panel',
        version: '1.0.0',
        main: './dist/index.js',
        magnet: {
          contribute: {
            panel: { view: { entry: repeatedPanel } },
          },
        },
      }),
    ).toThrow(/entry must point to a dist index\.html file/);

    // Custom host manifestKeys
    const custom = parsePluginPackageManifest(
      {
        name: '@acme/ext',
        version: '2.0.0',
        main: './dist/index.mjs',
        'acme-plugin': { schemaVersion: 1 },
      },
      { manifestKeys: ['acme-plugin'], legacyManifestKeys: [] },
    );
    expect(custom.manifestKey).toBe('acme-plugin');
    expect(custom.definitionFormat).toBe('esm');

    expect(() => parsePluginPackageManifest({}, { manifestKeys: [] })).toThrow(/non-empty array/);
    expect(() => parsePluginPackageManifest({}, { manifestKeys: ['magnet', 'magnet'] })).toThrow(
      /duplicate/,
    );
    expect(() => parsePluginPackageManifest({}, { manifestKeys: ['name'] })).toThrow(/reserved/);
  });

  it('ships a valid JSON Schema aligned with manifest.ts rules', () => {
    const schemaPath = path.resolve(
      import.meta.dirname,
      '..',
      'schema',
      'plugin-manifest.schema.json',
    );
    const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8')) as {
      required: string[];
      properties: Record<string, { pattern?: string }>;
      anyOf: unknown[];
      not: { required: string[] };
      $defs: {
        portableRelativePath: { pattern: string };
        distJavaScriptEntryPath: { allOf: Array<{ pattern?: string }> };
        distPanelEntryPath: { allOf: Array<{ pattern?: string }> };
        magnetManifest: {
          additionalProperties: boolean;
          properties: Record<string, unknown>;
        };
      };
    };

    expect(schema.required).toEqual(['name', 'version', 'main']);
    expect(schema.not.required).toEqual(['magnet', 'ce-editor']);
    expect(schema.$defs.magnetManifest.additionalProperties).toBe(false);
    expect(Object.keys(schema.$defs.magnetManifest.properties).sort()).toEqual([
      'activationEvents',
      'assets',
      'capabilities',
      'contribute',
      'pluginDependencies',
      'schemaVersion',
    ]);

    const portableRe = new RegExp(schema.$defs.portableRelativePath.pattern, 'u');
    expect(portableRe.test('./main/dist/index.js')).toBe(true);
    expect(portableRe.test('../outside/dist/index.js')).toBe(false);
    expect(portableRe.test('./a/../dist/index.js')).toBe(false);
    expect(portableRe.test('/abs/dist/index.js')).toBe(false);
    expect(portableRe.test('C:dist/index.js')).toBe(false);
    expect(portableRe.test('a\\dist\\index.js')).toBe(false);
  });
});

describe('ADR-0004 lock-free concurrent ESM track, legacy progressive fallback, and host branding', () => {
  it('imports modern "magnet" ESM plugins concurrently without acquiring the global definition lock', async () => {
    const root = temporaryDirectory();
    let arrivedCount = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const state = registerGlobalState({
      arrive() {
        arrivedCount += 1;
        if (arrivedCount === 2) {
          releaseBarrier();
        }
        return barrier;
      },
    });

    // Install a configurable trap that throws if read or overwritten, proving ESM track never touches globalThis.editor!
    Object.defineProperty(globalThis, 'editor', {
      get() {
        throw new Error('ESM track must not read globalThis.editor');
      },
      set() {
        throw new Error('ESM track must not write globalThis.editor');
      },
      configurable: true,
    });

    try {
      // If either plugin held a global import mutex, arrivedCount could never reach 2 and they would deadlock!
      const pluginA = createPackagePlugin(
        root,
        'concurrent-a',
        { magnet: { schemaVersion: 1 } },
        `
          await globalThis.${state.key}.arrive();
          export default {
            methods: { id() { return 'A'; } },
          };
        `,
      );
      const pluginB = createPackagePlugin(
        root,
        'concurrent-b',
        { magnet: { schemaVersion: 1 } },
        `
          await globalThis.${state.key}.arrive();
          export default {
            methods: { id() { return 'B'; } },
          };
        `,
      );
      const invalidDefault = createPackagePlugin(
        root,
        'invalid-default',
        { magnet: { schemaVersion: 1 } },
        `export const notDefault = 1;`,
      );

      const module = new PluginModule({ defaultTimeoutMs: 500 });
      await module.register(pluginA);
      await module.register(pluginB);
      await module.register(invalidDefault);

      expect(module.getInfo('@example/concurrent-a')).toMatchObject({
        manifestKey: 'magnet',
        definitionFormat: 'esm',
      });

      const opts = {
        scope: 'session' as const,
        host: sessionHost(module),
        paths: { roots: roots(path.join(root, 'data')), legacyDataDirectories: [] },
      };

      await Promise.all([module.load(pluginA, opts), module.load(pluginB, opts)]);
      expect(module.callPlugin('@example/concurrent-a', 'id')).toBe('A');
      expect(module.callPlugin('@example/concurrent-b', 'id')).toBe('B');

      await expect(module.load(invalidDefault, opts)).rejects.toThrow(
        /must export a plugin definition as its default ESM export/,
      );
    } finally {
      Reflect.deleteProperty(globalThis, 'editor');
    }
  });

  it('supports legacy-bridge default-export fallback, rejects dual-source conflict, and enforces scope & custom delegateOwners', async () => {
    const root = temporaryDirectory();
    const module = new PluginModule({
      manifestKeys: ['acme', 'ce-editor'],
      legacyManifestKeys: ['ce-editor'],
      delegateOwners: {
        message: '@acme/message-bus',
        menu: null,
        panel: '@acme/panel-host',
      },
    });

    const legacyMigrated = createPackagePlugin(
      root,
      'legacy-migrated',
      { 'ce-editor': { schemaVersion: 1 } },
      `export default { methods: { migrated() { return true; } } };`,
    );
    const legacyDualConflict = createPackagePlugin(
      root,
      'legacy-conflict',
      { 'ce-editor': { schemaVersion: 1 } },
      `
        editor.plugin.define({ methods: { a() { return 1; } } });
        export default { methods: { b() { return 2; } } };
      `,
    );
    const sessionOnly = createPackagePlugin(
      root,
      'session-only',
      { acme: { schemaVersion: 1 } },
      `export default { scope: 'session', methods: {} };`,
    );
    const appOnly = createPackagePlugin(
      root,
      'app-only',
      { acme: { schemaVersion: 1 } },
      `export default { scope: 'application', methods: {} };`,
    );
    const acmeDelegate = createPackagePlugin(
      root,
      'acme-bus',
      { name: '@acme/message-bus', acme: { schemaVersion: 1 } },
      `
        let rt;
        export default {
          lifecycle: { load(runtime) { rt = runtime; } },
          methods: {
            delegateMsg() { rt.message.registerRequest('@example/legacy-migrated', 'delegated', () => 'ok'); },
            trySetDefaults() { rt.menu.setDefaults([]); },
          },
        };
      `,
    );
    const oldHarborsMenu = createPackagePlugin(
      root,
      'old-menu',
      { name: '@itharbors/menu', acme: { schemaVersion: 1 } },
      `
        let rt;
        export default {
          lifecycle: { load(runtime) { rt = runtime; } },
          methods: {
            trySetDefaults() { rt.menu.setDefaults([]); },
            tryDelegateMenu() { rt.menu.attach('@example/legacy-migrated', {}); },
          },
        };
      `,
    );

    for (const p of [
      legacyMigrated,
      legacyDualConflict,
      sessionOnly,
      appOnly,
      acmeDelegate,
      oldHarborsMenu,
    ]) {
      await module.register(p);
    }

    const sessOpts = {
      scope: 'session' as const,
      host: sessionHost(module),
      paths: { roots: roots(path.join(root, 'data')), legacyDataDirectories: [] },
    };
    const appOpts = {
      scope: 'application' as const,
      host: applicationHost(module),
      paths: { roots: roots(path.join(root, 'data')), legacyDataDirectories: [] },
    };

    // Legacy progressive migration: ce-editor package with default export succeeds, while dual-source conflict is rejected!
    await module.load(legacyMigrated, sessOpts);
    expect(module.callPlugin('@example/legacy-migrated', 'migrated')).toBe(true);
    await expect(module.load(legacyDualConflict, sessOpts)).rejects.toThrow(
      /cannot both call editor\.plugin\.define\(\) and export a different default definition/,
    );

    // Scope guard works on modern 'acme' track without touching globalThis.editor!
    await expect(module.load(sessionOnly, appOpts)).rejects.toThrow(
      /declared for "session" scope and cannot be loaded in "application" scope/,
    );
    await expect(module.load(appOnly, sessOpts)).rejects.toThrow(
      /declared for "application" scope and cannot be loaded in "session" scope/,
    );
    await module.load(sessionOnly, sessOpts);
    await module.load(appOnly, appOpts);

    // Custom delegateOwners: @acme/message-bus CAN delegate message, while menu: null disables setDefaults & delegation for EVERYONE (even @itharbors/menu)!
    await module.load(acmeDelegate, sessOpts);
    await module.load(oldHarborsMenu, sessOpts);
    module.callPlugin('@acme/message-bus', 'delegateMsg');
    expect(() => module.callPlugin('@acme/message-bus', 'trySetDefaults')).toThrow(
      /cannot set default menu/,
    );
    expect(() => module.callPlugin('@itharbors/menu', 'trySetDefaults')).toThrow(
      /cannot set default menu/,
    );
    expect(() => module.callPlugin('@itharbors/menu', 'tryDelegateMenu')).toThrow(
      /cannot register as/,
    );
  });

  it('provides definePlugin / defineSessionPlugin / defineApplicationPlugin and module-augmented service & method typing', () => {
    expect(subpathDefinePlugin).toBe(definePlugin);
    expect(subpathDefineSessionPlugin).toBe(defineSessionPlugin);
    expect(subpathDefineApplicationPlugin).toBe(defineApplicationPlugin);

    const genericDef = definePlugin({
      lifecycle: {
        load(runtime) {
          expectTypeOf(runtime).toEqualTypeOf<PluginRuntime>();
        },
      },
      methods: {
        add(a: number, b: number) {
          return a + b;
        },
      },
    });
    expect(Object.isFrozen(genericDef)).toBe(true);
    expect(genericDef.scope).toBeUndefined();

    const sessionDef = defineSessionPlugin({
      lifecycle: {
        load(runtime) {
          expectTypeOf(runtime).toEqualTypeOf<PluginRuntime>();
        },
      },
      methods: {
        ping() {
          return 'pong' as const;
        },
      },
    });
    expect(sessionDef.scope).toBe('session');

    const appDef = defineApplicationPlugin({
      lifecycle: {
        load(runtime) {
          expectTypeOf(runtime).toEqualTypeOf<ApplicationPluginRuntime>();
          runtime.service.register('typed.cache', {
            ttlMs: 1000,
            get: () => undefined,
          });
          // @ts-expect-error value must match PluginServiceRegistry['typed.cache']
          runtime.service.register('typed.cache', { ttlMs: 'wrong' });
          runtime.service.register('unregistered.dynamic', { arbitrary: 123 });

          const cached = runtime.service.get('typed.cache');
          expectTypeOf(cached).toEqualTypeOf<
            { readonly ttlMs: number; get(key: string): string | undefined } | undefined
          >();

          const subpathSvc = runtime.service.get('subpath.auth');
          expectTypeOf(subpathSvc).toEqualTypeOf<{ readonly principal: string } | undefined>();

          const overridden = runtime.service.get<{ custom: boolean }>('unregistered.dynamic');
          expectTypeOf(overridden).toEqualTypeOf<{ custom: boolean } | undefined>();
        },
      },
    });
    expect(appDef.scope).toBe('application');

    expect(() => definePlugin(null as unknown as Parameters<typeof definePlugin>[0])).toThrow(
      TypeError,
    );
    expect(() =>
      definePlugin({ extra: 1 } as unknown as Parameters<typeof definePlugin>[0]),
    ).toThrow(TypeError);

    // Verify compile-time checking of callPlugin and callPluginAsync with PluginMethodRegistry
    const verifyCallTyping = (module: PluginModule, runtime: PluginRuntime) => {
      const sum = module.callPlugin('@example/typed-math', 'add', 2, 3);
      expectTypeOf(sum).toEqualTypeOf<number>();

      const formatted = runtime.plugin.callPluginAsync(
        '@example/typed-math',
        'asyncFormat',
        'item',
        5,
      );
      expectTypeOf(formatted).toEqualTypeOf<Promise<string>>();

      // @ts-expect-error invalid argument type for registered plugin method
      module.callPlugin('@example/typed-math', 'add', 'bad', 3);

      // @ts-expect-error nonexistent method name on registered plugin
      module.callPlugin('@example/typed-math', 'subtract', 5, 2);

      // Unregistered plugin name falls back without error
      const dynamicRes = module.callPlugin('@example/unregistered', 'anything', 1, 'two');
      expectTypeOf(dynamicRes).toEqualTypeOf<unknown>();
    };
    expect(typeof verifyCallTyping).toBe('function');
  });
});
