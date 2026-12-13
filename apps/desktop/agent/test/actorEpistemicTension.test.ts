import { describe, expect, it } from 'vitest';
import type { ActorAgendaClock, CharacterAssetCard, WorldPatch } from '@closure/shared-contracts';
import type { TemporalFactLagRecord } from '@closure/shared-contracts/agent-tools';
import { loadAgentPrompt } from '../src/prompt/agentPrompt';
import {
  buildActorIsolatedWorldView,
  serializeActorIsolatedViewForPrompt,
} from '../src/worldSim/actorAgendaDriver';
import { computeWorldSimOutdatedLagByActor } from '../src/worldSim/actorEpistemicTension';
import { auditWorldSimProposal } from '../src/worldSim/worldSimAuditor';
import {
  createWorldClockEngine,
  type WorldSimEngineStateSnapshot,
} from '../src/worldSim/worldClockEngine';

function makeActorCard(id: string, name: string): CharacterAssetCard {
  return {
    id,
    type: 'character',
    name,
    status: 'active',
    tier: 'core',
    npcAutonomy: {
      independentAgenda: '暗中掌握南门税卡与情报线',
      localSuperiority: '城防亲信',
      flipPrerequisites: '遭主公猜忌断粮',
    },
  } as unknown as CharacterAssetCard;
}

function makeActorClock(actorId: string, actorName: string): ActorAgendaClock {
  return {
    clockId: `clock_${actorId}`,
    projectId: 'proj_epistemic',
    actorId,
    actorName,
    tier: 'S',
    agendaTitle: `${actorName}暗中布局`,
    publicStance: '表面配合彻查',
    privateScheme: '借谣言试探对方底牌',
    activeSuperiorityChips: ['掌握城防亲信'],
    flipThreshold: { ruleSummary: '核心利益受损', currentPressure: 10, triggered: false },
    steps: [
      {
        stepId: `step_${actorId}_1`,
        order: 1,
        title: '派人核实南门防务',
        defaultUnmannedAction: '联络南门守将旧部',
        triggerCondition: { targetStoryTimeDays: 1 },
        status: 'pending',
      },
    ],
    unmannedOutcome: '掌控南门防务',
    authorOverride: 'none',
    origin: 'seed_from_card',
    updatedAt: '2026-12-05T00:00:00.000Z',
  };
}

