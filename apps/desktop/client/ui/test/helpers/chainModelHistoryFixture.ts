import type { ModelConfig } from '@closure/shared-contracts';
import type { AgentMessage } from '../../src/shared/api/agent';
import type { ChainModelSelectedData } from '../../src/shared/store/chainStreamBuffer';

export const fixtureProjectPath = 'C:/fixture/project-a';
export const fixtureModelConfig: ModelConfig = {
  keys: [
    {
      id: 'claude',
      name: 'Claude CLI',
      protocol: 'claude-code-cli',
      models: [{ id: 'haiku', alias: 'Haiku', enabled: true }],
    },
    {
      id: 'codex',
      name: 'Codex CLI',
      protocol: 'codex-cli',
      models: [{ id: 'sol', alias: 'Sol', enabled: true }],
    },
  ],
  taskModels: { 'writer-draft': { keyId: 'codex', modelId: 'sol' } },
} as ModelConfig;
export const fixtureHaikuSelection: ChainModelSelectedData = {
  runId: 'run-1',
  nodeId: 'draft-writer-agent',
  role: 'writer-draft',
  phase: 'writing',
  modelRef: { keyId: 'claude', modelId: 'haiku' },
  source: 'native-frozen-selection',
};
export function buildHistoryMessage(
  selections: unknown[] = [fixtureHaikuSelection],
  extra: Record<string, unknown> = {},
): AgentMessage {
  return {
    id: 'committed-tool',
    nativeEntryId: 'exact-native-tool',
    role: 'tool',
    content: '',
    createdAt: 100,
    toolResults: [
      {
        toolName: 'write_chapter',
        output: 'status: completed',
        metadata: {
          summary: { runId: 'run-1', status: 'completed' },
          chainRunId: 'run-1',
          chainModelSelections: selections,
          ...extra,
        },
      },
    ],
  };
}
