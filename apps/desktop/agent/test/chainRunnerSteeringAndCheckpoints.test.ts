import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  projectFiveSignalAuditSummary,
  runChapterChainInputSchema,
  type ChainNodeArtifactSummary,
  type RunChapterChainSummary,
} from '@closure/shared-contracts';
import {
  decideCheckpointPause,
  deriveCheckpointPolicy,
  type ChainNodeDef,
  type RunChainDeps,
  type RunSnapshot,
} from '../src/contracts/run';
import { createBriefCompilerNode } from '../src/nodes/brief-compiler-node';
import { withNodeArtifact } from '../src/nodes/chain-node-artifact';
import { createRevisionOptimizerNode } from '../src/nodes/revision-optimizer-node';
import { currentChainNodeScope } from '../src/runtime/chainNodeScope';
import {
  createSessionSteeringDrainer,
  MID_RUN_STEERING_DIRECTIVES_KEY,
  NATIVE_CHAIN_EXECUTION_KEY,
  runChain,
  runWithChainSteeringDrainer,
  summarizeRunSnapshot,
  type MidRunSteeringDirectiveEntry,
} from '../src/runtime/chainRunner';
import {
  consumeChainSteeringDirectivesForNode,
  getDefaultRunSteeringManager,
} from '../src/runtime/runSteering';
import type { SessionPermissionMode } from '../src/runtime/toolPolicy';
import { writeChapterParams } from '../src/tool/writeChapter/paramsAndProjectInput';

const makeDeps = (projectPath = '/tmp/wave28-project'): RunChainDeps => ({
  generate: vi.fn(async () => ({ content: '', finishReason: 'stop' })),
  sessionContext: {
    id: 'sess_wave28_child',
    agentName: 'chapter-chain',
    projectPath,
    status: 'idle',
    messages: [],
    children: [],
    createdAt: 1,
    updatedAt: 1,
  },
  signal: new AbortController().signal,
});

const stubNode = (
  id: string,
  stateKey: string,
  artifact: unknown,
  checkpointStage?: ChainNodeDef['checkpointStage'],
): ChainNodeDef => ({
  id,
  ...(checkpointStage ? { checkpointStage } : {}),
  node: {
    contract: null,
    async run() {
      return { stateKey, artifact };
    },
  },
});

const SAMPLE_VERDICT = {
  classification: 'mixed',
  fiveSignals: {
    goalAndObstacleHonor: 'pass',
    polarityTurnDelivered: 'elevated',
    infoGapAndIronyIntact: 'drifted',
    stagingAndBlockingGrounded: 'pass',
    voiceAndProseCalibrationMatch: 'na',
  },
  rationale: 'Polarity turn landed strongly; info gap leaked early.',
  organicElevationHighlights: ['Quiet betrayal beat lands without melodrama'],
  executionDriftBlockers: ['Revealed cipher key two scenes early'],
  sceneCraftFindings: [
    {
      sceneId: 'sc_01',
      dimension: 'info_gap',
      classification: 'execution_drift',
      severity: 'error',
      evidence: 'Guard names the mole out loud',
      quote: '“The quartermaster sold the cipher.”',
      recommendation: 'Keep identity concealed until dock confrontation',
    },
    {
      sceneId: 'sc_02',
      dimension: 'staging',
      classification: 'execution_drift',
      severity: 'warning',
      evidence: 'Static blocking across four exchanges',
      recommendation: 'Anchor dialogue around lantern oil refill',
    },
    {
      sceneId: 'sc_03',
      dimension: 'polarity',
      classification: 'organic_elevation',
      severity: 'info',
      evidence: 'Subtext reversal lands cleanly through gesture',
      excerpt: 'She slid the unsealed envelope back across the table.',
    },
  ],
  recommendedAction: 'revise_draft',
};

