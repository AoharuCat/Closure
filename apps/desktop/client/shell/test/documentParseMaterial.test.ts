import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { ingestMaterial, derivedRelPathFor } from '../main/ipc/toolHandlers/materialIngest';
import { rmBestEffort } from './rmBestEffort';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmBestEffort(root);
});
describe('PDF raw-source identity versus changed extraction recipe', () => {
  it('preserves curated derived text when the same bytes produce different normalized text with a new recipe', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'task10-material-'));
    roots.push(root);
    const source = Buffer.from('%PDF synthetic local fixture only');
    writeFileSync(path.join(root, 'a.pdf'), source);
    const sourceByteHash = 'sha256:' + createHash('sha256').update(source).digest('hex');
    const oldText = '第一章 原始文字\n\n旧配方提取。';
    const first = await ingestMaterial(
      { scope: 'project', projectId: '00042', materialsRoot: root },
      'a.pdf',
      {
        parse: async () => ({
          ok: true,
          kind: 'pdf',
          via: 'endpoint-mineru',
          content: oldText,
          sourceByteHash,
          notes: [],
        }),
      },
    );
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('fixture');
    const derived = path.join(root, derivedRelPathFor('a.pdf'));
    const curated = readFileSync(derived, 'utf8') + '\n\n人工校对与补注，必须保留。';
    writeFileSync(derived, curated);
    const generateText = vi.fn(async () => {
      throw new Error('must not call a model');
    });
    const second = await ingestMaterial(
      { scope: 'project', projectId: '00042', materialsRoot: root },
      'a.pdf',
      {
        parse: async () => ({
          ok: true,
          kind: 'pdf',
          via: 'endpoint-mineru',
          content: '全新配方的不同正文，原 PDF 字节完全相同。',
          sourceByteHash,
          notes: [],
        }),
        getRegisteredContentHash: () => first.material.contentHash,
        previousParserExtraction: { sourceByteHash, contentHash: first.material.contentHash },
        generateText,
      },
    );
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error('fixture');
    expect(second.outcome).toBe('reingest-skipped-manual');
    expect(second.material.contentHash).toBe(first.material.contentHash);
    expect(readFileSync(derived, 'utf8')).toBe(curated);
    expect(generateText).not.toHaveBeenCalled();
  });
});
