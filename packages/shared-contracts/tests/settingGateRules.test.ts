import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SETTING_GATE_MAX_AST_DEPTH,
  SETTING_GATE_MAX_EXPR_LENGTH,
  SETTING_GATE_MAX_RULES_PER_TARGET,
  assetCardSchema,
  buildCustomTableEvalSnapshot,
  cardEvolutionStageSchema,
  checkLockedCardMutation,
  compileSettingPrefix,
  evaluateCardActivationGates,
  evaluateSettingGateExpression,
  evaluateStageActivationGates,
  resolveCardAtChapter,
  settingGateRuleSchema,
  type AssetCard,
} from '../src/index';

function makeSnapshots() {
  return buildCustomTableEvalSnapshot([
    {
      def: { tableId: 'cultivation', ownerSubjectId: 'char_lin' },
      rows: [
        { rowKey: 'default', values: { level: 12, realm: '筑基', sanity: 18, sealed: false } },
        { rowKey: 'char_lin', values: { level: 42, realm: '金丹', sanity: 15, sealed: false } },
        { rowKey: 'char_han', values: { level: 5, realm: '炼气', sanity: 90, sealed: true } },
      ],
    },
    {
      tableId: 'inventory',
      rows: [
        {
          rowKey: 'default',
          values: { items: ['血玉', '断剑'], title: '幽冥行者', coins: 250, bonus: null },
        },
      ],
    },
  ]);
}

