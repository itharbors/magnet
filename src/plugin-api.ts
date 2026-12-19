import type {
  ApplicationHostMode,
  ApplicationPluginRuntime,
  ApplicationPluginServiceFacade,
  MessageLocation,
  NotificationHostCapability,
  NotificationInput,
  NotificationRecord,
  NotificationSnapshot,
  PluginMethod,
  PluginPanelConstraints,
  PluginRuntime,
  PluginRuntimeMenuHost,
  PluginRuntimeMessageHost,
  PluginRuntimePanelHost,
  PluginRuntimePluginFacade,
} from './runtime.js';
import type {
  ContributeData,
  PanelContribution,
  PluginAssetsManifest,
  PluginCapability,
  PluginDefinition,
  PluginDisposeHandler,
  PluginInfo,
  PluginKind,
  PluginLifecycle,
  PluginMethodsMap,
  PluginScope,
  PluginSourceIdentity,
} from './types.js';

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface PluginServiceRegistry {}

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface PluginMethodRegistry {}

export type {
  ApplicationHostMode,
  ApplicationPluginRuntime,
  ApplicationPluginServiceFacade,
  ContributeData,
  MessageLocation,
  NotificationHostCapability,
  NotificationInput,
  NotificationRecord,
  NotificationSnapshot,
  PanelContribution,
  PluginAssetsManifest,
  PluginCapability,
  PluginDefinition,
  PluginDisposeHandler,
  PluginInfo,
  PluginKind,
  PluginLifecycle,
  PluginMethod,
  PluginMethodsMap,
  PluginPanelConstraints,
  PluginRuntime,
  PluginRuntimeMenuHost,
  PluginRuntimeMessageHost,
  PluginRuntimePanelHost,
  PluginRuntimePluginFacade,
  PluginScope,
  PluginSourceIdentity,
};

function assertPlainDefinitionObject(value: unknown, helperName: string): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${helperName}() expects a plain plugin definition object`);
  }
  for (const key of Object.keys(value)) {
    if (key !== 'lifecycle' && key !== 'methods' && key !== 'scope') {
      throw new TypeError(`${helperName}() received unexpected property "${key}"`);
    }
  }
  const record = value as {
    lifecycle?: unknown;
    methods?: unknown;
    scope?: unknown;
  };
  if (
    record.lifecycle !== undefined &&
    (record.lifecycle === null ||
      typeof record.lifecycle !== 'object' ||
      Array.isArray(record.lifecycle))
  ) {
    throw new TypeError(`${helperName}() lifecycle must be an object`);
  }
  if (
    record.methods !== undefined &&
    (record.methods === null || typeof record.methods !== 'object' || Array.isArray(record.methods))
  ) {
    throw new TypeError(`${helperName}() methods must be an object`);
  }
  if (record.scope !== undefined && record.scope !== 'session' && record.scope !== 'application') {
    throw new TypeError(`${helperName}() scope must be "session" or "application"`);
  }
}

export function definePlugin<
  TMethods extends PluginMethodsMap = Record<string, (...args: unknown[]) => unknown>,
  TRuntime = PluginRuntime,
>(
  definition: PluginDefinition<TRuntime, TMethods>,
): Readonly<PluginDefinition<TRuntime, TMethods>> {
  assertPlainDefinitionObject(definition, 'definePlugin');
  return Object.freeze({ ...definition });
}

export function defineSessionPlugin<
  TMethods extends PluginMethodsMap = Record<string, (...args: unknown[]) => unknown>,
>(
  definition: Omit<PluginDefinition<PluginRuntime, TMethods>, 'scope'>,
): Readonly<PluginDefinition<PluginRuntime, TMethods> & { readonly scope: 'session' }> {
  assertPlainDefinitionObject(definition, 'defineSessionPlugin');
  return Object.freeze({
    ...definition,
    scope: 'session' as const,
  });
}

export function defineApplicationPlugin<
  TMethods extends PluginMethodsMap = Record<string, (...args: unknown[]) => unknown>,
>(
  definition: Omit<PluginDefinition<ApplicationPluginRuntime, TMethods>, 'scope'>,
): Readonly<
  PluginDefinition<ApplicationPluginRuntime, TMethods> & { readonly scope: 'application' }
> {
  assertPlainDefinitionObject(definition, 'defineApplicationPlugin');
  return Object.freeze({
    ...definition,
    scope: 'application' as const,
  });
}
