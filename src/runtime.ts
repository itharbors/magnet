import type { PluginCredentialVault } from './credentials.js';
import type {
  PluginMethodRegistry as RootPluginMethodRegistry,
  PluginServiceRegistry as RootPluginServiceRegistry,
} from './index.js';
import type { PluginPaths, PluginPathRoots } from './paths.js';
import type {
  PluginMethodRegistry as SubpathPluginMethodRegistry,
  PluginServiceRegistry as SubpathPluginServiceRegistry,
} from './plugin-api.js';
import type {
  ContributeData,
  PluginContributionPolicy,
  PluginDefinition,
  PluginDisposeHandler,
  PluginExecutionMode,
  PluginInfo,
  PluginMethodsMap,
  PluginProcessSandboxOptions,
  PluginWorkerLimits,
} from './types.js';

export interface ResolvedPluginServiceRegistry
  extends RootPluginServiceRegistry, SubpathPluginServiceRegistry {}

export interface ResolvedPluginMethodRegistry
  extends RootPluginMethodRegistry, SubpathPluginMethodRegistry {}

export type RegisteredPluginMethodName<P extends string> =
  P extends keyof ResolvedPluginMethodRegistry
    ? keyof ResolvedPluginMethodRegistry[P] & string
    : string;

export type RegisteredPluginMethodArgs<
  P extends string,
  M extends string,
> = P extends keyof ResolvedPluginMethodRegistry
  ? M extends keyof ResolvedPluginMethodRegistry[P]
    ? ResolvedPluginMethodRegistry[P][M] extends (...args: infer A) => unknown
      ? A
      : unknown[]
    : never
  : unknown[];

export type RegisteredPluginMethodReturn<
  P extends string,
  M extends string,
> = P extends keyof ResolvedPluginMethodRegistry
  ? M extends keyof ResolvedPluginMethodRegistry[P]
    ? ResolvedPluginMethodRegistry[P][M] extends (...args: never[]) => infer R
      ? R
      : unknown
    : never
  : unknown;

export type MessageLocation = 'server' | 'browser';
export type PluginMethod = (...args: unknown[]) => unknown;

export interface PluginRuntimePluginHost {
  define(
    definition: PluginDefinition<PluginRuntime | ApplicationPluginRuntime, PluginMethodsMap>,
  ): void;
  getInfo(name: string): PluginInfo | undefined;
  listLoaded(): string[];
  listRegistered(): string[];
  callPlugin(name: string, method: string, ...args: unknown[]): unknown;
  callPluginAsync?(name: string, method: string, ...args: unknown[]): Promise<unknown>;
}

export interface PluginRuntimePluginFacade extends Omit<
  PluginRuntimePluginHost,
  'callPlugin' | 'callPluginAsync'
> {
  callPlugin<P extends string, M extends RegisteredPluginMethodName<P>>(
    name: P,
    method: M,
    ...args: RegisteredPluginMethodArgs<P, M>
  ): RegisteredPluginMethodReturn<P, M>;
  callPluginAsync<P extends string, M extends RegisteredPluginMethodName<P>>(
    name: P,
    method: M,
    ...args: RegisteredPluginMethodArgs<P, M>
  ): Promise<Awaited<RegisteredPluginMethodReturn<P, M>>>;
}

export interface PluginRuntimeMessageHost {
  registerRequest(
    plugin: string,
    name: string,
    handler: PluginMethod,
    location?: MessageLocation,
    methods?: string[],
  ): void;
  registerBroadcast(
    plugin: string,
    topic: string,
    handler: PluginMethod,
    location?: MessageLocation,
    methods?: string[],
  ): void;
  unregisterRequest(plugin: string, name: string): void;
  unregisterBroadcast(plugin: string, topic: string): void;
  request(plugin: string, name: string, ...args: unknown[]): Promise<unknown>;
  broadcast(topic: string, ...args: unknown[]): void | Promise<void>;
}

export interface PluginRuntimeMenuHost {
  attach(pluginName: string, contribute: ContributeData): void;
  detach(pluginName: string): void;
  setDefaults(items: readonly unknown[]): void;
  clearDefaults(): void;
  reset(): void;
  getState(): unknown;
}

export interface PluginPanelConstraints {
  readonly title?: string;
  readonly titleKey?: string;
  readonly width?: number;
  readonly height?: number;
  readonly minWidth?: number;
  readonly minHeight?: number;
  readonly multiInstance?: boolean;
  readonly [key: string]: unknown;
}

