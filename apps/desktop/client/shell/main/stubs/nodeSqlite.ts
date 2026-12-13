// Electron 37's bundled Node loads node:sqlite with a native segfault (not a
// catchable error). The bundler hoists undici's lazy runtime-feature probe
// (via model-protocols' Agent import) into a top-level require, so this stub
// must load *successfully* — throwing here crashes the main process at module
// load. The probe will report the feature as present, which is harmless: this
// app never instantiates undici's SqliteCacheStore http cache. See
// electron.vite.config.ts main.resolve.alias (2026-09-28 combined gate).
export {};
