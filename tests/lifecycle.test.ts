import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_PLUGIN_LIFECYCLE_TIMEOUT_MS,
  PLUGIN_LIFECYCLE_TIMEOUT,
  PluginLifecycleTimeoutError,
  PluginModule,
  type ApplicationPluginRuntimeHost,
  type CredentialProfile,
  type PluginCredentialVault,
  type PluginPathRoots,
  type PluginPeerHookErrorEvent,
  type PluginRuntimeHost,
} from '../src/index.js';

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

function temporaryDirectory(prefix = 'magnet-lifecycle-'): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function registerGlobalState<T>(value: T): { key: string; value: T } {
  const key = `__magnetTestState_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  (globalThis as Record<string, unknown>)[key] = value;
  globalStateKeys.push(key);
  return { key, value };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

interface PluginFixtureOptions {
  name?: string;
  code?: string;
  capabilities?: string[];
  contribute?: Record<string, unknown>;
}

function createPlugin(
  root: string,
  directoryName: string,
  options: PluginFixtureOptions = {},
): string {
  const directory = path.join(root, directoryName);
  fs.mkdirSync(path.join(directory, 'main', 'dist'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({
      name: options.name ?? `@example/${directoryName}`,
      version: '1.0.0',
      type: 'module',
      main: './main/dist/index.js',
      'ce-editor': {
        schemaVersion: 1,
        ...(options.capabilities ? { capabilities: options.capabilities } : {}),
        ...(options.contribute ? { contribute: options.contribute } : {}),
      },
    }),
  );
  fs.writeFileSync(
    path.join(directory, 'main', 'dist', 'index.js'),
    options.code ?? 'editor.plugin.define({ methods: {} });',
  );
  return directory;
}

function sessionHost(module: PluginModule, sessionId = 'session-1'): PluginRuntimeHost {
  return {
    sessionId,
    application: { request: vi.fn(async () => 'application-result') },
    plugin: {
      define: vi.fn(),
      getInfo: (name: string) => module.getInfo(name),
      listLoaded: () => module.listLoaded(),
      listRegistered: () => module.listRegistered(),
      callPlugin: (name: string, method: string, ...args: unknown[]) =>
        module.callPlugin(name, method, ...args),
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
      register: vi.fn(),
      unregister: vi.fn(),
      get: vi.fn(() => undefined),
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

function loadOptions(
  module: PluginModule,
  root: string,
  overrides: {
    sessionId?: string;
    credentials?: PluginCredentialVault;
    timeoutMs?: number;
  } = {},
) {
  return {
    scope: 'session' as const,
    host: sessionHost(module, overrides.sessionId),
    paths: { roots: roots(path.join(root, 'application-data')), legacyDataDirectories: [] },
    ...(overrides.credentials ? { credentials: overrides.credentials } : {}),
    ...(overrides.timeoutMs !== undefined ? { timeoutMs: overrides.timeoutMs } : {}),
  };
}

describe('ADR-0002 readiness visibility boundary', () => {
  it('hides loading plugins until self load and self attach finish, and blocks calls on unloading', async () => {
    const root = temporaryDirectory();
    const loadGate = createDeferred();
    const selfAttachGate = createDeferred();
    const unloadGate = createDeferred();
    const state = registerGlobalState({
      loadGate,
      selfAttachGate,
      unloadGate,
      loadEntered: createDeferred(),
      selfAttachEntered: createDeferred(),
      unloadEntered: createDeferred(),
      seenDuringLoad: [] as string[],
      seenDuringSelfAttach: [] as string[],
      observerCallResult: '',
    });

    const module = new PluginModule();
    const observerPath = createPlugin(root, 'observer', {
      contribute: { menu: [{ id: 'observer' }] },
      code: `
        editor.plugin.define({
          lifecycle: {
            attach(name) {
              if (name === '@example/target') {
                globalThis.${state.key}.observerCallResult = globalThis.__observerRuntime.plugin.callPlugin('@example/target', 'ping');
              }
            },
            load(runtime) {
              globalThis.__observerRuntime = runtime;
            },
          },
        });
      `,
    });
    globalStateKeys.push('__observerRuntime');

    const targetPath = createPlugin(root, 'target', {
      contribute: { menu: [{ id: 'target' }] },
      code: `
        editor.plugin.define({
          lifecycle: {
            async load(runtime) {
              globalThis.${state.key}.seenDuringLoad = runtime.plugin.listLoaded();
              globalThis.${state.key}.loadEntered.resolve();
              await globalThis.${state.key}.loadGate.promise;
            },
            async attach() {
              globalThis.${state.key}.seenDuringSelfAttach = globalThis.__observerRuntime.plugin.listLoaded();
              globalThis.${state.key}.selfAttachEntered.resolve();
              await globalThis.${state.key}.selfAttachGate.promise;
            },
            async unload() {
              globalThis.${state.key}.unloadEntered.resolve();
              await globalThis.${state.key}.unloadGate.promise;
            },
          },
          methods: {
            ping() { return 'ready-pong'; },
          },
        });
      `,
    });

    await module.register(observerPath);
    await module.register(targetPath);
    await module.load(observerPath, loadOptions(module, root));

    const loadPromise = module.load(targetPath, loadOptions(module, root));
    await state.value.loadEntered.promise;

    // During lifecycle.load: not visible in listLoaded(), not callable, not unregisterable.
    expect(module.listLoaded()).toEqual(['@example/observer']);
    expect(state.value.seenDuringLoad).toEqual(['@example/observer']);
    expect(() => module.callPlugin('@example/target', 'ping')).toThrow(/not loaded/);
    expect(() => module.unregister(targetPath)).toThrow(/must be unloaded/);

    loadGate.resolve();
    await state.value.selfAttachEntered.promise;

    // During self lifecycle.attach: still Loading, still hidden from listLoaded() and callPlugin().
    expect(module.listLoaded()).toEqual(['@example/observer']);
    expect(state.value.seenDuringSelfAttach).toEqual(['@example/observer']);
    expect(() => module.callPlugin('@example/target', 'ping')).toThrow(/not loaded/);
    expect(() => module.unregister(targetPath)).toThrow(/must be unloaded/);

    selfAttachGate.resolve();
    await loadPromise;

    // Ready before observer.attach ran, and fully callable afterward.
    expect(state.value.observerCallResult).toBe('ready-pong');
    expect(module.listLoaded()).toEqual(['@example/observer', '@example/target']);
    expect(module.callPlugin('@example/target', 'ping')).toBe('ready-pong');

    const unloadPromise = module.unload(targetPath);
    await state.value.unloadEntered.promise;

    // Immediately upon entering Unloading, callPlugin and unregister are blocked.
    expect(() => module.callPlugin('@example/target', 'ping')).toThrow(/not loaded/);
    expect(() => module.unregister(targetPath)).toThrow(/must be unloaded/);

    unloadGate.resolve();
    await unloadPromise;

    expect(module.listLoaded()).toEqual(['@example/observer']);
    module.unregister(targetPath);
    expect(module.listRegistered()).toEqual([path.resolve(observerPath)]);
  });
});

describe('ADR-0002 per-plugin FIFO queue and singleflight', () => {
  it('reuses the same in-flight promise for matching concurrent loads and serializes unload/reload', async () => {
    const root = temporaryDirectory();
    const firstGate = createDeferred();
    const state = registerGlobalState({
      imports: 0,
      loads: 0,
      unloads: 0,
      events: [] as string[],
      firstLoadEntered: createDeferred(),
      firstGate,
    });

    const pluginPath = createPlugin(root, 'singleflight', {
      code: `
        globalThis.${state.key}.imports += 1;
        editor.plugin.define({
          lifecycle: {
            async load() {
              globalThis.${state.key}.loads += 1;
              const current = globalThis.${state.key}.loads;
              globalThis.${state.key}.events.push('load-start:' + current);
              if (current === 1) {
                globalThis.${state.key}.firstLoadEntered.resolve();
                await globalThis.${state.key}.firstGate.promise;
              }
              globalThis.${state.key}.events.push('load-end:' + current);
            },
            unload() {
              globalThis.${state.key}.unloads += 1;
              globalThis.${state.key}.events.push('unload:' + globalThis.${state.key}.unloads);
            },
          },
        });
      `,
    });

    const module = new PluginModule();
    await module.register(pluginPath);

    const p1 = module.load(pluginPath, loadOptions(module, root, { sessionId: 's1' }));
    const p2 = module.load(pluginPath, loadOptions(module, root, { sessionId: 's1' }));
    expect(p2).toBe(p1);

    await state.value.firstLoadEntered.promise;

    // Queue an unload followed by two identical reloads; p3 and p4 merge at the tail, distinct from p1.
    const unloadPromise = module.unload(pluginPath);
    const p3 = module.load(pluginPath, loadOptions(module, root, { sessionId: 's1' }));
    const p4 = module.load(pluginPath, loadOptions(module, root, { sessionId: 's1' }));
    expect(p4).toBe(p3);
    expect(p3).not.toBe(p1);

    firstGate.resolve();
    await Promise.all([p1, p2, unloadPromise, p3, p4]);

    expect(state.value.imports).toBe(2);
    expect(state.value.loads).toBe(2);
    expect(state.value.unloads).toBe(1);
    expect(state.value.events).toEqual([
      'load-start:1',
      'load-end:1',
      'unload:1',
      'load-start:2',
      'load-end:2',
    ]);
  });

  it('does not singleflight across different sessionIds, scopes, or replacement paths, and isolates distinct plugin queues', async () => {
    const root = temporaryDirectory();
    const slowGate = createDeferred();
    const state = registerGlobalState({
      slowEntered: createDeferred(),
      slowGate,
      sessions: [] as string[],
      versions: [] as string[],
    });

    const slowPlugin = createPlugin(root, 'slow-plugin', {
      code: `
        editor.plugin.define({
          lifecycle: {
            async load(runtime) {
              const id = 'sessionId' in runtime ? runtime.sessionId : 'application';
              globalThis.${state.key}.sessions.push('load:' + id);
              if (id === 'session-a') {
                globalThis.${state.key}.slowEntered.resolve();
                await globalThis.${state.key}.slowGate.promise;
              }
            },
            unload() {
              globalThis.${state.key}.sessions.push('unload');
            },
          },
          methods: { current() { return 'ok'; } },
        });
      `,
    });

    const fastPlugin = createPlugin(root, 'fast-plugin', {
      code: `editor.plugin.define({ methods: { fast() { return 'done'; } } });`,
    });

    const v1Path = createPlugin(root, 'upgrade-v1', {
      name: '@example/upgradable',
      code: `
        editor.plugin.define({
          lifecycle: {
            load() { globalThis.${state.key}.versions.push('load:v1'); },
            unload() { globalThis.${state.key}.versions.push('unload:v1'); },
          },
          methods: { version() { return 'v1'; } },
        });
      `,
    });
    const v2Path = createPlugin(root, 'upgrade-v2', {
      name: '@example/upgradable',
      code: `
        editor.plugin.define({
          lifecycle: {
            load() { globalThis.${state.key}.versions.push('load:v2'); },
            unload() { globalThis.${state.key}.versions.push('unload:v2'); },
          },
          methods: { version() { return 'v2'; } },
        });
      `,
    });

    const module = new PluginModule();
    await module.register(slowPlugin);
    await module.register(fastPlugin);
    await module.register(v1Path);
    await module.register(v2Path);

    const loadSessionA = module.load(
      slowPlugin,
      loadOptions(module, root, { sessionId: 'session-a' }),
    );
    await state.value.slowEntered.promise;

    // Different pluginName is never blocked by slowPlugin's lifecycle.load!
    await module.load(fastPlugin, loadOptions(module, root));
    expect(module.callPlugin('@example/fast-plugin', 'fast')).toBe('done');

    // Different sessionId and scope on same path queue behind session-a instead of merging.
    const loadSessionB = module.load(
      slowPlugin,
      loadOptions(module, root, { sessionId: 'session-b' }),
    );
    expect(loadSessionB).not.toBe(loadSessionA);

    const loadApp = module.load(slowPlugin, {
      scope: 'application',
      host: applicationHost(module),
      paths: { roots: roots(path.join(root, 'application-data')), legacyDataDirectories: [] },
    });

    slowGate.resolve();
    await Promise.all([loadSessionA, loadSessionB, loadApp]);
    expect(state.value.sessions).toEqual([
      'load:session-a',
      'unload',
      'load:session-b',
      'unload',
      'load:application',
    ]);

    // Same pluginName across v1 and v2 paths serializes hot-replacement and blocks unregister while queued.
    const loadV1 = module.load(v1Path, loadOptions(module, root));
    const loadV2 = module.load(v2Path, loadOptions(module, root));
    expect(loadV2).not.toBe(loadV1);
    expect(() => module.unregister(v2Path)).toThrow(/must be unloaded/);

    await Promise.all([loadV1, loadV2]);
    expect(state.value.versions).toEqual(['load:v1', 'unload:v1', 'load:v2']);
    expect(module.callPlugin('@example/upgradable', 'version')).toBe('v2');
    // v1 is now Idle and can be unregistered while v2 remains Running.
    module.unregister(v1Path);
    expect(() => module.unregister(v2Path)).toThrow(/must be unloaded/);
  });
});

describe('ADR-0002 phased timeouts and definition bridge fencing', () => {
  it('validates timeout configuration and respects call-level override and disable rules', async () => {
    expect(DEFAULT_PLUGIN_LIFECYCLE_TIMEOUT_MS).toBe(15_000);
    expect(PLUGIN_LIFECYCLE_TIMEOUT).toBe('PLUGIN_LIFECYCLE_TIMEOUT');

    expect(() => new PluginModule({ defaultTimeoutMs: -1 })).toThrow(RangeError);
    expect(() => new PluginModule({ defaultTimeoutMs: Number.NaN })).toThrow(RangeError);
    expect(() => new PluginModule({ defaultTimeoutMs: Number.NEGATIVE_INFINITY })).toThrow(
      RangeError,
    );
    expect(() => new PluginModule({ defaultTimeoutMs: '100' as unknown as number })).toThrow(
      TypeError,
    );
    expect(() => new PluginModule({ onPeerError: 'invalid' as unknown as () => void })).toThrow(
      TypeError,
    );

    const root = temporaryDirectory();
    const delayed = createPlugin(root, 'delayed-override', {
      code: `
        editor.plugin.define({
          lifecycle: {
            async load() {
              await new Promise((resolve) => setTimeout(resolve, 35));
            },
          },
        });
      `,
    });

    // Short module default (10ms) overridden by 0 (disabled) and Infinity (disabled) at call site.
    const module = new PluginModule({ defaultTimeoutMs: 10 });
    await module.register(delayed);

    await expect(
      module.load(delayed, loadOptions(module, root, { timeoutMs: -5 })),
    ).rejects.toThrow(RangeError);
    await expect(
      module.load(delayed, loadOptions(module, root, { timeoutMs: Number.NaN })),
    ).rejects.toThrow(RangeError);
    await expect(
      module.load(delayed, loadOptions(module, root, { timeoutMs: '50' as unknown as number })),
    ).rejects.toThrow(TypeError);

    await module.load(delayed, loadOptions(module, root, { timeoutMs: 0 }));
    await expect(module.unload(delayed, { timeoutMs: -1 })).rejects.toThrow(RangeError);
    await expect(module.unload(delayed, { timeoutMs: '10' as unknown as number })).rejects.toThrow(
      TypeError,
    );
    await module.unload(delayed, { timeoutMs: Number.POSITIVE_INFINITY });

    await module.load(delayed, loadOptions(module, root, { timeoutMs: Number.POSITIVE_INFINITY }));
    expect(module.listLoaded()).toEqual(['@example/delayed-override']);
  });

  it('fences timed-out imports, restores globalThis.editor, and releases the definition lock immediately', async () => {
    const root = temporaryDirectory();
    const releaseLateImport = createDeferred();
    const state = registerGlobalState({
      releaseLateImport,
      lateDefineFinished: createDeferred(),
    });

    const originalEditor = { sentinel: 'host-editor' };
    Object.defineProperty(globalThis, 'editor', {
      value: originalEditor,
      configurable: true,
      writable: true,
    });
    globalStateKeys.push('editor');

    const hungImport = createPlugin(root, 'hung-import', {
      code: `
        const capturedBridge = globalThis.editor;
        await globalThis.${state.key}.releaseLateImport.promise;
        capturedBridge.plugin.define({
          methods: { hijacked() { return true; } },
        });
        globalThis.${state.key}.lateDefineFinished.resolve();
      `,
    });
    const healthyPlugin = createPlugin(root, 'healthy-after-timeout', {
      code: `editor.plugin.define({ methods: { ok() { return 'loaded'; } } });`,
    });

    const module = new PluginModule({ defaultTimeoutMs: 80 });
    await module.register(hungImport);
    await module.register(healthyPlugin);

    const timeoutError = await module
      .load(hungImport, loadOptions(module, root))
      .catch((error: unknown) => error);

    expect(timeoutError).toBeInstanceOf(PluginLifecycleTimeoutError);
    expect(timeoutError).toMatchObject({
      code: PLUGIN_LIFECYCLE_TIMEOUT,
      pluginName: '@example/hung-import',
      phase: 'import',
      timeoutMs: 80,
    });
    expect('peerPluginName' in (timeoutError as object)).toBe(false);
    expect((globalThis as { editor?: unknown }).editor).toBe(originalEditor);

    // Definition lock is already released even though hungImport's top-level await is still pending!
    await module.load(healthyPlugin, loadOptions(module, root, { timeoutMs: 500 }));
    expect(module.callPlugin('@example/healthy-after-timeout', 'ok')).toBe('loaded');

    // Now let the late import resume and invoke capturedBridge.plugin.define() — must be silently dropped.
    releaseLateImport.resolve();
    await state.value.lateDefineFinished.promise;
    expect(module.listLoaded()).toEqual(['@example/healthy-after-timeout']);
  });

  it('applies independent per-step timeouts across load, self-attach, credentials-drain, and unload', async () => {
    const root = temporaryDirectory();
    const state = registerGlobalState({
      unloadedOnLoadTimeout: false,
      unloadedOnSelfAttachTimeout: false,
      peerDetached: [] as string[],
    });

    const module = new PluginModule();

    // 1. Independent per-step budget (each step 60ms < 140ms budget, total 180ms > 140ms budget -> succeeds!)
    const peerOne = createPlugin(root, 'step-peer-1', {
      contribute: { menu: [{ id: '1' }] },
    });
    const peerTwo = createPlugin(root, 'step-peer-2', {
      contribute: { menu: [{ id: '2' }] },
      code: `
        editor.plugin.define({
          lifecycle: {
            detach(name) { globalThis.${state.key}.peerDetached.push(name); },
          },
        });
      `,
    });
    const multiStep = createPlugin(root, 'multi-step', {
      code: `
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        editor.plugin.define({
          lifecycle: {
            async load() { await wait(60); },
            async attach() { await wait(60); },
          },
        });
      `,
    });
    await module.register(peerOne);
    await module.register(peerTwo);
    await module.register(multiStep);
    await module.load(peerOne, loadOptions(module, root));
    await module.load(peerTwo, loadOptions(module, root));
    await module.load(multiStep, loadOptions(module, root, { timeoutMs: 140 }));
    expect(module.listLoaded()).toContain('@example/multi-step');

    // 2. Self load timeout triggers rollback unload
    const hungLoad = createPlugin(root, 'hung-load', {
      code: `
        editor.plugin.define({
          lifecycle: {
            async load() { await new Promise(() => {}); },
            unload() { globalThis.${state.key}.unloadedOnLoadTimeout = true; },
          },
        });
      `,
    });
    await module.register(hungLoad);
    const loadTimeoutErr = await module
      .load(hungLoad, loadOptions(module, root, { timeoutMs: 200 }))
      .catch((e: unknown) => e);
    expect(loadTimeoutErr).toBeInstanceOf(PluginLifecycleTimeoutError);
    expect(loadTimeoutErr).toMatchObject({
      code: PLUGIN_LIFECYCLE_TIMEOUT,
      pluginName: '@example/hung-load',
      phase: 'load',
      timeoutMs: 200,
    });
    expect(state.value.unloadedOnLoadTimeout).toBe(true);
    expect(module.listLoaded()).not.toContain('@example/hung-load');

    // 3. Self attach timeout cleans up partial observer registrations and triggers rollback
    const hungSelfAttach = createPlugin(root, 'hung-self-attach', {
      code: `
        editor.plugin.define({
          lifecycle: {
            async attach(peerName) {
              if (peerName === '@example/step-peer-2') {
                await new Promise(() => {});
              }
            },
            detach(peerName) {
              globalThis.${state.key}.peerDetached.push('unexpected:' + peerName);
            },
            unload() { globalThis.${state.key}.unloadedOnSelfAttachTimeout = true; },
          },
        });
      `,
    });
    await module.register(hungSelfAttach);
    const attachTimeoutErr = await module
      .load(hungSelfAttach, loadOptions(module, root, { timeoutMs: 200 }))
      .catch((e: unknown) => e);
    expect(attachTimeoutErr).toBeInstanceOf(PluginLifecycleTimeoutError);
    expect(attachTimeoutErr).toMatchObject({
      code: PLUGIN_LIFECYCLE_TIMEOUT,
      pluginName: '@example/hung-self-attach',
      phase: 'attach',
      peerPluginName: '@example/step-peer-2',
      timeoutMs: 200,
    });
    expect(state.value.unloadedOnSelfAttachTimeout).toBe(true);

    // Unloading peerOne must NOT invoke hungSelfAttach.detach because partial record was rolled back.
    await module.unload(peerOne);
    expect(state.value.peerDetached).toEqual([]);

    // 4. Credentials drain timeout + self unload timeout during unload still returns plugin to Idle
    const credentialRecord: CredentialProfile = {
      id: 'c1',
      label: 'Test',
      metadata: {},
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    };
    const hungGet = createDeferred<{ profile: CredentialProfile; secret: string }>();
    const credentials: PluginCredentialVault = {
      capability: vi.fn(async () => ({ mode: 'local' as const, status: 'available' as const })),
      available: vi.fn(async () => true),
      list: vi.fn(async () => [credentialRecord]),
      get: vi.fn(() => hungGet.promise),
      put: vi.fn(async () => credentialRecord),
      delete: vi.fn(async () => undefined),
    };
    const drainAndUnloadTimeoutPlugin = createPlugin(root, 'hung-unload', {
      capabilities: ['credentials'],
      code: `
        let vault;
        editor.plugin.define({
          lifecycle: {
            load(runtime) { vault = runtime.credentials; },
            async unload() { await new Promise(() => {}); },
          },
          methods: {
            startPendingGet() { void vault.get('c1').catch(() => {}); },
          },
        });
      `,
    });
    await module.register(drainAndUnloadTimeoutPlugin);
    await module.load(
      drainAndUnloadTimeoutPlugin,
      loadOptions(module, root, { credentials, timeoutMs: 500 }),
    );
    module.callPlugin('@example/hung-unload', 'startPendingGet');

    const unloadErr = await module
      .unload(drainAndUnloadTimeoutPlugin, { timeoutMs: 80 })
      .catch((e: unknown) => e);
    expect(unloadErr).toBeInstanceOf(AggregateError);
    const subErrors = (unloadErr as AggregateError).errors;
    expect(subErrors).toHaveLength(2);
    expect(subErrors[0]).toMatchObject({
      code: PLUGIN_LIFECYCLE_TIMEOUT,
      pluginName: '@example/hung-unload',
      phase: 'credentials-drain',
      timeoutMs: 80,
    });
    expect(subErrors[1]).toMatchObject({
      code: PLUGIN_LIFECYCLE_TIMEOUT,
      pluginName: '@example/hung-unload',
      phase: 'unload',
      timeoutMs: 80,
    });
    // Plugin still transitioned cleanly to Idle and can be unregistered!
    expect(module.listLoaded()).not.toContain('@example/hung-unload');
    module.unregister(drainAndUnloadTimeoutPlugin);
    hungGet.resolve({ profile: credentialRecord, secret: 'done' });
  });
});

describe('ADR-0002 peer hook fault isolation and symmetric detach', () => {
  it('isolates peer attach/detach throws and timeouts to onPeerError and detaches only attached peers', async () => {
    const root = temporaryDirectory();
    const peerEvents: PluginPeerHookErrorEvent[] = [];
    const state = registerGlobalState({
      detachedBy: [] as string[],
    });

    let throwFromCallback = true;
    const module = new PluginModule({
      defaultTimeoutMs: 25,
      onPeerError(event) {
        peerEvents.push(event);
        if (throwFromCallback) {
          throwFromCallback = false;
          throw new Error('host callback bug');
        }
      },
    });

    const brokenAttachPeer = createPlugin(root, 'broken-attach-peer', {
      code: `
        editor.plugin.define({
          lifecycle: {
            attach(name) {
              if (name === '@example/subject-plugin') throw new Error('observer attach exploded');
            },
            detach() { globalThis.${state.key}.detachedBy.push('broken-attach-peer'); },
          },
        });
      `,
    });

    const timeoutAttachPeer = createPlugin(root, 'timeout-attach-peer', {
      code: `
        editor.plugin.define({
          lifecycle: {
            async attach(name) {
              if (name === '@example/subject-plugin') await new Promise(() => {});
            },
            detach() { globalThis.${state.key}.detachedBy.push('timeout-attach-peer'); },
          },
        });
      `,
    });

    const detachOnlyPeer = createPlugin(root, 'detach-only-peer', {
      code: `
        editor.plugin.define({
          lifecycle: {
            detach() { globalThis.${state.key}.detachedBy.push('detach-only-peer'); },
          },
        });
      `,
    });

    const brokenDetachPeer = createPlugin(root, 'broken-detach-peer', {
      code: `
        editor.plugin.define({
          lifecycle: {
            attach() {},
            detach(name) {
              if (name === '@example/subject-plugin') {
                globalThis.${state.key}.detachedBy.push('broken-detach-peer');
                throw new Error('observer detach exploded');
              }
            },
          },
        });
      `,
    });

    const timeoutDetachPeer = createPlugin(root, 'timeout-detach-peer', {
      code: `
        editor.plugin.define({
          lifecycle: {
            attach() {},
            async detach(name) {
              if (name === '@example/subject-plugin') {
                globalThis.${state.key}.detachedBy.push('timeout-detach-peer');
                await new Promise(() => {});
              }
            },
          },
        });
      `,
    });

    const healthyObserver = createPlugin(root, 'healthy-observer', {
      code: `
        editor.plugin.define({
          lifecycle: {
            attach() {},
            detach(name) {
              if (name === '@example/subject-plugin') {
                globalThis.${state.key}.detachedBy.push('healthy-observer');
              }
            },
          },
        });
      `,
    });

    const subject = createPlugin(root, 'subject-plugin', {
      contribute: { menu: [{ id: 'subject' }] },
      code: `editor.plugin.define({ methods: { status() { return 'alive'; } } });`,
    });

    for (const p of [
      brokenAttachPeer,
      timeoutAttachPeer,
      detachOnlyPeer,
      brokenDetachPeer,
      timeoutDetachPeer,
      healthyObserver,
      subject,
    ]) {
      await module.register(p);
    }

    await module.load(brokenAttachPeer, loadOptions(module, root, { timeoutMs: 200 }));
    await module.load(timeoutAttachPeer, loadOptions(module, root, { timeoutMs: 200 }));
    await module.load(detachOnlyPeer, loadOptions(module, root, { timeoutMs: 200 }));
    await module.load(brokenDetachPeer, loadOptions(module, root, { timeoutMs: 200 }));
    await module.load(timeoutDetachPeer, loadOptions(module, root, { timeoutMs: 200 }));
    await module.load(healthyObserver, loadOptions(module, root, { timeoutMs: 200 }));

    // Loading subject must SUCCEED despite brokenAttachPeer throwing, onPeerError throwing, and timeoutAttachPeer timing out!
    await module.load(subject, loadOptions(module, root, { timeoutMs: 200 }));
    expect(module.callPlugin('@example/subject-plugin', 'status')).toBe('alive');
    expect(peerEvents).toHaveLength(2);
    expect(peerEvents[0]).toMatchObject({
      hook: 'attach',
      peerPlugin: '@example/broken-attach-peer',
      targetPlugin: '@example/subject-plugin',
      error: expect.objectContaining({ message: 'observer attach exploded' }),
    });
    expect(peerEvents[1]).toMatchObject({
      hook: 'attach',
      peerPlugin: '@example/timeout-attach-peer',
      targetPlugin: '@example/subject-plugin',
      error: expect.objectContaining({
        code: PLUGIN_LIFECYCLE_TIMEOUT,
        pluginName: '@example/timeout-attach-peer',
        phase: 'attach',
        peerPluginName: '@example/subject-plugin',
      }),
    });

    // Unloading subject must ONLY detach brokenDetachPeer, timeoutDetachPeer, and healthyObserver
    // (NOT brokenAttachPeer, timeoutAttachPeer, or detachOnlyPeer), and neither peer detach error nor timeout fails unload!
    await expect(module.unload(subject, { timeoutMs: 120 })).resolves.toBeUndefined();
    expect(state.value.detachedBy).toEqual([
      'broken-detach-peer',
      'timeout-detach-peer',
      'healthy-observer',
    ]);
    expect(peerEvents).toHaveLength(4);
    expect(peerEvents[2]).toMatchObject({
      hook: 'detach',
      peerPlugin: '@example/broken-detach-peer',
      targetPlugin: '@example/subject-plugin',
      error: expect.objectContaining({ message: 'observer detach exploded' }),
    });
    expect(peerEvents[3]).toMatchObject({
      hook: 'detach',
      peerPlugin: '@example/timeout-detach-peer',
      targetPlugin: '@example/subject-plugin',
      error: expect.objectContaining({
        code: PLUGIN_LIFECYCLE_TIMEOUT,
        pluginName: '@example/timeout-detach-peer',
        phase: 'detach',
        peerPluginName: '@example/subject-plugin',
      }),
    });
  });
});
