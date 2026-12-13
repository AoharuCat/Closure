import { describe, expect, it, vi } from 'vitest';
import { parseAmendmentDecision } from '@closure/shared-contracts';
import { parseStorySyncResponse } from '@closure/story-sync';
import { extractJson } from '../src/nodes/extract-json';
import { normalizeCreativeJsonEnvelope } from '../src/nodes/safeJsonRepair';
import { parseAxisExtraction } from '../src/nodes/world-extractor-node';
import { parseFocusedRepairLlmOutput } from '../../client/shell/main/runtime/sourceUpdates/focusedStateRepairDryRun';

vi.mock('electron', () => ({
  app: { getPath: () => '', isPackaged: false },
  ipcMain: { handle: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
}));

describe('P1-5 dirty markup masker live production chains', () => {
  it('penetrates parseAxisExtraction with nested think+analysis fences while preserving JSON string tags', () => {
    const raw = [
      '<think>',
      '先看一个错误示例：',
      '```json',
      '{"storyTime": 999, "title": "假标题", "subjects": [], "patches": []}',
      '```',
      '<analysis>嵌套分析：{"storyTime": 888}</analysis>',
      '</think>',
      '```json',
      JSON.stringify({
        storyTime: 42,
        title: '第四十二章状态提取',
        subjects: [{ id: 'character:lin-feng', type: 'character', name: '林风' }],
        patches: [
          {
            subjectId: 'character:lin-feng',
            path: '/mood',
            op: 'replace',
            value: '角色心中<think>暗想</think>并未动摇',
            summary: '心理活动包含<analysis>字面标签</analysis>',
          },
        ],
      }),
      '```',
    ].join('\n');

    const extracted = parseAxisExtraction(raw, 'emotional');
    expect(extracted.storyTime).toBe(42);
    expect(extracted.title).toBe('第四十二章状态提取');
    expect(extracted.patches).toHaveLength(1);
    expect(extracted.patches[0]?.value).toBe('角色心中<think>暗想</think>并未动摇');
    expect(extracted.patches[0]?.summary).toBe('心理活动包含<analysis>字面标签</analysis>');
  });

  it('penetrates normalizeCreativeJsonEnvelope without ambiguous-root on orphan prefix + think examples', () => {
    const raw = [
      '先推演一下本次修订的要点，参考草稿 {"fake": 1}',
      '</reasoning>',
      '<think>再检查示例 {"anotherFake": 2}</think>',
      '```json',
      '{"verdict": "pass", "note": "保留正文中的<think>心声</think>"}',
      '```',
    ].join('\n');

    const res = normalizeCreativeJsonEnvelope<{ verdict: string; note: string }>(raw, {
      root: 'object',
      allowedRootFields: ['verdict', 'note'],
      requiredRootFields: ['verdict', 'note'],
    });
    expect(res.ok).toBe(true);
    expect(res.value).toEqual({
      verdict: 'pass',
      note: '保留正文中的<think>心声</think>',
    });
    expect(res.steps).toContain('strip-reasoning-blocks');
    expect(res.issues).toEqual([]);

    const clean = normalizeCreativeJsonEnvelope<{ verdict: string }>('{"verdict":"pass"}', {
      root: 'object',
    });
    expect(clean.ok).toBe(true);
    expect(clean.status).toBe('ready');
    expect(clean.steps).not.toContain('strip-reasoning-blocks');

    const unclosed = normalizeCreativeJsonEnvelope<{ verdict: string }>(
      '<think>{"verdict":"pass"}',
      { root: 'object' },
    );
    expect(unclosed.ok).toBe(true);
    expect(unclosed.value).toEqual({ verdict: 'pass' });
  });

  it('penetrates parseStorySyncResponse across nested thinking blocks and YAML block scalar pseudo-tags', () => {
    const raw = [
      'notes: |',
      '  说明文本中出现 <think>YAML伪标签</think> 不应误触发掩蔽',
      '<think>草稿 <analysis>示例 {"summary":"假摘要","patches":[]}</analysis></think>',
      '```json',
      JSON.stringify({
        summary: '角色保持<think>冷静</think>并推进主线',
        patches: [],
      }),
      '```',
    ].join('\n');

    const res = parseStorySyncResponse(raw, {
      runId: 'run-p1-5',
      chapterId: 'ep-01',
      fieldVersions: {},
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.payload.summary).toBe('角色保持<think>冷静</think>并推进主线');
    }
  });

  it('penetrates parseAmendmentDecision and parseFocusedRepairLlmOutput with reasoning blocks', () => {
    const amendmentRaw = [
      '<thought>候选 {"decision":"reject","reason":"假裁决"}</thought>',
      '{"decision":"accept","reason":"正文包含<think>关键证据</think>","amendmentPatches":[]}',
    ].join('\n');
    const decision = parseAmendmentDecision(amendmentRaw);
    expect(decision).toEqual({
      decision: 'accept',
      reason: '正文包含<think>关键证据</think>',
      amendmentPatches: [],
    });

    const repairRaw = [
      '<scratchpad>参考 {"summary":"假","ops":[]}</scratchpad>',
      '```json',
      '{"summary":"已校正<think>状态</think>","ops":[]}',
      '```',
    ].join('\n');
    const repair = parseFocusedRepairLlmOutput(repairRaw);
    expect(repair.ok).toBe(true);
    if (repair.ok) {
      expect(repair.data.summary).toBe('已校正<think>状态</think>');
    }
  });

  it('keeps extractJson coordinate-preserving slicing for DashScope double-object after reasoning block', () => {
    const raw = '<think>{"draft":1}</think>\n{}{"real":"<think>literal</think>"}';
    const json = extractJson(raw);
    expect(JSON.parse(json)).toEqual({ real: '<think>literal</think>' });
  });

  it('penetrates modelDriver.extractStructuredJson across nested think tags, orphan close, and JSON literals', async () => {
    const { extractStructuredJson } = await import(
      '../../client/shell/main/runtime/deepInquiry/modelDriver'
    );
    const raw = [
      '先做一轮推理草稿',
      '</thinking>',
      '<think>外层 <think>内层 {"verdict":"fake"}</think> 结束</think>',
      'notes: |',
      '  YAML 内含 <think>伪标签</think>',
      '```json',
      '{"verdict":"real","inner":"角色心想<think>暗想</think>"}',
      '```',
    ].join('\n');
    const parsed = extractStructuredJson<{ verdict: string; inner: string }>(raw);
    expect(parsed).toEqual({
      verdict: 'real',
      inner: '角色心想<think>暗想</think>',
    });
  });
});
