import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@closure/storage-engine/db', () => ({
  closeDb: () => undefined,
  isDbOpen: () => false,
  getDb: () => {
    throw new Error('pure projection test has no DB');
  },
}));

vi.mock('../main/sync', () => ({
  loadProject: vi.fn(() => ({ meta: { name: 'P' }, storyboard: { shots: [] } })),
  onFieldEdited: vi.fn(() => ({ syncEvent: { id: 'evt' }, staleFields: [] })),
}));

import { loadProject } from '../main/sync';
import {
  assetCardsUpdateHandler,
  type AssetCardNamingWarningEntry,
} from '../main/ipc/toolHandlers/assetCardsHandlers';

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
});

describe('assetCardsUpdateHandler namingProfile persistence & non-blocking audit', () => {
  it('persists full namingProfile on add_card and partial updates namingProfile on update_card', async () => {
    const initialProfile = {
      tier: 'S' as const,
      paradigm: '古典声韵 + 封闭序列',
      cultureLock: '汉唐金石语源',
      originLanguageName: 'Pei Duchuan',
      etymology: '“渡川”取涉险而行、渡尽寒江之意。',
      phoneticNote: '阳平起、去声折、阴平收，开阔响亮。',
      destinyAnchor: '涉过忘川者终须回头。',
      closedSetName: '五方镇岳使',
      closedSetSeat: '北岳玄武位',
      deprecatedNames: ['裴阿渡'],
      addressMatrix: [{ speakerLabel: '师父', address: '渡川', context: '日常训诫' }],
      derivedTerms: ['寒江横渡（剑招）'],
    };

    const addRes = await assetCardsUpdateHandler(
      ctx([
        {
          op: 'add_card',
          card: character('c-pei', '裴渡川', { namingProfile: initialProfile }),
        },
      ]),
    );

    expect(addRes.metadata?.type).toBe('field_patch');
    expect(addRes.metadata?.namingWarnings).toBeUndefined();
    const addedCards = addRes.metadata?.data as Array<Record<string, unknown>>;
    expect(addedCards[0].namingProfile).toEqual(initialProfile);

    // Partial update to namingProfile preserves sibling fields and does not trigger rename audit
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      asset_cards: addedCards,
    } as any);

    const patchRes = await assetCardsUpdateHandler(
      ctx([
        {
          op: 'update_card',
          cardId: 'c-pei',
          patch: {
            namingProfile: {
              destinyAnchor: '渡人者亦待渡。',
              derivedTerms: ['寒江横渡（剑招）', '渡厄舟（法宝）'],
            },
          },
        },
      ]),
    );

    expect(patchRes.metadata?.type).toBe('field_patch');
    expect(patchRes.metadata?.namingWarnings).toBeUndefined();
    const updatedCards = patchRes.metadata?.data as Array<Record<string, unknown>>;
    expect(updatedCards[0].namingProfile).toEqual({
      ...initialProfile,
      destinyAnchor: '渡人者亦待渡。',
      derivedTerms: ['寒江横渡（剑招）', '渡厄舟（法宝）'],
    });
  });

  it('surfaces non-blocking namingWarnings in output and metadata on AI cliche / collision names', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      asset_cards: [
        character('c1', '林昭', {
          basics: { aliases: ['夜鸦'] },
          namingProfile: { deprecatedNames: ['旧林'] },
        }),
        character('c2', '林栖'),
      ],
    } as any);

    const res = await assetCardsUpdateHandler(
      ctx([{ op: 'add_card', card: character('c3', '林辰') }]),
    );

    // Must NOT block persistence!
    expect(res.metadata?.isError).toBeUndefined();
    expect(res.metadata?.type).toBe('field_patch');
    const cards = res.metadata?.data as Array<{ id: string; name: string }>;
    expect(cards.map((c) => c.name)).toContain('林辰');

    expect(res.output).toContain('[命名体检提示]');
    const warnings = res.metadata?.namingWarnings as AssetCardNamingWarningEntry[];
    expect(Array.isArray(warnings)).toBe(true);
    expect(warnings.some((w) => w.cardId === 'c3' && w.code === 'ai-cliche-name')).toBe(true);
    expect(warnings.some((w) => w.cardId === 'c3' && w.code === 'ai-cliche-root')).toBe(true);
    expect(warnings.some((w) => w.cardId === 'c3' && w.code === 'surname-cluster')).toBe(true);
  });

  it('detects collision against another card deprecatedNames and suppresses ai-cliche-root when etymology exists', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      asset_cards: [
        character('c1', '裴渡川', {
          namingProfile: { deprecatedNames: ['青崖客'] },
        }),
      ],
    } as any);

    const aliasRes = await assetCardsUpdateHandler(
      ctx([{ op: 'add_card', card: character('c2', '青崖客') }]),
    );
    const aliasWarnings = aliasRes.metadata?.namingWarnings as AssetCardNamingWarningEntry[];
    expect(aliasWarnings.some((w) => w.code === 'alias-collision')).toBe(true);

    const etymologyRes = await assetCardsUpdateHandler(
      ctx([
        {
          op: 'add_card',
          card: character('c3', '周紫轩', {
            namingProfile: { etymology: '家族字辈与书斋名合称' },
          }),
        },
      ]),
    );
    expect(etymologyRes.metadata?.namingWarnings).toBeUndefined();
  });

  it('audits character rename via update_card but stays silent for non-rename updates and non-character cards', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      asset_cards: [character('c1', '谢闻莺'), character('c2', '宋知微')],
    } as any);

    // Rename c2 to collide with c1
    const renameRes = await assetCardsUpdateHandler(
      ctx([{ op: 'update_card', cardId: 'c2', patch: { name: '谢闻莺' } }]),
    );
    expect(renameRes.metadata?.type).toBe('field_patch');
    expect(renameRes.output).toContain('[命名体检提示]');
    const renameWarnings = renameRes.metadata?.namingWarnings as AssetCardNamingWarningEntry[];
    expect(renameWarnings.some((w) => w.cardId === 'c2' && w.code === 'exact-collision')).toBe(
      true,
    );

    // Non-rename summary update should NOT emit namingWarnings even if existing name is cliche
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      asset_cards: [character('c1', '林辰')],
    } as any);
    const summaryRes = await assetCardsUpdateHandler(
      ctx([{ op: 'update_card', cardId: 'c1', patch: { summary: '补充设定' } }]),
    );
    expect(summaryRes.metadata?.namingWarnings).toBeUndefined();

    // Non-character card (location) should NOT emit namingWarnings
    const locRes = await assetCardsUpdateHandler(
      ctx([{ op: 'add_card', card: { id: 'loc-1', type: 'location', name: '林辰' } }]),
    );
    expect(locRes.metadata?.namingWarnings).toBeUndefined();
  });

  it('preserves P0-03 card lock protection for both core_identity rename and full_card namingProfile edits', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      asset_cards: [
        character('c-core', '裴渡川', { locked: true, lockScope: 'core_identity' }),
        character('c-full', '谢闻莺', { locked: true, lockScope: 'full_card' }),
      ],
    } as any);

    // core_identity blocks renaming name
    const coreRenameRes = await assetCardsUpdateHandler(
      ctx([{ op: 'update_card', cardId: 'c-core', patch: { name: '林辰' } }]),
    );
    expect(coreRenameRes.metadata).toMatchObject({
      ok: false,
      applied: false,
      code: 'LOCKED_CARD_PROTECTED',
    });

    // core_identity allows non-core namingProfile supplement without touching name
    const coreProfileRes = await assetCardsUpdateHandler(
      ctx([
        {
          op: 'update_card',
          cardId: 'c-core',
          patch: { namingProfile: { phoneticNote: '平仄相间' } },
        },
      ]),
    );
    expect(coreProfileRes.metadata?.type).toBe('field_patch');

    // full_card blocks namingProfile modification completely
    const fullProfileRes = await assetCardsUpdateHandler(
      ctx([
        {
          op: 'update_card',
          cardId: 'c-full',
          patch: { namingProfile: { phoneticNote: '被锁拒绝' } },
        },
      ]),
    );
    expect(fullProfileRes.metadata).toMatchObject({
      ok: false,
      applied: false,
      code: 'LOCKED_CARD_PROTECTED',
    });

    // agent_tool cannot unlock card before editing
    const unlockBypassRes = await assetCardsUpdateHandler(
      ctx([
        { op: 'set_card_lock', cardId: 'c-full', locked: false },
        { op: 'update_card', cardId: 'c-full', patch: { namingProfile: { tier: 'S' } } },
      ]),
    );
    expect(unlockBypassRes.metadata).toMatchObject({
      ok: false,
      applied: false,
      code: 'LOCKED_CARD_PROTECTED',
    });
  });

  it('does not leak hidden adult-only character names into public-track namingWarnings', async () => {
    vi.mocked(loadProject).mockReturnValue({
      ...ABSENT_DOC,
      asset_cards: [character('c-adult', '温晚晴', { tags: ['adult_only'] })],
    } as any);

    const res = await assetCardsUpdateHandler(
      ctx([{ op: 'add_card', card: character('c-pub', '温晚晴') }]),
    );

    expect(res.metadata?.type).toBe('field_patch');
    expect(res.metadata?.namingWarnings).toBeUndefined();
    expect(res.output).not.toContain('[命名体检提示]');
  });
});
