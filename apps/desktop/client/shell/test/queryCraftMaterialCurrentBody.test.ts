import { createHash } from 'node:crypto';
import {
  createResearchArchiveDependencyCapture,
  researchArchiveReadProofSchema,
} from '../../../agent/src/nodes/research-archive-dependencies';
import type { NativeChapterOperation } from '../../../agent/src/nodes/native-chapter-operation';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fixtureState = vi.hoisted(
  (): {
    home: string;
    root: string;
    recordRead?: NativeChapterOperation['recordResearchArchiveRead'];
  } => ({ home: '', root: '' }),
);

vi.mock('@closure/desktop-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@closure/desktop-agent')>();
  return {
    ...actual,
    currentNativeChapterOperation: () =>
      fixtureState.recordRead
        ? { recordResearchArchiveRead: fixtureState.recordRead }
        : actual.currentNativeChapterOperation(),
  };
});

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const overridden = { ...actual, homedir: () => fixtureState.home };
  return { ...overridden, default: overridden };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixtureState.home, isPackaged: false },
  ipcMain: { handle: () => undefined },
}));
vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { materialSchema, type CraftHit } from '@closure/shared-contracts';
import { closeDb, getDb } from '@closure/storage-engine/db';
import {
  bindGlobalMaterialOwner,
  getMaterialRow,
  upsertMaterialRow,
} from '../main/db/materialIndexer';
import {
  formatCraftHitsForLlm,
  queryCraftHandler,
} from '../main/ipc/toolHandlers/closureCraftHandlers';
import type { ToolHandlerContext } from '../main/ipc/toolHandlers/types';
import type { GlobalMaterialOwnerRuntime } from '../main/runtime/piDurable/globalMaterialOwner';
import { fixture, boot } from './piDurable/globalMaterialOwnerFixture';

let owner: GlobalMaterialOwnerRuntime;

beforeAll(async () => {
  const allocated = fixture();
  fixtureState.home = allocated.home;
  fixtureState.root = allocated.home;
  owner = await boot(allocated.roots);
  bindGlobalMaterialOwner(owner);
});

afterAll(async () => {
  closeDb();
  await owner.closeForMaintenance();
});

beforeEach(() => {
  fixtureState.recordRead = undefined;
  getDb().prepare('DELETE FROM closure_craft_entry').run();
  getDb().prepare('DELETE FROM closure_material').run();
});