describe('Wave 28: fiveSignalAudit & needsVerification artifact projections', () => {
  it('preserves info elevation severity and verbatim quote without masquerading analytical evidence', async () => {
    const emitted: ChainNodeArtifactSummary[] = [];
    const wrappedNode = withNodeArtifact(
      stubNode('multi-review-agent', 'review.latest', {
        verdict: 'revise',
        summary: 'Needs revision',
        dimensions: [],
      }),
      (d) => emitted.push(d.summary),
    );

    await wrappedNode.node.run({
      run: {
        artifacts: {
          screenwriting_prose_audit: { ok: true, degraded: false, verdict: SAMPLE_VERDICT },
        },
      } as never,
      requirement: 'ep1',
    });

    const first = emitted[0];
    expect(first?.kind).toBe('findings');
    if (first?.kind !== 'findings') return;
    expect(first.fiveSignalAudit).toEqual({
      fiveSignals: {
        goal: 'pass',
        polarity: 'elevated',
        infoGap: 'drifted',
        staging: 'pass',
        voice: 'na',
      },
      classification: 'mixed',
      recommendedAction: 'revise_draft',
      organicElevationHighlights: ['Quiet betrayal beat lands without melodrama'],
      executionDriftBlockers: ['Revealed cipher key two scenes early'],
      sceneCraftFindings: [
        {
          sceneId: 'sc_01',
          dimension: 'info_gap',
          severity: 'block',
          summary: 'Guard names the mole out loud',
          quote: '“The quartermaster sold the cipher.”',
          suggestion: 'Keep identity concealed until dock confrontation',
        },
        {
          sceneId: 'sc_02',
          dimension: 'staging',
          severity: 'warn',
          summary: 'Static blocking across four exchanges',
          suggestion: 'Anchor dialogue around lantern oil refill',
        },
        {
          sceneId: 'sc_03',
          dimension: 'polarity',
          severity: 'info',
          summary: 'Subtext reversal lands cleanly through gesture',
          quote: 'She slid the unsealed envelope back across the table.',
        },
      ],
    });
    expect(first.fiveSignalAudit?.sceneCraftFindings[1]?.quote).toBeUndefined();
    expect(projectFiveSignalAuditSummary({ ok: false, verdict: null })).toBeUndefined();

    emitted.length = 0;
    await wrappedNode.node.run({ run: { artifacts: {} } as never, requirement: 'ep1' });
    expect(emitted[0]).toEqual({
      kind: 'findings',
      verdict: 'revise',
      summary: 'Needs revision',
      findings: [],
      total: 0,
    });
  });

  it('projects needsVerification count and bounded items on routeProjector and summarizeRunSnapshot', async () => {
    const authFindings = Array.from({ length: 12 }, (_, idx) => ({
      severity: 'info',
      flag: 'needs-verification',
      subClass: 'Authenticity.history',
      quote: `Historical claim #${idx + 1}`,
      explanation: `Verify date #${idx + 1}`,
    }));
    const reviewArtifact = {
      verdict: 'pass',
      summary: 'Minor fact checks needed',
      dimensions: [
        {
          name: 'authenticity',
          findings: [
            ...authFindings,
            { severity: 'warn', flag: 'needs-verification', quote: 'Ignored non-info' },
          ],
        },
      ],
    };

    const emitted: ChainNodeArtifactSummary[] = [];
    const routeDef = withNodeArtifact(
      stubNode('route-agent', 'route_decision', {
        decision: 'accept_as_truth',
        reason: 'Clean convergence',
      }),
      (d) => emitted.push(d.summary),
    );
    await routeDef.node.run({
      run: { artifacts: { 'review.latest': reviewArtifact } } as never,
      requirement: 'ep1',
    });
    expect(emitted[0]).toMatchObject({
      kind: 'route-decision',
      decision: 'accept_as_truth',
      needsVerificationCount: 12,
    });
    if (emitted[0]?.kind === 'route-decision') {
      expect(emitted[0].needsVerification).toHaveLength(10);
      expect(emitted[0].needsVerification?.[0]).toEqual({
        claim: 'Historical claim #1',
        reason: 'Verify date #1',
        severity: 'info',
        quote: 'Historical claim #1',
      });
    }

    const summary: RunChapterChainSummary = summarizeRunSnapshot({
      runId: 'run-w28',
      status: 'completed',
      currentNodeId: null,
      projectPath: '/tmp/wave28-project',
      completedNodes: ['multi-review-agent', 'route-agent'],
      pendingNodes: [],
      artifacts: {
        'review.latest': reviewArtifact,
        screenwriting_prose_audit: { ok: true, verdict: SAMPLE_VERDICT },
        route_decision: { decision: 'accept_as_truth', reason: 'Clean convergence' },
      },
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
      errors: [],
    });
    expect(summary.needsVerificationTotal).toBe(12);
    expect(summary.needsVerification).toHaveLength(10);
    expect(summary.fiveSignalAudit?.fiveSignals.infoGap).toBe('drifted');
  });
});

