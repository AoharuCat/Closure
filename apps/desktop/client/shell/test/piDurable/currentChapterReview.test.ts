// Cold presentation uses the real durable workflow/current pointer; corruption controls never grant work.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { registry, setTaskSlotResolver } from '@closure/desktop-agent';
import type {
  Json,
  PiNativeOperationRef,
  PiNativeOperationRoleConfig,
} from '@closure/shared-contracts';
import { z } from '../../../../agent/node_modules/zod';
import type { GenerateFn } from '../../../../agent/src/nodes/llm-node';
import { closeDb } from '../../../../agent/src/agent/persistence';
import { evictSession } from '../../../../agent/src/agent/session';
import { writeChapterTool } from '../../../../agent/src/tool/write-chapter';
import { openDurableNativeWorkflow } from '../durableGatewayNativeWorkflowFixture';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { readCurrentChapterReview as readCurrentChapterReviewState } from '@closure/pi-runtime-host/runtime/piDurable/currentChapterReview';
import {
  captureNativeOperation,
  OPERATION_REVISION,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { rmBestEffort } from './piDurableFixture';
import {
  PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
  PRE_WRITE_READY_STYLE_MARKDOWN,
  PRE_WRITE_READY_WRITING_RULES,
  PRE_WRITE_STYLE_MARKDOWN_PATH,
  withPreWriteReadyProtagonist,
} from './preWriteReadyFixture';

let project: string,
  file: string,
  parent: string,
  originalRun: string,
  currentRun: string,
  revision: number,
  baseline: Buffer;
let sourceProject: string,
  sourceFile: string,
  sourceParent: string,
  sourceRun: string,
  sourceBaseline: Buffer,
  sourceAncestor: string,
  sourceChild: string;
const escalationProjects: string[] = [];
const readCurrentChapterReview = (input: Parameters<typeof readCurrentChapterReviewState>[0]) =>
  readCurrentChapterReviewState(input).review;
const response: GenerateFn = async (_messages, system) => ({
  finishReason: 'stop',
  content: JSON.stringify(
    system.includes('规划审核')
      ? { verdict: 'pass', summary: '卡可写', findings: [] }
      : system.includes('路由判决')
        ? { decision: 'accept_as_truth', reason: '正文符合任务' }
        : system.includes('Reader-Audit') || system.includes('审核')
          ? { verdict: 'pass', summary: '完整', dimensions: [], reasons: [] }
          : { title: '原任务卡', text: '主角终于抵达 B 城。', wordCount: 2800, chapterId: 'ep1' },
  ),
});
const suspension = {
  kind: 'research_contradiction',
  rounds: 1,
  evidence: {
    contradictions: [{ desc: '首场应隐藏父亲关联', severity: 'contradiction' }],
    deviations: [],
  },
};
function edit(fn: (db: Database.Database) => void) {
  const db = new Database(file);
  try {
    fn(db);
  } finally {
    db.close();
  }
}
function rewrite(fn: (snapshot: Record<string, unknown>) => void) {
  edit((db) => {
    const row = db
      .prepare(
        'SELECT snapshot_json FROM closure_pi_chapter_checkpoints WHERE run_id=? AND revision=?',
      )
      .get(currentRun, revision) as { snapshot_json: string };
    const snapshot = JSON.parse(row.snapshot_json) as Record<string, unknown>;
    fn(snapshot);
    const hash = canonicalJsonHash(snapshot as Json);
    db.prepare(
      'UPDATE closure_pi_chapter_checkpoints SET snapshot_json=?,snapshot_hash=? WHERE run_id=? AND revision=?',
    ).run(JSON.stringify(snapshot), hash, currentRun, revision);
    db.prepare(
      'UPDATE closure_pi_chapter_current SET snapshot_hash=? WHERE parent_session_id=?',
    ).run(hash, parent);
  });
}
function facts() {
  const db = new Database(file, { readonly: true });
  try {
    return [
      'closure_pi_chapter_current',
      'closure_pi_chapter_checkpoints',
      'closure_pi_attempts',
      'closure_pi_authority',
      'closure_pi_bindings',
      'submissions',
      'tasks',
      'entries',
    ].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
  } finally {
    db.close();
  }
}
function writeValidProject(dir: string, theme: string, extra?: Record<string, unknown>) {
  const doc = createEmptyProjectDocument(theme);
  doc.meta.theme = theme;
  Object.assign(doc, {
    episode_outlines: [{ id: 'ep1', index: 1, title: 'Ep 1' }],
    novel: {
      chapters: [{ id: 'chapter-1', title: 'Ch 1', sort_order: 0, sections: [] }],
      story_decisions: [],
    },
    ...extra,
  });
  saveProject(dir, doc);
}
beforeAll(async () => {
  project = mkdtempSync(join(tmpdir(), 'current-chapter-review-'));
  allowPath(project);
  writeValidProject(project, 'Owned cold chapter');
  const fixture = await openDurableNativeWorkflow(project, response);
  try {
    const session = fixture.runtime.createSession({
      agentName: 'creative-director',
      projectPath: project,
    });
    parent = session.id;
    // The normal session surface requires a real primary native conversation.
    // prepareChapterOperation alone is a direct-chain fixture and does not create it.
    const attached = await fixture.host.ports.runNativeTurn(
      {
        projectPath: project,
        sessionId: parent,
        requestId: 'owned-primary-session',
        modelRef: { keyId: 'durable-chapter-fixture', modelId: 'bounded-chapter' },
        userContent: 'Owned primary session input',
        permissionMode: 'suggest',
        tools: [],
        maxRounds: 1,
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async () => {
        throw new Error('Primary attachment has no tools');
      },
    );
    expect(attached.status).toBe('completed');
    const artifacts = {
      scene_graph: { nodes: [{ id: 's1', episodeId: 'ep1' }] },
      chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'Retain the original task' } },
      settings_context: 'Frozen settings',
      promise_registry: { promises: [], beats: [], version: 0 },
    };
    await fixture.prepare(parent, artifacts);
    const initial = await fixture.runtime.runChapterChain(parent, artifacts, {
      mode: { pauseStages: ['brief'], escalateMode: 'ask' },
    });
    expect(initial.status).toBe('paused');
    originalRun = initial.runId!;
    await fixture.runtime.claimChapterSnapshotForResume(parent, project, originalRun);
    const resumed = await fixture.runtime.runChapterChain(
      parent,
      {},
      {
        resume: { fromSnapshot: true },
        redo: { nodeId: 'draft-writer-agent', feedback: '保留原任务卡' },
        mode: { pauseStages: ['draft'], escalateMode: 'ask' },
      },
    );
    expect(resumed.status).toBe('paused');
    currentRun = resumed.runId!;
    expect(currentRun).not.toBe(originalRun);
    expect(
      fixture.runtime
        .getSession(parent)
        ?.messages.flatMap((message) => message.toolResults ?? [])
        .filter((result) => result.toolName === 'write_chapter'),
    ).toEqual([]);
  } finally {
    await fixture.close();
    evictSession(parent);
    closeDb(project);
  }
  file = join(project, '.closure', 'runtime', 'pi-durable.sqlite');
  baseline = readFileSync(file);
  const db = new Database(file, { readonly: true });
  try {
    expect(
      db
        .prepare(
          "SELECT count(*) AS n FROM closure_pi_session_map WHERE map_kind='session' AND business_id=?",
        )
        .get(parent),
    ).toEqual({ n: 1 });
    revision = (
      db
        .prepare('SELECT revision FROM closure_pi_chapter_current WHERE parent_session_id=?')
        .get(parent) as { revision: number }
    ).revision;
  } finally {
    db.close();
  }
});
beforeEach(() => {
  writeFileSync(file, baseline);
  if (sourceBaseline) writeFileSync(sourceFile, sourceBaseline);
});
afterAll(() => {
  setTaskSlotResolver(undefined);
  for (const root of [project, ...escalationProjects]) {
    revokePath(root);
    closeDb(root);
    rmBestEffort(root);
  }
});

