import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  OBSERVABILITY_LIMITS,
  attachmentItemSchema,
  type AttachmentItem,
  type DiagnosticAttachmentView,
} from '@closure/shared-contracts';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import type { CachedFile, ObservationRepository } from './repository';

export function sha256(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
export class ObservationFault extends Error {
  constructor(
    readonly code:
      | 'not-found'
      | 'notice-required'
      | 'approval-mismatch'
      | 'file-limit'
      | 'unsupported-file'
      | 'queue-full'
      | 'invalid-state'
      | 'storage-failed'
      | 'cancelled',
  ) {
    super(code);
  }
}

export class ObservationFiles {
  constructor(
    private root: string,
    private repo: ObservationRepository,
    private now: () => number,
  ) {}
  private target(id: string): string {
    const target = path.join(this.root, id);
    assertWithinProject(this.root, target);
    return target;
  }
  stage(source: string, kind?: 'screenshot' | 'text' | 'native_dump'): DiagnosticAttachmentView {
    assertSafePath(source);
    if (lstatSync(source).isSymbolicLink()) throw new ObservationFault('unsupported-file');
    const fd = openSync(source, 'r');
    let bytes: Buffer;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size < 1 || stat.size > OBSERVABILITY_LIMITS.fileBytes)
        throw new ObservationFault('file-limit');
      bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (n === 0) throw new ObservationFault('invalid-state');
        offset += n;
      }
      if (readSync(fd, Buffer.alloc(1), 0, 1, bytes.length) !== 0)
        throw new ObservationFault('file-limit');
    } finally {
      closeSync(fd);
    }
    let mediaType: DiagnosticAttachmentView['mediaType'];
    const ext = path.extname(source).toLowerCase();
    if (
      kind === 'native_dump' &&
      process.platform === 'win32' &&
      ext === '.dmp' &&
      bytes.subarray(0, 4).toString('ascii') === 'MDMP'
    )
      mediaType = 'application/octet-stream';
    else if (
      ext === '.png' &&
      bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    )
      mediaType = 'image/png';
    else if (
      ['.jpg', '.jpeg'].includes(ext) &&
      bytes[0] === 255 &&
      bytes[1] === 216 &&
      bytes[2] === 255
    )
      mediaType = 'image/jpeg';
    else if (['.txt', '.log', '.json'].includes(ext)) {
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        throw new ObservationFault('unsupported-file');
      }
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text))
        throw new ObservationFault('unsupported-file');
      mediaType = 'text/plain';
    } else throw new ObservationFault('unsupported-file');
    const actualKind =
      mediaType === 'application/octet-stream'
        ? 'native_dump'
        : mediaType.startsWith('image/')
          ? 'screenshot'
          : 'text';
    if (kind && kind !== actualKind) throw new ObservationFault('unsupported-file');
    return this.retain(bytes, actualKind, mediaType, path.basename(source));
  }
  generated(bytes: Buffer, kind: 'safe_logs' | 'environment'): DiagnosticAttachmentView {
    return this.retain(bytes, kind, 'application/json', `${kind}.json`);
  }
  private retain(
    bytes: Buffer,
    kind: AttachmentItem['kind'],
    mediaType: AttachmentItem['mediaType'],
    displayName: string,
  ): DiagnosticAttachmentView {
    const files = this.repo.files();
    if (
      files.reduce((n, item) => n + item.value.bytes, 0) + bytes.length >
        OBSERVABILITY_LIMITS.cacheBytes ||
      files.filter((item) => !item.reportId).length >= OBSERVABILITY_LIMITS.files
    )
      throw new ObservationFault('file-limit');
    const attachmentId = randomUUID(),
      target = this.target(attachmentId);
    const item = attachmentItemSchema.safeParse({
      attachmentId,
      kind,
      mediaType,
      bytes: bytes.length,
      sha256: sha256(bytes),
    });
    if (!item.success) throw new ObservationFault('file-limit');
    const value: DiagnosticAttachmentView = {
      ...item.data,
      displayName,
      ...(mediaType.startsWith('image/')
        ? { previewDataUrl: `data:${mediaType};base64,${bytes.toString('base64')}` }
        : mediaType === 'application/octet-stream'
          ? {}
          : {
              previewText: bytes.subarray(0, 32 * 1024).toString('utf8'),
              previewTruncated: bytes.length > 32 * 1024,
            }),
    };
    mkdirSync(this.root, { recursive: true });
    writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 });
    try {
      this.repo.putFile({ attachmentId, value, privatePath: target, createdAt: this.now() });
    } catch (error) {
      unlinkSync(target);
      throw error;
    }
    return value;
  }
  bytes(file: CachedFile): Buffer {
    assertWithinProject(this.root, file.privatePath);
    const bytes = readFileSync(file.privatePath);
    if (bytes.length !== file.value.bytes || sha256(bytes) !== file.value.sha256)
      throw new ObservationFault('approval-mismatch');
    return bytes;
  }
  view(file: CachedFile): DiagnosticAttachmentView {
    return file.value.kind === 'screenshot'
      ? {
          ...file.value,
          previewDataUrl: `data:${file.value.mediaType};base64,${this.bytes(file).toString('base64')}`,
        }
      : file.value;
  }
  remove(id: string): void {
    const file = this.repo.files().find((item) => item.attachmentId === id);
    if (!file) return;
    assertWithinProject(this.root, file.privatePath);
    try {
      unlinkSync(file.privatePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    this.repo.removeFile(id);
  }
}
