import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDb } from '../../../../agent/src/agent/persistence';
import { loadBatchRuns, clearActiveBatchStamp } from '../../../../agent/src/tool/batch-state';
import type { SessionMessage } from '../../../../agent/src/types';
import {
  BATCH_BODY,
  batchModelScript,
  chapterCall,
  openBatchNativeWorkflow,
  writeBatchNativeProject,
} from './fixtures/batchNativeWorkflowFixture';
import { rmBestEffort } from './piDurableFixture';

const closers: (() => Promise<void>)[] = [],
  roots: string[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  for (const root of roots.splice(0)) {
    closeDb(root);
    clearActiveBatchStamp(root);
    rmBestEffort(root);
  }
});
const outputs = (messages: readonly SessionMessage[], tool: string) =>
  messages
    .flatMap((message) => (message.role === 'tool' ? (message.toolResults ?? []) : []))
    .filter((result) => result.toolName === tool)
    .map((result) => result.output);
const calls = (messages: readonly SessionMessage[]) =>
  messages.flatMap((message) => (message.role === 'assistant' ? (message.toolCalls ?? []) : []));
const root = () => {
  const path = mkdtempSync(join(tmpdir(), 'native-paused-batch-'));
  roots.push(path);
  writeBatchNativeProject(path);
  return path;
};

