import { finiteHttpModelResolver } from './finiteModelResolver';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// dialogueHost → modelsGateway → modelGatewayIpc 会拉起 electron/db 单例——mock 掉整
// 模块保持 piDurable 测试族零 electron 依赖（先例：d2DialogueLanes.test.ts 同形 mock）。
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: async (): Promise<never> => {
      throw new Error(
        'd2 fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error(
        'd2 fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
  })),
);

import type {
  PiAuthoritySpec,
  PiNativeToolCall,
  PiNativeToolSpec,
  PiNativeTurnEvent,
  PiNativeTurnInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import {
  BetterSqliteAdapter,
  PiGatewayServices,
  applyClosurePiHostSchema,
} from '../../main/runtime/piDurable';
import type { ClosurePiAuthority } from '../../main/runtime/piDurable';
import {
  evaluateAdmittedTurnFacts,
  openClosureDialogueHost,
  type AdmittedTurnFacts,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type { GatewayDispatchCall } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';

// ── MR-3 D2-I01 fixture：host 侧 admitted facts 守门裁决（guard verdict 面）──
//
// 纯裁决函数 evaluateAdmittedTurnFacts（dialogueHost.ts:147-179）对真实
// ClosurePiAuthority 服务驱动：facts 捕获后**只**改权威行（setAuthority 重签 /
// bumpInputRevision / cancelAuthority），裁决必须 typed 拒绝且 reason 前缀
// `turn-<code>`。拒绝码序 = authority.evaluate（authority.ts:271-346）：
// conversation-cancelled → wrong-actor → wrong-project → stale-input → … →
// role-mismatch → model-mismatch → media-denied → revision-mismatch。
// 进阶路径事实（authority.ts:746-796）：setAuthority 重签保留 inputRevision
//（MAX 既有,1），真实推进路径是 bumpInputRevision（authority.ts:676-692）。
// 零 I/O 由构造保证：evaluateAdmittedTurnFacts 只读进程内 authority mirror
//（adjudicateMirror，authority.ts:475-488），不发任何物理请求。
// 末段 wiring 非空转证明：经 openClosureDialogueHost 真 host 跑一轮合法 dialogue
// turn——guard 在每个物理 attempt 事务内消费本函数（dialogueHost.ts:298-313）。

const ACTOR = 'test-actor';
const PROJECT = 'test-project';
const PROVIDER = 'd2-qual-key';
const MODEL = 'd2-qual-model';

const CHILD = '301';
const PARENT = '302';

function signedSpec(overrides: Partial<PiAuthoritySpec> = {}): PiAuthoritySpec {
  return {
    scope: 'conversation',
    scopeId: CHILD,
    actor: ACTOR,
    projectPath: PROJECT,
    permissions: ['default'],
    role: 'writer',
    model: { provider: PROVIDER, modelId: MODEL },
    media: { allowed: ['image'] },
    revisions: { style: 'rev-1' },
    ...overrides,
  };
}

function admittedFacts(overrides: Partial<AdmittedTurnFacts> = {}): AdmittedTurnFacts {
  return {
    inputRevision: 1,
    providerId: PROVIDER,
    modelId: MODEL,
    role: 'writer',
    media: ['image'],
    revisions: { style: 'rev-1' },
    parentConversationId: undefined,
    ...overrides,
  };
}

function evaluate(
  authority: ClosurePiAuthority,
  conversationId: string,
  facts: AdmittedTurnFacts,
): ReturnType<typeof evaluateAdmittedTurnFacts> {
  return evaluateAdmittedTurnFacts({
    conversationId,
    facts,
    authority,
    actor: ACTOR,
    projectPath: PROJECT,
  });
}

// ── 单元面：真 ClosurePiAuthority（PiGatewayServices 缺省自建共享实例）──

const unitRoot = mkdtempSync(join(tmpdir(), 'mr3-d2-qual-unit-'));

// hermetic 模型配置（10-17 依赖现代化）：readModelConfigFromDisk 默认读真实
// ~/.orison/model——开发机存 safeStorage v10 密钥时 Electron-as-Node 车道无
// safeStorage，decrypt 抛 SecretDecryptionError。重定向到空 temp 模型目录
// （sidecar 全走 getModelDir()，空目录 = 夹具预期「零凭据」态）。
const modelConfigDir = mkdtempSync(join(tmpdir(), 'mr3-d2-qual-modelcfg-'));
_setModelConfigDirForTest(modelConfigDir);

function openAuthority(dbName: string): {
  authority: ClosurePiAuthority;
  close: () => Promise<void>;
} {
  const adapter = BetterSqliteAdapter.open(join(unitRoot, dbName));
  adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
  const services = new PiGatewayServices(adapter, { actor: ACTOR, projectPath: PROJECT });
  return { authority: services.authority, close: () => adapter.close() };
}

afterAll(() => {
  _setModelConfigDirForTest(null);
  try {
    rmSync(unitRoot, { recursive: true, force: true, maxRetries: 3 });
    rmSync(modelConfigDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows 负载下 EPERM：尽力清理（piDurableFixture.rmBestEffort 同款语义）。
  }
});

describe('MR-3 D2-I01 evaluateAdmittedTurnFacts against a real ClosurePiAuthority', () => {
  it('baseline: facts exactly matching the authority row are admitted', async () => {
    const case_ = openAuthority('baseline.sqlite');
    try {
      case_.authority.setAuthority(signedSpec());
      expect(evaluate(case_.authority, CHILD, admittedFacts())).toEqual({ ok: true });
    } finally {
      await case_.close();
    }
  });

  it('in-flight inputRevision advance (bumpInputRevision) → turn-stale-input; re-sign alone does not advance', async () => {
    const case_ = openAuthority('stale.sqlite');
    try {
      case_.authority.setAuthority(signedSpec());
      const facts = admittedFacts();
      expect(evaluate(case_.authority, CHILD, facts).ok).toBe(true);

      // 重签（同 spec）保留 inputRevision——不是推进路径（authority.ts:759 MAX 语义）。
      case_.authority.setAuthority(signedSpec());
      expect(evaluate(case_.authority, CHILD, facts).ok).toBe(true);

      // 真实推进路径：bumpInputRevision（authority.ts:676-692）→ 同 facts 下一物理请求 stale。
      case_.authority.bumpInputRevision('conversation', CHILD);
      const verdict = evaluate(case_.authority, CHILD, facts);
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) {
        expect(verdict.reason.startsWith('turn-stale-input')).toBe(true);
        expect(verdict.reason).toContain('input revision 2 != expected 1');
      }
    } finally {
      await case_.close();
    }
  });

  it('role drift in the authority row vs facts.role → turn-role-mismatch', async () => {
    const case_ = openAuthority('role.sqlite');
    try {
      case_.authority.setAuthority(signedSpec());
      const facts = admittedFacts();
      expect(evaluate(case_.authority, CHILD, facts).ok).toBe(true);

      case_.authority.setAuthority(signedSpec({ role: 'editor' }));
      const verdict = evaluate(case_.authority, CHILD, facts);
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) {
        expect(verdict.reason.startsWith('turn-role-mismatch')).toBe(true);
        expect(verdict.reason).toContain('authority role editor != current writer');
      }
    } finally {
      await case_.close();
    }
  });

  it('model drift (provider or modelId) in the authority row → turn-model-mismatch', async () => {
    const case_ = openAuthority('model.sqlite');
    try {
      // provider 漂移（同 conversation，facts 不变）。
      case_.authority.setAuthority(signedSpec());
      const facts = admittedFacts();
      expect(evaluate(case_.authority, CHILD, facts).ok).toBe(true);
      case_.authority.setAuthority(
        signedSpec({ model: { provider: 'other-provider', modelId: MODEL } }),
      );
      const byProvider = evaluate(case_.authority, CHILD, facts);
      expect(byProvider.ok).toBe(false);
      if (!byProvider.ok) expect(byProvider.reason.startsWith('turn-model-mismatch')).toBe(true);

      // modelId 漂移（独立 conversation，干净归因）。
      case_.authority.setAuthority(
        signedSpec({ scopeId: '302', model: { provider: PROVIDER, modelId: 'other-model' } }),
      );
      const byModelId = evaluate(case_.authority, '302', admittedFacts());
      expect(byModelId.ok).toBe(false);
      if (!byModelId.ok) {
        expect(byModelId.reason.startsWith('turn-model-mismatch')).toBe(true);
        expect(byModelId.reason).toContain('other-model');
      }
    } finally {
      await case_.close();
    }
  });

  it('media requested but no longer allowed by the row → turn-media-denied', async () => {
    const case_ = openAuthority('media.sqlite');
    try {
      case_.authority.setAuthority(signedSpec());
      const facts = admittedFacts();
      expect(evaluate(case_.authority, CHILD, facts).ok).toBe(true);

      case_.authority.setAuthority(signedSpec({ media: { allowed: ['audio'] } }));
      const verdict = evaluate(case_.authority, CHILD, facts);
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) {
        expect(verdict.reason.startsWith('turn-media-denied')).toBe(true);
        expect(verdict.reason).toContain('media image not allowed by authority');
      }
    } finally {
      await case_.close();
    }
  });

  it('source revision key advanced in the row → turn-revision-mismatch', async () => {
    const case_ = openAuthority('revision.sqlite');
    try {
      case_.authority.setAuthority(signedSpec());
      const facts = admittedFacts();
      expect(evaluate(case_.authority, CHILD, facts).ok).toBe(true);

      case_.authority.setAuthority(signedSpec({ revisions: { style: 'rev-2' } }));
      const verdict = evaluate(case_.authority, CHILD, facts);
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) {
        expect(verdict.reason.startsWith('turn-revision-mismatch')).toBe(true);
        expect(verdict.reason).toContain('revision style rev-2 != expected rev-1');
      }
    } finally {
      await case_.close();
    }
  });

  it('parent cancelled → exact turn-parent-cancelled reason; parent row absent or not cancelled does not fabricate a block', async () => {
    const case_ = openAuthority('parent.sqlite');
    try {
      const childFacts = admittedFacts({
        role: undefined,
        media: undefined,
        revisions: undefined,
        parentConversationId: PARENT,
      });
      case_.authority.setAuthority(
        signedSpec({ role: undefined, media: undefined, revisions: undefined }),
      );

      // 父行缺失（父从未走 native）→ 不伪造阻断（dialogueHost.ts:166-177 语义）。
      expect(evaluate(case_.authority, CHILD, childFacts)).toEqual({ ok: true });

      // 父行存在且未取消 → ok。
      case_.authority.setAuthority({
        scope: 'conversation',
        scopeId: PARENT,
        actor: ACTOR,
        projectPath: PROJECT,
        permissions: [],
      });
      expect(evaluate(case_.authority, CHILD, childFacts)).toEqual({ ok: true });

      // 父取消（authority.ts:653-674）→ 逐字 typed 拒。
      case_.authority.cancelAuthority('conversation', PARENT);
      const verdict = evaluate(case_.authority, CHILD, childFacts);
      expect(verdict).toEqual({
        ok: false,
        reason: `turn-parent-cancelled: parent ${PARENT} cancelled`,
      });
    } finally {
      await case_.close();
    }
  });

  it('no authority row for the conversation → turn-authority-missing', async () => {
    const case_ = openAuthority('missing.sqlite');
    try {
      const verdict = evaluate(case_.authority, '999', admittedFacts());
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) {
        expect(verdict.reason.startsWith('turn-authority-missing')).toBe(true);
        expect(verdict.reason).toContain('conversation:999 has no host authority');
      }
    } finally {
      await case_.close();
    }
  });
});

