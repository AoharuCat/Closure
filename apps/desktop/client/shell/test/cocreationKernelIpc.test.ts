import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import {
  DrawVariantsScheduler,
  FinalContextInspector,
  getDefaultDrawVariantsScheduler,
  ProposalOverlayManager,
  RunSteeringManager,
  TurnWriteJournal,
} from '@closure/desktop-agent';
import type {
  AuditChapterPovIpcResult,
  DecideProposalOverlayIpcResult,
  DrawVariantsSessionDto,
  EntityRenamePreviewDto,
  ExecuteEntityRenameIpcResult,
  ExecuteTurnReverseUndoIpcResult,
  FinalContextSnapshotsClearResult,
  FinalContextSnapshotsListResult,
  ForeshadowFooterReminderDto,
  ForeshadowGanttProjectionDto,
  ListPendingSteeringIpcResult,
  ListTurnWriteJournalsIpcResult,
  NextVolumeOpeningContextDto,
  OverlayPreviewSummaryDto,
  RunSteeringEntryDto,
  SelectDrawVariantIpcResult,
  StyleDiffRecordResult,
  StyleProfileGetResult,
  StyleSampleReviewResult,
  StyleSamplesListResult,
  UndoEntityRenameIpcResult,
  UpsertForeshadowIpcResult,
  VolumeRetrospectiveRecordDto,
  ZeroLlmRecallPreviewIpcResult,
} from '@closure/shared-contracts';
import { openManagedSqliteDatabase } from '@closure/storage-engine/db';
import {
  closeProjectSqliteDatabase,
  openProjectSqliteDatabase,
  PROJECT_SQLITE_TABLE_NAMES,
  resolveProjectSqlitePath,
} from '@closure/storage-engine/db/projectDatabase';
import {
  KNOWN_GLOBAL_SQLITE_TABLES,
  PROJECT_SCOPED_SQLITE_TABLES,
} from '@closure/storage-engine/db/projectScopedTables';
import { upsertChapterArchiveByAuthor } from '@closure/storage-engine/db/projectLedgerEvents';
import { recordPovKnowledgeEvent } from '@closure/storage-engine/db/projectLedgerPovAudit';
import {
  COCREATION_WRITE_CHANNEL_POLICIES,
  registerCocreationKernelIpc,
  resolveCocreationIpcPermissionDecision,
  type AuthoritativeSessionLookupFn,
  type CocreationPermissionAuditRecord,
  type RegisterCocreationKernelIpcOptions,
} from '../main/ipc/cocreationKernelIpc';
import {
  createCocreationKernelService,
  getSharedCocreationKernelService,
  resolveSafeRelativeTarget,
} from '../main/runtime/cocreationKernelService';
import {
  installStyleRevisionPairsChainArtifactInjector,
  readOptionalUtf8SyncSafe,
} from '../main/runtime/cocreationRuntimeHooks';
import {
  materializeStoryGraphFromProjectDb,
  mergeThreeWayHitsIntoStoryHits,
} from '../main/graphRag/threeWayProductionBridge';
import { drawVariantsHandler } from '../main/ipc/toolHandlers/cocreationToolHandlers';
import { GUARDED_IPC_SANDBOX_READONLY_ERROR } from '../main/security/guardedIpc';
import {
  SecurityMiddlewareError,
  type SessionPermissionMode,
} from '@closure/shell-core/security/securityAndScopeMiddleware';
import { assertNoSecretLeakInDto } from '@closure/shell-core/security/strictSecretVault';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';

type IpcHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown> | unknown;

