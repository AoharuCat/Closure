import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@closure/storage-engine/db', () => ({
  closeDb: () => undefined,
  isDbOpen: () => false,
  getDb: () => {
    throw new Error('pure projection test has no DB');
  },
}));

const mockReadCardSchemaOptionalSync = vi.fn(() => null);
vi.mock('@closure/storage-engine/db/cardSchemaReader', () => ({
  readCardSchemaOptionalSync: () => mockReadCardSchemaOptionalSync(),
}));

vi.mock('../main/sync', () => ({
  loadProject: vi.fn(() => ({ meta: { name: 'P' }, storyboard: { shots: [] } })),
  onFieldEdited: vi.fn(() => ({ syncEvent: { id: 'evt' }, staleFields: [] })),
}));

import { loadProject } from '../main/sync';
import { assetCardsUpdateHandler } from '../main/ipc/toolHandlers/assetCardsHandlers';

const ABSENT_DOC = { meta: { name: 'P' }, storyboard: { shots: [] } };
const ctx = (actions: unknown) => ({
  params: { actions },
  projectDir: '/proj',
  sessionId: 's1',
  abort: new AbortController().signal,
});

const character = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: 'character',
  name,
  ...extra,
});

beforeEach(() => {
  vi.mocked(loadProject).mockReset();
  vi.mocked(loadProject).mockReturnValue(ABSENT_DOC as any);
  mockReadCardSchemaOptionalSync.mockReset();
  mockReadCardSchemaOptionalSync.mockReturnValue(null);
});

