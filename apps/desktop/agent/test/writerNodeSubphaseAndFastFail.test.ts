import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ResearchBrief, RequiredToolCheckSpec } from '@closure/shared-contracts';
import type { NodeRunInput, RunSnapshot } from '../src/contracts/run';
import type { GenerateFn } from '../src/nodes/llm-node';
import {
  applyEscalateBelt,
  createWriterNode,
  WRITER_READONLY_TOOL_IDS,
  type ArchivedResearchBrief,
  type WriterArchiveIo,
  type WriterNodeDeps,
} from './nativeWriterFixture';
import { canAutoAdoptAutonomousSoftDeviations } from '../src/nodes/writerNodeAuthorialHelper';
import {
  createWriterSubphaseEmitter,
  detectRepeatedHostToolErrorForMissingSpecs,
  formatRepeatedHostErrorMessage,
  type WriterSubphaseLabel,
} from '../src/nodes/writerNodeSubphaseAndFailure';
import { createChapterChainNodes } from '../src/nodes/chapter-chain';
import { createChapterChainEventEmitters } from '../src/runtime/workflow/chapterChainEventEmitters';
import type { GenerateResult } from '../src/provider/ipc-provider';
import {
  CHAIN_RUN_SENTINEL_NODE_ID,
  type ChainStreamEvent,
  type SessionMessage,
  type SessionState,
  type ToolDefinition,
} from '../src/types';

const VALID_BRIEF: ResearchBrief = {
  plan: '先城门对峙再入城收束',
  entries: [
    {
      ref: 'char-lin',
      kind: 'asset',
      key_facts: [{ fact: '林昭左臂旧伤未愈', source: '人物卡 char-lin' }],
    },
  ],
  issues: [],
  execution_plan: [{ scene_ref: 'sc-1', beat_coverage: '入城对峙', notes: '前紧后松' }],
  deviations: [],
};

const VALID_DRAFT = {
  title: '第二章 B 城',
  text: '黄昏的荒野上，林昭缓缓勒住了缰绳。',
  wordCount: 2800,
  chapterId: 'ch_2',
};

const VALID_DECLARATION = {
  synopsis: '林昭抵达城门并入城。',
  present: [{ name: '林昭' }],
  mentioned: [],
};

function textRound(content: string): GenerateResult {
  return { content, finishReason: 'stop' };
}

function makeMemoryArchive(): WriterArchiveIo {
  const store = new Map<string, ArchivedResearchBrief>();
  return {
    async read(_p, ep) {
      return store.get(ep) ?? null;
    },
    async write(_p, entry) {
      store.set(entry.episodeId, entry);
    },
  };
}

function makeTools(
  overrides: Partial<Record<string, ToolDefinition['execute']>> = {},
): Map<string, ToolDefinition> {
  const map = new Map<string, ToolDefinition>();
  for (const id of WRITER_READONLY_TOOL_IDS) {
    map.set(id, {
      id,
      description: `stub ${id}`,
      parameters: z.object({}).passthrough(),
      execute: overrides[id] ?? (async () => ({ title: id, output: 'ok', metadata: { ok: true } })),
    });
  }
  return map;
}

function makeRun(artifacts: Record<string, unknown> = {}): RunSnapshot {
  return {
    runId: 'run-subphase-1',
    status: 'running',
    completedNodes: [],
    currentNodeId: 'draft-writer-agent',
    artifacts: {
      chapter_brief: { goal: '抵达 B 城' },
      chapter_brief_input: { episodeId: 'ep-12', brief: { goal: '抵达 B 城' } },
      scene_graph: { nodes: [] },
      settings_context: '设定前缀文本',
      ...artifacts,
    },
  } as unknown as RunSnapshot;
}

function makeInput(artifacts: Record<string, unknown> = {}): NodeRunInput {
  return { run: makeRun(artifacts), requirement: '' };
}

function makeDeps(
  overrides: Partial<Omit<WriterNodeDeps, 'generate'>> & { generate: GenerateFn },
): WriterNodeDeps {
  const tools = makeTools();
  return {
    resolveTool: (id) => tools.get(id),
    archiveIo: makeMemoryArchive(),
    nowISO: () => '2026-12-29T00:00:00Z',
    ...overrides,
  };
}

