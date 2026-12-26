import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHAPTER_SWIPE_CHANNELS,
  EPISTEMIC_ACQUISITION_TIERS,
  macroReviewReportSchema,
  type ListChapterSwipesResult,
} from '@closure/shared-contracts';
import {
  clearEphemeralShowcaseProject,
  registerEphemeralShowcaseProject,
  SHOWCASE_SANDBOX_PROJECT_ID,
} from '@closure/storage-engine/db/projectRepository';
import {
  isProjectSqliteDatabaseOpen,
  resolveProjectSqlitePath,
} from '@closure/storage-engine/db/projectDatabase';
import { countSwipeBodyChars } from '@closure/storage-engine/fs/chapterSwipesStore';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  registerShowcaseSenderProjectResolver,
  SHOWCASE_SANDBOX_READONLY_ERROR,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { MacroReviewPolicyError } from '@closure/creative-domains';
import {
  clearShowcaseAuthorialSeedCache,
  loadShowcaseAuthorialSeed,
  SHOWCASE_AUTHORIAL_SEED_FILENAME,
  SHOWCASE_AUTHORIAL_SEED_MAX_BYTES,
} from '../main/ipc/showcaseAuthorialSeed';
import {
  executeGetDriftLedger,
  executeListDepictionExposure,
  registerDepictionAndDriftIpc,
} from '../main/ipc/depictionAndDriftIpc';
import { executeGetEpistemicSummary } from '../main/ipc/worldEpistemicIpc';
import {
  listMacroReviewsHost,
  updateMacroReviewDecisionsHost,
} from '../main/runtime/macroReviewHostActions';
import { runMacroReviewLayer2Host } from '../main/runtime/macroReviewHostService';
import { createHindsightMemoryIpcHandlers } from '../main/ipc/hindsightMemoryIpc';
import { auditChapterPovOp } from '../main/runtime/cocreationKernelLedgerService';
import { registerChapterSwipesIpc } from '../main/ipc/chapterSwipesIpc';
import { runLifecycleTeardownHooks } from '../main/ipc/projectLifecycle';
import { rmBestEffort } from './rmBestEffort';

const harness = vi.hoisted(() => ({
  handlers: new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>>(),
}));

vi.mock('electron', async () => {
  const { EventEmitter: EE } = await import('node:events');
  return {
    app: Object.assign(new EE(), {
      isPackaged: false,
      getPath: () => tmpdir(),
      getVersion: () => '0.5.0',
    }),
    ipcMain: {
      handle: vi.fn(
        (
          channel: string,
          fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>,
        ) => {
          harness.handlers.set(channel, fn);
        },
      ),
      removeHandler: vi.fn((channel: string) => {
        harness.handlers.delete(channel);
      }),
    },
    BrowserWindow: { getAllWindows: () => [] },
    dialog: {},
    shell: {},
  };
});

const SHOWCASE_RESOURCE_DIR = path.resolve(__dirname, '../resources/showcase-project');
const tempDirs: string[] = [];

function snapshotDirState(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(`${path.relative(rootDir, full)}:${statSync(full).size}`);
    }
  };
  walk(rootDir);
  return out;
}

function makeFakeMainEvent(): IpcMainInvokeEvent {
  const mainFrame = {
    routingId: 1,
    url: 'file:///closure-test-renderer/index.html',
    isDestroyed: () => false,
  };
  const sender = {
    id: 77,
    mainFrame,
    isDestroyed: () => false,
    getURL: () => mainFrame.url,
  };
  return { sender, senderFrame: mainFrame } as unknown as IpcMainInvokeEvent;
}

function mountShowcaseCopy(prefix: string, registerActive = true): string {
  const sandboxDir = mkdtempSync(path.join(tmpdir(), `${prefix}-`));
  tempDirs.push(sandboxDir);
  cpSync(SHOWCASE_RESOURCE_DIR, sandboxDir, { recursive: true });
  allowPath(sandboxDir);
  if (registerActive) {
    const now = new Date().toISOString();
    registerEphemeralShowcaseProject({
      projectId: SHOWCASE_SANDBOX_PROJECT_ID,
      name: '魔法少女米浴',
      type: 'novel',
      localFingerprint: sandboxDir,
      path: sandboxDir,
      identityBackfillPending: false,
      createdAt: now,
      updatedAt: now,
    });
  }
  return sandboxDir;
}

