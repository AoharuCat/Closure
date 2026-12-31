import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { Json, PiNativeOperationRef } from '@closure/shared-contracts';
import { enhancedGenerationConfigSchema } from '@closure/shared-contracts';
import {
  nativeEnhancedGoalId,
  type NativeEnhancedGoalState,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { readCurrentChapterReview } from '@closure/pi-runtime-host/runtime/piDurable/currentChapterReview';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { openDurableNativeWorkflow } from '../durableGatewayNativeWorkflowFixture';
import { closeDb } from '../../../../agent/src/agent/persistence';
import { evictSession } from '../../../../agent/src/agent/session';
import type { GenerateFn } from '../../../../agent/src/nodes/llm-node';
import { rmBestEffort } from './piDurableFixture';

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({
    keys: [
      {
        id: 'durable-chapter-fixture',
        name: 'Owned responder',
        protocol: 'openai-compatible',
        baseUrl: 'https://durable-chapter.invalid/v1',
        apiKey: 'synthetic-only',
        models: [
          { id: 'bounded-chapter', alias: 'Owned chapter', capability: 'text', enabled: true },
        ],
      },
    ],
    enhancedGeneration: enhancedGenerationConfigSchema.parse({
      executionMode: 'tvd',
      manualEnabled: false,
    }),
  }),
}));

const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    revokePath(dir);
    closeDb(dir);
    rmBestEffort(dir);
  }
});

