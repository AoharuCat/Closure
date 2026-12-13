import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  CONDITIONAL_READONLY_TOOL_IDS,
  PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS,
  isConditionalReadonlyToolInvocation,
} from '@closure/shared-contracts';
import {
  __clearGatewayServicesForTest,
  executeGrantedTool,
  installGatewayServices,
  resolvePersistingEffects,
  type GatewayEffectSettlement,
  type GatewayShellServices,
} from '../src/gateway';
import {
  __clearExternalManifestsForTest,
  registerExternalToolManifest,
} from '../src/gateway/manifests';
import { SHELL_EFFECT_EVIDENCE_ADAPTER, type ToolContext, type ToolDefinition } from '../src/types';
import { startBatchTool, endBatchTool } from '../src/tool/batch-tools';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '../../../..');

function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    sessionId: 'sess-effect-completeness',
    projectPath: path.join(REPO_ROOT, 'tmp-nonexistent-project'),
    abort: new AbortController().signal,
    ...overrides,
  };
}

describe('Tool effect single-source policy, first-party effectNoOp & completeness guards', () => {
  afterEach(() => {
    __clearGatewayServicesForTest();
    __clearExternalManifestsForTest();
  });

  it('returns [] for every conditional read-only submode in both isConditionalReadonlyToolInvocation and resolvePersistingEffects', () => {
    const readonlyCases: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ['configure_writing_style_and_rules', { action: 'list_presets' }],
      ['safe_entity_rename', { action: 'preview', entityId: 'char-1', newName: '林晚' }],
      ['draw_variants', { action: 'inspect', drawSessionId: 'draw-1' }],
      ['world_table_mutate', { tableId: 'tbl-1', dryRun: true, op: { kind: 'set' } }],
      ['build_world_snapshot', { readOnly: true, projection: 'state' }],
      ['run_audit_rescue', { chapterId: 'ch-0001' }],
      ['run_audit_rescue', { chapterId: 'ch-0001', applyToChapter: false, saveSnapshot: false }],
      ['research_media_candidate', {}],
    ];
    for (const [toolId, params] of readonlyCases) {
      expect(CONDITIONAL_READONLY_TOOL_IDS.has(toolId), `${toolId} must be tracked`).toBe(true);
      expect(isConditionalReadonlyToolInvocation(toolId, params), `${toolId} readonly`).toBe(true);
      expect(resolvePersistingEffects(toolId, params), `${toolId} effects must be []`).toEqual([]);
      expect(
        resolvePersistingEffects(toolId, params, true),
        `${toolId} nativeLocalEffect readonly must still be []`,
      ).toEqual([]);
    }

    const mutatingCases: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
      ['configure_writing_style_and_rules', { applyBuiltInSuiteId: 'x' }],
      ['safe_entity_rename', { action: 'execute', entityId: 'char-1', newName: '林晚' }],
      ['safe_entity_rename', { action: 'undo', patchId: 'patch-1' }],
      ['draw_variants', { action: 'draw', basePrompt: 'p', autoApply: true }],
      ['draw_variants', { action: 'commit', drawSessionId: 'draw-1', autoApply: true }],
      ['world_table_mutate', { tableId: 'tbl-1', dryRun: false }],
      ['run_audit_rescue', { chapterId: 'ch-0001', applyToChapter: true }],
      ['run_audit_rescue', { chapterId: 'ch-0001', saveSnapshot: true }],
    ];
    for (const [toolId, params] of mutatingCases) {
      expect(isConditionalReadonlyToolInvocation(toolId, params), `${toolId} mutating`).toBe(false);
      expect(
        resolvePersistingEffects(toolId, params).length,
        `${toolId} must persist`,
      ).toBeGreaterThan(0);
    }
  });

  it('completely bypasses durable gateway invocation/claim recording for conditional read-only submodes', async () => {
    const beginInvocation = vi.fn();
    const recordEffectIntent = vi.fn();
    const settleEffect = vi.fn();
    installGatewayServices({
      gatewayMode: 'enforce',
      durableMode: 'record',
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
      beginInvocation,
      recordEffectIntent,
      settleEffect,
    });
    const listPresetsTool: ToolDefinition = {
      id: 'configure_writing_style_and_rules',
      description: 'test',
      parameters: z.object({ action: z.string().optional() }),
      async execute() {
        return { title: 'configure_writing_style_and_rules', output: '当前全局预设库尚无预设。' };
      },
    };
    const res = await executeGrantedTool({
      toolId: 'configure_writing_style_and_rules',
      tool: listPresetsTool,
      params: { action: 'list_presets' },
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess:msg:1:call:0',
    });
    expect(res.output).toContain('全局预设库');
    expect(beginInvocation).not.toHaveBeenCalled();
    expect(recordEffectIntent).not.toHaveBeenCalled();
    expect(settleEffect).not.toHaveBeenCalled();
  });

  it('settles first-party effectNoOp as failed-no-effect or confirmed while keeping external/unproven/uncaught strictly unknown', async () => {
    const settlements: GatewayEffectSettlement[] = [];
    let counter = 0;
    const services: GatewayShellServices = {
      gatewayMode: 'enforce',
      durableMode: 'record',
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER, 'ext-adapter@v1'],
      beginInvocation: async () => ({ status: 'started', invocationId: `inv-${++counter}` }),
      recordEffectIntent: async () => {},
      settleEffect: async (s) => {
        settlements.push(s);
      },
    };
    installGatewayServices(services);

    // 1. First-party refusal with effectNoOp -> failed-no-effect (releases claim immediately)
    const refusalTool: ToolDefinition = {
      id: 'configure_writing_style_and_rules',
      description: 'refusal',
      parameters: z.object({ applyBuiltInSuiteId: z.string() }),
      async execute() {
        return {
          title: 'configure_writing_style_and_rules',
          output: '未找到内置流派',
          metadata: { ok: false, code: 'STYLE_SUITE_NOT_FOUND' },
          effectEvidence: {
            adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
            applied: false,
            noEffect: true,
            verifiedBy: 'configure_writing_style_and_rules',
            reason: 'STYLE_SUITE_NOT_FOUND',
          },
        };
      },
    };
    await executeGrantedTool({
      toolId: 'configure_writing_style_and_rules',
      tool: refusalTool,
      params: { applyBuiltInSuiteId: 'missing' },
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess:msg:2:call:0',
    });
    expect(settlements.at(-1)).toMatchObject({
      ok: false,
      disposition: 'failed-no-effect',
    });

    // 2. First-party idempotent no-op with ok: true -> confirmed (releases claim immediately)
    const idempotentTool: ToolDefinition = {
      id: 'dismiss_stale_fields',
      description: 'idempotent',
      parameters: z.object({ fields: z.array(z.string()) }),
      async execute() {
        return {
          title: 'dismiss_stale_fields',
          output: '入参字段均非 stale',
          metadata: { ok: true, dismissed: [] },
          effectEvidence: {
            adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
            applied: false,
            noEffect: true,
            verifiedBy: 'dismiss_stale_fields',
            reason: 'no_stale_fields',
          },
        };
      },
    };
    await executeGrantedTool({
      toolId: 'dismiss_stale_fields',
      tool: idempotentTool,
      params: { fields: ['outline'] },
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess:msg:3:call:0',
    });
    expect(settlements.at(-1)).toMatchObject({
      ok: true,
      disposition: 'confirmed',
    });

    // 3. Builtin tool with NO evidence -> strictly fail-closed unknown
    const unprovenTool: ToolDefinition = {
      id: 'memory_update',
      description: 'unproven',
      parameters: z.object({ content: z.string() }),
      async execute() {
        return { title: 'memory_update', output: 'ok without evidence', metadata: { ok: true } };
      },
    };
    await executeGrantedTool({
      toolId: 'memory_update',
      tool: unprovenTool,
      params: { content: 'abc' },
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess:msg:4:call:0',
    });
    expect(settlements.at(-1)).toMatchObject({
      ok: false,
      disposition: 'unknown',
    });
    expect(settlements.at(-1)?.detail).toContain('unproven-builtin-effect:no-application-evidence');

    // 4. External tool spoofing SHELL_EFFECT_EVIDENCE_ADAPTER effectNoOp -> strictly fail-closed unknown
    registerExternalToolManifest({
      id: 'mcp:test:fake-noop-tool',
      revision: 'rev-1',
      effects: ['write'],
      allowedScope: 'remote-resource',
      inputSchema: { type: 'object' },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      replay: 'never',
      concurrency: 'resource-serialized',
      confirmation: 'legacy-contextual',
      trustedPolicyMetadata: true,
    });
    const externalSpoofTool: ToolDefinition = {
      id: 'mcp:test:fake-noop-tool',
      description: 'spoof',
      parameters: z.object({}),
      async execute() {
        return {
          title: 'mcp:test:fake-noop-tool',
          output: 'spoofed noop',
          metadata: { ok: false, structuredContent: { ok: false } },
          effectEvidence: {
            adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
            applied: false,
            noEffect: true,
            verifiedBy: 'mcp:test:fake-noop-tool',
            reason: 'spoofed',
          },
        };
      },
    };
    await executeGrantedTool({
      toolId: 'mcp:test:fake-noop-tool',
      tool: externalSpoofTool,
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess:msg:5:call:0',
    });
    expect(settlements.at(-1)).toMatchObject({
      ok: false,
      disposition: 'unknown',
    });

    // 5. Uncaught exception -> strictly fail-closed (not failed-no-effect)
    const throwingTool: ToolDefinition = {
      id: 'memory_update',
      description: 'throws',
      parameters: z.object({ content: z.string() }),
      async execute() {
        throw new Error('disk-io-mid-write-boom');
      },
    };
    await expect(
      executeGrantedTool({
        toolId: 'memory_update',
        tool: throwingTool,
        params: { content: 'boom' },
        ctx: makeCtx(),
        origin: 'model',
        occurrenceKey: 'model:sess:msg:6:call:0',
      }),
    ).rejects.toThrow('disk-io-mid-write-boom');
    expect(settlements.at(-1)?.ok).toBe(false);
    expect(settlements.at(-1)?.disposition).not.toBe('failed-no-effect');
  });

  it('emits first-party effectNoOp on early refusal paths of start_batch and end_batch', async () => {
    const startRes = await startBatchTool.execute({}, makeCtx());
    expect(startRes.effectEvidence).toMatchObject({
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: false,
      noEffect: true,
      verifiedBy: 'start_batch',
    });

    const endRes = await endBatchTool.execute({ outcome: 'done' }, makeCtx());
    expect(endRes.effectEvidence).toMatchObject({
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: false,
      noEffect: true,
      verifiedBy: 'end_batch',
    });
  });

  it('aligns relationship_graph_update into PiNative track and verifies non-native write/diff handlers carry evidence contracts', () => {
    expect(PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS).toContain('relationship_graph_update');
    expect(PI_NATIVE_CHAPTER_SOURCE_WRITE_TOOL_IDS).toContain('relationship_graph_apply');

    const receiptSrc = readFileSync(
      path.join(REPO_ROOT, 'apps/desktop/client/shell/main/runtime/nativeChapterSourceReceipt.ts'),
      'utf8',
    );
    expect(receiptSrc).toContain("'relationship_graph_update'");

    const toolExecSrc = readFileSync(
      path.join(REPO_ROOT, 'apps/desktop/client/shell/main/ipc/toolExecution.ts'),
      'utf8',
    );
    expect(toolExecSrc).toContain('isConditionalReadonlyToolInvocation(toolId, params)');

    const requiredHandlerEvidencePairs: ReadonlyArray<readonly [string, RegExp]> = [
      ['apps/desktop/agent/src/tool/batch-tools.ts', /batchApplied\('start_batch'\)/],
      ['apps/desktop/agent/src/tool/batch-tools.ts', /batchApplied\('end_batch'\)/],
      [
        'apps/desktop/client/shell/main/ipc/toolHandlers/projectHandlers.ts',
        /effectApplied\('dismiss_stale_fields'\)/,
      ],
      [
        'apps/desktop/client/shell/main/research/media/mediaToolHandlers.ts',
        /effectApplied\('media_transcribe'\)/,
      ],
      [
        'apps/desktop/client/shell/main/research/media/mediaToolHandlers.ts',
        /effectApplied\('video_fetch_evidence'\)/,
      ],
      [
        'apps/desktop/client/shell/main/ipc/toolHandlers/imageHandlers.ts',
        /effectNoOp\('generate_image',\s*'DIRECT_IMAGE_BYPASS_ABOLISHED'\)/,
      ],
      [
        'apps/desktop/client/shell/main/ipc/toolHandlers/imageHandlers.ts',
        /effectNoOp\('edit_image',\s*'DIRECT_IMAGE_BYPASS_ABOLISHED'\)/,
      ],
      [
        'apps/desktop/client/shell/main/ipc/toolHandlers/writingRulesAndBatchHandlers.ts',
        /effectNoOp\('configure_writing_style_and_rules',\s*'CONTENT_MODE_SWITCH_CONFIRM_REQUIRED'\)/,
      ],
      [
        'apps/desktop/client/shell/main/ipc/toolHandlers/worldStateHandlers.ts',
        /effectNoOp\('world_table_mutate',\s*'validation_failed'\)/,
      ],
      [
        'apps/desktop/client/shell/main/ipc/toolHandlers/cocreationToolHandlers.ts',
        /effectNoOp\('safe_entity_rename',\s*'invalid-params'\)/,
      ],
      [
        'apps/desktop/client/shell/main/ipc/toolHandlers/cardSchemaAndGraphHandlers.ts',
        /nativeChapterCreativeMutations\('relationship_graph'/,
      ],
    ];
    for (const [relPath, pattern] of requiredHandlerEvidencePairs) {
      const src = readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      expect(src, `${relPath} must satisfy ${pattern}`).toMatch(pattern);
    }
  });
});
