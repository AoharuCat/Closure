import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChainModelFallback, ModelConfig, WorkbenchTaskView } from '@closure/shared-contracts';
import { WorkbenchTaskDetails } from '../src/features/agent-panel/WorkbenchTaskDetails';
import { useAppStore } from '../src/shared/store/appStore';

const modelConfig: ModelConfig = {
  keys: [
    {
      id: 'key_local',
      name: 'Local llama',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: 'local-key',
      models: [
        { id: 'qwen', alias: 'Qwen Local', capability: 'text', enabled: true },
        { id: 'other-model', alias: 'Other', capability: 'text', enabled: true },
      ],
    },
    {
      id: 'key_cloud',
      name: 'Cloud Relay',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'cloud-key',
      models: [{ id: 'gpt-x', alias: 'GPT X', capability: 'text', enabled: true }],
    },
  ],
};

function view(attempts?: readonly Record<string, unknown>[]): WorkbenchTaskView {
  const operation = {
    projectPath: '/fixture',
    sessionId: 'child-a',
    originalRequestId: 'request-a',
  };
  return {
    projectPath: '/fixture',
    workId: 'work-a',
    parentSessionId: 'parent-a',
    sessionId: 'child-a',
    conversationId: '20',
    operation,
    observedAtMs: 1,
    consistency: 'sequential-reads',
    selection: 'current',
    ancestry: [{ sessionId: 'parent-a', conversationId: '10' }],
    goal: { status: 'unavailable', reason: 'fixture' },
    boundary: { status: 'unavailable', reason: 'fixture' },
    current: { status: 'unavailable', reason: 'fixture' },
    tasks: [],
    unavailableTaskIds: [],
    recovery: { status: 'unavailable', reason: 'fixture' },
    usage: {
      status: 'available',
      value: {
        scope: 'selected-conversation-tasks',
        operation,
        complete: true,
        knownTokens: 15,
        calls: 1,
        heldTokens: 0,
        hasUnknown: false,
        hasViolation: false,
        cost: { status: 'unavailable', reason: 'fixture' },
        attempts: attempts ?? [
          {
            attemptId: 'attempt-a',
            conversationId: '20',
            taskId: '30',
            phase: 'draft',
            modelRef: { keyId: 'key_local', modelId: 'qwen' },
            providerId: 'provider-a',
            status: 'unknown',
            physicalTarget: {
              protocol: 'openai-compatible',
              modelRef: { keyId: 'key_cloud', modelId: 'gpt-x' },
              fallbackIndex: 1,
            },
          },
        ],
      },
    },
  } as unknown as WorkbenchTaskView;
}

afterEach(() => {
  cleanup();
});

