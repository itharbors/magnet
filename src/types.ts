import type { PluginDefinitionFormat } from './manifest.js';
import type { ApplicationPluginRuntime, PluginLoadOptions, PluginRuntime } from './runtime.js';

export type PluginKind = 'builtin' | 'external';
export type PluginCapability = 'credentials';
export type PluginScope = 'session' | 'application';
export type PluginContributionPolicy = 'strict' | 'permissive';
export type PluginContributionKind = 'message.request' | 'message.broadcast' | 'panel';
export type PluginExecutionMode = 'in-process' | 'worker' | 'process';

export interface PluginWorkerLimits {
  readonly maxOldGenerationSizeMb?: number;
  readonly maxYoungGenerationSizeMb?: number;
  readonly codeRangeSizeMb?: number;
  readonly stackSizeMb?: number;
}

export interface PluginProcessSandboxOptions {
  readonly usePermissionModel?: boolean;
  readonly env?: Readonly<Record<string, string>>;
  readonly additionalReadPaths?: readonly string[];
  readonly additionalWritePaths?: readonly string[];
  readonly execArgv?: readonly string[];
}

export interface PluginExecutionPolicy {
  readonly defaultMode?: PluginExecutionMode;
  readonly byKind?: Partial<Record<PluginKind, PluginExecutionMode>>;
  readonly workerLimits?: PluginWorkerLimits;
  readonly processSandbox?: PluginProcessSandboxOptions;
}

export interface PluginAssetsManifest {
  public?: string[];
}

export interface PanelContribution {
  entry: string;
  title?: string;
  titleKey?: string;
  width?: number;
  height?: number;
  minWidth?: number;
  minHeight?: number;
  multiInstance?: boolean;
}

export interface ContributeData {
  panel?: Record<string, PanelContribution>;
  menu?: unknown[];
  message?: {
    request?: Record<string, string[]>;
    broadcast?: Record<string, string[]>;
  };
  [key: string]: unknown;
}

export interface PluginInfo {
  name: string;
  version: string;
  path: string;
  kind: PluginKind;
  source: PluginSourceIdentity;
  entry: string;
  manifestKey?: string;
  definitionFormat?: PluginDefinitionFormat;
  activationEvents?: string[];
  pluginDependencies?: Record<string, string>;
  capabilities?: PluginCapability[];
  assets?: PluginAssetsManifest;
  contribute?: ContributeData;
}

export interface PluginSourceIdentity {
  scope: 'framework' | 'kit' | 'unmanaged';
  kitId?: string;
  kitVersion?: string;
  artifactSha256?: string;
}

export type PluginMethodsMap = Record<string, (...args: never[]) => unknown>;

export interface PluginLifecycle<TRuntime = PluginRuntime> {
  load?(runtime: TRuntime): void | Promise<void>;
  unload?(): void | Promise<void>;
  attach?(pluginName: string, contribute: ContributeData): void | Promise<void>;
  detach?(pluginName: string): void | Promise<void>;
}

export interface PluginDefinition<
  TRuntime = PluginRuntime,
  TMethods extends PluginMethodsMap = Record<string, (...args: unknown[]) => unknown>,
> {
  readonly scope?: PluginScope;
  readonly lifecycle?: PluginLifecycle<TRuntime>;
  readonly methods?: TMethods;
}

export interface PluginModule {
  definition?: PluginDefinition<PluginRuntime | ApplicationPluginRuntime, PluginMethodsMap>;
  methods?: Record<string, (...args: unknown[]) => unknown>;
}

export enum PluginStatus {
  Idle = 'idle',
  Loading = 'loading',
  Running = 'running',
  Unloading = 'unloading',
}

export interface PluginDelegateOwners {
  readonly message?: string | null;
  readonly menu?: string | null;
  readonly panel?: string | null;
}

export const DEFAULT_PLUGIN_DELEGATE_OWNERS = Object.freeze({
  message: '@itharbors/message',
  menu: '@itharbors/menu',
  panel: '@itharbors/panel',
} as const);

