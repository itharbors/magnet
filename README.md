# Magnet

[![CI](https://github.com/itharbors/magnet/actions/workflows/ci.yml/badge.svg)](https://github.com/itharbors/magnet/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](./LICENSE)

[English](./README.md) · [简体中文](./README.zh-CN.md)

Magnet is the host-agnostic plugin runtime used by Harbors-compatible Node.js applications. It
validates plugin manifests, loads plugin entry points, manages lifecycle transitions, isolates
plugin-owned storage, and exposes typed contracts for session and application hosts.

## Status

Magnet `1.0.0` is a standalone ESM package. Public runtime contracts, plugin authoring helpers,
and package subpaths follow Semantic Versioning.

## Requirements

- Node.js 22.13 or newer
- ESM (`"type": "module"`)

## Install

```sh
npm install @itharbors/magnet
```

For local development or consuming from a checkout:

```sh
git clone https://github.com/itharbors/magnet.git
cd magnet
npm ci
npm run build
```

## Plugin package contract

A plugin is an ESM npm package whose `main` points to built JavaScript under `dist` and whose
`"magnet"` field declares its runtime contract (the legacy `"ce-editor"` manifest key and
`editor.plugin.define` global bridge remain supported for backward compatibility with existing
Harbors plugins):

```json
{
  "$schema": "node_modules/@itharbors/magnet/schema.json",
  "name": "@example/hello-plugin",
  "version": "1.0.0",
  "type": "module",
  "main": "./main/dist/index.js",
  "magnet": {
    "schemaVersion": 1,
    "activationEvents": ["onStartup"],
    "pluginDependencies": {},
    "capabilities": [],
    "contribute": {
      "message": {
        "request": {
          "hello": ["greet"]
        }
      }
    }
  }
}
```

Modern `"magnet"` plugins export their definition as the default ESM export using the lightweight
`@itharbors/magnet/plugin` entry (lock-free and concurrent across sessions):

```ts
import { defineSessionPlugin } from '@itharbors/magnet/plugin';

export default defineSessionPlugin({
  lifecycle: {
    load(runtime) {
      runtime.message.registerRequest('', 'hello', (name) => `Hello ${String(name)}`);
      runtime.onDispose(() => {
        // Automatic LIFO teardown alongside host registrations
      });
    },
  },
  methods: {
    greet(name: string) {
      return `Hello ${name}`;
    },
  },
});
```

## Host integration

```ts
import { PluginModule, type PluginRuntimeHost } from '@itharbors/magnet';

const plugins = new PluginModule();
await plugins.register('/absolute/path/to/plugin');
await plugins.load('/absolute/path/to/plugin', {
  scope: 'session',
  host: yourHost satisfies PluginRuntimeHost,
  paths: {
    roots: {
      applicationData: '/absolute/application-data',
      data: '/absolute/application-data/plugins/data',
      cache: '/absolute/application-data/plugins/cache',
      temp: '/absolute/application-data/plugins/temp',
    },
    legacyDataDirectories: [],
  },
});
```

The root `@itharbors/magnet` export provides the host runtime, DAG and lazy activation orchestrator,
storage, credentials, and typed host contracts. Dedicated subpaths are also exported for plugin
authors (`@itharbors/magnet/plugin`), pure manifest validation (`@itharbors/magnet/manifest`), and
static JSON Schema validation (`@itharbors/magnet/schema.json`).

## Security boundaries

- Plugin entry points and panel assets must remain inside their package and point to built `dist`
  artifacts.
- Plugin storage uses owner hashes, private directory permissions where supported, and fail-closed
  checks against symlink and path-replacement attacks.
- Credential facades are capability-gated and revoked before plugin teardown; host registrations are
  tracked in a dual-binding ledger with three-state runtime revocation fencing.
- Magnet supports three configurable execution modes (`'in-process' | 'worker' | 'process'`). The
  default `'in-process'` mode runs directly in the host process for trusted built-ins; hosts loading
  external or untrusted plugins should configure `'worker'` or `'process'` isolation (`'process'`
  enforces sanitized environment variables, `SIGKILL` timeout termination, and Node.js `--permission`
  filesystem/capability sandboxing).

Report vulnerabilities according to [SECURITY.md](SECURITY.md).

## Design documentation

The [`docs/`](./docs/README.md) directory is the **single source of truth** for Magnet's architecture, normative specifications, architectural decision records (ADRs), and roadmap:

- [Architecture Overview](./docs/architecture.md)
- [Manifest & Package Contract Specification](./docs/specs/manifest-contract.md)
- [Lifecycle & Host Runtime Specification](./docs/specs/lifecycle-and-runtime.md)
- [Security, Storage Isolation & Credential Specification](./docs/specs/security-and-storage.md)
- [Architecture Decisions (ADR)](./docs/adr/README.md) & [Roadmap](./docs/roadmap.md)

## Development

```sh
npm ci
npm run check
```

`npm run check` runs formatting, linting, type checking, coverage-enforced tests, compilation,
manifest linting, tarball-content checks, and an installation/import smoke test in a temporary
consumer project.

## License

Licensed under the [Apache License 2.0](./LICENSE). See [NOTICE](./NOTICE) for attribution details.