describe('WorkbenchTaskDetails 实际供应商与回退记录', () => {
  it('每次尝试显示供应商 / 模型与物理目标；同 phase 回退匹配到尝试，其余回退作为记录列出', () => {
    const previous = useAppStore.getState().modelConfig;
    useAppStore.setState({ modelConfig } as any);
    const modelFallbacks: ChainModelFallback[] = [
      {
        runId: 'run-1',
        nodeId: 'draft-writer-agent',
        role: 'writer',
        phase: 'draft',
        from: { keyId: 'key_cloud', modelId: 'gpt-x' },
        to: { keyId: 'key_local', modelId: 'qwen' },
        reason: 'quota: HTTP 429',
        attempt: 1,
      },
      {
        runId: 'run-1',
        nodeId: 'draft-writer-agent',
        role: 'writer',
        phase: 'review',
        from: { keyId: 'key_cloud', modelId: 'gpt-x' },
        to: { keyId: 'key_local', modelId: 'qwen' },
        reason: 'safety:enhanced-safety-refusal',
        attempt: 2,
      },
    ];
    try {
      render(
        <WorkbenchTaskDetails
          locale="en-US"
          view={view([
            {
              attemptId: 'attempt-a',
              conversationId: '20',
              taskId: '30',
              phase: 'draft',
              modelRef: { keyId: 'key_local', modelId: 'qwen' },
              providerId: 'provider-a',
              status: 'unknown',
              physicalTarget: {
                protocol: 'openai-compatible',
                modelRef: { keyId: 'key_local', modelId: 'qwen' },
                fallbackIndex: 1,
              },
            },
          ])}
          loading={false}
          failed={false}
          modelFallbacks={modelFallbacks}
          onRefresh={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByText(/Task and execution/));
      fireEvent.click(screen.getByText('Model calls and usage'));
      expect(screen.getByText('Admitted model route · Local llama / qwen')).toBeInTheDocument();
      expect(
        screen.getByText('Recorded physical route · Local llama / qwen · fallback index 1'),
      ).toBeInTheDocument();
      const matched = screen.getByText(
        'Model fallback: Cloud Relay / gpt-x → Local llama / qwen · attempt 1 · quota or rate limit',
      );
      expect(matched.className).toContain('workbench-child-fallback');
      expect(matched.getAttribute('data-model-fallback-attempt')).toBe('1');
      const loose = screen.getByText(
        'Model fallback: Cloud Relay / gpt-x → Local llama / qwen · attempt 2 · safety refusal fallback',
      );
      expect(loose.closest('.workbench-child-fallbacks')).not.toBeNull();
    } finally {
      useAppStore.setState({ modelConfig: previous } as any);
    }
  });

  it('旧数据：无 modelFallbacks、无已知连接名时回退 keyId / modelId，不渲染伪造回退记录', () => {
    const previous = useAppStore.getState().modelConfig;
    useAppStore.setState({ modelConfig: { keys: [] } } as any);
    try {
      render(
        <WorkbenchTaskDetails
          locale="en-US"
          view={view()}
          loading={false}
          failed={false}
          onRefresh={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByText(/Task and execution/));
      fireEvent.click(screen.getByText('Model calls and usage'));
      expect(screen.getByText('Admitted model route · key_local / qwen')).toBeInTheDocument();
      expect(
        screen.getByText('Recorded physical route · key_cloud / gpt-x · fallback index 1'),
      ).toBeInTheDocument();
      expect(document.querySelectorAll('.workbench-child-fallback')).toHaveLength(0);
      expect(document.querySelector('.workbench-child-fallbacks')).toBeNull();
    } finally {
      useAppStore.setState({ modelConfig: previous } as any);
    }
  });

  it('同一目标模型两次回退：按 physicalTarget/fallbackIndex 与 attempt 序号唯一归因，各展示一次', () => {
    const previous = useAppStore.getState().modelConfig;
    useAppStore.setState({ modelConfig } as any);
    const first: ChainModelFallback = {
      runId: 'run-1',
      nodeId: 'draft-writer-agent',
      role: 'writer',
      phase: 'draft',
      from: { keyId: 'key_cloud', modelId: 'gpt-x' },
      to: { keyId: 'key_local', modelId: 'qwen' },
      reason: 'quota: HTTP 429',
      attempt: 1,
    };
    const second: ChainModelFallback = {
      runId: 'run-2',
      nodeId: 'draft-writer-agent',
      role: 'writer',
      phase: 'draft',
      from: { keyId: 'key_cloud', modelId: 'gpt-x' },
      to: { keyId: 'key_local', modelId: 'qwen' },
      reason: 'safety:enhanced-safety-refusal',
      attempt: 2,
    };
    const attempts = [
      {
        attemptId: 'attempt-a',
        conversationId: '20',
        taskId: '30',
        phase: 'draft',
        modelRef: { keyId: 'key_local', modelId: 'qwen' },
        providerId: 'provider-a',
        status: 'unknown',
        physicalTarget: {
          protocol: 'openai-compatible',
          modelRef: { keyId: 'key_local', modelId: 'qwen' },
          fallbackIndex: 1,
        },
      },
      {
        attemptId: 'attempt-b',
        conversationId: '20',
        taskId: '31',
        phase: 'draft',
        modelRef: { keyId: 'key_local', modelId: 'qwen' },
        providerId: 'provider-a',
        status: 'unknown',
      },
    ];
    try {
      render(
        <WorkbenchTaskDetails
          locale="en-US"
          view={view(attempts)}
          loading={false}
          failed={false}
          modelFallbacks={[first, second]}
          onRefresh={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByText(/Task and execution/));
      fireEvent.click(screen.getByText('Model calls and usage'));
      const quota = screen.getByText(
        'Model fallback: Cloud Relay / gpt-x → Local llama / qwen · attempt 1 · quota or rate limit',
      );
      const safety = screen.getByText(
        'Model fallback: Cloud Relay / gpt-x → Local llama / qwen · attempt 2 · safety refusal fallback',
      );
      expect(quota.closest('.workbench-child-fallbacks')).toBeNull();
      expect(safety.closest('.workbench-child-fallbacks')).toBeNull();
      expect(document.querySelectorAll('.workbench-child-fallback')).toHaveLength(2);
    } finally {
      useAppStore.setState({ modelConfig: previous } as any);
    }
  });

  it('不同 run 的同类模型同 phase 无法唯一区分：不猜归属，两条回退均留在 loose 且不重复展示', () => {
    const previous = useAppStore.getState().modelConfig;
    useAppStore.setState({ modelConfig } as any);
    const attempts = [
      {
        attemptId: 'attempt-draft',
        conversationId: '20',
        taskId: '30',
        phase: 'draft',
        modelRef: { keyId: 'key_local', modelId: 'qwen' },
        providerId: 'provider-a',
        status: 'unknown',
      },
    ];
    const older: ChainModelFallback = {
      runId: 'run-old',
      nodeId: 'draft-writer-agent',
      role: 'writer',
      phase: 'draft',
      from: { keyId: 'key_cloud', modelId: 'gpt-x' },
      to: { keyId: 'key_local', modelId: 'qwen' },
      reason: 'quota: HTTP 429',
      attempt: 1,
    };
    const newer: ChainModelFallback = {
      ...older,
      runId: 'run-new',
      nodeId: 'multi-review-agent',
      role: 'reviewer',
      reason: 'safety:enhanced-safety-refusal',
    };
    try {
      render(
        <WorkbenchTaskDetails
          locale="en-US"
          view={view(attempts)}
          loading={false}
          failed={false}
          modelFallbacks={[older, newer]}
          onRefresh={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByText(/Task and execution/));
      fireEvent.click(screen.getByText('Model calls and usage'));
      const quota = screen.getByText(
        'Model fallback: Cloud Relay / gpt-x → Local llama / qwen · attempt 1 · quota or rate limit',
      );
      const safety = screen.getByText(
        'Model fallback: Cloud Relay / gpt-x → Local llama / qwen · attempt 1 · safety refusal fallback',
      );
      expect(quota.closest('.workbench-child-fallbacks')).not.toBeNull();
      expect(safety.closest('.workbench-child-fallbacks')).not.toBeNull();
      expect(document.querySelectorAll('.workbench-child-fallback')).toHaveLength(2);
    } finally {
      useAppStore.setState({ modelConfig: previous } as any);
    }
  });

  it('不同 run 的同类模型按 phase 可唯一区分：仅同 phase 的回退归入尝试，其余留 loose', () => {
    const previous = useAppStore.getState().modelConfig;
    useAppStore.setState({ modelConfig } as any);
    const attempts = [
      {
        attemptId: 'attempt-review',
        conversationId: '20',
        taskId: '30',
        phase: 'review',
        modelRef: { keyId: 'key_local', modelId: 'qwen' },
        providerId: 'provider-a',
        status: 'unknown',
      },
    ];
    const older: ChainModelFallback = {
      runId: 'run-old',
      nodeId: 'draft-writer-agent',
      role: 'writer',
      phase: 'draft',
      from: { keyId: 'key_cloud', modelId: 'gpt-x' },
      to: { keyId: 'key_local', modelId: 'qwen' },
      reason: 'quota: HTTP 429',
      attempt: 1,
    };
    const newer: ChainModelFallback = {
      runId: 'run-new',
      nodeId: 'multi-review-agent',
      role: 'reviewer',
      phase: 'review',
      from: { keyId: 'key_cloud', modelId: 'gpt-x' },
      to: { keyId: 'key_local', modelId: 'qwen' },
      reason: 'safety:enhanced-safety-refusal',
      attempt: 2,
    };
    try {
      render(
        <WorkbenchTaskDetails
          locale="en-US"
          view={view(attempts)}
          loading={false}
          failed={false}
          modelFallbacks={[older, newer]}
          onRefresh={vi.fn()}
        />,
      );
      fireEvent.click(screen.getByText(/Task and execution/));
      fireEvent.click(screen.getByText('Model calls and usage'));
      const quota = screen.getByText(
        'Model fallback: Cloud Relay / gpt-x → Local llama / qwen · attempt 1 · quota or rate limit',
      );
      const safety = screen.getByText(
        'Model fallback: Cloud Relay / gpt-x → Local llama / qwen · attempt 2 · safety refusal fallback',
      );
      expect(safety.closest('.workbench-child-fallbacks')).toBeNull();
      expect(quota.closest('.workbench-child-fallbacks')).not.toBeNull();
      expect(document.querySelectorAll('.workbench-child-fallback')).toHaveLength(2);
    } finally {
      useAppStore.setState({ modelConfig: previous } as any);
    }
  });

  const hop = (
    attempt: number,
    from: [string, string],
    to: [string, string],
    reason = 'quota: HTTP 429',
  ): ChainModelFallback => ({
    runId: 'run-1',
    nodeId: 'draft-writer-agent',
    role: 'writer',
    phase: 'draft',
    from: { keyId: from[0], modelId: from[1] },
    to: { keyId: to[0], modelId: to[1] },
    reason,
    attempt,
  });
  const openUsage = () => {
    fireEvent.click(screen.getByText(/Task and execution/));
    fireEvent.click(screen.getByText('Model calls and usage'));
  };

  it('a record that conflicts with the recorded physical target is never paired inline', () => {
    const previous = useAppStore.getState().modelConfig;
    useAppStore.setState({ modelConfig } as any);
    try {
      render(
        <WorkbenchTaskDetails
          locale="en-US"
          view={view()}
          loading={false}
          failed={false}
          modelFallbacks={[hop(1, ['key_cloud', 'gpt-x'], ['key_local', 'qwen'])]}
          onRefresh={vi.fn()}
        />,
      );
      openUsage();
      const row = screen.getByText(
        'Model fallback: Cloud Relay / gpt-x → Local llama / qwen · attempt 1 · quota or rate limit',
      );
      expect(row.closest('.workbench-child-fallbacks')).not.toBeNull();
    } finally {
      useAppStore.setState({ modelConfig: previous } as any);
    }
  });

  it('attributes a multi-hop fallback chain to one attempt in hop order', () => {
    const previous = useAppStore.getState().modelConfig;
    useAppStore.setState({ modelConfig } as any);
    const attempts = [
      {
        attemptId: 'attempt-a',
        conversationId: '20',
        taskId: '30',
        phase: 'draft',
        modelRef: { keyId: 'key_cloud', modelId: 'gpt-x' },
        providerId: 'provider-a',
        status: 'unknown',
        physicalTarget: {
          protocol: 'openai-compatible',
          modelRef: { keyId: 'key_local', modelId: 'other-model' },
          fallbackIndex: 2,
        },
      },
    ];
    try {
      render(
        <WorkbenchTaskDetails
          locale="en-US"
          view={view(attempts)}
          loading={false}
          failed={false}
          modelFallbacks={[
            hop(2, ['key_local', 'qwen'], ['key_local', 'other-model']),
            hop(1, ['key_cloud', 'gpt-x'], ['key_local', 'qwen']),
          ]}
          onRefresh={vi.fn()}
        />,
      );
      openUsage();
      expect(document.querySelector('.workbench-child-fallbacks')).toBeNull();
      const rows = Array.from(document.querySelectorAll('.workbench-child-fallback'));
      expect(rows.map((row) => row.getAttribute('data-model-fallback-attempt'))).toEqual([
        '1',
        '2',
      ]);
    } finally {
      useAppStore.setState({ modelConfig: previous } as any);
    }
  });

  it('still lists recorded fallbacks when usage is unavailable', () => {
    const previous = useAppStore.getState().modelConfig;
    useAppStore.setState({ modelConfig } as any);
    try {
      render(
        <WorkbenchTaskDetails
          locale="en-US"
          view={
            {
              ...view(),
              usage: { status: 'unavailable', reason: 'fixture' },
            } as WorkbenchTaskView
          }
          loading={false}
          failed={false}
          modelFallbacks={[hop(1, ['key_cloud', 'gpt-x'], ['key_local', 'qwen'])]}
          onRefresh={vi.fn()}
        />,
      );
      openUsage();
      expect(
        screen.queryByText('Some or all usage is unknown; it is not counted as zero.'),
      ).not.toBeInTheDocument();
      const row = screen.getByText(
        'Model fallback: Cloud Relay / gpt-x → Local llama / qwen · attempt 1 · quota or rate limit',
      );
      expect(row.closest('.workbench-child-fallbacks')).not.toBeNull();
    } finally {
      useAppStore.setState({ modelConfig: previous } as any);
    }
  });
});
