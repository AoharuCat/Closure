import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  chapterRuleOverridesSchema,
  compileSettingPrefix,
  WORKSPACE_DIRECTORY_NAME,
  writingRulesConfigSchema,
  type WorkbenchAuthority,
} from '@closure/shared-contracts';
import {
  createSession,
  deleteSession,
  evictSession,
  getSession,
  loadSession,
  updateSessionPermissionMode,
} from '../src/agent/session';
import { persistSession } from '../src/agent/persistence';
import {
  clearExpandedToolsForSession,
  expandDeferredToolsForSession,
  getExpandedToolsForSession,
  rehydrateExpandedToolsFromSession,
} from '../src/tool/progressiveDisclosure';
import { registerBuiltinTools } from '../src/tool/builtin';
import { compileSharedStoryContext } from '../src/context/sharedStoryContext';
import {
  buildSessionStateSnapshot,
  syncDialogueSettingPrefix,
} from '../src/runtime/workflow/sessionStateNote';
import { buildInteractionCapabilitySegment } from '../src/runtime/workflow/systemPrompt';
import { buildSyncToolReceiptDigest, createSubagentRuntime } from '../src/runtime/subagent';
import {
  buildBoundedBgResumeTranscript,
  buildExplicitChildRetryKeySalt,
} from '../src/runtime/workflow/childAndBgRuntime';
import { createPermissionService } from '../src/runtime/permission';
import type { SessionMessage, SessionState } from '../src/types';

registerBuiltinTools();

const tempDirs: string[] = [];
const createdSessionIds: string[] = [];

afterEach(() => {
  while (createdSessionIds.length > 0) {
    const id = createdSessionIds.pop()!;
    clearExpandedToolsForSession(id);
    deleteSession(id);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      // Best-effort cleanup on Windows temp directories.
    }
  }
});