describe('actual native batch paused chapter integration', () => {
  it('hands_off+trust resumes the persisted warn pause inside its original tool and produces both candidates without another author turn', async () => {
    const projectPath = root();
    const script = batchModelScript({
      leader: [
        {
          content: '切档。',
          toolCalls: [
            {
              name: 'set_participation_gear',
              args: { gear: 'hands_off', trustAdjudication: true },
            },
          ],
        },
        { content: '启动批量。', toolCalls: [{ name: 'start_batch', args: { lineTag: 'main' } }] },
        { content: '写第2章。', toolCalls: [chapterCall('ep0', 'ch-0', '城郊突破')] },
        { content: '写第3章。', toolCalls: [chapterCall('ep1', 'ch-1', '锚点收束')] },
        { content: '收口。', toolCalls: [{ name: 'end_batch', args: { outcome: 'done' } }] },
        { content: 'L0 全景 + 两章候选验收清单。' },
      ],
      routeDecisions: ['accept_as_truth', 'escalate_user'],
      severities: [undefined, 'warn'],
      adjudication: 'accept',
    });
    const fixture = await openBatchNativeWorkflow(projectPath, script);
    closers.push(fixture.close);
    const session = fixture.runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'auto',
    });
    const messages = await fixture.turn(session.id, '放手把主线写完，灰区你采信初审就行');
    expect(
      messages.filter(
        (message) => message.role === 'user' && message.kind !== 'session_state_note',
      ),
    ).toHaveLength(1);
    expect(outputs(messages, 'set_participation_gear')[0]).toContain('参与档位已设置为 hands_off');
    expect(outputs(messages, 'set_participation_gear')[0]).toContain('trustAdjudication=true');
    expect(fixture.runtime.getSession(session.id)).toMatchObject({
      participationGear: 'hands_off',
      trustAdjudication: true,
    });
    expect(outputs(messages, 'start_batch')[0]).toContain('档位=hands_off');
    const chapterOutputs = outputs(messages, 'write_chapter');
    expect(chapterOutputs).toHaveLength(2);
    expect(chapterOutputs[0], JSON.stringify(fixture.diagnostic())).toContain(
      'route: accept_as_truth',
    );
    expect(chapterOutputs[1]).toContain('route: escalate_user');
    expect(chapterOutputs[1]).toContain('【全自动采信】灰区裁决器初审建议「接受为真相」');
    expect(chapterOutputs[1]).not.toContain('请你裁决');
    expect(chapterOutputs[1]).toContain('已生成章节候选（chapter ch-1）');
    expect(outputs(messages, 'end_batch')[0]).toContain('收口（done）');
    expect(loadBatchRuns(projectPath)![0].status).toBe('done');
    const last = messages.filter((message) => message.role === 'assistant').at(-1)!;
    expect(last.content).toContain('验收清单');
    expect(last.batchKind).toBe('report');
    expect(script.notes[0]).not.toContain('批量写作协议');
    expect(outputs(messages, 'start_batch')[0]).toContain('批量写作协议');
    const pause = fixture.checkpoints.find((checkpoint) => checkpoint.status === 'paused');
    expect(pause).toBeDefined();
    expect(fixture.consumes).toEqual([pause!.runId]);
    expect(
      fixture.reads.some((read) => read.runId === pause!.runId && read.status === 'paused'),
    ).toBe(true);
    expect(fixture.rows().checkpoints.length).toBeGreaterThan(1);
    expect(fixture.rows().bindings.length).toBeGreaterThan(1);
    expect(script.phases.filter((phase) => phase === 'draft')).toHaveLength(2);
    expect(
      calls(messages)
        .filter((call) => call.name === 'write_chapter')
        .map((call) => JSON.parse(call.arguments).chapterId),
    ).toEqual(['ch-0', 'ch-1']);
  }, 120_000);

  it('smart keeps the real old chapter paused until exact author acceptance, then writes only the remaining chapter and refuses stale control without replay', async () => {
    const projectPath = root();
    const script = batchModelScript({
      leader: [
        { content: '启动批量。', toolCalls: [{ name: 'start_batch', args: { lineTag: 'main' } }] },
        {
          content: '走向单：4场2章，先写第2章。',
          toolCalls: [chapterCall('ep0', 'ch-0', '城郊突破')],
        },
        { content: '灰区上发，请作者裁决，停止批量。' },
        { content: '原章已通过作者审核，对账。', toolCalls: [{ name: 'batch_status', args: {} }] },
        { content: '只写第3章。', toolCalls: [chapterCall('ep1', 'ch-1', '锚点收束')] },
        { content: '收口。', toolCalls: [{ name: 'end_batch', args: { outcome: 'done' } }] },
        { content: 'L0：作者裁决后剩余章候选已完成。' },
      ],
      routeDecisions: ['escalate_user', 'accept_as_truth'],
      severities: ['warn', undefined],
      adjudication: 'parse-fail',
    });
    const fixture = await openBatchNativeWorkflow(projectPath, script);
    closers.push(fixture.close);
    const session = fixture.runtime.createSession({
      agentName: 'writer',
      projectPath,
      mode: 'auto',
    });
    const originalChapterHash = createHash('sha256').update(fixture.chapter('ch-0')).digest('hex');
    const first = await fixture.turn(session.id, '全权把主线写到锚点');
    expect(calls(first).filter((call) => call.name === 'write_chapter')).toHaveLength(1);
    expect(outputs(first, 'write_chapter')[0], JSON.stringify(fixture.diagnostic())).toContain(
      'route: escalate_user',
    );
    expect(outputs(first, 'write_chapter')[0]).toContain('[warn]');
    expect(outputs(first, 'write_chapter')[0]).toContain('未自动采信，请你裁决');
    const last = first.filter((message) => message.role === 'assistant').at(-1)!;
    expect(last.toolCalls).toBeUndefined();
    expect(last.content).toContain('灰区');
    expect(loadBatchRuns(projectPath)![0].status).toBe('running');
    const paused = fixture.runtime.getChainSnapshot(session.id)!;
    expect(paused.status).toBe('paused');
    expect(fixture.consumes).toHaveLength(0);
    expect(script.phases.filter((phase) => phase === 'draft')).toHaveLength(1);
    expect(fixture.chapter('ch-0')).not.toContain(BATCH_BODY);
    expect(fixture.hasChapter('ch-1')).toBe(false);
    expect(fixture.remoteCalls.filter((tool) => tool === 'chapter_read')).toHaveLength(1);
    expect(fixture.sourceReads).toContainEqual(
      expect.objectContaining({
        kind: 'native-chapter-source-read',
        toolId: 'chapter_read',
        read: expect.objectContaining({
          chapterId: 'ch-0',
          relativePath: 'chapters/ch-0.md',
          sha256: originalChapterHash,
        }),
      }),
    );
    const oldAttempts = fixture.rows().attempts;
    const accepted = await fixture.accept(session.id, 'ch-0', paused.runId);
    expect(accepted.status, JSON.stringify(accepted)).toBe('completed');
    expect(accepted.chapterPersisted).toBe(true);
    expect(fixture.consumes).toEqual([paused.runId]);
    expect(fixture.chapter('ch-0')).toContain(BATCH_BODY);
    expect(fixture.chapter('ch-0')).toContain('order: 2');
    expect(fixture.hasChapter('ch-1')).toBe(false);
    // Completion notification is an actual bounded native report; wait for its lifecycle before the next author turn.
    await vi.waitFor(
      () => expect(fixture.runtime.getRunState(session.id)?.status).not.toBe('running'),
      { timeout: 10_000 },
    );
    const callsBeforeStale = fixture.physicalCalls(),
      rowsBeforeStale = fixture.rows();
    const stale = await fixture.accept(session.id, 'ch-0', paused.runId);
    expect(stale.status).toBe('error');
    expect(fixture.physicalCalls()).toBe(callsBeforeStale);
    expect(fixture.rows()).toEqual(rowsBeforeStale);
    for (const attempt of oldAttempts) expect(fixture.rows().attempts).toContainEqual(attempt);
    const second = await fixture.turn(session.id, '第2章我已在审核卡接受为真相，继续剩余场');
    expect(outputs(second, 'batch_status')[0]).toContain('2/4 场已完成');
    expect(
      calls(second)
        .filter((call) => call.name === 'write_chapter')
        .map((call) => JSON.parse(call.arguments).chapterId),
    ).toEqual(['ch-1']);
    expect(outputs(second, 'write_chapter')[0]).toContain('route: accept_as_truth');
    expect(outputs(second, 'end_batch')[0]).toContain('收口（done）');
    expect(loadBatchRuns(projectPath)![0].status).toBe('done');
    expect(second.filter((message) => message.role === 'assistant').at(-1)!.batchKind).toBe(
      'report',
    );
    expect(script.phases.filter((phase) => phase === 'draft')).toHaveLength(2);
    expect(fixture.chapter('ch-0')).toContain(BATCH_BODY);
  }, 120_000);
});
