// CodeMode and QuickJS stay as complete ESM packages outside asar. The bundled
// main process injects paths selected from their pinned package exports.

import { createRequire } from 'node:module';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface CodeModeResources {
  /** worker 入口绝对路径（此 string 合同返回绝对路径；实测拒绝的是 file:// 字符串，不推断 URL 对象行为）。 */
  readonly workerUrl: string;
  /** quickjs.wasm 绝对路径。 */
  readonly wasmPath: string;
}

export class CodeModeResourceError extends Error {
  constructor(message: string) {
    super(`codemode resource missing: ${message}`);
    this.name = 'CodeModeResourceError';
  }
}

let override: CodeModeResources | undefined;
let configurationError: CodeModeResourceError | undefined;

export interface CodeModeResourceContext {
  readonly isPackaged: boolean;
  readonly resourcesPath: string;
  readonly appPath: string;
  readonly mainDir: string;
}

/** 宿主注入覆盖（electron-vite bundle / asar 场景；bundled-resources 合同）。 */
export function setCodeModeResources(resources: CodeModeResources | undefined): void {
  override = resources;
  configurationError = undefined;
  wasmCompileCache.clear();
}

const PI_CODEMODE_WORKER_SPEC = '@earendil-works/pi-codemode/worker';
const QUICKJS_WASM_SPEC = 'quickjs-wasi/quickjs.wasm';

function requireFile(candidate: string, label: string): string {
  if (!isAbsolute(candidate))
    throw new CodeModeResourceError(`${label} is not an absolute path: ${candidate}`);
  try {
    if (statSync(candidate).isFile()) return candidate;
  } catch {
    // Report the exact candidate for missing or unreadable files.
  }
  throw new CodeModeResourceError(`${label} is not a readable file: ${candidate}`);
}

function readPackage(packageRoot: string, name: string, version: string): Record<string, unknown> {
  const metadataPath = requireFile(join(packageRoot, 'package.json'), `${name} metadata`);
  let metadata: Record<string, unknown>;
  try {
    metadata = JSON.parse(readFileSync(metadataPath, 'utf8')) as Record<string, unknown>;
  } catch {
    throw new CodeModeResourceError(`invalid package metadata: ${metadataPath}`);
  }
  if (
    metadata === null ||
    metadata.name !== name ||
    metadata.version !== version ||
    metadata.type !== 'module'
  ) {
    throw new CodeModeResourceError(
      `unsupported ${name} metadata (expected ${version}, ESM): ${metadataPath}`,
    );
  }
  return metadata;
}

function exportedFile(packageRoot: string, target: unknown, label: string): string {
  if (typeof target !== 'string' || !target.startsWith('./')) {
    throw new CodeModeResourceError(
      `unsupported ${label} export in ${join(packageRoot, 'package.json')}`,
    );
  }
  const candidate = resolve(packageRoot, target);
  const inside = relative(packageRoot, candidate);
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new CodeModeResourceError(`${label} export leaves package: ${target}`);
  }
  return requireFile(candidate, label);
}

/** Select the declared import export, never a guessed deep entry or a CJS condition override. */
export function resolveCodeModePackageResources(nodeModulesDir: string): CodeModeResources {
  const workerRoot = join(nodeModulesDir, '@earendil-works', 'pi-codemode');
  const workerPackage = readPackage(workerRoot, '@earendil-works/pi-codemode', '1.11.0');
  const workerExports = workerPackage.exports as Record<string, { import?: unknown }> | undefined;
  const workerUrl = exportedFile(workerRoot, workerExports?.['./worker']?.import, 'worker import');
  requireFile(join(dirname(workerUrl), 'vm.js'), 'worker vm');
  requireFile(join(dirname(workerUrl), 'prelude-source.js'), 'worker prelude');
  requireFile(join(dirname(workerUrl), 'protocol.js'), 'worker protocol');

  const wasmRoot = join(nodeModulesDir, 'quickjs-wasi');
  const wasmPackage = readPackage(wasmRoot, 'quickjs-wasi', '3.10.0');
  const wasmExports = wasmPackage.exports as Record<string, unknown> | undefined;
  const runtimeExport = wasmExports?.['.'] as { default?: unknown } | undefined;
  exportedFile(wasmRoot, runtimeExport?.default, 'QuickJS runtime');
  const wasmPath = exportedFile(wasmRoot, wasmExports?.['./quickjs.wasm'], 'QuickJS WASM');
  return { workerUrl, wasmPath };
}

