import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker, type ResourceLimits } from 'node:worker_threads';
import semver from 'semver';

import type { PluginCredentialVault } from './credentials.js';
import type {
  IsolatedImportResult,
  IsolatedInitPayload,
  IsolatedRegistrySnapshot,
  IsolatedToMainFrame,
  MainToIsolatedFrame,
  ResolvedDelegateOwnersConfig,
  SerializedIsolatedError,
} from './isolated-host.js';
import { withPluginDefinitionLock } from './load-lock.js';
import {
  parsePluginPackageManifest,
  validateManifestKeyConfig,
  type PluginDefinitionFormat,
} from './manifest.js';
import { createPluginPaths, type PluginPaths } from './paths.js';
import { Plugin } from './plugin.js';
import type {
  ApplicationPluginRuntime,
  ApplicationPluginRuntimeHost,
  MessageLocation,
  NotificationInput,
  PluginLoadOptions,
  PluginPanelConstraints,
  PluginRuntime,
  PluginRuntimeHost,
  RegisteredPluginMethodArgs,
  RegisteredPluginMethodName,
  RegisteredPluginMethodReturn,
} from './runtime.js';
import {
  DEFAULT_PLUGIN_DELEGATE_OWNERS,
  DEFAULT_PLUGIN_LIFECYCLE_TIMEOUT_MS,
  PLUGIN_ACTIVATION_CONTEXT_REQUIRED,
  PLUGIN_DEPENDENCY_ERROR,
  PLUGIN_HOST_CRASHED,
  PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY,
  PLUGIN_RUNTIME_REVOKED,
  PLUGIN_SYNC_CALL_UNSUPPORTED,
  PLUGIN_UNDECLARED_CONTRIBUTION,
  PluginActivationError,
  PluginDependencyError,
  PluginExecutionError,
  PluginLifecycleTimeoutError,
  PluginRuntimeRevokedError,
  PluginStatus,
  PluginUndeclaredContributionError,
  type ContributeData,
  type PluginContributionKind,
  type PluginContributionPolicy,
  type PluginCrashEvent,
  type PluginDefinition,
  type PluginDisposeHandler,
  type PluginExecutionErrorCode,
  type PluginExecutionMode,
  type PluginExecutionPolicy,
  type PluginInfo,
  type PluginKind,
  type PluginLifecycleTimeoutErrorOptions,
  type PluginMethodsMap,
  type PluginModule as LoadedPluginModule,
  type PluginModuleOptions,
  type PluginPeerHookErrorEvent,
  type PluginProcessSandboxOptions,
  type PluginSourceIdentity,
  type PluginUnloadOptions,
  type PluginWorkerLimits,
} from './types.js';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface PluginServiceRegistry {}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface PluginMethodRegistry {}

export { Plugin } from './plugin.js';
export { defineApplicationPlugin, definePlugin, defineSessionPlugin } from './plugin-api.js';
export {
  createPluginPaths,
  PLUGIN_STORAGE_UNAVAILABLE,
  PluginStorageUnavailableError,
} from './paths.js';
export type {
  CreatePluginPathsOptions,
  PluginDirectoryHandle,
  PluginPathFileSystem,
  PluginPathRoots,
  PluginPaths,
} from './paths.js';
export {
  DEFAULT_PLUGIN_DELEGATE_OWNERS,
  DEFAULT_PLUGIN_LIFECYCLE_TIMEOUT_MS,
  PLUGIN_ACTIVATION_CONTEXT_REQUIRED,
  PLUGIN_DEPENDENCY_ERROR,
  PLUGIN_HOST_CRASHED,
  PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY,
  PLUGIN_LIFECYCLE_TIMEOUT,
  PLUGIN_RUNTIME_REVOKED,
  PLUGIN_SYNC_CALL_UNSUPPORTED,
  PLUGIN_UNDECLARED_CONTRIBUTION,
  PluginActivationError,
  PluginDependencyError,
  PluginExecutionError,
  PluginLifecycleTimeoutError,
  PluginRuntimeRevokedError,
  PluginStatus,
  PluginUndeclaredContributionError,
} from './types.js';
export type {
  CredentialCapabilitySnapshot,
  CredentialMode,
  CredentialProfile,
  PluginCredentialVault,
} from './credentials.js';
export * from './manifest.js';
export type {
  ContributeData,
  PanelContribution,
  PluginActivationErrorOptions,
  PluginAssetsManifest,
  PluginCapability,
  PluginContributionKind,
  PluginContributionPolicy,
  PluginCrashEvent,
  PluginDefinition,
  PluginDelegateOwners,
  PluginDependencyErrorOptions,
  PluginDependencyErrorReason,
  PluginDisposeHandler,
  PluginExecutionErrorCode,
  PluginExecutionErrorOptions,
  PluginExecutionMode,
  PluginExecutionPolicy,
  PluginInfo,
  PluginKind,
  PluginLifecycle,
  PluginLifecyclePhase,
  PluginLifecycleTimeoutErrorOptions,
  PluginMethodsMap,
  PluginModuleOptions,
  PluginPeerHookErrorEvent,
  PluginProcessSandboxOptions,
  PluginRuntimeRevokedErrorOptions,
  PluginScope,
  PluginSourceIdentity,
  PluginUndeclaredContributionErrorOptions,
  PluginUnloadOptions,
  PluginWorkerLimits,
} from './types.js';
export type {
  ApplicationHostMode,
  ApplicationPluginRuntime,
  ApplicationPluginRuntimeHost,
  ApplicationPluginServiceFacade,
  MessageLocation,
  NotificationHostCapability,
  NotificationInput,
  NotificationRecord,
  NotificationSnapshot,
  PluginLoadOptions,
  PluginMethod,
  PluginPanelConstraints,
  PluginPathLoadConfiguration,
  PluginRuntime,
  PluginRuntimeHost,
  PluginRuntimeMenuHost,
  PluginRuntimeMessageHost,
  PluginRuntimePanelHost,
  PluginRuntimePluginFacade,
  PluginRuntimePluginHost,
} from './runtime.js';

function credentialOperationFailed(): Error & { readonly code: 'CREDENTIAL_OPERATION_FAILED' } {
  return Object.assign(new Error('Credential operation failed'), {
    code: 'CREDENTIAL_OPERATION_FAILED' as const,
  });
}

interface PluginDefinitionBridge {
  readonly plugin: Readonly<{
    define(
      definition: PluginDefinition<PluginRuntime | ApplicationPluginRuntime, PluginMethodsMap>,
    ): void;
  }>;
}

function assertDeclaredMainExists(pluginRoot: string, main: string, pluginName: string): string {
  const entryPath = path.resolve(pluginRoot, main);
  const root = path.resolve(pluginRoot);
  if (entryPath === root || !entryPath.startsWith(root + path.sep)) {
    throw new Error(
      `Plugin "${pluginName}" package.json main must stay inside the plugin directory`,
    );
  }
  if (!existsSync(entryPath) || !statSync(entryPath).isFile()) {
    throw new Error(`Plugin "${pluginName}" package.json main file does not exist`);
  }
  return entryPath;
}

function assertPanelFilesExist(
  pluginRoot: string,
  contribute: ContributeData | undefined,
  pluginName: string,
): void {
  const panel = contribute?.panel;
  if (!panel) return;

  const root = path.resolve(pluginRoot);
  for (const [panelName, definition] of Object.entries(panel)) {
    const entryPath = path.resolve(pluginRoot, definition.entry);
    if (entryPath === root || !entryPath.startsWith(root + path.sep)) {
      throw new Error(
        `Plugin "${pluginName}" panel contribution "${panelName}" entry must stay inside the plugin directory`,
      );
    }
    if (!existsSync(entryPath) || !statSync(entryPath).isFile()) {
      throw new Error(
        `Plugin "${pluginName}" panel contribution "${panelName}" entry file does not exist`,
      );
    }
  }
}

let importNonce = 0;

function resolveLoadEntryPath(pluginRoot: string, entry: string): string {
  const entryPath = path.resolve(pluginRoot, entry);
  const root = path.resolve(pluginRoot);
  if (entryPath !== root && !entryPath.startsWith(root + path.sep)) {
    throw new Error(`Plugin at ${pluginRoot} has an out-of-bounds main entry`);
  }
  return entryPath;
}

