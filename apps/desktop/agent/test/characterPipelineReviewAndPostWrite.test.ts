import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ONION_REVEAL_LAYERS, arcBeatSchema, type ArcBeat } from '@closure/shared-contracts';
import type { RunSnapshot } from '../src/contracts/run';
import { __clearGatewayServicesForTest, installGatewayServices } from '../src/gateway';
import {
  createArcEmergenceNode,
  parseArcEmergenceOutput,
  type ArcEmergenceArtifact,
} from '../src/nodes/arc-emergence-node';
import {
  normalizePrimaryPayload,
  runCompactPostWritePipeline,
} from '../src/nodes/postWriteCompactPipeline';
import { settleCompactArcs } from '../src/nodes/postWriteCompactSettleWorldAndLedger';
import { registry } from '../src/tool/registry';
import type { Tool, ToolResult } from '../src/types';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROMPTS_DIR = path.resolve(__dirname, '../prompts');

const mockedTools = new Map<string, Tool>();
let registryGetSpy: ReturnType<typeof vi.spyOn> | null = null;

function mockTool(id: string, fn: (p: Record<string, unknown>) => Omit<ToolResult, 'title'>) {
  if (!registryGetSpy) {
    const realGet = registry.get.bind(registry);
    registryGetSpy = vi
      .spyOn(registry, 'get')
      .mockImplementation((toolId: string) => mockedTools.get(toolId) ?? realGet(toolId));
  }
  const spy = vi.fn(async (params: Record<string, unknown>) => ({ title: id, ...fn(params) }));
  mockedTools.set(id, {
    id,
    description: id,
    parameters: z.object({}).passthrough(),
    execute: spy as Tool['execute'],
  });
  return spy;
}

afterEach(() => {
  __clearGatewayServicesForTest();
  mockedTools.clear();
  registryGetSpy?.mockRestore();
  registryGetSpy = null;
});