describe('readonly exact current chapter review', () => {
  it('restores the actual out-of-band successor after host close, without a matching tool message or any writes', () => {
    const before = facts();
    expect(readCurrentChapterReview({ projectPath: project, sessionId: parent })).toMatchObject({
      projectPath: project,
      sessionId: parent,
      runId: currentRun,
      revision,
      chapterId: 'chapter-1',
      summary: { runId: currentRun, pausedStage: 'draft', draftContent: '主角终于抵达 B 城。' },
    });
    expect(facts()).toEqual(before);
  });
  it('projects its own typed research feedback without borrowing a historical tool', () => {
    rewrite((snapshot) => {
      (snapshot.artifacts as Record<string, unknown>).research_brief = { suspended: suspension };
    });
    const before = facts();
    const result = readCurrentChapterReview({ projectPath: project, sessionId: parent });
    expect(result?.summary).toMatchObject({ researchSuspension: suspension });
    expect(facts()).toEqual(before);
  });
  it.each(['brief', 'final', 'revision-guard'] as const)(
    'validates a persisted-shape %s payload through the common projection',
    (stage) => {
      rewrite((snapshot) => {
        snapshot.currentNodeId =
          stage === 'brief'
            ? 'brief-reviewer-node'
            : stage === 'final'
              ? 'route-agent'
              : 'revision-guard-agent';
        const artifacts = snapshot.artifacts as Record<string, unknown>;
        delete artifacts.chapter_accept;
        if (stage === 'final')
          artifacts['review.latest'] = {
            verdict: 'pass',
            summary: '完整审读结论',
            dimensions: [],
            reasons: [],
          };
        if (stage === 'revision-guard')
          artifacts.revision_guard = {
            verdict: 'soft-violation',
            findings: [],
            summary: '需作者确认',
            beforeText: '原文',
            afterText: '改稿',
          };
      });
      const result = readCurrentChapterReview({ projectPath: project, sessionId: parent });
      expect(result?.summary).toHaveProperty('pausedStage', stage);
      if (!result || !('pausedStage' in result.summary)) throw new Error('Missing stage review');
      if (stage === 'brief') expect(result?.summary.briefContent).toBeTruthy();
      if (stage === 'final') expect(result?.summary.reviewSummary).toBeDefined();
      if (stage === 'revision-guard')
        expect(result?.summary.revisionGuard?.beforeText).toBe('原文');
    },
  );
  it.each(['brief', 'final'] as const)(
    'restores the real producer %s checkpoint after host close',
    async (stage) => {
      const own = mkdtempSync(join(tmpdir(), 'current-producer-review-'));
      escalationProjects.push(own);
      allowPath(own);
      writeValidProject(own, 'Owned producer stage');
      const fixture = await openDurableNativeWorkflow(own, response);
      let id = '',
        runId = '';
      try {
        id = fixture.runtime.createSession({ agentName: 'creative-director', projectPath: own }).id;
        expect(
          (
            await fixture.host.ports.runNativeTurn(
              {
                projectPath: own,
                sessionId: id,
                requestId: 'owned-stage-session',
                modelRef: { keyId: 'durable-chapter-fixture', modelId: 'bounded-chapter' },
                userContent: 'Owned primary',
                permissionMode: 'suggest',
                tools: [],
                maxRounds: 1,
                abort: new AbortController().signal,
                onEvent: () => undefined,
              },
              async () => {
                throw new Error('No tools');
              },
            )
          ).status,
        ).toBe('completed');
        const artifacts = {
          scene_graph: { nodes: [{ id: 's1', episodeId: 'ep1' }] },
          chapter_brief_input: { episodeId: 'ep1', brief: { goal: '抵达 B 城并保留后场揭露' } },
          settings_context: 'Frozen settings',
          promise_registry: { promises: [], beats: [], version: 0 },
        };
        await fixture.prepare(id, artifacts);
        const paused = await fixture.runtime.runChapterChain(id, artifacts, {
          mode: { pauseStages: [stage], escalateMode: 'ask' },
        });
        expect(paused, JSON.stringify(paused)).toMatchObject({ status: 'paused' });
        runId = paused.runId!;
      } finally {
        await fixture.close();
        evictSession(id);
        closeDb(own);
      }
      const result = readCurrentChapterReview({ projectPath: own, sessionId: id });
      expect(result).toMatchObject({ runId, summary: { pausedStage: stage } });
      if (!result || !('pausedStage' in result.summary)) throw new Error('Missing producer review');
      if (stage === 'brief')
        expect(result.summary.briefContent).toMatchObject({ goal: '抵达 B 城并保留后场揭露' });
      else
        expect(result.summary.reviewSummary).toMatchObject({
          verdict: 'pass',
          reasons: expect.arrayContaining(['完整']),
        });
    },
  );
  it.each([
    undefined,
    {},
    { goal: 42 },
    { goal: '   ' },
    { emotionTarget: {} },
    { readiness: 'ready' },
    { invented: 'Not a producer brief' },
    { goal: 'Valid goal', gap_whitelist: [] },
  ])('rejects an empty or invalid producer brief: %j', (brief) => {
    rewrite((snapshot) => {
      snapshot.currentNodeId = 'brief-reviewer-node';
      (snapshot.artifacts as Record<string, unknown>).chapter_brief = brief;
    });
    const before = facts();
    expect(
      readCurrentChapterReviewState({ projectPath: project, sessionId: parent }),
    ).toMatchObject({
      review: null,
      unavailable: { projectPath: project, sessionId: parent, runId: currentRun },
    });
    expect(facts()).toEqual(before);
  });
  it('keeps a valid sparse typed brief without inventing required prose fields', () => {
    rewrite((snapshot) => {
      snapshot.currentNodeId = 'brief-reviewer-node';
      (snapshot.artifacts as Record<string, unknown>).chapter_brief = {
        plotPoints: [{ sceneId: 's1' }],
      };
    });
    expect(readCurrentChapterReview({ projectPath: project, sessionId: parent })).toMatchObject({
      summary: { pausedStage: 'brief', briefContent: { plotPoints: [{ sceneId: 's1' }] } },
    });
  });
  it('does not restore planning choices against an empty compiled brief', () => {
    rewrite((snapshot) => {
      snapshot.currentNodeId = 'brief-reviewer-node';
      snapshot.escalatePause = true;
      const artifacts = snapshot.artifacts as Record<string, unknown>;
      artifacts.chapter_brief = {};
      artifacts.plan_review = {
        verdict: 'escalate',
        summary: '需作者裁决',
        findings: [
          { dimension: 'writability', severity: 'hard', grounding: 'goal', note: '补充行动' },
        ],
      };
    });
    expect(
      readCurrentChapterReviewState({ projectPath: project, sessionId: parent }),
    ).toMatchObject({ review: null, unavailable: { runId: currentRun } });
  });
  it.each([
    undefined,
    {},
    { verdict: '', summary: '', dimensions: [], reasons: [] },
    { verdict: 'pass', summary: 'Missing typed dimensions' },
    {
      verdict: 'pass',
      summary: 'Malformed findings',
      dimensions: [{ name: 'logic', findings: [{}] }],
      reasons: [],
    },
    { verdict: 'pass', summary: 'Malformed reasons', dimensions: [], reasons: 'not an array' },
  ])('rejects a missing or malformed persisted final audit: %j', (audit) => {
    rewrite((snapshot) => {
      snapshot.currentNodeId = 'route-agent';
      const artifacts = snapshot.artifacts as Record<string, unknown>;
      delete artifacts.chapter_accept;
      artifacts['review.latest'] = audit;
    });
    const before = facts();
    expect(
      readCurrentChapterReviewState({ projectPath: project, sessionId: parent }),
    ).toMatchObject({ review: null, unavailable: { runId: currentRun } });
    expect(facts()).toEqual(before);
  });
  it.each(['plan', 'reader'] as const)(
    'restores actual %s escalation after out-of-band author redo and host close',
    async (family) => {
      const own = mkdtempSync(join(tmpdir(), 'current-escalation-'));
      escalationProjects.push(own);
      allowPath(own);
      writeValidProject(own, 'Owned escalation');
      const planFinding = {
        dimension: 'info-gap-control',
        severity: 'hard',
        grounding: 'chapterBrief.goal',
        note: '保留后场揭露',
      };
      const readerFinding = {
        severity: 'warn',
        quote: '主角终于抵达 B 城。',
        location: '开场',
        explanation: '保留后场揭露',
        attribution: 'planning_blind',
      };
      const generate: GenerateFn = async (messages, system, tools, signal) => {
        if (system.includes('规划审核'))
          return {
            finishReason: 'stop',
            content: JSON.stringify({
              verdict: family === 'plan' ? 'escalate' : 'pass',
              summary: '请作者逐项确认',
              findings: family === 'plan' ? [planFinding] : [],
            }),
          };
        if (system.includes('路由判决'))
          return {
            finishReason: 'stop',
            content: JSON.stringify({ decision: 'escalate_user', reason: '需作者裁决' }),
          };
        if (system.includes('Reader-Audit'))
          return {
            finishReason: 'stop',
            content: JSON.stringify({
              verdict: 'escalate',
              summary: '需作者裁决',
              dimensions: [{ name: 'logic', score: 3, findings: [readerFinding] }],
            }),
          };
        return response(messages, system, tools, signal);
      };
      const fixture = await openDurableNativeWorkflow(own, generate);
      let id = '',
        newRun = '',
        oldRun = '';
      try {
        id = fixture.runtime.createSession({ agentName: 'creative-director', projectPath: own }).id;
        const attached = await fixture.host.ports.runNativeTurn(
          {
            projectPath: own,
            sessionId: id,
            requestId: 'owned-escalation-session',
            modelRef: { keyId: 'durable-chapter-fixture', modelId: 'bounded-chapter' },
            userContent: 'Owned primary session',
            permissionMode: 'suggest',
            tools: [],
            maxRounds: 1,
            abort: new AbortController().signal,
            onEvent: () => undefined,
          },
          async () => {
            throw new Error('Primary attachment has no tools');
          },
        );
        expect(attached.status).toBe('completed');
        const artifacts = {
          scene_graph: { nodes: [{ id: 's1', episodeId: 'ep1' }] },
          chapter_brief_input: { episodeId: 'ep1', brief: { goal: '保留后场揭露' } },
          settings_context: 'Frozen',
          promise_registry: { promises: [], beats: [], version: 0 },
        };
        await fixture.prepare(id, artifacts);
        const first = await fixture.runtime.runChapterChain(id, artifacts, {
          mode: { pauseStages: [], escalateMode: 'ask' },
        });
        expect(first, JSON.stringify(first)).toMatchObject({
          status: 'paused',
          escalatePause: true,
        });
        oldRun = first.runId!;
        await fixture.runtime.claimChapterSnapshotForResume(id, own, oldRun);
        const nodeId = family === 'plan' ? 'brief-compiler-node' : 'draft-writer-agent';
        const second = await fixture.runtime.runChapterChain(
          id,
          {},
          {
            resume: { fromSnapshot: true, redoFrom: nodeId },
            redo: {
              nodeId,
              feedback: '按作者逐项意见重编',
              ...(family === 'plan'
                ? { loopNodes: ['brief-compiler-node', 'brief-reviewer-node'] }
                : {}),
            },
            mode: { pauseStages: [], escalateMode: 'ask' },
          },
        );
        expect(second, JSON.stringify(second)).toMatchObject({
          status: 'paused',
          escalatePause: true,
        });
        newRun = second.runId!;
        expect(newRun).not.toBe(oldRun);
        expect(
          fixture.runtime
            .getSession(id)
            ?.messages.flatMap((message) => message.toolResults ?? [])
            .filter((result) => result.toolName === 'write_chapter'),
        ).toEqual([]);
      } finally {
        await fixture.close();
        evictSession(id);
        closeDb(own);
      }
      try {
        const db = new Database(join(own, '.closure/runtime/pi-durable.sqlite'), {
          readonly: true,
        });
        const tables = [
          'closure_pi_chapter_current',
          'closure_pi_chapter_checkpoints',
          'closure_pi_attempts',
          'closure_pi_authority',
        ];
        try {
          const before = tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all());
          const restored = readCurrentChapterReview({ projectPath: own, sessionId: id });
          expect(restored).toMatchObject({
            runId: newRun,
            chapterId: 'chapter-1',
            summary: {
              runId: newRun,
              escalatePause: true,
              ...(family === 'plan'
                ? { planEscalate: { loopLabel: 'plan', findings: [planFinding] } }
                : {
                    routeDecision: { decision: 'escalate_user' },
                    escalateFindings: [readerFinding],
                  }),
            },
          });
          expect(restored?.summary).not.toHaveProperty('pausedStage');
          expect(tables.map((table) => db.prepare(`SELECT * FROM ${table}`).all())).toEqual(before);
        } finally {
          db.close();
        }
      } finally {
        revokePath(own);
        closeDb(own);
        rmBestEffort(own);
      }
    },
  );
  it.each(['unknown-family', 'empty-plan', 'malformed-plan', 'empty-reader', 'malformed-reader'])(
    'refuses %s escalation instead of a generic continue',
    (kind) => {
      rewrite((snapshot) => {
        snapshot.escalatePause = true;
        snapshot.currentNodeId = kind.includes('reader') ? 'route-agent' : 'brief-reviewer-node';
        const artifacts = snapshot.artifacts as Record<string, unknown>;
        delete artifacts.chapter_accept;
        if (kind.includes('reader')) {
          artifacts.route_decision = { decision: 'escalate_user', reason: 'Current only' };
          artifacts['review.latest'] = {
            dimensions: [
              {
                findings:
                  kind === 'empty-reader'
                    ? []
                    : [{ severity: 'warn', quote: '', location: 'x', explanation: 'x' }],
              },
            ],
          };
        } else
          artifacts.plan_review = {
            verdict: kind === 'unknown-family' ? 'unknown' : 'escalate',
            summary: 'Current only',
            findings:
              kind === 'empty-plan'
                ? []
                : [{ dimension: '', severity: 'hard', grounding: '', note: '' }],
          };
      });
      expect(readCurrentChapterReview({ projectPath: project, sessionId: parent })).toBeNull();
    },
  );
  it.each(['running', 'consumed', 'terminal'])(
    'refuses %s current pointers without reconciling them',
    (status) => {
      edit((db) => {
        db.prepare('UPDATE closure_pi_chapter_current SET status=?').run(status);
      });
      const before = facts();
      expect(readCurrentChapterReview({ projectPath: project, sessionId: parent })).toBeNull();
      expect(facts()).toEqual(before);
    },
  );
  it.each(['aborted', 'completed', 'error', 'blocked'])(
    'refuses a %s immutable snapshot even if the pointer says paused',
    (status) => {
      rewrite((snapshot) => {
        snapshot.status = status;
      });
      expect(readCurrentChapterReview({ projectPath: project, sessionId: parent })).toBeNull();
    },
  );
  it.each([
    'hash',
    'version-hash',
    'missing-version',
    'claimed',
    'foreign-run',
    'foreign-parent',
    'cancelled',
    'binding',
    'malformed-feedback',
    'unknown-node',
    'empty-payload',
  ])('fails closed for %s without stale review leakage', (kind) => {
    if (kind === 'malformed-feedback' || kind === 'unknown-node' || kind === 'empty-payload')
      rewrite((snapshot) => {
        const artifacts = snapshot.artifacts as Record<string, unknown>;
        if (kind === 'malformed-feedback') {
          artifacts.research_brief = { suspended: { ...suspension, rounds: -1 } };
          delete artifacts['draft.initial'];
        } else if (kind === 'unknown-node') snapshot.currentNodeId = 'fake-draft-writer-agent';
        else delete artifacts['draft.initial'];
      });
    else
      edit((db) => {
        if (kind === 'hash')
          db.prepare('UPDATE closure_pi_chapter_current SET snapshot_hash=?').run('0'.repeat(64));
        if (kind === 'version-hash')
          db.prepare(
            'UPDATE closure_pi_chapter_checkpoints SET snapshot_hash=? WHERE run_id=?',
          ).run('0'.repeat(64), currentRun);
        if (kind === 'missing-version')
          db.prepare('DELETE FROM closure_pi_chapter_checkpoints WHERE run_id=?').run(currentRun);
        if (kind === 'claimed')
          db.prepare("UPDATE closure_pi_chapter_current SET claim_id='foreign-claim'").run();
        if (kind === 'foreign-run')
          db.prepare("UPDATE closure_pi_chapter_current SET run_id='foreign'").run();
        if (kind === 'foreign-parent')
          db.prepare("UPDATE closure_pi_chapter_current SET parent_session_id='foreign'").run();
        if (kind === 'cancelled') db.prepare('UPDATE closure_pi_authority SET cancelled=1').run();
        if (kind === 'binding')
          db.prepare("UPDATE closure_pi_bindings SET binding_json='{}'").run();
      });
    const before = facts();
    expect(readCurrentChapterReview({ projectPath: project, sessionId: parent })).toBeNull();
    expect(facts()).toEqual(before);
  });
  it('does not open or migrate a missing generic direct-chain database', () => {
    const direct = join(project, 'direct');
    mkdirSync(direct);
    writeFileSync(join(direct, 'project.yaml'), '{}');
    expect(readCurrentChapterReview({ projectPath: direct, sessionId: parent })).toBeNull();
    expect(readCurrentChapterReviewState({ projectPath: direct, sessionId: parent })).toEqual({
      review: null,
      unavailable: null,
    });
  });
  it('distinguishes a proven current native display failure from an inapplicable direct-chain read', () => {
    edit((db) => {
      db.prepare('DELETE FROM closure_pi_chapter_checkpoints WHERE run_id=?').run(currentRun);
    });
    const before = facts();
    expect(readCurrentChapterReviewState({ projectPath: project, sessionId: parent })).toEqual({
      review: null,
      unavailable: {
        projectPath: project,
        sessionId: parent,
        runId: currentRun,
        unavailableReason: 'checkpoint-unavailable',
      },
    });
    expect(facts()).toEqual(before);
    edit((db) => {
      db.prepare('DELETE FROM closure_pi_chapter_current').run();
    });
    expect(readCurrentChapterReviewState({ projectPath: project, sessionId: parent })).toEqual({
      review: null,
      unavailable: null,
    });
  });
  it.each([true, false])(
    'retains a missing project document as unavailable only with a proven native pointer (%s)',
    (hasPointer) => {
      if (!hasPointer)
        edit((db) => {
          db.prepare('DELETE FROM closure_pi_chapter_current').run();
        });
      const document = join(project, 'project.yaml');
      const saved = `${document}.owned-test-preimage`;
      renameSync(document, saved);
      try {
        const before = facts();
        const result = readCurrentChapterReviewState({ projectPath: project, sessionId: parent });
        if (hasPointer)
          expect(result).toMatchObject({
            review: null,
            unavailable: {
              projectPath: project,
              sessionId: parent,
              runId: currentRun,
              at: expect.any(Number),
            },
          });
        else expect(result).toEqual({ review: null, unavailable: null });
        expect(facts()).toEqual(before);
      } finally {
        renameSync(saved, document);
      }
    },
  );
  it.each(['missing-version', 'invalid-time'])(
    'preserves the basic unavailable identity without inventing a timestamp: %s',
    (kind) => {
      edit((db) => {
        if (kind === 'missing-version')
          db.prepare('DELETE FROM closure_pi_chapter_checkpoints WHERE run_id=?').run(currentRun);
        else {
          db.prepare(
            'UPDATE closure_pi_chapter_checkpoints SET created_at_ms=-1 WHERE run_id=?',
          ).run(currentRun);
          db.prepare('UPDATE closure_pi_chapter_current SET snapshot_hash=?').run('0'.repeat(64));
        }
      });
      expect(readCurrentChapterReviewState({ projectPath: project, sessionId: parent })).toEqual({
        review: null,
        unavailable: {
          projectPath: project,
          sessionId: parent,
          runId: currentRun,
          unavailableReason: 'checkpoint-unavailable',
        },
      });
    },
  );
  it.each(['missing', 'invalid', 'foreign'])(
    'ignores an unrelated %s path in session mappings and current pointers',
    (kind) => {
      const foreign =
        kind === 'missing'
          ? join(project, 'no-such-owned-project')
          : kind === 'invalid'
            ? 'invalid\0project'
            : tmpdir();
      edit((db) => {
        db.prepare(
          "INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,'session',?,'999999',1)",
        ).run(foreign, parent);
        db.prepare(
          "INSERT INTO closure_pi_chapter_current(project_path,parent_session_id,run_id,revision,snapshot_hash,status) VALUES(?,?,'foreign-run',1,?,'paused')",
        ).run(foreign, parent, '0'.repeat(64));
      });
      const before = facts();
      expect(readCurrentChapterReview({ projectPath: project, sessionId: parent })).toMatchObject({
        runId: currentRun,
      });
      expect(facts()).toEqual(before);
    },
  );
  it.each(['mapping', 'pointer'])('still rejects duplicate valid physical %s scope', (kind) => {
    edit((db) => {
      const alias = `${project}/.`;
      if (kind === 'mapping')
        db.prepare(
          "INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms) VALUES(?,'session',?,'999999',1)",
        ).run(alias, parent);
      else
        db.prepare(
          "INSERT INTO closure_pi_chapter_current(project_path,parent_session_id,run_id,revision,snapshot_hash,status) VALUES(?,?,'duplicate-run',1,?,'paused')",
        ).run(alias, parent, '0'.repeat(64));
    });
    expect(readCurrentChapterReview({ projectPath: project, sessionId: parent })).toBeNull();
  });
});