describe('WorldSim v2 actorEpistemicTension (conflictRumors + temporal cognition lag)', () => {
  it('extracts conflictRumors from WorldPatch arbitration, exposes Section 3 prompt, and allows rumorId while blocking prunedSecretTokens', async () => {
    const patches: WorldPatch[] = [
      {
        id: 'p_truth_1',
        projectId: 'proj_epistemic',
        subjectId: 'char_shen',
        axis: 'cognitive',
        path: '/knows/毒药来源',
        op: 'replace',
        value: '毒药出自太医署暗库',
        storyTime: 10,
        source: 'derived',
        epistemicMeta: { acquisitionTier: 'ACTOR' },
      },
      {
        id: 'p_rumor_2',
        projectId: 'proj_epistemic',
        subjectId: 'char_shen',
        axis: 'cognitive',
        path: '/knows/毒药来源',
        op: 'replace',
        value: '毒药系北境商贩走私入城',
        storyTime: 12,
        source: 'derived',
        summary: '北境商贩走私毒药',
        epistemicMeta: {
          acquisitionTier: 'RUMOR_FALSE',
          sourceSubjectId: 'char_zhou',
          fabricatedBySource: true,
        },
      },
    ];

    const view = buildActorIsolatedWorldView({
      actorId: 'char_shen',
      actorName: '沈砚',
      worldFacts: [
        {
          factId: 'secret_emperor_decree',
          summary: '皇帝密诏已命影卫截杀周衡',
          isSecret: true,
          sourceActorId: 'char_emperor',
          secretLeakTokens: ['影卫截杀周衡'],
        },
      ],
      worldPatches: patches,
      asOfStoryTime: 15,
    });

    expect(view.conflictRumors).toHaveLength(1);
    const rumor = view.conflictRumors![0]!;
    expect(rumor.rumorId).toBe('rumor:p_rumor_2');
    expect(rumor.factId).toBe('毒药来源');
    expect(rumor.sourceSubjectId).toBe('char_zhou');
    expect(view.allowedEvidenceFactIds).toContain('rumor:p_rumor_2');
    expect(view.allowedEvidenceFactIds).toContain('毒药来源');

    const promptText = serializeActorIsolatedViewForPrompt(view);
    expect(promptText).toContain('3. 真伪冲突谣言');
    expect(promptText).toContain('rumor:p_rumor_2');
    expect(promptText).toContain('毒药出自太医署暗库');
    expect(promptText).toContain('北境商贩走私毒药');
    expect(promptText).not.toContain('影卫截杀周衡');

    const card = makeActorCard('char_shen', '沈砚');
    const clock = makeActorClock('char_shen', '沈砚');

    // Legitimate counter-move referencing rumorId must pass audit.
    const passAudit = await auditWorldSimProposal({
      proposal: {
        projectId: 'proj_epistemic',
        simTickId: 'tick_1',
        autonomyMode: 'undercurrent_auto',
        actorClockUpdates: [
          {
            clock,
            actorId: 'char_shen',
            evidenceFactIds: ['rumor:p_rumor_2'],
            summary: '沈砚识破北境流言，反手顺藤摸瓜试探周衡',
            previousOverride: 'none',
          },
        ],
        factionClockUpdates: [],
        actorPatches: [],
        systemPatches: [],
        ripples: [],
        edges: [],
        atlasOverlays: [],
        customTableMutations: [],
      },
      assetCards: [card],
      isolatedViewsByActor: { char_shen: view },
    });
    expect(passAudit.accepted.actorClocks).toHaveLength(1);
    expect(passAudit.blockedLogs).toHaveLength(0);

    // Decision referencing rumorId but leaking prunedSecretTokens must still be blocked.
    const leakAudit = await auditWorldSimProposal({
      proposal: {
        projectId: 'proj_epistemic',
        simTickId: 'tick_2',
        autonomyMode: 'undercurrent_auto',
        actorClockUpdates: [
          {
            clock,
            actorId: 'char_shen',
            evidenceFactIds: ['rumor:p_rumor_2'],
            summary: '沈砚趁影卫截杀周衡之前抢先收网',
            previousOverride: 'none',
          },
        ],
        factionClockUpdates: [],
        actorPatches: [],
        systemPatches: [],
        ripples: [],
        edges: [],
        atlasOverlays: [],
        customTableMutations: [],
      },
      assetCards: [card],
      isolatedViewsByActor: { char_shen: view },
    });
    expect(leakAudit.accepted.actorClocks).toHaveLength(0);
    expect(leakAudit.blockedLogs.some((l) => l.verdict === 'blocked_cognition_leak')).toBe(true);
  });

  it('injects outdatedLag into primaryMisbeliefs exposing ONLY staleBeliefValue and blocking currentWorldValue anti-peek', async () => {
    const card = makeActorCard('char_zhou', '周衡');
    const temporalFacts: TemporalFactLagRecord[] = [
      {
        factId: 'tf_guard_old',
        subjectKey: 'south_gate',
        subjectName: '南门',
        predicate: '南门守将',
        value: '李校尉',
        status: 'superseded',
        validFromOrdinal: 0,
        ratingScope: 'general',
      },
      {
        factId: 'tf_guard_new',
        subjectKey: 'south_gate',
        subjectName: '南门',
        predicate: '南门守将',
        value: '陈副将',
        status: 'confirmed',
        supersedesFactId: 'tf_guard_old',
        validFromOrdinal: 1,
        ratingScope: 'general',
      },
    ];
    const lagByActor = computeWorldSimOutdatedLagByActor({
      assetCards: [card],
      temporalFacts,
      cognitionByActor: {
        char_zhou: [
          {
            factId: 'tf_guard_old',
            path: '/knows/南门守将',
            status: 'true',
            perceivedValue: '李校尉',
            perceivedSummary: '李校尉',
          },
        ],
      },
      allowAdult: false,
      targetOrdinal: 1,
    });
    expect(lagByActor['char_zhou']).toHaveLength(1);

    const view = buildActorIsolatedWorldView({
      actorId: 'char_zhou',
      actorName: '周衡',
      worldFacts: [],
      outdatedLag: lagByActor['char_zhou'],
    });
    expect(view.primaryMisbeliefs.some((m) => m.perceivedSummary.includes('李校尉'))).toBe(true);
    expect(view.allowedEvidenceFactIds).toContain('tf_guard_old');
    expect(view.prunedSecretFactIds).toContain('tf_guard_new');
    expect(view.prunedSecretTokens).toContain('陈副将');

    const promptText = serializeActorIsolatedViewForPrompt(view);
    expect(promptText).toContain('李校尉');
    expect(promptText).not.toContain('陈副将');

    // End-to-end WorldClockEngine blocks LLM decision peeking at new world truth ('陈副将').
    const clock = makeActorClock('char_zhou', '周衡');
    const state: WorldSimEngineStateSnapshot = {
      projectId: 'proj_epistemic',
      configuredAutonomyMode: 'undercurrent_auto',
      isNewOrEnabledProject: true,
      assetCards: [card],
      actorClocks: [clock],
      factionClocks: [],
      ripples: [],
      temporalFacts,
      allowAdult: false,
      targetOrdinal: 1,
      cognitionByActor: {
        char_zhou: [
          {
            factId: 'tf_guard_old',
            path: '/knows/南门守将',
            status: 'true',
            perceivedValue: '李校尉',
            perceivedSummary: '李校尉',
          },
        ],
      },
      currentStoryTimeDays: 5,
    };

    const engine = createWorldClockEngine({
      loadState: () => state,
      createSafetyAnchor: () => ({ saved: true, prevSnapshotJson: '{}' }),
      commitTick: () => ({ committed: true, customDeltaIds: [] }),
    });

    const tickResult = await engine.runTick({
      projectId: 'proj_epistemic',
      triggerKind: 'manual',
      storyTimeDeltaDays: 2,
      externalLlmDecisions: [
        {
          actorId: 'char_zhou',
          clockId: clock.clockId,
          interactionKind: 'step_advance',
          summary: '周衡得知南门已换防为陈副将，立刻改变计划',
          evidenceFactIds: ['tf_guard_old'],
        },
      ],
    });
    expect(tickResult.isolatedViewsByActor['char_zhou']?.prunedSecretTokens).toContain('陈副将');
    expect(tickResult.actorClocks).toHaveLength(0);
    expect(tickResult.blockedAuditLogs.some((l) => l.verdict === 'blocked_cognition_leak')).toBe(
      true,
    );
  });

  it('world-sim-tick-agent prompt includes conflict rumor and cognitive lag directives', async () => {
    const prompt = await loadAgentPrompt('world-sim-tick-agent');
    expect(prompt.system).toContain('真伪冲突谣言');
    expect(prompt.system).toContain('认知滞后误判');
    expect(prompt.system).toContain('rumorId');
  });
});
