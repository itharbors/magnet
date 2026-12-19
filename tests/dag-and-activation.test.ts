import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  PLUGIN_ACTIVATION_CONTEXT_REQUIRED,
  PLUGIN_DEPENDENCY_ERROR,
  PLUGIN_UNDECLARED_CONTRIBUTION,
  PluginActivationError,
  PluginDependencyError,
  PluginModule,
  PluginUndeclaredContributionError,
  parsePluginPackageManifest,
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

function temporaryDirectory(prefix = 'magnet-dag-lazy-'): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function registerGlobalState<T>(value: T): { key: string; value: T } {
  const key = `__magnetDagLazy_${Date.now()}_${Math.random().toString(36).slice(2)}`;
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

function createBusSessionHost(module: PluginModule) {
  const requestHandlers = new Map<string, (...args: unknown[]) => unknown>();
  const broadcastHandlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const broadcastLog: string[] = [];

  const host: PluginRuntimeHost = {
    sessionId: 'dag-lazy-session',
    application: { request: vi.fn(async () => 'app-ok') },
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
      registerRequest: vi.fn((plugin, name, handler) => {
        requestHandlers.set(`${plugin}:${name}`, handler);
      }),
      registerBroadcast: vi.fn((_plugin, topic, handler) => {
        const list = broadcastHandlers.get(topic) ?? [];
        list.push(handler);
        broadcastHandlers.set(topic, list);
      }),
      unregisterRequest: vi.fn((plugin, name) => {
        requestHandlers.delete(`${plugin}:${name}`);
      }),
      unregisterBroadcast: vi.fn((_plugin, topic) => {
        broadcastHandlers.delete(topic);
      }),
      request: vi.fn(async (plugin, name, ...args) => {
        const handler = requestHandlers.get(`${plugin}:${name}`);
        if (!handler) throw new Error(`No route ${plugin}:${name}`);
        return await handler(...args);
      }),
      broadcast: vi.fn((topic, ...args) => {
        broadcastLog.push(`host-broadcast:${topic}`);
        for (const handler of broadcastHandlers.get(topic) ?? []) {
          handler(...args);
        }
      }),
    },
  };

  return { host, broadcastLog };
}

interface ModernPluginSpec {
  name?: string;
  version?: string;
  manifestKey?: 'magnet' | 'ce-editor';
  activationEvents?: string[];
  pluginDependencies?: Record<string, string>;
  contribute?: Record<string, unknown>;
  panelFiles?: string[];
  code?: string;
}

function createModernPlugin(root: string, dirName: string, spec: ModernPluginSpec = {}): string {
  const dir = path.join(root, dirName);
  fs.mkdirSync(path.join(dir, 'main', 'dist'), { recursive: true });
  for (const panelRel of spec.panelFiles ?? []) {
    const absPanel = path.join(dir, panelRel);
    fs.mkdirSync(path.dirname(absPanel), { recursive: true });
    fs.writeFileSync(absPanel, '<main>panel</main>');
  }
  const key = spec.manifestKey ?? 'magnet';
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: spec.name ?? `@example/${dirName}`,
      version: spec.version ?? '1.0.0',
      type: 'module',
      main: './main/dist/index.js',
      [key]: {
        schemaVersion: 1,
        ...(spec.activationEvents ? { activationEvents: spec.activationEvents } : {}),
        ...(spec.pluginDependencies ? { pluginDependencies: spec.pluginDependencies } : {}),
        ...(spec.contribute ? { contribute: spec.contribute } : {}),
      },
    }),
  );
  fs.writeFileSync(
    path.join(dir, 'main', 'dist', 'index.js'),
    spec.code ?? 'export default { methods: {} };',
  );
  return dir;
}