function collectAtlasSpec(
  toolName: string,
  _rawArgs: string,
  out: Set<RequiredToolCheckSpec>,
): void {
  if (toolName === 'inspect_atlas') out.add('atlas');
  if (toolName === 'inspect_world') out.add('world');
}

describe('BUG-P1-43 writer sub-phase sentinel emission', () => {
  it('emits writer-phase1-research -> writer-phase1-verify -> writer-phase2-drafting in exact order', async () => {
    const phases: WriterSubphaseLabel[] = [];
    const generate = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce(textRound(`${JSON.stringify(VALID_BRIEF)}\n<RESEARCH_BRIEF_READY>`))
      .mockResolvedValueOnce(textRound(`${JSON.stringify(VALID_DRAFT)}\n<DRAFT_READY>`))
      .mockResolvedValueOnce(textRound(`${JSON.stringify(VALID_DECLARATION)}\n<CAST_READY>`));

    const node = createWriterNode(
      makeDeps({
        generate,
        onChainPhase: (phase) => phases.push(phase),
      }),
    );

    const result = await node.run(makeInput());
    expect(result.artifact).toMatchObject({ title: VALID_DRAFT.title });
    expect(phases).toEqual([
      'writer-phase1-research',
      'writer-phase1-verify',
      'writer-phase2-drafting',
    ]);
  });

  it('re-emits writer-phase1-research -> writer-phase1-verify on gap follow-up before phase2', async () => {
    const phases: WriterSubphaseLabel[] = [];
    const verifier = vi
      .fn<NonNullable<WriterNodeDeps['verifier']>>()
      .mockResolvedValueOnce({
        kind: 'gaps',
        verdict: {
          pass: false,
          escalate: false,
          gaps: [{ what: '补充城门方位', where_to_look: 'inspect_atlas' }],
          reason: 'missing location check',
        },
      })
      .mockResolvedValueOnce({
        kind: 'pass',
        verdict: { pass: true, escalate: false, gaps: [], reason: 'ok' },
      });

    const generate = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce(textRound(`${JSON.stringify(VALID_BRIEF)}\n<RESEARCH_BRIEF_READY>`))
      .mockResolvedValueOnce(textRound(`${JSON.stringify(VALID_BRIEF)}\n<RESEARCH_BRIEF_READY>`))
      .mockResolvedValueOnce(textRound(`${JSON.stringify(VALID_DRAFT)}\n<DRAFT_READY>`))
      .mockResolvedValueOnce(textRound(`${JSON.stringify(VALID_DECLARATION)}\n<CAST_READY>`));

    const node = createWriterNode(
      makeDeps({
        generate,
        verifier,
        onChainPhase: (phase) => phases.push(phase),
      }),
    );

    const result = await node.run(makeInput());
    expect(result.artifact).toMatchObject({ title: VALID_DRAFT.title });
    expect(phases).toEqual([
      'writer-phase1-research',
      'writer-phase1-verify',
      'writer-phase1-research',
      'writer-phase1-verify',
      'writer-phase2-drafting',
    ]);
  });

  it('wires chapter-chain onChainPhase exclusively through CHAIN_RUN_SENTINEL_NODE_ID running frames', async () => {
    const events: ChainStreamEvent[] = [];
    const emitters = createChapterChainEventEmitters('parent-1', (ev) => events.push(ev), {
      chainRunId: 'run-99',
      chainHistoryArtifacts: undefined,
      chainHistoryProjectPath: undefined,
    });
    const session: SessionState = {
      id: 'child-1',
      projectPath: 'C:/tmp/nonexistent-project',
      agentName: 'chapter-chain',
      status: 'running',
      messages: [],
      children: [],
      createdAt: 0,
      updatedAt: 0,
    };
    const generate = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce(textRound(`${JSON.stringify(VALID_BRIEF)}\n<RESEARCH_BRIEF_READY>`))
      .mockResolvedValueOnce(textRound(`${JSON.stringify(VALID_DRAFT)}\n<DRAFT_READY>`))
      .mockResolvedValueOnce(textRound(`${JSON.stringify(VALID_DECLARATION)}\n<CAST_READY>`));

    const nodes = createChapterChainNodes(
      generate,
      undefined,
      session,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        onChainPhase: (phaseLabel) => {
          emitters.onNodeDone?.(CHAIN_RUN_SENTINEL_NODE_ID, 'running', undefined, { phaseLabel });
        },
      },
    );
    const writerDef = nodes.find((d) => d.id === 'draft-writer-agent');
    expect(writerDef).toBeDefined();

    // Also verify dedup helper contract directly.
    const seen: WriterSubphaseLabel[] = [];
    const emit = createWriterSubphaseEmitter((p) => seen.push(p));
    emit('writer-phase1-research');
    emit('writer-phase1-research');
    emit('writer-phase1-verify');
    expect(seen).toEqual(['writer-phase1-research', 'writer-phase1-verify']);

    emitters.onNodeDone?.(CHAIN_RUN_SENTINEL_NODE_ID, 'running', undefined, {
      phaseLabel: 'writer-phase1-research',
    });
    expect(events).toEqual([
      {
        type: 'chain-node-done',
        data: {
          nodeId: CHAIN_RUN_SENTINEL_NODE_ID,
          status: 'running',
          runId: 'run-99',
          phaseLabel: 'writer-phase1-research',
        },
      },
    ]);
    expect(
      events.some(
        (e) =>
          e.type === 'chain-node-done' &&
          e.data.nodeId === 'draft-writer-agent' &&
          e.data.status === 'running',
      ),
    ).toBe(false);
  });
});

