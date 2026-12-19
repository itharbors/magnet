import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  PLUGIN_HOST_CRASHED,
  PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY,
  PLUGIN_LIFECYCLE_TIMEOUT,
  PLUGIN_RUNTIME_REVOKED,
  PLUGIN_SYNC_CALL_UNSUPPORTED,
  PLUGIN_UNDECLARED_CONTRIBUTION,
  PluginExecutionError,
  PluginLifecycleTimeoutError,
  PluginModule,
  type ApplicationPluginRuntimeHost,
  type CredentialProfile,
  type PluginCrashEvent,
  type PluginCredentialVault,
  type PluginExecutionMode,
  type PluginPathRoots,
  type PluginRuntimeHost,
} from '../src/index.js';
import {
  startIsolatedBootstrap,
  type IsolatedToMainFrame,
  type MainToIsolatedFrame,
} from '../src/isolated-host.js';

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  Reflect.deleteProperty(process.env, 'MAGNET_TEST_HOST_SECRET');
  vi.restoreAllMocks();
});

function temporaryDirectory(prefix = 'magnet-isolated-'): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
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

function createIsolatedFixture(
  root: string,
  dirName: string,
  options: {
    name?: string;
    manifestKey?: 'magnet' | 'ce-editor';
    capabilities?: string[];
    contribute?: Record<string, unknown>;
    panelHtml?: boolean;
    code: string;
  },
): string {
  const dir = path.join(root, dirName);
  fs.mkdirSync(path.join(dir, 'main', 'dist'), { recursive: true });
  if (options.panelHtml) {
    fs.mkdirSync(path.join(dir, 'panel.main', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'panel.main', 'dist', 'index.html'), '<main>iso</main>');
  }
  const key = options.manifestKey ?? 'magnet';
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: options.name ?? `@example/${dirName}`,
      version: '1.0.0',
      type: 'module',
      main: './main/dist/index.js',
      [key]: {
        schemaVersion: 1,
        ...(options.capabilities ? { capabilities: options.capabilities } : {}),
        ...(options.contribute ? { contribute: options.contribute } : {}),
      },
    }),
  );
  fs.writeFileSync(path.join(dir, 'main', 'dist', 'index.js'), options.code);
  return dir;
}

function createHostBus(module: PluginModule) {
  const requestRoutes = new Map<string, (...args: unknown[]) => unknown>();
  const panels = new Set<string>();
  const menus = new Set<string>();

  const sessionHost: PluginRuntimeHost = {
    sessionId: 'iso-session-1',
    application: { request: vi.fn(async (_p, name, arg) => `app:${name}:${String(arg)}`) },
    plugin: {
      define: vi.fn(),
      getInfo: (name) => module.getInfo(name),
      listLoaded: () => module.listLoaded(),
      listRegistered: () => module.listRegistered(),
      callPlugin: (name, method, ...args) => module.callPlugin(name, method, ...args),
    },
    panel: {
      register: vi.fn((name: string) => {
        panels.add(name);
      }),
      unregister: vi.fn((name: string) => {
        panels.delete(name);
      }),
      getInfo: vi.fn((name: string) => ({ name, registered: panels.has(name) })),
      getRegistration: vi.fn((name: string) => ({ name })),
      list: vi.fn(() => [...panels]),
    },
    menu: {
      attach: vi.fn((owner: string) => {
        menus.add(owner);
      }),
      detach: vi.fn((owner: string) => {
        menus.delete(owner);
      }),
      setDefaults: vi.fn(),
      clearDefaults: vi.fn(),
      reset: vi.fn(() => {
        menus.clear();
      }),
      getState: vi.fn(() => ({ menus: [...menus] })),
    },
    message: {
      registerRequest: vi.fn((owner, name, handler) => {
        requestRoutes.set(`${owner}:${name}`, handler);
      }),
      registerBroadcast: vi.fn(),
      unregisterRequest: vi.fn((owner, name) => {
        requestRoutes.delete(`${owner}:${name}`);
      }),
      unregisterBroadcast: vi.fn(),
      request: vi.fn(async (owner, name, ...args) => {
        const fn = requestRoutes.get(`${owner}:${name}`);
        if (!fn) throw new Error(`Route ${owner}:${name} not found`);
        return await fn(...args);
      }),
      broadcast: vi.fn(),
    },
  };

  const appHost: ApplicationPluginRuntimeHost = {
    plugin: sessionHost.plugin,
    menu: {
      attach: sessionHost.menu.attach,
      detach: sessionHost.menu.detach,
      getState: sessionHost.menu.getState,
    },
    message: sessionHost.message,
    service: {
      register: vi.fn(),
      unregister: vi.fn(),
      get: vi.fn(() => undefined),
    },
    host: {
      mode: 'web',
      notifications: {
        create: vi.fn(async (input) => ({
          id: 'n1',
          title: input.title,
          body: input.body ?? '',
          level: input.level ?? 'info',
          source: null,
          durationMs: null,
          persistent: false,
          createdAt: '2026-12-19T00:00:00.000Z',
          read: false,
        })),
        list: vi.fn(async () => ({ notifications: [], unreadCount: 0 })),
        markRead: vi.fn(),
        markAllRead: vi.fn(async () => ({ unreadCount: 0 })),
        remove: vi.fn(async () => undefined),
      },
    },
  };

  return { sessionHost, appHost, requestRoutes, panels, menus };
}