describe('ADR-0005 pluginDependencies DAG, topological cascade, and contributionPolicy', () => {
  it('validates pluginDependencies and activationEvents in manifest.ts', () => {
    expect(() =>
      parsePluginPackageManifest({
        name: '@example/self',
        version: '1.0.0',
        main: './dist/index.js',
        magnet: { pluginDependencies: { '@example/self': '^1.0.0' } },
      }),
    ).toThrow(/itself/);

    expect(() =>
      parsePluginPackageManifest({
        name: '@example/bad-range',
        version: '1.0.0',
        main: './dist/index.js',
        magnet: { pluginDependencies: { '@example/core': '   ' } },
      }),
    ).toThrow(/non-empty/);

    expect(() =>
      parsePluginPackageManifest({
        name: '@example/bad-range2',
        version: '1.0.0',
        main: './dist/index.js',
        magnet: { pluginDependencies: { '@example/core': 'not-a-semver-range' } },
      }),
    ).toThrow(/SemVer range/);

    expect(() =>
      parsePluginPackageManifest({
        name: '@example/bad-dep-name',
        version: '1.0.0',
        main: './dist/index.js',
        magnet: { pluginDependencies: { 'INVALID/UPPER': '^1.0.0' } },
      }),
    ).toThrow(/invalid/);

    expect(() =>
      parsePluginPackageManifest({
        name: '@example/bad-event',
        version: '1.0.0',
        main: './dist/index.js',
        magnet: { activationEvents: ['onEvent:has space'] },
      }),
    ).toThrow(/activation event/);

    expect(() =>
      parsePluginPackageManifest({
        name: '@example/bad-event2',
        version: '1.0.0',
        main: './dist/index.js',
        magnet: { activationEvents: ['onUnknown:foo'] },
      }),
    ).toThrow(/activation event/);

    const valid = parsePluginPackageManifest({
      name: '@example/valid',
      version: '1.0.0',
      main: './dist/index.js',
      magnet: {
        activationEvents: [
          'onStartup',
          'onEvent:ready',
          'onMessage:ping',
          'onBroadcast:b',
          'onPanel:p',
        ],
        pluginDependencies: { '@example/core': '>=1.0.0 <2.0.0' },
      },
    });
    expect(valid.pluginDependencies).toEqual({ '@example/core': '>=1.0.0 <2.0.0' });
    expect(Object.isFrozen(valid.pluginDependencies)).toBe(true);
    expect(Object.isFrozen(valid.activationEvents)).toBe(true);
  });

  it('cascades load/loadAll in bottom-up topological layers, guards active dependents, and unloads in reverse-topological order', async () => {
    const root = temporaryDirectory();
    const events: string[] = [];
    let midConcurrentArrivals = 0;
    let releaseMidBarrier!: () => void;
    const midBarrier = new Promise<void>((resolve) => {
      releaseMidBarrier = resolve;
    });
    const state = registerGlobalState({
      events,
      arriveMid() {
        midConcurrentArrivals += 1;
        if (midConcurrentArrivals === 2) {
          releaseMidBarrier();
        }
        return midBarrier;
      },
    });

    const core = createModernPlugin(root, 'core', {
      version: '1.2.0',
      code: `
        export default {
          lifecycle: {
            load() { globalThis.${state.key}.events.push('load:core'); },
            unload() { globalThis.${state.key}.events.push('unload:core'); },
          },
          methods: { ping() { return 'core-alive'; } },
        };
      `,
    });

    const serviceA = createModernPlugin(root, 'service-a', {
      pluginDependencies: { '@example/core': '^1.0.0' },
      code: `
        export default {
          lifecycle: {
            async load(rt) {
              // Core must already be Running!
              const c = rt.plugin.callPlugin('@example/core', 'ping');
              await globalThis.${state.key}.arriveMid();
              globalThis.${state.key}.events.push('load:service-a:' + c);
            },
            unload() {
              // Core must STILL be Running while service-a unloads!
              globalThis.${state.key}.events.push('unload:service-a:' + globalThis.__mod.callPlugin('@example/core', 'ping'));
            },
          },
          methods: { status() { return 'service-a-alive'; } },
        };
      `,
    });

    const serviceB = createModernPlugin(root, 'service-b', {
      pluginDependencies: { '@example/core': '^1.1.0' },
      code: `
        export default {
          lifecycle: {
            async load(rt) {
              const c = rt.plugin.callPlugin('@example/core', 'ping');
              await globalThis.${state.key}.arriveMid();
              globalThis.${state.key}.events.push('load:service-b:' + c);
            },
            unload() {
              globalThis.${state.key}.events.push('unload:service-b:' + globalThis.__mod.callPlugin('@example/core', 'ping'));
            },
          },
        };
      `,
    });

    const uiTop = createModernPlugin(root, 'ui-top', {
      pluginDependencies: {
        '@example/service-a': '^1.0.0',
        '@example/service-b': '^1.0.0',
      },
      code: `
        export default {
          lifecycle: {
            load(rt) {
              globalThis.${state.key}.events.push('load:ui-top:' + rt.plugin.callPlugin('@example/service-a', 'status'));
            },
            unload() {
              globalThis.${state.key}.events.push('unload:ui-top:' + globalThis.__mod.callPlugin('@example/service-a', 'status'));
            },
          },
        };
      `,
    });

    const module = new PluginModule();
    (globalThis as Record<string, unknown>).__mod = module;
    globalStateKeys.push('__mod');

    for (const p of [uiTop, serviceB, serviceA, core]) {
      await module.register(p);
    }

    const { host } = createBusSessionHost(module);
    const opts = {
      scope: 'session' as const,
      host,
      paths: { roots: roots(path.join(root, 'data')), legacyDataDirectories: [] },
    };

    // Single load(uiTop) cascades Core (L0) -> ServiceA & ServiceB concurrently (L1) -> UITop (L2)!
    await module.load(uiTop, opts);
    expect(events[0]).toBe('load:core');
    expect(events.slice(1, 3).sort()).toEqual([
      'load:service-a:core-alive',
      'load:service-b:core-alive',
    ]);
    expect(events[3]).toBe('load:ui-top:service-a-alive');

    // Unloading core without cascade: true rejects with DEPENDENTS_ACTIVE!
    const depErr = await module.unload(core).catch((e: unknown) => e);
    expect(depErr).toBeInstanceOf(PluginDependencyError);
    expect(depErr).toMatchObject({
      code: PLUGIN_DEPENDENCY_ERROR,
      pluginName: '@example/core',
      reason: 'DEPENDENTS_ACTIVE',
    });
    expect([...((depErr as PluginDependencyError).activeDependents ?? [])].sort()).toEqual([
      '@example/service-a',
      '@example/service-b',
    ]);

    // Incompatible hot-replacement of core to v2.0.0 is blocked because service-a & service-b require ^1.0.0!
    const coreV2 = createModernPlugin(root, 'core-v2', {
      name: '@example/core',
      version: '2.0.0',
    });
    await module.register(coreV2);
    await expect(module.load(coreV2, opts)).rejects.toMatchObject({
      code: PLUGIN_DEPENDENCY_ERROR,
      reason: 'VERSION_MISMATCH',
      dependencyName: '@example/core',
      actualVersion: '2.0.0',
    });
    module.unregister(coreV2);

    // Cascade unload from core unloads UITop (U0) -> ServiceA & ServiceB (U1) -> Core (U2)!
    events.length = 0;
    await module.unload(core, { cascade: true });
    expect(events[0]).toBe('unload:ui-top:service-a-alive');
    expect(events.slice(1, 3).sort()).toEqual([
      'unload:service-a:core-alive',
      'unload:service-b:core-alive',
    ]);
    expect(events[3]).toBe('unload:core');
    expect(module.listLoaded()).toEqual([]);

    // Reset barrier and verify loadAll(opts) + unloadAll()
    midConcurrentArrivals = 0;
    await module.loadAll(opts);
    expect(module.listLoaded().sort()).toEqual([
      '@example/core',
      '@example/service-a',
      '@example/service-b',
      '@example/ui-top',
    ]);
    await module.unloadAll();
    expect(module.listLoaded()).toEqual([]);
  });

  it('pre-flight rejects missing dependencies, version mismatches, ambiguous registrations, and cycles without side effects', async () => {
    const root = temporaryDirectory();
    const state = registerGlobalState({ executed: false });
    const module = new PluginModule();
    const { host } = createBusSessionHost(module);
    const opts = {
      scope: 'session' as const,
      host,
      paths: { roots: roots(path.join(root, 'data')), legacyDataDirectories: [] },
    };

    const missingDep = createModernPlugin(root, 'needs-missing', {
      pluginDependencies: { '@example/ghost': '^1.0.0' },
      code: `globalThis.${state.key}.executed = true; export default {};`,
    });
    await module.register(missingDep);
    await expect(module.load(missingDep, opts)).rejects.toMatchObject({
      code: PLUGIN_DEPENDENCY_ERROR,
      reason: 'MISSING_DEPENDENCY',
      dependencyName: '@example/ghost',
    });
    expect(state.value.executed).toBe(false);

    // Ambiguous registration (two paths with same package name matching range)
    const amb1 = createModernPlugin(root, 'amb-1', { name: '@example/amb', version: '1.1.0' });
    const amb2 = createModernPlugin(root, 'amb-2', { name: '@example/amb', version: '1.2.0' });
    const needsAmb = createModernPlugin(root, 'needs-amb', {
      pluginDependencies: { '@example/amb': '^1.0.0' },
    });
    await module.register(amb1);
    await module.register(amb2);
    await module.register(needsAmb);
    await expect(module.load(needsAmb, opts)).rejects.toMatchObject({
      code: PLUGIN_DEPENDENCY_ERROR,
      reason: 'AMBIGUOUS_DEPENDENCY_REGISTRATION',
      dependencyName: '@example/amb',
    });
    await expect(module.loadAll([amb1, amb2], opts)).rejects.toMatchObject({
      code: PLUGIN_DEPENDENCY_ERROR,
      reason: 'AMBIGUOUS_DEPENDENCY_REGISTRATION',
    });

    // Cycle detection A -> B -> C -> A
    const cycA = createModernPlugin(root, 'cyc-a', {
      pluginDependencies: { '@example/cyc-b': '^1.0.0' },
      code: `globalThis.${state.key}.executed = true; export default {};`,
    });
    const cycB = createModernPlugin(root, 'cyc-b', {
      pluginDependencies: { '@example/cyc-c': '^1.0.0' },
    });
    const cycC = createModernPlugin(root, 'cyc-c', {
      pluginDependencies: { '@example/cyc-a': '^1.0.0' },
    });
    await module.register(cycA);
    await module.register(cycB);
    await module.register(cycC);
    const cycleErr = await module.load(cycA, opts).catch((e: unknown) => e);
    expect(cycleErr).toMatchObject({
      code: PLUGIN_DEPENDENCY_ERROR,
      reason: 'DEPENDENCY_CYCLE',
      cycle: ['@example/cyc-a', '@example/cyc-b', '@example/cyc-c', '@example/cyc-a'],
    });
    expect(state.value.executed).toBe(false);
  });

  it('enforces strict contributionPolicy on modern magnet plugins while defaulting legacy plugins to permissive', async () => {
    const root = temporaryDirectory();
    const module = new PluginModule();
    const { host } = createBusSessionHost(module);
    const opts = {
      scope: 'session' as const,
      host,
      paths: { roots: roots(path.join(root, 'data')), legacyDataDirectories: [] },
    };

    const strictPlugin = createModernPlugin(root, 'strict-contrib', {
      panelFiles: ['panel.declared/dist/index.html'],
      contribute: {
        panel: { declared: { entry: './panel.declared/dist/index.html' } },
        message: {
          request: { allowedRoute: ['allowedMethod'] },
          broadcast: { allowedTopic: ['onAllowed'] },
        },
      },
      code: `
        let rt;
        export default {
          lifecycle: {
            load(runtime) {
              rt = runtime;
              rt.panel.register('@example/strict-contrib.declared', '/ok.js');
              rt.message.registerRequest('', 'allowedRoute', () => 'ok', 'server', ['allowedMethod']);
              rt.message.registerBroadcast('', 'allowedTopic', () => {}, 'server', ['onAllowed']);
            },
          },
          methods: {
            badReq() { rt.message.registerRequest('', 'undeclaredRoute', () => {}); },
            badReqMethod() { rt.message.registerRequest('', 'allowedRoute', () => {}, 'server', ['secretMethod']); },
            badBcast() { rt.message.registerBroadcast('', 'undeclaredTopic', () => {}); },
            badPanel() { rt.panel.register('@example/strict-contrib.undeclared', '/bad.js'); },
          },
        };
      `,
    });

    const legacyPermissive = createModernPlugin(root, 'legacy-contrib', {
      manifestKey: 'ce-editor',
      code: `
        editor.plugin.define({
          lifecycle: {
            load(rt) {
              rt.message.registerRequest('', 'dynamicUnlisted', () => 'legacy-ok');
              rt.panel.register('@example/legacy-contrib.dynamicPanel', '/p.js');
            },
          },
        });
      `,
    });

    await module.register(strictPlugin);
    await module.register(legacyPermissive);
    await module.load(strictPlugin, opts);
    await module.load(legacyPermissive, opts);

    for (const [method, expectedKind, expectedId] of [
      ['badReq', 'message.request', 'undeclaredRoute'],
      ['badReqMethod', 'message.request', 'allowedRoute'],
      ['badBcast', 'message.broadcast', 'undeclaredTopic'],
      ['badPanel', 'panel', '@example/strict-contrib.undeclared'],
    ] as const) {
      let caught: unknown;
      try {
        module.callPlugin('@example/strict-contrib', method);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PluginUndeclaredContributionError);
      expect(caught).toMatchObject({
        code: PLUGIN_UNDECLARED_CONTRIBUTION,
        pluginName: '@example/strict-contrib',
        registrantPluginName: '@example/strict-contrib',
        kind: expectedKind,
        identifier: expectedId,
      });
    }

    // Overriding contributionPolicy: 'permissive' allows dynamic registration on modern plugin
    await module.unload(strictPlugin);
    await module.load(strictPlugin, { ...opts, contributionPolicy: 'permissive' });
    expect(() => module.callPlugin('@example/strict-contrib', 'badReq')).not.toThrow();
  });
});

