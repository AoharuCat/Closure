import {
  closeSync,
  ftruncateSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
vi.mock('@closure/storage-engine/db', () => ({ closeDb: () => undefined }));
import { captureNativeSettingSources } from '@closure/storage-engine/db/settingMdConsumedSources';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';

it('same-descriptor raw bytes distinguish an actual A-B-A file rewrite without a synthetic clock', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'consumed-file-'));
  const file = path.join(root, 'a.md');
  writeFileSync(file, '\ufeffOriginal\r\n');
  const before = readNativeConsumedFile(file, root);
  expect(before.bytes).toEqual(readFileSync(file));
  expect(before.source.fingerprint?.size).toBe(String(before.bytes!.length));
  writeFileSync(file, 'Other');
  writeFileSync(file, before.bytes!);
  const after = readNativeConsumedFile(file, root);
  expect(after.source.sha256).toBe(before.source.sha256);
  expect(after.source.fingerprint).not.toEqual(before.source.fingerprint);
});
it('absence is explicit; unreadable encoding and multiply-linked files are refused', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'consumed-file-'));
  const file = path.join(root, 'a.md');
  expect(readNativeConsumedFile(file, root)).toEqual({
    bytes: null,
    source: { sha256: null, fingerprint: null },
  });
  writeFileSync(file, Buffer.from([0xff]));
  expect(() => readNativeConsumedFile(file, root)).toThrow('not-utf8');
  writeFileSync(file, 'Readable');
  linkSync(file, path.join(root, 'linked.md'));
  expect(() => readNativeConsumedFile(file, root)).toThrow('kind-unsupported');
});
it('exact project containment is checked before reading an existing foreign file', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'consumed-file-'));
  const inside = path.join(root, 'inside');
  mkdirSync(inside);
  const file = path.join(root, 'outside.md');
  writeFileSync(file, 'Author-owned bytes');
  expect(() => readNativeConsumedFile(file, inside)).toThrow('escapes project');
  expect(readFileSync(file, 'utf8')).toBe('Author-owned bytes');
});
it('the bounded inventory includes nested frontmatter identities and refuses ambiguous IDs', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'consumed-settings-'));
  mkdirSync(path.join(root, 'settings/nested'), { recursive: true });
  writeFileSync(path.join(root, 'settings/nested/a.md'), '---\nid: actual-id\n---\nOriginal');
  expect(captureNativeSettingSources(root)).toMatchObject([
    {
      settingId: 'actual-id',
      relativePath: 'settings/nested/a.md',
      source: { sha256: expect.any(String) },
    },
  ]);
  writeFileSync(path.join(root, 'settings/b.md'), '---\nid: actual-id\n---\nOther');
  expect(() => captureNativeSettingSources(root)).toThrow('identity-ambiguous');
});
it('a source larger than the bounded file window is refused before allocating its content', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'consumed-file-'));
  const file = path.join(root, 'large.md');
  const fd = openSync(file, 'w');
  try {
    ftruncateSync(fd, 16 * 1024 * 1024 + 1);
  } finally {
    closeSync(fd);
  }
  expect(() => readNativeConsumedFile(file, root)).toThrow('window-unsupported');
});