describe('ADR-0007 isolated worker and process runners, permission sandbox, and crash convergence', () => {
  it.each(['worker', 'process'] as const)(
    'runs full lifecycle, RPC proxy, credentials, disposables, and capability guards in "%s" mode',
    async (mode: Exclude<PluginExecutionMode, 'in-process'>) => {
      process.env.MAGNET_TEST_HOST_SECRET = 'super-secret-do-not-leak';
      const root = temporaryDirectory(`magnet-${mode}-`);
      const module = new PluginModule({
        execution: { byKind: { external: mode, builtin: 'in-process' } },
      });
      const { sessionHost, appHost, requestRoutes, panels, menus } = createHostBus(module);
      const pathRoots = roots(path.join(root, 'app-data'));

      const credProfile: CredentialProfile = {
        id: 'cred-1',
        label: 'Token',
        metadata: {},
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
      };
      const credentials: PluginCredentialVault = {
        capability: vi.fn(async () => ({ mode: 'local' as const, status: 'available' as const })),
        available: vi.fn(async () => true),
        list: vi.fn(async () => [credProfile]),
        get: vi.fn(async () => ({ profile: credProfile, secret: 'vault-secret' })),
        put: vi.fn(async () => credProfile),
        delete: vi.fn(async () => undefined),
      };

      const inProcessHelper = createIsolatedFixture(root, 'inproc-helper', {
        code: `
          export default {
            methods: {
              double(n) { return n * 2; },
            },
          };
        `,
      });

      const isolatedSession = createIsolatedFixture(root, 'iso-session', {
        capabilities: ['credentials'],
        panelHtml: true,
        contribute: {
          panel: { main: { entry: './panel.main/dist/index.html' } },
          message: { request: { compute: ['compute'] } },
        },
        code: `
          import fs from 'node:fs';
          import path from 'node:path';

          let rt;
          export default {
            lifecycle: {
              load(runtime) {
                rt = runtime;
                rt.panel.register('@example/iso-session.main', '/main.js');
                rt.menu.attach('', { menu: [] });
                rt.message.registerRequest('', 'compute', async (x) => {
                  const doubled = await rt.plugin.callPluginAsync('@example/inproc-helper', 'double', x);
                  return doubled + 1;
                });
                rt.onDispose(() => {
                  fs.writeFileSync(path.join(rt.paths.data, 'disposed.txt'), 'cleaned');
                });
              },
            },
            methods: {
              async inspectEnvironment() {
                const secretFromVault = await rt.credentials.get('cred-1');
                const appResp = await rt.application.request('@example/app', 'check', 42);
                let syncCallCode = '';
                try {
                  rt.plugin.callPlugin('@example/inproc-helper', 'double', 2);
                } catch (err) {
                  syncCallCode = err.code;
                }
                fs.writeFileSync(path.join(rt.paths.data, 'hello.txt'), 'written-ok');
                return {
                  leakedSecret: process.env.MAGNET_TEST_HOST_SECRET ?? null,
                  whitelistedVar: process.env.ALLOWED_PUBLIC_FLAG ?? null,
                  tmpMatches: process.env.TMPDIR === rt.paths.temp,
                  loadedSnapshot: rt.plugin.listLoaded(),
                  selfVersion: rt.plugin.getInfo('@example/iso-session')?.version,
                  vaultSecret: secretFromVault.secret,
                  appResp,
                  syncCallCode,
                  dataDir: rt.paths.data,
                };
              },
            },
          };
        `,
      });

      const isolatedApp = createIsolatedFixture(root, 'iso-app', {
        manifestKey: 'ce-editor',
        code: `
          let rt;
          editor.plugin.define({
            lifecycle: { load(runtime) { rt = runtime; } },
            methods: {
              async checkAppCapabilities() {
                const note = await rt.host.notifications.create({ title: 'Hi' });
                let serviceCode = '';
                try {
                  rt.service.register('db', {});
                } catch (err) {
                  serviceCode = err.code;
                }
                return { mode: rt.host.mode, noteId: note.id, serviceCode };
              },
            },
          });
        `,
      });

      await module.register(inProcessHelper, { kind: 'builtin' });
      await module.register(isolatedSession, { kind: 'external' });
      await module.register(isolatedApp, { kind: 'external' });

      await module.load(inProcessHelper, {
        scope: 'session',
        host: sessionHost,
        paths: { roots: pathRoots, legacyDataDirectories: [] },
      });

      await module.load(isolatedSession, {
        scope: 'session',
        host: sessionHost,
        paths: { roots: pathRoots, legacyDataDirectories: [] },
        credentials,
        processSandbox: { env: { ALLOWED_PUBLIC_FLAG: 'yes' } },
      });

      // Synchronous callPlugin on isolated plugin from main process throws PLUGIN_SYNC_CALL_UNSUPPORTED
      expect(() => module.callPlugin('@example/iso-session', 'inspectEnvironment')).toThrow(
        PluginExecutionError,
      );
      try {
        module.callPlugin('@example/iso-session', 'inspectEnvironment');
      } catch (err) {
        expect(err).toMatchObject({
          code: PLUGIN_SYNC_CALL_UNSUPPORTED,
          pluginName: '@example/iso-session',
          executionMode: mode,
        });
      }

      const info = (await module.callPluginAsync(
        '@example/iso-session',
        'inspectEnvironment',
      )) as Record<string, unknown>;
      expect(info).toMatchObject({
        leakedSecret: null,
        whitelistedVar: 'yes',
        tmpMatches: true,
        selfVersion: '1.0.0',
        vaultSecret: 'vault-secret',
        appResp: 'app:check:42',
        syncCallCode: PLUGIN_SYNC_CALL_UNSUPPORTED,
      });
      expect(info.loadedSnapshot).toContain('@example/inproc-helper');
      expect(fs.readFileSync(path.join(info.dataDir as string, 'hello.txt'), 'utf8')).toBe(
        'written-ok',
      );

      // Forwarded message.request handler executes inside isolated worker/process and calls back to in-process helper!
      const routeResult = await sessionHost.message.request('@example/iso-session', 'compute', 20);
      expect(routeResult).toBe(41);
      expect(panels.has('@example/iso-session.main')).toBe(true);
      expect(menus.has('@example/iso-session')).toBe(true);

      // Application isolated plugin: notifications work via RPC, service.* throws PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY
      await module.load(isolatedApp, {
        scope: 'application',
        host: appHost,
        paths: { roots: pathRoots, legacyDataDirectories: [] },
      });
      const appCheck = await module.callPluginAsync('@example/iso-app', 'checkAppCapabilities');
      expect(appCheck).toEqual({
        mode: 'web',
        noteId: 'n1',
        serviceCode: PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY,
      });

      // Unload runs remote onDispose + cleans up main-process panels/menus/routes and destroys isolated carrier
      await module.unload(isolatedSession);
      expect(fs.readFileSync(path.join(info.dataDir as string, 'disposed.txt'), 'utf8')).toBe(
        'cleaned',
      );
      expect(panels.size).toBe(0);
      expect(menus.size).toBe(0);
      expect(requestRoutes.size).toBe(0);
      await module.unload(isolatedApp);
    },
  );

  it('enforces Node Permission Model filesystem and child_process sandbox in "process" mode', async () => {
    const root = temporaryDirectory('magnet-perm-sandbox-');
    const outsideSecretFile = path.join(root, 'host-outside-secret.txt');
    fs.writeFileSync(outsideSecretFile, 'host-db-password');

    const module = new PluginModule();
    const { sessionHost } = createHostBus(module);
    const pathRoots = roots(path.join(root, 'app-data'));

    const sandboxProbe = createIsolatedFixture(root, 'sandbox-probe', {
      code: `
        import fs from 'node:fs';
        import path from 'node:path';
        import { spawnSync } from 'node:child_process';
        import { Worker } from 'node:worker_threads';

        let rt;
        export default {
          lifecycle: { load(runtime) { rt = runtime; } },
          methods: {
            probe(outsideFile, pluginRootDir) {
              const report = {};
              try {
                fs.readFileSync(outsideFile, 'utf8');
                report.readOutside = 'ALLOWED_BUG';
              } catch (e) {
                report.readOutside = e.code;
              }
              try {
                fs.writeFileSync(path.join(pluginRootDir, 'tamper.js'), 'hacked');
                report.writePluginDir = 'ALLOWED_BUG';
              } catch (e) {
                report.writePluginDir = e.code;
              }
              try {
                const res = spawnSync(process.execPath, ['-v']);
                report.spawnChild = res.error ? res.error.code : 'ALLOWED_BUG';
              } catch (e) {
                report.spawnChild = e.code;
              }
              try {
                new Worker('1+1', { eval: true });
                report.spawnWorker = 'ALLOWED_BUG';
              } catch (e) {
                report.spawnWorker = e.code;
              }
              fs.writeFileSync(path.join(rt.paths.data, 'allowed.txt'), 'sandbox-ok');
              report.writeOwnData = fs.readFileSync(path.join(rt.paths.data, 'allowed.txt'), 'utf8');
              return report;
            },
          },
        };
      `,
    });

    await module.register(sandboxProbe);
    await module.load(sandboxProbe, {
      scope: 'session',
      host: sessionHost,
      paths: { roots: pathRoots, legacyDataDirectories: [] },
      executionMode: 'process',
    });

    const report = await module.callPluginAsync(
      '@example/sandbox-probe',
      'probe',
      outsideSecretFile,
      sandboxProbe,
    );
    expect(report).toEqual({
      readOutside: 'ERR_ACCESS_DENIED',
      writePluginDir: 'ERR_ACCESS_DENIED',
      spawnChild: 'ERR_ACCESS_DENIED',
      spawnWorker: 'ERR_ACCESS_DENIED',
      writeOwnData: 'sandbox-ok',
    });

    await module.unload(sandboxProbe);
  });

  it.each(['worker', 'process'] as const)(
    'physically hard-kills synchronous while(true){} infinite loops on timeout in "%s" mode without blocking the main event loop',
    async (mode) => {
      const root = temporaryDirectory(`magnet-loop-${mode}-`);
      const module = new PluginModule();
      const { sessionHost, panels } = createHostBus(module);
      const pathRoots = roots(path.join(root, 'app-data'));

      const infiniteLoopPlugin = createIsolatedFixture(root, 'infinite-loop', {
        panelHtml: true,
        contribute: {
          panel: { main: { entry: './panel.main/dist/index.html' } },
        },
        code: `
          export default {
            lifecycle: {
              async load(rt) {
                rt.panel.register('@example/infinite-loop.main', '/loop.js');
                // Synchronize over the same RPC channel so registration completes before locking CPU.
                await rt.panel.list();
                while (true) {}
              },
            },
          };
        `,
      });

      await module.register(infiniteLoopPlugin);
      const timeoutMs = 1_500;
      let ticks = 0;
      const heartbeat = setInterval(() => {
        ticks += 1;
      }, 25);
      const start = Date.now();
      let err: unknown;
      try {
        err = await module
          .load(infiniteLoopPlugin, {
            scope: 'session',
            host: sessionHost,
            paths: { roots: pathRoots, legacyDataDirectories: [] },
            executionMode: mode,
            timeoutMs,
          })
          .catch((e: unknown) => e);
      } finally {
        clearInterval(heartbeat);
      }
      const elapsed = Date.now() - start;

      expect(err).toBeInstanceOf(PluginLifecycleTimeoutError);
      expect(err).toMatchObject({
        code: PLUGIN_LIFECYCLE_TIMEOUT,
        pluginName: '@example/infinite-loop',
        phase: 'load',
        timeoutMs,
      });
      expect(elapsed).toBeLessThan(10_000);
      expect(ticks).toBeGreaterThanOrEqual(2);
      // Partial panel registration before the hang was automatically rolled back on main process!
      expect(sessionHost.panel.register).toHaveBeenCalledTimes(1);
      expect(panels.size).toBe(0);
      expect(module.listLoaded()).toEqual([]);
    },
    15_000,
  );

  it('converges unexpected runtime crashes, sweeps host ledger & peer detach, emits onPluginCrash, and lazily self-heals on next request', async () => {
    const root = temporaryDirectory('magnet-crash-');
    const crashEvents: PluginCrashEvent[] = [];
    const detachedPeers: string[] = [];
    let crashDoneResolve!: () => void;
    const crashHandled = new Promise<void>((resolve) => {
      crashDoneResolve = resolve;
    });

    const module = new PluginModule({
      onPluginCrash(event) {
        crashEvents.push(event);
        crashDoneResolve();
      },
    });
    const { sessionHost, panels, menus, requestRoutes } = createHostBus(module);
    const context = {
      scope: 'session' as const,
      host: sessionHost,
      paths: { roots: roots(path.join(root, 'app-data')), legacyDataDirectories: [] },
      executionMode: 'process' as const,
    };
    module.setActivationContext(context);

    const observer = createIsolatedFixture(root, 'crash-observer', {
      code: `
        export default {
          lifecycle: {
            attach() {},
            detach(name) { globalThis.__crashDetached.push(name); },
          },
        };
      `,
    });
    (globalThis as Record<string, unknown>).__crashDetached = detachedPeers;

    const crashable = createIsolatedFixture(root, 'crashable-worker', {
      panelHtml: true,
      contribute: {
        panel: { main: { entry: './panel.main/dist/index.html' } },
        message: { request: { ping: ['ping'] } },
      },
      code: `
        export default {
          lifecycle: {
            load(rt) {
              rt.panel.register('@example/crashable-worker.main', '/m.js');
              rt.menu.attach('', { menu: [] });
              rt.message.registerRequest('', 'ping', () => 'pong-after-heal');
            },
          },
          methods: {
            crashNow() {
              process.exit(42);
            },
            healthyPing() {
              return 'healed-ok';
            },
          },
        };
      `,
    });

    await module.register(observer, { kind: 'builtin' });
    await module.register(crashable, { kind: 'external' });
    await module.load(observer, { ...context, executionMode: 'in-process' });
    await module.load(crashable, context);

    expect(panels.has('@example/crashable-worker.main')).toBe(true);
    expect(menus.has('@example/crashable-worker')).toBe(true);
    expect(requestRoutes.has('@example/crashable-worker:ping')).toBe(true);

    // Trigger abrupt process crash while RPC is in-flight!
    const inFlightErr = await module
      .callPluginAsync('@example/crashable-worker', 'crashNow')
      .catch((e: unknown) => e);
    expect(inFlightErr).toBeInstanceOf(PluginExecutionError);
    expect(inFlightErr).toMatchObject({
      code: PLUGIN_HOST_CRASHED,
      pluginName: '@example/crashable-worker',
      executionMode: 'process',
    });

    await crashHandled;
    Reflect.deleteProperty(globalThis, '__crashDetached');

    // Ledger resources swept, observer detached, plugin returned to Idle, and crash event reported!
    expect(panels.size).toBe(0);
    expect(menus.size).toBe(0);
    expect(requestRoutes.size).toBe(0);
    expect(detachedPeers).toEqual(['@example/crashable-worker']);
    expect(module.listLoaded()).toEqual(['@example/crash-observer']);
    expect(crashEvents).toHaveLength(1);
    expect(crashEvents[0]).toMatchObject({
      pluginName: '@example/crashable-worker',
      pluginPath: path.resolve(crashable),
      executionMode: 'process',
      exitCode: 42,
    });

    // Subsequent callPluginAsync transparently re-activates a fresh healthy process!
    const healed = await module.callPluginAsync('@example/crashable-worker', 'healthyPing');
    expect(healed).toBe('healed-ok');
    expect(await sessionHost.message.request('@example/crashable-worker', 'ping')).toBe(
      'pong-after-heal',
    );

    await module.unloadAll();
  });

  it('exercises full RPC surface across session/application isolated runners and in-thread isolated-host protocol', async () => {
    const root = temporaryDirectory('magnet-full-rpc-');
    const module = new PluginModule();
    const { sessionHost, appHost } = createHostBus(module);
    const pathRoots = roots(path.join(root, 'app-data'));

    const credProfile: CredentialProfile = {
      id: 'c1',
      label: 'Key',
      metadata: {},
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    };
    const credentials: PluginCredentialVault = {
      capability: vi.fn(async () => ({ mode: 'local' as const, status: 'available' as const })),
      available: vi.fn(async () => true),
      list: vi.fn(async () => [credProfile]),
      get: vi.fn(async () => ({ profile: credProfile, secret: 's' })),
      put: vi.fn(async () => credProfile),
      delete: vi.fn(async () => undefined),
    };

    const fullSessionWorker = createIsolatedFixture(root, 'full-menu-worker', {
      name: '@itharbors/menu',
      capabilities: ['credentials'],
      panelHtml: true,
      contribute: {
        panel: { main: { entry: './panel.main/dist/index.html' } },
        message: {
          request: { req1: ['req1'] },
          broadcast: { bcast1: ['bcast1'] },
        },
      },
      code: `
        let rt;
        let cancelDisp;
        export default {
          lifecycle: {
            load(runtime) {
              rt = runtime;
              cancelDisp = rt.onDispose(() => {});
              cancelDisp();
              rt.panel.register('@itharbors/menu.main', '/p.js', { minWidth: 100 });
              rt.menu.setDefaults([{ id: 'd' }]);
              rt.menu.attach('@itharbors/menu', {});
              rt.message.registerRequest('', 'req1', (v) => 'r:' + v);
              rt.message.registerBroadcast('', 'bcast1', () => {});
            },
            attach() {},
            detach() {},
            unload() {
              rt.panel.unregister('@itharbors/menu.main');
              rt.menu.clearDefaults();
              rt.menu.detach('@itharbors/menu');
              rt.message.unregisterRequest('', 'req1');
              rt.message.unregisterBroadcast('', 'bcast1');
            },
          },
          methods: {
            async exerciseAll() {
              const cap = await rt.credentials.capability();
              const avail = await rt.credentials.available();
              const list = await rt.credentials.list();
              await rt.credentials.put({ label: 'k', metadata: {}, secret: 'x' });
              await rt.credentials.delete('c1');
              const pInfo = await rt.panel.getInfo('@itharbors/menu.main');
              const pReg = await rt.panel.getRegistration('@itharbors/menu.main');
              const pList = await rt.panel.list();
              const mState = await rt.menu.getState();
              rt.menu.reset();
              await rt.message.broadcast('bcast1', 1);
              const r = await rt.message.request('@itharbors/menu', 'req1', 'ok');
              return {
                cap: cap.status,
                avail,
                count: list.length,
                pListLen: pList.length,
                hasInfo: Boolean(pInfo && pReg && mState),
                regPaths: rt.plugin.listRegistered().length,
                r,
              };
            },
          },
        };
      `,
    });

    const fullAppWorker = createIsolatedFixture(root, 'full-app-worker', {
      contribute: {
        message: {
          request: { ping: ['ping'] },
          broadcast: { evt: ['evt'] },
        },
      },
      code: `
        let rt;
        export default {
          lifecycle: {
            load(runtime) {
              rt = runtime;
              rt.menu.attach('', {});
              rt.message.registerRequest('', 'ping', () => 'pong');
              rt.message.registerBroadcast('', 'evt', () => {});
            },
            unload() {
              rt.menu.detach('');
              rt.message.unregisterRequest('', 'ping');
              rt.message.unregisterBroadcast('', 'evt');
            },
          },
          methods: {
            async exerciseNotifications() {
              const created = await rt.host.notifications.create({ title: 'T' });
              const listed = await rt.host.notifications.list();
              await rt.host.notifications.markRead(created.id);
              await rt.host.notifications.markAllRead();
              await rt.host.notifications.remove(created.id);
              const menuState = await rt.menu.getState();
              await rt.message.broadcast('evt', 1);
              return { listed: listed.unreadCount, hasMenu: Boolean(menuState) };
            },
          },
        };
      `,
    });

    const peerTrigger = createIsolatedFixture(root, 'peer-trigger', {
      contribute: { menu: [{ id: 'p' }] },
      code: `export default { methods: {} };`,
    });

    await module.register(fullSessionWorker, { kind: 'builtin' });
    await module.register(fullAppWorker, { kind: 'external' });
    await module.register(peerTrigger, { kind: 'builtin' });

    await module.load(fullSessionWorker, {
      scope: 'session',
      host: sessionHost,
      paths: { roots: pathRoots, legacyDataDirectories: [] },
      credentials,
      executionMode: 'worker',
    });
    const res = await module.callPluginAsync('@itharbors/menu', 'exerciseAll');
    expect(res).toMatchObject({ cap: 'available', avail: true, count: 1, r: 'r:ok' });

    // Missing method error serialization across isolated boundary
    await expect(module.callPluginAsync('@itharbors/menu', 'noSuchMethod')).rejects.toThrow(
      /has no method "noSuchMethod"/,
    );

    // Trigger isolated attach & detach via loading/unloading peerTrigger
    await module.load(peerTrigger, {
      scope: 'session',
      host: sessionHost,
      paths: { roots: pathRoots, legacyDataDirectories: [] },
      executionMode: 'in-process',
    });
    await module.unload(peerTrigger);
    await module.unload(fullSessionWorker);

    await module.load(fullAppWorker, {
      scope: 'application',
      host: appHost,
      paths: { roots: pathRoots, legacyDataDirectories: [] },
      executionMode: 'worker',
    });
    const appRes = await module.callPluginAsync(
      '@example/full-app-worker',
      'exerciseNotifications',
    );
    expect(appRes).toEqual({ listed: 0, hasMenu: true });
    await module.unload(fullAppWorker);

    // Direct in-thread protocol exercise of startIsolatedBootstrap (ensures v8 coverage tracks isolated-host.ts!)
    const protocolPlugin = createIsolatedFixture(root, 'inthread-proto', {
      panelHtml: true,
      contribute: {
        panel: { main: { entry: './panel.main/dist/index.html' } },
        message: {
          request: { hello: ['hello'] },
          broadcast: { tick: ['tick'] },
        },
      },
      code: `
        let rt;
        export default {
          lifecycle: {
            load(runtime) {
              rt = runtime;
              const cancel = rt.onDispose(() => {});
              cancel();
              rt.onDispose(() => {});
              rt.panel.register('@example/inthread-proto.main', '/p.js');
              rt.menu.attach('', {});
              rt.message.registerRequest('', 'hello', (x) => 'hi:' + x, 'server', ['hello']);
              rt.message.registerBroadcast('', 'tick', () => {}, 'server', ['tick']);
            },
            attach() {},
            detach() {},
            unload() {
              rt.panel.unregister('@example/inthread-proto.main');
              rt.menu.detach('');
              rt.message.unregisterRequest('', 'hello');
              rt.message.unregisterBroadcast('', 'tick');
            },
          },
          methods: {
            async checkGuards() {
              const codes = [];
              try { rt.panel.register('@example/inthread-proto.undeclared', '/x.js'); } catch (e) { codes.push(e.code); }
              try { rt.message.registerRequest('', 'undeclared', () => {}); } catch (e) { codes.push(e.code); }
              try { rt.message.registerBroadcast('', 'undeclared', () => {}); } catch (e) { codes.push(e.code); }
              try { rt.plugin.callPlugin('@example/other', 'x'); } catch (e) { codes.push(e.code); }
              rt.plugin.getInfo('@example/inthread-proto');
              rt.plugin.listLoaded();
              rt.plugin.listRegistered();
              await rt.plugin.callPluginAsync('@example/other', 'fn');
              await rt.application.request('@example/app', 'ping');
              await rt.panel.getInfo('@example/inthread-proto.main');
              await rt.panel.getRegistration('@example/inthread-proto.main');
              await rt.panel.list();
              await rt.menu.getState();
              rt.menu.reset();
              await rt.message.request('@example/other', 'ping');
              await rt.message.broadcast('tick', 1);
              await rt.credentials.capability();
              await rt.credentials.available();
              await rt.credentials.list();
              await rt.credentials.get('c1');
              await rt.credentials.put({ label: 'l', metadata: {}, secret: 's' });
              await rt.credentials.delete('c1');
              return codes;
            },
            afterRevokeCheck() {
              try { rt.menu.attach('', {}); } catch (e) { return e.code; }
              return 'none';
            },
          },
        };
      `,
    });

    const appProtoPlugin = createIsolatedFixture(root, 'inthread-app-proto', {
      manifestKey: 'ce-editor',
      code: `
        let rt;
        editor.plugin.define({
          lifecycle: {
            load(runtime) {
              rt = runtime;
              rt.menu.attach('', {});
              rt.message.registerRequest('', 'srv', () => 'ok');
              rt.message.registerBroadcast('', 'ev', () => {});
            },
            unload() {
              rt.menu.detach('');
              rt.message.unregisterRequest('', 'srv');
              rt.message.unregisterBroadcast('', 'ev');
            },
          },
          methods: {
            async checkAppGuards() {
              const codes = [];
              try { rt.service.register('s', 1); } catch (e) { codes.push(e.code); }
              try { rt.service.unregister('s'); } catch (e) { codes.push(e.code); }
              try { rt.service.get('s'); } catch (e) { codes.push(e.code); }
              try { rt.message.registerRequest('', 'bad', () => {}, 'browser'); } catch (e) { codes.push('ROUTE_BLOCKED'); }
              await rt.menu.getState();
              await rt.host.notifications.create({ title: 'T' });
              await rt.host.notifications.list();
              await rt.host.notifications.markRead('n1');
              await rt.host.notifications.markAllRead();
              await rt.host.notifications.remove('n1');
              return codes;
            },
          },
        });
      `,
    });

    const runBootstrapSession = async (
      pluginDir: string,
      pluginName: string,
      format: 'esm' | 'legacy-bridge',
      scope: 'session' | 'application',
    ) => {
      const pendingHost = new Map<
        number,
        { resolve: (v: unknown) => void; reject: (e: unknown) => void }
      >();
      let registeredHandlerId = 1;
      let registeredDisposeId = 1;

      const onFrame = startIsolatedBootstrap((frame: IsolatedToMainFrame) => {
        if (frame.type === 'host-response') {
          const waiter = pendingHost.get(frame.id);
          pendingHost.delete(frame.id);
          if (frame.ok) waiter?.resolve(frame.result);
          else waiter?.reject(new Error(frame.error?.message ?? 'failed'));
        } else if (frame.type === 'guest-request') {
          const p = (frame.payload ?? {}) as Record<string, unknown>;
          if (typeof p.handlerId === 'number') registeredHandlerId = p.handlerId;
          if (typeof p.disposeId === 'number') registeredDisposeId = p.disposeId;
          onFrame({ type: 'guest-response', id: frame.id, ok: true, result: { ok: true } });
        }
      });

      let reqSeq = 0;
      const sendReq = (
        action: Extract<MainToIsolatedFrame, { type: 'host-request' }>['action'],
        payload?: unknown,
      ) => {
        reqSeq += 1;
        const id = reqSeq;
        return new Promise<unknown>((resolve, reject) => {
          pendingHost.set(id, { resolve, reject });
          onFrame({
            type: 'host-request',
            id,
            action,
            ...(payload !== undefined ? { payload } : {}),
          });
        });
      };

      const pkgJson = JSON.parse(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8')) as {
        magnet?: { contribute?: Record<string, unknown> };
      };

      await sendReq('init-and-import', {
        pluginName,
        entryPath: path.join(pluginDir, 'main', 'dist', 'index.js'),
        definitionFormat: format,
        scope,
        sessionId: 's1',
        hostMode: 'desktop',
        hasCredentials: true,
        paths: {
          data: pathRoots.data,
          cache: pathRoots.cache,
          temp: pathRoots.temp,
          legacyData: [],
        },
        executionMode: 'worker',
        delegateOwners: {
          message: '@itharbors/message',
          menu: '@itharbors/menu',
          panel: '@itharbors/panel',
        },
        snapshot: {
          loadedNames: [pluginName],
          registeredPaths: [pluginDir],
          infoByName: {
            [pluginName]: {
              name: pluginName,
              version: '1.0.0',
              path: pluginDir,
              kind: 'external',
              source: { scope: 'unmanaged' },
              entry: './main/dist/index.js',
              definitionFormat: format,
              contribute: pkgJson.magnet?.contribute ?? {},
            },
          },
          infoByPath: {},
          effectivePolicyByName: {
            [pluginName]: format === 'esm' ? 'strict' : 'permissive',
          },
        },
      });

      await sendReq('lifecycle-load');
      await sendReq('lifecycle-attach', { peerName: '@example/peer', contribute: {} });
      await sendReq('lifecycle-detach', { targetPluginName: '@example/peer' });

      if (scope === 'session') {
        const codes = await sendReq('call-method', { method: 'checkGuards', args: [] });
        expect(codes).toEqual([
          PLUGIN_UNDECLARED_CONTRIBUTION,
          PLUGIN_UNDECLARED_CONTRIBUTION,
          PLUGIN_UNDECLARED_CONTRIBUTION,
          PLUGIN_SYNC_CALL_UNSUPPORTED,
        ]);
        const msgRes = await sendReq('invoke-message-handler', {
          handlerId: registeredHandlerId - 1,
          args: ['world'],
        });
        expect(msgRes).toBe('hi:world');
      } else {
        const appCodes = await sendReq('call-method', { method: 'checkAppGuards', args: [] });
        expect(appCodes).toEqual([
          PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY,
          PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY,
          PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY,
          'ROUTE_BLOCKED',
        ]);
      }

      onFrame({
        type: 'sync-registry',
        snapshot: {
          loadedNames: [],
          registeredPaths: [],
          infoByName: {},
          infoByPath: {},
          effectivePolicyByName: {},
        },
      });
      await sendReq('lifecycle-unload');
      await sendReq('invoke-disposable', { disposeId: registeredDisposeId });
      onFrame({ type: 'sync-fence', fenceState: 'revoked' });

      if (scope === 'session') {
        const revokedCode = await sendReq('call-method', {
          method: 'afterRevokeCheck',
          args: [],
        });
        expect(revokedCode).toBe(PLUGIN_RUNTIME_REVOKED);
      }
    };

    await runBootstrapSession(protocolPlugin, '@example/inthread-proto', 'esm', 'session');
    await runBootstrapSession(
      appProtoPlugin,
      '@example/inthread-app-proto',
      'legacy-bridge',
      'application',
    );
  });
});
