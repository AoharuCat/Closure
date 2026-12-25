import { createHash } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, realpathSync } from 'node:fs';
import { lstat, open, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { assertPathChainLinkFreeUnderBase } from '../linuxCanonicalRootGuard';
import {
  LocalLlamaError,
  localLlamaCatalogSchema,
  type LocalLlamaCatalog,
} from '@closure/shell-core/model/localLlama/catalog';
import {
  isAllowedMacosSystemSymlinkAncestor,
  isAllowedRuntimeDylibVersionSymlink,
} from './macosRuntimeSupport';

export const IMPORTED_GGUF_METADATA_FILENAME = 'imported-gguf.json' as const;
export interface AdmitLocalLlamaOptions {
  readonly allowImportedModel?: boolean;
}

export interface LocalLlamaResourceRoots {
  manifestPath: string;
  runtimeRoot: string;
  modelRoot: string;
}
export interface LocalLlamaResources {
  readonly catalog: Readonly<LocalLlamaCatalog>;
  readonly identity: string;
  readonly executable: string;
  readonly modelPath: string;
  readonly projectorPath?: string;
  readonly runtimeRoot: string;
  assertCurrent(): void;
}
const admitted = new WeakSet<object>();
export function assertLocalLlamaResources(resources: LocalLlamaResources): void {
  if (!admitted.has(resources)) throw new LocalLlamaError('resources-not-admitted');
  resources.assertCurrent();
}
function witness(file: string, directory = false, baseDir?: string): string {
  if (process.platform === 'darwin') {
    // On macOS, ONLY the three canonical system root symlinks (`/tmp`, `/var`, `/etc`)
    // are allowed as ancestors; any symlink inside user or runtime dirs is refused.
    for (let current = path.resolve(file); ; ) {
      if (lstatSync(current).isSymbolicLink()) {
        if (!isAllowedMacosSystemSymlinkAncestor(current)) {
          throw new LocalLlamaError('resource-not-ordinary');
        }
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  } else {
    // Inspect the managed path chain while tolerating OS-level canonical roots on Linux
    // (e.g. Fedora Atomic `/home -> /var/home`, AppImage mounts) and Windows 8.3 spellings.
    try {
      assertPathChainLinkFreeUnderBase(file, baseDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw error;
      throw new LocalLlamaError('resource-not-ordinary', error);
    }
  }
  const stat = lstatSync(file, { bigint: true });
  if (
    (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1n) ||
    stat.isSymbolicLink()
  )
    throw new LocalLlamaError('resource-not-ordinary');
  return [
    realpathSync.native(file),
    stat.dev,
    stat.ino,
    stat.size,
    stat.mtimeNs,
    stat.ctimeNs,
  ].join(':');
}
async function inventory(root: string, signal?: AbortSignal, prefix = ''): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(path.join(root, prefix), { withFileTypes: true })) {
    signal?.throwIfAborted();
    const relative = prefix + entry.name;
    if (entry.isDirectory()) {
      witness(path.join(root, relative), true, root);
      result.push(...(await inventory(root, signal, relative + '/')));
    } else if (entry.isFile()) result.push(relative);
    else if (entry.isSymbolicLink() && isAllowedRuntimeDylibVersionSymlink(root, relative)) {
      result.push(relative);
    } else throw new LocalLlamaError('runtime-inventory-not-ordinary');
  }
  return result.sort();
}
async function digest(file: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

async function assertGgufMagic(file: string): Promise<void> {
  const handle = await open(file, 'r');
  try {
    const header = Buffer.alloc(4);
    const { bytesRead } = await handle.read(header, 0, 4, 0);
    if (
      bytesRead !== 4 ||
      header[0] !== 0x47 ||
      header[1] !== 0x47 ||
      header[2] !== 0x55 ||
      header[3] !== 0x46
    ) {
      throw new LocalLlamaError('model-invalid');
    }
  } finally {
    await handle.close();
  }
}

/** Hash all supplied bytes before spawn; hot use checks their captured metadata.
 * Immutable application/runtime/model roots during use remain an operator premise. */
export async function admitLocalLlamaResources(
  roots: LocalLlamaResourceRoots,
  signal?: AbortSignal,
  options?: AdmitLocalLlamaOptions,
): Promise<LocalLlamaResources> {
  for (const value of Object.values(roots))
    if (!path.isAbsolute(value)) throw new LocalLlamaError('resource-root-not-absolute');
  signal?.throwIfAborted();
  let manifestWitness: string;
  try {
    manifestWitness = witness(roots.manifestPath);
  } catch (error) {
    throw new LocalLlamaError(
      (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'manifest-missing' : 'manifest-invalid',
      error,
    );
  }
  if ((await lstat(roots.manifestPath)).size > 1024 * 1024)
    throw new LocalLlamaError('manifest-size-limit');
  let catalog: LocalLlamaCatalog;
  try {
    catalog = localLlamaCatalogSchema.parse(
      JSON.parse(await readFile(roots.manifestPath, { encoding: 'utf8', signal })),
    );
  } catch (error) {
    signal?.throwIfAborted();
    throw new LocalLlamaError('manifest-invalid', error);
  }
  if (catalog.target.platform !== process.platform || catalog.target.arch !== process.arch)
    throw new LocalLlamaError('unsupported-target');
  const witnesses = new Map<string, { identity: string; baseDir?: string }>([
    [roots.manifestPath, { identity: manifestWitness }],
  ]);
  const rootWitnesses = new Map<string, string>();
  for (const [root, files, kind] of [
    [roots.runtimeRoot, catalog.runtimeFiles, 'runtime'],
    [roots.modelRoot, catalog.model.files, 'model'],
  ] as const) {
    try {
      rootWitnesses.set(root, witness(root, true));
    } catch (error) {
      throw new LocalLlamaError(
        (error as NodeJS.ErrnoException).code === 'ENOENT' ? `${kind}-missing` : `${kind}-invalid`,
        error,
      );
    }
    const importedMetaPath =
      kind === 'model' && options?.allowImportedModel
        ? path.join(root, IMPORTED_GGUF_METADATA_FILENAME)
        : null;
    if (importedMetaPath && existsSync(importedMetaPath)) {
      let metaWitness: string;
      let parsedMeta: { filename?: unknown; bytes?: unknown; sha256?: unknown };
      try {
        metaWitness = witness(importedMetaPath, false, root);
        if ((await lstat(importedMetaPath)).size > 64 * 1024)
          throw new LocalLlamaError('model-invalid');
        parsedMeta = JSON.parse(await readFile(importedMetaPath, { encoding: 'utf8', signal })) as {
          filename?: unknown;
          bytes?: unknown;
          sha256?: unknown;
        };
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof LocalLlamaError) throw error;
        throw new LocalLlamaError('model-invalid', error);
      }
      if (
        parsedMeta.filename !== catalog.model.gguf ||
        typeof parsedMeta.bytes !== 'number' ||
        !Number.isSafeInteger(parsedMeta.bytes) ||
        parsedMeta.bytes < 64 ||
        typeof parsedMeta.sha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(parsedMeta.sha256)
      ) {
        throw new LocalLlamaError('model-invalid');
      }
      const ggufPath = path.join(root, catalog.model.gguf);
      assertWithinProject(root, ggufPath);
      try {
        const before = witness(ggufPath, false, root);
        await assertGgufMagic(ggufPath);
        if (
          (await lstat(ggufPath)).size !== parsedMeta.bytes ||
          (await digest(ggufPath, signal)) !== parsedMeta.sha256 ||
          witness(ggufPath, false, root) !== before ||
          witness(importedMetaPath, false, root) !== metaWitness
        ) {
          throw new LocalLlamaError('model-digest-mismatch');
        }
        witnesses.set(importedMetaPath, { identity: metaWitness, baseDir: root });
        witnesses.set(ggufPath, { identity: before, baseDir: root });
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof LocalLlamaError) throw error;
        throw new LocalLlamaError(
          (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'model-missing' : 'model-invalid',
          error,
        );
      }
      continue;
    }
    for (const row of files) {
      signal?.throwIfAborted();
      const file = path.join(root, row.path);
      assertWithinProject(root, file);
      try {
        const isDylibLink =
          kind === 'runtime' && isAllowedRuntimeDylibVersionSymlink(root, row.path);
        const witnessedFile = isDylibLink ? realpathSync.native(file) : file;
        const before = witness(witnessedFile, false, root);
        if (
          (await lstat(witnessedFile)).size !== row.bytes ||
          (await digest(witnessedFile, signal)) !== row.sha256 ||
          witness(witnessedFile, false, root) !== before
        )
          throw new LocalLlamaError(`${kind}-digest-mismatch`);
        witnesses.set(witnessedFile, { identity: before, baseDir: root });
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof LocalLlamaError) throw error;
        throw new LocalLlamaError(
          (error as NodeJS.ErrnoException).code === 'ENOENT'
            ? `${kind}-missing`
            : `${kind}-invalid`,
          error,
        );
      }
    }
  }
  const actual = await inventory(roots.runtimeRoot, signal);
  if (JSON.stringify(actual) !== JSON.stringify(catalog.runtimeFiles.map((row) => row.path).sort()))
    throw new LocalLlamaError('runtime-inventory-differs');
  const assertCurrent = () => {
    for (const [file, entry] of witnesses)
      if (witness(file, false, entry.baseDir) !== entry.identity)
        throw new LocalLlamaError('resources-changed');
    for (const [root, identity] of rootWitnesses)
      if (witness(root, true) !== identity) throw new LocalLlamaError('resources-changed');
  };
  assertCurrent();
  signal?.throwIfAborted();
  const identity = createHash('sha256').update(JSON.stringify(catalog)).digest('hex');
  // Deep freeze the small catalog without exposing mutable release authority.
  const freeze = (value: object) => {
    for (const nested of Object.values(value))
      if (nested && typeof nested === 'object') freeze(nested);
    Object.freeze(value);
  };
  freeze(catalog);
  const result: LocalLlamaResources = Object.freeze({
    catalog,
    identity,
    assertCurrent,
    runtimeRoot: roots.runtimeRoot,
    executable: path.join(roots.runtimeRoot, catalog.executable),
    modelPath: path.join(roots.modelRoot, catalog.model.gguf),
    ...(catalog.model.projector
      ? { projectorPath: path.join(roots.modelRoot, catalog.model.projector) }
      : {}),
  });
  admitted.add(result);
  return result;
}