describe('readCurrentChapterReview enhanced-goal-owned final checkpoint pause', () => {
  it('returns clean absence (no spurious checkpoint-unavailable) when a paused enhanced goal owns the chapter_accept checkpoint, and stays fail-closed otherwise', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'current-review-enhanced-pause-'));
    tempDirs.push(dir);
    allowPath(dir);
    const doc = createEmptyProjectDocument('Enhanced pause governance');
    Object.assign(doc, {
      episode_outlines: [{ id: 'ep1', index: 1, title: 'Ep 1' }],
      novel: {
        chapters: [{ id: 'chapter-1', title: 'Ch 1', sort_order: 0, sections: [] }],
        story_decisions: [],
      },
    });
    saveProject(dir, doc);

    const response: GenerateFn = async (_messages, system) => ({
      finishReason: 'stop',
      content: JSON.stringify(
        system.includes('规划审核')
          ? { verdict: 'pass', summary: '可写', findings: [] }
          : system.includes('路由判决')
            ? { decision: 'accept_as_truth', reason: '通过' }
            : system.includes('Reader-Audit') || system.includes('审核')
              ? { verdict: 'pass', summary: '完整', dimensions: [], reasons: [] }
              : { title: '渡口起火', text: '正文内容', wordCount: 2800, chapterId: 'ep1' },
      ),
    });

    const fixture = await openDurableNativeWorkflow(dir, response);
    let sessionId = '';
    let runId = '';
    try {
      sessionId = fixture.runtime.createSession({
        agentName: 'creative-director',
        projectPath: dir,
      }).id;
      await fixture.host.ports.runNativeTurn(
        {
          projectPath: dir,
          sessionId,
          requestId: 'owned-primary',
          modelRef: { keyId: 'durable-chapter-fixture', modelId: 'bounded-chapter' },
          userContent: '写第一章',
          permissionMode: 'suggest',
          tools: [],
          maxRounds: 1,
          abort: new AbortController().signal,
          onEvent: () => undefined,
        },
        async () => {
          throw new Error('no tools');
        },
      );
      const artifacts = {
        scene_graph: { nodes: [{ id: 's1', episodeId: 'ep1' }] },
        chapter_brief_input: { episodeId: 'ep1', brief: { goal: '测试增强暂停检查点' } },
        settings_context: 'Frozen settings',
        promise_registry: { promises: [], beats: [], version: 0 },
      };
      await fixture.prepare(sessionId, artifacts);
      const paused = await fixture.runtime.runChapterChain(sessionId, artifacts, {
        mode: { pauseStages: ['final'], escalateMode: 'ask' },
      });
      expect(paused.status).toBe('paused');
      runId = paused.runId!;
    } finally {
      await fixture.close();
      evictSession(sessionId);
      closeDb(dir);
    }

    const dbPath = join(dir, '.closure', 'runtime', 'pi-durable.sqlite');
    const db = new Database(dbPath);
    let operation: PiNativeOperationRef;
    try {
      const cp = db
        .prepare(
          'SELECT revision, snapshot_json, operation_json FROM closure_pi_chapter_checkpoints WHERE run_id=? ORDER BY revision DESC LIMIT 1',
        )
        .get(runId) as { revision: number; snapshot_json: string; operation_json: string };
      operation = JSON.parse(cp.operation_json) as PiNativeOperationRef;
      const snap = JSON.parse(cp.snapshot_json) as { artifacts: Record<string, unknown> };
      snap.artifacts.chapter_accept = {
        chapterId: 'chapter-1',
        runId,
        candidate: { title: '渡口起火', content: '正文内容' },
      };
      const nextHash = canonicalJsonHash(snap as unknown as Json);
      db.prepare(
        'UPDATE closure_pi_chapter_checkpoints SET snapshot_json=?, snapshot_hash=? WHERE run_id=? AND revision=?',
      ).run(JSON.stringify(snap), nextHash, runId, cp.revision);
      db.prepare(
        'UPDATE closure_pi_chapter_current SET snapshot_hash=? WHERE parent_session_id=?',
      ).run(nextHash, sessionId);
    } finally {
      db.close();
    }

    // Without an owning paused enhanced goal: MUST still return checkpoint-unavailable.
    expect(readCurrentChapterReview({ projectPath: dir, sessionId })).toMatchObject({
      review: null,
      unavailable: { runId, unavailableReason: 'checkpoint-unavailable' },
    });

    // With an owning non-terminal paused enhanced goal: returns clean absence (no spurious error).
    const goalKey = `chapter:${JSON.stringify({ sessionId, runId })}`;
    const goalRef = { operation, goalKey };
    const goalId = nativeEnhancedGoalId(goalRef);
    const pausedGoal: NativeEnhancedGoalState = {
      ref: goalRef,
      family: 'write',
      originalSha256: 'b'.repeat(64),
      completed: false,
      stage: 'resource-paused',
      processingReason: 'budget-paused:provider-quota',
      effective: false,
      rejectedHashes: [],
      classificationReferences: [],
      normalAttempts: 1,
      solverAttempts: 0,
      continueActionIds: [],
      publication: { status: 'pending' },
    };
    const db2 = new Database(dbPath);
    try {
      db2
        .prepare(
          'INSERT INTO closure_pi_enhanced_goals(goal_id,operation_json,goal_key,revision,state_json,updated_at_ms) VALUES(?,?,?,?,?,?)',
        )
        .run(goalId, JSON.stringify(operation), goalKey, 1, JSON.stringify(pausedGoal), Date.now());
    } finally {
      db2.close();
    }

    expect(readCurrentChapterReview({ projectPath: dir, sessionId })).toEqual({
      review: null,
      unavailable: null,
    });

    // Once the goal is unverified, terminally incomplete-after-effects, or cancelled,
    // checkpoint-unavailable returns Fail-Closed again so UI recovery controls remain reachable.
    const updateGoalState = (patch: Partial<NativeEnhancedGoalState>) => {
      const dbUpdate = new Database(dbPath);
      try {
        dbUpdate
          .prepare('UPDATE closure_pi_enhanced_goals SET state_json=? WHERE goal_id=?')
          .run(JSON.stringify({ ...pausedGoal, ...patch }), goalId);
      } finally {
        dbUpdate.close();
      }
    };

    updateGoalState({ stage: 'unverified' as NativeEnhancedGoalState['stage'] });
    expect(readCurrentChapterReview({ projectPath: dir, sessionId })).toMatchObject({
      review: null,
      unavailable: { runId, unavailableReason: 'checkpoint-unavailable' },
    });

    updateGoalState({
      stage: 'resource-paused',
      publication: { status: 'confirmed', receipt: { ok: true } },
      processingReason: 'original-goal-incomplete-after-effects',
    });
    expect(readCurrentChapterReview({ projectPath: dir, sessionId })).toMatchObject({
      review: null,
      unavailable: { runId, unavailableReason: 'checkpoint-unavailable' },
    });

    updateGoalState({ stage: 'cancelled' });
    expect(readCurrentChapterReview({ projectPath: dir, sessionId })).toMatchObject({
      review: null,
      unavailable: { runId, unavailableReason: 'checkpoint-unavailable' },
    });

    // Crash-recovery window: published final-review-candidate with state.completed=true BEFORE
    // continueAfterCompleted() runs -> readNativeEnhancedGoal MUST report originalWorkflowPending=true,
    // canContinue=true AND readCurrentChapterReview MUST suppress spurious checkpoint-unavailable!
    const crashGoalInput = {
      ref: goalRef,
      family: 'write' as const,
      role: 'writer-draft' as const,
      fields: [
        { name: 'title', type: 'string' as const },
        { name: 'content', type: 'string' as const },
      ],
      materials: [],
    };
    const crashReceipt = {
      kind: 'workbench-chapter-discussion-candidate' as const,
      version: 1 as const,
      deliveryMode: 'final-review-candidate' as const,
      pendingAuthorReview: true,
      chapterId: 'chapter-1',
      runId,
      candidateSha256: 'd'.repeat(64),
      ref: goalRef,
      candidate: { title: '渡口起火·增强版', content: 'R18 增强后完整正文内容。', wordCount: 12 },
      recordedAt: '2026-12-30T00:00:00.000Z',
    };
    updateGoalState({
      input: crashGoalInput,
      completed: true,
      stage: 'normal',
      processingReason: undefined,
      publication: { status: 'confirmed', receipt: crashReceipt },
    });
    const dbCrash = new Database(dbPath);
    try {
      const cp = dbCrash
        .prepare(
          'SELECT revision, snapshot_json FROM closure_pi_chapter_checkpoints WHERE run_id=? ORDER BY revision DESC LIMIT 1',
        )
        .get(runId) as { revision: number; snapshot_json: string };
      const crashSnap = JSON.parse(cp.snapshot_json) as { artifacts: Record<string, unknown> };
      crashSnap.artifacts.native_enhanced_chapter = {
        version: 1,
        input: crashGoalInput,
        chapterId: 'chapter-1',
        runId,
        deliveryMode: 'final-review-candidate',
      };
      crashSnap.artifacts.native_enhanced_discussion_candidate = crashReceipt;
      const crashHash = canonicalJsonHash(crashSnap as unknown as Json);
      dbCrash
        .prepare(
          'UPDATE closure_pi_chapter_checkpoints SET snapshot_json=?, snapshot_hash=? WHERE run_id=? AND revision=?',
        )
        .run(JSON.stringify(crashSnap), crashHash, runId, cp.revision);
      dbCrash
        .prepare(
          'UPDATE closure_pi_chapter_current SET snapshot_hash=?, status=?, claim_id=NULL WHERE project_path=? AND parent_session_id=?',
        )
        .run(crashHash, 'paused', dir, sessionId);
    } finally {
      dbCrash.close();
    }

    expect(readCurrentChapterReview({ projectPath: dir, sessionId })).toEqual({
      review: null,
      unavailable: null,
    });
    const hostCrashCheck = await openDurableNativeWorkflow(dir, response);
    try {
      const viewPending = await hostCrashCheck.host.ports.readNativeEnhancedGoal!({
        ref: goalRef,
      });
      expect(viewPending).toMatchObject({
        completed: true,
        canContinue: true,
        originalWorkflowPending: true,
      });
    } finally {
      await hostCrashCheck.close();
      evictSession(sessionId);
      closeDb(dir);
    }

    // Once continueAfterCompleted() writes the finalized paused checkpoint (enhanced draft.initial,
    // restored review.latest, deleted chapter_accept & native_enhanced_discussion_candidate),
    // originalWorkflowPending flips off and readCurrentChapterReview projects the actionable final review!
    const dbFinal = new Database(dbPath);
    try {
      const cp = dbFinal
        .prepare(
          'SELECT revision, snapshot_json FROM closure_pi_chapter_checkpoints WHERE run_id=? ORDER BY revision DESC LIMIT 1',
        )
        .get(runId) as { revision: number; snapshot_json: string };
      const finalizedSnapshot = JSON.parse(cp.snapshot_json) as {
        artifacts: Record<string, unknown>;
      };
      finalizedSnapshot.artifacts['draft.initial'] = {
        title: '渡口起火·增强版',
        text: 'R18 增强后完整正文内容。',
        wordCount: 12,
      };
      finalizedSnapshot.artifacts['review.latest'] = {
        verdict: 'pass',
        summary: '终稿审计保留',
        dimensions: [],
        reasons: [],
      };
      finalizedSnapshot.artifacts['lint_report'] = { issues: [] };
      delete finalizedSnapshot.artifacts.chapter_accept;
      delete finalizedSnapshot.artifacts.native_enhanced_discussion_candidate;
      const finalHash = canonicalJsonHash(finalizedSnapshot as unknown as Json);
      dbFinal
        .prepare(
          'UPDATE closure_pi_chapter_checkpoints SET snapshot_json=?, snapshot_hash=? WHERE run_id=? AND revision=?',
        )
        .run(JSON.stringify(finalizedSnapshot), finalHash, runId, cp.revision);
      dbFinal
        .prepare(
          'UPDATE closure_pi_chapter_current SET snapshot_hash=?, status=?, claim_id=NULL WHERE project_path=? AND parent_session_id=?',
        )
        .run(finalHash, 'paused', dir, sessionId);
    } finally {
      dbFinal.close();
    }
    const hostDoneCheck = await openDurableNativeWorkflow(dir, response);
    try {
      const viewDone = await hostDoneCheck.host.ports.readNativeEnhancedGoal!({
        ref: goalRef,
      });
      expect(viewDone).toMatchObject({ completed: true, canContinue: false });
      expect(viewDone?.originalWorkflowPending).toBeFalsy();
    } finally {
      await hostDoneCheck.close();
      evictSession(sessionId);
      closeDb(dir);
    }
    const finalReview = readCurrentChapterReview({ projectPath: dir, sessionId });
    expect(finalReview.unavailable).toBeNull();
    expect(finalReview.review).toMatchObject({
      runId,
      summary: {
        pausedStage: 'final',
        draftContent: 'R18 增强后完整正文内容。',
      },
    });
  });
});