function isValidPluginDefinitionObject(
  candidate: unknown,
): candidate is NonNullable<LoadedPluginModule['definition']> {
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

interface LoadContextKey {
  readonly absPath: string;
  readonly scope: 'session' | 'application';
  readonly sessionId: string | undefined;
  readonly executionMode: PluginExecutionMode;
}

interface PluginQueueTask {
  readonly kind: 'load' | 'unload';
  readonly absPath: string;
  readonly loadContext: LoadContextKey | undefined;
  readonly run: () => Promise<void>;
  readonly resolve: () => void;
  readonly reject: (reason: unknown) => void;
  readonly promise: Promise<void>;
}

interface PluginScheduler {
  current: PluginQueueTask | null;
  readonly pending: PluginQueueTask[];
  processing: boolean;
}

function toLoadContextKey(
  absPath: string,
  options: PluginLoadOptions,
  executionMode: PluginExecutionMode,
): LoadContextKey {
  return {
    absPath,
    scope: options.scope,
    sessionId: options.scope === 'session' ? options.host.sessionId : undefined,
    executionMode,
  };
}

function isSameLoadContext(left: LoadContextKey, right: LoadContextKey): boolean {
  return (
    left.absPath === right.absPath &&
    left.scope === right.scope &&
    left.sessionId === right.sessionId &&
    left.executionMode === right.executionMode
  );
}

function validateTimeoutMs(value: unknown, label: string): number {
  if (typeof value !== 'number') {
    throw new TypeError(`${label} must be a non-negative number or Infinity`);
  }
  if (Number.isNaN(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative number or Infinity`);
  }
  return value;
}

function validateContributionPolicy(
  value: unknown,
  label: string,
): PluginContributionPolicy | undefined {
  if (value === undefined) return undefined;
  if (value !== 'strict' && value !== 'permissive') {
    throw new TypeError(`${label} must be "strict" or "permissive"`);
  }
  return value;
}

function validateExecutionMode(value: unknown, label: string): PluginExecutionMode | undefined {
  if (value === undefined) return undefined;
  if (value !== 'in-process' && value !== 'worker' && value !== 'process') {
    throw new TypeError(`${label} must be "in-process", "worker", or "process"`);
  }
  return value;
}

function resolveDelegateOwnersConfig(
  input: PluginModuleOptions['delegateOwners'],
): ResolvedDelegateOwnersConfig {
  const check = (
    val: string | null | undefined,
    label: string,
    fallback: string,
  ): string | null => {
    if (val === undefined) return fallback;
    if (val === null) return null;
    if (typeof val !== 'string' || val.trim().length === 0) {
      throw new TypeError(`delegateOwners.${label} must be a non-empty string or null`);
    }
    return val;
  };
  return Object.freeze({
    message: check(input?.message, 'message', DEFAULT_PLUGIN_DELEGATE_OWNERS.message),
    menu: check(input?.menu, 'menu', DEFAULT_PLUGIN_DELEGATE_OWNERS.menu),
    panel: check(input?.panel, 'panel', DEFAULT_PLUGIN_DELEGATE_OWNERS.panel),
  });
}

async function runWithTimeout<T>(
  operation: () => Promise<T> | T,
  options: PluginLifecycleTimeoutErrorOptions,
): Promise<T> {
  const { timeoutMs } = options;
  if (timeoutMs === 0 || !Number.isFinite(timeoutMs)) {
    return await operation();
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new PluginLifecycleTimeoutError(options));
    }, timeoutMs);
  });

  try {
    return await Promise.race([Promise.resolve().then(operation), timeoutPromise]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

type RuntimeFenceState = 'active' | 'unloading' | 'revoked';

interface ScopedDisposableEntry {
  readonly seq: number;
  readonly cleanup: PluginDisposeHandler;
  active: boolean;
}

class RuntimeLifecycleController {
  private fenceState: RuntimeFenceState = 'active';
  private readonly disposables = new Map<number, ScopedDisposableEntry>();
  private readonly ownerName: string;
  private readonly allocateSeq: () => number;
  private readonly onFenceChange: ((state: RuntimeFenceState) => void) | undefined;

  constructor(
    ownerName: string,
    allocateSeq: () => number,
    onFenceChange?: (state: RuntimeFenceState) => void,
  ) {
    this.ownerName = ownerName;
    this.allocateSeq = allocateSeq;
    this.onFenceChange = onFenceChange;
  }

  setFenceState(next: RuntimeFenceState): void {
    this.fenceState = next;
    this.onFenceChange?.(next);
  }

  assertCanRegister(operation: string): void {
    if (this.fenceState !== 'active') {
      throw new PluginRuntimeRevokedError({
        pluginName: this.ownerName,
        operation,
      });
    }
  }

  assertCanUnregister(operation: string): void {
    if (this.fenceState === 'revoked') {
      throw new PluginRuntimeRevokedError({
        pluginName: this.ownerName,
        operation,
      });
    }
  }

  onDispose(cleanup: PluginDisposeHandler): () => void {
    this.assertCanRegister('onDispose');
    if (typeof cleanup !== 'function') {
      throw new TypeError('onDispose cleanup handler must be a function');
    }
    const seq = this.allocateSeq();
    const entry: ScopedDisposableEntry = {
      seq,
      cleanup,
      active: true,
    };
    this.disposables.set(seq, entry);
    return () => {
      if (!entry.active) return;
      entry.active = false;
      this.disposables.delete(seq);
    };
  }

  snapshotActiveDisposables(): ScopedDisposableEntry[] {
    return [...this.disposables.values()].filter((entry) => entry.active);
  }

  consumeDisposable(entry: ScopedDisposableEntry): boolean {
    if (!entry.active || this.disposables.get(entry.seq) !== entry) {
      return false;
    }
    entry.active = false;
    this.disposables.delete(entry.seq);
    return true;
  }
}

interface HostResourceLedgerEntry {
  readonly key: string;
  readonly seq: number;
  readonly registrant: string;
  readonly targetOwner: string;
  readonly rollback: () => void | Promise<void>;
}

class HostResourceLedger {
  private readonly entries = new Map<string, HostResourceLedgerEntry>();
  private readonly allocateSeq: () => number;

  constructor(allocateSeq: () => number) {
    this.allocateSeq = allocateSeq;
  }

  record(input: {
    readonly key: string;
    readonly registrant: string;
    readonly targetOwner: string;
    readonly rollback: () => void | Promise<void>;
  }): void {
    const entry: HostResourceLedgerEntry = {
      ...input,
      seq: this.allocateSeq(),
    };
    this.entries.set(input.key, entry);
  }

  remove(key: string): void {
    this.entries.delete(key);
  }

  removeByPrefix(prefixes: readonly string[]): void {
    for (const key of [...this.entries.keys()]) {
      if (prefixes.some((prefix) => key.startsWith(prefix))) {
        this.entries.delete(key);
      }
    }
  }

  snapshotForRegistrant(registrant: string): HostResourceLedgerEntry[] {
    return [...this.entries.values()].filter((entry) => entry.registrant === registrant);
  }

  snapshotDelegatedForTarget(
    targetOwner: string,
    filterRegistrant?: string,
  ): HostResourceLedgerEntry[] {
    return [...this.entries.values()].filter(
      (entry) =>
        entry.targetOwner === targetOwner &&
        entry.registrant !== targetOwner &&
        (filterRegistrant === undefined || entry.registrant === filterRegistrant),
    );
  }

  consumeEntry(entry: HostResourceLedgerEntry): boolean {
    if (this.entries.get(entry.key) !== entry) {
      return false;
    }
    this.entries.delete(entry.key);
    return true;
  }
}

let cachedPermissionFlag: '--permission' | '--experimental-permission' | undefined;

function getNodePermissionFlag(): '--permission' | '--experimental-permission' {
  if (cachedPermissionFlag) return cachedPermissionFlag;
  try {
    execFileSync(process.execPath, ['--permission', '--eval', ''], {
      stdio: 'ignore',
    });
    cachedPermissionFlag = '--permission';
  } catch {
    cachedPermissionFlag = '--experimental-permission';
  }
  return cachedPermissionFlag;
}

function resolveIsolatedHostBootstrapPath(): string {
  const jsCandidate = fileURLToPath(new URL('./isolated-host.js', import.meta.url));
  if (existsSync(jsCandidate)) {
    return jsCandidate;
  }
  return fileURLToPath(new URL('./isolated-host.ts', import.meta.url));
}

function resolveCanonicalPermissionPath(
  candidate: string,
  allowMissing = false,
): string | undefined {
  const resolved = path.resolve(candidate);
  if (existsSync(resolved)) {
    return realpathSync(resolved);
  }
  if (!allowMissing) {
    return undefined;
  }
  const parent = path.dirname(resolved);
  if (existsSync(parent)) {
    return path.join(realpathSync(parent), path.basename(resolved));
  }
  return resolved;
}

const SAFE_INHERITED_ENV_KEYS = [
  'NODE_ENV',
  'TZ',
  'LANG',
  'LC_ALL',
  'SYSTEMROOT',
  'SystemRoot',
  'COMSPEC',
  'ComSpec',
  'WINDIR',
  'windir',
  'PATHEXT',
] as const;

function buildSanitizedIsolatedEnv(
  tempDirectory: string,
  extraEnv?: Readonly<Record<string, string>>,
  isChildProcess = false,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_INHERITED_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === 'string') {
      env[key] = val;
    }
  }
  env.TMPDIR = tempDirectory;
  env.TEMP = tempDirectory;
  env.TMP = tempDirectory;
  if (extraEnv) {
    for (const [key, val] of Object.entries(extraEnv)) {
      env[key] = val;
    }
  }
  if (isChildProcess) {
    env.__MAGNET_ISOLATED_HOST = '1';
  }
  return env;
}

function toWorkerResourceLimits(
  baseLimits: PluginWorkerLimits | undefined,
  overrideLimits: PluginWorkerLimits | undefined,
): ResourceLimits | undefined {
  const merged = {
    ...(baseLimits ?? {}),
    ...(overrideLimits ?? {}),
  };
  const limits: ResourceLimits = {};
  let hasAny = false;
  if (merged.maxOldGenerationSizeMb !== undefined) {
    limits.maxOldGenerationSizeMb = merged.maxOldGenerationSizeMb;
    hasAny = true;
  }
  if (merged.maxYoungGenerationSizeMb !== undefined) {
    limits.maxYoungGenerationSizeMb = merged.maxYoungGenerationSizeMb;
    hasAny = true;
  }
  if (merged.codeRangeSizeMb !== undefined) {
    limits.codeRangeSizeMb = merged.codeRangeSizeMb;
    hasAny = true;
  }
  if (merged.stackSizeMb !== undefined) {
    limits.stackSizeMb = merged.stackSizeMb;
    hasAny = true;
  }
  return hasAny ? limits : undefined;
}

function reconstructHostSideError(
  serialized: SerializedIsolatedError | undefined,
  fallbackPluginName: string,
  executionMode: Exclude<PluginExecutionMode, 'in-process'>,
): Error {
  if (!serialized) {
    return new Error(`Unknown isolated execution error in plugin "${fallbackPluginName}"`);
  }
  const extra = serialized.extra ?? {};
  switch (serialized.code) {
    case PLUGIN_RUNTIME_REVOKED:
      return new PluginRuntimeRevokedError({
        pluginName: typeof extra.pluginName === 'string' ? extra.pluginName : fallbackPluginName,
        operation: typeof extra.operation === 'string' ? extra.operation : 'unknown',
      });
    case PLUGIN_UNDECLARED_CONTRIBUTION:
      return new PluginUndeclaredContributionError({
        pluginName: typeof extra.pluginName === 'string' ? extra.pluginName : fallbackPluginName,
        registrantPluginName:
          typeof extra.registrantPluginName === 'string'
            ? extra.registrantPluginName
            : fallbackPluginName,
        kind: (extra.kind as PluginContributionKind | undefined) ?? 'message.request',
        identifier: typeof extra.identifier === 'string' ? extra.identifier : 'unknown',
        message: serialized.message,
      });
    case PLUGIN_DEPENDENCY_ERROR:
      return new PluginDependencyError({
        pluginName: typeof extra.pluginName === 'string' ? extra.pluginName : fallbackPluginName,
        reason:
          (extra.reason as PluginDependencyError['reason'] | undefined) ?? 'MISSING_DEPENDENCY',
        message: serialized.message,
        ...(typeof extra.dependencyName === 'string'
          ? { dependencyName: extra.dependencyName }
          : {}),
        ...(typeof extra.requiredRange === 'string' ? { requiredRange: extra.requiredRange } : {}),
        ...(typeof extra.actualVersion === 'string' ? { actualVersion: extra.actualVersion } : {}),
        ...(Array.isArray(extra.cycle) ? { cycle: extra.cycle as string[] } : {}),
        ...(Array.isArray(extra.activeDependents)
          ? { activeDependents: extra.activeDependents as string[] }
          : {}),
      });
    case PLUGIN_ACTIVATION_CONTEXT_REQUIRED:
      return new PluginActivationError({
        trigger: typeof extra.trigger === 'string' ? extra.trigger : 'unknown',
        ...(typeof extra.pluginName === 'string' ? { pluginName: extra.pluginName } : {}),
        message: serialized.message,
      });
    case PLUGIN_SYNC_CALL_UNSUPPORTED:
    case PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY:
    case PLUGIN_HOST_CRASHED:
      return new PluginExecutionError({
        code: serialized.code as PluginExecutionErrorCode,
        pluginName: typeof extra.pluginName === 'string' ? extra.pluginName : fallbackPluginName,
        executionMode: (extra.executionMode as PluginExecutionMode | undefined) ?? executionMode,
        message: serialized.message,
      });
    default: {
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
  }
}

function serializeHostErrorForGuest(error: unknown): SerializedIsolatedError {
  if (error instanceof Error) {
    const rec = error as Error & Record<string, unknown>;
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
    ]) {
      if (rec[key] !== undefined) {
        extra[key] = rec[key];
      }
    }
    return {
      name: error.name,
      message: error.message,
      ...(error.stack !== undefined ? { stack: error.stack } : {}),
      ...(typeof rec.code === 'string' ? { code: rec.code } : {}),
      ...(Object.keys(extra).length > 0 ? { extra } : {}),
    };
  }
  return {
    name: 'Error',
    message: String(error),
  };
}

class IsolatedPluginRunner {
  readonly mode: Exclude<PluginExecutionMode, 'in-process'>;
  readonly pluginName: string;
  readonly pluginPath: string;
  private worker: Worker | undefined;
  private child: ChildProcess | undefined;
  private nextRequestId = 0;
  private readonly pendingRequests = new Map<
    number,
    {
      readonly resolve: (value: unknown) => void;
      readonly reject: (reason: unknown) => void;
    }
  >();
  private readonly remoteDisposeCancels = new Map<number, () => void>();
  private intentionallyTerminated = false;
  private exited = false;
  private readonly onGuestAction: (action: string, payload: unknown) => Promise<unknown>;
  private readonly onUnexpectedExit: (
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    crashError: PluginExecutionError,
  ) => void;

  constructor(options: {
    readonly mode: Exclude<PluginExecutionMode, 'in-process'>;
    readonly pluginName: string;
    readonly pluginPath: string;
    readonly runtimePaths: PluginPaths;
    readonly workerLimits: ResourceLimits | undefined;
    readonly baseSandbox: PluginProcessSandboxOptions | undefined;
    readonly callSandbox: PluginProcessSandboxOptions | undefined;
    readonly onGuestAction: (action: string, payload: unknown) => Promise<unknown>;
    readonly onUnexpectedExit: (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      crashError: PluginExecutionError,
    ) => void;
  }) {
    this.mode = options.mode;
    this.pluginName = options.pluginName;
    this.pluginPath = options.pluginPath;
    this.onGuestAction = options.onGuestAction;
    this.onUnexpectedExit = options.onUnexpectedExit;

    const bootstrapPath = resolveIsolatedHostBootstrapPath();
    const needsStripTypesFlag =
      bootstrapPath.endsWith('.ts') && Number(process.versions.node.split('.')[0]) < 24;
    const mergedEnv = {
      ...(options.baseSandbox?.env ?? {}),
      ...(options.callSandbox?.env ?? {}),
    };

    if (options.mode === 'worker') {
      const env = buildSanitizedIsolatedEnv(options.runtimePaths.temp, mergedEnv, false);
      const workerExecArgv = needsStripTypesFlag ? ['--experimental-strip-types'] : undefined;
      this.worker = new Worker(pathToFileURL(bootstrapPath), {
        workerData: { __magnetIsolatedHost: true },
        env,
        ...(options.workerLimits ? { resourceLimits: options.workerLimits } : {}),
        ...(workerExecArgv ? { execArgv: workerExecArgv } : {}),
      });
      this.worker.on('message', (frame: IsolatedToMainFrame) => {
        this.handleIncomingFrame(frame);
      });
      this.worker.on('error', () => {
        // Handled cleanly in the exit listener with exitCode.
      });
      this.worker.on('exit', (exitCode) => {
        this.handleCarrierExit(exitCode, null);
      });
    } else {
      const env = buildSanitizedIsolatedEnv(options.runtimePaths.temp, mergedEnv, true);
      const usePermissionModel =
        options.callSandbox?.usePermissionModel ?? options.baseSandbox?.usePermissionModel ?? true;
      const additionalReadPaths = [
        ...(options.baseSandbox?.additionalReadPaths ?? []),
        ...(options.callSandbox?.additionalReadPaths ?? []),
      ];
      const additionalWritePaths = [
        ...(options.baseSandbox?.additionalWritePaths ?? []),
        ...(options.callSandbox?.additionalWritePaths ?? []),
      ];
      const customExecArgv = [
        ...(options.baseSandbox?.execArgv ?? []),
        ...(options.callSandbox?.execArgv ?? []),
      ];

      const args: string[] = [];
      if (needsStripTypesFlag) {
        args.push('--experimental-strip-types');
      }
      if (usePermissionModel) {
        args.push(getNodePermissionFlag());

        const readSet = new Set<string>();
        const runtimeDir = path.dirname(bootstrapPath);
        const magnetRoot = path.resolve(runtimeDir, '..');
        for (const p of [
          resolveCanonicalPermissionPath(runtimeDir),
          resolveCanonicalPermissionPath(path.join(magnetRoot, 'dist')),
          resolveCanonicalPermissionPath(path.join(magnetRoot, 'package.json')),
          resolveCanonicalPermissionPath(options.pluginPath),
          resolveCanonicalPermissionPath(options.runtimePaths.data),
          resolveCanonicalPermissionPath(options.runtimePaths.cache),
          resolveCanonicalPermissionPath(options.runtimePaths.temp),
          ...options.runtimePaths.legacyData.map((d) => resolveCanonicalPermissionPath(d)),
          resolveCanonicalPermissionPath(process.execPath),
          resolveCanonicalPermissionPath(
            path.resolve(path.dirname(realpathSync(process.execPath)), '..'),
          ),
          ...additionalReadPaths.map((d) => resolveCanonicalPermissionPath(d, true)),
        ]) {
          if (p !== undefined) readSet.add(p);
        }
        for (const allowedRead of readSet) {
          args.push(`--allow-fs-read=${allowedRead}`);
        }

        const writeSet = new Set<string>();
        for (const p of [
          resolveCanonicalPermissionPath(options.runtimePaths.data),
          resolveCanonicalPermissionPath(options.runtimePaths.cache),
          resolveCanonicalPermissionPath(options.runtimePaths.temp),
          ...additionalWritePaths.map((d) => resolveCanonicalPermissionPath(d, true)),
        ]) {
          if (p !== undefined) writeSet.add(p);
        }
        for (const allowedWrite of writeSet) {
          args.push(`--allow-fs-write=${allowedWrite}`);
        }
      }
      args.push(...customExecArgv, bootstrapPath);

      this.child = spawn(process.execPath, args, {
        env,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        windowsHide: true,
      });
      this.child.stdout?.resume();
      this.child.stderr?.resume();
      this.child.on('message', (frame: IsolatedToMainFrame) => {
        this.handleIncomingFrame(frame);
      });
      this.child.on('error', () => {
        // Exit event handles crash convergence.
      });
      this.child.on('exit', (code, signal) => {
        this.handleCarrierExit(code, signal);
      });
    }
  }

  get isTerminated(): boolean {
    return this.intentionallyTerminated || this.exited;
  }

  registerRemoteDisposeCancel(disposeId: number, cancel: () => void): void {
    this.remoteDisposeCancels.set(disposeId, cancel);
  }

  cancelRemoteDispose(disposeId: number): void {
    const cancel = this.remoteDisposeCancels.get(disposeId);
    this.remoteDisposeCancels.delete(disposeId);
    cancel?.();
  }

  sendRegistrySnapshot(snapshot: IsolatedRegistrySnapshot): void {
    if (this.isTerminated) return;
    this.sendFrame({
      type: 'sync-registry',
      snapshot,
    });
  }

  sendFenceState(fenceState: RuntimeFenceState): void {
    if (this.isTerminated) return;
    this.sendFrame({
      type: 'sync-fence',
      fenceState,
    });
  }

  async request<T = unknown>(
    action: Extract<MainToIsolatedFrame, { type: 'host-request' }>['action'],
    payload?: unknown,
  ): Promise<T> {
    if (this.isTerminated) {
      throw new PluginExecutionError({
        code: PLUGIN_HOST_CRASHED,
        pluginName: this.pluginName,
        executionMode: this.mode,
      });
    }
    this.nextRequestId += 1;
    const id = this.nextRequestId;
    return await new Promise<T>((resolve, reject) => {
      this.pendingRequests.set(id, {
        resolve: (val) => resolve(val as T),
        reject,
      });
      this.sendFrame({
        type: 'host-request',
        id,
        action,
        ...(payload !== undefined ? { payload } : {}),
      });
    });
  }

  async requestWithTimeout<T = unknown>(
    action: Extract<MainToIsolatedFrame, { type: 'host-request' }>['action'],
    payload: unknown,
    timeoutOptions: PluginLifecycleTimeoutErrorOptions,
  ): Promise<T> {
    try {
      return await runWithTimeout(() => this.request<T>(action, payload), timeoutOptions);
    } catch (error) {
      if (error instanceof PluginLifecycleTimeoutError) {
        await this.forceTerminate();
      }
      throw error;
    }
  }

  async forceTerminate(): Promise<void> {
    if (this.exited) {
      this.intentionallyTerminated = true;
      return;
    }
    this.intentionallyTerminated = true;
    const terminationError = new PluginExecutionError({
      code: PLUGIN_HOST_CRASHED,
      pluginName: this.pluginName,
      executionMode: this.mode,
    });
    for (const pending of this.pendingRequests.values()) {
      pending.reject(terminationError);
    }
    this.pendingRequests.clear();

    if (this.worker) {
      const workerRef = this.worker;
      await workerRef.terminate().catch(() => undefined);
      this.exited = true;
      return;
    }
    if (this.child) {
      const childRef = this.child;
      await new Promise<void>((resolve) => {
        if (childRef.exitCode !== null || childRef.signalCode !== null) {
          resolve();
          return;
        }
        childRef.once('exit', () => resolve());
        try {
          childRef.kill('SIGKILL');
        } catch {
          resolve();
        }
      });
      this.exited = true;
    }
  }

  private sendFrame(frame: MainToIsolatedFrame): void {
    if (this.exited) return;
    if (this.worker) {
      this.worker.postMessage(frame);
    } else if (this.child && this.child.connected) {
      this.child.send(frame);
    }
  }

  private handleIncomingFrame(frame: IsolatedToMainFrame): void {
    if (!frame || typeof frame !== 'object') return;
    if (frame.type === 'host-response') {
      const pending = this.pendingRequests.get(frame.id);
      if (!pending) return;
      this.pendingRequests.delete(frame.id);
      if (frame.ok) {
        pending.resolve(frame.result);
      } else {
        pending.reject(reconstructHostSideError(frame.error, this.pluginName, this.mode));
      }
      return;
    }
    if (frame.type === 'guest-request') {
      void (async () => {
        try {
          const result = await this.onGuestAction(frame.action, frame.payload);
          this.sendFrame({
            type: 'guest-response',
            id: frame.id,
            ok: true,
            ...(result !== undefined ? { result } : {}),
          });
        } catch (error) {
          this.sendFrame({
            type: 'guest-response',
            id: frame.id,
            ok: false,
            error: serializeHostErrorForGuest(error),
          });
        }
      })();
    }
  }

  private handleCarrierExit(exitCode: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    const crashError = new PluginExecutionError({
      code: PLUGIN_HOST_CRASHED,
      pluginName: this.pluginName,
      executionMode: this.mode,
    });
    for (const pending of this.pendingRequests.values()) {
      pending.reject(crashError);
    }
    this.pendingRequests.clear();

    if (!this.intentionallyTerminated) {
      this.onUnexpectedExit(exitCode, signal, crashError);
    }
  }
}

export class PluginModule {
  private pathMap = new Map<string, Plugin>();
  private nameMap = new Map<string, Plugin>();
  private loadedContexts = new Map<string, LoadContextKey>();
  private activeContributionPolicies = new Map<string, PluginContributionPolicy>();
  private credentialRevokers = new Map<string, () => Promise<void>>();
  private runtimeControllers = new Map<Plugin, RuntimeLifecycleController>();
  private isolatedRunners = new Map<Plugin, IsolatedPluginRunner>();
  private attachedObservers = new Map<string, Set<string>>();
  private schedulers = new Map<string, PluginScheduler>();
  private transitioningPlugins = new Set<Plugin>();
  private nextDisposableSeq = 0;
  private readonly resourceLedger = new HostResourceLedger(() => this.allocateDisposableSeq());
  private readonly activationStackStorage = new AsyncLocalStorage<readonly string[]>();
  private readonly activationWaitGraph = new Map<string, Set<string>>();

  private readonly defaultTimeoutMs: number;
  private readonly onPeerError: ((event: PluginPeerHookErrorEvent) => void) | undefined;
  private readonly onPluginCrash: ((event: PluginCrashEvent) => void) | undefined;
  private readonly manifestKeys: readonly string[];
  private readonly legacyManifestKeys: readonly string[];
  private readonly delegateOwners: ResolvedDelegateOwnersConfig;
  private readonly defaultContributionPolicy: PluginContributionPolicy | undefined;
  private readonly executionPolicy: PluginExecutionPolicy | undefined;
  private activationContext: PluginLoadOptions | undefined;

  constructor(options?: PluginModuleOptions) {
    this.defaultTimeoutMs =
      options?.defaultTimeoutMs !== undefined
        ? validateTimeoutMs(options.defaultTimeoutMs, 'defaultTimeoutMs')
        : DEFAULT_PLUGIN_LIFECYCLE_TIMEOUT_MS;
    if (options?.onPeerError !== undefined && typeof options.onPeerError !== 'function') {
      throw new TypeError('onPeerError must be a function');
    }
    this.onPeerError = options?.onPeerError;
    if (options?.onPluginCrash !== undefined && typeof options.onPluginCrash !== 'function') {
      throw new TypeError('onPluginCrash must be a function');
    }
    this.onPluginCrash = options?.onPluginCrash;

    const validatedKeys = validateManifestKeyConfig({
      ...(options?.manifestKeys !== undefined ? { manifestKeys: options.manifestKeys } : {}),
      ...(options?.legacyManifestKeys !== undefined
        ? { legacyManifestKeys: options.legacyManifestKeys }
        : {}),
    });
    this.manifestKeys = validatedKeys.manifestKeys;
    this.legacyManifestKeys = validatedKeys.legacyManifestKeys;
    this.delegateOwners = resolveDelegateOwnersConfig(options?.delegateOwners);
    this.defaultContributionPolicy = validateContributionPolicy(
      options?.contributionPolicy,
      'contributionPolicy',
    );
    if (options?.execution !== undefined) {
      validateExecutionMode(options.execution.defaultMode, 'execution.defaultMode');
      if (options.execution.byKind) {
        validateExecutionMode(options.execution.byKind.builtin, 'execution.byKind.builtin');
        validateExecutionMode(options.execution.byKind.external, 'execution.byKind.external');
      }
    }
    this.executionPolicy = options?.execution;
    if (options?.activationContext !== undefined) {
      this.validateLoadOptions(options.activationContext);
      this.activationContext = options.activationContext;
    }
  }

  setActivationContext(context: PluginLoadOptions | undefined): void {
    if (context !== undefined) {
      this.validateLoadOptions(context);
    }
    this.activationContext = context;
  }

  getActivationContext(): PluginLoadOptions | undefined {
    return this.activationContext;
  }

  async register(
    pluginPath: string,
    options: {
      kind: PluginKind;
      source?: PluginSourceIdentity;
    } = { kind: 'external' },
  ): Promise<void> {
    const absPath = path.resolve(pluginPath);
    if (this.pathMap.has(absPath)) return;

    const pkgPath = path.join(absPath, 'package.json');
    let pkg: unknown;
    try {
      pkg = JSON.parse(await readFile(pkgPath, 'utf-8')) as unknown;
    } catch {
      throw new Error(`Invalid plugin: no package.json found at ${absPath}`);
    }

    const manifest = parsePluginPackageManifest(pkg, {
      manifestKeys: this.manifestKeys,
      legacyManifestKeys: this.legacyManifestKeys,
    });
    assertDeclaredMainExists(absPath, manifest.main, manifest.name);
    const contribute = manifest.contribute as ContributeData;
    assertPanelFilesExist(absPath, contribute, manifest.name);
    const assets =
      manifest.assets.public.length > 0 ? { public: [...manifest.assets.public] } : undefined;
    const capabilities = [...manifest.capabilities];
    const info: PluginInfo = {
      name: manifest.name,
      version: manifest.version,
      path: absPath,
      kind: options.kind,
      source: options.source ?? {
        scope: options.kind === 'builtin' ? 'framework' : 'unmanaged',
      },
      entry: manifest.main,
      manifestKey: manifest.manifestKey,
      definitionFormat: manifest.definitionFormat,
      activationEvents: [...manifest.activationEvents],
      pluginDependencies: { ...manifest.pluginDependencies },
      capabilities,
      ...(assets ? { assets } : {}),
      contribute,
    };

    this.pathMap.set(absPath, new Plugin(info));
    this.broadcastRegistrySnapshot();
  }

  load(pluginPath: string, runtimeInput: PluginLoadOptions): Promise<void> {
    try {
      const timeoutMs = this.validateLoadOptions(runtimeInput);
      const absPath = path.resolve(pluginPath);
      const layers = this.planLoadLayers([absPath], runtimeInput);
      const callerStack = this.activationStackStorage.getStore() ?? [];

      for (const layer of layers) {
        for (const node of layer) {
          this.assertNoDynamicActivationCycle(node.name, callerStack);
        }
      }

      if (layers.length === 1 && layers[0]?.length === 1) {
        const onlyNode = layers[0][0]!;
        return this.enqueueSingleLoad(onlyNode.path, runtimeInput, timeoutMs, callerStack);
      }

      return this.executeLoadLayers(layers, runtimeInput, timeoutMs, callerStack);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  loadAll(runtimeInput: PluginLoadOptions): Promise<void>;
  loadAll(pluginPaths: readonly string[], runtimeInput: PluginLoadOptions): Promise<void>;
  loadAll(
    pluginPathsOrRuntime: readonly string[] | PluginLoadOptions,
    maybeRuntime?: PluginLoadOptions,
  ): Promise<void> {
    try {
      const isPathList = Array.isArray(pluginPathsOrRuntime);
      const pluginPaths = isPathList
        ? (pluginPathsOrRuntime as readonly string[])
        : this.listRegistered();
      const runtimeInput = (isPathList ? maybeRuntime : pluginPathsOrRuntime) as PluginLoadOptions;
      const timeoutMs = this.validateLoadOptions(runtimeInput);
      if (pluginPaths.length === 0) {
        return Promise.resolve();
      }

      const layers = this.planLoadLayers(pluginPaths, runtimeInput);
      const callerStack = this.activationStackStorage.getStore() ?? [];
      for (const layer of layers) {
        for (const node of layer) {
          this.assertNoDynamicActivationCycle(node.name, callerStack);
        }
      }
      return this.executeLoadLayers(layers, runtimeInput, timeoutMs, callerStack);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  unload(pluginPath: string, options?: PluginUnloadOptions): Promise<void> {
    try {
      const timeoutMs = this.resolveTimeoutMs(options?.timeoutMs);
      const absPath = path.resolve(pluginPath);
      const pluginName =
        this.pathMap.get(absPath)?.name ??
        Array.from(this.nameMap.values()).find((candidate) => candidate.path === absPath)?.name;
      if (!pluginName) {
        return Promise.resolve();
      }

      if (options?.cascade === true) {
        const runningTarget = this.nameMap.get(pluginName);
        if (
          runningTarget &&
          runningTarget.path === absPath &&
          runningTarget.status === PluginStatus.Running
        ) {
          const closure = this.collectReverseDependentClosure(runningTarget);
          const layers = this.buildReverseTopologicalLayers(closure);
          return this.executeUnloadLayers(layers, timeoutMs);
        }
      }

      return this.enqueueTask(pluginName, 'unload', absPath, undefined, () =>
        this.performUnload(absPath, timeoutMs, options?.cascade !== true),
      );
    } catch (error) {
      return Promise.reject(error);
    }
  }

  unloadAll(options?: Omit<PluginUnloadOptions, 'cascade'>): Promise<void> {
    try {
      const timeoutMs = this.resolveTimeoutMs(options?.timeoutMs);
      const running = Array.from(this.nameMap.values()).filter(
        (plugin) => plugin.status === PluginStatus.Running,
      );
      if (running.length === 0) {
        return Promise.resolve();
      }
      const layers = this.buildReverseTopologicalLayers(running);
      return this.executeUnloadLayers(layers, timeoutMs);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  async activateStartup(options?: PluginLoadOptions): Promise<string[]> {
    if (options !== undefined) {
      this.validateLoadOptions(options);
    }
    const startupTargets = Array.from(this.pathMap.values()).filter((plugin) =>
      plugin.info.activationEvents?.includes('onStartup'),
    );
    if (startupTargets.length === 0) {
      return [];
    }

    const effectiveOptions = options ?? this.activationContext;
    if (!effectiveOptions) {
      const allAlreadyRunning = startupTargets.every(
        (plugin) => this.nameMap.get(plugin.name)?.status === PluginStatus.Running,
      );
      if (!allAlreadyRunning) {
        throw new PluginActivationError({ trigger: 'onStartup' });
      }
      return startupTargets.map((plugin) => plugin.name);
    }

    const layers = this.planLoadLayers(
      startupTargets.map((plugin) => plugin.path),
      effectiveOptions,
    );
    const closureNames = layers.flatMap((layer) => layer.map((node) => node.name));
    await this.loadAll(
      startupTargets.map((plugin) => plugin.path),
      effectiveOptions,
    );
    return closureNames.filter((name) => this.nameMap.get(name)?.status === PluginStatus.Running);
  }

  async activateByEvent(eventName: string, options?: PluginLoadOptions): Promise<string[]> {
    if (options !== undefined) {
      this.validateLoadOptions(options);
    }
    if (typeof eventName !== 'string' || eventName.trim().length === 0) {
      throw new Error('Activation event name must be a non-empty string');
    }
    const stripped = eventName.startsWith('onEvent:')
      ? eventName.slice('onEvent:'.length)
      : eventName;
    if (stripped.length === 0 || /\s/u.test(stripped)) {
      throw new Error(`Invalid activation event name "${eventName}"`);
    }
    const token = `onEvent:${stripped}`;

    const matched = Array.from(this.pathMap.values()).filter((plugin) =>
      plugin.info.activationEvents?.includes(token),
    );
    if (matched.length === 0) {
      return [];
    }

    const effectiveOptions = options ?? this.activationContext;
    const allRunning = matched.every(
      (plugin) => this.nameMap.get(plugin.name)?.status === PluginStatus.Running,
    );
    if (allRunning && !effectiveOptions) {
      return matched.map((plugin) => plugin.name);
    }
    const ctx = this.requireActivationContext(options, token);
    await this.loadAll(
      matched.map((plugin) => plugin.path),
      ctx,
    );
    return matched.map((plugin) => plugin.name);
  }

  async activateForMessageRequest(
    pluginName: string,
    routeName: string,
    options?: PluginLoadOptions,
  ): Promise<boolean> {
    if (options !== undefined) {
      this.validateLoadOptions(options);
    }
    if (this.nameMap.get(pluginName)?.status === PluginStatus.Running) {
      return true;
    }

    const registered = this.resolveUniqueRegisteredPluginByName(pluginName);
    if (!registered) {
      return false;
    }

    const effectivePolicy = this.resolveEffectivePolicyForInfo(
      registered.info,
      options?.contributionPolicy ?? this.activationContext?.contributionPolicy,
    );
    if (
      effectivePolicy === 'strict' &&
      !this.matchesStaticMessageRequest(registered.info, routeName)
    ) {
      return false;
    }

    const callerStack = this.activationStackStorage.getStore() ?? [];
    this.assertNoDynamicActivationCycle(pluginName, callerStack);

    const ctx = this.requireActivationContext(
      options,
      `message.request:${pluginName}:${routeName}`,
      pluginName,
    );
    await this.load(registered.path, ctx);
    return true;
  }

  async activateForBroadcast(topic: string, options?: PluginLoadOptions): Promise<string[]> {
    if (options !== undefined) {
      this.validateLoadOptions(options);
    }
    const subscribers = Array.from(this.pathMap.values()).filter((plugin) =>
      this.matchesStaticBroadcast(plugin.info, topic),
    );
    if (subscribers.length === 0) {
      return [];
    }

    const pendingSubscribers = subscribers.filter(
      (plugin) => this.nameMap.get(plugin.name)?.status !== PluginStatus.Running,
    );
    if (pendingSubscribers.length === 0) {
      return [...new Set(subscribers.map((plugin) => plugin.name))];
    }

    const ctx = this.requireActivationContext(options, `message.broadcast:${topic}`);
    await Promise.all(
      pendingSubscribers.map(async (subscriber) => {
        try {
          await this.load(subscriber.path, ctx);
        } catch (error) {
          this.reportPeerError({
            hook: 'activate',
            peerPlugin: subscriber.name,
            targetPlugin: topic,
            error,
          });
        }
      }),
    );

    const readyNames: string[] = [];
    for (const subscriber of subscribers) {
      if (
        !readyNames.includes(subscriber.name) &&
        this.nameMap.get(subscriber.name)?.status === PluginStatus.Running
      ) {
        readyNames.push(subscriber.name);
      }
    }
    return readyNames;
  }

  async activateForPanel(panelId: string, options?: PluginLoadOptions): Promise<boolean> {
    if (options !== undefined) {
      this.validateLoadOptions(options);
    }
    const inferredOwner = inferPanelOwner(panelId);
    if (inferredOwner !== undefined) {
      const runningOwner = this.nameMap.get(inferredOwner);
      const registeredCandidates = Array.from(this.pathMap.values()).filter(
        (plugin) => plugin.name === inferredOwner,
      );

      if (runningOwner || registeredCandidates.length > 0) {
        const shortName = panelId.slice(inferredOwner.length + 1);
        if (runningOwner && runningOwner.status === PluginStatus.Running) {
          const policy = this.resolveEffectivePolicyForInfo(
            runningOwner.info,
            options?.contributionPolicy ?? this.activeContributionPolicies.get(inferredOwner),
          );
          if (
            policy === 'strict' &&
            !this.matchesStaticPanel(runningOwner.info, panelId, shortName)
          ) {
            return false;
          }
          return true;
        }

        const registered = this.resolveUniqueRegisteredPluginByName(inferredOwner)!;
        const policy = this.resolveEffectivePolicyForInfo(
          registered.info,
          options?.contributionPolicy ?? this.activationContext?.contributionPolicy,
        );
        if (policy === 'strict' && !this.matchesStaticPanel(registered.info, panelId, shortName)) {
          return false;
        }

        const callerStack = this.activationStackStorage.getStore() ?? [];
        this.assertNoDynamicActivationCycle(inferredOwner, callerStack);
        const ctx = this.requireActivationContext(options, `panel:${panelId}`, inferredOwner);
        await this.load(registered.path, ctx);
        return true;
      }
    }

    const matches = Array.from(this.pathMap.values()).filter((plugin) =>
      this.matchesStaticPanel(plugin.info, panelId, panelId),
    );
    if (matches.length === 0) {
      return false;
    }
    const distinctNames = [...new Set(matches.map((plugin) => plugin.name))];
    if (distinctNames.length > 1 || matches.length > 1) {
      throw new PluginDependencyError({
        pluginName: distinctNames[0]!,
        reason: 'AMBIGUOUS_DEPENDENCY_REGISTRATION',
        dependencyName: distinctNames[1] ?? distinctNames[0]!,
      });
    }

    const target = matches[0]!;
    if (this.nameMap.get(target.name)?.status === PluginStatus.Running) {
      return true;
    }
    const callerStack = this.activationStackStorage.getStore() ?? [];
    this.assertNoDynamicActivationCycle(target.name, callerStack);
    const ctx = this.requireActivationContext(options, `panel:${panelId}`, target.name);
    await this.load(target.path, ctx);
    return true;
  }

  hasPendingBroadcastSubscribers(topic: string): boolean {
    for (const plugin of this.pathMap.values()) {
      if (
        this.matchesStaticBroadcast(plugin.info, topic) &&
        this.nameMap.get(plugin.name)?.status !== PluginStatus.Running
      ) {
        return true;
      }
    }
    return false;
  }

  unregister(pluginPath: string): void {
    const absPath = path.resolve(pluginPath);
    const plugin = this.pathMap.get(absPath);
    if (!plugin) return;
    if (this.isPathActiveOrTransitioning(plugin.name, absPath)) {
      throw new Error(`Plugin "${plugin.name}" must be unloaded before unregistering`);
    }
    this.pathMap.delete(absPath);
    this.broadcastRegistrySnapshot();
  }

  getInfo(name: string): PluginInfo | undefined {
    const loaded = this.nameMap.get(name);
    if (loaded) return loaded.info;
    const byPath = this.pathMap.get(path.resolve(name));
    if (byPath) return byPath.info;
    for (const plugin of this.pathMap.values()) {
      if (plugin.name === name) return plugin.info;
    }
    return undefined;
  }

  listLoaded(): string[] {
    return Array.from(this.nameMap.keys());
  }

  listRegistered(): string[] {
    return Array.from(this.pathMap.keys());
  }

  callPlugin<P extends string, M extends RegisteredPluginMethodName<P>>(
    name: P,
    method: M,
    ...args: RegisteredPluginMethodArgs<P, M>
  ): RegisteredPluginMethodReturn<P, M> {
    const plugin = this.nameMap.get(name);
    if (!plugin?.instance || plugin.status !== PluginStatus.Running) {
      throw new Error(`Plugin "${name}" is not loaded`);
    }
    const isolatedRunner = this.isolatedRunners.get(plugin);
    if (isolatedRunner) {
      throw new PluginExecutionError({
        code: PLUGIN_SYNC_CALL_UNSUPPORTED,
        pluginName: plugin.name,
        executionMode: isolatedRunner.mode,
      });
    }

    const fn = plugin.instance.methods?.[method];
    if (typeof fn !== 'function') {
      const available = Object.keys(plugin.instance.methods ?? {});
      throw new Error(
        `Plugin "${name}" has no method "${method}". Available: ${available.join(', ')}`,
      );
    }

    return fn(...(args as unknown[])) as RegisteredPluginMethodReturn<P, M>;
  }

  async callPluginAsync<P extends string, M extends RegisteredPluginMethodName<P>>(
    name: P,
    method: M,
    ...args: RegisteredPluginMethodArgs<P, M>
  ): Promise<Awaited<RegisteredPluginMethodReturn<P, M>>> {
    let plugin = this.nameMap.get(name);
    if (!plugin?.instance || plugin.status !== PluginStatus.Running) {
      const registered = this.resolveUniqueRegisteredPluginByName(name);
      if (!registered) {
        throw new Error(`Plugin "${name}" is not loaded`);
      }
      const callerStack = this.activationStackStorage.getStore() ?? [];
      this.assertNoDynamicActivationCycle(name, callerStack);
      const ctx = this.requireActivationContext(
        undefined,
        `callPluginAsync:${name}.${method}`,
        name,
      );
      await this.load(registered.path, ctx);
      plugin = this.nameMap.get(name);
      if (!plugin?.instance || plugin.status !== PluginStatus.Running) {
        throw new Error(`Plugin "${name}" is not loaded`);
      }
    }

    const isolatedRunner = this.isolatedRunners.get(plugin);
    if (isolatedRunner) {
      const result = await isolatedRunner.request('call-method', {
        method,
        args: args as unknown[],
      });
      return result as Awaited<RegisteredPluginMethodReturn<P, M>>;
    }

    const result = await this.callPlugin(name, method, ...args);
    return result as Awaited<RegisteredPluginMethodReturn<P, M>>;
  }

  assertContributionAllowed(
    kind: PluginContributionKind,
    targetOwner: string,
    registrantOwner: string,
    identifier: string,
    methods: string[] | undefined,
    callerPolicyOverride: PluginContributionPolicy | undefined,
  ): void {
    const targetInfo = this.getInfo(targetOwner);
    const policyOverride =
      targetOwner === registrantOwner
        ? (callerPolicyOverride ?? this.activeContributionPolicies.get(targetOwner))
        : this.activeContributionPolicies.get(targetOwner);
    const effectivePolicy = this.resolveEffectivePolicyForInfo(targetInfo, policyOverride);
    if (effectivePolicy !== 'strict') {
      return;
    }

    const targetContribute = targetInfo?.contribute;
    if (kind === 'message.request') {
      const reqMap = targetContribute?.message?.request;
      if (!reqMap || !Object.prototype.hasOwnProperty.call(reqMap, identifier)) {
        throw new PluginUndeclaredContributionError({
          pluginName: targetOwner,
          registrantPluginName: registrantOwner,
          kind,
          identifier,
        });
      }
      const declaredMethods = reqMap[identifier];
      if (
        methods &&
        methods.length > 0 &&
        (!Array.isArray(declaredMethods) || methods.some((m) => !declaredMethods.includes(m)))
      ) {
        throw new PluginUndeclaredContributionError({
          pluginName: targetOwner,
          registrantPluginName: registrantOwner,
          kind,
          identifier,
        });
      }
      return;
    }

    if (kind === 'message.broadcast') {
      const bcastMap = targetContribute?.message?.broadcast;
      if (!bcastMap || !Object.prototype.hasOwnProperty.call(bcastMap, identifier)) {
        throw new PluginUndeclaredContributionError({
          pluginName: targetOwner,
          registrantPluginName: registrantOwner,
          kind,
          identifier,
        });
      }
      const declaredMethods = bcastMap[identifier];
      if (
        methods &&
        methods.length > 0 &&
        (!Array.isArray(declaredMethods) || methods.some((m) => !declaredMethods.includes(m)))
      ) {
        throw new PluginUndeclaredContributionError({
          pluginName: targetOwner,
          registrantPluginName: registrantOwner,
          kind,
          identifier,
        });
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
      throw new PluginUndeclaredContributionError({
        pluginName: targetOwner,
        registrantPluginName: registrantOwner,
        kind,
        identifier,
      });
    }
  }

  private validateLoadOptions(options: PluginLoadOptions): number {
    const timeoutMs = this.resolveTimeoutMs(options.timeoutMs);
    validateContributionPolicy(options.contributionPolicy, 'contributionPolicy');
    validateExecutionMode(options.executionMode, 'executionMode');
    return timeoutMs;
  }

  private resolveExecutionMode(info: PluginInfo, options: PluginLoadOptions): PluginExecutionMode {
    return (
      options.executionMode ??
      this.executionPolicy?.byKind?.[info.kind] ??
      this.executionPolicy?.defaultMode ??
      'in-process'
    );
  }

  private resolveEffectivePolicyForInfo(
    info: PluginInfo | undefined,
    callPolicyOverride: PluginContributionPolicy | undefined,
  ): PluginContributionPolicy {
    return (
      callPolicyOverride ??
      this.defaultContributionPolicy ??
      (info?.definitionFormat === 'esm' ? 'strict' : 'permissive')
    );
  }

  private matchesStaticMessageRequest(info: PluginInfo, routeName: string): boolean {
    const hasRoute = Boolean(
      info.contribute?.message?.request &&
      Object.prototype.hasOwnProperty.call(info.contribute.message.request, routeName),
    );
    const hasEvent = Boolean(info.activationEvents?.includes(`onMessage:${routeName}`));
    return hasRoute || hasEvent;
  }

  private matchesStaticBroadcast(info: PluginInfo, topic: string): boolean {
    const hasTopic = Boolean(
      info.contribute?.message?.broadcast &&
      Object.prototype.hasOwnProperty.call(info.contribute.message.broadcast, topic),
    );
    const hasEvent = Boolean(info.activationEvents?.includes(`onBroadcast:${topic}`));
    return hasTopic || hasEvent;
  }

  private matchesStaticPanel(info: PluginInfo, panelId: string, shortName: string): boolean {
    const panelMap = info.contribute?.panel;
    const hasPanel =
      Boolean(panelMap) &&
      (Object.prototype.hasOwnProperty.call(panelMap, shortName) ||
        Object.prototype.hasOwnProperty.call(panelMap, panelId));
    const hasEvent = Boolean(
      info.activationEvents?.includes(`onPanel:${shortName}`) ||
      info.activationEvents?.includes(`onPanel:${panelId}`),
    );
    return hasPanel || hasEvent;
  }

  private requireActivationContext(
    overrideOptions: PluginLoadOptions | undefined,
    trigger: string,
    pluginName?: string,
  ): PluginLoadOptions {
    const context = overrideOptions ?? this.activationContext;
    if (!context) {
      throw new PluginActivationError({
        trigger,
        ...(pluginName !== undefined ? { pluginName } : {}),
      });
    }
    return context;
  }

  private resolveUniqueRegisteredPluginByName(pluginName: string): Plugin | undefined {
    const candidates = Array.from(this.pathMap.values()).filter(
      (plugin) => plugin.name === pluginName,
    );
    if (candidates.length === 0) return undefined;
    if (candidates.length > 1) {
      throw new PluginDependencyError({
        pluginName,
        dependencyName: pluginName,
        reason: 'AMBIGUOUS_DEPENDENCY_REGISTRATION',
      });
    }
    return candidates[0];
  }

  private assertNoDynamicActivationCycle(
    targetPluginName: string,
    callerStack: readonly string[],
  ): void {
    if (this.nameMap.get(targetPluginName)?.status === PluginStatus.Running) {
      return;
    }
    if (callerStack.includes(targetPluginName)) {
      const startIndex = callerStack.indexOf(targetPluginName);
      const cycle = [...callerStack.slice(startIndex), targetPluginName];
      throw new PluginDependencyError({
        pluginName: cycle[0]!,
        reason: 'DEPENDENCY_CYCLE',
        dependencyName: targetPluginName,
        cycle,
      });
    }

    const immediateCaller = callerStack.at(-1);
    if (immediateCaller !== undefined) {
      const waitPath = this.findWaitGraphPath(targetPluginName, immediateCaller);
      if (waitPath) {
        const cycle = [immediateCaller, ...waitPath];
        throw new PluginDependencyError({
          pluginName: immediateCaller,
          reason: 'DEPENDENCY_CYCLE',
          dependencyName: targetPluginName,
          cycle,
        });
      }
    }
  }

  private findWaitGraphPath(fromPlugin: string, goalPlugin: string): string[] | undefined {
    const visited = new Set<string>([fromPlugin]);
    const queue: Array<{ readonly node: string; readonly path: string[] }> = [
      { node: fromPlugin, path: [fromPlugin] },
    ];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.node === goalPlugin) {
        return current.path;
      }
      const nextTargets = this.activationWaitGraph.get(current.node);
      if (!nextTargets) continue;
      for (const next of nextTargets) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push({ node: next, path: [...current.path, next] });
        }
      }
    }
    return undefined;
  }

  private addWaitEdge(caller: string | undefined, target: string): () => void {
    if (!caller || caller === target) {
      return () => undefined;
    }
    let targets = this.activationWaitGraph.get(caller);
    if (!targets) {
      targets = new Set<string>();
      this.activationWaitGraph.set(caller, targets);
    }
    targets.add(target);
    return () => {
      const set = this.activationWaitGraph.get(caller);
      if (!set) return;
      set.delete(target);
      if (set.size === 0) {
        this.activationWaitGraph.delete(caller);
      }
    };
  }

  private planLoadLayers(
    rawRootPaths: readonly string[],
    runtimeInput: PluginLoadOptions,
  ): Plugin[][] {
    const uniquePaths = [...new Set(rawRootPaths.map((p) => path.resolve(p)))];
    const explicitByName = new Map<string, Plugin>();

    for (const absPath of uniquePaths) {
      const registered = this.pathMap.get(absPath);
      if (!registered) {
        throw new Error(`Plugin at ${absPath} is not registered`);
      }
      const duplicate = explicitByName.get(registered.name);
      if (duplicate && duplicate.path !== absPath) {
        throw new PluginDependencyError({
          pluginName: registered.name,
          dependencyName: registered.name,
          reason: 'AMBIGUOUS_DEPENDENCY_REGISTRATION',
        });
      }
      explicitByName.set(registered.name, registered);
    }

    const plannedNodes = new Map<string, Plugin>();
    for (const [name, plugin] of explicitByName.entries()) {
      plannedNodes.set(name, plugin);
    }

    const visitingStack: string[] = [];
    const visitingSet = new Set<string>();
    const visited = new Set<string>();

    const resolveDependencyTarget = (
      requester: Plugin,
      depName: string,
      range: string,
    ):
      | { readonly kind: 'running'; readonly plugin: Plugin }
      | { readonly kind: 'planned'; readonly plugin: Plugin } => {
      const explicitTarget = explicitByName.get(depName);
      if (explicitTarget) {
        if (!semver.satisfies(explicitTarget.info.version, range)) {
          throw new PluginDependencyError({
            pluginName: requester.name,
            reason: 'VERSION_MISMATCH',
            dependencyName: depName,
            requiredRange: range,
            actualVersion: explicitTarget.info.version,
          });
        }
        return { kind: 'planned', plugin: explicitTarget };
      }

      const running = this.nameMap.get(depName);
      if (running && running.status === PluginStatus.Running) {
        if (!semver.satisfies(running.info.version, range)) {
          throw new PluginDependencyError({
            pluginName: requester.name,
            reason: 'VERSION_MISMATCH',
            dependencyName: depName,
            requiredRange: range,
            actualVersion: running.info.version,
          });
        }
        return { kind: 'running', plugin: running };
      }

      const existingPlanned = plannedNodes.get(depName);
      if (existingPlanned) {
        if (!semver.satisfies(existingPlanned.info.version, range)) {
          throw new PluginDependencyError({
            pluginName: requester.name,
            reason: 'VERSION_MISMATCH',
            dependencyName: depName,
            requiredRange: range,
            actualVersion: existingPlanned.info.version,
          });
        }
        return { kind: 'planned', plugin: existingPlanned };
      }

      const candidates = Array.from(this.pathMap.values()).filter(
        (candidate) => candidate.name === depName,
      );
      if (candidates.length === 0) {
        throw new PluginDependencyError({
          pluginName: requester.name,
          reason: 'MISSING_DEPENDENCY',
          dependencyName: depName,
          requiredRange: range,
        });
      }

      const matching = candidates.filter((candidate) =>
        semver.satisfies(candidate.info.version, range),
      );
      if (matching.length === 0) {
        throw new PluginDependencyError({
          pluginName: requester.name,
          reason: 'VERSION_MISMATCH',
          dependencyName: depName,
          requiredRange: range,
          actualVersion: candidates[0]!.info.version,
        });
      }
      if (matching.length > 1) {
        throw new PluginDependencyError({
          pluginName: requester.name,
          reason: 'AMBIGUOUS_DEPENDENCY_REGISTRATION',
          dependencyName: depName,
          requiredRange: range,
        });
      }

      const chosen = matching[0]!;
      plannedNodes.set(depName, chosen);
      return { kind: 'planned', plugin: chosen };
    };

    const visit = (plugin: Plugin): void => {
      visitingStack.push(plugin.name);
      visitingSet.add(plugin.name);

      const deps = plugin.info.pluginDependencies ?? {};
      for (const [depName, range] of Object.entries(deps)) {
        const resolved = resolveDependencyTarget(plugin, depName, range);
        if (visitingSet.has(depName)) {
          const cycleStart = visitingStack.indexOf(depName);
          const cycle = [...visitingStack.slice(cycleStart), depName];
          throw new PluginDependencyError({
            pluginName: cycle[0]!,
            reason: 'DEPENDENCY_CYCLE',
            dependencyName: depName,
            cycle,
          });
        }
        if (resolved.kind === 'planned' && !visited.has(depName)) {
          visit(resolved.plugin);
        }
      }

      visitingStack.pop();
      visitingSet.delete(plugin.name);
      visited.add(plugin.name);
    };

    for (const rootPlugin of explicitByName.values()) {
      if (!visited.has(rootPlugin.name)) {
        visit(rootPlugin);
      }
    }

    // Verify hot-replacement compatibility with active external dependents that remain Running
    for (const [name, nextPlugin] of plannedNodes.entries()) {
      const currentRunning = this.nameMap.get(name);
      const nextMode = this.resolveExecutionMode(nextPlugin.info, runtimeInput);
      const nextCtx = toLoadContextKey(nextPlugin.path, runtimeInput, nextMode);
      const existingCtx = this.loadedContexts.get(name);
      const isReplacing =
        currentRunning !== undefined && (!existingCtx || !isSameLoadContext(existingCtx, nextCtx));

      if (isReplacing && currentRunning.path !== nextPlugin.path) {
        for (const [otherName, otherRunning] of this.nameMap.entries()) {
          if (
            otherName === name ||
            otherRunning.status !== PluginStatus.Running ||
            plannedNodes.has(otherName)
          ) {
            continue;
          }
          const requiredRange = otherRunning.info.pluginDependencies?.[name];
          if (
            requiredRange !== undefined &&
            !semver.satisfies(nextPlugin.info.version, requiredRange)
          ) {
            throw new PluginDependencyError({
              pluginName: otherName,
              reason: 'VERSION_MISMATCH',
              dependencyName: name,
              requiredRange,
              actualVersion: nextPlugin.info.version,
            });
          }
        }
      }
    }

    // Partition plannedNodes into bottom-up topological layers L_0, L_1, ...
    const layers: Plugin[][] = [];
    const remaining = new Set<string>(plannedNodes.keys());
    while (remaining.size > 0) {
      const currentLayerNames = [...remaining].filter((name) => {
        const node = plannedNodes.get(name)!;
        const deps = Object.keys(node.info.pluginDependencies ?? {});
        return deps.every((dep) => !remaining.has(dep));
      });
      layers.push(currentLayerNames.map((name) => plannedNodes.get(name)!));
      for (const name of currentLayerNames) {
        remaining.delete(name);
      }
    }

    return layers;
  }

  private async executeLoadLayers(
    layers: readonly (readonly Plugin[])[],
    runtimeInput: PluginLoadOptions,
    timeoutMs: number,
    callerStack: readonly string[],
  ): Promise<void> {
    for (const layer of layers) {
      const results = await Promise.allSettled(
        layer.map((node) =>
          this.enqueueSingleLoad(node.path, runtimeInput, timeoutMs, callerStack),
        ),
      );
      const rejected = results.filter(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      if (rejected.length === 1) {
        throw rejected[0]!.reason;
      }
      if (rejected.length > 1) {
        throw new AggregateError(
          rejected.map((result) => result.reason),
          'Failed to load plugin topological layer',
        );
      }
    }
  }

  private enqueueSingleLoad(
    absPath: string,
    runtimeInput: PluginLoadOptions,
    timeoutMs: number,
    callerStack: readonly string[],
  ): Promise<void> {
    const registeredPlugin = this.pathMap.get(absPath);
    if (!registeredPlugin) {
      return Promise.reject(new Error(`Plugin at ${absPath} is not registered`));
    }
    const executionMode = this.resolveExecutionMode(registeredPlugin.info, runtimeInput);
    const loadContext = toLoadContextKey(absPath, runtimeInput, executionMode);
    const immediateCaller = callerStack.at(-1);
    const removeWait = this.addWaitEdge(immediateCaller, registeredPlugin.name);

    const promise = this.enqueueTask(registeredPlugin.name, 'load', absPath, loadContext, () =>
      this.executeLoad(absPath, runtimeInput, loadContext, timeoutMs, callerStack),
    );
    void promise.then(removeWait, removeWait);
    return promise;
  }

  private collectReverseDependentClosure(targetPlugin: Plugin): Plugin[] {
    const closure = new Map<string, Plugin>([[targetPlugin.name, targetPlugin]]);
    const queue: string[] = [targetPlugin.name];
    while (queue.length > 0) {
      const currentName = queue.shift()!;
      for (const candidate of this.nameMap.values()) {
        if (
          candidate.status === PluginStatus.Running &&
          !closure.has(candidate.name) &&
          candidate.info.pluginDependencies?.[currentName] !== undefined
        ) {
          closure.set(candidate.name, candidate);
          queue.push(candidate.name);
        }
      }
    }
    return [...closure.values()];
  }

  private buildReverseTopologicalLayers(plugins: readonly Plugin[]): Plugin[][] {
    const byName = new Map<string, Plugin>(plugins.map((plugin) => [plugin.name, plugin]));
    const remaining = new Set<string>(byName.keys());
    const layers: Plugin[][] = [];

    while (remaining.size > 0) {
      // Leaves with zero remaining active dependents go first (top-down)
      const leafNames = [...remaining].filter((candidateName) => {
        for (const otherName of remaining) {
          if (otherName === candidateName) continue;
          const other = byName.get(otherName)!;
          if (other.info.pluginDependencies?.[candidateName] !== undefined) {
            return false;
          }
        }
        return true;
      });

      const selected = leafNames.length > 0 ? leafNames : [[...remaining][0]!];
      layers.push(selected.map((name) => byName.get(name)!));
      for (const name of selected) {
        remaining.delete(name);
      }
    }

    return layers;
  }

  private async executeUnloadLayers(
    layers: readonly (readonly Plugin[])[],
    timeoutMs: number,
  ): Promise<void> {
    const errors: unknown[] = [];
    for (const layer of layers) {
      const results = await Promise.allSettled(
        layer.map((plugin) =>
          this.enqueueTask(plugin.name, 'unload', plugin.path, undefined, () =>
            this.performUnload(plugin.path, timeoutMs, false),
          ),
        ),
      );
      for (const result of results) {
        if (result.status === 'rejected') {
          errors.push(result.reason);
        }
      }
    }
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, 'Cascading plugin unload encountered errors');
    }
  }

  private getActiveDirectDependents(targetName: string): Plugin[] {
    const dependents: Plugin[] = [];
    for (const candidate of this.nameMap.values()) {
      if (
        candidate.name !== targetName &&
        candidate.status === PluginStatus.Running &&
        candidate.info.pluginDependencies?.[targetName] !== undefined
      ) {
        dependents.push(candidate);
      }
    }
    return dependents;
  }

  private buildRegistrySnapshot(extraPolicyEntry?: {
    readonly name: string;
    readonly policy: PluginContributionPolicy;
  }): IsolatedRegistrySnapshot {
    const infoByName: Record<string, PluginInfo> = {};
    const infoByPath: Record<string, PluginInfo> = {};
    const effectivePolicyByName: Record<string, PluginContributionPolicy> = {};

    for (const [absPath, registered] of this.pathMap.entries()) {
      infoByPath[absPath] = registered.info;
      if (!infoByName[registered.name]) {
        infoByName[registered.name] = registered.info;
      }
      effectivePolicyByName[registered.name] = this.resolveEffectivePolicyForInfo(
        registered.info,
        this.activeContributionPolicies.get(registered.name),
      );
    }
    for (const [name, loaded] of this.nameMap.entries()) {
      infoByName[name] = loaded.info;
      effectivePolicyByName[name] = this.resolveEffectivePolicyForInfo(
        loaded.info,
        this.activeContributionPolicies.get(name),
      );
    }
    if (extraPolicyEntry) {
      effectivePolicyByName[extraPolicyEntry.name] = extraPolicyEntry.policy;
    }

    return {
      loadedNames: this.listLoaded(),
      registeredPaths: this.listRegistered(),
      infoByName,
      infoByPath,
      effectivePolicyByName,
    };
  }

  private broadcastRegistrySnapshot(): void {
    if (this.isolatedRunners.size === 0) return;
    const snapshot = this.buildRegistrySnapshot();
    for (const runner of this.isolatedRunners.values()) {
      runner.sendRegistrySnapshot(snapshot);
    }
  }

  private resolveTimeoutMs(overrideTimeoutMs: number | undefined): number {
    if (overrideTimeoutMs !== undefined) {
      return validateTimeoutMs(overrideTimeoutMs, 'timeoutMs');
    }
    return this.defaultTimeoutMs;
  }

  private enqueueTask(
    pluginName: string,
    kind: 'load' | 'unload',
    absPath: string,
    loadContext: LoadContextKey | undefined,
    run: () => Promise<void>,
  ): Promise<void> {
    let scheduler = this.schedulers.get(pluginName);
    if (!scheduler) {
      scheduler = {
        current: null,
        pending: [],
        processing: false,
      };
      this.schedulers.set(pluginName, scheduler);
    }

    if (kind === 'load' && loadContext) {
      const tail =
        scheduler.pending.length > 0
          ? scheduler.pending[scheduler.pending.length - 1]
          : scheduler.current;
      if (
        tail &&
        tail.kind === 'load' &&
        tail.loadContext &&
        isSameLoadContext(tail.loadContext, loadContext)
      ) {
        return tail.promise;
      }
    }

    let resolveTask!: () => void;
    let rejectTask!: (reason: unknown) => void;
    const promise = new Promise<void>((resolve, reject) => {
      resolveTask = resolve;
      rejectTask = reject;
    });

    const task: PluginQueueTask = {
      kind,
      absPath,
      loadContext,
      run,
      resolve: resolveTask,
      reject: rejectTask,
      promise,
    };

    scheduler.pending.push(task);
    void this.processScheduler(pluginName, scheduler);
    return promise;
  }

  private async processScheduler(pluginName: string, scheduler: PluginScheduler): Promise<void> {
    if (scheduler.processing) return;
    scheduler.processing = true;
    try {
      while (scheduler.pending.length > 0) {
        const next = scheduler.pending.shift();
        if (!next) break;
        scheduler.current = next;
        let failed = false;
        let failureReason: unknown;
        try {
          await next.run();
        } catch (error) {
          failed = true;
          failureReason = error;
        }
        scheduler.current = null;
        if (failed) {
          next.reject(failureReason);
        } else {
          next.resolve();
        }
      }
    } finally {
      scheduler.processing = false;
      if (scheduler.pending.length === 0 && scheduler.current === null) {
        this.schedulers.delete(pluginName);
      }
    }
  }

  private isPathActiveOrTransitioning(pluginName: string, absPath: string): boolean {
    if (this.nameMap.get(pluginName)?.path === absPath) {
      return true;
    }
    for (const transitioning of this.transitioningPlugins) {
      if (transitioning.path === absPath && transitioning.status !== PluginStatus.Idle) {
        return true;
      }
    }
    const scheduler = this.schedulers.get(pluginName);
    if (!scheduler) {
      return false;
    }
    if (scheduler.current?.kind === 'load' && scheduler.current.absPath === absPath) {
      return true;
    }
    return scheduler.pending.some((task) => task.kind === 'load' && task.absPath === absPath);
  }

  private recordObserverAttachment(targetPluginName: string, observerPluginName: string): void {
    let observers = this.attachedObservers.get(targetPluginName);
    if (!observers) {
      observers = new Set<string>();
      this.attachedObservers.set(targetPluginName, observers);
    }
    observers.add(observerPluginName);
  }

  private removeObserverAttachment(targetPluginName: string, observerPluginName: string): void {
    const observers = this.attachedObservers.get(targetPluginName);
    if (!observers) return;
    observers.delete(observerPluginName);
    if (observers.size === 0) {
      this.attachedObservers.delete(targetPluginName);
    }
  }

  private takeAndClearObserverAttachments(pluginName: string): string[] {
    const observers = [...(this.attachedObservers.get(pluginName) ?? [])];
    this.attachedObservers.delete(pluginName);
    for (const [targetName, observerSet] of this.attachedObservers.entries()) {
      observerSet.delete(pluginName);
      if (observerSet.size === 0) {
        this.attachedObservers.delete(targetName);
      }
    }
    return observers;
  }

  private reportPeerError(event: PluginPeerHookErrorEvent): void {
    if (!this.onPeerError) return;
    try {
      const maybePromise = this.onPeerError(event) as unknown;
      if (
        maybePromise &&
        (typeof maybePromise === 'object' || typeof maybePromise === 'function') &&
        'catch' in maybePromise &&
        typeof (maybePromise as Promise<unknown>).catch === 'function'
      ) {
        void (maybePromise as Promise<unknown>).catch(() => undefined);
      }
    } catch {
      // Isolate host observer error callback failures from plugin lifecycle operations.
    }
  }

  private reportPluginCrash(event: PluginCrashEvent): void {
    if (!this.onPluginCrash) return;
    try {
      const maybePromise = this.onPluginCrash(event) as unknown;
      if (
        maybePromise &&
        (typeof maybePromise === 'object' || typeof maybePromise === 'function') &&
        'catch' in maybePromise &&
        typeof (maybePromise as Promise<unknown>).catch === 'function'
      ) {
        void (maybePromise as Promise<unknown>).catch(() => undefined);
      }
    } catch {
      // Isolate host crash callback errors from runtime crash cleanup.
    }
  }

  private async executeLoad(
    absPath: string,
    runtimeInput: PluginLoadOptions,
    loadContext: LoadContextKey,
    timeoutMs: number,
    callerStack: readonly string[],
  ): Promise<void> {
    const registeredPlugin = this.pathMap.get(absPath);
    if (!registeredPlugin) {
      throw new Error(`Plugin at ${absPath} is not registered`);
    }

    const existing = this.nameMap.get(registeredPlugin.name);
    const existingContext = this.loadedContexts.get(registeredPlugin.name);
    if (
      existing &&
      existing.status === PluginStatus.Running &&
      existingContext &&
      isSameLoadContext(existingContext, loadContext)
    ) {
      return;
    }
    if (existing) {
      await this.performUnload(existing.path, timeoutMs, false);
    }

    const plugin = new Plugin(
      registeredPlugin.info.contribute
        ? {
            ...registeredPlugin.info,
            contribute: JSON.parse(
              JSON.stringify(registeredPlugin.info.contribute),
            ) as ContributeData,
          }
        : { ...registeredPlugin.info },
    );
    plugin.status = PluginStatus.Loading;
    this.transitioningPlugins.add(plugin);

    const effectivePolicy = this.resolveEffectivePolicyForInfo(
      registeredPlugin.info,
      runtimeInput.contributionPolicy,
    );
    this.activeContributionPolicies.set(plugin.name, effectivePolicy);

    const nextActivationStack = Object.freeze([...callerStack, plugin.name]);

    try {
      let entryPath: string;
      let runtimePaths: PluginPaths;
      try {
        entryPath = resolveLoadEntryPath(absPath, registeredPlugin.info.entry);
        runtimePaths = await createPluginPaths({
          roots: runtimeInput.paths.roots,
          owner: registeredPlugin.name,
          legacyDataDirectories: runtimeInput.paths.legacyDataDirectories,
        });
      } catch (prepError) {
        this.activeContributionPolicies.delete(plugin.name);
        plugin.status = PluginStatus.Idle;
        throw prepError;
      }

      const credentialLease =
        runtimeInput.scope === 'session' &&
        registeredPlugin.info.capabilities?.includes('credentials') &&
        runtimeInput.credentials
          ? createRevocableCredentialVault(runtimeInput.credentials)
          : undefined;

      let isolatedRunner: IsolatedPluginRunner | undefined;
      const runtimeController = new RuntimeLifecycleController(
        registeredPlugin.name,
        () => this.allocateDisposableSeq(),
        (fenceState) => {
          isolatedRunner?.sendFenceState(fenceState);
        },
      );
      this.runtimeControllers.set(plugin, runtimeController);

      const lifecycleRuntime =
        runtimeInput.scope === 'application'
          ? createApplicationPluginRuntime(
              this,
              runtimeInput.host,
              registeredPlugin.name,
              runtimePaths,
              runtimeController,
              this.resourceLedger,
              this.delegateOwners,
              runtimeInput.contributionPolicy,
            )
          : createPluginRuntime(
              this,
              runtimeInput.host,
              registeredPlugin.name,
              runtimePaths,
              runtimeController,
              this.resourceLedger,
              this.delegateOwners,
              runtimeInput.contributionPolicy,
              credentialLease?.facade,
            );
      Object.freeze(lifecycleRuntime);

      const definitionFormat: PluginDefinitionFormat =
        registeredPlugin.info.definitionFormat ?? 'legacy-bridge';
      const executionMode = loadContext.executionMode;

      let definition: NonNullable<LoadedPluginModule['definition']> | undefined;

      if (executionMode === 'in-process') {
        try {
          definition = await this.activationStackStorage.run(nextActivationStack, async () =>
            this.importInProcessPlugin(
              registeredPlugin.name,
              entryPath,
              definitionFormat,
              runtimeInput.scope,
              timeoutMs,
            ),
          );
        } catch (importError) {
          this.activeContributionPolicies.delete(plugin.name);
          await this.cleanupAbortedImport(
            plugin,
            runtimeController,
            undefined,
            credentialLease,
            timeoutMs,
          );
          throw importError;
        }
      } else {
        try {
          const isolatedPaths: PluginPaths =
            executionMode === 'process'
              ? Object.freeze({
                  data: realpathSync(runtimePaths.data),
                  cache: realpathSync(runtimePaths.cache),
                  temp: realpathSync(runtimePaths.temp),
                  legacyData: Object.freeze(
                    runtimePaths.legacyData.map((d) => (existsSync(d) ? realpathSync(d) : d)),
                  ),
                })
              : runtimePaths;

          isolatedRunner = new IsolatedPluginRunner({
            mode: executionMode,
            pluginName: registeredPlugin.name,
            pluginPath: absPath,
            runtimePaths: isolatedPaths,
            workerLimits: toWorkerResourceLimits(
              this.executionPolicy?.workerLimits,
              runtimeInput.workerLimits,
            ),
            baseSandbox: this.executionPolicy?.processSandbox,
            callSandbox: runtimeInput.processSandbox,
            onGuestAction: (action, payload) =>
              this.activationStackStorage.run(nextActivationStack, () =>
                this.dispatchIsolatedGuestAction(
                  isolatedRunner!,
                  lifecycleRuntime,
                  runtimeInput,
                  action,
                  payload,
                ),
              ),
            onUnexpectedExit: (exitCode, signal, crashError) => {
              void this.enqueueTask(plugin.name, 'unload', plugin.path, undefined, () =>
                this.handleIsolatedCrash(plugin, isolatedRunner!, exitCode, signal, crashError),
              );
            },
          });
          this.isolatedRunners.set(plugin, isolatedRunner);

          const initPayload: IsolatedInitPayload = {
            pluginName: registeredPlugin.name,
            entryPath: executionMode === 'process' ? realpathSync(entryPath) : entryPath,
            definitionFormat,
            scope: runtimeInput.scope,
            ...(runtimeInput.scope === 'session' ? { sessionId: runtimeInput.host.sessionId } : {}),
            ...(runtimeInput.scope === 'application'
              ? { hostMode: runtimeInput.host.host.mode }
              : {}),
            hasCredentials: Boolean(credentialLease),
            paths: isolatedPaths,
            executionMode,
            delegateOwners: this.delegateOwners,
            snapshot: this.buildRegistrySnapshot({
              name: registeredPlugin.name,
              policy: effectivePolicy,
            }),
          };

          const importMeta = await isolatedRunner.requestWithTimeout<IsolatedImportResult>(
            'init-and-import',
            initPayload,
            {
              timeoutMs,
              pluginName: registeredPlugin.name,
              phase: 'import',
            },
          );

          const runnerRef = isolatedRunner;
          definition = {
            lifecycle: {
              ...(importMeta.hasLoad
                ? {
                    load: async () => {
                      await runnerRef.request('lifecycle-load');
                    },
                  }
                : {}),
              ...(importMeta.hasAttach
                ? {
                    attach: async (peerName: string, contribute: ContributeData) => {
                      await runnerRef.request('lifecycle-attach', { peerName, contribute });
                    },
                  }
                : {}),
              ...(importMeta.hasUnload
                ? {
                    unload: async () => {
                      await runnerRef.request('lifecycle-unload');
                    },
                  }
                : {}),
              ...(importMeta.hasDetach
                ? {
                    detach: async (targetPluginName: string) => {
                      await runnerRef.request('lifecycle-detach', { targetPluginName });
                    },
                  }
                : {}),
            },
            methods: Object.fromEntries(
              importMeta.methodNames.map((methodName) => [
                methodName,
                (...args: unknown[]) =>
                  runnerRef.request('call-method', { method: methodName, args }),
              ]),
            ),
          };
        } catch (importError) {
          this.activeContributionPolicies.delete(plugin.name);
          await this.cleanupAbortedImport(
            plugin,
            runtimeController,
            isolatedRunner,
            credentialLease,
            timeoutMs,
          );
          throw importError;
        }
      }

      plugin.instance = {
        definition,
        methods: (definition.methods ?? {}) as Record<string, (...args: unknown[]) => unknown>,
      };

      let readyPeers: Plugin[] = [];
      const selfAttachedTargets: string[] = [];
      try {
        await this.activationStackStorage.run(nextActivationStack, async () => {
          if (definition.lifecycle?.load) {
            const selfLifecycle = definition.lifecycle;
            try {
              await runWithTimeout(() => selfLifecycle.load!(lifecycleRuntime), {
                timeoutMs,
                pluginName: plugin.name,
                phase: 'load',
              });
            } catch (err) {
              if (err instanceof PluginLifecycleTimeoutError && isolatedRunner) {
                await isolatedRunner.forceTerminate();
              }
              throw err;
            }
          }

          readyPeers = Array.from(this.nameMap.values()).filter(
            (peer) => peer.name !== plugin.name && peer.status === PluginStatus.Running,
          );

          if (definition.lifecycle?.attach) {
            const selfLifecycle = definition.lifecycle;
            for (const peer of readyPeers) {
              if (
                peer.status !== PluginStatus.Running ||
                this.nameMap.get(peer.name) !== peer ||
                !peer.contribute
              ) {
                continue;
              }
              const peerContribute = peer.contribute;
              try {
                await runWithTimeout(() => selfLifecycle.attach!(peer.name, peerContribute), {
                  timeoutMs,
                  pluginName: plugin.name,
                  phase: 'attach',
                  peerPluginName: peer.name,
                });
              } catch (err) {
                if (err instanceof PluginLifecycleTimeoutError && isolatedRunner) {
                  await isolatedRunner.forceTerminate();
                }
                throw err;
              }
              this.recordObserverAttachment(peer.name, plugin.name);
              selfAttachedTargets.push(peer.name);
            }
          }
        });
      } catch (loadError) {
        this.activeContributionPolicies.delete(plugin.name);
        try {
          await this.rollbackFailedActivation(
            plugin,
            definition,
            runtimeController,
            isolatedRunner,
            credentialLease,
            selfAttachedTargets,
            timeoutMs,
          );
        } catch (cleanupError) {
          throw new AggregateError(
            [loadError, cleanupError],
            `Plugin "${plugin.name}" load and cleanup failed`,
            { cause: cleanupError },
          );
        }
        throw loadError;
      }

      plugin.status = PluginStatus.Running;
      this.nameMap.set(plugin.name, plugin);
      this.loadedContexts.set(plugin.name, loadContext);
      if (credentialLease) {
        this.credentialRevokers.set(plugin.path, credentialLease.revokeAndDrain);
      }
      this.broadcastRegistrySnapshot();

      if (plugin.contribute) {
        const ownContribute = plugin.contribute;
        for (const peer of readyPeers) {
          if (
            peer.status !== PluginStatus.Running ||
            this.nameMap.get(peer.name) !== peer ||
            !peer.instance?.definition?.lifecycle?.attach
          ) {
            continue;
          }
          try {
            const peerLifecycle = peer.instance.definition.lifecycle;
            const peerRunner = this.isolatedRunners.get(peer);
            try {
              await runWithTimeout(() => peerLifecycle.attach!(plugin.name, ownContribute), {
                timeoutMs,
                pluginName: peer.name,
                phase: 'attach',
                peerPluginName: plugin.name,
              });
            } catch (err) {
              if (err instanceof PluginLifecycleTimeoutError && peerRunner) {
                await peerRunner.forceTerminate();
              }
              throw err;
            }
            if (
              this.nameMap.get(plugin.name) === plugin &&
              this.nameMap.get(peer.name) === peer &&
              peer.status === PluginStatus.Running
            ) {
              this.recordObserverAttachment(plugin.name, peer.name);
            }
          } catch (peerError) {
            this.reportPeerError({
              hook: 'attach',
              peerPlugin: peer.name,
              targetPlugin: plugin.name,
              error: peerError,
            });
            await this.sweepDelegatedResources(plugin.name, timeoutMs, peer.name);
          }
        }
      }
    } finally {
      this.transitioningPlugins.delete(plugin);
    }
  }

  private async importInProcessPlugin(
    pluginName: string,
    entryPath: string,
    definitionFormat: PluginDefinitionFormat,
    expectedScope: 'session' | 'application',
    timeoutMs: number,
  ): Promise<NonNullable<LoadedPluginModule['definition']>> {
    let capturedDefinition: NonNullable<LoadedPluginModule['definition']> | undefined;

    if (definitionFormat === 'esm') {
      importNonce += 1;
      const moduleNamespace = (await runWithTimeout(
        () => import(pathToFileURL(entryPath).href + `?t=${Date.now()}-${importNonce}`),
        {
          timeoutMs,
          pluginName,
          phase: 'import',
        },
      )) as { default?: unknown };

      if (!isValidPluginDefinitionObject(moduleNamespace?.default)) {
        throw new Error(
          `Plugin "${pluginName}" must export a plugin definition as its default ESM export`,
        );
      }
      capturedDefinition = moduleNamespace.default;
    } else {
      let definedViaBridge = false;
      let moduleNamespace: { default?: unknown } | undefined;

      await withPluginDefinitionLock(async () => {
        const globalScope = globalThis as typeof globalThis & {
          editor?: PluginDefinitionBridge;
        };
        const previousEditorDescriptor = Object.getOwnPropertyDescriptor(globalScope, 'editor');
        if (previousEditorDescriptor && !previousEditorDescriptor.configurable) {
          throw new Error(
            'Cannot safely install plugin definition bridge: globalThis.editor is non-configurable',
          );
        }

        const fencedBridge = createFencedPluginDefinitionBridge((nextDefinition) => {
          if (definedViaBridge) {
            throw new Error(`Plugin "${pluginName}" called editor.plugin.define() more than once`);
          }
          definedViaBridge = true;
          capturedDefinition = nextDefinition;
        });
        Object.defineProperty(globalScope, 'editor', {
          value: fencedBridge.bridge,
          writable: false,
          configurable: true,
          enumerable: previousEditorDescriptor?.enumerable ?? false,
        });

        try {
          importNonce += 1;
          moduleNamespace = (await runWithTimeout(
            () => import(pathToFileURL(entryPath).href + `?t=${Date.now()}-${importNonce}`),
            {
              timeoutMs,
              pluginName,
              phase: 'import',
            },
          )) as { default?: unknown };
        } finally {
          fencedBridge.close();
          if (previousEditorDescriptor) {
            Object.defineProperty(globalScope, 'editor', previousEditorDescriptor);
          } else {
            Reflect.deleteProperty(globalScope, 'editor');
          }
        }
      });

      if (definedViaBridge) {
        if (
          moduleNamespace?.default !== undefined &&
          moduleNamespace.default !== capturedDefinition
        ) {
          throw new Error(
            `Plugin "${pluginName}" cannot both call editor.plugin.define() and export a different default definition`,
          );
        }
        if (!capturedDefinition) {
          throw new Error(`Plugin "${pluginName}" did not call editor.plugin.define()`);
        }
      } else if (moduleNamespace?.default !== undefined) {
        if (!isValidPluginDefinitionObject(moduleNamespace.default)) {
          throw new Error(`Plugin "${pluginName}" must export a valid plugin definition object`);
        }
        capturedDefinition = moduleNamespace.default;
      } else {
        throw new Error(`Plugin "${pluginName}" did not call editor.plugin.define()`);
      }
    }

    if (capturedDefinition.scope !== undefined && capturedDefinition.scope !== expectedScope) {
      throw new Error(
        `Plugin "${pluginName}" is declared for "${capturedDefinition.scope}" scope and cannot be loaded in "${expectedScope}" scope`,
      );
    }

    return capturedDefinition;
  }

  private async dispatchIsolatedGuestAction(
    runner: IsolatedPluginRunner,
    lifecycleRuntime: PluginRuntime | ApplicationPluginRuntime,
    runtimeInput: PluginLoadOptions,
    action: string,
    rawPayload: unknown,
  ): Promise<unknown> {
    const payload = (rawPayload ?? {}) as Record<string, unknown>;

    switch (action) {
      case 'onDispose.register': {
        const disposeId = payload.disposeId as number;
        const cancel = lifecycleRuntime.onDispose(async () => {
          if (runner.isTerminated) return;
          await runner.request('invoke-disposable', { disposeId });
        });
        runner.registerRemoteDisposeCancel(disposeId, cancel);
        return undefined;
      }
      case 'onDispose.cancel': {
        runner.cancelRemoteDispose(payload.disposeId as number);
        return undefined;
      }
      case 'plugin.callPluginAsync': {
        return await lifecycleRuntime.plugin.callPluginAsync(
          payload.name as string,
          payload.method as string,
          ...((payload.args as unknown[] | undefined) ?? []),
        );
      }
      case 'application.request': {
        if (runtimeInput.scope !== 'session') {
          throw new Error('application.request is only available in session scope');
        }
        return await (lifecycleRuntime as PluginRuntime).application.request(
          payload.pluginName as string,
          payload.name as string,
          ...((payload.args as unknown[] | undefined) ?? []),
        );
      }
      case 'panel.register': {
        if (runtimeInput.scope !== 'session') {
          throw new Error('panel.register is only available in session scope');
        }
        (lifecycleRuntime as PluginRuntime).panel.register(
          payload.name as string,
          payload.modulePath as string,
          payload.constraints as PluginPanelConstraints | undefined,
        );
        return undefined;
      }
      case 'panel.unregister': {
        if (runtimeInput.scope !== 'session') {
          throw new Error('panel.unregister is only available in session scope');
        }
        (lifecycleRuntime as PluginRuntime).panel.unregister(payload.name as string);
        return undefined;
      }
      case 'panel.getInfo':
        return (lifecycleRuntime as PluginRuntime).panel.getInfo(payload.name as string);
      case 'panel.getRegistration':
        return (lifecycleRuntime as PluginRuntime).panel.getRegistration(payload.name as string);
      case 'panel.list':
        return (lifecycleRuntime as PluginRuntime).panel.list();
      case 'menu.attach': {
        lifecycleRuntime.menu.attach(
          payload.pluginName as string,
          payload.contribute as ContributeData,
        );
        return undefined;
      }
      case 'menu.detach': {
        lifecycleRuntime.menu.detach(payload.pluginName as string);
        return undefined;
      }
      case 'menu.setDefaults': {
        (lifecycleRuntime as PluginRuntime).menu.setDefaults(payload.items as readonly unknown[]);
        return undefined;
      }
      case 'menu.clearDefaults': {
        (lifecycleRuntime as PluginRuntime).menu.clearDefaults();
        return undefined;
      }
      case 'menu.reset': {
        (lifecycleRuntime as PluginRuntime).menu.reset();
        return undefined;
      }
      case 'menu.getState':
        return lifecycleRuntime.menu.getState();
      case 'message.registerRequest': {
        const handlerId = payload.handlerId as number;
        lifecycleRuntime.message.registerRequest(
          payload.pluginName as string,
          payload.name as string,
          (...args: unknown[]) => runner.request('invoke-message-handler', { handlerId, args }),
          payload.location as MessageLocation | undefined,
          payload.methods as string[] | undefined,
        );
        return undefined;
      }
      case 'message.registerBroadcast': {
        const handlerId = payload.handlerId as number;
        lifecycleRuntime.message.registerBroadcast(
          payload.pluginName as string,
          payload.topic as string,
          (...args: unknown[]) => runner.request('invoke-message-handler', { handlerId, args }),
          payload.location as MessageLocation | undefined,
          payload.methods as string[] | undefined,
        );
        return undefined;
      }
      case 'message.unregisterRequest': {
        lifecycleRuntime.message.unregisterRequest(
          payload.pluginName as string,
          payload.name as string,
        );
        return undefined;
      }
      case 'message.unregisterBroadcast': {
        lifecycleRuntime.message.unregisterBroadcast(
          payload.pluginName as string,
          payload.topic as string,
        );
        return undefined;
      }
      case 'message.request': {
        return await lifecycleRuntime.message.request(
          payload.pluginName as string,
          payload.name as string,
          ...((payload.args as unknown[] | undefined) ?? []),
        );
      }
      case 'message.broadcast': {
        await lifecycleRuntime.message.broadcast(
          payload.topic as string,
          ...((payload.args as unknown[] | undefined) ?? []),
        );
        return undefined;
      }
      case 'credentials.capability':
        return await (lifecycleRuntime as PluginRuntime).credentials!.capability();
      case 'credentials.available':
        return await (lifecycleRuntime as PluginRuntime).credentials!.available();
      case 'credentials.list':
        return await (lifecycleRuntime as PluginRuntime).credentials!.list();
      case 'credentials.get':
        return await (lifecycleRuntime as PluginRuntime).credentials!.get(payload.id as string);
      case 'credentials.put':
        return await (lifecycleRuntime as PluginRuntime).credentials!.put(
          payload.input as Parameters<PluginCredentialVault['put']>[0],
        );
      case 'credentials.delete':
        await (lifecycleRuntime as PluginRuntime).credentials!.delete(payload.id as string);
        return undefined;
      case 'host.notifications.create':
        return await (lifecycleRuntime as ApplicationPluginRuntime).host.notifications.create(
          payload.input as NotificationInput,
        );
      case 'host.notifications.list':
        return await (lifecycleRuntime as ApplicationPluginRuntime).host.notifications.list();
      case 'host.notifications.markRead':
        return await (lifecycleRuntime as ApplicationPluginRuntime).host.notifications.markRead(
          payload.id as string,
        );
      case 'host.notifications.markAllRead':
        return await (
          lifecycleRuntime as ApplicationPluginRuntime
        ).host.notifications.markAllRead();
      case 'host.notifications.remove':
        await (lifecycleRuntime as ApplicationPluginRuntime).host.notifications.remove(
          payload.id as string,
        );
        return undefined;
      default:
        throw new Error(`Unsupported isolated guest action "${action}"`);
    }
  }

  private allocateDisposableSeq(): number {
    this.nextDisposableSeq += 1;
    return this.nextDisposableSeq;
  }

  private async cleanupAbortedImport(
    plugin: Plugin,
    runtimeController: RuntimeLifecycleController | undefined,
    isolatedRunner: IsolatedPluginRunner | undefined,
    credentialLease: ReturnType<typeof createRevocableCredentialVault> | undefined,
    timeoutMs: number,
  ): Promise<void> {
    runtimeController?.setFenceState('revoked');
    this.runtimeControllers.delete(plugin);
    if (isolatedRunner) {
      this.isolatedRunners.delete(plugin);
      await isolatedRunner.forceTerminate();
    }
    const ignoredErrors: unknown[] = [];
    await this.disposeSelfResources(
      plugin,
      plugin.name,
      runtimeController,
      timeoutMs,
      ignoredErrors,
    );
    try {
      if (credentialLease) {
        await runWithTimeout(() => credentialLease.revokeAndDrain(), {
          timeoutMs,
          pluginName: plugin.name,
          phase: 'credentials-drain',
        });
      }
    } catch {
      // Primary import or missing-define error takes precedence.
    } finally {
      plugin.status = PluginStatus.Idle;
    }
  }

  private async disposeSelfResources(
    plugin: Plugin,
    pluginName: string,
    runtimeController: RuntimeLifecycleController | undefined,
    timeoutMs: number,
    selfErrors: unknown[],
  ): Promise<void> {
    type PendingCleanupItem =
      | { readonly kind: 'ledger'; readonly seq: number; readonly entry: HostResourceLedgerEntry }
      | {
          readonly kind: 'disposable';
          readonly seq: number;
          readonly entry: ScopedDisposableEntry;
        };

    const items: PendingCleanupItem[] = [
      ...this.resourceLedger
        .snapshotForRegistrant(pluginName)
        .map((entry) => ({ kind: 'ledger' as const, seq: entry.seq, entry })),
      ...(runtimeController
        ? runtimeController
            .snapshotActiveDisposables()
            .map((entry) => ({ kind: 'disposable' as const, seq: entry.seq, entry }))
        : []),
    ];

    items.sort((left, right) => right.seq - left.seq);
    const isolatedRunner = this.isolatedRunners.get(plugin);

    for (const item of items) {
      if (item.kind === 'ledger') {
        if (!this.resourceLedger.consumeEntry(item.entry)) continue;
        try {
          await runWithTimeout(() => item.entry.rollback(), {
            timeoutMs,
            pluginName,
            phase: 'dispose',
          });
        } catch (error) {
          selfErrors.push(error);
        }
      } else {
        if (!runtimeController?.consumeDisposable(item.entry)) continue;
        try {
          await runWithTimeout(() => item.entry.cleanup(), {
            timeoutMs,
            pluginName,
            phase: 'dispose',
          });
        } catch (error) {
          if (error instanceof PluginLifecycleTimeoutError && isolatedRunner) {
            await isolatedRunner.forceTerminate();
          }
          selfErrors.push(error);
        }
      }
    }
  }

  private async sweepDelegatedResources(
    targetPluginName: string,
    timeoutMs: number,
    filterRegistrant?: string,
  ): Promise<void> {
    const delegatedEntries = this.resourceLedger
      .snapshotDelegatedForTarget(targetPluginName, filterRegistrant)
      .sort((left, right) => right.seq - left.seq);

    for (const entry of delegatedEntries) {
      if (!this.resourceLedger.consumeEntry(entry)) continue;
      try {
        await runWithTimeout(() => entry.rollback(), {
          timeoutMs,
          pluginName: entry.registrant,
          phase: 'dispose',
          peerPluginName: targetPluginName,
        });
      } catch (disposeError) {
        this.reportPeerError({
          hook: 'dispose',
          peerPlugin: entry.registrant,
          targetPlugin: targetPluginName,
          error: disposeError,
        });
      }
    }
  }

  private async rollbackFailedActivation(
    plugin: Plugin,
    definition: NonNullable<LoadedPluginModule['definition']>,
    runtimeController: RuntimeLifecycleController | undefined,
    isolatedRunner: IsolatedPluginRunner | undefined,
    credentialLease: ReturnType<typeof createRevocableCredentialVault> | undefined,
    selfAttachedTargets: readonly string[],
    timeoutMs: number,
  ): Promise<void> {
    plugin.status = PluginStatus.Unloading;
    runtimeController?.setFenceState('unloading');
    for (const targetName of selfAttachedTargets) {
      this.removeObserverAttachment(targetName, plugin.name);
    }

    const rollbackErrors: unknown[] = [];
    if (credentialLease) {
      try {
        await runWithTimeout(() => credentialLease.revokeAndDrain(), {
          timeoutMs,
          pluginName: plugin.name,
          phase: 'credentials-drain',
        });
      } catch (drainError) {
        rollbackErrors.push(drainError);
      }
    }

    if (definition.lifecycle?.unload && (!isolatedRunner || !isolatedRunner.isTerminated)) {
      const selfLifecycle = definition.lifecycle;
      try {
        await runWithTimeout(() => selfLifecycle.unload!(), {
          timeoutMs,
          pluginName: plugin.name,
          phase: 'unload',
        });
      } catch (unloadError) {
        if (unloadError instanceof PluginLifecycleTimeoutError && isolatedRunner) {
          await isolatedRunner.forceTerminate();
        }
        rollbackErrors.push(unloadError);
      }
    }

    try {
      await this.disposeSelfResources(
        plugin,
        plugin.name,
        runtimeController,
        timeoutMs,
        rollbackErrors,
      );
    } finally {
      runtimeController?.setFenceState('revoked');
      this.runtimeControllers.delete(plugin);
      if (isolatedRunner) {
        this.isolatedRunners.delete(plugin);
        await isolatedRunner.forceTerminate();
      }
    }

    plugin.status = PluginStatus.Idle;
    plugin.instance = null;

    if (rollbackErrors.length === 1) {
      throw rollbackErrors[0];
    }
    if (rollbackErrors.length > 1) {
      throw new AggregateError(rollbackErrors, `Plugin "${plugin.name}" cleanup failed`);
    }
  }

  private async handleIsolatedCrash(
    plugin: Plugin,
    runner: IsolatedPluginRunner,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    crashError: PluginExecutionError,
  ): Promise<void> {
    if (this.nameMap.get(plugin.name) !== plugin || plugin.status === PluginStatus.Idle) {
      return;
    }

    const timeoutMs = this.defaultTimeoutMs;
    const runtimeController = this.runtimeControllers.get(plugin);
    plugin.status = PluginStatus.Unloading;
    runtimeController?.setFenceState('revoked');
    this.runtimeControllers.delete(plugin);
    this.isolatedRunners.delete(plugin);

    const revoker = this.credentialRevokers.get(plugin.path);
    this.credentialRevokers.delete(plugin.path);
    if (revoker) {
      try {
        await runWithTimeout(() => revoker(), {
          timeoutMs,
          pluginName: plugin.name,
          phase: 'credentials-drain',
        });
      } catch {
        // Crash recovery continues best-effort across remaining cleanup steps.
      }
    }

    const ignoredSelfErrors: unknown[] = [];
    await this.disposeSelfResources(
      plugin,
      plugin.name,
      runtimeController,
      timeoutMs,
      ignoredSelfErrors,
    );

    const observers = this.takeAndClearObserverAttachments(plugin.name);
    for (const observerName of observers) {
      const peer = this.nameMap.get(observerName);
      if (
        !peer ||
        peer.status !== PluginStatus.Running ||
        !peer.instance?.definition?.lifecycle?.detach
      ) {
        continue;
      }
      try {
        const peerLifecycle = peer.instance.definition.lifecycle;
        const peerRunner = this.isolatedRunners.get(peer);
        try {
          await runWithTimeout(() => peerLifecycle.detach!(plugin.name), {
            timeoutMs,
            pluginName: peer.name,
            phase: 'detach',
            peerPluginName: plugin.name,
          });
        } catch (err) {
          if (err instanceof PluginLifecycleTimeoutError && peerRunner) {
            await peerRunner.forceTerminate();
          }
          throw err;
        }
      } catch (peerError) {
        this.reportPeerError({
          hook: 'detach',
          peerPlugin: peer.name,
          targetPlugin: plugin.name,
          error: peerError,
        });
      }
    }

    await this.sweepDelegatedResources(plugin.name, timeoutMs);

    this.nameMap.delete(plugin.name);
    this.loadedContexts.delete(plugin.name);
    this.activeContributionPolicies.delete(plugin.name);
    plugin.status = PluginStatus.Idle;
    plugin.instance = null;
    this.broadcastRegistrySnapshot();

    this.reportPluginCrash({
      pluginName: plugin.name,
      pluginPath: plugin.path,
      executionMode: runner.mode,
      exitCode,
      signal,
      error: crashError,
    });
  }

  private async performUnload(
    absPath: string,
    timeoutMs: number,
    enforceDependentGuard: boolean,
  ): Promise<void> {
    const plugin = Array.from(this.nameMap.values()).find(
      (candidate) => candidate.path === absPath,
    );
    if (!plugin || plugin.status !== PluginStatus.Running) return;

    if (enforceDependentGuard) {
      const activeDependents = this.getActiveDirectDependents(plugin.name);
      if (activeDependents.length > 0) {
        throw new PluginDependencyError({
          pluginName: plugin.name,
          reason: 'DEPENDENTS_ACTIVE',
          activeDependents: activeDependents.map((dep) => dep.name),
        });
      }
    }

    const runtimeController = this.runtimeControllers.get(plugin);
    const isolatedRunner = this.isolatedRunners.get(plugin);
    plugin.status = PluginStatus.Unloading;
    runtimeController?.setFenceState('unloading');
    const selfErrors: unknown[] = [];

    const revoker = this.credentialRevokers.get(plugin.path);
    this.credentialRevokers.delete(plugin.path);
    if (revoker) {
      try {
        await runWithTimeout(() => revoker(), {
          timeoutMs,
          pluginName: plugin.name,
          phase: 'credentials-drain',
        });
      } catch (error) {
        selfErrors.push(error);
      }
    }

    if (
      plugin.instance?.definition?.lifecycle?.unload &&
      (!isolatedRunner || !isolatedRunner.isTerminated)
    ) {
      const selfLifecycle = plugin.instance.definition.lifecycle;
      try {
        await runWithTimeout(() => selfLifecycle.unload!(), {
          timeoutMs,
          pluginName: plugin.name,
          phase: 'unload',
        });
      } catch (error) {
        if (error instanceof PluginLifecycleTimeoutError && isolatedRunner) {
          await isolatedRunner.forceTerminate();
        }
        selfErrors.push(error);
      }
    }

    try {
      await this.disposeSelfResources(
        plugin,
        plugin.name,
        runtimeController,
        timeoutMs,
        selfErrors,
      );
    } finally {
      runtimeController?.setFenceState('revoked');
      this.runtimeControllers.delete(plugin);
      if (isolatedRunner) {
        this.isolatedRunners.delete(plugin);
        await isolatedRunner.forceTerminate();
      }
    }

    const observers = this.takeAndClearObserverAttachments(plugin.name);
    for (const observerName of observers) {
      const peer = this.nameMap.get(observerName);
      if (
        !peer ||
        peer.status !== PluginStatus.Running ||
        !peer.instance?.definition?.lifecycle?.detach
      ) {
        continue;
      }
      try {
        const peerLifecycle = peer.instance.definition.lifecycle;
        const peerRunner = this.isolatedRunners.get(peer);
        try {
          await runWithTimeout(() => peerLifecycle.detach!(plugin.name), {
            timeoutMs,
            pluginName: peer.name,
            phase: 'detach',
            peerPluginName: plugin.name,
          });
        } catch (err) {
          if (err instanceof PluginLifecycleTimeoutError && peerRunner) {
            await peerRunner.forceTerminate();
          }
          throw err;
        }
      } catch (peerError) {
        this.reportPeerError({
          hook: 'detach',
          peerPlugin: peer.name,
          targetPlugin: plugin.name,
          error: peerError,
        });
      }
    }

    await this.sweepDelegatedResources(plugin.name, timeoutMs);

    this.nameMap.delete(plugin.name);
    this.loadedContexts.delete(plugin.name);
    this.activeContributionPolicies.delete(plugin.name);
    plugin.status = PluginStatus.Idle;
    plugin.instance = null;
    this.broadcastRegistrySnapshot();

    if (selfErrors.length === 1) {
      throw selfErrors[0];
    }
    if (selfErrors.length > 1) {
      throw new AggregateError(selfErrors, `Plugin "${plugin.name}" cleanup failed`);
    }
  }
}

function createPluginRuntime(
  module: PluginModule,
  editor: PluginRuntimeHost,
  ownerName: string,
  paths: PluginPaths,
  controller: RuntimeLifecycleController,
  ledger: HostResourceLedger,
  delegateOwners: ResolvedDelegateOwnersConfig,
  contributionPolicyOverride: PluginContributionPolicy | undefined,
  credentials?: PluginCredentialVault,
): PluginRuntime {
  const menu = editor.menu;
  const callPlugin = editor.plugin.callPlugin as PluginRuntime['plugin']['callPlugin'];
  const callPluginAsync = (editor.plugin.callPluginAsync ??
    ((name: string, method: string, ...args: unknown[]) =>
      module.callPluginAsync(name, method, ...args))) as PluginRuntime['plugin']['callPluginAsync'];

  const runtime: Omit<PluginRuntime, 'paths'> = {
    ...editor,
    onDispose: (cleanup) => controller.onDispose(cleanup),
    application: {
      request: (pluginName, name, ...args) => editor.application.request(pluginName, name, ...args),
    },
    plugin: {
      define: editor.plugin.define,
      getInfo: editor.plugin.getInfo,
      listLoaded: editor.plugin.listLoaded,
      listRegistered: editor.plugin.listRegistered,
      callPlugin,
      callPluginAsync,
    },
    panel: {
      register: (name, modulePath, constraints) => {
        controller.assertCanRegister('panel.register');
        const targetOwner = resolveOwner(
          inferPanelOwner(name) ?? ownerName,
          ownerName,
          delegateOwners.panel,
        );
        module.assertContributionAllowed(
          'panel',
          targetOwner,
          ownerName,
          name,
          undefined,
          contributionPolicyOverride,
        );
        const result = editor.panel.register(name, modulePath, constraints, targetOwner);
        ledger.record({
          key: `panel:${name}`,
          registrant: ownerName,
          targetOwner,
          rollback: () => editor.panel.unregister(name),
        });
        return result;
      },
      unregister: (name) => {
        controller.assertCanUnregister('panel.unregister');
        resolveOwner(inferPanelOwner(name) ?? ownerName, ownerName, delegateOwners.panel);
        const result = editor.panel.unregister(name);
        ledger.remove(`panel:${name}`);
        return result;
      },
      getInfo: editor.panel.getInfo,
      getRegistration: editor.panel.getRegistration,
      list: editor.panel.list,
    },
    menu: {
      attach: (pluginName, contribute) => {
        controller.assertCanRegister('menu.attach');
        const targetOwner = resolveOwner(pluginName, ownerName, delegateOwners.menu);
        const result = menu.attach(targetOwner, contribute);
        ledger.record({
          key: `menu:attach:${targetOwner}`,
          registrant: ownerName,
          targetOwner,
          rollback: () => menu.detach(targetOwner),
        });
        return result;
      },
      detach: (pluginName) => {
        controller.assertCanUnregister('menu.detach');
        const targetOwner = resolveOwner(pluginName, ownerName, delegateOwners.menu);
        const result = menu.detach(targetOwner);
        ledger.remove(`menu:attach:${targetOwner}`);
        return result;
      },
      setDefaults: (items) => {
        controller.assertCanRegister('menu.setDefaults');
        if (delegateOwners.menu === null || ownerName !== delegateOwners.menu) {
          throw new Error(`Plugin "${ownerName}" cannot set default menu`);
        }
        const result = editor.menu.setDefaults(items);
        ledger.record({
          key: `menu:defaults:${ownerName}`,
          registrant: ownerName,
          targetOwner: ownerName,
          rollback: () => editor.menu.clearDefaults(),
        });
        return result;
      },
      clearDefaults: () => {
        controller.assertCanUnregister('menu.clearDefaults');
        if (delegateOwners.menu === null || ownerName !== delegateOwners.menu) {
          throw new Error(`Plugin "${ownerName}" cannot clear default menu`);
        }
        const result = editor.menu.clearDefaults();
        ledger.remove(`menu:defaults:${ownerName}`);
        return result;
      },
      reset: () => {
        controller.assertCanRegister('menu.reset');
        const result = menu.reset();
        ledger.removeByPrefix(['menu:attach:', 'menu:defaults:']);
        return result;
      },
      getState: () => menu.getState(),
    },
    message: {
      registerRequest: (pluginName, name, handler, location, methods) => {
        controller.assertCanRegister('message.registerRequest');
        const targetOwner = resolveOwner(pluginName, ownerName, delegateOwners.message);
        module.assertContributionAllowed(
          'message.request',
          targetOwner,
          ownerName,
          name,
          methods,
          contributionPolicyOverride,
        );
        const result = editor.message.registerRequest(
          targetOwner,
          name,
          handler,
          location,
          methods,
        );
        ledger.record({
          key: `message:request:${targetOwner}:${name}`,
          registrant: ownerName,
          targetOwner,
          rollback: () => editor.message.unregisterRequest(targetOwner, name),
        });
        return result;
      },
      registerBroadcast: (pluginName, topic, handler, location, methods) => {
        controller.assertCanRegister('message.registerBroadcast');
        const targetOwner = resolveOwner(pluginName, ownerName, delegateOwners.message);
        module.assertContributionAllowed(
          'message.broadcast',
          targetOwner,
          ownerName,
          topic,
          methods,
          contributionPolicyOverride,
        );
        const result = editor.message.registerBroadcast(
          targetOwner,
          topic,
          handler,
          location,
          methods,
        );
        ledger.record({
          key: `message:broadcast:${targetOwner}:${topic}`,
          registrant: ownerName,
          targetOwner,
          rollback: () => editor.message.unregisterBroadcast(targetOwner, topic),
        });
        return result;
      },
      unregisterRequest: (pluginName, name) => {
        controller.assertCanUnregister('message.unregisterRequest');
        const targetOwner = resolveOwner(pluginName, ownerName, delegateOwners.message);
        const result = editor.message.unregisterRequest(targetOwner, name);
        ledger.remove(`message:request:${targetOwner}:${name}`);
        return result;
      },
      unregisterBroadcast: (pluginName, topic) => {
        controller.assertCanUnregister('message.unregisterBroadcast');
        const targetOwner = resolveOwner(pluginName, ownerName, delegateOwners.message);
        const result = editor.message.unregisterBroadcast(targetOwner, topic);
        ledger.remove(`message:broadcast:${targetOwner}:${topic}`);
        return result;
      },
      request: async (pluginName, name, ...args) => {
        if (module.getActivationContext() !== undefined) {
          await module.activateForMessageRequest(pluginName, name);
        }
        return await editor.message.request(pluginName, name, ...args);
      },
      broadcast: (topic, ...args) => {
        if (
          module.getActivationContext() !== undefined &&
          module.hasPendingBroadcastSubscribers(topic)
        ) {
          return module.activateForBroadcast(topic).then(() => {
            return editor.message.broadcast(topic, ...args);
          });
        }
        return editor.message.broadcast(topic, ...args);
      },
    },
  };
  return { ...runtime, paths, ...(credentials ? { credentials } : {}) };
}

function createFencedPluginDefinitionBridge(
  capture: (
    definition: PluginDefinition<PluginRuntime | ApplicationPluginRuntime, PluginMethodsMap>,
  ) => void,
): {
  readonly bridge: PluginDefinitionBridge;
  close(): void;
} {
  let active = true;
  const define = Object.freeze(
    (definition: PluginDefinition<PluginRuntime | ApplicationPluginRuntime, PluginMethodsMap>) => {
      if (!active) return;
      capture(definition);
    },
  );
  const plugin = Object.freeze({ define });
  return {
    bridge: Object.freeze({ plugin }),
    close() {
      active = false;
    },
  };
}

function createRevocableCredentialVault(credentials: PluginCredentialVault): {
  facade: PluginCredentialVault;
  revokeAndDrain(): Promise<void>;
} {
  let active = true;
  const operations = new Set<Promise<unknown>>();
  let drainPromise: Promise<void> | undefined;
  const run = <T>(operation: () => Promise<T>): Promise<T> => {
    if (!active) return Promise.reject(credentialOperationFailed());
    const result = Promise.resolve().then(operation);
    operations.add(result);
    void result.then(
      () => {
        operations.delete(result);
      },
      () => {
        operations.delete(result);
      },
    );
    return result;
  };
  const revokeAndDrain = (): Promise<void> => {
    active = false;
    drainPromise ??= (async () => {
      while (operations.size > 0) {
        await Promise.allSettled([...operations]);
      }
    })();
    return drainPromise;
  };
  return {
    facade: {
      capability: () =>
        run(() => credentials.capability()).catch(() => ({
          mode: 'local',
          status: 'unavailable',
          reason: 'CREDENTIALS_UNAVAILABLE',
        })),
      available: async () => active && run(() => credentials.available()),
      list: () => run(() => credentials.list()),
      get: (id) => run(() => credentials.get(id)),
      put: (input) => run(() => credentials.put(input)),
      delete: (id) => run(() => credentials.delete(id)),
    },
    revokeAndDrain,
  };
}

function createApplicationPluginRuntime(
  module: PluginModule,
  application: ApplicationPluginRuntimeHost,
  ownerName: string,
  paths: PluginPaths,
  controller: RuntimeLifecycleController,
  ledger: HostResourceLedger,
  delegateOwners: ResolvedDelegateOwnersConfig,
  contributionPolicyOverride: PluginContributionPolicy | undefined,
): ApplicationPluginRuntime {
  const callPlugin = application.plugin
    .callPlugin as ApplicationPluginRuntime['plugin']['callPlugin'];
  const callPluginAsync = (application.plugin.callPluginAsync ??
    ((name: string, method: string, ...args: unknown[]) =>
      module.callPluginAsync(
        name,
        method,
        ...args,
      ))) as ApplicationPluginRuntime['plugin']['callPluginAsync'];

  const runtime: Omit<ApplicationPluginRuntime, 'paths'> = {
    onDispose: (cleanup) => controller.onDispose(cleanup),
    plugin: {
      define: application.plugin.define,
      getInfo: application.plugin.getInfo,
      listLoaded: application.plugin.listLoaded,
      listRegistered: application.plugin.listRegistered,
      callPlugin,
      callPluginAsync,
    },
    menu: {
      attach: (pluginName, contribute) => {
        controller.assertCanRegister('menu.attach');
        const targetOwner = resolveOwner(pluginName, ownerName, delegateOwners.menu);
        const result = application.menu.attach(targetOwner, contribute);
        ledger.record({
          key: `menu:attach:${targetOwner}`,
          registrant: ownerName,
          targetOwner,
          rollback: () => application.menu.detach(targetOwner),
        });
        return result;
      },
      detach: (pluginName) => {
        controller.assertCanUnregister('menu.detach');
        const targetOwner = resolveOwner(pluginName, ownerName, delegateOwners.menu);
        const result = application.menu.detach(targetOwner);
        ledger.remove(`menu:attach:${targetOwner}`);
        return result;
      },
      getState: () => application.menu.getState(),
    },
    message: {
      registerRequest: (pluginName, name, handler, location, methods) => {
        controller.assertCanRegister('message.registerRequest');
        assertApplicationMessageRoute(ownerName, location, methods);
        const targetOwner = resolveOwner(pluginName, ownerName, delegateOwners.message);
        module.assertContributionAllowed(
          'message.request',
          targetOwner,
          ownerName,
          name,
          methods,
          contributionPolicyOverride,
        );
        application.message.registerRequest(targetOwner, name, handler, 'server', methods);
        ledger.record({
          key: `message:request:${targetOwner}:${name}`,
          registrant: ownerName,
          targetOwner,
          rollback: () => application.message.unregisterRequest(targetOwner, name),
        });
      },
      registerBroadcast: (pluginName, topic, handler, location, methods) => {
        controller.assertCanRegister('message.registerBroadcast');
        assertApplicationMessageRoute(ownerName, location, methods);
        const targetOwner = resolveOwner(pluginName, ownerName, delegateOwners.message);
        module.assertContributionAllowed(
          'message.broadcast',
          targetOwner,
          ownerName,
          topic,
          methods,
          contributionPolicyOverride,
        );
        application.message.registerBroadcast(targetOwner, topic, handler, 'server', methods);
        ledger.record({
          key: `message:broadcast:${targetOwner}:${topic}`,
          registrant: ownerName,
          targetOwner,
          rollback: () => application.message.unregisterBroadcast(targetOwner, topic),
        });
      },
      unregisterRequest: (pluginName, name) => {
        controller.assertCanUnregister('message.unregisterRequest');
        const targetOwner = resolveOwner(pluginName, ownerName, delegateOwners.message);
        const result = application.message.unregisterRequest(targetOwner, name);
        ledger.remove(`message:request:${targetOwner}:${name}`);
        return result;
      },
      unregisterBroadcast: (pluginName, topic) => {
        controller.assertCanUnregister('message.unregisterBroadcast');
        const targetOwner = resolveOwner(pluginName, ownerName, delegateOwners.message);
        const result = application.message.unregisterBroadcast(targetOwner, topic);
        ledger.remove(`message:broadcast:${targetOwner}:${topic}`);
        return result;
      },
      request: async (pluginName, name, ...args) => {
        if (module.getActivationContext() !== undefined) {
          await module.activateForMessageRequest(pluginName, name);
        }
        return await application.message.request(pluginName, name, ...args);
      },
      broadcast: (topic, ...args) => {
        if (
          module.getActivationContext() !== undefined &&
          module.hasPendingBroadcastSubscribers(topic)
        ) {
          return module.activateForBroadcast(topic).then(() => {
            return application.message.broadcast(topic, ...args);
          });
        }
        return application.message.broadcast(topic, ...args);
      },
    },
    service: {
      register: (name, value) => {
        controller.assertCanRegister('service.register');
        const result = application.service.register(ownerName, name, value);
        ledger.record({
          key: `service:${ownerName}:${name}`,
          registrant: ownerName,
          targetOwner: ownerName,
          rollback: () => application.service.unregister(ownerName, name),
        });
        return result;
      },
      unregister: (name) => {
        controller.assertCanUnregister('service.unregister');
        const result = application.service.unregister(ownerName, name);
        ledger.remove(`service:${ownerName}:${name}`);
        return result;
      },
      get: ((name: string) =>
        application.service.get(name)) as ApplicationPluginRuntime['service']['get'],
    },
    host: application.host,
  };
  return { ...runtime, paths };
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