/** Called after private-profile bootstrap, before recovery and IPC consumers. */
export function configureCodeModeResources(context: CodeModeResourceContext): CodeModeResources {
  const candidates = context.isPackaged
    ? [join(context.resourcesPath, 'app.asar.unpacked', 'node_modules')]
    : [
        ...new Set([
          join(context.appPath, 'node_modules'),
          resolve(context.mainDir, '..', '..', 'node_modules'),
          resolve(context.mainDir, '..', 'node_modules'),
        ]),
      ];
  const failures: string[] = [];
  for (const candidate of candidates) {
    try {
      const resources = resolveCodeModePackageResources(candidate);
      setCodeModeResources(resources);
      return resources;
    } catch (error) {
      if (!(error instanceof CodeModeResourceError)) throw error;
      failures.push(error.message);
    }
  }
  setCodeModeResources(undefined);
  configurationError = new CodeModeResourceError(
    `startup resolution failed: ${failures.join('; ')}`,
  );
  throw configurationError;
}

function resolveWithImportCondition(specifier: string): string | undefined {
  try {
    if (typeof import.meta.resolve === 'function') {
      const resolved = import.meta.resolve(specifier);
      return fileURLToPath(new URL(resolved));
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** worker 入口绝对路径（new Worker(path, {type:'module'})）。 */
export function resolveCodeModeWorkerUrl(): string {
  if (configurationError !== undefined) throw configurationError;
  const direct = override?.workerUrl ?? resolveWithImportCondition(PI_CODEMODE_WORKER_SPEC);
  if (direct !== undefined && direct.length > 0) {
    let workerPath = direct;
    if (direct.startsWith('file://')) workerPath = fileURLToPath(new URL(direct));
    return requireFile(workerPath, 'worker entry');
  }
  throw new CodeModeResourceError(
    `cannot resolve ${PI_CODEMODE_WORKER_SPEC} (import condition); ` +
      'dev/native requires @earendil-works/pi-codemode@1.11.0 installed, bundled contexts must setCodeModeResources()',
  );
}

/** quickjs.wasm 绝对路径。 */
export function resolveCodeModeWasmPath(): string {
  if (configurationError !== undefined) throw configurationError;
  const direct =
    override?.wasmPath ??
    (() => {
      const require = createRequire(import.meta.url);
      try {
        return require.resolve(QUICKJS_WASM_SPEC);
      } catch {
        return undefined;
      }
    })();
  if (direct === undefined || direct.length === 0) {
    throw new CodeModeResourceError(
      `cannot resolve ${QUICKJS_WASM_SPEC}; bundled contexts must setCodeModeResources()`,
    );
  }
  return requireFile(direct, 'wasm');
}

const wasmCompileCache = new Map<string, WebAssembly.Module>();

/** 按路径编译缓存（stock wasm.ts 同策略：宿主单次编译，worker 复用 Module）。 */
export function loadCodeModeWasm(): WebAssembly.Module {
  const wasmPath = resolveCodeModeWasmPath();
  const cached = wasmCompileCache.get(wasmPath);
  if (cached !== undefined) return cached;
  const bytes = readFileSync(wasmPath);
  const module = new WebAssembly.Module(bytes);
  wasmCompileCache.set(wasmPath, module);
  return module;
}

/** 测试辅助：清编译缓存与覆盖。 */
export function resetCodeModeResourcesForTest(): void {
  setCodeModeResources(undefined);
}
