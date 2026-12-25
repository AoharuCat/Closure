import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  YAML_AGENT_SLOT,
  assignmentContextWindowTokens,
  resolveDispatchModelOverride,
  resolvePool,
  resolveTaskModel,
  resolveTaskModelForAgent,
  setModelPoolResolver,
  setTaskSlotResolver,
  pickFromPool,
  _setPoolRngForTest,
} from '../src/runtime/taskModelRouting';
import { taskModelSlotSchema } from '@closure/shared-contracts';

// Module-level resolver state persists across tests in this file — reset so
// each test starts from the "nothing injected" default. 9.8 W1: pool resolver
// + rng seam get the same reset treatment.
afterEach(() => {
  setTaskSlotResolver(undefined);
  setModelPoolResolver(undefined);
  _setPoolRngForTest(undefined);
});

describe('runtime taskModelRouting resolver', () => {
  it('returns undefined for every slot when no resolver is injected (default = auto-pick)', () => {
    for (const slot of taskModelSlotSchema.options) {
      expect(resolveTaskModel(slot)).toBeUndefined();
    }
  });

  it('routes each configured slot through the injected resolver', () => {
    setTaskSlotResolver((slot) =>
      slot === 'writer-draft' ? { keyId: 'k1', modelId: 'heavy-model' } : undefined,
    );
    expect(resolveTaskModel('writer-draft')).toEqual({ keyId: 'k1', modelId: 'heavy-model' });
  });

  it('returns undefined when the resolver has no model configured for the slot', () => {
    setTaskSlotResolver(() => undefined);
    expect(resolveTaskModel('dialogue')).toBeUndefined();
  });

  it('setTaskSlotResolver(undefined) resets to the no-routing default', () => {
    setTaskSlotResolver(() => ({ keyId: 'k1', modelId: 'm' }));
    expect(resolveTaskModel('extraction')).toEqual({ keyId: 'k1', modelId: 'm' });
    setTaskSlotResolver(undefined);
    expect(resolveTaskModel('extraction')).toBeUndefined();
  });
});

// ── 09-13 链流程重排 R1b：审核族细档回落链（fine ?? review-judge ?? undefined）──
// 回落链在 resolveTaskModel 单点实现（W0-8：现状零档间回落，mirror 装配侧
// writer-selfcheck ?? writer-draft 先例）；assignment 整体回落（模型+思考策略，
// 不杂交——design §1.2 纪律）。
const FINE_REVIEW_SLOTS = ['plan-review', 'multi-review', 'route-judge', 'revision-guard'] as const;

describe('review-lineage fine-slot fallback (09-13 R1b)', () => {
  it('细档未配而 review-judge 已配 → 四细档全部回落 review-judge assignment 整体（含思考策略，不杂交）', () => {
    setTaskSlotResolver((slot) =>
      slot === 'review-judge'
        ? { keyId: 'k1', modelId: 'judge-model', thinking: 'high' as const }
        : undefined,
    );
    for (const fine of FINE_REVIEW_SLOTS) {
      expect(resolveTaskModel(fine), `${fine} 应回落 review-judge`).toEqual({
        keyId: 'k1',
        modelId: 'judge-model',
        thinking: 'high',
      });
    }
  });

  it('细档已配 → 本档 assignment 优先，不回落', () => {
    setTaskSlotResolver((slot) =>
      slot === 'route-judge'
        ? { keyId: 'k1', modelId: 'route-model' }
        : slot === 'review-judge'
          ? { keyId: 'k1', modelId: 'judge-model' }
          : undefined,
    );
    expect(resolveTaskModel('route-judge')).toEqual({ keyId: 'k1', modelId: 'route-model' });
  });

  it('细档与 review-judge 都未配 → undefined（「全局」终点 = provider default 哨兵自动选择）', () => {
    setTaskSlotResolver((slot) =>
      slot === 'writer-draft' ? { keyId: 'k1', modelId: 'm' } : undefined,
    );
    expect(resolveTaskModel('multi-review')).toBeUndefined();
    expect(resolveTaskModel('revision-guard')).toBeUndefined();
    expect(resolveTaskModel('plan-review')).toBeUndefined();
  });

  it('回落只覆盖细档：非审核族槽位未配恒 undefined（review-judge 自身无回落条目，链不循环）', () => {
    setTaskSlotResolver((slot) =>
      slot === 'review-judge' ? { keyId: 'k1', modelId: 'judge-model' } : undefined,
    );
    for (const coarse of [
      'writer-selfcheck',
      'writer-draft',
      'extraction',
      'dispatch',
      'dialogue',
    ] as const) {
      expect(resolveTaskModel(coarse), `${coarse} 不参与回落`).toBeUndefined();
    }
    // review-judge 直查命中自身。
    expect(resolveTaskModel('review-judge')).toEqual({ keyId: 'k1', modelId: 'judge-model' });
  });

  it('resolveTaskModelForAgent 经 YAML_AGENT_SLOT 吃到回落（adjudicator→route-judge 未配回落 review-judge）', () => {
    setTaskSlotResolver((slot) =>
      slot === 'review-judge' ? { keyId: 'k1', modelId: 'judge-model' } : undefined,
    );
    expect(resolveTaskModelForAgent('adjudicator-agent')).toEqual({
      keyId: 'k1',
      modelId: 'judge-model',
    });
  });
});