describe('ADR-0006 lazy activation, static index guard, transparent wakeup, and cycle deadlock detection', () => {
  it('supports activateStartup, activateByEvent, static guards on request/panel, sync/async broadcast wakeup, and callPluginAsync', async () => {
    const root = temporaryDirectory();
    const peerErrors: PluginPeerHookErrorEvent[] = [];
    const receivedBroadcasts: string[] = [];
    const state = registerGlobalState({ receivedBroadcasts });

    const module = new PluginModule({
      onPeerError(event) {
        peerErrors.push(event);
      },
    });
    const { host, broadcastLog } = createBusSessionHost(module);
    const context = {
      scope: 'session' as const,
      host,
      paths: { roots: roots(path.join(root, 'data')), legacyDataDirectories: [] },
    };

    const baseDep = createModernPlugin(root, 'startup-dep', {
      code: `export default { methods: { ready() { return true; } } };`,
    });
    const startupPlugin = createModernPlugin(root, 'startup-main', {
      activationEvents: ['onStartup'],
      pluginDependencies: { '@example/startup-dep': '^1.0.0' },
      code: `
        let rt;
        export default {
          lifecycle: { load(runtime) { rt = runtime; } },
          methods: {
            sendRequest(target, route, arg) { return rt.message.request(target, route, arg); },
            emitSyncCheck(topic, payload) {
              const res = rt.message.broadcast(topic, payload);
              return res instanceof Promise ? 'async' : 'sync';
            },
            emitAsync(topic, payload) { return rt.message.broadcast(topic, payload); },
            invokePeer(target, method, arg) { return rt.plugin.callPluginAsync(target, method, arg); },
          },
        };
      `,
    });

    const eventPlugin = createModernPlugin(root, 'event-worker', {
      activationEvents: ['onEvent:workspace.ready'],
    });

    const rpcService = createModernPlugin(root, 'lazy-rpc', {
      contribute: {
        message: { request: { echo: ['echo'] } },
      },
      code: `
        export default {
          lifecycle: {
            load(rt) {
              rt.message.registerRequest('', 'echo', (msg) => 'echoed:' + msg);
            },
          },
          methods: {
            upper(text) { return String(text).toUpperCase(); },
          },
        };
      `,
    });

    const panelPlugin = createModernPlugin(root, 'lazy-panel', {
      panelFiles: ['panel.inspector/dist/index.html'],
      contribute: {
        panel: { inspector: { entry: './panel.inspector/dist/index.html' } },
      },
    });

    const goodSubscriber = createModernPlugin(root, 'bcast-good', {
      contribute: {
        message: { broadcast: { 'build:finished': ['onBuild'] } },
      },
      code: `
        export default {
          lifecycle: {
            load(rt) {
              rt.message.registerBroadcast('', 'build:finished', (val) => {
                globalThis.${state.key}.receivedBroadcasts.push('good:' + val);
              });
            },
          },
        };
      `,
    });

    const brokenSubscriber = createModernPlugin(root, 'bcast-broken', {
      activationEvents: ['onBroadcast:build:finished'],
      code: `
        export default {
          lifecycle: {
            load() { throw new Error('broken subscriber failed to load'); },
          },
        };
      `,
    });

    for (const p of [
      baseDep,
      startupPlugin,
      eventPlugin,
      rpcService,
      panelPlugin,
      goodSubscriber,
      brokenSubscriber,
    ]) {
      await module.register(p);
    }

    // Without activationContext, waking an unloaded plugin throws PluginActivationError
    await expect(module.activateStartup()).rejects.toBeInstanceOf(PluginActivationError);
    await expect(module.callPluginAsync('@example/lazy-rpc', 'upper', 'hi')).rejects.toMatchObject({
      code: PLUGIN_ACTIVATION_CONTEXT_REQUIRED,
      pluginName: '@example/lazy-rpc',
    });

    module.setActivationContext(context);
    expect(module.getActivationContext()).toBe(context);

    // 1. activateStartup loads startupPlugin + its DAG dependency baseDep ONLY!
    const started = await module.activateStartup();
    expect(started).toEqual(['@example/startup-dep', '@example/startup-main']);
    expect(module.listLoaded()).toEqual(['@example/startup-dep', '@example/startup-main']);

    // 2. activateByEvent supports both bare name and 'onEvent:' prefix
    expect(await module.activateByEvent('nonexistent.event')).toEqual([]);
    expect(await module.activateByEvent('workspace.ready')).toEqual(['@example/event-worker']);
    expect(await module.activateByEvent('onEvent:workspace.ready')).toEqual([
      '@example/event-worker',
    ]);

    // 3. Static index guard under 'strict': undeclared route / panel returns false WITHOUT loading!
    expect(await module.activateForMessageRequest('@example/lazy-rpc', 'wrongRoute')).toBe(false);
    expect(await module.activateForPanel('@example/lazy-panel.wrongPanel')).toBe(false);
    expect(module.listLoaded()).not.toContain('@example/lazy-rpc');
    expect(module.listLoaded()).not.toContain('@example/lazy-panel');

    // 4. Transparent runtime.message.request wakeup loads lazy-rpc and dispatches handler!
    const echoRes = await (module.callPlugin(
      '@example/startup-main',
      'sendRequest',
      '@example/lazy-rpc',
      'echo',
      'hello',
    ) as Promise<unknown>);
    expect(echoRes).toBe('echoed:hello');
    expect(module.listLoaded()).toContain('@example/lazy-rpc');

    // 5. activateForPanel works by unnamespaced short name 'inspector' AND namespaced id
    expect(await module.activateForPanel('inspector')).toBe(true);
    expect(module.listLoaded()).toContain('@example/lazy-panel');

    // 6. Broadcast synchronous zero-microtask fast-path when no unloaded subscribers exist,
    // and async fault-isolated wakeup when unloaded subscribers exist!
    const syncMode = module.callPlugin(
      '@example/startup-main',
      'emitSyncCheck',
      'no:subscribers',
      1,
    );
    expect(syncMode).toBe('sync');
    expect(broadcastLog).toEqual(['host-broadcast:no:subscribers']);

    await (module.callPlugin(
      '@example/startup-main',
      'emitAsync',
      'build:finished',
      'ok-1',
    ) as Promise<unknown>);
    expect(receivedBroadcasts).toEqual(['good:ok-1']);
    expect(peerErrors).toHaveLength(1);
    expect(peerErrors[0]).toMatchObject({
      hook: 'activate',
      peerPlugin: '@example/bcast-broken',
      targetPlugin: 'build:finished',
    });

    // Unload lazy-rpc and wake it via callPluginAsync
    await module.unload(rpcService);
    const upper = await (module.callPlugin(
      '@example/startup-main',
      'invokePeer',
      '@example/lazy-rpc',
      'upper',
      'magnet',
    ) as Promise<unknown>);
    expect(upper).toBe('MAGNET');
  });

  it('detects implicit AsyncLocalStorage circular lazy activation deadlocks immediately with zero timeout wait', async () => {
    const root = temporaryDirectory();
    const module = new PluginModule({ defaultTimeoutMs: 10_000 });
    const { host } = createBusSessionHost(module);
    const context = {
      scope: 'session' as const,
      host,
      paths: { roots: roots(path.join(root, 'data')), legacyDataDirectories: [] },
    };
    module.setActivationContext(context);

    // Cycle: cyc1.load() -> callPluginAsync(cyc2) -> cyc2.load() -> callPluginAsync(cyc1)
    const cyc1 = createModernPlugin(root, 'lazy-cyc-1', {
      code: `
        export default {
          lifecycle: {
            async load(rt) {
              await rt.plugin.callPluginAsync('@example/lazy-cyc-2', 'step');
            },
          },
          methods: { step() { return 1; } },
        };
      `,
    });
    const cyc2 = createModernPlugin(root, 'lazy-cyc-2', {
      code: `
        export default {
          lifecycle: {
            async load(rt) {
              await rt.plugin.callPluginAsync('@example/lazy-cyc-1', 'step');
            },
          },
          methods: { step() { return 2; } },
        };
      `,
    });

    await module.register(cyc1);
    await module.register(cyc2);

    const start = Date.now();
    const err = await module.load(cyc1, context).catch((e: unknown) => e);
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(1_000);
    expect(err).toBeInstanceOf(PluginDependencyError);
    expect(err).toMatchObject({
      code: PLUGIN_DEPENDENCY_ERROR,
      reason: 'DEPENDENCY_CYCLE',
      cycle: ['@example/lazy-cyc-1', '@example/lazy-cyc-2', '@example/lazy-cyc-1'],
    });
  });
});