export interface PluginRuntimePanelHost {
  register(
    name: string,
    modulePath: string,
    constraints?: PluginPanelConstraints,
    owner?: string,
  ): void;
  unregister(name: string): void;
  getInfo(name: string): unknown;
  getRegistration(name: string): unknown;
  list(): unknown[];
}

export interface PluginRuntimeHost {
  readonly sessionId: string;
  application: {
    request(plugin: string, name: string, ...args: unknown[]): Promise<unknown>;
  };
  plugin: PluginRuntimePluginHost;
  panel: PluginRuntimePanelHost;
  menu: PluginRuntimeMenuHost;
  message: PluginRuntimeMessageHost;
}

export interface PluginRuntime extends Omit<PluginRuntimeHost, 'plugin'> {
  readonly paths: PluginPaths;
  readonly credentials?: PluginCredentialVault;
  onDispose(cleanup: PluginDisposeHandler): () => void;
  plugin: PluginRuntimePluginFacade;
}

export type ApplicationHostMode = 'desktop' | 'web';

export interface NotificationInput {
  title: string;
  body?: string;
  level?: 'info' | 'success' | 'warning' | 'error';
  source?: string;
  durationMs?: number;
  persistent?: boolean;
}

export interface NotificationRecord {
  id: string;
  pluginOwner?: string;
  title: string;
  body: string;
  level: 'info' | 'success' | 'warning' | 'error';
  source: string | null;
  durationMs: number | null;
  persistent: boolean;
  createdAt: string;
  read: boolean;
}

export interface NotificationSnapshot {
  notifications: NotificationRecord[];
  unreadCount: number;
}

export interface NotificationHostCapability {
  create(input: NotificationInput): Promise<NotificationRecord>;
  list(): Promise<NotificationSnapshot>;
  markRead(id: string): Promise<NotificationRecord>;
  markAllRead(): Promise<{ unreadCount: number }>;
  remove(id: string): Promise<void>;
}

export interface ApplicationPluginServiceFacade {
  register<K extends string>(
    name: K,
    value: K extends keyof ResolvedPluginServiceRegistry
      ? ResolvedPluginServiceRegistry[K]
      : unknown,
  ): void;
  unregister(name: string): void;
  get<K extends keyof ResolvedPluginServiceRegistry & string>(
    name: K,
  ): ResolvedPluginServiceRegistry[K] | undefined;
  get<T = unknown>(name: string): T | undefined;
}

export interface ApplicationPluginRuntime {
  readonly paths: PluginPaths;
  onDispose(cleanup: PluginDisposeHandler): () => void;
  plugin: PluginRuntimePluginFacade;
  menu: Pick<PluginRuntimeMenuHost, 'attach' | 'detach' | 'getState'>;
  message: PluginRuntimeMessageHost;
  service: ApplicationPluginServiceFacade;
  host: Readonly<{
    mode: ApplicationHostMode;
    readonly notifications: NotificationHostCapability;
  }>;
}

export interface ApplicationPluginRuntimeHost {
  plugin: PluginRuntimePluginHost;
  menu: ApplicationPluginRuntime['menu'];
  message: PluginRuntimeMessageHost;
  service: {
    register(owner: string, name: string, value: unknown): void;
    unregister(owner: string, name: string): void;
    get<T = unknown>(name: string): T | undefined;
  };
  host: ApplicationPluginRuntime['host'];
}

export interface PluginPathLoadConfiguration {
  readonly roots: PluginPathRoots;
  readonly legacyDataDirectories: readonly string[];
}

export type PluginLoadOptions =
  | {
      scope: 'session';
      host: PluginRuntimeHost;
      paths: PluginPathLoadConfiguration;
      credentials?: PluginCredentialVault;
      timeoutMs?: number;
      contributionPolicy?: PluginContributionPolicy;
      executionMode?: PluginExecutionMode;
      workerLimits?: PluginWorkerLimits;
      processSandbox?: PluginProcessSandboxOptions;
    }
  | {
      scope: 'application';
      host: ApplicationPluginRuntimeHost;
      paths: PluginPathLoadConfiguration;
      timeoutMs?: number;
      contributionPolicy?: PluginContributionPolicy;
      executionMode?: PluginExecutionMode;
      workerLimits?: PluginWorkerLimits;
      processSandbox?: PluginProcessSandboxOptions;
    };
