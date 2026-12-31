import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { finiteHttpModelResolver } from './finiteModelResolver';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

// dialogueHost → modelsGateway → modelGatewayIpc 会拉起 electron/db 单例；本文件
// 恒经 createGatewayModels({ gatewayDispatch }) 注入脚本响应（d2DialogueLanes /
// d3StopMarkersBarrier 同款 mock + 注入纪律——piDurable 测试族零 electron 依赖）。
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: async (): Promise<never> => {
      throw new Error(
        'd3b01 fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error(
        'd3b01 fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
  })),
);

import type {
  PiNativeChildInput,
  PiNativeChildResult,
  PiNativeToolCall,
  PiNativeToolExecutionResult,
  PiNativeToolSpec,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type { GatewayDispatchCall } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';

// Native lifecycle regression: round counts are observations; explicit stop remains effective.

const MODEL_KEY_ID = 'd3b01-fixture-key';
const MODEL_ID = 'd3b01-fixture-model';
const MODEL_USAGE = { promptTokens: 10, completionTokens: 5, totalTokens: 15 } as const;
const STOP_MARKER = '<RESEARCH_BRIEF_READY>';

type DispatchHandler = (call: GatewayDispatchCall) => Promise<TextGenerationResponse>;

/** 逐调用脚本化 gateway 派发；越界派发（脚本耗尽）显式失败。 */
class DispatchScript {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly handlers: DispatchHandler[] = [];
  /** 无限工具轮响应（预算耗尽前每轮都要工具结果回填后继续）。 */
  private readonly endless = false;

  push(handler: DispatchHandler): void {
    this.handlers.push(handler);
  }

  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    this.calls.push(call);
    const handler = this.handlers.shift();
    if (handler === undefined) {
      throw new Error(
        `d3b01 fixture: unexpected gateway dispatch #${this.calls.length} (script exhausted — pre-dispatch budget gate failed)`,
      );
    }
    return handler(call);
  };

  get pendingHandlers(): number {
    return this.handlers.length;
  }

  get endlessMode(): boolean {
    return this.endless;
  }
}

function textResponse(text: string): TextGenerationResponse {
  return { model: MODEL_ID, text, finishReason: 'stop', usage: { ...MODEL_USAGE } };
}

function toolResponse(
  toolCalls: { id: string; name: string; arguments: string }[],
): TextGenerationResponse {
  return {
    model: MODEL_ID,
    text: '',
    finishReason: 'tool_use',
    toolCalls,
    usage: { ...MODEL_USAGE },
  };
}

function mixedResponse(
  text: string,
  toolCalls: { id: string; name: string; arguments: string }[],
): TextGenerationResponse {
  return { model: MODEL_ID, text, finishReason: 'tool_use', toolCalls, usage: { ...MODEL_USAGE } };
}

function toolSpec(id: string): PiNativeToolSpec {
  return {
    id,
    description: `d3b01 fixture tool ${id}`,
    parametersJson: {
      type: 'object',
      properties: { query: { type: 'string' } },
      additionalProperties: true,
    },
  };
}

function toolCall(
  id: string,
  args: Record<string, unknown> = { query: '林昭' },
): {
  id: string;
  name: string;
  arguments: string;
} {
  return { id, name: 'query_story', arguments: JSON.stringify(args) };
}

type ChildOverrides = {
  childSessionId: string;
  taskPrompt: string;
  requestId: string;
} & Partial<Omit<PiNativeChildInput, 'childSessionId' | 'taskPrompt' | 'requestId'>>;

function childInput(projectPath: string, overrides: ChildOverrides): PiNativeChildInput {
  return {
    parentSessionId: 'd3b01-parent',
    projectPath,
    role: 'draft-writer-agent',
    systemPrompt: 'd3b01 fixture system prompt',
    tools: [toolSpec('query_story')],
    modelRef: { keyId: MODEL_KEY_ID, modelId: MODEL_ID },
    permissionMode: 'edit',
    abort: new AbortController().signal,
    ...overrides,
  };
}

function recordingExecute(
  log: PiNativeToolCall[],
): (call: PiNativeToolCall) => Promise<PiNativeToolExecutionResult> {
  return async (call) => {
    log.push(call);
    const result: PiNativeToolExecutionResult = {
      output: `d3b01-tool-out:${call.toolName}:${call.callId}`,
    };
    return result;
  };
}

