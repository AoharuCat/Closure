import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IpcMainInvokeEvent } from 'electron';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { upsertMacroReview, upsertMacroReviewChunk } from '@closure/storage-engine';
import {
  closeProjectSqliteDatabase,
  openProjectSqliteDatabase,
  resolveProjectSqlitePath,
} from '@closure/storage-engine/db/projectDatabase';
import {
  registerMacroReviewIpc,
  type RegisterMacroReviewIpcOptions,
} from '../main/ipc/macroReviewIpc';
import {
  cancelAndDrainMacroReviewJobs,
  hasActiveMacroReviewJobs,
} from '../main/runtime/macroReviewHostService';
import {
  buildVolumeRetrospective,
  loadNextVolumeOpeningContext,
  loadNextVolumeRetrospectiveHandoffForProject,
} from '../main/foreshadow/volumeRetrospectiveEngine';
import { readMacroReviewTelemetryHost } from '../main/runtime/macroReviewHostService';

const tempDirs: string[] = [];

function createTestProject(
  opts: {
    name?: string;
    ratingMode?: 'public_serialized' | 'adult_native_r18';
    sandbox?: boolean;
  } = {},
) {
  const root = mkdtempSync(
    path.join(os.tmpdir(), opts.sandbox ? 'closure-00000-' : 'closure-macro-'),
  );
  const dir = opts.sandbox ? path.join(root, '00000') : root;
  mkdirSync(path.join(dir, 'chapters'), { recursive: true });
  writeFileSync(
    path.join(dir, 'chapters', 'ch01.md'),
    '第一章正文。林晚站在雨夜街口，攥着那枚生锈的怀表。',
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'chapters', 'ch02.md'),
    '第二章正文。沈烬沉默地熄灭了桌上的油灯，门外传来急促的脚步声。',
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'project.yaml'),
    [
      'meta:',
      `  id: "${opts.sandbox ? '00000' : path.basename(dir)}"`,
      `  name: "${opts.name ?? '测试作品'}"`,
      '  type: novel',
      '  version: 1',
      '  created_at: "2026-12-25T00:00:00.000Z"',
      '  updated_at: "2026-12-25T00:00:00.000Z"',
      'storyboard:',
      '  shots: []',
      'novel:',
      '  chapters:',
      '    - id: ch01',
      '      title: 第一章',
      '      sort_order: 1',
      '      sections:',
      '        - id: sec01',
      '          sort_order: 1',
      '          content_file: chapters/ch01.md',
      '    - id: ch02',
      '      title: 第二章',
      '      sort_order: 2',
      '      sections:',
      '        - id: sec02',
      '          sort_order: 1',
      '          content_file: chapters/ch02.md',
      ...(opts.ratingMode
        ? [
            'settings:',
            `  content_mode: ${opts.ratingMode}`,
            `  publication_mode: ${opts.ratingMode}`,
          ]
        : []),
    ].join('\n'),
    'utf8',
  );
  tempDirs.push(root);
  allowPath(dir);
  return dir;
}

function makeFakeRegistrar() {
  const handlers = new Map<
    string,
    (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>
  >();
  return {
    handlers,
    defaults: {
      ipc: {
        handle: (
          channel: string,
          listener: (e: IpcMainInvokeEvent, ...a: unknown[]) => Promise<unknown>,
        ) => {
          handlers.set(channel, listener);
        },
        removeHandler: (channel: string) => {
          handlers.delete(channel);
        },
      },
      assertSender: () => undefined,
    } as NonNullable<RegisterMacroReviewIpcOptions['registrarDefaults']>,
    invoke: async <T>(channel: string, arg: unknown): Promise<T> => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`missing handler ${channel}`);
      const mainFrame = { routingId: 1 };
      const event = {
        sender: { id: 1, isDestroyed: () => false, mainFrame },
        senderFrame: mainFrame,
      } as unknown as IpcMainInvokeEvent;
      return (await fn(event, arg)) as T;
    },
  };
}

afterEach(async () => {
  await cancelAndDrainMacroReviewJobs(undefined, 500);
  for (const dir of tempDirs.splice(0)) {
    const target = existsSync(path.join(dir, '00000')) ? path.join(dir, '00000') : dir;
    try {
      closeProjectSqliteDatabase(target);
    } catch {
      /* noop */
    }
    try {
      revokePath(target);
    } catch {
      /* noop */
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* noop */
    }
  }
});

