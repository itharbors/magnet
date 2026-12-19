import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  PLUGIN_LIFECYCLE_TIMEOUT,
  PLUGIN_RUNTIME_REVOKED,
  PluginLifecycleTimeoutError,
  PluginModule,
  PluginRuntimeRevokedError,
  type ApplicationPluginRuntime,
  type ApplicationPluginRuntimeHost,
  type PluginPathRoots,
  type PluginPeerHookErrorEvent,
  type PluginRuntime,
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

function temporaryDirectory(prefix = 'magnet-disposables-'): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function registerGlobalState<T>(value: T): { key: string; value: T } {
  const key = `__magnetDispState_${Date.now()}_${Math.random().toString(36).slice(2)}`;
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

function createPlugin(
  root: string,
  directoryName: string,
  options: { name?: string; code?: string; contribute?: Record<string, unknown> } = {},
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

function createSessionHost(
  module: PluginModule,
  events: string[] = [],
  sessionId = 'disp-session',
): PluginRuntimeHost {
  return {
    sessionId,
    application: { request: vi.fn(async () => 'ok') },
    plugin: {
      define: vi.fn(),
      getInfo: (name) => module.getInfo(name),
      listLoaded: () => module.listLoaded(),
      listRegistered: () => module.listRegistered(),
      callPlugin: (name, method, ...args) => module.callPlugin(name, method, ...args),
    },
    panel: {
      register: vi.fn((name: string) => {
        events.push(`host:panel.register:${name}`);
      }),
      unregister: vi.fn((name: string) => {
        events.push(`host:panel.unregister:${name}`);
      }),
      getInfo: vi.fn(),
      getRegistration: vi.fn(),
      list: vi.fn(() => []),
    },
    menu: {
      attach: vi.fn((owner: string) => {
        events.push(`host:menu.attach:${owner}`);
      }),
      detach: vi.fn((owner: string) => {
        events.push(`host:menu.detach:${owner}`);
      }),
      setDefaults: vi.fn(() => {
        events.push('host:menu.setDefaults');
      }),
      clearDefaults: vi.fn(() => {
        events.push('host:menu.clearDefaults');
      }),
      reset: vi.fn(() => {
        events.push('host:menu.reset');
      }),
      getState: vi.fn(() => ({ tree: [] })),
    },
    message: {
      registerRequest: vi.fn((owner: string, name: string) => {
        events.push(`host:message.registerRequest:${owner}:${name}`);
      }),
      registerBroadcast: vi.fn((owner: string, topic: string) => {
        events.push(`host:message.registerBroadcast:${owner}:${topic}`);
      }),
      unregisterRequest: vi.fn((owner: string, name: string) => {
        events.push(`host:message.unregisterRequest:${owner}:${name}`);
      }),
      unregisterBroadcast: vi.fn((owner: string, topic: string) => {
        events.push(`host:message.unregisterBroadcast:${owner}:${topic}`);
      }),
      request: vi.fn(async () => undefined),
      broadcast: vi.fn(),
    },
  };
}

function createApplicationHost(
  module: PluginModule,
  events: string[] = [],
): ApplicationPluginRuntimeHost {
  return {
    plugin: {
      define: vi.fn(),
      getInfo: (name) => module.getInfo(name),
      listLoaded: () => module.listLoaded(),
      listRegistered: () => module.listRegistered(),
      callPlugin: (name, method, ...args) => module.callPlugin(name, method, ...args),
    },
    menu: {
      attach: vi.fn((owner: string) => {
        events.push(`app:menu.attach:${owner}`);
      }),
      detach: vi.fn((owner: string) => {
        events.push(`app:menu.detach:${owner}`);
      }),
      getState: vi.fn(() => ({ tree: [] })),
    },
    message: {
      registerRequest: vi.fn((owner: string, name: string) => {
        events.push(`app:message.registerRequest:${owner}:${name}`);
      }),
      registerBroadcast: vi.fn((owner: string, topic: string) => {
        events.push(`app:message.registerBroadcast:${owner}:${topic}`);
      }),
      unregisterRequest: vi.fn((owner: string, name: string) => {
        events.push(`app:message.unregisterRequest:${owner}:${name}`);
      }),
      unregisterBroadcast: vi.fn((owner: string, topic: string) => {
        events.push(`app:message.unregisterBroadcast:${owner}:${topic}`);
      }),
      request: vi.fn(async () => undefined),
      broadcast: vi.fn(),
    },
    service: {
      register: vi.fn((owner: string, name: string) => {
        events.push(`app:service.register:${owner}:${name}`);
      }),
      unregister: vi.fn((owner: string, name: string) => {
        events.push(`app:service.unregister:${owner}:${name}`);
      }),
      get: vi.fn(() => undefined),
    },
    host: {
      mode: 'web',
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

describe('ADR-0003 unified LIFO scoped disposables and active ledger removal', () => {
  it('disposes interleaved host registrations and onDispose callbacks in strict LIFO order without duplicating active unregistrations', async () => {
    const root = temporaryDirectory();
    const events: string[] = [];
    const state = registerGlobalState({ events });

    const module = new PluginModule();
    const host = createSessionHost(module, events);
    const appHost = createApplicationHost(module, events);

    const sessionPlugin = createPlugin(root, 'lifo-session', {
      code: `
        editor.plugin.define({
          lifecycle: {
            load(runtime) {
              // Non-function argument throws TypeError synchronously
              let typeErrorThrown = false;
              try {
                runtime.onDispose(123);
              } catch (err) {
                typeErrorThrown = err instanceof TypeError;
              }
              if (!typeErrorThrown) throw new Error('Expected TypeError on invalid onDispose');

              runtime.onDispose(() => {
                globalThis.${state.key}.events.push('dispose:db-close');
              });
              runtime.panel.register('@example/lifo-session.inspector', '/p1.js');
              const cancelSkipped = runtime.onDispose(() => {
                globalThis.${state.key}.events.push('dispose:cancelled-should-not-run');
              });
              cancelSkipped();
              cancelSkipped(); // Idempotent cancellation

              runtime.message.registerRequest('', 'alpha', () => 'a');
              runtime.message.registerRequest('', 'beta', () => 'b');
              runtime.message.registerBroadcast('', 'topic', () => {});
              runtime.menu.attach('', { menu: [] });
              // Overwrite alpha -> moves alpha to the top of LIFO stack and keeps single entry!
              runtime.message.registerRequest('', 'alpha', () => 'a-v2');
              runtime.onDispose(async () => {
                globalThis.${state.key}.events.push('dispose:top-timer');
              });

              // Actively unregister beta before unload -> must not be unregistered again on unload!
              runtime.message.unregisterRequest('', 'beta');
            },
            unload() {
              globalThis.${state.key}.events.push('hook:unload');
            },
          },
        });
      `,
    });

    const appPlugin = createPlugin(root, 'lifo-app', {
      code: `
        editor.plugin.define({
          lifecycle: {
            load(runtime) {
              runtime.onDispose(() => {
                globalThis.${state.key}.events.push('app:dispose:pool');
              });
              runtime.service.register('cache', { v: 1 });
              runtime.service.register('metrics', { v: 1 });
              runtime.message.registerRequest('', 'health', () => 'ok');
              // Overwrite cache -> moves cache above health in LIFO!
              runtime.service.register('cache', { v: 2 });
              // Actively unregister metrics -> removed from ledger
              runtime.service.unregister('metrics');
            },
          },
        });
      `,
    });

    await module.register(sessionPlugin);
    await module.register(appPlugin);

    await module.load(sessionPlugin, {
      scope: 'session',
      host,
      paths: { roots: roots(path.join(root, 'data')), legacyDataDirectories: [] },
    });
    events.length = 0;

    await module.unload(sessionPlugin);
    expect(events).toEqual([
      'hook:unload',
      'dispose:top-timer',
      'host:message.unregisterRequest:@example/lifo-session:alpha',
      'host:menu.detach:@example/lifo-session',
      'host:message.unregisterBroadcast:@example/lifo-session:topic',
      'host:panel.unregister:@example/lifo-session.inspector',
      'dispose:db-close',
    ]);

    await module.load(appPlugin, {
      scope: 'application',
      host: appHost,
      paths: { roots: roots(path.join(root, 'data')), legacyDataDirectories: [] },
    });
    events.length = 0;

    await module.unload(appPlugin);
    expect(events).toEqual([
      'app:service.unregister:@example/lifo-app:cache',
      'app:message.unregisterRequest:@example/lifo-app:health',
      'app:dispose:pool',
    ]);
  });

  it('clears menu ledger entries on menu.reset, enforces panel.unregister ownership, and rolls back resources on failed self-load', async () => {
    const root = temporaryDirectory();
    const events: string[] = [];
    const state = registerGlobalState({ events });

    const module = new PluginModule();
    const host = createSessionHost(module, events);

    const menuDelegate = createPlugin(root, 'menu-delegate', {
      name: '@itharbors/menu',
      code: `
        let rt;
        editor.plugin.define({
          lifecycle: {
            load(runtime) {
              rt = runtime;
              rt.menu.setDefaults([{ id: 'root' }]);
              rt.menu.attach('@itharbors/menu', {});
            },
          },
          methods: {
            resetAll() { rt.menu.reset(); },
          },
        });
      `,
    });

    const panelGuardPlugin = createPlugin(root, 'panel-guard', {
      code: `
        let rt;
        editor.plugin.define({
          lifecycle: {
            load(runtime) {
              rt = runtime;
              rt.panel.register('@example/panel-guard.own', '/own.js');
            },
          },
          methods: {
            unregisterOther() { rt.panel.unregister('@example/victim.secret'); },
            unregisterOwn() { rt.panel.unregister('@example/panel-guard.own'); },
          },
        });
      `,
    });

    const failingLoadPlugin = createPlugin(root, 'failing-load', {
      code: `
        editor.plugin.define({
          lifecycle: {
            load(runtime) {
              runtime.onDispose(() => {
                globalThis.${state.key}.events.push('rollback:onDispose');
              });
              runtime.panel.register('@example/failing-load.temp', '/temp.js');
              throw new Error('boom after partial setup');
            },
          },
        });
      `,
    });

    await module.register(menuDelegate, { kind: 'builtin' });
    await module.register(panelGuardPlugin);
    await module.register(failingLoadPlugin);

    const opts = {
      scope: 'session' as const,
      host,
      paths: { roots: roots(path.join(root, 'data')), legacyDataDirectories: [] },
    };

    await module.load(menuDelegate, opts);
    await module.load(panelGuardPlugin, opts);

    // Unauthorized panel.unregister must throw and leave ledger untouched
    expect(() => module.callPlugin('@example/panel-guard', 'unregisterOther')).toThrow(
      /cannot register as "@example\/victim"/,
    );
    module.callPlugin('@example/panel-guard', 'unregisterOwn');

    // menu.reset() clears menu:attach:* and menu:defaults:* so unloading menuDelegate doesn't call detach/clearDefaults!
    module.callPlugin('@itharbors/menu', 'resetAll');
    events.length = 0;

    await module.unload(menuDelegate);
    await module.unload(panelGuardPlugin);
    expect(events).toEqual([]);

    // Failed load rolls back registered panel and onDispose in LIFO order
    await expect(module.load(failingLoadPlugin, opts)).rejects.toThrow(/boom after partial setup/);
    expect(events).toEqual([
      'host:panel.register:@example/failing-load.temp',
      'host:panel.unregister:@example/failing-load.temp',
      'rollback:onDispose',
    ]);
  });
});

describe('ADR-0003 dual-binding delegated resource sweep and three-state fencing', () => {
  it('sweeps orphaned delegated resources on target unload, delegate unload, and mid-attach failure while isolating errors to onPeerError', async () => {
    const root = temporaryDirectory();
    const events: string[] = [];
    const peerErrors: PluginPeerHookErrorEvent[] = [];

    const module = new PluginModule({
      defaultTimeoutMs: 200,
      onPeerError(event) {
        peerErrors.push(event);
      },
    });
    const host = createSessionHost(module, events);
    const opts = {
      scope: 'session' as const,
      host,
      paths: { roots: roots(path.join(root, 'data')), legacyDataDirectories: [] },
    };

    // 1. @itharbors/menu attaches target's menu, but its detach hook throws BEFORE calling menu.detach!
    const flakyMenuDelegate = createPlugin(root, 'flaky-menu', {
      name: '@itharbors/menu',
      code: `
        let rt;
        editor.plugin.define({
          lifecycle: {
            load(runtime) { rt = runtime; },
            attach(pluginName, contribute) {
              if (contribute.menu) {
                rt.menu.attach(pluginName, contribute);
              }
            },
            detach() {
              throw new Error('menu delegate detach crashed before cleanup');
            },
          },
        });
      `,
    });

    // 2. @itharbors/panel registers a panel for target, then throws mid-attach for '@example/mid-fail'
    const midFailPanelDelegate = createPlugin(root, 'mid-fail-panel', {
      name: '@itharbors/panel',
      code: `
        let rt;
        editor.plugin.define({
          lifecycle: {
            load(runtime) { rt = runtime; },
            attach(pluginName) {
              if (pluginName === '@example/mid-fail') {
                rt.panel.register('@example/mid-fail.half', '/half.js');
                throw new Error('panel delegate crashed mid-attach');
              }
              if (pluginName === '@example/target-p') {
                rt.panel.register('@example/target-p.main', '/main.js');
              }
            },
            // Intentionally omits detach() -> Stage E or delegate M unload must still clean up!
          },
        });
      `,
    });

    const midFailSubject = createPlugin(root, 'mid-fail', {
      contribute: { menu: [{ id: 'm1' }] },
    });

    const targetP = createPlugin(root, 'target-p', {
      contribute: { menu: [{ id: 'p1' }] },
    });

    for (const p of [flakyMenuDelegate, midFailPanelDelegate, midFailSubject, targetP]) {
      await module.register(p);
    }

    await module.load(flakyMenuDelegate, opts);
    await module.load(midFailPanelDelegate, opts);

    // Loading midFailSubject: @itharbors/menu succeeds (must stay!), @itharbors/panel fails mid-attach (its half-panel must be swept immediately!)
    events.length = 0;
    await module.load(midFailSubject, opts);
    expect(events).toEqual([
      'host:menu.attach:@example/mid-fail',
      'host:panel.register:@example/mid-fail.half',
      'host:panel.unregister:@example/mid-fail.half',
    ]);
    expect(peerErrors).toHaveLength(1);
    expect(peerErrors[0]).toMatchObject({
      hook: 'attach',
      peerPlugin: '@itharbors/panel',
      targetPlugin: '@example/mid-fail',
    });

    // Loading targetP: both @itharbors/menu and @itharbors/panel delegate resources for targetP.
    // Make host.panel.unregister throw once during Stage E sweep of targetP to verify hook: 'dispose' fault isolation!
    await module.load(targetP, opts);
    vi.mocked(host.panel.unregister).mockImplementationOnce((name: string) => {
      events.push(`host:panel.unregister-failed:${name}`);
      throw new Error('host panel unregister failed during delegated sweep');
    });

    events.length = 0;
    peerErrors.length = 0;
    await expect(module.unload(targetP)).resolves.toBeUndefined();

    // Stage E swept BOTH @example/target-p.main (LIFO first, seq higher) and menu:attach:@example/target-p!
    expect(events).toEqual([
      'host:panel.unregister-failed:@example/target-p.main',
      'host:menu.detach:@example/target-p',
    ]);
    expect(peerErrors).toHaveLength(2);
    expect(peerErrors[0]).toMatchObject({
      hook: 'detach',
      peerPlugin: '@itharbors/menu',
      targetPlugin: '@example/target-p',
    });
    expect(peerErrors[1]).toMatchObject({
      hook: 'dispose',
      peerPlugin: '@itharbors/panel',
      targetPlugin: '@example/target-p',
      error: expect.objectContaining({
        message: 'host panel unregister failed during delegated sweep',
      }),
    });

    // Unloading delegate M (@itharbors/menu) itself cleans up its remaining registrant === M entries (for @example/mid-fail)!
    events.length = 0;
    await module.unload(flakyMenuDelegate);
    expect(events).toEqual(['host:menu.detach:@example/mid-fail']);
  });

  it('enforces unloading and revoked three-state runtime fencing and dispose-phase timeouts', async () => {
    expect(PLUGIN_RUNTIME_REVOKED).toBe('PLUGIN_RUNTIME_REVOKED');
    const directErr = new PluginRuntimeRevokedError('@example/direct', 'menu.attach');
    expect(directErr).toMatchObject({
      code: PLUGIN_RUNTIME_REVOKED,
      pluginName: '@example/direct',
      operation: 'menu.attach',
    });

    const root = temporaryDirectory();
    const events: string[] = [];
    const state = registerGlobalState({
      capturedSessionRuntime: undefined as PluginRuntime | undefined,
      capturedAppRuntime: undefined as ApplicationPluginRuntime | undefined,
      unloadingChecksPassed: false,
      afterTimeoutDisposed: false,
    });

    const module = new PluginModule();
    const host = createSessionHost(module, events);
    const appHost = createApplicationHost(module, events);

    const fencedSession = createPlugin(root, 'fenced-session', {
      name: '@itharbors/menu',
      code: `
        let rt;
        let cancelPendingDispose;
        editor.plugin.define({
          lifecycle: {
            load(runtime) {
              rt = runtime;
              globalThis.${state.key}.capturedSessionRuntime = runtime;
              rt.message.registerRequest('', 'r1', () => {});
              rt.message.registerBroadcast('', 'b1', () => {});
              rt.panel.register('@itharbors/menu.p1', '/p1.js');
              rt.menu.attach('', {});
              rt.menu.setDefaults([]);
              cancelPendingDispose = rt.onDispose(() => {});
            },
            unload() {
              // In 'unloading' state: all add-registrations, menu.reset, and onDispose throw PluginRuntimeRevokedError!
              const blockedOps = [
                ['onDispose', () => rt.onDispose(() => {})],
                ['message.registerRequest', () => rt.message.registerRequest('', 'r2', () => {})],
                ['message.registerBroadcast', () => rt.message.registerBroadcast('', 'b2', () => {})],
                ['panel.register', () => rt.panel.register('@itharbors/menu.p2', '/p2.js')],
                ['menu.attach', () => rt.menu.attach('', {})],
                ['menu.setDefaults', () => rt.menu.setDefaults([])],
                ['menu.reset', () => rt.menu.reset()],
              ];
              for (const [expectedOp, action] of blockedOps) {
                let caught;
                try {
                  action();
                } catch (err) {
                  caught = err;
                }
                if (!caught || caught.code !== 'PLUGIN_RUNTIME_REVOKED' || caught.operation !== expectedOp) {
                  throw new Error('Expected PLUGIN_RUNTIME_REVOKED for ' + expectedOp);
                }
              }

              // Active unregistrations and onDispose cancel handle ARE allowed during 'unloading'!
              cancelPendingDispose();
              rt.message.unregisterRequest('', 'r1');
              rt.message.unregisterBroadcast('', 'b1');
              rt.panel.unregister('@itharbors/menu.p1');
              rt.menu.detach('');
              rt.menu.clearDefaults();
              globalThis.${state.key}.unloadingChecksPassed = true;
            },
          },
        });
      `,
    });

    const fencedApp = createPlugin(root, 'fenced-app', {
      code: `
        editor.plugin.define({
          lifecycle: {
            load(runtime) {
              globalThis.${state.key}.capturedAppRuntime = runtime;
              runtime.service.register('svc', { ok: true });
            },
          },
        });
      `,
    });

    const hungDisposePlugin = createPlugin(root, 'hung-dispose', {
      code: `
        editor.plugin.define({
          lifecycle: {
            load(runtime) {
              // Registered first (runs second in LIFO, must still execute even after top item times out!)
              runtime.onDispose(() => {
                globalThis.${state.key}.afterTimeoutDisposed = true;
              });
              // Registered second (runs first in LIFO and hangs)
              runtime.onDispose(async () => {
                await new Promise(() => {});
              });
            },
          },
        });
      `,
    });

    await module.register(fencedSession, { kind: 'builtin' });
    await module.register(fencedApp);
    await module.register(hungDisposePlugin);

    const sessionOpts = {
      scope: 'session' as const,
      host,
      paths: { roots: roots(path.join(root, 'data')), legacyDataDirectories: [] },
    };
    const appOpts = {
      scope: 'application' as const,
      host: appHost,
      paths: { roots: roots(path.join(root, 'data')), legacyDataDirectories: [] },
    };

    await module.load(fencedSession, sessionOpts);
    await module.unload(fencedSession);
    expect(state.value.unloadingChecksPassed).toBe(true);

    // After unload ('revoked' state): ALL active unregistrations on old zombie runtime ALSO throw PluginRuntimeRevokedError!
    const zombieSession = state.value.capturedSessionRuntime!;
    for (const [expectedOp, fn] of [
      ['message.unregisterRequest', () => zombieSession.message.unregisterRequest('', 'r1')],
      ['message.unregisterBroadcast', () => zombieSession.message.unregisterBroadcast('', 'b1')],
      ['panel.unregister', () => zombieSession.panel.unregister('@itharbors/menu.p1')],
      ['menu.detach', () => zombieSession.menu.detach('')],
      ['menu.clearDefaults', () => zombieSession.menu.clearDefaults()],
      ['menu.reset', () => zombieSession.menu.reset()],
    ] as const) {
      expect(fn).toThrow(PluginRuntimeRevokedError);
      try {
        fn();
      } catch (err) {
        expect(err).toMatchObject({
          code: PLUGIN_RUNTIME_REVOKED,
          pluginName: '@itharbors/menu',
          operation: expectedOp,
        });
      }
    }

    await module.load(fencedApp, appOpts);
    await module.unload(fencedApp);
    const zombieApp = state.value.capturedAppRuntime!;
    expect(() => zombieApp.service.register('svc', {})).toThrow(PluginRuntimeRevokedError);
    expect(() => zombieApp.service.unregister('svc')).toThrow(PluginRuntimeRevokedError);
    expect(() => zombieApp.message.unregisterRequest('', 'x')).toThrow(PluginRuntimeRevokedError);
    expect(() => zombieApp.menu.detach('')).toThrow(PluginRuntimeRevokedError);

    // Verify 'dispose' phase timeout continues remaining LIFO disposables and surfaces PluginLifecycleTimeoutError
    await module.load(hungDisposePlugin, sessionOpts);
    const disposeTimeoutError = await module
      .unload(hungDisposePlugin, { timeoutMs: 80 })
      .catch((e: unknown) => e);
    expect(disposeTimeoutError).toBeInstanceOf(PluginLifecycleTimeoutError);
    expect(disposeTimeoutError).toMatchObject({
      code: PLUGIN_LIFECYCLE_TIMEOUT,
      pluginName: '@example/hung-dispose',
      phase: 'dispose',
      timeoutMs: 80,
    });
    expect('peerPluginName' in (disposeTimeoutError as object)).toBe(false);
    expect(state.value.afterTimeoutDisposed).toBe(true);
  });
});
