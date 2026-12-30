import { describe, expect, it } from 'vitest';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  executeFinalResumeAcceptLanding,
  isVerifiedFinalReviewPauseSnapshot,
  matchesClaimedFinalReviewCandidate,
  normalizeAutoCreatedChapterContent,
  resolveResumeChapterAutoCreatePlan,
  verifyAcceptCandidateOrigin,
  withClaimedFinalReviewResumeProof,
  withVerifiedAuthorFinalAcceptEdit,
} from '../../main/ipc/chapterResumeFinalAcceptHelper';

const ENHANCED_DRAFT =
  '---\norder: 1\n---\n\n# 第02章\n\n夜袭渡口的火光照亮河岸，长机强启超载压向北侧石拱桥。';

describe('chapterResumeFinalAcceptHelper Fail-Closed invariants', () => {
  it('deduplicates enhanced frontmatter/heading, rejects forged plan title, and validates target/decisions/content/proof', async () => {
    const plan = { stem: '第02章', episodeIndex: 1, title: '第02章' };
    const normalized = normalizeAutoCreatedChapterContent(plan, ENHANCED_DRAFT);
    expect((normalized.match(/^---$/gm) ?? []).length).toBe(2);
    expect((normalized.match(/^# 第02章$/gm) ?? []).length).toBe(1);
    expect(normalized).toContain('夜袭渡口的火光照亮河岸');

    // P1-1: forged title suffix in chapter_creation_plan is rejected.
    const planRes = resolveResumeChapterAutoCreatePlan({
      episodeId: 'ep-2',
      episodeOutlines: [
        { id: 'ep-1', index: 0 },
        { id: 'ep-2', index: 1 },
      ],
      novelChapters: [{ id: '第01章', sort_order: 0, episodeRefs: ['ep-1'] }],
      requestedChapterId: '第02章-evil',
      snapshotArtifacts: {
        chapter_creation_plan: { stem: '第02章-evil', episodeIndex: 1, title: 'evil' },
      },
    });
    expect(planRes.createPlan).toBeUndefined();

    // Dual compatibility: legacy checkpoint (title === stem) and new checkpoint (title === outline title)
    // both pass when stem and episodeIndex match; forged arbitrary title still fails closed.
    const outlinedEpisodes = [
      { id: 'ep-1', index: 0, title: '开篇' },
      { id: 'ep-2', index: 1, title: '不疼的手指' },
    ];
    const novelCh1 = [{ id: '第01章', sort_order: 0, episodeRefs: ['ep-1'] }];
    expect(
      resolveResumeChapterAutoCreatePlan({
        episodeId: 'ep-2',
        episodeOutlines: outlinedEpisodes,
        novelChapters: novelCh1,
        snapshotArtifacts: {
          chapter_creation_plan: { stem: '第02章', episodeIndex: 1, title: '第02章' },
        },
      }).createPlan,
    ).toEqual({ stem: '第02章', episodeIndex: 1, title: '第02章' });
    expect(
      resolveResumeChapterAutoCreatePlan({
        episodeId: 'ep-2',
        episodeOutlines: outlinedEpisodes,
        novelChapters: novelCh1,
        snapshotArtifacts: {
          chapter_creation_plan: { stem: '第02章', episodeIndex: 1, title: '不疼的手指' },
        },
      }).createPlan,
    ).toEqual({ stem: '第02章', episodeIndex: 1, title: '不疼的手指' });
    expect(
      resolveResumeChapterAutoCreatePlan({
        episodeId: 'ep-2',
        episodeOutlines: outlinedEpisodes,
        novelChapters: novelCh1,
        snapshotArtifacts: {
          chapter_creation_plan: { stem: '第02章', episodeIndex: 1, title: '篡改标题' },
        },
      }).createPlan,
    ).toEqual({ stem: '第02章', episodeIndex: 1, title: '不疼的手指' });

    const baseSnap = {
      runId: 'run-1',
      status: 'paused',
      currentNodeId: 'route-agent',
      artifacts: {
        chapter_brief_input: { episodeId: 'ep-2' },
        route_decision: { decision: 'accept_as_truth', reason: 'ok' },
        native_chain_execution: { nodes: { 'route-agent': { completed: true } } },
        'draft.initial': { text: '正文原文' },
      },
    };
    const baseCandidate = {
      chapterId: '第02章',
      runId: 'run-1',
      candidate: { title: '第02章', content: '正文原文' },
    };

    // P0-2: missing target proof when createPlan is undefined -> false.
    expect(
      matchesClaimedFinalReviewCandidate({
        snapshot: baseSnap,
        candidate: baseCandidate,
        projectPath: '/proj',
        sessionId: 's1',
      }),
    ).toBe(false);

    const targetedSnap = {
      ...baseSnap,
      artifacts: { ...baseSnap.artifacts, target_chapter_id: '第02章' },
    };
    expect(
      matchesClaimedFinalReviewCandidate({
        snapshot: targetedSnap,
        candidate: baseCandidate,
        projectPath: '/proj',
        sessionId: 's1',
      }),
    ).toBe(true);

    // P0-2: arbitrary injected storyDecisions -> false.
    expect(
      matchesClaimedFinalReviewCandidate({
        snapshot: targetedSnap,
        candidate: {
          ...baseCandidate,
          storyDecisions: [
            {
              id: 'injected',
              summary: 'evil',
              reason: 'evil',
              alternatives: [],
              risk: 'high',
              status: 'decided',
              source: 'accept_as_truth',
              landingState: 'x',
              relatedEpisodeId: 'ep-2',
              createdAt: '2026-12-30T00:00:00Z',
            },
          ],
        },
        projectPath: '/proj',
        sessionId: 's1',
      }),
    ).toBe(false);

    // P0-2: unverified arbitrary content mutation -> false; authenticated author edit -> true.
    const editedCandidate = {
      ...baseCandidate,
      candidate: { title: '第02章', content: '作者修改后的正文' },
    };
    expect(
      matchesClaimedFinalReviewCandidate({
        snapshot: targetedSnap,
        candidate: editedCandidate,
        projectPath: '/proj',
        sessionId: 's1',
      }),
    ).toBe(false);
    const verifiedEditOk = await withVerifiedAuthorFinalAcceptEdit(
      { projectPath: '/proj', sessionId: 's1', runId: 'run-1', editedDraft: '作者修改后的正文' },
      async () =>
        matchesClaimedFinalReviewCandidate({
          snapshot: targetedSnap,
          candidate: editedCandidate,
          projectPath: '/proj',
          sessionId: 's1',
        }),
    );
    expect(verifiedEditOk).toBe(true);

    // P0-2: verifyAcceptCandidateOrigin rejects unclaimed paused checkpoint (no host consumed proof)
    // and mismatched proof, admitting only when exact host-minted consumed proof matches checkpoint.ref.
    const cpRef = {
      projectPath: '/proj',
      parentSessionId: 's1',
      runId: 'run-1',
      revision: 3,
      snapshotHash: 'a'.repeat(64),
    };
    const cpOp = { projectPath: '/proj', sessionId: 'child-1', originalRequestId: 'child:1' };
    const originInput = {
      manual: undefined,
      nativeTurnReference: undefined,
      original: {
        toolOccurrence: { toolName: 'write_chapter' },
        operation: { sessionId: 's1', projectPath: '/proj' },
      },
      params: {},
      sessionId: 's1',
      projectPath: '/proj',
      checkpoint: { ref: cpRef, operation: cpOp, snapshot: targetedSnap },
      candidate: baseCandidate,
    };
    expect(() => verifyAcceptCandidateOrigin(originInput)).toThrow(
      'native-chapter-operation:ordinary-original-mismatch',
    );
    await expect(
      withClaimedFinalReviewResumeProof(
        {
          runId: 'run-1',
          revision: 2,
          snapshotHash: cpRef.snapshotHash,
          operationHash: nativeSourceHash(cpOp),
        },
        async () => verifyAcceptCandidateOrigin(originInput),
      ),
    ).rejects.toThrow('native-chapter-operation:ordinary-original-mismatch');
    const admitted = await withClaimedFinalReviewResumeProof(
      {
        runId: 'run-1',
        revision: 3,
        snapshotHash: cpRef.snapshotHash,
        operationHash: nativeSourceHash(cpOp),
      },
      async () => verifyAcceptCandidateOrigin(originInput),
    );
    expect(admitted).toEqual({ finalReviewResume: true });

    // P2-1: compact-chain 'route-decide' pause checks execution.nodes['route-decide'].
    const compactSnap = {
      ...targetedSnap,
      currentNodeId: 'route-decide',
      artifacts: {
        ...targetedSnap.artifacts,
        native_chain_execution: { nodes: { 'route-decide': { completed: true } } },
      },
    };
    expect(isVerifiedFinalReviewPauseSnapshot(compactSnap)).toBe(true);
    expect(
      isVerifiedFinalReviewPauseSnapshot({
        ...compactSnap,
        artifacts: {
          ...compactSnap.artifacts,
          native_chain_execution: { nodes: { 'route-agent': { completed: true } } },
        },
      }),
    ).toBe(false);

    // P2-2: reject unexpected summary, mismatched wordCount, and mismatched title when !createPlan.
    const titledSnap = {
      ...targetedSnap,
      artifacts: {
        ...targetedSnap.artifacts,
        'draft.initial': { title: '第02章', text: '正文原文', wordCount: 1200 },
      },
    };
    expect(
      matchesClaimedFinalReviewCandidate({
        snapshot: titledSnap,
        candidate: {
          ...baseCandidate,
          candidate: { title: '第02章', content: '正文原文', summary: 'injected' },
        },
        projectPath: '/proj',
        sessionId: 's1',
      }),
    ).toBe(false);
    expect(
      matchesClaimedFinalReviewCandidate({
        snapshot: titledSnap,
        candidate: {
          ...baseCandidate,
          candidate: { title: '第02章', content: '正文原文', wordCount: 9999 },
        },
        projectPath: '/proj',
        sessionId: 's1',
      }),
    ).toBe(false);
    expect(
      matchesClaimedFinalReviewCandidate({
        snapshot: titledSnap,
        candidate: {
          ...baseCandidate,
          candidate: { title: '篡改标题', content: '正文原文', wordCount: 1200 },
        },
        projectPath: '/proj',
        sessionId: 's1',
      }),
    ).toBe(false);

    // P1-2: executeFinalResumeAcceptLanding notifies onLanded BEFORE persistRunning() throws.
    let landedNotified: { acceptResult: unknown; landedChapterId: string } | undefined;
    const snapForPersistErr = {
      runId: 'run-1',
      artifacts: { 'draft.initial': { title: '第02章', text: '正文原文' } } as Record<
        string,
        unknown
      >,
    };
    await expect(
      executeFinalResumeAcceptLanding({
        projectPath: '/proj',
        sessionId: 's1',
        snap: snapForPersistErr,
        applyEditedDraft: (a) => a,
        onAccept: () => baseCandidate,
        acceptCandidate: async () => ({
          output: 'ok',
          metadata: { type: 'workbench-chapter-landed', applied: true },
        }),
        onLanded: (info) => {
          landedNotified = info;
        },
        persistRunning: async () => {
          throw new Error('simulated-sqlite-persist-error');
        },
      }),
    ).rejects.toThrow('simulated-sqlite-persist-error');
    expect(landedNotified).toEqual({
      acceptResult: baseCandidate,
      landedChapterId: '第02章',
    });
    expect(snapForPersistErr.artifacts.chapter_accept).toEqual(baseCandidate);
    expect(snapForPersistErr.artifacts.native_manual_pre_extraction_landing).toMatchObject({
      candidate: baseCandidate,
      result: { metadata: { type: 'workbench-chapter-landed', applied: true } },
    });
  });
});
