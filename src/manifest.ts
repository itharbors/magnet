import semver from 'semver';

export const PLUGIN_PACKAGE_SCHEMA_VERSION = 1 as const;
export const PLUGIN_CAPABILITIES = ['credentials'] as const;
export const DEFAULT_PLUGIN_MANIFEST_KEYS = Object.freeze(['magnet', 'ce-editor'] as const);
export const DEFAULT_LEGACY_PLUGIN_MANIFEST_KEYS = Object.freeze(['ce-editor'] as const);

export type PluginCapability = (typeof PLUGIN_CAPABILITIES)[number];
export type PluginDefinitionFormat = 'esm' | 'legacy-bridge';

export interface ParsePluginManifestOptions {
  readonly manifestKeys?: readonly string[];
  readonly legacyManifestKeys?: readonly string[];
}

export interface PluginPanelManifest {
  readonly entry: string;
  readonly title?: string;
  readonly titleKey?: string;
  readonly width?: number;
  readonly height?: number;
  readonly minWidth?: number;
  readonly minHeight?: number;
  readonly multiInstance?: boolean;
}

export interface PluginContributionManifest {
  readonly panel?: Readonly<Record<string, PluginPanelManifest>>;
  readonly menu?: readonly unknown[];
  readonly message?: Readonly<{
    request?: Readonly<Record<string, readonly string[]>>;
    broadcast?: Readonly<Record<string, readonly string[]>>;
  }>;
}

export interface PluginPackageManifest {
  readonly schemaVersion: 1;
  readonly manifestKey: string;
  readonly definitionFormat: PluginDefinitionFormat;
  readonly name: string;
  readonly version: string;
  readonly main: string;
  readonly activationEvents: readonly string[];
  readonly pluginDependencies: Readonly<Record<string, string>>;
  readonly capabilities: readonly PluginCapability[];
  readonly assets: Readonly<{ public: readonly string[] }>;
  readonly contribute: PluginContributionManifest;
}

type UnknownRecord = Record<string, unknown>;

const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u;
const RESERVED_PACKAGE_JSON_KEYS = new Set(['name', 'version', 'main', 'type']);

function record(value: unknown, context: string): UnknownRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${context} must be an object`);
  }
  return value as UnknownRecord;
}

function exactKeys(value: UnknownRecord, allowed: readonly string[], context: string): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown) throw new Error(`${context} contains unexpected field ${unknown}`);
}

function nonEmptyString(value: unknown, context: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${context} must be a non-empty string`);
  }
  return value;
}

function finiteNumber(value: unknown, context: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${context} must be a non-negative finite number`);
  }
  return value;
}

function portableRelativePath(value: unknown, context: string): string {
  const parsed = nonEmptyString(value, context);
  if (parsed.includes('\\') || parsed.startsWith('/') || /^[a-zA-Z]:/u.test(parsed)) {
    throw new Error(`${context} must be a portable relative path inside the plugin directory`);
  }
  const normalized = parsed.startsWith('./') ? parsed.slice(2) : parsed;
  const parts = normalized.split('/');
  if (parts.some((part) => part.length === 0 || part === '.' || part === '..')) {
    throw new Error(`${context} must be a portable relative path inside the plugin directory`);
  }
  return parsed;
}

export function isDistJavaScriptEntry(value: string): boolean {
  const normalized = value.startsWith('./') ? value.slice(2) : value;
  const parts = normalized.split('/');
  const distIndex = parts.indexOf('dist');
  if (distIndex < 0 || distIndex === parts.length - 1) return false;
  const filename = parts.at(-1) ?? '';
  return filename.endsWith('.js') || filename.endsWith('.mjs') || filename.endsWith('.cjs');
}

export function isDistPanelEntry(value: string): boolean {
  const normalized = value.startsWith('./') ? value.slice(2) : value;
  const parts = normalized.split('/');
  const distIndex = parts.indexOf('dist');
  if (distIndex < 0 || distIndex === parts.length - 1) return false;
  return parts.at(-1) === 'index.html';
}

function stringArray(value: unknown, context: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${context} must be an array`);
  const result = value.map((item, index) => nonEmptyString(item, `${context}[${index}]`));
  if (new Set(result).size !== result.length)
    throw new Error(`${context} contains duplicate values`);
  return result;
}