describe('assetCardsDetailsHygiene', () => {
  it('promotes dedicated structured keys from details on add_card and removes them from details', async () => {
    const res = await assetCardsUpdateHandler(
      ctx([
        {
          op: 'add_card',
          card: character('c1', '裴渡川', {
            details: {
              namingProfile: JSON.stringify({
                tier: 'S',
                etymology: '涉险渡川',
                deprecatedNames: ['旧裴'],
              }),
              aliases: ['渡川客', '渡川客'],
              deprecatedNames: ['裴小川', '旧裴'],
              species: '半妖',
              masqueradeIdentities: [
                {
                  personaId: 'p1',
                  codename: '寒江渔',
                  layer: 'mid_alias',
                  isolationAnchors: [],
                  knownByCharacterIds: [],
                  status: 'tightly_hidden',
                },
              ],
              随手备注: '外冷内热',
            },
          }),
        },
      ]),
    );

    expect(res.metadata?.type).toBe('field_patch');
    const [card] = res.metadata?.data as Array<Record<string, unknown>>;
    expect(card.basics).toMatchObject({ aliases: ['渡川客'], race: '半妖' });
    expect(card.namingProfile).toMatchObject({
      tier: 'S',
      etymology: '涉险渡川',
      deprecatedNames: ['旧裴', '裴小川'],
    });
    expect(card.masqueradeIdentities).toHaveLength(1);
    expect(card.details).toEqual({ 随手备注: '外冷内热' });
    expect(res.output).toContain('自动归位');
  });

  it('merges promoted fields into existing unlocked card and supports non-character identity.aliases', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      asset_cards: [
        character('c1', '谢闻莺', {
          basics: { gender: '女', aliases: ['莺娘'] },
          namingProfile: { tier: 'A', deprecatedNames: ['旧莺'] },
          details: { 门派备注: '听风楼' },
        }),
        { id: 'rule-1', type: 'rule', name: '潮汐铁律' },
      ],
    } as any);

    const res = await assetCardsUpdateHandler(
      ctx([
        {
          op: 'update_card',
          cardId: 'c1',
          patch: {
            details: {
              aliases: ['闻莺', '莺娘'],
              deprecatedNames: ['谢阿莺', '旧莺'],
              species: '人族',
              namingProfile: { phoneticNote: '平仄舒缓' },
            },
          },
        },
        {
          op: 'update_card',
          cardId: 'rule-1',
          patch: { details: { aliases: ['夜潮禁令'] } },
        },
      ]),
    );

    expect(res.metadata?.type).toBe('field_patch');
    const cards = res.metadata?.data as Array<Record<string, unknown>>;
    const c1 = cards.find((c) => c.id === 'c1')!;
    const r1 = cards.find((c) => c.id === 'rule-1')!;
    expect(c1.basics).toEqual({ gender: '女', aliases: ['莺娘', '闻莺'], race: '人族' });
    expect(c1.namingProfile).toEqual({
      tier: 'A',
      phoneticNote: '平仄舒缓',
      deprecatedNames: ['旧莺', '谢阿莺'],
    });
    expect(c1.details).toEqual({ 门派备注: '听风楼' });
    expect(r1.identity).toEqual({ aliases: ['夜潮禁令'] });
    expect(r1.details).toBeUndefined();
  });

  it('blocks bypassing core_identity lock via details dedicated keys while allowing concise Chinese notes', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      asset_cards: [character('c-lock', '沈观澜', { locked: true, lockScope: 'core_identity' })],
    } as any);

    for (const badDetails of [
      { namingProfile: { phoneticNote: '偷改' } },
      { namingProfile: '{"tier":"S"}' },
      { aliases: ['夜鸦'] },
      { deprecatedNames: ['旧名'] },
      { species: '精灵' },
      {
        masqueradeIdentities: [
          {
            personaId: 'p2',
            codename: '伪装',
            layer: 'mid_alias',
            isolationAnchors: [],
            knownByCharacterIds: [],
            status: 'tightly_hidden',
          },
        ],
      },
    ]) {
      const blockedRes = await assetCardsUpdateHandler(
        ctx([{ op: 'update_card', cardId: 'c-lock', patch: { details: badDetails } }]),
      );
      expect(blockedRes.metadata).toMatchObject({
        ok: false,
        applied: false,
        code: 'LOCKED_CARD_PROTECTED',
      });
      expect(blockedRes.output).toContain('严禁通过 details 绕过');
    }

    // Legitimate concise Chinese dynamic note still passes core_identity lock
    const allowedRes = await assetCardsUpdateHandler(
      ctx([{ op: 'update_card', cardId: 'c-lock', patch: { details: { 近期状态: '左腕微伤' } } }]),
    );
    expect(allowedRes.metadata?.type).toBe('field_patch');
  });

  it('blocks nested objects and arrays containing objects in unmanaged details, allows primitives and string[]', async () => {
    for (const badDetails of [
      { threeAnchors: { a: 'x', b: 'y' } },
      { items: [{ name: '铁剑' }] },
      { nestedArr: [['a']] },
    ]) {
      const res = await assetCardsUpdateHandler(
        ctx([{ op: 'add_card', card: character('c-bad', '测试', { details: badDetails }) }]),
      );
      expect(res.metadata).toMatchObject({
        ok: false,
        applied: false,
        code: 'CUSTOM_DETAILS_SCHEMA_INVALID',
      });
    }

    const okRes = await assetCardsUpdateHandler(
      ctx([
        {
          op: 'add_card',
          card: character('c-ok', '测试', {
            details: { 常用称呼: '阿青', 年龄估算: 24, 是否出场: true, 口头禅: ['且慢', '无妨'] },
          }),
        },
      ]),
    );
    expect(okRes.metadata?.type).toBe('field_patch');
  });

  it('updates unknown-field and lock-guard guidance hints to avoid inducing details pollution', async () => {
    const unknownRes = await assetCardsUpdateHandler(
      ctx([{ op: 'add_card', card: character('c1', '林疏', { unknownTop: 'x' }) }]),
    );
    expect(unknownRes.output).toContain('basics.aliases');
    expect(unknownRes.output).toContain('appearance.idleActions');
    expect(unknownRes.output).toContain('禁写英文 camelCase');

    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      asset_cards: [character('c-lock', '沈观澜', { locked: true, lockScope: 'core_identity' })],
    } as any);
    const lockRes = await assetCardsUpdateHandler(
      ctx([{ op: 'update_card', cardId: 'c-lock', patch: { basics: { race: '魔族' } } }]),
    );
    expect(lockRes.metadata?.code).toBe('LOCKED_CARD_PROTECTED');
    expect(lockRes.output).toContain('严禁通过 details 绕过写入被锁字段');
  });

  it('respects card-schema.yaml customFields if a dedicated key name is explicitly managed', async () => {
    mockReadCardSchemaOptionalSync.mockReturnValue({
      version: 1,
      customFields: [
        {
          key: 'species',
          label: '灵兽品类',
          control: 'text',
          appliesTo: ['character'],
          required: false,
        },
      ],
    } as any);

    const res = await assetCardsUpdateHandler(
      ctx([
        { op: 'add_card', card: character('c-managed', '白泽', { details: { species: '瑞兽' } }) },
      ]),
    );
    expect(res.metadata?.type).toBe('field_patch');
    const [card] = res.metadata?.data as Array<Record<string, unknown>>;
    expect(card.details).toEqual({ species: '瑞兽' });
    expect(card.basics).toBeUndefined();
  });

  it('rejects malformed JSON strings in promoted details keys fail-closed', async () => {
    for (const badDetails of [
      { aliases: '["织轮", broken' },
      { deprecatedNames: '["旧名", broken' },
      { namingProfile: '{"tier":"S", broken' },
      { masqueradeIdentities: '[{"personaId":"p1", broken' },
    ]) {
      const res = await assetCardsUpdateHandler(
        ctx([{ op: 'add_card', card: character('c-bad-json', '坏串', { details: badDetails }) }]),
      );
      expect(res.metadata).toMatchObject({
        ok: false,
        applied: false,
        code: 'CUSTOM_DETAILS_SCHEMA_INVALID',
      });
    }
  });

  it('preserves promoted namingProfile fields and merges addressMatrix regardless of key order', async () => {
    const baseCard = () =>
      character('c-np', '陆栖鹤', {
        namingProfile: {
          tier: 'A',
          etymology: '原词源',
          deprecatedNames: ['旧陆'],
          addressMatrix: [
            { speakerId: 's1', speakerLabel: '阿甲', address: '师兄' },
            { speakerLabel: '掌柜', address: '陆公子' },
          ],
        },
      });
    const orderA = {
      deprecatedNames: ['陆小鹤'],
      namingProfile: {
        tier: 'S',
        phoneticNote: '清越',
        addressMatrix: [
          { speakerId: 's1', speakerLabel: '阿甲', address: '先生' },
          { speakerId: 's2', speakerLabel: '阿乙', address: '道友' },
        ],
      },
    };
    const orderB = {
      namingProfile: orderA.namingProfile,
      deprecatedNames: orderA.deprecatedNames,
    };

    for (const details of [orderA, orderB]) {
      vi.mocked(loadProject).mockReturnValue({ ...ABSENT_DOC, asset_cards: [baseCard()] } as any);
      const res = await assetCardsUpdateHandler(
        ctx([{ op: 'update_card', cardId: 'c-np', patch: { details } }]),
      );
      expect(res.metadata?.type).toBe('field_patch');
      const [card] = res.metadata?.data as Array<Record<string, unknown>>;
      expect(card.namingProfile).toEqual({
        tier: 'S',
        etymology: '原词源',
        phoneticNote: '清越',
        deprecatedNames: ['旧陆', '陆小鹤'],
        addressMatrix: [
          { speakerId: 's1', speakerLabel: '阿甲', address: '先生' },
          { speakerLabel: '掌柜', address: '陆公子' },
          { speakerId: 's2', speakerLabel: '阿乙', address: '道友' },
        ],
      });
    }
  });

  it('deep-merges nested fields across multiple update_card actions in the same batch', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      asset_cards: [
        character('c-batch', '沈青舟', {
          basics: { gender: '男', aliases: ['青舟'] },
          namingProfile: { tier: 'A', deprecatedNames: ['旧舟'] },
          details: { 阵营备注: '散修' },
        }),
      ],
    } as any);

    const res = await assetCardsUpdateHandler(
      ctx([
        { op: 'update_card', cardId: 'c-batch', patch: { basics: { occupation: '符修' } } },
        { op: 'update_card', cardId: 'c-batch', patch: { details: { aliases: ['孤舟客'] } } },
      ]),
    );
    expect(res.metadata?.type).toBe('field_patch');
    const [card] = res.metadata?.data as Array<Record<string, unknown>>;
    expect(card.basics).toEqual({
      gender: '男',
      occupation: '符修',
      aliases: ['青舟', '孤舟客'],
    });
  });

  it('blocks stringified JSON objects and object arrays in unmanaged details while allowing text and string[]', async () => {
    for (const badDetails of [
      { rawObj: '{"a":1}' },
      { rawObjArr: '[{"name":"铁剑"}]' },
      { rawNested: '[["a"]]' },
    ]) {
      const res = await assetCardsUpdateHandler(
        ctx([{ op: 'add_card', card: character('c-jbad', '测试', { details: badDetails }) }]),
      );
      expect(res.metadata).toMatchObject({
        ok: false,
        applied: false,
        code: 'CUSTOM_DETAILS_SCHEMA_INVALID',
      });
    }

    const okRes = await assetCardsUpdateHandler(
      ctx([
        {
          op: 'add_card',
          card: character('c-jok', '测试', {
            details: { 备注: '[旧记] 左腕有伤', 标签组: '["且慢","无妨"]' },
          }),
        },
      ]),
    );
    expect(okRes.metadata?.type).toBe('field_patch');
  });

  it('treats details.species consistently for locked non-character cards', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      asset_cards: [
        {
          id: 'loc-lock',
          type: 'location',
          name: '寒鸦渡',
          locked: true,
          lockScope: 'core_identity',
        },
      ],
    } as any);

    const speciesRes = await assetCardsUpdateHandler(
      ctx([{ op: 'update_card', cardId: 'loc-lock', patch: { details: { species: '水生' } } }]),
    );
    expect(speciesRes.metadata?.type).toBe('field_patch');

    const aliasRes = await assetCardsUpdateHandler(
      ctx([{ op: 'update_card', cardId: 'loc-lock', patch: { details: { aliases: ['旧渡'] } } }]),
    );
    expect(aliasRes.metadata).toMatchObject({
      ok: false,
      applied: false,
      code: 'LOCKED_CARD_PROTECTED',
    });
  });
});