export const DEFAULT_PLUGIN_LIFECYCLE_TIMEOUT_MS = 15_000;
export const PLUGIN_LIFECYCLE_TIMEOUT = 'PLUGIN_LIFECYCLE_TIMEOUT';
export const PLUGIN_RUNTIME_REVOKED = 'PLUGIN_RUNTIME_REVOKED';
export const PLUGIN_DEPENDENCY_ERROR = 'PLUGIN_DEPENDENCY_ERROR';
export const PLUGIN_UNDECLARED_CONTRIBUTION = 'PLUGIN_UNDECLARED_CONTRIBUTION';
export const PLUGIN_ACTIVATION_CONTEXT_REQUIRED = 'PLUGIN_ACTIVATION_CONTEXT_REQUIRED';
export const PLUGIN_SYNC_CALL_UNSUPPORTED = 'PLUGIN_SYNC_CALL_UNSUPPORTED';
export const PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY = 'PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY';
export const PLUGIN_HOST_CRASHED = 'PLUGIN_HOST_CRASHED';

export type PluginDisposeHandler = () => void | Promise<void>;

export type PluginLifecyclePhase =
  'import' | 'load' | 'attach' | 'unload' | 'detach' | 'credentials-drain' | 'dispose';

export interface PluginPeerHookErrorEvent {
  readonly hook: 'attach' | 'detach' | 'dispose' | 'activate';
  readonly peerPlugin: string;
  readonly targetPlugin: string;
  readonly error: unknown;
}

export interface PluginModuleOptions {
  readonly defaultTimeoutMs?: number;
  readonly onPeerError?: (event: PluginPeerHookErrorEvent) => void;
  readonly manifestKeys?: readonly string[];
  readonly legacyManifestKeys?: readonly string[];
  readonly delegateOwners?: PluginDelegateOwners;
  readonly contributionPolicy?: PluginContributionPolicy;
  readonly activationContext?: PluginLoadOptions;
  readonly execution?: PluginExecutionPolicy;
  readonly onPluginCrash?: (event: PluginCrashEvent) => void;
}

export interface PluginUnloadOptions {
  readonly timeoutMs?: number;
  readonly cascade?: boolean;
}

export interface PluginLifecycleTimeoutErrorOptions {
  readonly pluginName: string;
  readonly phase: PluginLifecyclePhase;
  readonly timeoutMs: number;
  readonly peerPluginName?: string;
}

export class PluginLifecycleTimeoutError extends Error {
  readonly code = PLUGIN_LIFECYCLE_TIMEOUT;
  readonly pluginName: string;
  readonly phase: PluginLifecyclePhase;
  readonly timeoutMs: number;
  declare readonly peerPluginName?: string;

  constructor(options: PluginLifecycleTimeoutErrorOptions) {
    const peerSuffix =
      options.peerPluginName !== undefined ? ` (peer "${options.peerPluginName}")` : '';
    super(
      `Plugin "${options.pluginName}" timed out during "${options.phase}"${peerSuffix} after ${options.timeoutMs}ms`,
    );
    this.name = 'PluginLifecycleTimeoutError';
    this.pluginName = options.pluginName;
    this.phase = options.phase;
    this.timeoutMs = options.timeoutMs;
    if (options.peerPluginName !== undefined) {
      Object.defineProperty(this, 'peerPluginName', {
        value: options.peerPluginName,
        writable: false,
        enumerable: true,
        configurable: true,
      });
    }
  }
}

export interface PluginRuntimeRevokedErrorOptions {
  readonly pluginName: string;
  readonly operation: string;
}

export class PluginRuntimeRevokedError extends Error {
  readonly code = PLUGIN_RUNTIME_REVOKED;
  readonly pluginName: string;
  readonly operation: string;

