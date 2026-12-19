# Security Policy

## Supported versions

Security fixes are provided for the latest `1.x` release line only.

## Reporting a vulnerability

Do not open a public issue for a suspected vulnerability. Use GitHub's private vulnerability
reporting for `itharbors/magnet`. Include affected versions, impact, reproduction steps, and any
suggested mitigation.

## Runtime trust model

Magnet provides three configurable execution tiers (`'in-process' | 'worker' | 'process'`):

- **`'in-process'` (default)**: Executes plugin JavaScript directly inside the host Node.js process with zero serialization overhead. Suitable only for fully trusted built-in plugins.
- **`'worker'`**: Runs the plugin inside an isolated `node:worker_threads` V8 isolate with sanitized environment variables, optional heap `workerLimits`, hard timeout termination (`worker.terminate()`), and complete ESM module cache release on unload.
- **`'process'`**: Runs the plugin inside a dedicated `node:child_process` with sanitized environment variables, hard `SIGKILL` timeout termination, and the Node.js Permission Model (`--permission`) restricting `--allow-fs-read` to the plugin package and runtime directories and `--allow-fs-write` strictly to the plugin's isolated `data`, `cache`, and `temp` directories while denying child process, worker, native addon, and WASI capabilities by default.

Hosts loading external or untrusted plugins must configure `'process'` isolation (e.g. `new PluginModule({ execution: { byKind: { external: 'process' } } })`) and establish package provenance before registration. See [`docs/specs/security-and-storage.md`](./docs/specs/security-and-storage.md) for the complete normative security specification.
