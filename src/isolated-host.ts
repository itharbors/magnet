import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';

import type { PluginCredentialVault } from './credentials.js';
import type { PluginDefinitionFormat } from './manifest.js';
import type { PluginPaths } from './paths.js';
import type {
  ApplicationHostMode,
  ApplicationPluginRuntime,
  MessageLocation,
  NotificationInput,
  NotificationRecord,
  NotificationSnapshot,
  PluginMethod,
  PluginPanelConstraints,
  PluginRuntime,
} from './runtime.js';
import type {
  ContributeData,
  PluginContributionKind,
  PluginContributionPolicy,
  PluginDefinition,
  PluginDisposeHandler,
  PluginExecutionErrorCode,
  PluginExecutionMode,
  PluginInfo,
  PluginMethodsMap,
  PluginScope,
} from './types.js';

export interface SerializedIsolatedError {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly code?: string;
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface IsolatedRegistrySnapshot {
  readonly loadedNames: readonly string[];
  readonly registeredPaths: readonly string[];
  readonly infoByName: Readonly<Record<string, PluginInfo>>;
  readonly infoByPath: Readonly<Record<string, PluginInfo>>;
  readonly effectivePolicyByName: Readonly<Record<string, PluginContributionPolicy>>;
}

export interface ResolvedDelegateOwnersConfig {
  readonly message: string | null;
  readonly menu: string | null;
  readonly panel: string | null;
}

export interface IsolatedInitPayload {
  readonly pluginName: string;
  readonly entryPath: string;
  readonly definitionFormat: PluginDefinitionFormat;
  readonly scope: PluginScope;
  readonly sessionId?: string;
  readonly hostMode?: ApplicationHostMode;
  readonly hasCredentials: boolean;
  readonly paths: PluginPaths;
  readonly executionMode: Exclude<PluginExecutionMode, 'in-process'>;
  readonly delegateOwners: ResolvedDelegateOwnersConfig;
  readonly snapshot: IsolatedRegistrySnapshot;
}

export interface IsolatedImportResult {
  readonly hasLoad: boolean;
  readonly hasAttach: boolean;
  readonly hasUnload: boolean;
  readonly hasDetach: boolean;
  readonly methodNames: readonly string[];
}

export type MainToIsolatedFrame =
  | {
      readonly type: 'host-request';
      readonly id: number;
      readonly action:
        | 'init-and-import'
        | 'lifecycle-load'
        | 'lifecycle-attach'
        | 'lifecycle-unload'
        | 'lifecycle-detach'
        | 'call-method'
        | 'invoke-message-handler'
        | 'invoke-disposable';
      readonly payload?: unknown;
    }
  | {
      readonly type: 'guest-response';
      readonly id: number;
      readonly ok: boolean;
      readonly result?: unknown;
      readonly error?: SerializedIsolatedError;
    }
  | {
      readonly type: 'sync-registry';
      readonly snapshot: IsolatedRegistrySnapshot;
    }
  | {
      readonly type: 'sync-fence';
      readonly fenceState: 'active' | 'unloading' | 'revoked';
    };

export type IsolatedToMainFrame =
  | {
      readonly type: 'host-response';
      readonly id: number;
      readonly ok: boolean;
      readonly result?: unknown;
      readonly error?: SerializedIsolatedError;
    }
  | {
      readonly type: 'guest-request';
      readonly id: number;
      readonly action: string;
      readonly payload?: unknown;
    };

function serializeError(error: unknown): SerializedIsolatedError {
  if (error instanceof Error) {
    const record = error as Error & Record<string, unknown>;
    const extra: Record<string, unknown> = {};
    for (const key of [
      'pluginName',
      'registrantPluginName',
      'operation',
      'phase',
      'timeoutMs',
      'peerPluginName',
      'executionMode',
      'kind',
      'identifier',
      'reason',
      'dependencyName',
      'requiredRange',
      'actualVersion',
      'cycle',
      'activeDependents',
      'trigger',
      'resource',
      'permission',
    ]) {
      if (record[key] !== undefined) {
        extra[key] = record[key];
      }
    }
    return {
      name: error.name,
      message: error.message,
      ...(error.stack !== undefined ? { stack: error.stack } : {}),
      ...(typeof record.code === 'string' ? { code: record.code } : {}),
      ...(Object.keys(extra).length > 0 ? { extra } : {}),
    };
  }
  return {
    name: 'Error',
    message: String(error),
  };
}

function deserializeError(serialized: SerializedIsolatedError | undefined): Error {
  if (!serialized) {
    return new Error('Unknown isolated RPC failure');
  }
  const err = new Error(serialized.message);
  err.name = serialized.name;
  if (serialized.stack !== undefined) {
    err.stack = serialized.stack;
  }
  if (serialized.code !== undefined) {
    Object.assign(err, { code: serialized.code });
  }
  if (serialized.extra) {
    Object.assign(err, serialized.extra);
  }
  return err;
}

function createRevokedError(pluginName: string, operation: string): Error {
  const err = new Error(
    `Plugin "${pluginName}" cannot invoke "${operation}" after its runtime has entered a fenced state`,
  );
  err.name = 'PluginRuntimeRevokedError';
  return Object.assign(err, {
    code: 'PLUGIN_RUNTIME_REVOKED' as const,
    pluginName,
    operation,
  });
}

function createExecutionError(
  code: PluginExecutionErrorCode,
  pluginName: string,
  executionMode: PluginExecutionMode,
): Error {
  const message =
    code === 'PLUGIN_SYNC_CALL_UNSUPPORTED'
      ? `Synchronous callPlugin() is not supported for plugin "${pluginName}" running in "${executionMode}" mode; use callPluginAsync() instead`
      : code === 'PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY'
        ? `In-memory service registry is not supported for plugin "${pluginName}" running in "${executionMode}" mode`
        : `Isolated "${executionMode}" host for plugin "${pluginName}" exited unexpectedly`;
  const err = new Error(message);
  err.name = 'PluginExecutionError';
  return Object.assign(err, {
    code,
    pluginName,
    executionMode,
  });
}

function createUndeclaredContributionError(
  pluginName: string,
  registrantPluginName: string,
  kind: PluginContributionKind,
  identifier: string,
): Error {
  const err = new Error(
    `Plugin "${registrantPluginName}" attempted to register undeclared ${kind} "${identifier}" for "${pluginName}"`,
  );
  err.name = 'PluginUndeclaredContributionError';
  return Object.assign(err, {
    code: 'PLUGIN_UNDECLARED_CONTRIBUTION' as const,
    pluginName,
    registrantPluginName,
    kind,
    identifier,
  });
}

function resolveOwner(
  requestedOwner: string,
  runtimeOwner: string,
  delegateOwner: string | null,
): string {
  if (!requestedOwner || requestedOwner === runtimeOwner) {
    return runtimeOwner;
  }
  if (delegateOwner !== null && runtimeOwner === delegateOwner) {
    return requestedOwner;
  }
  throw new Error(`Plugin "${runtimeOwner}" cannot register as "${requestedOwner}"`);
}

function inferPanelOwner(panelName: string): string | undefined {
  const separatorIndex = panelName.lastIndexOf('.');
  return separatorIndex > 0 ? panelName.slice(0, separatorIndex) : undefined;
}

function assertApplicationMessageRoute(
  ownerName: string,
  location: MessageLocation | undefined,
  methods: string[] | undefined,
): void {
  if (
    (location && location !== 'server') ||
    methods?.some((method) => method.startsWith('panel.'))
  ) {
    throw new Error(`Application plugin "${ownerName}" can register only server message routes`);
  }
}

function isValidPluginDefinitionObject(
  candidate: unknown,
): candidate is PluginDefinition<PluginRuntime | ApplicationPluginRuntime, PluginMethodsMap> {
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return false;
  }
  for (const key of Object.keys(candidate)) {
    if (key !== 'lifecycle' && key !== 'methods' && key !== 'scope') {
      return false;
    }
  }
  const rec = candidate as {
    lifecycle?: unknown;
    methods?: unknown;
    scope?: unknown;
  };
  if (
    rec.lifecycle !== undefined &&
    (rec.lifecycle === null || typeof rec.lifecycle !== 'object' || Array.isArray(rec.lifecycle))
  ) {
    return false;
  }
  if (
    rec.methods !== undefined &&
    (rec.methods === null || typeof rec.methods !== 'object' || Array.isArray(rec.methods))
  ) {
    return false;
  }
  if (rec.scope !== undefined && rec.scope !== 'session' && rec.scope !== 'application') {
    return false;
  }
  return true;
}

