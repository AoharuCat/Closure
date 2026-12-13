import { mkdtempSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMessage } from '../src/types';

// ─────────────────────────────────────────────────────────────────────────────
// classifyRetention 分类锚（W3 09-23-e9-followup 战线 A 落地后的现行语义）：
// - 体量分类三锚不变：tool >2000 字符 compressible / 小 normal / user critical；
// - D-A1 豁免（原 D-4 复活为标记+消费一体件）：tool 消息带
//   metadata.activeSkill.kind === 'methodology' → critical——方法论 skill 预载
//   载荷永不进压缩段，消费点 = context/exemption.ts extractExemptMessages；
// - 非方法论 skill 载荷（无 kind / 非 methodology kind）仍按体量分类（skill 工具
//   可重载兜底 + 多 skill 累积不该吃豁免预算）；
// - addMessage 对调用方预标 retention 的消息不覆盖（既有尊重语义）。
// ─────────────────────────────────────────────────────────────────────────────

function toolMessage(id: string, toolResults: SessionMessage['toolResults']): SessionMessage {
  return { id, role: 'tool', content: '', createdAt: Date.now(), toolResults };
}

describe('classifyRetention（经 addMessage 生效）', () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-retention-'));
  });

  afterEach(async () => {
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
    vi.resetModules();
  });

  async function addAndReturn(message: SessionMessage): Promise<SessionMessage> {
    const { createSession, addMessage } = await import('../src/agent/session');
    const session = createSession({ agentName: 'writer', projectPath });
    addMessage(session.id, message);
    return message;
  }

  it('large tool output stays compressible（既有行为锚）', async () => {
    const message = await addAndReturn(
      toolMessage('m1', [{ toolCallId: 't1', toolName: 'read_file', output: 'x'.repeat(3000) }]),
    );
    expect(message.retention).toBe('compressible');
  });

  it('small tool output stays normal（既有行为锚）', async () => {
    const message = await addAndReturn(
      toolMessage('m1', [{ toolCallId: 't1', toolName: 'read_file', output: 'short' }]),
    );
    expect(message.retention).toBe('normal');
  });

  it('user messages stay critical（既有行为锚）', async () => {
    const { createSession, addMessage } = await import('../src/agent/session');
    const session = createSession({ agentName: 'writer', projectPath });
    const message: SessionMessage = {
      id: 'm1',
      role: 'user',
      content: '回答第一问',
      createdAt: Date.now(),
    };
    addMessage(session.id, message);
    expect(message.retention).toBe('critical');
  });

  it('skill payload with methodology kind → critical（W3 D-A1 豁免——方法论载荷先于体量分类，反转原 CR-1 撤除锚）', async () => {
    const message = await addAndReturn(
      toolMessage('m1', [
        {
          toolCallId: 't1',
          toolName: 'skill',
          output: 'x'.repeat(3000),
          metadata: {
            activeSkill: {
              name: 'six-step-method',
              allowedTools: [],
              permission: 'suggest',
              kind: 'methodology',
            },
          },
        },
      ]),
    );
    expect(message.retention).toBe('critical');
  });

  it('small methodology payload → critical（豁免判定先于体量分类，小载荷同样豁免）', async () => {
    const message = await addAndReturn(
      toolMessage('m1', [
        {
          toolCallId: 't1',
          toolName: 'skill',
          output: '六问骨架（短）',
          metadata: {
            activeSkill: {
              name: 'six-step-method',
              kind: 'methodology',
              allowedTools: [],
              permission: 'suggest',
            },
          },
        },
      ]),
    );
    expect(message.retention).toBe('critical');
  });

  it('非方法论 skill 载荷（无 kind）仍按体量分类（大输出 compressible——反向锚）', async () => {
    const message = await addAndReturn(
      toolMessage('m1', [
        {
          toolCallId: 't1',
          toolName: 'skill',
          output: 'x'.repeat(3000),
          metadata: {
            activeSkill: { name: 'some-craft-skill', allowedTools: [], permission: 'suggest' },
          },
        },
      ]),
    );
    expect(message.retention).toBe('compressible');
  });

  it('非方法论 skill 载荷（kind 非 methodology 值）仍按体量分类（小输出 normal）', async () => {
    const message = await addAndReturn(
      toolMessage('m1', [
        {
          toolCallId: 't1',
          toolName: 'skill',
          output: 'short',
          metadata: {
            activeSkill: { name: 'craft', kind: 'other', allowedTools: [], permission: 'suggest' },
          },
        },
      ]),
    );
    expect(message.retention).toBe('normal');
  });

  it('addMessage 预标 retention 被尊重（不覆盖调用方标记——预标 critical 同样进入豁免消费面）', async () => {
    const message = await addAndReturn({
      ...toolMessage('m1', [{ toolCallId: 't1', toolName: 'read_file', output: 'x'.repeat(3000) }]),
      retention: 'critical',
    });
    expect(message.retention).toBe('critical');
  });

  it('retention + toolResults metadata 经 JSONL 落盘 → loadMessagesFromFile 读回仍在（CR-3 roundtrip 钉——豁免机制存亡押在 appendMessageToFile 序列化细节上：丢字段则重启后下次压缩静默失去豁免）', async () => {
    const { createSession, addMessage } = await import('../src/agent/session');
    const { loadMessagesFromFile } = await import('../src/agent/persistence');
    const session = createSession({ agentName: 'writer', projectPath });

    // 方法论 skill 载荷 tool 消息——走真分类器（addMessage → classifyRetention）标
    // critical 后经 appendMessageToFile 落 JSONL，随后直读磁盘文件回读（不经内存 LRU，
    // 钉的是序列化往返本身）。
    addMessage(
      session.id,
      toolMessage('m1', [
        {
          toolCallId: 't1',
          toolName: 'skill',
          output: 'x'.repeat(3000),
          metadata: {
            activeSkill: {
              name: 'six-step-method',
              allowedTools: [],
              permission: 'suggest',
              kind: 'methodology',
            },
          },
        },
      ]),
    );

    const reloaded = loadMessagesFromFile(projectPath, session.id);
    const original = reloaded.find((m) => m.id === 'm1');
    expect(original).toBeDefined();
    // 豁免标记跨重启存活：retention 字段在 JSONL 往返后仍是 critical。
    expect(original?.retention).toBe('critical');
    // toolResults metadata（豁免判定输入 activeSkill.kind）同样完整回读。
    const activeSkill = original?.toolResults?.[0]?.metadata?.activeSkill as
      | { kind?: string }
      | undefined;
    expect(activeSkill?.kind).toBe('methodology');
  });
});