function makeTempProject(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('Wave 10 — S2-P0-4: L2 progressive disclosure persistence & cold recovery rehydration', () => {
  it('persists expanded L2 tools to session meta and rehydrates them after memory eviction / restart', () => {
    const projectPath = makeTempProject('closure-w10-disclosure-');
    const session = createSession({
      projectPath,
      agentName: 'writer',
      permissionMode: 'discussion',
    });
    createdSessionIds.push(session.id);

    const added = expandDeferredToolsForSession(session.id, [
      'outline_update',
      'asset_cards_update',
    ]);
    expect(added).toEqual(['outline_update', 'asset_cards_update']);
    expect(session.expandedDisclosureTools).toEqual(['outline_update', 'asset_cards_update']);

    // Simulate process restart / LRU eviction: clear both in-memory disclosure map and session cache.
    clearExpandedToolsForSession(session.id);
    evictSession(session.id);
    expect(getSession(session.id)).toBeUndefined();

    // Reload from disk and verify cold recovery restores expanded L2 tools automatically.
    const reloaded = loadSession(session.id, projectPath);
    expect(reloaded).toBeDefined();
    expect(reloaded?.expandedDisclosureTools).toEqual(['outline_update', 'asset_cards_update']);
    expect(getExpandedToolsForSession(session.id)).toEqual([
      'outline_update',
      'asset_cards_update',
    ]);
  });

  it('rehydrates legacy sessions from historical discover_tools messages and merges active WorkbenchAuthority grant tools', () => {
    const projectPath = makeTempProject('closure-w10-rehydrate-');
    const session = createSession({
      projectPath,
      agentName: 'writer',
      permissionMode: 'execution',
      messages: [
        {
          id: 'm1',
          role: 'tool',
          content: '',
          createdAt: Date.now(),
          toolResults: [
            {
              callId: 'c1',
              toolName: 'discover_tools',
              output: '## Loaded Tools (1)\n\n### rewrite_passage (writing)\nRewrite passage',
              metadata: { expandedToolIds: ['rewrite_passage'] },
            },
          ],
        },
      ],
    });
    createdSessionIds.push(session.id);
    clearExpandedToolsForSession(session.id);

    rehydrateExpandedToolsFromSession(session, ['story_decisions_update', 'sync_chapter_state']);
    const expanded = getExpandedToolsForSession(session.id);
    expect(expanded).toContain('rewrite_passage');
    expect(expanded).toContain('story_decisions_update');
    expect(expanded).toContain('sync_chapter_state');
  });
});

describe('Wave 10 — S2-P0-7, S2-P1-4, S2-P1-7 & S3-P0-5: Leader prefix, ADR ordering, overrides, draft handles, Wave 6 cleanup', () => {
  it('renders creative_brief.taboos, creative_brief.userConstraints, and world_setting.taboos in compileSettingPrefix', () => {
    const items = compileSettingPrefix({
      creative_brief: {
        genre: '玄幻',
        taboos: ['绝不写后宫', '禁止系统面板'],
        userConstraints: ['每章必须有实质信息推进'],
        rawRequirement: '冷峻权谋玄幻',
        commitments: [{ type: '结局', content: 'HE' }],
      },
      world_setting: {
        premise: '灵气枯竭末法时代',
        taboos: ['灵石不可凭空再生'],
        world_constitution: ['死后不可复活'],
      },
      asset_cards: [],
    });

    const combined = items.map((i) => i.content).join('\n');
    expect(combined).toContain('绝不写后宫');
    expect(combined).toContain('禁止系统面板');
    expect(combined).toContain('每章必须有实质信息推进');
    expect(combined).toContain('灵石不可凭空再生');
  });

  it('sorts decided ADRs newest-first (keeping latest 8), projects exact workbench draft handles, and forwards targetChapterId overrides', async () => {
    const projectPath = makeTempProject('closure-w10-prefix-');
    const wsDir = path.join(projectPath, WORKSPACE_DIRECTORY_NAME);
    mkdirSync(path.join(wsDir, 'runtime'), { recursive: true });
    mkdirSync(path.join(projectPath, 'settings'), { recursive: true });

    // Create 10 decided decisions where d-09 and d-10 are newest.
    const decisions = Array.from({ length: 10 }, (_, idx) => ({
      id: `d-${String(idx + 1).padStart(2, '0')}`,
      status: 'decided',
      summary: `第 ${idx + 1} 条拍板决策内容`,
      updatedAt: `2026-11-${String(idx + 1).padStart(2, '0')}T10:00:00Z`,
    }));

    const projectDoc: Record<string, unknown> = {
      creative_brief: {
        genre: '现代悬疑',
        taboos: ['禁止机械降神'],
        userConstraints: ['双轨番外不污染主线'],
        rawRequirement: '悬疑推理',
      },
      world_setting: {
        premise: '近未来雨城',
        taboos: ['记忆不可逆写'],
      },
      story_decisions: decisions,
      novel: {
        chapters: [{ id: 'ch-extra-1', title: '番外一', order: 1 }],
      },
      episode_outlines: [{ id: 'ep-extra-1', title: '番外集', chapterIds: ['ch-extra-1'] }],
    };

    // Seed writing-rules.json (dual_track_hybrid) + chapter-rule-overrides.json (internal_unlocked for ch-extra-1)
    writeFileSync(
      path.join(projectPath, 'settings', 'writing-rules.json'),
      JSON.stringify(
        writingRulesConfigSchema.parse({
          bookDistributionProfile: 'dual_track_hybrid',
          styleConfirmed: true,
          adultIntimacy: {
            enabled: true,
            intimacyTone: 'gentle_mutual',
            dictionTier: 'direct_candid',
            earsideAsmr: true,
            multiBeatNoFastForward: true,
          },
        }),
      ),
      'utf-8',
    );
    writeFileSync(
      path.join(projectPath, 'settings', 'chapter-rule-overrides.json'),
      JSON.stringify({
        'ch-extra-1': chapterRuleOverridesSchema.parse({
          distributionPolicy: {
            distributionMode: 'internal_unlocked',
            chapterKind: 'interlude_bonus',
          },
          customChapterNotes: '本章采用雨夜密室长镜头慢推',
        }),
      }),
      'utf-8',
    );

    // Seed pi-durable.sqlite with workbench draft handle
    const piDb = new Database(path.join(wsDir, 'runtime', 'pi-durable.sqlite'));
    piDb.exec(`
      CREATE TABLE closure_pi_workbench_drafts (
        work_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        draft_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        record_json TEXT NOT NULL
      );
    `);
    const session = createSession({
      projectPath,
      agentName: 'writer',
      permissionMode: 'execution',
    });
    createdSessionIds.push(session.id);

    piDb
      .prepare(
        'INSERT INTO closure_pi_workbench_drafts (work_id, session_id, draft_id, version, record_json) VALUES (?, ?, ?, ?, ?)',
      )
      .run(
        'work-main',
        session.id,
        'draft-ch1-outline',
        3,
        JSON.stringify({ id: 'draft-ch1-outline', title: '第一章重写方案', status: 'active' }),
      );
    piDb.close();

    const shared = await compileSharedStoryContext({
      projectPath,
      projectDoc,
      sessionId: session.id,
    });
    // S2-P1-7: newest 8 ADRs kept (d-10..d-03), oldest 2 dropped (d-01, d-02)
    expect(shared.l0StaticBookBone.decidedDecisionsSummary).toContain('[d-10]');
    expect(shared.l0StaticBookBone.decidedDecisionsSummary).toContain('[d-09]');
    expect(shared.l0StaticBookBone.decidedDecisionsSummary).not.toContain('[d-01]');
    // S2-P1-4: exact draft handle with draftId@v3 + work/session + title
    expect(shared.l1LiveStoryRadar.workbenchDraftsSummary).toContain('draft-ch1-outline@v3');
    expect(shared.l1LiveStoryRadar.workbenchDraftsSummary).toContain('第一章重写方案');

    // S2-P0-7: syncDialogueSettingPrefix includes taboos, latest ADRs, AND resolves ch-extra-1 chapter override + allowAdult
    await syncDialogueSettingPrefix(session, { kind: 'ok', doc: projectDoc }, [
      { type: 'chapter', id: 'ch-extra-1', label: '番外一' },
    ]);
    const pinnedContent = (session.pinnedContext ?? []).map((p) => p.content).join('\n');
    expect(pinnedContent).toContain('禁止机械降神');
    expect(pinnedContent).toContain('双轨番外不污染主线');
    expect(pinnedContent).toContain('记忆不可逆写');
    expect(pinnedContent).toContain('[d-10]');
    expect(pinnedContent).toContain('本章采用雨夜密室长镜头慢推');
    expect(pinnedContent).toContain('深度亲密与张力引擎');
  });

  it('projects WorkbenchAuthority execution scope into sessionStateNote and has zero retired Wave 6 tool names', () => {
    const projectPath = makeTempProject('closure-w10-note-');
    const session = createSession({
      projectPath,
      agentName: 'writer',
      permissionMode: 'execution',
    });
    createdSessionIds.push(session.id);

    const authority: WorkbenchAuthority = {
      version: 1,
      revision: 2,
      workId: 'work-1',
      sessionId: session.id,
      state: 'execution',
      grant: {
        questionId: 'q-1',
        questionEntryId: 'e-1',
        answerEntryId: 'e-2',
        answerText: '允许开始',
        grantedAtMs: Date.now(),
        scope: {
          taskId: 'task-rewrite-ch2',
          goal: '重写第二章结尾对抗戏',
          targets: [{ domain: 'chapter', id: 'ch-2' }],
          toolIds: ['rewrite_passage', 'sync_chapter_state'],
          termination: { kind: 'task', taskId: 'task-rewrite-ch2' },
        },
      },
    };

    const snapshot = buildSessionStateSnapshot({
      session,
      workbenchAuthority: authority,
      staleFields: ['outline_v2'],
      staleTotal: 1,
      pipelineStage: {
        facts: {
          coldStart: false,
          hasInspirationRecorded: true,
          characterCardCount: 2,
          worldEntryCount: 1,
          hasWorldSetting: true,
          outlinePhaseCount: 1,
          sceneNodeCount: 2,
          growthCurveCount: 1,
          episodeCount: 1,
          writeReadyLikely: true,
          preferencesSet: false,
        },
        genreTags: ['悬疑'],
        commitments: [],
        briefParseFailed: false,
        preferencesParseFailed: false,
      },
    });

    expect(snapshot).toContain('task-rewrite-ch2');
    expect(snapshot).toContain('chapter:ch-2');
    expect(snapshot).toContain('rewrite_passage, sync_chapter_state');
    // S3-P0-5: retired Wave 6 names completely purged from sessionStateNote
    expect(snapshot).not.toMatch(/\bquery_craft\b/);
    expect(snapshot).not.toMatch(/\bdiagnose_impacts\b/);
    expect(snapshot).toContain('search_craft');
    expect(snapshot).toContain('inspect_world({ mode: "impacts" })');
  });

  it('declares persistent full execution authority for manual termination without restricting targets to file:*', () => {
    const projectPath = makeTempProject('closure-w10-manual-auth-');
    const session = createSession({
      projectPath,
      agentName: 'writer',
      permissionMode: 'execution',
    });
    createdSessionIds.push(session.id);

    const authority: WorkbenchAuthority = {
      version: 1,
      revision: 3,
      workId: 'work-1',
      sessionId: session.id,
      state: 'execution',
      grant: {
        questionId: 'q-manual',
        questionEntryId: 'e-1',
        answerEntryId: 'e-2',
        answerText: '切换为持久执行模式',
        grantedAtMs: Date.now(),
        scope: {
          taskId: 'session-manual',
          goal: '本会话持久执行授权',
          targets: [{ domain: 'file', id: '*' }],
          toolIds: ['*'],
          termination: { kind: 'manual' },
        },
      },
    };

    const snapshot = buildSessionStateSnapshot({
      session,
      workbenchAuthority: authority,
      staleFields: [],
      staleTotal: 0,
      pipelineStage: {
        facts: {
          coldStart: false,
          hasInspirationRecorded: true,
          characterCardCount: 2,
          worldEntryCount: 1,
          hasWorldSetting: true,
          outlinePhaseCount: 1,
          sceneNodeCount: 2,
          growthCurveCount: 1,
          episodeCount: 1,
          writeReadyLikely: true,
          preferencesSet: false,
        },
        genreTags: ['悬疑'],
        commitments: [],
        briefParseFailed: false,
        preferencesParseFailed: false,
      },
    });

    expect(snapshot).toContain('taskId=session-manual');
    expect(snapshot).toContain('本会话已处于持久全量执行授权');
    expect(snapshot).toContain('无需再调用 workbench_request_execution');
    expect(snapshot).toContain('终止边界=manual');
    expect(snapshot).not.toContain('已授权对象(targets)=[file:*]');
    expect(snapshot).not.toContain('仅限以上 targets 与 toolIds 内直接落盘');

    updateSessionPermissionMode(session.id, 'execution');
    const promptSegment = buildInteractionCapabilitySegment(session, false);
    expect(promptSegment).toContain(
      '若为本会话持久全量执行授权（termination=manual），可直接调用写工具落盘、无需重调 workbench_request_execution',
    );
    expect(promptSegment).toContain('若为限定任务授权，则仅在已授权 targets/tools 内落盘');
    expect(promptSegment).toContain('草稿与意见不扩权');
  });
});

describe('Wave 10 — S2-P1-5 & S4-P0-3: Subagent retryKey isolation, tail-keep truncation, bg_task_resume cap, dead field removal', () => {
  it('isolates distinct same-role explicit tasks via retryKeySalt while keeping first-attempt prompt empty', async () => {
    const projectPath = makeTempProject('closure-w10-subagent-');
    const parent = createSession({
      projectPath,
      agentName: 'writer',
      permissionMode: 'discussion',
    });
    createdSessionIds.push(parent.id);

    const subRuntime = createSubagentRuntime({
      runtime: { getSession } as never,
      narrowPermission: () => createPermissionService('discussion'),
    });

    const saltA = buildExplicitChildRetryKeySalt({
      role: 'director-agent',
      vars: { episodeId: 'ep-1' },
    });
    const saltB = buildExplicitChildRetryKeySalt({
      role: 'director-agent',
      vars: { episodeId: 'ep-2' },
    });
    expect(saltA).not.toBe(saltB);

    // Task A fails after producing a tool receipt.
    await expect(
      subRuntime.dispatch({
        parentSessionId: parent.id,
        role: 'director-agent',
        prompt: '',
        retryKeySalt: saltA,
        complete: async ({ session }) => {
          session.messages.push({
            id: 't1',
            role: 'tool',
            content: '',
            createdAt: Date.now(),
            toolResults: [{ callId: 'c1', toolName: 'inspect_plot', output: 'EP1_RECEIPT_MARKER' }],
          });
          throw new Error('transient network failure');
        },
      }),
    ).rejects.toThrow('transient network failure');

    // Task B (different salt, same role) must NOT receive Task A's recovered receipt and keeps prompt === ''.
    let promptSeenByB = 'UNSET';
    await subRuntime.dispatch({
      parentSessionId: parent.id,
      role: 'director-agent',
      prompt: '',
      retryKeySalt: saltB,
      complete: async ({ prompt }) => {
        promptSeenByB = prompt;
        return { content: 'ok-b' };
      },
    });
    expect(promptSeenByB).toBe('');

    // Retry of Task A (same saltA) DOES recover EP1_RECEIPT_MARKER.
    let promptSeenByRetryA = 'UNSET';
    await subRuntime.dispatch({
      parentSessionId: parent.id,
      role: 'director-agent',
      prompt: '',
      retryKeySalt: saltA,
      complete: async ({ prompt }) => {
        promptSeenByRetryA = prompt;
        return { content: 'ok-a' };
      },
    });
    expect(promptSeenByRetryA).toContain('EP1_RECEIPT_MARKER');
  });

  it('keeps the tail (most recent receipts) in buildSyncToolReceiptDigest and caps bg_task_resume fallback transcript', () => {
    const messages: SessionMessage[] = Array.from({ length: 30 }, (_, idx) => ({
      id: `m-${idx}`,
      role: 'tool' as const,
      content: '',
      createdAt: idx + 1,
      toolResults: [
        {
          callId: `c-${idx}`,
          toolName: 'recall_story',
          output: `STEP_${idx}_MARKER_` + 'x'.repeat(900),
        },
      ],
    }));
    const fakeSession = { messages } as unknown as SessionState;

    const digest = buildSyncToolReceiptDigest(fakeSession, 2_500)!;
    expect(digest.length).toBeLessThanOrEqual(2_500);
    expect(digest).toContain('STEP_29_MARKER_');
    expect(digest).not.toContain('STEP_0_MARKER_');

    const bgTranscript = buildBoundedBgResumeTranscript(messages, 3_000);
    expect(bgTranscript.length).toBeLessThanOrEqual(3_000);
    expect(bgTranscript).toContain('STEP_29_MARKER_');
    expect(bgTranscript).not.toContain('STEP_0_MARKER_');
  });

  it('omits removed dead hardEscalatePolicy from persisted meta while safely ignoring legacy meta files', () => {
    const projectPath = makeTempProject('closure-w10-dead-field-');
    const session = createSession({
      projectPath,
      agentName: 'writer',
      permissionMode: 'discussion',
    });
    createdSessionIds.push(session.id);
    persistSession(session);

    const metaPath = path.join(
      projectPath,
      WORKSPACE_DIRECTORY_NAME,
      'sessions',
      `${session.id}.meta.json`,
    );
    const meta = JSON.parse(readFileSync(metaPath, 'utf-8')) as Record<string, unknown>;
    expect('hardEscalatePolicy' in meta).toBe(false);

    // Legacy disk meta with hardEscalatePolicy loads cleanly without error or carrying dead key
    writeFileSync(
      metaPath,
      JSON.stringify({ ...meta, hardEscalatePolicy: 'auto' }, null, 2),
      'utf-8',
    );
    evictSession(session.id);
    const reloaded = loadSession(session.id, projectPath) as unknown as Record<string, unknown>;
    expect(reloaded).toBeDefined();
    expect('hardEscalatePolicy' in reloaded).toBe(false);
  });
});