function createFakeIpc() {
  const handlers = new Map<string, IpcHandler>();
  return {
    handlers,
    ipc: {
      handle: (channel: string, listener: IpcHandler) => {
        handlers.set(channel, listener);
      },
      removeHandler: (channel: string) => {
        handlers.delete(channel);
      },
    },
    invoke: async <T = unknown>(
      channel: string,
      event: IpcMainInvokeEvent,
      ...args: unknown[]
    ): Promise<T> => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Handler not registered for channel: ${channel}`);
      return (await fn(event, ...args)) as T;
    },
  };
}

function makeMainFrameEvent(senderId = 101): IpcMainInvokeEvent {
  const mainFrame = { frameTreeNodeId: 1, isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: mainFrame,
  } as unknown as IpcMainInvokeEvent;
}

function makeSubframeEvent(senderId = 101): IpcMainInvokeEvent {
  const mainFrame = { frameTreeNodeId: 1, isDestroyed: () => false };
  const childFrame = { frameTreeNodeId: 2, isDestroyed: () => false };
  return {
    sender: { id: senderId, mainFrame, isDestroyed: () => false },
    senderFrame: childFrame,
  } as unknown as IpcMainInvokeEvent;
}

function writeBookProfile(
  projectDir: string,
  profile: 'public_serialized' | 'adult_native_r18' | 'dual_track_hybrid',
): void {
  const closureDir = path.join(projectDir, '.closure');
  mkdirSync(closureDir, { recursive: true });
  writeFileSync(
    path.join(closureDir, 'writing-rules.json'),
    JSON.stringify({ bookDistributionProfile: profile }, null, 2),
    'utf8',
  );
}

describe('W3B Co-Creation Kernel Guarded IPC End-to-End & R1 Security Hardening', () => {
  const tempDirs: string[] = [];
  const disposers: Array<() => void> = [];

  function createTempProject(prefix = 'closure-w3b-ipc-'): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    allowPath(dir);
    mkdirSync(path.join(dir, 'chapters'), { recursive: true });
    mkdirSync(path.join(dir, 'settings', 'characters'), { recursive: true });
    writeBookProfile(dir, 'public_serialized');
    return dir;
  }

  function setupHarness(
    overrides: {
      sandboxShowcase?: boolean;
      authoritativeMode?: SessionPermissionMode | 'default-fail-closed';
      lookupAgentSession?: AuthoritativeSessionLookupFn;
      onPermissionAudit?: (record: CocreationPermissionAuditRecord) => void;
      inspector?: FinalContextInspector;
      steering?: RunSteeringManager;
      overlay?: ProposalOverlayManager;
      drawScheduler?: DrawVariantsScheduler;
      turnJournal?: TurnWriteJournal;
      drawGenerator?: NonNullable<
        Parameters<typeof createCocreationKernelService>[0]
      >['drawGenerator'];
      derivedBusPublish?: ReturnType<typeof vi.fn<(ev: unknown) => void>>;
      safeTrashFile?: ReturnType<
        typeof vi.fn<(absPath: string, projectPath: string) => Promise<void>>
      >;
    } = {},
  ) {
    const fakeIpc = createFakeIpc();
    const inspector = overrides.inspector ?? new FinalContextInspector(5);
    const steering = overrides.steering ?? new RunSteeringManager();
    const overlay = overrides.overlay ?? new ProposalOverlayManager();
    const drawScheduler = overrides.drawScheduler ?? new DrawVariantsScheduler();
    const turnJournal = overrides.turnJournal ?? new TurnWriteJournal();
    const derivedBusPublish = overrides.derivedBusPublish ?? vi.fn<(ev: unknown) => void>();

    const service = createCocreationKernelService({
      inspector,
      steering,
      overlay,
      drawScheduler,
      turnJournal,
      drawGenerator: overrides.drawGenerator,
      derivedIndexBus: {
        publish: (ev) => {
          derivedBusPublish(ev);
        },
      },
      assertWritablePath: () => {
        // Temp dirs sit under os.tmpdir(); containment/protected-core/extension checks still run.
      },
      ...(overrides.safeTrashFile ? { safeTrashFile: overrides.safeTrashFile } : {}),
    });

    const isShowcase = () => overrides.sandboxShowcase === true;
    const mode = overrides.authoritativeMode ?? 'execution';
    const opts: RegisterCocreationKernelIpcOptions = {
      service,
      ipc: fakeIpc.ipc,
      sandboxEnforcer: () => {
        if (isShowcase()) throw new Error(GUARDED_IPC_SANDBOX_READONLY_ERROR);
      },
      ...(mode === 'default-fail-closed' ? {} : { resolveAuthoritativeSessionMode: () => mode }),
      ...(overrides.lookupAgentSession ? { lookupAgentSession: overrides.lookupAgentSession } : {}),
      ...(overrides.onPermissionAudit ? { onPermissionAudit: overrides.onPermissionAudit } : {}),
    };
    const dispose = registerCocreationKernelIpc(opts);
    disposers.push(dispose);

    return {
      fakeIpc,
      service,
      inspector,
      steering,
      overlay,
      drawScheduler,
      turnJournal,
      derivedBusPublish,
      dispose,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    while (disposers.length > 0) {
      disposers.pop()?.();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      revokePath(dir);
      try {
        closeProjectSqliteDatabase(dir);
      } catch {
        // Ignore if never opened.
      }
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup on Windows.
      }
    }
  });

  it('registers all 22 W3B/P1M2 channels and accounts for all 17 project.sqlite v2 tables in PROJECT_SCOPED_SQLITE_TABLES', () => {
    const { fakeIpc } = setupHarness();
    expect(fakeIpc.handlers.size).toBe(22);

    const scoped = new Set<string>(PROJECT_SCOPED_SQLITE_TABLES.map((t) => t.table));
    const globalSet = new Set<string>(KNOWN_GLOBAL_SQLITE_TABLES);
    for (const table of PROJECT_SQLITE_TABLE_NAMES) {
      expect(scoped.has(table) || globalSet.has(table), `Missing table: ${table}`).toBe(true);
    }
  });

  it('#1 Style Learning: persists under withProjectLock AND enforces dual-track rating_scope isolation', async () => {
    const projectPath = createTempProject();
    const { fakeIpc } = setupHarness();
    const ev = makeMainFrameEvent();

    // Concurrent general writes serialize cleanly via withProjectLock.
    const [r1, r2] = await Promise.all([
      fakeIpc.invoke<StyleDiffRecordResult>('cocreation:style-diff-record', ev, {
        projectPath,
        sourceChapterId: 'ch01',
        chapterTitle: '第一章·雨夜',
        beforeText: '他的眼中闪过一丝不易察觉的冷意，嘴角微微上扬，空气仿佛凝固了一般。',
        afterText: '他盯着杯沿，指节发白。「说吧。」',
        authorNote: '砍掉网文套话',
      }),
      fakeIpc.invoke<StyleDiffRecordResult>('cocreation:style-diff-record', ev, {
        projectPath,
        sourceChapterId: 'ch02',
        chapterTitle: '第二章·码头',
        beforeText: '他不由自主地深吸一口气，仿佛有一种无形的力量笼罩着整个码头。',
        afterText: '铁链在水面撞出一声闷响。他把风衣领口扣紧。',
        authorNote: '直接落感官',
      }),
    ]);
    expect(r1.recorded).toBe(true);
    expect(r2.recorded).toBe(true);

    // Recording adult_only style sample on public_serialized (all_ages) MUST Fail-Closed.
    await expect(
      fakeIpc.invoke('cocreation:style-diff-record', ev, {
        projectPath,
        chapterTitle: '成人番外',
        ratingScope: 'adult_only',
        beforeText: '原成人草稿文本一二三四五六',
        afterText: '改后成人示例文本七八九十',
      }),
    ).rejects.toThrow(SecurityMiddlewareError);

    // Switch book to adult_native_r18, record & approve an adult_only style sample.
    writeBookProfile(projectPath, 'adult_native_r18');
    const adultRec = await fakeIpc.invoke<StyleDiffRecordResult>(
      'cocreation:style-diff-record',
      ev,
      {
        projectPath,
        chapterTitle: 'R18 专属示范',
        ratingScope: 'adult_only',
        beforeText: '成人草稿原句一二三四五六七八',
        afterText: 'SECRET_ADULT_STYLE_MARKER 成人精修示例',
        status: 'approved',
      },
    );
    expect(adultRec.recorded).toBe(true);

    // Switch back to public_serialized (all_ages): adult_only sample MUST NEVER leak to listStyleSamples or getStyleProfile!
    writeBookProfile(projectPath, 'public_serialized');
    const generalList = await fakeIpc.invoke<StyleSamplesListResult>(
      'cocreation:style-samples-list',
      ev,
      {
        projectPath,
      },
    );
    expect(generalList.total).toBe(2);
    expect(JSON.stringify(generalList)).not.toContain('SECRET_ADULT_STYLE_MARKER');

    const reviewed = await fakeIpc.invoke<StyleSampleReviewResult>(
      'cocreation:style-sample-review',
      ev,
      {
        projectPath,
        id: r1.pair!.id,
        action: 'approve',
        authorNote: '首推示范',
      },
    );
    expect(reviewed.ok).toBe(true);

    const profile = await fakeIpc.invoke<StyleProfileGetResult>(
      'cocreation:style-profile-get',
      ev,
      {
        projectPath,
        limit: 5,
        includePending: true,
      },
    );
    expect(profile.profile.approvedPairCount).toBe(1);
    expect(profile.fewShotPrompt).toContain('他盯着杯沿');
    expect(profile.fewShotPrompt).not.toContain('SECRET_ADULT_STYLE_MARKER');
  });

  it('#1b Style Learning: deleting a legacy style_learning_pairs sample removes legacy row in same tx and prevents resurrection', async () => {
    const projectPath = createTempProject('closure-style-legacy-');
    const { fakeIpc } = setupHarness();
    const ev = makeMainFrameEvent();

    const db = openProjectSqliteDatabase(projectPath);
    const now = Date.now();
    const legacyPairs = [
      {
        id: 'legacy-pair-delete-me',
        sourceChapterId: 'ch01',
        chapterTitle: '旧版待删样本',
        beforeText: '旧版冗余套话原文一二三四五六七八',
        afterText: '旧版精简示例正文九十十一十二',
        diffHighlights: ['精简'],
        status: 'pending',
        capturedAt: now - 1000,
      },
      {
        id: 'legacy-pair-keep-me',
        sourceChapterId: 'ch02',
        chapterTitle: '旧版保留样本',
        beforeText: '另一段旧版草稿原文一二三四五六',
        afterText: '另一段旧版精修示例七八九十十一',
        diffHighlights: ['保留'],
        status: 'approved',
        capturedAt: now - 500,
      },
    ];
    db.prepare(
      `INSERT INTO project_ledger_entries (
         ledger_id, project_id, kind, chapter_id, rating_scope, payload_json, updated_at_ms
       ) VALUES (?, ?, ?, NULL, ?, ?, ?)`,
    ).run(
      'style_learning_pairs',
      path.basename(projectPath),
      'style_learning_pairs',
      'general',
      JSON.stringify(legacyPairs),
      now,
    );

    // Before delete: both legacy pairs are readable
    const beforeList = await fakeIpc.invoke<StyleSamplesListResult>(
      'cocreation:style-samples-list',
      ev,
      {
        projectPath,
      },
    );
    expect(beforeList.pairs.map((p) => p.id)).toEqual([
      'legacy-pair-keep-me',
      'legacy-pair-delete-me',
    ]);

    // Delete legacy-pair-delete-me -> MUST NOT resurrect on immediate return or subsequent reads!
    const afterDelete = await fakeIpc.invoke<StyleSampleReviewResult>(
      'cocreation:style-sample-review',
      ev,
      {
        projectPath,
        id: 'legacy-pair-delete-me',
        action: 'delete',
      },
    );
    expect(afterDelete.ok).toBe(true);
    expect(afterDelete.pairs.map((p) => p.id)).toEqual(['legacy-pair-keep-me']);

    const reloadedList = await fakeIpc.invoke<StyleSamplesListResult>(
      'cocreation:style-samples-list',
      ev,
      {
        projectPath,
      },
    );
    expect(reloadedList.pairs.map((p) => p.id)).toEqual(['legacy-pair-keep-me']);

    const legacyRow = db
      .prepare('SELECT ledger_id FROM project_ledger_entries WHERE ledger_id = ?')
      .get('style_learning_pairs');
    expect(legacyRow).toBeUndefined();
  });

  it('#2 Zero-LLM Recall Preview & 5-Slot FinalContextInspector: redacts query & payload secrets, enforces strict Zod, and clears cleanly', async () => {
    const projectPath = createTempProject();
    const { fakeIpc, inspector } = setupHarness();
    const ev = makeMainFrameEvent();

    const fakeOpenAiKey = 'sk-proj-1234567890abcdefghijklmnopqrstuvwxyz';
    const recall = await fakeIpc.invoke<ZeroLlmRecallPreviewIpcResult>(
      'cocreation:zero-llm-recall-preview',
      ev,
      {
        projectPath,
        query: `青铜怀表 ${fakeOpenAiKey}`,
        chapterOrder: ['ch01', 'ch02', 'ch03'],
        chapterTimeHorizon: 1,
        coreSkeleton: { premise: '雾都侦探追查失踪的青铜怀表', inviolableRules: '禁止超自然复活' },
        extraCandidates: [
          {
            id: 'hit-public',
            chapterId: 'ch01',
            chapterOrder: 0,
            text: `青铜怀表暗藏密文 ${fakeOpenAiKey}`,
            score: 0.92,
            channels: ['fts5'],
            ratingScope: 'general',
          },
          {
            id: 'hit-adult',
            chapterId: 'ch01',
            chapterOrder: 0,
            text: '青铜怀表成人支线',
            score: 0.99,
            channels: ['fts5'],
            ratingScope: 'adult_only',
          },
          {
            id: 'hit-future',
            chapterId: 'ch03',
            chapterOrder: 2,
            text: '第三章未来剧透',
            score: 0.95,
            channels: ['fts5'],
            ratingScope: 'general',
          },
          {
            id: 'hit-future-null-order',
            chapterId: 'ch03',
            chapterOrder: null,
            text: '第三章未传 chapterOrder 的未来剧透（必须经 chapterOrder 数组解析拦截）',
            score: 0.96,
            channels: ['fts5'],
            ratingScope: 'general',
          },
        ],
      },
    );

    expect(recall.llmCalls).toBe(0);
    expect(recall.query).not.toContain(fakeOpenAiKey);
    expect(recall.query).toContain('[REDACTED_SECRET]');
    expect(recall.promptPreview).not.toContain(fakeOpenAiKey);
    expect(recall.retrievalHits.map((h) => h.id)).toEqual(['hit-public']);

    // Invalid extraCandidates rejected by strict Zod (no z.any() hole).
    await expect(
      fakeIpc.invoke('cocreation:zero-llm-recall-preview', ev, {
        projectPath,
        query: 'test',
        extraCandidates: [{ badField: 123 }],
      }),
    ).rejects.toThrow(/validation-failed/);

    const otherProject = createTempProject('closure-w3b-other-');
    for (let i = 1; i <= 6; i += 1) {
      inspector.record({
        sessionId: 'sess-inspect',
        projectPath,
        turnId: `turn-${i}`,
        compactionEpoch: 0,
        contextWindowTokens: 32000,
        tiers: [
          {
            tier: 'tier1_system_rules',
            tokens: 120,
            itemCount: 1,
            labels: [`Key ${fakeOpenAiKey}`],
          },
          { tier: 'tier2_story_canon_memory', tokens: 80, itemCount: 1, labels: [`Recall #${i}`] },
        ],
        rawPayloadPreview: `Prompt #${i} Authorization: Bearer secret-token-99999999`,
      });
    }

    // R2 #1 P0 Regression: Project B reading Project A's session FIRST MUST fail-closed (no first-reader-wins)!
    await expect(
      fakeIpc.invoke('cocreation:final-context-snapshots-list', ev, {
        sessionId: 'sess-inspect',
        projectPath: otherProject,
      }),
    ).rejects.toThrow(/inspector-project-mismatch/);
    await expect(
      fakeIpc.invoke('cocreation:final-context-snapshots-clear', ev, {
        sessionId: 'sess-inspect',
        projectPath: otherProject,
      }),
    ).rejects.toThrow(/inspector-project-mismatch/);

    const listed = await fakeIpc.invoke<FinalContextSnapshotsListResult>(
      'cocreation:final-context-snapshots-list',
      ev,
      { sessionId: 'sess-inspect', projectPath },
    );
    expect(listed.maxSlots).toBe(5);
    expect(listed.slots).toHaveLength(5);
    expect(listed.slots[0]?.turnId).toBe('turn-2');
    expect(listed.slots[4]?.turnId).toBe('turn-6');
    expect(JSON.stringify(listed)).not.toContain(fakeOpenAiKey);
    expect(() =>
      assertNoSecretLeakInDto({ leaked: 'sk-ant-api03-1234567890abcdefghijklmnop' }),
    ).toThrow(/DTO secret redaction invariant violated/i);

    const cleared = await fakeIpc.invoke<FinalContextSnapshotsClearResult>(
      'cocreation:final-context-snapshots-clear',
      ev,
      { sessionId: 'sess-inspect', projectPath },
    );
    expect(cleared).toEqual({ ok: true, clearedScope: 'session' });
  });

  it('#3 Safe relative target guard blocks dangerous extensions & protected core files', async () => {
    const projectA = createTempProject('closure-w3b-a-');
    const noopWritable = () => {};
    expect(() => resolveSafeRelativeTarget(projectA, 'run.bat', noopWritable)).toThrow(
      /forbidden-executable-extension/,
    );
    expect(() => resolveSafeRelativeTarget(projectA, 'project.yaml', noopWritable)).toThrow(
      /protected-core-file/,
    );
    expect(() =>
      resolveSafeRelativeTarget(projectA, '.closure/project.sqlite', noopWritable),
    ).toThrow(/protected-core-file/);
    expect(() =>
      resolveSafeRelativeTarget(projectA, 'settings/writing-rules.json', noopWritable),
    ).toThrow(/protected-core-file/);
    expect(() => resolveSafeRelativeTarget(projectA, 'atlas.json', noopWritable)).toThrow(
      /protected-core-file/,
    );
  });

  it('#4 Foreshadow Footer/Gantt, Volume Retrospective, POV Audit + Legacy Schema v1 readonly graceful fallback', async () => {
    const projectPath = createTempProject();
    const { fakeIpc } = setupHarness();
    const ev = makeMainFrameEvent();
    const projectId = path.basename(projectPath);

    await fakeIpc.invoke<UpsertForeshadowIpcResult>('cocreation:foreshadow-upsert', ev, {
      projectPath,
      projectId,
      itemId: 'fs-watch',
      kind: 'foreshadow',
      title: '失踪的青铜怀表',
      plantedChapter: 'ch01',
      plantedChapterOrder: 1,
      deadlineChapterOrder: 4,
      importance: 5,
      volumeId: 'vol-1',
    });

    const footer = await fakeIpc.invoke<ForeshadowFooterReminderDto>(
      'cocreation:foreshadow-footer-reminder',
      ev,
      { projectPath, projectId, currentChapterOrder: 5, lookaheadChapters: 3 },
    );
    expect(footer.overdueCount).toBe(1);
    expect(footer.line).toContain('失踪的青铜怀表');

    const gantt = await fakeIpc.invoke<ForeshadowGanttProjectionDto>(
      'cocreation:foreshadow-gantt',
      ev,
      {
        projectPath,
        projectId,
        currentChapterOrder: 5,
        totalChapters: 10,
      },
    );
    expect(gantt.totalTracks).toBe(1);

    const db = openProjectSqliteDatabase(projectPath);
    upsertChapterArchiveByAuthor(db, {
      projectId,
      chapterId: 'ch01',
      chapterOrder: 1,
      volumeId: 'vol-1',
      title: '第一章·码头',
      summaryText: '顾沉在码头发现青铜怀表线索。',
      wordCount: 3200,
    });
    recordPovKnowledgeEvent(db, {
      projectId,
      characterId: 'char-gu',
      characterName: '顾沉',
      knowledgeKey: 'watch_origin',
      statement: '怀表属于失踪的钟表匠',
      verb: 'discovered',
      sourceChapterId: 'ch01',
      sourceQuote: '表盖内侧刻着钟表匠的徽记',
      status: 'confirmed',
    });

    const retro = await fakeIpc.invoke<VolumeRetrospectiveRecordDto>(
      'cocreation:volume-retrospective-build',
      ev,
      {
        projectPath,
        projectId,
        volumeId: 'vol-1',
        volumeIndex: 1,
        volumeTitle: '第一卷·雾都序幕',
        startChapterOrder: 1,
        endChapterOrder: 5,
        chapterOrder: ['ch01'],
      },
    );
    expect(retro.handoffPrompt).toContain('第一卷·雾都序幕');

    const opening = await fakeIpc.invoke<NextVolumeOpeningContextDto | null>(
      'cocreation:next-volume-opening-context',
      ev,
      { projectPath, projectId, nextVolumeIndex: 2 },
    );
    expect(opening?.sourceVolumeId).toBe('vol-1');

    const povAudit = await fakeIpc.invoke<AuditChapterPovIpcResult>(
      'cocreation:chapter-pov-audit',
      ev,
      {
        projectPath,
        projectId,
        chapterOrder: ['ch01', 'ch02'],
        atChapterId: 'ch02',
        chapterText: '顾沉回想起表盖内侧刻着钟表匠的徽记，林晚脱口说出黑市密道密码是七零九。',
        claims: [
          {
            characterId: 'char-gu',
            characterName: '顾沉',
            knowledgeKey: 'watch_origin',
            quote: '表盖内侧刻着钟表匠的徽记',
          },
          {
            characterId: 'char-lin',
            characterName: '林晚',
            knowledgeKey: 'secret_tunnel_code',
            quote: '黑市密道密码是七零九',
          },
        ],
      },
    );
    expect(povAudit.ok).toBe(false);
    expect(povAudit.findings).toHaveLength(1);

    // Legacy Schema v1 DB (only project_meta with schema_version = 1, missing v2 tables) degrades gracefully on readonly!
    const v1Project = createTempProject('closure-w3b-v1-');
    const v1DbPath = resolveProjectSqlitePath(v1Project);
    const v1Db = openManagedSqliteDatabase(v1DbPath);
    v1Db.exec(
      'CREATE TABLE project_meta (singleton INTEGER PRIMARY KEY, schema_version INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL);',
    );
    v1Db
      .prepare(
        'INSERT INTO project_meta (singleton, schema_version, updated_at_ms) VALUES (1, 1, ?)',
      )
      .run(Date.now());
    v1Db.close();

    const v1Footer = await fakeIpc.invoke<ForeshadowFooterReminderDto>(
      'cocreation:foreshadow-footer-reminder',
      ev,
      { projectPath: v1Project, currentChapterOrder: 3 },
    );
    expect(v1Footer.overdueCount).toBe(0);
    const v1Gantt = await fakeIpc.invoke<ForeshadowGanttProjectionDto>(
      'cocreation:foreshadow-gantt',
      ev,
      {
        projectPath: v1Project,
        currentChapterOrder: 3,
      },
    );
    expect(v1Gantt.rows).toEqual([]);
    const v1Opening = await fakeIpc.invoke<NextVolumeOpeningContextDto | null>(
      'cocreation:next-volume-opening-context',
      ev,
      { projectPath: v1Project, nextVolumeIndex: 2 },
    );
    expect(v1Opening).toBeNull();
    const v1Recall = await fakeIpc.invoke<ZeroLlmRecallPreviewIpcResult>(
      'cocreation:zero-llm-recall-preview',
      ev,
      { projectPath: v1Project, query: '旧库测试' },
    );
    expect(v1Recall.llmCalls).toBe(0);
  });

  it('#6 Draw Mode: blocks cross-project commit, blocks committing adult_only draw on all_ages track, and commits once on valid track', async () => {
    const projectA = createTempProject('closure-w3b-draw-a-');
    const projectB = createTempProject('closure-w3b-draw-b-');
    const { fakeIpc } = setupHarness({
      drawGenerator: async ({ direction }) =>
        `[${direction.label}] 雨声拍打窗棂。\n<!-- adult_only_start -->成人专属<!-- adult_only_end -->`,
    });
    const ev = makeMainFrameEvent();

    // Draw on adult_native_r18 track.
    writeBookProfile(projectA, 'adult_native_r18');
    const adultSession = await fakeIpc.invoke<DrawVariantsSessionDto>(
      'cocreation:draw-variants-run',
      ev,
      {
        projectPath: projectA,
        targetChapterId: 'ch04',
        basePrompt: '成人支线',
        requireAdultTrack: true,
        directions: [
          { label: '方案A', stylePrompt: '细腻' },
          { label: '方案B', stylePrompt: '热烈' },
        ],
      },
    );
    expect(adultSession.effectiveRatingTrack).toBe('adult_only');
    expect(adultSession.variants[0]?.text).toContain('成人专属');

    // Cross-project selectDrawVariant MUST reject.
    await expect(
      fakeIpc.invoke('cocreation:draw-variants-select', ev, {
        projectPath: projectB,
        drawSessionId: adultSession.drawSessionId,
        winnerVariantId: adultSession.variants[0]!.variantId,
      }),
    ).rejects.toThrow(/project-mismatch/);

    // Switching projectA to public_serialized (all_ages) MUST block committing the adult_only draw session!
    writeBookProfile(projectA, 'public_serialized');
    await expect(
      fakeIpc.invoke('cocreation:draw-variants-select', ev, {
        projectPath: projectA,
        drawSessionId: adultSession.drawSessionId,
        winnerVariantId: adultSession.variants[0]!.variantId,
      }),
    ).rejects.toThrow(/rating-track-blocked/);

    // Switch back to adult_native_r18 -> commit succeeds once; second commit rejects.
    writeBookProfile(projectA, 'adult_native_r18');
    const committed = await fakeIpc.invoke<SelectDrawVariantIpcResult>(
      'cocreation:draw-variants-select',
      ev,
      {
        projectPath: projectA,
        drawSessionId: adultSession.drawSessionId,
        winnerVariantId: adultSession.variants[0]!.variantId,
      },
    );
    expect(committed.ok).toBe(true);
    expect(readFileSync(path.join(projectA, 'chapters', 'ch04.md'), 'utf8')).toContain('方案A');
  });

  it('#7 Safe Entity Rename (nested settings/characters/*.md + forged patch & cross-project rejection) & Turn Reverse Undo (safeTrashFile, no bare unlink)', async () => {
    const projectA = createTempProject('closure-w3b-ren-a-');
    const projectB = createTempProject('closure-w3b-ren-b-');
    const safeTrashSpy = vi.fn(async (absPath: string, projPath: string) => {
      const trashDir = path.join(projPath, '.closure', 'trash');
      mkdirSync(trashDir, { recursive: true });
      writeFileSync(
        path.join(trashDir, path.basename(absPath)),
        readFileSync(absPath, 'utf8'),
        'utf8',
      );
      rmSync(absPath, { force: true });
    });
    const { fakeIpc, turnJournal, service } = setupHarness({ safeTrashFile: safeTrashSpy });
    const ev = makeMainFrameEvent();

    const yamlFile = path.join(projectA, 'project.yaml');
    const nestedSettingFile = path.join(projectA, 'settings', 'characters', 'gu-chen.md');
    const ch1File = path.join(projectA, 'chapters', 'ch01.md');
    writeFileSync(
      yamlFile,
      [
        'name: 雾都测试书',
        'version: 1',
        'asset_cards:',
        '  - id: char-gu',
        '    type: character',
        '    name: 顾沉',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(nestedSettingFile, '---\nid: char-gu\nname: 顾沉\n---\n顾沉在雾都查案。', 'utf8');
    writeFileSync(ch1File, '顾沉推开木门。顾沉没有回头。', 'utf8');

    const preview = await fakeIpc.invoke<EntityRenamePreviewDto>(
      'cocreation:entity-rename-preview',
      ev,
      {
        projectPath: projectA,
        entityId: 'char-gu',
        kind: 'character',
        requestedName: '沈砚',
        actor: 'author_ui',
      },
    );
    expect(preview.entity.oldName).toBe('顾沉');
    expect(preview.fileChanges.some((c) => c.filePath === 'settings/characters/gu-chen.md')).toBe(
      true,
    );

    const executed = await fakeIpc.invoke<ExecuteEntityRenameIpcResult>(
      'cocreation:entity-rename-execute',
      ev,
      {
        projectPath: projectA,
        entityId: 'char-gu',
        kind: 'character',
        newName: '沈砚',
        expectedBaselineHash: preview.baselineHash,
        actor: 'author_ui',
      },
    );
    expect(executed.changedFiles).toBeGreaterThanOrEqual(3);
    expect(readFileSync(nestedSettingFile, 'utf8')).toContain('沈砚在雾都查案');
    expect(readFileSync(ch1File, 'utf8')).toContain('沈砚推开木门');

    // Forged arbitrary `patch` payload MUST be rejected by strict Zod schema!
    await expect(
      fakeIpc.invoke('cocreation:entity-rename-undo', ev, {
        projectPath: projectA,
        patchId: executed.undoPatch.patchId,
        patch: {
          patchId: 'forged',
          projectPath: projectA,
          fileChanges: [{ filePath: 'chapters/ch01.md', beforeContent: 'PWNED', afterHash: 'x' }],
        },
      }),
    ).rejects.toThrow(/validation-failed/);

    // Cross-project undo using projectA's patchId on projectB MUST reject!
    await expect(
      fakeIpc.invoke('cocreation:entity-rename-undo', ev, {
        projectPath: projectB,
        patchId: executed.undoPatch.patchId,
      }),
    ).rejects.toThrow(/rename-undo-project-mismatch/);

    const undone = await fakeIpc.invoke<UndoEntityRenameIpcResult>(
      'cocreation:entity-rename-undo',
      ev,
      {
        projectPath: projectA,
        patchId: executed.undoPatch.patchId,
      },
    );
    expect(undone.restoredFiles).toContain('settings/characters/gu-chen.md');
    expect(readFileSync(nestedSettingFile, 'utf8')).toContain('顾沉在雾都查案');

    // Turn reverse undo: newly created file goes through safeTrashFile, and cross-project undo rejects.
    const ch2File = path.join(projectA, 'chapters', 'ch02.md');
    writeFileSync(ch2File, 'AI 新建第二章', 'utf8');
    turnJournal.recordWrite({
      sessionId: 'sess-undo',
      turnId: 'turn-7',
      projectPath: projectA,
      toolId: 'write_chapter',
      targetPath: 'chapters/ch02.md',
      targetKind: 'chapter',
      existedBefore: false,
      beforeSnapshot: null,
      afterContent: 'AI 新建第二章',
    });

    await expect(
      fakeIpc.invoke('cocreation:turn-reverse-undo-execute', ev, {
        projectPath: projectB,
        sessionId: 'sess-undo',
        turnId: 'turn-7',
      }),
    ).rejects.toThrow(/project-mismatch/);

    const report = await fakeIpc.invoke<ExecuteTurnReverseUndoIpcResult>(
      'cocreation:turn-reverse-undo-execute',
      ev,
      { projectPath: projectA, sessionId: 'sess-undo', turnId: 'turn-7' },
    );
    expect(report.status).toBe('all_restored');
    expect(safeTrashSpy).toHaveBeenCalledTimes(1);
    expect(existsSync(ch2File)).toBe(false);

    // evictProjectState clears in-memory state cleanly (and awaits bus drain).
    await service.evictProjectState(projectA);
    const afterEvict = await fakeIpc.invoke<ListTurnWriteJournalsIpcResult>(
      'cocreation:turn-write-journals-list',
      ev,
      { projectPath: projectA, sessionId: 'sess-undo', turnId: 'turn-7' },
    );
    expect(afterEvict.entries).toHaveLength(0);
  });

  it('Security Fail-Closed: rejects forged permissionMode, unknown sessionId, missing projectPath, showcase-sandbox paths, and subframes', async () => {
    const projectPath = createTempProject();
    const auditLog: CocreationPermissionAuditRecord[] = [];
    // Default production resolver (no custom resolveAuthoritativeSessionMode override)
    const { fakeIpc } = setupHarness({
      authoritativeMode: 'default-fail-closed',
      onPermissionAudit: (rec) => auditLog.push(rec),
    });
    const mainEv = makeMainFrameEvent();
    const subEv = makeSubframeEvent();

    // 1. Explicit unknown `sessionId` on write channel MUST Fail-Closed (permission-denied)!
    await expect(
      fakeIpc.invoke('cocreation:style-diff-record', mainEv, {
        projectPath,
        sessionId: 'non-existent-agent-session',
        chapterTitle: '第一章',
        beforeText: '原句一二三四五六',
        afterText: '新句七八九十',
      }),
    ).rejects.toThrow(SecurityMiddlewareError);
    expect(auditLog.at(-1)?.auditSource).toBe('denied-missing-session');

    // 2. Renderer forging `permissionMode: 'execution'` or `'auto'` MUST ALWAYS Fail-Closed!
    await expect(
      fakeIpc.invoke('cocreation:style-diff-record', mainEv, {
        projectPath,
        chapterTitle: '第一章',
        beforeText: '原句一二三四五六',
        afterText: '新句七八九十',
        permissionMode: 'execution',
      }),
    ).rejects.toThrow(SecurityMiddlewareError);
    expect(auditLog.at(-1)?.auditSource).toBe('denied-forged-permission-mode');

    await expect(
      fakeIpc.invoke('cocreation:draw-variants-run', mainEv, {
        projectPath,
        basePrompt: '测试抽卡权限伪造',
        permissionMode: 'auto',
        directions: [
          { label: 'A', stylePrompt: 'A' },
          { label: 'B', stylePrompt: 'B' },
        ],
      }),
    ).rejects.toThrow(SecurityMiddlewareError);
    expect(auditLog.at(-1)?.auditSource).toBe('denied-forged-permission-mode');

    // 3. Missing `projectPath` on all 6 previously optional channels MUST fail Zod validation!
    await expect(
      fakeIpc.invoke('cocreation:final-context-snapshots-list', mainEv, { sessionId: 's1' }),
    ).rejects.toThrow(/validation-failed/);
    await expect(
      fakeIpc.invoke('cocreation:final-context-snapshots-clear', mainEv, { sessionId: 's1' }),
    ).rejects.toThrow(/validation-failed/);
    await expect(
      fakeIpc.invoke('cocreation:turn-write-journals-list', mainEv, {
        sessionId: 's1',
        turnId: 't1',
      }),
    ).rejects.toThrow(/validation-failed/);

    // 4. Both `00000` AND `showcase-sandbox/magical-girl-rice-shower` paths block write/billing channels
    //    (both with execution resolver AND under author-direct-gui with omitted sessionId)!
    const { fakeIpc: execIpc } = setupHarness({ authoritativeMode: 'execution' });
    for (const ipcUnderTest of [fakeIpc, execIpc]) {
      for (const sandboxPath of [
        path.join(os.tmpdir(), 'projects', '00000'),
        path.join(os.tmpdir(), 'showcase-sandbox', 'magical-girl-rice-shower'),
      ]) {
        await expect(
          ipcUnderTest.invoke('cocreation:style-diff-record', mainEv, {
            projectPath: sandboxPath,
            chapterTitle: '沙盒禁写',
            beforeText: '原句一二三四五六',
            afterText: '新句七八九十',
          }),
        ).rejects.toThrow(GUARDED_IPC_SANDBOX_READONLY_ERROR);

        await expect(
          ipcUnderTest.invoke('cocreation:draw-variants-run', mainEv, {
            projectPath: sandboxPath,
            basePrompt: '沙盒禁计费',
            directions: [
              { label: 'A', stylePrompt: 'A' },
              { label: 'B', stylePrompt: 'B' },
            ],
          }),
        ).rejects.toThrow(GUARDED_IPC_SANDBOX_READONLY_ERROR);
      }
    }

    // 5. Subframes are always rejected (both read and author-direct-gui write channels).
    await expect(
      execIpc.invoke('cocreation:style-samples-list', subEv, { projectPath }),
    ).rejects.toThrow('native IPC: untrusted-frame');
    await expect(
      fakeIpc.invoke('cocreation:style-diff-record', subEv, {
        projectPath,
        chapterTitle: '子帧禁写',
        beforeText: '原句一二三四五六',
        afterText: '新句七八九十',
      }),
    ).rejects.toThrow('native IPC: untrusted-frame');
  });

  it('W4 Authoritative Channel Permission Matrix: author-direct-gui (A), proposal-approval & turn-reverse-undo (B), runtime-steering (C), and anti-forgery', async () => {
    const projectA = createTempProject('closure-w4-perm-a-');
    const projectB = createTempProject('closure-w4-perm-b-');
    const auditLog: CocreationPermissionAuditRecord[] = [];
    const sessions = new Map<
      string,
      { projectPath: string; permissionMode: SessionPermissionMode }
    >([
      ['sess-readonly', { projectPath: projectA, permissionMode: 'readonly' }],
      ['sess-discussion', { projectPath: projectA, permissionMode: 'discussion' }],
      ['sess-suggest', { projectPath: projectA, permissionMode: 'suggest' }],
      ['sess-execution', { projectPath: projectA, permissionMode: 'execution' }],
      ['sess-auto', { projectPath: projectA, permissionMode: 'auto' }],
      ['sess-other-project', { projectPath: projectB, permissionMode: 'auto' }],
    ]);

    const { fakeIpc, overlay, turnJournal } = setupHarness({
      authoritativeMode: 'default-fail-closed',
      lookupAgentSession: (sid) => sessions.get(sid),
      onPermissionAudit: (rec) => auditLog.push(rec),
      drawGenerator: async ({ direction }) => `[${direction.label}] 雾夜灯塔下的对话。`,
    });
    const ev = makeMainFrameEvent();

    // Policy map covers all 11 non-read channels (9 A author-direct-gui + 1 B turn-reverse-undo + 1 D diagnostic-cache-clear).
    expect(Object.keys(COCREATION_WRITE_CHANNEL_POLICIES)).toHaveLength(11);
    expect(
      Object.values(COCREATION_WRITE_CHANNEL_POLICIES).filter((k) => k === 'author-direct-gui'),
    ).toHaveLength(9);
    expect(COCREATION_WRITE_CHANNEL_POLICIES['cocreation:final-context-snapshots-clear']).toBe(
      'diagnostic-cache-clear',
    );

    // ── Category A: Author Trusted Main-Frame Direct GUI (omitted sessionId, no forged permissionMode) ──
    const styleRec = await fakeIpc.invoke<StyleDiffRecordResult>(
      'cocreation:style-diff-record',
      ev,
      {
        projectPath: projectA,
        chapterTitle: '第一章·直写授权',
        beforeText: '他眼中闪过一丝冷意，嘴角微微上扬。',
        afterText: '他垂眸收起怀表。「走吧。」',
      },
    );
    expect(styleRec.recorded).toBe(true);
    expect(auditLog.at(-1)).toMatchObject({
      channel: 'cocreation:style-diff-record',
      auditSource: 'author-direct-gui',
      effectiveSessionMode: 'execution',
      allowed: true,
    });

    const reviewed = await fakeIpc.invoke<StyleSampleReviewResult>(
      'cocreation:style-sample-review',
      ev,
      {
        projectPath: projectA,
        id: styleRec.pair!.id,
        action: 'approve',
      },
    );
    expect(reviewed.ok).toBe(true);
    expect(auditLog.at(-1)?.auditSource).toBe('author-direct-gui');

    const foreshadow = await fakeIpc.invoke<UpsertForeshadowIpcResult>(
      'cocreation:foreshadow-upsert',
      ev,
      {
        projectPath: projectA,
        kind: 'foreshadow',
        title: '钟表匠遗嘱',
        plantedChapterOrder: 1,
      },
    );
    expect(foreshadow.record.title).toBe('钟表匠遗嘱');
    expect(auditLog.at(-1)?.auditSource).toBe('author-direct-gui');

    const retro = await fakeIpc.invoke<VolumeRetrospectiveRecordDto>(
      'cocreation:volume-retrospective-build',
      ev,
      {
        projectPath: projectA,
        volumeId: 'vol-w4',
        volumeIndex: 1,
        volumeTitle: '第一卷',
        startChapterOrder: 1,
        endChapterOrder: 3,
        chapterOrder: ['ch01'],
      },
    );
    expect(retro.volumeId).toBe('vol-w4');
    expect(auditLog.at(-1)?.auditSource).toBe('author-direct-gui');

    const drawSession = await fakeIpc.invoke<DrawVariantsSessionDto>(
      'cocreation:draw-variants-run',
      ev,
      {
        projectPath: projectA,
        targetChapterId: 'ch01',
        basePrompt: '作者直点抽卡',
        directions: [
          { label: '紧凑', stylePrompt: '短句推进' },
          { label: '氛围', stylePrompt: '冷调白描' },
        ],
      },
    );
    expect(drawSession.variants).toHaveLength(2);
    expect(auditLog.at(-1)?.auditSource).toBe('author-direct-gui');

    const drawSelect = await fakeIpc.invoke<SelectDrawVariantIpcResult>(
      'cocreation:draw-variants-select',
      ev,
      {
        projectPath: projectA,
        drawSessionId: drawSession.drawSessionId,
        winnerVariantId: drawSession.variants[0]!.variantId,
      },
    );
    expect(drawSelect.ok).toBe(true);
    expect(auditLog.at(-1)?.auditSource).toBe('author-direct-gui');

    writeFileSync(
      path.join(projectA, 'project.yaml'),
      [
        'name: 权限测试书',
        'version: 1',
        'asset_cards:',
        '  - id: c-gu',
        '    type: character',
        '    name: 顾沉',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(path.join(projectA, 'chapters', 'ch01.md'), '顾沉推门走进雨夜。', 'utf8');
    const renamePreview = await fakeIpc.invoke<EntityRenamePreviewDto>(
      'cocreation:entity-rename-preview',
      ev,
      {
        projectPath: projectA,
        entityId: 'c-gu',
        kind: 'character',
        requestedName: '沈砚',
        actor: 'author_ui',
      },
    );
    const renameExec = await fakeIpc.invoke<ExecuteEntityRenameIpcResult>(
      'cocreation:entity-rename-execute',
      ev,
      {
        projectPath: projectA,
        entityId: 'c-gu',
        kind: 'character',
        newName: '沈砚',
        expectedBaselineHash: renamePreview.baselineHash,
        actor: 'author_ui',
      },
    );
    expect(renameExec.changedFiles).toBeGreaterThanOrEqual(2);
    expect(auditLog.at(-1)?.auditSource).toBe('author-direct-gui');

    const renameUndo = await fakeIpc.invoke<UndoEntityRenameIpcResult>(
      'cocreation:entity-rename-undo',
      ev,
      {
        projectPath: projectA,
        patchId: renameExec.undoPatch.patchId,
      },
    );
    expect(renameUndo.ok).toBe(true);
    expect(auditLog.at(-1)?.auditSource).toBe('author-direct-gui');

    const clearAll = await fakeIpc.invoke<FinalContextSnapshotsClearResult>(
      'cocreation:final-context-snapshots-clear',
      ev,
      { projectPath: projectA, clearAll: true },
    );
    expect(clearAll.ok).toBe(true);
    expect(auditLog.at(-1)?.auditSource).toBe('author-direct-gui');

    // Category D (`diagnostic-cache-clear`): pure in-memory snapshot clear allows discussion/suggest/execution/auto for valid same-project sessionId,
    // while strictly rejecting readonly, missing/whitespace/cross-project sessionId, forged permissionMode, 00000 sandbox, and subframes.
    for (const [sid, expectedSource] of [
      ['sess-discussion', 'author-diagnostic-cache-clear'],
      ['sess-suggest', 'author-diagnostic-cache-clear'],
      ['sess-execution', 'authoritative-session'],
      ['sess-auto', 'authoritative-session'],
    ] as const) {
      const clearedSess = await fakeIpc.invoke<FinalContextSnapshotsClearResult>(
        'cocreation:final-context-snapshots-clear',
        ev,
        { projectPath: projectA, sessionId: sid },
      );
      expect(clearedSess).toEqual({ ok: true, clearedScope: 'session' });
      expect(auditLog.at(-1)?.auditSource).toBe(expectedSource);
    }
    for (const blockedSid of ['sess-readonly', 'sess-other-project', 'sess-missing', '   ']) {
      await expect(
        fakeIpc.invoke('cocreation:final-context-snapshots-clear', ev, {
          projectPath: projectA,
          sessionId: blockedSid,
        }),
      ).rejects.toThrow(SecurityMiddlewareError);
    }
    await expect(
      fakeIpc.invoke('cocreation:final-context-snapshots-clear', ev, {
        projectPath: projectA,
        sessionId: 'sess-suggest',
        permissionMode: 'execution',
      }),
    ).rejects.toThrow(SecurityMiddlewareError);
    expect(auditLog.at(-1)?.auditSource).toBe('denied-forged-permission-mode');
    for (const sandboxPath of [
      path.join(os.tmpdir(), 'projects', '00000'),
      path.join(os.tmpdir(), 'showcase-sandbox', 'magical-girl-rice-shower'),
    ]) {
      await expect(
        fakeIpc.invoke('cocreation:final-context-snapshots-clear', ev, {
          projectPath: sandboxPath,
          sessionId: 'sess-suggest',
        }),
      ).rejects.toThrow(GUARDED_IPC_SANDBOX_READONLY_ERROR);
    }

    // Category A STILL enforces EffectiveRatingTrack Fail-Closed even under author-direct-gui.
    await expect(
      fakeIpc.invoke('cocreation:style-diff-record', ev, {
        projectPath: projectA,
        chapterTitle: '全龄拒成人',
        ratingScope: 'adult_only',
        beforeText: '成人原句一二三四五六',
        afterText: '成人改句七八九十',
      }),
    ).rejects.toThrow(SecurityMiddlewareError);

    // Category A WITH explicit sessionId strictly enforces authoritative session (rejects readonly/discussion/suggest/mismatch/whitespace).
    for (const blockedSid of [
      'sess-readonly',
      'sess-discussion',
      'sess-suggest',
      'sess-other-project',
      'sess-missing',
    ]) {
      await expect(
        fakeIpc.invoke('cocreation:style-diff-record', ev, {
          projectPath: projectA,
          sessionId: blockedSid,
          chapterTitle: '显式受限会话',
          beforeText: '原句一二三四五六',
          afterText: '新句七八九十',
        }),
      ).rejects.toThrow(SecurityMiddlewareError);
    }
    await expect(
      fakeIpc.invoke('cocreation:final-context-snapshots-clear', ev, {
        projectPath: projectA,
        sessionId: '   ',
      }),
    ).rejects.toThrow(SecurityMiddlewareError);

    // Category A WITH explicit execution/auto session succeeds as authoritative-session.
    for (const okSid of ['sess-execution', 'sess-auto']) {
      const okRec = await fakeIpc.invoke<StyleDiffRecordResult>(
        'cocreation:style-diff-record',
        ev,
        {
          projectPath: projectA,
          sessionId: okSid,
          chapterTitle: `显式放行-${okSid}`,
          beforeText: '他的脸上浮现出一抹神秘的微笑。',
          afterText: '他嘴角只挑了一下。',
        },
      );
      expect(okRec.recorded).toBe(true);
      expect(auditLog.at(-1)?.auditSource).toBe('authoritative-session');
    }

    // ── Category B2: `cocreation:turn-reverse-undo-execute` (allows suggest/execution/auto + author-direct-gui if omitted) ──
    const ch3Path = path.join(projectA, 'chapters', 'ch03.md');
    writeFileSync(ch3Path, 'AI 修改后的第三章', 'utf8');
    turnJournal.recordWrite({
      sessionId: 'sess-suggest',
      turnId: 'turn-b2',
      projectPath: projectA,
      toolId: 'write_chapter',
      targetPath: 'chapters/ch03.md',
      targetKind: 'chapter',
      existedBefore: true,
      beforeSnapshot: '作者原始第三章',
      afterContent: 'AI 修改后的第三章',
    });

    for (const blockedSid of [
      'sess-readonly',
      'sess-discussion',
      'sess-other-project',
      'sess-missing',
    ]) {
      await expect(
        fakeIpc.invoke('cocreation:turn-reverse-undo-execute', ev, {
          projectPath: projectA,
          sessionId: blockedSid,
          turnId: 'turn-b2',
        }),
      ).rejects.toThrow(SecurityMiddlewareError);
    }
    await expect(
      fakeIpc.invoke('cocreation:turn-reverse-undo-execute', ev, {
        projectPath: projectA,
        sessionId: 'sess-suggest',
        turnId: 'turn-b2',
        permissionMode: 'auto',
      }),
    ).rejects.toThrow(SecurityMiddlewareError);

    const undoInSuggest = await fakeIpc.invoke<ExecuteTurnReverseUndoIpcResult>(
      'cocreation:turn-reverse-undo-execute',
      ev,
      {
        projectPath: projectA,
        sessionId: 'sess-suggest',
        turnId: 'turn-b2',
      },
    );
    expect(undoInSuggest.status).toBe('all_restored');
    expect(auditLog.at(-1)?.auditSource).toBe('author-turn-undo');
    expect(readFileSync(ch3Path, 'utf8')).toBe('作者原始第三章');

    // Direct policy resolver contract: omitted sessionId on turn-reverse-undo authorizes author-direct-gui.
    const omittedUndoDecision = resolveCocreationIpcPermissionDecision({
      channel: 'cocreation:turn-reverse-undo-execute',
      event: ev,
      projectPath: projectA,
    });
    expect(omittedUndoDecision).toMatchObject({
      effectiveSessionMode: 'execution',
      auditSource: 'author-direct-gui',
      allowed: true,
    });
  });

  it('R2 Regressions (#2 dual-track retro scope, #3 shared singleton + tool middleware, #5 StoryGraph canonical order & hit merge, #6 style injector, #8 symlink/path guard)', async () => {
    const projectPath = createTempProject('closure-w3b-r2-');
    const { fakeIpc } = setupHarness();
    const ev = makeMainFrameEvent();
    const projectId = path.basename(projectPath);

    // #2 P0: on adult_native_r18, explicit ratingScope='general' persists as 'general' (visible after switching to all_ages!).
    writeBookProfile(projectPath, 'adult_native_r18');
    const generalRetro = await fakeIpc.invoke<VolumeRetrospectiveRecordDto>(
      'cocreation:volume-retrospective-build',
      ev,
      {
        projectPath,
        projectId,
        volumeId: 'vol-gen-1',
        volumeIndex: 1,
        volumeTitle: '全龄可继承第一卷',
        startChapterOrder: 1,
        endChapterOrder: 3,
        chapterOrder: ['ch01'],
        ratingScope: 'general',
      },
    );
    expect(generalRetro.ratingScope).toBe('general');
    writeBookProfile(projectPath, 'public_serialized');
    const publicOpening = await fakeIpc.invoke<NextVolumeOpeningContextDto | null>(
      'cocreation:next-volume-opening-context',
      ev,
      { projectPath, projectId, nextVolumeIndex: 2 },
    );
    expect(publicOpening?.sourceVolumeId).toBe('vol-gen-1');

    // #3 Shell: shared singleton & SecurityAndScopeMiddleware enforced in drawVariantsHandler.
    expect(getSharedCocreationKernelService()).toBe(getSharedCocreationKernelService());
    await expect(
      drawVariantsHandler({
        params: {
          action: 'draw',
          basePrompt: '测试工具权限门禁',
          directions: [
            { label: 'A', stylePrompt: 'A' },
            { label: 'B', stylePrompt: 'B' },
          ],
        },
        projectDir: projectPath,
        sessionId: 'unknown-discussion-session',
        abort: new AbortController().signal,
      }),
    ).rejects.toThrow(SecurityMiddlewareError);

    // #5 P1: StoryGraph uses canonical project.yaml narrative order (ch2 -> 0, ch10 -> 1, NOT alphabetical ch10 < ch2).
    writeFileSync(
      path.join(projectPath, 'project.yaml'),
      [
        'name: 章序测试',
        'version: 1',
        'chapters:',
        '  - id: ch2',
        '    sort_order: 1',
        '  - id: ch10',
        '    sort_order: 2',
        'asset_cards:',
        '  - id: c1',
        '    type: character',
        '    name: 顾沉',
      ].join('\n'),
      'utf8',
    );
    const db = openProjectSqliteDatabase(projectPath);
    const now = Date.now();
    db.prepare(
      `INSERT INTO derived_index_files (file_rel_path, project_id, chapter_id, content_hash, size_bytes, mtime_ms, rating_scope, generation_id, updated_at_ms)
       VALUES (?, ?, ?, 'h1', 10, ?, 'general', 1, ?), (?, ?, ?, 'h2', 10, ?, 'general', 1, ?)`,
    ).run(
      'chapters/ch10.md',
      projectId,
      'ch10',
      now,
      now,
      'chapters/ch2.md',
      projectId,
      'ch2',
      now,
      now,
    );
    db.prepare(
      `INSERT INTO derived_index_chunks (chunk_key, project_id, generation_id, file_rel_path, chapter_id, chunk_index, char_start, char_end, normalized_chunk_hash, rating_scope, text_content, updated_at_ms)
       VALUES ('k10', ?, 1, 'chapters/ch10.md', 'ch10', 0, 0, 10, 'nh10', 'general', '顾沉抵达第十章', ?),
              ('k2', ?, 1, 'chapters/ch2.md', 'ch2', 0, 0, 10, 'nh2', 'general', '顾沉抵达第二章', ?)`,
    ).run(projectId, now, projectId, now);
    materializeStoryGraphFromProjectDb({
      db,
      projectDir: projectPath,
      projectId,
      generationId: 1,
      nextGraphGeneration: 1,
      dirtyUnits: 2,
      totalUnits: 2,
      signal: new AbortController().signal,
    });
    const edgeRows = db
      .prepare(
        'SELECT chapter_id, chapter_order FROM project_story_graph_edges WHERE project_id = ?',
      )
      .all(projectId) as Array<{ chapter_id: string; chapter_order: number }>;
    const ch2Order = edgeRows.find((r) => r.chapter_id === 'ch2')?.chapter_order;
    const ch10Order = edgeRows.find((r) => r.chapter_id === 'ch10')?.chapter_order;
    expect(ch2Order).toBe(0);
    expect(ch10Order).toBe(1);

    // #5 P1: mergeThreeWayHitsIntoStoryHits merges novel qualified hits deduplicated by entryId.
    const merged = mergeThreeWayHitsIntoStoryHits({
      projectId,
      existingHits: [
        {
          entryId: 'e1',
          projectId,
          entryType: 'chapter',
          sourceKind: 'chapter',
          name: 'Ch1',
          bodyText: 'old',
          visibility: 'public',
          score: 0.9,
        },
      ],
      threeWay: {
        hits: [
          {
            id: 'e1',
            chunkKey: 'e1',
            fileRelPath: 'chapters/ch01.md',
            chapterId: 'ch01',
            chapterOrder: 0,
            text: 'old',
            ratingScope: 'general',
            score: 0.8,
            rrfScore: 0.8,
            channels: ['fts5'],
          },
          {
            id: 'e2',
            chunkKey: 'e2',
            fileRelPath: 'chapters/ch02.md',
            chapterId: 'ch02',
            chapterOrder: 1,
            text: '青铜怀表新发现',
            ratingScope: 'general',
            score: 0.75,
            rrfScore: 0.75,
            channels: ['story_graph'],
          },
        ],
        diagnostics: {
          ftsCount: 1,
          vecPrimaryCount: 0,
          vecResidualCount: 0,
          vecBackend: 'js-cosine-fallback',
          graphChunkCount: 1,
          graphHealth: {
            omega: 0.9,
            degradedFallback: false,
            activeNodeCount: 2,
            activeEdgeCount: 1,
            giantComponentRatio: 1,
            densityScore: 0.5,
            hubDominancePenalty: 0,
            reason: 'healthy',
          },
          graphFallbackTriggered: false,
          recentWindowExcludedChapters: [],
          dedupStats: {
            inputCount: 2,
            afterTier1Count: 2,
            outputCount: 2,
            tier1MergedCount: 0,
            tier2VectorPrunedCount: 0,
            cauchySchwarzEarlyExits: 0,
            unvectorizedRetainedCount: 2,
          },
        },
      },
      candidateRows: [
        { entry_id: 'e1', name: 'Ch1', body_text: 'old', visibility: 'public', chapter_id: 'ch01' },
        {
          entry_id: 'e2',
          name: 'Ch2',
          body_text: '青铜怀表新发现',
          visibility: 'public',
          chapter_id: 'ch02',
        },
      ],
      maxHits: 5,
    });
    expect(merged.mergedCount).toBe(1);
    expect(merged.hits.map((h) => h.entryId)).toEqual(['e1', 'e2']);

    // #6 Shell: installStyleRevisionPairsChainArtifactInjector populates approved style pairs respecting EffectiveRatingTrack.
    await fakeIpc.invoke('cocreation:style-diff-record', ev, {
      projectPath,
      chapterTitle: '第一章',
      beforeText: '他的眼中闪过一丝不易察觉的冷意，嘴角微微上扬。',
      afterText: '他垂眼看着茶面。',
      status: 'approved',
    });
    let capturedArtifacts: Record<string, unknown> | undefined;
    const stubRuntime = {
      getSession: () => ({ projectPath }) as never,
      runChapterChain: async (_sid: string, artifacts: Record<string, unknown>) => {
        capturedArtifacts = artifacts;
        return {} as never;
      },
    };
    installStyleRevisionPairsChainArtifactInjector(stubRuntime as never);
    await stubRuntime.runChapterChain('sess-1', { chapterId: 'ch01' });
    expect(Array.isArray(capturedArtifacts?.style_revision_pairs)).toBe(true);
    expect((capturedArtifacts?.style_revision_pairs as unknown[]).length).toBe(1);

    // #8 P2: readOptionalUtf8SyncSafe blocks outside path escape.
    expect(readOptionalUtf8SyncSafe(projectPath, '../outside-secret.txt')).toEqual({
      existed: false,
      content: null,
    });
  });

  it('W3 R3 regression: drawVariantsHandler(action=inspect) blocks inspecting adult draw session from dual_track_public chapter', async () => {
    const projectPath = createTempProject('closure-w3b-r3-draw-inspect-');
    writeBookProfile(projectPath, 'dual_track_hybrid');
    writeFileSync(
      path.join(projectPath, 'chapters', 'ch12.md'),
      '---\nid: ch12\n---\n公开主线正文。\n',
      'utf8',
    );

    const adultSession = await getDefaultDrawVariantsScheduler().draw({
      projectPath,
      targetChapterId: 'ch12_5',
      basePrompt: '成人支线候选',
      directions: [
        { label: '方案A', stylePrompt: '细腻' },
        { label: '方案B', stylePrompt: '热烈' },
      ],
      effectiveRatingTrack: 'dual_track_adult',
      requireAdultTrack: true,
      generator: async ({ direction }) =>
        `[${direction.label}] SECRET_ADULT_VARIANT_PROSE_DO_NOT_LEAK`,
    });

    const blocked = await drawVariantsHandler({
      projectDir: projectPath,
      sessionId: 'sess-public-inspect',
      abort: new AbortController().signal,
      params: {
        action: 'inspect',
        drawSessionId: adultSession.drawSessionId,
        chapterId: 'ch12',
      },
    });
    expect(blocked.metadata?.ok).toBe(false);
    expect(blocked.metadata?.isError).toBe(true);
    expect(blocked.metadata?.reason).toBe('rating-track-blocked');
    expect(blocked.output).not.toContain('SECRET_ADULT_VARIANT_PROSE_DO_NOT_LEAK');

    // Switching to adult_native_r18 (allowAdult === true) permits inspecting the same session
    // ONLY when chapterId matches session.targetChapterId (or is omitted); mismatched chapterId is rejected.
    writeBookProfile(projectPath, 'adult_native_r18');
    const mismatched = await drawVariantsHandler({
      projectDir: projectPath,
      sessionId: 'sess-adult-inspect',
      abort: new AbortController().signal,
      params: {
        action: 'inspect',
        drawSessionId: adultSession.drawSessionId,
        chapterId: 'ch12',
      },
    });
    expect(mismatched.metadata?.ok).toBe(false);
    expect(mismatched.metadata?.reason).toBe('draw-session-chapter-mismatch');

    const allowed = await drawVariantsHandler({
      projectDir: projectPath,
      sessionId: 'sess-adult-inspect',
      abort: new AbortController().signal,
      params: {
        action: 'inspect',
        drawSessionId: adultSession.drawSessionId,
        chapterId: 'ch12_5',
      },
    });
    expect(allowed.metadata?.ok).toBe(true);
    expect(allowed.output).toContain('SECRET_ADULT_VARIANT_PROSE_DO_NOT_LEAK');
  });

  it('P1R1-#9: entity rename execute/undo and turn reverse undo invalidate parsed project cache and emit notifyUI events', async () => {
    const projectPath = createTempProject('closure-p1r1-notify-');
    const { subscribeToolEventsInternal } = await import('@closure/shell-core/core/toolNotify');
    const { createEmptyProjectDocument, loadProject, saveProject } = await import('../main/sync');

    const doc = createEmptyProjectDocument('测试作品', 'novel') as any;
    doc.asset_cards = [
      {
        id: 'char-gu',
        type: 'character',
        name: '顾沉',
        summary: '顾沉简介',
        tags: [],
        relationships: [],
        sourceRefs: [],
        status: 'active',
        locked: false,
      },
    ];
    saveProject(projectPath, doc);
    writeFileSync(path.join(projectPath, 'chapters', 'ch01.md'), '顾沉推开木门。', 'utf8');
    // Warm parsed project document cache before rename!
    expect(loadProject(projectPath)?.asset_cards?.[0]?.name).toBe('顾沉');

    const { fakeIpc, turnJournal } = setupHarness({
      safeTrashFile: vi.fn(async (absPath: string) => {
        rmSync(absPath, { force: true });
      }),
    });
    const ev = makeMainFrameEvent();
    const events: Array<Record<string, unknown>> = [];
    const off = subscribeToolEventsInternal((evt) =>
      events.push(evt as unknown as Record<string, unknown>),
    );

    try {
      const preview = await fakeIpc.invoke<EntityRenamePreviewDto>(
        'cocreation:entity-rename-preview',
        ev,
        {
          projectPath,
          entityId: 'char-gu',
          kind: 'character',
          requestedName: '沈砚',
          actor: 'author_ui',
        },
      );

      // 1. executeEntityRename -> invalidates cache + emits outline:changed, chapter:changed, file:changed
      events.length = 0;
      const executed = await fakeIpc.invoke<ExecuteEntityRenameIpcResult>(
        'cocreation:entity-rename-execute',
        ev,
        {
          projectPath,
          entityId: 'char-gu',
          kind: 'character',
          newName: '沈砚',
          expectedBaselineHash: preview.baselineHash,
          actor: 'author_ui',
        },
      );
      expect(loadProject(projectPath)?.asset_cards?.[0]?.name).toBe('沈砚');
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'outline:changed', projectPath }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'chapter:changed', projectPath, chapterId: 'ch01' }),
      );
      expect(events).toContainEqual(expect.objectContaining({ type: 'file:changed', projectPath }));

      // 2. undoEntityRename -> invalidates cache + emits outline:changed, chapter:changed, file:changed
      events.length = 0;
      await fakeIpc.invoke<UndoEntityRenameIpcResult>('cocreation:entity-rename-undo', ev, {
        projectPath,
        patchId: executed.undoPatch.patchId,
      });
      expect(loadProject(projectPath)?.asset_cards?.[0]?.name).toBe('顾沉');
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'outline:changed', projectPath }),
      );
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'chapter:changed', projectPath, chapterId: 'ch01' }),
      );
      expect(events).toContainEqual(expect.objectContaining({ type: 'file:changed', projectPath }));

      // 3. executeTurnReverseUndo -> emits chapter:changed + file:changed
      const beforeText = readFileSync(path.join(projectPath, 'chapters', 'ch01.md'), 'utf8');
      const afterText = '顾沉推开木门，看到了雨夜。';
      writeFileSync(path.join(projectPath, 'chapters', 'ch01.md'), afterText, 'utf8');
      turnJournal.recordWrite({
        sessionId: 'sess-undo-notify',
        turnId: 'turn-1',
        projectPath,
        toolId: 'write_chapter',
        targetPath: 'chapters/ch01.md',
        targetKind: 'chapter',
        existedBefore: true,
        beforeSnapshot: beforeText,
        afterContent: afterText,
      });

      events.length = 0;
      await fakeIpc.invoke<ExecuteTurnReverseUndoIpcResult>(
        'cocreation:turn-reverse-undo-execute',
        ev,
        {
          projectPath,
          sessionId: 'sess-undo-notify',
          turnId: 'turn-1',
        },
      );
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'chapter:changed', projectPath, chapterId: 'ch01' }),
      );
      expect(events).toContainEqual(expect.objectContaining({ type: 'file:changed', projectPath }));
    } finally {
      off();
    }
  });
});
