import { createHash } from 'node:crypto';
import { z } from 'zod';
import { isUtf8 } from 'node:buffer';
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import type { PiNativeConsumedFileState, PiNativeSettingSource } from '@closure/shared-contracts';
import { deriveSettingId, parseSettingMd } from '../db/settingMd';
import { assertWithinProject } from '../ipc/pathGuard';
import { migratedProjectOperand } from '../fs/identityMigrationProof';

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
    link = lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { bytes: null, source: { sha256: null, fingerprint: null } };
    throw error;
  }
  if (!link.isFile() || link.isSymbolicLink() || link.nlink !== 1)
    throw new Error('native-consumed-file-kind-unsupported');
  const fd = openSync(filePath, 'r');
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(BYTE_LIMIT))
      throw new Error('native-consumed-file-window-unsupported');
    const chunks: Buffer[] = [];
    let count = 0;
    while (count <= BYTE_LIMIT) {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, BYTE_LIMIT + 1 - count));
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      chunks.push(buffer.subarray(0, read));
      count += read;
    }
    const after = fstatSync(fd, { bigint: true });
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
    closeSync(fd);
  }
}

/** Complete bounded settings inventory; absence is factual only for this exact original capture. */
export function captureNativeSettingSources(projectPath: string): readonly PiNativeSettingSource[] {
  const result: PiNativeSettingSource[] = [];
  const ids = new Set<string>();
  let total = 0;
  const visit = (directory: string, depth: number) => {
    assertWithinProject(projectPath, directory);
    if (depth > 16) throw new Error('native-setting-source-depth-unsupported');
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && depth === 0) return;
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error('native-setting-source-directory-unsupported');
    for (const name of readdirSync(directory).sort()) {
      const filePath = path.join(directory, name);
      assertWithinProject(projectPath, filePath);
      const child = lstatSync(filePath);
      if (child.isSymbolicLink()) throw new Error('native-setting-source-link-unsupported');
      if (child.isDirectory()) {
        visit(filePath, depth + 1);
        continue;
      }
      if (!name.toLowerCase().endsWith('.md')) continue;
      if (result.length >= 4096) throw new Error('native-setting-source-window-unsupported');
      const read = readNativeConsumedFile(filePath, projectPath);
      if (read.bytes === null) throw new Error('native-setting-source-disappeared');
      total += read.bytes.length;
      if (total > 64 * 1024 * 1024) throw new Error('native-setting-source-window-unsupported');
      const settingId = deriveSettingId(
        name,
        parseSettingMd(read.bytes.toString('utf8')).frontmatter,
      );
      if (!settingId || ids.has(settingId))
        throw new Error('native-setting-source-identity-ambiguous');
      ids.add(settingId);
      result.push({
        settingId,
        relativePath: path.relative(projectPath, filePath).replace(/\\/g, '/'),
        source: read.source,
      });
    }
  };
  visit(path.join(projectPath, 'settings'), 0);
  return result;
}