describe('Wave 28: checkpointProfile 3-tier autonomy & Zod parity', () => {
  const allModes: SessionPermissionMode[] = [
    'execution',
    'discussion',
    'auto',
    'suggest',
    'readonly',
  ];

  it('enforces escalateMode=ask across all profiles/modes and parses checkpointProfile in both IPC and write_chapter schemas', () => {
    for (const mode of allModes) {
      const execExtra = mode === 'execution' ? { continueLocalRevisions: true } : {};
      expect(deriveCheckpointPolicy(mode)).toEqual({
        pauseStages: [],
        escalateMode: 'ask',
        ...execExtra,
      });
      expect(deriveCheckpointPolicy(mode, 'autonomous').pauseStages).toEqual([]);
      expect(deriveCheckpointPolicy(mode, 'final_review')).toEqual({
        pauseStages: ['final'],
        escalateMode: 'ask',
        ...execExtra,
      });
      expect(deriveCheckpointPolicy(mode, 'brief_and_final')).toEqual({
        pauseStages: ['brief', 'final'],
        escalateMode: 'ask',
        ...execExtra,
      });
    }

    expect(
      runChapterChainInputSchema.safeParse({
        actionId: 'a1',
        projectPath: '/p',
        episodeId: 'ep1',
        checkpointProfile: 'brief_and_final',
      }).success,
    ).toBe(true);
    expect(
      runChapterChainInputSchema.safeParse({
        actionId: 'a1',
        projectPath: '/p',
        episodeId: 'ep1',
        checkpointProfile: 'invalid_profile',
      }).success,
    ).toBe(false);

    const parsedTool = writeChapterParams.safeParse({
      episodeId: 'ep1',
      checkpointProfile: 'final_review',
    });
    expect(parsedTool.success).toBe(true);
    if (parsedTool.success) expect(parsedTool.data.checkpointProfile).toBe('final_review');
    expect(
      writeChapterParams.safeParse({ episodeId: 'ep1', checkpointProfile: 'bad' }).success,
    ).toBe(false);
  });

  it('pauses at brief then final under brief_and_final', async () => {
    const chain: ChainNodeDef[] = [
      stubNode('brief-reviewer-node', 'plan_review', { verdict: 'pass', summary: 'ok' }, 'brief'),
      stubNode(
        'draft-writer-agent',
        'draft.initial',
        { title: 'Ch1', text: 'Body', wordCount: 4 },
        'draft',
      ),
      stubNode(
        'route-agent',
        'route_decision',
        { decision: 'accept_as_truth', reason: 'ok' },
        'final',
      ),
    ];
    const policy = deriveCheckpointPolicy('execution', 'brief_and_final');
    const onCheckpoint = vi.fn(async (stage, snap) => decideCheckpointPause(stage, snap, policy));

    const first = await runChain(
      { chain, initialArtifacts: {}, requirement: 'ep1', onCheckpoint },
      makeDeps(),
    );
    expect(first.status).toBe('paused');
    expect(first.currentNodeId).toBe('brief-reviewer-node');

    const second = await runChain(
      {
        chain,
        initialArtifacts: structuredClone(first.artifacts),
        resumedCompletedNodes: first.completedNodes,
        requirement: 'ep1',
        onCheckpoint,
      },
      makeDeps(),
    );
    expect(second.status).toBe('paused');
    expect(second.currentNodeId).toBe('route-agent');
  });
});

