import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  WorkbenchDraft,
  WorkbenchMessageInput,
  WorkbenchMessageReceipt,
  WorkbenchMessageTarget,
} from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { WorkbenchMessageReceipts } from '../src/features/agent-panel/WorkbenchMessageReceipts';
import {
  collectTerminalRecoveryIds,
  isTerminalRecoveryItem,
  type WorkbenchOutgoingMessage,
} from '../src/features/agent-panel/workbenchMessageHelpers';
import {
  WorkbenchCheckpointDraftView,
  isCheckpointDraftRecord,
} from '../src/features/agent-panel/WorkbenchCheckpointDraftView';
import { sanitizeEscalateTextForAuthor } from '../src/features/agent-panel/questionDisplayFormat';

const port = vi.hoisted(() => ({
  target: vi.fn(),
  send: vi.fn(),
  read: vi.fn(),
  list: vi.fn(),
  cancel: vi.fn(),
}));
vi.mock('../src/shared/api/workbench', () => ({
  readWorkbenchTarget: port.target,
  sendWorkbenchMessage: port.send,
  readWorkbenchMessage: port.read,
  listWorkbenchMessages: port.list,
  cancelWorkbenchMessage: port.cancel,
}));
import { useWorkbenchMessages } from '../src/features/agent-panel/useWorkbenchMessages';

const target: WorkbenchMessageTarget = {
  operation: { projectPath: '/fixture', sessionId: 'session-a', originalRequestId: 'req-a' },
  conversationId: '1',
  taskId: '2',
  attemptId: 'attempt-a',
  inputRevision: 1,
};

const makeInput = (id: string, text: string): WorkbenchMessageInput => ({ id, text, target });
const makeReceipt = (
  input: WorkbenchMessageInput,
  state: WorkbenchMessageReceipt['state'],
  parentNotification: WorkbenchMessageReceipt['parentNotification'] = 'not-required',
): WorkbenchMessageReceipt => ({
  id: input.id,
  target: input.target,
  submissionId: `sub-${input.id}`,
  state,
  parentNotification,
});