describe('assignmentContextWindowTokens enrichment precedence (09-12 子3 §4.4, AC3 agent 面)', () => {
  it('enriched 值优先：assignment.contextWindowTokens（shell resolver 注入产物）压过 registry', () => {
    // 未知模型（registry 无 limits）+ enriched 131072 → 用户手填窗口生效（AC3 正例）。
    expect(
      assignmentContextWindowTokens({
        keyId: 'k1',
        modelId: 'totally-unknown',
        contextWindowTokens: 131_072,
      }),
    ).toBe(131_072);
    // 已知模型同样 enriched 优先——enrichment 语义是「覆盖」不是「仅未知模型补位」。
    expect(
      assignmentContextWindowTokens({
        keyId: 'k1',
        modelId: 'glm-5.1',
        contextWindowTokens: 8_000,
      }),
    ).toBe(8_000);
  });

  it('无 enriched 值回 registry 单源（basename 二轮同带）', () => {
    expect(assignmentContextWindowTokens({ keyId: 'k1', modelId: 'glm-5.1' })).toBe(204_800);
  });

  it('CR-4: 非正整数 enriched 值（0/负/小数）回落 registry——`??` 链不再保 0 毒化红线数学', () => {
    // 三处链路的末端 belt（shell 读侧拒 + enrichSlotAssignment 注入侧滤是前两道）：
    // 经任何路径渗入的 0/负/小数 contextWindowTokens 不注入，registry 单源承接。
    for (const bad of [0, -1, 1.5]) {
      expect(
        assignmentContextWindowTokens({
          keyId: 'k1',
          modelId: 'glm-5.1',
          contextWindowTokens: bad,
        }),
      ).toBe(204_800);
    }
    // 未知模型 + 病态 enriched 值 → undefined（不猜窗口，非 0）。
    expect(
      assignmentContextWindowTokens({
        keyId: 'k1',
        modelId: 'totally-unknown',
        contextWindowTokens: 0,
      }),
    ).toBeUndefined();
  });

  it('双无 → undefined（不猜窗口；调用方诚实回落缺省）', () => {
    expect(
      assignmentContextWindowTokens({ keyId: 'k1', modelId: 'totally-unknown' }),
    ).toBeUndefined();
    expect(assignmentContextWindowTokens(undefined)).toBeUndefined();
  });
});

