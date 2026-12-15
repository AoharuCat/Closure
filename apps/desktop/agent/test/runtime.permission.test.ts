import { mkdtempSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('runtime permission service', () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-runtime-permission-'));
  });

  afterEach(async () => {
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
    vi.resetModules();
  });

  it('supports allow, ask, deny, and pending confirmation storage', async () => {
    const { createPermissionService } = await import('../src/runtime/permission');
    const service = createPermissionService({
      rules: [
        { action: 'allow', class: 'read', pattern: /^read_/ },
        { action: 'ask', class: 'write', pattern: /^write_/ },
        { action: 'deny', class: 'dangerous', pattern: /^delete_/ },
      ],
    });

    expect(service.evaluate({ sessionId: 's1', toolName: 'read_file' })).toMatchObject({
      action: 'allow',
      class: 'read',
    });

    expect(service.evaluate({ sessionId: 's1', toolName: 'delete_file' })).toMatchObject({
      action: 'deny',
      class: 'dangerous',
    });

    const askDecision = service.evaluate({
      sessionId: 's1',
      toolName: 'write_file',
      input: { filePath: 'chapter-01.md' },
    });

    expect(askDecision.action).toBe('ask');
    expect(service.getPending('s1')).toMatchObject({
      sessionId: 's1',
      name: 'write_file',
      input: { filePath: 'chapter-01.md' },
    });

    expect(service.resolvePending('s1', askDecision.pending.callId, true)).toMatchObject({
      approved: true,
      callId: askDecision.pending.callId,
    });
    expect(service.getPending('s1')).toBeUndefined();
  });

  it('P11 (CR 2026-08-15): the seven research read tools classify as read/allow, not the external/ask fallback', async () => {
    const { createPermissionService } = await import('../src/runtime/permission');
    const service = createPermissionService(); // DEFAULT_RULES — the skill-VM path
    for (const tool of [
      'wiki_search',
      'wiki_read',
      'web_search',
      'web_fetch',
      'render_page',
      'parse_document',
      'analyze_image',
    ]) {
      expect(service.evaluate({ sessionId: 's1', toolName: tool })).toMatchObject({
        action: 'allow',
        class: 'read',
      });
    }
    // write-classified research tool matches write rule (save_craft_doc, WP9).
    const writeEval = service.evaluate({ sessionId: 's1', toolName: 'save_craft_doc' });
    expect(writeEval.action).toBe('allow');
    expect(writeEval.class).toBe('write');
  });

  it('lets workflow runtime register and resolve confirmations by session', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime();

    const session = runtime.createSession({
      agentName: 'writer',
      projectPath,
    });

    const pending = runtime.registerPendingConfirmation(session.id, 'external_custom_tool', {
      filePath: 'outline.md',
    });
    expect(runtime.getPendingConfirmation(session.id)).toMatchObject({
      sessionId: session.id,
      name: 'external_custom_tool',
      input: { filePath: 'outline.md' },
    });

    expect(runtime.resolveConfirmation(session.id, pending.callId, false)).toMatchObject({
      approved: false,
      callId: pending.callId,
    });
    expect(runtime.getPendingConfirmation(session.id)).toBeUndefined();
  });

  it('persists discussion/execution two-tier permission mode updates for idle sessions and refuses running or invalid modes', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { evictSession } = await import('../src/agent/session');
    const runtime = createWorkflowRuntime();
    const session = runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'suggest',
    });

    expect(runtime.setSessionPermissionMode(session.id, 'discussion')).toBe(true);
    expect(runtime.getSession(session.id)?.permissionMode).toBe('discussion');
    // v0.5.0 two-tier toggle allows ordinary idle sessions to switch between discussion and execution.
    expect(runtime.setSessionPermissionMode(session.id, 'execution')).toBe(true);
    expect(runtime.getSession(session.id)?.permissionMode).toBe('execution');
    expect(runtime.setSessionPermissionMode(session.id, 'discussion')).toBe(true);
    // Legacy/non-two-tier modes remain rejected by setSessionPermissionMode.
    expect(runtime.setSessionPermissionMode(session.id, 'auto')).toBe(false);

    evictSession(session.id);
    expect(runtime.getSession(session.id, projectPath)?.permissionMode).toBe('discussion');

    const loaded = runtime.getSession(session.id, projectPath)!;
    loaded.status = 'running';
    expect(runtime.setSessionPermissionMode(session.id, 'discussion')).toBe(false);
    expect(loaded.permissionMode).toBe('discussion');
  });

  it('filters write tools in readonly sessions before model generation', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { registerBuiltinTools } = await import('../src/tool/builtin');
    registerBuiltinTools();

    let calls = 0;
    const generate = vi.fn(async (_messages, _system, tools) => {
      calls++;
      expect(tools.map((tool: any) => tool.id)).toContain('recall_story');
      expect(tools.map((tool: any) => tool.id)).not.toContain('read_file');
      expect(tools.map((tool: any) => tool.id)).not.toContain('write_file');
      expect(tools.map((tool: any) => tool.id)).not.toContain('chapter_write');
      if (calls === 1) {
        return {
          content: 'readonly ok',
          toolCalls: [
            {
              id: 'p1',
              name: 'present_result',
              arguments: JSON.stringify({ awaiting_intent_confirmation: false }),
            },
          ],
          finishReason: 'tool_calls' as const,
        };
      }
      return { content: 'readonly ok', finishReason: 'stop' as const };
    });

    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'readonly',
    } as any);

    await runtime.sendMessage({
      sessionId: session.id,
      content: 'Review this project.',
      abortSignal: new AbortController().signal,
    });

    expect(generate).toHaveBeenCalled();
  });

  it('hides write and diff tools in non-execution suggest sessions before model generation', async () => {
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const { registerBuiltinTools } = await import('../src/tool/builtin');
    registerBuiltinTools();

    const generate = vi.fn(async (_messages, system, tools) => {
      const toolIds = tools.map((tool: any) => tool.id);
      expect(toolIds).toContain('recall_story');
      expect(toolIds).not.toContain('read_file');
      expect(toolIds).not.toContain('rewrite_passage');
      expect(toolIds).not.toContain('outline_update');
      expect(toolIds).not.toContain('write_file');
      expect(toolIds).not.toContain('chapter_write');
      expect(system).not.toContain('- write_file:');
      expect(system).not.toContain('- chapter_write:');
      return { content: 'suggest policy ok', finishReason: 'stop' };
    });

    const runtime = createWorkflowRuntime({ generate });
    const session = runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'suggest',
    } as any);

    await runtime.sendMessage({
      sessionId: session.id,
      content: 'Suggest a change.',
      abortSignal: new AbortController().signal,
    });

    expect(generate).toHaveBeenCalledOnce();
  });

  it('blocks tool execution when an active skill allowed-tools list excludes the tool', async () => {
    const { assertToolAllowed } = await import('../src/runtime/toolPolicy');

    expect(() =>
      assertToolAllowed({
        toolName: 'write_file',
        sessionMode: 'auto',
        activeSkillAllowedTools: ['read_file'],
      }),
    ).toThrow(/not allowed by active skill/i);

    expect(() =>
      assertToolAllowed({
        toolName: 'read_file',
        sessionMode: 'auto',
        activeSkillAllowedTools: ['read_file'],
      }),
    ).not.toThrow();
  });
});
