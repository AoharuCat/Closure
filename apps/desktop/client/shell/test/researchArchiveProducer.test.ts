import { createEmptyProjectDocument } from '../main/sync';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { readReadContextProjectFacts } from '@closure/storage-engine/fs/readContextProjectFacts';
import { resolveProjectWorkIdentity } from '../main/fs/sourceObserver';
import { readNativeChapterWorldSource } from '../main/runtime/nativeChapterSourceReceipt';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { queryArcHandler } from '../main/ipc/toolHandlers/arcLedgerHandlers';
import { fetchAmmoViaTools } from '../../../agent/src/nodes/research-verifier';
import { registry } from '../../../agent/src/tool/registry';
import { createHash } from 'node:crypto';
import { createResearchArchiveDependencyCapture } from '../../../agent/src/nodes/research-archive-dependencies';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fixtureState = vi.hoisted(() => ({ home: '', root: '' }));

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

import { materialSchema } from '@closure/shared-contracts';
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
  getDb().prepare('DELETE FROM closure_craft_entry').run();
  getDb().prepare('DELETE FROM closure_material').run();
});

import { mkdtempSync, readFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { z } from 'zod';
import {
  buildNativeReadContext,
  type NativeDialoguePorts,
  type PiNativeChapterSourceReceipt,
  type PiNativeResearchManifestCapture,
  type PiNativeResearchManifestLocator,
  type PiNativeResearchManifestProjection,
  type ResearchArchiveDependency,
  type ResearchBrief,
} from '@closure/shared-contracts';
import {
  createWriterNode,
  WRITER_READONLY_TOOL_IDS,
  type ArchivedResearchBrief,
  type WriterArchiveIo,
  type WriterVerifier,
} from '../../../agent/test/nativeWriterFixture';
import {
  createNativeChapterOperation,
  NATIVE_CHAPTER_OPERATION,
  runWithNativeChapterOperation,
} from '../../../agent/src/nodes/native-chapter-operation';
import { createNativeChapterSourceValidator } from '../main/runtime/nativeChapterSourceReceipt';
import type { RunSnapshot } from '../../../agent/src/contracts/run';
import type { GenerateFn } from '../../../agent/src/nodes/llm-node';
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const brief: ResearchBrief = {
  plan: 'current qualified plan',
  entries: [],
  issues: [],
  execution_plan: [],
  deviations: [],
};
const writerReadonlyIds: ReadonlySet<string> = new Set(WRITER_READONLY_TOOL_IDS);
const draft = { title: 'title', text: 'body', wordCount: 1, chapterId: 'target' };
function generator(reuse = false, tool?: string) {
  const generate = vi.fn<GenerateFn>();
  if (tool)
    generate.mockResolvedValueOnce({
      content: '',
      finishReason: 'tool_calls',
      toolCalls: [{ id: 'read', name: tool, arguments: JSON.stringify({ query: '青铜密钥' }) }],
    });
  if (!reuse)
    generate.mockResolvedValueOnce({
      finishReason: 'stop',
      content: JSON.stringify(brief) + '\n<RESEARCH_BRIEF_READY>',
    });
  return generate
    .mockResolvedValueOnce({
      finishReason: 'stop',
      content: JSON.stringify(draft) + '\n<DRAFT_READY>',
    })
    .mockResolvedValueOnce({
      finishReason: 'stop',
      content:
        JSON.stringify({ synopsis: 'summary', present: [], mentioned: [] }) +
        '\n<CAST_DECLARATION_READY>',
    });
}
async function archiveFixture() {
  const projectPath = mkdtempSync(path.join(tmpdir(), 'writer-archive-proof-'));
  const project = createEmptyProjectDocument('Archive fixture', 'novel');
  allowPath(projectPath);
  const registration = ensureProject({
    name: 'archive-fixture',
    type: 'novel',
    localFingerprint: projectPath,
    path: projectPath,
  });
  writeFileSync(path.join(projectPath, 'project.yaml'), JSON.stringify(project));
  mkdirSync(path.join(projectPath, 'chapters'));
  writeFileSync(path.join(projectPath, 'chapters/prior.md'), 'actual consumed source');
  const basis = {
    version: 1 as const,
    project,
    style: { state: 'absent' as const },
    world: {
      state: 'present' as const,
      projectId: registration.projectId,
      ...readNativeChapterWorldSource(registration.projectId),
    },
    priorChapters: [
      {
        chapterId: 'prior',
        relativePath: 'chapters/prior.md',
        sha256: createHash('sha256')
          .update(readFileSync(path.join(projectPath, 'chapters/prior.md')))
          .digest('hex'),
      },
    ],
  };
  const original = {
    projectPath,
    sessionId: 'parent',
    originalRequestId: 'original',
    toolOccurrence: {
      kind: 'live-tool' as const,
      sourceMessageId: 'pi@1',
      callIndex: 0,
      callId: 'w',
      toolName: 'write_chapter',
    },
  };
  const resolution = buildNativeReadContext({
    selection: { version: 1, hBoundary: 'whole-book-author-plan', pov: 'author' },
    projectPath,
    sessionId: 'parent',
    workId: project.meta.id,
    originalRequestId: 'original',
    targetEpisodeId: 'target',
    episodeOutlines: [
      { id: 'prior', index: 0 },
      { id: 'target', index: 1 },
    ],
    novelChapters: [],
    characterCardIds: [],
    storyTimeEndByEpisode: [],
    provenance: { source: 'native-question', questionEntryId: 'q', answerEntryId: 'a' },
    hash,
  });
  if (!resolution.ok) throw new Error(resolution.reason);
  const context = {
    ...resolution.context,
    binding: {
      originalBindingHash: hash(original),
      inputEntryId: 'input',
      inputSha256: hash('input'),
      sourceWitnessSha256: hash(basis),
      question: {
        projectPath,
        sessionId: 'parent',
        conversationId: '1',
        entryId: 'q',
        questionId: 'question',
        sha256: hash('question'),
      },
      answerEntryId: 'a',
    },
  };
  let hostAvailable = true;
  const abort = new AbortController();
  let onToolRead: ((result: Awaited<ReturnType<typeof queryCraftHandler>>) => void) | undefined;
  let onReceipt: (() => void | Promise<void>) | undefined;
  let activeOperation: ReturnType<typeof createNativeChapterOperation> | undefined;
  const receipts: PiNativeChapterSourceReceipt[] = [];
  const guard = await createNativeChapterSourceValidator({
    projectPath,
    basis,
    readReceipts: async () => receipts,
  });
  type CaptureRecord = {
    locator: PiNativeResearchManifestLocator;
    deps: ResearchArchiveDependency[];
    incomplete: boolean;
    brief?: ResearchBrief;
    contextSnapshot: typeof context;
    systemPrompt?: string;
    userContent?: string;
    toolsKey?: string;
  };
  const manifests = new Map<string, CaptureRecord>();
  let activeCapture: CaptureRecord | undefined;
  let inCaptureRun = false;
  let manifestSeq = 0;
  let lastCapturedModelInput:
    | { systemPrompt: string; userContent: string; toolsKey: string }
    | undefined;
  const locatorKey = (loc: PiNativeResearchManifestLocator) =>
    `${loc.operation.originalRequestId}:${loc.phaseOperation.originalRequestId}`;
  const ports = {
    readNativeOperation: async () => original,
    readNativeOperationSourceReceipts: async () => {
      await onReceipt?.();
      return receipts;
    },
    readNativeReadContext: async () =>
      hostAvailable
        ? { status: 'qualified', context }
        : { status: 'unavailable', reason: 'revoked' },
    createNativeChapterSourceValidator: async (input: { basis?: typeof basis }) =>
      input.basis
        ? createNativeChapterSourceValidator({
            projectPath,
            basis: input.basis,
            readReceipts: async () => {
              await onReceipt?.();
              return receipts;
            },
          })
        : createNativeChapterSourceValidator({
            projectPath,
            operation: original,
            readOriginalSourceRevisions: async () => guard.sourceRevisions,
            readReceipts: async () => {
              await onReceipt?.();
              return receipts;
            },
          }),
    captureNativeResearchManifest: async (): Promise<PiNativeResearchManifestCapture> => {
      manifestSeq += 1;
      const phaseOperation = {
        projectPath,
        sessionId: 'parent',
        originalRequestId: `phase-${manifestSeq}`,
      };
      const locator: PiNativeResearchManifestLocator = {
        operation: { projectPath, sessionId: 'parent', originalRequestId: 'original' },
        phaseOperation,
      };
      const rec: CaptureRecord = {
        locator,
        deps: [],
        incomplete: false,
        contextSnapshot: structuredClone(context),
      };
      activeCapture = rec;
      return {
        run: async (execute) => {
          inCaptureRun = true;
          try {
            return await execute();
          } finally {
            inCaptureRun = false;
          }
        },
        reset: () => {
          rec.deps.length = 0;
          rec.incomplete = false;
        },
        resumeResearch: () => undefined,
        prepareModelOperands: async (tools) => ({
          operands: {
            tools: tools.map((t) => t.id),
          } as unknown as PiNativeResearchManifestProjection['modelInputs'][number]['physicalOperands'] extends
            | (infer U)[]
            | null
            ? U
            : never,
          assertCurrent: () => {
            if (!hostAvailable || rec.contextSnapshot.contextSha256 !== context.contextSha256)
              throw new Error('revoked');
          },
        }),
        query: async (toolId, params, execute) => {
          try {
            const result = await execute();
            const proof = (
              result.metadata as
                | { researchArchiveRead?: ResearchArchiveDependency['proof'] }
                | undefined
            )?.researchArchiveRead;
            if (!proof) {
              rec.incomplete = true;
              return result;
            }
            rec.deps.push({ toolId, params: JSON.parse(JSON.stringify(params ?? {})), proof });
            return result;
          } catch (error) {
            rec.incomplete = true;
            throw error;
          }
        },
        prepare: async (_input, execute) => {
          try {
            return await execute();
          } catch (error) {
            rec.incomplete = true;
            throw error;
          }
        },
        bindPreparedPrefix: () => undefined,
        sealResearch: async (b) => {
          if (rec.incomplete) throw new Error('fixture-manifest-incomplete');
          rec.brief = structuredClone(b);
          rec.systemPrompt = lastCapturedModelInput?.systemPrompt ?? '';
          rec.userContent = lastCapturedModelInput?.userContent ?? '';
          rec.toolsKey = lastCapturedModelInput?.toolsKey ?? '';
          manifests.set(locatorKey(locator), rec);
          return locator;
        },
        sealVerification: async () => {
          if (rec.incomplete) throw new Error('fixture-manifest-incomplete');
          return locator;
        },
      };
    },
    readNativeResearchManifest: async (
      locator: PiNativeResearchManifestLocator,
    ): Promise<PiNativeResearchManifestProjection> => {
      const rec = manifests.get(locatorKey(locator));
      if (!rec || rec.incomplete || !rec.brief)
        throw new Error('research-archive-native-manifest-unavailable');
      return {
        locator: rec.locator,
        context: rec.contextSnapshot,
        disposition: { coverage: 'research-only' },
        brief: structuredClone(rec.brief),
        dependencies: structuredClone(rec.deps),
        prepared: [],
        modelInputs: [
          {
            phaseOperation: rec.locator.phaseOperation,
            invocationKey: 'research',
            purpose: 'research',
            userContent: rec.userContent ?? '',
            systems: [
              {
                sections: {
                  instructions: '<instructions>\n' + (rec.systemPrompt ?? '') + '\n</instructions>',
                },
              },
            ],
            model: {},
            controls: {},
            physicalOperands: [{ tools: JSON.parse(rec.toolsKey || '[]') } as never],
            inputEntryId: 1,
            answerText: JSON.stringify(rec.brief),
          },
        ],
        assertCurrent: () => {
          if (!hostAvailable || rec.contextSnapshot.contextSha256 !== context.contextSha256)
            throw new Error('revoked');
        },
      };
    },
  } as unknown as NativeDialoguePorts;
  let stored: ArchivedResearchBrief | undefined;
  const archiveIo: WriterArchiveIo = {
    read: async () => stored ?? null,
    write: async (_path, value) => {
      stored = structuredClone(value);
    },
  };
  async function run(
    generate = generator(),
    verifier: WriterVerifier = async () => ({ kind: 'pass' }),
    chapterGoal = 'write target',
  ) {
    const artifacts: Record<string, unknown> = {
      chapter_brief: { goal: chapterGoal },
      chapter_brief_input: { episodeId: 'target' },
      settings_context: 'original',
      scene_graph: { nodes: [] },
      read_context: { context },
      [NATIVE_CHAPTER_OPERATION]: {
        source: 'chapter-chain',
        invocationKey: 'chapter:parent:leaf:pi@1:0:w',
        attempt: 1,
        operation: { projectPath, sessionId: 'parent', originalRequestId: 'original' },
        local: true,
      },
    };
    const op = createNativeChapterOperation({
      ports,
      projectPath,
      parentSessionId: 'parent',
      artifacts,
      resuming: false,
      control: { original, readContext: context, basis, abort: abort.signal },
    });
    activeOperation = op;
    let capturedPhase1 = false;
    const wrappedGenerate: GenerateFn = async (messages, systemPrompt, tools, signal, opts) => {
      if (!capturedPhase1) {
        capturedPhase1 = true;
        lastCapturedModelInput = {
          systemPrompt,
          userContent: messages.map((m) => m.content).join('\n\n'),
          toolsKey: JSON.stringify(tools.map((t) => t.id)),
        };
      }
      return generate(messages, systemPrompt, tools, signal, opts);
    };
    const snapshot: RunSnapshot = {
      runId: 'run',
      projectPath,
      status: 'running',
      currentNodeId: null,
      completedNodes: [],
      pendingNodes: [],
      artifacts,
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
    };
    const node = createWriterNode({
      generate: wrappedGenerate,
      archiveIo,
      verifier,
      signal: abort.signal,
      resolveTool: (id) =>
        id === 'query_arc'
          ? registry.get(id)
          : id === 'query_craft' || writerReadonlyIds.has(id)
            ? {
                id,
                description: id,
                parameters: z.object({}),
                execute: async (params) => {
                  if (id !== 'query_craft' && id !== 'search_craft')
                    throw new Error('unexpected query: ' + id);
                  const merged = { query: '青铜密钥', ...params };
                  const result = await queryCraftHandler({
                    params: merged,
                    projectDir: projectPath,
                    sessionId: 'parent',
                    abort: abort.signal,
                  });
                  const before = JSON.stringify(result);
                  onToolRead?.(result);
                  const after = JSON.stringify(result);
                  const proof = (
                    result.metadata as
                      | { researchArchiveRead?: ResearchArchiveDependency['proof'] }
                      | undefined
                  )?.researchArchiveRead;
                  if (inCaptureRun && activeCapture) {
                    if (before !== after || !proof) activeCapture.incomplete = true;
                    else
                      activeCapture.deps.push({
                        toolId: 'query_craft',
                        params: JSON.parse(JSON.stringify(merged)),
                        proof,
                      });
                  }
                  return result;
                },
              }
            : undefined,
    });
    const result = await runWithNativeChapterOperation(op, () =>
      node.run({ run: snapshot, requirement: '' }),
    );
    return { result, artifacts: snapshot.artifacts, generate };
  }
  return {
    projectPath,
    project,
    run,
    context,
    onToolRead: (hook: NonNullable<typeof onToolRead>) => {
      onToolRead = hook;
    },
    cancel: () => abort.abort(),
    cancelOperation: () => activeOperation!.cancel('archive cancellation'),
    onReceipt: (hook: () => void | Promise<void>) => {
      onReceipt = hook;
    },
    stored: () => stored,
    setStored: (value: ArchivedResearchBrief) => {
      stored = value;
    },
    revoke: () => {
      hostAvailable = false;
    },
    changeScope: () => {
      context.contextSha256 = hash({ context, selection: 'changed-read-scope' });
    },
  };
}
function materialFixture(suffix?: string) {
  const materialId = suffix ? `mat-${suffix}` : 'mat-0123456789ab';
  const sourcePath = `fixtures/${materialId}.txt`;
  const normalizedBody = '# 第一章\n\n青铜密钥在旧桥旁。\n\n末段。\n';
  const chunkBody = '青铜密钥在旧桥旁。';
  const charStart = normalizedBody.indexOf(chunkBody);
  const charEnd = charStart + chunkBody.length;
  const materialsRoot = owner.binding.canonicalMaterialsRoot;
  const derivedPath = path.join(materialsRoot, '.derived', 'fixtures', `${materialId}.md`);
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

  return { craftId, materialId, derivedPath, normalizedBody, materialsRoot };
}

describe('ACQ5 actual producer archive reuse', () => {
  it('reuses the native archive of an actual qualified craft query and ignores an unrelated original', async () => {
    materialFixture();
    const direct = await queryCraftHandler({
      params: { query: '青铜密钥' },
      projectDir: fixtureState.root,
      sessionId: 'read',
      abort: new AbortController().signal,
    });
    expect(direct.metadata, JSON.stringify(direct)).toHaveProperty('researchArchiveRead');
    const f = await archiveFixture();
    const first = await f.run(generator(false, 'search_craft'));
    expect(
      first.artifacts.research_archive_qualification,
      JSON.stringify(first.artifacts.research_archive_qualification),
    ).toBeUndefined();
    expect(f.stored()?.source).toMatchObject({
      version: 3,
      dependencies: [{ toolId: 'query_craft' }],
    });
    writeFileSync(
      path.join(owner.binding.canonicalMaterialsRoot, 'unrelated.txt'),
      'unrelated original',
    );
    const next = await f.run(generator(true));
    expect(next.artifacts.research_brief).toMatchObject({ reused: true, verified: true });
    expect(next.generate).toHaveBeenCalledTimes(2);
  });
  it.each(['derived', 'deleted', 'entry', 'membership', 'scope', 'revoked', 'cancel'] as const)(
    'refuses %s changes after the actual archive was captured',
    async (kind) => {
      const material = materialFixture();
      const f = await archiveFixture();
      await f.run(generator(false, 'search_craft'));
      expect(f.stored()?.source?.dependencies).toHaveLength(1);
      if (kind === 'derived')
        writeFileSync(material.derivedPath, material.normalizedBody + 'changed');
      if (kind === 'deleted') renameSync(material.derivedPath, material.derivedPath + '.retained');
      if (kind === 'entry')
        getDb()
          .prepare('UPDATE closure_craft_entry SET body_text=? WHERE craft_id=?')
          .run('changed source row', material.craftId);
      if (kind === 'membership') materialFixture('111111111111');
      if (kind === 'scope') f.changeScope();
      if (kind === 'revoked') f.onReceipt(f.revoke);
      if (kind === 'cancel') f.onReceipt(f.cancel);
      const generate = generator();
      if (kind === 'cancel') {
        await expect(f.run(generate)).rejects.toMatchObject({ name: 'AbortError' });
        expect(generate).not.toHaveBeenCalled();
      } else {
        const next = await f.run(generate);
        expect(next.artifacts.research_brief).not.toMatchObject({ reused: true });
        expect(generate).toHaveBeenCalledTimes(3);
      }
    },
  );
  it('captures the exact empty FTS selection, and invalidates a new matching record', async () => {
    const f = await archiveFixture();
    await f.run(generator(false, 'search_craft'));
    expect(f.stored()?.source?.dependencies).toHaveLength(1);
    const reused = await f.run(generator(true));
    expect(reused.artifacts.research_brief).toMatchObject({ reused: true });
    materialFixture();
    const next = await f.run();
    expect(next.artifacts.research_brief).not.toMatchObject({ reused: true });
  });

  it('reuses actual prepared arc ammo without a prose citation, and refuses an altered prepared input', async () => {
    const f = await archiveFixture();
    expect(resolveProjectWorkIdentity(f.projectPath)).toMatchObject({
      ok: true,
      identity: { workId: f.context.workId },
    });
    expect(readReadContextProjectFacts(f.projectPath)).toBeDefined();
    let actualRead: Awaited<ReturnType<typeof queryArcHandler>> | undefined;
    registry.register({
      id: 'query_arc',
      description: 'actual arc read',
      parameters: z.object({}),
      execute: async (params, ctx) =>
        (actualRead = await queryArcHandler({
          params,
          projectDir: f.projectPath,
          sessionId: 'parent',
          abort: ctx.abort,
          readContext: f.context,
          validateReadContext: async () => undefined,
        })),
    });
    const verify: WriterVerifier = async (input) => {
      const ammo = await fetchAmmoViaTools(f.projectPath, input);
      expect(ammo.degradedReasons).toHaveLength(2); // unknown time/index are explicit, not repaired by the archive.
      return { kind: 'pass' };
    };
    const first = await f.run(generator(), verify);
    expect(
      actualRead?.metadata,
      JSON.stringify({ actualRead, qualification: first.artifacts.research_archive_qualification }),
    ).toHaveProperty('researchArchiveRead');
    expect(f.stored()?.source?.dependencies.map((read) => read.toolId)).toEqual(['query_arc']);
    const next = await f.run(generator(true), verify);
    expect(next.artifacts.research_brief).toMatchObject({ reused: true });
    const changed = await f.run(generator(), verify, 'altered target goal');
    expect(changed.artifacts.research_brief).not.toMatchObject({ reused: true });
  });

  it('cannot archive a failed prepared query as an empty dependency set', async () => {
    const f = await archiveFixture();
    registry.register({
      id: 'query_arc',
      description: 'unavailable read',
      parameters: z.object({}),
      execute: async () => {
        throw new Error('producer temporarily unavailable');
      },
    });
    const verify: WriterVerifier = async (input) => {
      await fetchAmmoViaTools(f.projectPath, input);
      return { kind: 'pass' };
    };
    await f.run(generator(), verify);
    expect(f.stored()?.source).toBeUndefined();
  });
  it('refuses a changed source after the replay producer resolved, before archive qualification returns', async () => {
    const material = materialFixture();
    const f = await archiveFixture();
    await f.run(generator(false, 'search_craft'));
    f.onToolRead(() =>
      writeFileSync(material.derivedPath, material.normalizedBody + 'late replacement'),
    );
    const next = await f.run();
    expect(next.artifacts.research_brief).not.toMatchObject({ reused: true });
  });
  it('binds prepared metadata as well as displayed output to the live producer', async () => {
    materialFixture();
    const f = await archiveFixture();
    f.onToolRead((result) => {
      result.metadata = { ...result.metadata, hits: [], count: 999 };
    });
    await f.run(generator(false, 'search_craft'));
    expect(f.stored()?.source).toBeUndefined();
  });
  it.each(['legacy', 'malformed', 'recipe'] as const)(
    'refuses %s archive descriptors and performs fresh research',
    async (kind) => {
      materialFixture();
      const f = await archiveFixture();
      await f.run(generator(false, 'search_craft'));
      const saved = f.stored()!;
      if (kind === 'legacy')
        f.setStored({
          ...saved,
          source: { ...saved.source!, version: 2 } as unknown as ArchivedResearchBrief['source'],
        });
      if (kind === 'malformed')
        f.setStored({
          ...saved,
          source: {
            ...saved.source!,
            dependencies: [{ toolId: 'query_craft', params: {}, proof: {} }] as never,
          },
        });
      if (kind === 'recipe')
        f.setStored({
          ...saved,
          source: {
            ...saved.source!,
            dependencies: saved.source!.dependencies.map((read) => ({
              ...read,
              proof: { ...read.proof, recipe: 'old-recipe' },
            })),
          },
        });
      const next = await f.run();
      expect(next.artifacts.research_brief).not.toMatchObject({ reused: true });
    },
  );

  it('ACQ5 retained native evidence must reject a stripped persisted dependency list', async () => {
    const material = materialFixture();
    const f = await archiveFixture();
    await f.run(generator(false, 'search_craft'));
    const saved = f.stored()!;
    expect(saved.source?.dependencies).toHaveLength(1);
    f.setStored({ ...saved, source: { ...saved.source!, dependencies: [] } });
    writeFileSync(material.derivedPath, material.normalizedBody + 'changed inherited source');
    const next = await f.run(generator(true));
    expect(next.artifacts.research_brief).not.toMatchObject({ reused: true });
  });
  it('does not accept serialized proof metadata without its actual live producer', () => {
    const capture = createResearchArchiveDependencyCapture();
    capture.begin();
    capture.observe('query_craft');
    capture.result(
      'query_craft',
      {},
      {
        output: 'old',
        metadata: {
          researchArchiveRead: {
            version: 1,
            toolId: 'query_craft',
            recipe: 'forged',
            paramsSha256: 'a'.repeat(64),
            basisSha256: 'b'.repeat(64),
            responseSha256: 'c'.repeat(64),
          },
        },
      },
    );
    expect(() => capture.snapshot()).toThrow('research-archive-dependency-closure-unavailable');
  });
});