export function startIsolatedBootstrap(sendFrame: (frame: IsolatedToMainFrame) => void) {
  let nextGuestRequestId = 0;
  const pendingGuestRequests = new Map<
    number,
    {
      readonly resolve: (value: unknown) => void;
      readonly reject: (reason: unknown) => void;
    }
  >();
  const pendingMutations = new Set<Promise<unknown>>();
  let firstMutationError: unknown;

  let fenceState: 'active' | 'unloading' | 'revoked' = 'active';
  let ownerName = '';
  let executionMode: Exclude<PluginExecutionMode, 'in-process'> = 'worker';
  let delegateOwners: ResolvedDelegateOwnersConfig = {
    message: '@itharbors/message',
    menu: '@itharbors/menu',
    panel: '@itharbors/panel',
  };
  let registrySnapshot: IsolatedRegistrySnapshot = {
    loadedNames: [],
    registeredPaths: [],
    infoByName: {},
    infoByPath: {},
    effectivePolicyByName: {},
  };

  let pluginDefinition:
    PluginDefinition<PluginRuntime | ApplicationPluginRuntime, PluginMethodsMap> | undefined;
  let pluginRuntime: PluginRuntime | ApplicationPluginRuntime | undefined;
  let importNonce = 0;
  let nextHandlerId = 0;
  const messageHandlers = new Map<number, PluginMethod>();
  let nextDisposeId = 0;
  const localDisposables = new Map<number, PluginDisposeHandler>();

  function sendGuestRpc<T = unknown>(action: string, payload?: unknown): Promise<T> {
    nextGuestRequestId += 1;
    const id = nextGuestRequestId;
    return new Promise<T>((resolve, reject) => {
      pendingGuestRequests.set(id, {
        resolve: (val) => resolve(val as T),
        reject,
      });
      sendFrame({
        type: 'guest-request',
        id,
        action,
        ...(payload !== undefined ? { payload } : {}),
      });
    });
  }

  function enqueueMutation(action: string, payload?: unknown): Promise<unknown> {
    const promise = sendGuestRpc(action, payload);
    pendingMutations.add(promise);
    void promise.then(
      () => {
        pendingMutations.delete(promise);
      },
      (err) => {
        pendingMutations.delete(promise);
        if (firstMutationError === undefined) {
          firstMutationError = err;
        }
      },
    );
    return promise;
  }

  async function drainPendingMutations(): Promise<void> {
    while (pendingMutations.size > 0) {
      await Promise.allSettled([...pendingMutations]);
    }
    if (firstMutationError !== undefined) {
      const err = firstMutationError;
      firstMutationError = undefined;
      throw err;
    }
  }

  function assertCanRegister(operation: string): void {
    if (fenceState !== 'active') {
      throw createRevokedError(ownerName, operation);
    }
  }

  function assertCanUnregister(operation: string): void {
    if (fenceState === 'revoked') {
      throw createRevokedError(ownerName, operation);
    }
  }

  function assertContributionAllowed(
    kind: PluginContributionKind,
    targetOwner: string,
    identifier: string,
    methods?: string[],
  ): void {
    const policy =
      registrySnapshot.effectivePolicyByName[targetOwner] ??
      (registrySnapshot.infoByName[targetOwner]?.definitionFormat === 'esm'
        ? 'strict'
        : 'permissive');
    if (policy !== 'strict') return;

    const targetContribute = registrySnapshot.infoByName[targetOwner]?.contribute;
    if (kind === 'message.request') {
      const reqMap = targetContribute?.message?.request;
      if (!reqMap || !Object.prototype.hasOwnProperty.call(reqMap, identifier)) {
        throw createUndeclaredContributionError(targetOwner, ownerName, kind, identifier);
      }
      const declared = reqMap[identifier];
      if (
        methods &&
        methods.length > 0 &&
        (!Array.isArray(declared) || methods.some((m) => !declared.includes(m)))
      ) {
        throw createUndeclaredContributionError(targetOwner, ownerName, kind, identifier);
      }
      return;
    }
    if (kind === 'message.broadcast') {
      const bcastMap = targetContribute?.message?.broadcast;
      if (!bcastMap || !Object.prototype.hasOwnProperty.call(bcastMap, identifier)) {
        throw createUndeclaredContributionError(targetOwner, ownerName, kind, identifier);
      }
      const declared = bcastMap[identifier];
      if (
        methods &&
        methods.length > 0 &&
        (!Array.isArray(declared) || methods.some((m) => !declared.includes(m)))
      ) {
        throw createUndeclaredContributionError(targetOwner, ownerName, kind, identifier);
      }
      return;
    }
    const panelMap = targetContribute?.panel;
    const prefix = `${targetOwner}.`;
    const shortName = identifier.startsWith(prefix) ? identifier.slice(prefix.length) : identifier;
    const hasPanel =
      Boolean(panelMap) &&
      (Object.prototype.hasOwnProperty.call(panelMap, shortName) ||
        Object.prototype.hasOwnProperty.call(panelMap, identifier));
    if (!hasPanel) {
      throw createUndeclaredContributionError(targetOwner, ownerName, kind, identifier);
    }
  }

  function buildIsolatedRuntime(
    init: IsolatedInitPayload,
  ): PluginRuntime | ApplicationPluginRuntime {
    const frozenPaths: PluginPaths = Object.freeze({
      data: init.paths.data,
      cache: init.paths.cache,
      temp: init.paths.temp,
      legacyData: Object.freeze([...init.paths.legacyData]),
    });

    const onDispose = (cleanup: PluginDisposeHandler): (() => void) => {
      assertCanRegister('onDispose');
      if (typeof cleanup !== 'function') {
        throw new TypeError('onDispose cleanup handler must be a function');
      }
      nextDisposeId += 1;
      const disposeId = nextDisposeId;
      localDisposables.set(disposeId, cleanup);
      void enqueueMutation('onDispose.register', { disposeId });
      let cancelled = false;
      return () => {
        if (cancelled) return;
        cancelled = true;
        localDisposables.delete(disposeId);
        void enqueueMutation('onDispose.cancel', { disposeId }).catch(() => undefined);
      };
    };

    const pluginFacade = {
      define: () => {
        throw new Error('editor.plugin.define() is only valid during legacy module evaluation');
      },
      getInfo: (name: string): PluginInfo | undefined =>
        registrySnapshot.infoByName[name] ?? registrySnapshot.infoByPath[path.resolve(name)],
      listLoaded: (): string[] => [...registrySnapshot.loadedNames],
      listRegistered: (): string[] => [...registrySnapshot.registeredPaths],
      callPlugin: (): never => {
        throw createExecutionError('PLUGIN_SYNC_CALL_UNSUPPORTED', ownerName, executionMode);
      },
      callPluginAsync: ((name: string, method: string, ...args: unknown[]) =>
        sendGuestRpc('plugin.callPluginAsync', {
          name,
          method,
          args,
        })) as PluginRuntime['plugin']['callPluginAsync'],
    } as PluginRuntime['plugin'];

    const messageFacade = {
      registerRequest: (
        pluginName: string,
        name: string,
        handler: PluginMethod,
        location?: MessageLocation,
        methods?: string[],
      ) => {
        assertCanRegister('message.registerRequest');
        if (init.scope === 'application') {
          assertApplicationMessageRoute(ownerName, location, methods);
        }
        const targetOwner = resolveOwner(pluginName, ownerName, delegateOwners.message);
        assertContributionAllowed('message.request', targetOwner, name, methods);
        nextHandlerId += 1;
        const handlerId = nextHandlerId;
        messageHandlers.set(handlerId, handler);
        void enqueueMutation('message.registerRequest', {
          pluginName,
          name,
          handlerId,
          ...(location !== undefined ? { location } : {}),
          ...(methods !== undefined ? { methods } : {}),
        });
      },
      registerBroadcast: (
        pluginName: string,
        topic: string,
        handler: PluginMethod,
        location?: MessageLocation,
        methods?: string[],
      ) => {
        assertCanRegister('message.registerBroadcast');
        if (init.scope === 'application') {
          assertApplicationMessageRoute(ownerName, location, methods);
        }
        const targetOwner = resolveOwner(pluginName, ownerName, delegateOwners.message);
        assertContributionAllowed('message.broadcast', targetOwner, topic, methods);
        nextHandlerId += 1;
        const handlerId = nextHandlerId;
        messageHandlers.set(handlerId, handler);
        void enqueueMutation('message.registerBroadcast', {
          pluginName,
          topic,
          handlerId,
          ...(location !== undefined ? { location } : {}),
          ...(methods !== undefined ? { methods } : {}),
        });
      },
      unregisterRequest: (pluginName: string, name: string) => {
        assertCanUnregister('message.unregisterRequest');
        resolveOwner(pluginName, ownerName, delegateOwners.message);
        void enqueueMutation('message.unregisterRequest', { pluginName, name });
      },
      unregisterBroadcast: (pluginName: string, topic: string) => {
        assertCanUnregister('message.unregisterBroadcast');
        resolveOwner(pluginName, ownerName, delegateOwners.message);
        void enqueueMutation('message.unregisterBroadcast', { pluginName, topic });
      },
      request: (pluginName: string, name: string, ...args: unknown[]) =>
        sendGuestRpc('message.request', { pluginName, name, args }),
      broadcast: (topic: string, ...args: unknown[]) =>
        enqueueMutation('message.broadcast', { topic, args }).then(() => undefined),
    };

    if (init.scope === 'application') {
      const appRuntime: ApplicationPluginRuntime = {
        paths: frozenPaths,
        onDispose,
        plugin: pluginFacade,
        menu: {
          attach: (pluginName: string, contribute: ContributeData) => {
            assertCanRegister('menu.attach');
            resolveOwner(pluginName, ownerName, delegateOwners.menu);
            void enqueueMutation('menu.attach', { pluginName, contribute });
          },
          detach: (pluginName: string) => {
            assertCanUnregister('menu.detach');
            resolveOwner(pluginName, ownerName, delegateOwners.menu);
            void enqueueMutation('menu.detach', { pluginName });
          },
          getState: () => sendGuestRpc('menu.getState'),
        },
        message: messageFacade,
        service: {
          register: () => {
            throw createExecutionError(
              'PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY',
              ownerName,
              executionMode,
            );
          },
          unregister: () => {
            throw createExecutionError(
              'PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY',
              ownerName,
              executionMode,
            );
          },
          get: () => {
            throw createExecutionError(
              'PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY',
              ownerName,
              executionMode,
            );
          },
        } as ApplicationPluginRuntime['service'],
        host: Object.freeze({
          mode: init.hostMode ?? 'desktop',
          notifications: {
            create: (input: NotificationInput) =>
              sendGuestRpc<NotificationRecord>('host.notifications.create', { input }),
            list: () => sendGuestRpc<NotificationSnapshot>('host.notifications.list'),
            markRead: (id: string) =>
              sendGuestRpc<NotificationRecord>('host.notifications.markRead', { id }),
            markAllRead: () =>
              sendGuestRpc<{ unreadCount: number }>('host.notifications.markAllRead'),
            remove: (id: string) =>
              sendGuestRpc<void>('host.notifications.remove', { id }).then(() => undefined),
          },
        }),
      };
      return Object.freeze(appRuntime);
    }

    const credentialsFacade: PluginCredentialVault | undefined = init.hasCredentials
      ? {
          capability: () => sendGuestRpc('credentials.capability'),
          available: () => sendGuestRpc('credentials.available'),
          list: () => sendGuestRpc('credentials.list'),
          get: (id: string) => sendGuestRpc('credentials.get', { id }),
          put: (input) => sendGuestRpc('credentials.put', { input }),
          delete: (id: string) =>
            sendGuestRpc<void>('credentials.delete', { id }).then(() => undefined),
        }
      : undefined;

    const sessionRuntime: PluginRuntime = {
      sessionId: init.sessionId ?? '',
      paths: frozenPaths,
      ...(credentialsFacade ? { credentials: credentialsFacade } : {}),
      onDispose,
      application: {
        request: (pluginName: string, name: string, ...args: unknown[]) =>
          sendGuestRpc('application.request', { pluginName, name, args }),
      },
      plugin: pluginFacade,
      panel: {
        register: (name: string, modulePath: string, constraints?: PluginPanelConstraints) => {
          assertCanRegister('panel.register');
          const targetOwner = resolveOwner(
            inferPanelOwner(name) ?? ownerName,
            ownerName,
            delegateOwners.panel,
          );
          assertContributionAllowed('panel', targetOwner, name);
          void enqueueMutation('panel.register', {
            name,
            modulePath,
            ...(constraints !== undefined ? { constraints } : {}),
          });
        },
        unregister: (name: string) => {
          assertCanUnregister('panel.unregister');
          resolveOwner(inferPanelOwner(name) ?? ownerName, ownerName, delegateOwners.panel);
          void enqueueMutation('panel.unregister', { name });
        },
        getInfo: (name: string) => sendGuestRpc('panel.getInfo', { name }),
        getRegistration: (name: string) => sendGuestRpc('panel.getRegistration', { name }),
        list: () => sendGuestRpc<unknown[]>('panel.list') as unknown as unknown[],
      },
      menu: {
        attach: (pluginName: string, contribute: ContributeData) => {
          assertCanRegister('menu.attach');
          resolveOwner(pluginName, ownerName, delegateOwners.menu);
          void enqueueMutation('menu.attach', { pluginName, contribute });
        },
        detach: (pluginName: string) => {
          assertCanUnregister('menu.detach');
          resolveOwner(pluginName, ownerName, delegateOwners.menu);
          void enqueueMutation('menu.detach', { pluginName });
        },
        setDefaults: (items: readonly unknown[]) => {
          assertCanRegister('menu.setDefaults');
          if (delegateOwners.menu === null || ownerName !== delegateOwners.menu) {
            throw new Error(`Plugin "${ownerName}" cannot set default menu`);
          }
          void enqueueMutation('menu.setDefaults', { items });
        },
        clearDefaults: () => {
          assertCanUnregister('menu.clearDefaults');
          if (delegateOwners.menu === null || ownerName !== delegateOwners.menu) {
            throw new Error(`Plugin "${ownerName}" cannot clear default menu`);
          }
          void enqueueMutation('menu.clearDefaults');
        },
        reset: () => {
          assertCanRegister('menu.reset');
          void enqueueMutation('menu.reset');
        },
        getState: () => sendGuestRpc('menu.getState'),
      },
      message: messageFacade,
    };

    return Object.freeze(sessionRuntime);
  }

  async function handleInitAndImport(init: IsolatedInitPayload): Promise<IsolatedImportResult> {
    ownerName = init.pluginName;
    executionMode = init.executionMode;
    delegateOwners = init.delegateOwners;
    registrySnapshot = init.snapshot;
    pluginRuntime = buildIsolatedRuntime(init);

    importNonce += 1;
    const importUrl = pathToFileURL(init.entryPath).href + `?t=${Date.now()}-${importNonce}`;

    let capturedDefinition:
      PluginDefinition<PluginRuntime | ApplicationPluginRuntime, PluginMethodsMap> | undefined;

    if (init.definitionFormat === 'esm') {
      const moduleNamespace = (await import(importUrl)) as { default?: unknown };
      if (!isValidPluginDefinitionObject(moduleNamespace?.default)) {
        throw new Error(
          `Plugin "${init.pluginName}" must export a plugin definition as its default ESM export`,
        );
      }
      capturedDefinition = moduleNamespace.default;
    } else {
      const globalScope = globalThis as typeof globalThis & {
        editor?: {
          readonly plugin: {
            readonly define: (
              def: PluginDefinition<PluginRuntime | ApplicationPluginRuntime, PluginMethodsMap>,
            ) => void;
          };
        };
      };
      const previousDescriptor = Object.getOwnPropertyDescriptor(globalScope, 'editor');
      if (previousDescriptor && !previousDescriptor.configurable) {
        throw new Error(
          'Cannot safely install plugin definition bridge: globalThis.editor is non-configurable',
        );
      }
      let active = true;
      let definedViaBridge = false;
      const define = Object.freeze(
        (nextDef: PluginDefinition<PluginRuntime | ApplicationPluginRuntime, PluginMethodsMap>) => {
          if (!active) return;
          if (definedViaBridge) {
            throw new Error(
              `Plugin "${init.pluginName}" called editor.plugin.define() more than once`,
            );
          }
          definedViaBridge = true;
          capturedDefinition = nextDef;
        },
      );
      Object.defineProperty(globalScope, 'editor', {
        value: Object.freeze({ plugin: Object.freeze({ define }) }),
        writable: false,
        configurable: true,
        enumerable: previousDescriptor?.enumerable ?? false,
      });

      let moduleNamespace: { default?: unknown } | undefined;
      try {
        moduleNamespace = (await import(importUrl)) as { default?: unknown };
      } finally {
        active = false;
        if (previousDescriptor) {
          Object.defineProperty(globalScope, 'editor', previousDescriptor);
        } else {
          Reflect.deleteProperty(globalScope, 'editor');
        }
      }

      if (definedViaBridge) {
        if (
          moduleNamespace?.default !== undefined &&
          moduleNamespace.default !== capturedDefinition
        ) {
          throw new Error(
            `Plugin "${init.pluginName}" cannot both call editor.plugin.define() and export a different default definition`,
          );
        }
        if (!capturedDefinition) {
          throw new Error(`Plugin "${init.pluginName}" did not call editor.plugin.define()`);
        }
      } else if (moduleNamespace?.default !== undefined) {
        if (!isValidPluginDefinitionObject(moduleNamespace.default)) {
          throw new Error(
            `Plugin "${init.pluginName}" must export a valid plugin definition object`,
          );
        }
        capturedDefinition = moduleNamespace.default;
      } else {
        throw new Error(`Plugin "${init.pluginName}" did not call editor.plugin.define()`);
      }
    }

    if (capturedDefinition.scope !== undefined && capturedDefinition.scope !== init.scope) {
      throw new Error(
        `Plugin "${init.pluginName}" is declared for "${capturedDefinition.scope}" scope and cannot be loaded in "${init.scope}" scope`,
      );
    }

    pluginDefinition = capturedDefinition;
    await drainPendingMutations();

    return {
      hasLoad: typeof capturedDefinition.lifecycle?.load === 'function',
      hasAttach: typeof capturedDefinition.lifecycle?.attach === 'function',
      hasUnload: typeof capturedDefinition.lifecycle?.unload === 'function',
      hasDetach: typeof capturedDefinition.lifecycle?.detach === 'function',
      methodNames: Object.keys(capturedDefinition.methods ?? {}),
    };
  }

  async function handleHostRequest(
    action: Extract<MainToIsolatedFrame, { type: 'host-request' }>['action'],
    payload: unknown,
  ): Promise<unknown> {
    switch (action) {
      case 'init-and-import':
        return await handleInitAndImport(payload as IsolatedInitPayload);
      case 'lifecycle-load': {
        if (pluginDefinition?.lifecycle?.load) {
          await pluginDefinition.lifecycle.load(pluginRuntime!);
        }
        await drainPendingMutations();
        return undefined;
      }
      case 'lifecycle-attach': {
        const { peerName, contribute } = payload as {
          peerName: string;
          contribute: ContributeData;
        };
        if (pluginDefinition?.lifecycle?.attach) {
          await pluginDefinition.lifecycle.attach(peerName, contribute);
        }
        await drainPendingMutations();
        return undefined;
      }
      case 'lifecycle-unload': {
        fenceState = 'unloading';
        if (pluginDefinition?.lifecycle?.unload) {
          await pluginDefinition.lifecycle.unload();
        }
        await drainPendingMutations();
        return undefined;
      }
      case 'lifecycle-detach': {
        const { targetPluginName } = payload as { targetPluginName: string };
        if (pluginDefinition?.lifecycle?.detach) {
          await pluginDefinition.lifecycle.detach(targetPluginName);
        }
        await drainPendingMutations();
        return undefined;
      }
      case 'call-method': {
        const { method, args } = payload as { method: string; args: unknown[] };
        const methods = pluginDefinition?.methods ?? {};
        const fn = methods[method] as ((...a: unknown[]) => unknown) | undefined;
        if (typeof fn !== 'function') {
          const available = Object.keys(methods);
          throw new Error(
            `Plugin "${ownerName}" has no method "${method}". Available: ${available.join(', ')}`,
          );
        }
        const result = await fn(...args);
        await drainPendingMutations();
        return result;
      }
      case 'invoke-message-handler': {
        const { handlerId, args } = payload as { handlerId: number; args: unknown[] };
        const handler = messageHandlers.get(handlerId);
        if (!handler) {
          throw new Error(`Isolated message handler ${handlerId} is no longer registered`);
        }
        const result = await handler(...args);
        await drainPendingMutations();
        return result;
      }
      case 'invoke-disposable': {
        const { disposeId } = payload as { disposeId: number };
        const cleanup = localDisposables.get(disposeId);
        localDisposables.delete(disposeId);
        if (cleanup) {
          await cleanup();
          await drainPendingMutations();
        }
        return undefined;
      }
    }
  }

  return function onIncomingFrame(frame: MainToIsolatedFrame): void {
    if (!frame || typeof frame !== 'object') return;
    if (frame.type === 'sync-registry') {
      registrySnapshot = frame.snapshot;
      return;
    }
    if (frame.type === 'sync-fence') {
      fenceState = frame.fenceState;
      return;
    }
    if (frame.type === 'guest-response') {
      const pending = pendingGuestRequests.get(frame.id);
      if (!pending) return;
      pendingGuestRequests.delete(frame.id);
      if (frame.ok) {
        pending.resolve(frame.result);
      } else {
        pending.reject(deserializeError(frame.error));
      }
      return;
    }
    if (frame.type === 'host-request') {
      void (async () => {
        try {
          const result = await handleHostRequest(frame.action, frame.payload);
          sendFrame({
            type: 'host-response',
            id: frame.id,
            ok: true,
            ...(result !== undefined ? { result } : {}),
          });
        } catch (error) {
          sendFrame({
            type: 'host-response',
            id: frame.id,
            ok: false,
            error: serializeError(error),
          });
        }
      })();
    }
  };
}

const isMagnetWorker =
  parentPort !== null &&
  typeof workerData === 'object' &&
  workerData !== null &&
  (workerData as { __magnetIsolatedHost?: unknown }).__magnetIsolatedHost === true;

const isMagnetChildProcess =
  typeof process.send === 'function' && process.env.__MAGNET_ISOLATED_HOST === '1';

if (isMagnetWorker && parentPort) {
  const port = parentPort;
  const onFrame = startIsolatedBootstrap((frame) => {
    port.postMessage(frame);
  });
  port.on('message', (raw: MainToIsolatedFrame) => {
    onFrame(raw);
  });
} else if (isMagnetChildProcess) {
  const onFrame = startIsolatedBootstrap((frame) => {
    if (typeof process.send === 'function' && process.connected) {
      process.send(frame);
    }
  });
  process.on('message', (raw: MainToIsolatedFrame) => {
    onFrame(raw);
  });
}
