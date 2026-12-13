import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LocalEmbeddingError, type RuntimeBuild } from '../types';
import type { TransformersModule } from '../transformersBackend';
import * as runtimeCatalog from './runtimeCatalog';
import type { EmbeddingRuntimeCatalog, OrtComponentCatalog } from './runtimeCatalog';
import {
  isLinkFreeRuntimeDirectory,
  resolveEmbeddingRuntimeRoot,
  type ResolveEmbeddingRuntimeRootOptions,
  type ResolvedEmbeddingRuntimeRoot,
} from './runtimeRootResolver';

type CatalogFile = Readonly<{ path: string; size: number; sha256: string }>;
interface CheckedDirectory {
  directory: string;
  nativePayloadSha256: string;
  assertUnchanged(signal?: AbortSignal): Promise<void>;
}
export interface EmbeddingRuntimeAdmission {
  readonly directory: string;
  readonly entry: string;
  readonly build: Readonly<RuntimeBuild>;
}
export interface OrtComponentAdmission {
  readonly directory: string;
  readonly entry: string;
  readonly nativePayloadSha256: string;
  readonly ort: '1.31.1';
  readonly platform: RuntimeBuild['platform'];
  readonly arch: RuntimeBuild['arch'];
}
export interface AdmitEmbeddingRuntimeOptions {
  readonly platform?: string;
  readonly arch?: string;
  readonly catalog?: EmbeddingRuntimeCatalog;
}
export interface AdmitOrtComponentOptions {
  readonly platform?: string;
  readonly arch?: string;
  readonly catalog?: OrtComponentCatalog;
}
// These are in-process capabilities, not serializable evidence or renderer inputs.
const embeddings = new WeakMap<EmbeddingRuntimeAdmission, CheckedDirectory>();
const components = new WeakMap<OrtComponentAdmission, CheckedDirectory>();

interface RuntimeCatalogBindings {
  readonly ORT_COMPONENT_ENTRY: string;
  readonly getOrtComponentFiles?: (platform?: string, arch?: string) => ReadonlyArray<CatalogFile>;
  readonly getOrtComponentCatalog?: (
    platform?: string,
    arch?: string,
  ) => OrtComponentCatalog | undefined;
  readonly ORT_COMPONENT_FILES?: ReadonlyArray<CatalogFile>;
  readonly getEmbeddingRuntimeCatalogs?: () => readonly EmbeddingRuntimeCatalog[];
  readonly EMBEDDING_RUNTIME_CATALOGS?: readonly EmbeddingRuntimeCatalog[];
}
const catalogBindings = runtimeCatalog as unknown as RuntimeCatalogBindings;

function resolvedEmbeddingCatalogs(): readonly EmbeddingRuntimeCatalog[] {
  if (
    Object.hasOwn(catalogBindings, 'getEmbeddingRuntimeCatalogs') &&
    typeof catalogBindings.getEmbeddingRuntimeCatalogs === 'function'
  ) {
    return catalogBindings.getEmbeddingRuntimeCatalogs();
  }
  return Object.hasOwn(catalogBindings, 'EMBEDDING_RUNTIME_CATALOGS')
    ? (catalogBindings.EMBEDDING_RUNTIME_CATALOGS ?? [])
    : [];
}
function resolvedOrtComponentFiles(): ReadonlyArray<CatalogFile> {
  if (
    Object.hasOwn(catalogBindings, 'getOrtComponentFiles') &&
    typeof catalogBindings.getOrtComponentFiles === 'function'
  ) {
    return catalogBindings.getOrtComponentFiles();
  }
  return Object.hasOwn(catalogBindings, 'ORT_COMPONENT_FILES')
    ? (catalogBindings.ORT_COMPONENT_FILES ?? [])
    : [];
}