  constructor(options: PluginRuntimeRevokedErrorOptions);
  constructor(pluginName: string, operation: string);
  constructor(
    pluginNameOrOptions: string | PluginRuntimeRevokedErrorOptions,
    operationArg?: string,
  ) {
    const pluginName =
      typeof pluginNameOrOptions === 'string'
        ? pluginNameOrOptions
        : pluginNameOrOptions.pluginName;
    const operation =
      typeof pluginNameOrOptions === 'string'
        ? (operationArg ?? '')
        : pluginNameOrOptions.operation;
    super(
      `Plugin "${pluginName}" cannot invoke "${operation}" after its runtime has entered a fenced state`,
    );
    this.name = 'PluginRuntimeRevokedError';
    this.pluginName = pluginName;
    this.operation = operation;
  }
}

export type PluginDependencyErrorReason =
  | 'MISSING_DEPENDENCY'
  | 'VERSION_MISMATCH'
  | 'DEPENDENCY_CYCLE'
  | 'DEPENDENTS_ACTIVE'
  | 'AMBIGUOUS_DEPENDENCY_REGISTRATION';

export interface PluginDependencyErrorOptions {
  readonly pluginName: string;
  readonly reason: PluginDependencyErrorReason;
  readonly message?: string;
  readonly dependencyName?: string;
  readonly requiredRange?: string;
  readonly actualVersion?: string;
  readonly cycle?: readonly string[];
  readonly activeDependents?: readonly string[];
}

function formatDependencyErrorMessage(options: PluginDependencyErrorOptions): string {
  if (options.message) return options.message;
  switch (options.reason) {
    case 'MISSING_DEPENDENCY':
      return `Plugin "${options.pluginName}" requires missing dependency "${options.dependencyName ?? 'unknown'}" (${options.requiredRange ?? '*'})`;
    case 'VERSION_MISMATCH':
      return `Plugin "${options.pluginName}" requires "${options.dependencyName ?? 'unknown'}" matching "${options.requiredRange ?? '*'}", found "${options.actualVersion ?? 'unknown'}"`;
    case 'DEPENDENCY_CYCLE':
      return `Plugin dependency cycle detected: ${(options.cycle ?? [options.pluginName]).join(' -> ')}`;
    case 'DEPENDENTS_ACTIVE':
      return `Plugin "${options.pluginName}" cannot be unloaded while active dependents are running: ${(options.activeDependents ?? []).join(', ')}`;
    case 'AMBIGUOUS_DEPENDENCY_REGISTRATION':
      return `Ambiguous plugin registration for "${options.dependencyName ?? options.pluginName}"`;
  }
}

export class PluginDependencyError extends Error {
  readonly code = PLUGIN_DEPENDENCY_ERROR;
  readonly pluginName: string;
  readonly reason: PluginDependencyErrorReason;
  declare readonly dependencyName?: string;
  declare readonly requiredRange?: string;
  declare readonly actualVersion?: string;
  declare readonly cycle?: readonly string[];
  declare readonly activeDependents?: readonly string[];

  constructor(options: PluginDependencyErrorOptions) {
    super(formatDependencyErrorMessage(options));
    this.name = 'PluginDependencyError';
    this.pluginName = options.pluginName;
    this.reason = options.reason;
    if (options.dependencyName !== undefined) {
      Object.defineProperty(this, 'dependencyName', {
        value: options.dependencyName,
        writable: false,
        enumerable: true,
        configurable: true,
      });
    }
    if (options.requiredRange !== undefined) {
      Object.defineProperty(this, 'requiredRange', {
        value: options.requiredRange,
        writable: false,
        enumerable: true,
        configurable: true,
      });
    }
    if (options.actualVersion !== undefined) {
      Object.defineProperty(this, 'actualVersion', {
        value: options.actualVersion,
        writable: false,
        enumerable: true,
        configurable: true,
      });
    }
    if (options.cycle !== undefined) {
      Object.defineProperty(this, 'cycle', {
        value: Object.freeze([...options.cycle]),
        writable: false,
        enumerable: true,
        configurable: true,
      });
    }
    if (options.activeDependents !== undefined) {
      Object.defineProperty(this, 'activeDependents', {
        value: Object.freeze([...options.activeDependents]),
        writable: false,
        enumerable: true,
        configurable: true,
      });
    }
  }
}