describe('readonly original child-operation source lineage', () => {
  beforeAll(async () => {
    sourceProject = mkdtempSync(join(tmpdir(), 'current-review-child-source-'));
    escalationProjects.push(sourceProject);
    allowPath(sourceProject);
    mkdirSync(join(sourceProject, 'settings'), { recursive: true });
    writeFileSync(
      join(sourceProject, 'settings', 'writing-rules.json'),
      JSON.stringify(PRE_WRITE_READY_WRITING_RULES),
    );
    writeFileSync(
      join(sourceProject, PRE_WRITE_STYLE_MARKDOWN_PATH),
      PRE_WRITE_READY_STYLE_MARKDOWN,
    );
    writeValidProject(sourceProject, 'Owned source project', {
      creative_brief: {
        rawRequirement: 'Verify the ticket',
        genre: 'urban',
        creative_philosophy: PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
      },
      world_setting: { premise: 'An ordinary station' },
      outline_v2: {
        central_conflict: 'Verify the station ticket before departure',
        main_goal: 'Pass the station checkpoint safely',
        phases: [{ id: 'p1', title: 'Opening', goal: 'Verify the ticket' }],
      },
      asset_cards: [
        withPreWriteReadyProtagonist({
          id: 'traveler',
          type: 'character',
          name: 'Traveler',
          tier: 'core',
          summary: 'An ordinary traveler',
          narrative: { storyFunction: 'protagonist' },
          desireAndBottomline: { coreDesire: 'verify a ticket' },
          personality: { coreTraits: ['careful'] },
        }),
      ],
      scene_graph: {
        nodes: [
          { id: 's1', episodeId: 'ep1', storyTime: 0, presentationOrder: { chapter: 0, pos: 0 } },
        ],
        edges: [],
        lines: [],
      },
      promise_registry: { promises: [], beats: [], version: 0 },
      episode_outlines: [
        {
          id: 'ep1',
          index: 0,
          title: 'Station',
          core_event: 'Traveler verifies the ticket at the checkpoint',
        },
      ],
      novel: {
        chapters: [{ id: 'chapter-1', title: 'Station', sort_order: 0, sections: [] }],
        story_decisions: [],
      },
    });
    // Same normal tool fixture seam as nativeNormalAuthorReplan: the pure world
    // read reports an unregistered synthetic project, with no external store.
    registry.register({
      id: 'build_world_snapshot',
      description: 'Owned absent world',
      parameters: z.object({ projection: z.enum(['state', 'cognition', 'presence']) }),
      execute: async () => ({
        title: 'No synthetic world registration',
        output: '',
        metadata: { ok: false, reason: 'project_not_registered' },
      }),
    });
    const rcChoices = [
      {
        episodeId: 'ep1',
        selection: {
          version: 1 as const,
          hBoundary: 'target-chapter' as const,
          pov: 'author' as const,
          storyTime: 0,
        },
      },
    ];
    const rcParams = { question: 'Read ep1?', readContextChoices: rcChoices };
    const generate: GenerateFn = async (messages, system, tools, signal) => {
      if (system.includes('Owned current-review parent')) {
        const toolResults = messages.filter((m) => m.role === 'tool');
        if (toolResults.length === 0)
          return {
            finishReason: 'tool_use',
            content: '',
            toolCalls: [
              { id: 'current-review-rc', name: 'ask_author', arguments: JSON.stringify(rcParams) },
            ],
          };
        if (toolResults.length === 1)
          return {
            finishReason: 'tool_use',
            content: '',
            toolCalls: [
              {
                id: 'current-review-write',
                name: 'write_chapter',
                arguments:
                  '{"episodeId":"ep1","chapterBrief":{"goal":"Verify the ticket","tone":"plain"}}',
              },
            ],
          };
        return { finishReason: 'stop', content: 'The chapter tool returned its accepted pause.' };
      }
      if (system.includes('你是导演'))
        return {
          finishReason: 'stop',
          content: JSON.stringify({ infoRelease: [], emotion: { points: [] }, atomicEdits: null }),
        };
      return response(messages, system, tools, signal);
    };
    const fixture = await openDurableNativeWorkflow(sourceProject, generate);
    const origRunChain = fixture.runtime.runChapterChain.bind(fixture.runtime);
    fixture.runtime.runChapterChain = (sid, arts, opts) =>
      origRunChain(sid, arts, {
        ...opts,
        mode: { ...(opts?.mode ?? { escalateMode: 'ask' as const }), pauseStages: ['brief'] },
      });
    try {
      sourceParent = fixture.runtime.createSession({
        agentName: 'creative-director',
        projectPath: sourceProject,
      }).id;
      fixture.runtime.setSessionPermissionMode(sourceParent, 'readonly');
      const candidates = fixture.runtime.captureChapterRoleToolCandidates('readonly');
      const roles: Record<string, PiNativeOperationRoleConfig> = {};
      for (const slot of [
        'dispatch',
        'plan-review',
        'writer-draft',
        'writer-selfcheck',
        'review-judge',
        'multi-review',
        'revision-guard',
        'route-judge',
        'extraction',
      ] as const)
        roles[slot] = {
          slot,
          toolCandidates: candidates[slot] ?? [],
          permissionMode: 'readonly',
          maxRounds: 30,
        };
      roles.director = {
        slot: 'dispatch',
        toolCandidates: candidates.director,
        permissionMode: 'readonly',
        maxRounds: 30,
      };
      roles['chain-mutation'] = {
        slot: 'writer-draft',
        toolCandidates: [],
        permissionMode: 'readonly',
        maxRounds: 1,
      };
      const abort = new AbortController().signal;
      let toolOutput: { output: string; metadata?: Record<string, unknown> } | undefined;
      const result = await fixture.host.ports.runNativeTurn(
        {
          projectPath: sourceProject,
          sessionId: sourceParent,
          requestId: 'owned-current-review-author',
          modelRef: { keyId: 'durable-chapter-fixture', modelId: 'bounded-chapter' },
          systemPrompt: 'Owned current-review parent',
          userContent: 'Write the current chapter',
          operationCapture: captureNativeOperation(
            {
              projectPath: sourceProject,
              roles,
              runPlan: { planId: 'owned-current-review-source' },
            },
            () => ({ ceilingTokens: 1_000_000 }),
          ),
          permissionMode: 'readonly',
          maxRounds: 4,
          abort,
          onEvent: () => undefined,
          tools: [
            {
              id: 'ask_author',
              description: 'Select reading scope',
              parametersJson: { type: 'object' },
            },
            {
              id: 'write_chapter',
              description: 'Actual chapter tool',
              parametersJson: {
                type: 'object',
                properties: { episodeId: { type: 'string' }, chapterBrief: { type: 'object' } },
                required: ['episodeId'],
              },
            },
          ],
        },
        async (call) => {
          const op = {
            projectPath: sourceProject,
            sessionId: sourceParent,
            originalRequestId: 'owned-current-review-author',
          };
          const occ = {
            kind: 'live-tool' as const,
            sourceMessageId: call.sourceMessageId!,
            callId: call.callId,
            callIndex: call.callIndex!,
            toolName: call.toolName,
          };
          if (call.toolName === 'ask_author') {
            const rcQ = await fixture.host.ports.publishNativeReadContextQuestion!({
              operation: op,
              toolOccurrence: occ,
              params: call.args,
              questionId: 'read-context:current-review',
              choices: rcChoices,
            });
            const answer = {
              kind: 'candidate' as const,
              index: 0,
              text: rcQ.candidates[0].headline,
            };
            await fixture.host.ports.answerNativeReadContextQuestion!({
              projectPath: sourceProject,
              sessionId: sourceParent,
              ref: rcQ.ref,
              answer,
            });
            return { output: 'Selected ep1 read context', metadata: { authorAnswer: answer } };
          }
          const output = await writeChapterTool.execute(
            { episodeId: 'ep1', chapterBrief: { goal: 'Verify the ticket', tone: 'plain' } },
            {
              projectPath: sourceProject,
              sessionId: sourceParent,
              skillExecutor: fixture.runtime,
              abort,
              nativeTurnReference: {
                sessionId: sourceParent,
                originalRequestId: 'owned-current-review-author',
                toolOccurrence: occ,
              },
            },
          );
          toolOutput = output;
          return { output: output.output, metadata: output.metadata };
        },
      );
      expect(result.status, JSON.stringify(result)).toBe('completed');
      expect(toolOutput?.output, JSON.stringify(toolOutput)).toContain('paused');
    } finally {
      await fixture.close();
      evictSession(sourceParent);
      closeDb(sourceProject);
    }
    sourceFile = join(sourceProject, '.closure/runtime/pi-durable.sqlite');
    sourceBaseline = readFileSync(sourceFile);
    const db = new Database(sourceFile, { readonly: true });
    try {
      const row = db
        .prepare(
          'SELECT v.operation_json,c.run_id FROM closure_pi_chapter_current c JOIN closure_pi_chapter_checkpoints v ON v.project_path=c.project_path AND v.parent_session_id=c.parent_session_id AND v.run_id=c.run_id AND v.revision=c.revision WHERE c.parent_session_id=?',
        )
        .get(sourceParent) as { operation_json: string; run_id: string };
      expect(row).toBeDefined();
      sourceRun = row.run_id;
      const operation = JSON.parse(row.operation_json) as PiNativeOperationRef;
      const child = db
        .prepare(
          "SELECT conversation_id,map_kind,parent_business_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind='child'",
        )
        .get(sourceProject, operation.sessionId) as {
        conversation_id: string;
        map_kind: string;
        parent_business_id: string;
      };
      // A real native director child and its actual bound author, not a hand-built
      // paused shape, are prerequisites for every following lineage control.
      expect(child).toMatchObject({ map_kind: 'child', parent_business_id: sourceParent });
      sourceChild = child.conversation_id;
      sourceAncestor = (
        db
          .prepare(
            "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind='session'",
          )
          .get(sourceProject, sourceParent) as { conversation_id: string }
      ).conversation_id;
      const binding = db
        .prepare(
          'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
        )
        .get(sourceChild, operation.originalRequestId) as { binding_json: string };
      const saved = JSON.parse(
        JSON.parse(binding.binding_json).authority.revisions[OPERATION_REVISION],
      );
      expect(saved.parentOperation.operation).toMatchObject({
        sessionId: sourceParent,
        originalRequestId: 'owned-current-review-author',
      });
    } finally {
      db.close();
    }
  });
  const sourceFacts = () => {
    const db = new Database(sourceFile, { readonly: true });
    try {
      return [
        'closure_pi_chapter_current',
        'closure_pi_chapter_checkpoints',
        'closure_pi_authority',
        'closure_pi_bindings',
        'closure_pi_attempts',
        'submissions',
        'entries',
        'tasks',
      ].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
    } finally {
      db.close();
    }
  };
  it('restores the genuine paused child with a completed, uncancelled original author and preserves all facts', () => {
    const before = sourceFacts();
    expect(
      readCurrentChapterReview({ projectPath: sourceProject, sessionId: sourceParent }),
    ).toMatchObject({ runId: sourceRun, summary: { pausedStage: 'brief' } });
    expect(sourceFacts()).toEqual(before);
  });
  it('returns clean absence without unavailable marker while parent write_chapter tool is still actively in flight', () => {
    const db = new Database(sourceFile);
    try {
      const toolRow = db
        .prepare(
          "SELECT id,record FROM tasks WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.tool' AND json_extract(record,'$.input.callId')='current-review-write'",
        )
        .get(Number(sourceAncestor)) as { id: number; record: string };
      const toolTask = JSON.parse(toolRow.record);
      toolTask.abortRequested = false;
      toolTask.state = { status: 'running' };
      db.prepare('UPDATE tasks SET record=? WHERE id=?').run(JSON.stringify(toolTask), toolRow.id);

      const genIds = new Set<number>([toolTask.owner as number]);
      const subRow = db
        .prepare('SELECT record FROM submissions WHERE conversation_id=? AND request_id=?')
        .get(Number(sourceAncestor), 'owned-current-review-author') as {
        record: string;
      };
      const answer = db
        .prepare('SELECT record FROM entries WHERE id=?')
        .get(JSON.parse(subRow.record).answer) as { record: string };
      genIds.add(JSON.parse(answer.record).byTaskId);
      for (const genId of genIds) {
        const genTask = JSON.parse(
          (db.prepare('SELECT record FROM tasks WHERE id=?').get(genId) as { record: string })
            .record,
        );
        genTask.abortRequested = false;
        genTask.state = { status: 'waiting' };
        db.prepare('UPDATE tasks SET record=? WHERE id=?').run(JSON.stringify(genTask), genId);
      }
    } finally {
      db.close();
    }
    const before = sourceFacts();
    expect(
      readCurrentChapterReviewState({ projectPath: sourceProject, sessionId: sourceParent }),
    ).toEqual({
      review: null,
      unavailable: null,
    });
    expect(sourceFacts()).toEqual(before);
  });
  it.each([
    'cancelled-parent',
    'cancel-history',
    'aborted-parent',
    'aborted-tool',
    'missing-request',
    'missing-child-request',
    'corrupt-parent-binding',
    'missing-parent-authority',
    'wrong-actor',
    'cyclic-source',
  ] as const)('refuses the genuine child when its exact original source is %s', (kind) => {
    const db = new Database(sourceFile);
    try {
      if (kind === 'cancelled-parent')
        db.prepare(
          "UPDATE closure_pi_authority SET cancelled=1 WHERE scope='conversation' AND scope_id=?",
        ).run(sourceAncestor);
      if (kind === 'cancel-history')
        db.prepare(
          "UPDATE closure_pi_authority SET cancelled=0,cancel_generation=cancel_generation+1 WHERE scope='conversation' AND scope_id=?",
        ).run(sourceAncestor);
      if (kind === 'missing-parent-authority')
        db.prepare(
          "DELETE FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
        ).run(sourceAncestor);
      if (kind === 'wrong-actor')
        db.prepare(
          "UPDATE closure_pi_authority SET actor='foreign-actor' WHERE scope='conversation' AND scope_id=?",
        ).run(sourceAncestor);
      if (kind === 'corrupt-parent-binding')
        db.prepare("UPDATE closure_pi_bindings SET binding_json='{' WHERE conversation_id=?").run(
          sourceAncestor,
        );
      if (kind === 'missing-request')
        db.prepare('DELETE FROM submissions WHERE conversation_id=? AND request_id=?').run(
          Number(sourceAncestor),
          'owned-current-review-author',
        );
      if (kind === 'missing-child-request')
        db.prepare('DELETE FROM submissions WHERE conversation_id=?').run(Number(sourceChild));
      if (kind === 'aborted-tool') {
        const row = db
          .prepare(
            "SELECT id,record FROM tasks WHERE conversation_id=? AND json_extract(record,'$.kind')='pi.tool' AND json_extract(record,'$.input.callId')='current-review-write'",
          )
          .get(Number(sourceAncestor)) as { id: number; record: string };
        const task = JSON.parse(row.record);
        task.abortRequested = true;
        task.state.outcome.status = 'aborted';
        db.prepare('UPDATE tasks SET record=? WHERE id=?').run(JSON.stringify(task), row.id);
      }
      if (kind === 'aborted-parent') {
        const row = db
          .prepare('SELECT record FROM submissions WHERE conversation_id=? AND request_id=?')
          .get(Number(sourceAncestor), 'owned-current-review-author') as {
          record: string;
        };
        const answer = db
          .prepare('SELECT record FROM entries WHERE id=?')
          .get(JSON.parse(row.record).answer) as { record: string };
        const id = JSON.parse(answer.record).byTaskId;
        const task = JSON.parse(
          (db.prepare('SELECT record FROM tasks WHERE id=?').get(id) as { record: string }).record,
        );
        task.abortRequested = true;
        task.state.outcome.status = 'aborted';
        db.prepare('UPDATE tasks SET record=? WHERE id=?').run(JSON.stringify(task), id);
      }
      if (kind === 'cyclic-source') {
        const row = db
          .prepare(
            'SELECT request_id,binding_json FROM closure_pi_bindings WHERE conversation_id=?',
          )
          .get(sourceAncestor) as { request_id: string; binding_json: string };
        const binding = JSON.parse(row.binding_json);
        const saved = JSON.parse(binding.authority.revisions[OPERATION_REVISION]);
        const childBinding = JSON.parse(
          (
            db
              .prepare('SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=?')
              .get(sourceChild) as { binding_json: string }
          ).binding_json,
        );
        const child = JSON.parse(childBinding.authority.revisions[OPERATION_REVISION]);
        const operation = {
          projectPath: sourceProject,
          sessionId: child.sessionId,
          originalRequestId: child.originalRequestId,
        };
        saved.parentOperation = { operation, role: 'director' };
        delete saved.parentLineage;
        binding.authority.revisions[OPERATION_REVISION] = JSON.stringify(saved);
        binding.authority.revisions['closure.operation-origin'] = JSON.stringify({
          kind: 'operation',
          operation,
          role: 'director',
        });
        db.prepare(
          'UPDATE closure_pi_bindings SET binding_json=? WHERE conversation_id=? AND request_id=?',
        ).run(JSON.stringify(binding), sourceAncestor, row.request_id);
        db.prepare(
          "UPDATE closure_pi_session_map SET parent_business_id=? WHERE project_path=? AND business_id=? AND map_kind='session'",
        ).run(child.sessionId, sourceProject, sourceParent);
      }
    } finally {
      db.close();
    }
    const before = sourceFacts();
    expect(
      readCurrentChapterReviewState({ projectPath: sourceProject, sessionId: sourceParent }),
    ).toMatchObject({
      review: null,
      unavailable: { projectPath: sourceProject, sessionId: sourceParent, runId: sourceRun },
    });
    expect(sourceFacts()).toEqual(before);
  });
});