export function validateManifestKeyConfig(options?: ParsePluginManifestOptions): {
  readonly manifestKeys: readonly string[];
  readonly legacyManifestKeys: readonly string[];
} {
  const rawManifestKeys = options?.manifestKeys ?? DEFAULT_PLUGIN_MANIFEST_KEYS;
  if (!Array.isArray(rawManifestKeys) || rawManifestKeys.length === 0) {
    throw new Error('manifestKeys must be a non-empty array of strings');
  }
  const manifestKeys = rawManifestKeys.map((item, index) =>
    nonEmptyString(item, `manifestKeys[${index}]`),
  );
  if (new Set(manifestKeys).size !== manifestKeys.length) {
    throw new Error('manifestKeys contains duplicate keys');
  }
  for (const key of manifestKeys) {
    if (RESERVED_PACKAGE_JSON_KEYS.has(key)) {
      throw new Error(`manifestKeys cannot use reserved package.json field "${key}"`);
    }
  }

  const rawLegacyKeys = options?.legacyManifestKeys ?? DEFAULT_LEGACY_PLUGIN_MANIFEST_KEYS;
  if (!Array.isArray(rawLegacyKeys)) {
    throw new Error('legacyManifestKeys must be an array of strings');
  }
  const legacyManifestKeys = rawLegacyKeys.map((item, index) =>
    nonEmptyString(item, `legacyManifestKeys[${index}]`),
  );
  if (new Set(legacyManifestKeys).size !== legacyManifestKeys.length) {
    throw new Error('legacyManifestKeys contains duplicate keys');
  }
  for (const key of legacyManifestKeys) {
    if (RESERVED_PACKAGE_JSON_KEYS.has(key)) {
      throw new Error(`legacyManifestKeys cannot use reserved package.json field "${key}"`);
    }
  }

  return {
    manifestKeys: Object.freeze([...manifestKeys]),
    legacyManifestKeys: Object.freeze([...legacyManifestKeys]),
  };
}

function isValidActivationEvent(event: string): boolean {
  if (event === 'onStartup') return true;
  if (event.startsWith('onEvent:')) {
    const payload = event.slice('onEvent:'.length);
    return payload.length > 0 && !/\s/u.test(payload);
  }
  for (const prefix of ['onMessage:', 'onBroadcast:', 'onPanel:'] as const) {
    if (event.startsWith(prefix)) {
      const payload = event.slice(prefix.length);
      return payload.trim().length > 0;
    }
  }
  return false;
}

function parseActivationEvents(value: unknown, context: string): readonly string[] {
  if (value === undefined) {
    return Object.freeze([]);
  }
  const events = stringArray(value, context);
  for (const event of events) {
    if (!isValidActivationEvent(event)) {
      throw new Error(`${context} contains unsupported activation event "${event}"`);
    }
  }
  return Object.freeze(events);
}

function parsePluginDependencies(
  value: unknown,
  pluginName: string,
  context: string,
): Readonly<Record<string, string>> {
  if (value === undefined) {
    return Object.freeze({});
  }
  const input = record(value, context);
  const entries: [string, string][] = [];
  for (const [depName, rawRange] of Object.entries(input)) {
    if (!PACKAGE_NAME_PATTERN.test(depName)) {
      throw new Error(`${context} dependency name "${depName}" is invalid`);
    }
    if (depName === pluginName) {
      throw new Error(`Plugin ${pluginName} cannot declare a pluginDependency on itself`);
    }
    const range = nonEmptyString(rawRange, `${context}["${depName}"]`);
    if (semver.validRange(range) === null) {
      throw new Error(`${context}["${depName}"] must be a valid SemVer range`);
    }
    entries.push([depName, range]);
  }
  return Object.freeze(Object.fromEntries(entries));
}

