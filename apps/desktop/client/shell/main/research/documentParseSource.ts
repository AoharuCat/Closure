import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from 'node:fs';
import type {
  PiNativeConsumedFileState,
  PiNativeLiveToolOccurrence,
} from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';

/** Parser-side structural adapter for 1C's actual NativeInboxDocumentContext.
 * Root passes the real captured object; these locators are not authority. */
export interface DocumentParseNativeInboxContext {
  readonly kind: 'native-inbox';
  readonly projectPath: string;
  readonly work: Readonly<{ namespace: 'project'; workId: string; registryId: string }>;
  readonly original: Readonly<{
    projectPath: string;
    sessionId: string;
    originalRequestId: string;
    conversationId: string;
    actor: string;
    submissionId: number;
    inputEntryId: number;
    taskId: number;
    toolTaskId?: number;
    toolOccurrence?: PiNativeLiveToolOccurrence;
  }>;
  readonly assertCurrent: () => void;
}

/** Binary PDF counterpart of the native text reader's descriptor/fingerprint
 * boundary. Task2's UTF-8-only reader remains unchanged. This is input evidence,
 * never source authority; the existing native owner still qualifies publication. */
export function readDocumentParseSource(
  file: string,
  root: string,
): { bytes: Buffer; source: PiNativeConsumedFileState } {
  assertWithinProject(root, file);
  const fingerprint = (stat: BigIntStats) => ({
    dev: String(stat.dev),
    ino: String(stat.ino),
    size: String(stat.size),
    mtimeNs: String(stat.mtimeNs),
    ctimeNs: String(stat.ctimeNs),
  });
  const link = lstatSync(file);
  if (!link.isFile() || link.isSymbolicLink() || link.nlink !== 1)
    throw new Error('mineru-source-kind-unsupported');
  const cap = 200 * 1024 * 1024,
    fd = openSync(file, 'r');
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(cap))
      throw new Error('mineru-source-window-unsupported');
    const chunks: Buffer[] = [];
    let count = 0;
    while (count <= cap) {
      const buffer = Buffer.allocUnsafe(Math.min(65536, cap + 1 - count));
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (!n) break;
      chunks.push(buffer.subarray(0, n));
      count += n;
    }
    const after = fstatSync(fd, { bigint: true }),
      current = lstatSync(file, { bigint: true });
    if (
      count > cap ||
      BigInt(count) !== before.size ||
      !current.isFile() ||
      current.isSymbolicLink() ||
      current.nlink !== 1n ||
      JSON.stringify(fingerprint(before)) !== JSON.stringify(fingerprint(after)) ||
      JSON.stringify(fingerprint(after)) !== JSON.stringify(fingerprint(current))
    )
      throw new Error('mineru-source-read-race');
    const bytes = Buffer.concat(chunks, count);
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