// ── wiring 非空转证明：真 host 一轮合法 dialogue turn 过 guard ──
//
// openClosureDialogueHost 把 evaluateAdmittedTurnFacts 装进 modelAdmissionGuard
//（dialogueHost.ts:298-313），每个 generation/generation-poll 物理 attempt 事务内
// 按 admittedFacts（dialogueHost.ts:1033-1041 签发）核对权威行——guard 拒绝 =
// ModelAdmissionDeniedError → 轮次不可能 completed。带一次工具调用的 turn =
// 恰两轮物理请求，两轮都必须过本 guard。facts 携带 role/media/sourceRevisions
// 全字段面（issueAuthority dialogueHost.ts:605-631 签入行）。

const MODEL_KEY_ID = 'd2-qual-key';
const MODEL_ID = 'd2-qual-model';
const MODEL_USAGE = { promptTokens: 12, completionTokens: 6, totalTokens: 18 } as const;

type DispatchHandler = (call: GatewayDispatchCall) => Promise<TextGenerationResponse>;

/** 逐调用脚本化 gateway 派发；越界派发（脚本耗尽）显式失败（d2DialogueLanes 同款）。 */
class DispatchScript {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly handlers: DispatchHandler[] = [];

  push(handler: DispatchHandler): void {
    this.handlers.push(handler);
  }

  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    this.calls.push(call);
    const handler = this.handlers.shift();
    if (handler === undefined) {
      throw new Error(
        `d2 fixture: unexpected gateway dispatch #${this.calls.length} (script exhausted)`,
      );
    }
    return handler(call);
  };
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

