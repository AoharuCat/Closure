import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ModelConfig } from '@closure/shared-contracts';
import { ChainRunCard } from '../src/features/agent-panel/ChainRunCard';
import { useAppStore } from '../src/shared/store/appStore';
import { __clearChainStreamState, type ChainRunState } from '../src/shared/store/chainStreamBuffer';

const modelConfig: ModelConfig = {
  keys: [
    {
      id: 'key_local',
      name: 'Local llama',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:11434/v1',
      apiKey: 'local-key',
      models: [{ id: 'qwen', alias: 'Qwen Local', capability: 'text', enabled: true }],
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

function baseRun(over: Partial<ChainRunState> = {}): ChainRunState {
  return {
    sessionId: 'sess-w5',
    status: 'running',
    completedNodes: [],
    currentNodeId: null,
    errorNodeId: null,
    streamNodeId: null,
    streamRole: null,
    streamPhase: null,
    streamText: '',
    streaming: false,
    updatedAt: Date.now(),
    ...over,
  };
}

beforeEach(() => {
  useAppStore.setState({
    resolvedLocale: 'en-US',
    modelConfig,
    chainRunBySession: {},
    chainRunAnchorByProject: {},
  } as any);
});

afterEach(() => {
  cleanup();
  __clearChainStreamState();
});

describe('ChainRunCard 实际供应商/模型与回退原因', () => {
  it('每个已观测环节显示实际供应商 / 模型；同环节重复模型去重；旧链无 selection 不伪造', () => {
    const { rerender } = render(
      <ChainRunCard
        run={baseRun({
          completedNodes: ['brief-compiler-node', 'draft-writer-agent'],
          currentNodeId: 'revision-guard-agent',
          modelSelections: [
            {
              runId: 'run-1',
              nodeId: 'brief-compiler-node',
              role: 'brief',
              modelRef: { keyId: 'key_local', modelId: 'qwen' },
              source: 'native-frozen-selection',
            },
            {
              runId: 'run-1',
              nodeId: 'draft-writer-agent',
              role: 'writer',
              phase: 'draft',
              modelRef: { keyId: 'key_cloud', modelId: 'gpt-x' },
              source: 'native-frozen-selection',
            },
            {
              runId: 'run-1',
              nodeId: 'draft-writer-agent',
              role: 'writer',
              phase: 'review',
              modelRef: { keyId: 'key_cloud', modelId: 'gpt-x' },
              source: 'native-frozen-selection',
            },
          ],
        })}
      />,
    );
    const briefModel = document.querySelector('[data-chain-step-model="brief-compiler-node"]');
    expect(briefModel?.textContent).toBe('Model: Local llama / qwen');
    expect(screen.getAllByText('Model: Cloud Relay / gpt-x')).toHaveLength(1);
    expect(
      document.querySelector('[data-chain-step-model="draft-writer-agent"]')?.textContent,
    ).toBe('Model: Cloud Relay / gpt-x');
    expect(document.querySelector('[data-chain-step-model="revision-guard-agent"]')).toBeNull();

    rerender(<ChainRunCard run={baseRun({ completedNodes: ['brief-compiler-node'] })} />);
    expect(document.querySelectorAll('[data-chain-step-model]')).toHaveLength(0);
    expect(screen.queryByText(/^Model: /)).toBeNull();
  });

  it('modelSwitch 通知条用供应商 / 模型显示 from → to，并附 quota 类原因标签', () => {
    render(
      <ChainRunCard
        run={baseRun({
          completedNodes: ['draft-writer-agent'],
          currentNodeId: 'draft-writer-agent',
          modelSwitch: {
            from: { keyId: 'key_cloud', modelId: 'gpt-x' },
            to: { keyId: 'key_local', modelId: 'qwen' },
            reason: 'quota: HTTP 429',
            nodeLabel: 'Writer',
            at: 1,
            runId: 'run-1',
            nodeId: 'draft-writer-agent',
            role: 'writer',
            phase: 'draft',
          },
        })}
      />,
    );
    const notice = document.querySelector('.chain-run-card-model-switch');
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain('Cloud Relay / gpt-x');
    expect(notice?.textContent).toContain('Local llama / qwen');
    expect(notice?.textContent).toContain('reason: quota or rate limit');
  });

  it('safety 回退 reason 映射为安全拒答标签（不暴露内部前缀）', () => {
    render(
      <ChainRunCard
        run={baseRun({
          modelSwitch: {
            from: { keyId: 'key_cloud', modelId: 'gpt-x' },
            to: { keyId: 'key_local', modelId: 'qwen' },
            reason: 'safety:enhanced-safety-refusal',
            nodeLabel: 'Writer',
            at: 1,
          },
        })}
      />,
    );
    const notice = document.querySelector('.chain-run-card-model-switch');
    expect(notice?.textContent).toContain('reason: safety refusal fallback');
    expect(notice?.textContent).not.toContain('enhanced-safety-refusal');
  });

  it('未知自定义 reason 原样回显；空 reason 不显示原因段', () => {
    const { rerender } = render(
      <ChainRunCard
        run={baseRun({
          modelSwitch: {
            from: { keyId: 'key_cloud', modelId: 'gpt-x' },
            to: { keyId: 'key_local', modelId: 'qwen' },
            reason: 'custom-upstream: weird',
            nodeLabel: 'Writer',
            at: 1,
          },
        })}
      />,
    );
    expect(document.querySelector('.chain-run-card-model-switch')?.textContent).toContain(
      'reason: custom-upstream: weird',
    );

    rerender(
      <ChainRunCard
        run={baseRun({
          modelSwitch: {
            from: { keyId: 'key_cloud', modelId: 'gpt-x' },
            to: { keyId: 'key_local', modelId: 'qwen' },
            reason: '',
            nodeLabel: 'Writer',
            at: 1,
          },
        })}
      />,
    );
    const notice = document.querySelector('.chain-run-card-model-switch');
    expect(notice).not.toBeNull();
    expect(notice?.textContent).not.toContain('reason:');
  });

  it('filters blank step model refs and avoids dangling slashes on blank provider or model', () => {
    render(
      <ChainRunCard
        run={baseRun({
          completedNodes: ['brief-compiler-node', 'draft-writer-agent', 'revision-guard-agent'],
          modelSelections: [
            {
              runId: 'run-1',
              nodeId: 'brief-compiler-node',
              role: 'brief',
              modelRef: { keyId: '  ', modelId: '  ' },
              source: 'native-frozen-selection',
            },
            {
              runId: 'run-1',
              nodeId: 'draft-writer-agent',
              role: 'writer',
              modelRef: { keyId: '', modelId: 'gpt-x' },
              source: 'native-frozen-selection',
            },
            {
              runId: 'run-1',
              nodeId: 'revision-guard-agent',
              role: 'reviewer',
              modelRef: { keyId: 'key_local', modelId: '' },
              source: 'native-frozen-selection',
            },
          ],
        })}
      />,
    );
    expect(document.querySelector('[data-chain-step-model="brief-compiler-node"]')).toBeNull();
    expect(
      document.querySelector('[data-chain-step-model="draft-writer-agent"]')?.textContent,
    ).toBe('Model: gpt-x');
    expect(
      document.querySelector('[data-chain-step-model="revision-guard-agent"]')?.textContent,
    ).toBe('Model: Local llama');
  });

  it('aborted 归因优先取 failedNodeId / 在流未完成节点 / 下一待跑节点，不误标上一个已完成节点', () => {
    useAppStore.setState({ resolvedLocale: 'zh-CN' } as any);
    const { rerender } = render(
      <ChainRunCard
        run={baseRun({
          status: 'aborted',
          completedNodes: ['brief-compiler-node', 'brief-reviewer-node', 'revision-optimizer-node'],
          currentNodeId: 'revision-optimizer-node',
          failedNodeId: 'draft-writer-agent',
        })}
      />,
    );
    expect(screen.getByText('已中断于：写手')).toBeTruthy();
    expect(document.querySelector('.chain-run-card-summary')?.textContent).toContain('写手');
    expect(screen.queryByText('已中断于：改稿意图编译')).toBeNull();

    rerender(
      <ChainRunCard
        run={baseRun({
          status: 'aborted',
          completedNodes: ['brief-compiler-node', 'brief-reviewer-node', 'revision-optimizer-node'],
          currentNodeId: 'revision-optimizer-node',
          streamNodeId: 'draft-writer-agent',
        })}
      />,
    );
    expect(screen.getByText('已中断于：写手')).toBeTruthy();
    expect(document.querySelector('.chain-run-card-summary')?.textContent).toContain('写手');

    rerender(
      <ChainRunCard
        run={baseRun({
          status: 'interrupted',
          completedNodes: ['brief-compiler-node', 'brief-reviewer-node', 'revision-optimizer-node'],
          currentNodeId: 'revision-optimizer-node',
          streamNodeId: null,
        })}
      />,
    );
    expect(screen.getByText('已中断于：写手')).toBeTruthy();
    expect(document.querySelector('.chain-run-card-summary')?.textContent).toContain('写手');
  });

  it('规划审核阶段中断（completed=[brief-compiler-node, brief-reviewer-node]）归因于规划审核而非改稿意图编译', () => {
    useAppStore.setState({ resolvedLocale: 'zh-CN' } as any);
    const { container, rerender } = render(
      <ChainRunCard
        run={baseRun({
          status: 'aborted',
          completedNodes: ['brief-compiler-node', 'brief-reviewer-node'],
          currentNodeId: 'brief-reviewer-node',
          errorNodeId: null,
          streamNodeId: null,
        })}
      />,
    );
    const summaryText = container.querySelector('.chain-run-card-summary')?.textContent ?? '';
    const placeholderText =
      container.querySelector('.chain-run-card-placeholder-label')?.textContent ?? '';
    expect(summaryText).toContain('规划审核');
    expect(summaryText).not.toContain('改稿意图编译');
    expect(placeholderText).toBe('已中断于：规划审核');
    expect(placeholderText).not.toContain('改稿意图编译');

    rerender(
      <ChainRunCard
        run={baseRun({
          status: 'aborted',
          completedNodes: ['brief-compiler-node', 'brief-reviewer-node'],
          currentNodeId: null,
          errorNodeId: null,
          streamNodeId: null,
        })}
      />,
    );
    expect(container.querySelector('.chain-run-card-summary')?.textContent ?? '').toContain(
      '规划审核',
    );
    expect(container.querySelector('.chain-run-card-summary')?.textContent ?? '').not.toContain(
      '改稿意图编译',
    );
    expect(container.querySelector('.chain-run-card-placeholder-label')?.textContent ?? '').toBe(
      '已中断于：规划审核',
    );
  });

  it('改稿模式在 revision-optimizer / revision-guard 报错或运行中中断准确归因，新写完成写手即中断跳过未进入的保义护栏', () => {
    useAppStore.setState({ resolvedLocale: 'zh-CN' } as any);
    const { container, rerender } = render(
      <ChainRunCard
        run={baseRun({
          status: 'error',
          completedNodes: ['brief-compiler-node', 'brief-reviewer-node'],
          currentNodeId: 'revision-optimizer-node',
          errorNodeId: 'revision-optimizer-node',
        })}
      />,
    );
    expect(container.querySelector('.chain-run-card-placeholder-label')?.textContent).toBe(
      '失败于：改稿意图编译',
    );
    expect(container.querySelector('.chain-run-card-summary')?.textContent).toContain(
      '改稿意图编译',
    );

    rerender(
      <ChainRunCard
        run={baseRun({
          status: 'aborted',
          completedNodes: ['brief-compiler-node', 'brief-reviewer-node'],
          currentNodeId: 'revision-optimizer-node',
          errorNodeId: null,
          streamNodeId: null,
        })}
      />,
    );
    expect(container.querySelector('.chain-run-card-placeholder-label')?.textContent).toBe(
      '已中断于：改稿意图编译',
    );

    rerender(
      <ChainRunCard
        run={baseRun({
          status: 'aborted',
          completedNodes: [
            'brief-compiler-node',
            'brief-reviewer-node',
            'revision-optimizer-node',
            'draft-writer-agent',
          ],
          currentNodeId: 'draft-writer-agent',
          errorNodeId: null,
          streamNodeId: 'revision-guard-agent',
        })}
      />,
    );
    expect(container.querySelector('.chain-run-card-placeholder-label')?.textContent).toBe(
      '已中断于：保义护栏',
    );
    expect(container.querySelector('.chain-run-card-summary')?.textContent).toContain('保义护栏');

    rerender(
      <ChainRunCard
        run={baseRun({
          status: 'error',
          completedNodes: [
            'brief-compiler-node',
            'brief-reviewer-node',
            'revision-optimizer-node',
            'draft-writer-agent',
          ],
          currentNodeId: 'revision-guard-agent',
          errorNodeId: 'revision-guard-agent',
        })}
      />,
    );
    expect(container.querySelector('.chain-run-card-placeholder-label')?.textContent).toBe(
      '失败于：保义护栏',
    );

    rerender(
      <ChainRunCard
        run={baseRun({
          status: 'aborted',
          completedNodes: ['brief-compiler-node', 'brief-reviewer-node', 'draft-writer-agent'],
          currentNodeId: 'draft-writer-agent',
          errorNodeId: null,
          streamNodeId: null,
        })}
      />,
    );
    const summaryText = container.querySelector('.chain-run-card-summary')?.textContent ?? '';
    expect(container.querySelector('.chain-run-card-placeholder-label')?.textContent).toBe(
      '已中断于：去AI味扫描',
    );
    expect(summaryText).toContain('去AI味扫描');
    expect(summaryText).not.toContain('保义护栏');
  });
});