describe('P1-11 纯 AST 设定/阶段门控规则引擎 (setting-gate-rules)', () => {
  it('源码静态防线：零 eval / Function / new RegExp', () => {
    const srcPath = path.resolve(__dirname, '../src/contracts/setting-gate-rules.ts');
    const source = readFileSync(srcPath, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(source).not.toMatch(/\beval\s*\(/);
    expect(source).not.toMatch(/\bnew\s+Function\b|\bFunction\s*\(/);
    expect(source).not.toMatch(/\bnew\s+RegExp\b/);
  });

  it('支持算术、比较、逻辑、括号优先级与 10 个只读内置函数', () => {
    const snaps = makeSnapshots();
    expect(evaluateSettingGateExpression('(cultivation.level + 8) * 2 >= 40', snaps)).toEqual({
      ok: true,
      matched: true,
    });
    expect(
      evaluateSettingGateExpression("cultivation.realm == '筑基' && !cultivation.sealed", snaps),
    ).toEqual({ ok: true, matched: true });
    expect(
      evaluateSettingGateExpression(
        "contains(inventory.items, '血玉') && len(inventory.items) == 2",
        snaps,
      ),
    ).toEqual({ ok: true, matched: true });
    expect(evaluateSettingGateExpression("contains(inventory.title, '幽冥')", snaps)).toEqual({
      ok: true,
      matched: true,
    });
    expect(
      evaluateSettingGateExpression('min(10, cultivation.level) == 10 && max(3, 7) == 7', snaps),
    ).toEqual({ ok: true, matched: true });
    expect(
      evaluateSettingGateExpression(
        'floor(3.9) == 3 && ceil(3.1) == 4 && round(3.6) == 4 && abs(-5) == 5',
        snaps,
      ),
    ).toEqual({ ok: true, matched: true });
    expect(
      evaluateSettingGateExpression(
        'exists(inventory.coins) && !exists(inventory.bonus) && coalesce(inventory.bonus, 99) == 99',
        snaps,
      ),
    ).toEqual({ ok: true, matched: true });
    // 除零安全降级为 undefined，永不抛错
    expect(evaluateSettingGateExpression('10 / 0 > 1', snaps)).toEqual({
      ok: true,
      matched: false,
    });
  });

  it('确定性路径解析优先级：3段 > 2段(defaultRowKey→subjectCardId→default→rows[0]) > 1段(defaultTableId→唯一owner)', () => {
    const snaps = makeSnapshots();
    // 3 段直查（点语法与方括号字符串语法）
    expect(evaluateSettingGateExpression('cultivation.char_han.level == 5', snaps)).toEqual({
      ok: true,
      matched: true,
    });
    expect(evaluateSettingGateExpression("cultivation['char_lin'].level == 42", snaps)).toEqual({
      ok: true,
      matched: true,
    });
    // 2 段：defaultRowKey 优先于 subjectCardId
    expect(
      evaluateSettingGateExpression('cultivation.level == 5', snaps, {
        defaultRowKey: 'char_han',
        subjectCardId: 'char_lin',
      }),
    ).toEqual({ ok: true, matched: true });
    // 2 段：subjectCardId 优先于 default
    expect(
      evaluateSettingGateExpression('cultivation.level == 42', snaps, {
        subjectCardId: 'char_lin',
      }),
    ).toEqual({ ok: true, matched: true });
    // 2 段：无匹配行键回退 default
    expect(
      evaluateSettingGateExpression('cultivation.level == 12', snaps, {
        subjectCardId: 'char_other',
      }),
    ).toEqual({ ok: true, matched: true });
    // 1 段：唯一 ownerSubjectId 命中
    expect(
      evaluateSettingGateExpression('sanity <= 20', snaps, { subjectCardId: 'char_lin' }),
    ).toEqual({ ok: true, matched: true });
    // 1 段：多张同 owner 表时绝不猜测乱撞，返回 undefined → false
    const ambiguous = buildCustomTableEvalSnapshot([
      {
        def: { tableId: 't1', ownerSubjectId: 'char_lin' },
        rows: [{ rowKey: 'default', values: { sanity: 10 } }],
      },
      {
        def: { tableId: 't2', ownerSubjectId: 'char_lin' },
        rows: [{ rowKey: 'default', values: { sanity: 10 } }],
      },
    ]);
    expect(
      evaluateSettingGateExpression('sanity <= 20', ambiguous, { subjectCardId: 'char_lin' }),
    ).toEqual({ ok: true, matched: false });
    // 显式 defaultTableId 消除歧义
    expect(
      evaluateSettingGateExpression('sanity <= 20', ambiguous, {
        defaultTableId: 't1',
        subjectCardId: 'char_lin',
      }),
    ).toEqual({ ok: true, matched: true });
  });

  it('防原型污染、禁非法函数、限制长度与嵌套深度且永不抛异常', () => {
    const snaps = makeSnapshots();
    for (const bad of [
      '__proto__.toString == 1',
      'cultivation.__proto__.polluted == 1',
      "cultivation['constructor'].name == 'Object'",
      'prototype.x == 1',
      'eval("1+1")',
      'process.exit(1)',
      'cultivation.char_lin.level.extra == 1',
      '12abc == 12',
      '"unclosed',
      'a @ b',
      `${'('.repeat(SETTING_GATE_MAX_AST_DEPTH + 3)}1${')'.repeat(SETTING_GATE_MAX_AST_DEPTH + 3)}`,
      '1'.repeat(SETTING_GATE_MAX_EXPR_LENGTH + 1),
    ]) {
      const res = evaluateSettingGateExpression(bad, snaps);
      expect(res.ok, `should reject ${bad}`).toBe(false);
      expect(res.matched).toBe(false);
      expect(res.error).toBeTruthy();
    }

    // 即便调用方手造带原型的 values，也不得读取 Object.prototype 属性
    const rawMap = new Map([
      ['t', { tableId: 't', rows: [{ rowKey: 'default', values: { level: 1 } }] }],
    ]);
    expect(evaluateSettingGateExpression('exists(t.toString)', rawMap)).toEqual({
      ok: true,
      matched: false,
    });
  });

  it('双轨零存在性侧信道：全龄轨缺席成人表与不存在表产出 100% 相同结果', () => {
    const emptyAfterAdultFilter = buildCustomTableEvalSnapshot([]);
    for (const [adultExpr, missingExpr] of [
      ['adult_bondage_table.level >= 1', 'nonexistent_table.level >= 1'],
      ["adult_bondage_table.state == 'open'", "nonexistent_table.state == 'open'"],
      ["adult_bondage_table.state != 'sealed'", "nonexistent_table.state != 'sealed'"],
      ['exists(adult_bondage_table.level)', 'exists(nonexistent_table.level)'],
      ["contains(adult_bondage_table.tags, 'x')", "contains(nonexistent_table.tags, 'x')"],
    ]) {
      const rAdult = evaluateSettingGateExpression(adultExpr, emptyAfterAdultFilter);
      const rMissing = evaluateSettingGateExpression(missingExpr, emptyAfterAdultFilter);
      expect(rAdult).toEqual({ ok: true, matched: false });
      expect(rAdult).toEqual(rMissing);
    }
  });

  it('卡级 activationGates：无快照透传、空快照执行求值、activate 任一命中、suppress 一票否决', () => {
    const card = {
      id: 'card_secret',
      activationGates: [
        settingGateRuleSchema.parse({
          when: 'cultivation.level >= 10',
          effect: 'activate',
          label: '境界达标',
        }),
        settingGateRuleSchema.parse({
          when: 'cultivation.sealed == true',
          effect: 'suppress',
          label: '被封印',
        }),
      ],
    };
    // 无快照 → 旧行为 100% 透传
    expect(evaluateCardActivationGates(card, undefined)).toEqual({
      evaluated: false,
      active: true,
      suppressed: false,
      matchedLabels: [],
      invalidExpressions: [],
    });
    // 空快照 → 求值失败（不激活）
    expect(evaluateCardActivationGates(card, new Map()).active).toBe(false);
    // 命中 activate 且未命中 suppress
    const snaps = makeSnapshots();
    const okRes = evaluateCardActivationGates(card, snaps);
    expect(okRes.evaluated).toBe(true);
    expect(okRes.active).toBe(true);
    expect(okRes.matchedLabels).toEqual(['境界达标']);
    // 命中 suppress（char_han.sealed == true）一票否决
    const suppressedCard = {
      id: 'char_han',
      activationGates: [
        settingGateRuleSchema.parse({ when: 'cultivation.level >= 1', effect: 'activate' }),
        settingGateRuleSchema.parse({
          when: 'cultivation.sealed == true',
          effect: 'suppress',
          label: '封禁',
        }),
      ],
    };
    const supRes = evaluateCardActivationGates(suppressedCard, snaps);
    expect(supRes.active).toBe(false);
    expect(supRes.suppressed).toBe(true);
    expect(supRes.matchedLabels).toContain('封禁');
  });

  it('Schema 校验 + 卡锁保护：activationGates 受 core_identity/full_card 防改锁保护', () => {
    const parsedCard = assetCardSchema.parse({
      id: 'char_lin',
      type: 'character',
      name: '林玄',
      locked: true,
      lockScope: 'core_identity',
      activationGates: [{ when: 'cultivation.level >= 10' }],
      evolutionStages: [
        cardEvolutionStageSchema.parse({
          stageId: 'st_demon',
          label: '心魔缠身',
          activationCondition: 'sanity <= 20',
          stageTaboos: ['严禁心境平稳'],
        }),
      ],
    });
    expect(parsedCard.activationGates).toHaveLength(1);
    expect(parsedCard.evolutionStages?.[0].activationCondition).toBe('sanity <= 20');

    // 超出单目标最大规则数拒绝
    const tooMany = Array.from({ length: SETTING_GATE_MAX_RULES_PER_TARGET + 1 }, (_, idx) => ({
      when: `cultivation.level >= ${idx}`,
    }));
    expect(
      assetCardSchema.safeParse({
        id: 'c1',
        type: 'rule',
        name: '规则',
        activationGates: tooMany,
      }).success,
    ).toBe(false);

    // AI 工具改锁卡的 activationGates 必须被拦截，作者 UI 放行
    const agentBlocked = checkLockedCardMutation(
      parsedCard,
      { activationGates: [{ when: 'cultivation.level >= 1' }] },
      'agent_tool',
    );
    expect(agentBlocked.blocked).toBe(true);
    expect(agentBlocked.code).toBe('LOCKED_CARD_PROTECTED');
    expect(agentBlocked.blockedPaths).toContain('activationGates');

    const authorAllowed = checkLockedCardMutation(
      parsedCard,
      { activationGates: [{ when: 'cultivation.level >= 1' }] },
      'author_ui',
    );
    expect(authorAllowed.allowed).toBe(true);
  });

  it('resolveCardAtChapter & compileSettingPrefix 严格守序：allowAdult → POV/未来反剧透 → AST 门控', () => {
    const snapsLow = buildCustomTableEvalSnapshot([
      {
        def: { tableId: 'cultivation', ownerSubjectId: 'char_lin' },
        rows: [{ rowKey: 'default', values: { level: 5, sanity: 80 } }],
      },
    ]);
    const snapsHigh = buildCustomTableEvalSnapshot([
      {
        def: { tableId: 'cultivation', ownerSubjectId: 'char_lin' },
        rows: [{ rowKey: 'default', values: { level: 12, sanity: 15 } }],
      },
    ]);

    const heroCard = assetCardSchema.parse({
      id: 'char_lin',
      type: 'character',
      name: '林玄',
      summary: '外门弟子',
      evolutionStages: [
        {
          stageId: 'st_demon',
          label: '心魔期',
          status: 'planned',
          activationCondition: 'sanity <= 20',
          fieldOverrides: { summary: '堕入心魔的剑修' },
          stageTaboos: ['不可施展清心诀'],
        },
        {
          stageId: 'st_future',
          label: '飞升终章态',
          status: 'planned',
          effectiveFromChapterId: 'ep-10',
          activationCondition: 'level >= 1',
          fieldOverrides: { summary: '剧透未来态' },
        },
        {
          stageId: 'st_author_secret',
          label: '作者幕后伏笔',
          status: 'planned',
          visibility: 'author_only',
          activationCondition: 'sanity <= 20',
        },
      ],
    });
    const hiddenRuleCard = assetCardSchema.parse({
      id: 'rule_hidden_art',
      type: 'rule',
      name: '金丹禁术法则',
      summary: '仅高阶修士可触及的秘律',
      activationGates: [{ when: 'cultivation.level >= 10', effect: 'activate', label: '金丹门槛' }],
    });
    const adultCard = assetCardSchema.parse({
      id: 'card_adult',
      type: 'rule',
      name: '成人限定规则',
      tags: ['adult_only'],
      activationGates: [{ when: 'cultivation.level >= 1', effect: 'activate' }],
    });

    // 低数值：心魔期未激活、隐藏法则卡未激活
    const resolvedLow = resolveCardAtChapter(heroCard, {
      pov: 'author',
      targetOrdinal: 1,
      orderedEpisodeIds: ['ep-01', 'ep-02', 'ep-10'],
      customTableSnapshots: snapsLow,
    });
    expect(resolvedLow.activeStages).toHaveLength(0);
    expect(resolvedLow.strippedFutureStageCount).toBe(1);
    expect(resolvedLow.card.summary).toBe('外门弟子');

    // 高数值 + 第 2 章：心魔期激活，但第 10 章未来阶段即便 level >= 1 成立也恒被反剧透铁笼剥离！
    const resolvedHigh = resolveCardAtChapter(heroCard, {
      pov: 'author',
      targetOrdinal: 1,
      orderedEpisodeIds: ['ep-01', 'ep-02', 'ep-10'],
      customTableSnapshots: snapsHigh,
    });
    expect(resolvedHigh.activeStages.map((s) => s.stageId)).toEqual([
      'st_demon',
      'st_author_secret',
    ]);
    expect(resolvedHigh.strippedFutureStageCount).toBe(1);
    expect(resolvedHigh.card.summary).toBe('堕入心魔的剑修');
    expect(resolvedHigh.activeStageTaboos).toContain('不可施展清心诀');

    // reader POV：author_only 阶段恒在门控前被剥离，且保留阶段中不泄露门控公式
    const resolvedReader = resolveCardAtChapter(heroCard, {
      pov: 'reader',
      targetOrdinal: 1,
      orderedEpisodeIds: ['ep-01', 'ep-02', 'ep-10'],
      customTableSnapshots: snapsHigh,
    });
    expect(resolvedReader.activeStages.map((s) => s.stageId)).toEqual(['st_demon']);
    expect(resolvedReader.activeStages[0].activationCondition).toBeUndefined();

    // compileSettingPrefix：全龄轨先剥成人卡，再按门控动态亮灯隐藏卡与心魔阶段
    const prefixLow = compileSettingPrefix(
      { asset_cards: [heroCard, hiddenRuleCard, adultCard] },
      {
        pov: 'author',
        targetOrdinal: 1,
        orderedEpisodeIds: ['ep-01', 'ep-02', 'ep-10'],
        allowAdult: false,
        customTableSnapshots: snapsLow,
      },
    );
    const textLow = prefixLow.map((i) => `${i.label}\n${i.content}`).join('\n');
    expect(textLow).not.toContain('金丹禁术法则');
    expect(textLow).not.toContain('心魔期');
    expect(textLow).not.toContain('成人限定规则');

    const prefixHigh = compileSettingPrefix(
      { asset_cards: [heroCard, hiddenRuleCard, adultCard] },
      {
        pov: 'author',
        targetOrdinal: 1,
        orderedEpisodeIds: ['ep-01', 'ep-02', 'ep-10'],
        allowAdult: false,
        customTableSnapshots: snapsHigh,
      },
    );
    const textHigh = prefixHigh.map((i) => `${i.label}\n${i.content}`).join('\n');
    expect(textHigh).toContain('金丹禁术法则');
    expect(textHigh).toContain('心魔期');
    expect(textHigh).toContain('不可施展清心诀');
    expect(textHigh).not.toContain('飞升终章态');
    expect(textHigh).not.toContain('成人限定规则');
  });

  it('阶段仅声明 suppress 门控且 status=planned 时，未命中 suppress 绝不误升为 active', () => {
    const snaps = makeSnapshots();
    const card: AssetCard = assetCardSchema.parse({
      id: 'char_lin',
      type: 'character',
      name: '林玄',
      evolutionStages: [
        {
          stageId: 'st_only_suppress',
          label: '待规划阶段',
          status: 'planned',
          activationGates: [{ when: 'cultivation.sealed == true', effect: 'suppress' }],
        },
      ],
    });
    expect(evaluateStageActivationGates(card.evolutionStages![0], card, snaps).active).toBe(true);
    const resolved = resolveCardAtChapter(card, { pov: 'author', customTableSnapshots: snaps });
    expect(resolved.activeStages).toHaveLength(0);
  });

  it('m4 回归：仅配 phaseRef/triggerSceneRef/turningPointRef 且未命中/缺映射的软锚点，严禁被 activationCondition 绕过', () => {
    const snaps = makeSnapshots();
    const card: AssetCard = assetCardSchema.parse({
      id: 'char_lin',
      type: 'character',
      name: '林玄',
      evolutionStages: [
        {
          stageId: 'st_phase_only',
          label: '第二卷态',
          status: 'planned',
          phaseOrEpisodeAnchor: { phaseRef: 'phase_vol2' },
          activationCondition: 'sanity <= 20',
        },
        {
          stageId: 'st_scene_only',
          label: '决战场态',
          status: 'planned',
          phaseOrEpisodeAnchor: { triggerSceneRef: 'sc_boss' },
          activationCondition: 'sanity <= 20',
        },
        {
          stageId: 'st_tp_only',
          label: '背叛转折态',
          status: 'planned',
          phaseOrEpisodeAnchor: { turningPointRef: 'tp_betrayal' },
          activationCondition: 'sanity <= 20',
        },
      ],
    });
    // 未传 phase/scene/turningPoint 映射 → 即使 sanity=15 满足条件，三阶段均不得绕过软锚点激活
    const unmatched = resolveCardAtChapter(card, { pov: 'author', customTableSnapshots: snaps });
    expect(unmatched.activeStages).toHaveLength(0);

    // 显式命中 sc_boss 时，仅 st_scene_only 激活
    const sceneMatched = resolveCardAtChapter(card, {
      pov: 'author',
      activeSceneIds: ['sc_boss'],
      customTableSnapshots: snaps,
    });
    expect(sceneMatched.activeStages.map((s) => s.stageId)).toEqual(['st_scene_only']);
  });
});