/** 轮询等待 denied 审计行可见（WAL 读连接独立 open；宿主连接仍在途）。 */
function readDeniedAttempts(
  projectPath: string,
): { conversation_id: string; denial_reason: string }[] {
  const dbPath = join(projectPath, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite');
  const db = new Database(dbPath, { readonly: true });
  try {
    return db
      .prepare(
        `SELECT conversation_id, denial_reason FROM closure_pi_attempts WHERE status = 'denied'`,
      )
      .all() as { conversation_id: string; denial_reason: string }[];
  } finally {
    db.close();
  }
}

const openedHosts: ClosureDialogueHost[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function rmBestEffort(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows EPERM：尽力清理，不阻断收尾。
  }
}

afterEach(async () => {
  while (openedHosts.length > 0) {
    const host = openedHosts.pop();
    if (host !== undefined) await host.close();
  }
});

afterAll(() => {
  _setModelConfigDirForTest(null);
  for (const dir of tempDirs) rmBestEffort(dir);
});

// hermetic 模型配置（10-17 依赖现代化）：readModelConfigFromDisk 默认读真实
// ~/.orison/model——开发机存 safeStorage v10 密钥时 Electron-as-Node 车道无
// safeStorage，decrypt 抛 SecretDecryptionError。重定向到空 temp 模型目录
// （sidecar 全走 getModelDir()，空目录 = 夹具预期「零凭据」态）；makeTempDir
// 已注册 afterAll 清理。
const modelConfigDir = makeTempDir('mr3-d3-b01-modelcfg-');
_setModelConfigDirForTest(modelConfigDir);

async function openHost(projectPath: string, script: DispatchScript): Promise<ClosureDialogueHost> {
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([{ keyId: MODEL_KEY_ID, modelId: MODEL_ID }]),
    projectPath,
    gateway: createGatewayModels({ gatewayDispatch: script.dispatch }),
  });
  openedHosts.push(host);
  return host;
}

describe('Native round budgets are observational', () => {
  it.each([1, 2, undefined])(
    'continues tools and returns the full answer past maxRounds=%s',
    async (maxRounds) => {
      const dir = makeTempDir('native-observed-rounds-'),
        script = new DispatchScript(),
        log: PiNativeToolCall[] = [];
      script.push(async () => toolResponse([toolCall('first')]));
      script.push(async () => toolResponse([toolCall('second')]));
      script.push(async () => textResponse('Complete signed opinion after both reads.'));
      const host = await openHost(dir, script);
      const result = await host.ports.runNativeChild(
        childInput(dir, {
          childSessionId: 'member',
          requestId: 'round',
          taskPrompt: 'Read twice and answer.',
          maxRounds,
        }),
        recordingExecute(log),
      );
      expect(result).toMatchObject({
        status: 'completed',
        content: 'Complete signed opinion after both reads.',
      });
      expect(script.calls).toHaveLength(3);
      expect(log.map((call) => call.callId)).toEqual(['first', 'second']);
      expect(readDeniedAttempts(dir)).toEqual([]);
    },
  );

  it('preserves an explicit stop marker after tools', async () => {
    const dir = makeTempDir('native-observed-stop-'),
      script = new DispatchScript(),
      log: PiNativeToolCall[] = [];
    script.push(async () => mixedResponse('Signed result ' + STOP_MARKER, [toolCall('read')]));
    const host = await openHost(dir, script);
    const result = await host.ports.runNativeChild(
      childInput(dir, {
        childSessionId: 'member',
        requestId: 'stop',
        taskPrompt: 'Read and finish.',
        maxRounds: 1,
        stopMarkers: [STOP_MARKER],
      }),
      recordingExecute(log),
    );
    expect(result.status).toBe('completed');
    expect(script.calls).toHaveLength(1);
    expect(log).toHaveLength(1);
    expect(readDeniedAttempts(dir)).toEqual([]);
  });

  it('keeps later turns and other conversations independent of old counts', async () => {
    const dir = makeTempDir('native-observed-isolation-'),
      script = new DispatchScript(),
      log: PiNativeToolCall[] = [];
    script.push(async () => toolResponse([toolCall('read-a')]));
    script.push(async () => textResponse('A complete.'));
    script.push(async () => toolResponse([toolCall('read-b')]));
    script.push(async () => textResponse('B complete.'));
    script.push(async () => textResponse('A follow-up complete.'));
    const host = await openHost(dir, script);
    for (const [childSessionId, requestId, content] of [
      ['A', 'a', 'A complete.'],
      ['B', 'b', 'B complete.'],
      ['A', 'a-next', 'A follow-up complete.'],
    ]) {
      expect(
        await host.ports.runNativeChild(
          childInput(dir, { childSessionId, requestId, taskPrompt: requestId, maxRounds: 1 }),
          recordingExecute(log),
        ),
      ).toMatchObject({ status: 'completed', content });
    }
    expect(script.calls).toHaveLength(5);
    expect(log).toHaveLength(2);
    expect(readDeniedAttempts(dir)).toEqual([]);
  });

  it('still honors author cancellation before the next generation', async () => {
    const dir = makeTempDir('native-observed-cancel-'),
      script = new DispatchScript(),
      abort = new AbortController();
    script.push(async () => toolResponse([toolCall('cancel-here')]));
    const host = await openHost(dir, script);
    const result = await host.ports.runNativeChild(
      childInput(dir, {
        childSessionId: 'member',
        requestId: 'cancel',
        taskPrompt: 'Read until stopped.',
        maxRounds: 1,
        abort: abort.signal,
      }),
      async () => {
        abort.abort();
        return { output: 'Stopped by author.' };
      },
    );
    expect(result.status).toBe('aborted');
    expect(script.calls).toHaveLength(1);
  });
});