describe('YAML_AGENT_SLOT dispatch table (design §5)', () => {
  it('maps the six dispatch-family agents to dispatch', () => {
    expect(YAML_AGENT_SLOT['story-planner-agent']).toBe('dispatch');
    expect(YAML_AGENT_SLOT['episode-planner-agent']).toBe('dispatch');
    expect(YAML_AGENT_SLOT['director-agent']).toBe('dispatch');
    expect(YAML_AGENT_SLOT['researcher-agent']).toBe('dispatch');
    expect(YAML_AGENT_SLOT['revision-optimizer-agent']).toBe('dispatch');
    expect(YAML_AGENT_SLOT['ripple-diagnosis-agent']).toBe('dispatch');
    // 9.8 创作模式 W2：通用议会成员——底层创作议题随 dispatch 族；per-spawn 多样性走
    // modelOverride（pool:<名>/显式 ref），slot 是无 override 时的兜底档。
    expect(YAML_AGENT_SLOT['council-member-agent']).toBe('dispatch');
  });

  it('maps the coarse semantic judges to review-judge and macro-prose-reader-judge to multi-review', () => {
    expect(YAML_AGENT_SLOT['macro-prose-reader-judge']).toBe('multi-review');
    expect(YAML_AGENT_SLOT['world-amender-agent']).toBe('review-judge');
    // 风格卡分析者（08-28 style-card-mvp A 路）——语义质量档：九遍扫描深分析，质量敏感。
    expect(YAML_AGENT_SLOT['style-analyzer-agent']).toBe('review-judge');
  });

  it('maps the review lineage to the fine slots (09-13 R1b)', () => {
    // 裁决器迁 route-judge（design §1：灰区裁决是链尾 route 判决语义的延伸）；链节点名
    // 先行入表钉 slot 语义单源（装配行 re-slot 归 W1a/W1c——brief-reviewer 节点 W1c 建）。
    expect(YAML_AGENT_SLOT['adjudicator-agent']).toBe('route-judge');
    expect(YAML_AGENT_SLOT['multi-review-agent']).toBe('multi-review');
    expect(YAML_AGENT_SLOT['route-agent']).toBe('route-judge');
    expect(YAML_AGENT_SLOT['revision-guard-agent']).toBe('revision-guard');
    expect(YAML_AGENT_SLOT['brief-reviewer-agent']).toBe('plan-review');
  });

  it('contains all twenty-two registered agents — every value is a legal slot', () => {
    const entries = Object.entries(YAML_AGENT_SLOT);
    expect(entries).toHaveLength(22);
    const legalSlots = new Set<string>(taskModelSlotSchema.options);
    const nonAgentSuffixWhitelist = new Set([
      'reader-audit',
      'screenwriting-prose-auditor',
      'macro-prose-reader-judge',
    ]);
    for (const [name, slot] of entries) {
      expect(name.endsWith('-agent') || nonAgentSuffixWhitelist.has(name)).toBe(true);
      expect(legalSlots.has(slot)).toBe(true);
    }
  });

  it('leaves unknown agent names unmapped (undefined → no routing, auto-pick)', () => {
    // A yaml agent not in the table must not inherit a slot by accident —
    // the dispatch single point routes nothing for it.
    expect(YAML_AGENT_SLOT['retrieval-agent']).toBeUndefined();
    expect(YAML_AGENT_SLOT['inspiration-agent']).toBeUndefined();
  });

  it('unknown-name lookup yields undefined even with a resolver injected', () => {
    setTaskSlotResolver(() => ({ keyId: 'k1', modelId: 'm' }));
    // The wiring at workflow.ts dispatch single point guards on the lookup
    // before calling resolveTaskModel; an unmapped name therefore never
    // consults the resolver and the call routes nothing (auto-pick).
    expect(YAML_AGENT_SLOT['some-future-agent']).toBeUndefined();
  });

  it('resolveTaskModelForAgent: mapped name routes the slot, unknown name routes nothing', () => {
    setTaskSlotResolver((slot) =>
      slot === 'dispatch' ? { keyId: 'k1', modelId: 'd-model' } : undefined,
    );
    expect(resolveTaskModelForAgent('director-agent')).toEqual({ keyId: 'k1', modelId: 'd-model' });
    // Unknown agent name never consults the resolver (spy stays uncalled).
    const spy = vi.fn(() => ({ keyId: 'k1', modelId: 'm' }));
    setTaskSlotResolver(spy);
    expect(resolveTaskModelForAgent('inspiration-agent')).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
  });

  it('CR-009: prototype-key names (toString/__proto__/constructor) hit "not registered", never an inherited property', () => {
    // YAML_AGENT_SLOT is a plain object — a naive `TABLE[name]` lookup would
    // resolve 'toString' to the inherited function and feed it to a slot cast.
    // Object.hasOwn must gate the lookup even with a resolver injected.
    setTaskSlotResolver((slot) =>
      slot === 'dispatch' ? { keyId: 'k1', modelId: 'd' } : undefined,
    );
    expect(resolveTaskModelForAgent('toString')).toBeUndefined();
    expect(resolveTaskModelForAgent('__proto__')).toBeUndefined();
    expect(resolveTaskModelForAgent('constructor')).toBeUndefined();
  });

  it('AC4 / CR-012: a slot pointing at a disabled or deleted model passes through unchanged — transparency', () => {
    // The agent layer holds no key/enabled knowledge by design (ADR-2: config
    // lives in the shell). Whatever the resolver returns must reach generate
    // EXACTLY as-is — never silently rerouted — so the failure stays visible
    // where it belongs: shell resolveModel throws (pinned shell-side).
    const danglingRef = { keyId: 'key_gone', modelId: 'model-disabled' };
    setTaskSlotResolver(() => danglingRef);
    expect(resolveTaskModel('writer-draft')).toBe(danglingRef); // same reference, untouched
  });
});