function toolSpec(id: string): PiNativeToolSpec {
  return {
    id,
    description: `d2 fixture tool ${id}`,
    parametersJson: {
      type: 'object',
      properties: { note: { type: 'string' } },
      additionalProperties: true,
    },
  };
}

function turnInput(
  projectPath: string,
  sessionId: string,
  requestId: string,
  userContent: string,
  events: PiNativeTurnEvent[],
  options: { tools?: readonly PiNativeToolSpec[]; abort?: AbortSignal } = {},
): PiNativeTurnInput {
  return {
    sessionId,
    projectPath,
    userContent,
    requestId,
    tools: options.tools ?? [],
    modelRef: { keyId: MODEL_KEY_ID, modelId: MODEL_ID },
    permissionMode: 'default',
    role: 'writer',
    media: ['image'],
    sourceRevisions: { style: 'rev-1' },
    abort: options.abort ?? new AbortController().signal,
    onEvent: (event) => {
      events.push(event);
    },
  };
}

const wiringRoot = mkdtempSync(join(tmpdir(), 'mr3-d2-qual-wiring-'));
const openedHosts: ClosureDialogueHost[] = [];

async function openHost(projectPath: string, script: DispatchScript): Promise<ClosureDialogueHost> {
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([{ keyId: MODEL_KEY_ID, modelId: MODEL_ID }]),
    projectPath,
    gateway: createGatewayModels({ gatewayDispatch: script.dispatch }),
  });
  openedHosts.push(host);
  return host;
}

