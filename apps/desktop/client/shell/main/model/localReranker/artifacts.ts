import { createReadStream } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { foldPathForDenyOrKey } from '@closure/shared-contracts';
import { isMacosSystemRootSymlinkAlias } from '@closure/shell-core/platform/macosPath';
import { isLinkFreeDirectoryUnderCanonicalRoot } from '../linuxCanonicalRootGuard';
import { GTE_FILES, GTE_MODEL, GTE_REVISION } from './catalog';

/** Fixed private model inventory only; this function never downloads or accepts renderer paths. */
export async function verifyGteArtifacts(directory: string, signal: AbortSignal) {
  const root = path.resolve(directory);
  if (process.platform === 'darwin') {
    const canonical = await realpath(root);
    const samePath =
      foldPathForDenyOrKey(canonical) === foldPathForDenyOrKey(root) ||
      isMacosSystemRootSymlinkAlias(root, canonical);
    if (!samePath || (await lstat(root)).isSymbolicLink()) {
      throw new Error('GTE root traverses a link');
    }
  } else if (!(await isLinkFreeDirectoryUnderCanonicalRoot(root))) {
    throw new Error('GTE root traverses a link');
  }
  const snapshot = async () => {
    const inventory: string[] = [];
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (entry.name === 'onnx' && entry.isDirectory() && !entry.isSymbolicLink()) {
        for (const child of await readdir(path.join(root, 'onnx'))) inventory.push('onnx/' + child);
      } else inventory.push(entry.name);
    }
    if (JSON.stringify(inventory.sort()) !== JSON.stringify(GTE_FILES.map((f) => f.path).sort()))
      throw new Error('GTE fixed artifact inventory mismatch');
    const rows: string[] = [];
    for (const name of ['', 'onnx', ...GTE_FILES.map((f) => f.path)]) {
      signal.throwIfAborted();
      const stat = await lstat(path.join(root, name), { bigint: true });
      if (
        stat.isSymbolicLink() ||
        (name === '' || name === 'onnx' ? !stat.isDirectory() : !stat.isFile())
      )
        throw new Error('GTE artifact type/link mismatch: ' + name);
      rows.push([name, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':'));
    }
    return JSON.stringify(rows);
  };
  const before = await snapshot();
  for (const file of GTE_FILES) {
    signal.throwIfAborted();
    const filename = path.join(root, file.path);
    if ((await lstat(filename)).size !== file.size)
      throw new Error('GTE size mismatch: ' + file.path);
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(filename, { signal, highWaterMark: 1024 * 1024 }))
      digest.update(chunk);
    if (digest.digest('hex') !== file.sha256) throw new Error('GTE hash mismatch: ' + file.path);
  }
  const assertUnchanged = async () => {
    if ((await snapshot()) !== before) throw new Error('GTE artifacts changed');
  };
  await assertUnchanged();
  return { directory: root, fingerprint: `${GTE_MODEL}@${GTE_REVISION}:q8`, assertUnchanged };
}