describe('R25-1 terminal recovery helpers & unblocked UI controls', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.resetAllMocks();
    port.list.mockResolvedValue({ messages: [] });
    port.target.mockResolvedValue(target);
  });
  afterEach(cleanup);

  it('classifies only confirmed terminal recovery receipts', () => {
    const termIn = makeInput('term', 'old recovery');
    const unconfIn = makeInput('unconf', 'lost ack');
    const reasonIn = makeInput('reason', 'missing sub');
    const queuedIn = makeInput('queued', 'waiting');
    const parentIn = makeInput('parent', 'parent sync');

    const items: WorkbenchOutgoingMessage[] = [
      { input: termIn, unconfirmed: false, receipt: makeReceipt(termIn, 'recovery') },
      { input: unconfIn, unconfirmed: true },
      { input: reasonIn, unconfirmed: false, recoveryReason: 'submission not recorded' },
      { input: queuedIn, unconfirmed: false, receipt: makeReceipt(queuedIn, 'queued') },
      {
        input: parentIn,
        unconfirmed: false,
        receipt: makeReceipt(parentIn, 'responded', 'recovery'),
      },
    ];

    expect(isTerminalRecoveryItem(items[0]!)).toBe(true);
    expect(isTerminalRecoveryItem(items[1]!)).toBe(false);
    expect(isTerminalRecoveryItem(items[2]!)).toBe(false);
    expect(isTerminalRecoveryItem(items[3]!)).toBe(false);
    expect(isTerminalRecoveryItem(items[4]!)).toBe(false);
    expect(collectTerminalRecoveryIds(items)).toEqual(['term']);
  });

  it('keeps dismiss and confirmed-recovery reedit clickable during historyBusy while keeping IPC actions disabled', () => {
    const termIn = makeInput('term', 'stale note');
    const queuedIn = makeInput('queued', 'still queued');
    const unconfIn = makeInput('unconf', 'unconfirmed note');
    const onDismiss = vi.fn();
    const onReedit = vi.fn();
    const onCancel = vi.fn();

    render(
      <ClosureFluentProvider>
        <WorkbenchMessageReceipts
          locale="zh-CN"
          items={[
            { input: termIn, unconfirmed: false, receipt: makeReceipt(termIn, 'recovery') },
            { input: queuedIn, unconfirmed: false, receipt: makeReceipt(queuedIn, 'queued') },
            { input: unconfIn, unconfirmed: true },
          ]}
          error={false}
          historyError={false}
          historyBusy={true}
          sendBusy={false}
          hasMore={false}
          onRefresh={vi.fn()}
          onLoadMore={vi.fn()}
          onDismiss={onDismiss}
          onReedit={onReedit}
          onCancel={onCancel}
        />
      </ClosureFluentProvider>,
    );

    const dismissButtons = screen.getAllByRole('button', { name: '清除提示' });
    const reeditButtons = screen.getAllByRole('button', { name: '重新编辑' });
    const cancelBtn = screen.getByRole('button', { name: '取消插入' });

    // Confirmed terminal recovery (item #1) stays clickable; unconfirmed (item #3) stays clickable for local dismiss only.
    expect(dismissButtons[0]).toBeEnabled();
    expect(reeditButtons[0]).toBeEnabled();
    // Queued withdraw and unconfirmed reedit remain gated on historyBusy.
    expect(cancelBtn).toBeDisabled();
    expect(reeditButtons[1]).toBeDisabled();
    expect(reeditButtons[2]).toBeDisabled();

    fireEvent.click(dismissButtons[0]!);
    fireEvent.click(reeditButtons[0]!);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(onReedit).toHaveBeenCalledTimes(1);
  });

  it('auto-dismisses terminal recovery items on new turn start and skips re-polling them on auto boundaryHint refresh', async () => {
    const termIn = makeInput('term-1', 'stale terminal recovery');
    const reasonIn = makeInput('reason-1', 'intake without submission');
    port.list.mockResolvedValue({
      messages: [
        { input: reasonIn, intakeEntryId: '11', recoveryReason: 'submission not recorded' },
        { input: termIn, intakeEntryId: '10', receipt: makeReceipt(termIn, 'recovery') },
      ],
    });
    port.read.mockImplementation(async (input: WorkbenchMessageInput) => {
      if (input.id === 'reason-1') throw new Error('workbench-message-not-found');
      return makeReceipt(input, 'recovery');
    });

    const { result, rerender } = renderHook(
      ({ boundary, running }) => useWorkbenchMessages('/fixture', 'session-a', boundary, running),
      { initialProps: { boundary: 0, running: false } },
    );

    await waitFor(() => expect(result.current.items).toHaveLength(2));
    // Auto refresh on mount did NOT poll confirmed terminal recovery item.
    expect(port.read.mock.calls.map(([arg]) => arg.id)).not.toContain('term-1');

    // Manual refresh STILL polls terminal recovery item.
    port.read.mockClear();
    await act(async () => {
      await result.current.refresh();
    });
    expect(port.read.mock.calls.map(([arg]) => arg.id)).toContain('term-1');

    // Starting a new turn (false -> true) auto-dismisses ONLY terminal recovery items.
    rerender({ boundary: 1, running: true });
    await waitFor(() => expect(result.current.items.map((i) => i.input.id)).toEqual(['reason-1']));
  });

  it('preserves autoRefresh when back-to-back boundaryHint updates overlap an in-flight refresh', async () => {
    const termIn = makeInput('term-overlap', 'stale terminal recovery');
    let resolveFirst!: (v: { messages: unknown[] }) => void;
    port.list
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValue({
        messages: [
          { input: termIn, intakeEntryId: '20', receipt: makeReceipt(termIn, 'recovery') },
        ],
      });

    const { result, rerender } = renderHook(
      ({ boundary }) => useWorkbenchMessages('/fixture', 'session-a', boundary, false),
      { initialProps: { boundary: 0 } },
    );

    rerender({ boundary: 1 });
    await act(async () => {
      resolveFirst({
        messages: [
          { input: termIn, intakeEntryId: '20', receipt: makeReceipt(termIn, 'recovery') },
        ],
      });
    });

    await waitFor(() => expect(port.list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.historyBusy).toBe(false));
    expect(port.read).not.toHaveBeenCalled();
  });
});

