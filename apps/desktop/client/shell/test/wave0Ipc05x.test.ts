import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { IpcMainInvokeEvent } from 'electron';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { GenerationCallRecord } from '@closure/model-protocols';
import {
  parseChapterAuthorProvenance,
  writingRulesConfigSchema,
  type EffectiveRatingTrackDecision,
  type ModelConfig,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { rmBestEffort } from './rmBestEffort';

const TEST_HOME = vi.hoisted(
  () => process.cwd() + (process.platform === 'win32' ? '\\' : '/') + 'test-tmp-wave0-ipc-05x',
);

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const withHome = { ...actual, homedir: () => TEST_HOME };
  return { ...withHome, default: withHome };
});
vi.mock('electron', () => ({
  app: { getPath: () => TEST_HOME, isPackaged: false },
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../main/graphRag/generationRepository', () => ({ initSdkNwmGenerationSchema: () => {} }));
vi.mock('../main/db/vectorIntegration', () => ({ initVectorProjection: () => {} }));
vi.mock('../main/ipc/toolHandlers/materialIngest', () => ({
  materialIdFor: () => 'mat-test',
}));

import { closeDb, getDb } from '../main/db/index';
import { ensureLlmUsageLedgerExtendedColumns } from '../main/db/llmUsageLedgerMigration';
import {
  clearLedger,
  insertUsageLog,
  usageCacheStatusSummarySince,
} from '../main/db/llmUsageLedgerRepository';
import {
  ChapterHumanLockedError,
  commitChapterWriteUnlocked,
  computeChapterContentHash,
} from '../main/fs/chapterCommitKernel';
import {
  registerChapterProvenanceIpc,
  setChapterProvenanceLockUnlocked,
  writeChapterFileCasUnlocked,
} from '../main/ipc/chapterProvenanceIpc';
import { generateCulturalNamesForProject } from '../main/ipc/settingNamingIpc';
import { buildUsageDrilldown, resolveSafeProjectLabel } from '../main/ipc/usageDrilldownIpc';
import {
  listModelCapabilityProbes,
  runModelCapabilityProbeForSender,
  sanitizeProbeErrorMessage,
} from '../main/ipc/modelCapabilityProbeIpc';
import { runWritingRulesDryRunForProject } from '../main/ipc/writingRulesDryRunIpc';
import { allowWritableProjectRoot, initProjectsRoot } from '../main/core/pathGuard';
import { LocalOnlyModelBlockedError } from '../main/runtime/modelGateway/localOnlyPolicy';
import { ShowcaseSandboxReadonlyError } from '../main/core/showcaseExecutionPolicy';

const NOOP_POST_WRITE = {
  publishDerivedSourceFile: async () => {},
  scheduleSdkNwmRefresh: async () => {},
  notifyUiEvent: () => {},
  onChapterWritten: () => {},
};

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const PROJECTS_ROOT = path.join(TEST_HOME, 'projects');
const PROJECT_DIR = path.join(PROJECTS_ROOT, 'book-alpha');
const SHOWCASE_DIR = path.join(PROJECTS_ROOT, '00000');
const FAKE_EVENT = { sender: { id: 42 } } as unknown as IpcMainInvokeEvent;

beforeAll(() => {
  rmBestEffort(TEST_HOME);
  mkdirSync(path.join(PROJECT_DIR, 'chapters'), { recursive: true });
  mkdirSync(path.join(PROJECT_DIR, 'settings'), { recursive: true });
  mkdirSync(path.join(SHOWCASE_DIR, 'chapters'), { recursive: true });
  initProjectsRoot(PROJECTS_ROOT);
  allowWritableProjectRoot(PROJECT_DIR);
});

afterAll(() => {
  closeDb();
  rmBestEffort(TEST_HOME);
});

describe('Wave 0 Shell IPC modules (Phase 0C)', () => {
  describe('chapterProvenanceIpc (human_locked + CAS 3-way merge + 00000 sandbox)', () => {
    it('locks chapter to human_locked, blocks AI writes, and unlocks back to human_edited', async () => {
      const chPath = path.join(PROJECT_DIR, 'chapters', 'ch01.md');
      writeFileSync(chPath, '# 第一章\n初始正文。\n', 'utf8');

      const locked = await setChapterProvenanceLockUnlocked(
        { projectPath: PROJECT_DIR, chapterId: 'ch01', chapterPath: chPath, locked: true },
        NOOP_POST_WRITE,
      );
      expect(locked.ok).toBe(true);
      if (!locked.ok) throw new Error('expected lock ok');
      expect(locked.provenance).toBe('human_locked');
      expect(parseChapterAuthorProvenance(readFileSync(chPath, 'utf8'))).toBe('human_locked');

      await expect(
        commitChapterWriteUnlocked({
          projectPath: PROJECT_DIR,
          chapterId: 'ch01',
          absPath: chPath,
          incomingContent: 'AI 试图覆写正文',
          mode: 'agent_write',
          reason: 'test-ai-blocked',
          deps: NOOP_POST_WRITE,
        }),
      ).rejects.toThrow(ChapterHumanLockedError);

      const unlocked = await setChapterProvenanceLockUnlocked(
        { projectPath: PROJECT_DIR, chapterId: 'ch01', chapterPath: chPath, locked: false },
        NOOP_POST_WRITE,
      );
      expect(unlocked.ok).toBe(true);
      if (!unlocked.ok) throw new Error('expected unlock ok');
      expect(unlocked.provenance).toBe('human_edited');
      expect(parseChapterAuthorProvenance(readFileSync(chPath, 'utf8'))).toBe('human_edited');
    });

    it('detects CAS conflict and returns structured 3-way mergePreview (clean merge & overlap)', async () => {
      const chPath = path.join(PROJECT_DIR, 'chapters', 'ch02.md');
      const base = '第一段原文。\n\n第二段原文。\n';
      const diskChanged = '第一段磁盘改写。\n\n第二段原文。\n';
      const localClean = '第一段原文。\n\n第二段本地改写。\n';
      const localOverlap = '第一段本地冲突改写。\n\n第二段原文。\n';
      writeFileSync(chPath, diskChanged, 'utf8');

      const cleanConflict = await writeChapterFileCasUnlocked(
        {
          projectPath: PROJECT_DIR,
          fullPath: chPath,
          content: localClean,
          expectedContentHash: computeChapterContentHash(base),
          casBaseContent: base,
        },
        NOOP_POST_WRITE,
      );
      expect(cleanConflict.ok).toBe(false);
      if (cleanConflict.ok) throw new Error('expected cas conflict');
      expect(cleanConflict.kind).toBe('cas-conflict');
      expect(cleanConflict.currentDiskContent).toBe(diskChanged);
      expect(cleanConflict.mergePreview?.hasConflict).toBe(false);
      expect(cleanConflict.mergePreview?.conflictCount).toBe(0);
      expect(cleanConflict.mergePreview?.mergedText).toContain('第一段磁盘改写');
      expect(cleanConflict.mergePreview?.mergedText).toContain('第二段本地改写');

      const overlapConflict = await writeChapterFileCasUnlocked(
        {
          projectPath: PROJECT_DIR,
          fullPath: chPath,
          content: localOverlap,
          casBaseContent: base,
        },
        NOOP_POST_WRITE,
      );
      expect(overlapConflict.ok).toBe(false);
      if (overlapConflict.ok) throw new Error('expected overlap conflict');
      expect(overlapConflict.mergePreview?.hasConflict).toBe(true);
      expect(overlapConflict.mergePreview?.conflictCount).toBeGreaterThan(0);

      const forced = await writeChapterFileCasUnlocked(
        {
          projectPath: PROJECT_DIR,
          fullPath: chPath,
          content: localOverlap,
          casBaseContent: base,
          forceOverwrite: true,
        },
        NOOP_POST_WRITE,
      );
      expect(forced.ok).toBe(true);
      expect(readFileSync(chPath, 'utf8')).toBe(localOverlap);
    });

    it('blocks writes to 00000 showcase sandbox directory', async () => {
      const showcaseCh = path.join(SHOWCASE_DIR, 'chapters', 'ch01.md');
      writeFileSync(showcaseCh, '# 示范章\n正文\n', 'utf8');
      await expect(
        setChapterProvenanceLockUnlocked(
          { projectPath: SHOWCASE_DIR, chapterId: 'ch01', chapterPath: showcaseCh, locked: true },
          NOOP_POST_WRITE,
        ),
      ).rejects.toThrow();
    });

    it('resolves relative chapterPath and fullPath inside pathScope gate (#8)', async () => {
      const handlers = new Map<
        string,
        (e: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>
      >();
      registerChapterProvenanceIpc({
        registrarDefaults: {
          ipc: {
            handle: (ch, fn) => {
              handlers.set(ch, fn);
            },
            removeHandler: () => {},
          },
          assertSender: () => {},
          auth: 'frame-only',
          withLock: async (_dir, fn) => fn(),
        },
        deps: NOOP_POST_WRITE,
      });
      const mainFrame = { url: 'app://renderer' };
      const trustedEvent = {
        sender: { id: 42, isDestroyed: () => false, mainFrame },
        senderFrame: mainFrame,
      } as unknown as IpcMainInvokeEvent;
      const lockFn = handlers.get('chapter:set-provenance-lock')!;
      const casFn = handlers.get('project:write-file-cas')!;
      const resLock = (await lockFn(trustedEvent, {
        projectPath: PROJECT_DIR,
        chapterPath: 'chapters/ch01.md',
        locked: true,
      })) as { ok: boolean; provenance?: string };
      expect(resLock.ok).toBe(true);
      expect(resLock.provenance).toBe('human_locked');

      const resCas = (await casFn(trustedEvent, {
        projectPath: PROJECT_DIR,
        fullPath: 'chapters/ch02.md',
        content: '相对路径写入测试\n',
        forceOverwrite: true,
      })) as { ok: boolean; relativePath?: string };
      expect(resCas.ok).toBe(true);
      expect(resCas.relativePath).toBe('chapters/ch02.md');
    });
  });

  describe('settingNamingIpc (dual-track filtering + cardType mapping)', () => {
    it('strips adult_only cards on all-ages track and preserves them on R18 track', () => {
      const mockDoc = {
        asset_cards: [
          { id: 'c1', type: 'character', name: '沈青岚' },
          { id: 'c2', type: 'character', name: '暗夜秘客', ratingScope: 'adult_only' },
        ],
      };

      const allAges = generateCulturalNamesForProject(
        {
          projectPath: PROJECT_DIR,
          culture: 'cn_classical',
          cardType: 'character',
          count: 4,
          seed: 's1',
        },
        {},
        { loadProjectDoc: () => mockDoc, resolveAllowAdult: () => false },
      );
      expect(allAges.effectiveAllowAdult).toBe(false);
      expect(allAges.auditedAgainstExistingCount).toBe(1);
      expect(allAges.candidates).toHaveLength(4);

      const r18 = generateCulturalNamesForProject(
        {
          projectPath: PROJECT_DIR,
          culture: 'cn_classical',
          cardType: 'organization',
          count: 3,
          seed: 's2',
        },
        {},
        { loadProjectDoc: () => mockDoc, resolveAllowAdult: () => true },
      );
      expect(r18.effectiveAllowAdult).toBe(true);
      expect(r18.auditedAgainstExistingCount).toBe(2);
      expect(r18.kind).toBe('title_rank');
    });
  });

  describe('usageDrilldownIpc & usageCacheStatusSummarySince (tri-state NULL != 0)', () => {
    it('never leaks filesystem paths in projectLabel fallback', () => {
      const names = new Map([['proj-known', '长夜余火']]);
      expect(resolveSafeProjectLabel('proj-known', names)).toBe('长夜余火');
      const syntheticWinPath = ['D:', 'Workspace', 'books', 'my-book'].join('\\');
      expect(resolveSafeProjectLabel(syntheticWinPath, names)).toBe('my-book');
      expect(resolveSafeProjectLabel(null, names)).toBe('');
    });

    it.skipIf(!sqliteUsable)(
      'aggregates reported/unavailable/invalid with strict NULL != 0',
      () => {
        const db = getDb();
        ensureLlmUsageLedgerExtendedColumns(db);
        clearLedger();

        const baseRec = (over: Partial<GenerationCallRecord>): GenerationCallRecord => ({
          ts: Date.now(),
          protocol: 'anthropic-compatible',
          keyId: 'k1',
          modelId: 'claude-test',
          stream: true,
          success: true,
          latencyMs: 120,
          projectId: 'proj-u1',
          chapterId: 'ch-01',
          ...over,
        });

        // Only unavailable calls first -> cacheReadTokens MUST be null (never 0%)
        insertUsageLog(baseRec({ inputTokens: 1000, cacheStatus: 'unavailable' }));
        const onlyUnavail = usageCacheStatusSummarySince(null, 'proj-u1');
        expect(onlyUnavail.reportedCalls).toBe(0);
        expect(onlyUnavail.unavailableCalls).toBe(1);
        expect(onlyUnavail.invalidCalls).toBe(0);
        expect(onlyUnavail.cacheReadTokens).toBeNull();
        expect(onlyUnavail.cacheWriteTokens).toBeNull();
        expect(onlyUnavail.inputTokens).toBeNull();

        // Add reported + invalid calls
        insertUsageLog(
          baseRec({
            inputTokens: 2000,
            cacheReadTokens: 800,
            cacheWriteTokens: 400,
            cacheStatus: 'reported',
          }),
        );
        insertUsageLog(baseRec({ inputTokens: 500, cacheStatus: 'invalid' }));

        const drill = buildUsageDrilldown(
          { window: 'all', projectId: 'proj-u1' },
          { listProjectNames: () => new Map([['proj-u1', '测试作品']]) },
        );
        expect(drill.cacheSummary).toEqual({
          reportedCalls: 1,
          unavailableCalls: 1,
          invalidCalls: 1,
          cacheReadTokens: 800,
          cacheWriteTokens: 400,
          inputTokens: 2000,
        });
        expect(drill.projects[0]?.projectLabel).toBe('测试作品');
        expect(drill.chapters).toHaveLength(1);
        expect(drill.chapters[0]?.chapterId).toBe('ch-01');
      },
    );
  });

  describe('modelCapabilityProbeIpc (explicit trigger, 00000, localModelOnly, secret redaction)', () => {
    const sampleConfig: ModelConfig = {
      keys: [
        {
          id: 'k-cloud',
          name: 'Cloud Key',
          protocol: 'openai',
          apiKey: 'sk-super-secret-value-123456',
          baseUrl: 'https://api.example.com/v1',
          models: [{ id: 'gpt-test', name: 'GPT Test', capability: 'text', enabled: true }],
        },
      ],
      slots: {},
    } as unknown as ModelConfig;

    it('rejects explicitTrigger !== true and sanitizes API keys from errors', async () => {
      const storePath = path.join(TEST_HOME, 'config', 'model-capability-probes.json');
      const initial = listModelCapabilityProbes({ storePath });
      expect(initial.profiles).toEqual({});

      const denied = await runModelCapabilityProbeForSender(
        { explicitTrigger: false, keyId: 'k-cloud', modelId: 'gpt-test' },
        { event: FAKE_EVENT },
        { storePath, readModelConfig: () => sampleConfig },
      );
      expect(denied.ok).toBe(false);
      if (!denied.ok) expect(denied.code).toBe('explicit-trigger-required');

      const sanitized = sanitizeProbeErrorMessage(
        new Error('Upstream failed with sk-super-secret-value-123456 and Bearer abcdefgh123456'),
        sampleConfig,
      );
      expect(sanitized).not.toContain('sk-super-secret-value-123456');
      expect(sanitized).not.toContain('abcdefgh123456');
      expect(sanitized).toContain('[redacted]');
    });

    it('enforces 00000 sandbox and localModelOnly using authoritative sender bound scope', async () => {
      const storePath = path.join(TEST_HOME, 'config', 'model-capability-probes.json');
      const sandboxRes = await runModelCapabilityProbeForSender(
        { explicitTrigger: true, keyId: 'k-cloud', modelId: 'gpt-test' },
        { event: FAKE_EVENT },
        {
          storePath,
          readModelConfig: () => sampleConfig,
          resolveBoundProjectScope: () => ({
            watchedDir: SHOWCASE_DIR,
            projectId: '00000',
            isShowcase: true,
          }),
          runProbe: async () => {
            throw new ShowcaseSandboxReadonlyError('billing', '00000');
          },
        },
      );
      expect(sandboxRes.ok).toBe(false);
      if (!sandboxRes.ok) expect(sandboxRes.code).toBe('sandbox-denied');
      expect(existsSync(storePath)).toBe(false);

      const localOnlyRes = await runModelCapabilityProbeForSender(
        { explicitTrigger: true, keyId: 'k-cloud', modelId: 'gpt-test' },
        { event: FAKE_EVENT },
        {
          storePath,
          readModelConfig: () => sampleConfig,
          resolveBoundProjectScope: () => ({
            watchedDir: PROJECT_DIR,
            projectId: 'proj-local',
            isShowcase: false,
          }),
          runProbe: async () => {
            throw new LocalOnlyModelBlockedError(
              [
                {
                  path: 'model-capability-probe',
                  keyId: 'k-cloud',
                  modelId: 'gpt-test',
                  reason: 'endpoint-not-loopback',
                },
              ],
              { slot: 'model-capability-probe' },
            );
          },
        },
      );
      expect(localOnlyRes.ok).toBe(false);
      if (!localOnlyRes.ok) expect(localOnlyRes.code).toBe('local-only-denied');
    });
  });

  describe('writingRulesDryRunIpc (zero side effects, never consumes ephemeralRevisionNote, dual-track)', () => {
    it('evaluates rules without consuming ephemeralRevisionNote and redacts adult_only on all-ages track', () => {
      const rulesFile = path.join(PROJECT_DIR, 'settings', 'writing-rules.json');
      const rawRules: WritingRulesConfig = {
        bookDistributionProfile: 'public_serialized',
        autoRewrite: true,
        cameraDiscipline: {
          enabled: true,
          rhetoric: {
            projectCustomLexicon: ['禁词测试'],
          },
        },
        ephemeralRevisionNote: {
          text: '本章加强节奏感',
          createdAtIso: '2026-12-20T00:00:00.000Z',
          targetChapterId: 'ch05',
        },
        conditionalFeedbackRules: [
          {
            id: 'r-prose',
            title: '短句收尾',
            instruction: '动作戏结尾用短句',
            enabled: true,
            applyTo: ['write'],
            condition: { always: true },
            ratingScope: 'general',
            ruleLayer: 'prose',
            autoRewrite: true,
          },
          {
            id: 'r-adult',
            title: '成人轨敏感规则标题',
            instruction: '仅成人轨',
            enabled: true,
            applyTo: ['write'],
            condition: { always: true },
            ratingScope: 'adult_only',
            ruleLayer: 'prose',
          },
        ],
      } as unknown as WritingRulesConfig;
      const beforeJson = `${JSON.stringify(rawRules, null, 2)}\n`;
      writeFileSync(rulesFile, beforeJson, 'utf8');

      const result = runWritingRulesDryRunForProject({
        projectPath: PROJECT_DIR,
        sampleDraftText: '这里出现了一个禁词测试，需要被检出。',
        applyTo: 'write',
        chapterId: 'ch05',
      });

      expect(result.allowAdult).toBe(false);
      expect(result.matchedRules.map((r) => r.ruleId)).toEqual(['r-prose']);
      expect(result.matchedRules[0]?.autoRewriteEligible).toBe(true);
      const adultExcluded = result.excludedRules.find((r) => r.ruleId === 'r-adult');
      expect(adultExcluded?.exclusionReason).toBe('adult_track_blocked');
      expect(adultExcluded?.title).not.toContain('成人轨敏感规则标题');
      expect(result.forbiddenTermHits).toEqual([{ term: '禁词测试', count: 1 }]);
      expect(result.ephemeralNoteWouldApply).toBe(true);

      // Zero disk side-effect: ephemeralRevisionNote MUST remain untouched on disk!
      expect(readFileSync(rulesFile, 'utf8')).toBe(beforeJson);

      // Strict schema rejects renderer attempts to smuggle allowAdult
      expect(() =>
        runWritingRulesDryRunForProject({
          projectPath: PROJECT_DIR,
          allowAdult: true,
        } as unknown as Parameters<typeof runWritingRulesDryRunForProject>[0]),
      ).toThrow();
    });

    it('overrides effectiveRatingTrack with authoritative main-process downgrade track (#9)', () => {
      const downgradedTrack: EffectiveRatingTrackDecision = {
        track: 'dual_track_public',
        allowAdult: false,
        ratingScope: 'general',
        source: 'chapter_override',
        reason: 'chapter_public_platform_downgrade',
      };
      const adultRules = writingRulesConfigSchema.parse({
        bookDistributionProfile: 'adult_native_r18',
        conditionalFeedbackRules: [
          {
            id: 'r-adult-only',
            title: '秘密成人规则',
            instruction: '仅成人轨生效',
            enabled: true,
            applyTo: ['write'],
            condition: { always: true },
            ratingScope: 'adult_only',
            ruleLayer: 'prose',
          },
        ],
      });

      const res = runWritingRulesDryRunForProject(
        { projectPath: PROJECT_DIR, applyTo: 'write', chapterId: 'ch09' },
        {},
        {
          readWritingRules: () => adultRules,
          resolveEffectiveTrack: () => downgradedTrack,
        },
      );
      expect(res.allowAdult).toBe(false);
      expect(res.effectiveRatingTrack).toEqual(downgradedTrack);
      expect(res.matchedRules).toHaveLength(0);
      expect(res.excludedRules[0]?.exclusionReason).toBe('adult_track_blocked');
    });
  });
});
