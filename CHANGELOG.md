# Changelog

All notable changes to Magnet will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.0] - 2026-12-19

### Added

- Delayed readiness visibility boundary, per-plugin FIFO scheduling with Singleflight deduplication, phased lifecycle timeouts (`PluginLifecycleTimeoutError`), and symmetric peer `attach`/`detach` fault isolation (`onPeerError`).
- Scoped disposables (`runtime.onDispose`), dual-binding host resource ledger for automatic LIFO rollback and orphaned delegated cleanup, and three-state runtime revocation fencing (`PluginRuntimeRevokedError`).
- Dual-track manifest & ESM plugin protocol (`"magnet"` lock-free concurrent ESM track + `"ce-editor"` legacy bridge compatibility), configurable host manifest keys and delegate owners, `@itharbors/magnet/plugin` author subpath (`definePlugin`, `defineSessionPlugin`, `defineApplicationPlugin`), module-augmentable `PluginServiceRegistry` & `PluginMethodRegistry`, and bundled JSON Schema (`@itharbors/magnet/schema.json`).
- `pluginDependencies` DAG validation, bottom-up topological layered `load` / `loadAll`, reverse-dependency protection and reverse-topological `unload(..., { cascade: true })` / `unloadAll`, and static contribution consistency policy (`PluginUndeclaredContributionError`).
- Static routing index & `activationEvents` lazy activation (`activateStartup`, `activateByEvent`, `activateForMessageRequest`, `activateForBroadcast`, `activateForPanel`, `callPluginAsync`) with `AsyncLocalStorage` circular wakeup detection.
- Pluggable three-tier execution runners (`'in-process' | 'worker' | 'process'`), Node.js Permission Model minimal filesystem/env sandbox for `'process'` mode, hard-kill timeout termination, and automatic crash convergence (`onPluginCrash`).

## [0.0.1] - 2026-08-15

### Added

- Standalone plugin manifest parsing and validation.
- Plugin registration, loading, lifecycle, and method dispatch.
- Session and application host contracts.
- Owner-isolated plugin data, cache, temporary, and legacy storage paths.
- Revocable credential capability facade.
- TypeScript declarations and a dedicated manifest export.

[Unreleased]: https://github.com/itharbors/magnet/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/itharbors/magnet/compare/v0.0.1...v1.0.0
[0.0.1]: https://github.com/itharbors/magnet/releases/tag/v0.0.1