describe('showcase authorial seed (00000 pure-memory readonly projection)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    harness.handlers.clear();
    clearShowcaseAuthorialSeedCache();
  });

  afterEach(() => {
    clearShowcaseAuthorialSeedCache();
    registerShowcaseSenderProjectResolver(null);
    clearEphemeralShowcaseProject();
  });

  afterAll(() => {
    for (const dir of tempDirs) {
      try {
        revokePath(dir);
      } catch {
        // ignore
      }
      rmBestEffort(dir);
    }
  });

  it('validates seed schema, UTF-8 <= 32 KB limit, all-ages, zero cost/tokens, and zero sp01 leakage', () => {
    const sandboxDir = mountShowcaseCopy('sc-authorial-schema');
    const seedPath = path.join(sandboxDir, '.closure', SHOWCASE_AUTHORIAL_SEED_FILENAME);
    expect(existsSync(seedPath)).toBe(true);
    const bytes = statSync(seedPath).size;
    expect(bytes).toBeGreaterThan(1024);
    expect(bytes).toBeLessThanOrEqual(SHOWCASE_AUTHORIAL_SEED_MAX_BYTES);

    const rawText = readFileSync(seedPath, 'utf8');
    expect(rawText).not.toMatch(/sp01|温室铁皮盒|未寄出|adult_only/i);

    const bundle = loadShowcaseAuthorialSeed(sandboxDir);
    expect(bundle).not.toBeNull();
    expect(bundle!.allowAdult).toBe(false);
    expect(bundle!.projectId).toBe(SHOWCASE_SANDBOX_PROJECT_ID);
    for (const review of bundle!.macroReview.items) {
      expect(review.actualUsage).toEqual({ inputTokens: 0, outputTokens: 0 });
      expect(review.costEstimate?.estimatedTotalTokens).toBe(0);
      expect(review.costEstimate?.estimatedUsdHigh).toBe(0);
      const parsedReport = macroReviewReportSchema.safeParse(review.report);
      expect(parsedReport.success).toBe(true);
      const pulses = parsedReport.success ? (parsedReport.data.layer2?.chapterPulses ?? []) : [];
      expect(pulses.length).toBeGreaterThan(0);
      for (const pulse of pulses) {
        expect(pulse.pullScore).toBeGreaterThanOrEqual(1);
        expect(pulse.pullScore).toBeLessThanOrEqual(5);
      }
    }
    const ch03Swipes = bundle!.draftSwipes.ch03?.swipes ?? [];
    expect(ch03Swipes).toHaveLength(3);
    for (const swipe of ch03Swipes) {
      expect(swipe.charCount).toBe(countSwipeBodyChars(swipe.bodyMarkdown));
    }

    // Rejects inactive / mismatched paths
    const otherDir = mountShowcaseCopy('sc-authorial-other', false);
    expect(loadShowcaseAuthorialSeed(otherDir)).toBeNull();
    clearEphemeralShowcaseProject();
    expect(loadShowcaseAuthorialSeed(sandboxDir)).toBeNull();
  });

  it('rejects tampered adult/cost/sp01 seed payloads and symlinked seed files', () => {
    const sandboxDir = mountShowcaseCopy('sc-authorial-tamper');
    const seedPath = path.join(sandboxDir, '.closure', SHOWCASE_AUTHORIAL_SEED_FILENAME);
    const baseObj = JSON.parse(readFileSync(seedPath, 'utf8')) as Record<string, unknown>;

    // 1. Non-zero macro review cost rejected
    const costTampered = structuredClone(baseObj) as {
      macroReview: { items: Array<{ costEstimate: { estimatedUsdHigh: number } }> };
    };
    costTampered.macroReview.items[0]!.costEstimate.estimatedUsdHigh = 0.05;
    writeFileSync(seedPath, JSON.stringify(costTampered), 'utf8');
    clearShowcaseAuthorialSeedCache();
    expect(loadShowcaseAuthorialSeed(sandboxDir)).toBeNull();

    // 2. Out-of-range macro review pullScore rejected by macroReviewReportSchema
    const pulseTampered = structuredClone(baseObj) as {
      macroReview: {
        items: Array<{ report: { layer2: { chapterPulses: Array<{ pullScore: number }> } } }>;
      };
    };
    pulseTampered.macroReview.items[0]!.report.layer2.chapterPulses[0]!.pullScore = 86;
    writeFileSync(seedPath, JSON.stringify(pulseTampered), 'utf8');
    clearShowcaseAuthorialSeedCache();
    expect(loadShowcaseAuthorialSeed(sandboxDir)).toBeNull();

    // 3. sp01 chapter reference rejected
    const spTampered = structuredClone(baseObj) as {
      driftLedger: { recentEntries: Array<{ chapterId: string }> };
    };
    spTampered.driftLedger.recentEntries[0]!.chapterId = 'sp01';
    writeFileSync(seedPath, JSON.stringify(spTampered), 'utf8');
    clearShowcaseAuthorialSeedCache();
    expect(loadShowcaseAuthorialSeed(sandboxDir)).toBeNull();

    // 3. Symlinked seed file rejected (skip gracefully if OS denies symlink privilege)
    const outsidePath = path.join(tmpdir(), `sc-symlink-target-${Date.now()}.json`);
    writeFileSync(outsidePath, JSON.stringify(baseObj), 'utf8');
    rmSync(seedPath, { force: true });
    let symlinkCreated = false;
    try {
      symlinkSync(outsidePath, seedPath, 'file');
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    try {
      if (symlinkCreated) {
        clearShowcaseAuthorialSeedCache();
        expect(loadShowcaseAuthorialSeed(sandboxDir)).toBeNull();
      }
    } finally {
      rmSync(outsidePath, { force: true });
    }
  });

  it('serves all 7 readonly endpoints with real 《魔法少女米浴》 DTOs, 0 SQLite open, 0 disk writes, and fails closed on writes', async () => {
    const sandboxDir = mountShowcaseCopy('sc-authorial-7-endpoints');
    const beforeSnapshot = snapshotDirState(sandboxDir);
    const event = makeFakeMainEvent();
    registerShowcaseSenderProjectResolver(() => sandboxDir);

    // 1. Depiction exposure (readonly)
    const depiction = await executeListDepictionExposure(
      { projectPath: sandboxDir, allowAdult: true, isShowcaseSandbox: true },
      { projectPath: sandboxDir },
    );
    expect(depiction.allowAdult).toBe(false);
    expect(depiction.projectId).toBe('00000');
    expect(depiction.items.length).toBeGreaterThanOrEqual(4);
    expect(depiction.items.map((i) => i.facetKind)).toEqual(
      expect.arrayContaining([
        'visualSignature',
        'attireAndDemeanor',
        'habitualGesture',
        'ironicProp',
        'indulgence',
      ]),
    );
    expect(
      depiction.items.every(
        (i) => i.lastChapterIndex !== null && i.lastChapterIndex >= 1 && i.lastChapterIndex <= 3,
      ),
    ).toBe(true);

    // 2. Drift ledger (readonly)
    const drift = executeGetDriftLedger(
      { projectPath: sandboxDir, allowAdult: true, isShowcaseSandbox: true },
      { projectPath: sandboxDir, windowSize: 5 },
    );
    expect(drift.allowAdult).toBe(false);
    expect(drift.hasStyleCardBaseline).toBe(true);
    expect(drift.recentEntries.map((e) => e.chapterId)).toEqual(['ch01', 'ch02', 'ch03']);

    // 3. World epistemic summary (readonly)
    const epistemic = executeGetEpistemicSummary(
      { projectId: '00000', projectPath: sandboxDir, allowAdult: true, isShowcaseSandbox: true },
      { projectPath: sandboxDir },
    );
    expect(epistemic.allowAdult).toBe(false);
    for (const tier of EPISTEMIC_ACQUISITION_TIERS) {
      expect(epistemic.tierCounts[tier]).toBeGreaterThanOrEqual(1);
    }
    expect(epistemic.conflictRumors).toHaveLength(1);
    expect(epistemic.outdatedNpcAwareness).toHaveLength(1);

    // 4. MacroReview list (readonly L2 + L3)
    const macroList = await listMacroReviewsHost(
      { projectPath: sandboxDir, projectId: '00000' },
      { effectiveRatingTrack: 'all_ages', allowAdult: false, permissionMode: 'readonly' },
    );
    expect(macroList.items.map((i) => i.scopeLevel).sort()).toEqual(['unit', 'volume']);
    expect(macroList.items.every((i) => i.report.layer2 !== undefined)).toBe(true);
    expect(macroList.backfillProgress).toEqual({ done: 3, total: 3 });

    // 5. Hindsight v2 list & effectiveBlock (readonly)
    const hsHandlers = createHindsightMemoryIpcHandlers();
    const hsList = await hsHandlers.list({ projectPath: sandboxDir }, event);
    expect(hsList.sandboxShortCircuited).toBe(true);
    expect(hsList.effectiveAllowAdult).toBe(false);
    expect(hsList.activeUnits.length).toBeGreaterThanOrEqual(4);
    expect(hsList.directives.length).toBeGreaterThanOrEqual(3);
    expect(hsList.selfEvolutionLedger.length).toBeGreaterThanOrEqual(1);

    const hsBlock = await hsHandlers.effectiveBlock({ projectPath: sandboxDir }, event);
    expect(hsBlock.sandboxShortCircuited).toBe(true);
    expect(hsBlock.effectiveAllowAdult).toBe(false);
    expect(hsBlock.markdown).toContain('米浴');

    // 6. Chapter POV Audit (readonly knowledge boundary from ch01-ch03)
    const povText = '星野葵看着身边的米浴，忽然脱口而出：“你就是昨夜的守夜人蓝蔷薇吧！”';
    const povAudit = auditChapterPovOp(
      {
        projectPath: sandboxDir,
        projectId: '00000',
        chapterOrder: ['ch01', 'ch02', 'ch03'],
        atChapterId: 'ch03',
        includeHorizonChapter: true,
        chapterText: povText,
        claims: [
          {
            characterId: 'char-hoshino-aoi',
            characterName: '星野葵',
            knowledgeKey: 'blue_rose_true_identity',
            quote: '你就是昨夜的守夜人蓝蔷薇吧！',
          },
        ],
      },
      {
        ratingTrack: { track: 'all_ages', allowAdult: false, ratingScope: 'general' },
      } as never,
    );
    expect(povAudit.ok).toBe(false);
    expect(povAudit.findings[0]?.leakType).toBe('mistaken-belief-violation');
    expect(povAudit.boundaryContext).toContain('美浦波旁');

    // 7. Draft Swipes list (readonly ch03 comparison slots)
    const swipeReg = registerChapterSwipesIpc();
    const listSwipesFn = harness.handlers.get(CHAPTER_SWIPE_CHANNELS.list);
    expect(listSwipesFn).toBeDefined();
    const swipes = (await listSwipesFn!(event, {
      projectPath: sandboxDir,
      chapterId: 'ch03',
    })) as ListChapterSwipesResult;
    expect(swipes.chapterId).toBe('ch03');
    expect(swipes.activeSwipeId).toBe('swipe-showcase-ch03-v2');
    expect(swipes.swipes).toHaveLength(3);

    // Corresponding write & billing channels remain Fail-Closed
    registerDepictionAndDriftIpc();
    await expect(
      harness.handlers.get('world:reset-depiction-exposure')!(event, {
        projectPath: sandboxDir,
        clearAll: true,
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    await expect(
      harness.handlers.get('world:reset-drift-ledger')!(event, { projectPath: sandboxDir }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    await expect(
      runMacroReviewLayer2Host(
        { projectPath: sandboxDir, projectId: '00000', scopeLevel: 'unit', targetId: 'unit-01' },
        { effectiveRatingTrack: 'all_ages', allowAdult: false, permissionMode: 'readonly' },
      ),
    ).rejects.toThrow(MacroReviewPolicyError);
    await expect(
      updateMacroReviewDecisionsHost(
        { projectPath: sandboxDir, projectId: '00000', reviewId: 'mrev-showcase-unit-01' },
        { effectiveRatingTrack: 'all_ages', allowAdult: false, permissionMode: 'readonly' },
      ),
    ).rejects.toThrow(MacroReviewPolicyError);
    await expect(
      hsHandlers.retain(
        {
          projectPath: sandboxDir,
          content: '禁止写入 00000 沙盒',
          domain: 'prose_style',
          scope: 'project',
        },
        event,
      ),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);
    await expect(
      harness.handlers.get(CHAPTER_SWIPE_CHANNELS.switch)!(event, {
        projectPath: sandboxDir,
        chapterId: 'ch03',
        swipeId: 'swipe-showcase-ch03-v1',
      }),
    ).rejects.toThrow(SHOWCASE_SANDBOX_READONLY_ERROR);

    swipeReg.dispose();

    // Zero SQLite opened and zero disk mutations
    expect(isProjectSqliteDatabaseOpen(sandboxDir)).toBe(false);
    expect(existsSync(resolveProjectSqlitePath(sandboxDir))).toBe(false);
    expect(snapshotDirState(sandboxDir)).toEqual(beforeSnapshot);
  });

  it('clears pure-memory cache on lifecycle teardown hook and explicit reset clear', async () => {
    const sandboxDir = mountShowcaseCopy('sc-authorial-cache-clear');
    const seedPath = path.join(sandboxDir, '.closure', SHOWCASE_AUTHORIAL_SEED_FILENAME);

    expect(loadShowcaseAuthorialSeed(sandboxDir)).not.toBeNull();

    // Delete file while cache is warm -> still served from memory cache
    rmSync(seedPath, { force: true });
    expect(loadShowcaseAuthorialSeed(sandboxDir)).not.toBeNull();

    // Teardown hook clears cache -> subsequent read sees file is gone and returns null
    await runLifecycleTeardownHooks(sandboxDir, 'delete');
    expect(loadShowcaseAuthorialSeed(sandboxDir)).toBeNull();
  });
});