describe('Wave 28: end-to-end Mid-run Steering (outer write_chapter, dedupe, downstream nodes, invariants)', () => {
  const testSessions: string[] = [];
  afterEach(() => {
    const mgr = getDefaultRunSteeringManager();
    for (const sid of testSessions.splice(0)) mgr.clearSession(sid);
  });

  it('drains inside outer write_chapter settlement without self-deadlock while short sub-tools still block, plus dedupe/onConsumed/00000 readonly', async () => {
    const mgr = getDefaultRunSteeringManager();
    const sessionId = 'sess_w28_outer_write_chapter';
    const projectPath = '/tmp/wave28-steering-project';
    testSessions.push(sessionId);

    const consumedCallbacks: string[] = [];
    mgr.beginToolSettlement(sessionId, { longRunningChain: true });
    mgr.enqueue(sessionId, {
      text: 'Keep harbor tension taut',
      projectPath,
      dedupeKey: 'wb:msg-1',
      onConsumed: () => consumedCallbacks.push('wb:msg-1'),
    });
    mgr.enqueue(sessionId, {
      text: 'Keep harbor tension taut',
      projectPath,
      dedupeKey: 'wb:msg-1',
      onConsumed: () => consumedCallbacks.push('wb:msg-1-dup'),
    });
    mgr.enqueue(sessionId, {
      text: 'Cancelled before chain',
      projectPath,
      dedupeKey: 'wb:msg-cancel',
    });
    expect(mgr.cancelByDedupeKey(sessionId, 'wb:msg-cancel', projectPath)).toBe(true);

    // Outer non-chain boundary remains blocked while write_chapter is active.
    expect(mgr.consumeAtSafeBoundary(sessionId, projectPath)).toMatchObject({
      consumed: false,
      reason: 'tool-settlement-in-flight',
    });

    // Nested short sub-tool STILL blocks chain boundary until ended.
    mgr.beginToolSettlement(sessionId);
    let activeDuringChain = false;
    const chain: ChainNodeDef[] = [
      {
        id: 'brief-compiler-node',
        node: {
          contract: null,
          async run() {
            activeDuringChain = mgr.hasActiveChain(sessionId, projectPath);
            mgr.endToolSettlement(sessionId);
            return { stateKey: 'chapter_brief', artifact: { goal: 'g' } };
          },
        },
      },
      stubNode('draft-writer-agent', 'draft.initial', { title: 'Ch1', text: 'ok', wordCount: 2 }),
    ];

    const run = await runWithChainSteeringDrainer(
      createSessionSteeringDrainer(sessionId, projectPath),
      () => runChain({ chain, initialArtifacts: {}, requirement: 'ep1' }, makeDeps(projectPath)),
    );
    mgr.endToolSettlement(sessionId, { longRunningChain: true });

    expect(activeDuringChain).toBe(true);
    expect(mgr.hasActiveChain(sessionId, projectPath)).toBe(false);
    expect(consumedCallbacks).toEqual(['wb:msg-1']);
    const directives = run.artifacts[
      MID_RUN_STEERING_DIRECTIVES_KEY
    ] as MidRunSteeringDirectiveEntry[];
    expect(directives).toHaveLength(1);
    expect(directives[0]).toMatchObject({
      nodeId: 'draft-writer-agent',
      messages: ['Keep harbor tension taut'],
    });
    expect(mgr.peekPending(sessionId, projectPath)).toHaveLength(0);

    // 00000 showcase sandbox stays strictly readonly.
    const sandboxSession = 'sess_w28_sandbox';
    const sandboxPath = '/tmp/projects/00000/demo';
    testSessions.push(sandboxSession);
    mgr.enqueue(sandboxSession, { text: 'Sandbox readonly', projectPath: sandboxPath });
    expect(
      await createSessionSteeringDrainer(sandboxSession, sandboxPath)('draft-writer-agent'),
    ).toEqual([]);
    expect(mgr.peekPending(sandboxSession, sandboxPath)).toHaveLength(1);
  });

  it('injects drained steering into brief-compiler, revision-optimizer prompt, and writer cursor without cross-lap duplication', async () => {
    const projectPath = '/tmp/wave28-downstream-project';
    const artifacts: Record<string, unknown> = {
      chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'Reach the dock before dawn' } },
      scene_graph: { nodes: [], edges: [] },
      [MID_RUN_STEERING_DIRECTIVES_KEY]: [
        {
          nodeId: 'brief-compiler-node',
          messages: ['Emphasize foghorn atmosphere'],
          injectedAt: 100,
        },
      ],
    };
    const baseRun: RunSnapshot = {
      runId: 'r-brief',
      status: 'running',
      currentNodeId: 'brief-compiler-node',
      projectPath,
      completedNodes: [],
      pendingNodes: [],
      artifacts,
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
      errors: [],
    };
    const briefOut = await createBriefCompilerNode().run({ run: baseRun, requirement: 'ep1' });
    const compiledBrief = briefOut.artifact as { recompileHints?: Array<{ note: string }> };
    expect(compiledBrief.recompileHints?.map((h) => h.note).join('\n')).toContain(
      'Emphasize foghorn atmosphere',
    );

    expect(consumeChainSteeringDirectivesForNode(artifacts, 'draft-writer-agent')).toEqual([
      'Emphasize foghorn atmosphere',
    ]);
    expect(consumeChainSteeringDirectivesForNode(artifacts, 'draft-writer-agent')).toEqual([]);

    const promptsSent: string[] = [];
    const generate = vi.fn(async (messages: readonly { content: string }[]) => {
      promptsSent.push(messages[0]?.content ?? '');
      return {
        content: JSON.stringify({
          change: { summary: 'Tighten harbor beat' },
          lockedItems: [],
          rationale: { source: 'audit-finding', note: 'Apply steering' },
          provenance: {
            rawUserInstruction: 'Cut inner monologue by half',
            compilerNote: 'Applied steering',
          },
        }),
        finishReason: 'stop',
      };
    });
    const revArtifacts: Record<string, unknown> = {
      'draft.initial': { text: 'The harbor bell tolled twice across the mist.' },
      'review.latest': {
        verdict: 'revise',
        summary: 'Needs punchier pacing',
        dimensions: [
          { name: 'pacing', findings: [{ severity: 'warn', explanation: 'Slow opening' }] },
        ],
      },
      [MID_RUN_STEERING_DIRECTIVES_KEY]: [
        {
          nodeId: 'revision-optimizer-node',
          messages: ['Cut inner monologue by half'],
          injectedAt: 200,
        },
      ],
    };
    const revNode = createRevisionOptimizerNode({ generate: generate as never });
    const revRun: RunSnapshot = { ...baseRun, runId: 'r-rev', artifacts: revArtifacts };

    await revNode.run({ run: revRun, requirement: 'ep1' });
    expect(promptsSent[0]).toContain('Cut inner monologue by half');
    await revNode.run({ run: revRun, requirement: 'ep1' });
    expect(promptsSent[1]).not.toContain('Cut inner monologue by half');

    (revArtifacts[MID_RUN_STEERING_DIRECTIVES_KEY] as MidRunSteeringDirectiveEntry[]).push({
      nodeId: 'revision-optimizer-node',
      messages: ['Keep dock guard terse'],
      injectedAt: 300,
    });
    await revNode.run({ run: revRun, requirement: 'ep1' });
    expect(promptsSent[2]).toContain('Keep dock guard terse');
    expect(promptsSent[2]).not.toContain('Cut inner monologue by half');
  });

  it('preserves threwFromNode and native attempt/failed invariants when steering drains or throws', async () => {
    const attempts: number[] = [];
    let shouldThrow = true;
    const scope = {
      parentSessionId: 'parent_w28_attempt',
      executionKey: 'chapter:parent_w28_attempt',
    };
    const chain: ChainNodeDef[] = [
      {
        id: 'draft-writer-agent',
        node: {
          contract: null,
          async run() {
            attempts.push(currentChainNodeScope()?.nativeExecution?.attempt ?? -1);
            if (shouldThrow) {
              shouldThrow = false;
              throw new Error('interrupted after committed turn');
            }
            return {
              stateKey: 'draft.initial',
              artifact: { title: 'Ch1', text: 'ok', wordCount: 2 },
            };
          },
        },
      },
    ];

    const interrupted = await runChain(
      {
        chain,
        initialArtifacts: {},
        requirement: 'ep1',
        nativeChainScope: scope,
        drainSteeringMessages: async () => {
          throw new Error('transient drainer fault');
        },
      },
      makeDeps(),
    );
    expect(interrupted.status).toBe('error');
    const interruptedExec = interrupted.artifacts[NATIVE_CHAIN_EXECUTION_KEY] as {
      nodes: Record<string, { attempt: number; completed: boolean; failed?: boolean }>;
    };
    expect(interruptedExec.nodes['draft-writer-agent']).toEqual({ attempt: 1, completed: false });

    const resumed = await runChain(
      {
        chain,
        initialArtifacts: structuredClone(interrupted.artifacts),
        resumedCompletedNodes: interrupted.completedNodes,
        requirement: 'ep1',
        nativeChainScope: scope,
        drainSteeringMessages: async () => ['Resume cleanly'],
      },
      makeDeps(),
    );
    expect(resumed.status).toBe('completed');
    expect(attempts).toEqual([1, 1]);
    expect(
      (resumed.artifacts[MID_RUN_STEERING_DIRECTIVES_KEY] as MidRunSteeringDirectiveEntry[])[0]
        ?.messages,
    ).toEqual(['Resume cleanly']);
  });
});