function parseMessageRoutes(value: unknown, context: string): Record<string, readonly string[]> {
  const input = record(value, context);
  return Object.freeze(
    Object.fromEntries(
      Object.entries(input).map(([name, routes]) => [
        nonEmptyString(name, `${context} route name`),
        Object.freeze(stringArray(routes, `${context}.${name}`)),
      ]),
    ),
  );
}

function parsePanel(value: unknown, context: string): PluginPanelManifest {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${context} must be an object with an entry field`);
  }
  const input = record(value, context);
  exactKeys(
    input,
    ['entry', 'title', 'titleKey', 'width', 'height', 'minWidth', 'minHeight', 'multiInstance'],
    context,
  );
  const entry = portableRelativePath(input.entry, `${context}.entry`);
  if (!isDistPanelEntry(entry)) {
    throw new Error(`${context} entry must point to a dist index.html file`);
  }
  const optionalString = (key: 'title' | 'titleKey') =>
    input[key] === undefined ? undefined : nonEmptyString(input[key], `${context}.${key}`);
  const optionalNumber = (key: 'width' | 'height' | 'minWidth' | 'minHeight') =>
    input[key] === undefined ? undefined : finiteNumber(input[key], `${context}.${key}`);
  if (input.multiInstance !== undefined && typeof input.multiInstance !== 'boolean') {
    throw new Error(`${context}.multiInstance must be a boolean`);
  }
  const title = optionalString('title');
  const titleKey = optionalString('titleKey');
  const width = optionalNumber('width');
  const height = optionalNumber('height');
  const minWidth = optionalNumber('minWidth');
  const minHeight = optionalNumber('minHeight');
  return Object.freeze({
    entry,
    ...(title === undefined ? {} : { title }),
    ...(titleKey === undefined ? {} : { titleKey }),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...(minWidth === undefined ? {} : { minWidth }),
    ...(minHeight === undefined ? {} : { minHeight }),
    ...(input.multiInstance === undefined ? {} : { multiInstance: input.multiInstance }),
  });
}

function cloneJsonArray(value: unknown, context: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error(`${context} must be an array`);
  try {
    const json = JSON.stringify(value);
    if (json === undefined) throw new Error('not serializable');
    return Object.freeze(JSON.parse(json) as unknown[]);
  } catch (error) {
    throw new Error(`${context} must contain JSON-serializable values`, { cause: error });
  }
}

export function parsePluginPackageManifest(
  value: unknown,
  options?: ParsePluginManifestOptions,
): PluginPackageManifest {
  const { manifestKeys, legacyManifestKeys } = validateManifestKeyConfig(options);
  const legacyKeySet = new Set(legacyManifestKeys);

  const pkg = record(value, 'Plugin package manifest');
  const name = nonEmptyString(pkg.name, 'Plugin package name');
  if (!PACKAGE_NAME_PATTERN.test(name)) throw new Error('Plugin package name is invalid');
  const version = nonEmptyString(pkg.version, `Plugin ${name} version`);
  if (semver.valid(version) !== version)
    throw new Error(`Plugin ${name} version must be canonical SemVer`);
  const main = portableRelativePath(pkg.main, `Plugin ${name} main`);
  if (!isDistJavaScriptEntry(main)) {
    throw new Error(`Plugin ${name} main must point to a dist JavaScript entry`);
  }

  const matchedKeys = manifestKeys.filter(
    (key) => Object.prototype.hasOwnProperty.call(pkg, key) && pkg[key] !== undefined,
  );
  if (matchedKeys.length === 0) {
    throw new Error(
      `Plugin ${name} must declare a manifest object under one of: ${manifestKeys.join(', ')}`,
    );
  }
  if (matchedKeys.length > 1) {
    throw new Error(
      `Plugin ${name} cannot declare multiple manifest keys (${matchedKeys.join(', ')})`,
    );
  }

  const manifestKey = matchedKeys[0]!;
  const definitionFormat: PluginDefinitionFormat = legacyKeySet.has(manifestKey)
    ? 'legacy-bridge'
    : 'esm';
  const manifestSection = record(pkg[manifestKey], `Plugin ${name} ${manifestKey}`);
  exactKeys(
    manifestSection,
    [
      'schemaVersion',
      'activationEvents',
      'pluginDependencies',
      'capabilities',
      'assets',
      'contribute',
    ],
    `Plugin ${name} ${manifestKey}`,
  );
  const schemaVersion = manifestSection.schemaVersion ?? PLUGIN_PACKAGE_SCHEMA_VERSION;
  if (schemaVersion !== PLUGIN_PACKAGE_SCHEMA_VERSION) {
    throw new Error(
      `Plugin ${name} has unsupported ${manifestKey}.schemaVersion ${String(schemaVersion)}`,
    );
  }

  const activationEvents = parseActivationEvents(
    manifestSection.activationEvents,
    `Plugin ${name} activationEvents`,
  );
  const pluginDependencies = parsePluginDependencies(
    manifestSection.pluginDependencies,
    name,
    `Plugin ${name} pluginDependencies`,
  );

  const rawCapabilities =
    manifestSection.capabilities === undefined
      ? []
      : stringArray(manifestSection.capabilities, `Plugin ${name} capabilities`);
  const capabilities = rawCapabilities.map((capability) => {
    if (!(PLUGIN_CAPABILITIES as readonly string[]).includes(capability)) {
      throw new Error(`Plugin ${name} capability ${capability} is unknown`);
    }
    return capability as PluginCapability;
  });

  const assetsInput =
    manifestSection.assets === undefined
      ? {}
      : record(manifestSection.assets, `Plugin ${name} assets`);
  exactKeys(assetsInput, ['public'], `Plugin ${name} assets`);
  const publicAssets =
    assetsInput.public === undefined
      ? []
      : stringArray(assetsInput.public, `Plugin ${name} public assets`).map((entry, index) =>
          portableRelativePath(entry, `Plugin ${name} public assets[${index}]`),
        );

  const contributeInput =
    manifestSection.contribute === undefined
      ? {}
      : record(manifestSection.contribute, `Plugin ${name} contribute`);
  exactKeys(contributeInput, ['panel', 'menu', 'message'], `Plugin ${name} contribute`);
  const panelInput =
    contributeInput.panel === undefined
      ? undefined
      : record(contributeInput.panel, `Plugin ${name} panels`);
  const panels =
    panelInput === undefined
      ? undefined
      : Object.freeze(
          Object.fromEntries(
            Object.entries(panelInput).map(([panelName, panel]) => [
              nonEmptyString(panelName, `Plugin ${name} panel name`),
              parsePanel(panel, `Plugin ${name} panel ${panelName}`),
            ]),
          ),
        );
  const messageInput =
    contributeInput.message === undefined
      ? undefined
      : record(contributeInput.message, `Plugin ${name} message`);
  if (messageInput) exactKeys(messageInput, ['request', 'broadcast'], `Plugin ${name} message`);
  const message =
    messageInput === undefined
      ? undefined
      : Object.freeze({
          ...(messageInput.request === undefined
            ? {}
            : {
                request: parseMessageRoutes(messageInput.request, `Plugin ${name} message.request`),
              }),
          ...(messageInput.broadcast === undefined
            ? {}
            : {
                broadcast: parseMessageRoutes(
                  messageInput.broadcast,
                  `Plugin ${name} message.broadcast`,
                ),
              }),
        });

  return Object.freeze({
    schemaVersion: PLUGIN_PACKAGE_SCHEMA_VERSION,
    manifestKey,
    definitionFormat,
    name,
    version,
    main,
    activationEvents,
    pluginDependencies,
    capabilities: Object.freeze(capabilities),
    assets: Object.freeze({ public: Object.freeze(publicAssets) }),
    contribute: Object.freeze({
      ...(panels === undefined ? {} : { panel: panels }),
      ...(contributeInput.menu === undefined
        ? {}
        : {
            menu: cloneJsonArray(contributeInput.menu, `Plugin ${name} menu`),
          }),
      ...(message === undefined ? {} : { message }),
    }),
  });
}