describe('R25-5a checkpoint draft detection and read-only view', () => {
  afterEach(cleanup);

  it('detects legacy checkpoint IDs and snapshot JSON bodies without flagging ordinary drafts', () => {
    const ref = {
      projectPath: '/fixture',
      parentSessionId: 's',
      runId: 'run-1',
      revision: 2,
      snapshotHash: 'a'.repeat(64),
    };
    expect(isCheckpointDraftRecord({ id: 'legacy-checkpoint:abc', checkpointRefs: [ref] })).toBe(
      true,
    );
    expect(
      isCheckpointDraftRecord({
        id: 'draft-json',
        checkpointRefs: [ref],
        body: JSON.stringify({ runId: 'run-1', completedNodes: ['a', 'b'], status: 'paused' }),
      }),
    ).toBe(true);
    expect(
      isCheckpointDraftRecord({
        id: 'ordinary-draft',
        checkpointRefs: [ref],
        body: 'Normal author prose referencing a past draft.',
      }),
    ).toBe(false);
  });

  it('renders structured read-only metadata from real RunSnapshot artifacts instead of raw JSON', () => {
    const prose = '暮色压过城墙，她收紧了手里的信封。';
    const ref = {
      projectPath: '/fixture',
      parentSessionId: 's',
      runId: 'run-secret',
      revision: 2,
      snapshotHash: 'b'.repeat(64),
    };
    const draft: Pick<WorkbenchDraft, 'id' | 'title' | 'body' | 'checkpointRefs'> = {
      id: 'legacy-checkpoint:xyz',
      title: '第 3 章写章记录 · 第 2 轮',
      body: JSON.stringify({
        runId: 'run-secret',
        status: 'paused',
        currentNodeId: 'multi-review-agent',
        completedNodes: ['brief-compiler-node', 'draft-writer-agent'],
        artifacts: { 'draft.initial': { text: prose } },
      }),
      checkpointRefs: [ref],
    };

    const { rerender } = render(
      <ClosureFluentProvider>
        <WorkbenchCheckpointDraftView draft={draft} locale="zh-CN" />
      </ClosureFluentProvider>,
    );

    const view = screen.getByTestId('workbench-checkpoint-draft-view');
    expect(view).toHaveTextContent('paused');
    expect(view).toHaveTextContent('multi-review-agent');
    expect(view).toHaveTextContent(`${prose.length} 字`);
    expect(view).toHaveTextContent('暮色压过城墙');
    expect(view.textContent).not.toContain('"completedNodes"');
    expect(view.textContent).not.toContain('"runId"');

    // Also supports chapter_accept.candidate.content when draft.initial is absent.
    const acceptedProse = '长街尽头只剩半盏冷灯。';
    rerender(
      <ClosureFluentProvider>
        <WorkbenchCheckpointDraftView
          draft={{
            ...draft,
            body: JSON.stringify({
              runId: 'run-secret',
              status: 'completed',
              currentNodeId: 'chapter-accept-node',
              completedNodes: ['draft-writer-agent'],
              artifacts: { chapter_accept: { candidate: { content: acceptedProse } } },
            }),
          }}
          locale="zh-CN"
        />
      </ClosureFluentProvider>,
    );
    expect(screen.getByTestId('workbench-checkpoint-draft-view')).toHaveTextContent(
      `${acceptedProse.length} 字`,
    );
    expect(screen.getByTestId('workbench-checkpoint-draft-view')).toHaveTextContent('半盏冷灯');
  });
});

describe('R25-5b sanitizeEscalateTextForAuthor English slug cleanup', () => {
  it('translates timeline, de-AI and escalate English slugs into natural Chinese', () => {
    expect(sanitizeEscalateTextForAuthor('loop cap (3) reached; escalating to user')).toBe(
      '自审修订已达上限（第3轮），交由作者决断',
    );
    expect(sanitizeEscalateTextForAuthor('loop cap 2 reached; escalating to user')).toBe(
      '自审修订已达上限（第2轮），交由作者决断',
    );
    expect(
      sanitizeEscalateTextForAuthor('classification=organic_elevation action=accept_and_sync_plan'),
    ).toBe('判定=有机升华 建议=接受并同步规划');
    expect(
      sanitizeEscalateTextForAuthor(
        'ProseCraft.trait_checklist 与 ProseCraft.ink_allocation_inverted',
      ),
    ).toBe('设定卡复读 与 笔墨倒挂');
    expect(
      sanitizeEscalateTextForAuthor(
        'SceneCraft.contrived_trait_trigger / SceneCraft.character_bone / ProseCraft.cadence',
      ),
    ).toBe('生硬触发设定 / 人物骨相 / 叙事节奏');
    expect(
      sanitizeEscalateTextForAuthor(
        '违反 ChapterBrief.ending 与 ChapterBrief.mustHide，注意 mustHide / doNotWrite 以及 doNotWrite',
      ),
    ).toBe('违反 本章收束要求 与 本章暂不揭露项，注意 暂不揭露/禁写约束 以及 本章禁写约束');
    expect(
      sanitizeEscalateTextForAuthor('去味扫描：6 命中（high 2 / medium 3 / low 1） · [high] 句式'),
    ).toBe('去味扫描：6 命中（高优 2 / 中优 3 / 低优 1） · [高优] 句式');
    expect(sanitizeEscalateTextForAuthor('角色提前获知密码（sc-8-2）')).toBe('角色提前获知密码');
    expect(sanitizeEscalateTextForAuthor('位置 sc-8-2 [p12] 需要调整')).toBe(
      '位置 第8章第2场 第12段 需要调整',
    );
  });
});