function artifactError(message: string, cause?: unknown): LocalEmbeddingError {
  return new LocalEmbeddingError(
    'artifact-invalid',
    message,
    cause === undefined ? undefined : { cause },
  );
}
export function embeddingRuntimeCatalog(
  platform: string = process.platform,
  arch: string = process.arch,
): EmbeddingRuntimeCatalog | undefined {
  return resolvedEmbeddingCatalogs().find(
    (catalog) => catalog.platform === platform && catalog.arch === arch,
  );
}
export function ortComponentCatalog(
  platform: string = process.platform,
  arch: string = process.arch,
): OrtComponentCatalog | undefined {
  if (
    Object.hasOwn(catalogBindings, 'getOrtComponentCatalog') &&
    typeof catalogBindings.getOrtComponentCatalog === 'function'
  ) {
    return catalogBindings.getOrtComponentCatalog(platform, arch);
  }
  return undefined;
}
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}
/** Closed catalog, ordinary immutable app-owned directory, no resolver/cache search or repair. */
async function checkDirectory(
  directory: string,
  files: readonly CatalogFile[],
  signal?: AbortSignal,
): Promise<CheckedDirectory> {
  signal?.throwIfAborted();
  const root = path.resolve(directory);
  const tree = new Map<string, Map<string, 'directory' | 'file'>>([['', new Map()]]);
  for (const file of files) {
    const segments = file.path.split('/');
    if (
      segments.some(
        (segment) =>
          !segment ||
          segment === '.' ||
          segment === '..' ||
          /[\\:]/.test(segment) ||
          segment.includes('\0'),
      ) ||
      path.posix.isAbsolute(file.path) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      !/^[a-f0-9]{64}$/.test(file.sha256)
    ) {
      throw artifactError('Invalid closed runtime catalog');
    }
    let parent = '';
    segments.forEach((segment, index) => {
      const directoryNode = index < segments.length - 1;
      const children = tree.get(parent)!;
      if (children.has(segment) && children.get(segment) !== (directoryNode ? 'directory' : 'file'))
        throw artifactError('Conflicting runtime catalog path');
      children.set(segment, directoryNode ? 'directory' : 'file');
      if (directoryNode) {
        parent = parent ? parent + '/' + segment : segment;
        if (!tree.has(parent)) tree.set(parent, new Map());
      }
    });
  }
  const isLinkFreeRoot = async (): Promise<boolean> =>
    isLinkFreeRuntimeDirectory(root, process.platform);
  const state = async (nextSignal?: AbortSignal): Promise<string> => {
    nextSignal?.throwIfAborted();
    if (!(await isLinkFreeRoot())) throw artifactError('Runtime root traverses a link');
    const records: string[][] = [];
    const names = ['', ...tree.keys()]
      .filter((name, index, all) => all.indexOf(name) === index)
      .sort();
    for (const name of names) {
      nextSignal?.throwIfAborted();
      const stat = await lstat(path.join(root, name), { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw artifactError('Runtime directory/link mismatch');
      const expected = tree.get(name)!;
      const entries = await readdir(path.join(root, name), { withFileTypes: true });
      if (
        JSON.stringify(entries.map((entry) => entry.name).sort()) !==
        JSON.stringify([...expected.keys()].sort())
      ) {
        throw artifactError('Runtime directory inventory differs from its admitted catalog');
      }
      for (const entry of entries) {
        const kind = expected.get(entry.name);
        if (
          entry.isSymbolicLink() ||
          (kind === 'directory' ? !entry.isDirectory() : !entry.isFile())
        ) {
          throw artifactError('Runtime entry type/link mismatch');
        }
      }
      records.push([
        name,
        stat.dev.toString(),
        stat.ino.toString(),
        stat.size.toString(),
        stat.mtimeNs.toString(),
        stat.ctimeNs.toString(),
      ]);
    }
    for (const file of files) {
      nextSignal?.throwIfAborted();
      const stat = await lstat(path.join(root, file.path), { bigint: true });
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== BigInt(file.size))
        throw artifactError('Runtime file size/type mismatch');
      records.push([
        file.path,
        stat.dev.toString(),
        stat.ino.toString(),
        stat.size.toString(),
        stat.mtimeNs.toString(),
        stat.ctimeNs.toString(),
      ]);
    }
    return JSON.stringify(records);
  };
  try {
    const before = await state(signal);
    const actual: CatalogFile[] = [];
    for (const file of files) {
      signal?.throwIfAborted();
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path.join(root, file.path), {
        signal,
        highWaterMark: 1024 * 1024,
      }))
        hash.update(chunk);
      const digest = hash.digest('hex');
      if (digest !== file.sha256) throw artifactError('Runtime file hash differs: ' + file.path);
      actual.push({ path: file.path, size: file.size, sha256: digest });
    }
    const assertUnchanged = async (nextSignal?: AbortSignal): Promise<void> => {
      try {
        if ((await state(nextSignal)) !== before)
          throw artifactError('Runtime bytes/identity changed during admission/import');
      } catch (error) {
        nextSignal?.throwIfAborted();
        if (error instanceof LocalEmbeddingError) throw error;
        throw artifactError('Runtime identity bookend failed', error);
      }
    };
    await assertUnchanged(signal);
    const native = actual.filter((file) =>
      /(?:\.node|\.dll|\.so(?:\.\d+)*|\.dylib)$/i.test(file.path),
    );
    if (native.length === 0)
      throw artifactError('Runtime admission has no verified native payload');
    return {
      directory: root,
      assertUnchanged,
      nativePayloadSha256: createHash('sha256').update(JSON.stringify(native)).digest('hex'),
    };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof LocalEmbeddingError) throw error;
    throw artifactError('Runtime admission failed before import', error);
  }
}
/** Select an exact admitted target; never import a partial or another target's graph. */
export async function admitEmbeddingRuntime(
  directory: string,
  signal?: AbortSignal,
  options?: AdmitEmbeddingRuntimeOptions,
): Promise<EmbeddingRuntimeAdmission> {
  signal?.throwIfAborted();
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  const catalog = options?.catalog ?? embeddingRuntimeCatalog(platform, arch);
  if (
    !catalog ||
    catalog.platform !== platform ||
    catalog.arch !== arch ||
    catalog.checksumCalibrated === false ||
    catalog.files.length === 0 ||
    catalog.missingArtifacts.length > 0
  ) {
    throw new LocalEmbeddingError(
      'unavailable',
      'Embedding runtime closure is not admitted for ' +
        platform +
        '/' +
        arch +
        ': ' +
        (catalog && catalog.missingArtifacts.length > 0
          ? catalog.missingArtifacts.map((item) => item.name + '@' + item.version).join(', ')
          : catalog?.checksumCalibrated === false
            ? 'checksum calibration required'
            : 'unsupported CPU target'),
    );
  }
  const checked = await checkDirectory(directory, catalog.files, signal);
  const admission: EmbeddingRuntimeAdmission = Object.freeze({
    directory: checked.directory,
    entry: path.join(checked.directory, catalog.entry),
    build: Object.freeze({
      transformers: '4.3.2',
      ort: '1.31.1',
      provider: 'cpu',
      platform: catalog.platform,
      arch: catalog.arch,
      nativePayloadSha256: checked.nativePayloadSha256,
    }),
  });
  embeddings.set(admission, checked);
  return admission;
}
/** Resolves `bundled` -> `userData/local-embedding/runtime/<platform>-<arch>/` and enforces full SHA-256 admission. */
export async function admitEmbeddingRuntimeFromRoots(
  options: ResolveEmbeddingRuntimeRootOptions & {
    readonly signal?: AbortSignal;
    readonly catalog?: EmbeddingRuntimeCatalog;
  },
): Promise<Readonly<{ admission: EmbeddingRuntimeAdmission; root: ResolvedEmbeddingRuntimeRoot }>> {
  options.signal?.throwIfAborted();
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const catalog = options.catalog ?? embeddingRuntimeCatalog(platform, arch);
  if (
    !catalog ||
    catalog.platform !== platform ||
    catalog.arch !== arch ||
    catalog.checksumCalibrated === false ||
    catalog.files.length === 0 ||
    catalog.missingArtifacts.length > 0
  ) {
    throw new LocalEmbeddingError(
      'unavailable',
      'Embedding runtime closure is not admitted for ' +
        platform +
        '/' +
        arch +
        ': ' +
        (catalog && catalog.missingArtifacts.length > 0
          ? catalog.missingArtifacts.map((item) => item.name + '@' + item.version).join(', ')
          : catalog?.checksumCalibrated === false
            ? 'checksum calibration required'
            : 'unsupported CPU target'),
    );
  }
  const resolved = await resolveEmbeddingRuntimeRoot({
    bundledRoot: options.bundledRoot,
    userDataRoot: options.userDataRoot,
    platform,
    arch,
    mode: 'embedding',
    catalog,
    isLinkFreeDirectory: options.isLinkFreeDirectory,
  });
  if (!resolved) {
    throw artifactError(
      `No valid link-free local-embedding runtime root found for ${platform}/${arch}`,
    );
  }
  const admission = await admitEmbeddingRuntime(resolved.directory, options.signal, {
    platform,
    arch,
    catalog,
  });
  return Object.freeze({ admission, root: resolved });
}
export async function admitOrtComponent(
  directory: string,
  signal?: AbortSignal,
  options?: AdmitOrtComponentOptions,
): Promise<OrtComponentAdmission> {
  signal?.throwIfAborted();
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  const hasV2OrtCatalog =
    options?.catalog !== undefined ||
    (Object.hasOwn(catalogBindings, 'getOrtComponentCatalog') &&
      typeof catalogBindings.getOrtComponentCatalog === 'function');

  if (hasV2OrtCatalog) {
    const catalog = options?.catalog ?? ortComponentCatalog(platform, arch);
    if (
      !catalog ||
      catalog.platform !== platform ||
      catalog.arch !== arch ||
      catalog.checksumCalibrated === false ||
      catalog.files.length === 0 ||
      catalog.missingArtifacts.length > 0
    ) {
      throw new LocalEmbeddingError(
        'unavailable',
        'ORT component-only diagnostic catalog is not admitted for ' +
          platform +
          '/' +
          arch +
          ': ' +
          (catalog && catalog.missingArtifacts.length > 0
            ? catalog.missingArtifacts.map((item) => item.name + '@' + item.version).join(', ')
            : catalog?.checksumCalibrated === false
              ? 'checksum calibration required'
              : 'unsupported CPU target'),
      );
    }
    const checked = await checkDirectory(directory, catalog.files, signal);
    const admission: OrtComponentAdmission = Object.freeze({
      directory: checked.directory,
      entry: path.join(checked.directory, catalog.entry),
      nativePayloadSha256: checked.nativePayloadSha256,
      ort: '1.31.1',
      platform: catalog.platform,
      arch: catalog.arch,
    });
    components.set(admission, checked);
    return admission;
  }

  // Legacy v1 mock compatibility path (only when runtimeCatalog mock omits `getOrtComponentCatalog`).
  if (platform !== 'win32' || arch !== 'x64') {
    throw new LocalEmbeddingError(
      'unavailable',
      'The ORT component-only diagnostic catalog is Windows x64 only; no foreign component admission',
    );
  }
  const checked = await checkDirectory(directory, resolvedOrtComponentFiles(), signal);
  const admission: OrtComponentAdmission = Object.freeze({
    directory: checked.directory,
    entry: path.join(checked.directory, catalogBindings.ORT_COMPONENT_ENTRY),
    nativePayloadSha256: checked.nativePayloadSha256,
    ort: '1.31.1',
    platform: 'win32',
    arch: 'x64',
  });
  components.set(admission, checked);
  return admission;
}
async function importChecked(
  checked: CheckedDirectory,
  entry: string,
  signal?: AbortSignal,
): Promise<unknown> {
  await checked.assertUnchanged(signal); // Nothing imported on ordinary pre-import drift.
  try {
    const module: unknown = await import(pathToFileURL(entry).href);
    signal?.throwIfAborted();
    await checked.assertUnchanged(signal);
    return module;
  } catch (error) {
    // An attempted native import may have constructed resources with no reachable handle.
    throw new LocalEmbeddingError(
      'fresh-process-required',
      'Admitted native module import did not complete; retire this owned worker',
      { cause: error },
    );
  }
}
export async function importEmbeddingModule(
  admission: EmbeddingRuntimeAdmission,
  signal?: AbortSignal,
): Promise<TransformersModule> {
  const checked = embeddings.get(admission);
  if (!checked)
    throw new LocalEmbeddingError('unavailable', 'Unrecognized embedding runtime capability');
  const module = await importChecked(checked, admission.entry, signal);
  if (
    !record(module) ||
    !record(module.env) ||
    module.env.version !== '4.3.2' ||
    !record(module.env.backends) ||
    !record(module.env.backends.onnx) ||
    !record(module.env.backends.onnx.versions) ||
    module.env.backends.onnx.versions.node !== '1.31.1'
  ) {
    throw new LocalEmbeddingError(
      'fresh-process-required',
      'Imported runtime observable versions differ; retire this owned worker',
    );
  }
  return module as unknown as TransformersModule;
}
export async function importOrtComponent(
  admission: OrtComponentAdmission,
  signal?: AbortSignal,
): Promise<unknown> {
  const checked = components.get(admission);
  if (!checked)
    throw new LocalEmbeddingError('unavailable', 'Unrecognized ORT component capability');
  return importChecked(checked, admission.entry, signal);
}
/** Raw ORT belongs to the same full, recognized runtime capability, never the component-only catalog. */
export async function importEmbeddingOrt(
  admission: EmbeddingRuntimeAdmission,
  signal?: AbortSignal,
): Promise<unknown> {
  const checked = embeddings.get(admission);
  if (!checked)
    throw new LocalEmbeddingError('unavailable', 'Unrecognized embedding runtime capability');
  const module = await importChecked(
    checked,
    path.join(checked.directory, 'node_modules/onnxruntime-node/dist/index.js'),
    signal,
  );
  if (
    !record(module) ||
    !record(module.env) ||
    !record(module.env.versions) ||
    module.env.versions.node !== '1.31.1' ||
    typeof module.Tensor !== 'function' ||
    (!record(module.InferenceSession) && typeof module.InferenceSession !== 'function') ||
    typeof (module.InferenceSession as { create?: unknown }).create !== 'function'
  ) {
    throw new LocalEmbeddingError(
      'fresh-process-required',
      'Admitted raw ORT observable surface differs',
    );
  }
  return module;
}
/** Same recognized ordinary runtime closure; never resolve Sharp from Main/global dependencies. */
export async function importEmbeddingSharp(
  admission: EmbeddingRuntimeAdmission,
  signal?: AbortSignal,
): Promise<unknown> {
  const checked = embeddings.get(admission);
  if (!checked)
    throw new LocalEmbeddingError('unavailable', 'Unrecognized embedding runtime capability');
  return importChecked(
    checked,
    path.join(checked.directory, 'node_modules/sharp/dist/index.mjs'),
    signal,
  );
}