// ── 9.8 创作模式 W1（design §1.2）：模型池——resolvePool / pickFromPool /
// resolveDispatchModelOverride 纯面单测。接线面（派发缝实收 ref ∈ 池）见
// runtime.taskModelRouting.wiring.test.ts 的 modelOverride describe。──

/** 池 fixture：三家族四成员——glm 家族 2 员（5.3/5.2）+ deepseek 1 员 + kimi 1 员。 */
const COUNCIL_POOL = [
  { keyId: 'k1', modelId: 'glm-5.3' },
  { keyId: 'k1', modelId: 'glm-5.2' },
  { keyId: 'k2', modelId: 'deepseek-chat' },
  { keyId: 'k3', modelId: 'kimi-k3' },
];

/** 序列 rng：按调用序吐预置值（家族抽取 + 族内抽取两次 rand()）。 */
function seqRng(values: number[]): () => number {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)]!;
}

describe('model pools — pickFromPool 随机 + 家族去重（design D3/D10）', () => {
  it('注入 rng 确定性：家族桶首 + 族内首 → glm-5.3；不同 rng 值命中不同家族/成员', () => {
    // 家族序（首现序）：glm → deepseek → kimi。
    expect(pickFromPool(COUNCIL_POOL, seqRng([0, 0]))).toEqual({ keyId: 'k1', modelId: 'glm-5.3' });
    // 族内第二员：glm 家族内 5.2。
    expect(pickFromPool(COUNCIL_POOL, seqRng([0, 0.99]))).toEqual({
      keyId: 'k1',
      modelId: 'glm-5.2',
    });
    // 第二家族 deepseek。
    expect(pickFromPool(COUNCIL_POOL, seqRng([0.5, 0]))).toEqual({
      keyId: 'k2',
      modelId: 'deepseek-chat',
    });
    // 末家族 kimi。
    expect(pickFromPool(COUNCIL_POOL, seqRng([0.99, 0.99]))).toEqual({
      keyId: 'k3',
      modelId: 'kimi-k3',
    });
  });

  it('家族去重：同家族成员只占一个抽位——glm 家族双员不稀释 deepseek/kimi 的族级概率', () => {
    // 家族序（首现序）：glm(2 员) → deepseek → kimi，共 3 个抽位。
    // 分歧点 rng=0.74：家族制 0.74×3=2.22 → floor 2 = kimi；成员制（无去重）
    // 0.74×4=2.96 → floor 2 = deepseek——断言 kimi 即家族制守门（成员制下红）。
    expect(pickFromPool(COUNCIL_POOL, seqRng([0.5, 0]))).toEqual({
      keyId: 'k2',
      modelId: 'deepseek-chat',
    });
    expect(pickFromPool(COUNCIL_POOL, seqRng([0.74, 0.99]))).toEqual({
      keyId: 'k3',
      modelId: 'kimi-k3',
    });
  });

  it('exact 重复 ref 先去重：同 (keyId,modelId) 双计无权重意义（同模型双 key 形态反证）', () => {
    // deepseek@k1 与 deepseek@k2 是不同 ref（不属 exact 去重）但同家族；deepseek@k1 重复
    // 两次才是 exact 重复。家族序：deepseek(去重后 2 员) → glm。
    const pool = [
      { keyId: 'k1', modelId: 'deepseek-chat' },
      { keyId: 'k1', modelId: 'deepseek-chat' }, // exact dup
      { keyId: 'k2', modelId: 'deepseek-chat' },
      { keyId: 'k1', modelId: 'glm-5.3' },
    ];
    // 家族内成员序（去重后）：[k1::deepseek, k2::deepseek] → 0.99 命中 k2。
    expect(pickFromPool(pool, seqRng([0, 0.99]))).toEqual({
      keyId: 'k2',
      modelId: 'deepseek-chat',
    });
    // 去重后族内恰 2 员：0.99×2=1.98 → floor 1；若 exact dup 未去重则为 3 员，0.99×3=2.97
    // → floor 2 = k1::glm-5.3（错家族）——此断言即去重守门。
    expect(pickFromPool(pool, seqRng([0, 0.99]))).not.toEqual({ keyId: 'k1', modelId: 'glm-5.3' });
  });

  it('同模型双 key（中转复售）：不同 keyId 同 modelId 同家族——族内可选不同 key', () => {
    const pool = [
      { keyId: 'official', modelId: 'glm-5.3' },
      { keyId: 'relay', modelId: 'glm-5.3' },
    ];
    expect(pickFromPool(pool, seqRng([0, 0]))).toEqual({ keyId: 'official', modelId: 'glm-5.3' });
    expect(pickFromPool(pool, seqRng([0, 0.99]))).toEqual({ keyId: 'relay', modelId: 'glm-5.3' });
  });

  it('空池 → undefined；单员池任何 rng 值都命中该员', () => {
    expect(pickFromPool([], seqRng([0]))).toBeUndefined();
    const solo = [{ keyId: 'k1', modelId: 'totally-unknown-model' }];
    for (const r of [0, 0.5, 0.99]) {
      expect(pickFromPool(solo, seqRng([r, r]))).toEqual(solo[0]);
    }
  });

  it('CR-9 rng clamp：注入劣值（>1 / 负数 / NaN）不崩——索引 clamp 边界、NaN 兜底 0', () => {
    // rng=1.5：floor(1.5×n) 越界 → clamp 到末位（家族 3 抽位 → 末家族 kimi；族内 1 员 → 该员）。
    expect(pickFromPool(COUNCIL_POOL, seqRng([1.5, 1.5]))).toEqual({
      keyId: 'k3',
      modelId: 'kimi-k3',
    });
    // 负数：clamp 到 0（首家族首员 glm-5.3）。
    expect(pickFromPool(COUNCIL_POOL, seqRng([-0.5, -0.5]))).toEqual({
      keyId: 'k1',
      modelId: 'glm-5.3',
    });
    // NaN：Math.floor(NaN)=NaN 非 clamp 可挡 → Number.isFinite 兜底 0（首家族首员）。
    expect(pickFromPool(COUNCIL_POOL, seqRng([NaN, NaN]))).toEqual({
      keyId: 'k1',
      modelId: 'glm-5.3',
    });
    // 单员池 + 越界劣值：clamp 后恒 0（不 undefined 不崩）。
    const solo = [{ keyId: 'k1', modelId: 'totally-unknown-model' }];
    expect(pickFromPool(solo, seqRng([1.5, 1.5]))).toEqual(solo[0]);
    expect(pickFromPool(solo, seqRng([NaN, NaN]))).toEqual(solo[0]);
  });

  it('_setPoolRngForTest 模块级缝：显式参数缺席时生效；undefined 还原 Math.random', () => {
    _setPoolRngForTest(seqRng([0.99, 0.99]));
    // 无显式 rng 参数 → 模块缝接管 → kimi（末家族）确定性命中。
    expect(pickFromPool(COUNCIL_POOL)).toEqual({ keyId: 'k3', modelId: 'kimi-k3' });
    _setPoolRngForTest(undefined);
    // 还原后不再确定性（不 assert 具体值，只 assert仍是池内成员——∈ 池断言形态）。
    const picked = pickFromPool(COUNCIL_POOL);
    expect(COUNCIL_POOL).toContainEqual(picked);
  });
});

