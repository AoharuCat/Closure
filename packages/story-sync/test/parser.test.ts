import { describe, expect, it } from 'vitest';
import { parseStorySyncResponse } from '../src/parser';

describe('parseStorySyncResponse', () => {
  it('parses clean JSON and forces runId / chapterId / generatedBy', () => {
    const text = JSON.stringify({
      runId: 'IGNORED_BY_LLM',
      chapterId: 'IGNORED_BY_LLM',
      summary: 'extracted clue',
      patches: [
        {
          field: 'asset_cards',
          action: 'merge',
          data: { items: [{ id: 'fs_1', title: '钥匙', content: '一把钥匙' }] },
          fieldVersion: 3,
          generatedBy: 'someone-else',
        },
      ],
    });
    const r = parseStorySyncResponse(text, {
      runId: 'run_1',
      chapterId: 'ch_1',
      fieldVersions: { asset_cards: 3 },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.runId).toBe('run_1');
    expect(r.payload.chapterId).toBe('ch_1');
    expect(r.payload.patches).toHaveLength(1);
    expect(r.payload.patches[0].generatedBy).toBe('story-sync-agent');
  });

  it('strips fenced markdown around the JSON block', () => {
    const text = '```json\n{"summary":"ok","patches":[]}\n```';
    const r = parseStorySyncResponse(text, {
      runId: 'run_1',
      chapterId: 'ch_1',
      fieldVersions: {},
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.patches).toEqual([]);
  });

  it('rejects payload when any patch field is not in the whitelist', () => {
    const text = JSON.stringify({
      summary: 'mixed',
      patches: [
        {
          field: 'NOT_A_FIELD',
          action: 'merge',
          data: {},
          fieldVersion: 0,
          generatedBy: 'story-sync-agent',
        },
      ],
    });
    const r = parseStorySyncResponse(text, {
      runId: 'r',
      chapterId: 'c',
      fieldVersions: {},
    });
    expect(r.ok).toBe(false);
  });

  it('drops patches whose action is not merge but stays ok', () => {
    const text = JSON.stringify({
      summary: 'set',
      patches: [
        {
          field: 'asset_cards',
          action: 'set',
          data: { items: [] },
          fieldVersion: 0,
          generatedBy: 'story-sync-agent',
        },
      ],
    });
    const r = parseStorySyncResponse(text, {
      runId: 'r',
      chapterId: 'c',
      fieldVersions: { asset_cards: 0 },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.patches).toEqual([]);
  });

  it('drops patches whose fieldVersion does not match', () => {
    const text = JSON.stringify({
      summary: 'stale',
      patches: [
        {
          field: 'asset_cards',
          action: 'merge',
          data: { items: [] },
          fieldVersion: 1,
          generatedBy: 'story-sync-agent',
        },
      ],
    });
    const r = parseStorySyncResponse(text, {
      runId: 'r',
      chapterId: 'c',
      fieldVersions: { asset_cards: 5 },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.patches).toEqual([]);
  });

  it('returns ok=false when no JSON can be extracted', () => {
    const r = parseStorySyncResponse('sorry I cannot help', {
      runId: 'r',
      chapterId: 'c',
      fieldVersions: {},
    });
    expect(r.ok).toBe(false);
  });

  it('returns ok=false on malformed JSON', () => {
    const r = parseStorySyncResponse('{not valid json', {
      runId: 'r',
      chapterId: 'c',
      fieldVersions: {},
    });
    expect(r.ok).toBe(false);
  });

  it('Wave 7: extracts non-destructive evolutionStageHints and customTableSuggestions while filtering destructive ops', () => {
    const text = JSON.stringify({
      summary: '主角觉醒第二形态并完成属性结算',
      patches: [],
      evolutionStageHints: [
        {
          cardId: 'char-hero',
          cardName: '沈砚',
          stageId: 'stage-2',
          label: '灵枢二阶觉醒态',
          triggerChapterOrEvent: 'ch_12 地脉死战破锁',
          structuralSummary: '永久解封左手重工灵枢，转为双核机关师形态',
          fieldOverrides: { 'abilities.core': ['双核灵枢御械'] },
          evidenceQuote: '枷锁寸断，左手青铜纹路彻底固化为第二灵枢。',
        },
        {
          // 缺必填字段应静默跳过
          cardId: '',
          stageId: 'bad',
        },
      ],
      customTableSuggestions: [
        {
          kind: 'custom_table_delta',
          tableId: 'tbl_stats',
          op: 'set_kv',
          key: 'spirit_power',
          values: { value: 180 },
          reason: '破锁后灵力上限永久结算至 180',
          evidenceQuote: '【灵力上限：120 → 180】',
        },
        {
          kind: 'custom_table_delta',
          tableId: 'tbl_quests',
          op: 'delete_row', // 破坏性操作必须被安全过滤拦截！
          rowId: 'q_1',
          reason: '试图自动删行',
        },
      ],
    });
    const r = parseStorySyncResponse(text, {
      runId: 'run_w7',
      chapterId: 'ch_12',
      fieldVersions: {},
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.patches).toEqual([]);
    expect(r.payload.evolutionStageHints).toHaveLength(1);
    expect(r.payload.evolutionStageHints?.[0]).toMatchObject({
      cardId: 'char-hero',
      stageId: 'stage-2',
      label: '灵枢二阶觉醒态',
    });
    expect(r.payload.customTableSuggestions).toHaveLength(1);
    expect(r.payload.customTableSuggestions?.[0]).toMatchObject({
      kind: 'custom_table_delta',
      tableId: 'tbl_stats',
      op: 'set_kv',
      key: 'spirit_power',
    });
  });

  it('Micro P2-1: tolerates trailing explanation text after leading JSON object (including braces and escaped quotes inside strings)', () => {
    const trailingProse = `${JSON.stringify({
      summary: '主角说："记住{密室}\\"后离开',
      patches: [
        {
          field: 'asset_cards',
          action: 'merge',
          data: { items: [{ id: 'k1', title: '密室{东}', content: '含转义\\"与}花括号' }] },
          fieldVersion: 2,
          generatedBy: 'llm',
        },
      ],
    })}\n\n以上是本次同步结果，未涉及 {other_field} 字段。`;
    const r = parseStorySyncResponse(trailingProse, {
      runId: 'run_p2_1',
      chapterId: 'ch_8',
      fieldVersions: { asset_cards: 2 },
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.summary).toBe('主角说："记住{密室}\\"后离开');
    expect(r.payload.patches).toHaveLength(1);
    expect(r.payload.patches[0]?.data).toEqual({
      items: [{ id: 'k1', title: '密室{东}', content: '含转义\\"与}花括号' }],
    });
  });

  it('Micro P2-1: extracts valid JSON object surrounded by prose containing non-JSON braces', () => {
    const wrapped =
      '针对 {第9章} 的增量抽取如下：\n{"summary":"ok with {inline}","patches":[]}\n说明：请确认 {状态}。';
    const r = parseStorySyncResponse(wrapped, {
      runId: 'run_p2_1b',
      chapterId: 'ch_9',
      fieldVersions: {},
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.summary).toBe('ok with {inline}');
    expect(r.payload.patches).toEqual([]);
  });

  it('normalizes settingMdPatches and records protected update_meta or create_file violations into failedSettingMdPatches', () => {
    const text = JSON.stringify({
      summary: '设定散文微创同步',
      patches: [],
      settingMdPatches: [
        {
          settingId: 'magic-system',
          actions: [
            {
              op: 'replace_span',
              anchor: { quote: '旧设定句。' },
              replacement: '新设定句。',
            },
          ],
          reason: '第10章补充灵脉代价',
          evidenceQuote: '灵脉每次开启消耗十年寿元。',
        },
        {
          settingId: 'locked-lore',
          actions: [
            {
              op: 'update_meta',
              type: 'lore',
              locked: false,
            },
          ],
        },
        {
          settingId: 'existing-doc',
          actions: [
            {
              op: 'create_file',
              title: '企图覆盖',
              content: '重写全文',
            },
          ],
        },
      ],
    });
    const r = parseStorySyncResponse(text, {
      runId: 'run_smd',
      chapterId: 'ch_10',
      fieldVersions: {},
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.payload.settingMdPatches).toHaveLength(1);
    expect(r.payload.settingMdPatches?.[0]).toMatchObject({
      settingId: 'magic-system',
      reason: '第10章补充灵脉代价',
    });
    expect(r.payload.failedSettingMdPatches).toHaveLength(2);
    expect(r.payload.failedSettingMdPatches?.[0]).toMatchObject({
      settingId: 'locked-lore',
      code: 'frontmatter_span_forbidden',
      failedIndex: 0,
    });
    expect(r.payload.failedSettingMdPatches?.[1]).toMatchObject({
      settingId: 'existing-doc',
      code: 'create_file_on_existing_doc',
      failedIndex: 0,
    });
  });
});