describe('macroReviewIpc & macroReviewHostService', () => {
  it('allows free Layer 1 pulse in 00000 sandbox with zero disk writes and blocks billing/mutations', async () => {
    const dir = createTestProject({ sandbox: true });
    const fake = makeFakeRegistrar();
    const dispose = registerMacroReviewIpc({ registrarDefaults: fake.defaults });
    try {
      const pulse = await fake.invoke<{
        sandboxReadonly: boolean;
        persisted: boolean;
        report: { status: string };
      }>('world:macro-review-run-pulse', {
        projectPath: dir,
        projectId: '00000',
        scopeLevel: 'unit',
        targetId: 'u1',
      });
      expect(pulse.sandboxReadonly).toBe(true);
      expect(pulse.persisted).toBe(false);
      expect(pulse.report.status).toBe('layer1_ready');
      expect(existsSync(resolveProjectSqlitePath(dir))).toBe(false);

      await expect(
        fake.invoke('world:macro-review-run-layer2', {
          projectPath: dir,
          projectId: '00000',
          scopeLevel: 'unit',
          targetId: 'u1',
          explicitTrigger: true,
        }),
      ).rejects.toThrow(/sandbox|billing|readonly/i);

      await expect(
        fake.invoke('world:macro-review-update-decisions', {
          projectPath: dir,
          projectId: '00000',
          reviewId: 'mr_x',
          authorHighlights: ['nope'],
        }),
      ).rejects.toThrow(/sandbox|readonly/i);
    } finally {
      dispose();
    }
  });

  it('rejects forged permissionMode, mismatched session project, and readonly Layer 2 calls', async () => {
    const dirA = createTestProject();
    const dirB = createTestProject();
    const fake = makeFakeRegistrar();
    const dispose = registerMacroReviewIpc({
      registrarDefaults: fake.defaults,
      lookupAgentSession: (sid) =>
        sid === 'ro-a'
          ? { projectPath: dirA, permissionMode: 'readonly' }
          : sid === 'exec-b'
            ? { projectPath: dirB, permissionMode: 'execution' }
            : undefined,
    });
    try {
      await expect(
        fake.invoke('world:macro-review-update-decisions', {
          projectPath: dirA,
          reviewId: 'mr_1',
          permissionMode: 'execution',
        }),
      ).rejects.toThrow(/forged-permission-mode/);

      await expect(
        fake.invoke('world:macro-review-run-layer2', {
          projectPath: dirA,
          sessionId: 'exec-b',
          scopeLevel: 'unit',
          targetId: 'u1',
          explicitTrigger: true,
        }),
      ).rejects.toThrow(/session-project-mismatch/);

      const roPulse = await fake.invoke<{ persisted: boolean }>('world:macro-review-run-pulse', {
        projectPath: dirA,
        sessionId: 'ro-a',
        scopeLevel: 'unit',
        targetId: 'u1',
      });
      expect(roPulse.persisted).toBe(false);

      await expect(
        fake.invoke('world:macro-review-run-layer2', {
          projectPath: dirA,
          sessionId: 'ro-a',
          scopeLevel: 'unit',
          targetId: 'u1',
          explicitTrigger: true,
        }),
      ).rejects.toThrow(/readonly/);
    } finally {
      dispose();
    }
  });

  it('supports async Layer 2 execution, in-flight cancel, telemetry reading, and highlight promotion', async () => {
    const dir = createTestProject();
    const fake = makeFakeRegistrar();
    let started!: () => void;
    const startedPromise = new Promise<void>((r) => {
      started = r;
    });

    const dispose = registerMacroReviewIpc({
      registrarDefaults: fake.defaults,
      modelInvokerOverride: vi.fn(async (req) => {
        started();
        await new Promise<void>((_, reject) => {
          req.signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        });
        return { outputText: '{}' };
      }),
    });
    try {
      const pulse = await fake.invoke<{
        report: { reviewId: string; runId: string };
        costEstimate: { estimatedTotalTokens: number };
      }>('world:macro-review-run-pulse', {
        projectPath: dir,
        scopeLevel: 'unit',
        targetId: 'u_main',
      });
      expect(pulse.costEstimate.estimatedTotalTokens).toBeGreaterThan(0);

      const db = openProjectSqliteDatabase(dir);
      upsertMacroReviewChunk(db, {
        reviewId: pulse.report.reviewId,
        chunkIndex: 0,
        chunkKind: 'unit_full',
        chapterIds: ['ch01'],
        chunkSha256: 'abc',
        status: 'completed',
        resultJson: '{"ok":true}',
      });

      const l2Promise = fake.invoke<{ cancelled: boolean; status?: string }>(
        'world:macro-review-run-layer2',
        {
          projectPath: dir,
          scopeLevel: 'unit',
          targetId: 'u_main',
          explicitTrigger: true,
        },
      );
      await startedPromise;
      expect(hasActiveMacroReviewJobs()).toBe(true);

      const cancelRes = await fake.invoke<{ cancelled: boolean }>('world:macro-review-cancel', {
        projectPath: dir,
        reviewId: pulse.report.reviewId,
      });
      expect(cancelRes.cancelled).toBe(true);
      await l2Promise;
      expect(hasActiveMacroReviewJobs()).toBe(false);

      const longExcerpt =
        '林晚站在雨夜街口，攥着那枚生锈的怀表。街角的煤气灯一盏接一盏熄灭，远处钟楼敲响十二下，湿冷的雾气漫过青石板路，她没有回头，只是把表盖按进掌心，直到铜锈印进皮肤里，才终于低声笑了一下。风从河面吹上来，卷起大衣下摆，也吹散了巷尾最后一点焦糊的火药味。';
      const updated = await fake.invoke<{
        promotedExemplarCount: number;
        item: { authorHighlights: string[]; approvedMandates: string[] };
      }>('world:macro-review-update-decisions', {
        projectPath: dir,
        reviewId: pulse.report.reviewId,
        authorHighlights: ['雨夜表盖质感极佳'],
        approvedMandates: ['下一单元加强雾都追捕余波'],
        promoteHighlightsToExemplars: [
          {
            id: 'hl_1',
            chapterId: 'ch01',
            excerpt: longExcerpt,
            reason: '感官收尾很稳',
            ratingScope: 'general',
          },
        ],
      });
      expect(updated.promotedExemplarCount).toBe(1);
      expect(updated.item.authorHighlights).toEqual(['雨夜表盖质感极佳']);
      expect(updated.item.approvedMandates).toEqual(['下一单元加强雾都追捕余波']);

      const libPath = path.join(dir, 'settings', 'style-exemplars.json');
      expect(existsSync(libPath)).toBe(true);
      expect(readFileSync(libPath, 'utf8')).toContain('author_taste_highlight');

      const tele = await fake.invoke<{ entries: Array<{ runId: string }> }>(
        'world:macro-review-read-telemetry',
        {
          projectPath: dir,
          runId: pulse.report.runId,
        },
      );
      expect(tele.entries.length).toBeGreaterThanOrEqual(1);
      expect(tele.entries[0]!.runId).toBe(pulse.report.runId);
    } finally {
      dispose();
    }
  });

  it('blocks discussion Layer 2, guards concurrent Layer 2 re-entry, filters adult telemetry, and bridges new MacroReview handoff', async () => {
    const dir = createTestProject({ ratingMode: 'public_serialized' });
    const fake = makeFakeRegistrar();
    let releaseL2!: () => void;
    let startedL2!: () => void;
    const holdL2 = new Promise<void>((r) => {
      releaseL2 = r;
    });
    const startedPromise = new Promise<void>((r) => {
      startedL2 = r;
    });
    const dispose = registerMacroReviewIpc({
      registrarDefaults: fake.defaults,
      lookupAgentSession: (sid) =>
        sid === 'disc-a' ? { projectPath: dir, permissionMode: 'discussion' } : undefined,
      modelInvokerOverride: vi.fn(async (req) => {
        startedL2();
        await new Promise<void>((resolve) => {
          holdL2.then(resolve);
          req.signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        return { outputText: '{}' };
      }),
    });
    try {
      await expect(
        fake.invoke('world:macro-review-run-layer2', {
          projectPath: dir,
          sessionId: 'disc-a',
          scopeLevel: 'unit',
          targetId: 'u_disc',
          explicitTrigger: true,
        }),
      ).rejects.toThrow(/discussion/i);

      const first = fake.invoke('world:macro-review-run-layer2', {
        projectPath: dir,
        scopeLevel: 'unit',
        targetId: 'u_conc',
        explicitTrigger: true,
      });
      await startedPromise;
      await expect(
        fake.invoke('world:macro-review-run-layer2', {
          projectPath: dir,
          scopeLevel: 'unit',
          targetId: 'u_conc',
          explicitTrigger: true,
        }),
      ).rejects.toThrow(/already active/i);
      releaseL2();
      await first;

      // Telemetry filters out adult_only lines when !allowAdult
      const telePath = path.join(dir, '.closure', 'diagnostics', 'macro-upstream-telemetry.jsonl');
      writeFileSync(
        telePath,
        [
          JSON.stringify({
            runId: 'r1',
            reviewId: 'm1',
            projectId: 'p1',
            scopeLevel: 'unit',
            targetId: 't1',
            ratingScope: 'general',
            timestampIso: '2026-12-26T00:00:00Z',
            refusalDegraded: false,
            entries: [],
          }),
          JSON.stringify({
            runId: 'r2',
            reviewId: 'm2',
            projectId: 'p1',
            scopeLevel: 'unit',
            targetId: 't2',
            ratingScope: 'adult_only',
            timestampIso: '2026-12-26T00:00:00Z',
            refusalDegraded: false,
            entries: [],
          }),
        ].join('\n') + '\n',
        'utf8',
      );
      const genTele = await readMacroReviewTelemetryHost(
        { projectPath: dir },
        { allowAdult: false },
      );
      expect(genTele.entries.map((e) => e.runId)).toEqual(['r1']);
      const adultTele = await readMacroReviewTelemetryHost(
        { projectPath: dir },
        { allowAdult: true },
      );
      expect(adultTele.entries.map((e) => e.runId)).toEqual(['r1', 'r2']);

      // New MacroReviewEngine row (no legacyPayload) feeds loadNextVolumeRetrospectiveHandoffForProject
      const db = openProjectSqliteDatabase(dir);
      upsertMacroReview(db, {
        projectId: path.basename(dir),
        scopeLevel: 'volume',
        targetId: 'vol_2',
        startChapterOrder: 1,
        endChapterOrder: 2,
        chapterSetSha256: 'sha_new',
        ratingScope: 'general',
        status: 'completed',
        handoffReadonlyFactsJson: JSON.stringify([
          {
            id: 'f1',
            code: 'macro.pacing_summary',
            chapterIds: [],
            params: {},
            summary: '节奏稳定均字2400',
          },
        ]),
        authorHighlightsJson: JSON.stringify(['雨夜对白锋利']),
        approvedMandatesJson: JSON.stringify(['下卷强化反派反击']),
      });
      const handoff = loadNextVolumeRetrospectiveHandoffForProject(dir, { nextVolumeIndex: 3 });
      expect(handoff).toContain('节奏稳定均字2400');
      expect(handoff).toContain('雨夜对白锋利');
      expect(handoff).toContain('下卷强化反派反击');
    } finally {
      releaseL2();
      dispose();
    }
  });

  it('isolates adult_only macro reviews on all_ages track and preserves legacy volume_retrospective_handoff', async () => {
    const dir = createTestProject({ ratingMode: 'public_serialized' });
    const db = openProjectSqliteDatabase(dir);
    const projectId = path.basename(dir);

    upsertMacroReview(db, {
      projectId,
      scopeLevel: 'volume',
      targetId: 'vol_adult',
      startChapterOrder: 1,
      endChapterOrder: 2,
      chapterSetSha256: 'sha_a',
      ratingScope: 'adult_only',
      status: 'completed',
    });

    const retro = buildVolumeRetrospective(db, {
      projectId,
      volumeId: 'vol_1',
      volumeIndex: 1,
      volumeTitle: '第一卷·雨夜',
      startChapterOrder: 1,
      endChapterOrder: 2,
      chapterOrder: ['ch01', 'ch02'],
    });
    expect(retro.handoffPrompt).toContain('[volume_retrospective_handoff');
    const opening = loadNextVolumeOpeningContext(db, {
      projectId,
      nextVolumeIndex: 2,
      targetTrack: 'all_ages',
    });
    expect(opening?.sourceVolumeId).toBe('vol_1');

    const fake = makeFakeRegistrar();
    const dispose = registerMacroReviewIpc({ registrarDefaults: fake.defaults });
    try {
      const list = await fake.invoke<{ items: Array<{ targetId: string }> }>(
        'world:macro-review-list',
        {
          projectPath: dir,
          projectId,
        },
      );
      expect(list.items.map((i) => i.targetId)).toContain('vol_1');
      expect(list.items.map((i) => i.targetId)).not.toContain('vol_adult');
    } finally {
      dispose();
    }
  });

  it('leaves untitled or bare-ID volume title empty without leaking vol-1 or hardcoded Chinese', () => {
    const dir = createTestProject({ ratingMode: 'public_serialized' });
    const db = openProjectSqliteDatabase(dir);
    const projectId = path.basename(dir);
    const untitledRetro = buildVolumeRetrospective(db, {
      projectId,
      volumeId: 'vol-1',
      volumeIndex: 1,
      startChapterOrder: 1,
      endChapterOrder: 2,
      chapterOrder: ['ch01', 'ch02'],
    });
    expect(untitledRetro.payload.volumeTitle).toBe('');
    expect(untitledRetro.handoffPrompt).toContain('volume=""');
    expect(untitledRetro.handoffPrompt).not.toContain('volume="vol-1"');
    expect(untitledRetro.handoffPrompt).not.toContain('第 1 卷');

    const bareIdTitleRetro = buildVolumeRetrospective(db, {
      projectId,
      volumeId: 'volume-2',
      volumeIndex: 2,
      volumeTitle: 'vol_2',
      startChapterOrder: 1,
      endChapterOrder: 2,
      chapterOrder: ['ch01', 'ch02'],
    });
    expect(bareIdTitleRetro.payload.volumeTitle).toBe('');
    expect(bareIdTitleRetro.handoffPrompt).toContain('volume=""');
    expect(bareIdTitleRetro.handoffPrompt).not.toContain('volume="vol_2"');
    expect(bareIdTitleRetro.handoffPrompt).not.toContain('volume="volume-2"');
    expect(bareIdTitleRetro.handoffPrompt).not.toContain('第 2 卷');

    const customTitleRetro = buildVolumeRetrospective(db, {
      projectId,
      volumeId: 'vol-3',
      volumeIndex: 3,
      volumeTitle: '初冬战线',
      startChapterOrder: 1,
      endChapterOrder: 2,
      chapterOrder: ['ch01', 'ch02'],
    });
    expect(customTitleRetro.payload.volumeTitle).toBe('初冬战线');
    expect(customTitleRetro.handoffPrompt).toContain('volume="初冬战线"');
    const chRaw = `---\ntitle: 测试章\norder: 1\nsummary: 很长的前置元数据摘要\n---\n\n雨夜   钟楼\n\n灯火未灭。\n`;
    db.prepare(
      `INSERT INTO project_chapter_archives (chapter_id, project_id, chapter_order, volume_id, title, summary_text, author_notes, word_count, locked_fields_json, ai_suggestions_json, rating_scope, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', '{}', 'general', ?)`,
    ).run('ch01', projectId, 1, 'vol_wc', '测试章', '', '', chRaw.length, Date.now());
    const wcRetro = buildVolumeRetrospective(db, {
      projectId,
      volumeId: 'vol_wc',
      volumeIndex: 1,
      startChapterOrder: 1,
      endChapterOrder: 1,
      chapterOrder: ['ch01'],
      chapterMarkdownById: { ch01: chRaw },
    });
    expect(wcRetro.payload.pacing.avgWordCountPerChapter).toBe('雨夜钟楼灯火未灭。'.length);
    expect(wcRetro.payload.pacing.avgWordCountPerChapter).toBeLessThan(chRaw.length);
  });
});
