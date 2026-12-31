import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { closeSync, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from 'node:fs';
import { z } from 'zod';
import type { PiNativeConsumedFileState } from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { migratedProjectOperand } from './identityMigrationProof';

export const nativeConsumedFileStateSchema = z
  .object({
    sha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    fingerprint: z
      .object({
        dev: z.string().regex(/^\d+$/),
        ino: z.string().regex(/^\d+$/),
        size: z.string().regex(/^\d+$/),
        mtimeNs: z.string().regex(/^-?\d+$/),
        ctimeNs: z.string().regex(/^-?\d+$/),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .refine(
    (value) => (value.sha256 === null) === (value.fingerprint === null),
    'file presence mismatch',
  );

export const BYTE_LIMIT = 16 * 1024 * 1024;
const fingerprint = (stat: BigIntStats) => ({
  dev: String(stat.dev),
  ino: String(stat.ino),
  size: String(stat.size),
  mtimeNs: String(stat.mtimeNs),
  ctimeNs: String(stat.ctimeNs),
});

/** Read bytes and stat from one descriptor, refusing links, races and truncation. */
export function readNativeConsumedFile(
  filePath: string,
  projectPath?: string,
): { bytes: Buffer | null; source: PiNativeConsumedFileState } {
  if (projectPath !== undefined) assertWithinProject(projectPath, filePath);
  if (projectPath !== undefined) filePath = migratedProjectOperand(filePath, projectPath);
  let link: ReturnType<typeof lstatSync>;
  try {
    // sync-fs-allow: moved-security-guard
    link = lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { bytes: null, source: { sha256: null, fingerprint: null } };
    throw error;
  }
  if (!link.isFile() || link.isSymbolicLink() || link.nlink !== 1)
    throw new Error('native-consumed-file-kind-unsupported');
  // sync-fs-allow: moved-security-guard
  const fd = openSync(filePath, 'r');
  try {
    // sync-fs-allow: moved-security-guard
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(BYTE_LIMIT))
      throw new Error('native-consumed-file-window-unsupported');
    const chunks: Buffer[] = [];
    let count = 0;
    while (count <= BYTE_LIMIT) {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, BYTE_LIMIT + 1 - count));
      // sync-fs-allow: moved-security-guard
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      chunks.push(buffer.subarray(0, read));
      count += read;
    }
    // sync-fs-allow: moved-security-guard
    const after = fstatSync(fd, { bigint: true });
    // sync-fs-allow: moved-security-guard
    const current = lstatSync(filePath, { bigint: true });
    if (
      count > BYTE_LIMIT ||
      BigInt(count) !== before.size ||
      !current.isFile() ||
      current.isSymbolicLink() ||
      current.nlink !== 1n ||
      JSON.stringify(fingerprint(before)) !== JSON.stringify(fingerprint(after)) ||
      JSON.stringify(fingerprint(after)) !== JSON.stringify(fingerprint(current))
    )
      throw new Error('native-consumed-file-read-race');
    const bytes = Buffer.concat(chunks, count);
    if (!isUtf8(bytes)) throw new Error('native-consumed-file-not-utf8');
    return {
      bytes,
      source: {
        sha256: createHash('sha256').update(bytes).digest('hex'),
        fingerprint: fingerprint(after),
      },
    };
  } finally {
    // sync-fs-allow: moved-security-guard
    closeSync(fd);
  }
}