export interface PluginUndeclaredContributionErrorOptions {
  readonly pluginName: string;
  readonly registrantPluginName: string;
  readonly kind: PluginContributionKind;
  readonly identifier: string;
  readonly message?: string;
}

export class PluginUndeclaredContributionError extends Error {
  readonly code = PLUGIN_UNDECLARED_CONTRIBUTION;
  readonly pluginName: string;
  readonly registrantPluginName: string;
  readonly kind: PluginContributionKind;
  readonly identifier: string;

  constructor(options: PluginUndeclaredContributionErrorOptions) {
    super(
      options.message ??
        `Plugin "${options.registrantPluginName}" attempted to register undeclared ${options.kind} "${options.identifier}" for "${options.pluginName}"`,
    );
    this.name = 'PluginUndeclaredContributionError';
    this.pluginName = options.pluginName;
    this.registrantPluginName = options.registrantPluginName;
    this.kind = options.kind;
    this.identifier = options.identifier;
  }
}

export interface PluginActivationErrorOptions {
  readonly trigger: string;
  readonly pluginName?: string;
  readonly message?: string;
}

export class PluginActivationError extends Error {
  readonly code = PLUGIN_ACTIVATION_CONTEXT_REQUIRED;
  readonly trigger: string;
  declare readonly pluginName?: string;

  constructor(options: PluginActivationErrorOptions) {
    const targetDetail = options.pluginName ? ` for plugin "${options.pluginName}"` : '';
    super(
      options.message ??
        `Activation context is required to lazily activate trigger "${options.trigger}"${targetDetail}`,
    );
    this.name = 'PluginActivationError';
    this.trigger = options.trigger;
    if (options.pluginName !== undefined) {
      Object.defineProperty(this, 'pluginName', {
        value: options.pluginName,
        writable: false,
        enumerable: true,
        configurable: true,
      });
    }
  }
}

export type PluginExecutionErrorCode =
  | typeof PLUGIN_SYNC_CALL_UNSUPPORTED
  | typeof PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY
  | typeof PLUGIN_HOST_CRASHED;

export interface PluginExecutionErrorOptions {
  readonly code: PluginExecutionErrorCode;
  readonly pluginName: string;
  readonly executionMode: PluginExecutionMode;
  readonly message?: string;
}

function formatExecutionErrorMessage(options: PluginExecutionErrorOptions): string {
  if (options.message) return options.message;
  switch (options.code) {
    case PLUGIN_SYNC_CALL_UNSUPPORTED:
      return `Synchronous callPlugin() is not supported for plugin "${options.pluginName}" running in "${options.executionMode}" mode; use callPluginAsync() instead`;
    case PLUGIN_ISOLATION_UNSUPPORTED_CAPABILITY:
      return `In-memory service registry is not supported for plugin "${options.pluginName}" running in "${options.executionMode}" mode`;
    case PLUGIN_HOST_CRASHED:
      return `Isolated "${options.executionMode}" host for plugin "${options.pluginName}" exited unexpectedly`;
  }
}

export class PluginExecutionError extends Error {
  readonly code: PluginExecutionErrorCode;
  readonly pluginName: string;
  readonly executionMode: PluginExecutionMode;

  constructor(options: PluginExecutionErrorOptions) {
    super(formatExecutionErrorMessage(options));
    this.name = 'PluginExecutionError';
    this.code = options.code;
    this.pluginName = options.pluginName;
    this.executionMode = options.executionMode;
  }
}

export interface PluginCrashEvent {
  readonly pluginName: string;
  readonly pluginPath: string;
  readonly executionMode: Exclude<PluginExecutionMode, 'in-process'>;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error: PluginExecutionError;
}
