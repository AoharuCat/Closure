import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { isMacosSystemRootSymlinkAlias } from '@closure/shell-core/platform/macosPath';
import { isLinkFreeDirectoryUnderCanonicalRoot } from '../linuxCanonicalRootGuard';
import { ARTIFACT_FILES } from '@closure/storage-engine/model/localEmbedding/catalog';
import { LocalEmbeddingError } from './types';

export interface VerifiedArtifacts {
  directory: string;
  assertUnchanged(signal?: AbortSignal): Promise<void>;
}
/** Immutable app-owned artifacts are an external storage-owner prerequisite. These
 * observable bookends detect ordinary drift, not malicious same-user ABA. */
async function isLinkFreeRoot(root: string): Promise<boolean> {
  if (process.platform === 'darwin') {
    const canonical = await realpath(root);
    if (
      foldPathForDenyOrKey(canonical) === foldPathForDenyOrKey(root) ||
      isMacosSystemRootSymlinkAlias(root, canonical)
    ) {
      const st = await lstat(root);
      return !st.isSymbolicLink();
    }
    return false;
  }
  return isLinkFreeDirectoryUnderCanonicalRoot(root);
}
async function artifactState(root: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  if (!(await isLinkFreeRoot(root)))
    throw new LocalEmbeddingError('artifact-invalid', 'Model root traverses a link');
  const names: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory() && !entry.isSymbolicLink() && entry.name === 'onnx') {
      for (const child of await readdir(path.join(root, 'onnx'), { withFileTypes: true }))
        names.push('onnx/' + child.name);
    } else names.push(entry.name);
  }
  if (
    JSON.stringify(names.sort()) !== JSON.stringify(ARTIFACT_FILES.map((file) => file.path).sort())
  ) {
    throw new LocalEmbeddingError('artifact-invalid', 'Model artifact inventory drift');
  }
  const records: string[][] = [];
  for (const name of ['', 'onnx', ...ARTIFACT_FILES.map((file) => file.path)]) {
    signal?.throwIfAborted();
    const stat = await lstat(path.join(root, name), { bigint: true });
    if (
      stat.isSymbolicLink() ||
      (name === '' || name === 'onnx' ? !stat.isDirectory() : !stat.isFile())
    ) {
      throw new LocalEmbeddingError('artifact-invalid', 'Model artifact type/link drift');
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
  return JSON.stringify(records);
}
/** A trusted shell artifact owner supplies this root. No download, repair, cache, or config side effect. */
export async function verifyArtifactsForLoad(
  directory: string,
  signal?: AbortSignal,
): Promise<VerifiedArtifacts> {
  signal?.throwIfAborted();
  const root = path.resolve(directory);
  const fail = (message: string): never => {
    throw new LocalEmbeddingError('artifact-invalid', message);
  };
  try {
    const rootStat = await lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink())
      fail('Model root must be an ordinary directory');
    if (!(await isLinkFreeRoot(root))) fail('Model root traverses a link');
    const observed: string[] = [];
    async function visit(relative: string): Promise<void> {
      const entries = await readdir(path.join(root, relative), { withFileTypes: true });
      for (const entry of entries) {
        signal?.throwIfAborted();
        const name = relative ? relative + '/' + entry.name : entry.name;
        if (entry.isSymbolicLink()) fail('Model artifact link refused: ' + name);
        if (entry.isDirectory() && name === 'onnx') await visit(name);
        else if (entry.isFile()) observed.push(name);
        else fail('Unexpected model artifact: ' + name);
      }
    }
    await visit('');
    if (
      JSON.stringify(observed.sort()) !== JSON.stringify(ARTIFACT_FILES.map((f) => f.path).sort())
    ) {
      fail('Model artifact inventory differs from locked twelve-file catalog');
    }
    const initial = await artifactState(root, signal);
    for (const entry of ARTIFACT_FILES) {
      signal?.throwIfAborted();
      const file = path.join(root, entry.path);
      const before = await lstat(file);
      if (!before.isFile() || before.isSymbolicLink() || before.size !== entry.size)
        fail('Model size/type mismatch: ' + entry.path);
      const digest = createHash('sha256');
      const stream = createReadStream(file, { signal, highWaterMark: 1024 * 1024 });
      for await (const chunk of stream) digest.update(chunk);
      const after = await lstat(file);
      if (
        before.ino !== after.ino ||
        before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs ||
        digest.digest('hex') !== entry.sha256
      )
        fail('Model hash/identity mismatch: ' + entry.path);
    }
    signal?.throwIfAborted();
    const assertUnchanged = async (nextSignal?: AbortSignal): Promise<void> => {
      try {
        if ((await artifactState(root, nextSignal)) !== initial)
          fail('Model artifacts changed during verification/load');
      } catch (error) {
        nextSignal?.throwIfAborted();
        if (error instanceof LocalEmbeddingError) throw error;
        throw new LocalEmbeddingError('artifact-invalid', 'Model artifact bookend failed', {
          cause: error,
        });
      }
    };
    await assertUnchanged(signal);
    return { directory: root, assertUnchanged };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof LocalEmbeddingError) throw error;
    throw new LocalEmbeddingError('artifact-invalid', 'Offline model verification failed', {
      cause: error,
    });
  }
}

export async function verifyArtifactDirectory(
  directory: string,
  signal?: AbortSignal,
): Promise<string> {
  return (await verifyArtifactsForLoad(directory, signal)).directory;
}