describe('query_craft current material body evidence', () => {
  it.each(['derived-body', 'entry-body', 'entry-proof', 'entry-deleted'] as const)(
    'qualifies the whole derived body and refuses %s changes at final delivery',
    async (change) => {
      const materialId = 'mat-0123456789ab';
      const sourcePath = 'fixtures/current.txt';
      const normalizedBody = '# 第一章\n\n青铜密钥在旧桥旁。\n\n末段。\n';
      const chunkBody = '青铜密钥在旧桥旁。';
      const charStart = normalizedBody.indexOf(chunkBody);
      const charEnd = charStart + chunkBody.length;
      const materialsRoot = owner.binding.canonicalMaterialsRoot;
      const derivedPath = path.join(materialsRoot, '.derived', 'fixtures', 'current.md');
      mkdirSync(path.dirname(derivedPath), { recursive: true });
      writeFileSync(derivedPath, `\uFEFF# 第一章\r\n\r\n${chunkBody}\r\n\r\n末段。\r\n`, 'utf8');
      const bodyContentHash = `sha256:${createHash('sha256').update(normalizedBody, 'utf8').digest('hex')}`;

      const material = materialSchema.parse({
        materialId,
        scope: 'global',
        projectId: null,
        kind: 'prose',
        name: 'Current body fixture',
        format: 'txt',
        provenance: {
          medium: 'other',
          tier: 'unspecified',
          sourcePath,
          via: 'direct-read',
          extractor: 'builtin-text',
          ingestedAt: '2026-10-31T00:00:00.000Z',
          author: null,
          lang: null,
          originDate: null,
        },
        quality: {
          ok: false,
          scanned: true,
          nonUtf8: false,
          parseNotes: ['metadata deliberately makes no reliability claim'],
          charCount: normalizedBody.length,
          chapterDetection: { method: 'regex', confidence: 'low', matchedFormats: [] },
        },
        chapters: [],
        chunkSpans: [
          {
            chapterIndex: 0,
            chunkIndex: 0,
            charStart,
            charEnd,
            paraStart: 1,
            paraEnd: 2,
          },
        ],
        contentHash: `sha256:${'a'.repeat(64)}`,
        status: 'ready',
      });
      upsertMaterialRow(material);

      const craftId = `mat:${materialId}.ch0#c0`;
      getDb()
        .prepare(`INSERT INTO closure_craft_entry
      (craft_id, craft_type, source_kind, name, body_text, source_proof_json, content_hash)
      VALUES (?, 'material', 'material_chunk', ?, ?, ?, ?)`)
        .run(
          craftId,
          'Current body fixture·段1',
          chunkBody,
          JSON.stringify({
            work: { namespace: 'global' },
            projectPath: materialsRoot,
            refs: [
              {
                work: { namespace: 'global' },
                domain: 'material',
                sourceId: materialId,
                clock: 'material-content-hash',
                revision: material.contentHash,
                contentHash: bodyContentHash,
                globalMaterialOwner: owner.binding,
                locator: { kind: 'material', key: materialId },
              },
            ],
            derived: [],
          }),
          createHash('sha256').update(chunkBody).digest('hex'),
        );

      const ctx: ToolHandlerContext = {
        params: { query: '青铜密钥' },
        projectDir: fixtureState.root,
        sessionId: 'material-current-body',
        abort: new AbortController().signal,
        assertSourceOccurrenceDelivery: undefined,
      };
      const archive = createResearchArchiveDependencyCapture();
      const partial = createResearchArchiveDependencyCapture();
      archive.begin();
      partial.begin();
      archive.observe('query_craft');
      partial.observe('query_craft');
      // Observe the actual producer callback; this is a capture test, not a native reuse grant.
      fixtureState.recordRead = (...read) => {
        archive.produce(...read);
        partial.produce(...read);
      };
      const result = await queryCraftHandler(ctx);
      fixtureState.recordRead = undefined;
      const deliveryAssertion = ctx.assertSourceOccurrenceDelivery;
      archive.record([
        {
          id: 'call-source',
          role: 'assistant',
          content: '',
          createdAt: 0,
          toolCalls: [
            { id: 'actual-query', name: 'query_craft', arguments: JSON.stringify(ctx.params) },
          ],
        },
        {
          id: 'actual-tool-result',
          role: 'tool',
          content: result.output,
          createdAt: 0,
          toolResults: [
            {
              toolCallId: 'actual-query',
              toolName: 'query_craft',
              output: result.output,
              metadata: result.metadata,
            },
          ],
        },
      ]);
      const dependencies = archive.snapshot();
      const missing = createResearchArchiveDependencyCapture();
      missing.begin();
      missing.observe('query_craft');
      expect(() => missing.snapshot()).toThrow('research-archive-dependency-closure-unavailable');
      const malformed = structuredClone(result);
      malformed.metadata = {
        ...malformed.metadata,
        sourceEvidence: { materialChunk: { status: 'partial' } },
      };
      partial.record([
        {
          id: 'partial-call',
          role: 'assistant',
          content: '',
          createdAt: 0,
          toolCalls: [
            { id: 'partial', name: 'query_craft', arguments: JSON.stringify(ctx.params) },
          ],
        },
        {
          id: 'partial-result',
          role: 'tool',
          content: malformed.output,
          createdAt: 0,
          toolResults: [
            {
              toolCallId: 'partial',
              toolName: 'query_craft',
              output: malformed.output,
              metadata: malformed.metadata,
            },
          ],
        },
      ]);
      expect(() => partial.snapshot()).toThrow('research-archive-dependency-closure-unavailable');

      expect(dependencies).toEqual([
        {
          toolId: 'query_craft',
          params: ctx.params,
          proof: researchArchiveReadProofSchema.parse(result.metadata?.researchArchiveRead),
        },
      ]);
      const requery = () =>
        queryCraftHandler({ ...ctx, assertSourceOccurrenceDelivery: undefined });
      const current = await requery();
      expect(current.metadata?.sourceEvidence).toEqual(result.metadata?.sourceEvidence);
      writeFileSync(path.join(materialsRoot, 'unrelated.txt'), 'unconsumed source edit');
      expect((await requery()).metadata?.sourceEvidence).toEqual(result.metadata?.sourceEvidence);
      expect(archive.snapshot()).toEqual(dependencies);

      expect(getMaterialRow(materialId)?.chunkSpans[0]).toMatchObject({ charStart, charEnd });
      expect(result.metadata?.count).toBe(1);
      expect((result.metadata?.hits as CraftHit[])[0]?.bodyText).toBe(chunkBody);
      expect(result.metadata?.sourceEvidence).toMatchObject({
        materialChunk: {
          status: 'current',
          hits: {
            [craftId]: {
              status: 'current',
              reason: 'current-derived-body-and-span-matched',
              span: { charStart, charEnd },
            },
          },
        },
      });
      expect(result.output).toContain('已核验当前材料派生正文');
      expect(result.output).not.toContain('reliableText');
      expect(typeof deliveryAssertion).toBe('function');

      if (change === 'derived-body')
        writeFileSync(derivedPath, `${normalizedBody}changed\n`, 'utf8');
      else if (change === 'entry-body')
        getDb()
          .prepare('UPDATE closure_craft_entry SET body_text = ? WHERE craft_id = ?')
          .run('replacement indexed body', craftId);
      else if (change === 'entry-proof')
        getDb()
          .prepare('UPDATE closure_craft_entry SET source_proof_json = NULL WHERE craft_id = ?')
          .run(craftId);
      else getDb().prepare('DELETE FROM closure_craft_entry WHERE craft_id = ?').run(craftId);
      expect(() => deliveryAssertion!()).toThrow();
      expect(() => archive.snapshot()).toThrow();
      expect((await requery()).metadata?.sourceEvidence).not.toEqual(
        result.metadata?.sourceEvidence,
      );
    },
  );

  it('renders the span that qualified the current body when an earlier span lookup differs', () => {
    const craftId = 'mat:mat-0123456789ab.ch0#c0';
    const oldSpan = {
      chapterIndex: 0,
      chunkIndex: 0,
      charStart: 0,
      charEnd: 4,
      paraStart: 0,
      paraEnd: 1,
    };
    const currentSpan = { ...oldSpan, charStart: 10, charEnd: 14 };
    const output = formatCraftHitsForLlm(
      '密钥',
      [
        {
          craftId,
          craftType: 'material',
          sourceKind: 'material_chunk',
          name: 'Fixture',
          bodyText: '青铜密钥',
          score: 1,
        },
      ],
      new Map([[craftId, oldSpan]]),
      undefined,
      undefined,
      new Map([
        [
          craftId,
          {
            status: 'current',
            reason: 'current-derived-body-and-span-matched',
            bodyContentHash: `sha256:${'c'.repeat(64)}`,
            span: currentSpan,
          },
        ],
      ]),
    );
    expect(output).toContain('字符 10–14');
    expect(output).toContain('UTF-16 10–14');
    expect(output).not.toContain('字符 0–4');
  });

  it.each([
    {
      materialId: 'mat-111111111111',
      sourcePath: 'fixtures/pending.txt',
      query: '青铜密钥',
      chunkBody: '青铜密钥',
      derivedBody: '青铜密钥',
      status: 'pending' as const,
      reason: 'material-state-pending',
      expectedCount: 0,
    },
    {
      materialId: 'mat-222222222222',
      sourcePath: 'fixtures/mismatched.txt',
      query: '青铜密钥',
      chunkBody: '青铜密钥',
      derivedBody: '不同的当前正文',
      status: 'ready' as const,
      reason: 'indexed-chunk-does-not-match-current-derived-body',
      expectedCount: 1,
    },
    {
      materialId: 'mat-333333333333',
      sourcePath: 'fixtures/out-of-bounds.txt',
      query: '青铜密钥',
      chunkBody: '青铜密钥',
      derivedBody: '青铜密钥',
      charEnd: 100,
      status: 'ready' as const,
      reason: 'material-span-outside-current-derived-body',
      expectedCount: 1,
    },
  ])(
    'keeps $reason material hits explicitly non-current rather than empty-success',
    async (item) => {
      const chunkBody = item.chunkBody;
      const derivedPath = path.join(
        owner.binding.canonicalMaterialsRoot,
        '.derived',
        item.sourcePath.replace(/\.txt$/, '.md'),
      );
      mkdirSync(path.dirname(derivedPath), { recursive: true });
      writeFileSync(derivedPath, `\uFEFF${item.derivedBody.replace(/\n/g, '\r\n')}`, 'utf8');
      const bodyContentHash = `sha256:${createHash('sha256').update(item.derivedBody, 'utf8').digest('hex')}`;
      const material = materialSchema.parse({
        materialId: item.materialId,
        scope: 'global',
        projectId: null,
        kind: 'prose',
        name: `${item.status} material`,
        format: 'txt',
        provenance: {
          medium: 'other',
          tier: 'unspecified',
          sourcePath: item.sourcePath,
          via: 'direct-read',
          extractor: 'builtin-text',
          ingestedAt: '2026-10-31T00:00:00.000Z',
          author: null,
          lang: null,
          originDate: null,
        },
        quality: {
          ok: true,
          scanned: false,
          nonUtf8: false,
          parseNotes: [],
          charCount: chunkBody.length,
          chapterDetection: { method: 'regex', confidence: 'low', matchedFormats: [] },
        },
        chapters: [],
        chunkSpans: [
          {
            chapterIndex: 0,
            chunkIndex: 0,
            charStart: 0,
            charEnd: 'charEnd' in item ? item.charEnd : chunkBody.length,
            paraStart: 1,
            paraEnd: 1,
          },
        ],
        contentHash: `sha256:${'b'.repeat(64)}`,
        status: item.status,
      });
      upsertMaterialRow(material);

      const craftId = `mat:${item.materialId}.ch0#c0`;
      getDb()
        .prepare(`INSERT INTO closure_craft_entry
      (craft_id, craft_type, source_kind, name, body_text, source_proof_json, content_hash)
      VALUES (?, 'material', 'material_chunk', ?, ?, ?, ?)`)
        .run(
          craftId,
          `${item.status} material fixture`,
          chunkBody,
          JSON.stringify({
            work: { namespace: 'global' },
            projectPath: owner.binding.canonicalMaterialsRoot,
            refs: [
              {
                work: { namespace: 'global' },
                domain: 'material',
                sourceId: item.materialId,
                clock: 'material-content-hash',
                revision: material.contentHash,
                contentHash: bodyContentHash,
                globalMaterialOwner: owner.binding,
                locator: { kind: 'material', key: item.materialId },
              },
            ],
            derived: [],
          }),
          createHash('sha256').update(chunkBody).digest('hex'),
        );

      const ctx: ToolHandlerContext = {
        params: { query: item.query },
        projectDir: fixtureState.root,
        sessionId: `material-${item.status}`,
        abort: new AbortController().signal,
        assertSourceOccurrenceDelivery: undefined,
      };
      const result = await queryCraftHandler(ctx);

      expect(result.metadata?.count).toBe(item.expectedCount);
      if (item.expectedCount === 0) {
        expect(result.metadata?.sourceEvidence).toBeUndefined();
      } else {
        expect(result.metadata?.sourceEvidence).toMatchObject({
          materialChunk: {
            status: 'stale',
            hits: {
              [craftId]: { status: 'stale', reason: item.reason },
            },
          },
        });
      }
      expect(result.output).not.toContain('已核验当前材料派生正文');
      expect(ctx.assertSourceOccurrenceDelivery).toBeUndefined();
    },
  );
});