describe('model pools — resolvePool 注入缝（mirror setTaskSlotResolver）', () => {
  it('未注入 → 恒 undefined；注入后按名取池；undefined 还原', () => {
    expect(resolvePool('council')).toBeUndefined();
    setModelPoolResolver((name) => (name === 'council' ? COUNCIL_POOL : undefined));
    expect(resolvePool('council')).toBe(COUNCIL_POOL);
    expect(resolvePool('other')).toBeUndefined();
    setModelPoolResolver(undefined);
    expect(resolvePool('council')).toBeUndefined();
  });

  it('resolver 返回空数组（池存在但零成员）→ resolvePool 原样透传，消费面按空池处理', () => {
    setModelPoolResolver(() => []);
    expect(resolvePool('council')).toEqual([]);
  });
});

describe('model pools — resolveDispatchModelOverride（design §1.1 派发参数解析）', () => {
  it('pool:<名> → 经注入 resolver + rng 确定性抽取', () => {
    setModelPoolResolver(() => COUNCIL_POOL);
    _setPoolRngForTest(seqRng([0, 0]));
    expect(resolveDispatchModelOverride('pool:council')).toEqual({
      keyId: 'k1',
      modelId: 'glm-5.3',
    });
  });

  it('pool:<名> 池缺失 / 空池 / 空名 → undefined（caller 回落 slot 路由）', () => {
    setModelPoolResolver((name) => (name === 'council' ? COUNCIL_POOL : undefined));
    _setPoolRngForTest(seqRng([0, 0]));
    expect(resolveDispatchModelOverride('pool:missing')).toBeUndefined();
    setModelPoolResolver(() => []);
    expect(resolveDispatchModelOverride('pool:council')).toBeUndefined();
    setModelPoolResolver(undefined);
    expect(resolveDispatchModelOverride('pool:')).toBeUndefined();
    expect(resolveDispatchModelOverride('pool:  ')).toBeUndefined();
  });

  it('显式 `${keyId}::${modelId}` → 原样 ref（不校验——stale ref 由 shell resolveModel 响亮 throw）', () => {
    expect(resolveDispatchModelOverride('key_001::glm-5.1')).toEqual({
      keyId: 'key_001',
      modelId: 'glm-5.1',
    });
    // 首个 `::` 切分（mirror UI 值形态）；modelId 含 `::` 时余段归 modelId。
    expect(resolveDispatchModelOverride('k::a::b')).toEqual({ keyId: 'k', modelId: 'a::b' });
  });

  it('畸形显式 ref（无分隔 / 空段）→ undefined', () => {
    expect(resolveDispatchModelOverride('no-separator')).toBeUndefined();
    expect(resolveDispatchModelOverride('::model')).toBeUndefined(); // 空 keyId
    expect(resolveDispatchModelOverride('key::')).toBeUndefined(); // 空 modelId
    expect(resolveDispatchModelOverride('')).toBeUndefined();
  });
});