afterEach(async () => {
  while (openedHosts.length > 0) {
    const host = openedHosts.pop();
    if (host !== undefined) await host.close();
  }
});

afterAll(() => {
  try {
    rmSync(wiringRoot, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows 负载下 EPERM：尽力清理。
  }
});

describe('MR-3 D2-I01 wiring: a legitimate dialogue turn passes THROUGH the guard on every physical attempt', () => {
  it('tool round + final round both admitted end-to-end with full facts surface (role/media/revisions)', async () => {
    const projectPath = join(wiringRoot, 'happy');
    const script = new DispatchScript();
    const host = await openHost(projectPath, script);
    const events: PiNativeTurnEvent[] = [];
    const toolExecutions: PiNativeToolCall[] = [];

    script.push(async () =>
      toolResponse([
        { id: 'call-tool-1', name: 'write_note', arguments: JSON.stringify({ note: 'hello' }) },
      ]),
    );
    script.push(async () => textResponse('final answer'));

    const result = await host.ports.runNativeTurn(
      turnInput(projectPath, 'sess-qual', 'turn:sess-qual:u1', 'q1', events, {
        tools: [toolSpec('write_note')],
      }),
      async (call) => {
        toolExecutions.push(call);
        return { output: 'note saved: hello', isError: false };
      },
    );

    // 两轮物理模型请求都被 guard 准入（任一拒 → typed error，不可能 completed）。
    expect(result.status).toBe('completed');
    if (result.status !== 'completed') return;
    expect(result.answerEntryId).toMatch(/^\d+$/);
    expect(script.calls.length).toBe(2);
    expect(toolExecutions.length).toBe(1);
    expect(toolExecutions[0]).toMatchObject({ callId: 'call-tool-1', toolName: 'write_note' });
  });
});