describe('BUG-P0-34 fast-fail on repeated deterministic host tool errors', () => {
  it('fast-fails immediately without burning retries when atlas fails >=2 times with atlas-read-budget', async () => {
    const atlasCalls: string[] = [];
    const tools = makeTools({
      inspect_atlas: async () => {
        atlasCalls.push('call');
        return {
          title: 'inspect_atlas(scene_readback)',
          output:
            'atlas-read-budget: exceed limit\n\n[提示] 地图全量回读触达单次预算上限（atlas-read-budget）。',
          metadata: { ok: false, reason: 'atlas-read-budget' },
        };
      },
    });
    const generate = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'a1',
            name: 'inspect_atlas',
            arguments: JSON.stringify({ mode: 'scene_readback' }),
          },
          {
            id: 'a2',
            name: 'inspect_atlas',
            arguments: JSON.stringify({ mode: 'scene_readback' }),
          },
        ],
        finishReason: 'tool_calls',
      })
      .mockResolvedValueOnce(textRound(`${JSON.stringify(VALID_BRIEF)}\n<RESEARCH_BRIEF_READY>`))
      .mockResolvedValueOnce(textRound(`${JSON.stringify(VALID_BRIEF)}\n<RESEARCH_BRIEF_READY>`))
      .mockResolvedValueOnce(textRound(`${JSON.stringify(VALID_BRIEF)}\n<RESEARCH_BRIEF_READY>`));

    const node = createWriterNode(
      makeDeps({
        generate,
        resolveTool: (id) => tools.get(id),
      }),
    );
    const input = makeInput({
      chapter_brief: { goal: '核查城门路线', requiredToolCheckSpecs: ['atlas'] },
    });

    const result = await node.run(input);

    expect(atlasCalls).toHaveLength(2);
    expect(generate).toHaveBeenCalledTimes(2); // Attempt 0 only (tool round + brief round) — retries 1 & 2 never run!
    expect(result.artifact).toMatchObject({
      error: true,
      nodeId: 'draft-writer-agent',
      code: 'readonly_tool_failure',
      missingSpecs: ['atlas'],
      hostErrorToken: 'atlas-read-budget',
    });
    const msg = String((result.artifact as { message?: unknown }).message ?? '');
    expect(msg).toContain('atlas-read-budget');
    expect(msg).toContain('atlas');
    expect(input.run.artifacts['research_brief']).toMatchObject({
      failed: true,
      code: 'readonly_tool_failure',
      missingSpecs: ['atlas'],
      hostErrorToken: 'atlas-read-budget',
    });
  });

  it('fast-fails across attempt 0 and attempt 1 before burning attempt 2', async () => {
    const tools = makeTools({
      inspect_atlas: async () => ({
        title: 'inspect_atlas(scene_readback)',
        output: 'Error: SQLITE_BUSY: database is locked',
        metadata: { ok: false },
      }),
    });
    const generate = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'a1',
            name: 'inspect_atlas',
            arguments: JSON.stringify({ mode: 'scene_readback' }),
          },
        ],
        finishReason: 'tool_calls',
      })
      .mockResolvedValueOnce(textRound(`${JSON.stringify(VALID_BRIEF)}\n<RESEARCH_BRIEF_READY>`))
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [
          {
            id: 'a2',
            name: 'inspect_atlas',
            arguments: JSON.stringify({ mode: 'scene_readback' }),
          },
        ],
        finishReason: 'tool_calls',
      })
      .mockResolvedValueOnce(textRound(`${JSON.stringify(VALID_BRIEF)}\n<RESEARCH_BRIEF_READY>`))
      .mockResolvedValueOnce(textRound(`${JSON.stringify(VALID_BRIEF)}\n<RESEARCH_BRIEF_READY>`));

    const node = createWriterNode(
      makeDeps({
        generate,
        resolveTool: (id) => tools.get(id),
      }),
    );
    const result = await node.run(
      makeInput({
        chapter_brief: { goal: '核查城门路线', requiredToolCheckSpecs: ['atlas'] },
      }),
    );

    expect(generate).toHaveBeenCalledTimes(4); // Attempt 0 (2 calls) + Attempt 1 (2 calls) — Attempt 2 never runs!
    expect(result.artifact).toMatchObject({
      error: true,
      code: 'readonly_tool_failure',
      hostErrorToken: 'SQLITE_BUSY',
      missingSpecs: ['atlas'],
    });
  });

  it('still retries and hard-blocks with missing_required_tools when tool is uncalled', async () => {
    const generate = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce(textRound(`${JSON.stringify(VALID_BRIEF)}\n<RESEARCH_BRIEF_READY>`))
      .mockResolvedValueOnce(textRound(`${JSON.stringify(VALID_BRIEF)}\n<RESEARCH_BRIEF_READY>`))
      .mockResolvedValueOnce(textRound(`${JSON.stringify(VALID_BRIEF)}\n<RESEARCH_BRIEF_READY>`));

    const node = createWriterNode(makeDeps({ generate }));
    const result = await node.run(
      makeInput({
        chapter_brief: { goal: '核查城门路线', requiredToolCheckSpecs: ['atlas'] },
      }),
    );

    expect(generate).toHaveBeenCalledTimes(3); // Initial + 2 retries intact
    expect(result.artifact).toMatchObject({
      error: true,
      code: 'missing_required_tools',
      missingSpecs: ['atlas'],
    });
  });

  it('ignores non-error prose mentioning timeout and resets streak on non-host errors', () => {
    const okMessages: SessionMessage[] = [
      {
        id: 'u1',
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'c1', name: 'inspect_atlas', arguments: '{"mode":"read","collection":"maps"}' },
          { id: 'c2', name: 'inspect_atlas', arguments: '{"mode":"read","collection":"maps"}' },
        ],
        createdAt: 0,
      },
      {
        id: 't1',
        role: 'tool',
        content: '',
        toolResults: [
          {
            toolCallId: 'c1',
            toolName: 'inspect_atlas',
            output: 'chapter mentions timeout and atlas-read-budget in prose',
            metadata: { ok: true },
          },
          {
            toolCallId: 'c2',
            toolName: 'inspect_atlas',
            output: 'another normal timeout note',
            metadata: { ok: true },
          },
        ],
        createdAt: 1,
      },
    ];
    expect(
      detectRepeatedHostToolErrorForMissingSpecs({
        missingSpecs: ['atlas'],
        messages: okMessages,
        collectSpecsForCall: collectAtlasSpec,
      }),
    ).toBeUndefined();

    const interleavedMessages: SessionMessage[] = [
      {
        id: 'u2',
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'e1', name: 'inspect_atlas', arguments: '{"mode":"scene_readback"}' },
          { id: 'w1', name: 'inspect_world', arguments: '{"mode":"bundle"}' },
          { id: 'e2', name: 'inspect_atlas', arguments: '{"mode":"scene_readback"}' },
        ],
        createdAt: 0,
      },
      {
        id: 't2',
        role: 'tool',
        content: '',
        toolResults: [
          {
            toolCallId: 'e1',
            toolName: 'inspect_atlas',
            output: 'Error: EACCES permission denied',
            metadata: { ok: false },
          },
          {
            toolCallId: 'w1',
            toolName: 'inspect_world',
            output: 'ok',
            metadata: { ok: true },
          },
          {
            toolCallId: 'e2',
            toolName: 'inspect_atlas',
            output: 'Error: EACCES permission denied',
            metadata: { ok: false },
          },
        ],
        createdAt: 1,
      },
    ];
    const hit = detectRepeatedHostToolErrorForMissingSpecs({
      missingSpecs: ['atlas'],
      messages: interleavedMessages,
      collectSpecsForCall: collectAtlasSpec,
    });
    expect(hit).toMatchObject({
      spec: 'atlas',
      toolName: 'inspect_atlas',
      errorToken: 'EACCES',
      consecutiveCount: 2,
    });
    expect(formatRepeatedHostErrorMessage(hit!, ['atlas'])).toContain('EACCES');
  });

  it('autonomous 模式自动采纳无硬冲突软规避偏离；非 autonomous 或硬冲突仍 100% 挂起', () => {
    const cleanVerdict = {
      pass: true,
      checklist: { entities_checked: true, timeline_checked: true, contradictions_zero: true },
      gaps: [],
      suggestions: [],
      archive_issues: [],
    };
    const mkBrief = (deviations: ResearchBrief['deviations']): ResearchBrief => ({
      ...VALID_BRIEF,
      deviations,
    });
    expect(
      applyEscalateBelt(
        mkBrief([
          {
            scene_ref: 'sc-8-1',
            plan_says: '原大纲写到幕后黑手露面',
            brief_says: '遵守 mustHide 与 recompileHints，本章暂不揭露幕后身份，改为背影留白',
            reason: '信息差隔离，避免提前泄底',
          },
        ]),
        { kind: 'pass', verdict: cleanVerdict },
      ).kind,
    ).toBe('pass');
    expect(
      applyEscalateBelt(
        mkBrief([
          {
            scene_ref: 'sc-8-2',
            plan_says: '主角完成撤离',
            brief_says: '主角改为被捕并阵亡',
            reason: '临时调整',
          },
        ]),
        { kind: 'pass', verdict: cleanVerdict },
        undefined,
        { checkpointProfile: 'autonomous' },
      ).kind,
    ).toBe('escalate');
    const softAdjust = mkBrief([
      {
        scene_ref: 'sc-8-3',
        plan_says: '先交谈再巡视',
        brief_says: '先巡视走廊确认门栓再交谈，不增删事件节点',
        reason: '使视角动线更连贯',
      },
    ]);
    expect(
      applyEscalateBelt(softAdjust, { kind: 'pass', verdict: cleanVerdict }, undefined, {
        checkpointProfile: 'autonomous',
      }).kind,
    ).toBe('pass');
    expect(
      applyEscalateBelt(softAdjust, { kind: 'pass', verdict: cleanVerdict }, undefined, {
        checkpointProfile: 'final_review',
      }).kind,
    ).toBe('escalate');
    const factErrVerdict = { ...cleanVerdict, contradictionCategory: 'fact_error' as const };
    const gapsVerdict = {
      ...cleanVerdict,
      pass: false,
      gaps: [{ desc: '缺漏', source_hint: 'h' }],
    };
    expect(canAutoAdoptAutonomousSoftDeviations(softAdjust, factErrVerdict, 'autonomous')).toBe(
      false,
    );
    expect(
      applyEscalateBelt(softAdjust, { kind: 'pass', verdict: factErrVerdict }, undefined, {
        checkpointProfile: 'autonomous',
      }).kind,
    ).toBe('escalate');
    expect(canAutoAdoptAutonomousSoftDeviations(softAdjust, gapsVerdict, 'autonomous')).toBe(false);
    expect(
      applyEscalateBelt(softAdjust, { kind: 'gaps', verdict: gapsVerdict }, undefined, {
        checkpointProfile: 'autonomous',
      }).kind,
    ).toBe('escalate');
  });
});
