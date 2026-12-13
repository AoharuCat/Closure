import type {
  ChainNodeArtifactData,
  ChainNodeArtifactSummary,
  ChainToolEventData,
  ChainNodeDonePauseKind,
} from '../../src/shared/store/chainStreamBuffer';

// UI mirror fixture paired against apps/desktop/agent/test/fixtures/chainObservabilitySamples.ts
// via apps/desktop/agent/test/chain-observability-mirror.test.ts. Keep data deep-equal.
export const ARTIFACT_SUMMARY_SAMPLES: readonly ChainNodeArtifactSummary[] = [
  { kind: 'brief-card', brief: { goal: '抵达 B 城', tone: '紧张' } },
  {
    kind: 'items',
    label: 'physical 轴提取：3 条状态变化 · 1 主体',
    items: ['char:lin /位置 replace——林昭抵达 B 城'],
    total: 3,
  },
  {
    kind: 'findings',
    verdict: 'revise',
    summary: '开篇意象重复',
    findings: [
      { label: 'consistency/memory', severity: 'block', quote: '黄昏的荒野', note: '开篇意象重复' },
    ],
    total: 1,
  },
  { kind: 'route-decision', decision: 'escalate_user', reason: '视角丢失灰区' },
  { kind: 'line', line: '整章交付《第二章 B 城》：2800 字' },
];

export const ARTIFACT_DATA_SAMPLES: readonly ChainNodeArtifactData[] = [
  {
    nodeId: 'brief-compiler-node',
    role: 'brief-compiler-node',
    seq: -1,
    summary: { kind: 'line', line: 'x' },
  },
  {
    nodeId: 'draft-writer-agent',
    role: 'draft-writer-agent',
    seq: 2,
    summary: {
      kind: 'items',
      label: 'Promise 涌现登记：60 项（已落盘）',
      items: ['add_beat · b1'],
      total: 60,
    },
  },
];

export const TOOL_EVENT_SAMPLES: readonly ChainToolEventData[] = [
  {
    nodeId: 'draft-writer-agent',
    toolName: 'query_story',
    inputSummary: '{"query":"林昭","topK":5}',
    resultCount: 1200,
    status: 'ok',
  },
  { nodeId: 'draft-writer-agent', toolName: 'no_such_tool', inputSummary: '{}', status: 'error' },
];

export const PAUSE_KIND_SAMPLES: readonly ChainNodeDonePauseKind[] = [
  'final',
  'escalate',
  'brief',
  'draft',
  'revision-guard',
];