function makeBaseRun(artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run_parity_reveal_layer',
    status: 'running',
    currentNodeId: null,
    projectPath: '/tmp/test-project',
    completedNodes: [],
    pendingNodes: [],
    artifacts: {
      'draft.initial': {
        text: '沈砚在雨夜的廊下递出半块青铜令牌，指尖微微发颤，却仍压低声音说了句实话。',
        chapterId: 'ep-3',
      },
      chapter_brief_input: { episodeId: 'ep-3', brief: { goal: '揭示角色裂缝' } },
      episode_outlines: [{ id: 'ep-3', index: 2, title: '第三章 雨廊' }],
      scene_graph: {
        nodes: [],
        lines: [{ id: 'line-main', name: '旧案线' }],
      },
      outline_phases: [{ id: 'phase-1', title: '第一卷' }],
      asset_cards: [{ id: 'char-hero', type: 'character', name: '沈砚', status: 'active' }],
      ...artifacts,
    },
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

describe('Prompt contracts: multi-review / arc-emergence / arc-audit', () => {
  it('multi-review-agent.yaml keeps exact 9 dimensions and adds 3 anti-pattern rules with warn/block grading', () => {
    const raw = readFileSync(path.join(PROMPTS_DIR, 'multi-review-agent.yaml'), 'utf-8');
    const dimsLine = raw.split(/\r?\n/).find((l) => l.includes('九维:'));
    expect(dimsLine).toContain(
      'consistency narrative-feature promise-landing info-gap emotion contract decision authenticity scene-craft-fidelity',
    );
    expect(dimsLine?.trim().split(/\s+/).slice(1)).toHaveLength(9);

    expect(raw).toContain('character-hollow-label(空心标签/专业降智)');
    expect(raw).toContain('未做日常蓄水强行贴脸/越级破冰');
    expect(raw).toContain('relationAdvanceCap');
    expect(raw).toContain('罪罚错位强洗白');
    expect(raw).toContain('配角立场反转三条件');
    expect(raw).toContain('vocabulary.forbidden');
    expect(raw).toContain('reversalThreeConditions');
    expect(raw).toContain('默认 severity="warn"');
  });

  it('arc-emergence-agent.yaml documents optional revealLayer enum for growth beats', () => {
    const raw = readFileSync(path.join(PROMPTS_DIR, 'arc-emergence-agent.yaml'), 'utf-8');
    for (const layer of ONION_REVEAL_LAYERS) {
      expect(raw).toContain(layer);
    }
    expect(raw).toContain('revealLayer');
    expect(raw).toContain('未推进不填');
  });

  it('arc-audit-agent.yaml checks S/A revealLayer curve while respecting flat_impact', () => {
    const raw = readFileSync(path.join(PROMPTS_DIR, 'arc-audit-agent.yaml'), 'utf-8');
    expect(raw).toContain('character-arc(');
    expect(raw).toContain('revealLayer');
    expect(raw).toContain('L1_hook→L5_resonance');
    expect(raw).toContain('L1 工具人态');
    expect(raw).toContain('未经 L2 日常蓄水直跳 L4');
    expect(raw).toContain('无 L5 羁绊句号蒸发');
    expect(raw).toContain('flat_impact');
  });
});

describe('revealLayer strict parity: full_5axis vs compact_budgeted', () => {
  it('parseArcEmergenceOutput and normalizePrimaryPayload both validate revealLayer identically', () => {
    const fullParsed = parseArcEmergenceOutput(
      JSON.stringify({
        actions: [
          {
            type: 'add_beat',
            beat: {
              episodeId: 'ep-3',
              episodeIndex: 2,
              arcRef: 'growth:char-hero',
              arcKind: 'growth',
              action: 'advance',
              note: '首次展露脆弱裂缝',
              revealLayer: 'L3_vulnerability',
            },
          },
          {
            type: 'add_beat',
            beat: {
              episodeId: 'ep-3',
              episodeIndex: 2,
              arcRef: 'growth:char-ally',
              arcKind: 'growth',
              action: 'advance',
              note: '非法层位应被剥离而非丢弃整拍',
              revealLayer: 'L9_invalid',
            },
          },
        ],
      }),
    );

    const compactParsed = normalizePrimaryPayload(
      {
        storyTime: 1,
        title: '第三章',
        synopsis: '简介',
        worldPatches: [],
        foreshadowDeltas: [],
        arcDeltas: [
          {
            arcKind: 'growth',
            arcRef: 'growth:char-hero',
            action: 'advance',
            summary: '首次展露脆弱裂缝',
            revealLayer: 'L3_vulnerability',
          },
          {
            arcKind: 'growth',
            arcRef: 'growth:char-ally',
            action: 'advance',
            summary: '非法层位应被剥离而非丢弃整拍',
            revealLayer: 'L9_invalid',
          },
        ],
        timelineEvents: [],
        emotionDelta: null,
        end: true,
      },
      '第三章',
    );

    expect(fullParsed).toHaveLength(2);
    expect(compactParsed.arcDeltas).toHaveLength(2);
    expect(fullParsed[0]?.type === 'add_beat' && fullParsed[0].beat.revealLayer).toBe(
      'L3_vulnerability',
    );
    expect(compactParsed.arcDeltas[0]?.revealLayer).toBe('L3_vulnerability');
    expect(fullParsed[1]?.type === 'add_beat' && fullParsed[1].beat.revealLayer).toBeUndefined();
    expect(compactParsed.arcDeltas[1]?.revealLayer).toBeUndefined();
  });

  it('writes strictly identical arc_registry beats with all 5 revealLayer values across both modes', async () => {
    let invSeq = 0;
    installGatewayServices({
      gatewayMode: 'enforce',
      durableMode: 'record',
      beginInvocation: () => ({ status: 'started', invocationId: `inv-${++invSeq}` }),
      recordEffectIntent: () => undefined,
      settleEffect: () => undefined,
      readInvocation: ({ invocationId }) => ({ invocationId, state: 'confirmed' }) as never,
    });

    const recordedFull: ArcBeat[] = [];
    const recordedCompact: ArcBeat[] = [];
    let targetBucket = recordedFull;

    mockTool('query_arc', () => ({ output: 'ok', metadata: { beats: [] } }));
    mockTool('arc_ledger_update', (params) => {
      const actions = params.actions as Array<{ type: string; beat: ArcBeat }>;
      for (const a of actions) {
        if (a.type === 'add_beat') targetBucket.push(arcBeatSchema.parse(a.beat));
      }
      return { output: 'ok', metadata: { applied: true } };
    });

    // 1. Run full_5axis (arc-emergence-node)
    const fullRun = makeBaseRun({});
    const fullNode = createArcEmergenceNode({
      generate: async () => ({
        content: JSON.stringify({
          actions: ONION_REVEAL_LAYERS.map((layer, idx) => ({
            type: 'add_beat',
            beat: {
              episodeId: 'wrong-llm-id',
              episodeIndex: 99,
              arcRef: `growth:char-${idx + 1}`,
              arcKind: 'growth',
              action: 'advance',
              note: `推进 ${layer}`,
              revealLayer: layer,
            },
          })).concat([
            {
              type: 'add_beat',
              beat: {
                episodeId: 'wrong-llm-id',
                episodeIndex: 99,
                arcRef: 'growth:char-no-layer',
                arcKind: 'growth',
                action: 'advance',
                note: '未推进层位',
                revealLayer: 'BAD_LAYER' as unknown as (typeof ONION_REVEAL_LAYERS)[number],
              },
            },
          ]),
        }),
        toolCalls: [],
        finishReason: 'stop',
      }),
    });

    targetBucket = recordedFull;
    const fullResult = await fullNode.run({ run: fullRun, requirement: '' });
    const fullArtifact = fullResult.artifact as ArcEmergenceArtifact;
    expect(fullArtifact.applied).toBe(true);

    // 2. Run compact_budgeted (runCompactPostWritePipeline + settleCompactArcs)
    const compactRun = makeBaseRun({});
    const compactRaw = await runCompactPostWritePipeline({
      chapterId: 'ep-3',
      chapterTitle: '第三章 雨廊',
      chapterText: '沈砚在雨夜的廊下递出半块青铜令牌，指尖微微发颤，却仍压低声音说了句实话。',
      llmDeps: {
        generate: async (_msgs, system) => {
          if (system.includes('新实体与角色关系')) {
            return {
              content: JSON.stringify({
                entityCandidates: [],
                relationshipChanges: [],
                end: true,
              }),
              toolCalls: [],
              finishReason: 'stop',
            };
          }
          return {
            content: JSON.stringify({
              storyTime: 1,
              title: '第三章 雨廊',
              synopsis: '雨廊坦白',
              worldPatches: [],
              foreshadowDeltas: [],
              arcDeltas: ONION_REVEAL_LAYERS.map((layer, idx) => ({
                arcKind: 'growth',
                arcRef: `growth:char-${idx + 1}`,
                action: 'advance',
                summary: `推进 ${layer}`,
                revealLayer: layer,
              })).concat([
                {
                  arcKind: 'growth',
                  arcRef: 'growth:char-no-layer',
                  action: 'advance',
                  summary: '未推进层位',
                  revealLayer: 'BAD_LAYER',
                },
                {
                  arcKind: 'line',
                  arcRef: 'line-main',
                  action: 'close',
                  summary: '缺 grounding 的 close 仍应被拒',
                },
              ]),
              timelineEvents: [],
              emotionDelta: null,
              end: true,
            }),
            toolCalls: [],
            finishReason: 'stop',
          };
        },
      },
    });

    targetBucket = recordedCompact;
    const settlementSummary: Record<string, unknown> = {};
    await settleCompactArcs({
      run: compactRun,
      raw: compactRaw,
      episodeId: 'ep-3',
      resolvedProjectPath: '/tmp/test-project',
      allowAdult: false,
      settlementSummary,
    });

    expect(recordedFull).toHaveLength(6);
    expect(recordedCompact).toEqual(recordedFull);
    expect(recordedCompact.map((b) => b.revealLayer)).toEqual([...ONION_REVEAL_LAYERS, undefined]);
    expect(Object.prototype.hasOwnProperty.call(recordedFull[5], 'revealLayer')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(recordedCompact[5], 'revealLayer')).toBe(false);
  });
});
